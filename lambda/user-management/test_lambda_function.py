import io
import json
import unittest
from unittest.mock import patch

import lambda_function as app


class FakeCognito:
    def __init__(self, users=None, groups=None):
        self.users = {user["Username"]: dict(user) for user in users or []}
        self.groups = {name: set(members) for name, members in (groups or {}).items()}
        self.calls = []

    def list_users(self, **kwargs):
        return {"Users": list(self.users.values())}

    def list_users_in_group(self, **kwargs):
        group = kwargs["GroupName"]
        return {
            "Users": [
                self.users[username]
                for username in self.groups.get(group, set())
                if username in self.users
            ]
        }

    def admin_list_groups_for_user(self, **kwargs):
        username = kwargs["Username"]
        return {
            "Groups": [
                {"GroupName": group}
                for group, members in self.groups.items()
                if username in members
            ]
        }

    def admin_get_user(self, **kwargs):
        user = self.users.get(kwargs["Username"])
        if not user:
            raise app.ClientError(
                {"Error": {"Code": "UserNotFoundException"}},
                "AdminGetUser",
            )
        return user

    def admin_create_user(self, **kwargs):
        username = kwargs["Username"]
        self.calls.append(("create", kwargs))
        self.users[username] = {
            "Username": username,
            "Enabled": True,
            "UserAttributes": kwargs["UserAttributes"],
        }

    def admin_delete_user(self, **kwargs):
        username = kwargs["Username"]
        self.users.pop(username, None)
        for members in self.groups.values():
            members.discard(username)

    def admin_add_user_to_group(self, **kwargs):
        group = kwargs["GroupName"]
        self.calls.append(("add-group", kwargs))
        self.groups.setdefault(group, set()).add(kwargs["Username"])

    def admin_remove_user_from_group(self, **kwargs):
        self.groups.setdefault(kwargs["GroupName"], set()).discard(kwargs["Username"])

    def admin_disable_user(self, **kwargs):
        self.users[kwargs["Username"]]["Enabled"] = False

    def admin_enable_user(self, **kwargs):
        self.users[kwargs["Username"]]["Enabled"] = True

    def admin_user_global_sign_out(self, **kwargs):
        self.calls.append(("global-sign-out", kwargs))

    def admin_set_user_password(self, **kwargs):
        self.calls.append(("set-password", kwargs))


class FakeS3:
    def __init__(self, workers):
        self.workers = workers
        self.revision = 1
        self.lock = None
        self.lock_revision = 0
        self.metadata = None
        self.metadata_revision = 0

    def get_object(self, **kwargs):
        if kwargs["Key"] == app.STAFF_METADATA_KEY:
            if self.metadata is None:
                raise app.ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
            return {"Body": io.BytesIO(self.metadata), "ETag": f'"metadata-{self.metadata_revision}"'}
        if kwargs["Key"] == app.LOCK_KEY:
            return {"Body": io.BytesIO(self.lock), "ETag": f'"lock-{self.lock_revision}"'}
        return {
            "Body": io.BytesIO(json.dumps(self.workers).encode("utf-8")),
            "ETag": f'"{self.revision}"',
        }

    def put_object(self, **kwargs):
        if kwargs["Key"] == app.STAFF_METADATA_KEY:
            if (kwargs.get("IfNoneMatch") == "*" and self.metadata is not None
                    or kwargs.get("IfMatch") and kwargs["IfMatch"] != f'"metadata-{self.metadata_revision}"'):
                raise app.ClientError({"Error": {"Code": "PreconditionFailed"}}, "PutObject")
            self.metadata = kwargs["Body"]
            self.metadata_revision += 1
            return {"ETag": f'"metadata-{self.metadata_revision}"'}
        if kwargs["Key"] == app.LOCK_KEY:
            if (kwargs.get("IfNoneMatch") == "*" and self.lock is not None
                    or kwargs.get("IfMatch") and kwargs["IfMatch"] != f'"lock-{self.lock_revision}"'):
                raise app.ClientError({"Error": {"Code": "PreconditionFailed"}}, "PutObject")
            self.lock = kwargs["Body"]
            self.lock_revision += 1
            return {"ETag": f'"lock-{self.lock_revision}"'}
        if kwargs.get("IfMatch") and kwargs["IfMatch"] != f'"{self.revision}"':
            raise app.ClientError(
                {"Error": {"Code": "PreconditionFailed"}},
                "PutObject",
            )
        self.workers = json.loads(kwargs["Body"])
        self.revision += 1


def event(route, groups=("admin",), body=None, username=None):
    value = {
        "routeKey": route,
        "requestContext": {
            "authorizer": {
                "jwt": {
                    "claims": {
                        "iss": app.EXPECTED_ISSUER,
                        "client_id": app.CLIENT_ID,
                        "sub": "admin-sub",
                        "username": "admin-user",
                        "token_use": "access",
                        "cognito:groups": list(groups),
                    }
                }
            }
        },
    }
    if body is not None:
        value["body"] = json.dumps(body)
    if username is not None:
        value["pathParameters"] = {"username": username}
    return value


class UserManagementTests(unittest.TestCase):
    def setUp(self):
        self.cognito = FakeCognito(
            users=[
                {"Username": "admin-user", "Enabled": True,
                 "UserAttributes": [{"Name": "sub", "Value": "admin-sub"}]},
                {"Username": "worker-user", "Enabled": True},
            ],
            groups={"admin": {"admin-user"}, "worker": {"worker-user"}},
        )
        self.s3 = FakeS3([
            {"name": "admin-user", "display": "管理者", "role": "admin"},
            {"name": "worker-user", "display": "作業者", "role": "worker"},
        ])
        self.cognito_patch = patch.object(app, "COGNITO", self.cognito)
        self.s3_patch = patch.object(app, "S3", self.s3)
        self.metadata_bucket_patch = patch.object(app, "STAFF_METADATA_BUCKET", "private-test")
        self.cognito_patch.start()
        self.s3_patch.start()
        self.metadata_bucket_patch.start()
        self.addCleanup(self.cognito_patch.stop)
        self.addCleanup(self.s3_patch.stop)
        self.addCleanup(self.metadata_bucket_patch.stop)

    def invoke(self, request):
        result = app.lambda_handler(request, None)
        result["body"] = json.loads(result["body"])
        return result

    def test_non_admin_cannot_list_or_mutate_users(self):
        result = self.invoke(event("GET /users", groups=("worker",)))
        self.assertEqual(result["statusCode"], 403)
        self.assertEqual(self.cognito.calls, [])

    def test_shift_employee_list_allows_only_current_admin_or_family_and_returns_limited_fields(self):
        self.cognito.users["family-user"] = {
            "Username": "family-user", "Enabled": True,
            "UserAttributes": [{"Name": "sub", "Value": "family-sub"}],
        }
        self.cognito.groups["family"] = {"family-user"}
        self.s3.metadata = json.dumps({"worker-user": {"employeeNumber": "Y001", "onLeave": True}}).encode()
        request = event("GET /shift-employees", groups=("family",))
        claims = request["requestContext"]["authorizer"]["jwt"]["claims"]
        claims.update(username="family-user", sub="family-sub")
        before = list(self.s3.workers)
        result = self.invoke(request)
        self.assertEqual(result["statusCode"], 200)
        employees = {employee["username"]: employee for employee in result["body"]["employees"]}
        self.assertEqual(employees["worker-user"], {
            "username": "worker-user", "displayName": "作業者",
            "employeeNumber": "Y001", "employmentStatus": "on_leave",
        })
        self.assertEqual(self.s3.workers, before)
        self.assertEqual(self.invoke(event("GET /shift-employees", groups=("worker",)))["statusCode"], 403)
        self.assertEqual(self.invoke({**request, "routeKey": "GET /users"})["statusCode"], 403)
        self.cognito.groups["family"].remove("family-user")
        self.assertEqual(self.invoke(request)["statusCode"], 403)
        self.cognito.groups["family"].add("family-user")
        self.cognito.users["family-user"]["Enabled"] = False
        self.assertEqual(self.invoke(request)["statusCode"], 403)

    def test_stale_admin_token_cannot_manage_users_after_demotion_or_disabling(self):
        self.cognito.groups["admin"].remove("admin-user")
        self.assertEqual(self.invoke(event("GET /users"))["statusCode"], 403)
        self.cognito.groups["admin"].add("admin-user")
        self.cognito.users["admin-user"]["Enabled"] = False
        self.assertEqual(self.invoke(event("GET /users"))["statusCode"], 403)

    def test_user_list_uses_cognito_groups_and_omits_email(self):
        result = self.invoke(event("GET /users"))
        self.assertEqual(result["statusCode"], 200)
        users = {item["username"]: item for item in result["body"]["users"]}
        self.assertEqual(users["admin-user"]["role"], "admin")
        self.assertEqual(users["worker-user"]["role"], "worker")
        self.assertNotIn("email", users["worker-user"])

    def test_create_suppresses_email_and_returns_one_time_password(self):
        result = self.invoke(event("POST /users", body={
            "username": "new-worker",
            "displayName": "新しい作業者",
            "role": "worker",
        }))
        self.assertEqual(result["statusCode"], 201)
        self.assertEqual(result["body"]["user"]["role"], "worker")
        self.assertGreaterEqual(len(result["body"]["temporaryPassword"]), 20)
        create_call = next(call[1] for call in self.cognito.calls if call[0] == "create")
        self.assertEqual(create_call["MessageAction"], "SUPPRESS")
        self.assertEqual(
            create_call["UserAttributes"],
            [{"Name": "email", "Value": "new-worker@invalid.example"}],
        )
        self.assertEqual(self.s3.workers[-1]["role"], "worker")
        self.assertTrue(self.s3.workers[-1]["active"])

    def test_create_saves_employee_number_privately(self):
        result = self.invoke(event("POST /users", body={
            "username": "new-worker", "displayName": "新しい作業者",
            "role": "worker", "employeeNumber": " Y001 ",
        }))
        self.assertEqual(result["statusCode"], 201)
        self.assertEqual(result["body"]["user"]["employeeNumber"], "Y001")
        self.assertEqual(json.loads(self.s3.metadata)["new-worker"], {"employeeNumber": "Y001"})
        self.assertNotIn("employeeNumber", self.s3.workers[-1])
        users = self.invoke(event("GET /users"))["body"]["users"]
        self.assertEqual(next(user for user in users if user["username"] == "new-worker")["employeeNumber"], "Y001")

    def test_create_rejects_invalid_employee_number_before_creating_user(self):
        for value in (None, 42, "x" * 65):
            with self.subTest(value=value):
                result = self.invoke(event("POST /users", body={
                    "username": "new-worker", "displayName": "New",
                    "role": "worker", "employeeNumber": value,
                }))
                self.assertEqual(result["statusCode"], 400)
                self.assertNotIn("new-worker", self.cognito.users)

    def test_create_restores_private_metadata_if_profile_write_fails(self):
        original = {"new-worker": {"employeeNumber": "old", "onLeave": True},
                    "worker-user": {"employeeNumber": "Y010"}}
        self.s3.metadata = json.dumps(original).encode()
        with patch.object(app, "update_profile", side_effect=app.RequestError(503, "failed")):
            result = self.invoke(event("POST /users", body={
                "username": "new-worker", "displayName": "New",
                "role": "worker", "employeeNumber": "Y001",
            }))
        self.assertEqual(result["statusCode"], 503)
        self.assertNotIn("new-worker", self.cognito.users)
        self.assertEqual(json.loads(self.s3.metadata), original)

    def test_create_rolls_back_cognito_if_private_metadata_write_fails(self):
        error = app.ClientError({"Error": {"Code": "AccessDenied"}}, "PutObject")
        original_put = self.s3.put_object

        def deny_metadata(**kwargs):
            if kwargs["Key"] == app.STAFF_METADATA_KEY:
                raise error
            return original_put(**kwargs)

        with patch.object(self.s3, "put_object", side_effect=deny_metadata):
            result = self.invoke(event("POST /users", body={
                "username": "new-worker", "displayName": "New",
                "role": "worker", "employeeNumber": "Y001",
            }))
        self.assertEqual(result["statusCode"], 503)
        self.assertNotIn("new-worker", self.cognito.users)
        self.assertFalse(any(user["name"] == "new-worker" for user in self.s3.workers))

    def test_password_reset_generates_new_temporary_password_and_signs_out(self):
        result = self.invoke(event(
            "POST /users/{username}/temporary-password",
            username="worker-user",
        ))
        self.assertEqual(result["statusCode"], 200)
        call = next(kwargs for name, kwargs in self.cognito.calls if name == "set-password")
        self.assertFalse(call["Permanent"])
        self.assertEqual(call["Password"], result["body"]["temporaryPassword"])
        self.assertIn(
            ("global-sign-out", {"UserPoolId": app.USER_POOL_ID, "Username": "worker-user"}),
            self.cognito.calls,
        )

    def test_last_enabled_admin_cannot_be_demoted_or_disabled(self):
        result = self.invoke(event(
            "PATCH /users/{username}",
            body={"enabled": False},
            username="admin-user",
        ))
        self.assertEqual(result["statusCode"], 409)
        self.assertTrue(self.cognito.users["admin-user"]["Enabled"])
        self.assertIn("admin-user", self.cognito.groups["admin"])

    def test_role_change_updates_cognito_group_and_directory_projection(self):
        self.cognito.groups["admin"].add("second-admin")
        self.cognito.users["second-admin"] = {
            "Username": "second-admin",
            "Enabled": True,
        }
        self.cognito.groups["family"] = set()
        result = self.invoke(event(
            "PATCH /users/{username}",
            body={"role": "family"},
            username="worker-user",
        ))
        self.assertEqual(result["statusCode"], 200)
        self.assertNotIn("worker-user", self.cognito.groups["worker"])
        self.assertIn("worker-user", self.cognito.groups["family"])
        profile = next(item for item in self.s3.workers if item["name"] == "worker-user")
        self.assertEqual(profile["role"], "family")
        self.assertIn(
            ("global-sign-out", {"UserPoolId": app.USER_POOL_ID, "Username": "worker-user"}),
            self.cognito.calls,
        )

    def test_disabling_signs_out_and_retains_retired_profile(self):
        result = self.invoke(event(
            "PATCH /users/{username}",
            body={"enabled": False},
            username="worker-user",
        ))
        self.assertEqual(result["statusCode"], 200)
        self.assertFalse(self.cognito.users["worker-user"]["Enabled"])
        profile = next(item for item in self.s3.workers if item["name"] == "worker-user")
        self.assertEqual(profile["employmentStatus"], "retired")
        self.assertFalse(profile["active"])
        self.assertIn(
            ("global-sign-out", {"UserPoolId": app.USER_POOL_ID, "Username": "worker-user"}),
            self.cognito.calls,
        )

    def test_leave_and_employee_number_are_private_and_survive_reconciliation(self):
        result = self.invoke(event(
            "PATCH /users/{username}",
            body={"employeeNumber": "Y001", "employmentStatus": "on_leave"},
            username="worker-user",
        ))
        self.assertEqual(result["statusCode"], 200)
        self.assertTrue(self.cognito.users["worker-user"]["Enabled"])
        self.assertEqual(result["body"]["user"]["employmentStatus"], "on_leave")
        self.assertNotIn("global-sign-out", [call[0] for call in self.cognito.calls])
        profile = next(item for item in self.s3.workers if item["name"] == "worker-user")
        self.assertFalse(profile["availableForWork"])
        self.assertNotIn("employeeNumber", profile)
        self.assertNotEqual(profile["employmentStatus"], "on_leave")
        users = self.invoke(event("GET /users"))["body"]["users"]
        account = next(item for item in users if item["username"] == "worker-user")
        self.assertEqual((account["employeeNumber"], account["employmentStatus"]), ("Y001", "on_leave"))
        self.assertFalse(next(item for item in self.s3.workers if item["name"] == "worker-user")["availableForWork"])

    def test_enabling_after_retirement_restores_active_not_leave(self):
        for body in ({"employmentStatus": "on_leave"}, {"enabled": False}, {"enabled": True}):
            self.assertEqual(self.invoke(event("PATCH /users/{username}", body=body, username="worker-user"))["statusCode"], 200)
        users = self.invoke(event("GET /users"))["body"]["users"]
        account = next(item for item in users if item["username"] == "worker-user")
        self.assertEqual(account["employmentStatus"], "active")
        self.assertTrue(next(item for item in self.s3.workers if item["name"] == "worker-user")["availableForWork"])

    def test_disabled_account_cannot_be_set_on_leave(self):
        self.cognito.users["worker-user"]["Enabled"] = False
        result = self.invoke(event("PATCH /users/{username}",
                                   body={"employmentStatus": "on_leave"}, username="worker-user"))
        self.assertEqual(result["statusCode"], 400)
        self.assertIsNone(self.s3.metadata)

    def test_leave_applies_to_admin_accounts_without_changing_cognito_access(self):
        result = self.invoke(event("PATCH /users/{username}",
                                   body={"employmentStatus": "on_leave", "employeeNumber": "Y000"},
                                   username="admin-user"))
        self.assertEqual(result["statusCode"], 200)
        self.assertTrue(self.cognito.users["admin-user"]["Enabled"])
        listed = self.invoke(event("GET /users"))
        self.assertEqual(listed["statusCode"], 200)
        account = next(item for item in listed["body"]["users"] if item["username"] == "admin-user")
        self.assertEqual((account["employeeNumber"], account["employmentStatus"]), ("Y000", "on_leave"))
        self.assertFalse(next(item for item in self.s3.workers if item["name"] == "admin-user")["availableForWork"])

    def test_private_metadata_errors_do_not_become_empty_directory(self):
        self.s3.metadata = b'{"worker-user":{"onLeave":"yes"}}'
        self.assertEqual(self.invoke(event("GET /users"))["statusCode"], 503)
        self.s3.metadata = None
        error = app.ClientError({"Error": {"Code": "AccessDenied"}}, "GetObject")
        original = self.s3.get_object

        def deny_metadata(**kwargs):
            if kwargs["Key"] == app.STAFF_METADATA_KEY:
                raise error
            return original(**kwargs)

        with patch.object(self.s3, "get_object", side_effect=deny_metadata):
            self.assertEqual(self.invoke(event("GET /users"))["statusCode"], 503)

    def test_signout_is_attempted_even_when_directory_write_fails(self):
        with patch.object(app, "update_profile", side_effect=app.RequestError(503, "failed")):
            result = self.invoke(event(
                "PATCH /users/{username}",
                body={"enabled": False},
                username="worker-user",
            ))
        self.assertEqual(result["statusCode"], 503)
        self.assertIn(
            ("global-sign-out", {"UserPoolId": app.USER_POOL_ID, "Username": "worker-user"}),
            self.cognito.calls,
        )

    def test_partial_cognito_change_still_attempts_signout(self):
        error = app.ClientError({"Error": {"Code": "InternalErrorException"}}, "AdminDisableUser")
        with patch.object(self.cognito, "admin_disable_user", side_effect=error):
            result = self.invoke(event(
                "PATCH /users/{username}",
                body={"role": "family", "enabled": False},
                username="worker-user",
            ))
        self.assertEqual(result["statusCode"], 502)
        self.assertIn("worker-user", self.cognito.groups["family"])
        self.assertIn(
            ("global-sign-out", {"UserPoolId": app.USER_POOL_ID, "Username": "worker-user"}),
            self.cognito.calls,
        )

    def test_ambiguous_role_is_not_authorized(self):
        self.cognito.groups.setdefault("worker", set()).add("admin-user")
        self.assertEqual(self.invoke(event("GET /users"))["statusCode"], 403)

    def test_role_field_must_be_a_string(self):
        result = self.invoke(event("POST /users", body={
            "username": "new-worker", "displayName": "New", "role": [],
        }))
        self.assertEqual(result["statusCode"], 400)

    def test_concurrent_management_is_rejected_and_lock_is_released(self):
        with app.management_lock():
            result = self.invoke(event("PATCH /users/{username}",
                                       body={"enabled": False}, username="worker-user"))
            self.assertEqual(result["statusCode"], 409)
            self.assertTrue(self.cognito.users["worker-user"]["Enabled"])
        self.assertEqual(self.invoke(event("GET /users"))["statusCode"], 200)

    def test_expired_lock_is_recovered_and_bad_lock_is_not(self):
        self.s3.lock = b'{"id":"stale","expires":1}'
        self.assertEqual(self.invoke(event("GET /users"))["statusCode"], 200)
        self.s3.lock = b'{"expires":NaN}'
        self.assertEqual(self.invoke(event("GET /users"))["statusCode"], 503)

    def test_admin_is_rechecked_after_acquiring_lock(self):
        original_put = self.s3.put_object

        def demote_after_lock(**kwargs):
            result = original_put(**kwargs)
            if kwargs["Key"] == app.LOCK_KEY and kwargs.get("IfNoneMatch"):
                self.cognito.groups["admin"].remove("admin-user")
            return result

        with patch.object(self.s3, "put_object", side_effect=demote_after_lock):
            result = self.invoke(event("PATCH /users/{username}",
                                       body={"enabled": False}, username="worker-user"))
        self.assertEqual(result["statusCode"], 403)
        self.assertTrue(self.cognito.users["worker-user"]["Enabled"])

    def test_release_failure_reports_uncertain_operation(self):
        original_put = self.s3.put_object

        def fail_release(**kwargs):
            if kwargs["Key"] == app.LOCK_KEY and kwargs.get("IfMatch"):
                raise app.ClientError({"Error": {"Code": "AccessDenied"}}, "PutObject")
            return original_put(**kwargs)

        with patch.object(self.s3, "put_object", side_effect=fail_release):
            result = self.invoke(event("POST /users", body={
                "username": "new-worker", "displayName": "New", "role": "worker",
            }))
        self.assertEqual(result["statusCode"], 503)
        self.assertIn("new-worker", self.cognito.users)


if __name__ == "__main__":
    unittest.main()

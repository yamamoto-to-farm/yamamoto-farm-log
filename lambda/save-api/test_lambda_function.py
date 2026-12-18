import io
import json
import unittest
from unittest.mock import patch

import lambda_function as app


class FakeCognito:
    def __init__(self):
        self.enabled = True
        self.groups = ["worker"]

    def admin_get_user(self, **kwargs):
        return {"Enabled": self.enabled, "UserAttributes": [{"Name": "sub", "Value": "subject"}]}

    def admin_list_groups_for_user(self, **kwargs):
        return {"Groups": [{"GroupName": group} for group in self.groups]}


class FakeS3:
    def __init__(self):
        self.objects = {}
        self.versions = {}

    def put_object(self, **kwargs):
        key = kwargs["Key"]
        if (kwargs.get("IfNoneMatch") == "*" and key in self.objects
                or "IfMatch" in kwargs and kwargs["IfMatch"] != f'"{self.versions.get(key, 1)}"'):
            raise app.ClientError({"Error": {"Code": "PreconditionFailed"}}, "PutObject")
        self.objects[kwargs["Key"]] = kwargs["Body"]
        self.versions[key] = self.versions.get(key, 0) + 1

    def get_object(self, **kwargs):
        key = kwargs["Key"]
        if key not in self.objects:
            raise app.ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        return {"Body": io.BytesIO(self.objects[key]), "ETag": f'"{self.versions.get(key, 1)}"'}

    def generate_presigned_url(self, operation, Params, ExpiresIn):
        return "signed-url"


def event(route, body):
    return {
        "routeKey": route,
        "body": json.dumps(body),
        "requestContext": {"authorizer": {"jwt": {"claims": {
            "iss": app.EXPECTED_ISSUER, "client_id": app.CLIENT_ID,
            "token_use": "access", "username": "worker", "sub": "subject",
        }}}},
    }


class SaveApiTests(unittest.TestCase):
    def setUp(self):
        self.cognito = FakeCognito()
        self.s3 = FakeS3()
        for target, value in (("COGNITO", self.cognito), ("S3", self.s3)):
            p = patch.object(app, target, value)
            p.start()
            self.addCleanup(p.stop)

    def invoke(self, route, body):
        return app.lambda_handler(event(route, body), None)

    def test_worker_can_save_diary_and_log_but_not_master_or_site(self):
        for key in ("data/diary/2026/2026-12-01.json", "logs/planting/all.csv",
                    "data/log-index/fertilizer.json", "data/log-index/pesticide.json"):
            result = self.invoke("POST /presign", {"key": key, "contentType": "application/json"})
            self.assertEqual(result["statusCode"], 200, key)
        for key in ("data/workers.json", "data/fields.json",
                    "data/fertilizer/fertilizer-index.json",
                    "data/pesticide/pesticide-index.json",
                    "common/ui.js", "logs/../data/workers.json"):
            result = self.invoke("POST /presign", {"key": key, "contentType": "application/json"})
            self.assertEqual(result["statusCode"], 403, key)

    def test_admin_can_save_master_but_not_worker_projection_or_site(self):
        self.cognito.groups = ["admin"]
        for key, expected in (("data/fields.json", 200), ("data/workers.json", 403), ("index.html", 403)):
            result = self.invoke("POST /save-json", {"path": key, "content": "{}"})
            self.assertEqual(result["statusCode"], expected)

    def test_disabled_or_unassigned_user_cannot_save(self):
        self.cognito.enabled = False
        self.assertEqual(self.invoke("POST /append", {"type": "planting", "line": "x"})["statusCode"], 403)
        self.cognito.enabled = True
        self.cognito.groups = []
        self.assertEqual(self.invoke("POST /append", {"type": "planting", "line": "x"})["statusCode"], 403)

    def test_worker_cannot_edit_family_plan(self):
        body = {"key": "data/work-plan/2026-12.json", "contentType": "application/json"}
        self.assertEqual(self.invoke("POST /presign", body)["statusCode"], 403)
        self.cognito.groups = ["family"]
        self.assertEqual(self.invoke("POST /presign", body)["statusCode"], 200)

    def test_append_adds_rows_and_rejects_traversal(self):
        for line in ("first", "second"):
            self.assertEqual(self.invoke("POST /append", {"type": "planting", "line": line})["statusCode"], 200)
        self.assertEqual(self.s3.objects["logs/planting/all.csv"], b"first\nsecond")
        self.assertEqual(self.invoke("POST /append", {"type": "../data", "line": "x"})["statusCode"], 400)

    def test_weight_replacement_rejects_stale_revision_and_unconditional_writes(self):
        self.s3.objects[app.WEIGHT_KEY] = b"shippingDate,bins\n2026-12-01,1"
        self.s3.versions[app.WEIGHT_KEY] = 1
        first = json.loads(self.invoke("POST /append", {"operation": "read-weight"})["body"])
        self.assertEqual(first["content"], "shippingDate,bins\n2026-12-01,1")
        body = {"operation": "replace-weight", "revision": first["revision"], "content": "header\nnew"}
        self.assertEqual(self.invoke("POST /append", body)["statusCode"], 200)
        self.assertEqual(self.invoke("POST /append", body)["statusCode"], 409)
        self.assertEqual(self.s3.objects[app.WEIGHT_KEY], b"header\nnew")
        self.assertEqual(self.invoke("POST /presign", {
            "key": app.WEIGHT_KEY, "contentType": "application/octet-stream",
        })["statusCode"], 403)
        self.assertEqual(self.invoke("POST /append", {"type": "weight", "line": "old"})["statusCode"], 403)
        self.assertEqual(self.invoke("POST /save-json", {
            "path": app.WEIGHT_KEY, "content": "{}",
        })["statusCode"], 403)

    def test_weight_requires_existing_file_and_valid_replacement(self):
        self.assertEqual(self.invoke("POST /append", {"operation": "read-weight"})["statusCode"], 404)
        self.assertEqual(self.invoke("POST /append", {
            "operation": "replace-weight", "revision": "", "content": "header",
        })["statusCode"], 400)
        self.assertNotIn(app.WEIGHT_KEY, self.s3.objects)

    def outlook_request(self, ref="lot-A", revision=0):
        return {"path": app.OUTLOOK_KEY, "plantingRef": ref, "revision": revision, "outlook": {
            "checkedDate": "2026-01-01", "status": "good", "memo": "crop note",
            "months": [{"month": "2026-12", "week": 3, "remainingUnits": 20},
                       {"month": "2027-01", "week": None, "remainingUnits": None}],
        }}

    def test_outlooks_require_family_role_and_use_a_dedicated_versioned_save(self):
        body = self.outlook_request()
        self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 403)
        self.cognito.groups = ["family"]
        result = self.invoke("POST /save-json", body)
        self.assertEqual(result["statusCode"], 200)
        self.assertEqual(json.loads(result["body"])["outlook"]["revision"], 1)
        self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 409)
        self.assertEqual(self.invoke("POST /presign", {
            "key": app.OUTLOOK_KEY, "contentType": "application/json",
        })["statusCode"], 403)
        self.assertEqual(self.invoke("POST /save-json", {
            "path": app.OUTLOOK_KEY, "content": "{}",
        })["statusCode"], 400)
        self.assertEqual(list(self.s3.objects), [app.OUTLOOK_KEY])

    def test_outlook_save_merges_other_lots_and_preserves_null_and_zero(self):
        self.cognito.groups = ["admin"]
        self.assertEqual(self.invoke("POST /save-json", self.outlook_request())["statusCode"], 200)
        body = self.outlook_request("lot-B")
        body["outlook"]["months"][0]["remainingUnits"] = 0
        self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 200)
        document = json.loads(self.s3.objects[app.OUTLOOK_KEY])
        self.assertEqual(document["lots"]["lot-A"]["months"][0]["remainingUnits"], 20)
        self.assertEqual(document["lots"]["lot-B"]["months"][0]["remainingUnits"], 0)
        self.assertIsNone(document["lots"]["lot-B"]["months"][1]["remainingUnits"])

    def test_outlook_validation_and_corrupt_file_never_overwrite_data(self):
        self.cognito.groups = ["family"]
        for field, value in (("checkedDate", "2026-02-30"), ("checkedDate", "9999-12-31"),
                             ("status", "invalid"), ("memo", "a" * 1001)):
            body = self.outlook_request()
            body["outlook"][field] = value
            self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 400)
        for value in (-1, True, 1.5, "12", 9007199254740992):
            body = self.outlook_request()
            body["outlook"]["months"][0]["remainingUnits"] = value
            self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 400)
        body = self.outlook_request()
        body["outlook"]["months"].append(body["outlook"]["months"][0].copy())
        self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 400)
        body = self.outlook_request()
        body["outlook"]["status"] = "finished"
        self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 400)
        body["outlook"]["months"] = []
        self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 200)
        body = self.outlook_request("lot-B")
        body["outlook"]["memo"] = "\U0001f331" * 501
        self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 400)
        self.s3.objects[app.OUTLOOK_KEY] = b'{"wrong":"shape"}'
        self.assertEqual(self.invoke("POST /save-json", self.outlook_request())["statusCode"], 500)
        self.assertEqual(self.s3.objects[app.OUTLOOK_KEY], b'{"wrong":"shape"}')

    def test_outlook_conditional_retry_keeps_a_concurrently_saved_other_lot(self):
        self.cognito.groups = ["family"]
        original_put = self.s3.put_object
        first = True

        def concurrent_put(**kwargs):
            nonlocal first
            if first:
                first = False
                other = self.outlook_request("lot-B")
                app.save_planting_outlook(other)
            return original_put(**kwargs)

        with patch.object(self.s3, "put_object", side_effect=concurrent_put):
            result = self.invoke("POST /save-json", self.outlook_request())
        self.assertEqual(result["statusCode"], 200)
        self.assertEqual(set(json.loads(self.s3.objects[app.OUTLOOK_KEY])["lots"]), {"lot-A", "lot-B"})

    def test_outlook_total_reference_is_saved_and_monthly_overallocation_is_rejected(self):
        self.cognito.groups = ["family"]
        body = self.outlook_request()
        for invalid in (-1, True, 1.5, "40", 9007199254740992, 19):
            body["outlook"]["estimatedTotalUnits"] = invalid
            self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 400)
        self.assertNotIn(app.OUTLOOK_KEY, self.s3.objects)
        body["outlook"]["estimatedTotalUnits"] = 40
        result = self.invoke("POST /save-json", body)
        self.assertEqual(result["statusCode"], 200)
        self.assertEqual(json.loads(result["body"])["outlook"]["estimatedTotalUnits"], 40)
        self.assertEqual(json.loads(self.s3.objects[app.OUTLOOK_KEY])["lots"]["lot-A"]["estimatedTotalUnits"], 40)
        before = self.s3.objects[app.OUTLOOK_KEY]
        body["revision"] = 1
        body["outlook"]["months"][1]["remainingUnits"] = 21
        self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 400)
        self.assertEqual(self.s3.objects[app.OUTLOOK_KEY], before)
        body["outlook"]["estimatedTotalUnits"] = 0
        for row in body["outlook"]["months"]:
            row["remainingUnits"] = 0
        self.assertEqual(self.invoke("POST /save-json", body)["statusCode"], 200)


if __name__ == "__main__":
    unittest.main()

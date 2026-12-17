"""Offline end-to-end LINE registration, authorization and delivery state tests."""

import base64
import copy
import hashlib
import hmac
import importlib.util
import io
import json
import os
import sys
import types
import unittest
import uuid
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import MagicMock, patch
from urllib.error import HTTPError, URLError


class ClientError(Exception):
    def __init__(self, code):
        self.response = {"Error": {"Code": code}}


s3, ssm = MagicMock(), MagicMock()
root = Path(__file__).resolve().parents[1]


def load(name, file):
    spec = importlib.util.spec_from_file_location(name, file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


with patch.dict(sys.modules, {
    "boto3": types.SimpleNamespace(client=lambda service: s3 if service == "s3" else ssm),
    "botocore": types.ModuleType("botocore"),
    "botocore.exceptions": types.SimpleNamespace(ClientError=ClientError),
}):
    core = load("work_plans", root / "shift-api" / "lambda_function.py")
    webhook = load("line_webhook", root / "line-test" / "lambda_function.py")
    with patch.dict(sys.modules, {"work_plans": core, "line_webhook": webhook}):
        api = load("line_api", Path(__file__).with_name("lambda_function.py"))


DATE = "2026-11-05"
UID = "U" + "1" * 32
OTHER = "U" + "2" * 32
ADMIN_UID = "U" + "3" * 32
NAMES = ["Part A", "Part B"]


def plan():
    return {
        "id": "p1", "source": "direct", "names": NAMES, "recipients": NAMES,
        "kind": "2", "reporter": "Part A", "off": False, "off_reason": "",
        "memo": "", "manual_text": False, "message": "",
        "attendance": {name: [{"start": "08:00", "end": "12:00"}] for name in NAMES},
        "blocks": [{"task": "Work", "start": "08:00", "end": "12:00", "fields": ["Field"],
                    "field": "Field", "shed": False,
                    "participation": {name: [{"start": "08:00", "end": "12:00"}] for name in NAMES}}],
        "updated_at": "2026-11-04T09:00:00+00:00", "updated_by": "admin",
    }


class LineApiTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {"SHIFT_BUCKET": "private", "WORKERS_BUCKET": "public"})
        self.env.start()
        self.addCleanup(self.env.stop)
        s3.reset_mock(return_value=True, side_effect=True)
        ssm.reset_mock(return_value=True, side_effect=True)
        self.objects, self.versions = {}, {}

        def get(Bucket, Key):
            target = (Bucket, Key)
            if target not in self.objects:
                raise ClientError("NoSuchKey")
            return {"Body": io.BytesIO(self.objects[target]), "ETag": self.versions[target]}

        def put(Bucket, Key, Body, **kwargs):
            target = (Bucket, Key)
            if kwargs.get("IfNoneMatch") == "*" and target in self.objects:
                raise ClientError("PreconditionFailed")
            if "IfMatch" in kwargs and kwargs["IfMatch"] != self.versions.get(target):
                raise ClientError("PreconditionFailed")
            self.objects[target] = Body
            self.versions[target] = '"' + hashlib.md5(Body).hexdigest() + '"'
            return {"ETag": self.versions[target]}

        s3.get_object.side_effect, s3.put_object.side_effect = get, put
        ssm.get_parameter.return_value = {"Parameter": {"Value": "secret"}}
        self.store("public", "data/workers.json", [
            {"name": "a", "display": NAMES[0], "role": "worker"},
            {"name": "b", "display": NAMES[1], "role": "worker"},
            {"name": "family", "display": "Family", "role": "family"},
        ])
        self.current = plan()
        self.save_plans()
        self.claims = {
            "token_use": "access", "client_id": core.CLIENT_ID, "iss": core.ISSUER,
            "scope": "openid", "sub": "admin", "cognito:groups": "[admin]",
        }
        self.network = patch.object(api, "line_request", return_value={})
        self.line = self.network.start()
        self.addCleanup(self.network.stop)
        self.service = api.Service()

    def store(self, bucket, key, value):
        raw = json.dumps(value).encode()
        self.objects[bucket, key] = raw
        self.versions[bucket, key] = '"' + hashlib.md5(raw).hexdigest() + '"'

    def get(self, bucket, key):
        return json.loads(self.objects[bucket, key])

    def save_plans(self):
        plans = {"p1": copy.deepcopy(self.current)}
        self.store("private", f"shift/work-plans/{DATE}.json", {
            "date": DATE, "plans": plans, "people": core.project_work_plans(plans),
            "communications": [], "updated_at": self.current["updated_at"],
        })

    def call(self, action=None, body=None, claims=None):
        event = {
            "routeKey": ("POST" if action else "GET") + " /line/manage",
            "requestContext": {"authorizer": {"jwt": {"claims": self.claims if claims is None else claims}}},
            "queryStringParameters": {"date": DATE},
            "body": json.dumps({**(body or {}), "action": action}),
        }
        result = api.lambda_handler(event, None)
        return result["statusCode"], json.loads(result["body"])

    def signed(self, text, uid=UID, source_type="user", event_type="message", reply_token=None):
        item = {
            "type": event_type, "source": {"type": source_type, "userId": uid},
            **({"postback": {"data": text}} if event_type == "postback"
               else {"message": {"type": "text", "text": text}}),
        }
        if reply_token is not None:
            item["replyToken"] = reply_token
        raw = json.dumps({"events": [item]}).encode()
        return {
            "version": "2.0", "routeKey": "POST /line/webhook", "rawPath": "/line/webhook",
            "requestContext": {"http": {"method": "POST"}},
            "headers": {"x-line-signature": base64.b64encode(
                hmac.new(b"secret", raw, hashlib.sha256).digest()).decode()},
            "body": raw.decode(),
        }

    def receive(self, text, **kwargs):
        result = api.lambda_handler(self.signed(text, **kwargs), None)
        return result["statusCode"], json.loads(result["body"])

    def approve(self, worker="a", uid=UID):
        status, issued = self.call("issue", {"worker": worker})
        self.assertEqual(status, 200)
        self.line.return_value = {"displayName": "LINE Person"}
        self.assertEqual(self.receive(issued["registration_message"], uid=uid)[0], 200)
        state = self.call()[1]
        member = next(member for member in state["members"] if member["worker"] == worker)
        self.assertFalse(member["linked"])
        self.assertEqual(self.call("approve", {
            "worker": worker, "pending_id": member["pending"]["id"],
        })[0], 200)
        self.line.return_value = {}

    def prepare(self):
        status, job = self.call("prepare", {
            "date": DATE, "names": NAMES, "message": "Test message",
            "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}],
        })
        self.assertEqual(status, 200, job)
        return job

    def ready(self):
        self.approve("a", UID)
        self.approve("b", OTHER)
        self.line.reset_mock()
        return self.prepare()

    def send(self, job, name=NAMES[0]):
        return self.call("send", {"date": DATE, "job_id": job["id"], "name": name})

    def test_template_history_pages_by_attempt_time_even_when_record_dates_differ(self):
        prefix = "shift/line/deliveries/"
        days = ["2026-10-01", "2026-11-19"]
        keys = [f"{prefix}{date}.json" for date in days]
        base = 1795046400
        saved = [{}, {}]
        for i in range(13):
            slot = i % 2
            jid = str(uuid.UUID(int=i + 1))
            saved[slot][jid] = {
                "id": jid, "date": days[slot], "message": f"Message {i}", "names": [NAMES[0]],
                "created_at": "2026-11-19T00:00:00+00:00", "kind": "template" if i < 12 else "plan",
                "title": f"Title {i}", "targets": [], "closed": False, "recorded": True,
                "ack_enabled": True, "results": {NAMES[0]: {
                    "status": "accepted", "first_attempt": base + i // 2, "user_id": UID,
                    "retry_key": str(uuid.UUID(int=100 + i)), "confirmed_at": "2026-11-20T08:00:00+00:00",
                }},
            }
        for key, jobs in zip(keys, saved):
            self.store("private", key, {"jobs": jobs})
        mod = datetime.fromtimestamp(base + 60, timezone.utc)
        s3.get_paginator.return_value.paginate.return_value = [
            {"Contents": [{"Key": key, "LastModified": mod}]} for key in keys
        ]
        code, first = self.call("template_history")
        self.assertEqual(code, 200)
        self.assertEqual([job["title"] for job in first["jobs"]], [f"Title {i}" for i in range(11, 1, -1)])
        self.assertEqual({job["date"] for job in first["jobs"]}, set(days))
        result = first["jobs"][0]["results"][NAMES[0]]
        self.assertIn("confirmed_at", result)
        self.assertNotIn("user_id", result)
        self.assertNotIn("retry_key", result)
        code, second = self.call("template_history", {"before": first["next_cursor"]})
        self.assertEqual(code, 200)
        self.assertEqual([job["title"] for job in second["jobs"]], ["Title 1", "Title 0"])
        self.assertIsNone(second["next_cursor"])
        s3.get_paginator.return_value.paginate.assert_called_with(Bucket="private", Prefix=prefix)
        self.line.assert_not_called()

    def test_template_history_rejects_bad_cursor_and_unauthorized_access_before_listing(self):
        self.assertEqual(self.call("template_history", {"before": {"at": True, "id": "bad"}})[0], 400)
        self.assertEqual(self.call("template_history", claims={**self.claims, "cognito:groups": "[worker]"})[0], 403)
        s3.get_paginator.assert_not_called()

    def test_ack_reply_is_sent_only_once_after_the_first_confirmation_is_saved(self):
        job = self.ready()
        self.assertEqual(self.send(job)[0], 200)
        data = f"ack={DATE}/{job['id']}"
        self.line.reset_mock()
        self.assertEqual(self.receive(data, uid=OTHER, event_type="postback", reply_token="not-yet-sent")[0], 200)
        self.line.assert_not_called()

        def verify_saved(path, body):
            result = self.call()[1]["jobs"][0]["results"][NAMES[0]]
            self.assertIn("confirmed_at", result)
            return {}

        self.line.side_effect = verify_saved
        for token in ("first-token", "first-token", "another-tap-token"):
            self.assertEqual(self.receive(data, event_type="postback", reply_token=token)[0], 200)
        self.line.assert_called_once_with("message/reply", {
            "replyToken": "first-token",
            "messages": [{"type": "text", "text": "確認を受け付けました。"}],
        })

    def test_ack_reply_failure_is_logged_without_losing_or_repeating_confirmation(self):
        job = self.ready()
        self.assertEqual(self.send(job)[0], 200)
        data = f"ack={DATE}/{job['id']}"
        self.line.reset_mock()
        self.line.side_effect = URLError("offline")
        with self.assertLogs(api.LOGGER, level="WARNING") as logs:
            self.assertEqual(self.receive(data, event_type="postback", reply_token="first-token")[0], 200)
        self.assertIn("acknowledgement reply", logs.output[0])
        first = self.call()[1]["jobs"][0]["results"][NAMES[0]]["confirmed_at"]
        self.assertEqual(self.receive(data, event_type="postback", reply_token="another-token")[0], 200)
        self.assertEqual(self.call()[1]["jobs"][0]["results"][NAMES[0]]["confirmed_at"], first)
        self.assertEqual(self.line.call_count, 1)

    def test_template_family_delivery_confirms_only_the_sent_job_and_recipient(self):
        self.approve("family", UID)
        self.line.reset_mock()
        request = {"date": DATE, "title": "Shift reminder", "message": "Test only", "names": ["Family"]}
        status, first = self.call("prepare_template", request)
        self.assertEqual(status, 200)
        self.assertEqual(first["kind"], "template")
        self.assertTrue(first["ack_enabled"])
        self.line.assert_not_called()
        data = f"ack={DATE}/{first['id']}"
        self.assertEqual(self.receive(data, event_type="postback")[0], 200)
        self.assertNotIn("confirmed_at", self.call()[1]["jobs"][0]["results"]["Family"])
        status, sent = self.send(first, "Family")
        self.assertEqual(status, 200)
        self.assertTrue(sent["recorded"])
        path, envelope, _ = self.line.call_args.args
        self.assertEqual(path, "message/push")
        self.assertEqual(envelope["to"], UID)
        self.assertEqual(envelope["messages"][0], {"type": "text", "text": "Test only"})
        self.assertEqual(envelope["messages"][1]["contents"]["body"]["contents"][0]["action"]["data"], data)
        self.assertEqual(self.get("private", f"shift/work-plans/{DATE}.json")["communications"], [])
        self.receive(data, uid=OTHER, event_type="postback")
        self.assertNotIn("confirmed_at", self.call()[1]["jobs"][0]["results"]["Family"])
        self.receive(data, event_type="postback")
        at = self.call()[1]["jobs"][0]["results"]["Family"]["confirmed_at"]
        second = self.call("prepare_template", {**request, "confirm_resend": True})[1]
        self.send(second, "Family")
        self.receive(data, event_type="postback")
        first_result, second_result = [job["results"]["Family"] for job in self.call()[1]["jobs"]]
        self.assertEqual(first_result["confirmed_at"], at)
        self.assertNotIn("confirmed_at", second_result)
        self.assertNotIn("user_id", first_result)

    def test_template_resend_checks_exact_body_and_only_accepted_recipients(self):
        self.approve("a", UID)
        self.approve("b", OTHER)
        request = {"date": DATE, "title": "Shift reminder", "message": "Original", "names": NAMES}
        status, original = self.call("prepare_template", request)
        self.assertEqual(status, 200)
        different = self.call("prepare_template", {**request, "message": "Different"})
        self.assertEqual(different[0], 200)
        self.assertNotEqual(different[1]["id"], original["id"])
        self.assertEqual(self.call("prepare_template", {**request, "title": "Renamed"})[1]["id"], original["id"])
        self.assertEqual(self.call("prepare_template", {**request, "names": [NAMES[0]]})[0], 409)
        self.assertEqual(self.send(original, NAMES[0])[0], 200)
        self.assertEqual(self.call("close", {"date": DATE, "job_id": original["id"], "confirm": True})[0], 200)
        status, error = self.call("prepare_template", request)
        self.assertEqual(status, 409)
        self.assertIn(NAMES[0], error["message"])
        self.assertNotIn(NAMES[1], error["message"])
        self.assertEqual(self.call("prepare_template", {**request, "names": [NAMES[1]]})[0], 200)

    def test_plan_confirmation_during_pending_response_preserves_acceptance_and_snapshot(self):
        job = self.ready()
        def push(path, envelope, retry_key):
            data = envelope["messages"][1]["contents"]["body"]["contents"][0]["action"]["data"]
            self.assertEqual(self.receive(data, uid=envelope["to"], event_type="postback")[0], 200)
            return {}
        self.line.side_effect = push
        self.assertEqual(self.send(job)[0], 200)
        status, sent = self.send(job, NAMES[1])
        self.assertEqual(status, 200)
        self.assertTrue(sent["recorded"])
        for result in sent["results"].values():
            self.assertEqual(result["status"], "accepted")
            self.assertIn("confirmed_at", result)
        self.assertEqual(len(self.get("private", f"shift/work-plans/{DATE}.json")["communications"]), 1)

    def test_delivery_preserves_task_memo_in_the_sent_snapshot(self):
        self.current["blocks"][0]["memo"] = "株元に注意"
        self.save_plans()
        job = self.ready()
        self.assertEqual(self.send(job)[0], 200)
        status, result = self.send(job, NAMES[1])
        self.assertEqual(status, 200, result)
        self.assertTrue(result["recorded"])
        record = self.get("private", f"shift/work-plans/{DATE}.json")
        self.assertEqual(record["plans"]["p1"]["blocks"][0]["memo"], "株元に注意")
        self.assertEqual(record["communications"][0]["plan"]["blocks"][0]["memo"], "株元に注意")

    def test_auth_is_checked_and_worker_is_rejected(self):
        for claims, expected in (({}, 401), ({**self.claims, "token_use": "id"}, 401),
                                 ({**self.claims, "cognito:groups": "[worker]"}, 403)):
            self.assertEqual(self.call("issue", {"worker": "a"}, claims)[0], expected)
        self.assertNotIn(("private", "shift/line/links.json"), self.objects)
        self.assertEqual(self.call(claims={**self.claims, "cognito:groups": "[family]"})[0], 200)

    def test_webhook_signature_and_ordinary_messages(self):
        event = self.signed("hello")
        event["body"] = "tampered"
        self.assertEqual(api.lambda_handler(event, None)["statusCode"], 401)
        self.assertEqual(self.receive("hello")[0], 200)
        self.assertNotIn(("private", "shift/line/links.json"), self.objects)
        self.line.assert_not_called()

    def test_registration_needs_approval_and_public_state_hides_ids_and_hash(self):
        self.approve()
        status, state = self.call()
        self.assertEqual(status, 200)
        raw = json.dumps(state)
        self.assertNotIn(UID, raw)
        self.assertNotIn("code_hash", raw)
        self.assertTrue(state["members"][0]["linked"])
        self.assertEqual(self.call("issue", {"worker": "a"})[0], 409)

    def test_wrong_code_expiry_group_and_duplicate_identity(self):
        self.assertEqual(self.receive("LINK wrong")[0], 403)
        _, issued = self.call("issue", {"worker": "a"})
        self.assertEqual(self.receive(issued["registration_message"], source_type="group")[0], 400)
        with patch.object(api.time, "time", return_value=time_far_future()):
            self.assertEqual(self.receive(issued["registration_message"])[0], 409)
        self.approve()
        _, second = self.call("issue", {"worker": "b"})
        self.assertEqual(self.receive(second["registration_message"])[0], 409)
        self.assertEqual(self.call("approve", {"worker": "b", "pending_id": "wrong"})[0], 409)

    def test_reissue_invalidates_old_code_and_rejects_pending_replacement(self):
        _, first = self.call("issue", {"worker": "a"})
        _, second = self.call("issue", {"worker": "a"})
        self.assertEqual(self.receive(first["registration_message"])[0], 403)
        self.line.return_value = {"displayName": "Person"}
        self.assertEqual(self.receive(second["registration_message"])[0], 200)
        self.assertEqual(self.receive(second["registration_message"])[0], 200)
        self.assertEqual(self.receive(second["registration_message"], uid=OTHER)[0], 409)

    def test_cannot_send_unapproved_or_unregistered(self):
        self.assertEqual(self.call("prepare", {
            "date": DATE, "names": NAMES, "message": "Text",
            "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}],
        })[0], 409)
        self.line.assert_not_called()

    def test_prepare_is_idempotent_and_requires_complete_current_plans(self):
        job = self.ready()
        self.assertEqual(self.prepare()["id"], job["id"])
        self.current["updated_at"] = "2026-11-04T10:00:00+00:00"
        self.save_plans()
        self.assertEqual(self.call("prepare", {
            "date": DATE, "names": NAMES, "message": "Text",
            "targets": [{"id": "p1", "plan_revision": "2026-11-04T09:00:00+00:00"}],
        })[0], 409)

    def test_per_person_results_only_record_sent_history_after_all_accepted(self):
        job = self.ready()
        status, first = self.send(job)
        self.assertEqual(status, 200, first)
        self.assertEqual(first["results"][NAMES[0]]["status"], "accepted")
        self.assertEqual(first["results"][NAMES[1]]["status"], "ready")
        self.assertFalse(first["recorded"])
        status, final = self.send(job, NAMES[1])
        self.assertEqual(status, 200, final)
        self.assertTrue(final["recorded"])
        saved = self.get("private", f"shift/work-plans/{DATE}.json")
        self.assertEqual(len(saved["communications"]), 1)
        self.assertEqual(saved["communications"][0]["status"], "sent")
        self.assertEqual(saved["communications"][0]["recipients"], NAMES)
        self.assertEqual(self.line.call_count, 2)
        self.send(job)
        self.assertEqual(self.line.call_count, 2)

    def test_partial_failure_retry_skips_accepted_people_and_reuses_key(self):
        job = self.ready()
        self.send(job)
        self.line.side_effect = HTTPError("url", 429, "quota", {}, io.BytesIO())
        status, failed = self.send(job, NAMES[1])
        self.assertEqual(status, 200)
        self.assertEqual(failed["results"][NAMES[1]]["status"], "failed")
        retry = self.line.call_args.args[2]
        self.line.side_effect = None
        self.send(job)
        status, final = self.send(job, NAMES[1])
        self.assertEqual(status, 200, final)
        self.assertTrue(final["recorded"])
        self.assertEqual(self.line.call_args.args[2], retry)

    def test_timeout_remains_unknown_and_cannot_be_closed(self):
        job = self.ready()
        self.line.side_effect = URLError("timeout")
        _, result = self.send(job)
        self.assertEqual(result["results"][NAMES[0]]["status"], "unknown")
        retry = self.line.call_args.args[2]
        self.assertEqual(self.call("close", {"date": DATE, "job_id": job["id"], "confirm": True})[0], 409)
        self.current["updated_at"] = "2026-11-04T10:00:00+00:00"
        self.save_plans()
        self.line.side_effect = HTTPError("url", 409, "accepted",
                                         {"x-line-accepted-request-id": "old"}, io.BytesIO())
        _, result = self.send(job)
        self.assertEqual(result["results"][NAMES[0]]["status"], "accepted")
        self.assertEqual(self.line.call_args.args[2], retry)
        self.assertEqual(self.send(job, NAMES[1])[0], 409)

    def test_retry_expiry_never_sends_with_new_key(self):
        job = self.ready()
        self.line.side_effect = TimeoutError()
        self.send(job)
        self.line.reset_mock()
        with patch.object(api.time, "time", return_value=time_far_future()):
            self.assertEqual(self.send(job)[0], 409)
        self.line.assert_not_called()

    def test_unlink_block_and_plan_changes_stop_unsent_messages(self):
        job = self.ready()
        self.assertEqual(self.call("unlink", {"worker": "a", "confirm": True})[0], 200)
        self.assertEqual(self.send(job)[0], 409)
        self.line.assert_not_called()

    def test_unfollow_disables_approved_recipient(self):
        job = self.ready()
        self.assertEqual(self.receive("", event_type="unfollow")[0], 200)
        self.assertTrue(self.call()[1]["members"][0]["blocked"])
        self.assertEqual(self.send(job)[0], 409)

    def test_cas_conflict_before_send_never_calls_line(self):
        job = self.ready()
        s3.put_object.side_effect = ClientError("PreconditionFailed")
        self.assertEqual(self.send(job)[0], 409)
        self.line.assert_not_called()

    def test_missing_ssm_or_s3_permissions_return_error_not_success(self):
        s3.get_object.side_effect = ClientError("AccessDenied")
        self.assertEqual(self.call()[0], 500)

    def test_lost_result_write_can_be_recovered_without_changing_retry_key(self):
        job = self.ready()
        original_put = s3.put_object.side_effect
        count = 0

        def fail_result(**kwargs):
            nonlocal count
            count += 1
            if count == 2:
                raise ClientError("AccessDenied")
            return original_put(**kwargs)

        s3.put_object.side_effect = fail_result
        self.assertEqual(self.send(job)[0], 500)
        retry = self.line.call_args.args[2]
        s3.put_object.side_effect = original_put
        self.line.side_effect = HTTPError("url", 409, "accepted",
                                         {"x-line-accepted-request-id": "old"}, io.BytesIO())
        _, recovered = self.send(job)
        self.assertEqual(recovered["results"][NAMES[0]]["status"], "accepted")
        self.assertEqual(self.line.call_args.args[2], retry)

    def test_history_recovery_does_not_send_again(self):
        job = self.ready()
        self.send(job)
        with patch.object(api.Service, "record_history", side_effect=core.RequestError(409, "conflict")):
            self.assertEqual(self.send(job, NAMES[1])[0], 409)
        calls = self.line.call_count
        status, recovered = self.send(job)
        self.assertEqual(status, 200, recovered)
        self.assertTrue(recovered["recorded"])
        self.assertEqual(self.line.call_count, calls)

    def test_changed_text_cannot_replace_outstanding_job(self):
        self.ready()
        self.assertEqual(self.call("prepare", {
            "date": DATE, "names": NAMES, "message": "Different text",
            "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}],
        })[0], 409)

    def test_5000_utf16_limit(self):
        self.ready()
        self.assertEqual(self.call("prepare", {
            "date": DATE, "names": NAMES, "message": "\U0001f600" * 2501,
            "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}],
        })[0], 400)

    def test_family_can_register_approve_and_receive_without_changing_role(self):
        self.assertIn("family", [member["worker"] for member in self.call()[1]["members"]])
        self.approve("family")
        self.current = {
            **self.current, "names": ["Family"], "recipients": ["Family"], "kind": "1",
            "reporter": "", "attendance": {"Family": [{"start": "08:00", "end": "12:00"}]},
            "blocks": [{**self.current["blocks"][0],
                        "participation": {"Family": [{"start": "08:00", "end": "12:00"}]}}],
        }
        self.current = core.validate_work_plan(self.current) | {
            "id": "p1", "updated_at": "2026-11-04T09:00:00+00:00", "updated_by": "admin"}
        self.save_plans()
        self.line.reset_mock()
        status, job = self.call("prepare", {
            "date": DATE, "names": ["Family"], "message": "Family work notice",
            "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}],
        })
        self.assertEqual(status, 200, job)
        status, delivered = self.send(job, "Family")
        self.assertEqual(status, 200, delivered)
        self.assertTrue(delivered["recorded"])
        self.assertEqual(self.line.call_args.args[1]["to"], UID)
        self.assertEqual(self.get("public", "data/workers.json")[2]["role"], "family")

    def test_only_admin_can_manage_admin_registration_without_changing_send_recipients(self):
        master = self.get("public", "data/workers.json")
        master[2]["active"] = False
        master.append({"name": "admin", "display": "Admin", "role": "admin"})
        self.store("public", "data/workers.json", master)
        self.assertEqual([member["worker"] for member in self.call()[1]["members"]], ["a", "b", "admin"])
        self.assertEqual(self.call("issue", {"worker": "family"})[0], 400)
        family = {**self.claims, "cognito:groups": "[family]"}
        self.assertEqual(self.call("issue", {"worker": "admin"}, claims=family)[0], 403)
        self.approve("admin", ADMIN_UID)
        self.assertEqual(self.call("unlink", {"worker": "admin", "confirm": True}, claims=family)[0], 403)
        self.assertEqual(self.call("prepare_template", {
            "date": DATE, "title": "test", "message": "test", "names": ["Admin"],
        })[0], 409)
        self.assertEqual(self.get("public", "data/workers.json")[-1]["role"], "admin")

    def test_confirmed_plan_notifies_admin_once_without_exposing_line_identifiers(self):
        master = self.get("public", "data/workers.json")
        master.append({"name": "admin", "display": "Admin", "role": "admin"})
        self.store("public", "data/workers.json", master)
        self.approve("admin", ADMIN_UID)
        job = self.ready()
        self.assertEqual(self.send(job)[0], 200)
        self.line.reset_mock()
        for token in ("first", "second"):
            self.assertEqual(self.receive(f"ack={DATE}/{job['id']}", event_type="postback", reply_token=token)[0], 200)
        self.assertEqual(self.line.call_count, 2)
        self.assertEqual(self.line.call_args_list[0].args[0], "message/reply")
        path, body, retry_key = self.line.call_args_list[1].args
        self.assertEqual(path, "message/push")
        self.assertEqual(body["to"], ADMIN_UID)
        self.assertEqual(body["messages"][0]["text"], f"{NAMES[0]}さんが{DATE}の作業連絡を確認しました。")
        self.assertTrue(uuid.UUID(retry_key))
        public = self.call()[1]["jobs"][0]["results"][NAMES[0]]
        self.assertEqual(public["admin_notification"]["targets"][0]["status"], "accepted")
        self.assertNotIn(ADMIN_UID, json.dumps(public))
        self.assertNotIn(retry_key, json.dumps(public))

    def test_notification_failure_preserves_confirmation_and_retries_with_same_key(self):
        master = self.get("public", "data/workers.json")
        master.append({"name": "admin", "display": "Admin", "role": "admin"})
        self.store("public", "data/workers.json", master)
        self.approve("admin", ADMIN_UID)
        job = self.ready()
        self.send(job)
        self.line.reset_mock()
        self.line.side_effect = URLError("offline")
        self.assertEqual(self.receive(f"ack={DATE}/{job['id']}", event_type="postback")[0], 200)
        retry = self.line.call_args.args[2]
        result = self.call()[1]["jobs"][0]["results"][NAMES[0]]
        self.assertIn("confirmed_at", result)
        self.assertEqual(result["admin_notification"]["targets"][0]["status"], "unknown")
        request = {"date": DATE, "job_id": job["id"], "name": NAMES[0]}
        self.assertEqual(self.call("notify_confirmation", request, claims={**self.claims, "cognito:groups": "[family]"})[0], 403)
        self.line.side_effect = HTTPError("url", 409, "accepted",
                                         {"x-line-accepted-request-id": "old"}, io.BytesIO())
        status, updated = self.call("notify_confirmation", request)
        self.assertEqual(status, 200)
        self.assertEqual(self.line.call_args.args[2], retry)
        self.assertEqual(updated["results"][NAMES[0]]["admin_notification"]["targets"][0]["status"], "accepted")
        count = self.line.call_count
        self.call("notify_confirmation", request)
        self.assertEqual(self.line.call_count, count)

    def test_missing_admin_can_be_registered_then_notification_retried(self):
        job = self.ready()
        self.send(job)
        self.receive(f"ack={DATE}/{job['id']}", event_type="postback")
        result = self.call()[1]["jobs"][0]["results"][NAMES[0]]
        self.assertIn("未登録", result["admin_notification"]["error"])
        master = self.get("public", "data/workers.json")
        master.append({"name": "admin", "display": "Admin", "role": "admin"})
        self.store("public", "data/workers.json", master)
        self.approve("admin", ADMIN_UID)
        self.line.reset_mock()
        status, updated = self.call("notify_confirmation", {"date": DATE, "job_id": job["id"], "name": NAMES[0]})
        self.assertEqual(status, 200)
        self.assertEqual(updated["results"][NAMES[0]]["admin_notification"]["targets"][0]["status"], "accepted")
        self.line.assert_called_once()

    def test_notification_retry_stops_when_admin_is_unlinked_or_retry_key_expires(self):
        master = self.get("public", "data/workers.json")
        master.append({"name": "admin", "display": "Admin", "role": "admin"})
        self.store("public", "data/workers.json", master)
        self.approve("admin", ADMIN_UID)
        job = self.ready()
        self.send(job)
        self.line.side_effect = TimeoutError()
        self.receive(f"ack={DATE}/{job['id']}", event_type="postback")
        request = {"date": DATE, "job_id": job["id"], "name": NAMES[0]}
        self.line.reset_mock()
        with patch.object(api.time, "time", return_value=time_far_future()):
            self.assertEqual(self.call("notify_confirmation", request)[0], 409)
        self.assertEqual(self.call("unlink", {"worker": "admin", "confirm": True})[0], 200)
        self.assertEqual(self.call("notify_confirmation", request)[0], 409)
        self.line.assert_not_called()

    def test_template_confirmation_notifies_admin_once_with_title(self):
        master = self.get("public", "data/workers.json")
        master.append({"name": "admin", "display": "Admin", "role": "admin"})
        self.store("public", "data/workers.json", master)
        self.approve("admin", ADMIN_UID)
        self.approve("a", UID)
        status, job = self.call("prepare_template", {
            "date": DATE, "title": "Shift reminder", "message": "Private body", "names": [NAMES[0]],
        })
        self.assertEqual(status, 200)
        self.send(job)
        self.line.reset_mock()
        for token in ("first", "second"):
            self.assertEqual(self.receive(f"ack={DATE}/{job['id']}", event_type="postback", reply_token=token)[0], 200)
        self.assertEqual(self.line.call_count, 2)
        path, body, retry_key = self.line.call_args_list[1].args
        self.assertEqual(path, "message/push")
        self.assertEqual(body["to"], ADMIN_UID)
        self.assertEqual(body["messages"][0]["text"], f"{NAMES[0]}さんが定型文「Shift reminder」を確認しました。")
        self.assertTrue(uuid.UUID(retry_key))
        result = self.call()[1]["jobs"][0]["results"][NAMES[0]]
        self.assertEqual(result["admin_notification"]["targets"][0]["status"], "accepted")
        self.assertNotIn(ADMIN_UID, json.dumps(result))

    def test_template_notification_can_retry_with_original_key(self):
        master = self.get("public", "data/workers.json")
        master.append({"name": "admin", "display": "Admin", "role": "admin"})
        self.store("public", "data/workers.json", master)
        self.approve("admin", ADMIN_UID)
        self.approve("a", UID)
        status, job = self.call("prepare_template", {
            "date": DATE, "title": "Reminder", "message": "test", "names": [NAMES[0]],
        })
        self.assertEqual(status, 200)
        self.send(job)
        self.line.reset_mock()
        self.line.side_effect = URLError("offline")
        self.receive(f"ack={DATE}/{job['id']}", event_type="postback")
        retry_key = self.line.call_args.args[2]
        result = self.call()[1]["jobs"][0]["results"][NAMES[0]]
        self.assertIn("confirmed_at", result)
        self.assertEqual(result["admin_notification"]["targets"][0]["status"], "unknown")
        self.line.side_effect = None
        status, updated = self.call("notify_confirmation", {"date": DATE, "job_id": job["id"], "name": NAMES[0]})
        self.assertEqual(status, 200)
        self.assertEqual(self.line.call_args.args[2], retry_key)
        self.assertEqual(self.line.call_args.args[1]["messages"][0]["text"],
                         f"{NAMES[0]}さんが定型文「Reminder」を確認しました。")
        self.assertEqual(updated["results"][NAMES[0]]["admin_notification"]["targets"][0]["status"], "accepted")

    def test_previously_confirmed_template_is_not_notified_retroactively(self):
        self.approve("a", UID)
        status, job = self.call("prepare_template", {
            "date": DATE, "title": "Old reminder", "message": "test", "names": [NAMES[0]],
        })
        self.assertEqual(status, 200)
        self.send(job)
        key = f"shift/line/deliveries/{DATE}.json"
        day = self.get("private", key)
        day["jobs"][job["id"]]["results"][NAMES[0]]["confirmed_at"] = "2026-11-05T00:00:00+00:00"
        self.store("private", key, day)
        self.line.reset_mock()
        self.receive(f"ack={DATE}/{job['id']}", event_type="postback")
        self.line.assert_not_called()
        self.assertNotIn("admin_notification", self.call()[1]["jobs"][0]["results"][NAMES[0]])

    def test_exact_5000_utf16_units_are_accepted(self):
        self.approve("a", UID)
        self.approve("b", OTHER)
        status, job = self.call("prepare", {
            "date": DATE, "names": NAMES, "message": "\U0001f600" * 2500,
            "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}],
        })
        self.assertEqual(status, 200, job)

    def test_partial_plan_send_records_only_sent_names_and_allows_later_follow_up(self):
        self.approve("a", UID)
        req = {"date": DATE, "message": "Test message",
               "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}]}
        status, first = self.call("prepare_partial", {**req, "names": [NAMES[0]], "omit_names": [NAMES[1]]})
        self.assertEqual(status, 200, first)
        self.assertEqual(first["omitted"], [{"name": NAMES[1], "reason": "unlinked"}])
        self.assertEqual(self.send(first, NAMES[1])[0], 400)
        self.assertEqual(self.send(first)[0], 200)
        key = f"shift/work-plans/{DATE}.json"
        self.assertEqual([item["recipients"] for item in self.get("private", key)["communications"]], [[NAMES[0]]])
        self.approve("b", OTHER)
        self.assertEqual(self.call("prepare_partial", {
            **req, "names": [NAMES[0]], "omit_names": [NAMES[1]], "confirm_resend": True,
        })[0], 409)
        status, followup = self.call("prepare_partial", {**req, "names": [NAMES[1]], "omit_names": [NAMES[0]]})
        self.assertEqual(status, 200, followup)
        self.assertEqual(followup["omitted"], [{"name": NAMES[0], "reason": "accepted"}])
        self.line.reset_mock()
        self.assertEqual(self.send(followup, NAMES[1])[0], 200)
        self.line.assert_called_once()
        self.assertEqual(self.line.call_args.args[1]["to"], OTHER)
        self.assertEqual({tuple(item["recipients"]) for item in self.get("private", key)["communications"]},
                         {(NAMES[0],), (NAMES[1],)})

    def test_existing_job_blocks_changed_recipient_subset(self):
        self.ready()
        self.assertEqual(self.call("prepare", {
            "date": DATE, "names": [NAMES[0]], "message": "Test message",
            "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}],
        })[0], 409)

    def test_additional_plan_and_different_participation_are_rejected(self):
        self.approve("a", UID)
        self.approve("b", OTHER)
        self.current["blocks"][0]["participation"][NAMES[1]] = [{"start": "09:00", "end": "12:00"}]
        self.save_plans()
        self.assertEqual(self.call("prepare", {
            "date": DATE, "names": NAMES, "message": "Test",
            "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}],
        })[0], 400)
        self.current = plan()
        self.save_plans()
        data = self.get("private", f"shift/work-plans/{DATE}.json")
        extra = copy.deepcopy(self.current)
        extra["id"] = "p2"
        data["plans"]["p2"] = extra
        data["people"] = core.project_work_plans(data["plans"])
        self.store("private", f"shift/work-plans/{DATE}.json", data)
        self.assertEqual(self.call("prepare", {
            "date": DATE, "names": NAMES, "message": "Test",
            "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}],
        })[0], 409)

    def test_new_delivery_requires_confirmation_after_completed_or_closed_job(self):
        job = self.ready()
        self.send(job)
        self.send(job, NAMES[1])
        request = {
            "date": DATE, "names": NAMES, "message": "New message",
            "targets": [{"id": "p1", "plan_revision": self.current["updated_at"]}],
        }
        self.assertEqual(self.call("prepare", request)[0], 409)
        self.assertEqual(self.call("prepare", {**request, "confirm_resend": True})[0], 200)

    def test_newer_plan_and_copy_history_survive_sent_snapshot_append(self):
        job = self.ready()
        self.send(job)
        self.send(job, NAMES[1])
        data = self.get("private", f"shift/work-plans/{DATE}.json")
        self.assertEqual(core.normalize_work_plans(data, DATE)["communications"][0]["message"], "Test message")
        data["communications"][0]["status"] = "copied"
        data["communications"][0]["id"] = "e37b179d-ddc9-4eba-bb47-4844e62bd506"
        data["plans"]["p1"]["updated_at"] = "2026-11-04T11:00:00+00:00"
        data["plans"]["p1"]["memo"] = "new plan"
        core.apply_communication_metadata(data["plans"], data["communications"])
        data["people"] = core.project_work_plans(data["plans"])
        self.store("private", f"shift/work-plans/{DATE}.json", data)
        private_job = self.get("private", f"shift/line/deliveries/{DATE}.json")["jobs"][job["id"]]
        self.service.record_history(private_job)
        final = self.get("private", f"shift/work-plans/{DATE}.json")
        self.assertEqual(final["plans"]["p1"]["memo"], "new plan")
        self.assertEqual(len(final["communications"]), 2)
        self.assertTrue(final["plans"]["p1"]["communication_changed"])

    def test_http_action_cannot_bypass_jwt_with_direct_lambda_event(self):
        self.assertEqual(api.lambda_handler({"action": "issue", "worker": "a"}, None)["statusCode"], 401)


def time_far_future():
    return 9999999999


if __name__ == "__main__":
    unittest.main()

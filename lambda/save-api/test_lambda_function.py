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

    def put_object(self, **kwargs):
        self.objects[kwargs["Key"]] = kwargs["Body"]

    def get_object(self, **kwargs):
        key = kwargs["Key"]
        if key not in self.objects:
            raise app.ClientError({"Error": {"Code": "NoSuchKey"}}, "GetObject")
        return {"Body": io.BytesIO(self.objects[key]), "ETag": '"1"'}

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


if __name__ == "__main__":
    unittest.main()

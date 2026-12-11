import json
import logging
import os
import re

import boto3
from botocore.exceptions import ClientError


LOGGER = logging.getLogger(__name__)
LOGGER.setLevel(logging.INFO)
COGNITO = boto3.client("cognito-idp")
S3 = boto3.client("s3")
USER_POOL_ID = os.environ.get("USER_POOL_ID", "")
CLIENT_ID = os.environ.get("CLIENT_ID", "")
EXPECTED_ISSUER = os.environ.get("EXPECTED_ISSUER", "")
BUCKET = os.environ.get("DATA_BUCKET", "")
ROLES = {"admin", "family", "worker"}
MASTER_NAMES = {
    "fields", "field-detail", "varieties", "variety-detail", "machines",
    "auth-config", "auth-state", "attachment-index", "fertilizer-index",
    "fertilizer-detail", "pesticide-index", "pesticide-detail",
}
GENERAL_TYPES = {
    "bedmaking", "watering", "tillage",
    "weeding", "hand-weeding", "field-maintenance", "intertill",
}


class RequestError(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message


def response(status, data):
    return {
        "statusCode": status,
        "headers": {"Content-Type": "application/json", "Cache-Control": "no-store"},
        "body": json.dumps(data, ensure_ascii=False),
    }


def role_for_request(event):
    claims = event.get("requestContext", {}).get("authorizer", {}).get("jwt", {}).get("claims", {})
    if (claims.get("iss") != EXPECTED_ISSUER or claims.get("client_id") != CLIENT_ID
            or claims.get("token_use") != "access"):
        raise RequestError(401, "認証情報を確認できません。")
    username, sub = claims.get("username"), claims.get("sub")
    if not isinstance(username, str) or not username or not sub:
        raise RequestError(401, "ユーザーを確認できません。")
    try:
        user = COGNITO.admin_get_user(UserPoolId=USER_POOL_ID, Username=username)
        groups = set()
        token = None
        while True:
            args = {"UserPoolId": USER_POOL_ID, "Username": username}
            if token:
                args["NextToken"] = token
            page = COGNITO.admin_list_groups_for_user(**args)
            groups.update(g["GroupName"] for g in page.get("Groups", []))
            token = page.get("NextToken")
            if not token:
                break
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") == "UserNotFoundException":
            raise RequestError(403, "利用できないアカウントです。") from error
        raise
    subject = next((a.get("Value") for a in user.get("UserAttributes", []) if a.get("Name") == "sub"), None)
    roles = groups & ROLES
    if not user.get("Enabled") or subject != sub or len(roles) != 1:
        raise RequestError(403, "利用できないアカウントです。")
    return next(iter(roles))


def permitted_path(key, role):
    if not isinstance(key, str) or not key or "\\" in key:
        return False
    parts = key.split("/")
    if any(not part or part in (".", "..") for part in parts):
        return False
    if key == "data/workers.json":
        return False
    if parts[0] == "logs" and len(parts) >= 3 and key.endswith((".json", ".csv")):
        if parts[1] == "schedule" or key == "logs/nursery/house-layout.json":
            return role in {"family", "admin"}
        return role in ROLES
    if key in {"data/summary-index.json", "data/monthly-work-index.json"}:
        return role in ROLES
    if re.fullmatch(r"data/diary/\d{4}/\d{4}-\d{2}-\d{2}\.json", key):
        return role in ROLES
    if re.fullmatch(r"data/work-plan/\d{4}-\d{2}\.json", key):
        return role in {"family", "admin"}
    if key in {"data/gdd-targets.json", "data/variety-index.json"}:
        return role in {"family", "admin"}
    if key == "data/message/masters.json":
        return role == "admin"
    if key in {"data/log-index/fertilizer.json", "data/log-index/pesticide.json"}:
        return role in ROLES
    for kind in GENERAL_TYPES:
        if key in {f"data/{kind}-index.json", f"data/{kind}/{kind}-index.json"}:
            return role in ROLES
    if role == "admin":
        return any(key in {f"data/{name}.json", f"data/{name.split('-')[0]}/{name}.json",
                           f"data/{name}/{name}.json"} for name in MASTER_NAMES)
    return False


def require_path(key, role):
    if not permitted_path(key, role):
        raise RequestError(403, "この保存先には書き込めません。")


def parse_body(event):
    try:
        value = json.loads(event.get("body") or "{}")
    except (TypeError, json.JSONDecodeError) as error:
        raise RequestError(400, "リクエスト本文が不正です。") from error
    if not isinstance(value, dict):
        raise RequestError(400, "リクエスト本文が不正です。")
    return value


def append_csv(data, role):
    kind, line = data.get("type"), data.get("line")
    if not isinstance(kind, str) or not re.fullmatch(r"[a-z0-9-]+", kind):
        raise RequestError(400, "記録の種類が不正です。")
    if not isinstance(line, str) or not line:
        raise RequestError(400, "追加する記録がありません。")
    key = f"logs/{kind}/all.csv"
    require_path(key, role)
    for _ in range(3):
        try:
            old = S3.get_object(Bucket=BUCKET, Key=key)
            with old["Body"] as stream:
                content = stream.read().decode("utf-8")
            condition = {"IfMatch": old["ETag"]}
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") not in {"NoSuchKey", "404"}:
                raise
            content = ""
            condition = {"IfNoneMatch": "*"}
        updated = content.rstrip("\n") + "\n" + line if content.strip() else line
        try:
            S3.put_object(Bucket=BUCKET, Key=key, Body=updated.encode("utf-8"),
                          ContentType="application/octet-stream", **condition)
            return {"ok": True}
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") not in {
                "PreconditionFailed", "ConditionalRequestConflict", "409", "412"
            }:
                raise
    raise RequestError(409, "同時更新が発生しました。再試行してください。")


def lambda_handler(event, context):
    try:
        role = role_for_request(event)
        data = parse_body(event)
        route = event.get("routeKey")
        if route == "POST /save-json":
            key, content = data.get("path"), data.get("content")
            require_path(key, role)
            if not isinstance(content, str):
                raise RequestError(400, "保存内容が不正です。")
            try:
                json.loads(content)
            except json.JSONDecodeError as error:
                raise RequestError(400, "保存内容がJSONではありません。") from error
            S3.put_object(Bucket=BUCKET, Key=key, Body=content.encode("utf-8"), ContentType="application/json")
            return response(200, {"ok": True})
        if route == "POST /presign":
            key, content_type = data.get("key"), data.get("contentType")
            require_path(key, role)
            if content_type not in {"application/json", "application/octet-stream", "text/plain"}:
                raise RequestError(400, "保存形式が不正です。")
            url = S3.generate_presigned_url(
                "put_object",
                Params={"Bucket": BUCKET, "Key": key, "ContentType": content_type},
                ExpiresIn=60,
            )
            return response(200, {"url": url})
        if route == "POST /append":
            return response(200, append_csv(data, role))
        raise RequestError(404, "APIルートが見つかりません。")
    except RequestError as error:
        return response(error.status, {"error": error.message})
    except ClientError:
        LOGGER.exception("Save API AWS operation failed")
        return response(502, {"error": "保存処理に失敗しました。再試行してください。"})
    except (UnicodeError, KeyError):
        LOGGER.exception("Save API data is invalid")
        return response(500, {"error": "保存データを読み込めません。"})

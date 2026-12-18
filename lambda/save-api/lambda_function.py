import json
import logging
import os
import re
from datetime import date, datetime, timedelta, timezone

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
OUTLOOK_KEY = "logs/schedule/planting-outlook/all.json"
WEIGHT_KEY = "logs/weight/all.csv"
OUTLOOK_STATUSES = {"unconfirmed", "good", "delayed", "disease", "finished"}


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
    if key == WEIGHT_KEY:
        raise RequestError(403, "出荷記録は専用の保存操作を利用してください。")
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


def read_weight_csv(role):
    require_path(WEIGHT_KEY, role)
    try:
        obj = S3.get_object(Bucket=BUCKET, Key=WEIGHT_KEY)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") in {"NoSuchKey", "404"}:
            raise RequestError(404, "出荷記録が見つかりません。管理者にお問い合わせください。") from error
        raise
    with obj["Body"] as stream:
        content = stream.read().decode("utf-8")
    return {"content": content, "revision": obj["ETag"]}


def replace_weight_csv(data, role):
    require_path(WEIGHT_KEY, role)
    content, revision = data.get("content"), data.get("revision")
    if (not isinstance(content, str) or not content.strip()
            or not isinstance(revision, str) or not revision or len(revision) > 256):
        raise RequestError(400, "出荷記録または更新前の版が不正です。")
    try:
        S3.put_object(Bucket=BUCKET, Key=WEIGHT_KEY, Body=content.encode("utf-8"),
                      ContentType="application/octet-stream", IfMatch=revision)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") in {
            "PreconditionFailed", "ConditionalRequestConflict", "409", "412"
        }:
            raise RequestError(409, "別の更新があります。入力を控えてから再読み込みしてください。") from error
        raise
    return {"ok": True}


def save_planting_outlook(data):
    ref, expected, record = data.get("plantingRef"), data.get("revision"), data.get("outlook")
    if (not isinstance(ref, str) or not ref.strip() or len(ref) > 300
            or type(expected) is not int or expected < 0 or not isinstance(record, dict)):
        raise RequestError(400, "作況の保存内容が不正です。")
    checked = record.get("checkedDate")
    try:
        checked_date = date.fromisoformat(checked) if isinstance(checked, str) else None
    except ValueError as error:
        raise RequestError(400, "確認日が不正です。") from error
    if (checked_date is None or checked_date.isoformat() != checked
            or checked_date > datetime.now(timezone(timedelta(hours=9))).date()):
        raise RequestError(400, "確認日は今日以前の日付を指定してください。")
    status, memo, months = record.get("status"), record.get("memo"), record.get("months")
    # Browser maxlength counts UTF-16 code units.
    if (not isinstance(status, str) or status not in OUTLOOK_STATUSES
            or not isinstance(memo, str) or len(memo.encode("utf-16-le", errors="surrogatepass")) > 2000
            or not isinstance(months, list) or len(months) > 24):
        raise RequestError(400, "作況・メモ・月別見込みが不正です。")
    seen = set()
    for row in months:
        if not isinstance(row, dict):
            raise RequestError(400, "月別見込みが不正です。")
        month, units, week = row.get("month"), row.get("remainingUnits"), row.get("week")
        if (not isinstance(month, str) or not re.fullmatch(r"[1-9]\d{3}-(0[1-9]|1[0-2])", month)
                or month in seen or month < checked[:7]
                or (units is not None and (type(units) is not int or not 0 <= units <= 9007199254740991))
                or (week is not None and (type(week) is not int or not 1 <= week <= 5))):
            raise RequestError(400, "月・基数・目安週を確認してください。同じ月は1行だけ登録できます。")
        if status == "finished" and units != 0:
            raise RequestError(400, "収穫終了の残り基数は0基にしてください。")
        seen.add(month)
    if status not in {"unconfirmed", "finished"} and not months:
        raise RequestError(400, "月別見込みを1行以上登録してください。")
    total = record.get("estimatedTotalUnits")
    if total is not None:
        if type(total) is not int or not 0 <= total <= 9007199254740991:
            raise RequestError(400, "全体の見込み基数が不正です。")
        if sum(row.get("remainingUnits") or 0 for row in months) > total:
            raise RequestError(400, "月別基数の合計が全体の見込み基数を超えています。")
    for _ in range(3):
        try:
            old = S3.get_object(Bucket=BUCKET, Key=OUTLOOK_KEY)
            with old["Body"] as stream:
                document = json.loads(stream.read().decode("utf-8"))
            condition = {"IfMatch": old["ETag"]}
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") not in {"NoSuchKey", "404"}:
                raise
            document = {"schemaVersion": 1, "lots": {}}
            condition = {"IfNoneMatch": "*"}
        if (not isinstance(document, dict) or type(document.get("schemaVersion")) is not int or document["schemaVersion"] != 1
                or not isinstance(document.get("lots"), dict)):
            raise RequestError(500, "作況ファイルの形式が不正です。上書きせず管理者へ連絡してください。")
        current = document["lots"].get(ref)
        if current is not None and (not isinstance(current, dict) or type(current.get("revision")) is not int):
            raise RequestError(500, "既存の作況データが不正です。")
        if (current["revision"] if current else 0) != expected:
            raise RequestError(409, "別の更新があります。入力を控えてから最新の作況を再読込してください。")
        saved = {
            "status": status, "checkedDate": checked, "memo": memo,
            "months": [{"month": row["month"], "week": row.get("week"),
                        "remainingUnits": row.get("remainingUnits")} for row in months],
            "revision": expected + 1,
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        }
        if total is not None:
            saved["estimatedTotalUnits"] = total
        document["lots"][ref] = saved
        try:
            S3.put_object(Bucket=BUCKET, Key=OUTLOOK_KEY, Body=json.dumps(document, ensure_ascii=False).encode("utf-8"),
                          ContentType="application/json", **condition)
            return {"ok": True, "outlook": saved}
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") not in {
                "PreconditionFailed", "ConditionalRequestConflict", "409", "412"
            }:
                raise
    raise RequestError(409, "同時更新が発生しました。入力を残したまま再試行できます。")


def lambda_handler(event, context):
    try:
        role = role_for_request(event)
        data = parse_body(event)
        route = event.get("routeKey")
        if route == "POST /save-json":
            key, content = data.get("path"), data.get("content")
            require_path(key, role)
            if key == OUTLOOK_KEY:
                return response(200, save_planting_outlook(data))
            if key == WEIGHT_KEY:
                raise RequestError(403, "出荷記録は専用の保存操作を利用してください。")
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
            if key == OUTLOOK_KEY:
                raise RequestError(403, "作況は専用の保存操作を利用してください。")
            if key == WEIGHT_KEY:
                raise RequestError(403, "出荷記録は専用の保存操作を利用してください。")
            if content_type not in {"application/json", "application/octet-stream", "text/plain"}:
                raise RequestError(400, "保存形式が不正です。")
            url = S3.generate_presigned_url(
                "put_object",
                Params={"Bucket": BUCKET, "Key": key, "ContentType": content_type},
                ExpiresIn=60,
            )
            return response(200, {"url": url})
        if route == "POST /append":
            if data.get("operation") == "read-weight":
                return response(200, read_weight_csv(role))
            if data.get("operation") == "replace-weight":
                return response(200, replace_weight_csv(data, role))
            return response(200, append_csv(data, role))
        raise RequestError(404, "APIルートが見つかりません。")
    except RequestError as error:
        return response(error.status, {"error": error.message})
    except ClientError:
        LOGGER.exception("Save API AWS operation failed")
        return response(502, {"error": "保存処理に失敗しました。再試行してください。"})
    except (UnicodeError, KeyError, json.JSONDecodeError):
        LOGGER.exception("Save API data is invalid")
        return response(500, {"error": "保存データを読み込めません。"})

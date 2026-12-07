import json
import logging
import math
import os
import re
import secrets
import string
import time
import uuid
from contextlib import contextmanager

import boto3
from botocore.exceptions import ClientError


LOGGER = logging.getLogger(__name__)
LOGGER.setLevel(logging.INFO)
COGNITO = boto3.client("cognito-idp")
S3 = boto3.client("s3")
USER_POOL_ID = os.environ.get("USER_POOL_ID", "")
WORKERS_BUCKET = os.environ.get("WORKERS_BUCKET", "")
WORKERS_KEY = os.environ.get("WORKERS_KEY", "data/workers.json")
STAFF_METADATA_BUCKET = os.environ.get("STAFF_METADATA_BUCKET", "")
STAFF_METADATA_KEY = "staff/metadata.json"
LOCK_KEY = "data/.locks/user-management.json"
LOCK_SECONDS = 60
EXPECTED_ISSUER = os.environ.get("EXPECTED_ISSUER", "")
CLIENT_ID = os.environ.get("CLIENT_ID", "")
ROLE_GROUPS = {"admin", "family", "worker"}
USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")
EMAIL_DOMAIN = "invalid.example"
MAX_DIRECTORY_WRITE_ATTEMPTS = 3


class RequestError(Exception):
    def __init__(self, status, message):
        self.status = status
        self.message = message


def response(status, body):
    return {
        "statusCode": status,
        "headers": {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
        },
        "body": json.dumps(body, ensure_ascii=False),
    }


def claims_from_event(event):
    return (
        event.get("requestContext", {})
        .get("authorizer", {})
        .get("jwt", {})
        .get("claims", {})
    )


def groups_from_claims(claims):
    raw = claims.get("cognito:groups", [])
    if isinstance(raw, list):
        values = raw
    elif isinstance(raw, str):
        values = raw.strip("[]").replace(",", " ").split()
    else:
        values = []
    return {str(value).strip() for value in values if str(value).strip()}


def require_role(claims, allowed_roles=frozenset({"admin"})):
    if (claims.get("iss") != EXPECTED_ISSUER or claims.get("client_id") != CLIENT_ID
            or claims.get("token_use") != "access"):
        raise RequestError(401, "Cognitoの認証情報を確認できません。")
    if not groups_from_claims(claims) & allowed_roles:
        raise RequestError(403, "この操作を利用する権限がありません。")
    username = claims.get("username")
    if not isinstance(username, str) or not username or not claims.get("sub"):
        raise RequestError(401, "Cognitoのユーザーを確認できません。")
    try:
        user = COGNITO.admin_get_user(UserPoolId=USER_POOL_ID, Username=username)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") == "UserNotFoundException":
            raise RequestError(403, "管理者アカウントが見つかりません。") from error
        raise
    subject = next((attribute.get("Value") for attribute in user.get("UserAttributes", [])
                    if attribute.get("Name") == "sub"), None)
    roles = get_role_groups(username)
    if (not user.get("Enabled") or subject != claims["sub"] or len(roles) != 1
            or not roles <= allowed_roles or not roles <= groups_from_claims(claims)):
        raise RequestError(403, "現在有効な権限を確認できません。")


@contextmanager
def management_lock():
    body = json.dumps({"id": uuid.uuid4().hex, "expires": time.time() + LOCK_SECONDS})
    try:
        result = S3.put_object(Bucket=WORKERS_BUCKET, Key=LOCK_KEY, Body=body.encode("utf-8"),
                               ContentType="application/json", IfNoneMatch="*")
    except ClientError as error:
        code = error.response.get("Error", {}).get("Code")
        if code not in {"PreconditionFailed", "ConditionalRequestConflict", "409", "412"}:
            raise
        current = S3.get_object(Bucket=WORKERS_BUCKET, Key=LOCK_KEY)
        with current["Body"] as stream:
            lock = json.load(stream)
        if (not isinstance(lock, dict) or isinstance(lock.get("expires"), bool)
                or not isinstance(lock.get("expires"), (int, float))
                or not math.isfinite(lock["expires"])):
            raise RequestError(503, "管理操作のロックを確認できません。")
        if lock["expires"] > time.time():
            raise RequestError(409, "別の管理操作が進行中です。少し待って再試行してください。")
        try:
            result = S3.put_object(Bucket=WORKERS_BUCKET, Key=LOCK_KEY, Body=body.encode("utf-8"),
                                   ContentType="application/json", IfMatch=current["ETag"])
        except ClientError as conflict:
            if conflict.response.get("Error", {}).get("Code") in {
                "PreconditionFailed", "ConditionalRequestConflict", "409", "412"
            }:
                raise RequestError(409, "別の管理操作が進行中です。少し待って再試行してください。") from conflict
            raise
    try:
        yield
    finally:
        try:
            released = json.dumps({"id": uuid.uuid4().hex, "expires": 0}).encode("utf-8")
            S3.put_object(Bucket=WORKERS_BUCKET, Key=LOCK_KEY, Body=released,
                          ContentType="application/json", IfMatch=result["ETag"])
        except ClientError as error:
            LOGGER.exception("Management lock release failed")
            raise RequestError(503, "管理操作は実行された可能性があります。状態を確認してから再試行してください。") from error


def parse_body(event):
    body = event.get("body") or "{}"
    if event.get("isBase64Encoded"):
        import base64

        try:
            body = base64.b64decode(body, validate=True).decode("utf-8")
        except (ValueError, UnicodeDecodeError) as error:
            raise RequestError(400, "リクエスト本文が不正です。") from error
    try:
        value = json.loads(body)
    except (TypeError, json.JSONDecodeError) as error:
        raise RequestError(400, "リクエスト本文がJSONではありません。") from error
    if not isinstance(value, dict):
        raise RequestError(400, "リクエスト本文が不正です。")
    return value


def require_text(data, key, maximum):
    value = data.get(key)
    if not isinstance(value, str):
        raise RequestError(400, f"{key} を入力してください。")
    value = value.strip()
    if not value or len(value) > maximum:
        raise RequestError(400, f"{key} の長さが不正です。")
    return value


def validate_username(value):
    if not isinstance(value, str) or not USERNAME_RE.fullmatch(value):
        raise RequestError(400, "識別名は半角英数字・._- で入力してください。")
    return value


def validate_role(value):
    if not isinstance(value, str) or value not in ROLE_GROUPS:
        raise RequestError(400, "権限を選択してください。")
    return value


def validate_employee_number(value):
    if not isinstance(value, str) or len(value.strip()) > 64:
        raise RequestError(400, "従業員番号は64文字以内で入力してください。")
    return value.strip()


def list_cognito_users():
    users = []
    token = None
    while True:
        options = {"UserPoolId": USER_POOL_ID, "Limit": 60}
        if token:
            options["PaginationToken"] = token
        result = COGNITO.list_users(**options)
        users.extend(result.get("Users", []))
        token = result.get("PaginationToken")
        if not token:
            return users


def list_group_members(group):
    members = []
    token = None
    while True:
        options = {"UserPoolId": USER_POOL_ID, "GroupName": group, "Limit": 60}
        if token:
            options["NextToken"] = token
        result = COGNITO.list_users_in_group(**options)
        members.extend(result.get("Users", []))
        token = result.get("NextToken")
        if not token:
            return members


def get_role_groups(username):
    groups = []
    token = None
    while True:
        options = {"UserPoolId": USER_POOL_ID, "Username": username, "Limit": 60}
        if token:
            options["NextToken"] = token
        result = COGNITO.admin_list_groups_for_user(**options)
        groups.extend(group.get("GroupName", "") for group in result.get("Groups", []))
        token = result.get("NextToken")
        if not token:
            return set(groups) & ROLE_GROUPS


def role_for_groups(groups):
    roles = set(groups) & ROLE_GROUPS
    return next(iter(roles)) if len(roles) == 1 else None


def read_workers():
    try:
        result = S3.get_object(Bucket=WORKERS_BUCKET, Key=WORKERS_KEY)
    except ClientError as error:
        LOGGER.error("Worker directory read failed: %s", error.response.get("Error", {}).get("Code"))
        raise RequestError(503, "従業員プロフィールを読み込めません。") from error
    try:
        with result["Body"] as stream:
            workers = json.loads(stream.read())
    except (KeyError, TypeError, json.JSONDecodeError) as error:
        raise RequestError(503, "従業員プロフィールの形式が不正です。") from error
    if not isinstance(workers, list) or any(not isinstance(item, dict) for item in workers):
        raise RequestError(503, "従業員プロフィールの形式が不正です。")
    return workers, result.get("ETag")


def write_workers(workers, etag):
    options = {
        "Bucket": WORKERS_BUCKET,
        "Key": WORKERS_KEY,
        "Body": json.dumps(workers, ensure_ascii=False).encode("utf-8"),
        "ContentType": "application/json",
        "CacheControl": "no-store",
    }
    if etag:
        options["IfMatch"] = etag
    else:
        options["IfNoneMatch"] = "*"
    S3.put_object(**options)


def mutate_workers(mutator):
    for attempt in range(MAX_DIRECTORY_WRITE_ATTEMPTS):
        workers, etag = read_workers()
        updated, result = mutator(workers)
        if updated == workers:
            return result
        try:
            write_workers(updated, etag)
            return result
        except ClientError as error:
            code = error.response.get("Error", {}).get("Code", "")
            if code not in ("PreconditionFailed", "ConditionalRequestConflict", "409", "412"):
                LOGGER.error("Worker directory write failed: %s", code)
                raise RequestError(503, "Cognitoは更新されましたが、従業員プロフィールの同期に失敗しました。再読み込みして再試行してください。") from error
            if attempt == MAX_DIRECTORY_WRITE_ATTEMPTS - 1:
                raise RequestError(409, "従業員プロフィールが同時に更新されました。再読み込みして再試行してください。") from error
    raise RequestError(409, "従業員プロフィールを更新できませんでした。")


def read_staff_metadata():
    if not STAFF_METADATA_BUCKET:
        raise RequestError(503, "従業員の非公開データ保存先が未設定です。")
    try:
        result = S3.get_object(Bucket=STAFF_METADATA_BUCKET, Key=STAFF_METADATA_KEY)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") in {"NoSuchKey", "404"}:
            return {}, None
        LOGGER.error("Staff metadata read failed: %s", error.response.get("Error", {}).get("Code"))
        raise RequestError(503, "従業員の非公開データを読み込めません。") from error
    try:
        with result["Body"] as stream:
            metadata = json.load(stream)
    except (KeyError, TypeError, json.JSONDecodeError, UnicodeDecodeError) as error:
        raise RequestError(503, "従業員の非公開データの形式が不正です。") from error
    if (not isinstance(metadata, dict) or any(
        not isinstance(username, str) or not isinstance(item, dict)
        or not isinstance(item.get("employeeNumber", ""), str)
        or not isinstance(item.get("onLeave", False), bool)
        for username, item in metadata.items()
    )):
        raise RequestError(503, "従業員の非公開データの形式が不正です。")
    return metadata, result.get("ETag")


def write_staff_metadata(metadata, etag):
    options = {
        "Bucket": STAFF_METADATA_BUCKET,
        "Key": STAFF_METADATA_KEY,
        "Body": json.dumps(metadata, ensure_ascii=False).encode("utf-8"),
        "ContentType": "application/json",
        "CacheControl": "no-store",
    }
    if etag:
        options["IfMatch"] = etag
    else:
        options["IfNoneMatch"] = "*"
    try:
        return S3.put_object(**options)["ETag"]
    except ClientError as error:
        code = error.response.get("Error", {}).get("Code", "")
        LOGGER.error("Staff metadata write failed: %s", code)
        if code in {"PreconditionFailed", "ConditionalRequestConflict", "409", "412"}:
            raise RequestError(409, "従業員データが同時に更新されました。状態を確認して再試行してください。") from error
        raise RequestError(503, "従業員データを保存できません。Cognitoの状態を確認して再試行してください。") from error


def update_profile(username, display_name, role, enabled, on_leave=False):
    def mutate(workers):
        matches = [index for index, item in enumerate(workers) if item.get("name") == username]
        if len(matches) > 1:
            raise RequestError(409, "従業員プロフィールに同じ識別名が重複しています。")
        updated = [dict(item) for item in workers]
        profile = updated[matches[0]] if matches else {"name": username}
        if display_name is not None:
            profile["display"] = display_name
        profile["role"] = role or "unassigned"
        profile["active"] = bool(enabled)
        profile["availableForWork"] = bool(enabled and not on_leave)
        if profile["role"] == "worker":
            profile["employmentStatus"] = "active" if enabled else "retired"
        else:
            profile.pop("employmentStatus", None)
        if matches:
            updated[matches[0]] = profile
        else:
            updated.append(profile)
        return updated, None

    mutate_workers(mutate)


def reconcile_workers(users, groups_by_username, metadata):
    user_by_name = {user.get("Username"): user for user in users}

    def mutate(workers):
        updated = []
        for original in workers:
            profile = dict(original)
            username = profile.get("name")
            user = user_by_name.get(username)
            if user:
                role = role_for_groups(groups_by_username.get(username, set()))
                enabled = bool(user.get("Enabled"))
                profile["role"] = role or "unassigned"
                profile["active"] = enabled
                profile["availableForWork"] = enabled and not metadata.get(username, {}).get("onLeave", False)
                if profile["role"] == "worker":
                    profile["employmentStatus"] = "active" if enabled else "retired"
                else:
                    profile.pop("employmentStatus", None)
            else:
                profile["active"] = False
                profile["availableForWork"] = False
                if profile.get("role") == "worker":
                    profile["employmentStatus"] = "retired"
            updated.append(profile)
        return updated, updated

    return mutate_workers(mutate)


def account_list(claims, reconcile=True):
    users = list_cognito_users()
    groups_by_username = {user.get("Username"): set() for user in users}
    for group in ROLE_GROUPS:
        for user in list_group_members(group):
            username = user.get("Username")
            if username in groups_by_username:
                groups_by_username[username].add(group)

    metadata, _ = read_staff_metadata()
    profiles, _ = read_workers()
    profile_by_name = {profile.get("name"): profile for profile in profiles}
    if reconcile:
        reconciled = reconcile_workers(users, groups_by_username, metadata)
        if reconciled != profiles:
            LOGGER.info("directory-reconciled actor_sub=%s updated_profiles=%s",
                        claims.get("sub", ""), sum(1 for profile in reconciled if profile_by_name.get(profile.get("name")) != profile))

    accounts = []
    for user in users:
        username = user.get("Username", "")
        profile = profile_by_name.get(username)
        groups = sorted(groups_by_username.get(username, set()))
        enabled = bool(user.get("Enabled"))
        staff = metadata.get(username, {})
        accounts.append({
            "username": username,
            "displayName": str(profile.get("display", "")).strip() if profile else "",
            "profileComplete": bool(profile and str(profile.get("display", "")).strip()),
            "role": role_for_groups(groups),
            "roleState": "assigned" if len(groups) == 1 else "unassigned" if not groups else "ambiguous",
            "enabled": enabled,
            "employeeNumber": staff.get("employeeNumber", ""),
            "employmentStatus": "retired" if not enabled else "on_leave" if staff.get("onLeave", False) else "active",
        })
    accounts.sort(key=lambda account: (account["displayName"] or account["username"]).casefold())
    return {"users": accounts}


def count_enabled_admins():
    return sum(
        1
        for user in list_group_members("admin")
        if user.get("Enabled") and get_role_groups(user["Username"]) == {"admin"}
    )


def ensure_admin_remains(current_groups, current_enabled, next_role, next_enabled):
    loses_admin = (
        current_groups == {"admin"}
        and current_enabled
        and (next_role != "admin" or not next_enabled)
    )
    if loses_admin and count_enabled_admins() <= 1:
        raise RequestError(409, "最後の有効な管理者は降格・停止できません。先に別の管理者を登録してください。")


def temporary_password():
    groups = [
        secrets.choice(string.ascii_uppercase),
        secrets.choice(string.ascii_lowercase),
        secrets.choice(string.digits),
        secrets.choice("!@#$%^&*()-_=+"),
    ]
    alphabet = string.ascii_letters + string.digits + "!@#$%^&*()-_=+"
    groups.extend(secrets.choice(alphabet) for _ in range(20))
    secrets.SystemRandom().shuffle(groups)
    return "".join(groups)


def actor_sub(claims):
    return str(claims.get("sub", ""))


def create_user(event, claims):
    data = parse_body(event)
    username = validate_username(require_text(data, "username", 128))
    display_name = require_text(data, "displayName", 100)
    role = validate_role(data.get("role"))
    employee_number = validate_employee_number(data.get("employeeNumber", ""))
    metadata, metadata_etag = read_staff_metadata()
    original_metadata = dict(metadata)
    password = temporary_password()
    created = False
    written_metadata_etag = None
    try:
        COGNITO.admin_create_user(
            UserPoolId=USER_POOL_ID,
            Username=username,
            UserAttributes=[{"Name": "email", "Value": f"{username}@{EMAIL_DOMAIN}"}],
            TemporaryPassword=password,
            MessageAction="SUPPRESS",
        )
        created = True
        COGNITO.admin_add_user_to_group(
            UserPoolId=USER_POOL_ID, Username=username, GroupName=role
        )
        if employee_number:
            metadata[username] = {"employeeNumber": employee_number}
        else:
            metadata.pop(username, None)
        if metadata != original_metadata:
            written_metadata_etag = write_staff_metadata(metadata, metadata_etag)
        update_profile(username, display_name, role, True)
    except Exception as error:
        rollback_failed = False
        user_deleted = not created
        if created:
            try:
                COGNITO.admin_delete_user(UserPoolId=USER_POOL_ID, Username=username)
                user_deleted = True
            except Exception:
                rollback_failed = True
                LOGGER.exception("Cognito create rollback failed for target=%s", username)
        if written_metadata_etag and user_deleted:
            try:
                write_staff_metadata(original_metadata, written_metadata_etag)
            except RequestError:
                rollback_failed = True
                LOGGER.exception("Staff metadata create rollback failed for target=%s", username)
        if rollback_failed:
            raise RequestError(503, "ユーザー作成に失敗しました。Cognitoと従業員データの状態を確認してください。") from error
        raise

    LOGGER.info(
        "user-created actor_sub=%s target=%s role=%s",
        actor_sub(claims), username, role,
    )
    return {
        "user": {
            "username": username,
            "displayName": display_name,
            "profileComplete": True,
            "role": role,
            "roleState": "assigned",
            "enabled": True,
            "employeeNumber": employee_number,
            "employmentStatus": "active",
        },
        "temporaryPassword": password,
    }


def restore_role_groups(username, previous_groups, assigned_group):
    try:
        if assigned_group:
            COGNITO.admin_remove_user_from_group(
                UserPoolId=USER_POOL_ID, Username=username, GroupName=assigned_group
            )
        for group in previous_groups:
            COGNITO.admin_add_user_to_group(
                UserPoolId=USER_POOL_ID, Username=username, GroupName=group
            )
    except ClientError:
        LOGGER.exception("Cognito group rollback failed for target=%s", username)


def set_role_group(username, current_groups, next_role):
    removed = []
    assigned = False
    try:
        for group in current_groups:
            COGNITO.admin_remove_user_from_group(
                UserPoolId=USER_POOL_ID, Username=username, GroupName=group
            )
            removed.append(group)
        COGNITO.admin_add_user_to_group(
            UserPoolId=USER_POOL_ID, Username=username, GroupName=next_role
        )
        assigned = True
    except ClientError:
        restore_role_groups(username, removed, next_role if assigned else "")
        raise


def update_user(event, claims):
    username = validate_username(event.get("pathParameters", {}).get("username", ""))
    data = parse_body(event)
    allowed_fields = {"displayName", "role", "enabled", "employeeNumber", "employmentStatus"}
    if not data or set(data) - allowed_fields:
        raise RequestError(400, "変更内容が不正です。")
    display_name = (
        require_text(data, "displayName", 100)
        if "displayName" in data
        else None
    )
    next_role = validate_role(data["role"]) if "role" in data else None
    if "enabled" in data and not isinstance(data["enabled"], bool):
        raise RequestError(400, "enabled は真偽値で指定してください。")
    employee_number = data.get("employeeNumber")
    if "employeeNumber" in data:
        employee_number = validate_employee_number(employee_number)
    employment_status = data.get("employmentStatus")
    if "employmentStatus" in data and employment_status not in ("active", "on_leave"):
        raise RequestError(400, "在籍状態は在籍中または休職中を選択してください。")

    metadata, metadata_etag = read_staff_metadata()
    current_staff = metadata.get(username, {})

    try:
        cognito_user = COGNITO.admin_get_user(UserPoolId=USER_POOL_ID, Username=username)
    except ClientError as error:
        if error.response.get("Error", {}).get("Code") == "UserNotFoundException":
            raise RequestError(404, "Cognitoユーザーが見つかりません。") from error
        raise

    current_enabled = bool(cognito_user.get("Enabled"))
    next_enabled = data.get("enabled", current_enabled)
    if not next_enabled and employment_status is not None:
        raise RequestError(400, "無効なアカウントの在籍状態は変更できません。")
    on_leave = current_staff.get("onLeave", False)
    if next_enabled != current_enabled:
        on_leave = False
    if employment_status is not None:
        on_leave = employment_status == "on_leave"
    current_groups = get_role_groups(username)
    current_role = role_for_groups(current_groups)
    if next_enabled and next_role is None and current_role is None:
        raise RequestError(400, "利用を有効にする前にCognitoの権限を設定してください。")
    effective_role = next_role or current_role
    ensure_admin_remains(current_groups, current_enabled, effective_role, next_enabled)

    role_changed = bool(next_role and (len(current_groups) != 1 or current_role != next_role))
    signout_failed = False
    try:
        if role_changed:
            set_role_group(username, current_groups, next_role)
        if next_enabled != current_enabled:
            if next_enabled:
                COGNITO.admin_enable_user(UserPoolId=USER_POOL_ID, Username=username)
            else:
                COGNITO.admin_disable_user(UserPoolId=USER_POOL_ID, Username=username)
    finally:
        if "role" in data or "enabled" in data:
            try:
                COGNITO.admin_user_global_sign_out(UserPoolId=USER_POOL_ID, Username=username)
            except ClientError:
                signout_failed = True
                LOGGER.exception("Cognito global sign-out failed for target=%s", username)

    next_staff = dict(current_staff)
    if employee_number is not None:
        next_staff["employeeNumber"] = employee_number
    if on_leave != current_staff.get("onLeave", False):
        next_staff["onLeave"] = on_leave
    if next_staff != current_staff:
        metadata[username] = next_staff
        write_staff_metadata(metadata, metadata_etag)
    update_profile(username, display_name, effective_role, next_enabled, on_leave)

    LOGGER.info(
        "user-updated actor_sub=%s target=%s old_role=%s new_role=%s old_enabled=%s new_enabled=%s",
        actor_sub(claims), username, current_role, effective_role, current_enabled, next_enabled,
    )
    result = {
        "user": {
            "username": username,
            "displayName": display_name,
            "profileComplete": display_name is not None,
            "role": effective_role,
            "roleState": "assigned" if effective_role else "unassigned",
            "enabled": next_enabled,
            "employeeNumber": next_staff.get("employeeNumber", ""),
            "employmentStatus": "retired" if not next_enabled else "on_leave" if on_leave else "active",
        }
    }
    if signout_failed:
        result["warning"] = "Cognitoは更新されましたが、既存セッションの失効に失敗しました。既存トークンの期限まで権限が残る可能性があります。"
    return result


def reset_password(event, claims):
    username = validate_username(event.get("pathParameters", {}).get("username", ""))
    password = temporary_password()
    COGNITO.admin_set_user_password(
        UserPoolId=USER_POOL_ID, Username=username, Password=password, Permanent=False
    )
    warning = None
    try:
        COGNITO.admin_user_global_sign_out(UserPoolId=USER_POOL_ID, Username=username)
    except ClientError:
        LOGGER.exception("Cognito global sign-out failed for target=%s", username)
        warning = "仮パスワードは更新されましたが、既存セッションの失効に失敗しました。"
    LOGGER.info("password-reset actor_sub=%s target=%s", actor_sub(claims), username)
    result = {"temporaryPassword": password}
    if warning:
        result["warning"] = warning
    return result


def client_error_response(error):
    code = error.response.get("Error", {}).get("Code", "")
    LOGGER.error("Cognito user-management operation failed: %s", code)
    if code == "UsernameExistsException":
        return response(409, {"error": "同じ識別名のCognitoユーザーが既に存在します。"})
    if code == "UserNotFoundException":
        return response(404, {"error": "Cognitoユーザーが見つかりません。"})
    if code in ("InvalidParameterException", "InvalidPasswordException"):
        return response(400, {"error": "Cognitoが入力内容を受け付けませんでした。設定を確認してください。"})
    if code in ("TooManyRequestsException", "LimitExceededException", "ThrottlingException"):
        return response(503, {"error": "Cognitoの処理が混み合っています。少し待って再試行してください。"})
    return response(502, {"error": "Cognitoの処理に失敗しました。状態を再読み込みして確認してください。"})


def lambda_handler(event, context):
    claims = claims_from_event(event)
    try:
        route = event.get("routeKey", "")
        if route == "GET /shift-employees":
            roles = frozenset({"admin", "family"})
            require_role(claims, roles)
            with management_lock():
                require_role(claims, roles)
                accounts = account_list(claims, reconcile=False)["users"]
                fields = ("username", "displayName", "employeeNumber", "employmentStatus")
                return response(200, {"employees": [{key: account[key] for key in fields} for account in accounts]})
        require_role(claims)
        with management_lock():
            require_role(claims)
            if route == "GET /users":
                return response(200, account_list(claims))
            if route == "POST /users":
                return response(201, create_user(event, claims))
            if route == "PATCH /users/{username}":
                return response(200, update_user(event, claims))
            if route == "POST /users/{username}/temporary-password":
                return response(200, reset_password(event, claims))
            return response(404, {"error": "APIルートが見つかりません。"})
    except RequestError as error:
        return response(error.status, {"error": error.message})
    except ClientError as error:
        return client_error_response(error)
    except Exception:
        LOGGER.exception("User-management request failed")
        return response(500, {"error": "従業員アカウントの処理に失敗しました。再読み込みして確認してください。"})

# Authenticated save API

This API replaces the legacy `save-json`, `presign`, and `append` APIs. API
Gateway verifies the Cognito JWT; the function checks the access token's
issuer/client and the user's current Cognito enabled state, subject, and single
application role. The API restricts writable paths; the workers projection is
only writable by the user-management function.

The function needs `s3:ListBucket` so S3 reports a missing CSV as `NoSuchKey`
instead of `AccessDenied` when the first row is appended.

The existing application rewrites whole work-log files. Consequently, an
authorized worker can still alter work-log content; this API does not enforce
per-record ownership or make audit logs tamper-proof.

## Planting outlooks

Family/admin requests to `POST /save-json` with
`path: "logs/schedule/planting-outlook/all.json"` use a dedicated merge operation.
Send `plantingRef`, the last loaded `revision` (0 for a new lot), and `outlook`;
do not send a whole-file `content`. The outlook contains `status`, `checkedDate`,
`memo` and `months: [{month: "YYYY-MM", week: null, remainingUnits: null}]`.
Week is null or 1–5. Units are null (unconfirmed) or a nonnegative safe integer.
Months must be unique and not before the check month. The check date must be a
valid date no later than today in Japan. Status is `unconfirmed`, `good`,
`delayed`, `disease` or `finished`; finished rows must have zero units.
The server validates at most 24 monthly rows and a 1000-character memo.
An optional `estimatedTotalUnits` is the overall reference calculated from the
planted quantity. It must be a nonnegative safe integer; the sum of confirmed
monthly units must not exceed it. Null/missing leaves legacy records
unbudgeted. The value is persisted and returned with the lot so allocation
balances survive reloads. It does not automatically subtract past shipments or
discarded plants; monthly remaining units must reflect those separately.
Deploy this updated Lambda before publishing the allocation editor. The older
outlook Lambda omits this field; the browser treats that response as an
unconfirmed total save and prompts a reload/API update.

The document is `{schemaVersion: 1, lots: {plantingRef: record}}`. The server
merges only that lot, assigns its next revision and UTC `updatedAt`, and returns
`{ok: true, outlook: record}`. Other lots are retained. A stale lot revision
returns 409; an S3 ETag conflict is retried up to three times before returning
409. Invalid existing documents are not overwritten. Generic presigned writes
to this key are rejected. The original planting CSV and shipment CSV are never
updated by this operation.

Units represent the remaining quantity after shipments through the check date;
the browser subtracts subsequent shipments of the same lot and month. Only the
latest outlook is retained, not a historical snapshot series. The JSON uses the
existing public planning-data category: never include private personal or
contract-price information.

Deploy this Lambda **before** publishing the outlook modules and updated pages.
The existing API routes and `logs/*` Get/Put plus ListBucket permissions suffice.
The older Lambda rejects the new request rather than accepting a whole-file
overwrite. Test with `python -m unittest discover -s lambda\save-api -p
test_lambda_function.py` and the frontend outlook/planner tests.

## Deployment status and prerequisites

Deploy the stack using `template.yaml` and set `deploy/common/save/config.js`
to its `ApiBaseUrl` output. Test the API and affected save flows, and coordinate
static-site publication with blocking all three legacy unauthenticated
endpoints. Until those old endpoints are blocked, this change does not protect
the bucket, regardless of whether the new API is deployed.

The production legacy POST methods use `AWS_IAM` authorization, so unsigned
requests are rejected; appropriately authorized IAM-signed requests may still
invoke them. Old cached pages use the legacy endpoints and must be reloaded.
For rollback, restore the previous API Gateway deployments or change the
methods back to `NONE` and redeploy; doing so restores unauthenticated access.

The legacy fertilizer and pesticide master files are arrays and share names
with the old log-index paths. New log indexes use
`data/log-index/fertilizer.json` and `data/log-index/pesticide.json` instead.
Legacy object-shaped indexes are read as a fallback; verify historical index
coverage when migrating because existing array-shaped master files do not
contain a usable field log index.

Validate the SAM template and browser-to-AWS save flows in the target
environment before switching. Test worker, family and admin accounts, including
record entry, master editing, diary, plans, summaries and sign-out.

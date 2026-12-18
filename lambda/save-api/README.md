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

## Weight CSV concurrency

The existing `/append` route also accepts `read-weight` and `replace-weight`
operations. The former returns the CSV and its S3 ETag; the latter requires
that ETag and returns HTTP 409 instead of overwriting a newer version. The
shipping page and CSV editor/backup restore use these operations. The API
rejects unconditional `/presign`, `/append`, and `/save-json` writes to
`logs/weight/all.csv`.

Release the Lambda and static files together in a maintenance window: the new
pages need the updated Lambda, and old pages cannot save weight records after
the Lambda update. Reload all browsers. A previously issued presigned URL may
remain usable until its 60-second expiry, so wait at least that long after
blocking old writes before resuming edits. Block the legacy save endpoints as
described above; independently authorized S3 writes can still bypass this
application-level protection. The ETag protects the weight CSV itself, not
simultaneous changes to a separate harvest CSV.

New weight rows store their source harvest shipping-date allocations in the
`harvestAllocations` CSV column. Existing allocations, including splits across
dates, remain authoritative. Rows without allocations are matched using their
shipping date and planting ID. The shipping page displays unweighed harvests
for the selected date; change the harvest application's shipping date before
recording a postponed shipment. Missing harvests and excess shipped bins are
shown in the record-review page. Invalid allocation data blocks weighing for
the affected planting ID until it is corrected.

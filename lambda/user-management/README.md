# Cognito user management API

This API makes Cognito the authority for account state and the `admin`, `family`,
and `worker` application roles. `data/workers.json` remains a public profile and
schedule projection; the API synchronizes its role and active fields from Cognito
and never uses those fields to grant application access.

## Operations

- `GET /users`: admin-only Cognito account list, with profile names joined from
  `data/workers.json`. Email addresses are not returned.
- `GET /shift-employees`: admin/family read-only list containing only username
  (for linking shift settings), display name, employee number and employment
  status. It verifies the current Cognito role and does not reconcile profiles.
- `POST /users`: creates a Cognito user with a suppressed email invitation,
  assigns exactly one role group, and returns a one-time temporary password.
  An optional `employeeNumber` is stored in the private staff metadata.
  The email attribute follows the existing `username@invalid.example` convention.
- `PATCH /users/{username}`: updates profile name, one role group, or enabled
  state. Disabling an account keeps its Cognito user and profile for history,
  then revokes refresh sessions. It does not hard-delete users.
- `PATCH /users/{username}` also accepts an optional `employeeNumber` and an
  `employmentStatus` of `active` or `on_leave`. Leave does not change Cognito
  access. A disabled account is shown as `retired`; re-enabling it returns
  it to `active`.
- `POST /users/{username}/temporary-password`: replaces the user's password
  with a new temporary password and attempts to revoke existing sessions.

Role changes and disable operations invalidate Cognito refresh sessions. This
API and the authenticated save API also check the current Cognito account
state and role on each request. Other APIs that rely only on a JWT authorizer
may accept already-issued access tokens until expiration.

## Deploy

Deploy the SAM stack from the repository root:

```powershell
sam build --template-file lambda\user-management\template.yaml
sam deploy --stack-name yamamoto-farm-user-management-v2 --capabilities CAPABILITY_IAM --resolve-s3 --parameter-overrides UserPoolId=ap-northeast-1_OFiPcQjkC UserPoolClientId=mg1q2dnn576jln28m5sja6eaf WorkersBucket=yamamoto-farm-log PublicOrigin=https://d3sscxnlo0qnhe.cloudfront.net
```

Copy the `ApiBaseUrl` stack output into
`deploy/admin/users-api-config.js`. Do not publish the static `deploy` directory
until the authenticated save API has also been configured and the legacy
unauthenticated save endpoints are blocked; see `lambda/save-api/README.md`.
The API uses a Cognito JWT authorizer and checks both the permitted group
claim and the current Cognito account state and groups in Lambda. Its
execution role is limited to the configured user pool, `data/workers.json`,
and the management lock object.
Requests use conditional S3 writes to serialize management operations and
prevent simultaneous removal of the last administrator. Concurrent requests
receive a conflict and should be retried. A lock expires after 60 seconds if
the function stops without releasing it; keep the Lambda timeout below this
lease. Cognito console operations do not participate in this lock.

The stack creates a versioned, public-access-blocked S3 bucket for employee
numbers and leave status. This bucket is retained on stack deletion or
replacement; preserve and restore its contents when migrating stacks. Only the
user-management API accesses it; the shift employee list exposes the limited
fields above to authorized family members. The public `data/workers.json` does not
include those fields, but its `availableForWork` flag indicates whether each
person is selectable for work. Work-entry and daily-plan selectors omit
unavailable people; existing work records and shift configuration are retained.
Deploy the updated API and bucket before publishing the updated frontend, and
verify that the management API can access the bucket.

New users receive a generated temporary password in the admin page once. Share
it with the employee through the existing out-of-band process; the API does not
send email or log the password.

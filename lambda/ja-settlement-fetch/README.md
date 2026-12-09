# JA settlement capture

Run `npm ci` and `npm test` in this directory. On filesystems that cannot
reliably extract npm packages, copy the source and lockfile to a local staging
directory and run the same commands there.

Browser failures log only the operation (`step`) and `timeout` or `failed`
(`reason`) alongside the API stage. Do not log the original exception, page
contents, credentials, or request URLs: browser errors can contain secrets.
The client continues to receive the generic error and API stage.

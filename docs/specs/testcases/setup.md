# worker: admin API and GitHub connect flow

Scope: `/admin/*` (the admin API) and `/connect/github/*` (the GitHub App Manifest flow).
Layer: worker (the GitHub API is mocked). The old `/setup/*` is removed.
Setup is CLI-driven (`pulse setup`); see [cli.md](cli.md) for the CLI-side tests.

## fail-closed

- A Worker with required secrets unset returns a non-2xx response to all requests
- An `ENCRYPTION_KEY` shorter than 32 characters is treated as unconfigured (503), so a hand-rolled
  deployment cannot supply a passphrase-strength key (`security.md` §6)

## Admin API authentication (common to `/admin/*`)

- Requests are processed only when `Authorization: Bearer <admin_token>` matches `ADMIN_TOKEN`
- A missing header / non-Bearer format / mismatched token returns 401
- A token passed via the query string is not accepted as authentication
- The `Bearer` scheme is matched case-insensitively per RFC 7235 (`bearer` / `BEARER` are accepted),
  while an empty token, a different scheme, and a mismatched token all still return 401

## Response hygiene (`security.md` §5.2)

- Every `/admin/*` response, including a 401, carries `Cache-Control: no-store` and
  `X-Content-Type-Options: nosniff`
- Every `/connect/*` HTML response (entry page, success, error, owner mismatch) carries
  `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`,
  and a `Content-Security-Policy`
- The entry page's CSP permits form submission to `https://github.com` (the manifest POST);
  the other pages permit none

## POST /admin/sessions

- Returns a session nonce and expiration, and stores it in the Durable Object (TTL 10 minutes)
- Reissuing invalidates the previous session (only one session is valid at a time)
- A missing / non-string / empty `expected_owner` returns 400 and issues no session
- A malformed `expected_owner` (leading or trailing hyphen, consecutive hyphens, over 39
  characters, disallowed characters) returns 400
- The `expected_owner` is stored with the session and is not included in the response
- An `owner_type` of `user` / `organization` is stored with the session; omitting it stores `user`
- An `owner_type` outside those two values returns 400 and issues no session

## GET /admin/status

- Returns the injected `DEPLOY_ID` (for confirming deploy propagation) and `inbox_definitions: true`

## Inbox definitions (`/admin/inboxes`)

- `GET /admin/inboxes` returns every definition with its revision, and the instance revision; on
  a fresh instance that is what the routing binding declares, at revision 1
- `PUT` with `expected_revision: null` creates a definition: 200 with `changed: true`, and
  `GET /admin/inboxes/{inbox}` then returns it at the returned revision, with an omitted
  `subscribe` read back as `[]`
- `PUT` with the current revision replaces the definition; the instance revision follows
- `PUT` with a stale revision, or with `null` for a declared inbox, returns 409 `conflict` and
  changes nothing, even when the definition is identical
- `PUT` of the current definition with its keys in another order returns `changed: false` and
  keeps the revision
- `PUT` reports the instance's schedule counts before and after the write
- `PUT` with a definition the schema rejects returns 400 naming the field, with a schedule name
  replaced by `*` and the rejected value not echoed; a body that is not JSON, and a missing
  `expected_revision`, return 400
- `PUT` that would declare more than 50 schedules across the instance returns 400
- `DELETE` returns 200 with the instance revision and the schedule counts; `GET` then returns 404,
  and the inbox's stored events are still there
- `GET` and `DELETE` of an undeclared inbox, `constructor` included, return 404 `not_found`
- An invalid inbox name returns 400 on `GET`, `PUT` and `DELETE`
- Without the admin token, every inbox definition endpoint returns 401

## GET /admin/sources/:source/status

- Before the App is created, returns `{ app_created: false, created_at: null }`
- After a successful callback, returns `{ app_created: true }` and the stored `created_at` timestamp
- Recreating (a successful callback with a new session) changes `created_at`
- The response does not include the credential or encrypted data
- A source not in the adapter registry returns 404
- Every registered source answers, not just `github` — a Sentry secret that cannot be decrypted is
  as invisible as a GitHub one
- `app_created` / `created_at` appear only for `github`; the other sources return just the two
  secret fields

### secret health (`security.md` §6.1)

- With no secret stored: `{ secret_configured: false, secret_decryptable: false }`
- With a secret stored under the live `ENCRYPTION_KEY`:
  `{ secret_configured: true, secret_decryptable: true }`
- **With a secret stored under a different key: `secret_configured: true` but
  `secret_decryptable: false`** — the case a key change produces, which no other field reports
  (`app_created` and `created_at` stay unchanged, because a key change does not touch Durable
  Object storage)
- The response never contains the decrypted secret, and a failed decrypt returns 200 with
  `secret_decryptable: false` rather than a 500
- Per-source independence: one source decryptable and another not is reported as such

## PUT /admin/sources/:source/secret

- Encrypts the secret and stores it under key `webhook_secret:{source}`, after which that
  source's webhook can verify signatures with the new secret
- Re-running replaces the secret (idempotent)
- An empty or missing secret returns 400
- A source not in the adapter registry returns 404 (a typo must not silently succeed and leave
  the real source returning 503)
- A secret longer than 4096 characters returns 400 rather than failing inside the encoder

## POST /admin/inboxes/:inbox/schedules/:name/trigger

- For a declared schedule, enqueues a `schedule` event with `trigger: "manual"`, `scheduled_at` at
  the request time (seconds precision) and `source_event_id` `{name}:manual:{uuid}`, and returns 201
  `{ inbox, schedule, event_id, scheduled_at }` naming the stored event
- Every call stores a new event
- An undeclared inbox, an undeclared schedule, an inbox without schedules, and an inherited key
  (`constructor`, `toString`) return 404 without enqueueing
- A schedule written to the inbox definitions can be fired at once, and returns 404 once its
  definition is deleted
- Without the admin token, returns 401

## GET /connect/github (Manifest flow entry page)

- Opening with a valid session returns the manifest flow entry page
- No session / a mismatched session / an expired session returns 403 (the manifest content
  is not returned either)
- Viewing the page does not consume the session (a callback after viewing still succeeds)
- The manifest's webhook URL points to this Worker's own ingress endpoint
- The manifest declares the required permissions and subscribed events
- The App name carries a random suffix that is **not** derived from the session value, and differs
  between two renders of the same session (`security.md` §5.2)
- The manifest's absolute URLs come from `WORKER_ORIGIN` when it is bound, not from the request
  Host; without the binding they fall back to the request origin (`security.md` §5.3)
- The manifest JSON is HTML-escaped when embedded in the form attribute

### Where the manifest is posted (`api.md` §5)

- A session with `owner_type: "organization"` posts to
  `https://github.com/organizations/{expected_owner}/settings/apps/new`, not the personal endpoint
- A session with `owner_type: "user"` posts to `https://github.com/settings/apps/new`
- A session stored without an `owner_type` posts to the personal endpoint (the pre-field behavior)
- A session whose stored `owner_type` is neither `user` nor `organization` is invalid: the entry
  page and the callback both return 403, rather than the value being normalized to `user`
  (`security.md` §5.1)
- Either form target carries the session as its `state` query parameter
- The page names the expected owner, so the operator can see which account the App will belong to
  before submitting

## GET /connect/github/callback (code exchange)

- Only a callback whose `state` parameter matches the session is processed
  (a mismatch or expiration returns 403)
- A valid code retrieves the App credential (App ID / private key / webhook secret),
  encrypts it, and stores it in Durable Object storage
- After storing, the webhook ingress endpoint can verify signatures with the new secret
- The webhook secret is stored under key `webhook_secret:github`
- Success invalidates the session. A repeat callback with the same session, or another
  visit to `/connect/github`, returns 403 (the create flow runs at most once)
- If the code exchange fails, an error is shown and the credential is not stored.
  The session is not invalidated (it can be retried within the TTL)
- Re-running the create flow with a new session can overwrite the App credential
  (rotation via `--recreate`; a completed state does not cause a rejection)

### Owner verification (`security.md` §5.1)

- A callback whose App owner matches the session's `expected_owner` stores the credential
- The comparison is case-insensitive (`OctoCat` matches an expected `octocat`)
- **A callback whose App owner differs returns 403 and stores nothing** — no webhook secret, no
  private key, and an existing stored credential is left untouched (a recreate attempt under the
  wrong owner cannot destroy the working credential)
- An owner mismatch does not invalidate the session, so the flow can be retried within the TTL
- The mismatch page names the expected owner so the operator can tell which account to use
- A code-exchange response without an `owner.login` is treated as a failed exchange and stores
  nothing
- A session stored without an `expected_owner` is invalid: both `GET /connect/github` and the
  callback return 403 (fail-closed)

### Session lifecycle

- Verifying an expired session deletes the stored record rather than leaving it at rest
- A `code` that is not `[A-Za-z0-9_-]{1,256}` returns 400 without calling the GitHub API
- A code-exchange failure does not put the upstream response body in the page
- The real code-exchange request is one the Workers runtime accepts. Every other test injects a
  fake client, so the production one is otherwise never constructed — and a redirect mode the
  Fetch standard defines but workerd rejects made every exchange fail with a thrown request
- A redirect from `api.github.com` is a failed exchange rather than something to follow

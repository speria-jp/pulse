# Worker API

The normative specification for HTTP endpoints exposed by the Pulse Worker (list and request /
response formats). See `security.md` for the background on authentication design and
`architecture.md` §4 for delivery semantics.

---

## 1. Overview

The Worker API consists of 4 groups with different authentication methods.

| API group | Path | Authentication | Purpose |
|---|---|---|---|
| ingress | `POST /webhook/{source}` | source signature verification | Receiving webhooks from SaaS |
| consumer API | `/events*` | `Authorization: Bearer <consumer credential>` | Event pull / lease / ack (data plane) |
| admin API | `/admin/*` | `Authorization: Bearer <admin token>` | Administrative operations (control plane) |
| connect | `/connect/github*` | short-lived session nonce (URL) | Browser-based GitHub App Manifest flow |

Common notes:

- **fail-closed**: If a required secret (`ADMIN_TOKEN` / `CONSUMER_CREDENTIAL` / `ENCRYPTION_KEY`)
  is not set, all requests return 503 (`security.md` §5).
- **Error format**: `{ "code": string, "message": string }`. The `code` to HTTP status mapping is
  `invalid_request`=400 / `unauthorized`=401 / `forbidden`=403 / `not_found`=404 /
  `lease_conflict`=409 / `conflict`=409 / other=500, the same for every API group
  (`docs/conventions.md` §1.4). `conflict` is a write that lost a compare-and-swap
  (`PUT /admin/inboxes/{inbox}`, §4); it is a separate code from `lease_conflict` so that a caller
  never reads it as a lease failure.
- `message` names the parameter that was wrong and the bound it violated. It does not echo the
  request body or the rejected value back to the caller: a validator's own error text carries the
  input with it, which turns every 400 into a reflection of attacker-chosen bytes and makes the
  message unstable across dependency upgrades. Event IDs and lease IDs are exempt — they are
  Pulse-issued identifiers, and naming them is what makes a 404 or 409 diagnosable.
- Credentials are sent only via the Authorization header, never in the URL.
  Only a short-lived session nonce appears in the URL.

---

## 2. ingress

### POST /webhook/{source}

Receives a webhook from SaaS. Authentication is the source adapter's signature verification
(`events.md` §5, `security.md` §3).

- Unregistered source: 404 / missing or mismatched signature: 401 / source secret not registered
  or not decryptable (fail-closed): 503 / body size exceeded: 413 / JSON parse failure or an
  envelope that violates the schema: 400
- Checks are ordered by cost, so an unauthenticated caller cannot drive a Durable Object round trip
  and an AES decrypt with an unsigned request: unknown source → declared `Content-Length` →
  missing signature header → actual body size → secret lookup → signature verification
  (`events.md` §5). The secret lookup is one call to the `default` inbox's Durable Object, which
  also returns the inbox definitions when this isolate does not hold their current revision
  (`architecture.md` §3.1)
- The 503 body does not say *which* secret is missing. The endpoint is public, and the previous
  message told an anonymous caller whether setup had completed
- Evaluates the inbox definitions received with the secret and enqueues to every matching inbox
  (`architecture.md` §3.1), so a definition written through the admin API routes the next
  webhook. Definitions that cannot be read return 500

Response (200):

```jsonc
// One entry per matching inbox: each inbox is a separate Durable Object and issues its own
// event ID for its own copy, so there is no single `event_id` for a fan-out
{ "inboxes": [{ "inbox": "default", "event_id": "evt_...", "duplicate": false }] }
// When no inbox matches (drop; 2xx to avoid triggering a redelivery)
{ "dropped": true }
```

Fan-out is **not atomic** — the inboxes are separate Durable Objects with separate
transactions. What the endpoint guarantees instead is that a partial fan-out is visible and
repairable:

- Every matching inbox is attempted. A failing inbox no longer stops the ones after it from
  being tried at all
- **Any failure makes the response 500**, even when other inboxes succeeded. A 2xx shows green
  in the source's delivery UI, and neither GitHub nor Sentry redelivers automatically — a manual
  redelivery is the only repair path, so a partial fan-out reported as success is one nobody
  ever fixes
- A redelivery repairs it rather than duplicating: deduplication is per inbox
  (`architecture.md` §4.3), so inboxes that already hold the event answer `duplicate: true` and
  only the missing copies are written
- The failure is recorded as a structured `fanout_failed` log line naming which inboxes were
  written and which were not

---

## 3. consumer API

Common to all endpoints:

- Authentication: `Authorization: Bearer <consumer credential>` (mismatch returns 401)
- The target inbox is selected with `?inbox=<name>` (defaults to `default`; the name must match
  `[a-zA-Z0-9][a-zA-Z0-9_-]*` and be at most 64 characters, an invalid name returns 400). The same
  constraint is the key type of the routing config, so a name that ingress can write to is always a
  name a consumer can read from
- A well-formed name that the **instance's inbox definitions do not declare** returns 404
  `not_found`. A Durable Object is addressed by name and addressing one creates it, so without
  this check a typo (`?inbox=securty-alerts`) minted an empty Durable Object and answered every
  poll with `200 []` — indistinguishable from the inbox the operator meant simply being quiet.
  The rejected name is not echoed back (§1)
- The Worker reads the definitions from the `default` inbox's Durable Object and caches them per
  isolate for 60 seconds. A name the cache does not declare is checked with the Durable Object
  before the 404, so an inbox is reachable as soon as it is declared; a deleted inbox can stay
  reachable for up to 60 seconds (`architecture.md` §3.1)
- The normative source for event types (`AvailableEvent` / `LeasedEvent` / `PeekEvent`) is
  `packages/shared/src/inbox-store.ts`. The notification and listing endpoints do not include the
  payload; only claim / claim-next return the payload

### GET /events — listAvailable

Lists pending events (for notification; no payload).

- query: `max` (integer 1-1000), `wait_seconds` (integer 0-30; long poll: waits up to this many
  seconds for an event to appear. Out of range returns 400)
- Response: `AvailableEvent[]`

### GET /events/peek — peek

Peeks at events without changing their state.

- query: `max` (integer 1-1000), `status` (`pending | leased | completed | dead_lettered`)
- Response: `PeekEvent[]` (no payload)

### GET /events/{id} — one event's metadata

Looks up a single event by ID, in any status, without changing its state.

- Response: `PeekEvent` (no payload — the same shape peek returns for one row)
- An ID that does not exist in this inbox returns 404 `not_found`

This exists because a single event cannot be found by listing. `peek` returns a bounded window
ordered by `received_at` ascending, so `pulse event show` — which filtered a `peek` result
client-side — could only ever find the oldest `max` events, and reported anything past that as "not
found". The events an operator actually inspects are the ones just notified about, i.e. the newest,
which is exactly the unreachable end. Raising the limit moves the cliff instead of removing it, and
an unbounded limit is what `max` exists to prevent (§3), so the lookup has to be by key.

It returns metadata only, like peek: the payload is delivered by `claim` / `claim-next`, once a
consumer has taken responsibility for the event (`security.md` §2).

### POST /events/claim-next — claimNext

Both claim routes return leased events with exactly these fields:

- Nonempty strings `id`, `source_event_id` and `lease_id`, plus strings `source` and `event_type`
- `received_at` and `lease_expires_at` as integer epoch milliseconds
- `status` set to `leased` and `attempts` as a positive integer
- `subject` as a JSON string encoding a valid envelope subject (`events.md` §1).
  Validation preserves the original string, including whitespace.
- `payload` as a required, untrusted JSON value (including null)

Leases up to N events matching `pending AND available_at <= now`, oldest first.

- body: `{ "max"?: number, "lease_duration_seconds"?: number }` (`max` 1-1000;
  `lease_duration_seconds` 1-3600, defaults to 300)
- Response: `LeasedEvent[]` (includes payload and lease information)

### POST /events/{id}/claim — claim

Leases an event by ID. Returns 409 `lease_conflict` if the target is not pending or `available_at > now`. The event is eligible at the deadline. Missing IDs return 404.

- body: `{ "lease_duration_seconds"?: number }` (1-3600; defaults to 300). The upper bound
  matters because retention never deletes a leased event, so an unbounded lease would pin an event
  and its payload indefinitely
- Response: `LeasedEvent`

### POST /events/{id}/ack — ack

Reports successful processing. Accepted only if `event_id + lease_id` matches the current lease
(mismatch returns 409).

- header: `X-Lease-Id` (required; missing returns 400)
- Response: `{ "ok": true }`

### POST /events/{id}/retry — retry

Reports a retryable failure. Lease validation is the same as ack.

- header: `X-Lease-Id` (required)
- body: `{ "delay_seconds"?: number }` (integer 0-86400; backoff)
- Response: `{ "ok": true }`

---

## 4. admin API

Common to all endpoints: `Authorization: Bearer <admin token>`. A missing header, a non-Bearer
format, or a token mismatch returns 401. A token passed via query string is not accepted
(`security.md` §5). Every response — including the 401 — carries `Cache-Control: no-store` and
`X-Content-Type-Options: nosniff`, since these are control-plane responses and one of them returns
a session nonce (`security.md` §5.2).

### POST /admin/sessions

Issues a short-lived session nonce for the browser path (connect flow). TTL is 10 minutes, and
only one session may be valid at a time (reissuing invalidates the previous session).

The GitHub login the App is expected to belong to is bound to the session and checked at the
callback (`security.md` §5.1); it is required, so a session can never be issued without it.

The session also carries which *kind* of account that login is, because GitHub's App Manifest flow
has a separate creation endpoint for an organization (see `GET /connect/github` below).

- body: `{ "expected_owner": string, "owner_type"?: "user" | "organization" }`
  - `expected_owner` — a GitHub user or organization login (1–39 characters, alphanumerics and
    single interior hyphens). Missing, malformed, or not a string returns 400
  - `owner_type` — which of the two `expected_owner` is. Defaults to `user` when omitted, which is
    the behavior of a Worker that predates the field; any other value returns 400. It selects the
    form target of the connect page and is not part of the owner check, which still compares the
    created App's owner against `expected_owner` (`security.md` §5.1)
- Response: `{ "session": string, "expires_at": string }` (ISO 8601)

### GET /admin/status

Confirms deploy propagation. Returns the `DEPLOY_ID` injected at deploy time; the CLI polls until
the ID it injected is returned.

- Response: `{ "deploy_id": string | null, "inbox_definitions": true }`
- `inbox_definitions` says the Worker serves the inbox definition endpoints below. A Worker that
  predates them omits it, and answers those paths with 401 rather than 404: a path the admin
  router does not match falls through to the consumer API, whose credential the admin token is
  not. A client that gets a 401 from one of them reads this endpoint to tell an outdated Worker
  from an invalid token

### GET /admin/inboxes

Returns every inbox definition (`architecture.md` §3.1).

- Response: `{ "revision": number, "inboxes": { [inbox]: { "revision": number, "definition": InboxConfig } } }`.
  The top-level `revision` is the instance's: it changes on every write and every delete. Each
  inbox's `revision` is the instance revision of the write that last changed it
- `InboxConfig` is `{ "subscribe": SubscribeRule[], "retention_seconds"?: number, "schedules"?: { [name]: Schedule } }`
  (`architecture.md` §3.1, §3.2). A definition is stored and returned as it was parsed, so an
  omitted `subscribe` reads back as `[]`

### GET /admin/inboxes/{inbox}

- Response: `{ "inbox": string, "revision": number, "definition": InboxConfig }`
- An inbox name that fails the inbox name pattern returns 400 (as on every endpoint below); an
  undeclared inbox returns 404 `not_found`

### PUT /admin/inboxes/{inbox}

Creates an inbox definition, or replaces it whole.

- body: `{ "expected_revision": number | null, "definition": InboxConfig }`. `expected_revision` is
  required; `null` means "the inbox is not declared yet"
- A body that does not parse, or a `definition` the schema rejects, returns 400. The message names
  the field and the constraint, never the value (§1); a schedule name is caller-chosen, so it
  appears as `*` (`definition.schedules.*.cron`). A write that would declare more than 50 schedules
  across the instance returns 400
- An `expected_revision` that is not the inbox's current revision (`null` when it is not declared)
  returns 409 `conflict`, and writes nothing. This is checked before the definitions are compared,
  so an identical definition with a stale revision is still a 409
- A definition equal to the current one is not written, and leaves every revision unchanged
  (`changed: false`). Equality ignores key order and compares arrays in order; an omitted
  `retention_seconds` and an explicit one equal to the default are different definitions
- Response: 200 `{ "inbox": string, "revision": number, "changed": boolean, "schedule_count_before": number, "schedule_count_after": number }`.
  `revision` is the inbox's revision after the call. The schedule counts are across the instance,
  so a caller can tell when the instance gained its first schedule or lost its last

### DELETE /admin/inboxes/{inbox}

Deletes an inbox definition. There is no compare-and-swap: deleting is an explicit operation.

- An undeclared inbox returns 404 `not_found`
- Stored events are not deleted. Nothing routes to the inbox any more, the consumer API answers it
  with 404 within 60 seconds (§3), and retention drains what is left under the default
  (`architecture.md` §4.6)
- Response: 200 `{ "inbox": string, "revision": number, "schedule_count_before": number, "schedule_count_after": number }`.
  `revision` is the instance's revision after the delete

### GET /admin/sources/{source}/status

The provisioning health of one source. Never includes the credential or any decrypted value. A
source not in the adapter registry returns 404.

- Response: `{ "secret_configured": boolean, "secret_decryptable": boolean }`
- For `github`, additionally: `{ "app_created": boolean, "created_at": string | null }` (ISO 8601).
  `created_at` is when the App credential was stored, used to detect completion of `--recreate`
  (by the value changing)

`secret_decryptable` is answered by **attempting the decrypt** with the live `ENCRYPTION_KEY`
binding and reporting whether it succeeded — not by comparing a stored key fingerprint. Deciding it
this way needs no stored state, so it works on an instance provisioned before the field existed,
and it measures the thing that matters rather than a proxy for it.

The signal exists because a mismatched `ENCRYPTION_KEY` is otherwise invisible. Every other status
this API reports comes from Durable Object storage, which a key change does not touch: `app_created`
stays true, `created_at` keeps its old value, and the instance looks provisioned while
`POST /webhook/{source}` fails on every delivery (`security.md` §6). It is reported per source
because each source has its own `webhook_secret:{source}`, so one can be readable while another
is not.

### PUT /admin/sources/{source}/secret

Encrypts and stores the source's webhook secret under `webhook_secret:{source}` (idempotent;
re-running replaces the value).

- body: `{ "secret": string }` (empty or missing returns 400)
- Response: `{ "ok": true, "source": string }`

### POST /admin/inboxes/{inbox}/schedules/{name}/trigger

Fires a schedule now, so a consumer can be tested without waiting for the next scheduled time
(`architecture.md` §3.2). Only a schedule the inbox's current definition declares can be fired:
an undeclared inbox or schedule returns 404. The definition is read from the `default` inbox's
Durable Object on every call, so a schedule can be fired as soon as it is written.

- body: none
- Enqueues one schedule event (`events.md` §8) into the inbox, with `subject.trigger: "manual"`,
  `scheduled_at` set to the time of the request (seconds precision) and `source_event_id`
  `{name}:manual:{random}`. Every call enqueues a new event, and it never collides with the cron
  firing of the same scheduled time
- Response: 201 `{ "inbox": string, "schedule": string, "event_id": string, "scheduled_at": string }`.
  `event_id` is the event's ID in the inbox (`evt_…`), usable with `GET /events/{id}`

---

## 5. connect (browser-facing)

Protected by the session nonce (`security.md` §5). A missing, mismatched, or expired session
returns 403 (the manifest content is also not returned).

Every HTML response carries `Cache-Control: no-store`, `Referrer-Policy: no-referrer`,
`X-Content-Type-Options: nosniff`, and a `Content-Security-Policy` (`security.md` §5.2).

### GET /connect/github?session={session}

The entry page (HTML) for the GitHub App Manifest flow. Displaying the page does not consume the
session. The App name carries a random suffix so recreated Apps stay distinguishable; it is
generated per page render and is **not** derived from the session value (`security.md` §5.2). The
manifest's absolute URLs come from the `WORKER_ORIGIN` binding, not the request Host
(`security.md` §5.3).

The page posts the manifest to the creation endpoint that matches the session's `owner_type`:

| `owner_type`   | form target                                                     |
| -------------- | --------------------------------------------------------------- |
| `user`         | `https://github.com/settings/apps/new`                            |
| `organization` | `https://github.com/organizations/{expected_owner}/settings/apps/new` |

`https://github.com/settings/apps/new` always creates the App under the signed-in personal
account, so an organization owner has to be routed to the organization endpoint or the App is
created in the wrong place and the callback rejects it. Both targets are on `https://github.com`,
which the page's `form-action` policy already allows.

### GET /connect/github/callback?code={code}&state={session}

The redirect target from GitHub. A `code` that is not `[A-Za-z0-9_-]{1,256}` returns 400 without
calling GitHub. Matches `state` against the session, exchanges the code for an
App credential, verifies the created App's owner against the session's `expected_owner`, and stores
the credential encrypted. Invalidates the session on success (ensuring the creation flow runs only
once). On code exchange failure, returns 502 and does not invalidate the session (retry is possible
within the TTL). **On owner mismatch, returns 403, stores nothing, and does not invalidate the
session** (`security.md` §5.1). The response is HTML (success or error page).

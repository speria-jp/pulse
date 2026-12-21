# Architecture

Specification for Pulse's architecture, event processing model, and delivery pipeline.

---

## 1. Overview and scope of responsibility

Pulse is a **Durable Event Inbox** for local AI agents that may go offline.
It receives and persists SaaS events (the first target is GitHub webhooks) on Cloudflare,
and local consumers process them via pull / lease / ack.

Pulse's responsibility ends at "durably receiving events and providing delivery primitives
(listen / claim / ack / run)". Which execution environment and supervision mode (attended /
unattended, sandbox, launch trigger) runs the consumer is up to the user; Pulse only documents
recommended configurations as recipes.

The consumer being **pull-based** is what separates Pulse from a webhook gateway. Mature
gateways exist (whook, Convoy) and they persist, deduplicate, retry, and dead-letter — but
they deliver over HTTP push, which assumes an endpoint that is up when the event arrives. A
local agent is not: it is offline for hours at a time, so it needs somewhere to pull from once
it wakes. Pulse deliberately does not compete on gateway features; it owns the inbox side of
that boundary.

---

## 2. Component structure

```text
GitHub / Slack / Linear / ... (SaaS webhook)
      │ POST /webhook/{source}
      ▼
Stateless Cloudflare Worker (ingress)
  - source adapter registry (statically registered; unregistered sources return 404)
  - adapter.verify: signature verification (secret supplied from DO storage)
  - adapter.extract: envelope generation
  - routing config evaluation (§3.1): determine target inbox(es) (fan-out) / drop on mismatch
      │
      ▼
Inbox Durable Object (one per logical inbox)
  - persistence to SQLite
  - dedup
  - claim / ack / retry
  - retention / max depth / overflow
      ▲
      │ HTTPS listen / claim
Local CLI / Agent
  - subscribes to event.available
  - claims when starting processing
  - ack on success / retry on failure
```

Per-source differences (signature verification, envelope extraction) are implemented as
adapters under `packages/sources/{source}` and statically registered in the worker's registry.
See `docs/specs/events.md` §5 for the interface and division of responsibilities.

Besides the per-inbox event streams, the instance needs somewhere durable to keep its
control-plane state: webhook secrets, the stored GitHub App credential, and short-lived setup
sessions. Rather than introducing a second Durable Object class, the **DO of the `default`
inbox doubles as that store** — the Worker addresses it by the fixed name `default`. This is
why the ingress path can be stateless while still verifying signatures: it fetches the secret
from that DO on each request.

---

## 3. Inbox model

The unit of a Durable Object is "one logical inbox" that requires sequencing and consistency.

```text
inbox:{name}
```

Example: `inbox:orca-reviews`, `inbox:issue-triage`

inbox and consumer are treated as independent concepts.

- **inbox**: A named, durable event stream. A persistent resource, and the scoping unit for
  routing, retention, and credentials.
- **consumer**: The executing entity (process / agent) that pulls from an inbox. A runtime
  concept with no persistent identity.

If multiple processes pull from a single inbox, they act as competing consumers. Therefore
**the consumers pulling from a single inbox must be interchangeable (i.e., perform the same
processing)**. Mixing different processing into the same inbox causes events to be distributed
rather than duplicated. For different use cases, create separate inboxes and have the ingress
Worker copy events into each inbox (fan-out).

Deployment consists of each engineer's personal instance (§6), and the deployment itself
forms the account boundary. For this reason, inbox names do not include a tenant identifier.
If centrally shared multi-tenant operation becomes necessary in the future, a prefix such as
`inbox:{tenant}:{name}` will be introduced at that point.

### 3.1 Routing configuration (subscription filters)

Which events go into which inbox is declared via per-inbox subscribe rules. There is no
separate "subscription filter" configuration; event type filtering is unified into this
routing.

```jsonc
{
  "inboxes": {
    "default":  { "subscribe": [{ "source": "github", "event_types": ["pull_request.*", "issues.*"] }] },
    "ci-watch": { "subscribe": [{ "source": "github", "event_types": ["push.*"] }], "retention_seconds": 259200 }
  }
}
```

- After generating the envelope, ingress evaluates the rules and **copies the event to all
  matching inboxes** (fan-out)
- **Events that match no inbox are dropped without being enqueued**. A drop returns 2xx to the
  sender (so as not to trigger redelivery), and the count is made observable (structured
  logging)
- `event_types` supports only three pattern kinds: exact match (`pull_request.opened`),
  prefix wildcard (`pull_request.*`), and match-all (`*`)
- `subscribe` may be omitted and then means `[]` (the inbox receives no routed events)
- `retention_seconds` (integer, at least 7200, default 86400) sets the inbox's retention (§4.6)
- When no configuration exists, the default is "the `default` inbox subscribes to all events
  from all sources"
- The deployed configuration is also the **registry of inbox names**: the consumer API rejects a
  name it does not declare, so an inbox exists for a reader exactly when ingress would write to
  it (`api.md` §3)
- Fan-out is **not atomic**, and cannot be: the inboxes are separate Durable Objects with
  separate transactions. The guarantee is that a partial fan-out is visible and repairable —
  every matching inbox is attempted, any failure makes the whole request 5xx, and a redelivery
  writes only the copies that are missing (`api.md` §2, §4.3). The alternative reading, that a
  2xx means "delivered to the inboxes that were reachable", is the one worth refusing: neither
  GitHub nor Sentry redelivers automatically, so an inbox that silently missed an event stays
  missing it

The normative source for this configuration is the local profile config
(`docs/specs/cli.md` §1.1); `pulse setup` / `pulse deploy` inject it into the Worker as a plain
text binding. Configuration changes take effect via `pulse deploy`. No dynamic configuration
API is provided server-side (change frequency is low, so this follows the idempotent model of
"the profile is normative, deploy converges it"). The choice is deliberately the reversible
one: a dynamic configuration API can be added later on top of a static binding, whereas
retiring a dynamic API once instances depend on it is much harder.

---

## 4. Delivery semantics

### 4.1 Basic model

- The consumer is **pull-based**.
- Delivery is **at-least-once**. The consumer must process idempotently or tolerate
  duplicates.
- The server-side event state has four values: `pending / leased / completed /
  dead_lettered`.
- Each consumer API operation selects the target inbox via the `inbox` query parameter
  (defaults to `default` if omitted). A malformed name yields `invalid_request`; a well-formed
  name the deployed routing config does not declare yields `not_found` (§3.1).

```text
pending ── claim ─▶ leased ── ack ──▶ completed
   ▲                   │
   └────── retry / lease timeout ──┐
                                   ├─ attempts < max_attempts  → pending
                                   └─ attempts >= max_attempts → dead_lettered
```

### 4.2 Notification

The server holds no notification state. `listen` long-polls pending events on the client
side and converts them to JSONL. Suppressing duplicate output of the same event is done via a
set of already-seen IDs inside the listen process. Re-notifying unclaimed events when the
listen process restarts is accepted as a safeguard against missed events.

`listAvailable` (`GET /events`) supports server-side long polling: specifying
`wait_seconds` (integer 0–30; out of range yields `invalid_request`) makes it wait up to that
many seconds for a pending event to appear before responding. Responds immediately when
unspecified.

The wait is implemented by re-querying the Durable Object on a fixed interval, so an enqueue
during the wait is observed within one interval rather than instantly. The interval is one
second: a Durable Object holds no cross-request notification state, so the interval is a
straight trade of delivery latency against request cost, and a consumer waiting on a webhook
that has not arrived yet does not care about the difference between 100 ms and 1 s. At 100 ms an
idle 30-second poll cost 300 Durable Object round trips.

A lease does not start at notification time. The lease is acquired only when the agent
reacts and calls `claim`.

If multiple listen clients subscribe to the same inbox and duplicate notifications become
costly, server-side notification assignment (notify one client at a time, and re-notify a
different client if it times out without claiming) can be added. This is an additive
optimization that does not change the contract visible to the CLI (`event.available` →
`claim`), and it is not implemented.

### 4.3 Deduplication

`UNIQUE(source, source_event_id)` prevents duplicate ingestion. See
`docs/specs/events.md` for the kinds of IDs.

The constraint is **per inbox**, since each inbox is its own Durable Object with its own
table. That is what makes a redelivery a repair rather than a duplication: replaying a
webhook that reached some inboxes and not others writes only the missing copies (§3.1).

### 4.4 Lease (claim / claimNext)

Lease acquisition is split into two operations.

- `claim(eventId)`: Leases by specifying an ID. Used by an agent that received a
  notification via listen. Requires `pending AND available_at <= now`. A pending event still in backoff returns a conflict without changing the row.
- `claimNext(options)`: Leases up to N events matching `pending AND available_at <= now`,
  oldest first. Used by `pulse run` / `pulse next`.

Both perform the following within a single consistency boundary.

1. Reclaim `leased` events whose `lease_expires_at <= now`. On reclaim, move to
   `dead_lettered` if `attempts >= max_attempts`, otherwise back to `pending`.
   Reclaiming reads before it writes: with no expired lease present it issues a query and no
   `UPDATE`, because every lease operation performs this step and the idle case is the common one
2. Select the target event(s), set a new `lease_id` and `lease_expires_at`, and
   `attempts += 1`
3. Return event details (including payload) and lease information

**`attempts` is incremented every time a lease is granted** (delivery-count semantics). An
event reclaimed via lease timeout after a consumer crash is also counted as an attempt, and it
becomes a dead letter once `max_attempts` is reached. There is no permanent redelivery without
going through an explicit retry.

Even if multiple claim / claimNext calls arrive concurrently for the same inbox, the same
event is never leased to more than one of them at a time.

### 4.5 ack / retry

ack is accepted only when `event_id + lease_id` matches the current lease. A delayed ack
from a stale lease must not delete an event that has already been re-leased.

Both reclaim expired leases first, exactly as §4.4 does, so an expired lease is rejected on its
own terms rather than only when some other consumer happens to have re-leased the event. Without
that step a consumer whose lease ran out could still ack — the row keeps `status = 'leased'` and
its `lease_id` until some lease operation reclaims it, so on an inbox nobody is polling the
expiry has no effect and the timeout silently does not hold.

retry updates the following (`attempts` is not incremented again, since it was already
incremented at claim time).

- `status = pending` (`dead_lettered` if `attempts >= max_attempts`)
- `available_at = now + backoff`
- `lease_id = NULL`
- `lease_expires_at = NULL`

### 4.6 retention / overflow

`retention_seconds` is declared per inbox in the routing configuration (§3.1). `max_depth` and
`overflow_policy` are specified below but not yet configurable or enforced.

```jsonc
{
  "retention_seconds": 86400,
  "max_depth": 1000,
  "overflow_policy": "drop_oldest"
}
```

Overflow policies:

- `drop_oldest`: delete the oldest pending event to accept the new one
- `drop_new`: reject the new event
- `reject`: fail the enqueue and return a non-2xx to the sender

**`max_depth` and `overflow_policy` are not enforced yet**: an inbox that is never consumed
grows until `retention_seconds` removes its events. Only retention bounds an inbox today.

`leased` events are excluded from `drop_oldest` and retention deletion targets (the
decision is made after the lease is resolved). The number of deleted/rejected events must
always be observable.

Retention deletion runs periodically via a DO Alarm (it fires even without an incoming
request). Each pass first recovers leases with `lease_expires_at <= now` as in §4.4,
then uses the same timestamp to delete events with `received_at < now - retention_seconds`
and their payloads, including events just recovered. Active leases survive. The alarm is
re-armed only while events remain. An enqueue schedules the alarm only when none is already pending. Rescheduling on every
enqueue would let a steady arrival rate push the deletion pass indefinitely into the future — a
Durable Object has one alarm, so `setAlarm` replaces the pending one, and the inbox that most
needs retention (the busy one) is exactly the inbox where it would never run.

The minimum of 7200 seconds exists because retention also bounds deduplication: deleting an event
deletes its `UNIQUE(source, source_event_id)` row, so a redelivery that arrives after the deletion
is stored again. Two hours keeps that window well beyond any automatic redelivery.

The retention pass reads the deployed routing configuration on every run, so a changed
`retention_seconds` applies from the next pass after `pulse deploy`. An inbox that is no longer
declared (after `pulse inbox delete`) keeps draining under the default. A pass that fails, for
example on a malformed configuration, deletes nothing, is logged, and schedules the next pass, so
retention resumes once the configuration is fixed even in an inbox that receives no more events.

Default values (tuned operationally):

- lease duration: 300 seconds
- max_attempts: 5
- default retry backoff: 60 seconds
- `retention_seconds`: 86400 (24 hours) unless the inbox declares one

---

## 5. Storage

### 5.1 storage abstraction

Isolates Cloudflare-specific implementation details from the CLI / source adapters.

```ts
interface InboxStore {
  enqueue(event: EventEnvelope): Promise<EnqueueResult>;
  listAvailable(options: ListAvailableOptions): Promise<AvailableEvent[]>;
  claim(eventId: string, options: ClaimOptions): Promise<LeasedEvent>;
  claimNext(options: ClaimNextOptions): Promise<LeasedEvent[]>;
  ack(eventId: string, leaseId: string): Promise<void>;
  retry(eventId: string, leaseId: string, delaySeconds: number): Promise<void>;
  peek(options: PeekOptions): Promise<EventEnvelope[]>;
}
```

### 5.2 Implementation

From the start, this is a SQLite-backed Durable Object implementation (one per logical
inbox). D1 is not used.

- A Durable Object runs single-threaded per instance, so concurrent `claim` calls against one
  inbox are serialized by the platform. This is what makes "never lease the same event twice"
  (§4.4) a property of the storage layer rather than of a lock protocol
- D1 requires additional setup steps (`wrangler d1 create` and binding configuration),
  whereas DO is self-contained in code, which is favorable for setup UX (§6)
- The table definitions (§5.3) assume SQLite and work as-is on DO
- Avoids D1 → DO migration churn

Cloudflare Queues is not used as the transport either. Its consumer model does not match the
one in §4: queue depth and drop policy are not configurable, HTTP pull is short polling rather
than long polling, the ack target is a transient receipt rather than an event ID that survives
redelivery, and payloads are capped at 128KB.

Division of responsibility if D1 is used alongside DO in the future:

```text
Durable Object = normative source for event and lease state
D1             = inbox registry, configuration, cross-cutting metrics
```

Events are not synchronously double-written to both DO and D1. Until cross-cutting search
or an admin dashboard is needed, either D1 is not added, or it holds only asynchronously
aggregated information.

### 5.3 Table definitions

Metadata and payload are kept in separate tables. This structurally guarantees that
high-frequency read paths such as notification, listing, and lease never physically touch
pages holding a payload that can grow large. (Since SQLite's `ALTER TABLE ADD COLUMN` always
appends at the end, a single-table convention of "keep payload last" naturally breaks down
across migrations.)

```sql
CREATE TABLE events (
  id                TEXT PRIMARY KEY,
  source            TEXT NOT NULL,
  source_event_id   TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  received_at       INTEGER NOT NULL,
  available_at      INTEGER NOT NULL,

  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'leased', 'completed', 'dead_lettered')),
  lease_id          TEXT,
  lease_expires_at  INTEGER,
  attempts          INTEGER NOT NULL DEFAULT 0,

  subject           TEXT NOT NULL,

  UNIQUE(source, source_event_id)
);

CREATE INDEX events_pull
ON events(status, available_at, received_at);

CREATE TABLE event_payloads (
  event_id  TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  payload   TEXT NOT NULL
);
```

- Writes to the two tables happen within the same transaction.
- Only `claim` / `claimNext` and `pulse event show` read the payload.
- `subject` is stored as a JSON string. It is not a search target.
- Add `completed_at`, `last_error`, `dead_lettered_at` to `events` as needed.

### 5.4 payload size

D1 / SQLite-backed Durable Objects have a maximum row size of 2MB. Pulse imposes an
explicit limit of **1MB** on the received body; a larger body is rejected with 413 and
nothing is stored. If larger payloads are needed in the future, the body
will be stored in R2, and the `event_payloads` row will store the object key, size, and hash.
This offload is contained entirely within the `event_payloads` table and does not affect the
`events` schema or its read path.

---

## 6. Deployment and setup

The distribution model is "each engineer deploys a personal instance to their own
Cloudflare account". The only assumption made is that the user holds a Cloudflare account;
minimizing setup friction is treated as a first-class design goal.

### 6.1 pulse setup (CLI-driven deployment)

The CLI is the entry point for setup; browser-initiated deployment (e.g., a Deploy to
Cloudflare button) is not supported.

- The CLI package (npm) bundles a pre-built Worker, and `pulse setup` deploys it via
  the Cloudflare API. No need to clone a template repository. If you want to modify the
  Worker, you can also deploy it yourself from source (an escape hatch).
- The CLI generates a consumer credential (long-lived) and an admin token (a long-lived
  credential for admin operations; `docs/specs/security.md` §5) locally, and includes them in
  the Worker version upload as a `secret_text` binding. Because code and secrets are applied
  atomically in a single version upload, a state where "a Worker is published without its
  secrets configured" never exists. It also injects a `DEPLOY_ID`, unique per deployment, as
  a plain text binding (for propagation verification; returned by `GET /admin/status`).
- Secrets are also written to the local config file (profile), and subsequent re-runs /
  redeployments **reuse the same values**. setup is idempotent: it inspects the current state
  and runs only the steps that are needed. Code-only updates are done via `pulse deploy`
  (`docs/specs/cli.md` §2).
- The routing configuration (§3.1) is also read from the profile config and injected into
  the same version upload as a plain text binding (it is not a secret). Configuration changes
  take effect via `pulse deploy`.
- The Worker is fail-closed: if a required secret is not configured, it rejects all
  requests (a safeguard against missing secrets when deploying from source yourself).

### 6.2 GitHub connection: App Manifest flow

Plain manual webhook configuration is not used. Connection is automated via the GitHub App
Manifest flow.

1. After deployment completes, `pulse setup` checks the App's creation status via
   `GET /admin/sources/github/status`. If already created, it reports "configured"; if not
   created, it directs the user to `pulse connect github` and exits (idempotent; the
   connection flow is started only via an explicit command)
2. `pulse connect github` issues a short-lived session nonce
   (`docs/specs/security.md` §5) via `POST /admin/sessions`, and opens
   `/connect/github?session=...` in the browser. The Worker returns the manifest flow's
   starting page only if the session validates
3. When the user approves on GitHub, a personal GitHub App with the webhook URL, secret,
   and permissions already provisioned is created in one click
4. The callback from GitHub matches the session against the manifest flow's `state`
   parameter, exchanges the code, and stores the encrypted App credential in Durable Object
   storage (`docs/specs/security.md` §6). The session is invalidated on success (single-use).
   The App name's suffix is the first 8 characters of the session value, which changes on
   every re-creation
5. The CLI polls `/admin/sources/github/status` to detect App creation completion and
   displays it
6. From then on, adding repositories to watch is done simply by checking them in GitHub's
   App installation screen

App re-creation (credential rotation) explicitly re-runs the same flow via
`pulse connect github --recreate` (the old App remains on GitHub, so the user is told to
delete it manually).

The permissions / events declared in the manifest follow the policy "**permissions are
broad from the start, and events are also a somewhat broad fixed set**". There is no REST API
to change an App's permissions / events later — it requires a manual operation in GitHub's
settings screen — but adding a permission requires re-approval at every installation, whereas
adding an event takes effect immediately with just a settings-screen change, as long as the
corresponding permission already exists. Securing permissions up front makes adding events
later lightweight. Event filtering itself is done via Pulse's own routing configuration
(§3.1).

As a byproduct of becoming an App, an API credential is obtained, which gives Pulse a way to
call the GitHub API — for re-fetching truncated portions of large payloads, or reconciling
missed webhooks.

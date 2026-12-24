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
control-plane state: webhook secrets, the stored GitHub App credential, short-lived setup
sessions, and the inbox definitions (§3.1). Rather than introducing a second Durable Object class,
the **DO of the `default` inbox doubles as that store** — the Worker addresses it by the fixed name
`default`. This is why the ingress path can be stateless while still verifying signatures and
routing: it fetches the secret, together with the inbox definitions it routes by, from that DO on
each request.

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
routing. Each inbox has a **definition** — its subscribe rules, `retention_seconds` and
`schedules` — and the definitions of all inboxes together form the instance's routing
configuration, shown here as a whole:

```jsonc
{
  "inboxes": {
    "default":  { "subscribe": [{ "source": "github", "event_types": ["pull_request.*", "issues.*"] }] },
    "ci-watch": { "subscribe": [{ "source": "github", "event_types": ["push.*"] }], "retention_seconds": 259200 },
    "routine": {
      "retention_seconds": 1209600,
      "schedules": {
        // cron is evaluated in UTC: 00:00 UTC on Monday is 09:00 in Asia/Tokyo
        "weekly_report": { "cron": "0 0 * * 1", "timezone": "UTC", "data": { "prompt": "Summarize last week's merged PRs" } }
      }
    }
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
- `schedules` declares timers whose events go straight into the inbox, without passing through
  any subscribe rule (§3.2)
- Unknown keys on an inbox are rejected rather than ignored: a misspelled `"schedule"` (singular)
  would otherwise be dropped silently, so the schedules never fire and `pulse deploy` removes the
  Cron Trigger
- A subscribe rule may not name the source `schedule`: it is reserved for those events, which
  never pass through subscribe rules, so such a rule could never match (`events.md` §8)
- The inbox definitions are also the **registry of inbox names**: the consumer API rejects a
  name they do not declare, so an inbox exists for a reader exactly when ingress would write to
  it (`api.md` §3)
- Fan-out is **not atomic**, and cannot be: the inboxes are separate Durable Objects with
  separate transactions. The guarantee is that a partial fan-out is visible and repairable —
  every matching inbox is attempted, any failure makes the whole request 5xx, and a redelivery
  writes only the copies that are missing (`api.md` §2, §4.3). The alternative reading, that a
  2xx means "delivered to the inboxes that were reachable", is the one worth refusing: neither
  GitHub nor Sentry redelivers automatically, so an inbox that silently missed an event stays
  missing it

**Where the definitions live.** The normative copy of every inbox definition is in the storage
of the `default` inbox's Durable Object (§2), one key per inbox, each with a revision:

- The instance has a revision that goes up by one on every write (create, replace, delete). An
  inbox definition carries the instance revision of its last write, so a write to one inbox never
  changes another inbox's revision
- Definitions are read and written one inbox at a time through the admin API (`GET` / `PUT` /
  `DELETE /admin/inboxes/{inbox}`, `api.md` §4). A write replaces the inbox's whole definition,
  is validated against the same schema as the configuration above, and keeps the 50-schedule limit
  (§3.2) across the instance. A `PUT` names the revision it was based on and is refused with
  `conflict` when that is no longer the inbox's revision (a compare-and-swap). A `PUT` of the
  definition already stored writes nothing and leaves every revision unchanged
- What the Durable Object reads back from its own storage is validated before use; a stored
  definition that does not validate fails the read loudly
- Only the `default` inbox's Durable Object holds definitions. The methods that read or write
  them throw in any other inbox's Durable Object, so a caller that addressed the wrong stub fails
  instead of starting a second, empty registry

**Initialization.** The first read or write of the definitions initializes them, once per
instance:

1. When the Worker carries a `ROUTING_CONFIG` plain text binding (the routing configuration as
   JSON, injected at deploy time, §6.1), every inbox in it is written with revision 1
2. Otherwise the implicit default is written with revision 1: the `default` inbox subscribing to
   `*` from every source in the adapter registry at that moment. A source adapter added to the
   Worker afterwards is not subscribed automatically
3. The instance revision becomes 1

After initialization the binding is never read again. A binding that does not parse initializes
nothing and fails the read, so ingress and the consumer API answer 500 until it is fixed.

**Reading the definitions.** Every reader asks the `default` inbox's Durable Object, naming the
revision it already holds:

| Reader | How | Delay before a write takes effect |
|---|---|---|
| ingress | in the same Durable Object call that fetches the webhook secret; the definitions are sent only when the isolate does not hold the current revision | none |
| consumer API (is the inbox declared?) | cached per isolate for 60 seconds; a name the cache does not declare is checked with the Durable Object before answering 404 | none for an added inbox; up to 60 seconds for a deleted one |
| retention pass (§4.6) | asks for its own inbox's definition on every pass | none |
| Cron Trigger tick and manual trigger (§3.2) | asks on every tick or call; the definitions are sent only when the isolate does not hold the current revision | none |

- An isolate parses a revision once, when it first receives it, as it parsed the binding once
  before. The ingress call happens before signature verification (`events.md` §5), so an
  unsigned request costs at most one transfer and parse per isolate and revision, and the Workers
  Free plan's 10 ms of CPU per invocation is not spent on the definitions again on every request
- Definitions that cannot be read — the Durable Object call fails, or what it returns does not
  parse — fail the request loudly (500)
- The consumer API caches because asking on every request would double its Durable Object
  requests, which share the Workers Free plan's daily quota with ingress. It re-checks before a
  404 because `pulse listen` exits on 404 (`cli.md` §3.1): an inbox declared a moment ago must not
  be refused for up to a minute. Only a caller holding the consumer credential can cause a
  re-check

**Why a configuration API.** The definitions used to be only a plain text binding injected from
the local profile, with no server-side configuration API, as the reversible choice: an API could
be added later on top of a binding. Two needs added it: a consumer repository keeps its own
inbox's definition and applies it without touching any other inbox, and the definition in effect
can be read back and compared before a change. Both are per-inbox keys read and written
atomically, which a Durable Object provides. Rewriting the binding per inbox instead would replace
the Worker's code with whatever bundle the applying CLI carries, would need a Cloudflare credential
rather than the admin token, and would silently lose one of two concurrent changes.

### 3.2 Schedules

An inbox can also receive events the Worker generates on a timer. A schedule is declared on the
inbox that receives it — "this inbox receives an event every Monday at 00:00 UTC" — and its events are
enqueued into that inbox directly: they are not evaluated against any subscribe rule, and one
schedule is never fanned out to several inboxes (declare it on each inbox that needs it). An inbox
may have both subscribe rules and schedules; the rule that every consumer of an inbox must be
interchangeable (§3) still applies, so mix them only when one consumer handles both.

| Field | Required | Meaning |
|---|---|---|
| `cron` | yes | A five-field cron expression: minute, hour, day of month, month, day of week. No seconds field, no nicknames (`@daily`). Extensions are listed below |
| `timezone` | yes | Must be `"UTC"`, the only zone supported for now. `cron` is evaluated in it |
| `data` | no | Any JSON value, delivered in the event payload (`events.md` §8) |

- A schedule name matches `[a-z0-9_]{1,64}` and is unique within its inbox. It becomes the entity
  half of the event type (`{name}.fired`)
- Every `cron` is evaluated in UTC. Convert local times when writing one: Monday 09:00 in
  Asia/Tokyo (UTC+9) is `0 0 * * 1`, and a time that falls on the previous UTC day moves the day of
  week or day of month with it (Tuesday 08:00 in Asia/Tokyo is `0 23 * * 1`). A schedule in a zone
  with daylight saving time keeps its UTC time, so its local time shifts by an hour twice a year
- `pulse schedule list` (`cli.md` §4.4) shows each schedule's next scheduled times in UTC and in
  the local time zone of the machine it runs on, to check a conversion before deploying it
- Schedules are UTC-only because time zone support would load time zone data into the Worker,
  which costs about 7 ms of CPU on each cold isolate; the Workers Free plan allows 10 ms per
  invocation, and an isolate parses the inbox definitions, schedules included, whenever it reads a
  revision it does not hold (§3.1). `timezone` is still required, and must say `"UTC"`, so that every
  configuration states its zone: supporting more zones later only widens the accepted values, and
  no existing configuration changes meaning
- When both day of month and day of week are restricted, a day matching either one fires the
  schedule, as in standard cron, unless day of week carries the `+` prefix (below)
- Besides standard syntax (`*`, `,`, `-`, `/`, and names such as `JAN` and `MON`), `cron` accepts
  these extensions: `?` as an alias of `*`; in day of month, `L` (the last day), `15W` (the
  weekday nearest the 15th, within the month) and `LW` (the last weekday); in day of week, `5#2`
  or `FRI#2` (the second Friday) and `5#L` (the last Friday); and a `+` prefix on day of week
  (`0 12 1 * +MON`), which requires day of month and day of week to match together
- A `cron` that can never fire, such as `0 9 31 2 *` (February 31), is rejected
- `data` is at most 4096 bytes as UTF-8 JSON, and must not hold a secret (`security.md` §2.1)
- An instance declares at most 50 schedules across all inboxes, which bounds the Durable Object
  calls one tick makes. A definition write that would exceed it is rejected
- Unknown keys in a schedule are rejected rather than ignored, so a misspelled `data` is an error
  instead of a schedule that fires with `data: null`
- The Worker validates schedules when a definition is written (`api.md` §4) and again whenever it
  reads the definitions. As with the rest of the definitions, a broken one fails loudly

**Firing model.** The Worker carries a single Cron Trigger, `* * * * *`, and only while at least
one schedule is declared. The CLI registers and removes it, since that takes a Cloudflare credential
the admin token does not carry: `pulse deploy` converges it from the deployed definitions
(`cli.md` §2.2), and a command that writes a definition converges it when the instance's schedule
count crosses 0 ↔ 1 or more (`cli.md` §4.2). On every tick,
with `now` the tick's scheduled time, the Worker evaluates every schedule. For each, it takes the
**latest scheduled time in the lookback window (now − 60 minutes, now]**, if there is one, and
enqueues it only when the whole minutes elapsed since that time are one of the **retry offsets
0, 1, 2, 4, 8, 15, 30 and 59**. On any other tick the schedule is skipped. Each tick reads the
current inbox definitions from the `default` inbox's Durable Object, so a written schedule takes
part from the next tick.

- The event's `source_event_id` is `{name}:{scheduled time}`, the time in ISO 8601 UTC at seconds
  precision (`weekly_report:2026-12-21T00:00:00Z`). Every retry of a scheduled time enqueues the
  same one, and `UNIQUE(source, source_event_id)` (§4.3) keeps one copy: a repeated enqueue is a
  repair, not a duplicate, the same structure as fan-out redelivery (§3.1)
- No firing state is stored. The offsets are spaced out because each enqueue is a Durable Object
  request, and repeating it on every tick of the window would cost 60 of them per firing. A
  scheduled time is enqueued at most 8 times (offset 59 is the last minute inside the window), and
  an outage shorter than about an hour is still repaired: a tick that is missed or fails is
  covered by a later offset
- Only the latest scheduled time is enqueued, and the offset filter applies to that one time alone:
  a tick that is not an offset of the latest time does not fall back to an older one. So one
  tick's work does not grow with a schedule's frequency, and a schedule more frequent than hourly
  loses intermediate times when ticks are missed; the intended use is daily, weekly and monthly
  work
- Every due schedule is attempted. One that fails to enqueue is logged (`schedule_fire_failed`)
  and does not hold back the others; the tick then reports failure, and the next retry offset
  tries again
- Inbox definitions that cannot be read fail the whole tick: it logs `schedule_tick_failed` and
  enqueues nothing. Definitions are validated when written, so this means broken definitions or an
  unreachable `default` inbox, as it does for ingress (§3.1); once that clears, the next retry
  offset inside the window enqueues what the failed ticks missed
- The retention minimum (7200 seconds, §4.6) is longer than the window, so an event's
  deduplication row outlives every tick that could enqueue its scheduled time again. An acked
  event stays as `completed` until retention removes it, so acking does not re-arm it

**Short intervals.** A scheduled time can be retried only until the schedule's next scheduled
time, because the latest time wins. An every-minute schedule therefore gets no retry at all: each
tick enqueues that same minute, once. An every-5-minute schedule gets retries at +1, +2 and +4
minutes, and its offsets from +8 on belong to later times that are never reached. Each enqueue is
a Durable Object request, so a rough guide to the cost of one schedule, at up to 8 requests per
firing:

| Schedule | Durable Object requests per day |
|---|---|
| hourly | about 192 (8 per firing) |
| every 15 minutes | about 480 (5 per firing) |
| every 5 minutes | about 1,152 (4 per firing) |
| every minute | 1,440 (1 per firing) |

The Workers Free plan allows 100,000 Durable Object requests per day, shared with webhook
ingress: many schedules that fire hourly or more often can use up the quota and make ingress
fail.

Known behaviors, all consequences of the window, accepted rather than worked around:

- A write that adds a schedule can fire it for a scheduled time up to 60 minutes in the past, at
  the next retry offset of that time (adding "every day at 09:00 UTC" at 09:25 UTC fires the 09:00
  event at 09:30, its +30 offset)
- Renaming a schedule within 60 minutes after it fired changes its deduplication key, so that
  scheduled time can fire again under the new name
- Changing a schedule's `cron` within 60 minutes after it fired can fire it again: a schedule that
  fired at 09:00 and is rewritten at 09:20 as `15 9 * * *` has a new key, `name:…T09:15:00Z`,
  which is enqueued at its next retry offset (09:23, its +8)

A schedule can also be fired on demand through the admin API (`api.md` §4). That enqueues a
separate event marked `trigger: "manual"` and does not affect the cron firings.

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
  name the inbox definitions do not declare yields `not_found` (§3.1).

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

`retention_seconds` is declared in each inbox's definition (§3.1). `max_depth` and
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
is stored again. Two hours keeps that window well beyond any automatic redelivery. It is also longer
than the schedule lookback window (§3.2), which relies on the same rows.

The retention pass asks the `default` inbox's Durable Object for its inbox's definition on every
run (the `default` inbox reads its own storage), so a changed `retention_seconds` applies from the
next pass after it is written. An inbox that is no longer declared (after its definition is
deleted) keeps draining under the default. A pass that fails, for example when the `default`
inbox's Durable Object cannot be read, deletes nothing, is logged, and schedules the next pass, so
retention resumes once the failure clears even in an inbox that receives no more events.

**Catching up on schedules.** A consumer that was offline finds every schedule firing from that
period still in its inbox, within retention. Whether to process each one or only the latest is the
consumer's decision, made from `subject.scheduled_at` (`events.md` §8); Pulse does not coalesce
firings. To keep only recent firings, set the inbox's `retention_seconds` close to the schedule's
interval — a weekly schedule in an inbox with `"retention_seconds": 604800`. Retention is per
inbox, so schedules with different intervals belong in different inboxes. Retention counts from
`received_at` and months differ in length, so two monthly firings can coexist for a few days: the
consumer still checks `scheduled_at`.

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
- Inbox definitions are not part of a deploy: they live in the `default` inbox's Durable Object
  and change through the admin API (§3.1). The routing configuration used to be kept in the
  profile and injected into every version upload as a plain text binding. **Migration:** a profile
  that still has it injects it once more, as `ROUTING_CONFIG`; the Worker initializes its
  definitions from that binding on the first read; the CLI reads the definitions back with
  `GET /admin/inboxes` and only then removes the routing from the profile, and from then on deploys
  no routing. A deploy whose routing matches the binding last deployed keeps routing unchanged
  across the migration; one that differs takes effect, as any deploy of a changed profile did. A
  new instance has no routing to inject and initializes to the implicit default
  (`cli.md` §1.1, §2.2). A from-source deployment can migrate the same way by setting the binding.
- An older CLI (one that predates inbox definitions in the Worker) still deploys Worker code that
  reads only the binding. Deploying a migrated instance with it makes that Worker ignore every
  stored definition until a current CLI deploys again, and nothing on the new side can prevent
  it: **once an instance has migrated, do not deploy it with an older CLI**.
- After the upload, the CLI converges the Worker's single `* * * * *` Cron Trigger to the deployed
  definitions: registered while they declare any schedule, removed when none remain (§3.2). A
  from-source deployment manages its own triggers.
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

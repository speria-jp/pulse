# worker: inbox-store

Scope: the `InboxStore` implementation inside the Inbox Durable Object. Layer: unit (direct DO instance).

## enqueue / dedup

- An enqueued event is stored as `pending`
- Metadata + subject are stored in `events`, payload in `event_payloads` (same transaction)
- Re-enqueuing the same `(source, source_event_id)` does not create a duplicate and returns the existing event's ID
- The same `source_event_id` from a different source is stored as a separate event

## listAvailable

- Returns only events that are `pending` and `available_at <= now`
- Returns events ordered by `received_at` ascending
- Does not include `leased` / `completed` / dead letter events
- Does not return more than the max count
- Does not include payload in the returned content (subject-derived information only)

## lease (claim / claimNext)

- `claim(eventId)` transitions the event to `leased` and sets `lease_id` and `lease_expires_at`
- A direct claim during retry backoff returns `lease_conflict` without changing status, attempts, availability or lease fields
- A direct claim at the retry deadline succeeds and increments attempts, including for zero delay
- The claim response includes the envelope (with payload) and lease information
- `claim(eventId)` on an event that is not `pending` results in a conflict error
- `claimNext` leases up to N `pending AND available_at <= now` events, oldest first
- `attempts` is incremented on every lease grant (both claim and claimNext)
- An event with `lease_expires_at <= now` is recovered; if `attempts < max_attempts` it returns to `pending` and can be acquired again with a new lease
- During expired-lease recovery, an event with `attempts >= max_attempts` becomes `dead_lettered` (prevents infinite redelivery from a crash loop)
- A recovered event is always issued a newly generated `lease_id` (never reuses the previous one)
- An event whose `available_at` is in the future (during retry backoff) is not leased
- Concurrent claim / claimNext calls never lease the same event twice

## ack

- An ack whose `lease_id` matches the current one transitions the event to `completed`
- An ack whose `lease_id` does not match is rejected and leaves the state unchanged
- An ack using the old `lease_id` on an event that was re-leased after expiry is rejected
- An ack after the lease expired is rejected even when no other consumer has leased the event in
  the meantime, and the event is left available again rather than `completed`
- An ack after the lease expired on an event at `attempts >= max_attempts` is rejected and the
  event becomes `dead_lettered`
- An ack on a `completed` event is an error
- An ack on a nonexistent event ID is an error

## retry

- retry returns the event to `pending` with `available_at = now + backoff` and clears the lease (`attempts` is not incremented further, since it was already incremented at claim time)
- retry with a mismatched `lease_id` is rejected
- retry after the lease expired is rejected, on the same terms as ack
- retry on an event with `attempts >= max_attempts` results in `dead_lettered`, and it is excluded from listAvailable / claimNext

## getEvent

- Returns one event's metadata by ID, without the payload, leaving its state unchanged
- Returns it regardless of status (`pending` / `leased` / `completed` / `dead_lettered`)
- Returns null for an unknown ID
- Finds an event that a `peek` window bounded below the inbox depth would miss

## retention

- A `pending` event past `retention_seconds` is deleted (both `events` and `event_payloads`)
- An active lease survives even past retention
- An inbox declaring `retention_seconds` keeps an event older than the default but younger than its
  own retention, and deletes one older than its own retention
- An inbox the inbox definitions do not declare, and an inbox with no recorded name, use the
  default retention
- A `retention_seconds` written to the definitions applies from the next pass
- The `default` inbox's own pass reads its definition from its own storage, without a Durable
  Object call
- A retention pass that fails (the `default` inbox's Durable Object cannot be read) deletes
  nothing and keeps the next pass scheduled
- The alarm recovers expired leases without polling, clearing lease fields and re-arming for fresh pending or dead-lettered events according to the attempt cap
- Old expired leases below or at the cap are deleted with their payloads in that pass, leaving no alarm for an empty inbox
- Retention deletion runs via the DO Alarm even with no incoming requests
- The deletion count is observable (logs / counters)
- An enqueue schedules the alarm when none is pending, and a later enqueue leaves the pending
  alarm's scheduled time untouched (a steady arrival rate must not push deletion out forever)
- After the alarm runs, an inbox with events remaining schedules the next pass

## Inbox definitions (architecture.md §3.1)

Against real Durable Object storage, with the `ROUTING_CONFIG` binding passed in.

- The first read with a binding writes each of its inboxes with revision 1, and the instance
  revision is 1
- The first read without a binding writes the implicit default: `default` subscribing to `*` from
  every source in the adapter registry
- A binding that does not parse (invalid JSON, or a configuration the schema rejects) initializes
  nothing and the read throws; a later read with a valid binding initializes
- After initialization the binding is ignored, also by a fresh store over the same storage
- A routing read with no known revision, or with one that is not current, returns the revision and
  the whole routing configuration as JSON; with the current revision it returns the revision only
- A put with `expected_revision: null` creates the inbox: the instance revision goes up by one and
  the inbox carries it
- A put with the inbox's current revision replaces its whole definition at the next instance
  revision, and the next routing read returns the new configuration
- A put whose expected revision is not the inbox's — a stale revision, `null` for an existing inbox,
  a revision for a missing inbox — returns `conflict` and writes nothing
- The compare-and-swap is per inbox: a write to another inbox does not make a put fail
- A put of the definition already stored (key order aside) returns `changed: false` with the
  inbox's revision and writes nothing; the same put with a stale revision returns `conflict`
- A put that would declare more than 50 schedules across the instance returns `invalid_request`
  and writes nothing; reaching exactly 50 succeeds
- Puts and deletes report the instance's schedule count before and after the write
- A delete removes the inbox and returns the new instance revision; deleting an undeclared inbox
  returns `not_found`
- An inherited key (`constructor`) is not a declared inbox
- A stored definition that does not validate makes the read throw
- The `default` inbox's Durable Object initializes from the Worker's `ROUTING_CONFIG` binding and
  serves the definitions through its RPC methods (`getRouting`, `getInboxDefinition`,
  `listInboxDefinitions`, `putInboxDefinition`, `deleteInboxDefinition`)
- `getIngressContext` returns the source's encrypted webhook secret (null when none is stored)
  together with the routing snapshot for the known revision
- Every one of those RPC methods throws in any other Durable Object — a named inbox's and an
  unnamed one's — and leaves no definition in its storage

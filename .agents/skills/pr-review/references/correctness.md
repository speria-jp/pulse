# Lens: correctness

Does the change do what it claims, and does it hold at the edges? This lens owns bugs; the other
lenses own rules.

Read first: the PR title / body and whatever it links to, then the changed files in full.

## Intent

- The change accomplishes what the PR says it does. A clean implementation of the wrong thing is a
  `blocker`.
- Nothing arrived that the PR did not claim. Unrelated refactors, drive-by renames, and
  reformatting of untouched code make a review unreliable — report as `minor` with the file list.
- Dead code, unreachable branches, and leftover debugging (`console.log`, commented-out blocks,
  `.only` on a test) are gone.

## Boundary conditions

Values with hard limits in this system, and what happens at each edge:

- request body — 1MB, rejected with 413 and nothing stored (`docs/specs/architecture.md` §5.4)
- `subject` string values — 200 characters, **truncated not rejected**; `url` must be `http(s)`
  or omitted (`docs/specs/events.md` §1)
- `source_event_id` — 200 characters
- `wait_seconds` — integer 0–30, out of range is `invalid_request`
  (`docs/specs/architecture.md` §4.2)
- `max_attempts`, `max_depth`, `retention_seconds`, lease duration — check the comparison at the
  exact boundary. `attempts >= max_attempts` decides dead-lettering; off by one here silently loses
  or resurrects events

Also check: empty collections, a single element, the element that is exactly at the limit, and the
first call before any state exists.

## Time

- Seconds versus milliseconds. The spec states durations in seconds; storage columns are integers.
  A unit mismatch on `lease_expires_at` or `available_at` fails only under load.
- `<=` versus `<` on expiry. A lease expiring exactly now must be reclaimable
  (`docs/specs/architecture.md` §4.4: `lease_expires_at <= now`).
- Time must be injectable, never read directly from `Date.now()` in logic that tests need to pin
  (`docs/conventions.md` §6).

## Concurrency and state

- A Durable Object is single-threaded per instance, which is what makes "never lease the same event
  twice" a storage property (`docs/specs/architecture.md` §5.2). That guarantee covers a single
  synchronous stretch — state read before an `await` may be stale after it. Check that a
  read-modify-write is not split across an `await`.
- The ingress Worker is stateless. Module-scope mutable state in the Worker is shared across
  requests on the same isolate and is a bug.
- Lease operations must reclaim expired leases **before** acting, in both `claim`/`claimNext` and
  `ack`/`retry` (`docs/specs/architecture.md` §4.4, §4.5). Skipping it in `ack` means an expired
  lease can still ack on an inbox nobody polls.
- `ack` is accepted only when `event_id + lease_id` matches the current lease. A stale ack must not
  delete a re-leased event.

## Failure and partial success

- Every `Result` is branched on. An `isErr()` that is computed and not returned, or an
  `await`ed `ResultAsync` whose error is dropped, is a `blocker`.
- Fan-out across inboxes is not atomic. Any failed copy must make the whole request 5xx so a
  redelivery repairs it; a 2xx on partial fan-out is a `blocker`
  (`docs/specs/architecture.md` §3.1).
- Writes to `events` and `event_payloads` happen in the same transaction
  (`docs/specs/architecture.md` §5.3).
- Idempotency: `pulse setup`, `pulse deploy`, and `pulse connect github` are re-run routinely.
  A second run must converge, not double-apply or fail.

## Loops and long-running paths

- Long polling terminates: the deadline is honored, the polling interval is respected, and the loop
  cannot spin (`docs/specs/architecture.md` §4.2 — the interval is one second, deliberately).
- Retry and backoff have a ceiling and cannot recurse.
- A DO alarm is scheduled only when none is pending. Rescheduling on every enqueue pushes retention
  indefinitely into the future on a busy inbox (`docs/specs/architecture.md` §4.6).

## Reporting

Prefer a concrete failing scenario over a description of the smell: the input, the state, and the
wrong result it produces. A finding you cannot narrate that way is probably `confidence: low`.

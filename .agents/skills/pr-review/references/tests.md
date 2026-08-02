# Lens: tests

Read `docs/specs/testcases/index.md` first — it defines the flow and the layers. This lens asks
whether the change is actually pinned down, not whether coverage went up.

## Test cases are documents here

The flow is: update the spec → update `docs/specs/testcases/` → write tests that fail → implement.
So a behavioral change should show up in three places.

- A new or changed behavior has a matching entry in the right test case document
  (`shared.md`, `ingress.md`, `inbox-store.md`, `consumer-api.md`, `setup.md`, `cli.md`). A missing
  entry is a `major` finding — this is the step people skip.
- An entry describes **one observable behavior** as "condition → expected result", grouped under
  the feature it belongs to.
- Every entry added has a corresponding test, and every test added corresponds to an entry.

## Layer

The right layer for the behavior (`testcases/index.md`):

- **unit** — `InboxStore` logic, source adapters, schemas
- **worker** — integration through the fetch handler, via `@cloudflare/vitest-pool-workers`
- **cli** — command level, against a mock API server

A signature-verification rejection tested only as a unit function, when the point is that ingress
rejects the request, is testing the wrong layer.

## What the tests are allowed to do (`docs/conventions.md` §6)

- Tests target observable behavior. A test calling a private function directly is a `major`
  finding — it pins the implementation, not the contract.
- Test files are co-located as `*.test.ts` beside the code under test.
- **Mock boundary: external SaaS only** (GitHub, Cloudflare API). DO storage and SQLite are used
  for real through `@cloudflare/vitest-pool-workers`. A mocked `InboxStore` or a stubbed DO in a
  test that is about storage behavior is a `major` finding.
- Time, ID generation, and randomness are injected and pinned. A test that cannot pin them cannot
  test lease expiry, retention, or backoff — and one that sleeps to wait for expiry is flaky by
  construction.
- `describe` / `it` text is in English (`docs/conventions.md` §7).

## Failure paths get more attention than the happy path

This is stated in the conventions and is the thing to actually check. For the area the PR touches,
are these covered:

- retry, backoff, and the transition to `dead_lettered` at `attempts >= max_attempts`
- lease expiry and reclaim, including an `ack` arriving after its lease expired, and a stale
  `lease_id` that must not delete a re-leased event
- deduplication on `UNIQUE(source, source_event_id)`, including a replay
- partial fan-out: a failing inbox making the whole request 5xx, and a redelivery writing only the
  missing copies
- signature verification failure, missing signature header, unknown source, oversized body
- a missing or undecryptable secret (fail-closed)
- reconnection and long-poll timeout on the CLI side

A PR that adds only happy-path tests for one of these areas is a `major` finding.

## Tests that do not test

- An assertion that passes regardless of the change (asserting a mock was called, asserting a
  constant).
- A test whose expectation was written from the implementation's current output rather than from
  the intended behavior — especially a snapshot updated in the same commit that changed the code.
- `.only` or `.skip` left in the diff — `blocker`, it silently disables the suite.
- A changed test that loosened an assertion instead of the code being fixed. Look at every
  *modified* (not added) test line and ask what it used to catch.

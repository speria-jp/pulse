# worker: consumer-api

Scope: the consumer API used by the CLI (hono routing + authentication). Layer: worker.

## Authentication

- A request with a valid credential is accepted
- A request without a credential / with an invalid credential returns 401

(The credential is a single scope valid for all inboxes — `docs/specs/security.md` §4.)

## Inbox selection (inbox query parameter)

- Operations with `?inbox=<name>` target that inbox's DO
  (an event enqueued to inbox A is not visible from inbox B)
- When `inbox` is omitted, `default` is the target
- An invalid inbox name (containing disallowed characters) returns 400 `invalid_request`
- A name longer than 64 characters is rejected with 400 (an unbounded name would mint a Durable
  Object per request)
- A well-formed name absent from the inbox definitions returns 404 `not_found` — not `200 []`,
  which is what a typo used to look like
- A name the definitions declare is accepted even when that inbox holds no events
  (the 404 must mean "no such inbox", never "no events yet")
- An inbox declared after the isolate cached the definitions is accepted on the very next request:
  a name the cache does not declare is checked with the Durable Object before a 404
- Within 60 seconds of the last read, a declared inbox is accepted without a Durable Object call;
  after that the next request asks again, naming the revision it holds
- A deleted inbox is still accepted while the cache is fresh, and returns 404 once it has expired
- Definitions that cannot be read (the `default` inbox's Durable Object throws, or returns a body
  that does not parse) return 500 `internal`, not 404
- The 404 body does not contain the rejected name (`api.md` §1)
- The check covers every consumer endpoint, not just the polling ones — claim / ack / retry
  against an undeclared inbox return 404 as well

## RPC surface (security.md §4)

The control-plane methods share a Durable Object class with the event methods, and the consumer
picks which inbox the stub addresses, so the separation rests on the router calling fixed names.

- Driving every consumer route touches only the seven event RPC methods and `getRouting`; any
  other property access on the stub fails the test
- No route dispatches a method name derived from the request (path, query, header, or body)

## listAvailable (long poll)

- If pending events exist, they are returned immediately
- If no pending events exist, the request waits until timeout and returns an empty response
- If an enqueue occurs while waiting, the response returns before the timeout

## claim / claimNext / ack / retry

- A direct claim during retry backoff returns 409 `lease_conflict`
- Both claim routes return grants conforming to the strict leased event schema
- A successful claim returns the envelope and lease information
- Claiming an already-leased event returns 409
- claimNext leases up to N events in oldest-first order and returns them
- A successful ack / retry returns 2xx with a JSON body `{ ok: true }` (not an empty body —
  an empty body breaks the client's JSON parsing)
- An ack / retry with a mismatched `lease_id` returns 409
- A nonexistent event ID returns 404
- `max` above 1000 returns 400 (an unbounded LIMIT would materialize a whole inbox in one call)
- `lease_duration_seconds` above 3600 returns 400 — retention never deletes a leased event, so an
  unbounded lease would pin the event and its payload indefinitely
- `delay_seconds` above 86400 returns 400

## peek

- Returns a summary without the payload (metadata + subject) and does not change the event's state

## get one event (GET /events/:id)

- Returns that event's metadata without the payload, and does not change its state
- **Finds an event that `peek`'s window cannot reach**: with more events than the peek limit, an
  event outside the oldest window is still returned (the bug this endpoint exists to fix)
- Finds an event in any status (`leased` / `completed` / `dead_lettered`, not just `pending`)
- An unknown ID returns 404 `not_found`
- The route does not shadow `GET /events/peek`, which stays a listing

## Error format

- Error responses are machine-readable JSON (`code` / `message`)
- Each error code maps to one HTTP status, shared by every router: `invalid_request` 400,
  `unauthorized` 401, `forbidden` 403, `not_found` 404, `lease_conflict` 409, `conflict` 409,
  `internal` 500
- A `message` names the parameter and the bound it violated, and does not contain the rejected
  value or the request body (`api.md` §1) — an invalid inbox name, an out-of-range `max`, and a
  malformed body all produce a message free of caller-supplied bytes
- A 404 / 409 may still name the event ID and lease ID, which Pulse issued

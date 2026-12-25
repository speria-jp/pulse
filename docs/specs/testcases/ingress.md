# worker: ingress

Scope: the webhook ingress endpoint (`/webhook/{source}`), the source adapter registry,
signature verification, routing (subscription filters), and the GitHub source adapter.
Layer: unit for the adapter and routing evaluation, worker for the ingress endpoint.

## Source adapter registry

- A path for a registered source (`/webhook/github`) is handled by that source's adapter
- A path for an unregistered source (`/webhook/unknown`) returns 404 and stores nothing
- The reserved `schedule` source is not in the registry, and `/webhook/schedule` returns 404
  (`events.md` §8: only the Worker creates schedule events)
- A webhook for a source with no secret configured returns non-2xx and stores nothing (fail-closed)
- A path naming an `Object.prototype` member (`constructor`, `__proto__`, `toString`, `valueOf`,
  `hasOwnProperty`) returns 404 and reaches neither the Durable Object nor the decrypt step — the
  registry lookup must not walk the prototype chain (`security.md` §3: an unregistered source
  "processes nothing")

## Signature verification (X-Hub-Signature-256)

- A request with a correct signature is accepted
- A mismatched signature returns non-2xx and does not store the event
- A missing signature header returns non-2xx and does not store the event
- The signature is verified against the raw body (not the re-serialized JSON)
- An unconfigured webhook secret (setup incomplete) returns non-2xx
- A signature that is not 64 lowercase hex characters is rejected before any decoding, so
  non-canonical spellings (`parseInt`-style leading whitespace, `+`/`-` signs, uppercase,
  truncated nibbles) cannot alias to a valid digest

## GitHub source adapter

- `X-GitHub-Delivery` is extracted as `source_event_id`
- `X-GitHub-Event: pull_request` + `action: opened` produces `event_type: pull_request.opened`
- An event with no action (e.g. push) has its action filled in as `received`, producing
  `event_type: push.received` (event_type is always the two-segment `{entity}.{action}` form)
- subject (type / repository / number / url) is extracted from PR events
- subject includes the repository's immutable ID
- payload is stored in the envelope's `payload` without any transformation

## Routing (subscription filters. architecture.md §3.1)

- An event is copied to every inbox matched by a subscribe rule (fan-out)
- Exact match / prefix wildcard (`pull_request.*`) / `*` in `event_types` each match correctly
- A rule for a different source does not match
- An event matching no inbox is dropped without being enqueued, and returns 2xx
- A dropped event is observable via structured logs (source / event_type / count)
- Routing uses the definitions the `default` inbox's Durable Object returns with the webhook
  secret: a definition written there routes the very next webhook
- An isolate that holds the current revision receives no definitions body, and routes by the
  revision it holds
- Definitions whose body does not parse return 500 and store nothing
- A snapshot without a definitions body for a revision the isolate does not hold fails the read
  (a 500) rather than routing by definitions it never received
- The response reports one `{ inbox, event_id, duplicate }` entry per matching inbox — each inbox
  issues its own ID for its own copy, so a single top-level `event_id` would name only the first

## Fan-out partial failure (api.md §2)

- An inbox that throws does not stop the remaining inboxes from being attempted (the failure used
  to abort the loop, leaving every later inbox permanently without the event)
- One failed inbox out of several returns 500, not 2xx — a green delivery in the source's UI is
  the operator's only signal, and no source redelivers automatically
- A redelivery after a partial failure writes only the missing copies: the inboxes that already
  had the event report `duplicate: true`, the repaired one `duplicate: false`
- A partial failure emits a structured `fanout_failed` log naming both the written and the
  unwritten inboxes

## Ingress endpoint

- A valid request returns 2xx only after persistence completes
- A redelivery with the same delivery ID also returns 2xx (idempotent)
- A body exceeding the size limit returns non-2xx and is not stored
- A failed enqueue (storage error) returns non-2xx (so GitHub retries delivery)
- An envelope that violates the schema is rejected with 400 and nothing is stored — an oversized
  `X-GitHub-Delivery` or a header-derived `event_type` that is not `{entity}.{action}` cannot
  poison a row (`events.md` §1)
- A request with no signature header returns 401 **without** a Durable Object call or a decrypt
  (checks run in cost order, `events.md` §5)
- A `Content-Length` above the limit returns 413 before the body is read
- A decrypted secret that is empty returns 503 rather than being used as an HMAC key
- The 503 body does not disclose which secret is missing

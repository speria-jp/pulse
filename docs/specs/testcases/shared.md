# shared: schema

Scope: the envelope / notification event zod schemas in `packages/shared`. Layer: unit.

## envelope

- An envelope matching the spec parses successfully
- Missing a required field (id / source / source_event_id / event_type / received_at / subject / payload) is rejected
- An event_type not in `{entity}.{action}` form is rejected
- payload accepts arbitrary JSON (no schema validation)
- `source_event_id` and `event_type` longer than 200 characters are rejected

## subject (generalized. events.md §1)

- A subject with only `type` parses successfully (`url` and extra fields are optional)
- Additional adapter-defined fields (string | number) are accepted
- Additional fields with values other than string | number (object / array / boolean) are rejected
- Missing `type` is rejected
- A string value longer than 200 characters is rejected, including adapter-defined extra fields
- `url` is accepted for `http:` / `https:` and rejected for any other scheme (`javascript:`, `data:`)

## Notification event (pulse.event.available)

- A notification row matching the spec parses successfully
- `kind` is in `{source}.{event_type}` form
- The type guarantees it contains no field equivalent to payload
- It includes the full `subject` and has no source-specific fields at the top level

## Routing configuration (architecture.md §3.1)

- A routing configuration matching the spec parses successfully
- An invalid `event_types` pattern (e.g. an empty string) is rejected
- An inbox name that the consumer API would reject is rejected here too: the routing key and the
  `?inbox=` parameter share one schema, so a name cannot be deployable but unreadable
  (`..`, `a/b`, `hello world`, a leading `-`, over 64 characters)
- `retention_seconds` accepts an integer of at least 7200 and rejects 7199, a fraction and a string
- An inbox without `subscribe` parses, with `subscribe` read as `[]`, and matches no event
- `inboxRetentionSeconds` returns the inbox's declared value, the default (86400) for an inbox
  without one, for an undeclared name, for an absent name and for an absent config

## LeasedEventSchema

- A complete grant with a null payload round-trips unchanged
- The original serialized subject is preserved. Malformed JSON and JSON values that violate the envelope subject schema are rejected
- Extra fields, a non-leased status, a missing payload or an empty lease ID fail validation

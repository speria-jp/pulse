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
- An unknown key on an inbox is rejected (`{ inboxes: { a: { schedule: {} } } }`, a misspelled
  `schedules`)
- An inbox without `subscribe` parses, with `subscribe` read as `[]`, and matches no event
- `inboxRetentionSeconds` returns the inbox's declared value, the default (86400) for an inbox
  without one, for an undeclared name, for an absent name and for an absent config
- `sameInboxDefinition` compares two parsed inbox definitions structurally: object key order does
  not matter, at any depth (a schedule's `data` included); array order does (`subscribe`,
  `event_types`); an omitted `retention_seconds` differs from an explicit `86400`

## Schedules (architecture.md §3.2)

- A routing configuration with `schedules` matching the spec example parses, keeping `data`
- A schedule name of 1–64 characters from `[a-z0-9_]` is accepted; an uppercase letter, a hyphen,
  a dot, the empty string and 65 characters are rejected
- `cron` accepts five-field expressions and rejects six fields, four fields, `@daily`, an
  out-of-range value, the empty string and a numeric-prefix step (`5/5`)
- `cron` accepts the extensions of §3.2: `L`, `LW`, `15W`, `5#L`, `MON#1` with `?`, names, and
  the `+` prefix
- A `cron` that never fires (`0 9 31 2 *`, `0 9 30 2 *`, `0 9 31 4,6,9,11 *`, `0 9 31 2 +MON`) is
  rejected with its own message; a rare but possible one (`0 9 29 2 *`, `0 9 31 2 MON`) is accepted
- `timezone` accepts `"UTC"` and rejects anything else (`Asia/Tokyo`, `utc`, `Etc/UTC`, `+00:00`,
  the empty string) with a message saying only `"UTC"` is supported for now
- `cron` and `timezone` are required; an unknown key in a schedule is rejected
- `data` accepts any JSON value; its `JSON.stringify` form may be exactly 4096 UTF-8 bytes and not
  4097, counted in bytes rather than characters
- 50 schedules across inboxes are accepted, more are rejected
- A subscribe rule with `source: "schedule"` is rejected
- `dueSchedules` returns, per schedule, the latest scheduled time in (now − 60 min, now], evaluated
  in UTC: a time equal to `now` is included, one exactly 60 minutes earlier is not, a future one
  is not, and only the latest of several is returned
- `dueSchedules` returns a due schedule only when the whole minutes elapsed since its scheduled
  time are a retry offset (0, 1, 2, 4, 8, 15, 30, 59): a weekly schedule is due at each of them
  and not at 3, 5, 14 or 31
- The offset filter applies to the latest scheduled time alone, with no fallback to an older one:
  `*/5 * * * *` returns nothing at T+3 (T being a scheduled time) and returns T at T+4
- An every-minute schedule is due at every tick, for that same minute
- `dueSchedules` returns one entry per due schedule across inboxes, none for an inbox without
  schedules, and none without a config
- `0 9 31 * *` does not fire in February
- Evaluation does not depend on the process's local time zone: with the process in UTC,
  Asia/Tokyo and America/New_York, `0 0 * * 1` is due at Monday 00:00 UTC and not 60 minutes later
- `findSchedule` returns a declared schedule and `undefined` for an undeclared inbox or schedule,
  an inherited key (`constructor`, `toString`) and an absent config
- `nextScheduledTimes` returns the next `count` scheduled times strictly after the given instant,
  in order and evaluated in UTC: from Monday 00:00 UTC, `0 0 * * 1` gives the three following
  Mondays, and from 1 ms earlier it gives that Monday first
- `nextScheduledTimes` follows month lengths: `0 9 L * *` gives the last day of each month
- `nextScheduledTimes` does not depend on the process's local time zone: with the process in UTC,
  Asia/Tokyo and America/New_York it returns the same instants

## Admin API: inbox definitions (api.md §4)

- `PutInboxDefinitionRequestSchema` requires `expected_revision`, accepts a positive integer or
  `null`, and rejects 0, a fraction and a missing value
- `PutInboxDefinitionRequestSchema` validates `definition` as an inbox definition (an unknown key
  is rejected) and rejects unknown top-level keys
- `InboxDefinitionResponseSchema` reads an omitted `subscribe` as `[]`
- `InboxDefinitionListResponseSchema` rejects an inbox key that is not a valid inbox name
- `PutInboxDefinitionResponseSchema` and `DeleteInboxDefinitionResponseSchema` reject unknown keys
  and negative schedule counts
- `AdminStatusResponseSchema` accepts `inbox_definitions: true`, accepts a body without it (a
  Worker that predates inbox definitions), and rejects `inbox_definitions: false`

## LeasedEventSchema

- A complete grant with a null payload round-trips unchanged
- The original serialized subject is preserved. Malformed JSON and JSON values that violate the envelope subject schema are rejected
- Extra fields, a non-leased status, a missing payload or an empty lease ID fail validation

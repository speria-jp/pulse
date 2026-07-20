# Events

The definition of events that Pulse delivers: the common envelope, ID kinds, notification events,
and the source adapter specification.

---

## 1. Common envelope

```jsonc
{
  "id": "evt_...",                    // Immutable event ID within the inbox
  "source": "github",
  "source_event_id": "...",           // GitHub: X-GitHub-Delivery
  "event_type": "pull_request.opened",
  "received_at": "2026-07-20T...Z",
  "subject": {
    "type": "pull_request",           // Common, required: entity type
    "url": "https://github.com/...",  // Common, optional: reference URL to the target
    // The fields below are additional fields defined by the source adapter (GitHub example)
    "repository": "speria-jp/example",
    "repository_id": 123456,
    "number": 123
  },
  "payload": { /* The source's webhook payload, verbatim. Untrusted. */ }
}
```

**The payload delivers the source's webhook payload verbatim.** Pulse does not provide a
normalized schema for consumers. Users and agents should refer directly to each SaaS's webhook
documentation. Pulse extracts from the payload only the minimal fields the delivery mechanism
itself needs (`source_event_id`, `event_type`, `subject`).

- `subject`: Identifies the event's target with a minimal set of fields. Because notification
  events do not include the payload (§3), `subject` is needed as material for the notification,
  and it also serves consumers as a reference point for "checking the target's current state
  before processing." It is stored in the DB as a JSON string and is not searchable.
  - The common core is only `type` (required) and `url` (optional). The rest are **flat
    additional fields defined by the source adapter** (values limited to string | number),
    enumerated in each adapter's specification (§5 onward). Do not nest them under something like
    `attrs`.
  - Every string value is capped at **200 characters** and `url` must be `http:` or `https:`.
    `subject` is stored in the hot `events` row, which the notification / list / lease read path
    reads on every call — `architecture.md` §5.3 splits payloads into their own table precisely so
    that path never touches unbounded values, and an adapter copying a free-form title into
    `subject` would defeat that. Adapters **truncate** rather than reject (an over-long title is
    not a reason to drop an event) and omit a `url` that is not http(s).
- `payload`: The original payload received from the source. Always treated as untrusted
  (see `docs/specs/security.md`).

## 2. ID kinds

`id`, `source_event_id`, and the lease ID are treated as distinct.

- `id`: The immutable ID by which an event is referenced within the inbox
- `source_event_id`: The deduplication ID issued by the source. `UNIQUE(source, source_event_id)`
  prevents duplicate ingestion. Capped at 200 characters — it comes from a request header, so it is
  bounded before it reaches storage
- `lease_id`: A temporary processing grant issued per claim

## 3. Notification event (pulse.event.available)

The lightweight availability notification output by `pulse listen`. Does not include the raw
payload.

```json
{"v":1,"type":"pulse.event.available","id":"evt_123","kind":"github.pull_request.opened","subject":{"type":"pull_request","repository":"speria-jp/example","number":42,"url":"https://github.com/speria-jp/example/pull/42"}}
```

- `v`: The notification format version
- `kind`: `{source}.{event_type}`
- `subject`: Embeds the envelope's subject verbatim. Source-specific fields are not flattened to
  the top level (so that adding a source does not change the notification contract)

This notification is not a command. The agent claims only the events it decides to process.

## 4. event_type naming

Uses the form `{entity}.{action}` (e.g. `pull_request.opened`). The source is expressed via the
envelope's `source` field and the notification event's `kind` prefix, and is not included in
event_type.

---

## 5. Source adapter interface

Per-source differences are implemented as adapters in `packages/sources/{source}`. The interface
type lives in `@pulse/shared`.

The interface is deliberately narrow. `verify` and `extract` are the two operations every source
performs in the same shape (raw body + headers → check → envelope), so they are required
members; making `verify` required is also what makes "a source with no signature verification"
unconstructable. Connecting a source varies far more — GitHub drives an App Manifest flow while
Sentry only needs a pasted secret — so it is left out rather than abstracted from one example.

```ts
interface SourceAdapter {
  /** Source identifier. Used as the envelope's source and in the receiving path /webhook/{source} */
  source: string;
  /** Name of the header carrying the signature, so core can reject unsigned requests cheaply */
  signatureHeader: string;
  /** Verifies the signature over the raw body. The secret is supplied by core from DO storage */
  verify(rawBody: ArrayBuffer, headers: Headers, secret: string): Promise<boolean>;
  /** Builds an envelope from a verified request. Throws on invalid input */
  extract(headers: Headers, payload: unknown): Envelope;
}
```

`signatureHeader` is declarative on purpose. `/webhook/{source}` is reachable by anyone who learns
the hostname, and core needs to reject a request that carries no signature at all **before** it
spends a Durable Object round trip and an AES decrypt fetching the secret. Naming the header is
enough for that, and it keeps the cheap pre-check in core rather than adding a second verification
entry point an adapter could implement inconsistently with `verify`.

Division of responsibilities:

- **adapter (required members)**: `verify` (signature verification) and `extract` (envelope
  construction). Because `verify` is required, a "source without signature verification" cannot
  be structurally created.
- **core (Worker itself)**: Uniform routing for `/webhook/{source}` (unregistered source returns
  404), body size limit, JSON parsing, supplying the secret (`webhook_secret:{source}`,
  `docs/specs/security.md` §6), envelope schema validation (§1), routing, and enqueueing. Core
  performs the rejections in cost order: unknown source, declared body size, missing signature
  header, actual body size, then signature verification — so an unauthenticated caller cannot make
  the Worker fetch and decrypt a secret by sending junk.
- **Connection setup** (the flow for obtaining and storing the webhook secret) is **not** part of
  the adapter's responsibility. GitHub's Manifest flow is implemented in the Worker itself, and
  sources that only need a secret register it through `PUT /admin/sources/:source/secret`.

Adapters are statically registered in the Worker's registry. All official adapters are bundled
together, and selective builds are not provided: a Worker runs from a single static bundle with
no runtime plugin loading, and an adapter is a few kilobytes against a limit orders of magnitude
larger, so shipping one prebuilt bundle is simpler to distribute and test. Exposing the endpoint
of an unused source costs nothing, because a source with no secret configured is rejected.
Third-party adapters add themselves to the registry from source and deploy their own build (an
escape hatch).

---

## 6. GitHub source adapter

- Verifies the raw body's signature via `X-Hub-Signature-256` (see `docs/specs/security.md`).
- Uses `X-GitHub-Delivery` as `source_event_id`. GitHub reuses the same delivery ID on redelivery,
  so it can be used for deduplication.
- `event_type` is generated from `X-GitHub-Event` and the payload's `action`. For events without
  an action (e.g. push), the action is filled in as `received` (e.g. `push.received`;
  event_type always has two segments).
- Additional subject fields:
  - `repository` (string): `full_name`. Common to all events.
  - `repository_id` (number): The immutable repository ID. Common to all events.
  - `number` (number): pull_request / issues events only.
  - `url` is taken from `html_url` for pull_request / issues, and from `compare` or the top-level
    `html_url` otherwise.

---

## 7. Sentry source adapter

- Verifies the raw body's signature via `Sentry-Hook-Signature`: an HMAC-SHA256 digest of the raw
  body, sent by Sentry as a plain 64-character hex string (no `sha256=`-style prefix). The
  computed digest is compared against the header value byte-by-byte in constant time. A missing
  signature header is treated as verification failure. Sentry's own documentation illustrates
  signing a re-serialized copy of the parsed body; Pulse verifies the bytes as received, matching
  every other adapter.
- Uses `Request-ID` as `source_event_id`. Deduplication here is **best-effort**: Sentry documents
  `Request-ID` only as a unique identifier for tracing a request, and does not state that a
  redelivery carries the same value the way GitHub does for `X-GitHub-Delivery`. If Sentry issues
  a fresh one, `UNIQUE(source, source_event_id)` will not collapse the redelivery and the consumer
  sees the event twice. Consumers must be idempotent regardless — `attempts` and lease recovery
  can redeliver an event on their own (`architecture.md` §4.4).
- `event_type` is generated from the `Sentry-Hook-Resource` header and the payload's `action`.
  For payloads without an action, the action is filled in as `received` (e.g. `issue.received`;
  event_type always has two segments).
- `subject.type` is always the `Sentry-Hook-Resource` header value (e.g. `issue`, `event_alert`).
- Additional subject fields are read from the payload's `data` object (treated as `{}` when
  absent) and are only included when the source value is present as a non-empty string:
  - `issue`: `project_slug` (`data.issue.project.slug`), `short_id` (`data.issue.shortId`),
    `title` (`data.issue.title`), `url` (`data.issue.web_url`).
  - `event_alert`: `project_slug` (`data.event.project`), `triggered_rule`
    (`data.triggered_rule`), `url` (`data.event.web_url`).
  - `metric_alert`: `alert_rule_name` (`data.metric_alert.alert_rule.name`), `url`
    (`data.web_url`).
  - `error`: `project_slug` (`data.error.project`), `issue_id` (`data.error.issue_id`), `title`
    (`data.error.title`), `url` (`data.error.web_url`).
  - `comment`: `project_slug` (`data.project_slug`), `issue_id` (`data.issue_id`), `comment_id`
    (`data.comment_id`).
  - `seer`: `group_id` (`data.group_id`).
  - `installation`: `uuid` (`data.installation.uuid`).
- For a resource type not listed above (including future/unknown Sentry resources), `subject`
  falls back to `{ type: resource }` with no additional fields. A new Sentry resource therefore
  flows through without an adapter change.
- The `error` resource requires a Business plan or above on Sentry's side. The adapter does not
  check this; the resource is handled like any other.

# Lens: module boundaries and architecture

Read `docs/specs/architecture.md` and `docs/specs/events.md` §5. This lens is about whether the
change respects the seams the design chose — the things that are cheap to hold now and expensive
to recover later.

## Package dependency direction (`docs/conventions.md` §3)

```
worker → shared ← cli
```

- `worker` and `cli` never import each other. A shared helper goes in `shared`. A violation is a
  `blocker`.
- `packages/sources/*` depend on `shared` for the `SourceAdapter` interface, not on `worker`.
- Cross-package imports use the workspace package name, not a relative path.
- ESM throughout.
- A **new external dependency** needs justification: it must not be writable with standard features
  or an existing dependency. Report every added dependency and ask, even when it looks small — this
  package ships to npm.
- Generated artifacts are never edited directly (notably the Worker bundle shipped inside the CLI).
  A diff touching one is a `blocker`; the source changes and the build regenerates.

## The source adapter seam (`docs/specs/events.md` §5)

The interface is deliberately narrow: `source`, `signatureHeader`, `verify`, `extract`.

- Adapters own **only** signature verification and envelope construction. Routing, body size limits,
  JSON parsing, secret supply, envelope schema validation, and enqueueing belong to core.
- **Connection setup is not the adapter's job.** GitHub's Manifest flow lives in the Worker;
  sources needing only a secret use `PUT /admin/sources/:source/secret`. An adapter growing a
  `connect` member is a design change, not an implementation detail — report it.
- `signatureHeader` is declarative so core can reject unsigned requests before fetching and
  decrypting a secret. A second verification entry point an adapter could implement inconsistently
  with `verify` defeats this.
- Adapters are statically registered in the Worker's registry; there is no runtime plugin loading.
- `extract` must not copy free-form text into `subject`: values are `string | number`, flat (never
  nested under an `attrs`-style key), strings capped at 200 characters by **truncation**, and `url`
  omitted unless `http(s)`. `subject` lives in the hot `events` row that every notification, list,
  and lease read touches — this cap is what keeps that path off unbounded values.
- A new `subject` field is part of the adapter's specification and belongs in `docs/specs/events.md`.

## Inbox and Durable Object model

- One DO per logical inbox. The `default` inbox's DO doubles as the control-plane store (webhook
  secrets, App credential, admin sessions) — a second DO class is a design change
  (`architecture.md` §2).
- Inbox names carry no tenant prefix; deployment is the account boundary (§3).
- Consumers on one inbox are competing consumers and must be interchangeable. A change that makes
  different processing read the same inbox breaks that (§3) — separate inboxes with fan-out is the
  answer.
- The deployed routing config is also the registry of inbox names: the consumer API rejects a name
  it does not declare (§3.1). A code path that accepts an undeclared inbox is a `major` finding.
- Routing config is normative in the local profile and injected at deploy as a plain text binding.
  There is deliberately **no** dynamic configuration API server-side (§3.1) — adding one is a
  design decision, not a convenience.

## Storage layer (`architecture.md` §5)

- `InboxStore` is the abstraction that isolates Cloudflare specifics. A change to its interface
  must be reflected in §5.1.
- Metadata and payload stay in separate tables so hot read paths never touch payload pages (§5.3).
  A query that joins `event_payloads` outside `claim` / `claimNext` / `pulse event show` is a
  `blocker` (it is also a `security` finding — report once, at the higher severity).
- Both tables are written in one transaction. `subject` is stored as a JSON string and is not a
  search target.
- New columns go on `events` only when the read path needs them.
- D1 is not used; Cloudflare Queues is not the transport. Introducing either contradicts §5.2 and
  needs to be argued in the spec first.

## Cost and platform shape

- Extra Durable Object round trips per request, especially on the ingress and long-poll paths. The
  one-second poll interval is a deliberate trade (§4.2) — a change to it needs the same reasoning.
- Work added before signature verification is work an unauthenticated caller can trigger.
- The Worker runs from a single static bundle. Anything requiring runtime code loading does not fit.

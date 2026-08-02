# Lens: conventions

Read `docs/conventions.md` in full first — it is normative and this file does not restate it. What
follows is what actually gets missed in review, with the section it comes from.

## Error handling (§1)

- Every failure is classified. An **expected** failure (claim conflict, lease mismatch, not found,
  signature failure, missing configuration) returns `Result` / `ResultAsync`. An **unexpected**
  one (storage exception, invariant violation) throws and propagates.
- The two are not mixed: no `Result` wrapping an infrastructure failure, no `throw` for something
  the caller is expected to branch on. A function returning `Result` must not throw except for
  unexpected failures.
- A new error code exists in exactly one place — the shared `ErrorCode` union — and the same string
  appears in the consumer API response `code` and in the CLI error output. Adding a code without
  updating all three is a `major` finding.
- The declared error type is narrowed to the codes that can actually occur
  (`PulseError<"not_found" | "lease_conflict">`), not left as the full union.
- `try/catch` appears only at exception boundaries (I/O, external SDKs, `JSON.parse`). Inside
  business logic it requires a `// try-ok: <reason>` comment. Catching and swallowing, or logging
  and continuing, is forbidden — check for a `catch` that only logs.
- Conversion from throwing external code (fetch, Cloudflare API, zod) happens inside the module
  that calls it (`ResultAsync.fromPromise`, `safeParse`), so callers never write `try/catch`.
- The `ErrorCode` → HTTP status mapping lives in one worker module. A handler mapping its own
  status is a finding.
- `_unsafeUnwrap` / `_unsafeUnwrapErr` outside test code is a `blocker`.
- Combinator chains stay around three steps; deeper ones use `safeTry`.

## Types (§2)

- `any` is forbidden. External input arrives as `unknown` and is narrowed with zod. External input
  includes: HTTP requests, webhook bodies, `JSON.parse` results, reads from DO storage, `env`, and
  responses from the Cloudflare and GitHub APIs. A value converted to a domain object without
  validation is a `major` finding.
- Webhook payloads stay `unknown` and are not typed at all — Pulse does not interpret their
  contents.
- Anything that goes on the wire (consumer API responses, notification events) is built from a
  `.strict()` zod schema in `shared` and `parse`d before being sent. Serializing a DB row or an
  internal object directly is a `blocker` — it is what keeps payloads and credentials from leaking.
- Wire naming is snake_case, mirrored as-is in TS types. A camelCase conversion layer is a finding.
- Types and schemas live in `shared`, with the type derived via `z.infer`. A type and a schema
  defined separately for the same thing will drift.
- String literal unions, not enums.
- A new optional field needs a reason. A difference in state is expressed as a discriminated union.
- `as` coercions are minimal; exported functions declare argument and return types explicitly.

## Modules (§3)

Covered by the `boundaries` lens — report there, not here.

## Output and logging (§4)

- CLI: stdout carries data only (the JSONL contract in `docs/specs/cli.md` §3.1). Diagnostics,
  progress, and errors go to stderr. A `console.log` used for a progress message is a finding.
- Worker: one line of structured JSON per log. **No payload contents and no credentials**, ever.
- Every log line carries an identifier that pinpoints the operation (event id, inbox name, delivery
  id). A log without one is a finding.

## Naming and style (§5)

- kebab-case files, PascalCase types, camelCase functions and variables.
- Arrow functions by default; `function` declarations only where a library requires it.
- `const` by default. A `let` that could be a ternary or an extracted function is a finding;
  loop counters and `beforeEach` reassignment are fine.
- Comments state only constraints or reasons that cannot be read from the code. A comment
  restating the line below it is a `nit`.
- Do **not** report formatting or lint-decidable issues — oxfmt and oxlint settle those.

## Language (§7)

Everything written into the repository is in English: code comments, `describe` / `it` text, CLI
help and error output, Worker response messages and setup pages, log messages, and documentation.
Non-English text in any of these is a `major` finding regardless of how small.

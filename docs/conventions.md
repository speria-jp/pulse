# Implementation conventions

Conventions for how code is written. See `docs/specs/` for specifications.

## 1. Error handling

### 1.1 Classifying failures

Classify every failure into one of two categories and handle them differently.

- **expected** — failures the caller is expected to branch on. Part of the domain
  (claim conflicts, lease mismatches, not found, signature verification failures, missing
  configuration, etc.)
- **unexpected** — bugs or infrastructure failures (storage exceptions, invariant violations,
  etc.). The caller does not recover from these

### 1.2 Return expected failures as a neverthrow `Result`

- Functions that can return an expected failure return `Result` / `ResultAsync`. Do not throw
- Error values are plain objects, not classes. Error codes are defined in one place as the
  shared `ErrorCode` union, using the same strings as the consumer API response `code` and the
  CLI error output

```ts
// packages/shared
export type ErrorCode =
  | "not_found"
  | "lease_conflict"
  | "conflict"
  | "unauthorized"
  | "forbidden"
  | "invalid_request"
  | "internal"; // finalize during implementation (keep in sync with the error responses in specs)

export type PulseError<C extends ErrorCode = ErrorCode> = {
  code: C;
  message: string;
};

// caller side: declare the error type narrowed to the codes that can actually occur
claim(
  eventId: string,
  options: ClaimOptions,
): ResultAsync<LeasedEvent, PulseError<"not_found" | "lease_conflict">>;
```

### 1.3 Let unexpected failures propagate as throws

- Do not wrap them back into `Result`; let them propagate to the boundary
- Convert them in one place at the boundary:
  - Worker — convert to a 500 with `{ code: "internal", ... }` in hono's `onError`
  - CLI — catch at the top level, print the error to stderr, and exit 1
- Catching and swallowing, or logging and continuing, is forbidden
- Only write `try/catch` at exception boundaries (I/O, external SDKs, `JSON.parse`, etc.).
  If it is unavoidably needed inside business logic, add a `// try-ok: <reason>` comment

### 1.4 Boundaries with the outside world

- For failures from throwing external code (fetch, Cloudflare API, zod, etc.), convert them to
  `Result` inside the module that calls them, closing the boundary there
  (`ResultAsync.fromPromise`, `safeParse` for zod). Do not make callers write try/catch
- However, things where "failure = unexpected" (DO storage / SQLite failures, etc.) may be
  left as throws without conversion
- Consolidate the `ErrorCode` → HTTP status mapping into a single module inside worker
  (do not write it per handler)

### 1.5 How to use neverthrow

- Do not use `_unsafeUnwrap` / `_unsafeUnwrapErr` outside test code
- The default style is "await, then early return on `isErr()`". Chains of combinators
  (`map` / `andThen` / `orElse`) should stay readable (roughly 3 steps). Use `safeTry` if it
  gets deeper than that
- Do not throw from inside a function that returns `Result` (except for unexpected failures)

## 2. Types

- `any` is forbidden. Receive external input as `unknown` and narrow it with zod. External
  input = HTTP request / webhook body / the return value of `JSON.parse` / reads from DO
  storage / env / responses from the Cloudflare and GitHub APIs. Do not convert to a domain
  object without validation
- webhook payloads are untrusted (`docs/specs/security.md`). Carry them as `unknown` without
  typing them; Pulse itself does not interpret their contents
- wire format (envelope / API / DB columns) naming is snake_case (per specs). Mirror it as-is
  in TS types too; do not build a conversion layer to camelCase
- Responses that go on the wire (consumer API / notification events) are built with a
  `.strict()` zod schema in shared and `parse`d before being sent. Do not serialize DB rows or
  internal objects directly (this prevents unintended fields — payload, credentials — from
  leaking, both at the type level and at runtime)
- Put types and zod schemas in shared, and derive types with `z.infer` (do not define a type
  and a schema separately for the same thing)
- Use string literal unions instead of enums
- Keep optional fields to a minimum. If you need to express a difference in state, split the
  type with a discriminated union instead
- Keep `as` type coercion to a minimum. Exported functions must have explicit argument and
  return types

## 3. Modules and dependencies

- Dependency direction: `worker → shared ← cli`. worker and cli do not depend on each other
- Be cautious about adding new external dependencies. Do not add one if it can be written with
  standard features or existing dependencies
- ESM. Imports across packages use the workspace package name
- Do not directly edit generated artifacts (e.g. the Worker bundle shipped with the CLI) or
  files outside of git tracking. Make changes in the source and regenerate via the build

## 4. Output and logging

- CLI: stdout is for data only (the JSONL contract is in `docs/specs/cli.md` §3.1).
  Diagnostics, progress, and errors go to stderr
- Worker: structured logs (one line of JSON). Do not log payload contents or credentials
- Include an identifier that lets you pinpoint the operation (event id / inbox name /
  delivery id, etc.) in every log. Do not emit logs without an identifier

## 5. Naming and style

- Follow the output of oxfmt / oxlint for formatting and lint (do not debate style by hand)
- kebab-case for file names, PascalCase for types, camelCase for functions and variables
- Arrow functions are the default for functions (use `function` declarations only when a
  library requires it)
- Prefer `const`; use `let` only when reassignment is unavoidable (loop counters, `beforeEach`
  reassignment in tests, etc.). When in doubt, prefer `const` via a ternary or an extracted
  function over a conditionally-assigned variable
- Comments should only state constraints or reasons that can't be read from the code
  (see §7 for language)

## 6. Testing

- `docs/specs/testcases/index.md` is the source of truth for the TDD flow and the
  correspondence rules with testcases
- Write tests against observable behavior. Do not test private functions directly
- Place test files as `*.test.ts` in the same directory as the code under test (co-location)
- Mock boundary: mock only external SaaS (GitHub, Cloudflare API). Use the real thing for DO
  storage / SQLite via `@cloudflare/vitest-plugin`
- Make nondeterministic values — time, ID generation, randomness — injectable, and fix them in
  tests (required for testing lease expiry, retention, and backoff)
- Test failure and recovery paths — retry / lease expiry / reconnection / dedup, etc. — more
  thoroughly than the happy path

## 7. Language

Everything written to the repository is in English:

- Comments in code
- Test case descriptions in code (`describe` / `it` text)
- CLI interface messages (help, progress, error output)
- Messages in Worker responses (error `message`, the setup page, etc.)
- Log messages
- Documentation (`docs/` and `README.md`)

# Lens: compatibility

Pulse ships as an npm package that people install, and each engineer runs a **personal instance
they deployed earlier** (`docs/specs/architecture.md` §6). So there are always three things in the
field that a PR can break: an installed CLI, a deployed Worker, and a Durable Object holding data.
Version skew between them is the normal state, not an edge case.

## The published CLI (`docs/specs/cli.md`)

- A removed or renamed command or flag, or a changed default, is breaking. So is a flag that
  changes meaning.
- **stdout is a contract.** The JSONL output (`cli.md` §3.1) is consumed by scripts and agents.
  Adding a field is compatible; removing one, renaming one, or changing a type is not. Moving
  something between stdout and stderr breaks pipelines.
- Exit codes are part of the interface.
- The profile config schema: an added field needs a default, and an existing profile written by an
  older CLI must still load. A field that becomes required is breaking unless there is a migration
  and a clear error. Note `docs/specs/security.md` §6.1 — `pulse setup` deliberately refuses rather
  than silently regenerating a missing `encryption_key`; keep that shape for other secrets.
- `package.json`: `version`, `exports`, `bin`, `files`, and `engines` (Node 24+). Check that a new
  runtime API is available on the declared minimum.

## The wire contracts

- **Envelope** (`docs/specs/events.md` §1): field names are snake_case and are read by consumers
  directly. Removing or renaming a field, or narrowing a type, is breaking.
- **Notification event** (`events.md` §3): carries an explicit `v`. A change to its shape that is
  not additive must bump `v`, and `subject` stays embedded verbatim rather than flattened — that is
  what keeps adding a source from changing the notification contract.
- **Consumer API** (`docs/specs/api.md`): status codes, error `code` values, and response fields.
  An error code string is shared between the API response and the CLI output
  (`docs/conventions.md` §1.2), so changing one changes both.
- `event_type` is always two segments (`{entity}.{action}`, with `received` filled in when the
  source has no action). Routing patterns in deployed profiles depend on this shape.

## Deployed state

- **SQLite schema in the Durable Object.** Existing instances have rows. A new column needs a
  default or a migration that runs on an object created by an older version; a changed `CHECK`
  constraint must accept the values already stored. Dropping or renaming a column is breaking.
- **DO storage keys** (`webhook_secret:{source}`, the stored App credential, the admin session).
  A changed key or encoding orphans data that only the old key could reach — and the App credential
  cannot be re-derived, only re-minted via `pulse connect github --recreate`, which requires the
  user to reinstall the App on their repositories. Say so explicitly when a PR does this.
- **Worker bindings.** A new required `secret_text` or plain-text binding must be injected by
  `pulse setup` / `pulse deploy`, and the Worker must behave sanely when an older deploy lacks it.
  The precedent is `WORKER_ORIGIN` (`security.md` §5.3): absent, it falls back to the request
  origin. Fail-closed is right for a *secret*; a hard failure on a missing non-secret binding
  strands anyone who has not redeployed.
- **Old CLI against new Worker, and new CLI against old Worker.** Both happen. A new endpoint the
  CLI calls unconditionally breaks the first combination; a response field the CLI now requires
  breaks the second.

## Reporting

For each break, state what stops working, for whom, and what they have to do about it — redeploy,
re-run `pulse setup`, reinstall the GitHub App, or edit their profile. If the PR is deliberately
breaking, the finding is that the requirement is undocumented, not that the break is wrong.

# Lens: spec consistency

`docs/specs/` is normative, and the implementation flow is **spec → test cases → tests →
implementation** (`docs/specs/testcases/index.md`). This lens checks that the PR left the two in
agreement. It is the only lens that catches a spec update that never happened, because nothing
fails when it does not.

Start from `docs/specs/index.md`, then read the sections the changed files belong to.

## Behavior changed, spec did not

For every behavioral change in the diff, locate the section that describes it:

| Changed area | Spec |
|---|---|
| ingress, inbox model, routing, lease / ack / retry, retention, storage, deployment | `docs/specs/architecture.md` |
| HTTP endpoints, request / response shapes, error codes and statuses | `docs/specs/api.md` |
| CLI commands, flags, config profile, JSONL output | `docs/specs/cli.md` |
| envelope, `subject`, ID kinds, notification event, source adapters | `docs/specs/events.md` |
| trust boundary, authentication, credential storage | `docs/specs/security.md` |

A behavior that contradicts its section is a `blocker`: either the code is wrong or the spec was
supposed to change first. Say which one you think it is, and why.

Defaults and constants are part of the spec — lease duration 300s, `max_attempts` 5, backoff 60s,
`retention_seconds` 86400, session TTL 10 minutes, body limit 1MB, `subject` strings 200
characters, `wait_seconds` 0–30. A value changed in code but not in the spec is a `major` finding.

## Spec changed, implementation did not

The reverse case. A spec edit in the diff with no corresponding code change is either an
intentional design note or an unimplemented decision — check `docs/specs/testcases/` for a matching
entry, and report it as `major` when neither the tests nor the code moved.

## Documents that describe the same thing twice

These pairs must not drift:

- `docs/specs/security.md` (normative) and `docs/security-considerations.md` (user-facing). The
  second says "read this before wiring Pulse into anything that acts on its own" — if the PR
  changes what Pulse guarantees, both change.
- `docs/specs/cli.md` and the CLI's own `--help` text.
- `docs/specs/api.md` and the actual route definitions, including status codes and error `code`
  values.
- `README.md` and any command, flag, or output it shows.
- `CLAUDE.md` and the layout or commands it documents.

## Cross-references

- Section references (`architecture.md §5.3`, `security.md §6.1`) still point at the section they
  name after a renumbering.
- Relative links between documents resolve.
- **No file that ships in the repository links to a path that is not tracked in it.** A public
  reader must be able to follow every link. If background is needed to understand the spec, it
  belongs inside `docs/specs/` as prose, not as a link out.

## Reporting

Quote the spec sentence and the code line that disagree, side by side. This lens produces the
findings most likely to be argued with, so the evidence has to be on the page.

# AGENTS.md

Pulse — a Durable Event Inbox for local AI agents that may go offline. It receives and persists
SaaS events (GitHub, Sentry) on Cloudflare so that local consumers can process them through
pull / lease / ack. Each engineer deploys a personal instance to their own Cloudflare account.

## Layout

pnpm workspaces. Node 24+.

- `packages/worker` — the Cloudflare Worker: webhook ingress, the Inbox Durable Object, the
  consumer API, the admin API, and the GitHub App Manifest flow
- `packages/cli` — the `pulse` CLI (`@pulse-sh/cli`), published to npm with the Worker bundle
  shipped inside it
- `packages/shared` — types and zod schemas shared by the worker and the CLI
- `packages/sources/*` — one package per source adapter (`github`, `sentry`)

## Commands

```bash
pnpm test         # vitest, every package
pnpm typecheck    # tsc --noEmit, every package
pnpm lint         # oxlint
pnpm fmt          # oxfmt .
pnpm build        # the Worker bundle, then the CLI
```

Deploy with `pnpm build && npx tsx packages/cli/src/index.ts deploy`. The CLI uploads the
prebuilt bundle at `packages/cli/assets/worker.js`, not the Worker source, so skipping the build
deploys whatever Worker was last built. Running wrangler directly picks the wrong Worker name and
breaks the deployment.

## Documentation

- `docs/specs/` — the normative specification (index: `docs/specs/index.md`): architecture,
  the HTTP API, the CLI interface, the event envelope, security, and the per-module test cases
  under `docs/specs/testcases/`.
- `docs/security-considerations.md` — user-facing operational guidance: event content is
  third-party authored, and what that means for a consumer that acts on it. `docs/specs/security.md`
  is the normative counterpart (trust boundary, authentication, credential storage).
- `docs/conventions.md` — implementation conventions: error handling, types, module boundaries,
  output and logging, naming, testing.

## Conventions

- Everything written to the repository is in English (`docs/conventions.md` §7).
- Work test-first: update the spec → update the test cases (`docs/specs/testcases/`) → write the
  tests and watch them fail → implement.

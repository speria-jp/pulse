# Test Cases

The behaviors each module is expected to have, defined before the code that implements them.
This directory is the starting point of the implementation flow:

1. Update the spec (`docs/specs/`)
2. Update the test cases (this directory)
3. Write the tests — they fail at this point
4. Implement until they pass

## How these documents are written

- One entry describes one observable behavior, phrased as "condition → expected result".
- Entries are grouped into sections by the feature they belong to.

## Layers

- **unit**: `InboxStore` (the logic inside the DO), source adapters, schemas. vitest.
- **worker**: integration tests through the fetch handler. `@cloudflare/vitest-plugin`.
- **cli**: command-level tests against a mock API server.

## Contents

- [shared.md](shared.md) — envelope and notification event schemas
- [ingress.md](ingress.md) — webhook reception, signature verification, GitHub source adapter
- [inbox-store.md](inbox-store.md) — enqueue / dedup / lease / ack / retry / retention
- [schedule.md](schedule.md) — schedule firing from the Cron Trigger
- [consumer-api.md](consumer-api.md) — the consumer API (authentication, long poll, error format)
- [setup.md](setup.md) — admin API, GitHub App Manifest flow (connect), credential storage
- [cli.md](cli.md) — the pulse CLI commands

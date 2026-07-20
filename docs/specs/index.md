# Specs

The normative specification for Pulse. Maintained continuously; always reflects the current
agreement.

- [architecture.md](architecture.md) — architecture, inbox model, delivery semantics, storage, deployment and setup
- [api.md](api.md) — every HTTP endpoint the Worker exposes (ingress / consumer / admin / connect)
- [cli.md](cli.md) — CLI interface definition, agent integration, startup and offline recovery
- [events.md](events.md) — the common envelope, kinds of IDs, notification events, source adapters
- [security.md](security.md) — trust boundaries, prompt injection, source / consumer authentication, protecting the admin API and setup
- [testcases/](testcases/index.md) — per-module test case definitions (the starting point for TDD)

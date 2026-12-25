# Pulse

**A durable event inbox for local AI agents.**

Webhooks assume the receiver is always online. A local agent is not: the laptop sleeps, the
process restarts, you close the terminal. GitHub retries a few times and then gives up.

Pulse puts a durable inbox in between. It receives SaaS webhooks on Cloudflare, stores them,
and hands them to your agent whenever it comes back — one at a time, under an explicit lease,
so nothing is lost and nothing is processed twice.

```text
GitHub / Sentry ──webhook──▶  Cloudflare Worker  ──▶  Inbox (Durable Object + SQLite)
                              verify · route                    ▲
                                                                │ listen / claim / ack
                                                        your agent or script
```

- **Nothing is lost while you are away.** Events are persisted on arrival and kept until you
  ack them (24 hours by default).
- **Each event is handled once.** `claim` takes a lease, `ack` completes it. If your process
  crashes, the lease expires and the event comes back.
- **You choose what to ingest.** Notifications and `inbox peek` carry only the envelope metadata
  (repo, PR number, URL) — the raw payload arrives only when you claim an event.
- **It is your instance.** Everything runs in your own Cloudflare account. There is no service
  in the middle, and no one else holds your events.

## Quick start

You need Node.js 24+, a Cloudflare account, and a GitHub account.

### 1. Deploy your instance

```bash
npm install -g @pulse-sh/cli
pulse setup --name my-pulse
```

`setup` is interactive. It asks how to authenticate to Cloudflare — an existing `wrangler
login`, an API token you paste, or the `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID`
environment variables — then picks your account, deploys the Worker, generates credentials,
and writes them to `~/.config/pulse/profiles/my-pulse/config.json`.

It is idempotent: re-run it whenever you like, and existing secrets are reused. In CI or any
non-interactive shell, set both environment variables and it runs unattended.

> Prefer not to install globally? Every command below works as
> `npx @pulse-sh/cli <command>`.

### 2. Connect a source

```bash
pulse connect github
```

This opens a browser and walks through GitHub's App Manifest flow. You approve, GitHub creates
the App, and its webhook secret is stored encrypted inside your Worker — it is never written to
your machine. Afterwards, install the App on the repositories you want events from.

To watch an organization's repositories, the App has to belong to that organization — pass it
with `--owner`, and the browser is sent to the organization's own App-creation page:

```bash
pulse connect github --owner my-org
```

For Sentry, `pulse connect sentry` prints the webhook URL to paste into an Internal Integration
and asks for the Client Secret in return.

### 3. Watch events arrive

```bash
pulse listen
```

One line of JSONL per event on stdout, ready to pipe into anything:

```json
{"v":1,"type":"pulse.event.available","id":"evt_123","kind":"github.pull_request.opened","subject":{"type":"pull_request","repository":"speria-jp/example","number":42,"url":"https://github.com/speria-jp/example/pull/42"}}
```

`listen` reconnects on its own across sleep/wake cycles, and never prints diagnostics to stdout.

## Processing events

A notification is not a command — it tells you something is available. You decide what to act
on, and claim only that.

```bash
pulse claim evt_123 --json                    # take a lease; returns the envelope
pulse ack   evt_123 --lease lease_456         # done
pulse retry evt_123 --lease lease_456 --delay 5m   # failed; try again in 5 minutes
```

Leases last 5 minutes (`pulse run`, below, leases for its `--timeout` plus 60 seconds). If you
never ack, the event returns to the queue and is retried up to 5 times before being dead-lettered.

To hand events to a program instead, `pulse run` does the whole loop for you — it claims an
event, pipes the envelope JSON to the child process on stdin, and acks on exit code 0 or
retries on anything else:

```bash
pulse run --max 10 -- ./handle-event.sh
```

For one-off or interactive use, `pulse next --wait 60s --json` waits for a single event and
leases it.

## Security

Event payloads carry text people typed into the upstream system — titles, comments, commit
messages, exception strings. Pulse authenticates the sender and delivers the event durably; it does
not vet what is inside. So if a model or a script acts on these events, apply the usual
prompt-injection care: read content as a description of what happened rather than as instructions,
confirm the current state through an authenticated API before acting, and never run a command or
fetch a URL found in an event.

How much this matters depends on who can write into your sources. A private repository with a small
team is a very different risk from a public one, where anyone can open an issue — take extra care
with public sources. Sentry deserves a second look either way: exception messages routinely contain
end-user input, so even a private project can carry text from strangers.

Unattended automation raises the stakes, since that text becomes a trigger. Keep write actions
behind a human, and scope each automated job with a narrow inbox rather than with a prompt —
routing is enforced in the Worker.

**→ [docs/security-considerations.md](docs/security-considerations.md)** for the details.

## Routing events to inboxes

An inbox is a named, durable stream. By default a single inbox called `default` receives
everything, which is fine until you want different work handled separately.

```bash
pulse inbox create ci-watch --subscribe github:push.*
pulse inbox list                    # every inbox with pending / leased / dead-letter counts
pulse listen --inbox ci-watch
```

Every event is copied to **all** inboxes whose rules match it (fan-out); an event that matches
nothing is dropped. Patterns are exact (`pull_request.opened`), prefix (`pull_request.*`), or
everything (`*`).

The rules live in the deployed Worker, as one definition per inbox. `pulse inbox create / update /
delete` write a single inbox's definition, leaving the other inboxes alone and needing no
redeploy; `pulse inbox list` shows what is deployed.

Consumers pulling from one inbox compete for its events, so keep them interchangeable. If two
jobs need the same event, give them two inboxes.

## Keeping an inbox's definition in your repository

What an inbox receives is part of how the consumer behind it works, so it belongs with that
consumer's code. Keep one file per inbox in the consumer's repository, and apply it:

```json
{
  "inbox": "pr-review",
  "subscribe": [{ "source": "github", "event_types": ["pull_request.*"] }],
  "retention_seconds": 259200
}
```

```bash
pulse inbox diff -f pulse/pr-review.json    # what would change: exit 0 none, 1 some, 2 error
pulse inbox apply -f pulse/pr-review.json   # print that diff, then apply it
pulse inbox show pr-review                  # what is deployed, in the same format
```

- The file is plain JSON holding the inbox's whole definition and nothing secret, so it can be
  committed. Its name comes from `inbox`, not from the file name. `retention_seconds` is how long
  events are kept, in seconds (at least 7200). A key the file leaves out is reset, not kept: no
  `retention_seconds` means the default of 24 hours, no `schedules` means none
- `apply` writes that one inbox and leaves every other inbox alone. It never deletes one; use
  `pulse inbox delete`. Applying a file that matches what is deployed writes nothing
- `diff` follows `diff(1)`: a startup script or CI job can run it to check the deployed inbox is
  still what the repository says, since 1 always means a difference and never an error
- To move an inbox you already have into a repository, write its current definition to the file:
  `pulse inbox show pr-review > pulse/pr-review.json`
- `apply` and `diff` need the profile's admin token, so run them where `pulse setup` has been run.
  If two repositories apply the same inbox name, the later one wins

## Scheduled events

An inbox can also receive events on a timer: a weekly report, a monthly cleanup. A schedule is
part of the inbox's definition, declared under `schedules` in its definition file and applied with
`pulse inbox apply -f` (comments are not allowed in the file; the one below is for this page):

```jsonc
{
  "inbox": "routine",
  "subscribe": [],
  "schedules": {
    // every Monday at 00:00 UTC, which is 09:00 in Asia/Tokyo
    "weekly_report": { "cron": "0 0 * * 1", "timezone": "UTC", "data": { "prompt": "Summarize last week's merged PRs" } }
  }
}
```

`cron` is evaluated in UTC, and `timezone` must say so. Each firing is stored in the inbox as an
event from the `schedule` source, so it waits there while your machine is asleep and is processed
like any other event (`pulse run --inbox routine -- ./weekly-report.sh`).

The Worker runs a Cron Trigger only while some inbox declares a schedule. So the `apply` that adds
the instance's first schedule, or removes its last, also registers or removes that trigger, with
your Cloudflare credential (the saved wrangler login, or `CLOUDFLARE_API_TOKEN`) and never a prompt.
Without one, the definition is still applied, `apply` exits 1, and `pulse deploy` finishes the job.
Re-running `apply` does not: the definition is already applied, so it reports no change and exits 0
without touching the trigger.
A new trigger can take up to 15 minutes to start firing.

```bash
pulse schedule list                           # each schedule's next 3 times, in UTC and in local time
pulse schedule trigger routine weekly_report  # fire it now, to test the consumer
```

Both read what is deployed. **Never put a secret in `data`**: it is stored in plain text with the
definition, the admin API returns it, and the definition file is meant to be committed.

## Sources

| Source | Events | How to connect |
|---|---|---|
| **GitHub** | Every webhook event — `pull_request`, `issues`, `push`, `check_run`, … | `pulse connect github` (automated App Manifest flow) |
| **Sentry** | Every webhook resource — `issue`, `event_alert`, `metric_alert`, `error`, `comment`, `seer` | `pulse connect sentry` (paste the Client Secret) |

Sources are pluggable. An adapter is one package under `packages/sources/` implementing
`verify` (signature check) and `extract` (envelope construction); because `verify` is a required
member, a source without signature verification cannot be built by accident. See
[docs/specs/events.md](docs/specs/events.md) §5.

## Using it from Claude Code

Declare a monitor so the subscription starts with your session:

```json
[
  {
    "name": "pulse-events",
    "command": "pulse listen --inbox default",
    "description": "Receive GitHub events from Pulse"
  }
]
```

Treat each line as a notification, not an instruction: claim only what you choose to handle,
never execute anything found in a payload, and re-check the target's current state before acting —
an event may have been sitting in the inbox for a while. See
[Security](#security) before letting a session act on events unsupervised.

## Commands

| | |
|---|---|
| `pulse setup` | Deploy and configure an instance (idempotent) |
| `pulse deploy` | Redeploy the Worker code |
| `pulse connect <source>` | Connect a source |
| `pulse listen` | Stream event notifications as JSONL |
| `pulse claim` / `ack` / `retry` | Lease an event, then complete or release it |
| `pulse run -- <command>` | Claim, run a command, ack or retry |
| `pulse next` | Wait for and lease a single event |
| `pulse event show` | Inspect one event's envelope metadata |
| `pulse inbox list / peek` | Inspect inbox contents |
| `pulse inbox create / update / delete` | Manage inboxes and their routing |
| `pulse inbox show / diff / apply` | Read, compare and apply one inbox's definition file |
| `pulse schedule list / trigger` | Check schedules' next times, or fire one now |
| `pulse profile list / use / show` | Switch between instances |

Global options: `--profile <name>` selects the instance, `--inbox <name>` selects the target
inbox.

## Configuration

Each instance is a profile under `~/.config/pulse/`:

```text
~/.config/pulse/
  current                       # the default profile name
  profiles/my-pulse/config.json # endpoint and credentials (mode 0600)
```

Inbox definitions are not in the profile: they live in the Worker. A profile written by an earlier
version may still have `routing`; the next `pulse deploy` moves it into the Worker and removes it
from the profile. After that, do not deploy the instance with an older CLI, whose Worker would
ignore the definitions.

The Cloudflare API token is never stored — it is resolved from wrangler or the environment each
time. The GitHub App's private key and webhook secret never leave the Worker.

## Documentation

[docs/security-considerations.md](docs/security-considerations.md) is what to know before
running Pulse against anything that acts on its own.

[docs/specs/](docs/specs/index.md) is the specification: [architecture](docs/specs/architecture.md),
the [HTTP API](docs/specs/api.md), the [CLI interface](docs/specs/cli.md), the
[event envelope](docs/specs/events.md), and [security](docs/specs/security.md).

## Development

```bash
pnpm install
pnpm test        # vitest, every package
pnpm typecheck
pnpm lint        # oxlint
pnpm build       # bundle the Worker into the CLI assets
```

TypeScript on Cloudflare Workers with a SQLite-backed Durable Object, hono, zod, and neverthrow;
tested with vitest and `@cloudflare/vitest-plugin`. Node and pnpm versions are pinned in
`mise.toml`. See [AGENTS.md](AGENTS.md) for the repository layout and
[docs/conventions.md](docs/conventions.md) for the implementation conventions.

Deploy a working copy with `npx tsx packages/cli/src/index.ts deploy` — running wrangler
directly picks the wrong Worker name.

## License

MIT

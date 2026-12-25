# CLI

Interface definition for the Pulse CLI. See `docs/specs/events.md` for the format of
delivered events.

---

## 1. Principles

- Machine-readable output (`--json` / JSONL) is a first-class citizen, on the assumption
  that agents operate the CLI directly.
- stdout is reserved for data; diagnostic logs go to stderr.
- Raw payloads and untrusted text are not printed unless explicitly requested
  (see `docs/specs/security.md` for the trust boundary).

---

## 1.1. Configuration file and profiles

### Directory structure

```text
~/.config/pulse/
  current                    ← default profile name (single line of text)
  profiles/
    my-pulse/
      config.json            ← endpoint / credential / inbox / worker_name
    team-inbox/
      config.json
```

### config.json format

```jsonc
{
  "worker_name": "my-pulse",           // Worker name on Cloudflare
  "endpoint": "https://my-pulse.xxx.workers.dev",
  "credential": "...",                  // consumer credential
  "inbox": "default",                   // default inbox name
  "encryption_key": "...",              // App credential encryption key (re-injected on redeploy)
  "admin_token": "...",                 // admin token (long-lived credential for the admin API)
  "cloudflare_account_id": "...",       // target Cloudflare account for deployment
  "cloudflare_auth": "wrangler",        // auth method: "wrangler" | "env"
  "github_owner": "octocat"             // GitHub login expected to own the App (§2.3, security.md §5.1)
}
```

The profile holds no inbox definitions: they live in the deployed Worker (`architecture.md` §3.1)
and are read and written through the admin API (§4).

**Migrating a profile with `routing`.** A profile written by an earlier CLI may still have a
`routing` key, the instance's whole routing configuration (`{ "inboxes": { … } }`), which that CLI
injected on every deploy. It is read only to migrate the instance: the next `pulse deploy` or
`pulse setup` injects it once more, so that a Worker whose definitions are not yet initialized
initializes them from it, reads the deployed definitions back, and then removes `routing` from the
profile (§2.2). No other command reads it, and once an instance has initialized, editing it changes
nothing. A profile that does not load because its `routing` is malformed is still an error.

`endpoint` must be an `https:` URL, or an `http:` URL whose host is loopback
(`localhost`, `127.0.0.1`, `[::1]`). Every request to it carries the consumer credential or the
admin token in an `Authorization` header, so a plain-`http:` endpoint hands both to anything on
the path. Loopback is exempt because it never reaches the network, which is what `wrangler dev`
and the test servers use.

Because config.json contains secrets (credential / encryption_key / admin_token), it is
written with permission 0600, and `~/.config/pulse` and the profile directories are created
with 0700 — the file mode protects the secrets, but a 0755 directory still lists which
instances exist to every local account. The write is atomic: config.json is written to a
temporary file in the same directory and renamed over the target, because a crash partway
through an in-place rewrite leaves a truncated file, and losing `encryption_key` makes every
webhook secret already stored in the Worker undecryptable. The Cloudflare API token itself is
never stored (it is resolved each time from wrangler's login state or environment variables, per
`cloudflare_auth`).

When using wrangler's login state, check `expiration_time` in the wrangler config file. If it
has expired (or is about to expire), run `wrangler whoami` as a subprocess to let wrangler
refresh its own token, then reload it. The refresh token is rotated, so pulse must never
consume it directly (doing so would break wrangler's own login). If the refresh fails, say so
and name the fix (`wrangler login`), then treat the state as not logged in and fall back to
prompting for an auth method in interactive mode — reporting matters here because the only
other symptom is the wrangler option quietly vanishing from the menu.

The subprocess is only ever an **already-installed** wrangler: the one resolved from pulse's own
module graph, or one on `PATH`. Pulse does not fetch a package to perform the refresh. The
candidate list used to end in `npx --yes wrangler`, which downloads whatever version is
currently published, unpinned and unverified, into a process that is at that moment holding
Cloudflare credentials — a large blast radius bought for one saved keystroke, since the refresh
already fails over to "run `wrangler login` and retry, or choose another auth method".

Commands that write inbox definitions (`pulse inbox create` / `update` / `delete`, §4.2, and
`pulse inbox apply`, §4.5) need Cloudflare only to converge the Cron Trigger, and they never prompt
for it, on a TTY or not: they use the saved method (wrangler's login state, refreshed as above, or
the environment), then `CLOUDFLARE_API_TOKEN` with `CLOUDFLARE_ACCOUNT_ID` or the saved
`cloudflare_account_id`. Their diagnostics go to stderr only. When neither yields a credential, the
Cron Trigger is not converged and the command fails as §4.2 describes.

### Profile selection

The profile is determined by the following precedence:

1. The `--profile <name>` option (common to all commands)
2. The `PULSE_PROFILE` environment variable
3. The contents of `~/.config/pulse/current`
4. If none apply, an error

A profile name is at most 64 characters matching `[a-zA-Z0-9][a-zA-Z0-9_-]*`, and is validated
wherever it enters — the option, the environment variable, and the `current` file. The name is a
path segment under `profiles/`, so without that check `--profile ../../..` reads and writes
outside the config directory entirely; it is also the default Worker name, so a name Cloudflare
cannot accept is better refused locally than halfway through a deploy.

### Profile management commands

```console
pulse profile list              # list profiles (* = current)
pulse profile use <name>        # switch the default profile
pulse profile show [<name>]     # show config.json contents
```

---

## 2. pulse setup / pulse deploy / pulse connect

See `docs/specs/architecture.md` §6 for the overall picture and `docs/specs/security.md` §5
for security. The prerequisite is a Cloudflare account and its API token (or wrangler's
login state).

Division of responsibilities:

```text
setup   = configure the instance (may create state: generate secrets, create profile)
deploy  = apply code (creates no state: only reapplies saved secrets; inbox definitions live in the Worker)
connect = connect to a source (source-specific flow. GitHub uses the App Manifest flow)
```

The split exists because a single do-everything command was actively harmful. Regenerating
secrets on every run left the App credential in DO storage encrypted under a key that no
longer existed, and having no code-only path pushed users toward `wrangler deploy`, which
deploys under the wrong Worker name. Separating them makes `setup` idempotent — it inspects
the current state and performs only the missing steps.

The boundary that matters is **only `setup` may create state**. Folding it into a
"deploy, creating the instance if absent" command would mean a typo in a profile name
silently provisions a second Worker with fresh secrets instead of failing. Likewise,
`connect` is separate so that a browser never opens as a side effect of configuring an
instance; connecting a source is a distinct decision from deploying one.

### 2.1 pulse setup (idempotent)

An idempotent command that converges the instance to a "configured" state. It is safe to run
any number of times, and if interrupted, re-running it resumes from where it left off.

```console
pulse setup --name my-pulse   # first run (also becomes the profile name)
pulse setup                   # on subsequent runs, can be re-run against the current profile
```

- `--name <worker-name>` — the Worker name on Cloudflare. Required on the first run;
  optional afterward (resolved via the profile selection rules)
- `--force-new-encryption-key` — proceed even though the profile has other secrets but no
  `encryption_key`, accepting that anything already stored encrypted becomes unreadable. Without
  it that combination is a hard error; see step 1

Execution steps (inspects the state and runs only what's needed):

1. If the profile already exists, **reuse** its secrets (consumer credential / admin token /
   encryption key); otherwise generate them. Cloudflare auth likewise reuses the saved
   account_id / auth method.

   Reuse is per field, and two situations are hard errors rather than warnings, because both end
   with a fresh `encryption_key` deployed over a Durable Object holding credentials encrypted
   with the old one — which breaks every webhook while leaving the instance reporting itself
   configured (`security.md` §6.1):

   - a profile that has `credential` or `admin_token` but **no `encryption_key`**
   - a profile whose **config.json exists but does not load** (invalid JSON, a missing required
     field, a value the schema rejects). "Cannot read it" must not collapse into "there is no
     profile": treating an unreadable config as a first run is what turns a recoverable
     config-file problem into an unrecoverable instance. setup reports the file and stops; the
     user fixes or removes it

   Both happen for ordinary reasons — a reinstall, a partly restored backup, a hand edit,
   re-running `setup --name` with the same name after deleting `~/.config/pulse`. setup names the
   recovery path (`pulse connect github --recreate` for GitHub, re-entering the secret for a
   manually configured source), and `--force-new-encryption-key` covers a deliberate reset
2. Deploy the prebuilt Worker bundle bundled with the CLI via the Cloudflare API. Secrets
   are included in the version upload as `secret_text` bindings, and a `DEPLOY_ID` unique to this
   deploy as a plain text binding; a profile that still has `routing` injects it as
   `ROUTING_CONFIG`, as in `pulse deploy` (§2.2 step 2)
3. Write config.json (0600), keeping `routing` for now. On the first setup, also set `current`.
   This comes before anything else that can fail on purpose: the Worker already runs with the
   secrets this setup generated, so the profile must hold them before a later step can stop setup
4. Confirm **propagation of the new version** by waiting until `GET /admin/status` returns
   the `DEPLOY_ID` just injected (a mere liveness check would pass even while the old
   version is still being served, leading to a 403 in the browser). A timeout exits 1 telling the
   user to re-run `pulse setup`
5. Read the deployed inbox definitions back, migrate a profile that still has `routing`, and
   converge the Worker's Cron Triggers, as `pulse deploy` does (§2.2 steps 4–6), with the same
   messages, `pulse setup` named where deploy names itself. A failure exits non-zero; a failure to
   read the definitions leaves `routing` in the profile
6. Read `GET /admin/sources/github/status`.

   `secret_decryptable: false` there means the deployed key cannot read what is stored, so setup
   **reports the failure and exits non-zero** instead of claiming success. It is the only step
   that can tell the user, and the alternative is that they find out from webhooks that stopped
   arriving. Otherwise, **if the App is already created, print "already configured" and exit
   here**
7. If not yet created, tell the user "next, run `pulse connect github`" and **exit
   successfully**. No browser is opened (the GitHub integration is only launched via an
   explicit `pulse connect`)

Re-running setup is **not** a rotation mechanism (secrets are reused). App credentials are
rotated with `pulse connect github --recreate` (§2.3).

### 2.2 pulse deploy (code updates only)

Redeploys only the Worker's code, using the secrets and worker name saved in the profile. It
does not touch the GitHub App or secrets. Used to roll out Worker code after a CLI update.

```console
pulse deploy
```

1. Read worker_name / secrets / account info from the profile's config.json (if missing,
   tell the user to run `pulse setup` and exit with an error)
2. Deploy the bundled build with the same secret bindings and a new `DEPLOY_ID`. Only while the
   profile still has `routing` (§1.1) is it injected as the `ROUTING_CONFIG` plain text binding,
   which the Worker initializes its inbox definitions from if they are not initialized yet
   (`architecture.md` §3.1); a migrated profile deploys no routing
3. Wait until `GET /admin/status` returns this deploy's `DEPLOY_ID` to confirm propagation. A
   timeout exits 1 and tells the user to re-run `pulse deploy`: the steps below need the new
   version to answer
4. Read `GET /admin/inboxes`. `GET /admin/status` does not read the definitions, and this read is
   what initializes them if nothing has yet. A failure (including a 401) exits 1 and leaves the
   profile as it was
5. If the profile has `routing`, compare it with the definitions just read, inbox by inbox
   (§4, "Displaying a definition"), and when they differ write the diff to stderr with a warning
   that the deployed definitions are the ones in effect and the profile's `routing` is not used —
   for example after another machine migrated the instance and definitions were changed there.
   Then remove `routing` from the profile (the same atomic write as §1.1) and say that the
   definitions live in the Worker (`pulse inbox show`). This happens only after step 4 succeeded:
   that read is what shows the Worker holds the definitions. Removing `routing` before it would let
   the next deploy inject no binding over a Worker that never initialized, which would then start
   from the implicit default and lose the routing
6. Converge the Worker's Cron Triggers from the definitions read in step 4 (below), then exit

**Cron Trigger.** While the deployed definitions declare any schedule, the Worker carries exactly
one Cron Trigger, `* * * * *`; otherwise it carries none (`architecture.md` §3.2). Cron Triggers are
not part of the script upload, so deploy sets them through Cloudflare's Cron Triggers API, counting
the schedules in the definitions it read back. It reads the current set first and writes only when
it differs. The write replaces the Worker's whole set, so a Cron Trigger added to this Worker by
hand is removed. A newly registered trigger may take up to 15 minutes to start firing, and deploy
says so; it also says when it removes the trigger. A failure here exits non-zero with Cloudflare's
error message; the code is already deployed and the profile already migrated, and re-running the
deploy converges. The trigger counts against the Cloudflare account's Cron Trigger limit. A command
that writes a definition converges the trigger too, when it changes whether the instance has any
schedule (§4.2).

### 2.3 pulse connect (connecting to a source)

Explicitly starts the connection flow to a source. All administrative operations against the
Worker call the `/admin/*` API with `Authorization: Bearer <admin_token>` (see
`docs/specs/security.md` §5). If endpoint / admin_token is missing from the profile's
config.json, tell the user to run `pulse setup` and exit with an error. If an unsupported
source is specified, exit with an error listing the supported sources.

#### GitHub (App Manifest flow — `docs/specs/architecture.md` §6.2)

```console
pulse connect github
pulse connect github --owner <login>              # the GitHub account that will own the App
pulse connect github --owner-type organization    # skip account-kind detection
pulse connect github --recreate                   # recreate the App (credential rotation)
```

1. Check the connection state via `GET /admin/sources/github/status`. **If already
   connected, print "already connected" and exit** (idempotent). With `--recreate`,
   continue even if already connected
2. Resolve the expected App owner — the GitHub user or organization the App will belong to.
   It is required, because it is what binds the browser callback to this operator
   (`docs/specs/security.md` §5.1). Resolution order: `--owner` → `github_owner` in the
   profile's config.json → an interactive prompt. The resolved value is saved to the profile,
   so a later `--recreate` does not prompt again; `--owner` overwrites the saved value.
   The login is validated locally (1–39 characters, alphanumerics and single interior hyphens)
   before the session is requested, and is written to the profile only once step 3 has confirmed
   the account exists, so a typo does not become the value a later `--recreate` reuses. When the
   value is absent and stdin is not a TTY, exit with an error telling the user to pass `--owner`
   rather than hanging on a prompt. Resolution happens only when the flow will actually run, so an
   already-connected instance still exits without asking for an owner
3. Resolve whether that login is a user or an organization, because GitHub's Manifest flow creates
   the App under the signed-in personal account unless the browser is sent to the organization's
   own creation endpoint (`docs/specs/api.md` §5). `--owner-type user|organization` states it
   outright; otherwise the CLI reads it from `GET https://api.github.com/users/<login>` (`type`),
   unauthenticated, from the operator's own machine rather than from the Worker — the Worker's
   egress is a shared address whose unauthenticated quota is not the operator's to spend, and a
   throttled lookup there would silently produce the personal-account page again. A login GitHub
   does not know is an error naming the login, which catches a typo before the browser round trip;
   any other failure is also an error, and it names `--owner-type` as the way past it. `PULSE_GITHUB_API`
   overrides the API base (the test suite)
4. Issue a short-lived session nonce via `POST /admin/sessions`, passing the expected owner and its
   type. A 400 there means the instance predates `owner_type` and rejects the field, so the error
   tells the user to run `pulse deploy` — the schema message alone does not say that. Then
   open `/connect/github?session=...` in the browser. The URL carries the session nonce, so it is
   written to stderr **only when the browser could not be launched** — on an agent-driven machine
   stderr is routinely captured into a transcript kept far longer than the 10-minute TTL
   (`docs/specs/security.md` §5.2). The browser is launched without a shell, and the launch result
   is checked rather than assumed; if it cannot be determined, the URL is printed, because being
   unable to finish setup is worse than a nonce in a log. `PULSE_NO_BROWSER=1` skips the launch and
   prints the URL (headless machines, and the test suite). Wait for the Manifest flow to complete by
   polling `/admin/sources/github/status`. On completion, print "connected" along with the
   next step (installing the App on repositories → `pulse listen`)
5. If the App is created under a different account than the one given, the Worker rejects the
   callback and the browser shows which owner it expected. The flow can be retried within the
   session TTL by re-running `pulse connect github --owner <correct login>`
6. When `--recreate` completes, the old App remains on GitHub, so tell the user to delete it
   manually

#### Sentry (registering the webhook secret)

```console
pulse connect sentry
```

1. Guide the user through creating an internal integration on Sentry's side (including the
   webhook URL), and prompt for the client secret
2. Register the secret via `PUT /admin/sources/sentry/secret` (idempotent; re-running
   replaces it)

## 3. Event lifecycle operations

### 3.1 pulse listen

A line-oriented event stream for use by long-running processes or an agent's monitor
feature.

```console
pulse listen --inbox orca-reviews --format jsonl
```

`listen` contract:

- Waits for events to arrive, handling reconnection and backoff internally
- Retries a transient API failure and reports it on stderr, but **exits non-zero on an error
  polling cannot fix** — an unknown inbox (404), a rejected credential (401), or a malformed
  request (400). These used to be discarded along with the response, so `pulse listen --inbox
  <typo>` printed nothing and stayed alive: exactly the "quiet inbox" reading the 404 exists to
  rule out
- stdout outputs only **one line of JSONL per event**
- Diagnostic logs go to stderr
- Flushes each line immediately
- Never writes heartbeats or connection logs to stdout
- Notifications never include the raw payload
- Does not start a lease at notification time
- Duplicate output of the same event is suppressed using an in-process set of seen IDs
  (re-notification on process restart is acceptable). The set is bounded (LRU); re-output
  caused by eviction is acceptable

The output is the `pulse.event.available` notification event (`docs/specs/events.md` §3).

### 3.2 pulse claim / ack / retry

When an agent decides to act on a notification, it explicitly claims the event to acquire a
lease.

```console
pulse claim evt_123 --json
pulse ack evt_123 --lease lease_456
pulse retry evt_123 --lease lease_456 --delay 5m
```

- `claim`: leases the event and returns the envelope and lease info. If another process has
  already leased it, returns an error, and the agent discards that event.
- `ack`: reports successful processing. Accepted only if `event_id + lease_id` matches the
  current lease.
- `retry`: reports a retryable failure. Use `--delay` to specify the backoff.

### 3.3 pulse event show

Inspects one event's envelope metadata without leasing it.

```console
pulse event show evt_123
```

The event is looked up by ID (`GET /events/{id}`), so any event still in the inbox is reachable
regardless of its status or how many events precede it.

The raw payload is not part of this operation — the read path it uses returns metadata only
(`security.md` §2). Take the payload with `pulse claim` / `pulse next`, which is where a consumer
accepts responsibility for the event.

---

## 4. Inbox operations

Inbox definitions live in the deployed Worker (`architecture.md` §3.1). The commands in this
section that read or write them — `pulse inbox list`, `create`, `update`, `delete`, `show`, `diff`
and `apply`, and `pulse schedule list` and `trigger` — call the admin API (`api.md` §4) with
`Authorization: Bearer <admin_token>`:

- A profile without `admin_token` exits 1 (2 for `pulse inbox diff`, §4.5) and tells the user to
  run `pulse setup`, before any request
- A Worker deployed before the inbox definition endpoints answers them with 401, as it answers an
  invalid admin token (`api.md` §4). Only when one of them answers 401 does the CLI read
  `GET /admin/status`: a 401 there, or a response with `inbox_definitions: true`, means the
  profile's admin token is not the deployed one; a response without `inbox_definitions` means the
  Worker is outdated, and the command tells the user to run `pulse deploy` with this version of
  the CLI first. Any other outcome of `GET /admin/status` — another status, a body that does not
  parse, a network failure — says nothing about the token, so it is reported as that failure, with
  its status, rather than as an invalid token. A request that succeeds costs no extra request
- A message from the Worker (a 400 names the field and the constraint) is printed as it is; the
  CLI branches only on the HTTP status
- The CLI ignores fields it does not know at the top level of a response, so a Worker that adds one
  does not break an older CLI. Inside a definition it does not: `update` writes back what it read,
  and must not drop a field it cannot represent, so such a response is an error that names both
  remedies (update the CLI, or `pulse deploy` when the Worker is the older one)

**Displaying a definition.** Wherever the CLI shows an inbox definition, or compares two, it
writes it in one normalized JSON form, the form of a definition file: the keys in the order
`inbox`, `subscribe`, `retention_seconds`, `schedules` (and `cron`, `timezone`, `data` inside a
schedule), a key the definition omits left out; schedule names, and the keys of every object
inside `data`, in ascending order; arrays in their order; a two-space indent and a final newline.
Sorting keeps a difference in key order alone, which the definitions' equality ignores
(`api.md` §4), from showing up as a changed line.

```json
{
  "inbox": "ci-watch",
  "subscribe": [
    {
      "source": "github",
      "event_types": [
        "push.*"
      ]
    }
  ],
  "retention_seconds": 259200
}
```

A comparison is a unified diff of two such displays, line by line, with three lines of context.
Several inboxes are compared one at a time in ascending name order, an inbox whose definitions are
equal is left out, and an inbox present on one side only is shown whole as added or removed,
against `/dev/null`.

`pulse inbox --help` (or `-h` anywhere after `inbox`) prints the usage, which lists every
subcommand, to stderr and exits 0; a missing or unknown subcommand prints it and exits 1. Neither
needs a profile.

### 4.1 Reference

```console
pulse inbox list
pulse inbox peek --max 10
```

- `list`: for **every inbox** in the deployed inbox definitions (`GET /admin/inboxes`), in
  ascending name order, shows the subscribe rules, the effective `retention_seconds`, the names of
  its schedules (`schedules`, in ascending order, an empty array when it has none;
  `pulse schedule list` shows their times, §4.4) and counts (pending / leased / dead letter,
  counted through the consumer API's peek) as one line of JSONL per inbox:

  ```json
  {"inbox":"ci-watch","counts":{"pending":2,"leased":1,"dead_lettered":0,"completed":0},"total":3,"subscribe":[{"source":"github","event_types":["push.*"]}],"retention_seconds":259200,"schedules":[]}
  ```
- `peek`: looks at events without leasing them.

### 4.2 Management (create / update / delete)

An inbox's substance is its definition in the deployed Worker (`docs/specs/architecture.md`
§3.1); the management commands are helpers that **write one inbox's definition through the admin
API** (`api.md` §4), touching no other inbox. Nothing is edited locally and nothing is deployed.

```console
pulse inbox create ci-watch --subscribe github:push.*
pulse inbox update ci-watch --subscribe github:push.* --subscribe github:workflow_run.*
pulse inbox delete ci-watch
```

- `--subscribe <source>:<pattern>` can be repeated. The pattern follows the routing
  configuration's pattern syntax (exact match / prefix wildcard / `*`)
- The rules are checked locally before any request, so a malformed `--subscribe` exits 1 without
  one
- `create` requires `--subscribe` (an implicitly all-subscribing inbox is prone to
  accidental fan-out duplication). It writes `{ "subscribe": [...] }` with `PUT` and
  `expected_revision: null`, so an existing name is refused with 409; that exits 1 telling the
  user to use `update`
- `update` reads the inbox's definition and revision (`GET /admin/inboxes/{inbox}`), **replaces**
  the subscribe rules, keeps the inbox's other settings (`retention_seconds`, `schedules`), and
  writes the result back naming the revision it read. A nonexistent name (404) exits 1 telling the
  user to use `create`; a 409 means another write landed between the read and this one, and exits
  1 telling the user to re-run. A definition already equal to the result is not written
- Settings other than the subscribe rules are written with a definition file
  (`pulse inbox apply`, §4.5)
- `delete` deletes the definition (`DELETE /admin/inboxes/{inbox}`; a nonexistent name exits 1).
  It does not delete events already stored server-side. Tells the user that inflow stops and
  remaining events will naturally expire via retention, under the default now that the inbox is
  undeclared (there is no immediate server-side purge)
- On success each command writes a line to stderr and nothing to stdout

**Cron Trigger.** Each write answers with the instance's schedule count before and after it. When
exactly one of the two is 0 — the instance gained its first schedule or lost its last — the command
converges the Worker's Cron Trigger as `pulse deploy` does (§2.2), with the Cloudflare credential
§1.1 describes and no prompt, and prints the same notes (a new trigger may take up to 15 minutes to
start firing). A write that leaves the count on the same side of 0 makes no Cloudflare request and
needs no credential. When no credential is available, or Cloudflare fails, the definition stays
written, and the command exits 1 saying so and telling the user to run `pulse deploy`, which
converges the trigger: a schedule added without its trigger would silently never fire, so this is
an error rather than a warning, in the direction that removes the trigger too.

### 4.3 Selecting an inbox (--inbox)

Every command that uses the consumer API can select its target inbox via the `--inbox
<name>` global option (defaults to the config's `inbox`, itself defaulting to `default`). It
is passed to the API as the `inbox` query parameter.

A name the deployed inbox definitions do not declare is rejected with 404 (`api.md` §3), which
surfaces as a command error rather than an empty result. The registry is the deployed
definitions, not anything in the local profile. That is the intended reading: without the check the
name would silently address an inbox that nothing writes to.

### 4.4 Schedules (pulse schedule)

Schedules are declared under `schedules` in an inbox's definition (`architecture.md` §3.2), which
lives in the deployed Worker; they are written with the rest of the definition by
`pulse inbox apply` (§4.5), and `pulse inbox update` keeps them. `pulse schedule` reads and fires
them.

```console
pulse schedule list
pulse schedule trigger routine weekly_report
```

The global `--inbox` option (§4.3) does not apply to `pulse schedule`.

`pulse schedule --help` (or `-h` anywhere after `schedule`) prints the usage to stderr and exits 0;
a missing or unknown subcommand prints it and exits 1. The usage says that a schedule's `data` is
stored in plain text with the definition, is returned by the admin API, and belongs in a definition
file meant to be committed, so it must never hold a secret (`security.md` §2.1).

#### pulse schedule list

Lists the schedules the **deployed** inbox definitions declare, read with `GET /admin/inboxes`
(§4): what the Worker fires, not anything in the local profile. One line of JSONL per schedule,
inboxes in ascending name order and each inbox's schedules in ascending name order:

```json
{"inbox":"routine","schedule":"weekly_report","cron":"0 0 * * 1","timezone":"UTC","local_time_zone":"Asia/Tokyo","next_runs":[{"utc":"2026-12-28T00:00:00Z","local":"2026-12-28T09:00:00+09:00","local_weekday":"Mon"},{"utc":"2027-01-04T00:00:00Z","local":"2027-01-04T09:00:00+09:00","local_weekday":"Mon"},{"utc":"2027-01-11T00:00:00Z","local":"2027-01-11T09:00:00+09:00","local_weekday":"Mon"}]}
```

- `next_runs` holds the next three scheduled times after now, evaluated in UTC by the same code the
  Worker fires with. `cron` is never evaluated in the local zone
- Each time is shown in UTC (`utc`, formatted as `scheduled_at` is, `events.md` §8) and in this
  machine's time zone: `local` is ISO 8601 with the offset in effect at that instant, and
  `local_weekday` is `Sun` to `Sat`. The local fields exist to catch conversion mistakes: Tuesday
  08:00 in Asia/Tokyo is `0 23 * * 1`, and a `cron` written as `0 8 * * 2` instead shows a `local`
  time of 17:00. In a zone with daylight saving time, `local` shifts by an hour across a change
  while `utc` does not (`architecture.md` §3.2)
- `local_time_zone` names that zone: the one Node resolves for the process (`TZ`, else the
  operating system's setting), or `Etc/Unknown` when it resolves none, as for an unknown `TZ`;
  local times are then shown in UTC
- `data` is not shown; `pulse inbox show <inbox>` shows the whole definition
- With no schedule declared in any deployed inbox, nothing is written to stdout, a note goes to
  stderr, and the exit code is 0
- `PULSE_SCHEDULE_NOW` replaces the current time, for the test suite. It must be an ISO 8601 time
  with `Z` or an explicit offset (`2026-12-21T00:00:00Z`); any other value is an error, including
  one without an offset, which would otherwise be read in the local zone and move with `TZ`

#### pulse schedule trigger

Fires a schedule now, so a consumer can be tested without waiting for the next scheduled time. It
calls `POST /admin/inboxes/{inbox}/schedules/{name}/trigger` (`api.md` §4) with
`Authorization: Bearer <admin_token>`, so it fires what the deployed definitions declare. The
event is marked `trigger: "manual"` and does not affect the cron firings
(`architecture.md` §3.2).

- Both arguments are required and are checked before any request: the inbox name against the
  routing configuration's inbox name rule, the schedule name against `[a-z0-9_]{1,64}`. A missing,
  extra or malformed argument, or an unknown option, exits 1
- A profile without `admin_token` exits 1 and tells the user to run `pulse setup` (§4)
- On success, writes the response (`inbox`, `schedule`, `event_id`, `scheduled_at`; `api.md` §4)
  as one line of JSON to stdout. The event can be inspected with
  `pulse event show <event_id> --inbox <inbox>`
- 404 means the deployed definitions do not declare that schedule on that inbox. It exits 1 saying
  so, and that `pulse inbox show <inbox>` shows the deployed definition
- A Worker deployed before the inbox definitions answers this endpoint with 401, not 404: the
  admin router does not match the path, which falls through to the consumer API. The 401 is
  checked against `GET /admin/status` as for every command in §4, so an outdated Worker is
  reported with `pulse deploy` as the fix and an invalid admin token as such
- Any other failure (401, 5xx, a response that does not match the API's shape, a network failure)
  exits 1 with the status where there is one. A response body quoted in the message is cut to its
  first 200 characters, as a 5xx from the Cloudflare edge is a full HTML page

### 4.5 Definition files (show / diff / apply)

A consumer that owns an inbox keeps that inbox's definition in its own repository, as a file next
to its code, and applies it to the instance. The deployed definition is still the one in effect
(`architecture.md` §3.1); the file is how it is written. The file holds no secret, so it can be
committed, and applying it touches no other inbox.

```console
pulse inbox show orca-router > pulse/orca-router.json   # the deployed definition, as a file
pulse inbox diff -f pulse/orca-router.json              # what applying the file would change
pulse inbox apply -f pulse/orca-router.json             # apply it
```

#### The definition file

One inbox per file, in plain JSON (no comments):

```json
{
  "inbox": "orca-router",
  "subscribe": [{ "source": "github", "event_types": ["pull_request.*"] }],
  "retention_seconds": 86400
}
```

- `inbox` is required and names the inbox, under the inbox name rule. The name is taken from it,
  never from the file's name, so renaming the file cannot point it at another inbox
- The other keys are the inbox's definition (`architecture.md` §3.1, §3.2): `subscribe`,
  `retention_seconds` and `schedules`, under the same rules as the Worker's. Any other key, at the
  top level or inside a subscribe rule, is rejected (a schedule rejects one already): a misspelled
  key is an error, not a setting that silently does nothing
- The file is the whole definition. A key it leaves out is not kept from the deployed definition:
  no `retention_seconds` means the default (24 hours), no `schedules` means none, and no
  `subscribe` means `[]`
- A file that cannot be read, is not JSON, or does not match is an error naming the file and, for
  each violation, the field and the constraint. It is checked before any request. The limit of 50
  schedules across the instance is the Worker's to check when the file is applied (`api.md` §4)
- A schedule's `data` is part of the file and is returned by the admin API, so it never holds a
  secret (`security.md` §2.1)

The display (§4, "Displaying a definition") is a valid file. `pulse inbox show <inbox> > <file>`
writes a file that `pulse inbox apply -f <file>` applies with no change, which is how an inbox
declared earlier — with `pulse inbox create`, or migrated from a profile's `routing` — moves into a
consumer's repository.

The global `--inbox` option (§4.3) does not apply to these commands: the inbox is the argument of
`show`, and the file's `inbox` for `diff` and `apply`.

#### pulse inbox show

```console
pulse inbox show <inbox>
```

- Reads the inbox's deployed definition (`GET /admin/inboxes/{inbox}`) and writes it to stdout as
  the display (§4), which is a definition file
- An inbox the deployed definitions do not declare (404) exits 1 saying so, with nothing on stdout
- The inbox name is required and is checked against the inbox name rule before any request; a
  missing, extra or malformed argument, or an unknown option, exits 1

#### pulse inbox diff

```console
pulse inbox diff -f <file>
```

`-f` is short for `--file`; the two are the same option, here and in `apply`.

Compares a definition file with the deployed definition of the inbox it names, so that a
consumer's startup script or CI can check that the deployed inbox is what its repository says:

- Reads the file, then the inbox's deployed definition (`GET /admin/inboxes/{inbox}`), and writes a
  unified diff of the two displays (§4) to stdout, the deployed definition labeled
  `deployed/<inbox>` and the file `file/<inbox>`. An inbox the deployed definitions do not declare
  is compared against `/dev/null`: every line of the file is added
- "No difference" is the Worker's equality for a write (`api.md` §4): what `diff` calls equal,
  `apply` does not write. An omitted `retention_seconds` and an explicit default differ
- Nothing is written to the Worker
- The exit code follows `diff(1)`: **0** when there is no difference (stdout is empty), **1** when
  there is one (an undeclared inbox included), and **2** for every error: a missing `-f`, an
  unknown option, a file that cannot be read or does not match, a profile that cannot be loaded or
  has no `admin_token`, an outdated Worker, a rejected admin token, a network failure, a response
  the CLI cannot read, and anything unexpected. Every other command exits 1 on an error; `diff`
  cannot, since 1 must only ever mean "differs". It is its own exception boundary for that reason,
  and an invalid global option (`--profile`, `--inbox`) given with it exits 2 as well

#### pulse inbox apply

```console
pulse inbox apply -f <file>
```

Makes the file's definition the inbox's deployed definition, touching no other inbox:

1. Reads and checks the file. A missing `-f`, an unknown option or an invalid file exits 1, before
   any request
2. Reads the inbox's deployed definition and revision (`GET /admin/inboxes/{inbox}`); 404 means
   the inbox is not declared yet
3. Writes the diff, as `diff` shows it, to stderr, or a note that the deployed definition is
   already the file's
4. Only when they differ, writes the file's definition with `PUT /admin/inboxes/{inbox}`, naming
   the revision read in step 2 as `expected_revision` (`null` for an undeclared inbox). A 409 means
   another write landed between the read and this one: nothing is written, and the command exits 1
   telling the user to re-run it. A 400 — such as more than 50 schedules across the instance —
   exits 1 with the Worker's message
5. Converges the Cron Trigger when the write crossed 0 schedules, as §4.2 describes: with the
   Cloudflare credential §1.1 describes and no prompt, and with the same notes. When it cannot, the
   definition stays applied and the command exits 1 saying so and naming `pulse deploy`. Re-running
   `apply` with the same file does not repair this: the deployed definition is already the file's,
   so it reports no change, writes nothing and exits 0 without converging the trigger.
   `pulse deploy` converges it
6. Writes the result to stdout as one line of JSON:

   ```json
   {"inbox":"orca-router","revision":13,"changed":true}
   ```

   `revision` is the inbox's revision after the command (the one read in step 2 when nothing was
   written) and `changed` whether this command wrote it. stdout carries this line only when the
   command exits 0

- There is no confirmation prompt, so a consumer's startup script can run `apply`; `diff` is the
  check to run first
- When nothing differs, nothing is written and no revision changes
- The file replaces the whole definition: a `retention_seconds` or `schedules` deployed but absent
  from the file is removed
- When two repositories apply the same inbox name, the later apply wins: inboxes have no owner.
  The compare-and-swap only keeps a write made between this command's read and its own from being
  overwritten unseen
- `apply` never deletes an inbox; `pulse inbox delete` does (§4.2)
- A profile without `admin_token`, an outdated Worker, a rejected admin token or a network failure
  exits 1 as for every command in §4

---

## 5. pulse run

Integrates lease, command execution, and ack for non-interactive consumers.

```console
pulse run --max 10 -- orca review
```

- `--max <n>` — process at most n events, then exit (1–1000, default 1)
- `--timeout <seconds>` — per-event timeout for the child process (1–3540, default 60)

Both options require positive decimal integers. Missing or invalid values exit 1 before any API request.

Every claim-next requests a lease of `--timeout` + 60 seconds (`lease_duration_seconds`), so the
lease outlasts the child by the time needed to stop it and send the report. The upper bound
3540 is the API's lease cap (3600) minus that margin (`api.md` §3, claim-next). With the default
timeout the lease is 120 seconds, shorter than the server default of 300, so a crashed runner's
event is recovered sooner. A task that needs more than 3540 seconds is out of scope until lease
renewal exists.

The margin assumes the child exits promptly on SIGTERM. The timeout sends a single SIGTERM to the
child process only: there is no escalation to SIGKILL, and processes the child spawned are not
signalled. A child or grandchild that keeps running past the lease can see its event delivered
again while it still runs, and the late report then fails with a lease conflict (exit 1).

1. Request one event with `claim-next` (`max: 1`, `lease_duration_seconds`: `--timeout` + 60).
   Stop successfully on an empty queue. Reject malformed or multiple grants with exit 1 before
   spawning or reporting.
2. Pass the documented leased event fields as JSON on stdin, preserving the opaque payload
   and discarding unknown top-level fields. Leases are not extended during execution; the lease
   length is fixed at claim time as described above.
3. Await child termination. Ack a normal zero exit. Retry on a nonzero exit, signal,
   spawn or stdin error, or timeout (even if the child handles SIGTERM and exits zero).
4. Await the report before claiming again. Every child counts toward `--max`, including
   failures. Stop successfully at the limit. Each claim observes the current queue,
   including new arrivals and retries whose delay has elapsed.

A failed claim-next, ack or retry (including HTTP errors, connection failures and invalid
JSON) stops the run immediately with exit 1. Diagnostics on stderr identify the operation
and, for reports, the event ID. They omit response bodies, payloads and credentials.
An uncertain ack is never followed by a compensating retry. Successful reports may have
empty bodies. A successful retry does not make the run fail.

---

## 6. pulse next (low-level / debugging use)

Waits for and fetches a single event.

```console
pulse next --wait 60s --json
pulse ack <event-id> --lease <lease-id>
pulse retry <event-id> --lease <lease-id>
```

`--wait` accepts a duration (default `30s`). The command polls `claimNext` until an event is
leased or the deadline passes; it does not use the server-side long poll. If another process
leases the event first, waiting continues for the remaining time.

---

## 7. Claude Code Monitor integration

Subscribing to `pulse listen --format jsonl` via Claude Code's Monitor tool is the first
integration target. A plugin can declare a monitor and auto-start the subscription when the
plugin is enabled.

```json
[
  {
    "name": "pulse-events",
    "command": "pulse listen --inbox orca-reviews --format jsonl",
    "description": "Receive GitHub events from Pulse"
  }
]
```

Responsibilities of the Claude Code plugin / skill:

- Start `pulse listen` via Monitor
- Interpret `pulse.event.available` as a notification, not a command
- Claim only the events it decides to process
- ack on success, retry on retryable failure
- Never treat raw / untrusted payloads as commands
- Because events may be stale, check the current state of the target (e.g., whether the PR
  is already closed) before processing

The plugin monitor is limited to interactive CLI sessions, so it is not the sole consumer
interface for the Inbox. The JSONL contract must not depend on any specific agent's event
format.

---

## 8. Startup and offline recovery

No special mode is provided for offline recovery. Catching up on accumulated events is
simply the normal pull-based behavior. `listen` automatically reconnects after a sleep/wake
cycle, as long as the process is alive.

The trigger for starting from a state where no consumer process is running (manual start, a
launchd job at login, a persistent daemon, etc.) is outside Pulse's responsibility.
Representative setups will be documented as recipes.

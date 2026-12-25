# cli

Scope: the pulse CLI commands. Layer: cli (run against a mock API server).

## pulse setup

The Cloudflare API and GitHub are mocked.

- On first run with neither `--name` nor a profile, prints an error to stderr and exits non-zero
- On first run, generates the consumer credential / admin token / encryption key and includes
  them in the Worker version upload as `secret_text` bindings (`ADMIN_TOKEN`, etc.)
- The code and the secrets are included in a single version upload (secrets are not sent in a
  separate step)
- The version upload includes a `DEPLOY_ID` unique to this deploy as a plain text binding
- Creates the profile directory (`~/.config/pulse/profiles/<name>/`) and writes config.json with
  worker_name / endpoint / credential / encryption_key / admin_token /
  cloudflare_account_id at mode 0600
- On first-time setup, sets the default profile in the current file
- **On re-run, reuses the profile's existing secrets** (does not regenerate them)
- When `--name` is omitted, resolves the profile via the profile selection rule
  (--profile / PULSE_PROFILE / current)
- After deploying, waits until `GET /admin/status` returns the `DEPLOY_ID` just injected
  (confirming the new version has propagated)
- If `GET /admin/sources/github/status` returns `app_created: true`, skips the
  Manifest flow, prints "already configured", and exits successfully
- If `app_created: false`, tells the user to run `pulse connect github` and exits successfully
  (does not open a browser or issue a session)
- If the Cloudflare API fails, exits non-zero with an error on stderr, and does not leave the
  config file in a half-written state
- When the deployed definitions declare a schedule (here initialized from the profile's
  `routing`), registers the Cron Trigger after the deploy, as `pulse deploy` does
- When reading or updating the Cron Triggers fails, exits non-zero with Cloudflare's error message
  and a note that re-running the deploy converges, and the profile is already saved with the
  secrets that were deployed, and already migrated (no `routing`)
- A profile with `routing` injects it as `ROUTING_CONFIG`; after propagation is confirmed, setup
  reads `GET /admin/inboxes` with `Authorization: Bearer <admin_token>` and no token in the URL,
  before the Cron Triggers and the github status, then removes `routing` from the profile, keeping
  the secrets, and says the definitions live in the Worker (`pulse inbox show`)
- A first setup injects no `ROUTING_CONFIG` and reads the definitions with the admin token it
  generated
- When the profile's `routing` differs from the deployed definitions, warns with the unified diff
  (`--- /dev/null` / `+++ profile/<inbox>` for an inbox only the profile has) and still removes
  `routing`
- When `GET /admin/inboxes` fails, exits 1 saying the profile was not changed and naming
  `pulse setup`; the profile keeps `routing` and holds the deployed secrets, and no Cron Trigger
  is read or written
- A propagation timeout exits 1 telling the user to re-run `pulse setup`, without reading the
  definitions, and the profile keeps `routing`

### encryption key safety (`security.md` §6.1)

- **A profile with `credential` / `admin_token` but no `encryption_key` is a hard error**: setup
  exits non-zero before deploying anything, and the message names both the recovery path and
  `--force-new-encryption-key`. No Worker upload is attempted and config.json is not rewritten
- `--force-new-encryption-key` on that same profile proceeds, generates a key, and deploys
- A profile missing only `admin_token` (with `encryption_key` present) still proceeds and generates
  it — the stored ciphertext is unaffected, so that case is a warning, not an error
- **An existing config.json that does not load is a hard error, not a first run**: invalid JSON, a
  missing required field (`credential`), and an `endpoint` the schema rejects each stop setup
  before any deploy, and the file is left untouched. Treating it as a first run would regenerate
  the encryption key over a live instance
- A first run (no config.json at all) is unaffected: there is nothing encrypted yet
- When `GET /admin/sources/github/status` reports `secret_decryptable: false`, setup exits non-zero
  and does **not** print "already configured", even though `app_created` is true
- When it reports `secret_decryptable: true`, the existing "already configured" path is unchanged

## pulse deploy

The Cloudflare API is mocked.

- Redeploys the Worker using the profile's worker_name and stored secrets
  (credential / admin_token / encryption_key) (does not regenerate the secrets)
- If the profile is missing or secrets are missing, tells the user to run `pulse setup` and
  exits with an error
- Does not touch the GitHub App or Manifest flow (does not open a browser)
- Injects a new `DEPLOY_ID` and waits until `GET /admin/status` returns it,
  confirming propagation
- Includes the profile's `routing`, while it has one, as the `ROUTING_CONFIG` plain text binding
  in the version upload, and omits the binding for a profile without it; the deploy after a
  migration carries no `ROUTING_CONFIG`
- If `routing` is malformed, exits with an error before deploying
- A propagation timeout exits 1 telling the user to re-run `pulse deploy`, with no
  `/admin/inboxes` request, no Cron Trigger write, and the profile's `routing` kept
- After propagation, reads `GET /admin/inboxes` with `Authorization: Bearer <admin_token>` and no
  token in the URL, after the `/admin/status` that confirmed it and before the Cron Triggers
- Removes `routing` from the profile once that read succeeded, leaving every other field as it
  was, and says the definitions live in the Worker (`pulse inbox show`); no warning when the
  deployed definitions match it
- A field another command wrote to the profile while the deploy ran (`github_owner` from
  `pulse connect`) is kept when `routing` is removed
- When they differ, warns that the deployed definitions are in effect and the profile's routing
  is not used, with a unified diff per differing inbox in ascending name order (an inbox only in
  the profile against `/dev/null`), and still removes `routing`
- When `GET /admin/inboxes` fails, exits 1 saying the profile was not changed: `routing` is kept
  and no Cron Trigger is written
- Counts schedules in the deployed definitions, not the profile: a profile without `routing` over
  a Worker whose definitions declare a schedule registers the trigger
- With a schedule declared and no Cron Trigger, registers exactly `* * * * *` after the script
  upload, and says the trigger may take up to 15 minutes to start firing
- With a schedule declared and the trigger already registered, writes nothing and does not repeat
  the note
- With no schedule declared and the trigger registered, removes it (writes `[]`) and says so
- With no schedule and no trigger, writes nothing
- When reading or updating the Cron Triggers fails, exits non-zero after the script upload, with
  Cloudflare's error message and a note that re-running the deploy converges; the profile has
  already been migrated
- An invalid schedule (an invalid cron, a timezone other than `"UTC"`) exits with an error before
  any Cloudflare API call

## pulse connect

The Worker (`/admin/*`) is mocked.

- Calls to the admin API authenticate with an `Authorization: Bearer <admin_token>` header
  (does not include the token in the URL)
- github: when not connected, issues a session via `POST /admin/sessions`,
  opens (or prints) the `/connect/github?session=...` URL in a browser,
  polls `/admin/sources/github/status`, and prints "connected" once complete
- github: when already connected, prints "already connected" and exits 0 (idempotent)
- github: with `--recreate`, proceeds even when already connected, detects completion via
  the change in `created_at`, and tells the user to manually delete the old App
- github: sends the expected App owner in the `POST /admin/sessions` body (`security.md` §5.1)
- github: prints the session-bearing connect URL when the browser could not be launched; when the
  launch succeeds, stderr says the browser was opened and **does not contain the URL or the session
  value** (`security.md` §5.2). The launch is swapped out via `PULSE_BROWSER_BIN` (a binary that
  exits 0 or non-zero); `PULSE_NO_BROWSER=1` skips the launch entirely and prints the URL
- github: `--owner` takes precedence over `github_owner` in the config and is saved to the profile
- github: with `github_owner` already in the config and no `--owner`, uses the saved value and
  does not prompt
- github: a malformed `--owner` exits non-zero before any request is sent
- github: looks the owner up via `GET {PULSE_GITHUB_API}/users/<login>` and sends the resulting
  `owner_type` (`user` / `organization`) in the `POST /admin/sessions` body (`api.md` §4)
- github: `--owner-type organization` sends that type without looking the owner up at all
- github: a `--owner-type` outside `user` / `organization` exits non-zero before any request is sent
- github: a 404 from the lookup exits non-zero naming the login, issues no session, and **does not
  save the login to the profile** — a typo must not become the value a later `--recreate` reuses
- github: a failed lookup (5xx, rate limit, unreachable) exits non-zero naming `--owner-type` as
  the way past it, and issues no session — it does not fall back to `user`
- github: an account type outside `User` / `Organization` (a Bot login, a response missing the
  field) exits non-zero naming `--owner-type`
- github: a 400 from `POST /admin/sessions` tells the user to run `pulse deploy` — a Worker
  deployed before `owner_type` existed rejects the field, and the raw schema error does not say so
- github: with no `--owner`, no saved `github_owner`, and stdin not a TTY, exits non-zero telling
  the user to pass `--owner` (does not hang on a prompt and does not issue a session)
- sentry: prompts for the client secret and registers it via `PUT /admin/sources/sentry/secret`
- If the profile is missing or admin_token is missing, tells the user to run `pulse setup` and
  exits with an error
- An unsupported source (e.g. `pulse connect slack`) exits with an error listing the
  supported sources

## Cloudflare authentication (wrangler token)

Layer: cli (unit. The wrangler config file and the refresh command are swapped out via a
temp HOME / `PULSE_WRANGLER_BIN`).

- If the wrangler config's `oauth_token` is within its expiration, returns it as-is (does not
  run the refresh command)
- If `expiration_time` is absent, returns the token as-is (legacy behavior)
- If `expiration_time` has expired, runs `wrangler whoami`, then re-reads and returns the new
  token from the refreshed config file
- If the refresh fails (wrangler not found / non-zero exit), returns null (treated as not
  logged in)
- If the wrangler config file does not exist, returns null
- The refresh candidates are only already-installed wranglers: no candidate fetches a package
  (`npx` / `pnpm dlx` / `bunx`). The list used to end in `npx --yes wrangler`, which downloads
  an unpinned, unverified version into a process holding Cloudflare credentials
- An explicit `PULSE_WRANGLER_BIN` is the only candidate when set (it is the test seam, and
  overriding it must not silently re-enable a fallback)
- A failed refresh says so and names the fix; otherwise the wrangler option merely disappears
  from the auth menu, which reads as "pulse forgot I am logged in"

## Admin API client

Layer: cli (unit, in-process against a mock Worker). The client behind every command that reads or
writes inbox definitions (`cli.md` §4).

- Sends the admin token as `Authorization: Bearer <admin_token>` and never in the URL
- A success response is parsed into the shared response schema and needs no other request
- An unknown field at the top level of a response is ignored; an unknown field inside a definition
  is an unexpected response
- A `PUT` sends its body as JSON, and inbox names are encoded into the path
- A 401 from an inbox definition endpoint (or the schedule trigger) reads `GET /admin/status`, with
  the same token: a 401 there, or a response with `inbox_definitions: true`, reports an invalid
  admin token, with the status; a response without `inbox_definitions` reports an outdated Worker
  and names `pulse deploy`
- When that `GET /admin/status` answers another status (502), the failure carries that status and
  the start of the body; a body that does not parse is an unexpected response; a dropped connection
  is a network failure naming the endpoint. None of them reports an invalid admin token
- 400, 404 and 409 become `invalid_request`, `not_found` and `conflict`, keeping the Worker's
  message
- Any other status fails with the status and only the first 200 characters of the body
- A success body that is not JSON, or does not match the schema, fails as an unexpected response
- A network failure is returned as a failure naming the endpoint, not thrown
- A profile without `admin_token` gives no client, and the error names `pulse setup --name <worker>`

## Definition display and diff

Layer: cli (unit). The display and the diff of `cli.md` §4 ("Displaying a definition").

- A definition is written with the keys `inbox`, `subscribe`, `retention_seconds`, `schedules` in
  that order, and `cron`, `timezone`, `data` in each schedule, whatever order they arrived in, with
  a two-space indent and a final newline
- Schedule names and the keys of every object inside `data` are in ascending order; arrays keep
  their order
- Integer-like schedule names and `data` keys (`"10"`, `"9"`) are ordered as strings, not first in
  numeric order as `JSON.stringify` would write them
- An empty `subscribe` is written as `[]`; an omitted `retention_seconds` or `schedules` is left
  out, and an empty `schedules` is written as `{}`
- The display parses back to the same definition
- Equal texts give an empty diff; a changed line gives one hunk with three lines of context;
  against an empty text every line is added (or removed), with a `0,0` range
- Changes more than six unchanged lines apart are separate hunks; six or fewer share one
- Two texts of about 20,000 lines that differ in one middle line give the same one-hunk diff,
  quickly: unchanged leading and trailing lines are not compared pairwise
- Comparing sets of definitions diffs each inbox that differs in ascending name order, leaves out
  equal ones, and shows an inbox on one side only against `/dev/null`

## Definition file

Layer: cli (unit, files in a temp directory). The file `pulse inbox diff` / `apply` read (`cli.md`
§4.5).

- A file with `subscribe`, `retention_seconds` and `schedules` reads as that definition, with the
  name taken from `inbox`, whatever the file is called
- A file with only `inbox` reads as `{ "subscribe": [] }`: an omitted `retention_seconds` or
  `schedules` stays omitted
- The display of a definition reads back as the same name and definition
- An unknown key at the top level, or inside a subscribe rule, is rejected naming the key
- A missing or invalid `inbox`, and a violation of the definition's schema (`retention_seconds`
  below the minimum, a reserved source, a schedule's `cron`), are rejected naming the field
- A file that is not JSON, or JSON that is not an object, is rejected naming the file
- A file that does not exist is rejected naming the file

## Cloudflare authentication (non-interactive)

Layer: cli (unit. A temp HOME holds the wrangler config, and `PULSE_WRANGLER_BIN` makes the refresh
fail). The auth of the commands that write inbox definitions (`cli.md` §1.1).

- With the saved method `wrangler` and a saved account, uses wrangler's token
- When that token cannot be refreshed, says so on stderr and falls back to `CLOUDFLARE_API_TOKEN`
  with the saved account
- With the saved method `env`, uses `CLOUDFLARE_API_TOKEN`, and `CLOUDFLARE_ACCOUNT_ID` over the
  saved account
- With no saved method, uses the environment
- With no wrangler login and no token, or a token but no account anywhere, fails naming
  `CLOUDFLARE_API_TOKEN`, without prompting even when stdin is a TTY
- Writes nothing to stdout, including the wrangler refresh's diagnostics

## Cron Trigger after a definition write

Layer: cli (unit, in-process against a mock Cloudflare API). The convergence the commands that
write definitions run with the schedule counts the admin API returns (`cli.md` §4.2).

- When the counts do not cross 0 (0 → 0, 2 → 3, 1 → 1), does nothing: no Cloudflare request, and
  no credential is needed
- 0 → 1 registers the single `* * * * *` trigger with the non-interactive credential; 2 → 0
  removes it
- A crossing with no credential available fails without a request, saying the definition is
  applied and naming `pulse deploy` and `CLOUDFLARE_API_TOKEN`
- A failing Cloudflare call fails with Cloudflare's message and names `pulse deploy`

## Config and profiles

- Reads the config of the profile specified with `--profile <name>`
- When `--profile` is omitted, uses the `PULSE_PROFILE` environment variable
- When that is also absent, uses the default profile in `~/.config/pulse/current`
- When none of these are set, prints a clear error to stderr and exits non-zero
- If a required config field (endpoint / credential) is missing, exits with an error
- A profile name that is not `[a-zA-Z0-9][a-zA-Z0-9_-]*` (or is over 64 characters) is rejected
  wherever it enters — `--profile`, `PULSE_PROFILE`, the `current` file, and `setup --name`.
  `../../evil`, an absolute path, and `..` must not read or write outside
  `~/.config/pulse/profiles/`
- An `endpoint` that is not `https:` is rejected, except for an `http:` loopback host
  (`localhost`, `127.0.0.1`, `[::1]`) — every request carries a credential in a header
- `~/.config/pulse` and each profile directory are created with mode 0700, and an existing
  directory with looser permissions is tightened
- A config write that fails partway through leaves the previous config.json intact (the write
  goes to a temporary file in the same directory and is renamed into place)
- The temporary file is created with mode 0600, so the secrets are never briefly world-readable

## pulse profile

- `pulse profile list` lists all profiles, marking the current one with `*`
- `pulse profile use <name>` switches the current profile
- `use` with a nonexistent profile name exits with an error
- `pulse profile show` displays the current profile's config

## pulse listen

- Outputs one line of JSONL per event to stdout as events become available
- The output line conforms to the `pulse.event.available` schema
- The output line includes the entire `subject` and does not have source-specific
  fields at the top level (the format change in events.md §3)
- The output does not include the payload
- Diagnostic logs (connection, reconnect, errors) are not written to stdout (stderr only)
- The same event is not output twice within the same process
- On a transient API failure, reconnects with backoff and continues output, and reports it on
  stderr rather than discarding it
- A 404 (unknown inbox), 401, or 400 exits non-zero instead of polling on — polling cannot fix
  any of them, and staying alive silently is what made a typo'd inbox look like a quiet one
- An event left unclaimed is output again after the process restarts
- Once the set of already-seen IDs exceeds the limit, the oldest IDs are discarded first
  (re-output of discarded IDs is acceptable). Recorded as `it.skip` in `listen.test.ts`:
  exercising the 10,000-entry cap is too costly for this suite

## pulse claim / ack / retry

- A successful claim outputs the envelope and lease info as JSON, exit 0
- A claim conflict (409) exits non-zero with the error on stderr
- A successful ack / retry exits 0
- A `--lease` mismatch (409) exits non-zero
- `retry --delay 5m` passes the delay to the API

## pulse event show

- Outputs the envelope metadata for the requested event
- Never outputs a payload (`security.md` §2). Asserted against a read path that returns metadata
  only, matching what the worker's `GET /events/:id` actually selects
- Looks the event up by ID via `GET /events/:id` rather than filtering a `peek` window, so an event
  outside the oldest N is still found
- An unknown event ID exits non-zero

## pulse inbox list / peek

- `list` shows each inbox's counts (pending / leased / dead letter)
- `list` shows every inbox in the deployed definitions (`GET /admin/inboxes`, with
  `Authorization: Bearer <admin_token>` and no token in the URL), one inbox per line in ascending
  name order, each with its subscribe rules, counting each through peek
- `list` ignores the profile's `routing`: an inbox only the profile declares is not listed
- `list` includes each inbox's effective `retention_seconds` (the default when the inbox declares
  none)
- `list` includes each inbox's schedule names as `schedules` in ascending order, an empty array for
  an inbox without schedules
- `list` on a profile without `admin_token` exits 1 pointing to `pulse setup`, without a request
- `list` against a Worker that predates inbox definitions (401, then a status without
  `inbox_definitions`) exits 1 telling the user to run `pulse deploy`, and writes nothing to stdout
- `peek` does not change the event's state
- The `--inbox <name>` global option selects the target inbox and passes it to the
  API as the `inbox` query parameter (shared by consumer commands such as listen / peek)

## pulse inbox usage

- `pulse inbox --help` (and `-h` after a subcommand) prints a usage that lists `show`, `diff` and
  `apply`, to stderr, and exits 0, with no profile configured
- `pulse inbox` without a subcommand, or with an unknown one, prints the usage and exits 1

## pulse inbox show

The Worker (`/admin/inboxes`) is mocked.

- Writes the deployed definition to stdout as the display, keys in the display's order whatever
  order the Worker sent them in, after `GET /admin/inboxes/{inbox}` with
  `Authorization: Bearer <admin_token>` and no token in the URL
- An undeclared inbox (404) exits 1 saying it is not declared, with nothing on stdout
- A missing, extra or malformed inbox name exits 1 without a request
- A profile without `admin_token` exits 1 pointing to `pulse setup`, without a request
- Against a Worker that predates inbox definitions, exits 1 telling the user to run `pulse deploy`

## pulse inbox diff

The Worker (`/admin/inboxes`) is mocked; definition files are written to a temp directory.

- A file equal to the deployed definition exits 0 with nothing on stdout, after one
  `GET /admin/inboxes/{inbox}` with `Authorization: Bearer <admin_token>`
- A file that differs only in key order (in the definition and inside `data`) exits 0, given with
  `--file` rather than `-f` (the same option)
- A file that differs exits 1 and writes the unified diff, labeled `deployed/<inbox>` and
  `file/<inbox>`, to stdout
- A file without `retention_seconds`, against a deployed explicit default, exits 1
- A file for an undeclared inbox exits 1 and writes every line as added, against `/dev/null`
- `diff` sends no `PUT` or `DELETE`
- Exits 2, with nothing on stdout, for each error: no `-f`, an unknown option, a missing file, an
  invalid file (both without a request), a profile without `admin_token` (pointing to
  `pulse setup`), no profile configured, a profile that does not parse, an invalid `--profile`, a
  Worker that predates inbox definitions (naming `pulse deploy`), a rejected admin token, an
  unreachable Worker, and a response the CLI cannot read

## pulse inbox apply

The Worker (`/admin/inboxes`) and the Cloudflare API are mocked; definition files are written to a
temp directory.

- For an undeclared inbox, writes the diff against `/dev/null` to stderr, sends
  `PUT /admin/inboxes/{inbox}` with `expected_revision: null` and the file's definition without
  `inbox`, and writes `{ "inbox", "revision", "changed": true }` as the only line on stdout
- For a declared inbox, sends `expected_revision` set to the revision it read, and replaces the
  whole definition: a deployed `retention_seconds` or `schedules` absent from the file is gone
- Writes to that inbox only: the other inboxes' definitions are unchanged
- A file equal to the deployed definition (as `pulse inbox show` writes it) sends no `PUT`, says
  so on stderr, and writes `changed: false` with the current revision
- A 409 on the write exits 1 telling the user to re-run, with nothing on stdout
- A 400 on the write exits 1 with the Worker's message
- An invalid file, or no `-f`, exits 1 without a request
- A profile without `admin_token` exits 1 pointing to `pulse setup`; a Worker that predates inbox
  definitions exits 1 naming `pulse deploy`
- A write that declares the instance's first schedule registers the Cron Trigger with the
  environment's credential and notes the delay; one that removes the last schedule removes it
- A write that leaves the schedule count on the same side of 0 makes no Cloudflare request, even
  without a credential
- A crossing with no Cloudflare credential exits 1 saying the definition is applied and naming
  `pulse deploy`, with nothing on stdout; the definition is written and the trigger is left as it
  was

## pulse inbox create / update / delete

The Worker (`/admin/inboxes`) and the Cloudflare API are mocked.

- `create` sends `PUT /admin/inboxes/{inbox}` with `expected_revision: null` and only the subscribe
  rules, with `Authorization: Bearer <admin_token>` and no token in the URL; it writes nothing to
  stdout, deploys nothing, and makes no Cloudflare request
- `create` without `--subscribe` exits with an error, without a request
- `create` with an existing name (409) exits 1, telling the user to use update
- `update` reads `GET /admin/inboxes/{inbox}`, then writes it back with `expected_revision` set to
  the revision it read and only the subscribe rules replaced: `retention_seconds` and `schedules`
  (with `data`) are kept
- `update` with a nonexistent name (404) exits 1, telling the user to use create, and writes nothing
- `update` whose write gets 409 exits 1 telling the user to re-run
- `delete` sends `DELETE /admin/inboxes/{inbox}` and tells the user that remaining events will be
  cleared by retention
- `delete` with a nonexistent name (404) exits 1
- `--no-deploy` is rejected as an unknown option, before any request
- An invalid `--subscribe` format (no source, invalid pattern) exits with an error without any
  request
- Each command on a profile without `admin_token` exits 1 pointing to `pulse setup`, without a
  request
- Against a Worker that predates inbox definitions (401, then a status without
  `inbox_definitions`), exits 1 telling the user to run `pulse deploy`
- Deleting the inbox that holds the instance's last schedule removes the Cron Trigger (writes `[]`)
  with the environment's credential, and says so
- A write that leaves the schedule count above 0 makes no Cloudflare request, even without a
  credential
- A crossing with no Cloudflare credential exits 1 saying the definition is applied and naming
  `pulse deploy`; the definition is written and the trigger is left as it was, and stdout is empty
- With the saved method `wrangler`, uses wrangler's token without a prompt and writes nothing to
  stdout

## pulse schedule list

- Lists every schedule the deployed definitions declare, read with `GET /admin/inboxes`
  (`Authorization: Bearer <admin_token>`, no token in the URL), one line of JSONL per schedule,
  inboxes in ascending name order and each inbox's schedules in ascending name order, with
  `inbox`, `schedule`, `cron`, `timezone`, `local_time_zone` and the next three times; an inbox
  without schedules contributes nothing
- Evaluates `cron` in UTC and shows each time in UTC and in the process's zone, with its weekday:
  under `TZ=Asia/Tokyo`, `0 23 * * 1` gives Monday 23:00 UTC and Tuesday 08:00 +09:00
- The next times are strictly after now (`PULSE_SCHEDULE_NOW`): at Monday 00:00 UTC, `0 0 * * 1`
  starts with the following Monday
- Local times use the offset in effect at each instant: under `TZ=America/New_York`, a daily
  12:00 UTC schedule shows 07:00 -05:00 before the March daylight saving change and 08:00 -04:00
  after it, with `utc` unchanged
- Under an unknown `TZ`, `local_time_zone` is still a string and local times are shown in UTC
  (`local` ends in `+00:00`)
- Makes no other request, and does not show `data`
- Ignores the profile's `routing`: a schedule only the profile declares is not listed
- With no deployed inbox declaring a schedule, writes nothing to stdout, notes it on stderr, and
  exits 0
- A profile without `admin_token` exits 1 pointing to `pulse setup`, without a request
- Against a Worker that predates inbox definitions, exits 1 telling the user to run `pulse deploy`
- A `PULSE_SCHEDULE_NOW` that does not parse, or has no `Z` or offset, exits non-zero
- An extra argument exits non-zero, before any request
- `pulse schedule --help` and `pulse schedule list --help` print the usage to stderr and exit 0,
  without a profile; the usage says `list` reads the deployed inbox definitions, and that `data` is
  returned by the admin API and must not hold a secret (it no longer mentions the Cloudflare
  dashboard)
- `pulse schedule` with no subcommand, or an unknown one, prints the usage and exits non-zero
- `pulse --help` lists the `schedule` command

## pulse schedule trigger

The Worker (`/admin/*`) is mocked.

- Sends `POST /admin/inboxes/{inbox}/schedules/{name}/trigger` with
  `Authorization: Bearer <admin_token>` and no token in the URL, and writes the 201 response as
  one line of JSON to stdout
- A 404 exits 1 saying the deployed definitions do not declare the schedule and pointing to
  `pulse inbox show <inbox>`; the message does not mention the profile
- A 401 reads `GET /admin/status`; when that is 401 too, exits 1 with the status
- A 401 from a Worker that predates inbox definitions (a status without `inbox_definitions`) exits 1
  telling the user to run `pulse deploy`
- A 5xx with a long body (an HTML page) exits non-zero with the status and quotes only the first
  200 characters of the body
- A success response that does not match the API's shape exits non-zero and writes nothing to
  stdout
- A success response that is not JSON exits non-zero and writes nothing to stdout
- A network failure (nothing listens at the endpoint) exits non-zero with a message on stderr and
  writes nothing to stdout
- A missing or extra argument, an invalid inbox name, an invalid schedule name and an unknown
  option each exit non-zero before any request
- A profile without `admin_token` exits non-zero pointing to `pulse setup`, without a request
- The usage lists `trigger <inbox> <name>`

## pulse run

- Missing, malformed or out-of-range max or timeout values exit 1 locally and identify the option
- Max 1000 with timeout 3540 is accepted on an empty queue

- Claims an event and passes the envelope JSON to the child process's stdin
- Acks if the child process exits 0
- Retries if the child process exits non-zero
- Kills and retries if the child process times out
- A timeout above 3540 exits 1 before any request
- Each claim-next body carries `lease_duration_seconds` equal to the timeout plus 60 (120 by default)
- Claims one event at a time, waiting for each report, and stops after N children or the first empty response
- HTTP errors, disconnects and invalid JSON on claim-next, ack or retry exit 1 without another request or child, including no retry after a failed ack
- Diagnostics name the failed operation and report event ID without response bodies, payloads or credentials
- Empty 204 responses to ack and retry succeed
- A successful retry counts toward N and allows the next child to run
- Malformed subject JSON or a decoded subject with an invalid shape exits 1 without spawning or reporting
- Invalid or multiple grants and missing lease IDs exit 1 without spawning or reporting
- Unknown top-level fields are discarded while opaque payloads reach stdin intact
- A synchronous spawn failure (empty executable name) causes exactly one retry and no ack
- A closed stdin during a large write, missing executable or timeout handled with exit 0 each cause exactly one retry
- If there are no pending events, does nothing and exits 0

## pulse next

- With `--wait 60s`, leases the event and outputs JSON if one arrives within the period
- If no event arrives within the period, outputs nothing and exits with a distinguishable
  exit code

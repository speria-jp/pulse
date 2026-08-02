# Security

The specification for Pulse's trust boundary and authentication.

---

## 1. What Pulse guarantees, and what it does not

Pulse guarantees properties of the **delivery path**:

- the delivery genuinely came from the source (signature verification, §3)
- it is persisted on arrival and survives the consumer being offline
- a replayed delivery collapses into the original event instead of being enqueued twice
- an event is handed to one consumer at a time, under an explicit lease

Pulse guarantees **nothing about the trustworthiness of event content**, and does not try to.

A signature proves who *sent* a delivery, not who *wrote* what is inside it. GitHub faithfully
forwards a pull request body; it does not vouch for it. Titles, bodies, comments, commit messages,
branch names, and — for Sentry — exception messages are written by whoever could open an issue,
leave a comment, push a branch, or trigger an error. On a public repository that is anyone, with no
prior relationship to the operator.

This is the same position as every tool that fetches third-party data: `gh issue view` also returns
prose an attacker may have written, and does not wrap it in trust markers. Deciding what is safe to
do with that content belongs to the consumer, along with the safety of the execution environment
(the sandboxing approach, whether unattended execution is allowed).

One asymmetry is worth naming — it changes how much this matters, not whose job it is.
`gh issue view 42` is a deliberate fetch of a chosen target; Pulse delivers events the consumer
never asked for. The reachable surface is therefore not "what the consumer decided to look at" but
"whatever anyone can send to the webhook endpoint". Operational guidance for consumer authors lives
in [../security-considerations.md](../security-considerations.md).

## 2. Content trust is out of scope

Pulse deliberately implements no content-level defense: no prompt-injection filtering, no
per-field trust labeling, no gating of payload access behind a flag. Two reasons.

- **A gate the consumer must open to do its job is not a control.** Processing an event requires
  the payload, so a consumer would pass such a flag every time and nothing about what reaches it
  would change.
- **Labeling individual fields pushes a per-source judgement onto every adapter author.** A label
  that is wrong once is worse than no label, because it is believed.

What the API shape does provide — as a property, not as a security boundary:

- The notification event (`pulse.event.available`) and the list / peek responses carry envelope
  metadata only. This is enforced server-side: those queries do not join `event_payloads`
  (`architecture.md` §5.3), so it is not something a client can get wrong.
- The raw payload is delivered only by `claim` / `claim-next` — only once a consumer has taken
  responsibility for an event.

A consumer that wants to triage without reading third-party prose can build on that. Pulse does not
present it as a defense, because a consumer that goes on to process the event reads the payload
regardless.

## 3. Source authentication

- Signature verification is implemented as the source adapter's required member `verify`
  (`docs/specs/events.md` §5). **A source without verification cannot be structurally created.**
  GitHub verifies `X-Hub-Signature-256` over the raw body.
- The webhook secret is managed per source, encrypted and stored in Durable Object storage under
  the key `webhook_secret:{source}` (§6). One source maps to one opaque string — a shape that
  also fits Slack's signing secret and Linear's webhook secret, and which will be widened only
  when a source that needs several distinct secrets appears. A webhook to a
  source with no secret configured is rejected (fail-closed).
- An unregistered source path (`/webhook/{unknown}`) returns 404 and processes nothing.
- `source_event_id`, `event_type`, and `subject.type` are read from request **headers**
  (`X-GitHub-Delivery` / `X-GitHub-Event`, `Request-ID` / `Sentry-Hook-Resource`). Both signature
  schemes are an HMAC over the raw body alone, so these headers are unauthenticated input, even
  though a request only reaches `extract` after `verify` has passed. Do not read the ordering as
  coverage.
- What that limits: a third party who can only influence payload content — by opening an issue on
  a repository you subscribe to, say — cannot touch the headers, because they cannot produce a
  body signature. The unauthenticated headers matter only to someone who already holds a
  legitimately signed body.
- A replayed delivery carries the same `source_event_id`, so `UNIQUE(source, source_event_id)`
  collapses an unmodified replay into the original event rather than enqueueing it twice. Someone
  replaying a captured signed body can defeat that by varying the delivery-ID header, and so
  enqueue the same event repeatedly. Choosing an ID to poison a *future* delivery is the same
  primitive in reverse, but GitHub's delivery IDs are unpredictable UUIDs, so the practical
  residual risk is duplicate injection, not suppression.
- Pulse does not verify a request timestamp, so a replay of a delivery that has already aged out
  of the inbox (`retention_seconds`) is accepted as a new event.

## 4. Consumer authentication

The CLI is not directly given a Cloudflare API token with broad privileges. The Worker exposes the
consumer API and verifies the credential. Currently, a **single credential is valid for all
inboxes within an instance** (since, in a personal instance, all consumers belong to the same
user); per-inbox scope separation will be introduced once it becomes necessary.

The credential is divided into at least the following privileges:

- read / lease
- ack / retry
- administration

The credential is generated automatically during `pulse setup` and written to both the Worker
secret and the local configuration file. The credential
is sent only via the Authorization header, never in the URL.

The control-plane RPC methods (App credential storage, webhook secrets, admin sessions) live on
the same Durable Object class the consumer router takes a stub for, and the caller chooses which
inbox that stub addresses. What separates the two planes is therefore not object identity but the
router's **fixed RPC surface**: it calls seven named methods and performs no dynamic dispatch. A
test asserts that surface directly, because the invariant is one convenience handler away from
being lost, and nothing about the class layout would flag it.

## 5. Protecting admin operations (admin API) and setup

This prevents a third party from completing setup on a deployed Worker before its owner does (a
setup race) and from performing administrative operations (such as overwriting a source secret).
It also ensures that no long-lived credential is ever placed in a URL (preventing it from being
left behind in browser history, proxy logs, or the Referer header).

Credentials are split into 2 layers.

- **admin token (long-lived)** — The credential for instance administration (provisioning). It is
  the **control-plane** credential, as opposed to the consumer credential (data plane).
  `pulse setup` generates it locally together with the consumer credential, and injects it at
  Worker deploy time (as the `secret_text` binding `ADMIN_TOKEN` in the version upload). There is
  no period during which the Worker is publicly reachable without authentication. It protects
  `/admin/*` (session issuance, source secret registration, status checks) and is sent only via
  the `Authorization: Bearer` header, never in the URL.
- **session nonce (short-lived, single-use)** — For the browser path (GitHub App Manifest flow).
  Because the browser path structurally requires placing a value in the URL, a disposable value is
  used in place of a long-lived credential. The CLI issues it via `POST /admin/sessions`, and the
  Worker stores it in the Durable Object (**TTL 10 minutes**, only one session valid at a time).
  Only this value is placed in `GET /connect/github?session=...` and the manifest flow's `state`,
  and it is matched at the callback. **The session is invalidated on successful callback**, and
  the session guarantees that the creation flow runs only once. Displaying the page does not
  consume the session (the same session carries through from display, to GitHub, to callback).
  The alternative of putting a value derived from the admin token in the URL (for example
  `sha256(admin_token)`) was rejected: it keeps no server-side state, but the derived value is a
  capability with the same lifetime as the token itself, so anything that logged the URL keeps
  working forever. A session that expires makes a leaked URL worthless instead.
  A value left in the URL after the TTL has passed or after use is worthless.
- **expected App owner (bound to the session)** — The session alone does not establish *whose*
  App the callback is storing, so it is paired with the GitHub account the App is expected to
  belong to. See §5.1.

### 5.1 Binding the App Manifest callback to an expected owner

`GET /connect/github/callback` receives a `code` and exchanges it for an App credential. Matching
`state` against the session proves the callback belongs to a flow this instance started; it does
**not** prove the App was created by the instance's owner. Without a further check, anyone holding
a live session nonce can create an App **on their own GitHub account** whose `redirect_url` points
at this Worker, hit the callback with the resulting `code`, and have the Worker store *their* App's
private key and webhook secret. Because a callback that passes a valid session always overwrites
the stored credential (rotation, `--recreate`), the result is a persistent compromise obtained from
a transient secret: the attacker can then sign webhook deliveries that pass `verify` and inject
arbitrary events into the inbox a consumer treats as authentic.

Nothing the connect page reveals can distinguish the two cases, because a nonce holder can simply
load the page and read whatever it contains — including the App name suffix. A cookie set when the
page is displayed does not help either: the attacker can load the page too, so it becomes a race
rather than a check. The one thing the attacker does not have is **which GitHub account the
operator intends to use**, and that value can only reach the Worker without passing through the
browser.

Therefore:

- `POST /admin/sessions` **requires** an `expected_owner` (a GitHub user or organization login),
  supplied by the CLI over the admin-token-authenticated control plane, and stores it alongside the
  nonce.
- The code-exchange response carries the created App's `owner.login`, so the check needs no
  further GitHub API call and no App JWT (the returned `pem` is PKCS#1, which WebCrypto cannot
  import directly).
- The callback compares the two logins case-insensitively (GitHub logins are case-insensitive).
  **On mismatch nothing is stored** and the callback returns 403. The session is deliberately
  **not** consumed, so an operator who picked the wrong account in GitHub's UI can retry within
  the TTL; retrying does not help an attacker, who still cannot create an App under the expected
  owner.
- A stored session without an `expected_owner` is treated as invalid (fail-closed), so a session
  issued by an older Worker cannot skip the check.

The session additionally carries an `owner_type` (`user` / `organization`), which selects the
App-creation endpoint the connect page submits to (`api.md` §5). It is **not** a security control:
it changes only where the operator is sent, and a wrong value produces a mismatch the check above
already rejects. A stored session whose `owner_type` is neither value is invalid, the same as a
malformed record anywhere else — only the admin API writes the field, and it validates it, so a
third value is corruption rather than an older session. An *absent* one is an older session and
reads as `user`. Invalidating costs the operator one re-run of `pulse connect github`, which is
why a corrupt record does not get quietly normalized into a working one. It matters here for one reason — `expected_owner` is interpolated into that URL
when the type is `organization`, so the page may only build the URL from a login that passed the
same 1–39 character, alphanumerics-and-single-interior-hyphens validation the admin API applies,
and percent-encodes it regardless.

This does not defend against an attacker who can already create an App under the expected owner —
that requires control of the operator's GitHub account or admin rights in the expected
organization, at which point the App credential is not the weakest link.

### 5.2 Keeping the session out of caches, logs, and transcripts

Owner binding (§5.1) is what makes a leaked nonce useless, but the nonce is still a credential for
the duration of its TTL, and it necessarily travels in a URL. Two habits keep it from being written
down where it outlives that TTY.

**The Worker does not invite anything to retain it.** Every `/admin/*` and `/connect/*` response
carries `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. The HTML pages additionally
carry `Referrer-Policy: no-referrer` — the connect page performs a cross-origin form POST to
`github.com`, and while every current browser's default (`strict-origin-when-cross-origin`) already
withholds the query string, relying on a default the app never states is how a nonce ends up in
someone else's logs after a browser changes. The pages also carry a `Content-Security-Policy`:
`default-src 'none'` with inline styles allowed, and `form-action` limited to `https://github.com`
on the entry page and `'none'` elsewhere. The pages load no scripts and no external resources, so a
strict policy costs nothing.

**The CLI does not print the URL unless the URL is needed.** `pulse connect github` opens the
browser first and only writes the session-bearing URL to stderr when the browser could not be
launched (or when `PULSE_NO_BROWSER` asks for the URL explicitly). This matters because Pulse is
built for agent-driven machines, where CLI stderr is routinely captured into a transcript that is
kept far longer than ten minutes. Whether the launch succeeded is therefore something the CLI has to
actually determine rather than assume, and when it cannot tell, it prints the URL — being unable to
finish setup is a worse outcome than a nonce in a log.

The TTL stays at 10 minutes. Shortening it was considered and rejected: the operator may have to log
in to GitHub, pass 2FA, and choose an organization inside that window, and after §5.1 a nonce that
outlives its usefulness no longer grants anything. Trading a real chance of failed setups for that
is not worth it.

Two smaller consequences of treating the nonce as a credential:

- **Nothing derived from it outlives it.** The App name needs a unique suffix so recreated Apps stay
  distinguishable, and it used to be the first 8 characters of the live session — persisting 32 bits
  of a live credential into an identifier that outlives the flow. It is now a separate random value
  generated per page render.
- **An expired session is deleted, not just refused.** `clearAdminSession` runs only on a successful
  callback, so an abandoned or failed flow left its nonce in storage indefinitely. Verification now
  removes an expired record. This is not a capability — expiry was always enforced on every verify —
  it just keeps a stale secret-ish value from sitting at rest forever.

### 5.3 The manifest's absolute URLs come from a deploy-time origin

The App manifest bakes in `hook_attributes.url` and `redirect_url`, which decide where GitHub sends
every future delivery and where it returns the `code`. These were built from
`new URL(c.req.url).origin` — the inbound Host header. Cloudflare routes on SNI/Host and will not
forward an arbitrary Host to a `workers.dev` Worker, so this was hard to exploit deliberately, but
the non-adversarial version is real: reaching the instance through a tunnel or an alternate hostname
silently mints an App pointed at that hostname.

The canonical origin is therefore injected at deploy time as the `WORKER_ORIGIN` plain-text binding
(the CLI already knows it — it is the value it stores as the profile's `endpoint`). A from-source
deployment that omits the binding falls back to the request origin, which is the previous behavior.

Operational properties:

- `GET /admin/sources/github/status` returns `{ secret_configured, secret_decryptable,
  app_created, created_at }` and never includes the credential or any decrypted value (used for
  setup idempotency, waiting for completion, and detecting a key mismatch — see §6.1).
  `created_at` is the timestamp when the App credential was stored; `--recreate`
  detects completion by the value changing (since `app_created` is already true before
  recreation).
- Recreating (rotating) the App credential is an explicit CLI operation:
  `pulse connect github --recreate`. A callback that passes through a valid session always
  overwrites the stored credential (there is no "reject if already completed" inference logic).
- Confirming deploy propagation is decoupled from authentication. A unique `DEPLOY_ID` is injected
  per deploy as a plain text binding, and `GET /admin/status` returns it.
- The Worker is fail-closed: if a required secret is not configured, all requests are rejected.

## 6. Storage of GitHub App credentials

Because the Worker's running code cannot update its own secret bindings, the App credential
(private key, webhook secret, etc.) obtained via the App Manifest flow
(`docs/specs/architecture.md` §6.2) is **encrypted and stored in Durable Object storage**. The App
credential is never distributed to the local CLI.

Encryption is AES-256-GCM. The key is derived by taking the SHA-256 digest of the `ENCRYPTION_KEY`
`secret_text` binding, which `pulse setup` generates locally and reinjects on every deploy.

A single unsalted SHA-256 is a sound key-extraction step for a uniformly random input, and
`pulse setup` generates 32 bytes of CSPRNG output (64 hex characters) — there is no dictionary to
attack, so PBKDF2-style stretching would buy nothing. It is *not* sound for a passphrase, and the
fail-closed guard only checked that the binding was present, so a hand-rolled deployment could set
`ENCRYPTION_KEY=hunter2` and get a brute-forceable AES key with no warning. **`ENCRYPTION_KEY` must
be at least 32 characters**; a shorter one makes the Worker return 503 like a missing secret. Each
stored value is `IV (12 bytes) || ciphertext || tag (16 bytes)`, base64-encoded, with a fresh
random IV per encryption.

Because the key lives only in the profile config and the Worker binding, losing the profile means
the stored App credential can no longer be decrypted — which is why `pulse setup` reuses existing
secrets rather than regenerating them.

### 6.1 A mismatched key must not look healthy

Reusing the key is per-field, so a profile that still has `credential` and `admin_token` but has
lost `encryption_key` used to deploy a *fresh* key over a Durable Object holding credentials
encrypted with the old one. Nothing about that is visible: `app_created` and `created_at` live in
Durable Object storage, which a key change does not touch, so the instance reports itself
provisioned while every `POST /webhook/{source}` fails — the decrypt in ingress throws before
signature verification is even reached. For a tool whose premise is that nobody is watching, an
instance that is silently receiving nothing is the worst available failure.

Two rules follow, one on each side:

- `pulse setup` **refuses to continue** when an existing profile has other secrets but no
  `encryption_key`, and names the recovery path. Generating one silently is never the intent; the
  only case where it is correct is a deliberate reset, which needs an explicit flag
  (`docs/specs/cli.md` §2.1).
- `GET /admin/sources/{source}/status` reports `secret_decryptable`, so the condition is
  observable from outside rather than inferred from failing deliveries (`docs/specs/api.md` §4).
  `pulse setup` checks it before it claims the instance is configured.

Recovering from a key that has genuinely changed does not need a rotation command: re-running the
provisioning path re-encrypts under the current key. For GitHub that is
`pulse connect github --recreate` (which mints a new App, so it must be reinstalled on the target
repositories); for a source with a manually entered secret it is
`PUT /admin/sources/{source}/secret`, which is idempotent. Rotating a key that has *leaked* is a
different problem — it needs the old and new keys held at once — and is not implemented.

**Residual risk.** Encrypting these values is real defense in depth, not theater: Worker code cannot
rewrite its own `secret_text` bindings, so a credential minted at runtime by the manifest flow has
nowhere to live but Durable Object storage, and encrypted is strictly better than plaintext there.
It makes the stored values inert if they are exposed through a code bug, a debug endpoint, a log
dump, or platform-side storage inspection. It does **not** defend against control of the Cloudflare
account: an attacker who can deploy code simply reads `env.ENCRYPTION_KEY`. The account is the trust
root, and this encryption does not change that.

Every value shares one key and carries no context binding, so a ciphertext is valid in any storage
slot, not only the one it was written for. That is sound only while **no interface accepts an
already-encrypted value** — every path takes plaintext and encrypts it inside the Worker — so a
feature that imports or restores a credential has to introduce the binding before it can be safe.

The storage key for the webhook secret is per-source, `webhook_secret:{source}` (for GitHub,
`webhook_secret:github`).

# Lens: security

Read `docs/specs/security.md` (normative) and `docs/security-considerations.md` (operational)
before reviewing. Both are dense and stateful — the properties below are ones a change can remove
without any test failing.

Everything here is at least `major`. A finding that removes a stated guarantee is a `blocker`.

## Trust boundary

- Pulse guarantees the **delivery path**, never the trustworthiness of content
  (`security.md` §1–§2). A change that starts interpreting, filtering, or labeling payload content
  contradicts a deliberate design decision — report it and cite §2.
- The payload stays untrusted and untyped. Pulse extracts only `source_event_id`, `event_type`,
  and `subject` from it.
- Notification events and the `list` / `peek` responses carry envelope metadata only, enforced
  server-side by not joining `event_payloads` (`architecture.md` §5.3). A query that starts joining
  it, or a response schema that grows a payload field, is a `blocker`.
- The raw payload is returned only by `claim` / `claim-next`.

## Source authentication

- `verify` is a required member of `SourceAdapter`, which is what makes a source without signature
  verification unconstructable (`events.md` §5). A change that makes it optional, or a path that
  reaches `extract` / enqueue without it, is a `blocker`.
- Rejections happen in cost order: unknown source → declared body size → missing signature header →
  actual body size → signature verification (`events.md` §5). Reordering lets an unauthenticated
  caller force a DO round trip and an AES decrypt with junk.
- A source with no configured secret is rejected — **fail-closed**. An unregistered source path
  returns 404 and processes nothing.
- Signature comparison is constant-time, over the **raw body as received**, never over a
  re-serialized copy (`events.md` §7).
- `source_event_id`, `event_type`, and `subject.type` come from request headers and are
  **unauthenticated input** even though `verify` ran first (`security.md` §3). They must be
  validated and length-bounded; do not treat header ordering as coverage.

## Credentials

- Credentials travel only in the `Authorization` header. A credential in a URL, a query parameter,
  or a redirect target is a `blocker` (`security.md` §4, §5).
- No credential, secret, encryption key, or payload appears in a log line, an error message, an
  HTTP response body, or CLI stdout/stderr. Check new error paths especially — this is where they
  leak.
- The consumer credential is valid for every inbox in the instance. A change that narrows or widens
  privilege affects that assumption; call it out.
- The control-plane RPC surface on the DO is **fixed**: seven named methods, no dynamic dispatch
  (`security.md` §4). A convenience handler that dispatches by name is a `blocker`, and the test
  asserting the surface must still hold.

## Admin sessions and the connect flow (§5, §5.1, §5.2)

- The session nonce is short-lived (TTL 10 minutes), single-use, and only one is valid at a time.
  It is invalidated on **successful** callback; displaying the page does not consume it.
- `expected_owner` is required at session creation and compared case-insensitively at the callback.
  **On mismatch nothing is stored** and the callback returns 403, and the session is deliberately
  *not* consumed. A stored session without `expected_owner` is invalid (fail-closed). Weakening any
  part of this re-opens a persistent-compromise-from-a-transient-secret path — `blocker`.
- `owner_type` is validated to `user` / `organization`; an absent one reads as `user`, a third
  value is invalid. `expected_owner` is interpolated into a URL only after passing the 1–39
  character alphanumerics-and-single-interior-hyphens validation, and is percent-encoded regardless.
- Every `/admin/*` and `/connect/*` response carries `Cache-Control: no-store` and
  `X-Content-Type-Options: nosniff`. HTML pages additionally carry `Referrer-Policy: no-referrer`
  and a CSP (`default-src 'none'`, inline styles allowed, `form-action` limited to
  `https://github.com` on the entry page and `'none'` elsewhere). Pages load no scripts and no
  external resources — a new `<script>` or external asset is a `blocker`.
- Nothing derived from a live session outlives it (the App name suffix is a separately generated
  random value). An expired session record is deleted, not merely refused.
- The CLI prints the session-bearing URL only when the browser could not be launched. Printing it
  unconditionally writes a live credential into agent transcripts — `major`.
- Manifest absolute URLs come from the deploy-time `WORKER_ORIGIN` binding, falling back to the
  request origin only for from-source deployments (§5.3).

## Encryption and storage (§6)

- AES-256-GCM, key derived as SHA-256 of the `ENCRYPTION_KEY` binding, fresh random IV per
  encryption, stored as `IV (12) || ciphertext || tag (16)` base64-encoded.
- `ENCRYPTION_KEY` shorter than 32 characters makes the Worker return 503, exactly like a missing
  secret. Removing that guard reintroduces a brute-forceable key.
- **No interface accepts an already-encrypted value.** Every path takes plaintext and encrypts
  inside the Worker. Ciphertexts carry no context binding, so an import/restore feature that
  accepts one lets a value be replayed into a different storage slot — `blocker` unless it
  introduces the binding first.
- A mismatched key must not look healthy: `GET /admin/sources/{source}/status` reports
  `secret_decryptable`, and `pulse setup` refuses to continue when a profile has other secrets but
  no `encryption_key` (§6.1). The status endpoint never returns a credential or a decrypted value.
- The webhook secret is stored per source under `webhook_secret:{source}`.

## Injection and output

- All SQL is parameterized. String-interpolated SQL is a `blocker`.
- Event text reaches the terminal through `JSON.stringify`, so terminal escapes cannot survive.
  A new output path that prints event-derived text raw is a `major` finding.
- `pulse run` passes the envelope on the child's **stdin**, never through a shell. A change that
  builds a command string from event content is a `blocker`.
- HTML pages interpolate no unvalidated value. Anything reaching the page is validated and encoded.

## New surface

For any new endpoint, ask: who authenticates it, with which credential layer (admin token for
`/admin/*`, consumer credential for the data plane), what happens when the secret is missing
(must be fail-closed), and whether it can be reached before signature verification.

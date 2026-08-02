/**
 * GitHub App Manifest flow router (`/connect/github/*`).
 *
 * Browser-facing flow protected by a short-lived, single-use session nonce
 * issued via `POST /admin/sessions`. The session value is the only secret placed
 * in the URL / manifest `state`; it is worthless once expired or consumed.
 * See docs/specs/security.md §5, §6, docs/specs/architecture.md §6.2.
 *
 * GitHub API calls are injectable via the githubClient option (for tests).
 */
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { GITHUB_OWNER_PATTERN } from "@pulse/shared";
import type { GithubOwnerType } from "@pulse/shared";
import type { AdminSessionVerification, InboxDO } from "./inbox-do.js";
import { encrypt } from "./crypto.js";

type ConnectEnv = {
  INBOX: DurableObjectNamespace<InboxDO>;
  ENCRYPTION_KEY: string;
  // Canonical origin of this Worker, injected at deploy time (security.md §5.3).
  WORKER_ORIGIN?: string;
};

/**
 * Response of the code-exchange API in the GitHub App Manifest flow.
 * https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app-from-a-manifest
 *
 * `owner_login` is flattened out of the response's `owner` object. The response
 * carrying the owner is what lets the callback verify who created the App without
 * a second GitHub call and without minting an App JWT — the returned `pem` is
 * PKCS#1, which WebCrypto cannot import (security.md §5.1).
 */
type GitHubAppCredential = {
  id: number;
  client_id: string;
  client_secret: string;
  webhook_secret: string;
  pem: string;
  owner_login: string;
};

type GitHubClientResult =
  | { ok: true; data: GitHubAppCredential }
  | { ok: false; status: number; error: string };

type GitHubClient = (code: string) => Promise<GitHubClientResult>;

type ConnectRouterOptions = {
  githubClient?: GitHubClient;
  // Injectable clock for deterministic session-expiry tests.
  now?: () => number;
};

// Control DO stub (session verification + credential storage RPC).
type ControlStub = DurableObjectStub<InboxDO> & {
  verifyAdminSession: (value: string, now: number) => Promise<AdminSessionVerification>;
  clearAdminSession: () => Promise<void>;
  saveAppCredential: (params: {
    encrypted_app_id: string;
    encrypted_pem: string;
    encrypted_webhook_secret: string;
    encrypted_client_id: string;
    encrypted_client_secret: string;
    created_at: number;
  }) => Promise<void>;
};

const controlStub = (env: ConnectEnv): ControlStub =>
  env.INBOX.get(env.INBOX.idFromName("default")) as ControlStub;

// --- GitHub API client (production) ---

/**
 * Fetch options for the code exchange, exported so a test can check that the
 * runtime accepts them. Every other test injects `githubClient`, so nothing else
 * ever constructs this request — which is how `redirect: "error"` shipped: the
 * Fetch standard defines it, workerd rejects it, and the throw surfaced as a
 * failed exchange only against a real deployment.
 */
export const MANIFEST_CONVERSION_INIT: RequestInit = {
  method: "POST",
  headers: {
    Accept: "application/vnd.github+json",
    "User-Agent": "Pulse-Worker",
  },
  // Do not follow a redirect out of api.github.com. workerd takes only "follow"
  // and "manual"; "manual" hands back the 3xx itself, which the `!res.ok` check
  // below turns into a failed exchange.
  redirect: "manual",
};

const defaultGithubClient: GitHubClient = async (code: string): Promise<GitHubClientResult> => {
  let res: Response;
  try {
    // try-ok: fetch is external I/O; catch network errors at the outside-world boundary
    res = await fetch(
      `https://api.github.com/app-manifests/${encodeURIComponent(code)}/conversions`,
      MANIFEST_CONVERSION_INIT,
    );
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : "fetch failed",
    };
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    return { ok: false, status: res.status, error: text };
  }

  const raw: unknown = await res.json();
  // Treat the external API response as unknown and validate the required fields
  const data = raw as Record<string, unknown>;
  const owner = data.owner as Record<string, unknown> | null | undefined;
  if (
    typeof data.id !== "number" ||
    typeof data.client_id !== "string" ||
    typeof data.client_secret !== "string" ||
    typeof data.webhook_secret !== "string" ||
    typeof data.pem !== "string" ||
    typeof owner?.login !== "string"
  ) {
    return { ok: false, status: res.status, error: "unexpected response shape from GitHub API" };
  }

  return {
    ok: true,
    data: {
      id: data.id,
      client_id: data.client_id,
      client_secret: data.client_secret,
      webhook_secret: data.webhook_secret,
      pem: data.pem,
      owner_login: owner.login,
    },
  };
};

/** Minimal HTML escaping for text interpolated into a page. */
const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/**
 * Shape of the `code` GitHub sends back. Hono returns it already percent-decoded,
 * so `/`, `?`, `#` and `..` survived into the API URL below and the URL parser
 * normalized them — a caller holding a session could choose the full path and query
 * of an unauthenticated POST to api.github.com, and a `#` truncated the trailing
 * `/conversions` entirely.
 */
const MANIFEST_CODE_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

// --- Building the manifest JSON ---

/** 32 bits of hex, enough to keep App names distinct across recreations. */
const generateAppNameSuffix = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(4)))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

const buildManifest = (workerOrigin: string, suffix: string): Record<string, unknown> => {
  return {
    name: `Pulse (${suffix})`,
    url: "https://github.com/speria-jp/pulse",
    hook_attributes: {
      url: `${workerOrigin}/webhook/github`,
    },
    redirect_url: `${workerOrigin}/connect/github/callback`,
    public: false,
    // Permissions are deliberately broad from the start: adding a permission
    // later requires re-approval on every installation, while adding an event
    // within an existing permission is a quick settings-page change.
    // Narrowing what actually reaches inboxes is the routing config's job
    // (architecture.md §3.1).
    default_permissions: {
      pull_requests: "read",
      issues: "read",
      contents: "read",
      checks: "read",
      actions: "read",
    },
    default_events: [
      "pull_request",
      "issues",
      "push",
      "issue_comment",
      "pull_request_review",
      "pull_request_review_comment",
      "release",
      "check_run",
      "workflow_run",
    ],
  };
};

// --- HTML builders ---

/**
 * Where the manifest gets posted (api.md §5).
 *
 * `https://github.com/settings/apps/new` creates the App under whichever personal
 * account is signed in, with no way to pick an organization — an organization
 * owner has its own endpoint, and without it the App lands on the operator's
 * personal account and the callback's owner check rejects it (security.md §5.1).
 *
 * `owner` is already constrained to `GITHUB_OWNER_PATTERN` by the admin API before
 * it can reach a session; `encodeURIComponent` is the second line of that defense,
 * since this is the one place a stored login becomes part of a URL.
 */
const manifestFormAction = (ownerType: GithubOwnerType, owner: string, session: string): string => {
  const base =
    ownerType === "organization"
      ? `https://github.com/organizations/${encodeURIComponent(owner)}/settings/apps/new`
      : "https://github.com/settings/apps/new";
  return `${base}?state=${encodeURIComponent(session)}`;
};

const buildConnectPage = (
  workerOrigin: string,
  session: string,
  expectedOwner: string,
  ownerType: GithubOwnerType,
): string => {
  const manifest = buildManifest(workerOrigin, generateAppNameSuffix());
  const manifestJson = JSON.stringify(manifest);
  const action = manifestFormAction(ownerType, expectedOwner, session);
  const ownerLabel =
    ownerType === "organization"
      ? `the <strong>${escapeHtml(expectedOwner)}</strong> organization`
      : `<strong>${escapeHtml(expectedOwner)}</strong>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Pulse — Connect GitHub</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 600px; margin: 60px auto; padding: 0 20px; }
    h1 { font-size: 1.5rem; }
    p { color: #555; }
    button { padding: 12px 24px; background: #2da44e; color: #fff; border: none; border-radius: 6px; cursor: pointer; font-size: 1rem; }
    button:hover { background: #2c974b; }
  </style>
</head>
<body>
  <h1>Pulse — Connect GitHub</h1>
  <p>Click the button below to create a GitHub App owned by ${ownerLabel}.<br>
     The webhook URL, permissions, and secrets will be configured automatically.</p>
  <form method="POST" action="${escapeHtml(action)}">
    <input type="hidden" name="manifest" value="${escapeHtml(manifestJson)}">
    <button type="submit">Create the App on GitHub</button>
  </form>
</body>
</html>`;
};

const buildSuccessPage = (): string => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Setup Complete</title>
  <style>body { font-family: system-ui, sans-serif; max-width: 600px; margin: 60px auto; padding: 0 20px; }</style>
</head>
<body>
  <h1>Setup Complete</h1>
  <p>The GitHub App was created successfully and the credential has been saved.<br>
     You may close this window.</p>
</body>
</html>`;

/**
 * Shown when the created App belongs to an account other than the session's
 * expected owner (security.md §5.1). Naming the expected owner is what lets an
 * operator who picked the wrong account in GitHub's UI fix it.
 *
 * Both values are interpolated without escaping, which is safe only because both
 * are constrained to `GITHUB_OWNER_PATTERN` (alphanumerics and hyphens) before
 * reaching here: `expectedOwner` by the admin API, `actualOwner` by the caller.
 */
const buildOwnerMismatchPage = (expectedOwner: string, actualOwner: string): string =>
  `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Setup Error — Unexpected App Owner</title>
  <style>body { font-family: system-ui, sans-serif; max-width: 600px; margin: 60px auto; padding: 0 20px; }
  code { background:#f6f8fa; padding:2px 6px; border-radius:4px; }</style>
</head>
<body>
  <h1>Setup Error — Unexpected App Owner</h1>
  <p>The credential was <strong>not</strong> saved. The App that was created belongs to
     <code>${actualOwner}</code>, but this setup flow expects
     <code>${expectedOwner}</code>.</p>
  <p>Create the App under <code>${expectedOwner}</code> and try again, or re-run
     <code>pulse connect github --owner &lt;login&gt;</code> with the account you meant to use.</p>
</body>
</html>`;

const buildErrorPage = (message: string): string => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Setup Error</title>
  <style>body { font-family: system-ui, sans-serif; max-width: 600px; margin: 60px auto; padding: 0 20px; }</style>
</head>
<body>
  <h1>Setup Error</h1>
  <p>Failed to create the GitHub App.</p>
  <pre style="background:#f6f8fa;padding:12px;border-radius:6px;">${escapeHtml(message)}</pre>
  <p>Please run <code>pulse connect github</code> again.</p>
</body>
</html>`;

// --- response hygiene (security.md §5.2) ---

/**
 * These pages carry a session nonce in their URL, so nothing should retain them,
 * and the cross-origin form POST to github.com must not carry the query string in
 * a Referer. Browsers withhold it by default today, but a default the app never
 * states is how a nonce ends up in someone else's logs.
 */
const securityHeadersMiddleware = (): MiddlewareHandler => async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
};

/**
 * The pages load no scripts and no external resources, so the policy can be
 * strict; `formAction` is the one thing that varies — the entry page submits its
 * manifest to github.com, and no other page submits anything.
 */
const csp = (formAction: string): Record<string, string> => ({
  "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action ${formAction}`,
});

const CSP_MANIFEST_FORM = csp("https://github.com");
const CSP_NO_FORM = csp("'none'");

/**
 * Creates the GitHub connect router. Mounted at `/connect` by index.ts.
 */
export const createConnectRouter = (
  options: ConnectRouterOptions = {},
): Hono<{ Bindings: ConnectEnv }> => {
  const githubClient = options.githubClient ?? defaultGithubClient;
  const now = options.now ?? (() => Date.now());
  const router = new Hono<{ Bindings: ConnectEnv }>();

  router.use("*", securityHeadersMiddleware());

  // GET /connect/github — entry page for the manifest flow.
  // Verifies the session but does NOT consume it (the same session must survive
  // page → GitHub → callback).
  router.get("/github", async (c) => {
    const session = c.req.query("session");
    const verification = session
      ? await controlStub(c.env).verifyAdminSession(session, now())
      : ({ valid: false } as const);
    if (!session || !verification.valid) {
      return c.text("Forbidden", 403);
    }

    // The manifest bakes in absolute URLs for the App's webhook and redirect, so
    // they must come from a deploy-time value rather than the inbound Host header:
    // reaching the Worker through a tunnel or an alternate hostname would otherwise
    // mint an App pointed at that hostname (security.md §5.3).
    const workerOrigin = c.env.WORKER_ORIGIN ?? new URL(c.req.url).origin;
    return c.html(
      buildConnectPage(workerOrigin, session, verification.expected_owner, verification.owner_type),
      200,
      CSP_MANIFEST_FORM,
    );
  });

  // GET /connect/github/callback — code exchange + credential storage.
  router.get("/github/callback", async (c) => {
    const code = c.req.query("code");
    const state = c.req.query("state");

    const verification = state
      ? await controlStub(c.env).verifyAdminSession(state, now())
      : ({ valid: false } as const);
    if (!verification.valid) {
      return c.text("Forbidden: state parameter mismatch", 403);
    }

    if (!code) {
      return c.html(buildErrorPage("missing code parameter"), 400, CSP_NO_FORM);
    }
    if (!MANIFEST_CODE_PATTERN.test(code)) {
      return c.html(buildErrorPage("malformed code parameter"), 400, CSP_NO_FORM);
    }

    // Exchange the code for App credentials via the GitHub API.
    const result = await githubClient(code);
    if (!result.ok) {
      // The upstream body is not shown: it is bytes from another host, and the page
      // is HTML. The operator gets it from the Worker log instead.
      console.error(
        JSON.stringify({
          event: "connect_code_exchange_failed",
          status: result.status,
          error: result.error,
        }),
      );
      // Keep the session so the user can retry within the TTL.
      return c.html(
        buildErrorPage(`GitHub rejected the App creation (HTTP ${result.status}).`),
        502,
        CSP_NO_FORM,
      );
    }

    const cred = result.data;

    // A valid state proves the callback belongs to a flow this instance started,
    // not that the App was created by this instance's owner. Without this check a
    // leaked session lets anyone store an App they control (security.md §5.1).
    // An owner that is not a well-formed login means the response is not what the
    // API documents; treat it as a failed exchange rather than trusting it.
    if (!GITHUB_OWNER_PATTERN.test(cred.owner_login) || cred.owner_login.length > 39) {
      return c.html(
        buildErrorPage("GitHub API returned an unexpected App owner"),
        502,
        CSP_NO_FORM,
      );
    }
    if (cred.owner_login.toLowerCase() !== verification.expected_owner.toLowerCase()) {
      // Store nothing, and keep the session so the operator can retry with the
      // right account. Retrying does not help an attacker, who still cannot
      // create an App under the expected owner.
      console.log(
        JSON.stringify({
          event: "connect_owner_mismatch",
          expected_owner: verification.expected_owner,
          actual_owner: cred.owner_login,
        }),
      );
      return c.html(
        buildOwnerMismatchPage(verification.expected_owner, cred.owner_login),
        403,
        CSP_NO_FORM,
      );
    }

    const encKey = c.env.ENCRYPTION_KEY;
    const stub = controlStub(c.env);

    // A session-authorized callback always overwrites the credential (rotation);
    // there is no "completed" rejection.
    await stub.saveAppCredential({
      encrypted_app_id: await encrypt(encKey, String(cred.id)),
      encrypted_pem: await encrypt(encKey, cred.pem),
      encrypted_webhook_secret: await encrypt(encKey, cred.webhook_secret),
      encrypted_client_id: await encrypt(encKey, cred.client_id),
      encrypted_client_secret: await encrypt(encKey, cred.client_secret),
      created_at: now(),
    });

    // Consume the session only on success (single-use creation flow).
    await stub.clearAdminSession();

    return c.html(buildSuccessPage(), 200, CSP_NO_FORM);
  });

  return router;
};

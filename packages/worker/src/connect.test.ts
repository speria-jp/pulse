/**
 * Tests for the GitHub App Manifest flow router (`/connect/github/*`).
 * Covers the "GET /connect/github" and "GET /connect/github/callback" sections
 * of testcases/setup.md.
 *
 * The browser flow is protected by a short-lived, single-use session nonce
 * issued by POST /admin/sessions. GitHub API calls are injected via githubClient.
 * DO state (session, credential) uses the real InboxDO ("default").
 */
import { env as testEnv, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { createAdminRouter } from "./admin.js";
import { createConnectRouter, MANIFEST_CONVERSION_INIT } from "./connect.js";
import { createIngressRouter } from "./ingress.js";
import { decrypt } from "./crypto.js";
import type { InboxDO } from "./inbox-do.js";

const TEST_ADMIN_TOKEN = "test-admin-token-12345678";
const TEST_ENC_KEY = "test-encryption-key-32chars-xxxx";

const MOCK_APP_ID = 12345;
const MOCK_CLIENT_ID = "Iv1.abc123";
const MOCK_CLIENT_SECRET = "client-secret-value";
const MOCK_WEBHOOK_SECRET = "webhook-secret-value";
const MOCK_PEM = "-----BEGIN RSA PRIVATE KEY-----\nMIIE...\n-----END RSA PRIVATE KEY-----";
const MOCK_OWNER = "octocat";

const mockConversionResponse = {
  id: MOCK_APP_ID,
  client_id: MOCK_CLIENT_ID,
  client_secret: MOCK_CLIENT_SECRET,
  webhook_secret: MOCK_WEBHOOK_SECRET,
  pem: MOCK_PEM,
  owner_login: MOCK_OWNER,
};

const successClient = () => vi.fn().mockResolvedValue({ ok: true, data: mockConversionResponse });
const failClient = () =>
  vi.fn().mockResolvedValue({ ok: false, status: 422, error: "Bad verification code" });

type Env = {
  INBOX: DurableObjectNamespace<InboxDO>;
  ADMIN_TOKEN: string;
  ENCRYPTION_KEY: string;
};

const makeEnv = (): Env => ({
  INBOX: testEnv.INBOX,
  ADMIN_TOKEN: TEST_ADMIN_TOKEN,
  ENCRYPTION_KEY: TEST_ENC_KEY,
});

const authHeader = (): Record<string, string> => ({
  Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
});

const makeApp = (opts: {
  githubClient?: ReturnType<typeof successClient>;
  now?: () => number;
}): Hono<{ Bindings: Env }> => {
  const app = new Hono<{ Bindings: Env }>();
  app.route("/admin", createAdminRouter({ now: opts.now }));
  app.route(
    "/connect",
    createConnectRouter({ githubClient: opts.githubClient ?? successClient(), now: opts.now }),
  );
  return app;
};

const controlStub = (): DurableObjectStub<InboxDO> =>
  testEnv.INBOX.get(testEnv.INBOX.idFromName("default"));

/**
 * Issues a session bound to `expectedOwner` (security.md §5.1). Defaults to the
 * owner the mock conversion response reports, so the callback matches.
 */
const issueSession = async (
  app: Hono<{ Bindings: Env }>,
  env: Env,
  expectedOwner: string = MOCK_OWNER,
  ownerType?: "user" | "organization",
): Promise<string> => {
  const res = await app.request(
    "/admin/sessions",
    {
      method: "POST",
      headers: { ...authHeader(), "Content-Type": "application/json" },
      body: JSON.stringify({
        expected_owner: expectedOwner,
        ...(ownerType ? { owner_type: ownerType } : {}),
      }),
    },
    env,
  );
  const body = (await res.json()) as { session: string };
  return body.session;
};

/** The `action` of the entry page's manifest form. */
const formAction = (html: string): string | undefined =>
  /<form[^>]*\saction="([^"]*)"/.exec(html)?.[1];

const getGithubStatus = async (
  app: Hono<{ Bindings: Env }>,
  env: Env,
): Promise<{ app_created: boolean; created_at: string | null }> => {
  const res = await app.request("/admin/sources/github/status", { headers: authHeader() }, env);
  return (await res.json()) as { app_created: boolean; created_at: string | null };
};

// --- GET /connect/github (entry page) ---

describe("GET /connect/github", () => {
  it("returns the manifest flow entry page for a valid session", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env);

    const res = await app.request(`/connect/github?session=${session}`, {}, env);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("github.com/settings/apps/new");
  });

  it("returns 403 without a session (and no manifest content)", async () => {
    const app = makeApp({});
    const res = await app.request("/connect/github", {}, makeEnv());
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain("github.com/settings/apps/new");
    expect(body).not.toContain("pull_requests");
  });

  it("returns 403 for a mismatched session", async () => {
    const app = makeApp({});
    const env = makeEnv();
    await issueSession(app, env);
    const res = await app.request(`/connect/github?session=not-the-session`, {}, env);
    expect(res.status).toBe(403);
  });

  it("returns 403 for an expired session", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const app = makeApp({ now });
    const env = makeEnv();
    const session = await issueSession(app, env); // expires at clock + 10min

    clock += 10 * 60 * 1000 + 1; // advance past the TTL
    const res = await app.request(`/connect/github?session=${session}`, {}, env);
    expect(res.status).toBe(403);
  });

  it("does not consume the session on page view (callback still succeeds afterwards)", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env);

    const pageRes = await app.request(`/connect/github?session=${session}`, {}, env);
    expect(pageRes.status).toBe(200);

    // The same session still works for the callback
    const cbRes = await app.request(
      `/connect/github/callback?code=valid&state=${session}`,
      {},
      env,
    );
    expect(cbRes.status).toBe(200);
  });

  it("the manifest webhook URL points to this Worker's /webhook/github", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env);
    const res = await app.request(`https://example.com/connect/github?session=${session}`, {}, env);
    const body = await res.text();
    expect(body).toContain("/webhook/github");
  });

  it("the manifest declares the required permissions and subscribed events", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env);
    const res = await app.request(`/connect/github?session=${session}`, {}, env);
    const body = await res.text();
    expect(body).toContain("pull_requests");
    expect(body).toContain("pull_request");
    expect(body).toContain("issues");
    expect(body).toContain("push");
  });

  it("gives the App a random name suffix that does not come from the session", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env);

    const suffixOf = async (): Promise<string> => {
      const res = await app.request(`/connect/github?session=${session}`, {}, env);
      const match = /Pulse \(([0-9a-f]{8})\)/.exec(await res.text());
      expect(match).not.toBeNull();
      return match![1]!;
    };

    const first = await suffixOf();
    const second = await suffixOf();

    // Not derived from the live nonce: persisting 32 bits of a credential into an
    // identifier that outlives the flow is the thing being avoided (security.md §5.2)
    expect(first).not.toBe(session.slice(0, 8));
    expect(second).not.toBe(session.slice(0, 8));
    expect(first).not.toBe(second);
  });

  it("builds the manifest from WORKER_ORIGIN rather than the request Host", async () => {
    const app = makeApp({});
    const env = { ...makeEnv(), WORKER_ORIGIN: "https://canonical.example.workers.dev" };
    const session = await issueSession(app, env);

    const res = await app.request(
      `https://attacker.example.net/connect/github?session=${session}`,
      {},
      env,
    );
    const body = await res.text();

    expect(body).toContain("https://canonical.example.workers.dev/webhook/github");
    expect(body).not.toContain("attacker.example.net");
  });

  it("falls back to the request origin when WORKER_ORIGIN is not bound", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env);

    const res = await app.request(
      `https://fallback.example.com/connect/github?session=${session}`,
      {},
      env,
    );
    expect(await res.text()).toContain("https://fallback.example.com/webhook/github");
  });

  it("HTML-escapes the manifest embedded in the form attribute", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env);

    const res = await app.request(`/connect/github?session=${session}`, {}, env);
    const body = await res.text();

    // The attribute value must carry no raw quote, angle bracket, or bare ampersand
    const attr = /name="manifest" value="([^"]*)"/.exec(body);
    expect(attr).not.toBeNull();
    expect(attr![1]).not.toMatch(/[<>]/);
    expect(attr![1]).not.toMatch(/&(?!amp;|quot;|lt;|gt;|#39;)/);
  });

  it("reissuing a session invalidates the previous one for the entry page", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const first = await issueSession(app, env);
    const second = await issueSession(app, env);

    const firstRes = await app.request(`/connect/github?session=${first}`, {}, env);
    expect(firstRes.status).toBe(403);
    const secondRes = await app.request(`/connect/github?session=${second}`, {}, env);
    expect(secondRes.status).toBe(200);
  });
});

// --- Where the manifest is posted (api.md §5) ---
//
// https://github.com/settings/apps/new always creates the App under the signed-in
// personal account, so an organization owner has to be routed to the org's own
// creation endpoint or the callback rejects an App created in the wrong place.
describe("GET /connect/github — manifest form target", () => {
  const ORG = "speria-jp";

  it("posts to the organization endpoint for an organization owner", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env, ORG, "organization");

    const res = await app.request(`/connect/github?session=${session}`, {}, env);
    const action = formAction(await res.text());

    expect(action).toBe(
      `https://github.com/organizations/${ORG}/settings/apps/new?state=${session}`,
    );
  });

  it("posts to the personal endpoint for a user owner", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env, MOCK_OWNER, "user");

    const res = await app.request(`/connect/github?session=${session}`, {}, env);
    const action = formAction(await res.text());

    expect(action).toBe(`https://github.com/settings/apps/new?state=${session}`);
    expect(action).not.toContain("/organizations/");
  });

  it("posts to the personal endpoint for a session stored without an owner_type", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env, MOCK_OWNER);

    // A session issued before the field existed
    await runInDurableObject(controlStub(), async (_i, state) => {
      const record = await state.storage.get<Record<string, unknown>>("admin_session");
      const { owner_type: _dropped, ...rest } = record ?? {};
      await state.storage.put("admin_session", rest);
    });

    const res = await app.request(`/connect/github?session=${session}`, {}, env);
    expect(res.status).toBe(200);
    expect(formAction(await res.text())).toBe(
      `https://github.com/settings/apps/new?state=${session}`,
    );
  });

  it("rejects a session whose stored owner_type is neither value", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env, ORG, "organization");

    // Only the admin API writes this field and it validates it, so a third value
    // is a corrupt record, not an older session — normalizing it to "user" would
    // present a working page built from a record nobody wrote (security.md §5.1).
    await runInDurableObject(controlStub(), async (_i, state) => {
      const record = await state.storage.get<Record<string, unknown>>("admin_session");
      await state.storage.put("admin_session", { ...record, owner_type: "Organization" });
    });

    const page = await app.request(`/connect/github?session=${session}`, {}, env);
    expect(page.status).toBe(403);

    const callback = await app.request(
      `/connect/github/callback?code=validcode&state=${session}`,
      {},
      env,
    );
    expect(callback.status).toBe(403);
  });

  it("names the expected owner on the page so the operator can see the target account", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env, ORG, "organization");

    const res = await app.request(`/connect/github?session=${session}`, {}, env);
    expect(await res.text()).toContain(ORG);
  });
});

// --- GET /connect/github/callback ---

describe("GET /connect/github/callback", () => {
  it("returns 403 and does not call GitHub when the state does not match a session", async () => {
    const github = successClient();
    const app = makeApp({ githubClient: github });
    const env = makeEnv();
    await issueSession(app, env);

    const res = await app.request(
      `/connect/github/callback?code=some-code&state=not-a-session`,
      {},
      env,
    );
    expect(res.status).toBe(403);
    expect(github).not.toHaveBeenCalled();
  });

  it("exchanges a valid code and stores the encrypted credential in the DO", async () => {
    const github = successClient();
    const app = makeApp({ githubClient: github });
    const env = makeEnv();
    const session = await issueSession(app, env);

    const res = await app.request(
      `/connect/github/callback?code=valid-code&state=${session}`,
      {},
      env,
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Setup Complete");
    expect(github).toHaveBeenCalledOnce();

    const storedSecret = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<string>("webhook_secret:github"),
    );
    expect(storedSecret).toBeDefined();
    expect(await decrypt(TEST_ENC_KEY, storedSecret!)).toBe(MOCK_WEBHOOK_SECRET);

    const storedAppId = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<string>("app_credential_app_id"),
    );
    expect(await decrypt(TEST_ENC_KEY, storedAppId!)).toBe(String(MOCK_APP_ID));
  });

  it("stores the webhook secret so the ingress verifies signatures with it", async () => {
    const rotated = `rotated-secret-${Date.now()}`;
    const github = vi.fn().mockResolvedValue({
      ok: true,
      data: { ...mockConversionResponse, webhook_secret: rotated },
    });
    const app = makeApp({ githubClient: github });
    const env = makeEnv();
    const session = await issueSession(app, env);

    const cbRes = await app.request(
      `/connect/github/callback?code=valid-code&state=${session}`,
      {},
      env,
    );
    expect(cbRes.status).toBe(200);

    const ingressApp = new Hono<{ Bindings: Env }>();
    ingressApp.route("/", createIngressRouter());

    const body = JSON.stringify({
      action: "opened",
      number: 7,
      pull_request: { number: 7, html_url: "https://github.com/speria-jp/example/pull/7" },
      repository: { id: 123456, full_name: "speria-jp/example" },
    });
    const sign = async (secret: string): Promise<string> => {
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
      return `sha256=${Array.from(new Uint8Array(sig))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")}`;
    };
    const req = new Request("https://example.com/webhook/github", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "pull_request",
        "X-GitHub-Delivery": `connect-int-${Date.now()}`,
        "X-Hub-Signature-256": await sign(rotated),
      },
      body,
    });
    const okRes = await ingressApp.request(req, undefined, env);
    expect(okRes.status).toBe(200);
  });

  it("invalidates the session on success (re-callback and re-entry are rejected)", async () => {
    const github = successClient();
    const app = makeApp({ githubClient: github });
    const env = makeEnv();
    const session = await issueSession(app, env);

    const firstCb = await app.request(
      `/connect/github/callback?code=valid-code&state=${session}`,
      {},
      env,
    );
    expect(firstCb.status).toBe(200);

    // Re-entry with the same session is rejected
    const pageRes = await app.request(`/connect/github?session=${session}`, {}, env);
    expect(pageRes.status).toBe(403);

    // Re-callback with the same session is rejected and no code exchange happens
    const secondCb = await app.request(
      `/connect/github/callback?code=another-code&state=${session}`,
      {},
      env,
    );
    expect(secondCb.status).toBe(403);
    expect(github).toHaveBeenCalledOnce();
  });

  it("shows an error, stores nothing, and keeps the session on a code-exchange failure", async () => {
    const github = failClient();
    const app = makeApp({ githubClient: github });
    const env = makeEnv();
    const session = await issueSession(app, env);

    const failRes = await app.request(
      `/connect/github/callback?code=bad-code&state=${session}`,
      {},
      env,
    );
    expect(failRes.status).toBe(502);
    expect(await failRes.text()).toContain("Error");

    // The session is NOT invalidated: a retry within the TTL succeeds
    const goodClient = successClient();
    const retryApp = makeApp({ githubClient: goodClient });
    const retryRes = await retryApp.request(
      `/connect/github/callback?code=valid-code&state=${session}`,
      {},
      env,
    );
    expect(retryRes.status).toBe(200);
    expect(goodClient).toHaveBeenCalledOnce();
  });

  it("overwrites the credential on a new session (rotation; no completed-state rejection)", async () => {
    let clock = 2_000_000;
    const now = () => clock;
    const app = makeApp({ githubClient: successClient(), now });
    const env = makeEnv();

    const s1 = await issueSession(app, env);
    clock += 1000;
    const cb1 = await app.request(`/connect/github/callback?code=c1&state=${s1}`, {}, env);
    expect(cb1.status).toBe(200);
    const status1 = await getGithubStatus(app, env);
    expect(status1.app_created).toBe(true);
    const createdAt1 = status1.created_at;

    clock += 5000;
    const s2 = await issueSession(app, env);
    clock += 1000;
    const cb2 = await app.request(`/connect/github/callback?code=c2&state=${s2}`, {}, env);
    expect(cb2.status).toBe(200);
    const status2 = await getGithubStatus(app, env);
    expect(status2.app_created).toBe(true);

    // created_at advances on recreate (used by the CLI to detect completion)
    expect(status2.created_at).not.toBe(createdAt1);
  });
});

// --- owner verification (security.md §5.1) ---

describe("GET /connect/github/callback — App owner verification", () => {
  const ownerClient = (login: unknown) =>
    vi.fn().mockResolvedValue({
      ok: true,
      data: { ...mockConversionResponse, owner_login: login },
    });

  it("stores the credential when the App owner matches the session's expected owner", async () => {
    const github = ownerClient("speria-jp");
    const app = makeApp({ githubClient: github });
    const env = makeEnv();
    const session = await issueSession(app, env, "speria-jp");

    const res = await app.request(`/connect/github/callback?code=c&state=${session}`, {}, env);
    expect(res.status).toBe(200);

    const stored = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<string>("webhook_secret:github"),
    );
    expect(await decrypt(TEST_ENC_KEY, stored!)).toBe(MOCK_WEBHOOK_SECRET);
  });

  it("matches the owner case-insensitively (GitHub logins are case-insensitive)", async () => {
    const github = ownerClient("OctoCat");
    const app = makeApp({ githubClient: github });
    const env = makeEnv();
    const session = await issueSession(app, env, "octocat");

    const res = await app.request(`/connect/github/callback?code=c&state=${session}`, {}, env);
    expect(res.status).toBe(200);
  });

  it("returns 403 and stores nothing when the App owner differs", async () => {
    // Seed a working credential first, then attempt a takeover under a different owner
    const good = makeApp({ githubClient: ownerClient("legit-owner") });
    const env = makeEnv();
    const goodSession = await issueSession(good, env, "legit-owner");
    expect(
      (await good.request(`/connect/github/callback?code=c&state=${goodSession}`, {}, env)).status,
    ).toBe(200);
    const before = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<string>("webhook_secret:github"),
    );
    const pemBefore = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<string>("app_credential_pem"),
    );

    const attacker = makeApp({ githubClient: ownerClient("attacker") });
    const session = await issueSession(attacker, env, "legit-owner");
    const res = await attacker.request(
      `/connect/github/callback?code=stolen&state=${session}`,
      {},
      env,
    );
    expect(res.status).toBe(403);

    // The previously stored credential is untouched
    const after = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<string>("webhook_secret:github"),
    );
    const pemAfter = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<string>("app_credential_pem"),
    );
    expect(after).toBe(before);
    expect(pemAfter).toBe(pemBefore);
  });

  it("names the expected owner on the mismatch page so the operator can correct it", async () => {
    const app = makeApp({ githubClient: ownerClient("wrong-account") });
    const env = makeEnv();
    const session = await issueSession(app, env, "expected-account");

    const res = await app.request(`/connect/github/callback?code=c&state=${session}`, {}, env);
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).toContain("expected-account");
  });

  it("does not invalidate the session on mismatch (the flow can be retried)", async () => {
    const env = makeEnv();
    const mismatch = makeApp({ githubClient: ownerClient("wrong-account") });
    const session = await issueSession(mismatch, env, "right-account");

    expect(
      (await mismatch.request(`/connect/github/callback?code=c&state=${session}`, {}, env)).status,
    ).toBe(403);

    // Same session, now with an App created under the right account
    const retryClient = ownerClient("right-account");
    const retry = makeApp({ githubClient: retryClient });
    const retryRes = await retry.request(
      `/connect/github/callback?code=c2&state=${session}`,
      {},
      env,
    );
    expect(retryRes.status).toBe(200);
    expect(retryClient).toHaveBeenCalledOnce();
  });

  it("treats a conversion response with no usable owner login as a failed exchange", async () => {
    const env = makeEnv();
    for (const login of [undefined, null, 123, "", "bad owner"]) {
      const app = makeApp({ githubClient: ownerClient(login) });
      const session = await issueSession(app, env, "octocat");
      const res = await app.request(`/connect/github/callback?code=c&state=${session}`, {}, env);
      expect(res.status, `owner_login: ${String(login)}`).not.toBe(200);
    }
  });

  it("treats a session stored without an expected owner as invalid (fail-closed)", async () => {
    const app = makeApp({ githubClient: successClient() });
    const env = makeEnv();
    const session = await issueSession(app, env);

    // Simulate a session written by a Worker that predates owner binding
    await runInDurableObject(controlStub(), async (_i, state) => {
      const rec = await state.storage.get<Record<string, unknown>>("admin_session");
      const { expected_owner: _omitted, ...rest } = rec ?? {};
      await state.storage.put("admin_session", rest);
    });

    const pageRes = await app.request(`/connect/github?session=${session}`, {}, env);
    expect(pageRes.status).toBe(403);

    const cbRes = await app.request(`/connect/github/callback?code=c&state=${session}`, {}, env);
    expect(cbRes.status).toBe(403);
  });
});

// --- response hygiene (security.md §5.2) ---

const expectCommonHeaders = (res: Response, label: string): void => {
  expect(res.headers.get("Cache-Control"), label).toBe("no-store");
  expect(res.headers.get("Referrer-Policy"), label).toBe("no-referrer");
  expect(res.headers.get("X-Content-Type-Options"), label).toBe("nosniff");
  expect(res.headers.get("Content-Security-Policy"), label).toContain("default-src 'none'");
};

describe("connect response hygiene", () => {
  it("sets no-store / no-referrer / nosniff / CSP on the entry page", async () => {
    const app = makeApp({});
    const env = makeEnv();
    const session = await issueSession(app, env);

    const res = await app.request(`/connect/github?session=${session}`, {}, env);
    expect(res.status).toBe(200);
    expectCommonHeaders(res, "entry page");
    // The page POSTs the manifest cross-origin to github.com, so that one target
    // is allowed and nothing else is
    expect(res.headers.get("Content-Security-Policy")).toContain("form-action https://github.com");
  });

  it("sets the same headers on the success, error, and owner-mismatch pages", async () => {
    const env = makeEnv();

    const okApp = makeApp({ githubClient: successClient() });
    const okSession = await issueSession(okApp, env);
    const okRes = await okApp.request(
      `/connect/github/callback?code=c&state=${okSession}`,
      {},
      env,
    );
    expect(okRes.status).toBe(200);
    expectCommonHeaders(okRes, "success page");

    const errApp = makeApp({ githubClient: failClient() });
    const errSession = await issueSession(errApp, env);
    const errRes = await errApp.request(
      `/connect/github/callback?code=bad&state=${errSession}`,
      {},
      env,
    );
    expect(errRes.status).toBe(502);
    expectCommonHeaders(errRes, "error page");

    const mismatchApp = makeApp({
      githubClient: vi.fn().mockResolvedValue({
        ok: true,
        data: { ...mockConversionResponse, owner_login: "someone-else" },
      }),
    });
    const mismatchSession = await issueSession(mismatchApp, env, "expected-owner");
    const mismatchRes = await mismatchApp.request(
      `/connect/github/callback?code=c&state=${mismatchSession}`,
      {},
      env,
    );
    expect(mismatchRes.status).toBe(403);
    expectCommonHeaders(mismatchRes, "owner mismatch page");
    // Only the entry page needs to submit a form
    expect(mismatchRes.headers.get("Content-Security-Policy")).toContain("form-action 'none'");
  });
});

// --- session lifecycle and code handling ---

describe("connect session lifecycle and code handling", () => {
  it("deletes an expired session record instead of leaving it at rest", async () => {
    let clock = 5_000_000;
    const app = makeApp({ now: () => clock });
    const env = makeEnv();
    const session = await issueSession(app, env);

    expect(
      await runInDurableObject(controlStub(), (_i, state) => state.storage.get("admin_session")),
    ).toBeDefined();

    clock += 10 * 60 * 1000 + 1;
    const res = await app.request(`/connect/github?session=${session}`, {}, env);
    expect(res.status).toBe(403);

    // clearAdminSession only runs on a successful callback, so without this an
    // abandoned flow left its nonce in storage forever
    expect(
      await runInDurableObject(controlStub(), (_i, state) => state.storage.get("admin_session")),
    ).toBeUndefined();
  });

  it("rejects a malformed code with 400 without calling GitHub", async () => {
    const github = successClient();
    const app = makeApp({ githubClient: github });
    const env = makeEnv();
    const session = await issueSession(app, env);

    // Hono hands back a percent-decoded value, so these used to reshape the
    // api.github.com URL the worker POSTed to
    for (const code of ["../../../orgs/evil", "abc?x=1", "abc#frag", "a/b"]) {
      const res = await app.request(
        `/connect/github/callback?code=${encodeURIComponent(code)}&state=${session}`,
        {},
        env,
      );
      expect(res.status, code).toBe(400);
    }
    expect(github).not.toHaveBeenCalled();
  });

  it("does not put the upstream response body in the error page", async () => {
    const hostile = vi.fn().mockResolvedValue({
      ok: false,
      status: 422,
      error: "<script>alert(document.domain)</script>",
    });
    const app = makeApp({ githubClient: hostile });
    const env = makeEnv();
    const session = await issueSession(app, env);

    const res = await app.request(
      `/connect/github/callback?code=validcode&state=${session}`,
      {},
      env,
    );

    expect(res.status).toBe(502);
    const body = await res.text();
    expect(body).not.toContain("<script>");
    expect(body).not.toContain("alert(document.domain)");
    expect(body).toContain("422");
  });
});

// --- The production GitHub client ---
//
// Every test above injects `githubClient`, so nothing else in this file ever
// constructs the real code-exchange request. `redirect: "error"` — defined by the
// Fetch standard, rejected by workerd — reached a deployment that way, and threw
// before a byte left the Worker, so every exchange failed with "HTTP 0".
describe("code-exchange request", () => {
  it("is one the Workers runtime accepts", () => {
    expect(
      () =>
        new Request(
          "https://api.github.com/app-manifests/abc/conversions",
          MANIFEST_CONVERSION_INIT,
        ),
    ).not.toThrow();
  });

  it("does not follow a redirect out of api.github.com", () => {
    // "manual" hands the 3xx back as a response, which the client reports as a
    // failed exchange; "follow" would chase it to whatever host it names.
    expect(MANIFEST_CONVERSION_INIT.redirect).toBe("manual");
    expect(new Request("https://api.github.com/x", MANIFEST_CONVERSION_INIT).redirect).toBe(
      "manual",
    );
  });
});

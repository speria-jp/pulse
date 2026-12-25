/**
 * Tests for the admin API router (`/admin/*`).
 * Covers the "admin API auth", "POST /admin/sessions", "GET /admin/status",
 * "GET /admin/sources/:source/status", "PUT /admin/sources/:source/secret" and
 * "Inbox definitions" sections of testcases/setup.md.
 *
 * Auth is a long-lived Bearer token (ADMIN_TOKEN). DO-backed behavior (session
 * storage, secret storage + ingress verification) is tested against the real
 * InboxDO; response shape / validation is tested with an injected env + mock DO.
 */
import { env as testEnv, runInDurableObject } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  InboxConfigSchema,
  InboxDefinitionListResponseSchema,
  type DeleteInboxDefinitionResponse,
  type PutInboxDefinitionResponse,
} from "@pulse/shared";
import { createAdminRouter } from "./admin.js";
import { createIngressRouter } from "./ingress.js";
import { decrypt } from "./crypto.js";
import type { InboxDO } from "./inbox-do.js";
import { resetRoutingCache } from "./routing.js";
import { buildScheduleEnvelope } from "./schedule.js";

const TEST_ADMIN_TOKEN = "test-admin-token-12345678";
const TEST_ENC_KEY = "test-encryption-key-32chars-xxxx";
const SESSION_TTL_MS = 10 * 60 * 1000;

const authHeader = (): Record<string, string> => ({
  Authorization: `Bearer ${TEST_ADMIN_TOKEN}`,
});

// --- Real-DO env (session storage, secret storage) ---

type AdminEnv = {
  INBOX: DurableObjectNamespace<InboxDO>;
  ADMIN_TOKEN: string;
  ENCRYPTION_KEY: string;
  DEPLOY_ID?: string;
};

const makeRealEnv = (overrides: Partial<AdminEnv> = {}): AdminEnv => ({
  INBOX: testEnv.INBOX,
  ADMIN_TOKEN: TEST_ADMIN_TOKEN,
  ENCRYPTION_KEY: TEST_ENC_KEY,
  DEPLOY_ID: "deploy-abc-123",
  ...overrides,
});

const makeAdminApp = (): Hono<{ Bindings: AdminEnv }> => {
  const app = new Hono<{ Bindings: AdminEnv }>();
  app.route("/admin", createAdminRouter());
  return app;
};

const controlStub = (): DurableObjectStub<InboxDO> =>
  testEnv.INBOX.get(testEnv.INBOX.idFromName("default"));

// --- Mock DO stub (response-shape / validation unit tests) ---

const makeMockDoStub = (
  overrides: {
    appCreated?: boolean;
    createdAt?: number | null;
    encryptedSecret?: string | null;
  } = {},
) => ({
  getGithubAppStatus: vi.fn().mockResolvedValue({
    app_created: overrides.appCreated ?? false,
    created_at: overrides.createdAt ?? null,
  }),
  saveWebhookSecret: vi.fn().mockResolvedValue(undefined),
  getEncryptedWebhookSecret: vi.fn().mockResolvedValue(overrides.encryptedSecret ?? null),
});

type MockDoStub = ReturnType<typeof makeMockDoStub>;

const makeMockEnv = (stub: MockDoStub, overrides: Partial<Record<keyof AdminEnv, unknown>> = {}) =>
  ({
    INBOX: {
      idFromName: vi.fn().mockReturnValue("mock-id"),
      get: vi.fn().mockReturnValue(stub),
    },
    ADMIN_TOKEN: TEST_ADMIN_TOKEN,
    ENCRYPTION_KEY: TEST_ENC_KEY,
    DEPLOY_ID: "deploy-abc-123",
    ...overrides,
  }) as unknown as AdminEnv;

// --- admin API auth ---

describe("admin API auth (/admin/* common)", () => {
  it("processes the request when the Bearer token matches ADMIN_TOKEN", async () => {
    const app = makeAdminApp();
    const res = await app.request("/admin/status", { headers: authHeader() }, makeRealEnv());
    expect(res.status).toBe(200);
  });

  it("returns 401 when the Authorization header is missing", async () => {
    const app = makeAdminApp();
    const res = await app.request("/admin/status", {}, makeRealEnv());
    expect(res.status).toBe(401);
  });

  it("returns 401 when the Authorization header is not a Bearer token", async () => {
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/status",
      { headers: { Authorization: `Basic ${TEST_ADMIN_TOKEN}` } },
      makeRealEnv(),
    );
    expect(res.status).toBe(401);
  });

  it("returns 401 when the token does not match", async () => {
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/status",
      { headers: { Authorization: "Bearer wrong-token" } },
      makeRealEnv(),
    );
    expect(res.status).toBe(401);
  });

  it("does not accept a token passed in the query string", async () => {
    const app = makeAdminApp();
    const res = await app.request(`/admin/status?token=${TEST_ADMIN_TOKEN}`, {}, makeRealEnv());
    expect(res.status).toBe(401);
  });
});

// --- POST /admin/sessions ---

// The expected App owner is bound to the session (security.md §5.1), so every
// session request carries it.
const sessionRequest = (body: unknown = { expected_owner: "octocat" }): RequestInit => ({
  method: "POST",
  headers: { ...authHeader(), "Content-Type": "application/json" },
  body: typeof body === "string" ? body : JSON.stringify(body),
});

const storedOwnerType = async (): Promise<string | undefined> =>
  (
    await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<{ owner_type?: string }>("admin_session"),
    )
  )?.owner_type;

describe("POST /admin/sessions", () => {
  it("returns a session nonce with an expiry and stores it in the DO (10-minute TTL)", async () => {
    const app = makeAdminApp();
    const before = Date.now();
    const res = await app.request("/admin/sessions", sessionRequest(), makeRealEnv());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { session: string; expires_at: string };

    // 256-bit random hex
    expect(body.session).toMatch(/^[0-9a-f]{64}$/);

    const expiresAt = Date.parse(body.expires_at);
    expect(Number.isNaN(expiresAt)).toBe(false);
    expect(expiresAt).toBeGreaterThanOrEqual(before + SESSION_TTL_MS - 2000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + SESSION_TTL_MS + 2000);

    const stored = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<{ value: string; expires_at: number }>("admin_session"),
    );
    expect(stored?.value).toBe(body.session);
    expect(stored?.expires_at).toBe(expiresAt);
  });

  it("invalidates the previous session when a new one is issued (single active session)", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();

    const first = (await (await app.request("/admin/sessions", sessionRequest(), env)).json()) as {
      session: string;
    };
    const second = (await (await app.request("/admin/sessions", sessionRequest(), env)).json()) as {
      session: string;
    };

    expect(first.session).not.toBe(second.session);

    const stored = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<{ value: string }>("admin_session"),
    );
    expect(stored?.value).toBe(second.session);
    expect(stored?.value).not.toBe(first.session);
  });

  it("stores the expected owner with the session and keeps it out of the response", async () => {
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/sessions",
      sessionRequest({ expected_owner: "Speria-JP" }),
      makeRealEnv(),
    );
    expect(res.status).toBe(200);

    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).toSorted()).toEqual(["expires_at", "session"]);

    const stored = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<{ expected_owner: string }>("admin_session"),
    );
    // Stored verbatim; the comparison at callback time is case-insensitive
    expect(stored?.expected_owner).toBe("Speria-JP");
  });

  it("rejects a missing, non-string, or empty expected_owner with 400 and issues no session", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();

    // Clear any session left by an earlier test in this isolate
    await runInDurableObject(controlStub(), (_i, state) => state.storage.delete("admin_session"));

    for (const body of [{}, { expected_owner: 123 }, { expected_owner: "" }, "not json"]) {
      const res = await app.request("/admin/sessions", sessionRequest(body), env);
      expect(res.status, `body: ${JSON.stringify(body)}`).toBe(400);
      const err = (await res.json()) as { code: string };
      expect(err.code).toBe("invalid_request");
    }

    const stored = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get("admin_session"),
    );
    expect(stored).toBeUndefined();
  });

  it("stores the owner type with the session, defaulting to user when omitted", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();

    for (const ownerType of ["user", "organization"] as const) {
      const res = await app.request(
        "/admin/sessions",
        sessionRequest({ expected_owner: "speria-jp", owner_type: ownerType }),
        env,
      );
      expect(res.status).toBe(200);
      expect(await storedOwnerType()).toBe(ownerType);
    }

    // Omitted: a CLI that predates the field means the personal endpoint
    const res = await app.request(
      "/admin/sessions",
      sessionRequest({ expected_owner: "octocat" }),
      env,
    );
    expect(res.status).toBe(200);
    expect(await storedOwnerType()).toBe("user");
  });

  it("rejects an owner_type outside user / organization with 400 and issues no session", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();

    await runInDurableObject(controlStub(), (_i, state) => state.storage.delete("admin_session"));

    for (const ownerType of ["User", "Organization", "org", "", 1, null]) {
      const res = await app.request(
        "/admin/sessions",
        sessionRequest({ expected_owner: "octocat", owner_type: ownerType }),
        env,
      );
      expect(res.status, `owner_type: ${JSON.stringify(ownerType)}`).toBe(400);
    }

    const stored = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get("admin_session"),
    );
    expect(stored).toBeUndefined();
  });

  it("rejects a malformed GitHub login with 400", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();

    const malformed = [
      "-octocat", // leading hyphen
      "octocat-", // trailing hyphen
      "octo--cat", // consecutive hyphens
      "octo cat", // space
      "octo_cat", // underscore
      "octo/cat", // path separator
      "a".repeat(40), // over 39 characters
    ];

    for (const owner of malformed) {
      const res = await app.request(
        "/admin/sessions",
        sessionRequest({ expected_owner: owner }),
        env,
      );
      expect(res.status, `owner: ${owner}`).toBe(400);
    }
  });
});

// --- GET /admin/status ---

describe("GET /admin/status", () => {
  it("returns the injected DEPLOY_ID", async () => {
    const stub = makeMockDoStub();
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/status",
      { headers: authHeader() },
      makeMockEnv(stub, { DEPLOY_ID: "deploy-xyz-999" }),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { deploy_id: string | null };
    expect(body).toEqual({ deploy_id: "deploy-xyz-999", inbox_definitions: true });
  });

  it("returns deploy_id: null when DEPLOY_ID is not set", async () => {
    const stub = makeMockDoStub();
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/status",
      { headers: authHeader() },
      makeMockEnv(stub, { DEPLOY_ID: undefined }),
    );
    const body = (await res.json()) as { deploy_id: string | null };
    expect(body).toEqual({ deploy_id: null, inbox_definitions: true });
  });
});

// --- GET /admin/sources/github/status ---

describe("GET /admin/sources/github/status", () => {
  it("returns { app_created: false, created_at: null } when the App is not created", async () => {
    const stub = makeMockDoStub({ appCreated: false, createdAt: null });
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/sources/github/status",
      { headers: authHeader() },
      makeMockEnv(stub),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { app_created: boolean; created_at: string | null };
    expect(body).toMatchObject({ app_created: false, created_at: null });
  });

  it("returns { app_created: true, created_at } after a successful callback", async () => {
    const createdAt = Date.parse("2026-07-21T00:00:00.000Z");
    const stub = makeMockDoStub({ appCreated: true, createdAt });
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/sources/github/status",
      { headers: authHeader() },
      makeMockEnv(stub),
    );
    const body = (await res.json()) as { app_created: boolean; created_at: string | null };
    expect(body.app_created).toBe(true);
    expect(body.created_at).toBe("2026-07-21T00:00:00.000Z");
  });

  it("does not include credentials or encrypted data in the response", async () => {
    const stub = makeMockDoStub({ appCreated: true, createdAt: Date.now() });
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/sources/github/status",
      { headers: authHeader() },
      makeMockEnv(stub),
    );
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body).toSorted()).toEqual([
      "app_created",
      "created_at",
      "secret_configured",
      "secret_decryptable",
    ]);
  });
});

// --- GET /admin/sources/:source/status — secret health (security.md §6.1) ---

// A mismatched ENCRYPTION_KEY is invisible in every other field: app_created and
// created_at live in DO storage, which a key change does not touch, so the instance
// reports itself provisioned while every webhook fails on the decrypt.
const clearStoredSecrets = async (): Promise<void> => {
  await runInDurableObject(controlStub(), async (_instance, state) => {
    await state.storage.delete(["webhook_secret:github", "webhook_secret:sentry"]);
  });
};

const storeSecret = async (source: string, secret: string, encKey: string): Promise<void> => {
  const res = await makeAdminApp().request(
    `/admin/sources/${source}/secret`,
    {
      method: "PUT",
      headers: { ...authHeader(), "Content-Type": "application/json" },
      body: JSON.stringify({ secret }),
    },
    makeRealEnv({ ENCRYPTION_KEY: encKey }),
  );
  expect(res.status).toBe(200);
};

describe("GET /admin/sources/:source/status — secret health", () => {
  const OTHER_ENC_KEY = "a-completely-different-key-32chr!";

  type SecretStatus = {
    secret_configured: boolean;
    secret_decryptable: boolean;
    app_created?: boolean;
    created_at?: string | null;
  };

  const readStatus = async (source: string, encKey: string): Promise<SecretStatus> => {
    const res = await makeAdminApp().request(
      `/admin/sources/${source}/status`,
      { headers: authHeader() },
      makeRealEnv({ ENCRYPTION_KEY: encKey }),
    );
    expect(res.status).toBe(200);
    return (await res.json()) as SecretStatus;
  };

  it("reports both false when no secret is stored", async () => {
    await clearStoredSecrets();
    const status = await readStatus("github", TEST_ENC_KEY);
    expect(status.secret_configured).toBe(false);
    expect(status.secret_decryptable).toBe(false);
  });

  it("reports both true for a secret stored under the live key", async () => {
    await clearStoredSecrets();
    await storeSecret("github", "webhook-secret-value", TEST_ENC_KEY);
    const status = await readStatus("github", TEST_ENC_KEY);
    expect(status.secret_configured).toBe(true);
    expect(status.secret_decryptable).toBe(true);
  });

  it("reports configured but not decryptable when the deployed key changed", async () => {
    await clearStoredSecrets();
    await storeSecret("github", "webhook-secret-value", TEST_ENC_KEY);

    const status = await readStatus("github", OTHER_ENC_KEY);
    expect(status.secret_configured).toBe(true);
    expect(status.secret_decryptable).toBe(false);
    // 200, not a 500 from the throwing decrypt
  });

  it("does not leak the decrypted secret into the response", async () => {
    await clearStoredSecrets();
    const secret = "unmistakable-plaintext-marker";
    await storeSecret("github", secret, TEST_ENC_KEY);

    const res = await makeAdminApp().request(
      "/admin/sources/github/status",
      { headers: authHeader() },
      makeRealEnv(),
    );
    expect(await res.text()).not.toContain(secret);
  });

  it("answers per source, so one readable and one not is reported as such", async () => {
    await clearStoredSecrets();
    await storeSecret("github", "gh-secret", TEST_ENC_KEY);
    await storeSecret("sentry", "sentry-secret", OTHER_ENC_KEY);

    const github = await readStatus("github", TEST_ENC_KEY);
    const sentry = await readStatus("sentry", TEST_ENC_KEY);
    expect([github.secret_configured, github.secret_decryptable]).toEqual([true, true]);
    expect([sentry.secret_configured, sentry.secret_decryptable]).toEqual([true, false]);
  });

  it("omits the GitHub-only fields for other sources", async () => {
    await clearStoredSecrets();
    const status = await readStatus("sentry", TEST_ENC_KEY);
    expect(Object.keys(status).toSorted()).toEqual(["secret_configured", "secret_decryptable"]);
  });

  it("returns 404 for a source that is not in the adapter registry", async () => {
    for (const source of ["nope", "constructor"]) {
      const res = await makeAdminApp().request(
        `/admin/sources/${source}/status`,
        { headers: authHeader() },
        makeRealEnv(),
      );
      expect(res.status, source).toBe(404);
    }
  });
});

// --- PUT /admin/sources/:source/secret ---

const signBody = async (secret: string, body: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
};

const makeSignedWebhookRequest = async (secret: string, deliveryId: string): Promise<Request> => {
  const body = JSON.stringify({
    action: "opened",
    number: 7,
    pull_request: { number: 7, html_url: "https://github.com/speria-jp/example/pull/7" },
    repository: { id: 123456, full_name: "speria-jp/example" },
  });
  return new Request("https://example.com/webhook/github", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": deliveryId,
      "X-Hub-Signature-256": await signBody(secret, body),
    },
    body,
  });
};

describe("PUT /admin/sources/:source/secret", () => {
  it("returns 400 when the secret is missing", async () => {
    const stub = makeMockDoStub();
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/sources/sentry/secret",
      {
        method: "PUT",
        headers: { ...authHeader(), "Content-Type": "application/json" },
        body: "{}",
      },
      makeMockEnv(stub),
    );
    expect(res.status).toBe(400);
    expect(stub.saveWebhookSecret).not.toHaveBeenCalled();
  });

  it("returns 400 when the secret is empty", async () => {
    const stub = makeMockDoStub();
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/sources/sentry/secret",
      {
        method: "PUT",
        headers: { ...authHeader(), "Content-Type": "application/json" },
        body: JSON.stringify({ secret: "" }),
      },
      makeMockEnv(stub),
    );
    expect(res.status).toBe(400);
    expect(stub.saveWebhookSecret).not.toHaveBeenCalled();
  });

  it("encrypts and stores the secret under webhook_secret:{source}; ingress verifies with it", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();
    const secret = `sentry-secret-${Date.now()}`;

    const res = await app.request(
      "/admin/sources/sentry/secret",
      {
        method: "PUT",
        headers: { ...authHeader(), "Content-Type": "application/json" },
        body: JSON.stringify({ secret }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; source: string };
    expect(body).toEqual({ ok: true, source: "sentry" });

    // Stored encrypted under the per-source key
    const stored = await runInDurableObject(controlStub(), (_i, state) =>
      state.storage.get<string>("webhook_secret:sentry"),
    );
    expect(stored).toBeDefined();
    expect(await decrypt(TEST_ENC_KEY, stored!)).toBe(secret);
  });

  it("replaces the github secret so the webhook ingress verifies with the new value (idempotent)", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();
    const secret = `github-secret-${Date.now()}`;

    const res = await app.request(
      "/admin/sources/github/secret",
      {
        method: "PUT",
        headers: { ...authHeader(), "Content-Type": "application/json" },
        body: JSON.stringify({ secret }),
      },
      env,
    );
    expect(res.status).toBe(200);

    const ingressApp = new Hono<{ Bindings: AdminEnv }>();
    ingressApp.route("/", createIngressRouter());

    const okReq = await makeSignedWebhookRequest(secret, `admin-secret-ok-${Date.now()}`);
    const okRes = await ingressApp.request(okReq, undefined, env);
    expect(okRes.status).toBe(200);

    const ngReq = await makeSignedWebhookRequest("other-secret", `admin-secret-ng-${Date.now()}`);
    const ngRes = await ingressApp.request(ngReq, undefined, env);
    expect(ngRes.status).toBe(401);
  });
});

// --- response hygiene (security.md §5.2) ---

describe("admin API response hygiene", () => {
  it("sets no-store and nosniff on every /admin/* response, including a 401", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();

    const responses = [
      await app.request("/admin/status", { headers: authHeader() }, env),
      await app.request("/admin/sessions", sessionRequest(), env),
      await app.request("/admin/sources/github/status", { headers: authHeader() }, env),
      await app.request("/admin/inboxes", { headers: authHeader() }, env),
      // unauthenticated: the 401 must not be cacheable either
      await app.request("/admin/status", {}, env),
    ];

    expect(responses.map((r) => r.status)).toEqual([200, 200, 200, 200, 401]);
    for (const res of responses) {
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });
});

// --- source validation (api.md §4) ---

const putSecret = (source: string, secret: string): RequestInit => ({
  method: "PUT",
  headers: { ...authHeader(), "Content-Type": "application/json" },
  body: JSON.stringify({ secret }),
});

describe("PUT /admin/sources/:source/secret — source validation", () => {
  it("returns 404 for a source that is not in the adapter registry", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();

    // A typo used to return 200 and store an unreadable webhook_secret:<typo>,
    // while the real source kept answering 503
    for (const source of ["sentrey", "githbu", "not-a-real-source", "../pwn"]) {
      const res = await app.request(
        `/admin/sources/${encodeURIComponent(source)}/secret`,
        putSecret(source, "s3cret"),
        env,
      );
      expect(res.status, source).toBe(404);
    }

    // The registered ones still work
    const ok = await app.request(
      "/admin/sources/sentry/secret",
      putSecret("sentry", "s3cret"),
      env,
    );
    expect(ok.status).toBe(200);
  });

  it("returns 400 for a secret longer than 4096 characters", async () => {
    const app = makeAdminApp();
    const res = await app.request(
      "/admin/sources/sentry/secret",
      putSecret("sentry", "x".repeat(4097)),
      makeRealEnv(),
    );
    expect(res.status).toBe(400);
  });
});

// --- Bearer scheme parsing (RFC 7235 §2.1) ---

const withAuth = (value: string): RequestInit => ({ headers: { Authorization: value } });

describe("Bearer scheme parsing", () => {
  it("accepts the scheme case-insensitively", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();

    for (const scheme of ["Bearer", "bearer", "BEARER", "BeArEr"]) {
      const res = await app.request(
        "/admin/status",
        withAuth(`${scheme} ${TEST_ADMIN_TOKEN}`),
        env,
      );
      expect(res.status, scheme).toBe(200);
    }
    // A tab separator is also a valid RFC 7230 delimiter
    expect(
      (await app.request("/admin/status", withAuth(`Bearer\t${TEST_ADMIN_TOKEN}`), env)).status,
    ).toBe(200);
  });

  it("still rejects an empty token, another scheme, and a mismatch", async () => {
    const app = makeAdminApp();
    const env = makeRealEnv();

    for (const value of [
      "Bearer",
      "Bearer ",
      "Bearer   ",
      `Basic ${TEST_ADMIN_TOKEN}`,
      "Bearer wrong-token",
      TEST_ADMIN_TOKEN,
    ]) {
      const res = await app.request("/admin/status", withAuth(value), env);
      expect(res.status, JSON.stringify(value)).toBe(401);
    }
  });
});

// --- POST /admin/inboxes/:inbox/schedules/:name/trigger ---

const TRIGGER_ROUTING = {
  inboxes: {
    "manual-trigger": {
      schedules: {
        weekly_report: { cron: "0 0 * * 1", timezone: "UTC", data: { prompt: "summarize" } },
      },
    },
    "manual-plain": { subscribe: [{ source: "github", event_types: ["*"] }] },
  },
};
const TRIGGER_NOW = Date.parse("2026-12-22T03:04:05.678Z");

const makeTriggerApp = (): Hono<{ Bindings: AdminEnv }> => {
  const app = new Hono<{ Bindings: AdminEnv }>();
  app.route("/admin", createAdminRouter({ now: () => TRIGGER_NOW }));
  return app;
};

const postTrigger = (path: string, env: AdminEnv, headers = authHeader()): Promise<Response> =>
  Promise.resolve(makeTriggerApp().request(path, { method: "POST", headers }, env));

type TriggerResponse = {
  inbox: string;
  schedule: string;
  event_id: string;
  scheduled_at: string;
};

const triggerEnv = (): AdminEnv => makeRealEnv();

describe("POST /admin/inboxes/:inbox/schedules/:name/trigger", () => {
  const path = "/admin/inboxes/manual-trigger/schedules/weekly_report/trigger";

  // The real default inbox holds the definitions the trigger reads (architecture.md §3.1)
  beforeAll(async () => {
    for (const [inbox, definition] of Object.entries(TRIGGER_ROUTING.inboxes)) {
      await controlStub().putInboxDefinition(inbox, null, InboxConfigSchema.parse(definition));
    }
  });

  // The mocked default inboxes answer revision 1, which the real one may also be at
  beforeEach(() => {
    resetRoutingCache();
  });

  it("enqueues a manual firing and returns 201 with its event id", async () => {
    const res = await postTrigger(path, triggerEnv());

    expect(res.status).toBe(201);
    const body = (await res.json()) as TriggerResponse;
    expect(body).toEqual({
      inbox: "manual-trigger",
      schedule: "weekly_report",
      event_id: expect.stringMatching(/^evt_/),
      scheduled_at: "2026-12-22T03:04:05Z",
    });

    const stub = testEnv.INBOX.get(testEnv.INBOX.idFromName("manual-trigger"));
    const event = await stub.getEvent(body.event_id);
    expect(event).toMatchObject({ source: "schedule", event_type: "weekly_report.fired" });
    expect(event!.source_event_id).toMatch(/^weekly_report:manual:[0-9a-f-]{36}$/);
    expect(JSON.parse(event!.subject)).toEqual({
      type: "schedule",
      name: "weekly_report",
      scheduled_at: "2026-12-22T03:04:05Z",
      trigger: "manual",
    });
  });

  it("stores a new event on every call", async () => {
    const first = (await (await postTrigger(path, triggerEnv())).json()) as TriggerResponse;
    const second = (await (await postTrigger(path, triggerEnv())).json()) as TriggerResponse;

    expect(second.event_id).not.toBe(first.event_id);
    const stub = testEnv.INBOX.get(testEnv.INBOX.idFromName("manual-trigger"));
    expect(await stub.getEvent(first.event_id)).not.toBeNull();
    expect(await stub.getEvent(second.event_id)).not.toBeNull();
  });

  it.each([
    ["an undeclared inbox", "missing", "weekly_report"],
    ["an undeclared schedule", "manual-trigger", "missing"],
    ["an inbox without schedules", "manual-plain", "weekly_report"],
    ["an inherited inbox key", "constructor", "weekly_report"],
    ["an inherited schedule key", "manual-trigger", "toString"],
  ])("returns 404 for %s without enqueueing", async (_label, inbox, name) => {
    const stub = {
      ...makeMockDoStub(),
      getRouting: vi
        .fn()
        .mockResolvedValue({ revision: 1, config: JSON.stringify(TRIGGER_ROUTING) }),
      enqueue: vi.fn(),
    };
    const env = makeMockEnv(stub);

    const res = await postTrigger(`/admin/inboxes/${inbox}/schedules/${name}/trigger`, env);

    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
    expect(stub.enqueue).not.toHaveBeenCalled();
  });

  it("fires a schedule as soon as it is written, and returns 404 once it is deleted", async () => {
    const removed = "/admin/inboxes/manual-removed/schedules/weekly_report/trigger";
    await controlStub().putInboxDefinition("manual-removed", null, {
      subscribe: [],
      schedules: { weekly_report: { cron: "0 0 * * 1", timezone: "UTC" } },
    });
    expect((await postTrigger(removed, triggerEnv())).status).toBe(201);

    await controlStub().deleteInboxDefinition("manual-removed");

    expect((await postTrigger(removed, triggerEnv())).status).toBe(404);
  });

  it("returns 401 without the admin token", async () => {
    const res = await postTrigger(path, triggerEnv(), {});
    expect(res.status).toBe(401);
  });
});

// --- inbox definitions (api.md §4) ---
//
// Against this test file's real default inbox, initialized from the Worker's routing
// binding (vitest.config.ts). Each test writes inboxes of its own.

const callInboxes = (path: string, init: RequestInit = { headers: authHeader() }) =>
  Promise.resolve(makeAdminApp().request(`/admin/inboxes${path}`, init, makeRealEnv()));

const putRaw = (inbox: string, body: string): Promise<Response> =>
  callInboxes(`/${inbox}`, {
    method: "PUT",
    headers: { ...authHeader(), "Content-Type": "application/json" },
    body,
  });

const putDefinition = (
  inbox: string,
  expectedRevision: number | null,
  definition: unknown,
): Promise<Response> =>
  putRaw(inbox, JSON.stringify({ expected_revision: expectedRevision, definition }));

const putOk = async (
  inbox: string,
  expectedRevision: number | null,
  definition: unknown,
): Promise<PutInboxDefinitionResponse> => {
  const res = await putDefinition(inbox, expectedRevision, definition);
  expect(res.status).toBe(200);
  return (await res.json()) as PutInboxDefinitionResponse;
};

const listDefinitions = async () =>
  InboxDefinitionListResponseSchema.parse(await (await callInboxes("")).json());

const githubAll = { subscribe: [{ source: "github", event_types: ["*"] }] };
const weeklyAt = (minute: number) => ({ cron: `${minute} 0 * * 1`, timezone: "UTC" });
const thirtySchedules = (prefix: string) =>
  Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`${prefix}${i}`, weeklyAt(i)]));

describe("/admin/inboxes", () => {
  it("lists the definitions the routing binding initialized, at revision 1", async () => {
    const list = await listDefinitions();

    expect(list.inboxes["default"]).toEqual({ revision: 1, definition: githubAll });
    expect(list.inboxes["retention-long"]).toEqual({
      revision: 1,
      definition: { subscribe: [], retention_seconds: 172800 },
    });
  });

  it("creates a definition with expected_revision null and reads it back", async () => {
    const definition = { subscribe: [{ source: "github", event_types: ["issues.*"] }] };

    const put = await putOk("admin-created", null, definition);

    expect(put).toEqual({
      inbox: "admin-created",
      revision: expect.any(Number),
      changed: true,
      schedule_count_before: expect.any(Number),
      schedule_count_after: expect.any(Number),
    });
    const read = await callInboxes("/admin-created");
    expect(read.status).toBe(200);
    expect(await read.json()).toEqual({
      inbox: "admin-created",
      revision: put.revision,
      definition,
    });
    expect((await listDefinitions()).revision).toBe(put.revision);
  });

  it("reads an omitted subscribe back as []", async () => {
    await putOk("admin-no-subscribe", null, { retention_seconds: 86400 });

    const read = (await (await callInboxes("/admin-no-subscribe")).json()) as {
      definition: unknown;
    };
    expect(read.definition).toEqual({ subscribe: [], retention_seconds: 86400 });
  });

  it("replaces a definition at its current revision", async () => {
    const first = await putOk("admin-replaced", null, githubAll);

    const second = await putOk("admin-replaced", first.revision, { subscribe: [] });

    expect(second.changed).toBe(true);
    expect(second.revision).toBeGreaterThan(first.revision);
    expect(await (await callInboxes("/admin-replaced")).json()).toEqual({
      inbox: "admin-replaced",
      revision: second.revision,
      definition: { subscribe: [] },
    });
  });

  it("returns 409 conflict for a stale revision, even for the current definition", async () => {
    const first = await putOk("admin-cas", null, githubAll);
    const second = await putOk("admin-cas", first.revision, { subscribe: [] });

    for (const expected of [null, first.revision]) {
      const res = await putDefinition("admin-cas", expected, { subscribe: [] });
      expect(res.status, String(expected)).toBe(409);
      expect(((await res.json()) as { code: string }).code).toBe("conflict");
    }
    expect(
      ((await (await callInboxes("/admin-cas")).json()) as { revision: number }).revision,
    ).toBe(second.revision);
  });

  it("returns changed: false for the current definition with its keys in another order", async () => {
    const created = await putOk("admin-same", null, { ...githubAll, retention_seconds: 86400 });
    const before = (await listDefinitions()).revision;

    const again = await putOk("admin-same", created.revision, {
      retention_seconds: 86400,
      ...githubAll,
    });

    expect(again).toMatchObject({ changed: false, revision: created.revision });
    expect((await listDefinitions()).revision).toBe(before);
  });

  it("reports the instance's schedule counts before and after a write and a delete", async () => {
    const put = await putOk("admin-scheduled", null, {
      schedules: { first: weeklyAt(0), second: weeklyAt(1) },
    });
    expect(put.schedule_count_after).toBe(put.schedule_count_before + 2);

    const res = await callInboxes("/admin-scheduled", { method: "DELETE", headers: authHeader() });
    const deleted = (await res.json()) as DeleteInboxDefinitionResponse;
    expect(deleted).toMatchObject({
      schedule_count_before: put.schedule_count_after,
      schedule_count_after: put.schedule_count_before,
    });
  });

  it.each([
    [
      "a schedule cron the schema rejects",
      JSON.stringify({
        expected_revision: null,
        definition: { schedules: { secret_name_x: { cron: "0 9 * *", timezone: "UTC" } } },
      }),
      "definition.schedules.*.cron",
      ["secret_name_x", "0 9 * *"],
    ],
    [
      "an invalid schedule name",
      JSON.stringify({
        expected_revision: null,
        definition: { schedules: { "Bad Name": weeklyAt(0) } },
      }),
      "definition.schedules.*",
      ["Bad Name"],
    ],
    [
      "a schedule data over the size limit",
      JSON.stringify({
        expected_revision: null,
        definition: {
          schedules: { job: { ...weeklyAt(0), data: { note_x: "x".repeat(5000) } } },
        },
      }),
      "definition.schedules.*.data",
      ["note_x", "job"],
    ],
    [
      "an unknown key in the definition",
      JSON.stringify({ expected_revision: null, definition: { junk_key_x: 1 } }),
      "definition",
      ["junk_key_x"],
    ],
    [
      "a missing expected_revision",
      JSON.stringify({ definition: githubAll }),
      "expected_revision",
      [],
    ],
    ["a body that is not JSON", "{not json", "the request body", []],
  ])(
    "returns 400 for %s, naming the field without echoing input",
    async (_l, body, field, hidden) => {
      const res = await putRaw("admin-invalid", body);

      expect(res.status).toBe(400);
      const { code, message } = (await res.json()) as { code: string; message: string };
      expect(code).toBe("invalid_request");
      expect(message.startsWith(field), message).toBe(true);
      for (const text of hidden) expect(message).not.toContain(text);
    },
  );

  it("returns 400 for a write that would declare more than 50 schedules", async () => {
    const first = await putOk("admin-limit-a", null, { schedules: thirtySchedules("a") });

    const res = await putDefinition("admin-limit-b", null, { schedules: thirtySchedules("b") });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("at most 50 schedules");
    expect((await callInboxes("/admin-limit-b")).status).toBe(404);
    expect(first.changed).toBe(true);
    await callInboxes("/admin-limit-a", { method: "DELETE", headers: authHeader() });
  });

  it("deletes a definition and keeps the inbox's stored events", async () => {
    const stub = testEnv.INBOX.get(testEnv.INBOX.idFromName("admin-deleted"));
    const { event_id } = await stub.enqueue(
      buildScheduleEnvelope({
        name: "job",
        schedule: weeklyAt(0) as { cron: string; timezone: "UTC" },
        scheduled_at: "2026-12-21T00:00:00Z",
        trigger: "manual",
        source_event_id: "job:admin-deleted",
      }),
    );
    await putOk("admin-deleted", null, githubAll);

    const res = await callInboxes("/admin-deleted", { method: "DELETE", headers: authHeader() });

    expect(res.status).toBe(200);
    const body = (await res.json()) as DeleteInboxDefinitionResponse;
    expect(body).toEqual({
      inbox: "admin-deleted",
      revision: (await listDefinitions()).revision,
      schedule_count_before: expect.any(Number),
      schedule_count_after: expect.any(Number),
    });
    expect((await callInboxes("/admin-deleted")).status).toBe(404);
    expect(await stub.getEvent(event_id)).not.toBeNull();
  });

  it.each([
    ["GET", "admin-undeclared"],
    ["DELETE", "admin-undeclared"],
    ["GET", "constructor"],
    ["DELETE", "constructor"],
  ])("returns 404 not_found for %s of an undeclared inbox (%s)", async (method, inbox) => {
    const res = await callInboxes(`/${inbox}`, { method, headers: authHeader() });

    expect(res.status).toBe(404);
    expect(((await res.json()) as { code: string }).code).toBe("not_found");
  });

  it.each(["GET", "PUT", "DELETE"])(
    "returns 400 for an invalid inbox name on %s",
    async (method) => {
      const res = await callInboxes("/-leading", {
        method,
        headers: { ...authHeader(), "Content-Type": "application/json" },
        ...(method === "PUT"
          ? { body: JSON.stringify({ expected_revision: null, definition: githubAll }) }
          : {}),
      });

      expect(res.status).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe("invalid_request");
    },
  );

  it.each([
    ["GET", ""],
    ["GET", "/default"],
    ["PUT", "/default"],
    ["DELETE", "/default"],
  ])("returns 401 for %s %s without the admin token", async (method, path) => {
    const res = await callInboxes(path, { method });
    expect(res.status).toBe(401);
  });
});

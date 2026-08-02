/**
 * Testcases: docs/specs/testcases/cli.md §pulse connect
 * Runs against a mock worker endpoint implementing the /admin/* contract:
 * POST /admin/sessions, GET /admin/sources/github/status,
 * PUT /admin/sources/:source/secret.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  makeConfigDir,
  makeEmptyConfigDir,
  runCli,
  startMockServer,
  type MockRequest,
  type MockResponse,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";

const ADMIN_TOKEN = "test-admin-token";
const SESSION = "test-session-value";
const CREATED_AT_1 = "2026-01-01T00:00:00.000Z";
const CREATED_AT_2 = "2026-02-01T00:00:00.000Z";

const OWNER = "octocat";

const connectProfileConfig = (
  endpoint: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  worker_name: "pulse-connect",
  endpoint,
  credential: "test-credential",
  inbox: "default",
  admin_token: ADMIN_TOKEN,
  // The expected App owner is required by the connect flow (security.md §5.1).
  github_owner: OWNER,
  ...overrides,
});

/**
 * Stands in for api.github.com, which `connect github` reads the owner's account
 * kind from (`cli.md` §2.3). Shared by every test in this file so none of them
 * reaches the real API; individual tests swap the handler via `setHandler`.
 */
let githubApi: MockServer;

const githubUserHandler =
  (type: "User" | "Organization") =>
  (req: MockRequest): MockResponse => {
    const login = req.path.replace(/^\/users\//, "");
    if (!req.path.startsWith("/users/")) {
      return { status: 404, body: { message: `unexpected request: ${req.path}` } };
    }
    return { body: { login, type } };
  };

beforeAll(async () => {
  githubApi = await startMockServer(githubUserHandler("User"));
});

afterAll(async () => {
  await githubApi.close();
});

beforeEach(() => {
  githubApi.setHandler(githubUserHandler("User"));
  githubApi.requests.length = 0;
});

const connectEnv = (configDir: string): Record<string, string> => ({
  PULSE_CONFIG_DIR: configDir,
  PULSE_NO_BROWSER: "1",
  PULSE_POLL_INTERVAL_MS: "25",
  PULSE_GITHUB_API: githubApi.url,
});

const bearer = (req: MockRequest): string | undefined => req.headers.authorization;

/**
 * Serves the admin API used by `pulse connect github`:
 * - GET /admin/sources/github/status → app_created / created_at per call count (1-based)
 * - POST /admin/sessions → { session, expires_at }
 * All calls require `Authorization: Bearer <ADMIN_TOKEN>`.
 */
const githubHandler =
  (created: (call: number) => { app_created: boolean; created_at: string | null }) =>
  (req: MockRequest) => {
    if (bearer(req) !== `Bearer ${ADMIN_TOKEN}`) {
      return { status: 401, body: { message: "unauthorized" } };
    }
    if (req.method === "GET" && req.path === "/admin/sources/github/status") {
      const calls = statusCalls + 1;
      statusCalls = calls;
      return { body: created(calls) };
    }
    if (req.method === "POST" && req.path === "/admin/sessions") {
      return { body: { session: SESSION, expires_at: "2026-01-01T00:10:00.000Z" } };
    }
    return { status: 404, body: { message: `unexpected request: ${req.method} ${req.path}` } };
  };

let statusCalls = 0;

describe("pulse connect github", () => {
  let server: MockServer;
  let config: TestConfigDir | undefined;

  beforeEach(async () => {
    statusCalls = 0;
    server = await startMockServer(
      githubHandler(() => ({ app_created: true, created_at: CREATED_AT_1 })),
    );
  });

  afterEach(async () => {
    await server.close();
    await config?.cleanup();
    config = undefined;
  });

  it("creates a session and polls github status until connection completes", async () => {
    // Not created until the 3rd poll
    server.setHandler(
      githubHandler((calls) => ({
        app_created: calls >= 3,
        created_at: calls >= 3 ? CREATED_AT_1 : null,
      })),
    );
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github"], { env: connectEnv(config.configDir) });

    expect(result.code).toBe(0);
    expect(result.stderr).toContain(`${server.url}/connect/github?session=${SESSION}`);
    expect(result.stderr).toContain("Connection complete");
    expect(statusCalls).toBeGreaterThanOrEqual(3);
    const sessionReq = server.requests.find((r) => r.path === "/admin/sessions")!;
    expect(sessionReq.method).toBe("POST");
  });

  it("authenticates every admin call with Authorization: Bearer <admin_token> and never puts it in a URL", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github"], { env: connectEnv(config.configDir) });

    expect(result.code).toBe(0);
    for (const req of server.requests) {
      expect(bearer(req)).toBe(`Bearer ${ADMIN_TOKEN}`);
      expect(req.url.search).toBe("");
    }
  });

  it("reports already connected and exits 0 when the app is created (idempotent)", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github"], { env: connectEnv(config.configDir) });

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Already connected");
    expect(result.stderr).not.toContain("/connect/github?session=");
    expect(server.requests.some((r) => r.path === "/admin/sessions")).toBe(false);
  });

  it("--recreate proceeds even when already connected, detects completion via created_at change, and advises manual deletion", async () => {
    // Already connected from the start (created_at = CREATED_AT_1); after the
    // session is created, it "recreates" and created_at changes on the 3rd poll
    server.setHandler(
      githubHandler((calls) => ({
        app_created: true,
        created_at: calls >= 3 ? CREATED_AT_2 : CREATED_AT_1,
      })),
    );
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate"], {
      env: connectEnv(config.configDir),
    });

    expect(result.code).toBe(0);
    expect(server.requests.some((r) => r.path === "/admin/sessions")).toBe(true);
    expect(result.stderr).toContain(`${server.url}/connect/github?session=${SESSION}`);
    expect(result.stderr).toContain("Connection complete");
    expect(result.stderr).toContain("delete it manually");
    expect(statusCalls).toBeGreaterThanOrEqual(3);
  });

  it("errors pointing to pulse setup when no profile is configured", async () => {
    config = await makeEmptyConfigDir();

    const result = await runCli(["connect", "github"], { env: connectEnv(config.configDir) });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("pulse setup");
  });

  it("errors pointing to pulse setup when the profile has no admin_token", async () => {
    const noToken = { ...connectProfileConfig(server.url) };
    delete noToken["admin_token"];
    config = await makeConfigDir("pulse-connect", noToken);

    const result = await runCli(["connect", "github"], { env: connectEnv(config.configDir) });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("pulse setup");
    expect(server.requests).toHaveLength(0);
  });

  it("errors listing the supported sources for an unsupported source", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "slack"], { env: connectEnv(config.configDir) });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("unsupported source: slack");
    expect(result.stderr).toContain("github");
    expect(server.requests).toHaveLength(0);
  });
});

describe("pulse connect sentry", () => {
  let server: MockServer;
  let config: TestConfigDir | undefined;
  let secretPuts: MockRequest[];

  beforeEach(async () => {
    secretPuts = [];
    server = await startMockServer((req) => {
      if (bearer(req) !== `Bearer ${ADMIN_TOKEN}`) {
        return { status: 401, body: { message: "unauthorized" } };
      }
      if (req.method === "PUT" && req.path === "/admin/sources/sentry/secret") {
        secretPuts.push(req);
        return { body: { ok: true, source: "sentry" } };
      }
      return { status: 404, body: { message: `unexpected request: ${req.method} ${req.path}` } };
    });
  });

  afterEach(async () => {
    await server.close();
    await config?.cleanup();
    config = undefined;
  });

  it("prompts for the client secret and registers it via PUT /admin/sources/sentry/secret", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "sentry"], {
      env: connectEnv(config.configDir),
      stdin: "my-sentry-client-secret\r",
    });

    expect(result.code).toBe(0);
    expect(secretPuts).toHaveLength(1);
    const put = secretPuts[0]!;
    expect(put.url.search).toBe("");
    expect(bearer(put)).toBe(`Bearer ${ADMIN_TOKEN}`);
    expect(JSON.parse(put.body)).toEqual({ secret: "my-sentry-client-secret" });
    expect(result.stderr).toContain("Sentry is connected");
  });
});

// --- expected App owner resolution (security.md §5.1, cli.md §2.3) ---

const readProfile = async (dir: string): Promise<Record<string, unknown>> =>
  JSON.parse(
    await readFile(join(dir, "profiles", "pulse-connect", "config.json"), "utf-8"),
  ) as Record<string, unknown>;

describe("pulse connect github — expected App owner", () => {
  let server: MockServer;
  let config: TestConfigDir | undefined;

  const sessionBodies = (): Array<Record<string, unknown>> =>
    server.requests
      .filter((r) => r.method === "POST" && r.path === "/admin/sessions")
      .map((r) => JSON.parse(r.body) as Record<string, unknown>);

  beforeEach(async () => {
    statusCalls = 0;
    // Already connected, and `--recreate` completes once created_at changes, so
    // the flow runs end to end without waiting out the poll timeout.
    server = await startMockServer(
      githubHandler((calls) => ({
        app_created: true,
        created_at: calls >= 2 ? CREATED_AT_2 : CREATED_AT_1,
      })),
    );
  });

  afterEach(async () => {
    await server.close();
    await config?.cleanup();
    config = undefined;
  });

  it("sends the saved github_owner in the POST /admin/sessions body", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate"], {
      env: connectEnv(config.configDir),
    });

    expect(result.code).toBe(0);
    expect(sessionBodies()).toEqual([{ expected_owner: OWNER, owner_type: "user" }]);
  });

  it("prefers --owner over the saved value and persists it to the profile", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate", "--owner", "speria-jp"], {
      env: connectEnv(config.configDir),
    });

    expect(result.code).toBe(0);
    expect(sessionBodies()).toEqual([{ expected_owner: "speria-jp", owner_type: "user" }]);
    expect((await readProfile(config.configDir))["github_owner"]).toBe("speria-jp");
  });

  it("exits non-zero on a malformed --owner without issuing a session", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate", "--owner", "-bad--login-"], {
      env: connectEnv(config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/owner/i);
    expect(sessionBodies()).toEqual([]);
  });

  it("exits non-zero when no owner is known and stdin is not a TTY", async () => {
    // github_owner deliberately absent; runCli pipes stdin, so there is no TTY to prompt on
    config = await makeConfigDir(
      "pulse-connect",
      connectProfileConfig(server.url, { github_owner: undefined }),
    );

    const result = await runCli(["connect", "github", "--recreate"], {
      env: connectEnv(config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--owner");
    expect(sessionBodies()).toEqual([]);
  });

  // --- account kind (cli.md §2.3 step 3) ---
  //
  // GitHub's Manifest flow creates the App under the signed-in personal account
  // unless the browser is sent to the organization's own endpoint, so the session
  // has to say which kind of account the owner is.

  it("looks the owner up on GitHub and sends organization for an org owner", async () => {
    githubApi.setHandler(githubUserHandler("Organization"));
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate", "--owner", "speria-jp"], {
      env: connectEnv(config.configDir),
    });

    expect(result.code).toBe(0);
    expect(githubApi.requests.map((r) => r.path)).toEqual(["/users/speria-jp"]);
    expect(sessionBodies()).toEqual([{ expected_owner: "speria-jp", owner_type: "organization" }]);
  });

  it("takes --owner-type without looking the owner up at all", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(
      ["connect", "github", "--recreate", "--owner", "speria-jp", "--owner-type", "organization"],
      { env: connectEnv(config.configDir) },
    );

    expect(result.code).toBe(0);
    expect(githubApi.requests).toEqual([]);
    expect(sessionBodies()).toEqual([{ expected_owner: "speria-jp", owner_type: "organization" }]);
  });

  it("exits non-zero on an unknown --owner-type without issuing a session", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate", "--owner-type", "org"], {
      env: connectEnv(config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--owner-type");
    expect(sessionBodies()).toEqual([]);
  });

  it("exits non-zero naming the login when GitHub does not know it, without saving the typo", async () => {
    githubApi.setHandler(() => ({ status: 404, body: { message: "Not Found" } }));
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate", "--owner", "no-such-org"], {
      env: connectEnv(config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("no-such-org");
    expect(sessionBodies()).toEqual([]);
    // A typo must not become the value a later --recreate reuses
    expect((await readProfile(config.configDir))["github_owner"]).toBe(OWNER);
  });

  it("exits non-zero naming --owner-type for an account type it does not understand", async () => {
    // A Bot login, or a response without the field at all
    for (const body of [{ login: "some-bot", type: "Bot" }, { login: "x" }]) {
      githubApi.setHandler(() => ({ body }));
      config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

      const result = await runCli(["connect", "github", "--recreate"], {
        env: connectEnv(config.configDir),
      });

      expect(result.code, JSON.stringify(body)).not.toBe(0);
      expect(result.stderr).toContain("--owner-type");
      await config.cleanup();
      config = undefined;
    }
    expect(sessionBodies()).toEqual([]);
  });

  it("tells the user to run pulse deploy when the instance rejects owner_type", async () => {
    // A Worker deployed before the field exists rejects it with the schema's 400
    server.setHandler((req) => {
      if (req.method === "POST" && req.path === "/admin/sessions") {
        return { status: 400, body: { code: "invalid_request", message: "unrecognized key" } };
      }
      return { body: { app_created: true, created_at: CREATED_AT_1 } };
    });
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate"], {
      env: connectEnv(config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("pulse deploy");
  });

  it("exits non-zero naming --owner-type when the lookup fails, rather than assuming a user", async () => {
    githubApi.setHandler(() => ({ status: 403, body: { message: "API rate limit exceeded" } }));
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate", "--owner", "speria-jp"], {
      env: connectEnv(config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--owner-type");
    expect(sessionBodies()).toEqual([]);
  });
});

// --- session URL handling (security.md §5.2) ---

/** Env without PULSE_NO_BROWSER, so the real launch path runs. */
const browserEnv = (configDir: string, browserBin: string): Record<string, string> => ({
  PULSE_CONFIG_DIR: configDir,
  PULSE_POLL_INTERVAL_MS: "25",
  PULSE_BROWSER_BIN: browserBin,
  PULSE_GITHUB_API: githubApi.url,
});

describe("pulse connect github — session URL in stderr", () => {
  let server: MockServer;
  let config: TestConfigDir | undefined;

  beforeEach(async () => {
    statusCalls = 0;
    server = await startMockServer(
      githubHandler((calls) => ({
        app_created: true,
        created_at: calls >= 2 ? CREATED_AT_2 : CREATED_AT_1,
      })),
    );
  });

  afterEach(async () => {
    await server.close();
    await config?.cleanup();
    config = undefined;
  });

  it("does not print the URL or the session when the browser was launched", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate"], {
      // /usr/bin/true accepts the URL argument and exits 0 → launch succeeded
      env: browserEnv(config.configDir, "/usr/bin/true"),
    });

    expect(result.code).toBe(0);
    expect(result.stderr).not.toContain(SESSION);
    expect(result.stderr).not.toContain("/connect/github?session=");
    expect(result.stderr).toMatch(/browser/i);
    expect(result.stderr).toContain("Connection complete");
  });

  it("prints the URL when the browser could not be launched", async () => {
    config = await makeConfigDir("pulse-connect", connectProfileConfig(server.url));

    const result = await runCli(["connect", "github", "--recreate"], {
      // /usr/bin/false exits non-zero → launch failed, so the user needs the URL
      env: browserEnv(config.configDir, "/usr/bin/false"),
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toContain(`${server.url}/connect/github?session=${SESSION}`);
    expect(result.stderr).toContain("Connection complete");
  });
});

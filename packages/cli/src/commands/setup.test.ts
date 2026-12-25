/**
 * Testcases: docs/specs/testcases/cli.md §pulse setup
 * Runs against a mock Cloudflare API ({mock}/cf) and a mock worker endpoint ({mock})
 * that implements the /admin/* contract.
 */
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  makeConfigDir,
  makeEmptyConfigDir,
  runCli,
  startMockServer,
  type MockHandler,
  type MockRequest,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";
import { mockInboxDefinitions, type MockInboxDefinitions } from "../test/mock-inbox-definitions.js";

const ACCOUNT_ID = "test-account-id";
const API_TOKEN = "test-api-token";
const WORKER_SCRIPT = "// dummy worker bundle for tests\nexport default { fetch: () => {} };\n";
const CREATED_AT = "2026-01-01T00:00:00.000Z";

let bundleDir: string;
let bundlePath: string;

beforeAll(async () => {
  bundleDir = await mkdtemp(join(tmpdir(), "pulse-bundle-"));
  bundlePath = join(bundleDir, "worker.js");
  await writeFile(bundlePath, WORKER_SCRIPT);
});

afterAll(async () => {
  await rm(bundleDir, { recursive: true, force: true });
});

const SCRIPT_PATH = /^\/cf\/accounts\/[^/]+\/workers\/scripts\/[^/]+$/;
const SCHEDULES_PATH = /^\/cf\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/schedules$/;
const CRON_API_ERROR_MESSAGE = "Cron Trigger limit reached (test)";

/**
 * Mock handler covering the Cloudflare API endpoints the CLI calls (under /cf)
 * plus the deployed worker's admin API (/admin/status, /admin/inboxes,
 * /admin/sources/github/status). DEPLOY_ID and ADMIN_TOKEN are captured from the
 * version upload's bindings, mirroring what a real Worker would answer with once the
 * new version is running; so is the ROUTING_CONFIG the definitions initialize from.
 */
const cloudflareHandler = (
  options: {
    /** Decides app_created per /admin/sources/github/status call (1-based call count). Defaults to always true */
    appCreated?: (statusCalls: number) => boolean;
    /** When set, the script upload PUT fails with this HTTP status */
    scriptUploadStatus?: number;
    /**
     * Secret health reported by /admin/sources/github/status (api.md §4).
     * Omitted entirely by default, mirroring a Worker deployed before the field
     * existed — "unknown" must not be read as "broken".
     */
    secretStatus?: { secret_configured: boolean; secret_decryptable: boolean };
    /** When set, this method of the Cron Triggers endpoint answers 500 */
    failSchedules?: "GET" | "PUT";
    /** The deployed inbox definitions; by default initialized from the upload */
    definitions?: MockInboxDefinitions;
    /** When set, /admin/inboxes answers 500 */
    failInboxes?: boolean;
    /** When set, /admin/status keeps echoing an old DEPLOY_ID (propagation never completes) */
    stale?: boolean;
  } = {},
): MockHandler => {
  let statusCalls = 0;
  let deployId: string | null = null;
  let crons: string[] = [];
  const definitions = options.definitions ?? mockInboxDefinitions({});
  return (req) => {
    if (options.failInboxes && req.path.startsWith("/admin/inboxes")) {
      return { status: 500, body: { code: "internal", message: "storage failed (test)" } };
    }
    const answered = definitions.handle(req);
    if (answered !== null) return answered;
    // The Worker's Cron Triggers, replaced by each PUT as the real endpoint does
    if (SCHEDULES_PATH.test(req.path)) {
      if (req.method === options.failSchedules) {
        return {
          status: 500,
          body: { success: false, errors: [{ code: 10000, message: CRON_API_ERROR_MESSAGE }] },
        };
      }
      if (req.method === "PUT") {
        crons = (JSON.parse(req.body) as { cron: string }[]).map((s) => s.cron);
      }
      return { body: { success: true, result: { schedules: crons.map((cron) => ({ cron })) } } };
    }
    if (req.method === "PUT" && SCRIPT_PATH.test(req.path)) {
      if (options.scriptUploadStatus !== undefined) {
        return {
          status: options.scriptUploadStatus,
          body: { success: false, errors: [{ code: 10000, message: "upload failed" }] },
        };
      }
      deployId = req.body.match(/"name":"DEPLOY_ID","text":"([^"]+)"/)?.[1] ?? deployId;
      definitions.observeUpload(req.body);
      return { body: { success: true, result: {} } };
    }
    if (
      req.method === "POST" &&
      /^\/cf\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/subdomain$/.test(req.path)
    ) {
      return { body: { success: true, result: {} } };
    }
    if (req.method === "GET" && /^\/cf\/accounts\/[^/]+\/workers\/subdomain$/.test(req.path)) {
      return { body: { success: true, result: { subdomain: "test" } } };
    }
    if (req.method === "GET" && req.path === "/admin/status") {
      return {
        body: { deploy_id: options.stale ? "old-deploy" : deployId, inbox_definitions: true },
      };
    }
    if (req.method === "GET" && req.path === "/admin/sources/github/status") {
      statusCalls += 1;
      const created = options.appCreated ? options.appCreated(statusCalls) : true;
      return {
        body: {
          app_created: created,
          created_at: created ? CREATED_AT : null,
          ...options.secretStatus,
        },
      };
    }
    return { status: 404, body: { message: `unexpected request: ${req.method} ${req.path}` } };
  };
};

const scriptUploads = (server: MockServer): MockRequest[] =>
  server.requests.filter((r) => r.method === "PUT" && SCRIPT_PATH.test(r.path));

// The browser-facing manifest flow entry is never requested by setup
const connectRequests = (server: MockServer): MockRequest[] =>
  server.requests.filter((r) => r.path === "/connect/github");

const githubStatusRequests = (server: MockServer): MockRequest[] =>
  server.requests.filter((r) => r.path === "/admin/sources/github/status");

const readProfileConfig = async (
  configDir: string,
  name: string,
): Promise<Record<string, string>> => {
  const raw = await readFile(join(configDir, "profiles", name, "config.json"), "utf-8");
  return JSON.parse(raw) as Record<string, string>;
};

const SCHEDULED_ROUTING = {
  inboxes: {
    routine: { schedules: { weekly_report: { cron: "0 0 * * 1", timezone: "UTC" } } },
  },
};

// Setup rewrites the profile it loaded, so the omitted `subscribe` comes back as `[]`
const SCHEDULED_ROUTING_SAVED = {
  inboxes: { routine: { subscribe: [], ...SCHEDULED_ROUTING.inboxes.routine } },
};

/** Full env for a non-interactive setup run (env-var Cloudflare auth, no browser) */
const setupEnv = (server: MockServer, configDir: string): Record<string, string> => ({
  PULSE_CONFIG_DIR: configDir,
  PULSE_CLOUDFLARE_API: `${server.url}/cf`,
  PULSE_DEPLOY_ENDPOINT: server.url,
  PULSE_WORKER_BUNDLE: bundlePath,
  PULSE_POLL_INTERVAL_MS: "25",
  PULSE_NO_BROWSER: "1",
  CLOUDFLARE_API_TOKEN: API_TOKEN,
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
});

const savedSecrets = {
  credential: "saved-credential",
  encryption_key: "saved-encryption-key",
  admin_token: "saved-admin-token",
};

const existingProfileConfig = (endpoint: string): Record<string, unknown> => ({
  worker_name: "pulse-existing",
  endpoint,
  inbox: "default",
  cloudflare_account_id: ACCOUNT_ID,
  cloudflare_auth: "env",
  ...savedSecrets,
});

const withoutEncryptionKey = (endpoint: string): Record<string, unknown> => {
  const { encryption_key: _dropped, ...rest } = existingProfileConfig(endpoint);
  return rest;
};

describe("pulse setup", () => {
  let server: MockServer;
  let config: TestConfigDir;

  beforeEach(async () => {
    server = await startMockServer(cloudflareHandler());
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  it("exits non-zero with an error on stderr when neither --name nor a profile exists", async () => {
    config = await makeEmptyConfigDir();

    const result = await runCli(["setup"], { env: setupEnv(server, config.configDir) });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--name");
    expect(server.requests).toHaveLength(0);
  });

  it("generates secrets and uploads them with the code in a single version upload", async () => {
    config = await makeEmptyConfigDir();

    const result = await runCli(["setup", "--name", "pulse-first"], {
      env: setupEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    const saved = await readProfileConfig(config.configDir, "pulse-first");
    // Freshly generated 32-byte hex secrets
    expect(saved["credential"]).toMatch(/^[0-9a-f]{64}$/);
    expect(saved["admin_token"]).toMatch(/^[0-9a-f]{64}$/);
    expect(saved["encryption_key"]).toMatch(/^[0-9a-f]{64}$/);

    // Code and all three secrets are part of the same (single) upload request
    const uploads = scriptUploads(server);
    expect(uploads).toHaveLength(1);
    const upload = uploads[0]!;
    expect(upload.path).toBe(`/cf/accounts/${ACCOUNT_ID}/workers/scripts/pulse-first`);
    expect(upload.body).toContain(WORKER_SCRIPT);
    expect(upload.body).toContain("secret_text");
    expect(upload.body).toContain("ADMIN_TOKEN");
    expect(upload.body).toContain(saved["credential"]);
    expect(upload.body).toContain(saved["admin_token"]);
    expect(upload.body).toContain(saved["encryption_key"]);
  });

  it("includes a fresh DEPLOY_ID plain text binding on every run", async () => {
    config = await makeConfigDir("pulse-existing", existingProfileConfig(server.url));

    const result = await runCli(["setup", "--name", "pulse-existing"], {
      env: setupEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    const upload = scriptUploads(server)[0]!;
    expect(upload.body).toContain("DEPLOY_ID");
    expect(upload.body).toContain("plain_text");
    const deployId = upload.body.match(/"name":"DEPLOY_ID","text":"([^"]+)"/)?.[1];
    expect(deployId).toMatch(/^[0-9a-f]+$/);

    // A second run generates a different DEPLOY_ID (it is not persisted / reused like the other secrets)
    const secondResult = await runCli(["setup", "--name", "pulse-existing"], {
      env: setupEnv(server, config.configDir),
    });
    expect(secondResult.code).toBe(0);
    const secondUpload = scriptUploads(server)[1]!;
    const secondDeployId = secondUpload.body.match(/"name":"DEPLOY_ID","text":"([^"]+)"/)?.[1];
    expect(secondDeployId).toBeTruthy();
    expect(secondDeployId).not.toBe(deployId);
  });

  it("writes config.json with deploy info to the profile dir with mode 0600", async () => {
    config = await makeEmptyConfigDir();

    const result = await runCli(["setup", "--name", "pulse-first"], {
      env: setupEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    const saved = await readProfileConfig(config.configDir, "pulse-first");
    expect(saved["worker_name"]).toBe("pulse-first");
    expect(saved["endpoint"]).toBe(server.url);
    expect(saved["credential"]).toBeTruthy();
    expect(saved["encryption_key"]).toBeTruthy();
    expect(saved["admin_token"]).toBeTruthy();
    expect(saved["cloudflare_account_id"]).toBe(ACCOUNT_ID);

    const info = await stat(join(config.configDir, "profiles", "pulse-first", "config.json"));
    expect(info.mode & 0o777).toBe(0o600);
  });

  it("sets the default profile in the current file on first setup", async () => {
    config = await makeEmptyConfigDir();

    const result = await runCli(["setup", "--name", "pulse-first"], {
      env: setupEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    const current = await readFile(join(config.configDir, "current"), "utf-8");
    expect(current.trim()).toBe("pulse-first");
  });

  it("reuses existing secrets from the profile on re-run instead of regenerating", async () => {
    config = await makeConfigDir("pulse-existing", existingProfileConfig(server.url));

    const result = await runCli(["setup", "--name", "pulse-existing"], {
      env: setupEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Reusing existing secrets");

    const upload = scriptUploads(server)[0]!;
    expect(upload.body).toContain(savedSecrets.credential);
    expect(upload.body).toContain(savedSecrets.admin_token);
    expect(upload.body).toContain(savedSecrets.encryption_key);

    // The saved config keeps the same secrets
    const saved = await readProfileConfig(config.configDir, "pulse-existing");
    expect(saved["credential"]).toBe(savedSecrets.credential);
    expect(saved["admin_token"]).toBe(savedSecrets.admin_token);
    expect(saved["encryption_key"]).toBe(savedSecrets.encryption_key);
  });

  it("registers the Cron Trigger when the deployed definitions declare a schedule", async () => {
    // A profile not yet migrated: its routing initializes the definitions
    config = await makeConfigDir("pulse-existing", {
      ...existingProfileConfig(server.url),
      routing: SCHEDULED_ROUTING,
    });

    const result = await runCli(["setup", "--name", "pulse-existing"], {
      env: setupEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    const writes = server.requests.filter((r) => r.method === "PUT" && SCHEDULES_PATH.test(r.path));
    expect(writes.map((r) => JSON.parse(r.body) as unknown)).toEqual([[{ cron: "* * * * *" }]]);
    expect(result.stderr).toContain("up to 15 minutes");
  });

  describe("inbox definitions", () => {
    it("injects the profile's routing, reads the definitions back, then removes routing", async () => {
      config = await makeConfigDir("pulse-existing", {
        ...existingProfileConfig(server.url),
        routing: SCHEDULED_ROUTING,
      });

      const result = await runCli(["setup", "--name", "pulse-existing"], {
        env: setupEnv(server, config.configDir),
      });

      expect(result.code).toBe(0);
      expect(scriptUploads(server)[0]!.body).toContain('"name":"ROUTING_CONFIG"');
      const paths = server.requests.map((r) => r.path);
      const read = paths.indexOf("/admin/inboxes");
      // After propagation is confirmed, before the Cron Trigger and the github status
      expect(read).toBeGreaterThan(paths.lastIndexOf("/admin/status"));
      expect(read).toBeLessThan(paths.findIndex((p) => SCHEDULES_PATH.test(p)));
      expect(read).toBeLessThan(paths.indexOf("/admin/sources/github/status"));
      const inboxesReq = server.requests[read]!;
      expect(inboxesReq.headers.authorization).toBe(`Bearer ${savedSecrets.admin_token}`);
      expect(inboxesReq.url.search).toBe("");
      const saved = await readProfileConfig(config.configDir, "pulse-existing");
      expect(saved).not.toHaveProperty("routing");
      expect(saved["admin_token"]).toBe(savedSecrets.admin_token);
      expect(result.stderr).toContain("pulse inbox show");
      expect(result.stderr).not.toContain("differs");
    });

    it("injects no ROUTING_CONFIG for a profile without routing, and reads with a generated token", async () => {
      config = await makeEmptyConfigDir();

      const result = await runCli(["setup", "--name", "pulse-first"], {
        env: setupEnv(server, config.configDir),
      });

      expect(result.code).toBe(0);
      expect(scriptUploads(server)[0]!.body).not.toContain("ROUTING_CONFIG");
      const saved = await readProfileConfig(config.configDir, "pulse-first");
      const read = server.requests.find((r) => r.path === "/admin/inboxes")!;
      expect(read.headers.authorization).toBe(`Bearer ${saved["admin_token"]}`);
      expect(result.stderr).not.toContain("Removed `routing`");
    });

    it("warns with the diff when the profile's routing differs from the deployed definitions", async () => {
      server.setHandler(
        cloudflareHandler({
          definitions: mockInboxDefinitions({
            initial: { default: { subscribe: [{ source: "github", event_types: ["*"] }] } },
          }),
        }),
      );
      config = await makeConfigDir("pulse-existing", {
        ...existingProfileConfig(server.url),
        routing: SCHEDULED_ROUTING,
      });

      const result = await runCli(["setup", "--name", "pulse-existing"], {
        env: setupEnv(server, config.configDir),
      });

      expect(result.code).toBe(0);
      expect(result.stderr).toContain("deployed definitions are the ones in effect");
      expect(result.stderr).toContain("--- /dev/null");
      expect(result.stderr).toContain("+++ profile/routine");
      expect(await readProfileConfig(config.configDir, "pulse-existing")).not.toHaveProperty(
        "routing",
      );
    });

    it("exits 1 keeping routing, with the secrets saved, when the definitions cannot be read", async () => {
      server.setHandler(cloudflareHandler({ failInboxes: true }));
      config = await makeConfigDir("pulse-existing", {
        ...existingProfileConfig(server.url),
        routing: SCHEDULED_ROUTING,
      });

      const result = await runCli(["setup", "--name", "pulse-existing"], {
        env: setupEnv(server, config.configDir),
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("The profile was not changed");
      expect(result.stderr).toContain("Re-run `pulse setup`");
      const saved = await readProfileConfig(config.configDir, "pulse-existing");
      expect(saved["routing"]).toEqual(SCHEDULED_ROUTING_SAVED);
      expect(saved["admin_token"]).toBe(savedSecrets.admin_token);
      expect(server.requests.some((r) => SCHEDULES_PATH.test(r.path))).toBe(false);
    });

    it("exits 1 on a propagation timeout, keeping routing and not reading definitions", async () => {
      server.setHandler(cloudflareHandler({ stale: true }));
      config = await makeConfigDir("pulse-existing", {
        ...existingProfileConfig(server.url),
        routing: SCHEDULED_ROUTING,
      });

      const result = await runCli(["setup", "--name", "pulse-existing"], {
        env: setupEnv(server, config.configDir),
      });

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("Re-run `pulse setup`");
      expect(server.requests.some((r) => r.path === "/admin/inboxes")).toBe(false);
      const saved = await readProfileConfig(config.configDir, "pulse-existing");
      expect(saved["routing"]).toEqual(SCHEDULED_ROUTING_SAVED);
    });
  });

  it.each([["GET" as const], ["PUT" as const]])(
    "saves the profile with the deployed secrets before a failing Cron Trigger %s exits non-zero",
    async (failSchedules) => {
      await server.close();
      server = await startMockServer(cloudflareHandler({ failSchedules }));
      const { admin_token: _dropped, ...withoutAdminToken } = existingProfileConfig(server.url);
      config = await makeConfigDir("pulse-existing", {
        ...withoutAdminToken,
        routing: SCHEDULED_ROUTING,
      });

      const result = await runCli(["setup", "--name", "pulse-existing"], {
        env: setupEnv(server, config.configDir),
      });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(CRON_API_ERROR_MESSAGE);
      expect(result.stderr).toContain("re-run the deploy");
      // The generated admin token is in the deployed Worker, so the profile must hold it
      const upload = scriptUploads(server)[0]!;
      const saved = await readProfileConfig(config.configDir, "pulse-existing");
      expect(saved["admin_token"]).toMatch(/^[0-9a-f]{64}$/);
      expect(upload.body).toContain(saved["admin_token"]);
      expect(saved["credential"]).toBe(savedSecrets.credential);
      // The definitions were read back first, so the profile is already migrated
      expect(saved).not.toHaveProperty("routing");
    },
  );

  it("resolves the profile via PULSE_PROFILE when --name is omitted", async () => {
    config = await makeConfigDir("pulse-existing", existingProfileConfig(server.url));

    const result = await runCli(["setup"], {
      env: { ...setupEnv(server, config.configDir), PULSE_PROFILE: "pulse-existing" },
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("configuring 'pulse-existing'");
  });

  it("resolves the profile via the current file when --name and PULSE_PROFILE are omitted", async () => {
    // makeConfigDir writes the profile name to the current file
    config = await makeConfigDir("pulse-existing", existingProfileConfig(server.url));

    const result = await runCli(["setup"], { env: setupEnv(server, config.configDir) });

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("configuring 'pulse-existing'");
  });

  it("authenticates admin API calls with Authorization: Bearer <admin_token>", async () => {
    config = await makeConfigDir("pulse-existing", existingProfileConfig(server.url));

    const result = await runCli(["setup", "--name", "pulse-existing"], {
      env: setupEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    const statusReq = githubStatusRequests(server)[0]!;
    expect(statusReq.headers.authorization).toBe(`Bearer ${savedSecrets.admin_token}`);
    // The admin token is never put in the URL
    expect(statusReq.url.search).toBe("");
  });

  it("polls /admin/status until it echoes this run's DEPLOY_ID before checking github status", async () => {
    config = await makeEmptyConfigDir();

    const result = await runCli(["setup", "--name", "pulse-first"], {
      env: setupEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    const adminStatusRequests = server.requests.filter((r) => r.path === "/admin/status");
    expect(adminStatusRequests.length).toBeGreaterThan(0);
    // Only after propagation is confirmed does setup check github status
    expect(githubStatusRequests(server).length).toBeGreaterThan(0);
  });

  it("skips the Manifest flow and reports already configured when app_created is true", async () => {
    server.setHandler(cloudflareHandler({ appCreated: () => true }));
    config = await makeEmptyConfigDir();

    const result = await runCli(["setup", "--name", "pulse-first"], {
      env: setupEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("already created");
    expect(result.stderr).toContain("configured");
    expect(result.stderr).not.toContain("/connect/github?session=");
    // Only /admin/sources/github/status is queried; the Manifest flow entry is never requested
    expect(connectRequests(server)).toHaveLength(0);
    expect(githubStatusRequests(server).length).toBeGreaterThan(0);
  });

  it("hints at pulse connect github and exits 0 when the app is not created (no browser)", async () => {
    server.setHandler(cloudflareHandler({ appCreated: () => false }));
    config = await makeEmptyConfigDir();

    const result = await runCli(["setup", "--name", "pulse-first"], {
      env: setupEnv(server, config.configDir),
    });

    // The connection flow is started only via the explicit `pulse connect`:
    // setup neither prints the connect URL nor touches the Manifest flow
    // nor creates a session
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("pulse connect github");
    expect(result.stderr).not.toContain("/connect/github?session=");
    expect(connectRequests(server)).toHaveLength(0);
    expect(server.requests.some((r) => r.path === "/admin/sessions")).toBe(false);
  });

  it("exits non-zero and leaves no config file when the Cloudflare API fails", async () => {
    server.setHandler(cloudflareHandler({ scriptUploadStatus: 500 }));
    config = await makeEmptyConfigDir();

    const result = await runCli(["setup", "--name", "pulse-broken"], {
      env: setupEnv(server, config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("Cloudflare API error (500)");
    // No half-written config is left behind for the fresh profile
    const configPath = join(config.configDir, "profiles", "pulse-broken", "config.json");
    await expect(stat(configPath)).rejects.toThrow();
  });

  // --- encryption key safety (security.md §6.1) ---

  // Deploying a fresh key over a DO that holds credentials encrypted with the old
  // one breaks every webhook while the instance keeps reporting itself configured.
  describe("encryption key safety", () => {
    it("refuses to run when the profile kept other secrets but lost encryption_key", async () => {
      config = await makeConfigDir("pulse-existing", withoutEncryptionKey(server.url));

      const result = await runCli(["setup"], { env: setupEnv(server, config.configDir) });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("encryption_key");
      expect(result.stderr).toContain("--force-new-encryption-key");
      expect(result.stderr).toContain("pulse connect github --recreate");

      // Nothing was deployed and the config was left as it was
      expect(scriptUploads(server)).toHaveLength(0);
      const saved = await readProfileConfig(config.configDir, "pulse-existing");
      expect(saved["encryption_key"]).toBeUndefined();
      expect(saved["credential"]).toBe(savedSecrets.credential);
    });

    it("proceeds with --force-new-encryption-key and warns that stored data is lost", async () => {
      config = await makeConfigDir("pulse-existing", withoutEncryptionKey(server.url));

      const result = await runCli(["setup", "--force-new-encryption-key"], {
        env: setupEnv(server, config.configDir),
      });

      expect(result.code).toBe(0);
      expect(result.stderr).toContain("unreadable");
      expect(scriptUploads(server)).toHaveLength(1);
      const saved = await readProfileConfig(config.configDir, "pulse-existing");
      expect(saved["encryption_key"]).toMatch(/^[0-9a-f]{64}$/);
      // The other secrets are still reused
      expect(saved["credential"]).toBe(savedSecrets.credential);
    });

    it("still proceeds when only the admin token is missing (nothing encrypted is affected)", async () => {
      const { admin_token: _dropped, ...rest } = existingProfileConfig(server.url) as Record<
        string,
        unknown
      >;
      config = await makeConfigDir("pulse-existing", rest);

      const result = await runCli(["setup"], { env: setupEnv(server, config.configDir) });

      expect(result.code).toBe(0);
      const saved = await readProfileConfig(config.configDir, "pulse-existing");
      expect(saved["admin_token"]).toMatch(/^[0-9a-f]{64}$/);
      // The key that decrypts stored data is untouched
      expect(saved["encryption_key"]).toBe(savedSecrets.encryption_key);
    });

    // loadConfigIfExists returns null for both "no profile" and "invalid config", and
    // the rest of setup reads null as a first run — which would regenerate the
    // encryption key over a live instance.
    it("refuses to treat an unreadable config.json as a first-time setup", async () => {
      const cases: Array<{ label: string; write: (dir: string) => Promise<void> }> = [
        {
          label: "invalid JSON",
          write: async (dir) => {
            await writeFile(join(dir, "config.json"), "{ not json", "utf-8");
          },
        },
        {
          label: "missing the required credential",
          write: async (dir) => {
            const { credential: _dropped, ...rest } = existingProfileConfig(server.url) as Record<
              string,
              unknown
            >;
            await writeFile(join(dir, "config.json"), JSON.stringify(rest), "utf-8");
          },
        },
        {
          label: "an endpoint the schema rejects",
          write: async (dir) => {
            await writeFile(
              join(dir, "config.json"),
              JSON.stringify({
                ...existingProfileConfig(server.url),
                endpoint: "http://pulse.example.com",
              }),
              "utf-8",
            );
          },
        },
      ];

      for (const { label, write } of cases) {
        const dir = await makeConfigDir("pulse-existing", existingProfileConfig(server.url));
        try {
          const profileDir = join(dir.configDir, "profiles", "pulse-existing");
          await write(profileDir);
          const before = await readFile(join(profileDir, "config.json"), "utf-8");

          const result = await runCli(["setup"], { env: setupEnv(server, dir.configDir) });

          expect(result.code, label).not.toBe(0);
          expect(result.stderr, label).toContain("could not be read");
          expect(scriptUploads(server), label).toHaveLength(0);
          // The unreadable file is left exactly as it was
          expect(await readFile(join(profileDir, "config.json"), "utf-8"), label).toBe(before);
        } finally {
          await dir.cleanup();
        }
      }

      config = await makeEmptyConfigDir();
    });

    it("does not report success when the Worker says the stored secret is undecryptable", async () => {
      server.setHandler(
        cloudflareHandler({
          appCreated: () => true,
          secretStatus: { secret_configured: true, secret_decryptable: false },
        }),
      );
      config = await makeConfigDir("pulse-existing", existingProfileConfig(server.url));

      const result = await runCli(["setup"], { env: setupEnv(server, config.configDir) });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("ENCRYPTION_KEY");
      expect(result.stderr).toContain("pulse connect github --recreate");
      expect(result.stderr).not.toContain("Everything is configured");
    });

    it("keeps the already-configured path when the Worker says it is decryptable", async () => {
      server.setHandler(
        cloudflareHandler({
          appCreated: () => true,
          secretStatus: { secret_configured: true, secret_decryptable: true },
        }),
      );
      config = await makeConfigDir("pulse-existing", existingProfileConfig(server.url));

      const result = await runCli(["setup"], { env: setupEnv(server, config.configDir) });

      expect(result.code).toBe(0);
      expect(result.stderr).toContain("already created");
    });
  });
});

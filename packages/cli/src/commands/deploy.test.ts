/**
 * Testcases: docs/specs/testcases/cli.md §pulse deploy
 * Runs against a mock Cloudflare API ({mock}/cf) and a mock worker endpoint ({mock})
 * that implements the /admin/* contract.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  makeConfigDir,
  runCli,
  startMockServer,
  type MockHandler,
  type MockRequest,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";

const ACCOUNT_ID = "test-account-id";
const API_TOKEN = "test-api-token";
const WORKER_SCRIPT = "// dummy worker bundle for tests\nexport default { fetch: () => {} };\n";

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
const CRON_API_ERROR = { code: 10000, message: "Authentication error (test)" };

/**
 * Mock handler for the Cloudflare API (under /cf) and the worker's /admin/status.
 * The Worker's Cron Triggers start as `crons` and are replaced by each PUT, as the
 * real endpoint does; `failSchedules` makes that one method of the schedules
 * endpoint answer 500 with CRON_API_ERROR.
 */
const cloudflareHandler = (
  options: { crons?: string[]; failSchedules?: "GET" | "PUT" } = {},
): MockHandler => {
  let deployId: string | null = null;
  let crons = options.crons ?? [];
  return (req) => {
    if (SCHEDULES_PATH.test(req.path)) {
      if (req.method === options.failSchedules) {
        return { status: 500, body: { success: false, errors: [CRON_API_ERROR] } };
      }
      if (req.method === "PUT") {
        crons = (JSON.parse(req.body) as { cron: string }[]).map((s) => s.cron);
      }
      return { body: { success: true, result: { schedules: crons.map((cron) => ({ cron })) } } };
    }
    if (req.method === "PUT" && SCRIPT_PATH.test(req.path)) {
      deployId = req.body.match(/"name":"DEPLOY_ID","text":"([^"]+)"/)?.[1] ?? deployId;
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
      return { body: { deploy_id: deployId } };
    }
    return { status: 404, body: { message: `unexpected request: ${req.method} ${req.path}` } };
  };
};

const scriptUploads = (server: MockServer): MockRequest[] =>
  server.requests.filter((r) => r.method === "PUT" && SCRIPT_PATH.test(r.path));

const scheduleWrites = (server: MockServer): unknown[] =>
  server.requests
    .filter((r) => r.method === "PUT" && SCHEDULES_PATH.test(r.path))
    .map((r) => JSON.parse(r.body) as unknown);

const SCHEDULED_ROUTING = {
  inboxes: {
    routine: { schedules: { weekly_report: { cron: "0 0 * * 1", timezone: "UTC" } } },
  },
};

const deployIdOf = (u: MockRequest): string | undefined =>
  u.body.match(/"name":"DEPLOY_ID","text":"([^"]+)"/)?.[1];

const savedSecrets = {
  credential: "saved-credential",
  encryption_key: "saved-encryption-key",
  admin_token: "saved-admin-token",
};

/** Profile config as written by a completed `pulse setup` */
const deployedProfileConfig = (endpoint: string): Record<string, unknown> => ({
  worker_name: "pulse-deployed",
  endpoint,
  inbox: "default",
  cloudflare_account_id: ACCOUNT_ID,
  cloudflare_auth: "env",
  ...savedSecrets,
});

const withRouting = (endpoint: string, routing?: object): Record<string, unknown> => ({
  ...deployedProfileConfig(endpoint),
  ...(routing !== undefined ? { routing } : {}),
});

const deployEnv = (server: MockServer, configDir: string): Record<string, string> => ({
  PULSE_CONFIG_DIR: configDir,
  PULSE_CLOUDFLARE_API: `${server.url}/cf`,
  PULSE_DEPLOY_ENDPOINT: server.url,
  PULSE_WORKER_BUNDLE: bundlePath,
  PULSE_POLL_INTERVAL_MS: "25",
  PULSE_NO_BROWSER: "1",
  CLOUDFLARE_API_TOKEN: API_TOKEN,
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
});

describe("pulse deploy", () => {
  let server: MockServer;
  let config: TestConfigDir;

  beforeEach(async () => {
    server = await startMockServer(cloudflareHandler());
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  it("redeploys with the profile's worker_name and saved secrets", async () => {
    config = await makeConfigDir("pulse-deployed", deployedProfileConfig(server.url));

    const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

    expect(result.code).toBe(0);
    const uploads = scriptUploads(server);
    expect(uploads).toHaveLength(1);
    const upload = uploads[0]!;
    expect(upload.path).toBe(`/cf/accounts/${ACCOUNT_ID}/workers/scripts/pulse-deployed`);
    // The saved secrets are redeployed as-is (not regenerated)
    expect(upload.body).toContain(WORKER_SCRIPT);
    expect(upload.body).toContain("ADMIN_TOKEN");
    expect(upload.body).toContain(savedSecrets.credential);
    expect(upload.body).toContain(savedSecrets.admin_token);
    expect(upload.body).toContain(savedSecrets.encryption_key);
  });

  it("injects a fresh DEPLOY_ID plain text binding on every run", async () => {
    config = await makeConfigDir("pulse-deployed", deployedProfileConfig(server.url));

    await runCli(["deploy"], { env: deployEnv(server, config.configDir) });
    await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

    const uploads = scriptUploads(server);
    expect(uploads).toHaveLength(2);
    expect(deployIdOf(uploads[0]!)).toBeTruthy();
    expect(deployIdOf(uploads[1]!)).toBeTruthy();
    expect(deployIdOf(uploads[0]!)).not.toBe(deployIdOf(uploads[1]!));
  });

  it("exits non-zero pointing to pulse setup when the profile has no saved secrets", async () => {
    // Legacy profile format: no encryption_key / admin_token / cloudflare_account_id
    config = await makeConfigDir("pulse-legacy", {
      worker_name: "pulse-legacy",
      endpoint: server.url,
      credential: "legacy-credential",
      inbox: "default",
    });

    const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("pulse setup");
    expect(server.requests).toHaveLength(0);
  });

  it("does not touch the GitHub App / Manifest flow", async () => {
    config = await makeConfigDir("pulse-deployed", deployedProfileConfig(server.url));

    const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

    expect(result.code).toBe(0);
    expect(server.requests.filter((r) => r.path === "/connect/github")).toHaveLength(0);
    expect(server.requests.some((r) => r.path === "/admin/sessions")).toBe(false);
    expect(result.stderr).not.toContain("/connect/github?session=");
  });

  it("includes the config's routing as a plain text binding in the version upload", async () => {
    const routing = {
      inboxes: {
        default: { subscribe: [{ source: "github", event_types: ["pull_request.*"] }] },
      },
    };
    config = await makeConfigDir("pulse-deployed", {
      ...deployedProfileConfig(server.url),
      routing,
    });

    const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

    expect(result.code).toBe(0);
    const upload = scriptUploads(server)[0]!;
    // The multipart body contains the metadata JSON with the ROUTING_CONFIG binding
    expect(upload.body).toContain("ROUTING_CONFIG");
    expect(upload.body).toContain("plain_text");
    expect(upload.body).toContain("pull_request.*");
  });

  it("omits the ROUTING_CONFIG binding when the config has no routing", async () => {
    config = await makeConfigDir("pulse-deployed", deployedProfileConfig(server.url));

    const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

    expect(result.code).toBe(0);
    expect(scriptUploads(server)[0]!.body).not.toContain("ROUTING_CONFIG");
  });

  it("exits with an error before deploying when routing is invalid", async () => {
    config = await makeConfigDir("pulse-deployed", {
      ...deployedProfileConfig(server.url),
      routing: {
        inboxes: { default: { subscribe: [{ source: "github", event_types: [""] }] } },
      },
    });

    const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("Invalid config file format");
    expect(scriptUploads(server)).toHaveLength(0);
  });

  it("verifies worker startup via /admin/status with a Bearer admin_token after deploying", async () => {
    config = await makeConfigDir("pulse-deployed", deployedProfileConfig(server.url));

    const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

    expect(result.code).toBe(0);
    const statusChecks = server.requests.filter((r) => r.path === "/admin/status");
    expect(statusChecks.length).toBeGreaterThan(0);
    expect(statusChecks[0]!.headers.authorization).toBe(`Bearer ${savedSecrets.admin_token}`);
    // The admin token is never put in the URL
    expect(statusChecks[0]!.url.search).toBe("");
    expect(result.stderr).toContain("OK");
  });

  describe("Cron Trigger", () => {
    it("registers the single trigger when a schedule is declared, and notes the delay", async () => {
      config = await makeConfigDir("pulse-deployed", withRouting(server.url, SCHEDULED_ROUTING));

      const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

      expect(result.code).toBe(0);
      expect(scheduleWrites(server)).toEqual([[{ cron: "* * * * *" }]]);
      expect(result.stderr).toContain("up to 15 minutes");
      // Cron Triggers are written only after the script upload succeeded
      const order = server.requests.map((r) =>
        SCRIPT_PATH.test(r.path) ? "script" : SCHEDULES_PATH.test(r.path) ? r.method : null,
      );
      expect(order.filter((o) => o !== null)).toEqual(["script", "GET", "PUT"]);
    });

    it("leaves an already registered trigger alone and does not repeat the note", async () => {
      await server.close();
      server = await startMockServer(cloudflareHandler({ crons: ["* * * * *"] }));
      config = await makeConfigDir("pulse-deployed", withRouting(server.url, SCHEDULED_ROUTING));

      const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

      expect(result.code).toBe(0);
      expect(scheduleWrites(server)).toEqual([]);
      expect(result.stderr).not.toContain("15 minutes");
    });

    it("removes the trigger when no schedule is declared", async () => {
      await server.close();
      server = await startMockServer(cloudflareHandler({ crons: ["* * * * *"] }));
      config = await makeConfigDir("pulse-deployed", withRouting(server.url));

      const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

      expect(result.code).toBe(0);
      expect(scheduleWrites(server)).toEqual([[]]);
      expect(result.stderr).toContain("Removed the Cron Trigger");
    });

    it("writes nothing when there is no schedule and no trigger", async () => {
      config = await makeConfigDir("pulse-deployed", withRouting(server.url));

      const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

      expect(result.code).toBe(0);
      expect(scheduleWrites(server)).toEqual([]);
    });

    it.each([
      ["reading", "GET" as const, "failed to read", []],
      ["updating", "PUT" as const, "failed to update", [[{ cron: "* * * * *" }]]],
    ])(
      "exits non-zero after the upload when %s the Cron Triggers fails, with Cloudflare's error",
      async (_label, failSchedules, message, attemptedWrites) => {
        await server.close();
        server = await startMockServer(cloudflareHandler({ failSchedules }));
        config = await makeConfigDir("pulse-deployed", withRouting(server.url, SCHEDULED_ROUTING));

        const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

        expect(result.code).not.toBe(0);
        expect(scriptUploads(server)).toHaveLength(1);
        expect(scheduleWrites(server)).toEqual(attemptedWrites);
        expect(result.stderr).toContain(message);
        expect(result.stderr).toContain(CRON_API_ERROR.message);
        expect(result.stderr).toContain("re-run the deploy");
      },
    );

    it.each([
      ["an invalid cron", { cron: "0 9 * *", timezone: "UTC" }],
      ["a timezone other than UTC", { cron: "0 0 * * 1", timezone: "Asia/Tokyo" }],
    ])("exits with an error before deploying for %s", async (_label, schedule) => {
      config = await makeConfigDir(
        "pulse-deployed",
        withRouting(server.url, {
          inboxes: { routine: { schedules: { weekly_report: schedule } } },
        }),
      );

      const result = await runCli(["deploy"], { env: deployEnv(server, config.configDir) });

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("Invalid config file format");
      expect(server.requests).toHaveLength(0);
    });
  });
});

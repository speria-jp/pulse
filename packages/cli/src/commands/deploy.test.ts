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

/** Mock handler for the Cloudflare API (under /cf) and the worker's /admin/status */
const cloudflareHandler = (): MockHandler => {
  let deployId: string | null = null;
  return (req) => {
    if (req.method === "PUT" && /^\/cf\/accounts\/[^/]+\/workers\/scripts\/[^/]+$/.test(req.path)) {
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
  server.requests.filter((r) => r.method === "PUT" && r.path.includes("/workers/scripts/"));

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
});

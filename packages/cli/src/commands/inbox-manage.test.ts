/**
 * Testcases: docs/specs/testcases/cli.md §pulse inbox create / update / delete
 * Runs against a mock Cloudflare API ({mock}/cf) and a mock worker endpoint ({mock}),
 * verifying that management commands edit the config's routing and run deploy.
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { SUPPORTED_SOURCES } from "../sources.js";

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

const cloudflareHandler = (): MockHandler => {
  let deployId: string | null = null;
  return (req) => {
    // No Cron Triggers registered; these tests declare no schedules
    if (/^\/cf\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/schedules$/.test(req.path)) {
      return { body: { success: true, result: { schedules: [] } } };
    }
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

const profileConfig = (endpoint: string, routing?: object): Record<string, unknown> => ({
  worker_name: "pulse-inbox",
  endpoint,
  inbox: "default",
  credential: "saved-credential",
  encryption_key: "saved-encryption-key",
  admin_token: "saved-admin-token",
  cloudflare_account_id: ACCOUNT_ID,
  cloudflare_auth: "env",
  ...(routing !== undefined ? { routing } : {}),
});

const manageEnv = (server: MockServer, configDir: string): Record<string, string> => ({
  PULSE_CONFIG_DIR: configDir,
  PULSE_CLOUDFLARE_API: `${server.url}/cf`,
  PULSE_DEPLOY_ENDPOINT: server.url,
  PULSE_WORKER_BUNDLE: bundlePath,
  PULSE_POLL_INTERVAL_MS: "25",
  PULSE_NO_BROWSER: "1",
  CLOUDFLARE_API_TOKEN: API_TOKEN,
  CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
});

const readRouting = async (configDir: string): Promise<Record<string, unknown> | undefined> => {
  const raw = await readFile(join(configDir, "profiles", "pulse-inbox", "config.json"), "utf-8");
  return (JSON.parse(raw) as { routing?: Record<string, unknown> }).routing;
};

const EXISTING_ROUTING = {
  inboxes: {
    default: { subscribe: [{ source: "github", event_types: ["*"] }] },
  },
};

describe("pulse inbox create / update / delete", () => {
  let server: MockServer;
  let config: TestConfigDir;

  beforeEach(async () => {
    server = await startMockServer(cloudflareHandler());
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  it("create adds the inbox to the routing config and deploys it", async () => {
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url, EXISTING_ROUTING));

    const result = await runCli(["inbox", "create", "ci-watch", "--subscribe", "github:push.*"], {
      env: manageEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    const routing = (await readRouting(config.configDir)) as {
      inboxes: Record<string, { subscribe: unknown[] }>;
    };
    expect(routing.inboxes["ci-watch"]).toEqual({
      subscribe: [{ source: "github", event_types: ["push.*"] }],
    });
    // Deploy ran and the uploaded ROUTING_CONFIG contains the new inbox
    const uploads = scriptUploads(server);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]!.body).toContain("ci-watch");
    expect(uploads[0]!.body).toContain("ROUTING_CONFIG");
  });

  it("create errors without --subscribe", async () => {
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url, EXISTING_ROUTING));

    const result = await runCli(["inbox", "create", "ci-watch"], {
      env: manageEnv(server, config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--subscribe is required");
    expect(server.requests).toHaveLength(0);
  });

  it("create errors for an existing name and suggests update", async () => {
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url, EXISTING_ROUTING));

    const result = await runCli(["inbox", "create", "default", "--subscribe", "github:push.*"], {
      env: manageEnv(server, config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("already exists");
    expect(result.stderr).toContain("pulse inbox update");
    expect(server.requests).toHaveLength(0);
  });

  it("create on a profile without routing materializes the implicit default first", async () => {
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url));

    const result = await runCli(
      ["inbox", "create", "ci-watch", "--subscribe", "github:push.*", "--no-deploy"],
      { env: manageEnv(server, config.configDir) },
    );

    expect(result.code).toBe(0);
    const routing = (await readRouting(config.configDir)) as {
      inboxes: Record<string, { subscribe: Array<{ source: string; event_types: string[] }> }>;
    };
    // The implicit default-subscribes-everything behavior is written out explicitly
    // as a subscribe-all rule for every supported source (specs/cli.md 4.2)
    expect(routing.inboxes["default"]!.subscribe).toEqual(
      SUPPORTED_SOURCES.map((source) => ({ source, event_types: ["*"] })),
    );
    expect(routing.inboxes["ci-watch"]).toBeDefined();
  });

  it("update replaces the subscribe rules and deploys", async () => {
    config = await makeConfigDir(
      "pulse-inbox",
      profileConfig(server.url, {
        inboxes: {
          ...EXISTING_ROUTING.inboxes,
          "ci-watch": { subscribe: [{ source: "github", event_types: ["push.*"] }] },
        },
      }),
    );

    const result = await runCli(
      ["inbox", "update", "ci-watch", "--subscribe", "github:workflow_run.*"],
      { env: manageEnv(server, config.configDir) },
    );

    expect(result.code).toBe(0);
    const routing = (await readRouting(config.configDir)) as {
      inboxes: Record<string, { subscribe: unknown[] }>;
    };
    // Replaced, not merged
    expect(routing.inboxes["ci-watch"]).toEqual({
      subscribe: [{ source: "github", event_types: ["workflow_run.*"] }],
    });
    expect(scriptUploads(server)).toHaveLength(1);
  });

  it("update keeps the inbox's retention_seconds", async () => {
    config = await makeConfigDir(
      "pulse-inbox",
      profileConfig(server.url, {
        inboxes: {
          "ci-watch": {
            subscribe: [{ source: "github", event_types: ["push.*"] }],
            retention_seconds: 259200,
          },
        },
      }),
    );

    const result = await runCli(
      ["inbox", "update", "ci-watch", "--subscribe", "github:workflow_run.*", "--no-deploy"],
      { env: manageEnv(server, config.configDir) },
    );

    expect(result.code).toBe(0);
    const routing = (await readRouting(config.configDir)) as {
      inboxes: Record<string, unknown>;
    };
    expect(routing.inboxes["ci-watch"]).toEqual({
      subscribe: [{ source: "github", event_types: ["workflow_run.*"] }],
      retention_seconds: 259200,
    });
  });

  it("update keeps the inbox's schedules", async () => {
    const schedules = {
      weekly_report: {
        cron: "0 0 * * 1",
        timezone: "UTC",
        data: { prompt: "Summarize last week's merged PRs" },
      },
    };
    config = await makeConfigDir(
      "pulse-inbox",
      profileConfig(server.url, {
        inboxes: {
          "ci-watch": { subscribe: [{ source: "github", event_types: ["push.*"] }], schedules },
        },
      }),
    );

    const result = await runCli(
      ["inbox", "update", "ci-watch", "--subscribe", "github:workflow_run.*", "--no-deploy"],
      { env: manageEnv(server, config.configDir) },
    );

    expect(result.code).toBe(0);
    const routing = (await readRouting(config.configDir)) as {
      inboxes: Record<string, unknown>;
    };
    expect(routing.inboxes["ci-watch"]).toEqual({
      subscribe: [{ source: "github", event_types: ["workflow_run.*"] }],
      schedules,
    });
  });

  it("update errors for a missing name and suggests create", async () => {
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url, EXISTING_ROUTING));

    const result = await runCli(["inbox", "update", "nope", "--subscribe", "github:push.*"], {
      env: manageEnv(server, config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("does not exist");
    expect(result.stderr).toContain("pulse inbox create");
    expect(server.requests).toHaveLength(0);
  });

  it("delete removes the inbox, deploys, and notes retention for stored events", async () => {
    config = await makeConfigDir(
      "pulse-inbox",
      profileConfig(server.url, {
        inboxes: {
          ...EXISTING_ROUTING.inboxes,
          "ci-watch": { subscribe: [{ source: "github", event_types: ["push.*"] }] },
        },
      }),
    );

    const result = await runCli(["inbox", "delete", "ci-watch"], {
      env: manageEnv(server, config.configDir),
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("retention");
    const routing = (await readRouting(config.configDir)) as {
      inboxes: Record<string, unknown>;
    };
    expect(routing.inboxes["ci-watch"]).toBeUndefined();
    expect(routing.inboxes["default"]).toBeDefined();
    expect(scriptUploads(server)).toHaveLength(1);
  });

  it("delete errors for a missing name", async () => {
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url, EXISTING_ROUTING));

    const result = await runCli(["inbox", "delete", "nope"], {
      env: manageEnv(server, config.configDir),
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("does not exist");
    expect(server.requests).toHaveLength(0);
  });

  it("--no-deploy edits the config without calling the Cloudflare API", async () => {
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url, EXISTING_ROUTING));

    const result = await runCli(
      ["inbox", "create", "ci-watch", "--subscribe", "github:push.*", "--no-deploy"],
      { env: manageEnv(server, config.configDir) },
    );

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("pulse deploy");
    const routing = (await readRouting(config.configDir)) as {
      inboxes: Record<string, unknown>;
    };
    expect(routing.inboxes["ci-watch"]).toBeDefined();
    expect(server.requests).toHaveLength(0);
  });

  it("errors on an invalid --subscribe value without touching the config", async () => {
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url, EXISTING_ROUTING));

    for (const bad of ["no-colon", "github:", ":push.*", "github:Push.*"]) {
      const result = await runCli(["inbox", "create", "ci-watch", "--subscribe", bad], {
        env: manageEnv(server, config.configDir),
      });
      expect(result.code, `should fail: ${bad}`).not.toBe(0);
    }

    const routing = (await readRouting(config.configDir)) as {
      inboxes: Record<string, unknown>;
    };
    expect(routing.inboxes["ci-watch"]).toBeUndefined();
    expect(server.requests).toHaveLength(0);
  });
});

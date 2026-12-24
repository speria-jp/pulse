/**
 * Testcases: docs/specs/testcases/cli.md §pulse inbox usage, §pulse inbox show
 * Runs against a mock Worker ({mock}/admin/inboxes).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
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
import { mockInboxDefinitions, type MockInboxDefinitions } from "../test/mock-inbox-definitions.js";

const ADMIN_TOKEN = "saved-admin-token";

const profileConfig = (endpoint: string): Record<string, unknown> => ({
  worker_name: "pulse-inbox",
  endpoint,
  inbox: "default",
  credential: "saved-credential",
  encryption_key: "saved-encryption-key",
  admin_token: ADMIN_TOKEN,
  cloudflare_account_id: "test-account-id",
  cloudflare_auth: "env",
});

const DEFAULT_ONLY = { default: { subscribe: [{ source: "github", event_types: ["*"] }] } };

// Keys deliberately out of the display's order
const ORCA_ROUTER = {
  schedules: {
    weekly_report: { data: { prompt: "PRs", channel: "dev" }, timezone: "UTC", cron: "0 0 * * 1" },
  },
  retention_seconds: 86400,
  subscribe: [{ event_types: ["pull_request.*"], source: "github" }],
};

const ORCA_ROUTER_DISPLAY = `{
  "inbox": "orca-router",
  "subscribe": [
    {
      "source": "github",
      "event_types": [
        "pull_request.*"
      ]
    }
  ],
  "retention_seconds": 86400,
  "schedules": {
    "weekly_report": {
      "cron": "0 0 * * 1",
      "timezone": "UTC",
      "data": {
        "channel": "dev",
        "prompt": "PRs"
      }
    }
  }
}
`;

describe("pulse inbox usage", () => {
  let config: TestConfigDir;

  beforeEach(async () => {
    config = await makeEmptyConfigDir();
  });

  afterEach(async () => {
    await config.cleanup();
  });

  const inbox = (args: string[]) =>
    runCli(["inbox", ...args], { env: { PULSE_CONFIG_DIR: config.configDir } });

  it.each([[["--help"]], [["-h"]], [["show", "--help"]]])(
    "%j prints the usage to stderr and exits 0, with no profile",
    async (args) => {
      const result = await inbox(args);

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Usage: pulse inbox <subcommand>");
      expect(result.stderr).toContain("show <inbox>");
    },
  );

  it.each([[[]], [["bogus"]]])("%j prints the usage and exits 1", async (args) => {
    const result = await inbox(args);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Usage: pulse inbox <subcommand>");
  });
});

describe("pulse inbox show / diff / apply", () => {
  let server: MockServer;
  let config: TestConfigDir;
  let definitions: MockInboxDefinitions;
  // Overrides the mock Worker's answer, for paths it returns non-null for
  let override: ((req: MockRequest) => MockResponse | null) | undefined;

  beforeEach(async () => {
    definitions = mockInboxDefinitions({
      adminToken: ADMIN_TOKEN,
      initial: { ...DEFAULT_ONLY, "orca-router": ORCA_ROUTER },
    });
    override = undefined;
    server = await startMockServer((req) => {
      const overridden = override?.(req);
      if (overridden) return overridden;
      const answered = definitions.handle(req);
      if (answered !== null) return answered;
      return { status: 404, body: { message: `unexpected request: ${req.method} ${req.path}` } };
    });
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url));
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  const show = (args: string[]) =>
    runCli(["inbox", "show", ...args], { env: { PULSE_CONFIG_DIR: config.configDir } });

  describe("show", () => {
    it("writes the deployed definition to stdout as the display", async () => {
      const result = await show(["orca-router"]);

      expect(result.code).toBe(0);
      expect(result.stdout).toBe(ORCA_ROUTER_DISPLAY);
      const [get] = server.requests;
      expect(server.requests).toHaveLength(1);
      expect(get!.method).toBe("GET");
      expect(get!.path).toBe("/admin/inboxes/orca-router");
      expect(get!.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
      expect(get!.url.search).toBe("");
    });

    it("exits 1 with nothing on stdout for an undeclared inbox", async () => {
      const result = await show(["nope"]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("inbox 'nope' is not declared");
    });

    it.each([[[]], [["a", "b"]], [["../etc"]], [["orca-router", "--json"]]])(
      "exits 1 without a request for the arguments %j",
      async (args) => {
        const result = await show(args);

        expect(result.code).toBe(1);
        expect(server.requests).toHaveLength(0);
      },
    );

    it("exits 1 pointing to pulse setup when the profile has no admin_token", async () => {
      await config.cleanup();
      const { admin_token: _dropped, ...rest } = profileConfig(server.url);
      config = await makeConfigDir("pulse-inbox", rest);

      const result = await show(["orca-router"]);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("pulse setup");
      expect(server.requests).toHaveLength(0);
    });

    it("exits 1 telling the user to run pulse deploy on a Worker that predates definitions", async () => {
      override = (req) =>
        req.path === "/admin/status"
          ? { body: { deploy_id: "old" } }
          : { status: 401, body: { code: "unauthorized", message: "Invalid credential" } };

      const result = await show(["orca-router"]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("pulse deploy");
    });
  });
});

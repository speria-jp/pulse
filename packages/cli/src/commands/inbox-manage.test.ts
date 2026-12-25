/**
 * Testcases: docs/specs/testcases/cli.md §pulse inbox create / update / delete
 * Runs against a mock Worker ({mock}/admin/inboxes) and a mock Cloudflare API
 * ({mock}/cf), verifying that the commands write definitions through the admin API
 * and touch Cloudflare only to converge the Cron Trigger.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  makeConfigDir,
  runCli,
  startMockServer,
  type MockRequest,
  type MockResponse,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";
import { mockInboxDefinitions, type MockInboxDefinitions } from "../test/mock-inbox-definitions.js";

const ACCOUNT_ID = "test-account-id";
const API_TOKEN = "test-api-token";
const ADMIN_TOKEN = "saved-admin-token";

const SCHEDULES_PATH = /^\/cf\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/schedules$/;

const profileConfig = (endpoint: string): Record<string, unknown> => ({
  worker_name: "pulse-inbox",
  endpoint,
  inbox: "default",
  credential: "saved-credential",
  encryption_key: "saved-encryption-key",
  admin_token: ADMIN_TOKEN,
  cloudflare_account_id: ACCOUNT_ID,
  cloudflare_auth: "env",
});

const DEFAULT_ONLY = { default: { subscribe: [{ source: "github", event_types: ["*"] }] } };

const WEEKLY = { weekly_report: { cron: "0 0 * * 1", timezone: "UTC", data: { prompt: "PRs" } } };

describe("pulse inbox create / update / delete", () => {
  let server: MockServer;
  let config: TestConfigDir;
  let definitions: MockInboxDefinitions;
  let crons: string[];
  // Overrides the mock Worker's answer, for paths it returns non-null for
  let override: ((req: MockRequest) => MockResponse | null) | undefined;

  beforeEach(async () => {
    definitions = mockInboxDefinitions({ adminToken: ADMIN_TOKEN, initial: DEFAULT_ONLY });
    crons = [];
    override = undefined;
    server = await startMockServer((req) => {
      const overridden = override?.(req);
      if (overridden) return overridden;
      const answered = definitions.handle(req);
      if (answered !== null) return answered;
      if (SCHEDULES_PATH.test(req.path)) {
        if (req.method === "PUT") {
          crons = (JSON.parse(req.body) as { cron: string }[]).map((s) => s.cron);
        }
        return { body: { success: true, result: { schedules: crons.map((cron) => ({ cron })) } } };
      }
      return { status: 404, body: { message: `unexpected request: ${req.method} ${req.path}` } };
    });
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url));
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  const env = (extra: Record<string, string> = {}): Record<string, string> => ({
    PULSE_CONFIG_DIR: config.configDir,
    PULSE_CLOUDFLARE_API: `${server.url}/cf`,
    CLOUDFLARE_API_TOKEN: API_TOKEN,
    CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
    ...extra,
  });

  const inbox = (args: string[], extra?: Record<string, string>) =>
    runCli(["inbox", ...args], { env: env(extra) });

  const writes = (): MockRequest[] =>
    server.requests.filter((r) => r.method === "PUT" || r.method === "DELETE");

  const cloudflareRequests = (): MockRequest[] =>
    server.requests.filter((r) => r.path.startsWith("/cf/"));

  it("create writes the definition with expected_revision null, and nothing else", async () => {
    const result = await inbox(["create", "ci-watch", "--subscribe", "github:push.*"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("Created inbox 'ci-watch'");
    const [put] = writes();
    expect(put!.method).toBe("PUT");
    expect(put!.path).toBe("/admin/inboxes/ci-watch");
    expect(put!.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
    expect(put!.url.search).toBe("");
    expect(JSON.parse(put!.body)).toEqual({
      expected_revision: null,
      definition: { subscribe: [{ source: "github", event_types: ["push.*"] }] },
    });
    expect(definitions.definitions()["ci-watch"]).toEqual({
      subscribe: [{ source: "github", event_types: ["push.*"] }],
    });
    // No schedule count crossed 0, so no deploy and no Cloudflare call
    expect(cloudflareRequests()).toEqual([]);
  });

  it("create errors without --subscribe", async () => {
    const result = await inbox(["create", "ci-watch"]);

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("--subscribe is required");
    expect(server.requests).toHaveLength(0);
  });

  it("create on an existing name (409) exits 1 and suggests update", async () => {
    const result = await inbox(["create", "default", "--subscribe", "github:push.*"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("already exists");
    expect(result.stderr).toContain("pulse inbox update");
    expect(definitions.definitions()["default"]).toEqual(DEFAULT_ONLY.default);
  });

  it("update replaces only the subscribe rules, keeping retention_seconds and schedules", async () => {
    definitions = mockInboxDefinitions({
      adminToken: ADMIN_TOKEN,
      initial: {
        ...DEFAULT_ONLY,
        "ci-watch": {
          subscribe: [{ source: "github", event_types: ["push.*"] }],
          retention_seconds: 259200,
          schedules: WEEKLY,
        },
      },
    });

    const result = await inbox(["update", "ci-watch", "--subscribe", "github:workflow_run.*"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    const [get] = server.requests;
    expect(get!.method).toBe("GET");
    expect(get!.path).toBe("/admin/inboxes/ci-watch");
    const [put] = writes();
    expect(JSON.parse(put!.body)).toEqual({
      expected_revision: 1,
      definition: {
        subscribe: [{ source: "github", event_types: ["workflow_run.*"] }],
        retention_seconds: 259200,
        schedules: WEEKLY,
      },
    });
    expect(cloudflareRequests()).toEqual([]);
  });

  it("update on a missing name (404) exits 1, suggests create, and writes nothing", async () => {
    const result = await inbox(["update", "nope", "--subscribe", "github:push.*"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("does not exist");
    expect(result.stderr).toContain("pulse inbox create");
    expect(writes()).toEqual([]);
  });

  it("update exits 1 telling the user to re-run when the write loses the compare-and-swap", async () => {
    override = (req) =>
      req.method === "PUT"
        ? { status: 409, body: { code: "conflict", message: "revision mismatch" } }
        : null;

    const result = await inbox(["update", "default", "--subscribe", "github:push.*"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("changed between reading and writing it");
    expect(result.stderr).toContain("Re-run");
  });

  it("delete removes the definition and notes retention for stored events", async () => {
    definitions = mockInboxDefinitions({
      adminToken: ADMIN_TOKEN,
      initial: { ...DEFAULT_ONLY, "ci-watch": { subscribe: [] } },
    });

    const result = await inbox(["delete", "ci-watch"]);

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("retention");
    const [del] = writes();
    expect(del!.method).toBe("DELETE");
    expect(del!.path).toBe("/admin/inboxes/ci-watch");
    expect(Object.keys(definitions.definitions())).toEqual(["default"]);
  });

  it("delete on a missing name (404) exits 1", async () => {
    const result = await inbox(["delete", "nope"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("does not exist");
  });

  it("rejects --no-deploy, which no longer exists, before any request", async () => {
    const result = await inbox([
      "create",
      "ci-watch",
      "--subscribe",
      "github:push.*",
      "--no-deploy",
    ]);

    expect(result.code).not.toBe(0);
    expect(server.requests).toHaveLength(0);
  });

  it("errors on an invalid --subscribe value without any request", async () => {
    for (const bad of ["no-colon", "github:", ":push.*", "github:Push.*"]) {
      const result = await inbox(["create", "ci-watch", "--subscribe", bad]);
      expect(result.code, `should fail: ${bad}`).not.toBe(0);
    }

    expect(server.requests).toHaveLength(0);
  });

  it.each([["create"], ["update"], ["delete"]])(
    "%s exits 1 pointing to pulse setup when the profile has no admin_token",
    async (subcommand) => {
      await config.cleanup();
      const { admin_token: _dropped, ...rest } = profileConfig(server.url);
      config = await makeConfigDir("pulse-inbox", rest);

      const result = await inbox([subcommand, "ci-watch", "--subscribe", "github:push.*"]);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("pulse setup");
      expect(server.requests).toHaveLength(0);
    },
  );

  it("exits 1 telling the user to run pulse deploy on a Worker that predates definitions", async () => {
    override = (req) =>
      req.path === "/admin/status"
        ? { body: { deploy_id: "old" } }
        : req.path.startsWith("/admin/")
          ? { status: 401, body: { code: "unauthorized", message: "Invalid credential" } }
          : null;

    const result = await inbox(["create", "ci-watch", "--subscribe", "github:push.*"]);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("predates inbox definitions");
    expect(result.stderr).toContain("pulse deploy");
  });

  describe("Cron Trigger", () => {
    beforeEach(() => {
      definitions = mockInboxDefinitions({
        adminToken: ADMIN_TOKEN,
        initial: { ...DEFAULT_ONLY, routine: { schedules: WEEKLY } },
      });
      crons = ["* * * * *"];
    });

    it("delete of the inbox with the last schedule removes the trigger", async () => {
      const result = await inbox(["delete", "routine"]);

      expect(result.code).toBe(0);
      expect(crons).toEqual([]);
      expect(result.stderr).toContain("Removed the Cron Trigger");
      const auth = cloudflareRequests().map((r) => r.headers.authorization);
      expect(new Set(auth)).toEqual(new Set([`Bearer ${API_TOKEN}`]));
    });

    it("a write that leaves the count above 0 makes no Cloudflare request, even without credentials", async () => {
      const result = await inbox(["update", "routine", "--subscribe", "github:push.*"], {
        CLOUDFLARE_API_TOKEN: "",
      });

      expect(result.code).toBe(0);
      expect(cloudflareRequests()).toEqual([]);
    });

    it("exits 1 with the definition applied when no Cloudflare credential is available", async () => {
      const result = await inbox(["delete", "routine"], { CLOUDFLARE_API_TOKEN: "" });

      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("The definition is applied");
      expect(result.stderr).toContain("pulse deploy");
      expect(Object.keys(definitions.definitions())).toEqual(["default"]);
      expect(crons).toEqual(["* * * * *"]);
    });

    it("uses the saved wrangler login without a prompt and writes nothing to stdout", async () => {
      const home = await mkdtemp(join(tmpdir(), "pulse-home-"));
      try {
        await mkdir(join(home, ".wrangler", "config"), { recursive: true });
        await writeFile(
          join(home, ".wrangler", "config", "default.toml"),
          'oauth_token = "wrangler-token"\nexpiration_time = "2099-01-01T00:00:00.000Z"\n',
        );
        await config.cleanup();
        config = await makeConfigDir("pulse-inbox", {
          ...profileConfig(server.url),
          cloudflare_auth: "wrangler",
        });

        const result = await inbox(["delete", "routine"], {
          HOME: home,
          CLOUDFLARE_API_TOKEN: "",
          CLOUDFLARE_ACCOUNT_ID: "",
        });

        expect(result.code).toBe(0);
        expect(result.stdout).toBe("");
        expect(crons).toEqual([]);
        const auth = cloudflareRequests().map((r) => r.headers.authorization);
        expect(new Set(auth)).toEqual(new Set(["Bearer wrangler-token"]));
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    });
  });
});

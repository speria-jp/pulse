/**
 * Testcases: docs/specs/testcases/cli.md §pulse inbox list / peek
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  consumerConfig,
  makeConfigDir,
  runCli,
  startMockServer,
  type MockResponse,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";
import { mockInboxDefinitions, type MockInboxDefinitions } from "../test/mock-inbox-definitions.js";

const ADMIN_TOKEN = "test-admin-token";

const events = [
  { id: "evt_1", status: "pending" },
  { id: "evt_2", status: "pending" },
  { id: "evt_3", status: "leased" },
  { id: "evt_4", status: "dead_lettered" },
];

const parseLines = (stdout: string): Array<Record<string, unknown>> =>
  stdout
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

describe("pulse inbox", () => {
  let server: MockServer;
  let config: TestConfigDir;
  let definitions: MockInboxDefinitions;
  // Overrides the mock Worker's answer for /admin/* paths
  let admin: ((path: string) => MockResponse | null) | undefined;

  beforeEach(async () => {
    definitions = mockInboxDefinitions({ adminToken: ADMIN_TOKEN });
    admin = undefined;
    server = await startMockServer((req) => {
      const overridden = admin?.(req.path);
      if (overridden) return overridden;
      const answered = definitions.handle(req);
      if (answered !== null) return answered;
      if (req.method === "GET" && req.path === "/events/peek") {
        return { body: events };
      }
      return { status: 404, body: { code: "not_found", message: "event not found" } };
    });
    config = await makeConfigDir("test", {
      ...consumerConfig(server.url),
      admin_token: ADMIN_TOKEN,
    });
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  const list = () => runCli(["inbox", "list"], { env: { PULSE_CONFIG_DIR: config.configDir } });

  it("list shows pending / leased / dead-letter counts", async () => {
    const result = await list();

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.counts).toEqual({
      pending: 2,
      leased: 1,
      dead_lettered: 1,
      completed: 0,
    });
    expect(parsed.total).toBe(4);
    expect(parsed.schedules).toEqual([]);
  });

  it("peek does not mutate state (only issues GET requests)", async () => {
    const result = await runCli(["inbox", "peek"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    expect(server.requests.length).toBeGreaterThan(0);
    for (const req of server.requests) {
      expect(req.method).toBe("GET");
    }
  });

  it("passes the global --inbox option to the API as the inbox query parameter", async () => {
    const result = await runCli(["inbox", "peek", "--inbox", "ci-watch"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    const peekRequests = server.requests.filter((r) => r.path === "/events/peek");
    expect(peekRequests.length).toBeGreaterThan(0);
    expect(peekRequests[0]!.url.searchParams.get("inbox")).toBe("ci-watch");
  });

  it("list shows every deployed inbox in ascending name order, one line each", async () => {
    definitions = mockInboxDefinitions({
      adminToken: ADMIN_TOKEN,
      initial: {
        default: { subscribe: [{ source: "github", event_types: ["*"] }] },
        "ci-watch": { subscribe: [{ source: "github", event_types: ["push.*"] }] },
      },
    });

    const result = await list();

    expect(result.code).toBe(0);
    const lines = parseLines(result.stdout);
    expect(lines.map((l) => l["inbox"])).toEqual(["ci-watch", "default"]);
    // Each line carries its subscribe rules and per-inbox counts
    expect(lines[0]!["subscribe"]).toEqual([{ source: "github", event_types: ["push.*"] }]);
    const inboxParams = server.requests
      .filter((r) => r.path === "/events/peek")
      .map((r) => r.url.searchParams.get("inbox"));
    expect(inboxParams).toEqual(["ci-watch", "default"]);
    const read = server.requests.find((r) => r.path === "/admin/inboxes")!;
    expect(read.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
    expect(read.url.search).toBe("");
  });

  it("list reads the deployed definitions, not the profile's routing", async () => {
    await config.cleanup();
    config = await makeConfigDir("test", {
      ...consumerConfig(server.url),
      admin_token: ADMIN_TOKEN,
      routing: { inboxes: { stale: { subscribe: [] } } },
    });

    const result = await list();

    expect(result.code).toBe(0);
    expect(parseLines(result.stdout).map((l) => l["inbox"])).toEqual(["default"]);
  });

  it("list shows each inbox's effective retention_seconds", async () => {
    definitions = mockInboxDefinitions({
      adminToken: ADMIN_TOKEN,
      initial: {
        long: { subscribe: [], retention_seconds: 259200 },
        plain: { subscribe: [] },
      },
    });

    const result = await list();

    expect(result.code).toBe(0);
    const lines = parseLines(result.stdout);
    expect(lines.find((l) => l["inbox"] === "long")!["retention_seconds"]).toBe(259200);
    expect(lines.find((l) => l["inbox"] === "plain")!["retention_seconds"]).toBe(86400);
  });

  it("list shows each inbox's schedule names in ascending order", async () => {
    definitions = mockInboxDefinitions({
      adminToken: ADMIN_TOKEN,
      initial: {
        routine: {
          schedules: {
            weekly_report: { cron: "0 0 * * 1", timezone: "UTC" },
            month_end: { cron: "0 9 L * *", timezone: "UTC" },
          },
        },
        plain: { subscribe: [] },
      },
    });

    const result = await list();

    expect(result.code).toBe(0);
    const lines = parseLines(result.stdout);
    expect(lines.find((l) => l["inbox"] === "routine")!["schedules"]).toEqual([
      "month_end",
      "weekly_report",
    ]);
    expect(lines.find((l) => l["inbox"] === "plain")!["schedules"]).toEqual([]);
  });

  it("list exits 1 pointing to pulse setup when the profile has no admin_token", async () => {
    await config.cleanup();
    config = await makeConfigDir("test", consumerConfig(server.url));

    const result = await list();

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("pulse setup");
    expect(server.requests).toHaveLength(0);
  });

  it("list exits 1 telling the user to run pulse deploy on a Worker that predates definitions", async () => {
    admin = (path) =>
      path === "/admin/status"
        ? { body: { deploy_id: "old" } }
        : path.startsWith("/admin/")
          ? { status: 401, body: { code: "unauthorized", message: "Invalid credential" } }
          : null;

    const result = await list();

    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("predates inbox definitions");
    expect(result.stderr).toContain("pulse deploy");
  });
});

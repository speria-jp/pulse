/**
 * Testcases: docs/specs/testcases/cli.md §pulse inbox list / peek
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  consumerConfig,
  makeConfigDir,
  runCli,
  startMockServer,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";

const events = [
  { id: "evt_1", status: "pending" },
  { id: "evt_2", status: "pending" },
  { id: "evt_3", status: "leased" },
  { id: "evt_4", status: "dead_lettered" },
];

describe("pulse inbox", () => {
  let server: MockServer;
  let config: TestConfigDir;

  beforeEach(async () => {
    server = await startMockServer((req) => {
      if (req.method === "GET" && req.path === "/events/peek") {
        return { body: events };
      }
      return { status: 404, body: { code: "not_found", message: "event not found" } };
    });
    config = await makeConfigDir("test", consumerConfig(server.url));
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  it("list shows pending / leased / dead-letter counts", async () => {
    const result = await runCli(["inbox", "list"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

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

  it("list shows every inbox declared in the routing config, one line each", async () => {
    await config.cleanup();
    config = await makeConfigDir("test", {
      ...consumerConfig(server.url),
      routing: {
        inboxes: {
          default: { subscribe: [{ source: "github", event_types: ["*"] }] },
          "ci-watch": { subscribe: [{ source: "github", event_types: ["push.*"] }] },
        },
      },
    });

    const result = await runCli(["inbox", "list"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l["inbox"])).toEqual(["default", "ci-watch"]);
    // Each line carries its subscribe rules and per-inbox counts
    expect(lines[1]!["subscribe"]).toEqual([{ source: "github", event_types: ["push.*"] }]);
    const inboxParams = server.requests
      .filter((r) => r.path === "/events/peek")
      .map((r) => r.url.searchParams.get("inbox"));
    expect(inboxParams).toEqual(["default", "ci-watch"]);
  });

  it("list shows each inbox's effective retention_seconds", async () => {
    await config.cleanup();
    config = await makeConfigDir("test", {
      ...consumerConfig(server.url),
      routing: {
        inboxes: {
          long: { subscribe: [], retention_seconds: 259200 },
          plain: { subscribe: [] },
        },
      },
    });

    const result = await runCli(["inbox", "list"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.find((l) => l["inbox"] === "long")!["retention_seconds"]).toBe(259200);
    expect(lines.find((l) => l["inbox"] === "plain")!["retention_seconds"]).toBe(86400);
  });

  it("list shows each inbox's schedule names", async () => {
    await config.cleanup();
    config = await makeConfigDir("test", {
      ...consumerConfig(server.url),
      routing: {
        inboxes: {
          routine: {
            schedules: {
              weekly_report: { cron: "0 0 * * 1", timezone: "UTC" },
              month_end: { cron: "0 9 L * *", timezone: "UTC" },
            },
          },
          plain: { subscribe: [] },
        },
      },
    });

    const result = await runCli(["inbox", "list"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    const lines = result.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.find((l) => l["inbox"] === "routine")!["schedules"]).toEqual([
      "weekly_report",
      "month_end",
    ]);
    expect(lines.find((l) => l["inbox"] === "plain")!["schedules"]).toEqual([]);
  });
});

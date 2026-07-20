/**
 * Testcases: docs/specs/testcases/cli.md §pulse claim / ack / retry (claim rows)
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

const leasedEvent = {
  envelope: {
    event_id: "evt_test1",
    source: "github",
    event_type: "pull_request.opened",
  },
  lease: {
    lease_id: "lease_test1",
    lease_expires_at: "2026-07-20T00:05:00Z",
    attempts: 1,
  },
};

describe("pulse claim", () => {
  let server: MockServer;
  let config: TestConfigDir;

  beforeEach(async () => {
    server = await startMockServer(() => ({
      status: 404,
      body: { code: "not_found", message: "event not found" },
    }));
    config = await makeConfigDir("test", consumerConfig(server.url));
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  it("prints envelope and lease info as JSON and exits 0 on success", async () => {
    server.setHandler((req) => {
      if (req.method === "POST" && req.path === "/events/evt_test1/claim") {
        return { body: leasedEvent };
      }
      return { status: 404, body: { code: "not_found", message: "event not found" } };
    });

    const result = await runCli(["claim", "evt_test1"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(leasedEvent);
  });

  it("exits non-zero with the error on stderr on claim conflict (409)", async () => {
    server.setHandler(() => ({
      status: 409,
      body: { code: "lease_conflict", message: "event is already leased" },
    }));

    const result = await runCli(["claim", "evt_test1"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("already leased");
    expect(result.stdout).toBe("");
  });
});

/**
 * Testcases: docs/specs/testcases/cli.md §pulse claim / ack / retry (retry rows)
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

describe("pulse retry", () => {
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

  it("exits 0 on success", async () => {
    server.setHandler((req) => {
      if (req.method === "POST" && req.path === "/events/evt_1/retry") {
        return { body: {} };
      }
      return { status: 404, body: { code: "not_found", message: "event not found" } };
    });

    const result = await runCli(["retry", "evt_1", "--lease", "lease_1"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
  });

  it("exits non-zero when the lease does not match (409)", async () => {
    server.setHandler(() => ({
      status: 409,
      body: { code: "lease_conflict", message: "lease does not match" },
    }));

    const result = await runCli(["retry", "evt_1", "--lease", "wrong-lease"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("lease does not match");
  });

  it("passes --delay 5m to the API as delay_seconds in the request body", async () => {
    server.setHandler((req) => {
      if (req.method === "POST" && req.path === "/events/evt_1/retry") {
        return { body: {} };
      }
      return { status: 404, body: { code: "not_found", message: "event not found" } };
    });

    const result = await runCli(["retry", "evt_1", "--lease", "lease_1", "--delay", "5m"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    const retryRequest = server.requests.find(
      (r) => r.method === "POST" && r.path === "/events/evt_1/retry",
    );
    expect(retryRequest).toBeDefined();
    expect(JSON.parse(retryRequest!.body)).toEqual({ delay_seconds: 300 });
    expect(retryRequest!.headers["x-lease-id"]).toBe("lease_1");
  });
});

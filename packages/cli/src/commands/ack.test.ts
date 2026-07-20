/**
 * Testcases: docs/specs/testcases/cli.md §pulse claim / ack / retry (ack rows)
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

describe("pulse ack", () => {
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
      if (req.method === "POST" && req.path === "/events/evt_1/ack") {
        return { body: {} };
      }
      return { status: 404, body: { code: "not_found", message: "event not found" } };
    });

    const result = await runCli(["ack", "evt_1", "--lease", "lease_1"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
  });

  // The event ID comes from the command line and is interpolated into a URL path,
  // so without encoding `../` addresses a different endpoint than `ack`.
  it("percent-encodes the event ID instead of letting it change the request path", async () => {
    server.setHandler(() => ({ status: 404, body: { code: "not_found", message: "nope" } }));

    await runCli(["ack", "../../admin/sessions", "--lease", "lease_1"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.path).toBe("/events/..%2F..%2Fadmin%2Fsessions/ack");
  });

  it("exits non-zero when the lease does not match (409)", async () => {
    server.setHandler(() => ({
      status: 409,
      body: { code: "lease_conflict", message: "lease does not match" },
    }));

    const result = await runCli(["ack", "evt_1", "--lease", "wrong-lease"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("lease does not match");
  });
});

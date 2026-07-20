/**
 * Testcases: docs/specs/testcases/cli.md §pulse next
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  consumerConfig,
  makeConfigDir,
  runCli,
  startMockServer,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";

const leasedEvent = {
  id: "evt_1",
  lease_id: "lease_1",
  envelope: { event_id: "evt_1", source: "github", event_type: "pull_request.opened" },
};

describe("pulse next", () => {
  let server: MockServer | undefined;
  let config: TestConfigDir | undefined;

  afterEach(async () => {
    await server?.close();
    await config?.cleanup();
    server = undefined;
    config = undefined;
  });

  it("leases and prints the event as JSON when it arrives within the wait window", async () => {
    server = await startMockServer((req) => {
      if (req.method === "POST" && req.path === "/events/claim-next") {
        return { body: [leasedEvent] };
      }
      return { status: 404, body: { code: "not_found", message: "event not found" } };
    });
    config = await makeConfigDir("test", consumerConfig(server.url));

    const result = await runCli(["next", "--wait", "5s"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(leasedEvent);
  });

  it("prints nothing and exits with a distinguishable exit code when no event arrives", async () => {
    server = await startMockServer((req) => {
      if (req.method === "POST" && req.path === "/events/claim-next") {
        return { body: [] };
      }
      return { status: 404, body: { code: "not_found", message: "event not found" } };
    });
    config = await makeConfigDir("test", consumerConfig(server.url));

    const result = await runCli(["next", "--wait", "1s"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
  });
});

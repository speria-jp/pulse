/**
 * Testcases: docs/specs/testcases/cli.md §pulse event show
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

/**
 * What the worker's `GET /events/:id` actually selects: envelope metadata, no payload
 * (`inbox-do.ts` getEvent does not join `event_payloads`). An earlier version of this
 * mock returned a `payload` key, which is why a flag that could never surface one
 * looked like it worked.
 */
const storedEvent = {
  id: "evt_1",
  status: "pending",
  source: "github",
  event_type: "pull_request.opened",
  received_at: "2026-07-20T12:00:00.000Z",
  attempts: 0,
  subject: { type: "pull_request", repository: "speria-jp/example", number: 42 },
};

describe("pulse event show", () => {
  let server: MockServer;
  let config: TestConfigDir;

  beforeEach(async () => {
    server = await startMockServer((req) => {
      if (req.method === "GET" && req.path === `/events/${storedEvent.id}`) {
        return { body: storedEvent };
      }
      // Mirrors the worker's own 404 body, which names the event ID — a
      // Pulse-issued identifier, so it is not reflected caller input (api.md §1)
      return {
        status: 404,
        body: { code: "not_found", message: `event ${req.path.split("/").pop()} not found` },
      };
    });
    config = await makeConfigDir("test", consumerConfig(server.url));
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  it("outputs the envelope metadata for the requested event", async () => {
    const result = await runCli(["event", "show", "evt_1"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as Record<string, unknown>;
    expect(parsed).toEqual(storedEvent);
  });

  it("never outputs a payload", async () => {
    const result = await runCli(["event", "show", "evt_1"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).not.toHaveProperty("payload");
  });

  it("exits non-zero for an unknown event ID", async () => {
    const result = await runCli(["event", "show", "evt_missing"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("evt_missing");
  });

  // It used to call GET /events/peek and filter the result, which meant only the
  // oldest 100 events could ever be found — and the ones you inspect after a
  // notification are the newest.
  it("looks the event up by ID instead of filtering a peek window", async () => {
    const result = await runCli(["event", "show", storedEvent.id], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).toBe(0);
    expect(server.requests.map((r) => r.path)).toEqual([`/events/${storedEvent.id}`]);
    expect(server.requests.some((r) => r.path === "/events/peek")).toBe(false);
  });
});

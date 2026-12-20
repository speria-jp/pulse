/**
 * Testcases: docs/specs/testcases/cli.md §pulse run
 *
 * The "child process" under test is `node -e <script>`: it echoes stdin
 * (the envelope JSON) to a file at $OUT_FILE, then exits with $EXIT_CODE
 * after sleeping $SLEEP_MS (used to simulate a hung command for the
 * timeout test).
 */
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  consumerConfig,
  makeConfigDir,
  runCli,
  startMockServer,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";

const CHILD_SCRIPT = `
const fs = require("fs");
let d = "";
process.stdin.on("data", (c) => { d += c; });
process.stdin.on("end", () => {
  fs.writeFileSync(process.env.OUT_FILE, d);
  const sleepMs = Number(process.env.SLEEP_MS || "0");
  const exitCode = Number(process.env.EXIT_CODE || "0");
  setTimeout(() => process.exit(exitCode), sleepMs);
});
`;

const childCommand = ["--", "node", "-e", CHILD_SCRIPT];

describe("pulse run", () => {
  let server: MockServer;
  let config: TestConfigDir;
  let outFile: string;

  beforeEach(async () => {
    outFile = join(tmpdir(), `pulse-run-test-${randomUUID()}.json`);
    server = await startMockServer(() => ({
      status: 404,
      body: { code: "not_found", message: "event not found" },
    }));
    config = await makeConfigDir("test", consumerConfig(server.url));
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
    await rm(outFile, { force: true });
  });

  it.each([
    ["--max", "0"],
    ["--max", "1001"],
    ["--max", "10abc"],
    ["--max", "-1"],
    ["--timeout", "0"],
    ["--timeout", "1.5"],
    ["--timeout", "abc"],
    ["--timeout", "300"],
    ["--max"],
    ["--timeout"],
  ])("rejects %s %s locally", async (flag, ...values) => {
    const result = await runCli(["run", flag, ...values, ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile },
    });
    expect(result.code).toBe(1);
    expect(server.requests).toHaveLength(0);
    expect(result.stderr).toContain(flag);
  });
  it("accepts the maximum count and timeout", async () => {
    server.setHandler(() => ({ body: [] }));
    const result = await runCli(["run", "--max", "1000", "--timeout", "299", ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile },
    });
    expect(result.code).toBe(0);
    expect(server.requests).toHaveLength(1);
  });

  it("claims an event, passes the envelope JSON to the child's stdin, and acks on exit 0", async () => {
    const event = { id: "evt_1", lease_id: "lease_1", source: "github" };
    server.setHandler((req) => {
      if (req.method === "POST" && req.path === "/events/claim-next") {
        return { body: [event] };
      }
      return { body: {} };
    });

    const result = await runCli(["run", ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile, EXIT_CODE: "0" },
    });

    expect(result.code).toBe(0);
    const stdin = JSON.parse(await readFile(outFile, "utf-8"));
    expect(stdin).toEqual(event);

    const ackRequest = server.requests.find(
      (r) => r.method === "POST" && r.path === "/events/evt_1/ack",
    );
    expect(ackRequest).toBeDefined();
    expect(ackRequest!.headers["x-lease-id"]).toBe("lease_1");
    expect(server.requests.some((r) => r.path === "/events/evt_1/retry")).toBe(false);
  });

  it("retries when the child exits non-zero", async () => {
    const event = { id: "evt_1", lease_id: "lease_1", source: "github" };
    server.setHandler((req) => {
      if (req.method === "POST" && req.path === "/events/claim-next") {
        return { body: [event] };
      }
      return { body: {} };
    });

    const result = await runCli(["run", ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile, EXIT_CODE: "3" },
    });

    expect(result.code).toBe(0);
    const retryRequest = server.requests.find(
      (r) => r.method === "POST" && r.path === "/events/evt_1/retry",
    );
    expect(retryRequest).toBeDefined();
    expect(retryRequest!.headers["x-lease-id"]).toBe("lease_1");
    expect(server.requests.some((r) => r.path === "/events/evt_1/ack")).toBe(false);
  });

  it("kills the child on timeout and retries", async () => {
    const event = { id: "evt_1", lease_id: "lease_1", source: "github" };
    server.setHandler((req) => {
      if (req.method === "POST" && req.path === "/events/claim-next") {
        return { body: [event] };
      }
      return { body: {} };
    });

    // Child sleeps for 3s; --timeout 1 (second) must kill it well before that.
    const result = await runCli(["run", "--timeout", "1", ...childCommand], {
      env: {
        PULSE_CONFIG_DIR: config.configDir,
        OUT_FILE: outFile,
        SLEEP_MS: "3000",
      },
      timeoutMs: 10_000,
    });

    expect(result.code).toBe(0);
    const retryRequest = server.requests.find(
      (r) => r.method === "POST" && r.path === "/events/evt_1/retry",
    );
    expect(retryRequest).toBeDefined();
  });

  it("rejects with an error before running anything when timeout >= lease duration", async () => {
    const result = await runCli(["run", "--timeout", "300", ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile },
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("must be shorter than lease duration");
    // No API call should have been made at all.
    expect(server.requests.length).toBe(0);
  });

  it("--max N processes at most N events", async () => {
    const pool = [
      { id: "evt_1", lease_id: "lease_1", source: "github" },
      { id: "evt_2", lease_id: "lease_2", source: "github" },
    ];
    server.setHandler((req) => {
      if (req.method === "POST" && req.path === "/events/claim-next") {
        const body = JSON.parse(req.body) as { max?: number };
        return { body: pool.slice(0, body.max ?? 1) };
      }
      return { body: {} };
    });

    const result = await runCli(["run", "--max", "1", ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile, EXIT_CODE: "0" },
    });

    expect(result.code).toBe(0);
    const claimNextRequest = server.requests.find(
      (r) => r.method === "POST" && r.path === "/events/claim-next",
    );
    expect(JSON.parse(claimNextRequest!.body)).toMatchObject({ max: 1 });

    const ackRequests = server.requests.filter((r) => r.path.endsWith("/ack"));
    expect(ackRequests).toHaveLength(1);
    expect(ackRequests[0]!.path).toBe("/events/evt_1/ack");
  });

  it("runs nothing and exits 0 when there are no pending events", async () => {
    server.setHandler((req) => {
      if (req.method === "POST" && req.path === "/events/claim-next") {
        return { body: [] };
      }
      return { body: {} };
    });

    const result = await runCli(["run", ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile },
    });

    expect(result.code).toBe(0);
    expect(server.requests.some((r) => r.path.endsWith("/ack"))).toBe(false);
    expect(server.requests.some((r) => r.path.endsWith("/retry"))).toBe(false);
    await expect(readFile(outFile, "utf-8")).rejects.toThrow();
  });
});

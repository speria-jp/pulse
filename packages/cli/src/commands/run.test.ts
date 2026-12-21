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
  const exitCode = JSON.parse(d).id === "evt_1" ? Number(process.env.EXIT_CODE || "0") : 0;
  setTimeout(() => process.exit(exitCode), sleepMs);
});
`;

const childCommand = ["--", "node", "-e", CHILD_SCRIPT];

const grant = (n: number) => ({
  id: `evt_${n}`,
  source: "github",
  source_event_id: `d${n}`,
  event_type: "issues.opened",
  received_at: 1,
  status: "leased",
  attempts: 1,
  subject: '{"type":"issue"}',
  payload: { opaque: [null, "value"] },
  lease_id: `lease_${n}`,
  lease_expires_at: 300001,
});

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
    ["--timeout", "3541"],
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
    const result = await runCli(["run", "--max", "1000", "--timeout", "3540", ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile },
    });
    expect(result.code).toBe(0);
    expect(server.requests).toHaveLength(1);
    expect(JSON.parse(server.requests[0]!.body)).toEqual({ max: 1, lease_duration_seconds: 3600 });
  });

  it("claims an event, passes the envelope JSON to the child's stdin, and acks on exit 0", async () => {
    const event = grant(1);
    server.setHandler((req) => {
      if (req.method === "POST" && req.path === "/events/claim-next") {
        return { body: [{ ...event, future: true }] };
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
    const event = grant(1);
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
    const event = grant(1);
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

  it("rejects a timeout above 3540 before any request", async () => {
    const result = await runCli(["run", "--timeout", "3541", ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--timeout");
    expect(result.stderr).toContain("3540");
    expect(server.requests).toHaveLength(0);
  });

  it.each(["ack", "retry"])("claims sequentially after %s up to the limit", async (first) => {
    const pool = [grant(1), grant(2), grant(3)];
    server.setHandler((req) => ({
      body: req.path === "/events/claim-next" ? pool.splice(0, 1) : {},
    }));
    const result = await runCli(["run", "--max", "2", ...childCommand], {
      env: {
        PULSE_CONFIG_DIR: config.configDir,
        OUT_FILE: outFile,
        EXIT_CODE: first === "ack" ? "0" : "3",
      },
    });
    expect(result.code).toBe(0);
    expect(server.requests.map((r) => r.path)).toEqual([
      "/events/claim-next",
      `/events/evt_1/${first}`,
      "/events/claim-next",
      "/events/evt_2/ack",
    ]);
    for (const req of server.requests.filter((r) => r.path.endsWith("/claim-next")))
      expect(JSON.parse(req.body)).toEqual({ max: 1, lease_duration_seconds: 120 });
    expect(server.requests[3]!.headers["x-lease-id"]).toBe("lease_2");
  });
  it("stops on the first empty claim before max", async () => {
    const pool = [grant(1)];
    server.setHandler((req) => ({
      body: req.path === "/events/claim-next" ? pool.splice(0, 1) : {},
    }));
    const result = await runCli(["run", "--max", "3", ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile },
    });
    expect(result.code).toBe(0);
    expect(server.requests.map((r) => r.path)).toEqual([
      "/events/claim-next",
      "/events/evt_1/ack",
      "/events/claim-next",
    ]);
  });
  it.each([
    { name: "object", body: grant(1) },
    { name: "invalid grant", body: [{}] },
    { name: "malformed subject JSON", body: [{ ...grant(1), subject: "not-json" }] },
    { name: "invalid subject shape", body: [{ ...grant(1), subject: '{"type":42}' }] },
    { name: "missing lease", body: [{ ...grant(1), lease_id: undefined }] },
    { name: "multiple grants", body: [grant(1), grant(2)] },
  ])("rejects $name before spawning", async ({ body }) => {
    server.setHandler(() => ({ body }));
    const result = await runCli(["run", ...childCommand], {
      env: { PULSE_CONFIG_DIR: config.configDir, OUT_FILE: outFile },
    });
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("invalid claim-next response");
    expect(server.requests).toHaveLength(1);
    await expect(readFile(outFile)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it.each([
    {
      name: "closed stdin",
      args: ["--", "node", "-e", "process.stdin.destroy(); process.exit(3)"],
    },
    { name: "synchronous spawn failure", args: ["--", ""] },
    { name: "missing executable", args: ["--", "pulse-missing-" + randomUUID()] },
    {
      name: "handled timeout",
      args: [
        "--timeout",
        "1",
        "--",
        "node",
        "-e",
        "process.on('SIGTERM',()=>process.exit(0));process.stdin.resume();setTimeout(()=>process.exit(0),3000)",
      ],
    },
  ])("retries exactly once for $name", async ({ name, args }) => {
    const event =
      name === "closed stdin" ? { ...grant(1), payload: "x".repeat(2 * 1024 * 1024) } : grant(1);
    server.setHandler((req) => ({ body: req.path === "/events/claim-next" ? [event] : {} }));
    const result = await runCli(["run", ...args], { env: { PULSE_CONFIG_DIR: config.configDir } });
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(server.requests.map((r) => r.path)).toEqual([
      "/events/claim-next",
      "/events/evt_1/retry",
    ]);
  });

  describe.each(["claim-next", "ack", "retry"])("%s failures", (operation) => {
    const status = operation === "claim-next" ? 401 : operation === "ack" ? 409 : 500;
    it.each([
      {
        name: "HTTP error",
        response: { status, body: { code: "internal", message: "private-marker test-credential" } },
      },
      { name: "disconnect", response: { disconnect: true } },
      { name: "non-JSON error", response: { status: 500, body: "private-marker test-credential" } },
      {
        name: "malformed success",
        response: { status: 200, body: "{private-marker test-credential" },
      },
    ])("stops immediately after $name", async ({ response }) => {
      const pool = [{ ...grant(1), payload: "payload-marker" }, grant(2)];
      server.setHandler((req) =>
        req.path.endsWith("/" + operation) ? response : { body: pool.splice(0, 1) },
      );
      const result = await runCli(["run", "--max", "2", ...childCommand], {
        env: {
          PULSE_CONFIG_DIR: config.configDir,
          OUT_FILE: outFile,
          EXIT_CODE: operation === "retry" ? "3" : "0",
        },
      });
      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(operation);
      expect(result.stderr).not.toMatch(/private-marker|payload-marker|test-credential|lease_1/);
      const paths = server.requests.map((r) => r.path);
      if (operation === "claim-next") {
        expect(paths).toEqual(["/events/claim-next"]);
        await expect(readFile(outFile)).rejects.toMatchObject({ code: "ENOENT" });
      } else {
        expect(result.stderr).toContain("evt_1");
        expect(paths).toEqual(["/events/claim-next", `/events/evt_1/${operation}`]);
      }
    });
  });
  it.each(["ack", "retry"])("accepts an empty 204 for %s", async (operation) => {
    server.setHandler((req) =>
      req.path === "/events/claim-next" ? { body: [grant(1)] } : { status: 204, body: "" },
    );
    const result = await runCli(["run", ...childCommand], {
      env: {
        PULSE_CONFIG_DIR: config.configDir,
        OUT_FILE: outFile,
        EXIT_CODE: operation === "retry" ? "3" : "0",
      },
    });
    expect(result.code).toBe(0);
    expect(server.requests.map((r) => r.path)).toEqual([
      "/events/claim-next",
      `/events/evt_1/${operation}`,
    ]);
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

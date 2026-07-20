/**
 * Testcases: docs/specs/testcases/cli.md §pulse listen
 *
 * `PULSE_LISTEN_POLL_INTERVAL_MS` overrides the (otherwise 3s) poll interval
 * so these tests do not have to wait on the real polling cadence
 * (see the `pollIntervalMs` override added in commands/listen.ts).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NotificationEventSchema } from "@pulse/shared";
import {
  collectLines,
  consumerConfig,
  makeConfigDir,
  runCli,
  spawnCli,
  startMockServer,
  stopCli,
  type LineCollector,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";

const FAST_POLL_ENV = { PULSE_LISTEN_POLL_INTERVAL_MS: "100" };

const availableEvent = (id: string) => ({
  id,
  source: "github",
  event_type: "pull_request.opened",
  subject: JSON.stringify({
    type: "pull_request",
    repository: "acme/widgets",
    number: 42,
    url: `https://github.com/acme/widgets/pull/42`,
  }),
  // Present in the API response but must never reach stdout.
  payload: { untrusted: "raw webhook body" },
});

describe("pulse listen", () => {
  let server: MockServer;
  let config: TestConfigDir;

  beforeEach(async () => {
    server = await startMockServer(() => ({ body: [] }));
    config = await makeConfigDir("test", consumerConfig(server.url));
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  it("emits one JSONL line per available event, conforming to the pulse.event.available schema, with no payload", async () => {
    server.setHandler((req) => {
      if (req.method === "GET" && req.path === "/events") {
        return { body: [availableEvent("evt_1")] };
      }
      return { body: [] };
    });

    const child = spawnCli(["listen"], { PULSE_CONFIG_DIR: config.configDir, ...FAST_POLL_ENV });
    const out = collectLines(child.stdout);
    const err = collectLines(child.stderr);

    try {
      const line = await out.waitFor(() => true, 3000);
      const parsed = JSON.parse(line);

      expect(() => NotificationEventSchema.parse(parsed)).not.toThrow();
      expect(parsed).not.toHaveProperty("payload");
      // The subject is embedded as-is; no source-specific top-level fields (events.md §3)
      expect(parsed).toEqual({
        v: 1,
        type: "pulse.event.available",
        id: "evt_1",
        kind: "github.pull_request.opened",
        subject: {
          type: "pull_request",
          repository: "acme/widgets",
          number: 42,
          url: "https://github.com/acme/widgets/pull/42",
        },
      });
      expect(parsed).not.toHaveProperty("repository");

      // Diagnostics go to stderr only, never stdout.
      await err.waitFor((l) => l.includes("listening on inbox"), 3000);
      for (const stdoutLine of out.lines) {
        expect(() => JSON.parse(stdoutLine)).not.toThrow();
      }
    } finally {
      await stopCli(child);
    }
  });

  it("does not print the same event twice within a single process", async () => {
    server.setHandler((req) => {
      if (req.method === "GET" && req.path === "/events") {
        return { body: [availableEvent("evt_dup")] };
      }
      return { body: [] };
    });

    const child = spawnCli(["listen"], { PULSE_CONFIG_DIR: config.configDir, ...FAST_POLL_ENV });
    const out = collectLines(child.stdout);

    try {
      await out.waitFor(() => true, 3000);
      // Let a few more (fast) poll cycles elapse; the event must still only
      // have been printed once.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(out.lines).toHaveLength(1);
    } finally {
      await stopCli(child);
    }
  });

  it("backs off on a transient API failure and keeps polling until it succeeds", async () => {
    // Bind a probe server to learn a free port, then close it so the CLI's
    // first poll attempts hit ECONNREFUSED (a transient network failure).
    const probe = await startMockServer(() => ({ body: [] }));
    const port = Number(new URL(probe.url).port);
    await probe.close();

    const outageConfig = await makeConfigDir("outage", consumerConfig(`http://127.0.0.1:${port}`));
    const child = spawnCli(["listen"], {
      PULSE_CONFIG_DIR: outageConfig.configDir,
      ...FAST_POLL_ENV,
    });
    const out = collectLines(child.stdout);
    const err = collectLines(child.stderr);

    try {
      // First it must observe (and report on stderr) the connection failure.
      await err.waitFor((l) => l.startsWith("error:"), 3000);
      expect(out.lines).toHaveLength(0);

      // The API recovers on the same port; listen must reconnect and emit the event.
      const recovered = await startMockServer(
        () => ({ body: [availableEvent("evt_recovered")] }),
        port,
      );
      try {
        const line = await out.waitFor(() => true, 3000);
        expect(JSON.parse(line).id).toBe("evt_recovered");
      } finally {
        await recovered.close();
      }
    } finally {
      await stopCli(child);
      await outageConfig.cleanup();
    }
  });

  // Polling cannot fix any of these, and the loop used to drop `!res.ok` on the floor
  // along with the response — so `pulse listen --inbox <typo>` printed nothing and
  // stayed alive, which is the reading the worker's 404 exists to rule out (api.md §3).
  it.each([
    { label: "unknown inbox", status: 404, code: "not_found" },
    { label: "rejected credential", status: 401, code: "unauthorized" },
    { label: "malformed request", status: 400, code: "invalid_request" },
  ])("exits non-zero on a $label ($status)", async ({ status, code }) => {
    server.setHandler(() => ({
      status,
      body: { code, message: "the requested inbox is not in this deployment's routing config" },
    }));

    const result = await runCli(["listen"], {
      env: { PULSE_CONFIG_DIR: config.configDir, ...FAST_POLL_ENV },
      timeoutMs: 5_000,
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("error:");
    expect(result.stdout).toBe("");
  });

  it("reports a transient server error on stderr and keeps polling", async () => {
    let calls = 0;
    server.setHandler(() => {
      calls += 1;
      if (calls <= 2) {
        return { status: 503, body: { code: "internal", message: "required secrets missing" } };
      }
      return { body: [availableEvent("evt_after_outage")] };
    });

    const child = spawnCli(["listen"], { PULSE_CONFIG_DIR: config.configDir, ...FAST_POLL_ENV });
    const out = collectLines(child.stdout);
    const err = collectLines(child.stderr);

    try {
      await err.waitFor((l) => l.startsWith("error:"), 3000);
      const line = await out.waitFor(() => true, 3000);
      expect(JSON.parse(line).id).toBe("evt_after_outage");
    } finally {
      await stopCli(child);
    }
  });

  it("re-emits an event left unclaimed after the process restarts", async () => {
    server.setHandler((req) => {
      if (req.method === "GET" && req.path === "/events") {
        // The event is never claimed, so it stays available across restarts.
        return { body: [availableEvent("evt_unclaimed")] };
      }
      return { body: [] };
    });

    const firstRun = spawnCli(["listen"], { PULSE_CONFIG_DIR: config.configDir, ...FAST_POLL_ENV });
    const firstOut: LineCollector = collectLines(firstRun.stdout);
    try {
      const firstLine = await firstOut.waitFor(() => true, 3000);
      expect(JSON.parse(firstLine).id).toBe("evt_unclaimed");
    } finally {
      await stopCli(firstRun);
    }

    const secondRun = spawnCli(["listen"], {
      PULSE_CONFIG_DIR: config.configDir,
      ...FAST_POLL_ENV,
    });
    const secondOut = collectLines(secondRun.stdout);
    try {
      const secondLine = await secondOut.waitFor(() => true, 3000);
      expect(JSON.parse(secondLine).id).toBe("evt_unclaimed");
    } finally {
      await stopCli(secondRun);
    }
  });

  // Skipped: MAX_SEEN_IDS (the seen-ID LRU cap) is hardcoded to 10,000 in
  // commands/listen.ts. Exercising eviction would require feeding >10,000
  // distinct events through the mock server and re-observing the evicted
  // ones, which is not a cheap or fast assertion for this suite.
  it.skip("evicts the oldest seen IDs once the cap is exceeded (skipped: cap is 10,000, too costly to exercise here)", () => {});
});

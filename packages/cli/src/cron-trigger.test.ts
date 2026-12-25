/**
 * Testcases: docs/specs/testcases/cli.md §Cron Trigger after a definition write
 * In-process against a mock Cloudflare API. cloudflare.ts reads PULSE_CLOUDFLARE_API
 * when it is loaded, so the module is imported after the mock server is up.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startMockServer, type MockServer } from "./test/helpers.js";
import type * as CronTrigger from "./cron-trigger.js";

const SCHEDULES = "/accounts/acc/workers/scripts/pulse-test/schedules";

let server: MockServer;
let crons: string[];
let failPut: boolean;
let converge: typeof CronTrigger.convergeCronTriggerAfterWrite;

beforeAll(async () => {
  server = await startMockServer((req) => {
    if (req.path !== SCHEDULES) return { status: 404, body: {} };
    if (req.method === "PUT") {
      if (failPut) return { status: 500, body: { errors: [{ message: "Cron limit (test)" }] } };
      crons = (JSON.parse(req.body) as { cron: string }[]).map((s) => s.cron);
    }
    return { body: { result: { schedules: crons.map((cron) => ({ cron })) } } };
  });
  vi.stubEnv("PULSE_CLOUDFLARE_API", server.url);
  ({ convergeCronTriggerAfterWrite: converge } = await import("./cron-trigger.js"));
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await server.close();
});

const config = {
  worker_name: "pulse-test",
  cloudflare_auth: "env",
  cloudflare_account_id: "acc",
} as const;

beforeEach(() => {
  server.requests.length = 0;
  crons = [];
  failPut = false;
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "env-token");
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

const counts = (before: number, after: number) => ({
  schedule_count_before: before,
  schedule_count_after: after,
});

describe("convergeCronTriggerAfterWrite", () => {
  it.each([
    [0, 0],
    [2, 3],
    [1, 1],
  ])("does nothing, without credentials, when %i → %i does not cross 0", async (before, after) => {
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");

    const result = await converge(config, counts(before, after));

    expect(result.isOk() && result.value).toBeNull();
    expect(server.requests).toHaveLength(0);
  });

  it("registers the trigger on the first schedule", async () => {
    const result = await converge(config, counts(0, 1));

    expect(result.isOk() && result.value).toBe("registered");
    expect(crons).toEqual(["* * * * *"]);
    expect(server.requests[0]!.headers.authorization).toBe("Bearer env-token");
  });

  it("removes the trigger after the last schedule", async () => {
    crons = ["* * * * *"];

    const result = await converge(config, counts(2, 0));

    expect(result.isOk() && result.value).toBe("removed");
    expect(crons).toEqual([]);
  });

  it("fails without a request when no credential is available, naming pulse deploy", async () => {
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "");

    const result = await converge(config, counts(0, 1));

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toContain("definition is applied");
      expect(result.error.message).toContain("pulse deploy");
      expect(result.error.message).toContain("CLOUDFLARE_API_TOKEN");
    }
    expect(server.requests).toHaveLength(0);
  });

  it("returns a Cloudflare failure as an error naming pulse deploy", async () => {
    failPut = true;

    const result = await converge(config, counts(0, 1));

    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.message).toContain("Cron limit (test)");
      expect(result.error.message).toContain("pulse deploy");
    }
  });
});

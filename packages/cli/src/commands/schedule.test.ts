/**
 * Testcases: docs/specs/testcases/cli.md §pulse schedule list
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  consumerConfig,
  makeConfigDir,
  makeEmptyConfigDir,
  runCli,
  startMockServer,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";

// Monday 00:00 UTC, which is Monday 09:00 in Asia/Tokyo
const NOW = "2026-12-21T00:00:00Z";

const ROUTING = {
  inboxes: {
    routine: {
      schedules: {
        weekly_report: {
          cron: "0 0 * * 1",
          timezone: "UTC",
          data: { prompt: "Summarize last week's merged PRs" },
        },
      },
    },
    plain: { subscribe: [{ source: "github", event_types: ["*"] }] },
    // Tuesday 08:00 in Asia/Tokyo is Monday 23:00 UTC
    digest: { schedules: { tuesday_digest: { cron: "0 23 * * 1", timezone: "UTC" } } },
  },
};

const parseLines = (stdout: string): Array<Record<string, unknown>> =>
  stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

describe("pulse schedule list", () => {
  let server: MockServer;
  let config: TestConfigDir;

  beforeEach(async () => {
    server = await startMockServer(() => ({ status: 500, body: { code: "internal" } }));
    config = await makeConfigDir("test", { ...consumerConfig(server.url), routing: ROUTING });
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
  });

  const list = (env: Record<string, string> = {}, args: string[] = []) =>
    runCli(["schedule", "list", ...args], {
      env: {
        PULSE_CONFIG_DIR: config.configDir,
        PULSE_SCHEDULE_NOW: NOW,
        TZ: "Asia/Tokyo",
        ...env,
      },
    });

  it("lists every schedule with its next three times in UTC and in the local zone", async () => {
    const result = await list();

    expect(result.code).toBe(0);
    expect(parseLines(result.stdout)).toEqual([
      {
        inbox: "routine",
        schedule: "weekly_report",
        cron: "0 0 * * 1",
        timezone: "UTC",
        local_time_zone: "Asia/Tokyo",
        next_runs: [
          { utc: "2026-12-28T00:00:00Z", local: "2026-12-28T09:00:00+09:00", local_weekday: "Mon" },
          { utc: "2027-01-04T00:00:00Z", local: "2027-01-04T09:00:00+09:00", local_weekday: "Mon" },
          { utc: "2027-01-11T00:00:00Z", local: "2027-01-11T09:00:00+09:00", local_weekday: "Mon" },
        ],
      },
      {
        inbox: "digest",
        schedule: "tuesday_digest",
        cron: "0 23 * * 1",
        timezone: "UTC",
        local_time_zone: "Asia/Tokyo",
        next_runs: [
          { utc: "2026-12-21T23:00:00Z", local: "2026-12-22T08:00:00+09:00", local_weekday: "Tue" },
          { utc: "2026-12-28T23:00:00Z", local: "2026-12-29T08:00:00+09:00", local_weekday: "Tue" },
          { utc: "2027-01-04T23:00:00Z", local: "2027-01-05T08:00:00+09:00", local_weekday: "Tue" },
        ],
      },
    ]);
  });

  it("shows each local time with the offset in effect at that instant", async () => {
    await config.cleanup();
    config = await makeConfigDir("test", {
      ...consumerConfig(server.url),
      routing: {
        inboxes: { daily: { schedules: { noon: { cron: "0 12 * * *", timezone: "UTC" } } } },
      },
    });

    // US daylight saving time starts on Sunday 2027-03-14
    const result = await list({
      TZ: "America/New_York",
      PULSE_SCHEDULE_NOW: "2027-03-13T00:00:00Z",
    });

    expect(result.code).toBe(0);
    const [line] = parseLines(result.stdout);
    expect(line!["local_time_zone"]).toBe("America/New_York");
    expect(line!["next_runs"]).toEqual([
      { utc: "2027-03-13T12:00:00Z", local: "2027-03-13T07:00:00-05:00", local_weekday: "Sat" },
      { utc: "2027-03-14T12:00:00Z", local: "2027-03-14T08:00:00-04:00", local_weekday: "Sun" },
      { utc: "2027-03-15T12:00:00Z", local: "2027-03-15T08:00:00-04:00", local_weekday: "Mon" },
    ]);
  });

  // How Node names an unknown zone varies by version, so only the shape is pinned
  it("still names a zone and shows local times in UTC under an unknown TZ", async () => {
    const result = await list({ TZ: "Not/AZone" });

    expect(result.code).toBe(0);
    const [line] = parseLines(result.stdout);
    expect(typeof line!["local_time_zone"]).toBe("string");
    const [first] = line!["next_runs"] as Array<{ local: string }>;
    expect(first!.local).toMatch(/\+00:00$/);
  });

  it("reads only the local profile config: no request, and no data in the output", async () => {
    const result = await list();

    expect(result.code).toBe(0);
    expect(server.requests).toHaveLength(0);
    expect(result.stdout).not.toContain("Summarize");
  });

  it.each([
    ["no routing", consumerConfig],
    [
      "inboxes without schedules",
      (endpoint: string) => ({
        ...consumerConfig(endpoint),
        routing: { inboxes: { plain: { subscribe: [] } } },
      }),
    ],
  ])("prints nothing and exits 0 with %s", async (_label, makeConfig) => {
    await config.cleanup();
    config = await makeConfigDir("test", makeConfig(server.url));

    const result = await list();

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("No schedules");
  });

  it.each([
    ["an unparsable", "next tuesday"],
    ["an offset-less", "2026-12-21T00:00:00"],
  ])("exits non-zero on %s PULSE_SCHEDULE_NOW", async (_label, value) => {
    const result = await list({ PULSE_SCHEDULE_NOW: value });

    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("PULSE_SCHEDULE_NOW");
  });

  it("exits non-zero on an extra argument", async () => {
    const result = await list({}, ["routine"]);

    expect(result.code).not.toBe(0);
    expect(result.stdout).toBe("");
  });
});

describe("pulse schedule help", () => {
  // An empty config dir, so no help test can read the host's ~/.config/pulse
  let empty: TestConfigDir;

  beforeEach(async () => {
    empty = await makeEmptyConfigDir();
  });

  afterEach(async () => {
    await empty.cleanup();
  });

  const help = (args: string[]) => runCli(args, { env: { PULSE_CONFIG_DIR: empty.configDir } });

  it.each([[["schedule", "--help"]], [["schedule", "-h"]], [["schedule", "list", "--help"]]])(
    "%j prints the usage to stderr and exits 0",
    async (args) => {
      const result = await help(args);

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Usage: pulse schedule");
      expect(result.stderr).toMatch(/^ {2}list {4}/m);
      expect(result.stderr).toContain("local profile config");
      expect(result.stderr).toContain("Cloudflare dashboard");
      expect(result.stderr).toContain("never put a secret in it");
    },
  );

  it.each([[["schedule"]], [["schedule", "remove"]]])(
    "%j prints the usage and exits non-zero",
    async (args) => {
      const result = await help(args);

      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain("Usage: pulse schedule");
    },
  );

  it("is listed in pulse --help", async () => {
    const result = await help(["--help"]);

    expect(result.stderr).toMatch(/^ {2}schedule {4}/m);
  });
});

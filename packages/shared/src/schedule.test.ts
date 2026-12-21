import { afterEach, describe, expect, it } from "vitest";
import { RoutingConfigSchema, type RoutingConfig } from "./routing.js";
import {
  dueSchedules,
  findSchedule,
  MAX_SCHEDULES,
  nextScheduledTimes,
  SCHEDULE_DATA_MAX_BYTES,
  SCHEDULE_SOURCE,
  toScheduleTimestamp,
  type Schedule,
} from "./schedule.js";

// @pulse/shared compiles with `types: []`; the host-time-zone tests need only this.
declare const process: { env: Record<string, string | undefined> };

const routingWith = (schedules: Record<string, unknown>): unknown => ({
  inboxes: { routine: { schedules } },
});

const accepts = (schedule: Record<string, unknown>): boolean =>
  RoutingConfigSchema.safeParse(routingWith({ job: schedule })).success;

// Monday 00:00 UTC, which is Monday 09:00 in Asia/Tokyo
const weekly = { cron: "0 0 * * 1", timezone: "UTC" };

// {"text":"…"} is 11 bytes around the string
const dataOfBytes = (bytes: number) => ({ text: "a".repeat(bytes - 11) });

/** `total` schedules split over two inboxes */
const configWithSchedules = (total: number) => ({
  inboxes: Object.fromEntries(
    [0, 1].map((i) => [
      `inbox-${i}`,
      {
        schedules: Object.fromEntries(
          Array.from({ length: total / 2 }, (_, j) => [`job_${j}`, weekly]),
        ),
      },
    ]),
  ),
});

describe("schedules in the routing config", () => {
  it("parses the example from the spec", () => {
    const config = RoutingConfigSchema.parse({
      inboxes: {
        routine: {
          retention_seconds: 1209600,
          schedules: {
            weekly_report: { ...weekly, data: { prompt: "Summarize last week's merged PRs" } },
          },
        },
        default: { subscribe: [{ source: "github", event_types: ["*"] }] },
      },
    });
    expect(config.inboxes["routine"]!.schedules!["weekly_report"]!.data).toEqual({
      prompt: "Summarize last week's merged PRs",
    });
  });

  it.each(["weekly_report", "a", "x".repeat(64), "job_2"])("accepts the name %s", (name) => {
    expect(RoutingConfigSchema.safeParse(routingWith({ [name]: weekly })).success).toBe(true);
  });

  it.each(["Weekly", "weekly-report", "x".repeat(65), "", "a.b"])("rejects the name %j", (name) => {
    expect(RoutingConfigSchema.safeParse(routingWith({ [name]: weekly })).success).toBe(false);
  });

  it.each(["0 0 * * 1", "*/15 * * * *", "0 0 1 * *", "30 2 * * MON-FRI"])(
    "accepts the cron %j",
    (cron) => {
      expect(accepts({ ...weekly, cron })).toBe(true);
    },
  );

  it.each(["0 0 9 * * 1", "0 9 * *", "@daily", "61 * * * *", "", "5/5 * * * *"])(
    "rejects the cron %j",
    (cron) => {
      expect(accepts({ ...weekly, cron })).toBe(false);
    },
  );

  // croner's extensions, documented in architecture.md §3.2
  it.each([
    "0 9 L * *",
    "0 9 LW * *",
    "0 9 15W * *",
    "0 9 * * 5#L",
    "0 9 ? * MON#1",
    "0 9 * JAN-MAR MON-FRI",
    "0 12 1 * +MON",
  ])("accepts the extension %j", (cron) => {
    expect(accepts({ ...weekly, cron })).toBe(true);
  });

  it.each(["0 9 31 2 *", "0 9 30 2 *", "0 9 31 4,6,9,11 *", "0 9 31 2 +MON"])(
    "rejects the cron %j, which never fires",
    (cron) => {
      const result = RoutingConfigSchema.safeParse(routingWith({ job: { ...weekly, cron } }));
      expect(result.error?.issues.map((issue) => issue.message)).toEqual([
        "cron never fires: no date matches it",
      ]);
    },
  );

  it.each(["0 9 29 2 *", "0 9 31 2 MON"])("accepts the rare but possible cron %j", (cron) => {
    expect(accepts({ ...weekly, cron })).toBe(true);
  });

  it("accepts the timezone UTC", () => {
    expect(accepts({ ...weekly, timezone: "UTC" })).toBe(true);
  });

  it.each(["Asia/Tokyo", "utc", "Etc/UTC", "+00:00", ""])(
    "rejects the timezone %j, saying only UTC is supported",
    (timezone) => {
      const result = RoutingConfigSchema.safeParse(routingWith({ job: { ...weekly, timezone } }));
      expect(result.error?.issues.map((issue) => issue.message)).toEqual([
        'timezone must be "UTC": schedules are evaluated in UTC only for now',
      ]);
    },
  );

  it("requires cron and timezone", () => {
    expect(accepts({ cron: weekly.cron })).toBe(false);
    expect(accepts({ timezone: weekly.timezone })).toBe(false);
  });

  it("rejects an unknown key instead of dropping it", () => {
    expect(accepts({ ...weekly, date: { prompt: "typo" } })).toBe(false);
  });

  it.each([{ prompt: "x" }, ["a", 1], "text", 42, null])("accepts JSON data %j", (data) => {
    expect(accepts({ ...weekly, data })).toBe(true);
  });

  it("accepts data of exactly the byte limit and rejects one byte more", () => {
    const limit = SCHEDULE_DATA_MAX_BYTES;
    expect(JSON.stringify(dataOfBytes(limit))).toHaveLength(limit);
    expect(accepts({ ...weekly, data: dataOfBytes(limit) })).toBe(true);
    expect(accepts({ ...weekly, data: dataOfBytes(limit + 1) })).toBe(false);
  });

  it("measures data in UTF-8 bytes, not characters", () => {
    // 1366 three-byte characters: 1377 characters, 4109 bytes
    const data = { text: "あ".repeat(1366) };
    expect(JSON.stringify(data).length).toBeLessThan(SCHEDULE_DATA_MAX_BYTES);
    expect(accepts({ ...weekly, data })).toBe(false);
  });

  it("accepts the schedule limit across inboxes and rejects more", () => {
    expect(RoutingConfigSchema.safeParse(configWithSchedules(MAX_SCHEDULES)).success).toBe(true);
    expect(RoutingConfigSchema.safeParse(configWithSchedules(MAX_SCHEDULES + 2)).success).toBe(
      false,
    );
  });

  it("rejects a subscribe rule for the reserved schedule source", () => {
    const result = RoutingConfigSchema.safeParse({
      inboxes: { a: { subscribe: [{ source: SCHEDULE_SOURCE, event_types: ["*"] }] } },
    });
    expect(result.success).toBe(false);
  });
});

// --- evaluation (architecture.md §3.2) ---

const at = (iso: string): number => Date.parse(iso);
const MINUTE = 60_000;

const configOf = (schedules: Record<string, { cron: string; timezone: string }>): RoutingConfig =>
  RoutingConfigSchema.parse({ inboxes: { routine: { schedules } } });

describe("dueSchedules", () => {
  const config = configOf({ weekly_report: weekly });
  const monday9am = "2026-12-21T00:00:00Z"; // 09:00 in Asia/Tokyo

  it("returns a scheduled time equal to now, evaluated in UTC", () => {
    expect(dueSchedules(config, at(monday9am))).toEqual([
      { inbox: "routine", name: "weekly_report", schedule: weekly, scheduled_at: monday9am },
    ]);
  });

  it.each([0, 1, 2, 4, 8, 15, 30, 59])("is due %i minutes after the scheduled time", (elapsed) => {
    expect(dueSchedules(config, at(monday9am) + elapsed * MINUTE)).toEqual([
      expect.objectContaining({ name: "weekly_report", scheduled_at: monday9am }),
    ]);
  });

  it.each([3, 5, 14, 31])("is not due %i minutes after the scheduled time", (elapsed) => {
    expect(dueSchedules(config, at(monday9am) + elapsed * MINUTE)).toEqual([]);
  });

  it("counts whole elapsed minutes, so a tick a few seconds into minute 4 is due", () => {
    expect(dueSchedules(config, at(monday9am) + 4 * MINUTE + 5_000)).toHaveLength(1);
    expect(dueSchedules(config, at(monday9am) + 3 * MINUTE + 59_999)).toEqual([]);
  });

  it("does not fall back to an older scheduled time when the latest is not at an offset", () => {
    const every5 = configOf({ every_5: { cron: "*/5 * * * *", timezone: "UTC" } });
    const t = at("2026-12-21T10:05:00Z");
    expect(dueSchedules(every5, t + 3 * MINUTE)).toEqual([]);
    expect(dueSchedules(every5, t + 4 * MINUTE)).toEqual([
      expect.objectContaining({ name: "every_5", scheduled_at: "2026-12-21T10:05:00Z" }),
    ]);
  });

  it("is due at every tick of an every-minute schedule, for that same minute", () => {
    const every = configOf({ every_minute: { cron: "* * * * *", timezone: "UTC" } });
    for (const minute of [0, 1, 2, 3, 17, 59]) {
      const tick = at("2026-12-21T10:00:00Z") + minute * MINUTE;
      expect(dueSchedules(every, tick)).toEqual([
        expect.objectContaining({ scheduled_at: toScheduleTimestamp(tick) }),
      ]);
    }
  });

  it("excludes a scheduled time exactly 60 minutes ago", () => {
    expect(dueSchedules(config, at(monday9am) + 60 * MINUTE)).toEqual([]);
  });

  it("excludes a scheduled time after now", () => {
    expect(dueSchedules(config, at(monday9am) - 1)).toEqual([]);
  });

  it("returns only the latest scheduled time in the window", () => {
    const frequent = configOf({ every_5: { cron: "*/5 * * * *", timezone: "UTC" } });
    expect(dueSchedules(frequent, at("2026-12-21T10:07:00Z"))).toEqual([
      expect.objectContaining({ name: "every_5", scheduled_at: "2026-12-21T10:05:00Z" }),
    ]);
  });

  it("returns one entry per due schedule and none for an inbox without schedules", () => {
    const mixed = RoutingConfigSchema.parse({
      inboxes: {
        a: { schedules: { hourly: { cron: "0 * * * *", timezone: "UTC" } } },
        b: { schedules: { daily: { cron: "0 10 * * *", timezone: "UTC" } } },
        plain: { subscribe: [{ source: "github", event_types: ["*"] }] },
      },
    });
    const due = dueSchedules(mixed, at("2026-12-21T10:00:00Z"));
    expect(due.map((d) => [d.inbox, d.name])).toEqual([
      ["a", "hourly"],
      ["b", "daily"],
    ]);
  });

  it("returns nothing without a config", () => {
    expect(dueSchedules(undefined, at(monday9am))).toEqual([]);
  });

  it("skips a month without the day", () => {
    const day31 = configOf({ day_31: { cron: "0 9 31 * *", timezone: "UTC" } });
    expect(dueSchedules(day31, at("2026-02-28T09:00:00Z"))).toEqual([]);
    expect(dueSchedules(day31, at("2026-03-31T09:00:00Z"))).toHaveLength(1);
  });

  // The CLI runs on the user's machine, whose local zone is rarely UTC. Node re-reads
  // TZ when it is assigned, so each case switches this process's zone and checks the
  // switch took effect before evaluating; a run that cannot switch fails, not passes.
  // This needs vitest's default `forks` pool: a `threads` worker does not re-zone.
  describe("independence from the host's time zone", () => {
    const originalTz = process.env["TZ"];

    afterEach(() => {
      if (originalTz === undefined) delete process.env["TZ"];
      else process.env["TZ"] = originalTz;
    });

    it.each([
      ["UTC", 0],
      ["Asia/Tokyo", -540],
      ["America/New_York", 300],
    ])("evaluates in UTC when the process runs in %s", (tz, offsetMinutes) => {
      process.env["TZ"] = tz;
      expect(new Date(at(monday9am)).getTimezoneOffset()).toBe(offsetMinutes);

      expect(dueSchedules(config, at(monday9am))).toEqual([
        expect.objectContaining({ name: "weekly_report", scheduled_at: monday9am }),
      ]);
      expect(dueSchedules(config, at(monday9am) + 60 * MINUTE)).toEqual([]);
    });
  });
});

describe("toScheduleTimestamp", () => {
  it("formats UTC at seconds precision", () => {
    expect(toScheduleTimestamp(at("2026-12-21T00:00:00.999Z"))).toBe("2026-12-21T00:00:00Z");
  });
});

describe("findSchedule", () => {
  const config = configOf({ weekly_report: weekly });

  it("returns a declared schedule", () => {
    expect(findSchedule(config, "routine", "weekly_report")).toEqual(weekly);
  });

  it.each([
    ["an undeclared inbox", "missing", "weekly_report"],
    ["an undeclared schedule", "routine", "missing"],
    ["an inherited inbox key", "constructor", "weekly_report"],
    ["an inherited schedule key", "routine", "toString"],
  ])("returns undefined for %s", (_label, inbox, name) => {
    expect(findSchedule(config, inbox, name)).toBeUndefined();
  });

  it("returns undefined without a config", () => {
    expect(findSchedule(undefined, "routine", "weekly_report")).toBeUndefined();
  });
});

const iso = (times: number[]): string[] => times.map(toScheduleTimestamp);

describe("nextScheduledTimes", () => {
  const mondays: Schedule = { cron: "0 0 * * 1", timezone: "UTC" };
  const monday = "2026-12-21T00:00:00Z"; // 09:00 in Asia/Tokyo

  it("returns the next scheduled times strictly after the instant, in UTC", () => {
    expect(iso(nextScheduledTimes(mondays, at(monday), 3))).toEqual([
      "2026-12-28T00:00:00Z",
      "2027-01-04T00:00:00Z",
      "2027-01-11T00:00:00Z",
    ]);
  });

  it("includes a scheduled time just after the instant", () => {
    expect(iso(nextScheduledTimes(mondays, at(monday) - 1, 2))).toEqual([
      "2026-12-21T00:00:00Z",
      "2026-12-28T00:00:00Z",
    ]);
  });

  it("follows month lengths", () => {
    const lastDay: Schedule = { cron: "0 9 L * *", timezone: "UTC" };
    expect(iso(nextScheduledTimes(lastDay, at("2027-01-15T00:00:00Z"), 3))).toEqual([
      "2027-01-31T09:00:00Z",
      "2027-02-28T09:00:00Z",
      "2027-03-31T09:00:00Z",
    ]);
  });

  // Same mechanism as dueSchedules' host-zone tests above: the CLI calls this on the
  // user's machine, so a regression to local-zone evaluation must fail here.
  describe("independence from the host's time zone", () => {
    const originalTz = process.env["TZ"];

    afterEach(() => {
      if (originalTz === undefined) delete process.env["TZ"];
      else process.env["TZ"] = originalTz;
    });

    it.each([
      ["UTC", 0],
      ["Asia/Tokyo", -540],
      ["America/New_York", 300],
    ])("evaluates in UTC when the process runs in %s", (tz, offsetMinutes) => {
      process.env["TZ"] = tz;
      expect(new Date(at(monday)).getTimezoneOffset()).toBe(offsetMinutes);

      expect(iso(nextScheduledTimes(mondays, at(monday) - 1, 1))).toEqual([monday]);
    });
  });
});

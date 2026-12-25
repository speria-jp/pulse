/**
 * Testcases: docs/specs/testcases/schedule.md §Firing
 * `fireDueSchedules` is driven with an explicit tick time against real InboxDO
 * storage. Each test declares its own inboxes so storage does not leak between them.
 * Most tests hand the tick its definitions through a default inbox that answers
 * `getRouting` with them; one writes them to the real default inbox.
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LeasedEvent } from "@pulse/shared";
import type { InboxDO } from "./inbox-do.js";
import type { RoutingSnapshot } from "./inbox-definitions.js";
import { resetRoutingCache } from "./routing.js";
import { fireDueSchedules, type ScheduleEnv } from "./schedule.js";

// The weekly schedule's firing: Monday 00:00 UTC (09:00 in Asia/Tokyo)
const MONDAY_MIDNIGHT_UTC = Date.parse("2026-12-21T00:00:00Z");
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const weekly = { cron: "0 0 * * 1", timezone: "UTC" as const };

const inboxStub = (name: string): DurableObjectStub<InboxDO> =>
  env.INBOX.get(env.INBOX.idFromName(name));

const DEFAULT_ID = env.INBOX.idFromName("default");
const BROKEN_ID = { broken: true } as unknown as DurableObjectId;

/**
 * The real namespace, except that the default inbox answers `getRouting` with
 * `getRouting`, and the inbox named `broken`, if any, throws from `enqueue`.
 */
const namespaceWith = (
  getRouting: (knownRevision: number | null) => Promise<RoutingSnapshot>,
  broken?: string,
): DurableObjectNamespace<InboxDO> =>
  ({
    idFromName: (name: string) => (name === broken ? BROKEN_ID : env.INBOX.idFromName(name)),
    get: (id: DurableObjectId) => {
      if (id === BROKEN_ID) {
        return {
          enqueue: async () => {
            throw new Error("storage failure (test)");
          },
        };
      }
      return id.equals(DEFAULT_ID) ? { getRouting } : env.INBOX.get(id);
    },
  }) as unknown as DurableObjectNamespace<InboxDO>;

const snapshotOf = (config: string) => async (): Promise<RoutingSnapshot> => ({
  revision: 1,
  config,
});

const envWith = (routing: object): ScheduleEnv => ({
  INBOX: namespaceWith(snapshotOf(JSON.stringify(routing))),
});

const logLines = (spy: { mock: { calls: unknown[][] } }): Record<string, unknown>[] =>
  spy.mock.calls
    .map(([line]) => (typeof line === "string" && line.startsWith("{") ? JSON.parse(line) : null))
    .filter((line): line is Record<string, unknown> => line !== null);

// The mocked default inboxes all answer revision 1, so a revision one test leaves in
// the isolate must not stand for another test's definitions
beforeEach(() => {
  resetRoutingCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fireDueSchedules", () => {
  it("enqueues a due schedule into its inbox as a schedule event", async () => {
    const routing = {
      inboxes: {
        "fire-basic": {
          schedules: { weekly_report: { ...weekly, data: { prompt: "summarize" } } },
        },
      },
    };

    await fireDueSchedules(envWith(routing), MONDAY_MIDNIGHT_UTC);

    const [event] = (await inboxStub("fire-basic").claimNext({})) as LeasedEvent[];
    expect(event).toMatchObject({
      source: "schedule",
      source_event_id: "weekly_report:2026-12-21T00:00:00Z",
      event_type: "weekly_report.fired",
    });
    expect(JSON.parse(event!.subject)).toEqual({
      type: "schedule",
      name: "weekly_report",
      scheduled_at: "2026-12-21T00:00:00Z",
      trigger: "cron",
    });
    expect(event!.payload).toEqual({
      schedule: { name: "weekly_report", cron: "0 0 * * 1", timezone: "UTC" },
      scheduled_at: "2026-12-21T00:00:00Z",
      data: { prompt: "summarize" },
    });
  });

  it("sets data to null when the schedule declares none", async () => {
    const routing = { inboxes: { "fire-no-data": { schedules: { weekly_report: weekly } } } };

    await fireDueSchedules(envWith(routing), MONDAY_MIDNIGHT_UTC);

    const [event] = (await inboxStub("fire-no-data").claimNext({})) as LeasedEvent[];
    expect((event!.payload as { data: unknown }).data).toBeNull();
  });

  it("stores one event for repeated ticks that see the same scheduled time", async () => {
    const routing = { inboxes: { "fire-repeat": { schedules: { weekly_report: weekly } } } };

    for (const offset of [0, 1, 30, 59]) {
      await fireDueSchedules(envWith(routing), MONDAY_MIDNIGHT_UTC + offset * MINUTE);
    }

    const events = await inboxStub("fire-repeat").peek({});
    expect(events.map((e) => e.source_event_id)).toEqual(["weekly_report:2026-12-21T00:00:00Z"]);
  });

  it("does not fire again after the event was acked within the window", async () => {
    const routing = { inboxes: { "fire-acked": { schedules: { weekly_report: weekly } } } };
    const stub = inboxStub("fire-acked");

    await fireDueSchedules(envWith(routing), MONDAY_MIDNIGHT_UTC);
    const [event] = (await stub.claimNext({})) as LeasedEvent[];
    await stub.ack(event!.id, event!.lease_id);
    await fireDueSchedules(envWith(routing), MONDAY_MIDNIGHT_UTC + 4 * MINUTE);

    const events = await stub.peek({});
    expect(events.map((e) => e.status)).toEqual(["completed"]);
  });

  it("catches up on a missed tick at a later retry offset", async () => {
    const routing = { inboxes: { "fire-late": { schedules: { weekly_report: weekly } } } };

    await fireDueSchedules(envWith(routing), MONDAY_MIDNIGHT_UTC + 30 * MINUTE);

    expect(await inboxStub("fire-late").peek({})).toHaveLength(1);
  });

  it("leaves an inbox without schedules untouched", async () => {
    const routing = {
      inboxes: {
        "fire-with": { schedules: { weekly_report: weekly } },
        "fire-without": { subscribe: [{ source: "github", event_types: ["*"] }] },
      },
    };

    await fireDueSchedules(envWith(routing), MONDAY_MIDNIGHT_UTC);

    expect(await inboxStub("fire-with").peek({})).toHaveLength(1);
    expect(await inboxStub("fire-without").peek({})).toEqual([]);
  });

  it("touches no Durable Object but the default inbox's when no schedule is declared", async () => {
    const idFromName = vi.spyOn(env.INBOX, "idFromName");
    const routing = { inboxes: { "fire-none": { subscribe: [] } } };

    await fireDueSchedules(envWith(routing), MONDAY_MIDNIGHT_UTC);

    expect(idFromName.mock.calls).toEqual([["default"]]);
  });

  it("fires a schedule written to the default inbox's Durable Object from the next tick", async () => {
    const control = inboxStub("default");
    const put = await control.putInboxDefinition("fire-applied", null, {
      subscribe: [],
      schedules: { weekly_report: weekly },
    });
    expect(put.ok).toBe(true);

    await fireDueSchedules({ INBOX: env.INBOX }, MONDAY_MIDNIGHT_UTC);

    const events = await inboxStub("fire-applied").peek({});
    expect(events.map((e) => e.source_event_id)).toEqual(["weekly_report:2026-12-21T00:00:00Z"]);
  });

  it("sees a definition written between two ticks on the second", async () => {
    await fireDueSchedules({ INBOX: env.INBOX }, MONDAY_MIDNIGHT_UTC - 10 * MINUTE);
    const control = inboxStub("default");
    const put = await control.putInboxDefinition("fire-between", null, {
      subscribe: [],
      schedules: { weekly_report: weekly },
    });
    expect(put.ok).toBe(true);

    await fireDueSchedules({ INBOX: env.INBOX }, MONDAY_MIDNIGHT_UTC);

    expect(await inboxStub("fire-between").peek({})).toHaveLength(1);
  });

  it("fires by the revision it holds when no definitions body is sent", async () => {
    const config = JSON.stringify({
      inboxes: { "fire-held": { schedules: { daily: { cron: "0 0 * * *", timezone: "UTC" } } } },
    });
    const calls: Array<number | null> = [];
    const getRouting = async (knownRevision: number | null): Promise<RoutingSnapshot> => {
      calls.push(knownRevision);
      return knownRevision === 7 ? { revision: 7 } : { revision: 7, config };
    };

    await fireDueSchedules({ INBOX: namespaceWith(getRouting) }, MONDAY_MIDNIGHT_UTC);
    await fireDueSchedules({ INBOX: namespaceWith(getRouting) }, MONDAY_MIDNIGHT_UTC + DAY);

    expect(calls).toEqual([null, 7]);
    const events = await inboxStub("fire-held").peek({});
    expect(events.map((e) => e.source_event_id)).toEqual([
      "daily:2026-12-21T00:00:00Z",
      "daily:2026-12-22T00:00:00Z",
    ]);
  });

  it("logs schedule_fired once per stored event", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const routing = { inboxes: { "fire-log": { schedules: { weekly_report: weekly } } } };

    await fireDueSchedules(envWith(routing), MONDAY_MIDNIGHT_UTC);
    await fireDueSchedules(envWith(routing), MONDAY_MIDNIGHT_UTC + MINUTE);

    const fired = logLines(logSpy).filter((l) => l["event"] === "schedule_fired");
    expect(fired).toEqual([
      expect.objectContaining({
        inbox: "fire-log",
        schedule: "weekly_report",
        scheduled_at: "2026-12-21T00:00:00Z",
      }),
    ]);
  });
});

describe("fireDueSchedules — inbox definitions that cannot be read", () => {
  it.each([
    ["invalid JSON", snapshotOf("{not json")],
    [
      "a schedule the schema rejects",
      snapshotOf(
        JSON.stringify({
          inboxes: {
            "fire-malformed": { schedules: { job: { cron: "0 9 * *", timezone: "UTC" } } },
          },
        }),
      ),
    ],
    [
      "a default inbox that throws",
      async (): Promise<RoutingSnapshot> => {
        throw new Error("default inbox unreachable (test)");
      },
    ],
  ])("logs schedule_tick_failed and rejects for %s", async (_label, getRouting) => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const idFromName = vi.spyOn(env.INBOX, "idFromName");

    await expect(
      fireDueSchedules({ INBOX: namespaceWith(getRouting) }, MONDAY_MIDNIGHT_UTC),
    ).rejects.toThrow();

    expect(logLines(errorSpy)).toEqual([
      {
        event: "schedule_tick_failed",
        scheduled_time: "2026-12-21T00:00:00Z",
        message: expect.any(String),
      },
    ]);
    expect(idFromName.mock.calls).toEqual([["default"]]);
  });
});

describe("fireDueSchedules — one schedule failing", () => {
  // The namespace is real except for one inbox, whose enqueue throws
  const BROKEN = "fire-broken";
  const envWithBrokenInbox = (routing: object): ScheduleEnv => ({
    INBOX: namespaceWith(snapshotOf(JSON.stringify(routing)), BROKEN),
  });

  const routing = {
    inboxes: {
      [BROKEN]: { schedules: { weekly_report: weekly } },
      "fire-healthy": { schedules: { weekly_report: weekly } },
    },
  };

  it("still enqueues the other schedules, then rejects", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});

    await expect(
      fireDueSchedules(envWithBrokenInbox(routing), MONDAY_MIDNIGHT_UTC),
    ).rejects.toThrow("failed to fire 1 of 2 due schedules");

    expect(await inboxStub("fire-healthy").peek({})).toHaveLength(1);
  });

  it("logs schedule_fire_failed naming the inbox, schedule and scheduled time", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await fireDueSchedules(envWithBrokenInbox(routing), MONDAY_MIDNIGHT_UTC).catch(() => {});

    expect(logLines(logSpy).filter((l) => l["event"] === "schedule_fire_failed")).toEqual([
      {
        event: "schedule_fire_failed",
        inbox: BROKEN,
        schedule: "weekly_report",
        scheduled_at: "2026-12-21T00:00:00Z",
        error: "storage failure (test)",
      },
    ]);
  });
});

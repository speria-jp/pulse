import { Cron } from "croner";
import { z } from "zod";
import type { RoutingConfig } from "./routing.js";

/**
 * Schedules: timers declared on an inbox (architecture.md §3.2).
 *
 * Evaluation lives here because both sides need it: the Worker's scheduled handler
 * fires schedules, and the CLI validates them before a deploy.
 */

/**
 * The envelope `source` of schedule events (events.md §8). Reserved: no webhook
 * adapter may register under it, and a subscribe rule may not name it.
 */
export const SCHEDULE_SOURCE = "schedule";

/** The one Cron Trigger the Worker carries while any schedule is declared. */
export const SCHEDULE_TICK_CRON = "* * * * *";

/** Upper bound on schedules per deployment: one tick makes one DO call per due schedule. */
export const MAX_SCHEDULES = 50;

/** Upper bound on a schedule's `data`, as UTF-8 bytes of its `JSON.stringify` form. */
export const SCHEDULE_DATA_MAX_BYTES = 4096;

/** How far back each tick looks for a scheduled time (architecture.md §3.2). */
export const SCHEDULE_LOOKBACK_SECONDS = 3600;

/**
 * The whole minutes after a scheduled time at which a tick enqueues it again, as a
 * retry (architecture.md §3.2). Nothing is stored, so a retry is simply a later tick
 * that finds the same scheduled time; the `{name}:{scheduled_at}` dedup key keeps one
 * copy. The offsets are spaced out because every retry is a Durable Object request:
 * retrying on each tick of the lookback window would cost 60 requests per firing, and
 * the Workers Free plan's daily request quota is shared with webhook ingress. 59 is
 * the last minute inside the lookback window, so the last retry is as late as the
 * window allows. At most 8 requests per scheduled time.
 */
export const SCHEDULE_RETRY_OFFSETS_MINUTES: readonly number[] = [0, 1, 2, 4, 8, 15, 30, 59];

/** A schedule name is the entity half of its `event_type` (`{name}.fired`, events.md §4). */
export const SCHEDULE_NAME_PATTERN = /^[a-z0-9_]{1,64}$/;

export const ScheduleNameSchema = z.string().regex(SCHEDULE_NAME_PATTERN);

/**
 * The only `timezone` a schedule may declare for now (architecture.md §3.2). Time zone
 * support costs the Worker about 7 ms of CPU per cold isolate to load zone data,
 * against the Workers Free plan's 10 ms limit. The field is still required, so a
 * config states that its times are UTC, and supporting more zones later only widens
 * the accepted values.
 */
export const SCHEDULE_TIME_ZONE = "UTC";

/**
 * Every schedule is evaluated through this, in the CLI and the Worker alike. The
 * options are pinned because they are the spec (architecture.md §3.2): five fields,
 * day-of-month OR day-of-week, and UTC as a fixed `utcOffset`. Never pass croner a
 * `timezone` string (it would load zone data through Intl) or leave both out (it
 * would use the host's local zone, which on a user's machine is not UTC).
 */
const cronOf = (expression: string): Cron =>
  new Cron(expression, { utcOffset: 0, mode: "5-part", domAndDow: false });

const isCronExpression = (expression: string): boolean => {
  // croner's 5-part mode still accepts nicknames such as "@daily"
  if (expression.trim().split(/\s+/).length !== 5) return false;
  try {
    // try-ok: croner throws on a pattern it cannot parse, and that is the answer
    cronOf(expression);
    return true;
  } catch {
    return false;
  }
};

/**
 * A pattern can parse and still match no date at all (`0 9 31 2 *`). Such a schedule
 * would sit in the configuration and never fire, so it is rejected.
 */
const firesAtAll = (expression: string): boolean => cronOf(expression).nextRun() !== null;

/**
 * UTF-8 length without TextEncoder, which `@pulse/shared` cannot name: it compiles
 * with `types: []` so it stays usable from both workerd and Node (signature.ts).
 * A lone surrogate counts 3 bytes, as TextEncoder's U+FFFD replacement would.
 */
const utf8ByteLength = (text: string): number => {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
};

/**
 * One schedule. Strict, unlike the routing objects around it: a misspelled `data`
 * key would otherwise be stripped and the schedule would fire with `data: null`.
 */
export const ScheduleSchema = z.strictObject({
  cron: z
    .string()
    .refine(isCronExpression, {
      message: "cron must be a five-field expression: minute hour day-of-month month day-of-week",
      // firesAtAll constructs the pattern, so it runs only on one that parses
      abort: true,
    })
    .refine(firesAtAll, "cron never fires: no date matches it"),
  timezone: z.literal(SCHEDULE_TIME_ZONE, {
    error: `timezone must be "${SCHEDULE_TIME_ZONE}": schedules are evaluated in UTC only for now`,
  }),
  data: z
    .json()
    .optional()
    .refine(
      (data) =>
        data === undefined || utf8ByteLength(JSON.stringify(data)) <= SCHEDULE_DATA_MAX_BYTES,
      `data must be at most ${SCHEDULE_DATA_MAX_BYTES} bytes as JSON`,
    ),
});

export const SchedulesSchema = z.record(ScheduleNameSchema, ScheduleSchema);

export type Schedule = z.infer<typeof ScheduleSchema>;

/**
 * Schedules declared across every inbox. Typed structurally, not as `RoutingConfig`,
 * because the routing schema calls it from its own refinement.
 */
export const countSchedules = (config: {
  inboxes: Record<string, { schedules?: Record<string, unknown> | undefined }>;
}): number =>
  Object.values(config.inboxes).reduce(
    (count, inbox) => count + Object.keys(inbox.schedules ?? {}).length,
    0,
  );

/** ISO 8601 UTC at seconds precision (`2026-12-21T00:00:00Z`), as in `source_event_id`. */
export const toScheduleTimestamp = (ms: number): string =>
  new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");

export type DueSchedule = {
  inbox: string;
  name: string;
  schedule: Schedule;
  scheduled_at: string;
};

/**
 * What one tick at `now` enqueues (architecture.md §3.2): for each schedule, the
 * latest scheduled time in (now − lookback, now], if there is one and the whole
 * minutes elapsed since it are a retry offset. The latest time is picked first and the
 * offset filter applies to it alone: a tick that is not an offset of the latest time
 * returns nothing for the schedule, not an older time.
 */
export const dueSchedules = (config: RoutingConfig | undefined, now: number): DueSchedule[] => {
  if (config === undefined) return [];
  const lookbackStart = now - SCHEDULE_LOOKBACK_SECONDS * 1000;
  const due: DueSchedule[] = [];
  for (const [inbox, { schedules }] of Object.entries(config.inboxes)) {
    for (const [name, schedule] of Object.entries(schedules ?? {})) {
      // previousRuns leaves out a run exactly at the reference instant, and a tick's
      // scheduledTime falls exactly on the minute, so look from 1 ms later.
      const [latest] = cronOf(schedule.cron).previousRuns(1, new Date(now + 1));
      if (latest === undefined) continue;
      const at = latest.getTime();
      const elapsedMinutes = Math.floor((now - at) / 60_000);
      if (
        at > lookbackStart &&
        at <= now &&
        SCHEDULE_RETRY_OFFSETS_MINUTES.includes(elapsedMinutes)
      ) {
        due.push({ inbox, name, schedule, scheduled_at: toScheduleTimestamp(at) });
      }
    }
  }
  return due;
};

/**
 * The next `count` scheduled times strictly after `after`, as epoch milliseconds, for
 * `pulse schedule list` (cli.md §4.4). Evaluated through `cronOf` like the Worker's
 * firing, so what the CLI shows is what the Worker fires. Takes the schedule rather
 * than its `cron` because the evaluation depends on `timezone` once more zones are
 * supported. Fewer than `count` only if croner's search finds no more.
 */
export const nextScheduledTimes = (schedule: Schedule, after: number, count: number): number[] =>
  cronOf(schedule.cron)
    .nextRuns(count, new Date(after))
    .map((run) => run.getTime());

/**
 * A declared schedule, or undefined. `Object.hasOwn` at both levels: the names come
 * from a URL, and `inboxes["constructor"]` is truthy on any plain object.
 */
export const findSchedule = (
  config: RoutingConfig | undefined,
  inbox: string,
  name: string,
): Schedule | undefined => {
  if (config === undefined || !Object.hasOwn(config.inboxes, inbox)) return undefined;
  const schedules = config.inboxes[inbox]!.schedules;
  return schedules !== undefined && Object.hasOwn(schedules, name) ? schedules[name] : undefined;
};

/**
 * pulse schedule — the schedules the deployed inbox definitions declare (list) and
 * firing one now (trigger). See docs/specs/cli.md §4.4.
 *
 * Schedules are part of an inbox's definition, stored in the Worker
 * (architecture.md §3.2). Both subcommands go through the admin API.
 */
import { parseArgs } from "node:util";
import {
  InboxNameSchema,
  nextScheduledTimes,
  ScheduleNameSchema,
  toScheduleTimestamp,
} from "@pulse/shared";
import { z } from "zod";
import { adminClientFor, type AdminClient } from "../admin-api.js";
import { loadConfig, resolveProfile, type Config } from "../config.js";

const SCHEDULE_USAGE = `Usage: pulse schedule <subcommand>

Subcommands:
  list                    List the schedules the deployed inbox definitions declare,
                          each with its next 3 times in UTC and in this machine's
                          time zone (uses the profile's admin token)
  trigger <inbox> <name>  Fire a deployed schedule now, as a manual event (uses the
                          profile's admin token)

Schedules are declared under "schedules" in an inbox's definition, which is stored
in the Worker (\`pulse inbox show <inbox>\` shows it). cron is evaluated in UTC.

A schedule's data is stored in plain text with the definition, is returned by the
admin API, and belongs in a definition file meant to be committed: never put a
secret in it.
`;

const NEXT_RUNS = 3;

const fail = (message: string): never => {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
};

const adminClient = (config: Config): AdminClient => {
  const client = adminClientFor(config);
  return client.isErr() ? fail(client.error.message) : client.value;
};

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

export const scheduleCommand = async (args: string[]): Promise<void> => {
  if (args.includes("--help") || args.includes("-h")) {
    process.stderr.write(SCHEDULE_USAGE);
    return;
  }

  const subcommand = args[0];
  const rest = args.slice(1);

  switch (subcommand) {
    case "list":
      return scheduleList(rest);
    case "trigger":
      return scheduleTrigger(rest);
    default:
      process.stderr.write(SCHEDULE_USAGE);
      process.exit(1);
  }
};

// An instant, not a wall-clock time: without `Z` or an offset, Date.parse reads the
// value in the local zone, so the test seam would move with `TZ`.
const NowSchema = z.iso.datetime({ offset: true });

/**
 * The instant the next times are counted from. `PULSE_SCHEDULE_NOW` fixes it for the
 * test suite (conventions §6); an invalid value is an error rather than a silent fall
 * back to the clock.
 */
const listNow = (): number => {
  const raw = process.env["PULSE_SCHEDULE_NOW"];
  if (raw === undefined || raw === "") return Date.now();
  if (!NowSchema.safeParse(raw).success) {
    throw new Error(`PULSE_SCHEDULE_NOW must be an ISO 8601 time with Z or an offset: ${raw}`);
  }
  return Date.parse(raw);
};

/**
 * The zone `local` times are shown in, as Node resolves it for this process (`TZ`,
 * else the OS setting). Node resolves no name for a `TZ` it does not know, and then
 * keeps local time in UTC; name that case instead of dropping the field.
 */
const localTimeZone = (): string =>
  Intl.DateTimeFormat().resolvedOptions().timeZone ?? "Etc/Unknown";

const pad = (value: number): string => String(value).padStart(2, "0");

/**
 * ISO 8601 in this machine's zone, with the offset in effect at that instant
 * (`2026-12-28T09:00:00+09:00`). Only formats an instant already evaluated in UTC.
 */
const toLocalTimestamp = (date: Date): string => {
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
};

const scheduleList = async (args: string[]): Promise<void> => {
  // No options and no positionals: anything else is a usage error
  parseArgs({ args, options: {}, strict: true });

  const config = await loadConfig(await resolveProfile());
  const listed = await adminClient(config).listInboxDefinitions();
  if (listed.isErr()) return fail(listed.error.message);

  const { inboxes } = listed.value;
  const entries = Object.keys(inboxes)
    .toSorted()
    .flatMap((inbox) => {
      const schedules = inboxes[inbox]!.definition.schedules ?? {};
      return Object.keys(schedules)
        .toSorted()
        .map((name) => ({ inbox, name, schedule: schedules[name]! }));
    });

  if (entries.length === 0) {
    process.stderr.write("No schedules are declared in the deployed inbox definitions.\n");
    return;
  }

  const now = listNow();
  const zone = localTimeZone();
  for (const { inbox, name, schedule } of entries) {
    const nextRuns = nextScheduledTimes(schedule, now, NEXT_RUNS).map((at) => {
      const date = new Date(at);
      return {
        utc: toScheduleTimestamp(at),
        local: toLocalTimestamp(date),
        local_weekday: WEEKDAYS[date.getDay()]!,
      };
    });
    process.stdout.write(
      JSON.stringify({
        inbox,
        schedule: name,
        cron: schedule.cron,
        timezone: schedule.timezone,
        local_time_zone: zone,
        next_runs: nextRuns,
      }) + "\n",
    );
  }
};

const scheduleTrigger = async (args: string[]): Promise<void> => {
  const { positionals } = parseArgs({ args, options: {}, allowPositionals: true, strict: true });
  const [inbox, name] = positionals;
  if (inbox === undefined || name === undefined || positionals.length > 2) {
    process.stderr.write(
      "error: an inbox and a schedule name are required\n" +
        "  e.g. pulse schedule trigger routine weekly_report\n",
    );
    process.exit(1);
  }
  if (!InboxNameSchema.safeParse(inbox).success) {
    process.stderr.write(`error: invalid inbox name: ${inbox}\n`);
    process.exit(1);
  }
  if (!ScheduleNameSchema.safeParse(name).success) {
    process.stderr.write(
      `error: invalid schedule name: ${name}\n` +
        "  A schedule name is 1-64 characters of lowercase letters, digits and _.\n",
    );
    process.exit(1);
  }

  const config = await loadConfig(await resolveProfile());
  const triggered = await adminClient(config).triggerSchedule(inbox, name);

  // 404 is the one failure a user acts on: the deployed definitions do not declare it
  // (cli.md §4.4). A Worker that predates the endpoint answers 401, not 404: the admin
  // client tells that apart from a bad token by reading /admin/status.
  if (triggered.isErr()) {
    return fail(
      triggered.error.code === "not_found"
        ? `the deployed inbox definitions do not declare schedule '${name}' on inbox '${inbox}'.\n` +
            `  \`pulse inbox show ${inbox}\` shows the deployed definition.`
        : `failed to trigger the schedule: ${triggered.error.message}`,
    );
  }
  process.stdout.write(JSON.stringify(triggered.value) + "\n");
  process.stderr.write(
    `Enqueued a manual firing of '${name}' in inbox '${inbox}' (${triggered.value.event_id})\n`,
  );
};

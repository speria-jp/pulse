/**
 * pulse schedule — the schedules declared in the profile config (list) and firing one
 * now (trigger). See docs/specs/cli.md §4.4.
 *
 * Schedules are edited in config.json and applied with `pulse deploy`
 * (architecture.md §3.2). `list` reads the local profile config; `trigger` goes
 * through the admin API, so it fires what is deployed.
 */
import { parseArgs } from "node:util";
import {
  findSchedule,
  InboxNameSchema,
  nextScheduledTimes,
  ScheduleNameSchema,
  ScheduleTriggerResponseSchema,
  toScheduleTimestamp,
} from "@pulse/shared";
import { z } from "zod";
import { loadConfig, resolveProfile } from "../config.js";

const SCHEDULE_USAGE = `Usage: pulse schedule <subcommand>

Subcommands:
  list                    List the schedules in the local profile config (not the
                          deployed one), each with its next 3 times in UTC and in
                          this machine's time zone
  trigger <inbox> <name>  Fire a schedule of the deployed config now, as a manual
                          event (uses the profile's admin token)

Schedules are declared under routing.inboxes.<inbox>.schedules in the profile
config and applied with \`pulse deploy\`. cron is evaluated in UTC.

A schedule's data is stored in a plain text Worker binding that anyone who can
view the Worker in the Cloudflare dashboard can read: never put a secret in it.
`;

const NEXT_RUNS = 3;

// A 5xx from the Cloudflare edge is a whole HTML page; as in api-client.ts, quote only the start
const MAX_ERROR_DETAIL = 200;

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

  const profileName = await resolveProfile();
  const config = await loadConfig(profileName);
  const entries = Object.entries(config.routing?.inboxes ?? {}).flatMap(([inbox, { schedules }]) =>
    Object.entries(schedules ?? {}).map(([name, schedule]) => ({ inbox, name, schedule })),
  );

  if (entries.length === 0) {
    process.stderr.write(`No schedules are declared in profile '${profileName}'.\n`);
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

  const profileName = await resolveProfile();
  const config = await loadConfig(profileName);
  if (!config.admin_token) {
    throw new Error(
      "This profile has no saved admin token.\n" +
        `Run \`pulse setup --name ${config.worker_name}\` first.`,
    );
  }

  // The admin token goes in the header only, never the URL (security.md §5)
  const endpoint = config.endpoint.replace(/\/$/, "");
  const res = await fetch(
    `${endpoint}/admin/inboxes/${encodeURIComponent(inbox)}/schedules/${encodeURIComponent(name)}/trigger`,
    { method: "POST", headers: { Authorization: `Bearer ${config.admin_token}` } },
  );

  // 404 is the one failure a user acts on: the schedule is not deployed (cli.md §4.4).
  // A Worker that predates the endpoint answers 404 too, and deploying fixes both.
  if (res.status === 404) {
    const declaredLocally = findSchedule(config.routing, inbox, name) !== undefined;
    process.stderr.write(
      `error: the deployed routing config does not declare schedule '${name}' on inbox '${inbox}'.\n` +
        (declaredLocally
          ? "  It is declared in the local profile config: run `pulse deploy` to apply it.\n"
          : "  It is not declared in the local profile config either (see `pulse schedule list`).\n"),
    );
    process.exit(1);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(
      `Failed to trigger the schedule (${res.status}): ${detail.slice(0, MAX_ERROR_DETAIL)}`,
    );
  }

  const parsed = ScheduleTriggerResponseSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) {
    throw new Error(
      `Unexpected response from the Worker (${res.status}). ` +
        "Update the Worker with `pulse deploy`.",
    );
  }
  process.stdout.write(JSON.stringify(parsed.data) + "\n");
  process.stderr.write(
    `Enqueued a manual firing of '${name}' in inbox '${inbox}' (${parsed.data.event_id})\n`,
  );
};

/**
 * Fires schedules (architecture.md §3.2).
 *
 * `fireDueSchedules` is the body of the Worker's `scheduled()` handler, taking the
 * tick's time explicitly so tests can drive it. `buildScheduleEnvelope` is shared
 * with the manual trigger (api.md §4).
 */
import {
  dueSchedules,
  EnvelopeSchema,
  SCHEDULE_SOURCE,
  toScheduleTimestamp,
  type DueSchedule,
  type Envelope,
  type Schedule,
} from "@pulse/shared";
import type { InboxDO } from "./inbox-do.js";
import { readCurrentRouting } from "./routing.js";

export type ScheduleEnv = {
  INBOX: DurableObjectNamespace<InboxDO>;
};

export type ScheduleFiring = {
  name: string;
  schedule: Schedule;
  scheduled_at: string;
  trigger: "cron" | "manual";
  source_event_id: string;
};

/**
 * The schedule event envelope (events.md §8). `payload.schedule` and `payload.data`
 * snapshot the configuration at firing time.
 */
export const buildScheduleEnvelope = (firing: ScheduleFiring): Envelope => {
  const { name, schedule, scheduled_at, trigger, source_event_id } = firing;
  return EnvelopeSchema.parse({
    id: crypto.randomUUID(),
    source: SCHEDULE_SOURCE,
    source_event_id,
    event_type: `${name}.fired`,
    received_at: new Date().toISOString(),
    subject: { type: "schedule", name, scheduled_at, trigger },
    payload: {
      schedule: { name, cron: schedule.cron, timezone: schedule.timezone },
      scheduled_at,
      data: schedule.data ?? null,
    },
  });
};

/**
 * The schedules due at `now`, from the definitions the default inbox holds now.
 * Definitions that cannot be read fail the whole tick. `scheduled()` has no `onError`
 * boundary as `fetch` does (conventions.md §1.3), so the failure is logged here, as the
 * retention pass logs its own, and then rethrown so the invocation still fails.
 */
const dueAt = async (env: ScheduleEnv, now: number): Promise<DueSchedule[]> => {
  // try-ok: logs and rethrows; nothing is swallowed (see above)
  try {
    return dueSchedules(await readCurrentRouting(env.INBOX, now), now);
  } catch (err) {
    console.error(
      JSON.stringify({
        event: "schedule_tick_failed",
        scheduled_time: toScheduleTimestamp(now),
        message: err instanceof Error ? err.message : String(err),
      }),
    );
    throw err;
  }
};

/**
 * Enqueues every schedule due at `now` into its inbox.
 *
 * Every due schedule is attempted, as in ingress fan-out (architecture.md §3.1): a
 * loop that stopped at the first failure would hold back every schedule after it.
 * Failures are logged per schedule and then reported by rejecting, so the invocation
 * shows as failed. The repair is the next retry offset (`SCHEDULE_RETRY_OFFSETS_MINUTES`),
 * a tick that finds the same scheduled time in its lookback window; the
 * `{name}:{scheduled_at}` dedup key makes that retry write only what is missing.
 */
export const fireDueSchedules = async (env: ScheduleEnv, now: number): Promise<void> => {
  const due = await dueAt(env, now);
  const settled = await Promise.allSettled(
    due.map(async ({ inbox, name, schedule, scheduled_at }) => {
      const envelope = buildScheduleEnvelope({
        name,
        schedule,
        scheduled_at,
        trigger: "cron",
        source_event_id: `${name}:${scheduled_at}`,
      });
      return env.INBOX.get(env.INBOX.idFromName(inbox)).enqueue(envelope);
    }),
  );

  let failed = 0;
  settled.forEach((result, i) => {
    const { inbox, name, scheduled_at } = due[i]!;
    if (result.status === "rejected") {
      failed += 1;
      console.log(
        JSON.stringify({
          event: "schedule_fire_failed",
          inbox,
          schedule: name,
          scheduled_at,
          error: result.reason instanceof Error ? result.reason.message : "unknown",
        }),
      );
    } else if (!result.value.duplicate) {
      console.log(
        JSON.stringify({
          event: "schedule_fired",
          inbox,
          schedule: name,
          scheduled_at,
          event_id: result.value.event_id,
        }),
      );
    }
  });

  if (failed > 0) {
    throw new Error(`failed to fire ${failed} of ${due.length} due schedules`);
  }
};

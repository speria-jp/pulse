/**
 * The Cron Trigger after a definition write (cli.md §4.2, architecture.md §3.2).
 * The admin API reports the instance's schedule count before and after each write;
 * the Worker's single Cron Trigger has to change only when that count crosses
 * 0 ↔ 1 or more, and that change needs Cloudflare credentials the admin token does
 * not carry.
 */
import { err, ok, ResultAsync, type Result } from "neverthrow";
import { resolveAuthNonInteractive } from "./cloudflare-auth.js";
import { syncCronTrigger, type CronTriggerSync } from "./cloudflare.js";
import type { Config } from "./config.js";

/** What every write endpoint of the admin API returns about schedules (api.md §4). */
export type ScheduleCounts = { schedule_count_before: number; schedule_count_after: number };

export type CronConvergenceError = { message: string };

/** Whether exactly one of the counts is 0. */
export const crossesScheduleBoundary = (counts: ScheduleCounts): boolean =>
  (counts.schedule_count_before === 0) !== (counts.schedule_count_after === 0);

const notConverged = (cause: string): CronConvergenceError => ({
  message:
    `The definition is applied, but the Worker's Cron Trigger was not converged: ${cause}\n` +
    "  Run `pulse deploy` to converge it.",
});

/**
 * Converges the Cron Trigger after a write when the schedule count crossed 0 ↔ 1 or
 * more, with Cloudflare auth that never prompts. `null` when nothing needed changing
 * (no Cloudflare request, no credentials needed). A failure leaves the definition
 * written, which the error says; the caller exits non-zero, since a schedule that
 * silently never fires is the failure this avoids.
 */
export const convergeCronTriggerAfterWrite = async (
  config: Pick<Config, "worker_name" | "cloudflare_auth" | "cloudflare_account_id">,
  counts: ScheduleCounts,
): Promise<Result<CronTriggerSync | null, CronConvergenceError>> => {
  if (!crossesScheduleBoundary(counts)) return ok(null);

  const auth = await resolveAuthNonInteractive({
    method: config.cloudflare_auth,
    accountId: config.cloudflare_account_id,
  });
  if (auth.isErr()) return err(notConverged(auth.error.message));

  const synced = await ResultAsync.fromPromise(
    syncCronTrigger(
      {
        accountId: auth.value.accountId,
        apiToken: auth.value.apiToken,
        workerName: config.worker_name,
      },
      counts.schedule_count_after,
    ),
    (cause) => notConverged(cause instanceof Error ? cause.message : String(cause)),
  );
  return synced;
};

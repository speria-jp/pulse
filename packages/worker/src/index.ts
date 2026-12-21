/**
 * Worker entry: the HTTP application and the Cron Trigger handler.
 */
import { app, type FullEnv } from "./app.js";
import { fireDueSchedules } from "./schedule.js";

export { InboxDO } from "./inbox-do.js";

export default {
  fetch: app.fetch,
  // The single `* * * * *` trigger drives every schedule (architecture.md §3.2).
  // `scheduledTime` is the tick's minute, so a late or repeated invocation of the
  // same tick evaluates the same window.
  scheduled: (controller, env, ctx) => {
    ctx.waitUntil(fireDueSchedules(env, controller.scheduledTime));
  },
} satisfies ExportedHandler<FullEnv>;

# worker: schedule firing

Scope: the Worker's `scheduled()` handler and the firing it performs (`architecture.md` §3.2,
`events.md` §8). Layer: worker, against real Inbox Durable Object storage, with the tick time
passed explicitly. The evaluation itself is covered in [shared.md](shared.md).

## Firing

- A due schedule is enqueued into its own inbox as a `schedule` event: `source_event_id`
  `{name}:{scheduled_at}`, `event_type` `{name}.fired`, subject `{ type, name, scheduled_at,
  trigger: "cron" }`, payload `{ schedule: { name, cron, timezone }, scheduled_at, data }`
- `data` is `null` in the payload when the schedule declares none
- Repeated ticks that see the same scheduled time store one event
- An event acked within the window is not enqueued again by a later retry offset
- A tick 30 minutes late still enqueues the scheduled time (a later retry offset repairs missed
  ticks)
- An inbox without schedules is untouched
- With no schedule declared, a tick touches no Durable Object but the `default` inbox's
- A schedule written to the `default` inbox's Durable Object fires from the next tick
- A tick names the revision its isolate holds: when that is still current it receives no
  definitions body and fires by the revision it holds; a write between two ticks is seen by the
  second
- `schedule_fired` is logged once per stored event, not on a deduplicated repeat
- When one schedule's enqueue throws, the other schedules are still enqueued, a
  `schedule_fire_failed` line names the inbox, schedule and scheduled time, and the tick rejects
- When the inbox definitions cannot be read (the `default` inbox's Durable Object throws, or
  returns definitions that are invalid JSON or hold a schedule the schema rejects), the tick logs
  one `schedule_tick_failed` line with its scheduled time and rejects, touching no Durable Object
  but the `default` inbox's
- The exported `scheduled` handler fires the schedules due at the controller's `scheduledTime`

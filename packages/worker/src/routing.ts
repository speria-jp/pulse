/**
 * Reads the deployed routing config binding (architecture.md §3.1).
 *
 * `ROUTING_CONFIG` is a plain text binding injected by `pulse deploy`, and it answers
 * two questions that have to agree: *where does this event go* (ingress) and *does
 * this inbox exist* (consumer API). They live together because disagreeing is the
 * failure mode — a name only one side accepts is either an inbox nothing writes to or
 * an inbox nothing can read.
 */
import {
  dueSchedules,
  findSchedule,
  inboxRetentionSeconds,
  RoutingConfigSchema,
  selectInboxes,
  type DueSchedule,
  type RoutingConfig,
  type Schedule,
} from "@pulse/shared";

/**
 * The inbox every event routes to when no config is deployed (architecture.md §3.1),
 * and consequently the only inbox a consumer may address in that state.
 */
export const IMPLICIT_INBOX = "default";

// Cached per isolate: the binding is constant for a given Worker version.
let cached: { raw: string; config: RoutingConfig } | null = null;

/**
 * Throws on invalid JSON / schema. The CLI validates before deploying, so reaching
 * that means a broken deployment; failing loudly is the signal we want (the source
 * will redeliver after a fix, and a consumer sees a 500 rather than a wrong answer).
 */
const parseRouting = (raw: string): RoutingConfig => {
  if (cached === null || cached.raw !== raw) {
    cached = { raw, config: RoutingConfigSchema.parse(JSON.parse(raw)) };
  }
  return cached.config;
};

/** The inbox names an event should be copied to; empty means "drop it". */
export const resolveTargets = (
  raw: string | undefined,
  source: string,
  eventType: string,
): string[] => {
  if (!raw) return [IMPLICIT_INBOX];
  return selectInboxes(parseRouting(raw), source, eventType);
};

/**
 * Whether the deployment declares this inbox.
 *
 * `Object.hasOwn` rather than an index lookup: the names are config-supplied, and
 * `inboxes["constructor"]` is truthy on any plain object.
 */
export const isDeclaredInbox = (raw: string | undefined, name: string): boolean => {
  if (!raw) return name === IMPLICIT_INBOX;
  return Object.hasOwn(parseRouting(raw).inboxes, name);
};

/** The retention an inbox's alarm applies; the default when no config is deployed. */
export const retentionSecondsFor = (raw: string | undefined, name: string | undefined): number =>
  inboxRetentionSeconds(raw ? parseRouting(raw) : undefined, name);

/** The schedules one tick at `now` enqueues; none when no config is deployed. */
export const dueSchedulesAt = (raw: string | undefined, now: number): DueSchedule[] =>
  dueSchedules(raw ? parseRouting(raw) : undefined, now);

/** A schedule the deployment declares on that inbox, or undefined. */
export const scheduleFor = (
  raw: string | undefined,
  inbox: string,
  name: string,
): Schedule | undefined => findSchedule(raw ? parseRouting(raw) : undefined, inbox, name);

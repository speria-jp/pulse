import { z } from "zod";
import { DEFAULTS, MIN_RETENTION_SECONDS } from "./constants.js";
import { countSchedules, MAX_SCHEDULES, SCHEDULE_SOURCE, SchedulesSchema } from "./schedule.js";

/**
 * Routing (subscription) config schema (architecture.md §3.1).
 *
 * Each inbox declares subscribe rules; an event is copied to every inbox with
 * a matching rule (fan-out) and dropped when no inbox matches. The Worker keeps
 * one definition per inbox in the default inbox's Durable Object; this schema is
 * the shape those definitions assemble into, and the shape of the binding they
 * are initialized from.
 */

// exact ({entity}.{action}), prefix wildcard ({entity}.*), or match-all (*)
const EVENT_TYPE_PATTERN = /^(\*|[a-z0-9_]+\.(\*|[a-z0-9_]+))$/;

export const EventTypePatternSchema = z.string().regex(EVENT_TYPE_PATTERN);

export const SubscribeRuleSchema = z.object({
  // Schedule events bypass subscribe rules (architecture.md §3.2), so a rule naming
  // their source would silently match nothing.
  source: z
    .string()
    .min(1)
    .refine(
      (source) => source !== SCHEDULE_SOURCE,
      `source "${SCHEDULE_SOURCE}" is reserved: declare schedules under the inbox's "schedules"`,
    ),
  event_types: z.array(EventTypePatternSchema).min(1),
});

/**
 * Inbox name constraint, shared by the routing config, the consumer API, and the
 * CLI (architecture.md §4.1).
 *
 * One definition on purpose: the routing schema used to accept any non-empty
 * string while the consumer API required this pattern, so a name accepted at
 * deploy time could address a Durable Object that no consumer request could ever
 * read from — events accumulated in an inbox nobody could reach.
 */
export const INBOX_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
export const INBOX_NAME_MAX_LENGTH = 64;

export const InboxNameSchema = z.string().max(INBOX_NAME_MAX_LENGTH).regex(INBOX_NAME_PATTERN);

export const InboxConfigSchema = z.strictObject({
  subscribe: z.array(SubscribeRuleSchema).default([]),
  retention_seconds: z.number().int().min(MIN_RETENTION_SECONDS).optional(),
  schedules: SchedulesSchema.optional(),
});

export const RoutingConfigSchema = z
  .object({
    inboxes: z.record(InboxNameSchema, InboxConfigSchema),
  })
  .refine((config) => countSchedules(config) <= MAX_SCHEDULES, {
    message: `at most ${MAX_SCHEDULES} schedules may be declared across all inboxes`,
    path: ["inboxes"],
  });

export type InboxConfig = z.infer<typeof InboxConfigSchema>;

export type SubscribeRule = z.infer<typeof SubscribeRuleSchema>;
export type RoutingConfig = z.infer<typeof RoutingConfigSchema>;

/** Matches an event_type against a subscribe pattern (exact / prefix / *) */
export const matchesEventType = (pattern: string, eventType: string): boolean => {
  if (pattern === "*") return true;
  if (pattern.endsWith(".*")) {
    return eventType.startsWith(pattern.slice(0, -1));
  }
  return pattern === eventType;
};

/**
 * Returns the inbox names an event should be copied to. An empty array means
 * the event matches no inbox and must be dropped (observably).
 */
export const selectInboxes = (
  config: RoutingConfig,
  source: string,
  eventType: string,
): string[] => {
  const names: string[] = [];
  for (const [name, inbox] of Object.entries(config.inboxes)) {
    const matched = inbox.subscribe.some(
      (rule) =>
        rule.source === source &&
        rule.event_types.some((pattern) => matchesEventType(pattern, eventType)),
    );
    if (matched) names.push(name);
  }
  return names;
};

/**
 * The retention an inbox runs under (architecture.md §4.6). `Object.hasOwn` for the
 * same reason as the Worker's `isDeclaredInbox`: names are config-supplied, and an
 * inherited key such as `constructor` must not resolve.
 */
export const inboxRetentionSeconds = (
  config: RoutingConfig | undefined,
  name: string | undefined,
): number => {
  if (config === undefined || name === undefined || !Object.hasOwn(config.inboxes, name)) {
    return DEFAULTS.retention_seconds;
  }
  return config.inboxes[name]!.retention_seconds ?? DEFAULTS.retention_seconds;
};

/** Sorts object keys at every depth, so equal structures serialize identically. */
const withSortedKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(withSortedKeys);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.keys(value)
      .toSorted()
      .map((key) => [key, withSortedKeys((value as Record<string, unknown>)[key])]),
  );
};

/**
 * Whether two parsed inbox definitions are the same (api.md §4): a structural
 * comparison that ignores object key order and keeps array order. Both sides are
 * compared as parsed, so an omitted `retention_seconds` is not the same as an explicit
 * default, while an omitted `subscribe` already reads as `[]`.
 */
export const sameInboxDefinition = (a: InboxConfig, b: InboxConfig): boolean =>
  JSON.stringify(withSortedKeys(a)) === JSON.stringify(withSortedKeys(b));

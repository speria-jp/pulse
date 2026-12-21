// Phase 0 provisional defaults (architecture.md §4.6)
export const DEFAULTS = {
  lease_duration_seconds: 300,
  max_attempts: 5,
  retry_backoff_seconds: 60,
  retention_seconds: 86400,
  max_depth: 1000,
} as const;

export type EventStatus = "pending" | "leased" | "completed" | "dead_lettered";

/**
 * Lower bound for an inbox's `retention_seconds` (architecture.md §4.6). Retention
 * deletes the dedup row with the event, so it also bounds how long a redelivery is
 * recognized as a duplicate.
 */
export const MIN_RETENTION_SECONDS = 7200;

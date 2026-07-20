// Phase 0 provisional defaults (architecture.md §4.6)
export const DEFAULTS = {
  lease_duration_seconds: 300,
  max_attempts: 5,
  retry_backoff_seconds: 60,
  retention_seconds: 86400,
  max_depth: 1000,
} as const;

export type EventStatus = "pending" | "leased" | "completed" | "dead_lettered";

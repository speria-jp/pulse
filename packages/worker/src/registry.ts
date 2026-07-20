import type { SourceAdapter } from "@pulse/shared";
import { githubAdapter } from "@pulse/source-github";
import { sentryAdapter } from "@pulse/source-sentry";

/**
 * Static source adapter registry (events.md §5).
 *
 * Workers are a single static bundle, so adapters are registered here at build
 * time. All official adapters ship in the bundle; adding a source means adding
 * its package and one entry here. Third-party adapters extend this file in a
 * from-source deployment (escape hatch).
 */
const adapters: Record<string, SourceAdapter> = Object.assign(Object.create(null) as object, {
  [githubAdapter.source]: githubAdapter,
  [sentryAdapter.source]: sentryAdapter,
}) as Record<string, SourceAdapter>;

export const sourceAdapters = adapters;

/**
 * Looks up an adapter by the `/webhook/{source}` path segment.
 *
 * A plain object literal would resolve `constructor`, `__proto__`, `toString` and
 * friends to inherited values, which are truthy — so those paths passed the 404
 * guard and reached the secret fetch and decrypt before dying on
 * `adapter.verify is not a function`. That contradicts security.md §3, which says
 * an unregistered source path "processes nothing".
 */
export const findAdapter = (source: string): SourceAdapter | undefined =>
  Object.hasOwn(adapters, source) ? adapters[source] : undefined;

/** Registered source names, for validating an admin request's `:source`. */
export const isRegisteredSource = (source: string): boolean => Object.hasOwn(adapters, source);

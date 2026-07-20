/**
 * Sources the CLI knows how to work with (connect flows, routing defaults).
 * The worker-side truth is its adapter registry; keep this list in sync when
 * adding a source package.
 */
export const SUPPORTED_SOURCES = ["github", "sentry"];

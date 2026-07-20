/**
 * Hono's onError handler.
 * Converts unexpected exceptions (e.g. InboxDO storage failures) into a 500.
 * See conventions.md §1.3.
 */
import type { Context, Env, ErrorHandler } from "hono";

/**
 * Creates an error handler that converts unexpected exceptions into a 500.
 * Made generic so it can be used with any Env.
 */
export const createErrorHandler =
  <E extends Env>(): ErrorHandler<E> =>
  (err: unknown, c: Context<E>): Response => {
    // Expected failures (not_found, lease_conflict, etc.) are already handled at the handler layer,
    // so only storage exceptions or bugs reach this point.
    console.error(
      JSON.stringify({
        event: "internal_error",
        message: err instanceof Error ? err.message : String(err),
      }),
    );

    return c.json({ code: "internal", message: "internal server error" }, 500);
  };

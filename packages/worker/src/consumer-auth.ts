/**
 * Consumer credential auth middleware.
 * Verifies the `Authorization: Bearer <credential>` header.
 *
 * Phase 0: single-scope credential. Per-inbox permission scoping comes in Phase 1.
 */
import type { MiddlewareHandler } from "hono";
import { extractBearerToken, timingSafeEqual } from "./auth.js";

type Bindings = {
  INBOX: DurableObjectNamespace;
  CONSUMER_CREDENTIAL: string;
};

/**
 * Returns a middleware that verifies the Bearer token.
 * Calls next() if the credential matches CONSUMER_CREDENTIAL in the env.
 * Returns 401 if it does not match or is not configured.
 */
export const consumerAuthMiddleware =
  (): MiddlewareHandler<{ Bindings: Bindings }> => async (c, next) => {
    const token = extractBearerToken(c.req.header("Authorization"));

    if (token === null) {
      return c.json({ code: "unauthorized", message: "Authorization header required" }, 401);
    }

    const expected = c.env.CONSUMER_CREDENTIAL;

    if (!expected || !(await timingSafeEqual(token, expected))) {
      return c.json({ code: "unauthorized", message: "Invalid credential" }, 401);
    }

    await next();
  };

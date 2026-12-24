/**
 * The Worker's HTTP application: ingress, admin, connect and the consumer API. The entry
 * module (index.ts) serves it as the `fetch` handler.
 */
import { Hono } from "hono";
import { createIngressRouter } from "./ingress.js";
import { createConsumerApiRouter } from "./consumer-api.js";
import { consumerAuthMiddleware } from "./consumer-auth.js";
import { createErrorHandler } from "./error-handler.js";
import { createAdminRouter } from "./admin.js";
import { createConnectRouter } from "./connect.js";
import type { WorkerEnv } from "./ingress.js";

export type FullEnv = WorkerEnv & {
  CONSUMER_CREDENTIAL: string;
  ADMIN_TOKEN: string;
  ENCRYPTION_KEY: string;
  // Plain text binding injected per deploy (propagation check). Not a secret,
  // so it is excluded from the fail-closed guard.
  DEPLOY_ID?: string;
  // The routing configuration the default inbox's Durable Object initializes the inbox
  // definitions from, once (architecture.md §3.1). Optional: without it the definitions
  // start from the implicit default.
  ROUTING_CONFIG?: string;
  // Canonical origin of this Worker, injected per deploy. The connect flow builds
  // the App manifest from it rather than from the inbound Host header
  // (security.md §5.3). Optional: a from-source deploy without it falls back.
  WORKER_ORIGIN?: string;
};

/**
 * Minimum length for `ENCRYPTION_KEY` (security.md §6).
 *
 * `pulse setup` generates 32 bytes of CSPRNG output as 64 hex characters, and the
 * AES key is `SHA-256(ENCRYPTION_KEY)` — sound for a high-entropy input, useless
 * for a passphrase. The guard only checked presence, so a hand-rolled deployment
 * could set `ENCRYPTION_KEY=hunter2` and get a brute-forceable key with no warning.
 */
const MIN_ENCRYPTION_KEY_LENGTH = 32;

export const app = new Hono<{ Bindings: FullEnv }>();

app.onError(createErrorHandler<{ Bindings: FullEnv }>());

// fail-closed guard: reject all requests with 503 if any required secret is missing.
// Protects against deployments built from source that lack secrets.
// See docs/specs/security.md §5, docs/specs/architecture.md §6.1.
app.use("*", async (c, next) => {
  const env = c.env;
  if (!env.ADMIN_TOKEN || !env.CONSUMER_CREDENTIAL || !env.ENCRYPTION_KEY) {
    return c.json({ code: "internal", message: "required secrets are not configured" }, 503);
  }
  if (env.ENCRYPTION_KEY.length < MIN_ENCRYPTION_KEY_LENGTH) {
    return c.json({ code: "internal", message: "required secrets are not configured" }, 503);
  }
  await next();
});

// ingress: receives webhooks (no auth; protected by signature verification)
// Defined after the fail-closed guard, so webhooks pass through only after the secret check
app.route("/", createIngressRouter());

// admin API: control-plane provisioning (Authorization: Bearer <ADMIN_TOKEN>).
// Mounted before the consumer auth middleware so it uses its own token check.
app.route("/admin", createAdminRouter());

// connect: GitHub App Manifest flow (protected by a short-lived browser session).
app.route("/connect", createConnectRouter());

// consumer API: apply the auth middleware, then mount the router
app.use("*", consumerAuthMiddleware());
app.route("/", createConsumerApiRouter());

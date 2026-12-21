/**
 * Admin API router (`/admin/*`).
 *
 * Control-plane operations (provisioning) authenticated with the long-lived
 * admin token via `Authorization: Bearer <ADMIN_TOKEN>`. The token is never
 * accepted from the query string. See docs/specs/security.md §5.
 *
 * Endpoints:
 *   POST /admin/sessions                 — issue a short-lived browser session
 *   GET  /admin/status                   — deploy propagation check (DEPLOY_ID)
 *   GET  /admin/sources/:source/status   — one source's provisioning health
 *   PUT  /admin/sources/:source/secret   — store a source's webhook secret
 *   POST /admin/inboxes/:inbox/schedules/:name/trigger — fire a schedule now
 */
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import {
  AdminSessionRequestSchema,
  ScheduleTriggerResponseSchema,
  toScheduleTimestamp,
} from "@pulse/shared";
import type { GithubOwnerType } from "@pulse/shared";
import type { InboxDO } from "./inbox-do.js";
import { encrypt, decrypt } from "./crypto.js";
import { isRegisteredSource } from "./registry.js";
import { extractBearerToken, timingSafeEqual } from "./auth.js";
import { scheduleFor } from "./routing.js";
import { buildScheduleEnvelope } from "./schedule.js";

// Upper bound for a source webhook secret (api.md §4).
export const MAX_SOURCE_SECRET_LENGTH = 4096;

// Short-lived browser session TTL (security.md §5).
export const SESSION_TTL_MS = 10 * 60 * 1000;

type AdminEnv = {
  INBOX: DurableObjectNamespace<InboxDO>;
  ADMIN_TOKEN: string;
  ENCRYPTION_KEY: string;
  // Injected at deploy time as a plain text binding (not a secret). Optional so
  // a from-source deployment without it still responds (returns null).
  DEPLOY_ID?: string;
  // Deployed routing config (architecture.md §3.1); declares the schedules a manual
  // trigger may fire.
  ROUTING_CONFIG?: string;
};

type AdminRouterOptions = {
  // Injectable clock for deterministic session-expiry tests.
  now?: () => number;
};

// Control DO stub (setup RPC surface).
type ControlStub = DurableObjectStub<InboxDO> & {
  getGithubAppStatus: () => Promise<{ app_created: boolean; created_at: number | null }>;
  saveWebhookSecret: (source: string, encryptedSecret: string) => Promise<void>;
  createAdminSession: (
    value: string,
    expiresAt: number,
    expectedOwner: string,
    ownerType: GithubOwnerType,
  ) => Promise<void>;
  getEncryptedWebhookSecret: (source: string) => Promise<string | null>;
};

const controlStub = (env: AdminEnv): ControlStub =>
  env.INBOX.get(env.INBOX.idFromName("default")) as ControlStub;

// 256-bit random session nonce as hex.
const generateSession = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/**
 * Bearer auth against ADMIN_TOKEN. Missing header, non-Bearer form, or mismatch
 * all return 401. The token is only read from the Authorization header.
 */
const adminAuthMiddleware = (): MiddlewareHandler<{ Bindings: AdminEnv }> => async (c, next) => {
  const token = extractBearerToken(c.req.header("Authorization"));
  if (token === null) {
    return c.json({ code: "unauthorized", message: "Authorization header required" }, 401);
  }
  const expected = c.env.ADMIN_TOKEN;
  if (!expected || !(await timingSafeEqual(token, expected))) {
    return c.json({ code: "unauthorized", message: "Invalid admin token" }, 401);
  }
  await next();
};

/**
 * Nothing on the control plane should be retained by a cache — `POST /sessions`
 * returns a session nonce (security.md §5.2). Registered before the auth check so
 * the 401 responses are covered too.
 */
const noStoreMiddleware = (): MiddlewareHandler<{ Bindings: AdminEnv }> => async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
};

/**
 * Creates the admin API router. Mounted at `/admin` by index.ts.
 */
export const createAdminRouter = (
  options: AdminRouterOptions = {},
): Hono<{ Bindings: AdminEnv }> => {
  const now = options.now ?? (() => Date.now());
  const router = new Hono<{ Bindings: AdminEnv }>();

  router.use("*", noStoreMiddleware());
  router.use("*", adminAuthMiddleware());

  // POST /admin/sessions — issue a short-lived, single-use browser session.
  // The session is bound to the GitHub login the App must belong to, which is
  // what ties the browser callback to this operator (security.md §5.1).
  router.post("/sessions", async (c) => {
    // try-ok: the body is external input; an unparseable body is a 400, not a 500
    const raw: unknown = await c.req.json().catch(() => undefined);
    const parsed = AdminSessionRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        {
          code: "invalid_request",
          message:
            "expected_owner is required and must be a GitHub login; " +
            "owner_type, if given, must be 'user' or 'organization'",
        },
        400,
      );
    }

    const value = generateSession();
    const expiresAt = now() + SESSION_TTL_MS;
    await controlStub(c.env).createAdminSession(
      value,
      expiresAt,
      parsed.data.expected_owner,
      parsed.data.owner_type,
    );
    return c.json({ session: value, expires_at: new Date(expiresAt).toISOString() });
  });

  // GET /admin/status — deploy propagation check.
  router.get("/status", (c) => {
    return c.json({ deploy_id: c.env.DEPLOY_ID ?? null });
  });

  // GET /admin/sources/:source/status — one source's provisioning health.
  //
  // `secret_decryptable` exists because a mismatched ENCRYPTION_KEY is otherwise
  // invisible: `app_created` and `created_at` come from Durable Object storage,
  // which a key change does not touch, so the instance reports itself provisioned
  // while ingress throws on the decrypt for every delivery (security.md §6.1).
  //
  // It is answered by attempting the decrypt rather than by comparing a stored key
  // fingerprint. That needs no stored state, so it works on an instance provisioned
  // before this endpoint existed — which is exactly the instance most likely to be
  // in this state — and it measures the thing that matters instead of a proxy.
  router.get("/sources/:source/status", async (c) => {
    const source = c.req.param("source");
    if (!isRegisteredSource(source)) {
      return c.json({ code: "not_found", message: "unknown source" }, 404);
    }

    const stub = controlStub(c.env);
    const encryptedSecret = await stub.getEncryptedWebhookSecret(source);

    let secretDecryptable = false;
    if (encryptedSecret) {
      try {
        // try-ok: a wrong key makes AES-GCM reject on the auth tag, and that is the
        // answer this endpoint reports — not a 500.
        secretDecryptable = (await decrypt(c.env.ENCRYPTION_KEY, encryptedSecret)).length > 0;
      } catch {
        secretDecryptable = false;
      }
    }

    const body: Record<string, unknown> = {
      secret_configured: encryptedSecret !== null,
      secret_decryptable: secretDecryptable,
    };

    // The App Manifest flow is GitHub-specific, so these two fields are as well.
    if (source === "github") {
      const status = await stub.getGithubAppStatus();
      body["app_created"] = status.app_created;
      body["created_at"] =
        status.created_at !== null ? new Date(status.created_at).toISOString() : null;
    }

    return c.json(body);
  });

  // PUT /admin/sources/:source/secret — idempotently replace a source's webhook secret.
  router.put("/sources/:source/secret", async (c) => {
    const source = c.req.param("source");

    // Without this a typo succeeds with 200 and stores an unreadable
    // `webhook_secret:<typo>`, while the real source keeps returning 503.
    if (!isRegisteredSource(source)) {
      return c.json({ code: "not_found", message: "unknown source" }, 404);
    }

    const body: unknown = await c.req.json().catch(() => ({}));
    const secret = (body as Record<string, unknown>).secret;
    if (typeof secret !== "string" || secret.length === 0) {
      return c.json({ code: "invalid_request", message: "secret is required" }, 400);
    }
    // No source secret is anywhere near this long, and the admin router has no body
    // limit of its own; an explicit 400 beats failing inside the encoder.
    if (secret.length > MAX_SOURCE_SECRET_LENGTH) {
      return c.json({ code: "invalid_request", message: "secret is too long" }, 400);
    }

    const encryptedSecret = await encrypt(c.env.ENCRYPTION_KEY, secret);
    await controlStub(c.env).saveWebhookSecret(source, encryptedSecret);

    return c.json({ ok: true, source });
  });

  // POST /admin/inboxes/:inbox/schedules/:name/trigger — fire a declared schedule now.
  //
  // Only what the deployed routing declares can be fired, so this cannot write to an
  // inbox or under a name the operator has not configured. The random suffix keeps a
  // manual firing from colliding with, and so suppressing, a cron firing (api.md §4).
  router.post("/inboxes/:inbox/schedules/:name/trigger", async (c) => {
    const inbox = c.req.param("inbox");
    const name = c.req.param("name");
    const schedule = scheduleFor(c.env.ROUTING_CONFIG, inbox, name);
    if (schedule === undefined) {
      return c.json({ code: "not_found", message: "unknown inbox or schedule" }, 404);
    }

    const scheduledAt = toScheduleTimestamp(now());
    const envelope = buildScheduleEnvelope({
      name,
      schedule,
      scheduled_at: scheduledAt,
      trigger: "manual",
      source_event_id: `${name}:manual:${crypto.randomUUID()}`,
    });
    const { event_id } = await c.env.INBOX.get(c.env.INBOX.idFromName(inbox)).enqueue(envelope);

    return c.json(
      ScheduleTriggerResponseSchema.parse({
        inbox,
        schedule: name,
        event_id,
        scheduled_at: scheduledAt,
      }),
      201,
    );
  });

  return router;
};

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
 *   GET  /admin/inboxes                  — every inbox definition
 *   GET  /admin/inboxes/:inbox           — one inbox definition
 *   PUT  /admin/inboxes/:inbox           — create or replace one, compare-and-swap
 *   DELETE /admin/inboxes/:inbox         — delete one
 *   POST /admin/inboxes/:inbox/schedules/:name/trigger — fire a schedule now
 */
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import type { ZodError } from "zod";
import {
  AdminSessionRequestSchema,
  AdminStatusResponseSchema,
  DeleteInboxDefinitionResponseSchema,
  InboxDefinitionListResponseSchema,
  InboxDefinitionResponseSchema,
  InboxNameSchema,
  MIN_RETENTION_SECONDS,
  PutInboxDefinitionRequestSchema,
  PutInboxDefinitionResponseSchema,
  SCHEDULE_DATA_MAX_BYTES,
  ScheduleTriggerResponseSchema,
  toScheduleTimestamp,
  findSchedule,
} from "@pulse/shared";
import type { GithubOwnerType, PulseError } from "@pulse/shared";
import type { InboxDO } from "./inbox-do.js";
import { encrypt, decrypt } from "./crypto.js";
import { isRegisteredSource } from "./registry.js";
import { extractBearerToken, timingSafeEqual } from "./auth.js";
import { INVALID_INBOX_NAME_MESSAGE, readCurrentRouting } from "./routing.js";
import { errorResponse } from "./error-status.js";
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

/**
 * Fixed descriptions of what a `PUT /admin/inboxes/{inbox}` body may violate, keyed by
 * field path. As in the consumer API, a path reaches the response only by appearing
 * here, so the message never carries input (api.md §1). Schedule names are
 * caller-chosen record keys, so they are replaced with `*` before the lookup, and
 * paths inside `data` stop at `data`.
 */
const DEFINITION_CONSTRAINTS: Record<string, string> = {
  expected_revision: "must be a positive integer, or null for an inbox not declared yet",
  definition: "must be an object with only subscribe, retention_seconds and schedules",
  "definition.subscribe": "must be an array of subscribe rules",
  "definition.subscribe.*": "must be an object with source and event_types",
  "definition.subscribe.*.source": 'must be a non-empty source name other than "schedule"',
  "definition.subscribe.*.event_types": "must be a non-empty array of event type patterns",
  "definition.subscribe.*.event_types.*":
    "must be *, {entity}.* or {entity}.{action} in lowercase letters, digits and underscores",
  "definition.retention_seconds": `must be an integer of at least ${MIN_RETENTION_SECONDS}`,
  "definition.schedules": "must be an object of schedules keyed by name",
  "definition.schedules.*":
    "must be a schedule with only cron, timezone and data, under a name of 1 to 64 " +
    "lowercase letters, digits or underscores",
  "definition.schedules.*.cron": "must be a five-field cron expression that can fire",
  "definition.schedules.*.timezone": 'must be "UTC"',
  "definition.schedules.*.data": `must be JSON of at most ${SCHEDULE_DATA_MAX_BYTES} bytes`,
};

const GENERIC_INVALID_BODY = "the request body does not match the expected shape";

/**
 * An issue path with caller-chosen keys replaced: array indexes and schedule names
 * become `*`, and a path into a schedule's `data` stops at `data`.
 */
const definitionField = (path: readonly PropertyKey[]): string => {
  const inSchedule = path[0] === "definition" && path[1] === "schedules";
  const kept = inSchedule && path[3] === "data" ? path.slice(0, 4) : path;
  return kept
    .map((segment, i) =>
      typeof segment === "number" || (inSchedule && i === 2) ? "*" : String(segment),
    )
    .join(".");
};

/** Turns a ZodError on the PUT body into a message that names fields but never quotes input. */
const invalidDefinitionMessage = (error: ZodError): string => {
  const parts = error.issues.map((issue) => {
    const field = definitionField(issue.path);
    const constraint = DEFINITION_CONSTRAINTS[field];
    return constraint !== undefined ? `${field} ${constraint}` : GENERIC_INVALID_BODY;
  });
  return [...new Set(parts)].join("; ") || GENERIC_INVALID_BODY;
};

const validInboxName = (name: string): boolean => InboxNameSchema.safeParse(name).success;

const invalidInboxName: PulseError<"invalid_request"> = {
  code: "invalid_request",
  message: INVALID_INBOX_NAME_MESSAGE,
};

const undeclaredInbox: PulseError<"not_found"> = {
  code: "not_found",
  message: "the inbox is not declared",
};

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

  // GET /admin/status — deploy propagation check. `inbox_definitions` tells a client
  // that this Worker serves /admin/inboxes; an older one answers those with 401 (api.md §4).
  router.get("/status", (c) => {
    return c.json(
      AdminStatusResponseSchema.parse({
        deploy_id: c.env.DEPLOY_ID ?? null,
        inbox_definitions: true,
      }),
    );
  });

  // GET /admin/inboxes — every inbox definition (architecture.md §3.1).
  router.get("/inboxes", async (c) => {
    const list = await controlStub(c.env).listInboxDefinitions();
    return c.json(InboxDefinitionListResponseSchema.parse(list));
  });

  // GET /admin/inboxes/:inbox — one inbox definition.
  router.get("/inboxes/:inbox", async (c) => {
    const inbox = c.req.param("inbox");
    if (!validInboxName(inbox)) return errorResponse(c, invalidInboxName);
    const entry = await controlStub(c.env).getInboxDefinition(inbox);
    if (entry === null) return errorResponse(c, undeclaredInbox);
    return c.json(InboxDefinitionResponseSchema.parse({ inbox, ...entry }));
  });

  // PUT /admin/inboxes/:inbox — create or replace one definition, compare-and-swap on
  // `expected_revision`. The Durable Object checks the revision before it compares the
  // definitions, and writes nothing for an unchanged one.
  router.put("/inboxes/:inbox", async (c) => {
    const inbox = c.req.param("inbox");
    if (!validInboxName(inbox)) return errorResponse(c, invalidInboxName);
    // try-ok: the body is external input; an unparseable body is a 400, not a 500
    const raw: unknown = await c.req.json().catch(() => undefined);
    const parsed = PutInboxDefinitionRequestSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json(
        { code: "invalid_request", message: invalidDefinitionMessage(parsed.error) },
        400,
      );
    }
    const result = await controlStub(c.env).putInboxDefinition(
      inbox,
      parsed.data.expected_revision,
      parsed.data.definition,
    );
    if (!result.ok) return errorResponse(c, result.error);
    return c.json(PutInboxDefinitionResponseSchema.parse({ inbox, ...result.value }));
  });

  // DELETE /admin/inboxes/:inbox — delete one definition. Its stored events stay, and
  // drain under the default retention (architecture.md §4.6).
  router.delete("/inboxes/:inbox", async (c) => {
    const inbox = c.req.param("inbox");
    if (!validInboxName(inbox)) return errorResponse(c, invalidInboxName);
    const result = await controlStub(c.env).deleteInboxDefinition(inbox);
    if (!result.ok) return errorResponse(c, result.error);
    return c.json(DeleteInboxDefinitionResponseSchema.parse({ inbox, ...result.value }));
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
  // Only what the current inbox definitions declare can be fired, so this cannot write
  // to an inbox or under a name the operator has not configured. The random suffix keeps
  // a manual firing from colliding with, and so suppressing, a cron firing (api.md §4).
  router.post("/inboxes/:inbox/schedules/:name/trigger", async (c) => {
    const inbox = c.req.param("inbox");
    const name = c.req.param("name");
    const schedule = findSchedule(await readCurrentRouting(c.env.INBOX, now()), inbox, name);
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

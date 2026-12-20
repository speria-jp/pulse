/**
 * Hono router for the consumer API.
 * Wiring into index.ts happens elsewhere, so this only exports a Router.
 *
 * Endpoints:
 *   GET  /events               — listAvailable
 *   POST /events/:id/claim     — claim
 *   POST /events/claim-next    — claimNext (must be defined before :id)
 *   POST /events/:id/ack       — ack
 *   POST /events/:id/retry     — retry
 *   GET  /events/peek          — peek (must be defined before :id)
 */
import { Hono } from "hono";
import type { Context } from "hono";
import type { ZodError } from "zod";
import type { InboxDO, DOResult } from "./inbox-do.js";
import {
  ClaimRequestSchema,
  LeasedEventSchema,
  type LeasedEvent,
  ClaimNextRequestSchema,
  RetryRequestSchema,
  ListAvailableRequestSchema,
  PeekRequestSchema,
  InboxNameSchema,
  INBOX_NAME_MAX_LENGTH,
  MAX_BATCH,
  MAX_LEASE_DURATION_SECONDS,
  MAX_RETRY_DELAY_SECONDS,
} from "@pulse/shared";
import { isDeclaredInbox } from "./routing.js";

type Bindings = {
  INBOX: DurableObjectNamespace<InboxDO>;
  CONSUMER_CREDENTIAL: string;
  // The same binding ingress routes with. Absent means "no config deployed", which
  // admits exactly one inbox: `default` (architecture.md §3.1).
  ROUTING_CONFIG?: string;
};

/**
 * ErrorCode → HTTP status mapping. See conventions.md §1.4.
 * Centralized in one place instead of repeating it per handler.
 */
const errorCodeToStatus = (code: string): 400 | 401 | 403 | 404 | 409 | 500 => {
  switch (code) {
    case "not_found":
      return 404;
    case "lease_conflict":
      return 409;
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "invalid_request":
      return 400;
    default:
      return 500;
  }
};

/**
 * Fixed descriptions of every constraint a caller can violate, keyed by the field
 * name in our own schemas.
 *
 * The 400 body used to carry `ZodError.message`, which embeds the rejected input —
 * so any 400 reflected caller-chosen bytes back, and the wording moved with the zod
 * version. An allowlist is what makes that structural rather than a habit: a field
 * name reaches the response only by appearing here, so no future schema (a
 * `z.record`, say, whose issue paths carry caller-supplied keys) can leak input
 * through the message. See api.md §1.
 */
const FIELD_CONSTRAINTS: Record<string, string> = {
  max: `must be an integer between 1 and ${MAX_BATCH}`,
  lease_duration_seconds: `must be an integer between 1 and ${MAX_LEASE_DURATION_SECONDS}`,
  delay_seconds: `must be an integer between 0 and ${MAX_RETRY_DELAY_SECONDS}`,
  status: "must be one of pending, leased, completed, dead_lettered",
};

const GENERIC_INVALID_BODY = "the request body does not match the expected shape";

export const INVALID_INBOX_NAME_MESSAGE =
  `inbox must be at most ${INBOX_NAME_MAX_LENGTH} characters of letters, digits, ` +
  `hyphen, or underscore, and start with a letter or digit`;

export const UNKNOWN_INBOX_MESSAGE =
  "the requested inbox is not in this deployment's routing config";

/** Turns a ZodError into a message that names fields but never quotes input. */
const invalidRequestMessage = (error: ZodError): string => {
  const parts = error.issues.map((issue) => {
    const field = issue.path.join(".");
    const constraint = FIELD_CONSTRAINTS[field];
    return constraint !== undefined ? `${field} ${constraint}` : GENERIC_INVALID_BODY;
  });
  return [...new Set(parts)].join("; ") || GENERIC_INVALID_BODY;
};

/**
 * Helper that converts a DOResult into an HTTP response.
 * ok: true  → returns the value as-is
 * ok: false → returns the HTTP status mapped from code + { code, message }
 */
const doResultToResponse = <T>(
  c: Context<{ Bindings: Bindings }>,
  result: DOResult<T>,
): Response => {
  if (result.ok) {
    // Passing a void result (ack / retry) through as-is would produce an empty body
    // and break the client's JSON parsing, so return { ok: true }
    if (result.value === undefined) {
      return c.json({ ok: true });
    }
    return c.json(result.value as Record<string, unknown>);
  }
  const status = errorCodeToStatus(result.error.code);
  return c.json({ code: result.error.code, message: result.error.message }, status);
};

// Long poll settings for GET /events (listAvailable).
//
// A Durable Object holds no cross-request notification state, so the wait is a
// re-query loop rather than a blocking RPC, and the interval trades delivery latency
// against request cost directly. One second: at the previous 100 ms an idle 30-second
// poll cost 300 Durable Object round trips, and a consumer waiting on a webhook that
// has not arrived yet cannot tell the two apart (architecture.md §4.2).
const LONG_POLL_MAX_WAIT_SECONDS = 30;
const LONG_POLL_INTERVAL_MS = 1000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Gets the DO stub for the inbox.
 * @param inbox - DurableObjectNamespace
 * @param name  - DO name
 */
const getInboxStub = (
  inbox: DurableObjectNamespace<InboxDO>,
  name: string,
): DurableObjectStub<InboxDO> => {
  const id = inbox.idFromName(name);
  return inbox.get(id);
};

// Every consumer operation targets one inbox, selected per request via the
// `inbox` query parameter (architecture.md §4.1). Restrict the name so arbitrary
// strings cannot mint DO instances. InboxNameSchema is shared with the routing
// config, so a name ingress can enqueue to is always one a consumer can read.
const validInboxName = (name: string): boolean => InboxNameSchema.safeParse(name).success;

type InboxResolution =
  | { ok: true; stub: DurableObjectStub<InboxDO> }
  | { ok: false; status: 400 | 404; code: "invalid_request" | "not_found"; message: string };

/**
 * Resolves the target inbox, in two steps that mean different things.
 *
 * A malformed name is a caller error (400). A well-formed name the deployment does
 * not declare is a 404, and that distinction is load-bearing: a Durable Object is
 * addressed by name and addressing one creates it, so before this check a typo
 * answered every poll with an empty list — a missing inbox and a quiet inbox were
 * the same observation (api.md §3).
 *
 * Neither response echoes the name back; the caller sent it (api.md §1).
 */
const resolveInboxStub = (
  c: { req: { query: (name: string) => string | undefined }; env: Bindings },
  defaultName: string,
): InboxResolution => {
  const name = c.req.query("inbox") ?? defaultName;
  if (!validInboxName(name)) {
    return { ok: false, status: 400, code: "invalid_request", message: INVALID_INBOX_NAME_MESSAGE };
  }
  if (!isDeclaredInbox(c.env.ROUTING_CONFIG, name)) {
    return { ok: false, status: 404, code: "not_found", message: UNKNOWN_INBOX_MESSAGE };
  }
  return { ok: true, stub: getInboxStub(c.env.INBOX, name) };
};

/** Every handler answers an unresolvable inbox the same way. */
const inboxErrorResponse = (
  c: Context<{ Bindings: Bindings }>,
  resolution: Extract<InboxResolution, { ok: false }>,
): Response => c.json({ code: resolution.code, message: resolution.message }, resolution.status);

/**
 * Creates and returns the Hono Router for the consumer API.
 * The auth middleware is applied by the caller.
 *
 * @param inboxName - default DO name when the `inbox` query parameter is absent.
 */
export const createConsumerApiRouter = (inboxName = "default"): Hono<{ Bindings: Bindings }> => {
  const router = new Hono<{ Bindings: Bindings }>();

  // GET /events — listAvailable
  // query: max (item count limit), wait_seconds (long poll)
  router.get("/events", async (c) => {
    const rawMax = c.req.query("max");
    const parsed = ListAvailableRequestSchema.safeParse({
      max: rawMax !== undefined ? Number(rawMax) : undefined,
    });
    if (!parsed.success) {
      return c.json({ code: "invalid_request", message: invalidRequestMessage(parsed.error) }, 400);
    }

    // wait_seconds enables long polling: when no event is available, the response
    // is held back until an event arrives or the wait expires (empty response).
    const rawWait = c.req.query("wait_seconds");
    const waitSeconds = rawWait !== undefined ? Number(rawWait) : 0;
    if (
      !Number.isInteger(waitSeconds) ||
      waitSeconds < 0 ||
      waitSeconds > LONG_POLL_MAX_WAIT_SECONDS
    ) {
      return c.json(
        {
          code: "invalid_request",
          message: `wait_seconds must be an integer between 0 and ${LONG_POLL_MAX_WAIT_SECONDS}`,
        },
        400,
      );
    }

    const inbox = resolveInboxStub(c, inboxName);
    if (!inbox.ok) {
      return inboxErrorResponse(c, inbox);
    }
    const stub = inbox.stub;
    const deadline = Date.now() + waitSeconds * 1000;
    let events = await stub.listAvailable({ max: parsed.data.max });
    while (events.length === 0 && Date.now() < deadline) {
      await sleep(Math.min(LONG_POLL_INTERVAL_MS, deadline - Date.now()));
      events = await stub.listAvailable({ max: parsed.data.max });
    }
    return c.json(events);
  });

  // GET /events/peek — peek
  // query: max, status
  // NOTE: must be defined before /events/:id to avoid a route conflict
  router.get("/events/peek", async (c) => {
    const rawMax = c.req.query("max");
    const rawStatus = c.req.query("status");
    const parsed = PeekRequestSchema.safeParse({
      max: rawMax !== undefined ? Number(rawMax) : undefined,
      status: rawStatus,
    });
    if (!parsed.success) {
      return c.json({ code: "invalid_request", message: invalidRequestMessage(parsed.error) }, 400);
    }

    const inbox = resolveInboxStub(c, inboxName);
    if (!inbox.ok) {
      return inboxErrorResponse(c, inbox);
    }
    const stub = inbox.stub;
    const events = await stub.peek({ max: parsed.data.max, status: parsed.data.status });
    return c.json(events);
  });

  // GET /events/:id — one event's metadata (api.md §3)
  // NOTE: registered after /events/peek so the literal route keeps winning.
  // `pulse event show` used to filter a peek window client-side, which could only
  // find the oldest `max` events and reported everything past that as "not found".
  router.get("/events/:id", async (c) => {
    const eventId = c.req.param("id");

    const inbox = resolveInboxStub(c, inboxName);
    if (!inbox.ok) {
      return inboxErrorResponse(c, inbox);
    }

    const event = await inbox.stub.getEvent(eventId);
    if (event === null) {
      return c.json({ code: "not_found", message: `event ${eventId} not found` }, 404);
    }
    return c.json(event);
  });

  // POST /events/claim-next — claimNext
  // body: ClaimNextRequest
  // NOTE: must be defined before /events/:id/claim to avoid a route conflict
  router.post("/events/claim-next", async (c) => {
    const rawBody: unknown = await c.req.json().catch(() => ({}));
    const parsed = ClaimNextRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ code: "invalid_request", message: invalidRequestMessage(parsed.error) }, 400);
    }

    const inbox = resolveInboxStub(c, inboxName);
    if (!inbox.ok) {
      return inboxErrorResponse(c, inbox);
    }
    const stub = inbox.stub;
    const events = await stub.claimNext({
      max: parsed.data.max,
      lease_duration_seconds: parsed.data.lease_duration_seconds,
    });
    return c.json(LeasedEventSchema.array().parse(events));
  });

  // POST /events/:id/claim — claim
  // body: ClaimRequest
  router.post("/events/:id/claim", async (c) => {
    const eventId = c.req.param("id");
    const rawBody: unknown = await c.req.json().catch(() => ({}));
    const parsed = ClaimRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ code: "invalid_request", message: invalidRequestMessage(parsed.error) }, 400);
    }

    const inbox = resolveInboxStub(c, inboxName);
    if (!inbox.ok) {
      return inboxErrorResponse(c, inbox);
    }
    const stub = inbox.stub;
    const result = (await stub.claim(eventId, {
      lease_duration_seconds: parsed.data.lease_duration_seconds,
    })) as DOResult<LeasedEvent>;
    return result.ok
      ? c.json(LeasedEventSchema.parse(result.value))
      : doResultToResponse(c, result);
  });

  // POST /events/:id/ack — ack
  // header: X-Lease-Id
  router.post("/events/:id/ack", async (c) => {
    const eventId = c.req.param("id");
    const leaseId = c.req.header("X-Lease-Id");
    if (!leaseId) {
      return c.json({ code: "invalid_request", message: "X-Lease-Id header required" }, 400);
    }

    const inbox = resolveInboxStub(c, inboxName);
    if (!inbox.ok) {
      return inboxErrorResponse(c, inbox);
    }
    const stub = inbox.stub;
    const result = await stub.ack(eventId, leaseId);
    return doResultToResponse(c, result);
  });

  // POST /events/:id/retry — retry
  // header: X-Lease-Id
  // body: RetryRequest
  router.post("/events/:id/retry", async (c) => {
    const eventId = c.req.param("id");
    const leaseId = c.req.header("X-Lease-Id");
    if (!leaseId) {
      return c.json({ code: "invalid_request", message: "X-Lease-Id header required" }, 400);
    }

    const rawBody: unknown = await c.req.json().catch(() => ({}));
    const parsed = RetryRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ code: "invalid_request", message: invalidRequestMessage(parsed.error) }, 400);
    }

    const inbox = resolveInboxStub(c, inboxName);
    if (!inbox.ok) {
      return inboxErrorResponse(c, inbox);
    }
    const stub = inbox.stub;
    const result = await stub.retry(eventId, leaseId, parsed.data.delay_seconds);
    return doResultToResponse(c, result);
  });

  return router;
};

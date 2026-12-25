/**
 * Tests for the consumer API (hono routing + auth).
 * Covers all items in testcases/consumer-api.md.
 *
 * Tested via hono's app.request(). The DO stub uses the test InboxDO directly.
 *
 * Data isolation between tests: each describe block uses a unique inbox name.
 * consumer-api's createConsumerApiRouter() can override the DO name via the inboxName argument.
 *
 * Inboxes are declared in this test file's default inbox's Durable Object, the real
 * registry the router reads (architecture.md §3.1).
 */
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { InboxDO, DOResult, LeasedEvent } from "./inbox-do.js";
import type { RoutingSnapshot } from "./inbox-definitions.js";
import { LeasedEventSchema, type Envelope } from "@pulse/shared";
import { createConsumerApiRouter } from "./consumer-api.js";
import { consumerAuthMiddleware } from "./consumer-auth.js";
import { createErrorHandler } from "./error-handler.js";
import { ROUTING_CACHE_TTL_MS, resetRoutingCache } from "./routing.js";

// ---
// Test app construction helpers
// ---

type Bindings = {
  INBOX: DurableObjectNamespace<InboxDO>;
  CONSUMER_CREDENTIAL: string;
};

const TEST_CREDENTIAL = "test-credential-secret";

const controlStub = (): DurableObjectStub<InboxDO> =>
  env.INBOX.get(env.INBOX.idFromName("default"));

const declared = new Set<string>();

/**
 * Declares inboxes in the default inbox's Durable Object, once each. `default` is
 * already declared there (initialized from the Worker's binding), so its put is a
 * conflict that changes nothing.
 */
const declareInboxes = async (names: string[]): Promise<void> => {
  for (const name of names) {
    if (declared.has(name)) continue;
    await controlStub().putInboxDefinition(name, null, { subscribe: [] });
    declared.add(name);
  }
};

/** A hono app plus the bindings it should run with, so tests never pair them wrongly. */
type TestApp = Hono<{ Bindings: Bindings }> & { bindings: Bindings; inboxes: string[] };

/**
 * Creates a hono app for testing.
 * Combines the auth middleware and the consumer-api router.
 * Specifying inboxName isolates data between tests.
 *
 * The consumer API answers 404 for any name the inbox definitions do not declare
 * (api.md §3), so the app's inboxes are declared before its first request.
 * `extraInboxes` covers the ones a test addresses through `?inbox=` rather than as the
 * router default.
 */
const buildApp = (
  inboxName: string,
  extraInboxes: string[] = [],
  options: Parameters<typeof createConsumerApiRouter>[1] = {},
): TestApp => {
  const app = new Hono<{ Bindings: Bindings }>() as TestApp;
  app.onError(createErrorHandler<{ Bindings: Bindings }>());
  app.use("*", consumerAuthMiddleware());
  app.route("/", createConsumerApiRouter(inboxName, options));
  app.bindings = { INBOX: env.INBOX, CONSUMER_CREDENTIAL: TEST_CREDENTIAL };
  app.inboxes = [inboxName, ...extraInboxes];
  return app;
};

/**
 * Sends a request with the auth header, after declaring the app's inboxes.
 */
const authedFetch = async (
  app: TestApp,
  method: string,
  path: string,
  options?: { body?: unknown; headers?: Record<string, string> },
) => {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${TEST_CREDENTIAL}`,
    ...options?.headers,
  };
  if (options?.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  await declareInboxes(app.inboxes);
  return app.request(
    path,
    {
      method,
      headers,
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    },
    app.bindings,
  );
};

// Narrowing helper for the DOResult type from the DO RPC proxy
const asClaim = (r: DOResult<LeasedEvent> & Disposable): DOResult<LeasedEvent> =>
  r as DOResult<LeasedEvent>;

// The "current time" used in tests.
// When using the stub directly, now is explicit, but the API side uses Date.now(),
// so enqueue must also be based on the current time or expired lease recovery misbehaves.
const NOW = Date.now();

const makeEnvelope = (overrides?: Partial<Envelope>): Envelope => ({
  id: "evt_test",
  source: "github",
  source_event_id: "delivery-001",
  event_type: "pull_request.opened",
  received_at: new Date(NOW).toISOString(),
  subject: {
    type: "pull_request",
    repository: "speria-jp/example",
    repository_id: 123456,
    number: 42,
    url: "https://github.com/speria-jp/example/pull/42",
  },
  payload: { action: "opened", pull_request: { title: "feat: test" } },
  ...overrides,
});

/**
 * Gets the DO stub for the given inboxName.
 */
const getStubByName = (inboxName: string): DurableObjectStub<InboxDO> => {
  const id = env.INBOX.idFromName(inboxName);
  return env.INBOX.get(id);
};

// ---
// Auth tests
// ---

describe("auth", () => {
  const app = buildApp("auth-test");

  it("accepts a request with a valid credential", async () => {
    const res = await authedFetch(app, "GET", "/events");
    expect(res.status).toBe(200);
  });

  it("returns 401 for a request without an Authorization header", async () => {
    const res = await app.request("/events", { method: "GET" }, app.bindings);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("unauthorized");
    expect(typeof body.message).toBe("string");
  });

  it("returns 401 for a request with an invalid credential", async () => {
    const res = await app.request(
      "/events",
      {
        method: "GET",
        headers: { Authorization: "Bearer wrong-credential" },
      },
      app.bindings,
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("unauthorized");
  });

  it("returns 401 for an Authorization header that is not the Bearer scheme", async () => {
    const res = await app.request(
      "/events",
      {
        method: "GET",
        headers: { Authorization: `Basic ${TEST_CREDENTIAL}` },
      },
      app.bindings,
    );
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("unauthorized");
  });
});

// ---
// listAvailable（GET /events）
// ---

describe("listAvailable (GET /events)", () => {
  const INBOX_NAME = "la-test";
  const app = buildApp(INBOX_NAME);
  const stub = getStubByName(INBOX_NAME);

  it("returns pending events immediately when present", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "la-001" }), NOW);

    const res = await authedFetch(app, "GET", "/events");
    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown[];
    expect(body.length).toBeGreaterThan(0);
  });

  it("returns an empty array when there are no pending events", async () => {
    const emptyApp = buildApp("la-empty");
    const res = await authedFetch(emptyApp, "GET", "/events");
    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown[];
    expect(body).toHaveLength(0);
  });

  it("limits the number of items with the max query parameter", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "la-max-1" }), NOW);
    await stub.enqueue(makeEnvelope({ source_event_id: "la-max-2" }), NOW + 1);
    await stub.enqueue(makeEnvelope({ source_event_id: "la-max-3" }), NOW + 2);

    const res = await authedFetch(app, "GET", "/events?max=2");
    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown[];
    expect(body.length).toBeLessThanOrEqual(2);
  });

  it("does not include payload in the returned data", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "la-nopayload" }), NOW);

    const res = await authedFetch(app, "GET", "/events");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>[];
    if (body.length > 0) {
      expect(body[0]).not.toHaveProperty("payload");
    }
  });
});

// ---
// listAvailable long poll（GET /events?wait_seconds=）
// ---

describe("listAvailable long poll (GET /events?wait_seconds=)", () => {
  it("waits until the timeout and returns an empty response when nothing is pending", async () => {
    const app = buildApp("lp-empty");
    const start = Date.now();
    const res = await authedFetch(app, "GET", "/events?wait_seconds=1");
    const elapsed = Date.now() - start;

    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown[];
    expect(body).toHaveLength(0);
    // The response is held back until the wait expires
    expect(elapsed).toBeGreaterThanOrEqual(900);
  });

  it("returns before the timeout when an event is enqueued during the wait", async () => {
    const INBOX_NAME = "lp-enqueue";
    const app = buildApp(INBOX_NAME);
    const stub = getStubByName(INBOX_NAME);

    const start = Date.now();
    const resPromise = authedFetch(app, "GET", "/events?wait_seconds=10");

    // Enqueue while the long poll is waiting
    await new Promise((resolve) => setTimeout(resolve, 200));
    await stub.enqueue(makeEnvelope({ source_event_id: "lp-during-wait" }), Date.now());

    const res = await resPromise;
    const elapsed = Date.now() - start;

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>[];
    expect(body).toHaveLength(1);
    expect(body[0]!.source_event_id).toBe("lp-during-wait");
    // Returned well before the 10s wait would have expired
    expect(elapsed).toBeLessThan(5000);
  });
});

// ---
// claim（POST /events/:id/claim）
// ---

describe("claim (POST /events/:id/claim)", () => {
  const INBOX_NAME = "claim-test";
  const app = buildApp(INBOX_NAME);
  const stub = getStubByName(INBOX_NAME);

  it("returns the envelope and lease info on a successful claim", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "claim-ok-001" }), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const eventId = available.find((e) => e.source_event_id === "claim-ok-001")?.id;
    expect(eventId).toBeDefined();

    const res = await authedFetch(app, "POST", `/events/${eventId}/claim`, { body: {} });
    expect(res.status).toBe(200);
    const body = LeasedEventSchema.parse(await res.json());
    expect(body.lease_id).toBeDefined();
    expect(body.lease_expires_at).toBeDefined();
    expect(body.status).toBe("leased");
    expect(body.payload).toBeDefined();
  });

  it("returns 409 when claiming an already leased event", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "claim-conflict-001" }), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const eventId = available.find((e) => e.source_event_id === "claim-conflict-001")?.id;
    expect(eventId).toBeDefined();

    // Claim directly via the stub first to put it in the leased state
    await stub.claim(eventId!, { now: NOW + 1 });

    const res = await authedFetch(app, "POST", `/events/${eventId}/claim`, { body: {} });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("lease_conflict");
  });

  it("returns 409 when claiming during retry backoff", async () => {
    const now = Date.now();
    const { event_id: id } = await stub.enqueue(
      makeEnvelope({ source_event_id: "claim-backoff" }),
      now,
    );
    const first = asClaim(await stub.claim(id, { now }));
    if (!first.ok) throw new Error("initial claim failed");
    expect((await stub.retry(id, first.value.lease_id, 60, now)).ok).toBe(true);
    const res = await authedFetch(app, "POST", `/events/${id}/claim`, { body: {} });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "lease_conflict" });
  });

  it("returns 404 when claiming a nonexistent event ID", async () => {
    const res = await authedFetch(app, "POST", "/events/evt_nonexistent/claim", { body: {} });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("not_found");
  });

  it("accepts lease_duration_seconds", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "claim-duration-001" }), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const eventId = available.find((e) => e.source_event_id === "claim-duration-001")?.id;
    expect(eventId).toBeDefined();

    const res = await authedFetch(app, "POST", `/events/${eventId}/claim`, {
      body: { lease_duration_seconds: 120 },
    });
    expect(res.status).toBe(200);
  });
});

// ---
// claimNext（POST /events/claim-next）
// ---

describe("claimNext (POST /events/claim-next)", () => {
  const INBOX_NAME = "claim-next-test";
  const app = buildApp(INBOX_NAME);
  const stub = getStubByName(INBOX_NAME);

  it("leases and returns up to N events in oldest-first order", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "cn-001" }), NOW);
    await stub.enqueue(makeEnvelope({ source_event_id: "cn-002" }), NOW + 1);
    await stub.enqueue(makeEnvelope({ source_event_id: "cn-003" }), NOW + 2);

    const res = await authedFetch(app, "POST", "/events/claim-next", { body: { max: 2 } });
    expect(res.status).toBe(200);
    const body = LeasedEventSchema.array().parse(await res.json());
    expect(body).toHaveLength(2);
    for (const ev of body) {
      expect(ev.lease_id).toBeDefined();
      expect(ev.status).toBe("leased");
    }
  });

  it("returns an empty array when there are no pending events", async () => {
    const emptyApp = buildApp("cn-empty");
    const res = await authedFetch(emptyApp, "POST", "/events/claim-next", { body: {} });
    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown[];
    expect(body).toHaveLength(0);
  });
});

// ---
// ack（POST /events/:id/ack）
// ---

describe("ack (POST /events/:id/ack)", () => {
  const INBOX_NAME = "ack-test";
  const app = buildApp(INBOX_NAME);
  const stub = getStubByName(INBOX_NAME);

  it("returns 200 on a successful ack", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "ack-ok-001" }), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const eventId = available.find((e) => e.source_event_id === "ack-ok-001")?.id;
    expect(eventId).toBeDefined();
    const claimResult = asClaim(await stub.claim(eventId!, { now: NOW + 1 }));
    expect(claimResult.ok).toBe(true);
    if (!claimResult.ok) return;

    const res = await authedFetch(app, "POST", `/events/${eventId}/ack`, {
      headers: { "X-Lease-Id": claimResult.value.lease_id },
    });
    expect(res.status).toBe(200);
    // An empty body would break the client's JSON parsing, so { ok: true } is returned
    const body = (await res.json()) as { ok: boolean };
    expect(body).toEqual({ ok: true });
  });

  it("returns 409 for an ack with a mismatched lease_id", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "ack-conflict-001" }), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const eventId = available.find((e) => e.source_event_id === "ack-conflict-001")?.id;
    expect(eventId).toBeDefined();
    await stub.claim(eventId!, { now: NOW + 1 });

    const res = await authedFetch(app, "POST", `/events/${eventId}/ack`, {
      headers: { "X-Lease-Id": "lease_wrong_id" },
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("lease_conflict");
  });

  it("returns 404 for an ack on a nonexistent event ID", async () => {
    const res = await authedFetch(app, "POST", "/events/evt_nonexistent/ack", {
      headers: { "X-Lease-Id": "lease_whatever" },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("not_found");
  });

  it("returns 400 when the X-Lease-Id header is missing", async () => {
    const res = await authedFetch(app, "POST", "/events/evt_test/ack");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("invalid_request");
  });
});

// ---
// retry（POST /events/:id/retry）
// ---

describe("retry (POST /events/:id/retry)", () => {
  const INBOX_NAME = "retry-test";
  const app = buildApp(INBOX_NAME);
  const stub = getStubByName(INBOX_NAME);

  it("returns 200 on a successful retry", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "retry-ok-001" }), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const eventId = available.find((e) => e.source_event_id === "retry-ok-001")?.id;
    expect(eventId).toBeDefined();
    const claimResult = asClaim(await stub.claim(eventId!, { now: NOW + 1 }));
    expect(claimResult.ok).toBe(true);
    if (!claimResult.ok) return;

    const res = await authedFetch(app, "POST", `/events/${eventId}/retry`, {
      headers: { "X-Lease-Id": claimResult.value.lease_id },
      body: { delay_seconds: 30 },
    });
    expect(res.status).toBe(200);
    // An empty body would break the client's JSON parsing, so { ok: true } is returned
    const body = (await res.json()) as { ok: boolean };
    expect(body).toEqual({ ok: true });
  });

  it("returns 409 for a retry with a mismatched lease_id", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "retry-conflict-001" }), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const eventId = available.find((e) => e.source_event_id === "retry-conflict-001")?.id;
    expect(eventId).toBeDefined();
    await stub.claim(eventId!, { now: NOW + 1 });

    const res = await authedFetch(app, "POST", `/events/${eventId}/retry`, {
      headers: { "X-Lease-Id": "lease_wrong_id" },
      body: {},
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("lease_conflict");
  });

  it("returns 404 for a retry on a nonexistent event ID", async () => {
    const res = await authedFetch(app, "POST", "/events/evt_nonexistent/retry", {
      headers: { "X-Lease-Id": "lease_whatever" },
      body: {},
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("not_found");
  });

  it("returns 400 when the X-Lease-Id header is missing", async () => {
    const res = await authedFetch(app, "POST", "/events/evt_test/retry", { body: {} });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("invalid_request");
  });
});

// ---
// peek（GET /events/peek）
// ---

describe("peek (GET /events/peek)", () => {
  const INBOX_NAME = "peek-test";
  const app = buildApp(INBOX_NAME);
  const stub = getStubByName(INBOX_NAME);

  it("returns a summary without payload and does not change state", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "peek-001" }), NOW);

    const res = await authedFetch(app, "GET", "/events/peek");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>[];
    expect(body.length).toBeGreaterThan(0);
    // Must not include payload
    const peekEntry = body.find(
      (e) => (e as Record<string, string>).source_event_id === "peek-001",
    );
    if (peekEntry) {
      expect(peekEntry).not.toHaveProperty("payload");
    }

    // Verify that the state has not changed
    const available = await stub.listAvailable({ now: NOW + 1 });
    const found = available.find((e) => e.source_event_id === "peek-001");
    expect(found).toBeDefined();
    expect(found?.status).toBe("pending");
  });

  it("can filter with the status query parameter", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "peek-status-001" }), NOW);

    const res = await authedFetch(app, "GET", "/events/peek?status=pending");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>[];
    for (const ev of body) {
      expect(ev.status).toBe("pending");
    }
  });

  it("limits the number of items with the max query parameter", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "peek-max-001" }), NOW);
    await stub.enqueue(makeEnvelope({ source_event_id: "peek-max-002" }), NOW + 1);

    const res = await authedFetch(app, "GET", "/events/peek?max=1");
    expect(res.status).toBe(200);
    const body = (await res.json()) as unknown[];
    expect(body.length).toBeLessThanOrEqual(1);
  });
});

// ---
// get one event (GET /events/:id)
// ---

describe("get one event (GET /events/:id)", () => {
  const INBOX_NAME = "get-one-test";
  const app = buildApp(INBOX_NAME);
  const stub = getStubByName(INBOX_NAME);

  it("returns the event's metadata without the payload and leaves its state alone", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "get-one-001" }), NOW);
    const id = (await stub.peek({})).find((e) => e.source_event_id === "get-one-001")!.id;

    const res = await authedFetch(app, "GET", `/events/${id}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.id).toBe(id);
    expect(body.source_event_id).toBe("get-one-001");
    expect(body).not.toHaveProperty("payload");
    expect(body.status).toBe("pending");
  });

  it("returns 404 for an unknown event ID", async () => {
    const res = await authedFetch(app, "GET", "/events/evt_does_not_exist");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("not_found");
  });

  it("does not shadow GET /events/peek", async () => {
    const res = await authedFetch(app, "GET", "/events/peek");
    expect(res.status).toBe(200);
    expect(Array.isArray(await res.json())).toBe(true);
  });

  // Why this endpoint exists: `event show` filtered a peek window client-side, so it
  // could only ever find the oldest N events — and the ones an operator inspects are
  // the newest.
  it("finds an event outside the oldest peek window", async () => {
    const INBOX = "get-one-depth";
    const deepApp = buildApp(INBOX);
    const deepStub = getStubByName(INBOX);
    for (let i = 0; i < 8; i++) {
      await deepStub.enqueue(makeEnvelope({ source_event_id: `deep-${i}` }), NOW + i);
    }

    const oldestThree = await deepStub.peek({ max: 3 });
    const newest = (await deepStub.peek({})).at(-1)!;
    expect(oldestThree.some((e) => e.id === newest.id)).toBe(false);

    const res = await authedFetch(deepApp, "GET", `/events/${newest.id}`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as Record<string, unknown>).source_event_id).toBe("deep-7");
  });
});

// ---
// Error format
// ---

describe("error format", () => {
  const INBOX_NAME = "err-format-test";
  const app = buildApp(INBOX_NAME);
  const stub = getStubByName(INBOX_NAME);

  it("returns error responses as machine-readable JSON (code / message)", async () => {
    const res = await app.request("/events", { method: "GET" }, app.bindings);
    expect(res.status).toBe(401);
    const body = (await res.json()) as Record<string, unknown>;
    expect(typeof body.code).toBe("string");
    expect(typeof body.message).toBe("string");
    const keys = Object.keys(body);
    expect(keys).toContain("code");
    expect(keys).toContain("message");
  });

  it("returns 404 errors in { code, message } format", async () => {
    const res = await authedFetch(app, "POST", "/events/evt_nonexistent/claim", { body: {} });
    expect(res.status).toBe(404);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("not_found");
    expect(typeof body.message).toBe("string");
  });

  it("returns 409 errors in { code, message } format", async () => {
    await stub.enqueue(makeEnvelope({ source_event_id: "err-409-001" }), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const eventId = available.find((e) => e.source_event_id === "err-409-001")?.id;
    if (!eventId) return;
    await stub.claim(eventId, { now: NOW + 1 });

    const res = await authedFetch(app, "POST", `/events/${eventId}/claim`, { body: {} });
    expect(res.status).toBe(409);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("lease_conflict");
    expect(typeof body.message).toBe("string");
  });

  // The 400 body used to be `ZodError.message`, which embeds the rejected input, so
  // every validation failure reflected caller-chosen bytes (api.md §1).
  it("does not echo the rejected value or the request body in a 400 message", async () => {
    const marker = "cGF5bG9hZC1tYXJrZXI";
    const cases: Array<{ method: "GET" | "POST"; path: string; body?: unknown }> = [
      { method: "GET", path: `/events?inbox=${marker}%20bad` },
      { method: "GET", path: `/events?max=${marker}` },
      { method: "GET", path: `/events/peek?status=${marker}` },
      { method: "POST", path: "/events/claim-next", body: { max: 99999, [marker]: 1 } },
      { method: "POST", path: "/events/evt_x/claim", body: { lease_duration_seconds: marker } },
    ];

    for (const { method, path, body: reqBody } of cases) {
      const res = await authedFetch(app, method, path, reqBody ? { body: reqBody } : undefined);
      expect(res.status, path).toBe(400);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body.code, path).toBe("invalid_request");
      expect(body.message, path).not.toContain(marker);
    }
  });

  it("names the parameter and its bound in a 400 message", async () => {
    const res = await authedFetch(app, "GET", "/events?max=1001");
    expect(res.status).toBe(400);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain("max");
    expect(body.message).toContain("1000");
  });
});

// ---
// inbox selection via the `inbox` query parameter (architecture.md §4.1)
// ---

describe("inbox selection (?inbox=)", () => {
  it("operates on the DO of the inbox given by ?inbox= (isolated between inboxes)", async () => {
    const app = buildApp("qp-default", ["qp-inbox-a", "qp-inbox-b"]);
    const stubA = getStubByName("qp-inbox-a");
    await stubA.enqueue(makeEnvelope({ source_event_id: "qp-a-001" }), NOW);

    // Visible via ?inbox=qp-inbox-a
    const resA = await authedFetch(app, "GET", "/events?inbox=qp-inbox-a");
    expect(resA.status).toBe(200);
    const eventsA = (await resA.json()) as Array<{ source_event_id: string }>;
    expect(eventsA.some((e) => e.source_event_id === "qp-a-001")).toBe(true);

    // Not visible from another inbox
    const resB = await authedFetch(app, "GET", "/events?inbox=qp-inbox-b");
    expect(resB.status).toBe(200);
    expect((await resB.json()) as unknown[]).toHaveLength(0);
  });

  it("targets the default inbox when the inbox parameter is absent", async () => {
    const app = buildApp("qp-fallback");
    const stub = getStubByName("qp-fallback");
    await stub.enqueue(makeEnvelope({ source_event_id: "qp-fallback-001" }), NOW);

    const res = await authedFetch(app, "GET", "/events");
    expect(res.status).toBe(200);
    const events = (await res.json()) as Array<{ source_event_id: string }>;
    expect(events.some((e) => e.source_event_id === "qp-fallback-001")).toBe(true);
  });

  it("returns 400 invalid_request for an invalid inbox name", async () => {
    const app = buildApp("qp-invalid");

    for (const bad of ["../etc", "a b", "-leading", ""]) {
      const res = await authedFetch(app, "GET", `/events?inbox=${encodeURIComponent(bad)}`);
      expect(res.status, `inbox name should be rejected: ${bad}`).toBe(400);
      const body = (await res.json()) as { code: string };
      expect(body.code).toBe("invalid_request");
    }
  });
});

// ---
// The inbox definitions are the registry of inbox names (api.md §3).
//
// A Durable Object is addressed by name and addressing one creates it, so a typo used
// to mint an empty DO and answer 200 [] forever — a name nothing writes to is
// indistinguishable from an inbox that is merely quiet.
// ---

describe("inbox registry (inbox definitions)", () => {
  const app = buildApp("registry-known");

  it("returns 404 not_found for a well-formed name the definitions do not declare", async () => {
    const res = await authedFetch(app, "GET", "/events?inbox=registry-typo");
    expect(res.status).toBe(404);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe("not_found");
  });

  it("accepts a declared inbox that happens to be empty", async () => {
    // The 404 must mean "no such inbox", never "no events yet"
    const res = await authedFetch(app, "GET", "/events?inbox=registry-known");
    expect(res.status).toBe(200);
    expect((await res.json()) as unknown[]).toHaveLength(0);
  });

  it("does not echo the rejected name back", async () => {
    const marker = "cmVnaXN0cnktbWFya2Vy";
    const res = await authedFetch(app, "GET", `/events?inbox=${marker}`);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { message: string };
    expect(body.message).not.toContain(marker);
  });

  it("checks every consumer endpoint, not just the polling ones", async () => {
    const cases: Array<{ method: "GET" | "POST"; path: string; headers?: Record<string, string> }> =
      [
        { method: "GET", path: "/events?inbox=registry-typo" },
        { method: "GET", path: "/events/peek?inbox=registry-typo" },
        { method: "GET", path: "/events/evt_x?inbox=registry-typo" },
        { method: "POST", path: "/events/claim-next?inbox=registry-typo" },
        { method: "POST", path: "/events/evt_x/claim?inbox=registry-typo" },
        {
          method: "POST",
          path: "/events/evt_x/ack?inbox=registry-typo",
          headers: { "X-Lease-Id": "lease_x" },
        },
        {
          method: "POST",
          path: "/events/evt_x/retry?inbox=registry-typo",
          headers: { "X-Lease-Id": "lease_x" },
        },
      ];

    for (const { method, path, headers } of cases) {
      const res = await authedFetch(app, method, path, headers ? { headers } : undefined);
      expect(res.status, path).toBe(404);
      expect(((await res.json()) as { code: string }).code, path).toBe("not_found");
    }
  });
});

// ---
// The isolate's cache of the inbox definitions (architecture.md §3.1): 60 seconds for a
// declared inbox, and a re-check with the Durable Object before every 404.
// ---

/** The real namespace, counting the router's `getRouting` calls to the default DO. */
const countingBindings = (): { bindings: Bindings; calls: Array<number | null> } => {
  const calls: Array<number | null> = [];
  const defaultId = env.INBOX.idFromName("default");
  const namespace = {
    idFromName: (name: string) => env.INBOX.idFromName(name),
    get: (id: DurableObjectId) =>
      id.equals(defaultId)
        ? {
            getRouting: async (knownRevision: number | null) => {
              calls.push(knownRevision);
              return controlStub().getRouting(knownRevision);
            },
          }
        : env.INBOX.get(id),
  } as unknown as DurableObjectNamespace<InboxDO>;
  return { bindings: { INBOX: namespace, CONSUMER_CREDENTIAL: TEST_CREDENTIAL }, calls };
};

describe("inbox registry cache", () => {
  const T0 = 1_000_000;
  let clock = T0;

  const buildCachedApp = (inboxName: string) => {
    const app = buildApp(inboxName, [], { now: () => clock });
    const { bindings, calls } = countingBindings();
    app.bindings = bindings;
    return { app, calls };
  };

  beforeEach(() => {
    resetRoutingCache();
    clock = T0;
  });

  it("accepts an inbox declared after the cache was filled, on the next request", async () => {
    const { app } = buildCachedApp("cache-first");
    expect((await authedFetch(app, "GET", "/events")).status).toBe(200);

    await controlStub().putInboxDefinition("cache-added", null, { subscribe: [] });
    clock += 1;

    expect((await authedFetch(app, "GET", "/events?inbox=cache-added")).status).toBe(200);
  });

  it("answers a declared inbox from the cache for 60 seconds, then asks again", async () => {
    const { app, calls } = buildCachedApp("cache-ttl");

    expect((await authedFetch(app, "GET", "/events")).status).toBe(200);
    clock += ROUTING_CACHE_TTL_MS - 1;
    expect((await authedFetch(app, "GET", "/events")).status).toBe(200);
    expect(calls).toEqual([null]);

    clock += 1;
    expect((await authedFetch(app, "GET", "/events")).status).toBe(200);
    const { revision } = await controlStub().getRouting(null);
    expect(calls).toEqual([null, revision]);
  });

  it("keeps accepting a deleted inbox until the cache expires, then returns 404", async () => {
    const { app } = buildCachedApp("cache-deleted");
    expect((await authedFetch(app, "GET", "/events")).status).toBe(200);

    expect((await controlStub().deleteInboxDefinition("cache-deleted")).ok).toBe(true);
    clock += ROUTING_CACHE_TTL_MS - 1;
    expect((await authedFetch(app, "GET", "/events")).status).toBe(200);

    clock += 1;
    expect((await authedFetch(app, "GET", "/events")).status).toBe(404);
  });
});

// ---
// Definitions that cannot be read (architecture.md §3.1): a loud 500, never a 404 that
// would make `pulse listen` exit on an inbox that may well be declared.
// ---

/** The real namespace, except that the default inbox answers `getRouting` with `getRouting`. */
const bindingsWith = (getRouting: () => Promise<RoutingSnapshot>): Bindings => {
  const defaultId = env.INBOX.idFromName("default");
  const namespace = {
    idFromName: (name: string) => env.INBOX.idFromName(name),
    get: (id: DurableObjectId) => (id.equals(defaultId) ? { getRouting } : env.INBOX.get(id)),
  } as unknown as DurableObjectNamespace<InboxDO>;
  return { INBOX: namespace, CONSUMER_CREDENTIAL: TEST_CREDENTIAL };
};

describe("inbox definitions that cannot be read", () => {
  beforeEach(() => {
    resetRoutingCache();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [
      "a default inbox that throws",
      async (): Promise<RoutingSnapshot> => {
        throw new Error("default inbox unreachable (test)");
      },
    ],
    [
      "a body that does not parse",
      async (): Promise<RoutingSnapshot> => ({ revision: 1_000, config: "{not json" }),
    ],
  ])("returns 500 internal for %s", async (_label, getRouting) => {
    const app = buildApp("unreadable-definitions");
    app.bindings = bindingsWith(getRouting);

    const res = await authedFetch(app, "GET", "/events");

    expect(res.status).toBe(500);
    expect(((await res.json()) as { code: string }).code).toBe("internal");
  });
});

// --- caller-supplied bounds (api.md §3) ---

describe("request parameter bounds", () => {
  const app = buildApp("bounds-test");

  it("rejects max above 1000", async () => {
    // An unbounded LIMIT materializes an entire inbox inside one DO invocation
    for (const path of ["/events?max=1001", "/events/peek?max=2000000000"]) {
      const res = await authedFetch(app, "GET", path);
      expect(res.status, path).toBe(400);
    }
    expect((await authedFetch(app, "GET", "/events?max=1000")).status).toBe(200);
  });

  it("rejects claim-next max above 1000", async () => {
    const res = await authedFetch(app, "POST", "/events/claim-next", { body: { max: 1001 } });
    expect(res.status).toBe(400);
  });

  it("rejects lease_duration_seconds above 3600", async () => {
    // Retention never deletes a leased event, so an unbounded lease would pin the
    // event and its payload indefinitely
    const res = await authedFetch(app, "POST", "/events/claim-next", {
      body: { lease_duration_seconds: 10_000_000_000 },
    });
    expect(res.status).toBe(400);

    const perEvent = await authedFetch(app, "POST", "/events/evt_x/claim", {
      body: { lease_duration_seconds: 3601 },
    });
    expect(perEvent.status).toBe(400);
  });

  it("rejects delay_seconds above 86400", async () => {
    const res = await authedFetch(app, "POST", "/events/evt_x/retry", {
      body: { delay_seconds: 86_401 },
      headers: { "X-Lease-Id": "lease_x" },
    });
    expect(res.status).toBe(400);
  });

  it("rejects an inbox name longer than 64 characters", async () => {
    const res = await authedFetch(app, "GET", `/events?inbox=${"z".repeat(65)}`);
    expect(res.status).toBe(400);
  });
});

// ---
// The RPC surface the consumer router touches (security.md §4)
//
// `InboxDO` carries the control-plane methods (App credential, webhook secrets, admin
// sessions) alongside the event methods, and the consumer chooses which inbox the stub
// addresses. Splitting the class would cost a Durable Object migration and re-running
// `pulse connect` on every existing instance, so what separates the planes here is that
// the router calls seven fixed names. That is worth asserting rather than commenting:
// a single generic dispatch handler would erase it, and nothing about the class layout
// would flag that.
// ---

describe("consumer RPC surface", () => {
  const EVENT_RPC = [
    "listAvailable",
    "peek",
    "getEvent",
    "claimNext",
    "claim",
    "ack",
    "retry",
  ] as const;

  const CONTROL_PLANE_RPC = [
    "getSetupFlag",
    "getGithubAppStatus",
    "saveAppCredential",
    "saveWebhookSecret",
    "createAdminSession",
    "verifyAdminSession",
    "clearAdminSession",
    "getEncryptedWebhookSecret",
    "getIngressContext",
    "getInboxDefinition",
    "listInboxDefinitions",
    "putInboxDefinition",
    "deleteInboxDefinition",
  ] as const;

  const notFound = { ok: false as const, error: { code: "not_found", message: "not found" } };

  // Read-only and secret-free: how the router learns which inboxes are declared
  const DEFINITIONS_RPC = "getRouting";

  /** Answers the event RPC methods and getRouting; throws on any other property access. */
  const buildSurfaceProbe = () => {
    const touched = new Set<string>();
    const impl: Record<string, () => unknown> = {
      [DEFINITIONS_RPC]: () => ({
        revision: 1,
        config: JSON.stringify({ inboxes: { "surface-probe": { subscribe: [] } } }),
      }),
      listAvailable: () => [],
      peek: () => [],
      getEvent: () => null,
      claimNext: () => [],
      claim: () => notFound,
      ack: () => notFound,
      retry: () => notFound,
    };

    const stub = new Proxy(
      {},
      {
        get: (_target, prop) => {
          // JS internals probe these on any object; they are not RPC calls
          if (typeof prop === "symbol" || prop === "then") return undefined;
          const name = String(prop);
          touched.add(name);
          const method = impl[name];
          if (!method) {
            throw new Error(`consumer router reached a non-event RPC method: ${name}`);
          }
          return async (...args: unknown[]) => method(...(args as [])) as unknown;
        },
      },
    );

    const bindings: Bindings = {
      INBOX: {
        idFromName: () => ({}) as DurableObjectId,
        get: () => stub,
      } as unknown as DurableObjectNamespace<InboxDO>,
      CONSUMER_CREDENTIAL: TEST_CREDENTIAL,
    };

    const app = buildApp("surface-probe");
    app.bindings = bindings;
    return { app, touched, stub: stub as Record<string, unknown> };
  };

  it("touches only the event RPC methods and getRouting across every route", async () => {
    resetRoutingCache();
    const { app, touched } = buildSurfaceProbe();

    const routes: Array<{
      method: "GET" | "POST";
      path: string;
      headers?: Record<string, string>;
    }> = [
      { method: "GET", path: "/events" },
      { method: "GET", path: "/events/peek" },
      { method: "GET", path: "/events/evt_x" },
      { method: "POST", path: "/events/claim-next" },
      { method: "POST", path: "/events/evt_x/claim" },
      { method: "POST", path: "/events/evt_x/ack", headers: { "X-Lease-Id": "lease_x" } },
      { method: "POST", path: "/events/evt_x/retry", headers: { "X-Lease-Id": "lease_x" } },
    ];

    for (const { method, path, headers } of routes) {
      const res = await authedFetch(app, method, path, headers ? { headers } : undefined);
      // A 500 here means the proxy threw: the router reached something it should not
      expect(res.status, path).not.toBe(500);
    }

    expect([...touched].toSorted()).toEqual([...EVENT_RPC, DEFINITIONS_RPC].toSorted());
  });

  it("does not dispatch a method name taken from the request", async () => {
    const { app } = buildSurfaceProbe();

    // If any of these ever became a method name, the probe throws and the route 500s
    for (const injected of CONTROL_PLANE_RPC) {
      const attempts = [
        `/events?inbox=${injected}`,
        `/events/${injected}`,
        `/events/peek?status=${injected}`,
      ];
      for (const path of attempts) {
        const res = await authedFetch(app, "GET", path);
        expect(res.status, path).not.toBe(500);
      }
    }
  });

  it("throws when a control-plane method is reached, so the probe is not vacuous", () => {
    const { stub } = buildSurfaceProbe();
    for (const name of CONTROL_PLANE_RPC) {
      expect(() => stub[name], name).toThrow(/non-event RPC method/);
    }
  });
});

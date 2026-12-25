import { SELF, env } from "cloudflare:test";
import { describe, expect, it, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { encrypt } from "./crypto.js";
import { SCHEDULE_SOURCE } from "@pulse/shared";
import { createIngressRouter } from "./ingress.js";
import { createErrorHandler } from "./error-handler.js";
import { findAdapter, isRegisteredSource } from "./registry.js";
import { resetRoutingCache } from "./routing.js";
import type { RoutingSnapshot } from "./inbox-definitions.js";
import type { WorkerEnv } from "./ingress.js";
import type { InboxDO } from "./inbox-do.js";

const TEST_SECRET = "test-secret";
const ENCRYPTION_KEY = "test-encryption-key-32chars-xxxx";

// Encrypt and store the webhook secret in the DO before the tests start
beforeAll(async () => {
  const encryptedSecret = await encrypt(ENCRYPTION_KEY, TEST_SECRET);
  const doId = env.INBOX.idFromName("default");
  const stub = env.INBOX.get(doId) as DurableObjectStub<InboxDO> & {
    saveAppCredential: (params: Record<string, string>) => Promise<void>;
  };
  await stub.saveAppCredential({
    encrypted_app_id: await encrypt(ENCRYPTION_KEY, "12345"),
    encrypted_pem: await encrypt(ENCRYPTION_KEY, "test-pem"),
    encrypted_webhook_secret: encryptedSecret,
    encrypted_client_id: await encrypt(ENCRYPTION_KEY, "test-client-id"),
    encrypted_client_secret: await encrypt(ENCRYPTION_KEY, "test-client-secret"),
  });
});

// The mocked default inboxes answer revisions of their own, so a revision one test leaves
// in the isolate must not stand for another test's definitions
beforeEach(() => {
  resetRoutingCache();
});

const signBody = async (secret: string, body: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
};

const makeDeliveryId = (suffix: string): string => `test-delivery-${suffix}-${Date.now()}`;

const PR_PAYLOAD = {
  action: "opened",
  number: 42,
  pull_request: {
    number: 42,
    html_url: "https://github.com/speria-jp/example/pull/42",
  },
  repository: {
    id: 123456,
    full_name: "speria-jp/example",
  },
};

const makeWebhookRequest = async (
  payload: unknown,
  options: {
    secret?: string;
    deliveryId?: string;
    event?: string;
    signatureOverride?: string;
    omitSignature?: boolean;
  } = {},
): Promise<Request> => {
  const {
    secret = TEST_SECRET,
    deliveryId = makeDeliveryId("default"),
    event = "pull_request",
    signatureOverride,
    omitSignature = false,
  } = options;

  const body = JSON.stringify(payload);
  const signature = signatureOverride ?? (await signBody(secret, body));

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-GitHub-Event": event,
    "X-GitHub-Delivery": deliveryId,
  };

  if (!omitSignature) {
    headers["X-Hub-Signature-256"] = signature;
  }

  return new Request("https://example.com/webhook/github", {
    method: "POST",
    headers,
    body,
  });
};

// Builds a request from a pre-serialized raw body and an explicit signature
const makeRawRequest = (body: string, sig: string, deliveryId: string): Request =>
  new Request("https://example.com/webhook/github", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-GitHub-Event": "pull_request",
      "X-GitHub-Delivery": deliveryId,
      "X-Hub-Signature-256": sig,
    },
    body,
  });

describe("POST /webhook/github", () => {
  describe("happy path", () => {
    it("returns 200 for a valid request", async () => {
      const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("200") });
      const res = await SELF.fetch(req);
      expect(res.status).toBe(200);
    });

    it("reports an event_id per inbox in the response for a valid request", async () => {
      const req = await makeWebhookRequest(PR_PAYLOAD, {
        deliveryId: makeDeliveryId("event-id-check"),
      });
      const res = await SELF.fetch(req);
      const body = await res.json<{ inboxes: FanoutEntry[] }>();
      expect(body.inboxes).toHaveLength(1);
      expect(body.inboxes[0]!.inbox).toBe("default");
      expect(body.inboxes[0]!.event_id).toMatch(/^evt_/);
      expect(body.inboxes[0]!.duplicate).toBe(false);
    });

    it("returns 200 for a redelivery with the same delivery ID (idempotent)", async () => {
      const dedupId = makeDeliveryId("dedup");
      const req1 = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: dedupId });
      const req2 = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: dedupId });

      const res1 = await SELF.fetch(req1);
      expect(res1.status).toBe(200);

      const res2 = await SELF.fetch(req2);
      expect(res2.status).toBe(200);

      const body2 = await res2.json<{ inboxes: FanoutEntry[] }>();
      expect(body2.inboxes[0]!.duplicate).toBe(true);
    });
  });

  describe("signature verification", () => {
    it("returns 401 when the signature does not match", async () => {
      const req = await makeWebhookRequest(PR_PAYLOAD, {
        deliveryId: makeDeliveryId("bad-sig"),
        signatureOverride:
          "sha256=0000000000000000000000000000000000000000000000000000000000000000",
      });
      const res = await SELF.fetch(req);
      expect(res.status).toBe(401);
    });

    it("returns 401 when the signature header is missing", async () => {
      const req = await makeWebhookRequest(PR_PAYLOAD, {
        deliveryId: makeDeliveryId("no-sig"),
        omitSignature: true,
      });
      const res = await SELF.fetch(req);
      expect(res.status).toBe(401);
    });

    it("does not store the event when signature verification fails", async () => {
      const deliveryId = makeDeliveryId("bad-sig-save-check");

      const badReq = await makeWebhookRequest(PR_PAYLOAD, {
        deliveryId,
        signatureOverride:
          "sha256=0000000000000000000000000000000000000000000000000000000000000000",
      });
      const badRes = await SELF.fetch(badReq);
      expect(badRes.status).toBe(401);

      const goodReq = await makeWebhookRequest(PR_PAYLOAD, { deliveryId });
      const goodRes = await SELF.fetch(goodReq);
      expect(goodRes.status).toBe(200);
      const body = await goodRes.json<{ inboxes: FanoutEntry[] }>();
      expect(body.inboxes[0]!.duplicate).toBe(false);
    });

    it("does not store the event when the signature header is missing", async () => {
      const deliveryId = makeDeliveryId("no-sig-save-check");

      const badReq = await makeWebhookRequest(PR_PAYLOAD, { deliveryId, omitSignature: true });
      const badRes = await SELF.fetch(badReq);
      expect(badRes.status).toBe(401);

      // If the event had been stored, this redelivery would report duplicate: true
      const goodReq = await makeWebhookRequest(PR_PAYLOAD, { deliveryId });
      const goodRes = await SELF.fetch(goodReq);
      expect(goodRes.status).toBe(200);
      const body = await goodRes.json<{ inboxes: FanoutEntry[] }>();
      expect(body.inboxes[0]!.duplicate).toBe(false);
    });

    it("verifies the signature against the raw body, not re-serialized JSON", async () => {
      // Pretty-printed JSON differs from its compact re-serialization,
      // so these two cases distinguish raw-body verification from re-serialized verification.
      const prettyBody = JSON.stringify(PR_PAYLOAD, null, 2);
      const compactBody = JSON.stringify(JSON.parse(prettyBody));
      expect(prettyBody).not.toBe(compactBody);

      // Signature over the raw (pretty-printed) body is accepted
      const rawSig = await signBody(TEST_SECRET, prettyBody);
      const okRes = await SELF.fetch(
        makeRawRequest(prettyBody, rawSig, makeDeliveryId("raw-body-ok")),
      );
      expect(okRes.status).toBe(200);

      // Signature over the compact re-serialization of the same payload is rejected
      const reserializedSig = await signBody(TEST_SECRET, compactBody);
      const ngRes = await SELF.fetch(
        makeRawRequest(prettyBody, reserializedSig, makeDeliveryId("raw-body-ng")),
      );
      expect(ngRes.status).toBe(401);
    });
  });

  describe("body size limit", () => {
    it("returns 413 for a body exceeding 1MB and does not store the event", async () => {
      const largePayload = {
        action: "opened",
        pull_request: {
          number: 1,
          html_url: "https://github.com/x/y/pull/1",
          body: "x".repeat(1_100_000),
        },
        repository: { id: 1, full_name: "x/y" },
      };
      const deliveryId = makeDeliveryId("large");
      const req = await makeWebhookRequest(largePayload, { deliveryId });
      const res = await SELF.fetch(req);
      expect(res.status).toBe(413);

      // If the oversized event had been stored, this redelivery would report duplicate: true
      const goodReq = await makeWebhookRequest(PR_PAYLOAD, { deliveryId });
      const goodRes = await SELF.fetch(goodReq);
      expect(goodRes.status).toBe(200);
      const body = await goodRes.json<{ inboxes: FanoutEntry[] }>();
      expect(body.inboxes[0]!.duplicate).toBe(false);
    });
  });

  describe("body parse failure", () => {
    it("returns 400 for invalid JSON", async () => {
      const body = "not-json";
      const deliveryId = makeDeliveryId("bad-json");
      const sig = await signBody(TEST_SECRET, body);
      const req = new Request("https://example.com/webhook/github", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-GitHub-Event": "pull_request",
          "X-GitHub-Delivery": deliveryId,
          "X-Hub-Signature-256": sig,
        },
        body,
      });
      const res = await SELF.fetch(req);
      expect(res.status).toBe(400);
    });
  });

  describe("nonexistent routes", () => {
    it("returns 401 for an undefined path without consumer auth", async () => {
      const res = await SELF.fetch("https://example.com/unknown");
      expect(res.status).toBe(401);
    });
  });

  describe("inbox definitions", () => {
    it("routes by a definition written to the default inbox's Durable Object, from the next webhook", async () => {
      const control = env.INBOX.get(env.INBOX.idFromName("default"));
      const definition = { subscribe: [{ source: "github", event_types: ["issues.*"] }] };
      expect((await control.putInboxDefinition("ingress-applied", null, definition)).ok).toBe(true);

      const req = await makeWebhookRequest(
        {
          action: "opened",
          issue: { number: 7, html_url: "https://github.com/speria-jp/example/issues/7" },
          repository: PR_PAYLOAD.repository,
        },
        { event: "issues", deliveryId: makeDeliveryId("applied") },
      );
      const res = await SELF.fetch(req);

      expect(res.status).toBe(200);
      const body = await res.json<{ inboxes: FanoutEntry[] }>();
      expect(inboxNames(body)).toEqual(["default", "ingress-applied"]);
    });
  });

  describe("source adapter registry", () => {
    // The registered-source path (/webhook/github) is exercised by every test above
    it("returns 404 for an unregistered source path and stores nothing", async () => {
      const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("unknown") });
      const res = await SELF.fetch(
        new Request("https://example.com/webhook/unknown", {
          method: "POST",
          headers: req.headers,
          body: JSON.stringify(PR_PAYLOAD),
        }),
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as { code: string };
      expect(body.code).toBe("not_found");
    });

    // Schedule events are generated by the Worker itself (events.md §8). An adapter
    // under the same name would let a webhook forge them.
    it("keeps the reserved schedule source out of the registry", async () => {
      expect(findAdapter(SCHEDULE_SOURCE)).toBeUndefined();
      expect(isRegisteredSource(SCHEDULE_SOURCE)).toBe(false);

      const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("schedule") });
      const res = await SELF.fetch(
        new Request("https://example.com/webhook/schedule", {
          method: "POST",
          headers: req.headers,
          body: JSON.stringify(PR_PAYLOAD),
        }),
      );
      expect(res.status).toBe(404);
    });
  });
});

// --- Unit tests with a mocked InboxDO namespace ---
// These states (setup not completed, storage failure) cannot be reproduced through
// SELF because beforeAll stores a credential in the shared DO, so the ingress router
// is exercised directly with a mocked DO namespace.

type IngressContext = { encryptedSecret: string | null; routing: RoutingSnapshot };

type MockStub = {
  getIngressContext: (source: string, knownRevision: number | null) => Promise<IngressContext>;
  enqueue: (...args: unknown[]) => Promise<{ event_id: string; duplicate: boolean }>;
};

/** What the default inbox's Durable Object answers when everything routes to `default`. */
const contextWith = (encryptedSecret: string | null): IngressContext => ({
  encryptedSecret,
  routing: {
    revision: 1,
    config: JSON.stringify({
      inboxes: { default: { subscribe: [{ source: "github", event_types: ["*"] }] } },
    }),
  },
});

const buildUnitApp = (stub: MockStub) => {
  const app = new Hono<{ Bindings: WorkerEnv }>();
  app.onError(createErrorHandler<{ Bindings: WorkerEnv }>());
  app.route("/", createIngressRouter());
  const mockEnv = {
    INBOX: {
      idFromName: () => ({}) as DurableObjectId,
      get: () => stub,
    } as unknown as DurableObjectNamespace<InboxDO>,
    ENCRYPTION_KEY,
  };
  return { app, mockEnv };
};

describe("POST /webhook/github (unit tests with a mocked DO)", () => {
  it("returns a non-2xx when the webhook secret is not configured (setup incomplete)", async () => {
    const { app, mockEnv } = buildUnitApp({
      getIngressContext: async () => contextWith(null),
      enqueue: async () => {
        throw new Error("enqueue must not be reached");
      },
    });

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("no-secret") });
    const res = await app.request(req, undefined, mockEnv);
    expect(res.status).toBe(503);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("internal");
  });

  it("returns a non-2xx when enqueue fails with a storage error (GitHub redelivery expected)", async () => {
    const encryptedSecret = await encrypt(ENCRYPTION_KEY, TEST_SECRET);
    const { app, mockEnv } = buildUnitApp({
      getIngressContext: async () => contextWith(encryptedSecret),
      enqueue: async () => {
        throw new Error("storage failure (test)");
      },
    });

    const req = await makeWebhookRequest(PR_PAYLOAD, {
      deliveryId: makeDeliveryId("enqueue-fail"),
    });
    const res = await app.request(req, undefined, mockEnv);
    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("internal");
  });
});

// --- Routing (subscription filter) tests with a mocked InboxDO namespace ---
// architecture.md §3.1: fan-out to every matching inbox, observable drop otherwise.
// A mocked namespace records which inbox each envelope was enqueued into.

type MockEnvelope = { id: string; event_type: string; source_event_id: string };

/**
 * `failing` is a live set the test may mutate between requests, which is what makes a
 * redelivery-after-partial-failure reproducible: fail an inbox on the first delivery,
 * clear it, replay, and assert only the missing copy was written.
 *
 * The mock deduplicates per inbox, mirroring `UNIQUE(source, source_event_id)` being a
 * per-Durable-Object constraint (architecture.md §4.3) — the property that makes a
 * redelivery a repair rather than a duplication.
 *
 * `routing` is what the default inbox's Durable Object answers `getIngressContext` with:
 * a configuration object, sent as the body of revision 1, or a function of the revision
 * the isolate sent. `contexts` records each call's arguments.
 */
const buildRoutingApp = (
  routing: object | ((knownRevision: number | null) => RoutingSnapshot),
  failingInboxes: string[] = [],
) => {
  const enqueued: Record<string, MockEnvelope[]> = {};
  const failing = new Set(failingInboxes);
  const contexts: Array<{ source: string; knownRevision: number | null }> = [];
  const encryptedSecretPromise = encrypt(ENCRYPTION_KEY, TEST_SECRET);
  const snapshotFor =
    typeof routing === "function"
      ? routing
      : (): RoutingSnapshot => ({ revision: 1, config: JSON.stringify(routing) });

  const app = new Hono<{ Bindings: WorkerEnv }>();
  app.onError(createErrorHandler<{ Bindings: WorkerEnv }>());
  app.route("/", createIngressRouter());

  const mockEnv = {
    INBOX: {
      idFromName: (name: string) => ({ name }) as unknown as DurableObjectId,
      get: (id: unknown) => {
        const inboxName = (id as { name: string }).name;
        return {
          getIngressContext: async (source: string, knownRevision: number | null) => {
            contexts.push({ source, knownRevision });
            return {
              encryptedSecret: await encryptedSecretPromise,
              routing: snapshotFor(knownRevision),
            };
          },
          enqueue: async (envelope: MockEnvelope) => {
            if (failing.has(inboxName)) {
              throw new Error(`storage failure (test): ${inboxName}`);
            }
            const rows = (enqueued[inboxName] ??= []);
            const existing = rows.find((e) => e.source_event_id === envelope.source_event_id);
            if (existing) {
              return { event_id: `evt_${inboxName}_${existing.source_event_id}`, duplicate: true };
            }
            rows.push(envelope);
            return { event_id: `evt_${inboxName}_${envelope.source_event_id}`, duplicate: false };
          },
        };
      },
    } as unknown as DurableObjectNamespace<InboxDO>,
    ENCRYPTION_KEY,
  };

  return { app, mockEnv, enqueued, failing, contexts };
};

type FanoutEntry = { inbox: string; event_id: string; duplicate: boolean };
const inboxNames = (body: { inboxes: FanoutEntry[] }): string[] =>
  body.inboxes.map((entry) => entry.inbox);

describe("routing (subscription filter)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("copies the event to every inbox with a matching rule (fan-out)", async () => {
    const { app, mockEnv, enqueued } = buildRoutingApp({
      inboxes: {
        all: { subscribe: [{ source: "github", event_types: ["*"] }] },
        prs: { subscribe: [{ source: "github", event_types: ["pull_request.*"] }] },
      },
    });

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("fanout") });
    const res = await app.request(req, undefined, mockEnv);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { inboxes: FanoutEntry[] };
    expect(inboxNames(body)).toEqual(["all", "prs"]);
    // Each inbox issues its own ID for its own copy, so there is no shared one
    expect(new Set(body.inboxes.map((e) => e.event_id)).size).toBe(2);
    expect(enqueued["all"]).toHaveLength(1);
    expect(enqueued["prs"]).toHaveLength(1);
  });

  it("routes only to the inbox whose exact / prefix pattern matches", async () => {
    const { app, mockEnv, enqueued } = buildRoutingApp({
      inboxes: {
        exact: { subscribe: [{ source: "github", event_types: ["pull_request.opened"] }] },
        pushes: { subscribe: [{ source: "github", event_types: ["push.*"] }] },
      },
    });

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("exact") });
    const res = await app.request(req, undefined, mockEnv);
    const body = (await res.json()) as { inboxes: FanoutEntry[] };
    expect(inboxNames(body)).toEqual(["exact"]);
    expect(enqueued["pushes"]).toBeUndefined();
  });

  it("does not match a rule with a different source", async () => {
    const { app, mockEnv, enqueued } = buildRoutingApp({
      inboxes: {
        slack: { subscribe: [{ source: "slack", event_types: ["*"] }] },
      },
    });

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("othersrc") });
    const res = await app.request(req, undefined, mockEnv);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { dropped: boolean };
    expect(body.dropped).toBe(true);
    expect(enqueued).toEqual({});
  });

  it("drops an event matching no inbox with a 2xx and a structured log", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, mockEnv, enqueued } = buildRoutingApp({
      inboxes: {
        prs: { subscribe: [{ source: "github", event_types: ["issues.*"] }] },
      },
    });

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("drop") });
    const res = await app.request(req, undefined, mockEnv);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { dropped: boolean };
    expect(body.dropped).toBe(true);
    expect(enqueued).toEqual({});

    const dropLog = logSpy.mock.calls
      .map((args) => String(args[0]))
      .find((line) => line.includes("event_dropped"));
    expect(dropLog).toBeDefined();
    const parsed = JSON.parse(dropLog!) as Record<string, unknown>;
    expect(parsed["source"]).toBe("github");
    expect(parsed["event_type"]).toBe("pull_request.opened");
  });

  it("routes by the revision it holds when no definitions body is sent", async () => {
    const config = JSON.stringify({
      inboxes: { held: { subscribe: [{ source: "github", event_types: ["*"] }] } },
    });
    const { app, mockEnv, enqueued, contexts } = buildRoutingApp((knownRevision) =>
      knownRevision === 7 ? { revision: 7 } : { revision: 7, config },
    );

    for (const suffix of ["held-1", "held-2"]) {
      const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId(suffix) });
      expect((await app.request(req, undefined, mockEnv)).status).toBe(200);
    }

    expect(contexts).toEqual([
      { source: "github", knownRevision: null },
      { source: "github", knownRevision: 7 },
    ]);
    expect(enqueued["held"]).toHaveLength(2);
  });

  it("returns 500 and stores nothing when the definitions body does not parse", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { app, mockEnv, enqueued } = buildRoutingApp(() => ({
      revision: 1_000,
      config: "{not json",
    }));

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("badconf") });
    const res = await app.request(req, undefined, mockEnv);

    expect(res.status).toBe(500);
    expect(enqueued).toEqual({});
  });
});

// --- fan-out partial failure (api.md §2) ---
//
// Enqueues used to run in a sequential loop with no compensation, so one throwing inbox
// left the ones before it holding the event, the ones after it never even attempted, and
// the operator with a single 500 as the only trace.

describe("fan-out partial failure", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const THREE_INBOXES = {
    inboxes: {
      a: { subscribe: [{ source: "github", event_types: ["*"] }] },
      b: { subscribe: [{ source: "github", event_types: ["*"] }] },
      c: { subscribe: [{ source: "github", event_types: ["*"] }] },
    },
  };

  it("attempts every inbox even after one throws", async () => {
    const { app, mockEnv, enqueued } = buildRoutingApp(THREE_INBOXES, ["b"]);

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("partial") });
    await app.request(req, undefined, mockEnv);

    // `c` comes after the failing `b`; the old loop never reached it
    expect(enqueued["a"]).toHaveLength(1);
    expect(enqueued["c"]).toHaveLength(1);
    expect(enqueued["b"]).toBeUndefined();
  });

  it("returns 500 when only some inboxes fail", async () => {
    const { app, mockEnv } = buildRoutingApp(THREE_INBOXES, ["b"]);

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("partial-500") });
    const res = await app.request(req, undefined, mockEnv);

    expect(res.status).toBe(500);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("internal");
    // The operator reads this in the source's delivery UI, so it names the inbox
    expect(body.message).toContain("b");
  });

  it("logs a fanout_failed line naming what was written and what was not", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { app, mockEnv } = buildRoutingApp(THREE_INBOXES, ["b"]);

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("partial-log") });
    await app.request(req, undefined, mockEnv);

    const line = logSpy.mock.calls
      .map((args) => String(args[0]))
      .find((l) => l.includes("fanout_failed"));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line!) as Record<string, unknown>;
    expect(parsed["enqueued"]).toEqual(["a", "c"]);
    expect(parsed["failed"]).toEqual(["b"]);
    expect(parsed["source"]).toBe("github");
  });

  it("repairs a partial fan-out on redelivery, writing only the missing copy", async () => {
    const { app, mockEnv, enqueued, failing } = buildRoutingApp(THREE_INBOXES, ["b"]);
    const deliveryId = makeDeliveryId("repair");

    const first = await app.request(
      await makeWebhookRequest(PR_PAYLOAD, { deliveryId }),
      undefined,
      mockEnv,
    );
    expect(first.status).toBe(500);

    // The operator fixes the inbox and clicks redeliver — same delivery ID
    failing.clear();
    const second = await app.request(
      await makeWebhookRequest(PR_PAYLOAD, { deliveryId }),
      undefined,
      mockEnv,
    );

    expect(second.status).toBe(200);
    const body = (await second.json()) as { inboxes: FanoutEntry[] };
    const byInbox = Object.fromEntries(body.inboxes.map((e) => [e.inbox, e.duplicate]));
    // Per-inbox dedup is what makes the replay a repair rather than a duplication
    expect(byInbox).toEqual({ a: true, b: false, c: true });
    expect(enqueued["a"]).toHaveLength(1);
    expect(enqueued["b"]).toHaveLength(1);
    expect(enqueued["c"]).toHaveLength(1);
  });

  it("returns 500 when every inbox fails", async () => {
    const { app, mockEnv } = buildRoutingApp(THREE_INBOXES, ["a", "b", "c"]);

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("total") });
    const res = await app.request(req, undefined, mockEnv);

    expect(res.status).toBe(500);
    expect(((await res.json()) as { message: string }).message).toContain("3 of 3");
  });
});

// --- envelope schema enforcement (events.md §1) ---

const buildCapturingApp = () => {
  const enqueued: unknown[] = [];
  const { app, mockEnv } = buildUnitApp({
    getIngressContext: async () => contextWith(await encrypt(ENCRYPTION_KEY, TEST_SECRET)),
    enqueue: async (...args: unknown[]) => {
      enqueued.push(args[0]);
      return { event_id: "evt_1", duplicate: false };
    },
  });
  return { app, mockEnv, enqueued };
};

describe("POST /webhook/github — envelope validation", () => {
  it("rejects an oversized delivery id with 400 and stores nothing", async () => {
    const { app, mockEnv, enqueued } = buildCapturingApp();

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: "d".repeat(300) });
    const res = await app.request(req, undefined, mockEnv);

    expect(res.status).toBe(400);
    expect(enqueued).toHaveLength(0);
  });

  it("rejects a header-derived event_type that is not {entity}.{action}", async () => {
    const { app, mockEnv, enqueued } = buildCapturingApp();

    // The signature covers the body, not the headers, so a delivery can carry an
    // arbitrary X-GitHub-Event; the schema is what keeps it out of storage.
    const req = await makeWebhookRequest(PR_PAYLOAD, {
      event: "../../etc/passwd",
      deliveryId: makeDeliveryId("bad-event"),
    });
    const res = await app.request(req, undefined, mockEnv);

    expect(res.status).toBe(400);
    expect(enqueued).toHaveLength(0);
  });

  it("still accepts a well-formed delivery", async () => {
    const { app, mockEnv, enqueued } = buildCapturingApp();

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("ok") });
    const res = await app.request(req, undefined, mockEnv);

    expect(res.status).toBe(200);
    expect(enqueued).toHaveLength(1);
  });
});

// --- registry lookup + check ordering (events.md §5, security.md §3) ---

/** Counts what a request actually costs on the unauthenticated path. */
const buildProbeApp = () => {
  const cost = { secretFetches: 0, enqueues: 0 };
  const { app, mockEnv } = buildUnitApp({
    getIngressContext: async () => {
      cost.secretFetches += 1;
      return contextWith(await encrypt(ENCRYPTION_KEY, TEST_SECRET));
    },
    enqueue: async () => {
      cost.enqueues += 1;
      return { event_id: "evt_1", duplicate: false };
    },
  });
  return { app, mockEnv, cost };
};

describe("POST /webhook/:source — registry lookup and check ordering", () => {
  it("returns 404 for Object.prototype member names and processes nothing", async () => {
    // A plain object literal resolved these to inherited truthy values, so they
    // passed the 404 guard and reached the secret fetch + decrypt before failing
    for (const name of [
      "constructor",
      "__proto__",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "isPrototypeOf",
    ]) {
      const { app, mockEnv, cost } = buildProbeApp();
      const res = await app.request(
        new Request(`https://example.com/webhook/${name}`, { method: "POST", body: "{}" }),
        undefined,
        mockEnv,
      );
      expect(res.status, name).toBe(404);
      expect(cost.secretFetches, name).toBe(0);
      expect(cost.enqueues, name).toBe(0);
    }
  });

  it("returns 401 for a request with no signature header, without touching the DO", async () => {
    const { app, mockEnv, cost } = buildProbeApp();

    const req = await makeWebhookRequest(PR_PAYLOAD, { omitSignature: true });
    const res = await app.request(req, undefined, mockEnv);

    expect(res.status).toBe(401);
    expect(cost.secretFetches).toBe(0);
    expect(cost.enqueues).toBe(0);
  });

  it("returns 413 on Content-Length alone, without touching the DO", async () => {
    const { app, mockEnv, cost } = buildProbeApp();

    const res = await app.request(
      new Request("https://example.com/webhook/github", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(2 * 1024 * 1024),
          "X-GitHub-Event": "pull_request",
          "X-GitHub-Delivery": makeDeliveryId("cl"),
          "X-Hub-Signature-256": `sha256=${"a".repeat(64)}`,
        },
        body: "x".repeat(2 * 1024 * 1024),
      }),
      undefined,
      mockEnv,
    );

    expect(res.status).toBe(413);
    expect(cost.secretFetches).toBe(0);
  });

  it("returns 503 without disclosing which secret is missing", async () => {
    const { app, mockEnv } = buildUnitApp({
      getIngressContext: async () => contextWith(null),
      enqueue: async () => {
        throw new Error("enqueue must not be reached");
      },
    });

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("nosecret") });
    const res = await app.request(req, undefined, mockEnv);

    expect(res.status).toBe(503);
    const body = (await res.json()) as { message: string };
    expect(body.message).not.toMatch(/webhook secret|setup incomplete\)/);
    expect(body.message).toBe("setup incomplete");
  });

  it("returns 503 rather than using an empty decrypted secret as an HMAC key", async () => {
    const { app, mockEnv } = buildUnitApp({
      getIngressContext: async () => contextWith(await encrypt(ENCRYPTION_KEY, "")),
      enqueue: async () => {
        throw new Error("enqueue must not be reached");
      },
    });

    const req = await makeWebhookRequest(PR_PAYLOAD, { deliveryId: makeDeliveryId("emptysecret") });
    const res = await app.request(req, undefined, mockEnv);

    expect(res.status).toBe(503);
  });
});

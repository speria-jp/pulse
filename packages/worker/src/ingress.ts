import { Hono } from "hono";
import { EnvelopeSchema, selectInboxes } from "@pulse/shared";
import type { InboxDO } from "./inbox-do.js";
import { findAdapter } from "./registry.js";
import { decrypt } from "./crypto.js";
import { acceptRoutingSnapshot, cachedRouting, controlStub } from "./routing.js";

export type WorkerEnv = {
  INBOX: DurableObjectNamespace<InboxDO>;
  ENCRYPTION_KEY: string;
};

const MAX_BODY_SIZE = 1_048_576; // 1MB

export const createIngressRouter = (): Hono<{ Bindings: WorkerEnv }> => {
  const app = new Hono<{ Bindings: WorkerEnv }>();

  app.post("/webhook/:source", async (c) => {
    const env = c.env;
    const sourceName = c.req.param("source");

    const adapter = findAdapter(sourceName);
    if (!adapter) {
      return c.json({ code: "not_found", message: "unknown source" }, 404);
    }

    // This endpoint is unauthenticated and reachable by anyone who learns the
    // hostname, so the checks run in cost order (events.md §5). Everything below
    // the signature-header check costs either a body read, a Durable Object round
    // trip, or an AES decrypt, and none of that should be reachable with junk.

    // 1. Declared size, before touching the body at all
    const declaredLength = Number(c.req.header("Content-Length"));
    if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_SIZE) {
      return c.json({ code: "invalid_request", message: "body size exceeds the limit" }, 413);
    }

    // 2. Signature header present at all — the cheapest rejection of unsigned traffic
    if (!c.req.header(adapter.signatureHeader)) {
      return c.json({ code: "unauthorized", message: "signature mismatch" }, 401);
    }

    // 3. Read the body (signature verification requires the raw bytes) and re-check
    //    the size, since a chunked request carries no Content-Length
    const rawBody = await c.req.raw.arrayBuffer();
    if (rawBody.byteLength > MAX_BODY_SIZE) {
      return c.json({ code: "invalid_request", message: "body size exceeds the limit" }, 413);
    }

    // 4. Fetch the per-source webhook secret from the control DO ("default"), with the
    //    inbox definitions when this isolate does not hold their current revision. The
    //    snapshot is accepted at once, so the isolate parses each revision once whether
    //    or not this request turns out to be signed (architecture.md §3.1).
    const base = cachedRouting();
    const { encryptedSecret, routing } = await controlStub(env.INBOX).getIngressContext(
      sourceName,
      base?.revision ?? null,
    );
    const routingConfig = acceptRoutingSnapshot(base, routing, Date.now());

    // The message stays generic: an anonymous caller should not learn whether this
    // instance has finished provisioning.
    if (!encryptedSecret) {
      return c.json({ code: "internal", message: "setup incomplete" }, 503);
    }

    const webhookSecret = await decrypt(env.ENCRYPTION_KEY, encryptedSecret);
    // WebCrypto rejects a zero-length HMAC key, so an empty secret would surface as
    // an opaque 500. Fail closed deliberately instead.
    if (!webhookSecret) {
      return c.json({ code: "internal", message: "setup incomplete" }, 503);
    }

    // 5. Verify the signature via the source adapter
    const valid = await adapter.verify(rawBody, c.req.raw.headers, webhookSecret);
    if (!valid) {
      return c.json({ code: "unauthorized", message: "signature mismatch" }, 401);
    }

    // Parse the JSON
    let payload: unknown;
    try {
      // try-ok: JSON.parse is an external-input boundary; catch so parse failures return 400
      payload = JSON.parse(new TextDecoder().decode(rawBody)) as unknown;
    } catch {
      return c.json({ code: "invalid_request", message: "failed to parse JSON" }, 400);
    }

    // Build the envelope via the source adapter, then hold it to the schema.
    // `extract` reads header values an adapter cannot fully constrain, so parsing
    // here is what keeps a malformed event_type or an oversized source_event_id
    // out of storage instead of poisoning a row (events.md §1).
    let envelope;
    try {
      // try-ok: extract and parse both throw on external-input validation failure
      envelope = EnvelopeSchema.parse(adapter.extract(c.req.raw.headers, payload));
    } catch (err) {
      return c.json(
        {
          code: "invalid_request",
          message: err instanceof Error ? err.message : "failed to build envelope",
        },
        400,
      );
    }

    // Evaluate routing: copy to every matching inbox, drop observably when none match
    const targets = selectInboxes(routingConfig, envelope.source, envelope.event_type);
    if (targets.length === 0) {
      console.log(
        JSON.stringify({
          event: "event_dropped",
          source: envelope.source,
          event_type: envelope.event_type,
          source_event_id: envelope.source_event_id,
        }),
      );
      return c.json({ dropped: true }, 200);
    }

    // Fan-out is not atomic and cannot be — the inboxes are separate Durable Objects
    // with separate transactions. So the contract is that a partial fan-out is visible
    // and repairable, not that it cannot happen. Every target is attempted: a
    // sequential loop stopped at the first throw, which left every inbox after it
    // permanently without the event while the ones before it kept theirs.
    const settled = await Promise.allSettled(
      targets.map(async (inboxName) => {
        const inboxStub = env.INBOX.get(env.INBOX.idFromName(inboxName));
        const { event_id, duplicate } = await inboxStub.enqueue(envelope);
        return { inbox: inboxName, event_id, duplicate };
      }),
    );

    const enqueued = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    const failed = targets.filter((_, i) => settled[i]!.status === "rejected");

    if (failed.length > 0) {
      console.log(
        JSON.stringify({
          event: "fanout_failed",
          source: envelope.source,
          event_type: envelope.event_type,
          source_event_id: envelope.source_event_id,
          enqueued: enqueued.map((r) => r.inbox),
          failed,
          errors: settled.flatMap((r) =>
            r.status === "rejected"
              ? [r.reason instanceof Error ? r.reason.message : "unknown"]
              : [],
          ),
        }),
      );
      // 500 even when some inboxes succeeded. A 2xx shows green in the source's
      // delivery UI, and neither GitHub nor Sentry redelivers on its own — a human
      // clicking redeliver is the only repair path, so a partial fan-out reported as
      // success is one nobody ever fixes. Dedup is per inbox, so that replay writes
      // only the missing copies (api.md §2).
      return c.json(
        {
          code: "internal",
          message:
            `failed to enqueue to ${failed.length} of ${targets.length} ` +
            `inboxes (${failed.join(", ")})`,
        },
        500,
      );
    }

    // No single top-level event_id: each inbox issues its own for its own copy, so
    // reporting the first inbox's ID named a row the other inboxes do not have.
    return c.json({ inboxes: enqueued }, 200);
  });

  return app;
};

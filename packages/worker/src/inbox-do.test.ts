import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import type { InboxDO, DOResult, LeasedEvent } from "./inbox-do.js";
import type { Envelope } from "@pulse/shared";
import { DEFAULTS } from "@pulse/shared";

// The DOResult returned by the DO RPC proxy is intersected with Disposable,
// so TS7's discriminated union narrowing does not work. Narrow to the plain type.
const asClaim = (r: DOResult<LeasedEvent> & Disposable): DOResult<LeasedEvent> =>
  r as DOResult<LeasedEvent>;

const NOW = 1721472000000;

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

const getStub = (): DurableObjectStub<InboxDO> => {
  const id = env.INBOX.newUniqueId();
  return env.INBOX.get(id);
};

// --- enqueue / dedup ---

describe("enqueue / dedup", () => {
  it("stores an enqueued event as pending", async () => {
    const stub = getStub();
    const result = await stub.enqueue(makeEnvelope(), NOW);
    expect(result.duplicate).toBe(false);
    expect(result.event_id).toMatch(/^evt_/);

    const peeked = await stub.peek({});
    expect(peeked).toHaveLength(1);
    expect(peeked[0]!.status).toBe("pending");
  });

  it("stores metadata in events and payload separately in event_payloads", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);

    const available = await stub.listAvailable({ now: NOW + 1 });
    expect(available).toHaveLength(1);
    expect(available[0]!).not.toHaveProperty("payload");

    const claimResult = asClaim(await stub.claim(available[0]!.id, { now: NOW + 1 }));
    expect(claimResult.ok).toBe(true);
    if (claimResult.ok) {
      expect(claimResult.value.payload).toEqual({
        action: "opened",
        pull_request: { title: "feat: test" },
      });
    }
  });

  it("re-enqueueing the same (source, source_event_id) does not double-store and returns the existing ID", async () => {
    const stub = getStub();
    const first = await stub.enqueue(makeEnvelope(), NOW);
    const second = await stub.enqueue(makeEnvelope(), NOW);
    expect(second.duplicate).toBe(true);
    expect(second.event_id).toBe(first.event_id);

    const peeked = await stub.peek({});
    expect(peeked).toHaveLength(1);
  });

  it("stores the same source_event_id from different sources as separate events", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope({ source: "github" }), NOW);
    await stub.enqueue(makeEnvelope({ source: "linear" }), NOW);

    const peeked = await stub.peek({});
    expect(peeked).toHaveLength(2);
  });
});

// --- listAvailable ---

describe("listAvailable", () => {
  it("returns only events that are pending and available_at <= now", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    expect(available).toHaveLength(1);
    expect(available[0]!.status).toBe("pending");
  });

  it("returns events in ascending order of received_at", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope({ source_event_id: "d-1" }), NOW);
    await stub.enqueue(makeEnvelope({ source_event_id: "d-2" }), NOW + 1);
    const available = await stub.listAvailable({ now: NOW + 2 });
    expect(available).toHaveLength(2);
    expect(available[0]!.source_event_id).toBe("d-1");
  });

  it("does not include leased / completed / dead_lettered events", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    const claimResult = asClaim(await stub.claim(id, { now: NOW + 1 }));
    expect(claimResult.ok).toBe(true);

    const afterClaim = await stub.listAvailable({ now: NOW + 1 });
    expect(afterClaim).toHaveLength(0);
  });

  it("does not return more than max events", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope({ source_event_id: "d-1" }), NOW);
    await stub.enqueue(makeEnvelope({ source_event_id: "d-2" }), NOW + 1);
    await stub.enqueue(makeEnvelope({ source_event_id: "d-3" }), NOW + 2);
    const available = await stub.listAvailable({ now: NOW + 3, max: 2 });
    expect(available).toHaveLength(2);
  });

  it("does not include payload in the returned data", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    expect(available[0]!).not.toHaveProperty("payload");
  });
});

// --- claim ---

describe("claim", () => {
  it.each([60, 0])("honors a %i-second retry delay through the exact deadline", async (delay) => {
    const stub = getStub();
    const { event_id: id } = await stub.enqueue(makeEnvelope(), NOW);
    const first = asClaim(await stub.claim(id, { now: NOW }));
    if (!first.ok) throw new Error("initial claim failed");
    expect((await stub.retry(id, first.value.lease_id, delay, NOW)).ok).toBe(true);
    const deadline = NOW + delay * 1000;
    if (delay > 0) {
      const snapshot = () =>
        runInDurableObject(stub, (_, state) =>
          state.storage.sql
            .exec(
              "SELECT status, attempts, available_at, lease_id, lease_expires_at FROM events WHERE id = ?",
              id,
            )
            .one(),
        );
      const before = await snapshot();
      expect(await stub.claim(id, { now: deadline - 1 })).toMatchObject({
        ok: false,
        error: { code: "lease_conflict" },
      });
      expect(await snapshot()).toEqual(before);
    }
    expect(await stub.claim(id, { now: deadline })).toMatchObject({
      ok: true,
      value: { attempts: 2 },
    });
  });

  it("claim sets status to leased with lease_id and lease_expires_at", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const result = asClaim(await stub.claim(available[0]!.id, { now: NOW + 1 }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe("leased");
      expect(result.value.lease_id).toMatch(/^lease_/);
      expect(result.value.lease_expires_at).toBeGreaterThan(NOW);
    }
  });

  it("claim response includes the envelope (with payload) and lease info", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const result = asClaim(await stub.claim(available[0]!.id, { now: NOW + 1 }));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.source).toBe("github");
      expect(result.value.event_type).toBe("pull_request.opened");
      expect(result.value.payload).toBeDefined();
      expect(result.value.lease_id).toBeDefined();
      expect(result.value.lease_expires_at).toBeDefined();
    }
  });

  it("claiming a non-pending event results in a conflict error", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    await stub.claim(id, { now: NOW + 1 });
    const second = asClaim(await stub.claim(id, { now: NOW + 1 }));
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error.code).toBe("lease_conflict");
    }
  });

  it("increments attempts each time a lease is granted", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    const first = asClaim(await stub.claim(id, { now: NOW + 1, lease_duration_seconds: 1 }));
    expect(first.ok && first.value.attempts).toBe(1);

    const second = asClaim(await stub.claim(id, { now: NOW + 2000 }));
    expect(second.ok && second.value.attempts).toBe(2);
  });

  it("claiming a nonexistent event ID results in an error", async () => {
    const stub = getStub();
    const result = asClaim(await stub.claim("evt_nonexistent", { now: NOW }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("not_found");
    }
  });
});

// --- claimNext ---

describe("claimNext", () => {
  it("leases up to N events with pending AND available_at <= now in oldest-first order", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope({ source_event_id: "d-1" }), NOW);
    await stub.enqueue(makeEnvelope({ source_event_id: "d-2" }), NOW + 1);
    await stub.enqueue(makeEnvelope({ source_event_id: "d-3" }), NOW + 2);

    const results = (await stub.claimNext({ max: 2, now: NOW + 3 })) as LeasedEvent[];
    expect(results).toHaveLength(2);
    expect(results[0]!.source_event_id).toBe("d-1");
    expect(results[1]!.source_event_id).toBe("d-2");
  });

  it("claimNext also increments attempts on every lease grant", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);

    const first = (await stub.claimNext({
      now: NOW + 1,
      lease_duration_seconds: 1,
    })) as LeasedEvent[];
    expect(first).toHaveLength(1);
    expect(first[0]!.attempts).toBe(1);

    // The lease expires at NOW + 1001, so the event is recovered and re-leased
    const second = (await stub.claimNext({ now: NOW + 2000 })) as LeasedEvent[];
    expect(second).toHaveLength(1);
    expect(second[0]!.attempts).toBe(2);
  });
});

// --- Concurrent lease acquisition ---

describe("concurrent lease acquisition", () => {
  it("concurrent claim calls for the same event grant exactly one lease", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    const results = await Promise.all([
      stub.claim(id, { now: NOW + 1 }),
      stub.claim(id, { now: NOW + 1 }),
      stub.claim(id, { now: NOW + 1 }),
    ]);
    const granted = results.map((r) => asClaim(r)).filter((r) => r.ok);
    expect(granted).toHaveLength(1);
  });

  it("concurrent claimNext calls never lease the same event twice", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope({ source_event_id: "cc-1" }), NOW);
    await stub.enqueue(makeEnvelope({ source_event_id: "cc-2" }), NOW + 1);
    await stub.enqueue(makeEnvelope({ source_event_id: "cc-3" }), NOW + 2);

    const [a, b] = await Promise.all([
      stub.claimNext({ max: 3, now: NOW + 3 }),
      stub.claimNext({ max: 3, now: NOW + 3 }),
    ]);
    const ids = [...(a as LeasedEvent[]), ...(b as LeasedEvent[])].map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toHaveLength(3);
  });

  it("a concurrent claim and claimNext grant exactly one lease for a single event", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    const [claimResult, claimNextResult] = await Promise.all([
      stub.claim(id, { now: NOW + 1 }),
      stub.claimNext({ max: 1, now: NOW + 1 }),
    ]);
    const grants = (asClaim(claimResult).ok ? 1 : 0) + (claimNextResult as LeasedEvent[]).length;
    expect(grants).toBe(1);
  });
});

// --- Recovery of expired leases ---

describe("expired lease recovery", () => {
  it("an expired leased event returns to pending and can be acquired with a new lease", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    await stub.claim(id, { now: NOW + 1, lease_duration_seconds: 1 });

    const recovered = await stub.listAvailable({ now: NOW + 2001 });
    expect(recovered).toHaveLength(1);

    const reclaim = asClaim(await stub.claim(id, { now: NOW + 2001 }));
    expect(reclaim.ok).toBe(true);
  });

  it("events with attempts >= max_attempts become dead_lettered during expired lease recovery", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    for (let i = 0; i < DEFAULTS.max_attempts; i++) {
      const t = NOW + 1 + i * 2000;
      await stub.claim(id, { now: t, lease_duration_seconds: 1 });
    }

    const afterDead = await stub.listAvailable({
      now: NOW + 1 + DEFAULTS.max_attempts * 2000,
    });
    expect(afterDead).toHaveLength(0);

    const peeked = await stub.peek({ status: "dead_lettered" });
    expect(peeked).toHaveLength(1);
  });

  it("a recovered event gets a freshly issued lease_id every time", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    const first = asClaim(await stub.claim(id, { now: NOW + 1, lease_duration_seconds: 1 }));
    const second = asClaim(await stub.claim(id, { now: NOW + 2001, lease_duration_seconds: 1 }));

    if (first.ok && second.ok) {
      expect(first.value.lease_id).not.toBe(second.value.lease_id);
    }
  });

  it("events with a future available_at are not leased", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    const claimed = asClaim(await stub.claim(id, { now: NOW + 1 }));
    expect(claimed.ok).toBe(true);
    if (claimed.ok) {
      await stub.retry(id, claimed.value.lease_id, 60, NOW + 1);
    }

    const during = await stub.listAvailable({ now: NOW + 2 });
    expect(during).toHaveLength(0);

    const after = await stub.listAvailable({ now: NOW + 61001 });
    expect(after).toHaveLength(1);
  });
});

// --- ack ---

describe("ack", () => {
  it("ack with the current lease_id transitions to completed", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const claimed = asClaim(await stub.claim(available[0]!.id, { now: NOW + 1 }));
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const ackResult = await stub.ack(claimed.value.id, claimed.value.lease_id, NOW + 2);
    expect(ackResult.ok).toBe(true);

    const peeked = await stub.peek({ status: "completed" });
    expect(peeked).toHaveLength(1);
  });

  it("rejects an ack with a mismatched lease_id without changing state", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const claimed = asClaim(await stub.claim(available[0]!.id, { now: NOW + 1 }));
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const result = await stub.ack(claimed.value.id, "lease_wrong", NOW + 2);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("lease_conflict");

    const peeked = await stub.peek({ status: "leased" });
    expect(peeked).toHaveLength(1);
  });

  it("rejects an ack with the old lease_id for an event re-leased after lease expiry", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    const first = asClaim(await stub.claim(id, { now: NOW + 1, lease_duration_seconds: 1 }));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const oldLeaseId = first.value.lease_id;

    const second = asClaim(await stub.claim(id, { now: NOW + 2001 }));
    expect(second.ok).toBe(true);
    if (!second.ok) return;

    const ackOld = await stub.ack(id, oldLeaseId, NOW + 2002);
    expect(ackOld.ok).toBe(false);

    const ackNew = await stub.ack(id, second.value.lease_id, NOW + 2002);
    expect(ackNew.ok).toBe(true);
  });

  it("errors on ack for a completed event", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const claimed = asClaim(await stub.claim(available[0]!.id, { now: NOW + 1 }));
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    await stub.ack(claimed.value.id, claimed.value.lease_id, NOW + 2);
    const result = await stub.ack(claimed.value.id, claimed.value.lease_id, NOW + 3);
    expect(result.ok).toBe(false);
  });

  it("errors on ack for a nonexistent event ID", async () => {
    const stub = getStub();
    const result = await stub.ack("evt_nonexistent", "lease_whatever");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("not_found");
  });

  it("rejects an ack after the lease expired even if nobody re-leased the event", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    const claimed = asClaim(await stub.claim(id, { now: NOW + 1, lease_duration_seconds: 1 }));
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    // No listAvailable / claim in between: the lease simply runs out
    const result = await stub.ack(id, claimed.value.lease_id, NOW + 2001);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("lease_conflict");

    expect(await stub.peek({ status: "completed" })).toHaveLength(0);
    // Reclaimed to pending, so it is deliverable again
    expect(await stub.listAvailable({ now: NOW + 2001 })).toHaveLength(1);
  });

  it("dead-letters instead of completing when an expired-lease ack arrives at max_attempts", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    let lastLeaseId = "";
    for (let i = 0; i < DEFAULTS.max_attempts; i++) {
      const claimed = asClaim(
        await stub.claim(id, { now: NOW + 1 + i * 2000, lease_duration_seconds: 1 }),
      );
      expect(claimed.ok).toBe(true);
      if (!claimed.ok) return;
      lastLeaseId = claimed.value.lease_id;
    }

    const result = await stub.ack(id, lastLeaseId, NOW + 1 + DEFAULTS.max_attempts * 2000);
    expect(result.ok).toBe(false);
    expect(await stub.peek({ status: "dead_lettered" })).toHaveLength(1);
    expect(await stub.peek({ status: "completed" })).toHaveLength(0);
  });
});

// --- retry ---

describe("retry", () => {
  it("retry returns the event to pending, updates available_at, and clears the lease", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const claimed = asClaim(await stub.claim(available[0]!.id, { now: NOW + 1 }));
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const retryResult = await stub.retry(claimed.value.id, claimed.value.lease_id, 30, NOW + 1);
    expect(retryResult.ok).toBe(true);

    const during = await stub.listAvailable({ now: NOW + 2 });
    expect(during).toHaveLength(0);

    const after = await stub.listAvailable({ now: NOW + 30002 });
    expect(after).toHaveLength(1);
  });

  it("retry clears the lease and does not increment attempts (already counted at claim)", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const claimed = asClaim(await stub.claim(available[0]!.id, { now: NOW + 1 }));
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    expect(claimed.value.attempts).toBe(1);

    const retryResult = await stub.retry(claimed.value.id, claimed.value.lease_id, 30, NOW + 1);
    expect(retryResult.ok).toBe(true);

    // The lease is cleared: an ack with the old lease_id is rejected
    const ackOld = await stub.ack(claimed.value.id, claimed.value.lease_id, NOW + 2);
    expect(ackOld.ok).toBe(false);

    // attempts is unchanged by the retry, and available_at = now + backoff
    const after = await stub.listAvailable({ now: NOW + 30001 });
    expect(after).toHaveLength(1);
    expect(after[0]!.attempts).toBe(1);
    expect(after[0]!.available_at).toBe(NOW + 1 + 30000);

    // The next claim increments attempts to 2 (i.e. the retry itself did not add one)
    const reclaimed = asClaim(await stub.claim(claimed.value.id, { now: NOW + 30001 }));
    expect(reclaimed.ok && reclaimed.value.attempts).toBe(2);
  });

  it("rejects a retry with a mismatched lease_id", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const claimed = asClaim(await stub.claim(available[0]!.id, { now: NOW + 1 }));
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const result = await stub.retry(claimed.value.id, "lease_wrong", 30, NOW + 1);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("lease_conflict");
  });

  it("rejects a retry after the lease expired even if nobody re-leased the event", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const available = await stub.listAvailable({ now: NOW + 1 });
    const id = available[0]!.id;

    const claimed = asClaim(await stub.claim(id, { now: NOW + 1, lease_duration_seconds: 1 }));
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;

    const result = await stub.retry(id, claimed.value.lease_id, 30, NOW + 2001);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("lease_conflict");

    // The rejected retry did not push available_at out by its backoff
    const after = await stub.listAvailable({ now: NOW + 2001 });
    expect(after).toHaveLength(1);
    expect(after[0]!.available_at).toBe(NOW);
  });

  it("retrying an event with attempts >= max_attempts makes it dead_lettered", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);

    for (let i = 0; i < DEFAULTS.max_attempts - 1; i++) {
      const t = NOW + 1 + i * 100000;
      const available = await stub.listAvailable({ now: t });
      expect(available.length).toBeGreaterThan(0);
      const claimed = asClaim(await stub.claim(available[0]!.id, { now: t }));
      expect(claimed.ok).toBe(true);
      if (!claimed.ok) return;
      await stub.retry(claimed.value.id, claimed.value.lease_id, 1, t);
    }

    const finalAvailable = await stub.listAvailable({ now: NOW + 1000000 });
    expect(finalAvailable.length).toBeGreaterThan(0);
    const finalClaim = asClaim(await stub.claim(finalAvailable[0]!.id, { now: NOW + 1000000 }));
    expect(finalClaim.ok).toBe(true);
    if (!finalClaim.ok) return;
    const finalValue = finalClaim.value;

    const retryResult = await stub.retry(finalValue.id, finalValue.lease_id, 1, NOW + 1000000);
    expect(retryResult.ok).toBe(true);

    const dead = await stub.peek({ status: "dead_lettered" });
    expect(dead).toHaveLength(1);

    const available = await stub.listAvailable({ now: NOW + 2000000 });
    expect(available).toHaveLength(0);
  });
});

// --- getEvent ---

describe("getEvent", () => {
  it("returns one event's metadata by id, without the payload", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const id = (await stub.peek({}))[0]!.id;

    const event = await stub.getEvent(id);
    expect(event).not.toBeNull();
    expect(event!.id).toBe(id);
    expect(event!.source_event_id).toBe("delivery-001");
    expect(event).not.toHaveProperty("payload");

    // Reading does not change the state
    expect((await stub.listAvailable({ now: NOW + 1 }))[0]!.status).toBe("pending");
  });

  it("returns null for an unknown id", async () => {
    const stub = getStub();
    expect(await stub.getEvent("evt_nonexistent")).toBeNull();
  });

  it("finds an event in any status, not just pending", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);
    const id = (await stub.listAvailable({ now: NOW + 1 }))[0]!.id;

    const claimed = asClaim(await stub.claim(id, { now: NOW + 1 }));
    expect(claimed.ok).toBe(true);
    if (!claimed.ok) return;
    expect((await stub.getEvent(id))?.status).toBe("leased");

    await stub.ack(id, claimed.value.lease_id, NOW + 2);
    expect((await stub.getEvent(id))?.status).toBe("completed");
  });

  // The reason this method exists: peek is a bounded window ordered by received_at
  // ascending, so filtering it client-side can only ever find the oldest N.
  it("finds an event a bounded peek window cannot reach", async () => {
    const stub = getStub();
    const WINDOW = 5;
    for (let i = 0; i < WINDOW + 3; i++) {
      await stub.enqueue(makeEnvelope({ source_event_id: `depth-${i}` }), NOW + i);
    }

    const window = await stub.peek({ max: WINDOW });
    expect(window).toHaveLength(WINDOW);
    const newest = (await stub.peek({}))!.at(-1)!;
    expect(window.some((e) => e.id === newest.id)).toBe(false);

    const found = await stub.getEvent(newest.id);
    expect(found?.source_event_id).toBe(`depth-${WINDOW + 2}`);
  });
});

// --- retention ---

// The alarm handler uses the real Date.now(), so "old" events are enqueued with
// an injected timestamp beyond retention_seconds in the past.
const oldTimestamp = () => Date.now() - DEFAULTS.retention_seconds * 1000 - 60_000;

const grantExpiredLease = async (
  stub: DurableObjectStub<InboxDO>,
  start: number,
  grants: number,
) => {
  const { event_id: id } = await stub.enqueue(makeEnvelope(), start);
  for (let i = 0; i < grants; i++) {
    expect((await stub.claim(id, { now: start + i * 1000, lease_duration_seconds: 1 })).ok).toBe(
      true,
    );
  }
  return id;
};

const named = (name: string): DurableObjectStub<InboxDO> =>
  env.INBOX.get(env.INBOX.idFromName(name));
const control = (): DurableObjectStub<InboxDO> => named("default");
const ageSeconds = (seconds: number) => Date.now() - seconds * 1000 - 60_000;

/** A namespace whose default inbox fails every definition read. */
const unreachableNamespace = () => ({
  idFromName: (name: string) => env.INBOX.idFromName(name),
  get: () => ({
    getInboxDefinition: async () => {
      throw new Error("default inbox unreachable (test)");
    },
  }),
});

describe("retention", () => {
  it.each([1, DEFAULTS.max_attempts])(
    "deletes expired old leases after %i grants without polling",
    async (grants) => {
      const stub = getStub();
      const id = await grantExpiredLease(stub, oldTimestamp(), grants);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await stub.getEvent(id)).toBeNull();
      expect(
        await runInDurableObject(
          stub,
          (_, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM event_payloads").one().n,
        ),
      ).toBe(0);
      expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeNull();
    },
  );
  it.each([
    [1, "pending"],
    [DEFAULTS.max_attempts, "dead_lettered"],
  ] as const)("recovers fresh expired leases after %i grants to %s", async (grants, status) => {
    const stub = getStub();
    const id = await grantExpiredLease(stub, Date.now() - 60000, grants);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(
      await runInDurableObject(stub, (_, state) =>
        state.storage.sql
          .exec("SELECT status, lease_id, lease_expires_at FROM events WHERE id = ?", id)
          .one(),
      ),
    ).toEqual({ status, lease_id: null, lease_expires_at: null });
    expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).not.toBeNull();
  });

  it("applies the inbox's declared retention_seconds", async () => {
    const stub = named("retention-long");
    const { event_id: kept } = await stub.enqueue(
      makeEnvelope({ source_event_id: "kept" }),
      ageSeconds(DEFAULTS.retention_seconds),
    );
    const { event_id: gone } = await stub.enqueue(
      makeEnvelope({ source_event_id: "gone" }),
      ageSeconds(172800),
    );
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getEvent(kept)).not.toBeNull();
    expect(await stub.getEvent(gone)).toBeNull();
  });

  it("uses the default retention for an undeclared inbox", async () => {
    const stub = named("retention-undeclared");
    const { event_id: id } = await stub.enqueue(
      makeEnvelope({ source_event_id: "old" }),
      ageSeconds(DEFAULTS.retention_seconds),
    );
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getEvent(id)).toBeNull();
  });

  it("applies a retention_seconds written to the definitions from the next pass", async () => {
    const stub = named("retention-applied");
    const { event_id: id } = await stub.enqueue(
      makeEnvelope({ source_event_id: "old" }),
      ageSeconds(DEFAULTS.retention_seconds),
    );
    const put = await control().putInboxDefinition("retention-applied", null, {
      subscribe: [],
      retention_seconds: 172800,
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getEvent(id)).not.toBeNull();

    const revision = put.ok ? put.value.revision : null;
    await control().putInboxDefinition("retention-applied", revision, { subscribe: [] });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.getEvent(id)).toBeNull();
  });

  it("keeps the next pass scheduled and deletes nothing when the default inbox cannot be read", async () => {
    const stub = named("retention-unreachable");
    const { event_id: id } = await stub.enqueue(
      makeEnvelope({ source_event_id: "old" }),
      ageSeconds(DEFAULTS.retention_seconds),
    );
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { env: Record<string, unknown> }).env = {
        INBOX: unreachableNamespace(),
      };
    });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    error.mockRestore();
    expect(await stub.getEvent(id)).not.toBeNull();
    expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).not.toBeNull();
  });

  it("reads the default inbox's own definition without a Durable Object call", async () => {
    const stub = control();
    await stub.getRouting(null); // initialize before the namespace is taken away
    const { event_id: id } = await stub.enqueue(
      makeEnvelope({ source_event_id: "default-old" }),
      ageSeconds(DEFAULTS.retention_seconds),
    );
    const original = await runInDurableObject(stub, (instance) => {
      const target = instance as unknown as { env: Record<string, unknown> };
      const bindings = target.env;
      target.env = { ...bindings, INBOX: unreachableNamespace() };
      return bindings;
    });

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { env: Record<string, unknown> }).env = original;
    });
    expect(await stub.getEvent(id)).toBeNull();
  });

  it("deletes pending events past retention_seconds from both events and event_payloads", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope({ source_event_id: "ret-old" }), oldTimestamp());
    await stub.enqueue(makeEnvelope({ source_event_id: "ret-new" }), Date.now());

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const peeked = await stub.peek({});
    expect(peeked.map((e) => e.source_event_id)).toEqual(["ret-new"]);

    // The payload row of the deleted event is removed as well
    const payloadCount = await runInDurableObject(stub, (_instance, state) =>
      Number(state.storage.sql.exec("SELECT COUNT(*) AS cnt FROM event_payloads").one().cnt),
    );
    expect(payloadCount).toBe(1);
  });

  it("does not delete leased events during retention cleanup", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope({ source_event_id: "ret-leased" }), oldTimestamp());
    const available = await stub.listAvailable({ now: Date.now() });
    const claimed = asClaim(
      await stub.claim(available[0]!.id, { now: Date.now(), lease_duration_seconds: 3600 }),
    );
    expect(claimed.ok).toBe(true);

    await runDurableObjectAlarm(stub);

    const leased = await stub.peek({ status: "leased" });
    expect(leased).toHaveLength(1);
    expect(leased[0]!.source_event_id).toBe("ret-leased");
  });

  it("runs retention deletion via the DO alarm without any incoming request", async () => {
    const stub = getStub();
    // enqueue schedules the alarm itself; no consumer request is made afterwards
    await stub.enqueue(makeEnvelope({ source_event_id: "ret-alarm" }), oldTimestamp());

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const peeked = await stub.peek({});
    expect(peeked).toHaveLength(0);
  });

  it("schedules the alarm on the first enqueue", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope({ source_event_id: "ret-arm" }), Date.now());

    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });

  it("leaves a pending alarm's scheduled time alone on a later enqueue", async () => {
    const stub = getStub();
    // A Durable Object has one alarm and setAlarm replaces it, so rescheduling per
    // enqueue let a steady arrival rate defer retention forever.
    const scheduled = Date.now() + 60 * 60 * 1000;
    await runInDurableObject(stub, (_instance, state) => state.storage.setAlarm(scheduled));

    await stub.enqueue(makeEnvelope({ source_event_id: "ret-no-push" }), Date.now());

    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).toBe(scheduled);
  });

  it("schedules the next pass when events remain after the alarm runs", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope({ source_event_id: "ret-keep" }), Date.now());

    await runDurableObjectAlarm(stub);

    expect(await stub.peek({})).toHaveLength(1);
    const alarm = await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
  });

  it("logs the deletion count when retention deletes events", async () => {
    const spy = vi.spyOn(console, "log");
    const stub = getStub();
    await stub.enqueue(makeEnvelope({ source_event_id: "ret-log-1" }), oldTimestamp());
    await stub.enqueue(makeEnvelope({ source_event_id: "ret-log-2" }), oldTimestamp());

    await runDurableObjectAlarm(stub);

    const line = spy.mock.calls
      .map((args) => String(args[0]))
      .find((s) => s.includes("retention_cleanup"));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line!) as { deleted_count: number };
    expect(parsed.deleted_count).toBe(2);
    spy.mockRestore();
  });
});

// --- peek ---

describe("peek", () => {
  it("peek does not change event state", async () => {
    const stub = getStub();
    await stub.enqueue(makeEnvelope(), NOW);

    await stub.peek({});
    await stub.peek({});

    const available = await stub.listAvailable({ now: NOW + 1 });
    expect(available).toHaveLength(1);
    expect(available[0]!.status).toBe("pending");
  });
});

// --- inbox definition RPCs (architecture.md §3.1) ---

describe("inbox definition RPCs", () => {
  const definition = { subscribe: [{ source: "github", event_types: ["push.*"] }] };

  it("serve the definitions the default inbox initialized from the Worker's binding", async () => {
    expect(await control().getInboxDefinition("retention-long")).toEqual({
      revision: 1,
      definition: { subscribe: [], retention_seconds: 172800 },
    });
    const list = await control().listInboxDefinitions();
    expect(Object.keys(list.inboxes)).toEqual(
      expect.arrayContaining(["default", "retention-long"]),
    );
  });

  it("write and delete one inbox's definition", async () => {
    const put = await control().putInboxDefinition("rpc-roundtrip", null, definition);
    expect(put).toMatchObject({ ok: true, value: { changed: true } });
    expect(await control().getInboxDefinition("rpc-roundtrip")).toMatchObject({ definition });

    const deleted = await control().deleteInboxDefinition("rpc-roundtrip");
    expect(deleted).toMatchObject({ ok: true });
    expect(await control().getInboxDefinition("rpc-roundtrip")).toBeNull();
  });

  it("return the secret and the routing snapshot together for ingress", async () => {
    const before = await control().getIngressContext("sentry", null);
    expect(before.encryptedSecret).toBeNull();

    await control().saveWebhookSecret("sentry", "encrypted-secret");
    const { revision } = await control().getRouting(null);
    expect(await control().getIngressContext("sentry", revision)).toEqual({
      encryptedSecret: "encrypted-secret",
      routing: { revision },
    });
  });

  it.each([
    ["a named inbox", () => named("not-the-control-inbox")],
    ["an unnamed one", getStub],
  ])("throw in the Durable Object of %s and leave nothing there", async (_label, stubOf) => {
    const stub = stubOf();
    // `async` hands `expect` a native promise: inspecting the RPC promise itself would
    // send pipelined calls for every property read, each one an unhandled rejection.
    const calls: Array<() => Promise<unknown>> = [
      async () => stub.getIngressContext("github", null),
      async () => stub.getRouting(null),
      async () => stub.getInboxDefinition("default"),
      async () => stub.listInboxDefinitions(),
      async () => stub.putInboxDefinition("default", 1, definition),
      async () => stub.deleteInboxDefinition("default"),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toThrow(/default inbox's Durable Object/);
    }

    const keys = await runInDurableObject(stub, async (_, state) => [
      ...(await state.storage.list({ prefix: "routing:" })).keys(),
    ]);
    expect(keys).toEqual([]);
  });
});

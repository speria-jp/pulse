/**
 * Testcases: docs/specs/testcases/inbox-store.md §Inbox definitions
 *
 * The store runs inside a fresh Durable Object per test, against its real storage, with
 * the `ROUTING_CONFIG` binding passed in: the binding is what initialization reads, and
 * the Worker's own binding is fixed for every Durable Object of a test run.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { InboxConfig } from "@pulse/shared";
import { InboxDefinitionStore } from "./inbox-definitions.js";
import type { InboxDO } from "./inbox-do.js";
import { sourceAdapters } from "./registry.js";

const WEEKLY = { cron: "0 0 * * 1", timezone: "UTC" as const };
const GITHUB_ALL = { source: "github", event_types: ["*"] };

const BINDING = JSON.stringify({
  inboxes: {
    default: { subscribe: [GITHUB_ALL] },
    routine: { retention_seconds: 604800, schedules: { weekly_report: WEEKLY } },
  },
});

const DEFAULT_DEFINITION: InboxConfig = { subscribe: [GITHUB_ALL] };
const ROUTINE_DEFINITION: InboxConfig = {
  subscribe: [],
  retention_seconds: 604800,
  schedules: { weekly_report: WEEKLY },
};

const freshStub = (): DurableObjectStub<InboxDO> => env.INBOX.get(env.INBOX.newUniqueId());

/** Runs `run` against a store over the storage of `stub`'s Durable Object. */
const withStore = <R>(
  binding: unknown,
  run: (store: InboxDefinitionStore, storage: DurableObjectStorage) => Promise<R>,
  stub: DurableObjectStub<InboxDO> = freshStub(),
): Promise<R> =>
  runInDurableObject(stub, (_instance, state) =>
    run(new InboxDefinitionStore(state.storage, binding), state.storage),
  );

const schedulesNamed = (count: number): Record<string, typeof WEEKLY> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`job_${i}`, WEEKLY]));

describe("initialization", () => {
  it("writes each inbox of the binding with revision 1", async () => {
    const list = await withStore(BINDING, (store) => store.list());

    expect(list).toEqual({
      revision: 1,
      inboxes: {
        default: { revision: 1, definition: DEFAULT_DEFINITION },
        routine: { revision: 1, definition: ROUTINE_DEFINITION },
      },
    });
  });

  it("writes the implicit default without a binding", async () => {
    const list = await withStore(undefined, (store) => store.list());

    expect(list).toEqual({
      revision: 1,
      inboxes: {
        default: {
          revision: 1,
          definition: {
            subscribe: Object.keys(sourceAdapters).map((source) => ({
              source,
              event_types: ["*"],
            })),
          },
        },
      },
    });
  });

  it.each([
    ["invalid JSON", "{not json"],
    ["a configuration the schema rejects", JSON.stringify({ inboxes: { "a/b": {} } })],
  ])("initializes nothing from a binding with %s", async (_label, broken) => {
    const stub = freshStub();

    await expect(withStore(broken, (store) => store.routing(null), stub)).rejects.toThrow();

    expect(
      await withStore(broken, async (_store, storage) => [...(await storage.list()).keys()], stub),
    ).toEqual([]);
    const list = await withStore(BINDING, (store) => store.list(), stub);
    expect(Object.keys(list.inboxes)).toEqual(["default", "routine"]);
  });

  it("ignores the binding once initialized, also in a fresh store", async () => {
    const stub = freshStub();
    await withStore(BINDING, (store) => store.list(), stub);

    const other = JSON.stringify({ inboxes: { other: {} } });
    const list = await withStore(other, (store) => store.list(), stub);

    expect(Object.keys(list.inboxes)).toEqual(["default", "routine"]);
  });
});

describe("routing snapshot", () => {
  it("sends the configuration unless the caller holds the current revision", async () => {
    const [none, other, current] = await withStore(BINDING, async (store) => [
      await store.routing(null),
      await store.routing(7),
      await store.routing(1),
    ]);

    expect(none).toEqual({ revision: 1, config: expect.any(String) });
    expect(JSON.parse((none as { config: string }).config)).toEqual({
      inboxes: { default: DEFAULT_DEFINITION, routine: ROUTINE_DEFINITION },
    });
    expect(other).toEqual(none);
    expect(current).toEqual({ revision: 1 });
  });
});

describe("put", () => {
  const ORCA: InboxConfig = { subscribe: [{ source: "github", event_types: ["pull_request.*"] }] };

  it("creates an inbox at the next instance revision when none is expected", async () => {
    const [result, entry, snapshot] = await withStore(BINDING, async (store) => [
      await store.put("orca-router", null, ORCA),
      await store.get("orca-router"),
      await store.routing(1),
    ]);

    expect(result).toEqual({
      ok: true,
      value: { revision: 2, changed: true, schedule_count_before: 1, schedule_count_after: 1 },
    });
    expect(entry).toEqual({ revision: 2, definition: ORCA });
    expect(snapshot).toEqual({ revision: 2, config: expect.stringContaining('"orca-router"') });
  });

  it("replaces the whole definition when the inbox's revision is expected", async () => {
    const [result, entry] = await withStore(BINDING, async (store) => [
      await store.put("routine", 1, ORCA),
      await store.get("routine"),
    ]);

    expect(result).toEqual({
      ok: true,
      value: { revision: 2, changed: true, schedule_count_before: 1, schedule_count_after: 0 },
    });
    expect(entry).toEqual({ revision: 2, definition: ORCA });
  });

  it.each([
    ["a stale revision", "routine", 2],
    ["null for an existing inbox", "routine", null],
    ["a revision for a missing inbox", "missing", 1],
  ] as const)("returns conflict for %s and writes nothing", async (_label, name, expected) => {
    const [result, list] = await withStore(BINDING, async (store) => [
      await store.put(name, expected, ORCA),
      await store.list(),
    ]);

    expect(result).toEqual({ ok: false, error: { code: "conflict", message: expect.any(String) } });
    expect(list.revision).toBe(1);
    expect(list.inboxes["routine"]).toEqual({ revision: 1, definition: ROUTINE_DEFINITION });
    expect(list.inboxes["missing"]).toBeUndefined();
  });

  it("compares revisions per inbox, so another inbox's write does not conflict", async () => {
    const [first, second] = await withStore(BINDING, async (store) => [
      await store.put("default", 1, ORCA),
      await store.put("routine", 1, ORCA),
    ]);

    expect(first.ok && first.value.revision).toBe(2);
    expect(second.ok && second.value.revision).toBe(3);
  });

  it("writes nothing for the definition already stored, whatever its key order", async () => {
    const reordered = {
      schedules: { weekly_report: { timezone: "UTC" as const, cron: "0 0 * * 1" } },
      retention_seconds: 604800,
      subscribe: [],
    };
    const [unchanged, stale, list] = await withStore(BINDING, async (store) => [
      await store.put("routine", 1, reordered),
      await store.put("routine", 5, reordered),
      await store.list(),
    ]);

    expect(unchanged).toEqual({
      ok: true,
      value: { revision: 1, changed: false, schedule_count_before: 1, schedule_count_after: 1 },
    });
    expect(stale).toEqual({ ok: false, error: { code: "conflict", message: expect.any(String) } });
    expect(list.revision).toBe(1);
  });

  it("keeps the instance at 50 schedules or fewer", async () => {
    const [atLimit, overLimit, list] = await withStore(BINDING, async (store) => [
      await store.put("many", null, { subscribe: [], schedules: schedulesNamed(49) }),
      await store.put("one-more", null, { subscribe: [], schedules: schedulesNamed(1) }),
      await store.list(),
    ]);

    expect(atLimit).toEqual({
      ok: true,
      value: { revision: 2, changed: true, schedule_count_before: 1, schedule_count_after: 50 },
    });
    expect(overLimit).toEqual({
      ok: false,
      error: { code: "invalid_request", message: expect.stringContaining("50") },
    });
    expect(list.revision).toBe(2);
    expect(list.inboxes["one-more"]).toBeUndefined();
  });
});

describe("delete", () => {
  it("removes the inbox at the next instance revision", async () => {
    const [result, entry, again] = await withStore(BINDING, async (store) => [
      await store.delete("routine"),
      await store.get("routine"),
      await store.delete("routine"),
    ]);

    expect(result).toEqual({
      ok: true,
      value: { revision: 2, schedule_count_before: 1, schedule_count_after: 0 },
    });
    expect(entry).toBeNull();
    expect(again).toEqual({
      ok: false,
      error: { code: "not_found", message: expect.any(String) },
    });
  });
});

describe("reads", () => {
  it("does not resolve inherited keys", async () => {
    const [entry, deleted] = await withStore(BINDING, async (store) => [
      await store.get("constructor"),
      await store.delete("constructor"),
    ]);

    expect(entry).toBeNull();
    expect(deleted.ok).toBe(false);
  });

  it("throws on a stored definition that does not validate", async () => {
    const stub = freshStub();
    await withStore(
      BINDING,
      async (store, storage) => {
        await store.list();
        await storage.put("routing:inbox:default", { revision: 1, definition: { subscribe: "x" } });
      },
      stub,
    );

    await expect(withStore(BINDING, (store) => store.routing(null), stub)).rejects.toThrow();
  });
});

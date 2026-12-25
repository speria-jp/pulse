/**
 * The instance's inbox definitions, kept in the `default` inbox's Durable Object storage
 * (architecture.md §3.1). `InboxDO` holds one store and exposes it through its RPC
 * methods; nothing else touches these keys.
 *
 * Storage keys:
 *   routing:initialized  — true once initialization has run
 *   routing:revision     — the instance revision, +1 on every write
 *   routing:inbox:{name} — { revision, definition }, the revision of the inbox's last write
 */
import { z } from "zod";
import {
  countSchedules,
  InboxConfigSchema,
  InboxDefinitionEntrySchema,
  InboxNameSchema,
  MAX_SCHEDULES,
  RoutingConfigSchema,
  sameInboxDefinition,
  type InboxConfig,
  type InboxDefinitionEntry,
  type InboxDefinitionListResponse,
  type RoutingConfig,
  type Schedule,
} from "@pulse/shared";
import type { DOResult } from "./inbox-do.js";
import { sourceAdapters } from "./registry.js";

/** The inbox whose Durable Object holds the definitions (architecture.md §2). */
export const CONTROL_INBOX = "default";

const INITIALIZED_KEY = "routing:initialized";
const REVISION_KEY = "routing:revision";
const INBOX_KEY_PREFIX = "routing:inbox:";

const inboxKey = (name: string): string => `${INBOX_KEY_PREFIX}${name}`;

const RevisionSchema = z.number().int().positive();

/**
 * What a reader receives: the body only when it does not hold `revision` already, so a
 * reader parses each revision once (architecture.md §3.1). `config` is the whole
 * routing configuration as JSON.
 */
export type RoutingSnapshot = { revision: number } | { revision: number; config: string };

export type PutInboxDefinitionResult = {
  revision: number;
  changed: boolean;
  schedule_count_before: number;
  schedule_count_after: number;
};

export type DeleteInboxDefinitionResult = {
  revision: number;
  schedule_count_before: number;
  schedule_count_after: number;
};

/**
 * An inbox definition as Durable Object RPC carries it. The stub types cannot map the
 * recursive JSON type of a schedule's `data` (tsc stops with TS2589), and they turn
 * `unknown` into `never`, so `data` crosses as "any value but undefined". A stored
 * definition is assignable to this as is; a reader that passes a definition on parses
 * it with the shared schemas first.
 */
export type RpcInboxConfig = Omit<InboxConfig, "schedules"> & {
  schedules?: Record<string, Omit<Schedule, "data"> & { data?: NonNullable<unknown> | null }>;
};

export type RpcInboxDefinitionEntry = { revision: number; definition: RpcInboxConfig };

export type RpcInboxDefinitionList = {
  revision: number;
  inboxes: Record<string, RpcInboxDefinitionEntry>;
};

type Loaded = InboxDefinitionListResponse & { config: string };

const scheduleCount = (inboxes: Record<string, InboxDefinitionEntry>): number =>
  countSchedules({
    inboxes: Object.fromEntries(
      Object.entries(inboxes).map(([name, entry]) => [name, entry.definition]),
    ),
  });

const schedulesOf = (definition: InboxConfig | undefined): number =>
  Object.keys(definition?.schedules ?? {}).length;

/**
 * The definitions an uninitialized instance starts from. A binding that does not parse
 * throws, so nothing is initialized from it and the read fails loudly.
 */
const initialRouting = (binding: unknown): RoutingConfig => {
  if (binding === undefined || binding === "") {
    // The implicit default: `default` subscribes to everything every registered source sends
    return RoutingConfigSchema.parse({
      inboxes: {
        [CONTROL_INBOX]: {
          subscribe: Object.keys(sourceAdapters).map((source) => ({
            source,
            event_types: ["*"],
          })),
        },
      },
    });
  }
  if (typeof binding !== "string") {
    throw new Error("ROUTING_CONFIG must be a JSON string");
  }
  return RoutingConfigSchema.parse(JSON.parse(binding));
};

export class InboxDefinitionStore {
  private readonly storage: DurableObjectStorage;
  private readonly binding: unknown;
  // Dropped on every write. The Durable Object is single-threaded and the only writer of
  // these keys, so the copy cannot go stale between writes.
  private loaded: Loaded | null = null;

  constructor(storage: DurableObjectStorage, binding: unknown) {
    this.storage = storage;
    this.binding = binding;
  }

  async routing(knownRevision: number | null): Promise<RoutingSnapshot> {
    const { revision, config } = await this.load();
    return knownRevision === revision ? { revision } : { revision, config };
  }

  async get(name: string): Promise<InboxDefinitionEntry | null> {
    const { inboxes } = await this.load();
    return Object.hasOwn(inboxes, name) ? inboxes[name]! : null;
  }

  async list(): Promise<InboxDefinitionListResponse> {
    const { revision, inboxes } = await this.load();
    return { revision, inboxes };
  }

  /**
   * Creates or replaces one inbox's definition. The compare-and-swap comes first, so a
   * stale `expectedRevision` is a conflict even when the definition is unchanged.
   */
  async put(
    name: string,
    expectedRevision: number | null,
    definition: InboxConfig,
  ): Promise<DOResult<PutInboxDefinitionResult>> {
    InboxNameSchema.parse(name);
    const parsed = InboxConfigSchema.parse(definition);
    const { revision, inboxes } = await this.load();
    const current = Object.hasOwn(inboxes, name) ? inboxes[name]! : null;

    if ((current?.revision ?? null) !== expectedRevision) {
      return {
        ok: false,
        error: {
          code: "conflict",
          message: "the inbox definition changed since expected_revision was read",
        },
      };
    }

    const before = scheduleCount(inboxes);
    if (current !== null && sameInboxDefinition(current.definition, parsed)) {
      return {
        ok: true,
        value: {
          revision: current.revision,
          changed: false,
          schedule_count_before: before,
          schedule_count_after: before,
        },
      };
    }

    const after = before - schedulesOf(current?.definition) + schedulesOf(parsed);
    if (after > MAX_SCHEDULES) {
      return {
        ok: false,
        error: {
          code: "invalid_request",
          message: `at most ${MAX_SCHEDULES} schedules may be declared across all inboxes`,
        },
      };
    }

    const next = revision + 1;
    await this.storage.put({
      [inboxKey(name)]: { revision: next, definition: parsed },
      [REVISION_KEY]: next,
    });
    this.loaded = null;
    return {
      ok: true,
      value: {
        revision: next,
        changed: true,
        schedule_count_before: before,
        schedule_count_after: after,
      },
    };
  }

  /** Deletes one inbox's definition. No compare-and-swap: deleting is an explicit act. */
  async delete(name: string): Promise<DOResult<DeleteInboxDefinitionResult>> {
    const { revision, inboxes } = await this.load();
    if (!Object.hasOwn(inboxes, name)) {
      return { ok: false, error: { code: "not_found", message: "the inbox is not declared" } };
    }

    const before = scheduleCount(inboxes);
    const next = revision + 1;
    await this.storage.transaction(async (txn) => {
      await txn.delete(inboxKey(name));
      await txn.put(REVISION_KEY, next);
    });
    this.loaded = null;
    return {
      ok: true,
      value: {
        revision: next,
        schedule_count_before: before,
        schedule_count_after: before - schedulesOf(inboxes[name]!.definition),
      },
    };
  }

  private async load(): Promise<Loaded> {
    if (this.loaded !== null) return this.loaded;
    await this.initialize();

    // Storage is external input (conventions.md §2): a value that does not validate
    // fails the read rather than routing by it.
    const revision = RevisionSchema.parse(await this.storage.get(REVISION_KEY));
    const stored = await this.storage.list({ prefix: INBOX_KEY_PREFIX });
    const inboxes = Object.fromEntries(
      [...stored].map(([key, value]) => [
        InboxNameSchema.parse(key.slice(INBOX_KEY_PREFIX.length)),
        InboxDefinitionEntrySchema.parse(value),
      ]),
    );
    const config = JSON.stringify({
      inboxes: Object.fromEntries(
        Object.entries(inboxes).map(([name, entry]) => [name, entry.definition]),
      ),
    });
    this.loaded = { revision, inboxes, config };
    return this.loaded;
  }

  /** Runs once per instance (architecture.md §3.1); the binding is never read again. */
  private async initialize(): Promise<void> {
    if ((await this.storage.get(INITIALIZED_KEY)) === true) return;
    const routing = initialRouting(this.binding);
    await this.storage.transaction(async (txn) => {
      for (const [name, definition] of Object.entries(routing.inboxes)) {
        await txn.put(inboxKey(name), { revision: 1, definition });
      }
      await txn.put(REVISION_KEY, 1);
      await txn.put(INITIALIZED_KEY, true);
    });
  }
}

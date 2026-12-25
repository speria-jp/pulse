/**
 * This isolate's view of the instance's inbox definitions (architecture.md §3.1).
 *
 * They answer two questions that have to agree: *where does this event go* (ingress)
 * and *does this inbox exist* (consumer API). They live together because disagreeing is
 * the failure mode — a name only one side accepts is either an inbox nothing writes to
 * or an inbox nothing can read.
 *
 * The definitions are held by the default inbox's Durable Object. The isolate keeps the
 * last revision it received, so the Durable Object sends, and the isolate parses, each
 * revision once.
 */
import { INBOX_NAME_MAX_LENGTH, RoutingConfigSchema, type RoutingConfig } from "@pulse/shared";
import type { InboxDO } from "./inbox-do.js";
import { CONTROL_INBOX, type RoutingSnapshot } from "./inbox-definitions.js";

/** The 400 message for a name that fails `InboxNameSchema`, which it does not echo. */
export const INVALID_INBOX_NAME_MESSAGE =
  `inbox must be at most ${INBOX_NAME_MAX_LENGTH} characters of letters, digits, ` +
  `hyphen, or underscore, and start with a letter or digit`;

/** The definitions this isolate last received, and when. */
export type CachedRouting = { revision: number; config: RoutingConfig; fetchedAt: number };

let held: CachedRouting | null = null;

/** The default inbox's Durable Object, which holds the definitions (architecture.md §2). */
export const controlStub = (
  namespace: DurableObjectNamespace<InboxDO>,
): DurableObjectStub<InboxDO> => namespace.get(namespace.idFromName(CONTROL_INBOX));

/** What this isolate holds, or null before its first read. */
export const cachedRouting = (): CachedRouting | null => held;

/**
 * The routing configuration a snapshot stands for, which then becomes what this isolate
 * holds. `base` is what the caller held when it sent its known revision: a snapshot
 * without a body means that revision is still current. Taking it from the caller rather
 * than from the cache keeps a concurrent request that replaced the cache in between from
 * failing this one.
 *
 * Throws on a body that does not parse, or on a bodiless snapshot for a revision `base`
 * does not hold. Either means broken definitions or a broken Durable Object, and a
 * loud 500 is the signal we want (architecture.md §3.1).
 */
export const acceptRoutingSnapshot = (
  base: CachedRouting | null,
  snapshot: RoutingSnapshot,
  now: number,
): RoutingConfig => {
  if ("config" in snapshot) {
    const config = RoutingConfigSchema.parse(JSON.parse(snapshot.config));
    held = { revision: snapshot.revision, config, fetchedAt: now };
    return config;
  }
  if (base === null || base.revision !== snapshot.revision) {
    throw new Error(`routing revision ${snapshot.revision} arrived without its definitions`);
  }
  held = { ...base, fetchedAt: now };
  return base.config;
};

/**
 * The current definitions, for the cron tick and the manual trigger, which act on what
 * is declared now (architecture.md §3.2). Unlike the consumer API they do not trust the
 * cache for any time: every call asks the default DO, naming the revision this isolate
 * holds, so a write is seen at once while an unchanged revision is neither sent nor
 * parsed again. Throws when they cannot be read.
 */
export const readCurrentRouting = async (
  namespace: DurableObjectNamespace<InboxDO>,
  now: number,
): Promise<RoutingConfig> => {
  const base = held;
  const snapshot = await controlStub(namespace).getRouting(base?.revision ?? null);
  return acceptRoutingSnapshot(base, snapshot, now);
};

/** How long the consumer API trusts a cached "declared" (architecture.md §3.1). */
export const ROUTING_CACHE_TTL_MS = 60_000;

/**
 * Whether the inbox definitions declare this inbox, for the consumer API.
 *
 * A declared name is answered from the cache for `ROUTING_CACHE_TTL_MS`. An expired
 * cache, or a name the cache does not declare, is checked with the default DO first:
 * caching a "no" would refuse an inbox declared a moment ago, and `pulse listen` exits
 * on 404. So only a deletion waits out the TTL.
 *
 * `Object.hasOwn` rather than an index lookup: the names are caller-supplied, and
 * `inboxes["constructor"]` is truthy on any plain object.
 */
export const isDeclaredInbox = async (
  namespace: DurableObjectNamespace<InboxDO>,
  name: string,
  now: number,
): Promise<boolean> => {
  const base = held;
  if (
    base !== null &&
    now - base.fetchedAt < ROUTING_CACHE_TTL_MS &&
    Object.hasOwn(base.config.inboxes, name)
  ) {
    return true;
  }
  const snapshot = await controlStub(namespace).getRouting(base?.revision ?? null);
  return Object.hasOwn(acceptRoutingSnapshot(base, snapshot, now).inboxes, name);
};

/** Forgets what this isolate holds, so that one test's cache does not answer the next. */
export const resetRoutingCache = (): void => {
  held = null;
};

import { DurableObject } from "cloudflare:workers";
import { DEFAULTS } from "@pulse/shared";
import type {
  Envelope,
  LeasedEvent,
  EventStatus,
  GithubOwnerType,
  InboxConfig,
} from "@pulse/shared";
import { timingSafeEqual } from "./auth.js";
import {
  CONTROL_INBOX,
  InboxDefinitionStore,
  type DeleteInboxDefinitionResult,
  type PutInboxDefinitionResult,
  type RoutingSnapshot,
  type RpcInboxDefinitionEntry,
  type RpcInboxDefinitionList,
} from "./inbox-definitions.js";
import { controlStub } from "./routing.js";

const INIT_SQL = `
CREATE TABLE IF NOT EXISTS events (
  id                TEXT PRIMARY KEY,
  source            TEXT NOT NULL,
  source_event_id   TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  received_at       INTEGER NOT NULL,
  available_at      INTEGER NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'leased', 'completed', 'dead_lettered')),
  lease_id          TEXT,
  lease_expires_at  INTEGER,
  attempts          INTEGER NOT NULL DEFAULT 0,
  subject           TEXT NOT NULL,
  UNIQUE(source, source_event_id)
);
CREATE INDEX IF NOT EXISTS events_pull
ON events(status, available_at, received_at);
CREATE TABLE IF NOT EXISTS event_payloads (
  event_id  TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  payload   TEXT NOT NULL
);
`;

/**
 * DO storage key holding this inbox's name, the alarm's fallback when `ctx.id.name`
 * is absent there (alarms armed before the platform carried names, and alarms re-armed
 * from those). The name is captured from an enqueue, which always arrives through
 * `idFromName(inbox)`.
 */
const INBOX_NAME_KEY = "inbox_name";

// How often the retention pass runs (architecture.md §4.6).
const RETENTION_INTERVAL_MS = 5 * 60 * 1000;

const generateId = (): string => `evt_${crypto.randomUUID().replace(/-/g, "")}`;
const generateLeaseId = (): string => `lease_${crypto.randomUUID().replace(/-/g, "")}`;

// DO RPC can only serialize plain values.
// Class instances (neverthrow's Result, Error subclasses) cannot cross the boundary,
// so return a discriminated union { ok, value/error }. The hono handler layer converts it to ResultAsync.

export type DOResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      error: {
        code: "not_found" | "lease_conflict" | "conflict" | "invalid_request";
        message: string;
      };
    };

export type EnqueueResult = {
  event_id: string;
  duplicate: boolean;
};

export type AvailableEvent = {
  id: string;
  source: string;
  source_event_id: string;
  event_type: string;
  received_at: number;
  available_at: number;
  status: EventStatus;
  attempts: number;
  subject: string;
};

export type { LeasedEvent } from "@pulse/shared";

export type PeekEvent = {
  id: string;
  source: string;
  source_event_id: string;
  event_type: string;
  received_at: number;
  status: EventStatus;
  attempts: number;
  subject: string;
};

/** The single active admin session record (storage key `admin_session`). */
type AdminSessionRecord = {
  value: string;
  expires_at: number;
  /** GitHub login the App is expected to belong to (security.md §5.1) */
  expected_owner: string;
  /** Which kind of account that login is; selects the creation endpoint (api.md §5) */
  owner_type: GithubOwnerType;
};

/**
 * Result of verifying a session nonce. On success it carries the expected App
 * owner and its kind so the caller does not have to re-read the record.
 */
export type AdminSessionVerification =
  | { valid: true; expected_owner: string; owner_type: GithubOwnerType }
  | { valid: false };

type Env = {
  INBOX: DurableObjectNamespace<InboxDO>;
  // Read once, to initialize the inbox definitions (architecture.md §3.1)
  ROUTING_CONFIG?: unknown;
};

export class InboxDO extends DurableObject<Env> {
  private initialized = false;
  private nameRecorded = false;
  private sql: SqlStorage;
  private definitionStore: InboxDefinitionStore | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
  }

  private ensureSchema(): void {
    if (this.initialized) return;
    this.sql.exec(INIT_SQL);
    this.initialized = true;
  }

  private async recordName(): Promise<void> {
    if (this.nameRecorded) return;
    const name = this.ctx.id.name;
    if (name !== undefined && (await this.ctx.storage.get<string>(INBOX_NAME_KEY)) !== name) {
      await this.ctx.storage.put(INBOX_NAME_KEY, name);
    }
    this.nameRecorded = true;
  }

  // --- enqueue ---

  async enqueue(event: Envelope, now?: number): Promise<EnqueueResult> {
    this.ensureSchema();
    await this.recordName();
    const ts = now ?? Date.now();
    const id = generateId();
    const subjectJson = JSON.stringify(event.subject);
    const payloadJson = JSON.stringify(event.payload);

    const existing = this.sql
      .exec(
        "SELECT id FROM events WHERE source = ? AND source_event_id = ?",
        event.source,
        event.source_event_id,
      )
      .toArray();

    if (existing.length > 0) {
      return { event_id: existing[0]!.id as string, duplicate: true };
    }

    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `INSERT INTO events (id, source, source_event_id, event_type, received_at, available_at, subject)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        id,
        event.source,
        event.source_event_id,
        event.event_type,
        ts,
        ts,
        subjectJson,
      );
      this.sql.exec(
        "INSERT INTO event_payloads (event_id, payload) VALUES (?, ?)",
        id,
        payloadJson,
      );
    });

    await this.scheduleRetention();
    return { event_id: id, duplicate: false };
  }

  // --- listAvailable ---

  async listAvailable(options: { max?: number; now?: number }): Promise<AvailableEvent[]> {
    this.ensureSchema();
    const now = options.now ?? Date.now();
    const max = options.max ?? 50;

    this.recoverExpiredLeases(now);

    return this.sql
      .exec(
        `SELECT id, source, source_event_id, event_type, received_at, available_at,
                status, attempts, subject
         FROM events
         WHERE status = 'pending' AND available_at <= ?
         ORDER BY received_at ASC
         LIMIT ?`,
        now,
        max,
      )
      .toArray() as unknown as AvailableEvent[];
  }

  // --- claim ---

  async claim(
    eventId: string,
    options?: { lease_duration_seconds?: number; now?: number },
  ): Promise<DOResult<LeasedEvent>> {
    this.ensureSchema();
    const now = options?.now ?? Date.now();
    const leaseDuration =
      (options?.lease_duration_seconds ?? DEFAULTS.lease_duration_seconds) * 1000;

    this.recoverExpiredLeases(now);

    const rows = this.sql
      .exec("SELECT id, status, available_at FROM events WHERE id = ?", eventId)
      .toArray();

    if (rows.length === 0) {
      return { ok: false, error: { code: "not_found", message: `event ${eventId} not found` } };
    }

    if (rows[0]!.status !== "pending") {
      return {
        ok: false,
        error: {
          code: "lease_conflict",
          message: `event ${eventId} is ${rows[0]!.status as string}, not pending`,
        },
      };
    }

    const availableAt = rows[0]!.available_at;
    if (typeof availableAt !== "number") throw new Error("invalid available_at");
    if (availableAt > now) {
      return {
        ok: false,
        error: { code: "lease_conflict", message: `event ${eventId} is not yet available` },
      };
    }

    const leaseId = generateLeaseId();
    const leaseExpiresAt = now + leaseDuration;

    this.sql.exec(
      `UPDATE events SET status = 'leased', lease_id = ?, lease_expires_at = ?, attempts = attempts + 1
       WHERE id = ? AND status = 'pending'`,
      leaseId,
      leaseExpiresAt,
      eventId,
    );

    const ev = this.sql
      .exec(
        `SELECT e.id, e.source, e.source_event_id, e.event_type, e.received_at,
                e.status, e.attempts, e.subject, ep.payload,
                e.lease_id, e.lease_expires_at
         FROM events e
         JOIN event_payloads ep ON ep.event_id = e.id
         WHERE e.id = ?`,
        eventId,
      )
      .one();

    return {
      ok: true,
      value: {
        id: ev.id as string,
        source: ev.source as string,
        source_event_id: ev.source_event_id as string,
        event_type: ev.event_type as string,
        received_at: ev.received_at as number,
        status: "leased" as const,
        attempts: ev.attempts as number,
        subject: ev.subject as string,
        payload: JSON.parse(ev.payload as string) as unknown,
        lease_id: ev.lease_id as string,
        lease_expires_at: ev.lease_expires_at as number,
      },
    };
  }

  // --- claimNext ---

  async claimNext(options?: {
    max?: number;
    lease_duration_seconds?: number;
    now?: number;
  }): Promise<LeasedEvent[]> {
    this.ensureSchema();
    const now = options?.now ?? Date.now();
    const max = options?.max ?? 1;
    const leaseDuration = options?.lease_duration_seconds ?? DEFAULTS.lease_duration_seconds;

    this.recoverExpiredLeases(now);

    const candidates = this.sql
      .exec(
        `SELECT id FROM events
         WHERE status = 'pending' AND available_at <= ?
         ORDER BY received_at ASC
         LIMIT ?`,
        now,
        max,
      )
      .toArray();

    const results: LeasedEvent[] = [];
    for (const row of candidates) {
      const result = await this.claim(row.id as string, {
        lease_duration_seconds: leaseDuration,
        now,
      });
      if (result.ok) {
        results.push(result.value);
      }
    }
    return results;
  }

  // --- ack ---

  async ack(eventId: string, leaseId: string, now?: number): Promise<DOResult<void>> {
    this.ensureSchema();

    // Reclaim first, so an expired lease is rejected on its own terms and not only
    // when another consumer happened to re-lease the event. Without this an inbox
    // nobody is polling never enforces the timeout at all: the row keeps
    // `status = 'leased'` with the stale `lease_id`, and the ack matches.
    this.recoverExpiredLeases(now ?? Date.now());

    const rows = this.sql
      .exec("SELECT id, status, lease_id FROM events WHERE id = ?", eventId)
      .toArray();

    if (rows.length === 0) {
      return { ok: false, error: { code: "not_found", message: `event ${eventId} not found` } };
    }

    const row = rows[0]!;
    if (row.status === "completed") {
      return {
        ok: false,
        error: { code: "lease_conflict", message: `event ${eventId} is already completed` },
      };
    }
    if (row.lease_id !== leaseId) {
      return {
        ok: false,
        error: { code: "lease_conflict", message: `lease_id mismatch for event ${eventId}` },
      };
    }

    this.sql.exec(
      "UPDATE events SET status = 'completed', lease_id = NULL, lease_expires_at = NULL WHERE id = ?",
      eventId,
    );

    return { ok: true, value: undefined };
  }

  // --- retry ---

  async retry(
    eventId: string,
    leaseId: string,
    delaySeconds?: number,
    now?: number,
  ): Promise<DOResult<void>> {
    this.ensureSchema();
    const backoff = (delaySeconds ?? DEFAULTS.retry_backoff_seconds) * 1000;
    const ts = now ?? Date.now();

    // Same reason as ack: an expired lease must not be able to reschedule the event.
    this.recoverExpiredLeases(ts);

    const rows = this.sql
      .exec("SELECT id, status, lease_id, attempts FROM events WHERE id = ?", eventId)
      .toArray();

    if (rows.length === 0) {
      return { ok: false, error: { code: "not_found", message: `event ${eventId} not found` } };
    }

    const row = rows[0]!;
    if (row.lease_id !== leaseId) {
      return {
        ok: false,
        error: { code: "lease_conflict", message: `lease_id mismatch for event ${eventId}` },
      };
    }

    const attempts = row.attempts as number;
    if (attempts >= DEFAULTS.max_attempts) {
      this.sql.exec(
        "UPDATE events SET status = 'dead_lettered', lease_id = NULL, lease_expires_at = NULL WHERE id = ?",
        eventId,
      );
    } else {
      this.sql.exec(
        `UPDATE events SET status = 'pending', available_at = ?, lease_id = NULL, lease_expires_at = NULL
         WHERE id = ?`,
        ts + backoff,
        eventId,
      );
    }

    return { ok: true, value: undefined };
  }

  // --- peek ---

  async peek(options?: { max?: number; status?: EventStatus }): Promise<PeekEvent[]> {
    this.ensureSchema();
    const max = options?.max ?? 50;
    const status = options?.status;

    let query = `SELECT id, source, source_event_id, event_type, received_at, status, attempts, subject
                 FROM events`;
    const params: (string | number)[] = [];

    if (status) {
      query += " WHERE status = ?";
      params.push(status);
    }

    query += " ORDER BY received_at ASC LIMIT ?";
    params.push(max);

    return this.sql.exec(query, ...params).toArray() as unknown as PeekEvent[];
  }

  // --- getEvent ---

  /**
   * Looks up one event's metadata by ID, in any status, without touching its state.
   *
   * A single event cannot be found by listing: `peek` returns a bounded window
   * ordered by `received_at` ascending, so filtering it client-side — which is what
   * `pulse event show` used to do — only ever reaches the oldest `max` events, and
   * the ones an operator inspects are the newest. Raising the limit moves the cliff
   * rather than removing it, so the lookup is by primary key (api.md §3).
   *
   * Metadata only, like `peek`: the payload belongs to `claim` / `claimNext`, where a
   * consumer takes responsibility for the event (security.md §2).
   */
  async getEvent(eventId: string): Promise<PeekEvent | null> {
    this.ensureSchema();

    const rows = this.sql
      .exec(
        `SELECT id, source, source_event_id, event_type, received_at, status, attempts, subject
         FROM events WHERE id = ?`,
        eventId,
      )
      .toArray();

    return rows.length > 0 ? (rows[0] as unknown as PeekEvent) : null;
  }

  // --- Recovery of expired leases ---

  /**
   * Returns `leased` events whose lease has run out to `pending`, or to
   * `dead_lettered` once `attempts` has reached the cap (architecture.md §4.4).
   *
   * Every lease operation calls this, and the overwhelming majority of those calls
   * find nothing to recover — a long poll alone runs one per second. The guard query
   * keeps the idle case at a single read instead of two unconditional `UPDATE`
   * statements, which SQLite counts as writes whether or not they match a row.
   */
  private recoverExpiredLeases(now: number): void {
    const expired = this.sql
      .exec("SELECT 1 FROM events WHERE status = 'leased' AND lease_expires_at <= ? LIMIT 1", now)
      .toArray();
    if (expired.length === 0) return;

    this.sql.exec(
      `UPDATE events SET status = 'dead_lettered', lease_id = NULL, lease_expires_at = NULL
       WHERE status = 'leased' AND lease_expires_at <= ? AND attempts >= ?`,
      now,
      DEFAULTS.max_attempts,
    );

    this.sql.exec(
      `UPDATE events SET status = 'pending', lease_id = NULL, lease_expires_at = NULL
       WHERE status = 'leased' AND lease_expires_at <= ? AND attempts < ?`,
      now,
      DEFAULTS.max_attempts,
    );
  }

  // --- Control plane ---
  //
  // Everything below this line is control plane: App credentials, per-source webhook
  // secrets, admin sessions. It shares a class with the event methods above, and the
  // consumer router takes a stub for a *caller-chosen* inbox name — so what keeps these
  // out of a consumer's reach is not the class layout, it is that the router calls
  // seven fixed method names and dispatches nothing dynamically.
  //
  // A generic proxy or `.dispatch(method, args)` handler on the consumer side would
  // erase that in one commit, and nothing here would object. `consumer-api.test.ts`
  // asserts the router's RPC surface for exactly that reason (security.md §4).
  //
  // Splitting these into a second Durable Object class was considered and deferred: it
  // costs a migration the CLI's deploy path cannot currently express (it only ever
  // sends `new_sqlite_classes: ["InboxDO"]`, retrying without it), plus re-running
  // `pulse connect` on every existing instance, since this state lives in the `default`
  // inbox's storage.

  /**
   * Gets the setup-completed flag.
   * true once a GitHub App credential has been stored.
   */
  async getSetupFlag(): Promise<boolean> {
    const val = await this.ctx.storage.get<boolean>("setup_completed");
    return val === true;
  }

  /**
   * Returns the GitHub App creation status without exposing any credential.
   * `created_at` is the epoch-ms save time of the credential (null if unset).
   * The CLI uses `created_at` changing to detect completion of `--recreate`,
   * since `app_created` is already true before a re-creation (security.md §5).
   */
  async getGithubAppStatus(): Promise<{ app_created: boolean; created_at: number | null }> {
    const app_created = await this.getSetupFlag();
    const created_at = (await this.ctx.storage.get<number>("app_credential_created_at")) ?? null;
    return { app_created, created_at };
  }

  /**
   * Stores the App credential (already encrypted) and sets the setup_completed flag.
   * Any existing credential is overwritten — a successful, session-authorized
   * callback always overwrites (rotation via `pulse connect github --recreate`);
   * there is no "completed" rejection. `created_at` records the
   * save time so the CLI can detect a re-creation.
   * The webhook secret is stored under the per-source key (security.md §6).
   */
  async saveAppCredential(params: {
    encrypted_app_id: string;
    encrypted_pem: string;
    encrypted_webhook_secret: string;
    encrypted_client_id: string;
    encrypted_client_secret: string;
    created_at: number;
  }): Promise<void> {
    await this.ctx.storage.put({
      app_credential_app_id: params.encrypted_app_id,
      app_credential_pem: params.encrypted_pem,
      "webhook_secret:github": params.encrypted_webhook_secret,
      app_credential_client_id: params.encrypted_client_id,
      app_credential_client_secret: params.encrypted_client_secret,
      app_credential_created_at: params.created_at,
      setup_completed: true,
    });
  }

  /**
   * Stores an encrypted webhook secret for a source (e.g. "sentry").
   * Used by `PUT /admin/sources/:source/secret` for sources with manual secret entry.
   */
  async saveWebhookSecret(source: string, encryptedSecret: string): Promise<void> {
    await this.ctx.storage.put(`webhook_secret:${source}`, encryptedSecret);
  }

  // --- setup: short-lived browser session (security.md §5) ---

  /**
   * Stores the single active admin session (value + epoch-ms expiry + the GitHub
   * login the App is expected to belong to, security.md §5.1, and which kind of
   * account that login is).
   * Overwrites any previous session, so at most one session is valid at a time.
   */
  async createAdminSession(
    value: string,
    expiresAt: number,
    expectedOwner: string,
    ownerType: GithubOwnerType,
  ): Promise<void> {
    await this.ctx.storage.put("admin_session", {
      value,
      expires_at: expiresAt,
      expected_owner: expectedOwner,
      owner_type: ownerType,
    });
  }

  /**
   * Verifies `value` against the stored session and returns the expected App
   * owner along with the verdict, so the callback checks the owner against the
   * same record it authenticated (one round trip, no read-after-verify gap).
   *
   * A record without an `expected_owner` predates owner binding and is treated as
   * invalid — fail closed, rather than letting an old session skip the check.
   * A record without an `owner_type` only predates the org-endpoint routing, so it
   * reads as `user` (the behavior before the field). A record carrying some *other*
   * value is a different thing: only the admin API writes that field and it
   * validates it, so a third value is corruption, and normalizing it to `user`
   * would serve a working page built from a record nobody wrote.
   */
  async verifyAdminSession(value: string, now: number): Promise<AdminSessionVerification> {
    const session = await this.ctx.storage.get<Partial<AdminSessionRecord>>("admin_session");
    if (!session) return { valid: false };
    if (typeof session.expected_owner !== "string" || session.expected_owner.length === 0) {
      return { valid: false };
    }
    if (typeof session.expires_at !== "number" || now >= session.expires_at) {
      // Drop the record rather than leaving a stale secret-ish value at rest
      // forever: `clearAdminSession` only runs on a successful callback, so an
      // abandoned flow used to leave its nonce in storage indefinitely.
      await this.ctx.storage.delete("admin_session");
      return { valid: false };
    }
    // Reachable unauthenticated via GET /connect/github?session=..., with no rate
    // limiting, so this is the one nonce comparison worth making constant-time.
    if (typeof session.value !== "string" || !(await timingSafeEqual(session.value, value))) {
      return { valid: false };
    }
    const ownerType = session.owner_type ?? "user";
    if (ownerType !== "user" && ownerType !== "organization") return { valid: false };

    return {
      valid: true,
      expected_owner: session.expected_owner,
      owner_type: ownerType,
    };
  }

  /**
   * Clears the active admin session. Called after a successful connect callback.
   */
  async clearAdminSession(): Promise<void> {
    await this.ctx.storage.delete("admin_session");
  }

  /**
   * Gets the encrypted webhook secret for a source. Used by ingress for
   * signature verification. The caller is responsible for decrypting it.
   */
  async getEncryptedWebhookSecret(source: string): Promise<string | null> {
    const val = await this.ctx.storage.get<string>(`webhook_secret:${source}`);
    return val ?? null;
  }

  // --- inbox definitions (architecture.md §3.1) ---
  //
  // Only the `default` inbox's Durable Object holds them. Each RPC method below checks
  // that first: a router that took a stub for the wrong name would otherwise initialize
  // a second, empty registry in that inbox's storage, and the consumer router's RPC
  // surface test gives every name the same stub, so it cannot catch that mistake. The
  // check sits on the RPC entry points only; the default inbox's own retention pass
  // reads the store directly, without a name to check (an alarm may not carry one).

  private definitions(): InboxDefinitionStore {
    this.definitionStore ??= new InboxDefinitionStore(this.ctx.storage, this.env.ROUTING_CONFIG);
    return this.definitionStore;
  }

  private assertControlInbox(): void {
    if (this.ctx.id.name !== CONTROL_INBOX) {
      throw new Error("inbox definitions are held only by the default inbox's Durable Object");
    }
  }

  /**
   * Everything ingress needs before verifying a signature, in one round trip: the
   * source's encrypted webhook secret and the routing snapshot for the revision the
   * calling isolate holds.
   */
  async getIngressContext(
    source: string,
    knownRevision: number | null,
  ): Promise<{ encryptedSecret: string | null; routing: RoutingSnapshot }> {
    this.assertControlInbox();
    return {
      encryptedSecret: await this.getEncryptedWebhookSecret(source),
      routing: await this.definitions().routing(knownRevision),
    };
  }

  /** The routing snapshot. Read-only and secret-free: the consumer router calls it. */
  async getRouting(knownRevision: number | null): Promise<RoutingSnapshot> {
    this.assertControlInbox();
    return this.definitions().routing(knownRevision);
  }

  async getInboxDefinition(name: string): Promise<RpcInboxDefinitionEntry | null> {
    this.assertControlInbox();
    return this.definitions().get(name);
  }

  async listInboxDefinitions(): Promise<RpcInboxDefinitionList> {
    this.assertControlInbox();
    return this.definitions().list();
  }

  async putInboxDefinition(
    name: string,
    expectedRevision: number | null,
    definition: InboxConfig,
  ): Promise<DOResult<PutInboxDefinitionResult>> {
    this.assertControlInbox();
    return this.definitions().put(name, expectedRevision, definition);
  }

  async deleteInboxDefinition(name: string): Promise<DOResult<DeleteInboxDefinitionResult>> {
    this.assertControlInbox();
    return this.definitions().delete(name);
  }

  // --- retention ---

  /**
   * Schedules the next retention pass, unless one is already pending.
   *
   * A Durable Object has a single alarm, so `setAlarm` replaces whatever was
   * scheduled. Calling it unconditionally from `enqueue` meant every arrival pushed
   * the deletion pass five more minutes out: an inbox receiving an event more often
   * than that never ran retention at all, which is precisely the inbox that needs
   * it. The alarm handler re-arms itself afterwards, and by then the alarm it ran
   * under has been consumed, so this check does not block that path.
   */
  private async scheduleRetention(): Promise<void> {
    if ((await this.ctx.storage.getAlarm()) !== null) return;
    await this.ctx.storage.setAlarm(Date.now() + RETENTION_INTERVAL_MS, {
      allowConcurrency: false,
    });
  }

  /**
   * The alarm is an exception boundary (conventions.md §1.3). Cloudflare retries a
   * throwing alarm at most six times, and only an enqueue arms a new one, so a failure
   * that outlasts the retries — the default inbox failing to answer, say — would end retention
   * and lease recovery for good on an inbox that receives nothing more. The failure is
   * logged and the next pass scheduled instead, as Cloudflare recommends.
   */
  override async alarm(): Promise<void> {
    // try-ok: the alarm has no caller to propagate to (see above)
    try {
      await this.runRetentionPass();
    } catch (err) {
      console.error(
        JSON.stringify({
          event: "retention_failed",
          do_id: this.ctx.id.toString(),
          message: err instanceof Error ? err.message : String(err),
        }),
      );
      await this.scheduleRetention();
    }
  }

  /**
   * The retention this inbox's pass applies, asked for on every pass so that a written
   * `retention_seconds` applies from the next one (architecture.md §4.6). The default
   * inbox reads its own store: it holds the definitions, and its alarm may run without
   * a name for the RPC guard to check.
   */
  private async retentionSecondsOf(name: string | undefined): Promise<number> {
    if (name === undefined) return DEFAULTS.retention_seconds;
    const entry =
      name === CONTROL_INBOX
        ? await this.definitions().get(name)
        : await controlStub(this.env.INBOX).getInboxDefinition(name);
    return entry?.definition.retention_seconds ?? DEFAULTS.retention_seconds;
  }

  private async runRetentionPass(): Promise<void> {
    this.ensureSchema();
    const now = Date.now();
    this.recoverExpiredLeases(now);
    const name = this.ctx.id.name ?? (await this.ctx.storage.get<string>(INBOX_NAME_KEY));
    const retentionSeconds = await this.retentionSecondsOf(name);
    const cutoff = now - retentionSeconds * 1000;

    // Delete payloads explicitly instead of relying on the FK ON DELETE CASCADE,
    // so the cleanup does not depend on the SQLite foreign_keys pragma state.
    let deletedCount = 0;
    this.ctx.storage.transactionSync(() => {
      this.sql.exec(
        `DELETE FROM event_payloads WHERE event_id IN (
           SELECT id FROM events
           WHERE received_at < ? AND status IN ('pending', 'completed', 'dead_lettered')
         )`,
        cutoff,
      );
      const deleted = this.sql.exec(
        `DELETE FROM events WHERE received_at < ? AND status IN ('pending', 'completed', 'dead_lettered')`,
        cutoff,
      );
      deletedCount = deleted.rowsWritten;
    });

    if (deletedCount > 0) {
      console.log(
        JSON.stringify({
          event: "retention_cleanup",
          do_id: this.ctx.id.toString(),
          inbox: name ?? null,
          retention_seconds: retentionSeconds,
          deleted_count: deletedCount,
          cutoff_epoch: cutoff,
        }),
      );
    }

    const remaining = this.sql.exec("SELECT COUNT(*) as cnt FROM events").one();
    if (remaining && (remaining.cnt as number) > 0) {
      await this.scheduleRetention();
    }
  }
}

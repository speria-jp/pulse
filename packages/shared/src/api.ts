import { z } from "zod";
import { InboxConfigSchema, InboxNameSchema } from "./routing.js";

// --- consumer API error response ---

export const ApiErrorResponseSchema = z
  .object({
    code: z.string(),
    message: z.string(),
  })
  .strict();

export type ApiErrorResponse = z.infer<typeof ApiErrorResponseSchema>;

// --- consumer API request / response types ---
// Types that appear on the wire are defined as .strict() zod schemas and derived via z.infer (conventions.md §2).

/**
 * Upper bounds for caller-supplied numbers (api.md §3).
 *
 * `max` flows straight into `LIMIT`, so an unbounded value materializes an entire
 * inbox inside a single Durable Object invocation. `lease_duration_seconds`
 * matters more: retention deliberately never deletes a leased event, so an
 * unbounded lease pins an event and its payload forever.
 */
export const MAX_BATCH = 1000;
export const MAX_LEASE_DURATION_SECONDS = 3600;
export const MAX_RETRY_DELAY_SECONDS = 86_400;

const BatchSizeSchema = z.number().int().positive().max(MAX_BATCH);
const LeaseDurationSchema = z.number().int().positive().max(MAX_LEASE_DURATION_SECONDS);

export const ClaimRequestSchema = z
  .object({
    lease_duration_seconds: LeaseDurationSchema.optional(),
  })
  .strict();

export type ClaimRequest = z.infer<typeof ClaimRequestSchema>;

export const ClaimNextRequestSchema = z
  .object({
    max: BatchSizeSchema.optional(),
    lease_duration_seconds: LeaseDurationSchema.optional(),
  })
  .strict();

export type ClaimNextRequest = z.infer<typeof ClaimNextRequestSchema>;

export const RetryRequestSchema = z
  .object({
    delay_seconds: z.number().int().nonnegative().max(MAX_RETRY_DELAY_SECONDS).optional(),
  })
  .strict();

export type RetryRequest = z.infer<typeof RetryRequestSchema>;

export const ListAvailableRequestSchema = z
  .object({
    max: BatchSizeSchema.optional(),
  })
  .strict();

export type ListAvailableRequest = z.infer<typeof ListAvailableRequestSchema>;

export const PeekRequestSchema = z
  .object({
    max: BatchSizeSchema.optional(),
    status: z.enum(["pending", "leased", "completed", "dead_lettered"]).optional(),
  })
  .strict();

export type PeekRequest = z.infer<typeof PeekRequestSchema>;

// --- admin API request types ---

/**
 * A GitHub user / organization login: 1–39 characters, alphanumerics with single
 * interior hyphens (no leading or trailing hyphen, no consecutive hyphens).
 *
 * Lives here rather than in the github source package because both sides of the
 * `POST /admin/sessions` contract need it — the worker to validate the request
 * and the CLI to reject a typo before sending one.
 */
export const GITHUB_OWNER_PATTERN = /^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/;

export const GithubOwnerSchema = z
  .string()
  .min(1)
  .max(39)
  .regex(
    GITHUB_OWNER_PATTERN,
    "must be a GitHub login: alphanumerics with single interior hyphens",
  );

/**
 * Which kind of account a GitHub login names. The Manifest flow has a separate
 * App-creation endpoint per kind (api.md §5), and nothing in the login itself
 * says which one applies.
 */
export const GithubOwnerTypeSchema = z.enum(["user", "organization"]);

export type GithubOwnerType = z.infer<typeof GithubOwnerTypeSchema>;

/**
 * The one field Pulse reads out of `GET https://api.github.com/users/{login}`,
 * narrowed to the owner type the session carries. GitHub capitalizes its values
 * and has more of them than these two — a Bot login fails to parse, which is the
 * intended outcome: it is not an account an App can belong to.
 *
 * Unknown keys are dropped rather than rejected; this is one field taken out of a
 * large response owned by someone else, not a contract Pulse defines.
 */
export const GithubAccountSchema = z
  .object({ type: z.enum(["User", "Organization"]) })
  .transform(({ type }): GithubOwnerType => (type === "Organization" ? "organization" : "user"));

/**
 * `POST /admin/sessions` body. `expected_owner` is the GitHub account the App is
 * expected to belong to; it is bound to the session and checked at the manifest
 * callback (security.md §5.1), so it is required.
 *
 * `owner_type` selects which creation endpoint the connect page submits to. It
 * defaults to `user`, which is what a Worker that predates the field did, so an
 * older CLI keeps working against a newer Worker.
 */
export const AdminSessionRequestSchema = z
  .object({
    expected_owner: GithubOwnerSchema,
    owner_type: GithubOwnerTypeSchema.default("user"),
  })
  .strict();

export type AdminSessionRequest = z.infer<typeof AdminSessionRequestSchema>;

// --- admin API: manual schedule trigger (api.md §4) ---

export const ScheduleTriggerResponseSchema = z
  .object({
    inbox: z.string(),
    schedule: z.string(),
    event_id: z.string().min(1),
    scheduled_at: z.iso.datetime(),
  })
  .strict();

export type ScheduleTriggerResponse = z.infer<typeof ScheduleTriggerResponseSchema>;

// --- admin API: inbox definitions (api.md §4) ---

/**
 * A revision of the instance's inbox definitions. The instance revision goes up by one
 * on every write; an inbox's revision is the instance revision of its last write, which
 * is what a compare-and-swap names (`expected_revision`).
 */
const DefinitionRevisionSchema = z.number().int().positive();

/** Schedules declared across every inbox, before or after a write (architecture.md §3.2). */
const ScheduleCountSchema = z.number().int().nonnegative();

/** One inbox's definition with the revision of its last write, as the default DO stores it. */
export const InboxDefinitionEntrySchema = z.strictObject({
  revision: DefinitionRevisionSchema,
  definition: InboxConfigSchema,
});

export type InboxDefinitionEntry = z.infer<typeof InboxDefinitionEntrySchema>;

/** `GET /admin/inboxes` */
export const InboxDefinitionListResponseSchema = z.strictObject({
  revision: DefinitionRevisionSchema,
  inboxes: z.record(InboxNameSchema, InboxDefinitionEntrySchema),
});

export type InboxDefinitionListResponse = z.infer<typeof InboxDefinitionListResponseSchema>;

/** `GET /admin/inboxes/{inbox}` */
export const InboxDefinitionResponseSchema = z.strictObject({
  inbox: InboxNameSchema,
  revision: DefinitionRevisionSchema,
  definition: InboxConfigSchema,
});

export type InboxDefinitionResponse = z.infer<typeof InboxDefinitionResponseSchema>;

/**
 * `PUT /admin/inboxes/{inbox}` body. `expected_revision` is required, and `null` means
 * "the inbox does not exist yet", so a caller cannot skip the compare-and-swap by
 * leaving it out.
 */
export const PutInboxDefinitionRequestSchema = z.strictObject({
  expected_revision: DefinitionRevisionSchema.nullable(),
  definition: InboxConfigSchema,
});

export type PutInboxDefinitionRequest = z.infer<typeof PutInboxDefinitionRequestSchema>;

/** `PUT /admin/inboxes/{inbox}`. `revision` is the inbox's revision after the call. */
export const PutInboxDefinitionResponseSchema = z.strictObject({
  inbox: InboxNameSchema,
  revision: DefinitionRevisionSchema,
  changed: z.boolean(),
  schedule_count_before: ScheduleCountSchema,
  schedule_count_after: ScheduleCountSchema,
});

export type PutInboxDefinitionResponse = z.infer<typeof PutInboxDefinitionResponseSchema>;

/** `DELETE /admin/inboxes/{inbox}`. `revision` is the instance revision after the delete. */
export const DeleteInboxDefinitionResponseSchema = z.strictObject({
  inbox: InboxNameSchema,
  revision: DefinitionRevisionSchema,
  schedule_count_before: ScheduleCountSchema,
  schedule_count_after: ScheduleCountSchema,
});

export type DeleteInboxDefinitionResponse = z.infer<typeof DeleteInboxDefinitionResponseSchema>;

/**
 * `GET /admin/status`. `inbox_definitions` is optional because a Worker that predates
 * the inbox definition endpoints omits it, and that absence is how the CLI tells such a
 * Worker apart from an invalid admin token (both answer the new endpoints with 401).
 */
export const AdminStatusResponseSchema = z.strictObject({
  deploy_id: z.string().nullable(),
  inbox_definitions: z.literal(true).optional(),
});

export type AdminStatusResponse = z.infer<typeof AdminStatusResponseSchema>;

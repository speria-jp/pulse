import { z } from "zod";

// event_type is a 2-segment {entity}.{action} format (events.md §4)
const EVENT_TYPE_PATTERN = /^[a-z0-9_]+\.[a-z0-9_]+$/;

/**
 * subject schema (events.md §1).
 *
 * Common core is `type` (required) and `url` (optional). Everything else is a
 * flat, adapter-defined extra field restricted to string | number values.
 * Each adapter's spec enumerates its extra fields (e.g. GitHub: repository /
 * repository_id / number).
 */
/**
 * Upper bound for every string in `subject`, including adapter-defined extras
 * (events.md §1).
 *
 * `subject` lives in the hot `events` row, which the notification / list / lease
 * read path touches on every call. architecture.md §5.3 split payloads into their
 * own table precisely so that path never reads unbounded values, and an adapter
 * copying a free-form title (a Sentry exception message, say) into `subject`
 * would undo that. Adapters truncate to this rather than rejecting the event.
 */
export const SUBJECT_TEXT_MAX = 200;

const SubjectTextSchema = z.string().max(SUBJECT_TEXT_MAX);

/** `subject.url` is a reference a consumer may follow, so restrict the scheme. */
const SubjectUrlSchema = SubjectTextSchema.refine(
  (v) => /^https?:\/\//.test(v),
  "subject.url must be an http(s) URL",
);

export const SubjectSchema = z
  .object({
    type: SubjectTextSchema.min(1),
    url: SubjectUrlSchema.optional(),
  })
  .catchall(z.union([SubjectTextSchema, z.number()]));

export type Subject = z.infer<typeof SubjectSchema>;

/**
 * zod schema for the common envelope (events.md §1).
 *
 * - received_at is an ISO 8601 UTC string on the wire
 * - payload is untrusted, so it's received as z.unknown() and not schema-validated
 */
export const EnvelopeSchema = z.object({
  // validated as a non-empty string
  id: z.string().min(1),
  source: z.string(),
  // Comes from a request header, so bound it before it reaches storage
  source_event_id: z.string().min(1).max(200),
  // {entity}.{action} format
  event_type: z.string().max(200).regex(EVENT_TYPE_PATTERN),
  // ISO 8601 UTC string
  received_at: z.iso.datetime(),
  subject: SubjectSchema,
  // payload is arbitrary JSON. Untrusted, so left untyped
  payload: z.unknown(),
});

/**
 * Envelope type, derived from the schema (no duplicate definition).
 */
export type Envelope = z.infer<typeof EnvelopeSchema>;

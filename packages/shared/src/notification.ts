import { z } from "zod";
import { SubjectSchema } from "./envelope.js";

// kind is a 3-segment {source}.{entity}.{action} format (events.md §3)
const KIND_PATTERN = /^[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+$/;

/**
 * zod schema for the notification event (pulse.event.available) (events.md §3).
 *
 * Does not include any payload-equivalent field (security.md §2).
 * .strict() rejects extra fields, which also excludes payload at the type level.
 * The envelope subject is embedded as-is: source-specific fields never appear
 * at the top level, so adding a source does not change this contract.
 */
export const NotificationEventSchema = z
  .object({
    // notification format version
    v: z.literal(1),
    type: z.literal("pulse.event.available"),
    id: z.string(),
    // {source}.{event_type} format. event_type itself is entity.action, so 3 segments total
    kind: z.string().regex(KIND_PATTERN),
    subject: SubjectSchema,
  })
  .strict();

/**
 * Notification event type, derived from the schema (no duplicate definition).
 * Because it is derived from a .strict() schema, the payload key does not exist on the type.
 */
export type NotificationEvent = z.infer<typeof NotificationEventSchema>;

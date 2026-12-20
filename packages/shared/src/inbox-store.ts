import { z } from "zod";
import type { ResultAsync } from "neverthrow";
import { SubjectSchema, type Envelope } from "./envelope.js";
import type { PulseError } from "./errors.js";
import type { EventStatus } from "./constants.js";

// --- InboxStore input / output types ---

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

export const LeasedEventSchema = z.strictObject({
  id: z.string().min(1),
  source: z.string(),
  source_event_id: z.string().min(1),
  event_type: z.string(),
  received_at: z.number().int(),
  status: z.literal("leased"),
  attempts: z.number().int().positive(),
  subject: z.string().refine((value) => {
    let subject: unknown;
    try {
      subject = JSON.parse(value);
    } catch {
      return false;
    }
    return SubjectSchema.safeParse(subject).success;
  }, "Expected a serialized envelope subject"),
  payload: z.unknown(),
  lease_id: z.string().min(1),
  lease_expires_at: z.number().int(),
});
export type LeasedEvent = z.infer<typeof LeasedEventSchema>;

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

export type ListAvailableOptions = {
  max?: number;
  now?: number;
};

export type ClaimOptions = {
  lease_duration_seconds?: number;
  now?: number;
};

export type ClaimNextOptions = {
  max?: number;
  lease_duration_seconds?: number;
  now?: number;
};

export type PeekOptions = {
  max?: number;
  status?: EventStatus;
};

// --- InboxStore interface ---
// Expected failures are returned as ResultAsync (conventions.md §1.2).
// Unexpected failures (storage outages, etc.) propagate as thrown errors.

export interface InboxStore {
  enqueue(event: Envelope): Promise<EnqueueResult>;

  listAvailable(options: ListAvailableOptions): Promise<AvailableEvent[]>;

  claim(
    eventId: string,
    options?: ClaimOptions,
  ): ResultAsync<LeasedEvent, PulseError<"not_found" | "lease_conflict">>;

  claimNext(options?: ClaimNextOptions): Promise<LeasedEvent[]>;

  ack(
    eventId: string,
    leaseId: string,
  ): ResultAsync<void, PulseError<"not_found" | "lease_conflict">>;

  retry(
    eventId: string,
    leaseId: string,
    delaySeconds?: number,
  ): ResultAsync<void, PulseError<"not_found" | "lease_conflict">>;

  peek(options?: PeekOptions): Promise<PeekEvent[]>;
}

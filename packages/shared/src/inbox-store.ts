import type { ResultAsync } from "neverthrow";
import type { Envelope } from "./envelope.js";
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

export type LeasedEvent = {
  id: string;
  source: string;
  source_event_id: string;
  event_type: string;
  received_at: number;
  status: "leased";
  attempts: number;
  subject: string;
  payload: unknown;
  lease_id: string;
  lease_expires_at: number;
};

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

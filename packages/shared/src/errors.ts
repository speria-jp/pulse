// Error type for expected failures and a helper to create them. See conventions.md §1.2.

/**
 * Error codes used throughout Pulse. Uses the same strings as the consumer API response code.
 */
export type ErrorCode =
  | "not_found"
  | "lease_conflict"
  | "conflict"
  | "unauthorized"
  | "forbidden"
  | "invalid_request"
  | "internal";

/**
 * Plain object representing an expected failure. Not a class.
 * By narrowing C, callers can type only the error codes that can actually occur.
 */
export type PulseError<C extends ErrorCode = ErrorCode> = {
  code: C;
  message: string;
};

/**
 * Helper that creates a PulseError.
 */
export const pulseError = <C extends ErrorCode>(code: C, message: string): PulseError<C> => ({
  code,
  message,
});

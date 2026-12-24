/**
 * The ErrorCode → HTTP status mapping, the one place every router takes it from
 * (conventions.md §1.4, api.md §1).
 */
import type { Context } from "hono";
import type { ErrorCode, PulseError } from "@pulse/shared";

export type ErrorStatus = 400 | 401 | 403 | 404 | 409 | 500;

export const errorCodeToStatus = (code: ErrorCode): ErrorStatus => {
  switch (code) {
    case "invalid_request":
      return 400;
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "lease_conflict":
    case "conflict":
      return 409;
    case "internal":
      return 500;
  }
};

/** An expected failure as its `{ code, message }` response (api.md §1). */
export const errorResponse = (c: Context, error: PulseError): Response =>
  c.json({ code: error.code, message: error.message }, errorCodeToStatus(error.code));

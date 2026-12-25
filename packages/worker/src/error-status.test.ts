import { describe, expect, it } from "vitest";
import type { ErrorCode } from "@pulse/shared";
import { errorCodeToStatus } from "./error-status.js";

describe("errorCodeToStatus", () => {
  it.each([
    ["invalid_request", 400],
    ["unauthorized", 401],
    ["forbidden", 403],
    ["not_found", 404],
    ["lease_conflict", 409],
    ["conflict", 409],
    ["internal", 500],
  ] as const satisfies readonly (readonly [ErrorCode, number])[])(
    "maps %s to %i",
    (code, status) => {
      expect(errorCodeToStatus(code)).toBe(status);
    },
  );
});

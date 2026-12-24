import { describe, expect, it } from "vitest";
import { type ErrorCode, type PulseError, pulseError } from "./errors.js";

describe("ErrorCode", () => {
  it("has all expected codes as members of the type", () => {
    // Type-level check: verify each code is assignable to ErrorCode
    const codes: ErrorCode[] = [
      "not_found",
      "lease_conflict",
      "conflict",
      "unauthorized",
      "forbidden",
      "invalid_request",
      "internal",
    ];
    expect(codes).toHaveLength(7);
  });
});

describe("PulseError", () => {
  it("is a plain object with code and message", () => {
    const err: PulseError = { code: "not_found", message: "event not found" };
    expect(err.code).toBe("not_found");
    expect(err.message).toBe("event not found");
    // not a class instance
    expect(Object.getPrototypeOf(err)).toBe(Object.prototype);
  });

  it("can be used with a narrowed code type", () => {
    const err: PulseError<"not_found" | "lease_conflict"> = {
      code: "not_found",
      message: "not found",
    };
    expect(err.code).toBe("not_found");
  });
});

describe("pulseError", () => {
  it("returns a PulseError with the given code and message", () => {
    const err = pulseError("invalid_request", "bad input");
    expect(err).toEqual({ code: "invalid_request", message: "bad input" });
  });

  it("guarantees at the type level that code is a valid ErrorCode", () => {
    // Type check: passing an invalid code is a compile error (the runtime test relies on type inference)
    const err = pulseError("internal", "unexpected error");
    expect(err.code).toBe("internal");
  });
});

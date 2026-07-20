import { describe, expect, it } from "vitest";
import { verifySentrySignature } from "./verify.js";

const SECRET = "test-client-secret";

const sign = async (secret: string, body: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

describe("verifySentrySignature", () => {
  it("accepts a request with a valid signature", async () => {
    const body = JSON.stringify({ action: "created" });
    const sig = await sign(SECRET, body);
    const result = await verifySentrySignature(SECRET, new TextEncoder().encode(body).buffer, sig);
    expect(result).toBe(true);
  });

  it("returns false when the body has been tampered with", async () => {
    const body = JSON.stringify({ action: "created" });
    const sig = await sign(SECRET, body);
    const tampered = JSON.stringify({ action: "resolved" });
    const result = await verifySentrySignature(
      SECRET,
      new TextEncoder().encode(tampered).buffer,
      sig,
    );
    expect(result).toBe(false);
  });

  it("returns false when the secret differs", async () => {
    const body = JSON.stringify({ action: "created" });
    const sig = await sign("wrong-secret", body);
    const result = await verifySentrySignature(SECRET, new TextEncoder().encode(body).buffer, sig);
    expect(result).toBe(false);
  });

  it("returns false for an empty signature header", async () => {
    const body = JSON.stringify({ action: "created" });
    const result = await verifySentrySignature(SECRET, new TextEncoder().encode(body).buffer, "");
    expect(result).toBe(false);
  });

  it("returns false for a signature with invalid hex characters", async () => {
    const body = JSON.stringify({ action: "created" });
    const invalid = "g".repeat(64);
    const result = await verifySentrySignature(
      SECRET,
      new TextEncoder().encode(body).buffer,
      invalid,
    );
    expect(result).toBe(false);
  });
});

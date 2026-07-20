import { describe, expect, it } from "vitest";
import { verifyGitHubSignature } from "./verify.js";

const SECRET = "test-webhook-secret";

const sign = async (secret: string, body: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
};

describe("verifyGitHubSignature", () => {
  it("accepts a request with a valid signature", async () => {
    const body = JSON.stringify({ action: "opened" });
    const sig = await sign(SECRET, body);
    const result = await verifyGitHubSignature(SECRET, new TextEncoder().encode(body).buffer, sig);
    expect(result).toBe(true);
  });

  it("returns false when the signature does not match", async () => {
    const body = JSON.stringify({ action: "opened" });
    const sig = await sign(SECRET, body);
    // Tamper with the body
    const tamperedBody = JSON.stringify({ action: "closed" });
    const result = await verifyGitHubSignature(
      SECRET,
      new TextEncoder().encode(tamperedBody).buffer,
      sig,
    );
    expect(result).toBe(false);
  });

  it("returns false when the secret differs", async () => {
    const body = JSON.stringify({ action: "opened" });
    const sig = await sign("wrong-secret", body);
    const result = await verifyGitHubSignature(SECRET, new TextEncoder().encode(body).buffer, sig);
    expect(result).toBe(false);
  });

  it("returns false for a signature without the sha256= prefix", async () => {
    const body = JSON.stringify({ action: "opened" });
    // Hex string without the prefix
    const sig = (await sign(SECRET, body)).replace("sha256=", "");
    const result = await verifyGitHubSignature(SECRET, new TextEncoder().encode(body).buffer, sig);
    expect(result).toBe(false);
  });

  it("returns false for an empty signature header", async () => {
    const body = JSON.stringify({ action: "opened" });
    const result = await verifyGitHubSignature(SECRET, new TextEncoder().encode(body).buffer, "");
    expect(result).toBe(false);
  });
});

// --- hex digest strictness ---

describe("signature format strictness", () => {
  const RAW = '{"action":"opened"}';
  const BODY = new TextEncoder().encode(RAW).buffer;

  // The canonical digest, without the `sha256=` prefix `sign` adds
  const canonicalSignature = async (): Promise<string> =>
    (await sign(SECRET, RAW)).slice("sha256=".length);

  it("accepts the canonical lowercase hex digest", async () => {
    const hex = await canonicalSignature();
    expect(await verifyGitHubSignature(SECRET, BODY, `sha256=${hex}`)).toBe(true);
  });

  it("rejects non-canonical spellings that parseInt used to alias to valid bytes", async () => {
    const hex = await canonicalSignature();

    // Uppercase: a different string for the same digest, and not what GitHub sends
    expect(await verifyGitHubSignature(SECRET, BODY, `sha256=${hex.toUpperCase()}`)).toBe(false);
    // A space where a hex digit belongs — parseInt(" f", 16) used to be 15
    expect(await verifyGitHubSignature(SECRET, BODY, `sha256= ${hex.slice(1)}`)).toBe(false);
    // A sign character — parseInt("-1", 16) used to wrap to 255 in a Uint8Array
    expect(await verifyGitHubSignature(SECRET, BODY, `sha256=-1${hex.slice(2)}`)).toBe(false);
    // Wrong length, and a non-hex letter
    expect(await verifyGitHubSignature(SECRET, BODY, `sha256=${hex.slice(0, 63)}`)).toBe(false);
    expect(await verifyGitHubSignature(SECRET, BODY, `sha256=z${hex.slice(1)}`)).toBe(false);
  });

  it("rejects an empty secret instead of importing a zero-length key", async () => {
    const hex = await canonicalSignature();
    expect(await verifyGitHubSignature("", BODY, `sha256=${hex}`)).toBe(false);
  });
});

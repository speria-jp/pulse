import { equalsHexDigest } from "@pulse/shared";

export const SENTRY_SIGNATURE_HEADER = "Sentry-Hook-Signature";

/**
 * Hex-encodes the HMAC-SHA256 of `body` under `secret`.
 * Mirrored in the other source adapters: `@pulse/shared` cannot host it because
 * WebCrypto needs ambient types it deliberately does not pull in.
 */
const hmacSha256Hex = async (secret: string, body: ArrayBufferLike): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, body as ArrayBuffer);
  return Array.from(new Uint8Array(signature))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
};

/**
 * Verifies the Sentry-Hook-Signature of a Sentry webhook using HMAC-SHA256.
 * Sentry sends a bare lowercase hex digest (no prefix) over the raw body.
 */
export const verifySentrySignature = async (
  secret: string,
  body: ArrayBufferLike,
  signatureHeader: string,
): Promise<boolean> => {
  if (secret.length === 0) return false;
  return equalsHexDigest(await hmacSha256Hex(secret, body), signatureHeader);
};

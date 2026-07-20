import { equalsHexDigest } from "@pulse/shared";

export const GITHUB_SIGNATURE_HEADER = "X-Hub-Signature-256";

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
 * Verifies the X-Hub-Signature-256 of a GitHub webhook using HMAC-SHA256.
 * GitHub sends `sha256=` followed by the lowercase hex digest of the raw body.
 */
export const verifyGitHubSignature = async (
  secret: string,
  body: ArrayBufferLike,
  signatureHeader: string,
): Promise<boolean> => {
  if (secret.length === 0) return false;
  if (!signatureHeader.startsWith("sha256=")) return false;

  const received = signatureHeader.slice("sha256=".length);
  return equalsHexDigest(await hmacSha256Hex(secret, body), received);
};

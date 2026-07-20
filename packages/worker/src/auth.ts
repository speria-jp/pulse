/**
 * Bearer credential helpers shared by the consumer and admin auth middleware.
 *
 * Both used to parse the header with `startsWith("Bearer ")` and compare the
 * token with `!==`. Neither was exploitable — the credentials are 256 bits of
 * CSPRNG output, so there is no guessing shortcut worth a timing side channel, and
 * the per-byte signal is nanoseconds against milliseconds of edge jitter. The
 * reason to fix it is consistency: `events.md` §5 promises the webhook digest is
 * compared "in constant time", while nothing said so for the bearer tokens, which
 * reads as an oversight rather than a decision.
 */

/**
 * Extracts the token from an `Authorization` header, or null if the header is
 * absent or is not a Bearer credential.
 *
 * RFC 7235 §2.1 makes the auth-scheme token case-insensitive, so `bearer` and
 * `BEARER` are accepted. Rejecting them was harmless (it fails closed) but wrong.
 */
export const extractBearerToken = (header: string | undefined): string | null => {
  if (!header) return null;
  const match = /^bearer[ \t]+(.*)$/i.exec(header);
  if (!match) return null;
  const token = match[1]!.trim();
  return token.length > 0 ? token : null;
};

/**
 * Constant-time string equality.
 *
 * Compares SHA-256 digests rather than the strings, which makes the work
 * independent of both content and length — a plain XOR loop would still have to
 * branch on a length mismatch.
 */
export const timingSafeEqual = async (a: string, b: string): Promise<boolean> => {
  const encoder = new TextEncoder();
  const [digestA, digestB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);

  const bytesA = new Uint8Array(digestA);
  const bytesB = new Uint8Array(digestB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i]! ^ bytesB[i]!;
  }
  return diff === 0;
};

/**
 * Digest comparison shared by source adapters.
 *
 * Only the platform-independent half lives here: `@pulse/shared` is compiled with
 * `types: []` so it stays usable from both workerd and node, and WebCrypto needs
 * ambient types. Each adapter computes its own digest and compares it here.
 *
 * This is the half that had the bug. Both adapters used to decode the received hex
 * with `parseInt` per byte, which is far more permissive than hex: it skips leading
 * whitespace, accepts `+`/`-` signs, stops at the first invalid character, and
 * `parseInt("-1", 16)` is `-1`, which a Uint8Array assignment wraps to 255. No
 * forgery followed — the attacker still has to produce the correct digest — but the
 * primitive did not do what it claimed, and the two copies had already drifted
 * (GitHub checked the prefix and length, Sentry only the length).
 */

/** A canonical lowercase SHA-256 hex digest. */
export const HEX_DIGEST_PATTERN = /^[0-9a-f]{64}$/;

/**
 * True when `received` is a canonical hex digest equal to `expected`.
 *
 * Rejecting non-canonical spellings first means no alternative encoding can alias
 * to a valid digest. The comparison itself is fixed-length over the two strings, so
 * it leaks nothing about `expected`; the early returns depend only on the
 * attacker-supplied value's length and format.
 */
export const equalsHexDigest = (expected: string, received: string): boolean => {
  if (!HEX_DIGEST_PATTERN.test(received)) return false;
  if (expected.length !== received.length) return false;

  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ received.charCodeAt(i);
  }
  return diff === 0;
};

/**
 * Encryption/decryption utilities for App credentials.
 * Uses AES-256-GCM.
 * The AES key is derived by hashing the ENCRYPTION_KEY binding value with SHA-256.
 *
 * ## Ciphertexts are not bound to their storage key
 *
 * Every value goes through the same key with no `additionalData`, so GCM authenticates
 * the bytes but not the slot they belong to. Any stored ciphertext is a valid
 * ciphertext for any other slot: move the bytes from `app_credential_client_secret`
 * to `webhook_secret:github` and the decrypt succeeds, with no error, after which
 * ingress verifies signatures against the App's client secret.
 *
 * That is safe today only because of one invariant, which is load-bearing:
 *
 *   **No interface accepts an already-encrypted value.** Every path takes plaintext
 *   and encrypts it here.
 *
 * Given that, abusing the missing binding means writing Durable Object storage
 * directly, which means controlling the Cloudflare account — and that attacker reads
 * `ENCRYPTION_KEY` instead. The capabilities do not separate, so binding would not
 * move the trust boundary (security.md §6.2).
 *
 * **If you are here to add a feature that accepts ciphertext from outside** — importing
 * or restoring a credential, replaying a backup, copying state between instances —
 * that invariant is gone, and a caller who can place a chosen ciphertext into a chosen
 * slot can install a webhook secret whose plaintext they know and forge that source's
 * deliveries. Add context binding first: pass the logical slot name as
 * `additionalData` and version the stored format so an old unbound blob is detected
 * rather than accepted. Introduce HKDF domain separation in the same change if a
 * second use of the key material has appeared by then.
 */

// IV size (AES-GCM standard)
const IV_BYTES = 12;

/**
 * Converts the ENCRYPTION_KEY string into a CryptoKey for AES-256-GCM.
 * Hashed to 256 bits with SHA-256.
 */
const importKey = async (keyString: string): Promise<CryptoKey> => {
  const raw = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(keyString));
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
};

/**
 * Base64-encodes bytes without spreading them as function arguments.
 *
 * `btoa(String.fromCharCode(...bytes))` passes one argument per byte, which throws
 * `RangeError: Maximum call stack size exceeded` somewhere above 100KB (measured in
 * workerd: fine at 100,000 bytes, throws at 131,072). Every current call site is
 * far below that — a GitHub App PEM is about 1.7KB — but the limit was reachable
 * through `PUT /admin/sources/:source/secret`, which accepted an unbounded secret
 * and turned the RangeError into an opaque 500 with the secret silently unstored.
 */
const toBase64 = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
};

/**
 * Encrypts the plaintext with AES-256-GCM.
 * Returns IV (12 bytes) + ciphertext + tag (16 bytes), base64-encoded.
 */
export const encrypt = async (keyString: string, plaintext: string): Promise<string> => {
  const key = await importKey(keyString);
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const encoded = new TextEncoder().encode(plaintext);

  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);

  // Concatenate IV + ciphertext (including tag) and base64-encode
  const combined = new Uint8Array(IV_BYTES + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), IV_BYTES);

  return toBase64(combined);
};

/**
 * Decrypts a base64 string produced by encrypt.
 */
export const decrypt = async (keyString: string, encrypted: string): Promise<string> => {
  const key = await importKey(keyString);

  const combined = Uint8Array.from(atob(encrypted), (c) => c.charCodeAt(0));
  const iv = combined.slice(0, IV_BYTES);
  const ciphertext = combined.slice(IV_BYTES);

  const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ciphertext);
  return new TextDecoder().decode(plaintext);
};

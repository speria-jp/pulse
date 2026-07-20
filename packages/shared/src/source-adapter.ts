import type { Envelope } from "./envelope.js";

/**
 * Structural header accessor so adapters can be tested without constructing
 * a fetch Headers instance (Headers satisfies this shape).
 */
export type HeadersLike = { get: (name: string) => string | null };

/**
 * Per-source webhook adapter (events.md §5).
 *
 * Adapters own signature verification and envelope extraction. The worker core
 * owns routing (/webhook/{source}), body size limits, JSON parsing, secret
 * supply (webhook_secret:{source}), and enqueueing. Connection setup flows
 * (e.g. the GitHub App Manifest flow) are deliberately NOT part of this
 * interface.
 */
export type SourceAdapter = {
  /** Source identifier: envelope `source` and the /webhook/{source} path */
  source: string;
  /**
   * Name of the header carrying the signature.
   *
   * Declared rather than checked by the adapter so core can reject a request that
   * carries no signature at all before spending a Durable Object round trip and an
   * AES decrypt on fetching the secret — `/webhook/{source}` is reachable by
   * anyone who learns the hostname (events.md §5).
   */
  signatureHeader: string;
  /**
   * Verifies the signature over the raw request body.
   * `verify` being required makes an unauthenticated source structurally
   * impossible (security.md §3).
   */
  verify: (rawBody: ArrayBuffer, headers: HeadersLike, secret: string) => Promise<boolean>;
  /** Builds an envelope from a verified request. Throws on invalid input. */
  extract: (headers: HeadersLike, payload: unknown) => Envelope;
};

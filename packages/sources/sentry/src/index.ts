import type { SourceAdapter } from "@pulse/shared";
import { extractEnvelope } from "./extract.js";
import { verifySentrySignature, SENTRY_SIGNATURE_HEADER } from "./verify.js";

export const sentryAdapter: SourceAdapter = {
  source: "sentry",
  signatureHeader: SENTRY_SIGNATURE_HEADER,
  verify: (rawBody, headers, secret) =>
    verifySentrySignature(secret, rawBody, headers.get(SENTRY_SIGNATURE_HEADER) ?? ""),
  extract: extractEnvelope,
};

export { extractEnvelope } from "./extract.js";
export { verifySentrySignature, SENTRY_SIGNATURE_HEADER } from "./verify.js";

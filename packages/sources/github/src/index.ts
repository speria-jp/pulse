import type { SourceAdapter } from "@pulse/shared";
import { extractEnvelope } from "./extract.js";
import { verifyGitHubSignature, GITHUB_SIGNATURE_HEADER } from "./verify.js";

/**
 * GitHub source adapter (events.md §5–6).
 * Registered in the worker's source adapter registry; handles /webhook/github.
 */
export const githubAdapter: SourceAdapter = {
  source: "github",
  signatureHeader: GITHUB_SIGNATURE_HEADER,
  verify: (rawBody, headers, secret) =>
    verifyGitHubSignature(secret, rawBody, headers.get(GITHUB_SIGNATURE_HEADER) ?? ""),
  extract: extractEnvelope,
};

export { extractEnvelope } from "./extract.js";
export { verifyGitHubSignature, GITHUB_SIGNATURE_HEADER } from "./verify.js";

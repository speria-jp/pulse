import type { Envelope, HeadersLike } from "@pulse/shared";

/**
 * Helper that asserts the payload is an object and casts it.
 * conventions.md §2: receive external input as unknown and validate it.
 */
const asRecord = (v: unknown): Record<string, unknown> => {
  if (v == null || typeof v !== "object" || Array.isArray(v)) {
    throw new Error("payload must be an object");
  }
  return v as Record<string, unknown>;
};

const requireString = (v: unknown, field: string): string => {
  if (typeof v !== "string" || v.length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return v;
};

const requireNumber = (v: unknown, field: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v)) {
    throw new Error(`${field} must be an integer`);
  }
  return v;
};

/**
 * Builds a Pulse Envelope from GitHub webhook headers and payload.
 *
 * event_type rules:
 *   - with action: {event_name}.{action}
 *   - without action: {event_name}.received (fallback)
 *
 * subject extra fields (events.md §6):
 *   - repository / repository_id: always present
 *   - number: pull_request / issues events only
 *   - url: html_url for pull_request / issues, compare or top-level html_url otherwise
 */
export const extractEnvelope = (headers: HeadersLike, payload: unknown): Envelope => {
  const eventName = headers.get("X-GitHub-Event");
  if (!eventName) throw new Error("missing X-GitHub-Event header");

  const deliveryId = headers.get("X-GitHub-Delivery");
  if (!deliveryId) throw new Error("missing X-GitHub-Delivery header");

  const p = asRecord(payload);

  const action = typeof p["action"] === "string" ? p["action"] : null;
  const eventType = action ? `${eventName}.${action}` : `${eventName}.received`;

  const repo = asRecord(p["repository"] ?? null);
  const repository = requireString(repo["full_name"], "repository.full_name");
  const repositoryId = requireNumber(repo["id"], "repository.id");

  const subject = buildSubject(eventName, p, repository, repositoryId);

  return {
    id: crypto.randomUUID(),
    source: "github",
    source_event_id: deliveryId,
    event_type: eventType,
    received_at: new Date().toISOString(),
    subject,
    payload,
  };
};

const buildSubject = (
  eventName: string,
  p: Record<string, unknown>,
  repository: string,
  repositoryId: number,
): Envelope["subject"] => {
  if (eventName === "pull_request") {
    const pr = asRecord(p["pull_request"] ?? null);
    const number = requireNumber(pr["number"], "pull_request.number");
    const url = requireString(pr["html_url"], "pull_request.html_url");
    return { type: "pull_request", repository, repository_id: repositoryId, number, url };
  }

  if (eventName === "issues") {
    const issue = asRecord(p["issue"] ?? null);
    const number = requireNumber(issue["number"], "issue.number");
    const url = requireString(issue["html_url"], "issue.html_url");
    return { type: "issue", repository, repository_id: repositoryId, number, url };
  }

  // push etc.: take url from compare or html_url
  const url =
    typeof p["compare"] === "string"
      ? p["compare"]
      : typeof p["html_url"] === "string"
        ? p["html_url"]
        : "";

  return { type: eventName, repository, repository_id: repositoryId, url };
};

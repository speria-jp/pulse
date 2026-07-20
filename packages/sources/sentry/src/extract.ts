import { SUBJECT_TEXT_MAX, type Envelope, type HeadersLike } from "@pulse/shared";

const asRecord = (v: unknown): Record<string, unknown> => {
  if (v == null || typeof v !== "object" || Array.isArray(v)) {
    throw new Error("payload must be an object");
  }
  return v as Record<string, unknown>;
};

/**
 * Subject strings are bounded (events.md §1) and Sentry's titles are free text
 * built from whatever caused the exception, so truncate instead of rejecting —
 * an over-long title is not a reason to drop the event.
 */
const optString = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v.slice(0, SUBJECT_TEXT_MAX) : undefined;

/** `subject.url` is a reference a consumer may follow, so drop other schemes. */
const optUrl = (v: unknown): string | undefined => {
  const s = optString(v);
  return s !== undefined && /^https?:\/\//.test(s) ? s : undefined;
};

export const extractEnvelope = (headers: HeadersLike, payload: unknown): Envelope => {
  const resource = headers.get("Sentry-Hook-Resource");
  if (!resource) throw new Error("missing Sentry-Hook-Resource header");

  const requestId = headers.get("Request-ID");
  if (!requestId) throw new Error("missing Request-ID header");

  const p = asRecord(payload);
  const action = typeof p["action"] === "string" ? p["action"] : null;
  const eventType = action ? `${resource}.${action}` : `${resource}.received`;

  const data =
    typeof p["data"] === "object" && p["data"] != null
      ? (p["data"] as Record<string, unknown>)
      : {};

  const subject = buildSubject(resource, data, p);

  return {
    id: crypto.randomUUID(),
    source: "sentry",
    source_event_id: requestId,
    event_type: eventType,
    received_at: new Date().toISOString(),
    subject,
    payload,
  };
};

const buildSubject = (
  resource: string,
  data: Record<string, unknown>,
  _root: Record<string, unknown>,
): Envelope["subject"] => {
  switch (resource) {
    case "issue":
      return buildIssueSubject(data);
    case "event_alert":
      return buildEventAlertSubject(data);
    case "metric_alert":
      return buildMetricAlertSubject(data);
    case "error":
      return buildErrorSubject(data);
    case "comment":
      return buildCommentSubject(data);
    case "seer":
      return buildSeerSubject(data);
    case "installation":
      return buildInstallationSubject(data);
    default:
      return { type: resource };
  }
};

const buildIssueSubject = (data: Record<string, unknown>): Envelope["subject"] => {
  const issue = data["issue"] as Record<string, unknown> | undefined;
  if (!issue) return { type: "issue" };

  const project = issue["project"] as Record<string, unknown> | undefined;
  const subject: Envelope["subject"] = { type: "issue" };

  const projectSlug = optString(project?.["slug"]);
  if (projectSlug) subject.project_slug = projectSlug;

  const shortId = optString(issue["shortId"]);
  if (shortId) subject.short_id = shortId;

  const title = optString(issue["title"]);
  if (title) subject.title = title;

  const url = optUrl(issue["web_url"]);
  if (url) subject.url = url;

  return subject;
};

const buildEventAlertSubject = (data: Record<string, unknown>): Envelope["subject"] => {
  const subject: Envelope["subject"] = { type: "event_alert" };

  const event = data["event"] as Record<string, unknown> | undefined;
  const projectSlug = optString(event?.["project"]);
  if (projectSlug) subject.project_slug = projectSlug;

  const triggeredRule = optString(data["triggered_rule"]);
  if (triggeredRule) subject.triggered_rule = triggeredRule;

  const url = optUrl(event?.["web_url"]);
  if (url) subject.url = url;

  return subject;
};

const buildMetricAlertSubject = (data: Record<string, unknown>): Envelope["subject"] => {
  const subject: Envelope["subject"] = { type: "metric_alert" };

  const metricAlert = data["metric_alert"] as Record<string, unknown> | undefined;
  const alertRule = metricAlert?.["alert_rule"] as Record<string, unknown> | undefined;
  const alertRuleName = optString(alertRule?.["name"]);
  if (alertRuleName) subject.alert_rule_name = alertRuleName;

  const url = optUrl(data["web_url"]);
  if (url) subject.url = url;

  return subject;
};

const buildErrorSubject = (data: Record<string, unknown>): Envelope["subject"] => {
  const subject: Envelope["subject"] = { type: "error" };

  const error = data["error"] as Record<string, unknown> | undefined;
  if (!error) return subject;

  const projectSlug = optString(error["project"]);
  if (projectSlug) subject.project_slug = projectSlug;

  const issueId = optString(error["issue_id"]);
  if (issueId) subject.issue_id = issueId;

  const title = optString(error["title"]);
  if (title) subject.title = title;

  const url = optUrl(error["web_url"]);
  if (url) subject.url = url;

  return subject;
};

const buildCommentSubject = (data: Record<string, unknown>): Envelope["subject"] => {
  const subject: Envelope["subject"] = { type: "comment" };

  const projectSlug = optString(data["project_slug"]);
  if (projectSlug) subject.project_slug = projectSlug;

  const issueId = optString(data["issue_id"]);
  if (issueId) subject.issue_id = issueId;

  const commentId = optString(data["comment_id"]);
  if (commentId) subject.comment_id = commentId;

  return subject;
};

const buildSeerSubject = (data: Record<string, unknown>): Envelope["subject"] => {
  const subject: Envelope["subject"] = { type: "seer" };

  const groupId = optString(data["group_id"]);
  if (groupId) subject.group_id = groupId;

  return subject;
};

const buildInstallationSubject = (data: Record<string, unknown>): Envelope["subject"] => {
  const subject: Envelope["subject"] = { type: "installation" };

  const installation = data["installation"] as Record<string, unknown> | undefined;
  const uuid = optString(installation?.["uuid"]);
  if (uuid) subject.uuid = uuid;

  return subject;
};

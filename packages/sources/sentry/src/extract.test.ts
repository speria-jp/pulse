import { describe, expect, it } from "vitest";
import { extractEnvelope } from "./extract.js";

const REQUEST_ID = "a]b2c3d4-e5f6-7890-abcd-ef1234567890";

const makeHeaders = (
  resource: string,
  requestId = REQUEST_ID,
  timestamp = "2026-07-21T12:00:00Z",
): Headers => {
  const h = new Headers();
  h.set("Sentry-Hook-Resource", resource);
  h.set("Request-ID", requestId);
  h.set("Sentry-Hook-Timestamp", timestamp);
  return h;
};

const ISSUE_PAYLOAD = {
  action: "created",
  installation: { uuid: "inst-uuid-123" },
  data: {
    issue: {
      id: "99001",
      shortId: "PROJ-42",
      title: "TypeError: Cannot read property 'foo' of undefined",
      status: "unresolved",
      platform: "javascript",
      project: { slug: "my-project", name: "My Project" },
      url: "https://sentry.io/api/0/issues/99001/",
      web_url: "https://sentry.io/organizations/my-org/issues/99001/",
    },
  },
  actor: { type: "user", id: 1, name: "Jane" },
};

const EVENT_ALERT_PAYLOAD = {
  action: "triggered",
  installation: { uuid: "inst-uuid-123" },
  data: {
    event: {
      title: "Error: Something broke",
      project: "my-project",
      web_url: "https://sentry.io/organizations/my-org/issues/99001/events/abc123/",
    },
    triggered_rule: "High Error Rate Alert",
    issue_alert: {
      id: 456,
      title: "High Error Rate Alert",
    },
  },
  actor: { type: "application", id: 2, name: "sentry" },
};

const METRIC_ALERT_PAYLOAD = {
  action: "critical",
  installation: { uuid: "inst-uuid-123" },
  data: {
    metric_alert: {
      id: "789",
      alert_rule: { name: "Transaction Duration" },
      title: "Transaction Duration is above 5000ms",
    },
    description_text: "Transaction Duration is above 5000ms",
    web_url: "https://sentry.io/organizations/my-org/alerts/rules/details/789/",
  },
  actor: { type: "application", id: 2, name: "sentry" },
};

const ERROR_PAYLOAD = {
  action: "created",
  installation: { uuid: "inst-uuid-123" },
  data: {
    error: {
      title: "ZeroDivisionError: division by zero",
      issue_id: "99002",
      project: "my-project",
      url: "https://sentry.io/api/0/issues/99002/events/def456/",
      web_url: "https://sentry.io/organizations/my-org/issues/99002/events/def456/",
    },
  },
  actor: { type: "user", id: 1, name: "Jane" },
};

const COMMENT_PAYLOAD = {
  action: "created",
  installation: { uuid: "inst-uuid-123" },
  data: {
    comment: "This looks like a regression from last deploy",
    comment_id: "777",
    issue_id: "99001",
    project_slug: "my-project",
    timestamp: "2026-07-21T12:00:00Z",
  },
  actor: { type: "user", id: 1, name: "Jane" },
};

const SEER_PAYLOAD = {
  action: "root_cause_analysis_completed",
  installation: { uuid: "inst-uuid-123" },
  data: {
    run_id: "run-abc",
    group_id: "99001",
  },
  actor: { type: "application", id: 2, name: "sentry" },
};

const INSTALLATION_PAYLOAD = {
  action: "created",
  installation: { uuid: "inst-uuid-123" },
  data: {
    installation: { uuid: "inst-uuid-123" },
  },
  actor: { type: "user", id: 1, name: "Jane" },
};

describe("extractEnvelope: Sentry source adapter", () => {
  describe("event_type generation", () => {
    it("issue created → event_type: issue.created", () => {
      const envelope = extractEnvelope(makeHeaders("issue"), ISSUE_PAYLOAD);
      expect(envelope.event_type).toBe("issue.created");
    });

    it("event_alert triggered → event_type: event_alert.triggered", () => {
      const envelope = extractEnvelope(makeHeaders("event_alert"), EVENT_ALERT_PAYLOAD);
      expect(envelope.event_type).toBe("event_alert.triggered");
    });

    it("metric_alert critical → event_type: metric_alert.critical", () => {
      const envelope = extractEnvelope(makeHeaders("metric_alert"), METRIC_ALERT_PAYLOAD);
      expect(envelope.event_type).toBe("metric_alert.critical");
    });

    it("falls back to {resource}.received when action is missing", () => {
      const payload = { data: {}, installation: { uuid: "x" }, actor: { type: "user" } };
      const envelope = extractEnvelope(makeHeaders("issue"), payload);
      expect(envelope.event_type).toBe("issue.received");
    });
  });

  describe("source and source_event_id", () => {
    it("source is sentry", () => {
      const envelope = extractEnvelope(makeHeaders("issue"), ISSUE_PAYLOAD);
      expect(envelope.source).toBe("sentry");
    });

    it("extracts Request-ID as source_event_id", () => {
      const envelope = extractEnvelope(makeHeaders("issue"), ISSUE_PAYLOAD);
      expect(envelope.source_event_id).toBe(REQUEST_ID);
    });
  });

  describe("subject extraction: issue", () => {
    it("extracts project_slug, short_id, title, url from an issue event", () => {
      const envelope = extractEnvelope(makeHeaders("issue"), ISSUE_PAYLOAD);
      expect(envelope.subject).toEqual({
        type: "issue",
        project_slug: "my-project",
        short_id: "PROJ-42",
        title: "TypeError: Cannot read property 'foo' of undefined",
        url: "https://sentry.io/organizations/my-org/issues/99001/",
      });
    });
  });

  describe("subject extraction: event_alert", () => {
    it("extracts project_slug, triggered_rule, url from an event_alert event", () => {
      const envelope = extractEnvelope(makeHeaders("event_alert"), EVENT_ALERT_PAYLOAD);
      expect(envelope.subject).toEqual({
        type: "event_alert",
        project_slug: "my-project",
        triggered_rule: "High Error Rate Alert",
        url: "https://sentry.io/organizations/my-org/issues/99001/events/abc123/",
      });
    });
  });

  describe("subject extraction: metric_alert", () => {
    it("extracts alert_rule_name and url from a metric_alert event", () => {
      const envelope = extractEnvelope(makeHeaders("metric_alert"), METRIC_ALERT_PAYLOAD);
      expect(envelope.subject).toEqual({
        type: "metric_alert",
        alert_rule_name: "Transaction Duration",
        url: "https://sentry.io/organizations/my-org/alerts/rules/details/789/",
      });
    });
  });

  describe("subject extraction: error", () => {
    it("extracts project_slug, issue_id, title, url from an error event", () => {
      const envelope = extractEnvelope(makeHeaders("error"), ERROR_PAYLOAD);
      expect(envelope.subject).toEqual({
        type: "error",
        project_slug: "my-project",
        issue_id: "99002",
        title: "ZeroDivisionError: division by zero",
        url: "https://sentry.io/organizations/my-org/issues/99002/events/def456/",
      });
    });
  });

  describe("subject extraction: comment", () => {
    it("extracts project_slug, issue_id, comment_id from a comment event", () => {
      const envelope = extractEnvelope(makeHeaders("comment"), COMMENT_PAYLOAD);
      expect(envelope.subject).toEqual({
        type: "comment",
        project_slug: "my-project",
        issue_id: "99001",
        comment_id: "777",
      });
    });
  });

  describe("subject extraction: seer", () => {
    it("extracts group_id from a seer event", () => {
      const envelope = extractEnvelope(makeHeaders("seer"), SEER_PAYLOAD);
      expect(envelope.subject).toEqual({
        type: "seer",
        group_id: "99001",
      });
    });
  });

  describe("subject extraction: installation", () => {
    it("extracts uuid from an installation event", () => {
      const envelope = extractEnvelope(makeHeaders("installation"), INSTALLATION_PAYLOAD);
      expect(envelope.subject).toEqual({
        type: "installation",
        uuid: "inst-uuid-123",
      });
    });
  });

  describe("subject extraction: unknown resource", () => {
    it("falls back to minimal subject for unknown resource types", () => {
      const payload = {
        action: "triggered",
        installation: { uuid: "x" },
        data: {},
        actor: { type: "user" },
      };
      const envelope = extractEnvelope(makeHeaders("future_resource"), payload);
      expect(envelope.subject).toEqual({ type: "future_resource" });
    });
  });

  describe("payload storage", () => {
    it("stores the payload without any transformation", () => {
      const envelope = extractEnvelope(makeHeaders("issue"), ISSUE_PAYLOAD);
      expect(envelope.payload).toBe(ISSUE_PAYLOAD);
    });
  });

  describe("error cases", () => {
    it("throws when Sentry-Hook-Resource header is missing", () => {
      const h = new Headers();
      h.set("Request-ID", REQUEST_ID);
      expect(() => extractEnvelope(h, ISSUE_PAYLOAD)).toThrow();
    });

    it("throws when Request-ID header is missing", () => {
      const h = new Headers();
      h.set("Sentry-Hook-Resource", "issue");
      expect(() => extractEnvelope(h, ISSUE_PAYLOAD)).toThrow();
    });

    it("throws when payload is not an object", () => {
      expect(() => extractEnvelope(makeHeaders("issue"), "not an object")).toThrow();
    });
  });
});

// --- subject bounds (events.md §1) ---

const issueWith = (issue: Record<string, unknown>): unknown => ({
  action: "created",
  installation: { uuid: "inst-uuid-123" },
  data: { issue: { id: "1", shortId: "MY-APP-1", project: { slug: "my-app" }, ...issue } },
});

describe("subject bounds", () => {
  it("truncates a free-text title instead of dropping the event", () => {
    // A Sentry title is built from whatever caused the exception, so it can be
    // arbitrarily long. It lands in the hot events row, which the notification and
    // list read path touches on every call (architecture.md §5.3).
    const envelope = extractEnvelope(
      makeHeaders("issue"),
      issueWith({ title: `TypeError: ${"A".repeat(500_000)}` }),
    );

    expect(typeof envelope.subject["title"]).toBe("string");
    expect((envelope.subject["title"] as string).length).toBe(200);
    expect(envelope.subject["type"]).toBe("issue");
  });

  it("keeps an http(s) web_url and drops any other scheme", () => {
    const ok = extractEnvelope(
      makeHeaders("issue"),
      issueWith({ web_url: "https://sentry.io/issues/1/" }),
    );
    expect(ok.subject.url).toBe("https://sentry.io/issues/1/");

    for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd"]) {
      const envelope = extractEnvelope(makeHeaders("issue"), issueWith({ web_url: url }));
      expect(envelope.subject.url, url).toBeUndefined();
    }
  });
});

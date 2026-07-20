import { describe, expect, it } from "vitest";
import { extractEnvelope } from "./extract.js";

const DELIVERY_ID = "72d3162e-cc78-11e3-81ab-4c9367dc0958";

const makeHeaders = (event: string, deliveryId = DELIVERY_ID): Headers => {
  const h = new Headers();
  h.set("X-GitHub-Event", event);
  h.set("X-GitHub-Delivery", deliveryId);
  return h;
};

const PR_PAYLOAD = {
  action: "opened",
  number: 42,
  pull_request: {
    number: 42,
    html_url: "https://github.com/speria-jp/example/pull/42",
  },
  repository: {
    id: 123456,
    full_name: "speria-jp/example",
  },
};

const ISSUE_PAYLOAD = {
  action: "opened",
  issue: {
    number: 7,
    html_url: "https://github.com/speria-jp/example/issues/7",
  },
  repository: {
    id: 123456,
    full_name: "speria-jp/example",
  },
};

const PUSH_PAYLOAD = {
  ref: "refs/heads/main",
  compare: "https://github.com/speria-jp/example/compare/abc...def",
  repository: {
    id: 123456,
    full_name: "speria-jp/example",
  },
};

describe("extractEnvelope: GitHub source adapter", () => {
  describe("event_type generation", () => {
    it("pull_request event + action: opened → event_type: pull_request.opened", () => {
      const envelope = extractEnvelope(makeHeaders("pull_request"), PR_PAYLOAD);
      expect(envelope.event_type).toBe("pull_request.opened");
    });

    it("push event without action → event_type: push.received (fallback)", () => {
      const envelope = extractEnvelope(makeHeaders("push"), PUSH_PAYLOAD);
      expect(envelope.event_type).toBe("push.received");
    });

    it("issues event + action: opened → event_type: issues.opened", () => {
      const envelope = extractEnvelope(makeHeaders("issues"), ISSUE_PAYLOAD);
      expect(envelope.event_type).toBe("issues.opened");
    });
  });

  describe("source_event_id", () => {
    it("extracts X-GitHub-Delivery as source_event_id", () => {
      const envelope = extractEnvelope(makeHeaders("pull_request"), PR_PAYLOAD);
      expect(envelope.source_event_id).toBe(DELIVERY_ID);
    });
  });

  describe("source", () => {
    it("source is github", () => {
      const envelope = extractEnvelope(makeHeaders("pull_request"), PR_PAYLOAD);
      expect(envelope.source).toBe("github");
    });
  });

  describe("subject extraction", () => {
    it("extracts subject from a pull_request event", () => {
      const envelope = extractEnvelope(makeHeaders("pull_request"), PR_PAYLOAD);
      expect(envelope.subject).toEqual({
        type: "pull_request",
        repository: "speria-jp/example",
        repository_id: 123456,
        number: 42,
        url: "https://github.com/speria-jp/example/pull/42",
      });
    });

    it("extracts subject from an issues event", () => {
      const envelope = extractEnvelope(makeHeaders("issues"), ISSUE_PAYLOAD);
      expect(envelope.subject).toEqual({
        type: "issue",
        repository: "speria-jp/example",
        repository_id: 123456,
        number: 7,
        url: "https://github.com/speria-jp/example/issues/7",
      });
    });

    it("subject for a push event (no number)", () => {
      const envelope = extractEnvelope(makeHeaders("push"), PUSH_PAYLOAD);
      expect(envelope.subject).toEqual({
        type: "push",
        repository: "speria-jp/example",
        repository_id: 123456,
        url: "https://github.com/speria-jp/example/compare/abc...def",
      });
      expect(envelope.subject.number).toBeUndefined();
    });

    it("includes the immutable repository_id in the subject", () => {
      const envelope = extractEnvelope(makeHeaders("pull_request"), PR_PAYLOAD);
      expect(envelope.subject.repository_id).toBe(123456);
    });
  });

  describe("payload storage", () => {
    it("stores the payload without any transformation", () => {
      const envelope = extractEnvelope(makeHeaders("pull_request"), PR_PAYLOAD);
      expect(envelope.payload).toBe(PR_PAYLOAD);
    });
  });

  describe("error cases", () => {
    it("throws when the X-GitHub-Delivery header is missing", () => {
      const h = new Headers();
      h.set("X-GitHub-Event", "pull_request");
      expect(() => extractEnvelope(h, PR_PAYLOAD)).toThrow();
    });

    it("throws when the X-GitHub-Event header is missing", () => {
      const h = new Headers();
      h.set("X-GitHub-Delivery", DELIVERY_ID);
      expect(() => extractEnvelope(h, PR_PAYLOAD)).toThrow();
    });

    it("throws when repository info is missing", () => {
      const payloadNoRepo = {
        action: "opened",
        pull_request: { number: 1, html_url: "https://x" },
      };
      expect(() => extractEnvelope(makeHeaders("pull_request"), payloadNoRepo)).toThrow();
    });
  });
});

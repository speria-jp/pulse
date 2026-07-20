import { describe, expect, it } from "vitest";
import type { NotificationEvent } from "./notification.js";
import { NotificationEventSchema } from "./notification.js";

// Sample notification event that matches the spec (events.md §3)
const validNotification = {
  v: 1,
  type: "pulse.event.available",
  id: "evt_123",
  kind: "github.pull_request.opened",
  subject: {
    type: "pull_request",
    repository: "speria-jp/example",
    number: 42,
    url: "https://github.com/speria-jp/example/pull/42",
  },
};

describe("NotificationEventSchema: valid cases", () => {
  it("parses successfully for a notification line that matches the spec", () => {
    const result = NotificationEventSchema.safeParse(validNotification);
    expect(result.success).toBe(true);
  });

  it("has the expected fields on the parsed data", () => {
    const result = NotificationEventSchema.safeParse(validNotification);
    if (!result.success) throw new Error("parse failed");
    expect(result.data.v).toBe(1);
    expect(result.data.type).toBe("pulse.event.available");
    expect(result.data.id).toBe("evt_123");
    expect(result.data.kind).toBe("github.pull_request.opened");
    expect(result.data.subject).toEqual(validNotification.subject);
  });

  it("embeds the subject as-is and has no source-specific top-level fields", () => {
    // .strict() rejects source-specific fields placed at the top level
    const withTopLevelRepository = {
      ...validNotification,
      repository: "speria-jp/example",
    };
    const result = NotificationEventSchema.safeParse(withTopLevelRepository);
    expect(result.success).toBe(false);
  });

  it("accepts a subject with only type (e.g. a source without URLs)", () => {
    const minimalSubject = {
      v: 1,
      type: "pulse.event.available",
      id: "evt_456",
      kind: "github.push.received",
      subject: { type: "push" },
    };
    const result = NotificationEventSchema.safeParse(minimalSubject);
    expect(result.success).toBe(true);
  });
});

describe("NotificationEventSchema: kind validation", () => {
  it("accepts kind in the 3-segment {source}.{entity}.{action} format", () => {
    const result = NotificationEventSchema.safeParse({
      ...validNotification,
      kind: "github.pull_request.opened",
    });
    expect(result.success).toBe(true);
  });

  it("rejects a kind with 2 segments", () => {
    const result = NotificationEventSchema.safeParse({
      ...validNotification,
      kind: "github.pull_request",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a kind with 4 segments", () => {
    const result = NotificationEventSchema.safeParse({
      ...validNotification,
      kind: "github.pull_request.review.submitted",
    });
    expect(result.success).toBe(false);
  });

  it("rejects a kind containing uppercase letters", () => {
    const result = NotificationEventSchema.safeParse({
      ...validNotification,
      kind: "GitHub.pull_request.opened",
    });
    expect(result.success).toBe(false);
  });
});

describe("NotificationEventSchema: literal type validation", () => {
  it("rejects v when it is not 1", () => {
    const result = NotificationEventSchema.safeParse({
      ...validNotification,
      v: 2,
    });
    expect(result.success).toBe(false);
  });

  it("rejects type when it is not pulse.event.available", () => {
    const result = NotificationEventSchema.safeParse({
      ...validNotification,
      type: "pulse.event.other",
    });
    expect(result.success).toBe(false);
  });
});

describe("NotificationEvent: type-level guarantee that payload is excluded", () => {
  it("does not have a payload key on the type (compile-time check)", () => {
    // Verify the type has no payload key.
    // Use TypeScript's type system to guarantee payload cannot exist at the type level.
    type HasPayload = "payload" extends keyof NotificationEvent ? true : false;
    const check: HasPayload = false;
    expect(check).toBe(false);
  });

  it("does not include a payload field in the parse result", () => {
    // A .strict()-equivalent schema either strips or rejects extra fields
    const withPayload = {
      ...validNotification,
      payload: { action: "opened" },
    };
    const result = NotificationEventSchema.safeParse(withPayload);
    // strict() fails; strip removes payload
    // Either way, verify the parse result contains no payload
    if (result.success) {
      expect(Object.prototype.hasOwnProperty.call(result.data, "payload")).toBe(false);
    }
    // Rejection also guarantees payload cannot be carried through
  });
});

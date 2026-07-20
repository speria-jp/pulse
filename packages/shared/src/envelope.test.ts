import { describe, expect, it } from "vitest";
import { EnvelopeSchema, SubjectSchema } from "./envelope.js";

// Sample envelope that matches the spec
const validEnvelope = {
  id: "evt_abc123",
  source: "github",
  source_event_id: "deadbeef-1234-5678-abcd-deadbeef0000",
  event_type: "pull_request.opened",
  received_at: "2026-07-20T12:34:56Z",
  subject: {
    type: "pull_request",
    repository: "speria-jp/example",
    repository_id: 123456,
    number: 42,
    url: "https://github.com/speria-jp/example/pull/42",
  },
  payload: {
    action: "opened",
    pull_request: { title: "feat: add feature" },
  },
};

describe("EnvelopeSchema: valid cases", () => {
  it("parses successfully for an envelope that matches the spec", () => {
    const result = EnvelopeSchema.safeParse(validEnvelope);
    expect(result.success).toBe(true);
  });

  it("subject.number is optional (e.g. for push events)", () => {
    const withoutNumber = {
      ...validEnvelope,
      subject: {
        type: "push",
        repository: "speria-jp/example",
        repository_id: 123456,
        url: "https://github.com/speria-jp/example",
      },
    };
    const result = EnvelopeSchema.safeParse(withoutNumber);
    expect(result.success).toBe(true);
  });

  it("accepts arbitrary JSON for payload (no schema validation)", () => {
    const withArbitraryPayload = {
      ...validEnvelope,
      payload: [1, "two", { nested: true }],
    };
    const result = EnvelopeSchema.safeParse(withArbitraryPayload);
    expect(result.success).toBe(true);
  });

  it("accepts payload even when it is null", () => {
    const withNullPayload = { ...validEnvelope, payload: null };
    const result = EnvelopeSchema.safeParse(withNullPayload);
    expect(result.success).toBe(true);
  });

  it("accepts received_at as an ISO 8601 UTC string", () => {
    const result = EnvelopeSchema.safeParse(validEnvelope);
    if (!result.success) throw new Error("parse failed");
    expect(result.data.received_at).toBe("2026-07-20T12:34:56Z");
  });
});

describe("SubjectSchema: generalized subject (events.md §1)", () => {
  it("parses a subject with only type (url and extra fields are optional)", () => {
    const result = EnvelopeSchema.safeParse({
      ...validEnvelope,
      subject: { type: "message" },
    });
    expect(result.success).toBe(true);
  });

  it("accepts adapter-defined extra fields of string | number", () => {
    const result = EnvelopeSchema.safeParse({
      ...validEnvelope,
      subject: { type: "issue", channel: "C123", priority: 2 },
    });
    expect(result.success).toBe(true);
  });

  it("rejects extra fields holding an object / array / boolean", () => {
    for (const bad of [{ nested: true }, [1, 2], false]) {
      const result = EnvelopeSchema.safeParse({
        ...validEnvelope,
        subject: { type: "issue", extra: bad },
      });
      expect(result.success).toBe(false);
    }
  });

  it("rejects a subject without type", () => {
    const result = EnvelopeSchema.safeParse({
      ...validEnvelope,
      subject: { repository: "speria-jp/example" },
    });
    expect(result.success).toBe(false);
  });
});

describe("EnvelopeSchema: rejects when a required field is missing", () => {
  const requiredFields = [
    "id",
    "source",
    "source_event_id",
    "event_type",
    "received_at",
    "subject",
    "payload",
  ] as const;

  for (const field of requiredFields) {
    it(`rejects when ${field} is missing`, () => {
      const withoutField = { ...validEnvelope };
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete (withoutField as Record<string, unknown>)[field];
      const result = EnvelopeSchema.safeParse(withoutField);
      expect(result.success).toBe(false);
    });
  }
});

describe("EnvelopeSchema: id / source_event_id validation", () => {
  it("rejects an empty string for id", () => {
    const result = EnvelopeSchema.safeParse({ ...validEnvelope, id: "" });
    expect(result.success).toBe(false);
  });

  it("rejects an empty string for source_event_id", () => {
    const result = EnvelopeSchema.safeParse({
      ...validEnvelope,
      source_event_id: "",
    });
    expect(result.success).toBe(false);
  });
});

describe("EnvelopeSchema: event_type validation", () => {
  it("accepts a value in {entity}.{action} format for event_type", () => {
    const result = EnvelopeSchema.safeParse({
      ...validEnvelope,
      event_type: "pull_request.opened",
    });
    expect(result.success).toBe(true);
  });

  it("rejects an event_type value with no dot", () => {
    const result = EnvelopeSchema.safeParse({
      ...validEnvelope,
      event_type: "pull_request",
    });
    expect(result.success).toBe(false);
  });

  it("rejects an event_type value with 3 segments (entity.sub.action)", () => {
    const result = EnvelopeSchema.safeParse({
      ...validEnvelope,
      event_type: "a.b.c",
    });
    expect(result.success).toBe(false);
  });

  it("rejects an event_type value containing uppercase letters", () => {
    const result = EnvelopeSchema.safeParse({
      ...validEnvelope,
      event_type: "Pull_Request.Opened",
    });
    expect(result.success).toBe(false);
  });

  it("rejects an event_type value containing special characters", () => {
    const result = EnvelopeSchema.safeParse({
      ...validEnvelope,
      event_type: "pull-request.opened",
    });
    expect(result.success).toBe(false);
  });
});

describe("EnvelopeSchema: received_at validation", () => {
  it("rejects a datetime string that is not ISO 8601", () => {
    const result = EnvelopeSchema.safeParse({
      ...validEnvelope,
      received_at: "2026/07/20 12:34:56",
    });
    expect(result.success).toBe(false);
  });
});

// --- bounds (events.md §1) ---

describe("subject / envelope bounds", () => {
  it("rejects a subject string over 200 characters, including adapter extras", () => {
    const long = "x".repeat(201);
    expect(SubjectSchema.safeParse({ type: long }).success).toBe(false);
    expect(SubjectSchema.safeParse({ type: "issue", title: long }).success).toBe(false);
    // the boundary itself is allowed
    expect(SubjectSchema.safeParse({ type: "issue", title: "x".repeat(200) }).success).toBe(true);
    // numbers are unaffected
    expect(SubjectSchema.safeParse({ type: "issue", repository_id: 123 }).success).toBe(true);
  });

  it("accepts only http(s) for subject.url", () => {
    for (const url of ["https://github.com/a/b", "http://localhost:8787/x"]) {
      expect(SubjectSchema.safeParse({ type: "issue", url }).success, url).toBe(true);
    }
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,x",
      "file:///etc/passwd",
      "ftp://x/y",
    ]) {
      expect(SubjectSchema.safeParse({ type: "issue", url }).success, url).toBe(false);
    }
  });

  it("rejects source_event_id / event_type over 200 characters", () => {
    expect(
      EnvelopeSchema.safeParse({ ...validEnvelope, source_event_id: "d".repeat(201) }).success,
    ).toBe(false);
    // the pattern also has to still hold, so build an over-long but well-formed value
    expect(
      EnvelopeSchema.safeParse({ ...validEnvelope, event_type: `${"a".repeat(200)}.opened` })
        .success,
    ).toBe(false);
    expect(EnvelopeSchema.safeParse(validEnvelope).success).toBe(true);
  });
});

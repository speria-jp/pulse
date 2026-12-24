import { describe, expect, it } from "vitest";
import {
  AdminStatusResponseSchema,
  DeleteInboxDefinitionResponseSchema,
  InboxDefinitionListResponseSchema,
  InboxDefinitionResponseSchema,
  PutInboxDefinitionRequestSchema,
  PutInboxDefinitionResponseSchema,
} from "./api.js";

const definition = { subscribe: [{ source: "github", event_types: ["pull_request.*"] }] };

describe("PutInboxDefinitionRequestSchema", () => {
  it.each([
    ["a revision", 3],
    ["null (the inbox must not exist)", null],
  ])("accepts %s as expected_revision", (_label, expected_revision) => {
    expect(
      PutInboxDefinitionRequestSchema.safeParse({ expected_revision, definition }).success,
    ).toBe(true);
  });

  it.each([
    ["0", { expected_revision: 0, definition }],
    ["a fraction", { expected_revision: 1.5, definition }],
    ["a missing value", { definition }],
  ])("rejects %s as expected_revision", (_label, body) => {
    expect(PutInboxDefinitionRequestSchema.safeParse(body).success).toBe(false);
  });

  it("validates definition as an inbox definition", () => {
    const body = { expected_revision: null, definition: { ...definition, schedule: {} } };
    expect(PutInboxDefinitionRequestSchema.safeParse(body).success).toBe(false);
  });

  it("rejects unknown top-level keys", () => {
    const body = { expected_revision: null, definition, inbox: "orca-router" };
    expect(PutInboxDefinitionRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe("InboxDefinitionResponseSchema", () => {
  it("reads an omitted subscribe as []", () => {
    const body = { inbox: "routine", revision: 4, definition: { retention_seconds: 604800 } };
    expect(InboxDefinitionResponseSchema.parse(body).definition).toEqual({
      subscribe: [],
      retention_seconds: 604800,
    });
  });
});

describe("InboxDefinitionListResponseSchema", () => {
  it("parses the instance's definitions", () => {
    const body = { revision: 12, inboxes: { "orca-router": { revision: 12, definition } } };
    expect(InboxDefinitionListResponseSchema.parse(body)).toEqual(body);
  });

  it("rejects an inbox key that is not a valid inbox name", () => {
    const body = { revision: 1, inboxes: { "a/b": { revision: 1, definition } } };
    expect(InboxDefinitionListResponseSchema.safeParse(body).success).toBe(false);
  });
});

describe("write responses", () => {
  const counts = { schedule_count_before: 1, schedule_count_after: 0 };

  it.each([
    [
      "PutInboxDefinitionResponseSchema",
      PutInboxDefinitionResponseSchema,
      { inbox: "a", revision: 2, changed: true, ...counts },
    ],
    [
      "DeleteInboxDefinitionResponseSchema",
      DeleteInboxDefinitionResponseSchema,
      { inbox: "a", revision: 2, ...counts },
    ],
  ])("%s rejects unknown keys and negative schedule counts", (_label, schema, body) => {
    expect(schema.safeParse(body).success).toBe(true);
    expect(schema.safeParse({ ...body, extra: 1 }).success).toBe(false);
    expect(schema.safeParse({ ...body, schedule_count_after: -1 }).success).toBe(false);
  });
});

describe("AdminStatusResponseSchema", () => {
  it("accepts inbox_definitions: true", () => {
    const body = { deploy_id: "d1", inbox_definitions: true };
    expect(AdminStatusResponseSchema.parse(body)).toEqual(body);
  });

  it("accepts a body without inbox_definitions (a Worker that predates them)", () => {
    expect(AdminStatusResponseSchema.parse({ deploy_id: null })).toEqual({ deploy_id: null });
  });

  it("rejects inbox_definitions: false", () => {
    const body = { deploy_id: null, inbox_definitions: false };
    expect(AdminStatusResponseSchema.safeParse(body).success).toBe(false);
  });
});

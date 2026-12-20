import { describe, expect, it } from "vitest";
import { LeasedEventSchema } from "./index.js";

const grant = {
  id: "evt_1",
  source: "github",
  source_event_id: "d1",
  event_type: "issues.opened",
  received_at: 1,
  status: "leased",
  attempts: 1,
  subject: '{ "type": "issue" }',
  payload: null,
  lease_id: "lease_1",
  lease_expires_at: 300001,
};
describe("LeasedEventSchema", () => {
  it("preserves a complete grant with null payload", () => {
    expect(LeasedEventSchema.parse(grant)).toEqual(grant);
  });
  it.each([
    { extra: 1 },
    { status: "pending" },
    { lease_id: "" },
    { subject: "not-json" },
    { subject: '{"type":42}' },
  ])("rejects invalid fields %j", (fields) => {
    expect(LeasedEventSchema.safeParse({ ...grant, ...fields }).success).toBe(false);
  });
  it("requires payload", () => {
    const { payload: _payload, ...missing } = grant;
    expect(LeasedEventSchema.safeParse(missing).success).toBe(false);
  });
});

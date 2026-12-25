/**
 * Testcases: docs/specs/testcases/ingress.md §Routing — what a reader does with a routing
 * snapshot that arrives without a definitions body (architecture.md §3.1).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { acceptRoutingSnapshot, cachedRouting, resetRoutingCache } from "./routing.js";

const CONFIG = { inboxes: { default: { subscribe: [] } } };

beforeEach(() => {
  resetRoutingCache();
});

describe("acceptRoutingSnapshot", () => {
  it("answers a snapshot without a body from the revision the caller held", () => {
    acceptRoutingSnapshot(null, { revision: 3, config: JSON.stringify(CONFIG) }, 1_000);
    const base = cachedRouting();

    expect(acceptRoutingSnapshot(base, { revision: 3 }, 2_000)).toEqual(base!.config);
    expect(cachedRouting()).toEqual({ ...base, fetchedAt: 2_000 });
  });

  it.each([
    ["the caller holds nothing", null],
    [
      "the caller holds another revision",
      { revision: 3, config: { inboxes: {} }, fetchedAt: 1_000 },
    ],
  ])("throws on a snapshot without a body when %s", (_label, base) => {
    expect(() => acceptRoutingSnapshot(base, { revision: 4 }, 2_000)).toThrow(
      "routing revision 4 arrived without its definitions",
    );
    expect(cachedRouting()).toBeNull();
  });
});

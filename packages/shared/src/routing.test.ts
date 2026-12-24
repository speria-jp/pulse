import { describe, expect, it } from "vitest";
import { DEFAULTS, MIN_RETENTION_SECONDS } from "./constants.js";
import {
  inboxRetentionSeconds,
  matchesEventType,
  InboxConfigSchema,
  RoutingConfigSchema,
  sameInboxDefinition,
  selectInboxes,
} from "./routing.js";

// Sample routing config that matches the spec (architecture.md §3.1)
const validConfig = {
  inboxes: {
    default: {
      subscribe: [{ source: "github", event_types: ["pull_request.*", "issues.*"] }],
    },
    "ci-watch": {
      subscribe: [{ source: "github", event_types: ["push.*"] }],
    },
  },
};

describe("RoutingConfigSchema", () => {
  it("parses successfully for a config that matches the spec", () => {
    const result = RoutingConfigSchema.safeParse(validConfig);
    expect(result.success).toBe(true);
  });

  it("accepts exact, prefix-wildcard, and match-all patterns", () => {
    const result = RoutingConfigSchema.safeParse({
      inboxes: {
        default: {
          subscribe: [{ source: "github", event_types: ["pull_request.opened", "issues.*", "*"] }],
        },
      },
    });
    expect(result.success).toBe(true);
  });

  it("rejects an unknown key on an inbox, such as a misspelled schedules", () => {
    const result = RoutingConfigSchema.safeParse({ inboxes: { a: { schedule: {} } } });
    expect(result.success).toBe(false);
  });

  it("rejects an invalid event_types pattern (empty string)", () => {
    const result = RoutingConfigSchema.safeParse({
      inboxes: {
        default: { subscribe: [{ source: "github", event_types: [""] }] },
      },
    });
    expect(result.success).toBe(false);
  });

  it("rejects a pattern that is neither exact, prefix, nor match-all", () => {
    for (const pattern of ["pull_request", "*.opened", "a.b.c", "Pull_Request.*"]) {
      const result = RoutingConfigSchema.safeParse({
        inboxes: {
          default: { subscribe: [{ source: "github", event_types: [pattern] }] },
        },
      });
      expect(result.success, `pattern should be rejected: ${pattern}`).toBe(false);
    }
  });

  it("rejects an empty event_types array", () => {
    const result = RoutingConfigSchema.safeParse({
      inboxes: {
        default: { subscribe: [{ source: "github", event_types: [] }] },
      },
    });
    expect(result.success).toBe(false);
  });
});

describe("matchesEventType", () => {
  it("matches an exact pattern only against the same event_type", () => {
    expect(matchesEventType("pull_request.opened", "pull_request.opened")).toBe(true);
    expect(matchesEventType("pull_request.opened", "pull_request.closed")).toBe(false);
  });

  it("matches a prefix wildcard against the entity segment", () => {
    expect(matchesEventType("pull_request.*", "pull_request.opened")).toBe(true);
    expect(matchesEventType("pull_request.*", "pull_request.closed")).toBe(true);
    expect(matchesEventType("pull_request.*", "issues.opened")).toBe(false);
    // must not match a longer entity sharing the prefix
    expect(matchesEventType("pull.*", "pull_request.opened")).toBe(false);
  });

  it("matches * against everything", () => {
    expect(matchesEventType("*", "pull_request.opened")).toBe(true);
    expect(matchesEventType("*", "push.received")).toBe(true);
  });
});

describe("selectInboxes (ingress routing evaluation)", () => {
  const config = RoutingConfigSchema.parse(validConfig);

  it("returns every inbox with a matching rule (fan-out)", () => {
    const both = RoutingConfigSchema.parse({
      inboxes: {
        a: { subscribe: [{ source: "github", event_types: ["*"] }] },
        b: { subscribe: [{ source: "github", event_types: ["push.*"] }] },
      },
    });
    expect(selectInboxes(both, "github", "push.received")).toEqual(["a", "b"]);
  });

  it("routes an event to the inbox whose pattern matches", () => {
    expect(selectInboxes(config, "github", "pull_request.opened")).toEqual(["default"]);
    expect(selectInboxes(config, "github", "push.received")).toEqual(["ci-watch"]);
  });

  it("does not match a rule with a different source", () => {
    expect(selectInboxes(config, "slack", "pull_request.opened")).toEqual([]);
  });

  it("returns an empty array when no inbox matches (drop)", () => {
    expect(selectInboxes(config, "github", "release.published")).toEqual([]);
  });
});

// --- inbox name constraint (architecture.md §4.1) ---

const withInbox = (name: string): unknown => ({
  inboxes: { [name]: { subscribe: [{ source: "github", event_types: ["*"] }] } },
});

describe("RoutingConfigSchema inbox names", () => {
  it("accepts the same names the consumer API accepts", () => {
    for (const name of ["default", "ci-watch", "a", "A1_b-2", "x".repeat(64)]) {
      expect(RoutingConfigSchema.safeParse(withInbox(name)).success, name).toBe(true);
    }
  });

  it("rejects names a consumer request could never read from", () => {
    // Previously any non-empty string was accepted here, so ingress could enqueue
    // to a Durable Object no consumer call could address — events piled up unread.
    for (const name of ["..", "a/../b", "hello world", "日本語", "-lead", "", "x".repeat(65)]) {
      expect(RoutingConfigSchema.safeParse(withInbox(name)).success, JSON.stringify(name)).toBe(
        false,
      );
    }
  });
});

const parse = (retention: unknown) =>
  RoutingConfigSchema.safeParse({
    inboxes: { a: { subscribe: [], retention_seconds: retention } },
  }).success;

describe("retention_seconds", () => {
  it("accepts integers from the minimum up", () => {
    expect(parse(MIN_RETENTION_SECONDS)).toBe(true);
    expect(parse(1209600)).toBe(true);
  });

  it.each([MIN_RETENTION_SECONDS - 1, 7200.5, "7200"])("rejects %s", (value) => {
    expect(parse(value)).toBe(false);
  });
});

describe("subscribe", () => {
  it("may be omitted and then matches nothing", () => {
    const config = RoutingConfigSchema.parse({ inboxes: { routine: {} } });
    expect(config.inboxes["routine"]!.subscribe).toEqual([]);
    expect(selectInboxes(config, "github", "push.received")).toEqual([]);
  });
});

describe("inboxRetentionSeconds", () => {
  const config = RoutingConfigSchema.parse({
    inboxes: { long: { retention_seconds: 172800 }, plain: {} },
  });

  it("returns the declared value", () => {
    expect(inboxRetentionSeconds(config, "long")).toBe(172800);
  });

  it.each([
    ["an inbox without a value", config, "plain"],
    ["an undeclared inbox", config, "missing"],
    ["an absent name", config, undefined],
    ["an absent config", undefined, "long"],
  ] as const)("returns the default for %s", (_label, cfg, name) => {
    expect(inboxRetentionSeconds(cfg, name)).toBe(DEFAULTS.retention_seconds);
  });

  it("does not resolve inherited keys", () => {
    expect(inboxRetentionSeconds(config, "constructor")).toBe(DEFAULTS.retention_seconds);
  });
});

/** Compares two raw definitions the way the admin API does: both parsed first. */
const same = (a: unknown, b: unknown): boolean =>
  sameInboxDefinition(InboxConfigSchema.parse(a), InboxConfigSchema.parse(b));

describe("sameInboxDefinition", () => {
  it("ignores object key order, at any depth", () => {
    const a = {
      retention_seconds: 604800,
      schedules: { report: { cron: "0 0 * * 1", timezone: "UTC", data: { a: 1, b: { c: 2 } } } },
    };
    const b = {
      schedules: { report: { data: { b: { c: 2 }, a: 1 }, timezone: "UTC", cron: "0 0 * * 1" } },
      retention_seconds: 604800,
    };
    expect(same(a, b)).toBe(true);
  });

  it("compares array order", () => {
    const github = { source: "github", event_types: ["push.*", "issues.*"] };
    const sentry = { source: "sentry", event_types: ["*"] };
    const swappedTypes = { ...github, event_types: ["issues.*", "push.*"] };
    expect(same({ subscribe: [github, sentry] }, { subscribe: [github, sentry] })).toBe(true);
    expect(same({ subscribe: [github, sentry] }, { subscribe: [sentry, github] })).toBe(false);
    expect(same({ subscribe: [github] }, { subscribe: [swappedTypes] })).toBe(false);
  });

  it("tells an omitted retention_seconds from an explicit default", () => {
    expect(same({}, { retention_seconds: 86400 })).toBe(false);
  });

  it("reads an omitted subscribe as []", () => {
    expect(same({}, { subscribe: [] })).toBe(true);
  });
});

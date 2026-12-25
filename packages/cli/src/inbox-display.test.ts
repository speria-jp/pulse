/**
 * Testcases: docs/specs/testcases/cli.md §Definition display and diff
 */
import { describe, expect, it } from "vitest";
import { InboxConfigSchema, sameInboxDefinition, type InboxConfig } from "@pulse/shared";
import { diffInboxDefinitions, formatInboxDefinition, unifiedDiff } from "./inbox-display.js";

const definition = (value: unknown): InboxConfig => InboxConfigSchema.parse(value);

describe("formatInboxDefinition", () => {
  it("writes the keys in the file order, whatever order they arrive in", () => {
    const text = formatInboxDefinition(
      "routine",
      definition({
        schedules: { weekly_report: { data: { b: 1, a: 2 }, timezone: "UTC", cron: "0 0 * * 1" } },
        retention_seconds: 604800,
        subscribe: [{ event_types: ["push.*"], source: "github" }],
      }),
    );

    expect(text).toBe(
      [
        "{",
        '  "inbox": "routine",',
        '  "subscribe": [',
        "    {",
        '      "source": "github",',
        '      "event_types": [',
        '        "push.*"',
        "      ]",
        "    }",
        "  ],",
        '  "retention_seconds": 604800,',
        '  "schedules": {',
        '    "weekly_report": {',
        '      "cron": "0 0 * * 1",',
        '      "timezone": "UTC",',
        '      "data": {',
        '        "a": 2,',
        '        "b": 1',
        "      }",
        "    }",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
  });

  it("sorts schedule names and data keys at every depth, and keeps array order", () => {
    const text = formatInboxDefinition(
      "routine",
      definition({
        schedules: {
          zeta: { cron: "0 0 * * 1", timezone: "UTC" },
          alpha: {
            cron: "0 0 * * 1",
            timezone: "UTC",
            data: { list: [{ y: 1, x: 2 }, 3, "b", "a"], nested: { d: null, c: true } },
          },
        },
      }),
    );

    const parsed = JSON.parse(text) as { schedules: Record<string, { data?: unknown }> };
    expect(Object.keys(parsed.schedules)).toEqual(["alpha", "zeta"]);
    expect(JSON.stringify(parsed.schedules["alpha"]!.data)).toBe(
      '{"list":[{"x":2,"y":1},3,"b","a"],"nested":{"c":true,"d":null}}',
    );
  });

  // JSON.stringify would write integer-like keys first, in numeric order
  it("orders integer-like names as strings", () => {
    const text = formatInboxDefinition(
      "routine",
      definition({
        schedules: {
          "9": { cron: "0 0 * * 1", timezone: "UTC", data: { "10": 1, "9": 2, a: 3 } },
          "10": { cron: "0 0 * * 1", timezone: "UTC" },
        },
      }),
    );

    expect(text.indexOf('"10": {')).toBeLessThan(text.indexOf('"9": {'));
    expect(text).toContain('"data": {\n        "10": 1,\n        "9": 2,\n        "a": 3\n      }');
  });

  it("writes an empty subscribe as [] and leaves out what the definition omits", () => {
    expect(formatInboxDefinition("quiet", definition({}))).toBe(
      '{\n  "inbox": "quiet",\n  "subscribe": []\n}\n',
    );
    expect(formatInboxDefinition("empty", definition({ schedules: {} }))).toBe(
      '{\n  "inbox": "empty",\n  "subscribe": [],\n  "schedules": {}\n}\n',
    );
  });

  it("reads back as the same definition", () => {
    const original = definition({
      subscribe: [{ source: "github", event_types: ["pull_request.*", "issues.opened"] }],
      retention_seconds: 7200,
      schedules: { daily: { cron: "0 9 * * *", timezone: "UTC", data: ["x", { k: "v" }] } },
    });

    const { inbox, ...rest } = JSON.parse(formatInboxDefinition("ci", original)) as {
      inbox: string;
    };

    expect(inbox).toBe("ci");
    expect(sameInboxDefinition(definition(rest), original)).toBe(true);
  });
});

describe("unifiedDiff", () => {
  const labels = { from: "a", to: "b" };

  it("is empty for equal texts", () => {
    expect(unifiedDiff("x\ny\n", "x\ny\n", labels)).toBe("");
  });

  it("writes one hunk with three lines of context", () => {
    const before = ["1", "2", "3", "4", "5", "6", "7", "8", "9"].join("\n") + "\n";
    const after = ["1", "2", "3", "4", "five", "6", "7", "8", "9"].join("\n") + "\n";

    expect(unifiedDiff(before, after, labels)).toBe(
      [
        "--- a",
        "+++ b",
        "@@ -2,7 +2,7 @@",
        " 2",
        " 3",
        " 4",
        "-5",
        "+five",
        " 6",
        " 7",
        " 8",
        "",
      ].join("\n"),
    );
  });

  it("writes everything as added against an empty text", () => {
    expect(unifiedDiff("", "x\ny\n", labels)).toBe(
      ["--- a", "+++ b", "@@ -0,0 +1,2 @@", "+x", "+y", ""].join("\n"),
    );
    expect(unifiedDiff("x\n", "", labels)).toBe(
      ["--- a", "+++ b", "@@ -1,1 +0,0 @@", "-x", ""].join("\n"),
    );
  });

  it("diffs two 20,000-line texts that differ in one middle line", () => {
    // A table over every pair of lines would hold 400 million cells
    const lines = Array.from({ length: 20_000 }, (_, i) => `line ${i + 1}`);
    const before = lines.join("\n") + "\n";
    const after = lines.with(9_999, "changed").join("\n") + "\n";

    expect(unifiedDiff(before, after, labels)).toBe(
      [
        "--- a",
        "+++ b",
        "@@ -9997,7 +9997,7 @@",
        " line 9997",
        " line 9998",
        " line 9999",
        "-line 10000",
        "+changed",
        " line 10001",
        " line 10002",
        " line 10003",
        "",
      ].join("\n"),
    );
  });

  it("splits changes more than six unchanged lines apart into separate hunks", () => {
    const lines = Array.from({ length: 20 }, (_, i) => String(i + 1));
    const before = lines.join("\n") + "\n";
    const after = lines.map((l) => (l === "2" || l === "18" ? `${l}!` : l)).join("\n") + "\n";

    const hunks = unifiedDiff(before, after, labels)
      .split("\n")
      .filter((l) => l.startsWith("@@"));

    expect(hunks).toEqual(["@@ -1,5 +1,5 @@", "@@ -15,6 +15,6 @@"]);
  });

  it("keeps changes six unchanged lines apart in one hunk", () => {
    const lines = Array.from({ length: 12 }, (_, i) => String(i + 1));
    const before = lines.join("\n") + "\n";
    const after = lines.map((l) => (l === "2" || l === "9" ? `${l}!` : l)).join("\n") + "\n";

    const hunks = unifiedDiff(before, after, labels)
      .split("\n")
      .filter((l) => l.startsWith("@@"));

    expect(hunks).toEqual(["@@ -1,12 +1,12 @@"]);
  });
});

const github = (pattern: string): InboxConfig =>
  definition({ subscribe: [{ source: "github", event_types: [pattern] }] });

describe("diffInboxDefinitions", () => {
  it("is empty when every inbox is the same definition", () => {
    expect(
      diffInboxDefinitions({ a: github("*") }, { a: github("*") }, { from: "x", to: "y" }),
    ).toBe("");
  });

  it("diffs each inbox that differs, in ascending name order, one side only against /dev/null", () => {
    const text = diffInboxDefinitions(
      { zeta: github("push.*"), same: github("*"), alpha: github("*") },
      { same: github("*"), zeta: github("issues.*"), beta: github("*") },
      { from: "deployed", to: "profile" },
    );

    const headers = text.split("\n").filter((l) => l.startsWith("---") || l.startsWith("+++"));
    expect(headers).toEqual([
      "--- deployed/alpha",
      "+++ /dev/null",
      "--- /dev/null",
      "+++ profile/beta",
      "--- deployed/zeta",
      "+++ profile/zeta",
    ]);
    expect(text).toContain('-        "push.*"\n+        "issues.*"');
    expect(text).toContain('+  "inbox": "beta",');
    expect(text).not.toContain("same");
  });
});

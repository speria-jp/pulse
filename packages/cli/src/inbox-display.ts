/**
 * The normalized display of an inbox definition and the line diff between two
 * displays (cli.md §4, "Displaying a definition"). One display serves every
 * comparison the CLI shows, so a difference in key order alone never shows up as a
 * changed line: `pulse deploy`'s warning about the profile's routing here, and
 * `pulse inbox show` / `diff` / `apply`.
 */
import { sameInboxDefinition, type InboxConfig } from "@pulse/shared";

/**
 * A JSON value with its object keys in the order they are written. Built rather
 * than left to `JSON.stringify`, which writes integer-like keys (`"10"`, `"2"`) first
 * in numeric order whatever order they were inserted in; schedule names and `data`
 * keys can be integer-like.
 */
type Node =
  | { kind: "scalar"; value: string | number | boolean | null }
  | { kind: "array"; items: Node[] }
  | { kind: "object"; entries: [string, Node][] };

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Any JSON value, object keys sorted at every depth, arrays in order. */
const sortedNode = (value: unknown): Node => {
  if (Array.isArray(value)) return { kind: "array", items: value.map(sortedNode) };
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return {
      kind: "object",
      entries: Object.keys(record)
        .toSorted(byCodeUnit)
        .map((key): [string, Node] => [key, sortedNode(record[key])]),
    };
  }
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return { kind: "scalar", value };
  }
  throw new Error(`not a JSON value: ${typeof value}`);
};

const scalar = (value: string | number): Node => ({ kind: "scalar", value });

/** Fixed key order: inbox, subscribe, retention_seconds, schedules (cron, timezone, data). */
const definitionNode = (inbox: string, definition: InboxConfig): Node => {
  const entries: [string, Node][] = [
    ["inbox", scalar(inbox)],
    [
      "subscribe",
      {
        kind: "array",
        items: definition.subscribe.map((rule): Node => ({
          kind: "object",
          entries: [
            ["source", scalar(rule.source)],
            ["event_types", { kind: "array", items: rule.event_types.map(scalar) }],
          ],
        })),
      },
    ],
  ];
  if (definition.retention_seconds !== undefined) {
    entries.push(["retention_seconds", scalar(definition.retention_seconds)]);
  }
  if (definition.schedules !== undefined) {
    const schedules = definition.schedules;
    entries.push([
      "schedules",
      {
        kind: "object",
        entries: Object.keys(schedules)
          .toSorted(byCodeUnit)
          .map((name): [string, Node] => {
            const schedule = schedules[name]!;
            const fields: [string, Node][] = [
              ["cron", scalar(schedule.cron)],
              ["timezone", scalar(schedule.timezone)],
            ];
            if (schedule.data !== undefined) fields.push(["data", sortedNode(schedule.data)]);
            return [name, { kind: "object", entries: fields }];
          }),
      },
    ]);
  }
  return { kind: "object", entries };
};

/** Writes a node the way `JSON.stringify(value, null, 2)` lays it out. */
const render = (node: Node, indent: string): string => {
  const inner = `${indent}  `;
  switch (node.kind) {
    case "scalar":
      return JSON.stringify(node.value);
    case "array":
      if (node.items.length === 0) return "[]";
      return `[\n${node.items.map((item) => inner + render(item, inner)).join(",\n")}\n${indent}]`;
    case "object":
      if (node.entries.length === 0) return "{}";
      return `{\n${node.entries
        .map(([key, value]) => `${inner}${JSON.stringify(key)}: ${render(value, inner)}`)
        .join(",\n")}\n${indent}}`;
  }
};

/**
 * An inbox definition as the definition file shows it: `inbox` first, then
 * `subscribe`, `retention_seconds` and `schedules`; schedule names and the keys inside
 * `data` in ascending order; arrays in their order; two-space indent; a final newline.
 */
export const formatInboxDefinition = (inbox: string, definition: InboxConfig): string =>
  `${render(definitionNode(inbox, definition), "")}\n`;

// --- Line diff ---

type DiffLine = { op: " " | "-" | "+"; text: string };

const CONTEXT_LINES = 3;

const linesOf = (text: string): string[] => {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

/** The edit script of a longest common subsequence, deletions before insertions. */
const lcsScript = (a: string[], b: string[]): DiffLine[] => {
  // common[i][j]: the LCS length of a[i..] and b[j..]
  const common = Array.from({ length: a.length + 1 }, () =>
    Array.from<number>({ length: b.length + 1 }).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      common[i]![j] =
        a[i] === b[j]
          ? common[i + 1]![j + 1]! + 1
          : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
    }
  }
  const script: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      script.push({ op: " ", text: a[i]! });
      i++;
      j++;
    } else if (j >= b.length || (i < a.length && common[i + 1]![j]! >= common[i]![j + 1]!)) {
      script.push({ op: "-", text: a[i]! });
      i++;
    } else {
      script.push({ op: "+", text: b[j]! });
      j++;
    }
  }
  return script;
};

const unchanged = (lines: string[]): DiffLine[] => lines.map((text) => ({ op: " ", text }));

/**
 * `lcsScript` over only the lines between the unchanged leading and trailing ones. Its
 * table is quadratic in the lines it compares, and a definition can run to many
 * thousands of lines (`data`); most edits change a few lines in the middle.
 */
const editScript = (a: string[], b: string[]): DiffLine[] => {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return [
    ...unchanged(a.slice(0, start)),
    ...lcsScript(a.slice(start, endA), b.slice(start, endB)),
    ...unchanged(a.slice(endA)),
  ];
};

/** `start,length` of a hunk side; an empty side names the line before it. */
const range = (before: number, length: number): string =>
  `${length === 0 ? before : before + 1},${length}`;

/**
 * A unified diff of two texts, line by line, with three lines of context and the
 * given `---` / `+++` labels. Empty when the texts are equal.
 */
export const unifiedDiff = (
  before: string,
  after: string,
  labels: { from: string; to: string },
): string => {
  const script = editScript(linesOf(before), linesOf(after));
  const changed = script.flatMap((line, index) => (line.op === " " ? [] : [index]));
  if (changed.length === 0) return "";

  // Changes separated by at most twice the context share a hunk, as in diff(1)
  const hunks: { start: number; end: number }[] = [];
  for (const index of changed) {
    const last = hunks.at(-1);
    if (last !== undefined && index - last.end - 1 <= 2 * CONTEXT_LINES) last.end = index;
    else hunks.push({ start: index, end: index });
  }

  const out = [`--- ${labels.from}`, `+++ ${labels.to}`];
  for (const hunk of hunks) {
    const from = Math.max(0, hunk.start - CONTEXT_LINES);
    const to = Math.min(script.length - 1, hunk.end + CONTEXT_LINES);
    const preceding = script.slice(0, from);
    const lines = script.slice(from, to + 1);
    const count = (ops: string, part: DiffLine[]): number =>
      part.filter((line) => ops.includes(line.op)).length;
    out.push(
      `@@ -${range(count(" -", preceding), count(" -", lines))} ` +
        `+${range(count(" +", preceding), count(" +", lines))} @@`,
      ...lines.map((line) => `${line.op}${line.text}`),
    );
  }
  return `${out.join("\n")}\n`;
};

/**
 * The diff between two sets of inbox definitions, one unified diff per inbox that
 * differs, inboxes in ascending name order. An inbox on one side only is all added
 * or all removed, against `/dev/null`. Labels are `{side}/{inbox}`. Empty when every
 * inbox is the same definition (`sameInboxDefinition`).
 */
export const diffInboxDefinitions = (
  from: Readonly<Record<string, InboxConfig>>,
  to: Readonly<Record<string, InboxConfig>>,
  sides: { from: string; to: string },
): string => {
  const names = [...new Set([...Object.keys(from), ...Object.keys(to)])].toSorted(byCodeUnit);
  return names
    .map((name) => {
      const a = Object.hasOwn(from, name) ? from[name]! : undefined;
      const b = Object.hasOwn(to, name) ? to[name]! : undefined;
      if (a !== undefined && b !== undefined && sameInboxDefinition(a, b)) return "";
      return unifiedDiff(
        a === undefined ? "" : formatInboxDefinition(name, a),
        b === undefined ? "" : formatInboxDefinition(name, b),
        {
          from: a === undefined ? "/dev/null" : `${sides.from}/${name}`,
          to: b === undefined ? "/dev/null" : `${sides.to}/${name}`,
        },
      );
    })
    .join("");
};

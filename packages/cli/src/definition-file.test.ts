/**
 * Testcases: docs/specs/testcases/cli.md §Definition file
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Result } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  readDefinitionFile,
  type DefinitionFile,
  type DefinitionFileError,
} from "./definition-file.js";
import { formatInboxDefinition } from "./inbox-display.js";

const valueOf = (result: Result<DefinitionFile, DefinitionFileError>): DefinitionFile => {
  if (result.isErr()) throw new Error(`expected success, got: ${result.error.message}`);
  return result.value;
};

const messageOf = (result: Result<DefinitionFile, DefinitionFileError>): string => {
  if (result.isOk()) throw new Error("expected an error");
  return result.error.message;
};

describe("readDefinitionFile", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pulse-definition-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const file = async (name: string, content: string): Promise<string> => {
    const path = join(dir, name);
    await writeFile(path, content);
    return path;
  };

  const errorFor = async (content: unknown): Promise<string> => {
    const path = await file("bad.json", JSON.stringify(content));
    return messageOf(await readDefinitionFile(path));
  };

  it("reads the definition, with the name taken from inbox rather than the file name", async () => {
    const definition = {
      subscribe: [{ source: "github", event_types: ["pull_request.*"] }],
      retention_seconds: 259200,
      schedules: {
        weekly_report: { cron: "0 0 * * 1", timezone: "UTC", data: { prompt: "PRs" } },
      },
    };
    const path = await file(
      "something-else.json",
      JSON.stringify({ inbox: "orca-router", ...definition }),
    );

    const read = await readDefinitionFile(path);

    expect(valueOf(read)).toEqual({ inbox: "orca-router", definition });
  });

  it("reads a file with only inbox as an empty subscribe list, leaving the rest omitted", async () => {
    const path = await file("a.json", '{ "inbox": "quiet" }\n');

    const read = await readDefinitionFile(path);

    expect(valueOf(read)).toEqual({ inbox: "quiet", definition: { subscribe: [] } });
    expect(Object.keys(valueOf(read).definition)).toEqual(["subscribe"]);
  });

  it("reads the display of a definition back as the same name and definition", async () => {
    const definition = {
      subscribe: [{ source: "github", event_types: ["push.*", "workflow_run.*"] }],
      retention_seconds: 7200,
      schedules: { daily: { cron: "0 9 * * *", timezone: "UTC" as const, data: { b: 1, a: [2] } } },
    };
    const path = await file("shown.json", formatInboxDefinition("ci-watch", definition));

    const read = await readDefinitionFile(path);

    expect(valueOf(read)).toEqual({ inbox: "ci-watch", definition });
  });

  it("rejects an unknown top-level key, naming it", async () => {
    const message = await errorFor({ inbox: "a", subscribe: [], retention: 7200 });

    expect(message).toContain("bad.json");
    expect(message).toContain('"retention"');
  });

  it("rejects an unknown key inside a subscribe rule, naming it", async () => {
    const message = await errorFor({
      inbox: "a",
      subscribe: [{ source: "github", event_types: ["*"], event_type: ["push.*"] }],
    });

    expect(message).toContain("subscribe.0");
    expect(message).toContain('"event_type"');
  });

  it.each([
    ["a missing inbox", { subscribe: [] }, "inbox"],
    ["an invalid inbox name", { inbox: "../etc" }, "inbox"],
    [
      "retention_seconds below the minimum",
      { inbox: "a", retention_seconds: 60 },
      "retention_seconds",
    ],
    [
      "the reserved schedule source",
      { inbox: "a", subscribe: [{ source: "schedule", event_types: ["*"] }] },
      "subscribe.0.source",
    ],
    [
      "a schedule's cron",
      { inbox: "a", schedules: { daily: { cron: "every day", timezone: "UTC" } } },
      "schedules.daily.cron",
    ],
  ])("rejects %s, naming the field", async (_case, content, field) => {
    const message = await errorFor(content);

    expect(message).toContain(`- ${field}:`);
  });

  it("rejects a file that is not JSON, naming the file", async () => {
    const path = await file("broken.json", '{ "inbox": "a", }');

    const read = await readDefinitionFile(path);

    expect(messageOf(read)).toContain("broken.json is not valid JSON");
  });

  it("rejects JSON that is not an object", async () => {
    const message = await errorFor([{ inbox: "a" }]);

    expect(message).toContain("bad.json");
  });

  it("rejects a file that does not exist, naming it", async () => {
    const read = await readDefinitionFile(join(dir, "missing.json"));

    expect(messageOf(read)).toContain("missing.json");
  });
});

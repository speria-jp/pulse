/**
 * The definition file `pulse inbox diff` / `apply` read (cli.md §4.5): one inbox per
 * file, plain JSON, the inbox's name under `inbox` and its whole definition beside it.
 * The file is the whole definition, so nothing is filled in from the deployed one.
 */
import { readFile } from "node:fs/promises";
import { err, ok, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";
import {
  InboxConfigSchema,
  InboxNameSchema,
  SubscribeRuleSchema,
  type InboxConfig,
} from "@pulse/shared";

// Strict down to the subscribe rules, which the Worker's schema strips: in a file
// written by hand, a misspelled key must be an error rather than a rule that silently
// loses it. Schedules are strict already.
const DefinitionFileSchema = InboxConfigSchema.extend({
  inbox: InboxNameSchema,
  subscribe: z.array(z.strictObject(SubscribeRuleSchema.shape)).default([]),
});

export type DefinitionFile = { inbox: string; definition: InboxConfig };

export type DefinitionFileError = { message: string };

const parseJson = (text: string): Result<unknown, string> => {
  try {
    // try-ok: JSON.parse throws on malformed input, and that is the answer
    return ok(JSON.parse(text));
  } catch (cause) {
    return err(cause instanceof Error ? cause.message : String(cause));
  }
};

const parseDefinitionFile = (
  text: string,
  path: string,
): Result<DefinitionFile, DefinitionFileError> => {
  const json = parseJson(text);
  if (json.isErr()) return err({ message: `${path} is not valid JSON: ${json.error}` });
  const parsed = DefinitionFileSchema.safeParse(json.value);
  if (!parsed.success) {
    return err({
      message:
        `${path} is not a valid inbox definition file:\n` +
        parsed.error.issues
          .map((i) => `  - ${i.path.length === 0 ? "(top level)" : i.path.join(".")}: ${i.message}`)
          .join("\n"),
    });
  }
  const { inbox, ...definition } = parsed.data;
  return ok({ inbox, definition });
};

/** Reads and checks a definition file; the error names the file and every violation. */
export const readDefinitionFile = (
  path: string,
): ResultAsync<DefinitionFile, DefinitionFileError> =>
  ResultAsync.fromPromise(readFile(path, "utf-8"), (cause): DefinitionFileError => ({
    message: `Could not read ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
  })).andThen((text) => parseDefinitionFile(text, path));

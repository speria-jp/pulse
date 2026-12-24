/**
 * pulse inbox show / diff / apply — one inbox's deployed definition as a definition
 * file, a definition file against it, and applying a file. See docs/specs/cli.md §4.5.
 *
 * A consumer's repository keeps the file; the definition in effect is the one stored
 * in the Worker, read and written through the admin API, one inbox at a time. The
 * commands load the profile themselves, and the global --inbox option does not apply
 * to them.
 */
import { parseArgs } from "node:util";
import { InboxNameSchema, type InboxDefinitionEntry } from "@pulse/shared";
import { err, ok, type ResultAsync } from "neverthrow";
import { adminClientFor, type AdminApiError, type AdminClient } from "../admin-api.js";
import { cronTriggerNote } from "../cloudflare.js";
import { loadConfig } from "../config.js";
import { convergeCronTriggerAfterWrite } from "../cron-trigger.js";
import { readDefinitionFile, type DefinitionFile } from "../definition-file.js";
import { diffInboxDefinitions, formatInboxDefinition } from "../inbox-display.js";

const fail = (message: string): never => {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
};

export const inboxShow = async (args: string[]): Promise<void> => {
  const { positionals } = parseArgs({ args, options: {}, allowPositionals: true, strict: true });
  const [inbox] = positionals;
  if (inbox === undefined || positionals.length > 1) {
    return fail("an inbox name is required\n  e.g. pulse inbox show orca-router");
  }
  if (!InboxNameSchema.safeParse(inbox).success) return fail(`invalid inbox name: ${inbox}`);

  const client = adminClientFor(await loadConfig());
  if (client.isErr()) return fail(client.error.message);
  const shown = await client.value.getInboxDefinition(inbox);
  if (shown.isErr()) {
    return fail(
      shown.error.code === "not_found"
        ? `inbox '${inbox}' is not declared in the deployed inbox definitions`
        : shown.error.message,
    );
  }
  process.stdout.write(formatInboxDefinition(shown.value.inbox, shown.value.definition));
};

/** The inbox's deployed definition and revision; `null` when it is not declared. */
const currentDefinition = (
  client: AdminClient,
  inbox: string,
): ResultAsync<InboxDefinitionEntry | null, AdminApiError> =>
  client
    .getInboxDefinition(inbox)
    .map(({ revision, definition }): InboxDefinitionEntry | null => ({ revision, definition }))
    .orElse((error) => (error.code === "not_found" ? ok(null) : err(error)));

/**
 * The deployed definition against the file, as a unified diff of their displays
 * (cli.md §4). Empty when they are the same definition in the Worker's sense, so
 * `diff` and `apply` agree with what a `PUT` would call unchanged.
 */
const definitionDiff = (file: DefinitionFile, current: InboxDefinitionEntry | null): string =>
  diffInboxDefinitions(
    current === null ? {} : { [file.inbox]: current.definition },
    { [file.inbox]: file.definition },
    { from: "deployed", to: "file" },
  );

const FILE_OPTION = { file: { type: "string", short: "f" } } as const;

/** diff(1)'s codes: 0 the same, 1 different, 2 trouble. */
type DiffExit = 0 | 1 | 2;

const diffError = (message: string): DiffExit => {
  process.stderr.write(`error: ${message}\n`);
  return 2;
};

const compareWithDeployed = async (args: string[]): Promise<DiffExit> => {
  const { values } = parseArgs({ args, options: FILE_OPTION, strict: true });
  if (values.file === undefined) {
    return diffError(
      "a definition file is required\n  e.g. pulse inbox diff -f pulse/orca-router.json",
    );
  }
  const file = await readDefinitionFile(values.file);
  if (file.isErr()) return diffError(file.error.message);

  const client = adminClientFor(await loadConfig());
  if (client.isErr()) return diffError(client.error.message);
  const current = await currentDefinition(client.value, file.value.inbox);
  if (current.isErr()) return diffError(current.error.message);

  const diff = definitionDiff(file.value, current.value);
  process.stdout.write(diff);
  return diff === "" ? 0 : 1;
};

/**
 * Exit 1 means "differs" here, so no error may reach the top-level boundary, which
 * exits 1 (cli.md §4.5). The exit code is set rather than exited with, so a long diff
 * on a pipe is written in full.
 */
export const inboxDiff = async (args: string[]): Promise<void> => {
  process.exitCode = await diffExitCode(args);
};

const diffExitCode = async (args: string[]): Promise<DiffExit> => {
  try {
    // try-ok: diff is its own exception boundary, so an unexpected failure exits 2, not 1
    return await compareWithDeployed(args);
  } catch (cause) {
    return diffError(cause instanceof Error ? cause.message : String(cause));
  }
};

const writeResult = (inbox: string, revision: number, changed: boolean): void => {
  process.stdout.write(JSON.stringify({ inbox, revision, changed }) + "\n");
};

/**
 * Reads the current definition, shows the diff, and writes the file's definition
 * naming the revision it read, so a write that lands in between is refused rather
 * than overwritten unseen. No prompt: `diff` is the check before it (cli.md §4.5).
 */
export const inboxApply = async (args: string[]): Promise<void> => {
  const { values } = parseArgs({ args, options: FILE_OPTION, strict: true });
  if (values.file === undefined) {
    return fail(
      "a definition file is required\n  e.g. pulse inbox apply -f pulse/orca-router.json",
    );
  }
  const file = await readDefinitionFile(values.file);
  if (file.isErr()) return fail(file.error.message);
  const { inbox, definition } = file.value;

  const config = await loadConfig();
  const client = adminClientFor(config);
  if (client.isErr()) return fail(client.error.message);
  const current = await currentDefinition(client.value, inbox);
  if (current.isErr()) return fail(current.error.message);

  // An undeclared inbox always differs, so an empty diff has a current revision
  const diff = definitionDiff(file.value, current.value);
  if (diff === "" && current.value !== null) {
    process.stderr.write(`No changes: inbox '${inbox}' already has this definition.\n`);
    return writeResult(inbox, current.value.revision, false);
  }
  process.stderr.write(diff);

  const written = await client.value.putInboxDefinition(inbox, {
    expected_revision: current.value?.revision ?? null,
    definition,
  });
  if (written.isErr()) {
    return fail(
      written.error.code === "conflict"
        ? `inbox '${inbox}' changed between reading and writing it; nothing was written. ` +
            `Re-run \`pulse inbox apply -f ${values.file}\`.`
        : written.error.message,
    );
  }
  process.stderr.write(
    written.value.changed
      ? `Applied the definition of inbox '${inbox}' (revision ${written.value.revision})\n`
      : `The Worker already had this definition of inbox '${inbox}'; nothing was written\n`,
  );

  // Exit 1 when the trigger had to change and could not: the definition stays applied
  const converged = await convergeCronTriggerAfterWrite(config, written.value);
  if (converged.isErr()) return fail(converged.error.message);
  const note = converged.value === null ? null : cronTriggerNote(converged.value);
  if (note !== null) process.stderr.write(`${note}\n`);

  writeResult(inbox, written.value.revision, written.value.changed);
};

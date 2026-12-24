/**
 * pulse inbox show — one inbox's deployed definition, as a definition file. See
 * docs/specs/cli.md §4.5.
 *
 * A consumer's repository keeps the file; the definition in effect is the one stored
 * in the Worker, read through the admin API. The command loads the profile itself,
 * and the global --inbox option does not apply to it.
 */
import { parseArgs } from "node:util";
import { InboxNameSchema } from "@pulse/shared";
import { adminClientFor } from "../admin-api.js";
import { loadConfig } from "../config.js";
import { formatInboxDefinition } from "../inbox-display.js";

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

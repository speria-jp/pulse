/**
 * pulse inbox — inbox views (list / peek), management (create / update / delete), and
 * definition files (show / diff / apply, in inbox-apply.ts). See docs/specs/cli.md §4.
 *
 * An inbox exists by having a definition in the deployed Worker (architecture.md §3.1).
 * The management commands write one inbox's definition through the admin API, and
 * converge the Cron Trigger when the instance's schedule count crosses 0 (cli.md §4.2).
 */
import { parseArgs } from "node:util";
import {
  DEFAULTS,
  INBOX_NAME_PATTERN,
  InboxConfigSchema,
  type InboxConfig,
  type SubscribeRule,
} from "@pulse/shared";
import { adminClientFor, type AdminClient } from "../admin-api.js";
import { createApiClient, type ApiClient } from "../api-client.js";
import { cronTriggerNote } from "../cloudflare.js";
import { loadConfig, type Config } from "../config.js";
import { convergeCronTriggerAfterWrite, type ScheduleCounts } from "../cron-trigger.js";
import { inboxApply, inboxDiff, inboxShow } from "./inbox-apply.js";

// INBOX_NAME_PATTERN comes from @pulse/shared, the same definition the routing
// schema and the worker's consumer API use.

const INBOX_USAGE = `Usage: pulse inbox <subcommand>

Subcommands:
  list                    Every deployed inbox, with its rules and event counts
  peek [--max N]          Look at the inbox's events without leasing them
  create <inbox> --subscribe <source>:<pattern> ...
                          Declare an inbox with these subscribe rules
  update <inbox> --subscribe <source>:<pattern> ...
                          Replace an inbox's subscribe rules, keeping the rest
  delete <inbox>          Delete an inbox's definition (stored events expire)
  show <inbox>            Print the deployed definition, as a definition file
  diff -f <file>          Compare a definition file with the deployed definition
                          (exit 0: the same, 1: different, 2: an error)
  apply -f <file>         Make a definition file the inbox's whole definition,
                          printing the diff first (no prompt)

The definitions are stored in the Worker and written through the admin API (uses
the profile's admin token).

A definition file is one inbox's definition in JSON, named by its "inbox" key;
\`pulse inbox show <inbox> > <file>\` writes one. Never put a secret in it.
-f is short for --file.
`;

/**
 * Help and an unknown subcommand need no profile; show / diff / apply load it
 * themselves (cli.md §4.5).
 */
export const inboxCommand = async (
  args: string[],
  inboxOverride: string | undefined,
): Promise<void> => {
  if (args.includes("--help") || args.includes("-h")) {
    process.stderr.write(INBOX_USAGE);
    return;
  }

  const subcommand = args[0];
  const rest = args.slice(1);

  switch (subcommand) {
    case "show":
      return inboxShow(rest);
    case "diff":
      return inboxDiff(rest);
    case "apply":
      return inboxApply(rest);
    case "list":
    case "peek":
    case "create":
    case "update":
    case "delete":
      return withProfile(subcommand, rest, inboxOverride);
    default:
      process.stderr.write(INBOX_USAGE);
      process.exit(1);
  }
};

const withProfile = async (
  subcommand: "list" | "peek" | "create" | "update" | "delete",
  args: string[],
  inboxOverride: string | undefined,
): Promise<void> => {
  const config = await loadConfig();
  // The global --inbox option targets the consumer API (cli.md §4.3)
  if (inboxOverride !== undefined) config.inbox = inboxOverride;
  const api = createApiClient(config);

  switch (subcommand) {
    case "list":
      return inboxList(api, config);
    case "peek":
      return inboxPeek(api, args);
    case "create":
      return inboxCreate(config, args);
    case "update":
      return inboxUpdate(config, args);
    case "delete":
      return inboxDelete(config, args);
  }
};

const fail = (message: string): never => {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
};

// --- Views ---

const countsFor = async (
  api: ApiClient,
  inbox: string,
): Promise<{ counts: Record<string, number>; total: number }> => {
  const res = await api.peek(1000, undefined, inbox);
  if (!res.ok) {
    process.stderr.write(`error: ${res.error.message}\n`);
    process.exit(1);
  }
  const events = res.data as Array<{ status: string }>;
  const counts: Record<string, number> = { pending: 0, leased: 0, dead_lettered: 0, completed: 0 };
  for (const event of events) {
    if (event.status in counts) counts[event.status]!++;
  }
  return { counts, total: events.length };
};

// Definitions come from the Worker, counts from the consumer API (cli.md §4.1)
const inboxList = async (api: ApiClient, config: Config): Promise<void> => {
  const client = adminClientFor(config);
  if (client.isErr()) return fail(client.error.message);
  const listed = await client.value.listInboxDefinitions();
  if (listed.isErr()) return fail(listed.error.message);

  const { inboxes } = listed.value;
  for (const name of Object.keys(inboxes).toSorted()) {
    const { definition } = inboxes[name]!;
    const { counts, total } = await countsFor(api, name);
    process.stdout.write(
      JSON.stringify({
        inbox: name,
        counts,
        total,
        subscribe: definition.subscribe,
        retention_seconds: definition.retention_seconds ?? DEFAULTS.retention_seconds,
        // Names only: `pulse schedule list` shows the times (cli.md §4.4)
        schedules: Object.keys(definition.schedules ?? {}).toSorted(),
      }) + "\n",
    );
  }
};

const inboxPeek = async (api: ApiClient, args: string[]): Promise<void> => {
  const { values } = parseArgs({
    args,
    options: {
      max: { type: "string", default: "10" },
    },
    strict: false,
  });

  const max = parseInt(values.max as string, 10);
  const res = await api.peek(max);

  if (!res.ok) {
    process.stderr.write(`error: ${res.error.message}\n`);
    process.exit(1);
  }

  const events = res.data as unknown[];
  for (const event of events) {
    process.stdout.write(JSON.stringify(event) + "\n");
  }
};

// --- Management (create / update / delete) ---

type ManageArgs = { name: string; subscribe: string[] };

const parseManageArgs = (args: string[], subcommand: string): ManageArgs => {
  const { values, positionals } = parseArgs({
    args,
    options: {
      subscribe: { type: "string", multiple: true },
    },
    allowPositionals: true,
  });

  const name = positionals[0];
  if (!name) {
    process.stderr.write(
      `error: inbox name is required\n  e.g. pulse inbox ${subcommand} ci-watch --subscribe github:push.*\n`,
    );
    process.exit(1);
  }
  if (!INBOX_NAME_PATTERN.test(name)) {
    process.stderr.write(`error: invalid inbox name: ${name}\n`);
    process.exit(1);
  }

  return { name, subscribe: values.subscribe ?? [] };
};

/** Parses repeated `--subscribe <source>:<pattern>` flags into subscribe rules */
const parseSubscribeFlags = (raw: string[]): SubscribeRule[] => {
  const bySource = new Map<string, string[]>();
  for (const item of raw) {
    const idx = item.indexOf(":");
    if (idx <= 0 || idx === item.length - 1) {
      process.stderr.write(
        `error: invalid --subscribe format: ${item}\n  expected <source>:<pattern>, e.g. github:pull_request.*\n`,
      );
      process.exit(1);
    }
    const source = item.slice(0, idx);
    const pattern = item.slice(idx + 1);
    const patterns = bySource.get(source) ?? [];
    patterns.push(pattern);
    bySource.set(source, patterns);
  }
  return [...bySource.entries()].map(([source, event_types]) => ({ source, event_types }));
};

/** Checked locally, before any request: the values are the user's own flags */
const validDefinition = (definition: InboxConfig): InboxConfig => {
  const parsed = InboxConfigSchema.safeParse(definition);
  if (!parsed.success) {
    return fail(
      "invalid subscribe rules\n" +
        parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n"),
    );
  }
  return parsed.data;
};

const adminClient = (config: Config): AdminClient => {
  const client = adminClientFor(config);
  return client.isErr() ? fail(client.error.message) : client.value;
};

/** The Cron Trigger after a write: exit 1 when it had to change and could not */
const convergeAfterWrite = async (config: Config, counts: ScheduleCounts): Promise<void> => {
  const converged = await convergeCronTriggerAfterWrite(config, counts);
  if (converged.isErr()) return fail(converged.error.message);
  const note = converged.value === null ? null : cronTriggerNote(converged.value);
  if (note !== null) process.stderr.write(`${note}\n`);
};

const inboxCreate = async (config: Config, args: string[]): Promise<void> => {
  const { name, subscribe } = parseManageArgs(args, "create");
  if (subscribe.length === 0) {
    process.stderr.write(
      "error: --subscribe is required for create\n  e.g. pulse inbox create ci-watch --subscribe github:push.*\n",
    );
    process.exit(1);
  }
  const definition = validDefinition({ subscribe: parseSubscribeFlags(subscribe) });
  const client = adminClient(config);

  // `null`: only if the inbox does not exist yet (api.md §4)
  const written = await client.putInboxDefinition(name, { expected_revision: null, definition });
  if (written.isErr()) {
    return fail(
      written.error.code === "conflict"
        ? `inbox '${name}' already exists. Use \`pulse inbox update ${name}\` to change its rules.`
        : written.error.message,
    );
  }
  process.stderr.write(`Created inbox '${name}' (revision ${written.value.revision})\n`);
  await convergeAfterWrite(config, written.value);
};

const inboxUpdate = async (config: Config, args: string[]): Promise<void> => {
  const { name, subscribe } = parseManageArgs(args, "update");
  if (subscribe.length === 0) {
    process.stderr.write(
      "error: --subscribe is required for update (rules are replaced as a whole)\n",
    );
    process.exit(1);
  }
  const rules = validDefinition({ subscribe: parseSubscribeFlags(subscribe) }).subscribe;
  const client = adminClient(config);

  const current = await client.getInboxDefinition(name);
  if (current.isErr()) {
    return fail(
      current.error.code === "not_found"
        ? `inbox '${name}' does not exist. Use \`pulse inbox create ${name}\` to add it.`
        : current.error.message,
    );
  }

  // Only the rules change; the compare-and-swap keeps a concurrent write from being lost
  const written = await client.putInboxDefinition(name, {
    expected_revision: current.value.revision,
    definition: { ...current.value.definition, subscribe: rules },
  });
  if (written.isErr()) {
    return fail(
      written.error.code === "conflict"
        ? `inbox '${name}' changed between reading and writing it. Re-run the command.`
        : written.error.message,
    );
  }
  process.stderr.write(
    written.value.changed
      ? `Updated the subscribe rules of inbox '${name}' (revision ${written.value.revision})\n`
      : `The subscribe rules of inbox '${name}' are already these; nothing was written\n`,
  );
  await convergeAfterWrite(config, written.value);
};

const inboxDelete = async (config: Config, args: string[]): Promise<void> => {
  const { name } = parseManageArgs(args, "delete");
  const client = adminClient(config);

  const deleted = await client.deleteInboxDefinition(name);
  if (deleted.isErr()) {
    return fail(
      deleted.error.code === "not_found" ? `inbox '${name}' does not exist` : deleted.error.message,
    );
  }
  process.stderr.write(
    `Deleted inbox '${name}'.\n` +
      "Stored events are not deleted; they expire via retention (the default, 24h).\n",
  );
  await convergeAfterWrite(config, deleted.value);
};

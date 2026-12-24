/**
 * pulse inbox — inbox views (list / peek) and management (create / update / delete).
 * See docs/specs/cli.md §4.
 *
 * An inbox exists by being declared in the routing config (architecture.md §3.1).
 * Management commands edit the profile config's `routing` and run `pulse deploy`
 * to apply it (`--no-deploy` to edit only).
 */
import { parseArgs } from "node:util";
import {
  DEFAULTS,
  INBOX_NAME_PATTERN,
  RoutingConfigSchema,
  type RoutingConfig,
  type SubscribeRule,
} from "@pulse/shared";
import { adminClientFor } from "../admin-api.js";
import type { ApiClient } from "../api-client.js";
import { loadConfig, saveConfig, resolveProfile, type Config } from "../config.js";
import { SUPPORTED_SOURCES } from "../sources.js";
import { deployCommand } from "./deploy.js";

// INBOX_NAME_PATTERN comes from @pulse/shared, the same definition the routing
// schema and the worker's consumer API use.

export const inboxCommand = async (
  api: ApiClient,
  config: Config,
  args: string[],
): Promise<void> => {
  const subcommand = args[0];
  const rest = args.slice(1);

  switch (subcommand) {
    case "list":
      return inboxList(api, config);
    case "peek":
      return inboxPeek(api, rest);
    case "create":
      return inboxCreate(rest);
    case "update":
      return inboxUpdate(rest);
    case "delete":
      return inboxDelete(rest);
    default:
      process.stderr.write("usage: pulse inbox <list|peek|create|update|delete> [options]\n");
      process.exit(1);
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

type ManageArgs = { name: string; subscribe: string[]; noDeploy: boolean };

const parseManageArgs = (args: string[], subcommand: string): ManageArgs => {
  const { values, positionals } = parseArgs({
    args,
    options: {
      subscribe: { type: "string", multiple: true },
      "no-deploy": { type: "boolean", default: false },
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

  return { name, subscribe: values.subscribe ?? [], noDeploy: values["no-deploy"] ?? false };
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

/**
 * Materializes the routing config. A profile without one runs on the implicit
 * default (the "default" inbox subscribes to everything), so the first
 * management operation writes that behavior out explicitly — otherwise the
 * default inbox would silently stop receiving events (cli.md §4.2).
 */
const materializeRouting = (config: Config): RoutingConfig => {
  if (config.routing) return config.routing;
  return {
    inboxes: {
      default: {
        subscribe: SUPPORTED_SOURCES.map((source) => ({ source, event_types: ["*"] })),
      },
    },
  };
};

/** Validates and saves the new routing, then deploys unless --no-deploy */
const applyRouting = async (
  profileName: string,
  config: Config,
  routing: RoutingConfig,
  noDeploy: boolean,
): Promise<void> => {
  const parsed = RoutingConfigSchema.safeParse(routing);
  if (!parsed.success) {
    process.stderr.write(
      "error: invalid routing config\n" +
        parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n") +
        "\n",
    );
    process.exit(1);
  }

  config.routing = parsed.data;
  await saveConfig(profileName, config);
  process.stderr.write("Updated the routing config\n");

  if (noDeploy) {
    process.stderr.write("Skipped deploy (--no-deploy). Run `pulse deploy` to apply.\n");
    return;
  }
  await deployCommand([]);
};

const inboxCreate = async (args: string[]): Promise<void> => {
  const { name, subscribe, noDeploy } = parseManageArgs(args, "create");
  if (subscribe.length === 0) {
    process.stderr.write(
      "error: --subscribe is required for create\n  e.g. pulse inbox create ci-watch --subscribe github:push.*\n",
    );
    process.exit(1);
  }
  const rules = parseSubscribeFlags(subscribe);

  const profileName = await resolveProfile();
  const config = await loadConfig(profileName);
  const routing = materializeRouting(config);

  if (routing.inboxes[name]) {
    process.stderr.write(
      `error: inbox '${name}' already exists. Use \`pulse inbox update ${name}\` to change its rules.\n`,
    );
    process.exit(1);
  }

  routing.inboxes[name] = { subscribe: rules };
  process.stderr.write(`Adding inbox '${name}'\n`);
  await applyRouting(profileName, config, routing, noDeploy);
};

const inboxUpdate = async (args: string[]): Promise<void> => {
  const { name, subscribe, noDeploy } = parseManageArgs(args, "update");
  if (subscribe.length === 0) {
    process.stderr.write(
      "error: --subscribe is required for update (rules are replaced as a whole)\n",
    );
    process.exit(1);
  }
  const rules = parseSubscribeFlags(subscribe);

  const profileName = await resolveProfile();
  const config = await loadConfig(profileName);
  const routing = materializeRouting(config);

  if (!routing.inboxes[name]) {
    process.stderr.write(
      `error: inbox '${name}' does not exist. Use \`pulse inbox create ${name}\` to add it.\n`,
    );
    process.exit(1);
  }

  routing.inboxes[name] = { ...routing.inboxes[name]!, subscribe: rules };
  process.stderr.write(`Updating subscribe rules for inbox '${name}'\n`);
  await applyRouting(profileName, config, routing, noDeploy);
};

const inboxDelete = async (args: string[]): Promise<void> => {
  const { name, noDeploy } = parseManageArgs(args, "delete");

  const profileName = await resolveProfile();
  const config = await loadConfig(profileName);
  const routing = materializeRouting(config);

  if (!routing.inboxes[name]) {
    process.stderr.write(`error: inbox '${name}' does not exist\n`);
    process.exit(1);
  }

  // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
  delete routing.inboxes[name];
  process.stderr.write(
    `Removing inbox '${name}' from the routing config.\n` +
      "Stored events are not deleted; they expire via retention (default 24h).\n",
  );
  if (Object.keys(routing.inboxes).length === 0) {
    process.stderr.write("warning: no inboxes remain; all incoming events will be dropped\n");
  }
  await applyRouting(profileName, config, routing, noDeploy);
};

import { loadConfig, isValidProfileName } from "./config.js";
import { createApiClient } from "./api-client.js";
import { listenCommand } from "./commands/listen.js";
import { claimCommand } from "./commands/claim.js";
import { ackCommand } from "./commands/ack.js";
import { retryCommand } from "./commands/retry.js";
import { eventShowCommand } from "./commands/event-show.js";
import { inboxCommand } from "./commands/inbox.js";
import { runCommand } from "./commands/run.js";
import { nextCommand } from "./commands/next.js";
import { setupCommand } from "./commands/setup.js";
import { deployCommand } from "./commands/deploy.js";
import { connectCommand } from "./commands/connect.js";
import { profileCommand } from "./commands/profile.js";
import { scheduleCommand } from "./commands/schedule.js";

const USAGE = `Usage: pulse <command> [options]

Commands:
  setup       Deploy and set up (idempotent; safe to run repeatedly)
  deploy      Redeploy only the Worker code
  connect     Connect a source (e.g. pulse connect github)
  profile     Manage profiles
  listen      Subscribe to the event stream (JSONL)
  claim       Lease an event
  ack         Report successful processing
  retry       Report a retryable failure
  event show  Show event details
  inbox       Inspect and manage inboxes and their definitions
  schedule    List schedules, or fire one now
  run         lease → run command → ack/retry
  next        Wait for and fetch one event

Global options:
  --profile <name>   Profile to use (takes precedence over the PULSE_PROFILE env var)
  --inbox <name>     Target inbox for consumer commands (default: the config's inbox)
`;

// `pulse inbox diff` keeps exit 1 for "differs", so an invalid global option given
// with it exits 2, as every other error of it does (cli.md §4.5)
const rawArgs = process.argv.slice(2);
const inboxAt = rawArgs.indexOf("inbox");
const optionErrorExit = inboxAt !== -1 && rawArgs[inboxAt + 1] === "diff" ? 2 : 1;

const die = (message: string): never => {
  process.stderr.write(`error: ${message}\n`);
  process.exit(1);
};

// Extract the --profile option shared by all commands.
// If found, set the PULSE_PROFILE env var and return args with it removed.
const extractProfileOption = (args: string[]): string[] => {
  const idx = args.indexOf("--profile");
  if (idx === -1) {
    return args;
  }

  const profileName = args[idx + 1];
  if (!profileName || profileName.startsWith("-")) {
    process.stderr.write("error: --profile option requires a profile name\n");
    process.exit(optionErrorExit);
  }
  // Checked here as well as in config.ts so the message names the option rather
  // than surfacing from whichever command first resolves a path (cli.md §1.1).
  if (!isValidProfileName(profileName)) {
    process.stderr.write(`error: invalid profile name: ${profileName}\n`);
    process.exit(optionErrorExit);
  }

  // Setting PULSE_PROFILE makes resolveProfile() pick it up
  process.env["PULSE_PROFILE"] = profileName;

  // Return the args array with --profile and the profile name removed
  const filtered = [...args];
  filtered.splice(idx, 2);
  return filtered;
};

// Extract the global --inbox option (cli.md §4.3). Applied as the config's
// inbox after loading, so every consumer API call targets it.
let inboxOverride: string | undefined;
const extractInboxOption = (args: string[]): string[] => {
  const idx = args.indexOf("--inbox");
  if (idx === -1) {
    return args;
  }

  const inboxName = args[idx + 1];
  if (!inboxName || inboxName.startsWith("-")) {
    process.stderr.write("error: --inbox option requires an inbox name\n");
    process.exit(optionErrorExit);
  }

  inboxOverride = inboxName;
  const filtered = [...args];
  filtered.splice(idx, 2);
  return filtered;
};

const main = async (): Promise<void> => {
  const args = extractInboxOption(extractProfileOption(rawArgs));
  const command = args[0];

  if (!command || command === "--help" || command === "-h") {
    process.stderr.write(USAGE);
    process.exit(command ? 0 : 1);
  }

  if (command === "setup") {
    return setupCommand(args.slice(1));
  }

  if (command === "deploy") {
    return deployCommand(args.slice(1));
  }

  if (command === "connect") {
    return connectCommand(args.slice(1));
  }

  if (command === "profile") {
    return profileCommand(args.slice(1));
  }

  if (command === "schedule") {
    return scheduleCommand(args.slice(1));
  }

  // Loads the profile itself: `pulse inbox --help` and `show` / `diff` / `apply` must
  // run before it is read (cli.md §4.5)
  if (command === "inbox") {
    return inboxCommand(args.slice(1), inboxOverride);
  }

  // Commands other than setup / deploy / connect / profile / schedule / inbox need the config file for the API client
  const config = await loadConfig();
  if (inboxOverride !== undefined) {
    config.inbox = inboxOverride;
  }
  const api = createApiClient(config);
  const rest = args.slice(command === "event" ? 2 : 1);

  switch (command) {
    case "listen":
      return listenCommand(api, config, rest);
    case "claim":
      return claimCommand(api, rest);
    case "ack":
      return ackCommand(api, rest);
    case "retry":
      return retryCommand(api, rest);
    case "event":
      return eventShowCommand(api, rest);
    case "run":
      return runCommand(api, config, rest);
    case "next":
      return nextCommand(api, rest);
    default:
      die(`unknown command: ${command}`);
  }
};

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});

import { listProfiles, getCurrentProfile, setCurrentProfile, loadConfig } from "../config.js";

// Mask the credential as its first 8 chars + ***
const maskCredential = (credential: string): string => `${credential.slice(0, 8)}***`;

export const profileCommand = async (args: string[]): Promise<void> => {
  const subcommand = args[0];

  switch (subcommand) {
    case "list":
      return profileList();
    case "use":
      return profileUse(args.slice(1));
    case "show":
      return profileShow(args.slice(1));
    default:
      process.stderr.write(
        "Usage: pulse profile <subcommand>\n" +
          "\n" +
          "Subcommands:\n" +
          "  list              List profiles\n" +
          "  use <name>        Switch the default profile\n" +
          "  show [<name>]     Show the contents of config.json\n",
      );
      process.exit(1);
  }
};

const profileList = async (): Promise<void> => {
  const [profiles, current] = await Promise.all([listProfiles(), getCurrentProfile()]);

  if (profiles.length === 0) {
    process.stderr.write("No profiles exist. Create one with `pulse setup --name <name>`.\n");
    return;
  }

  for (const name of profiles) {
    const marker = name === current ? "* " : "  ";
    process.stdout.write(`${marker}${name}\n`);
  }
};

const profileUse = async (args: string[]): Promise<void> => {
  const name = args[0];
  if (!name) {
    process.stderr.write("error: profile name is required\n  e.g. pulse profile use my-pulse\n");
    process.exit(1);
  }

  // Existence check: if reading the given profile's config fails, it does not exist
  const profiles = await listProfiles();
  if (!profiles.includes(name)) {
    process.stderr.write(
      `error: profile '${name}' does not exist\n` +
        `available profiles: ${profiles.length > 0 ? profiles.join(", ") : "(none)"}\n`,
    );
    process.exit(1);
  }

  await setCurrentProfile(name);
  process.stderr.write(`Switched default profile to '${name}'\n`);
};

const profileShow = async (args: string[]): Promise<void> => {
  const name = args[0];
  // When name is omitted, show the current profile
  const config = await loadConfig(name);

  const display = {
    worker_name: config.worker_name,
    endpoint: config.endpoint,
    credential: maskCredential(config.credential),
    inbox: config.inbox,
  };

  process.stdout.write(JSON.stringify(display, null, 2) + "\n");
};

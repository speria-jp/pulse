import { readFile, writeFile, mkdir, readdir, chmod, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { GithubOwnerSchema, RoutingConfigSchema } from "@pulse/shared";

// Base directory, overridable in tests
export const CONFIG_DIR = process.env["PULSE_CONFIG_DIR"] ?? join(homedir(), ".config", "pulse");

// The config directory and the profile directories hold secrets, so they are
// created 0700. The file mode already protects the contents; the directory mode is
// about the listing, which would otherwise tell every local account which Pulse
// instances this user runs (cli.md §1.1).
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/**
 * A profile name is a single path segment under `profiles/` and doubles as the
 * default Cloudflare Worker name (cli.md §1.1).
 *
 * Both roles need the same guard. Without it `--profile ../../..` resolves outside
 * the config directory: `join` collapses the traversal, so `loadConfig` reads and
 * `saveConfig` writes wherever the name points. It also fails early on names
 * Cloudflare will not accept, instead of midway through a deploy.
 */
export const PROFILE_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
export const PROFILE_NAME_MAX_LENGTH = 64;

export const isValidProfileName = (name: string): boolean =>
  name.length <= PROFILE_NAME_MAX_LENGTH && PROFILE_NAME_PATTERN.test(name);

/** Throws with the source of the name, so the user knows which input to fix. */
export const assertValidProfileName = (name: string, source: string): void => {
  if (isValidProfileName(name)) return;
  throw new Error(
    `Invalid profile name from ${source}: '${name}'\n` +
      `  A profile name is at most ${PROFILE_NAME_MAX_LENGTH} characters of letters, digits, ` +
      `hyphen, or underscore, and starts with a letter or digit.`,
  );
};

const profilesDir = (): string => join(CONFIG_DIR, "profiles");
const profileDir = (name: string): string => join(profilesDir(), name);
const configFile = (name: string): string => join(profileDir(name), "config.json");
const currentFile = (): string => join(CONFIG_DIR, "current");

/**
 * Endpoint URL: `https:`, or `http:` on a loopback host.
 *
 * Every request to the endpoint carries the consumer credential or the admin token
 * in an `Authorization` header, so a plain-`http:` endpoint hands both to anything
 * on the path — and `z.string().url()` alone accepted `http:` and every other
 * scheme. Loopback is exempt because it does not reach the network; that is what
 * `wrangler dev` serves on (cli.md §1.1).
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export const EndpointSchema = z.string().refine(
  (value) => {
    let url: URL;
    try {
      // try-ok: an unparseable endpoint is a validation failure, not an exception
      url = new URL(value);
    } catch {
      return false;
    }
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
  },
  { message: "must be an https: URL (http: is allowed only for a loopback host)" },
);

const ConfigSchema = z.object({
  worker_name: z.string().min(1),
  endpoint: EndpointSchema,
  credential: z.string().min(1),
  inbox: z.string().min(1).default("default"),
  // Secrets / deploy info for setup idempotency.
  // Optional because profiles created before this change don't have them.
  encryption_key: z.string().min(1).optional(),
  // Admin token: long-lived control-plane credential for the /admin/* API
  // (docs/specs/security.md §5).
  // Formerly named `setup_nonce`; the old field is not read back
  // (no compat shim while the project is experimental).
  admin_token: z.string().min(1).optional(),
  cloudflare_account_id: z.string().min(1).optional(),
  cloudflare_auth: z.enum(["wrangler", "env"]).optional(),
  // GitHub login the App is expected to belong to, checked at the manifest
  // callback (docs/specs/security.md §5.1). Saved by `pulse connect github` so a
  // later --recreate does not prompt again. Optional: only the github flow uses it.
  github_owner: GithubOwnerSchema.optional(),
  // Legacy: the routing config of a profile written before inbox definitions moved to
  // the Worker (cli.md §1.1). Read only by `pulse deploy` / `pulse setup`, which inject
  // it so the Worker initializes its definitions from it, then remove it.
  routing: RoutingConfigSchema.optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

// Resolve the profile name in order: PULSE_PROFILE env var → current file → error.
// The --profile option is handled by the caller (index.ts).
export const resolveProfile = async (): Promise<string> => {
  const envProfile = process.env["PULSE_PROFILE"];
  if (envProfile) {
    assertValidProfileName(envProfile, "PULSE_PROFILE");
    return envProfile;
  }

  let current: string;
  try {
    // try-ok: give a clear error when the current file does not exist
    current = await readFile(currentFile(), "utf-8");
  } catch {
    throw new Error(
      "No profile is configured.\n" +
        "  Set a default profile with the --profile <name> option,\n" +
        "  the PULSE_PROFILE env var, or `pulse setup --name <name>`.",
    );
  }

  const name = current.trim();
  if (!name) {
    throw new Error(
      `current file is empty: ${currentFile()}\n` +
        "Set a default profile with `pulse setup --name <name>`.",
    );
  }

  assertValidProfileName(name, currentFile());
  return name;
};

export const loadConfig = async (profileName?: string): Promise<Config> => {
  const name = profileName ?? (await resolveProfile());
  assertValidProfileName(name, "the profile name");
  const path = configFile(name);

  let raw: string;
  try {
    // try-ok: give a clear error when the file does not exist
    raw = await readFile(path, "utf-8");
  } catch {
    throw new Error(
      `Config for profile '${name}' not found: ${path}\n` +
        `Run \`pulse setup --name ${name}\` first.`,
    );
  }

  const parsed = ConfigSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) {
    throw new Error(
      `Invalid config file format: ${path}\n` +
        parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n"),
    );
  }

  return parsed.data;
};

/**
 * Creates a directory 0700 and tightens it if it already existed looser.
 *
 * `mkdir`'s mode applies only to directories it creates, and only after the
 * process umask, so a profile directory created before this change stays 0755.
 */
const mkdirPrivate = async (dir: string): Promise<void> => {
  await mkdir(dir, { recursive: true, mode: DIR_MODE });
  await chmod(dir, DIR_MODE);
};

/**
 * Writes config.json atomically, mode 0600.
 *
 * A rewrite in place is a truncate followed by a write: a crash, a full disk, or
 * two `pulse` processes racing leaves a partial file, and config.json is the only
 * copy of `encryption_key` — losing it makes every webhook secret already stored in
 * the Worker undecryptable, with no way to re-derive it. The temporary file is
 * created 0600 in the same directory so the rename is atomic and the secrets are
 * never briefly world-readable (cli.md §1.1).
 */
export const saveConfig = async (profileName: string, config: Config): Promise<void> => {
  assertValidProfileName(profileName, "the profile name");
  await mkdirPrivate(profilesDir());
  const dir = profileDir(profileName);
  await mkdirPrivate(dir);

  const path = configFile(profileName);
  const tmpPath = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const body = JSON.stringify(config, null, 2) + "\n";

  try {
    // try-ok: a failed write must not leave the temporary file behind
    await writeFile(tmpPath, body, { encoding: "utf-8", mode: FILE_MODE });
    // writeFile's mode is masked by the umask, so set it explicitly
    await chmod(tmpPath, FILE_MODE);
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
};

// For setup idempotency checks: returns null if the profile does not exist (unlike loadConfig, no error)
export const loadConfigIfExists = async (profileName: string): Promise<Config | null> => {
  try {
    // try-ok: return null for a missing profile (used to branch on first-time setup)
    return await loadConfig(profileName);
  } catch {
    return null;
  }
};

/**
 * Whether the profile's config.json is present, regardless of whether it loads.
 *
 * `loadConfigIfExists` returns null for both "no profile" and "the file is there but
 * invalid", and setup reads null as a first run — so an unreadable config.json used
 * to make it regenerate every secret, deploying a new `encryption_key` over a live
 * instance whose stored credentials were encrypted with the old one. A
 * config-file problem must not become an unrecoverable instance (cli.md §2.1).
 */
export const configFileExists = async (profileName: string): Promise<boolean> => {
  if (!isValidProfileName(profileName)) return false;
  try {
    // try-ok: absence is the answer, not an error
    await readFile(configFile(profileName), "utf-8");
    return true;
  } catch {
    return false;
  }
};

export const setCurrentProfile = async (name: string): Promise<void> => {
  assertValidProfileName(name, "the profile name");
  await mkdirPrivate(CONFIG_DIR);
  await writeFile(currentFile(), name, "utf-8");
};

export const getCurrentProfile = async (): Promise<string | null> => {
  try {
    // try-ok: return null when the file does not exist
    const content = await readFile(currentFile(), "utf-8");
    const name = content.trim();
    return name || null;
  } catch {
    return null;
  }
};

export const listProfiles = async (): Promise<string[]> => {
  try {
    // try-ok: return an empty array when the profiles directory does not exist
    const entries = await readdir(profilesDir(), { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .toSorted();
  } catch {
    return [];
  }
};

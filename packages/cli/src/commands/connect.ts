/**
 * pulse connect — explicitly starts the connection flow with a source.
 * See docs/specs/cli.md §2.3.
 *
 * GitHub uses the App Manifest flow: a short-lived browser session is created
 * via /admin/sessions and only that session value is put in the URL. The session
 * carries the expected App owner and whether that login is a user or an
 * organization, which is what sends the browser to the right creation page.
 * Sentry uses manual Client Secret entry. All /admin/* calls are authenticated with
 * `Authorization: Bearer <admin_token>` (docs/specs/security.md §5); the token
 * is never put in a URL.
 *
 * Idempotent: exits with a message when the source is already connected,
 * unless `--recreate` is given for github (which rotates the App credential).
 */
import { parseArgs } from "node:util";
import {
  GithubAccountSchema,
  GithubOwnerSchema,
  GithubOwnerTypeSchema,
  type GithubOwnerType,
} from "@pulse/shared";
import { loadConfig, resolveProfile, saveConfig, type Config } from "../config.js";
import { fetchGithubStatus, pollIntervalMs, type GithubConnectStatus } from "../cloudflare.js";
import { SUPPORTED_SOURCES } from "../sources.js";
import { intro, log, note, password, spinner, text } from "../prompts.js";

const POLL_TIMEOUT_MS = 10 * 60 * 1000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const BROWSER_LAUNCH_TIMEOUT_MS = 3000;

/**
 * Opens `url` in the user's browser and reports whether the launch succeeded.
 *
 * The URL carries the session nonce, and the caller only prints it when this
 * returns false (docs/specs/security.md §5.2) — so the result has to be actually
 * determined rather than assumed. No shell is involved: the URL is passed as an
 * argv element, never interpolated into a command string.
 *
 * When the outcome cannot be determined (the opener blocks past the timeout),
 * report failure so the caller falls back to printing the URL: being unable to
 * finish setup is worse than a nonce in a log.
 */
const openBrowser = async (url: string): Promise<boolean> => {
  // Headless machines and the test suite ask for the URL instead of a launch
  if (process.env["PULSE_NO_BROWSER"]) return false;

  const override = process.env["PULSE_BROWSER_BIN"];
  const launch: [string, string[]] = override
    ? [override, []]
    : process.platform === "darwin"
      ? ["open", []]
      : process.platform === "win32"
        ? // cmd treats the first quoted argument as a window title, hence the ""
          ["cmd", ["/c", "start", ""]]
        : ["xdg-open", []];
  const [command, prefixArgs] = launch;

  try {
    // try-ok: launching a browser is best-effort; failure is a return value here
    const { execFile } = await import("node:child_process");
    return await new Promise<boolean>((resolve) => {
      const child = execFile(
        command,
        [...prefixArgs, url],
        { timeout: BROWSER_LAUNCH_TIMEOUT_MS },
        (err) => resolve(err === null),
      );
      child.on("error", () => resolve(false));
    });
  } catch {
    return false;
  }
};

// --- Admin API calls specific to connect ---

type AdminSession = { session: string; expires_at: string };

const createAdminSession = async (
  endpoint: string,
  adminToken: string,
  expectedOwner: string,
  ownerType: GithubOwnerType,
): Promise<AdminSession> => {
  const res = await fetch(`${endpoint}/admin/sessions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ expected_owner: expectedOwner, owner_type: ownerType }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    // An instance deployed before `owner_type` existed rejects the field outright,
    // and its schema error does not say which side is behind.
    const hint =
      res.status === 400
        ? "\n  A deployment that predates `owner_type` rejects it. Run `pulse deploy` to update the Worker."
        : "";
    throw new Error(`Failed to create a session (${res.status}): ${detail}${hint}`);
  }
  return (await res.json()) as AdminSession;
};

const putSourceSecret = async (
  endpoint: string,
  adminToken: string,
  source: string,
  secret: string,
): Promise<void> => {
  const res = await fetch(`${endpoint}/admin/sources/${source}/secret`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ secret }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Failed to save the webhook secret (${res.status}): ${detail}`);
  }
};

// --- GitHub connect flow ---

/**
 * Poll github connect status until it reports connected with a `created_at` that
 * differs from the baseline captured before the flow started. On a first-time
 * connect the baseline is null, so any created_at satisfies this. On --recreate
 * the baseline is the existing created_at, so completion requires the value to
 * change (rotation detection).
 */
const waitForGithubConnected = async (
  endpoint: string,
  adminToken: string,
  baselineCreatedAt: string | null,
): Promise<boolean> => {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      // try-ok: keep polling through transient network errors, e.g. while the Worker is restarting
      const status = await fetchGithubStatus(endpoint, adminToken);
      if (status.app_created && status.created_at !== baselineCreatedAt) return true;
    } catch {
      // Ignore and continue
    }
    await sleep(pollIntervalMs(3000));
  }
  return false;
};

/**
 * Resolves the GitHub login the created App must belong to (security.md §5.1).
 * Order: `--owner` → the profile's `github_owner` → an interactive prompt.
 * Called only once the flow is actually going to run, so an already-connected
 * instance never has to answer for it.
 *
 * Saving is the caller's job, and it waits until `resolveOwnerType` has confirmed
 * the account exists: a login that passes the pattern but not GitHub is a typo,
 * and persisting it here made it the value the next `--recreate` reused.
 */
const resolveExpectedOwner = async (
  config: Config,
  ownerFlag: string | undefined,
): Promise<string> => {
  const given = ownerFlag ?? config.github_owner;

  let owner: string;
  if (given !== undefined) {
    const parsed = GithubOwnerSchema.safeParse(given.trim());
    if (!parsed.success) {
      throw new Error(
        `invalid GitHub owner: ${given}\n` +
          "  Expected a GitHub user or organization login: 1-39 characters,\n" +
          "  alphanumerics with single interior hyphens.",
      );
    }
    owner = parsed.data;
  } else if (!process.stdin.isTTY) {
    // Non-interactive (CI, an agent, a wrapper script): fail with the fix rather
    // than blocking on a prompt nobody can answer.
    throw new Error(
      "The GitHub account that will own the App is not configured.\n" +
        "  Pass it explicitly: `pulse connect github --owner <login>`\n" +
        "  It is checked when GitHub redirects back, so the App cannot be created\n" +
        "  under a different account (docs/specs/security.md §5.1).",
    );
  } else {
    const answer = await text({
      message: "Which GitHub user or organization will own the App?",
      placeholder: "octocat",
      validate: (v) => {
        if (!GithubOwnerSchema.safeParse((v ?? "").trim()).success) {
          return "Enter a GitHub user or organization login";
        }
      },
    });
    owner = answer.trim();
  }

  return owner;
};

const GITHUB_API = process.env["PULSE_GITHUB_API"] ?? "https://api.github.com";

const OWNER_TYPE_HINT =
  "  Pass it explicitly: `pulse connect github --owner-type user|organization`";

/**
 * Resolves whether `owner` is a user or an organization (cli.md §2.3), which is
 * what decides where the connect page posts the manifest: GitHub's personal
 * endpoint always creates the App under the signed-in account, so an org owner
 * needs the org's own endpoint or the App is created in the wrong place.
 *
 * The lookup runs here rather than in the Worker on purpose. It is unauthenticated,
 * and GitHub meters that per source address — the Worker's egress is a shared one
 * whose quota is not this operator's to spend, and a throttled lookup there would
 * silently fall back to the personal page, which is exactly the failure this
 * resolves. A failure here is loud instead, with `--owner-type` as the way past it.
 */
const resolveOwnerType = async (
  owner: string,
  ownerTypeFlag: string | undefined,
): Promise<GithubOwnerType> => {
  if (ownerTypeFlag !== undefined) {
    const parsed = GithubOwnerTypeSchema.safeParse(ownerTypeFlag.trim());
    if (!parsed.success) {
      throw new Error(
        `invalid --owner-type: ${ownerTypeFlag}\n  Expected \`user\` or \`organization\`.`,
      );
    }
    return parsed.data;
  }

  let res: Response;
  try {
    // try-ok: fetch is external I/O; a network error becomes an actionable message
    res = await fetch(`${GITHUB_API}/users/${encodeURIComponent(owner)}`, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "pulse-cli" },
    });
  } catch (err) {
    throw new Error(
      `Failed to look up '${owner}' on GitHub: ${err instanceof Error ? err.message : String(err)}\n` +
        OWNER_TYPE_HINT,
      { cause: err },
    );
  }

  if (res.status === 404) {
    throw new Error(
      `No such GitHub user or organization: ${owner}\n` +
        "  Check the login and re-run with `pulse connect github --owner <login>`.",
    );
  }
  if (!res.ok) {
    throw new Error(
      `GitHub returned HTTP ${res.status} looking up '${owner}'.\n` + OWNER_TYPE_HINT,
    );
  }

  // try-ok: the response is another host's bytes; a non-JSON body is a message, not a crash
  const raw: unknown = await res.json().catch(() => undefined);
  const parsed = GithubAccountSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `GitHub did not say whether '${owner}' is a user or an organization.\n` + OWNER_TYPE_HINT,
    );
  }
  return parsed.data;
};

type GithubConnectOptions = {
  endpoint: string;
  adminToken: string;
  config: Config;
  profileName: string;
  recreate: boolean;
  ownerFlag: string | undefined;
  ownerTypeFlag: string | undefined;
};

const connectGitHub = async (options: GithubConnectOptions): Promise<void> => {
  const { endpoint, adminToken, config, profileName, recreate, ownerFlag, ownerTypeFlag } = options;
  const workerName = config.worker_name;
  process.stderr.write(`pulse connect: connecting '${workerName}' to github\n`);

  let status: GithubConnectStatus;
  try {
    // try-ok: turn a connection failure into a clear next-step message
    status = await fetchGithubStatus(endpoint, adminToken);
  } catch (err) {
    throw new Error(
      `Failed to check the connection status: ${err instanceof Error ? err.message : String(err)}\n` +
        "Is the Worker deployed? Run `pulse setup` (or `pulse deploy`) first.",
      { cause: err },
    );
  }

  if (status.app_created && !recreate) {
    process.stderr.write("\nAlready connected. The GitHub App is created and configured.\n");
    return;
  }

  const expectedOwner = await resolveExpectedOwner(config, ownerFlag);
  const ownerType = await resolveOwnerType(expectedOwner, ownerTypeFlag);

  // Only now is the login known to name a real account, so a later `--recreate`
  // cannot inherit a typo.
  if (expectedOwner !== config.github_owner) {
    await saveConfig(profileName, { ...config, github_owner: expectedOwner });
  }

  const session = await createAdminSession(endpoint, adminToken, expectedOwner, ownerType);
  const connectUrl = `${endpoint}/connect/github?session=${encodeURIComponent(session.session)}`;

  const waiting =
    "  Waiting for completion... (Ctrl-C to abort; you can resume by re-running pulse connect github)\n";

  // The URL carries the session nonce, so it is written out only when the browser
  // does not already have it (security.md §5.2). On an agent-driven machine this
  // stderr stream is routinely captured into a long-lived transcript.
  if (await openBrowser(connectUrl)) {
    process.stderr.write(`\nOpened your browser to create the GitHub App.\n\n${waiting}`);
  } else {
    process.stderr.write(
      `\nCreate the GitHub App in your browser:\n${connectUrl}\n` +
        "  (this link carries a single-use setup session and expires in 10 minutes)\n\n" +
        waiting,
    );
  }

  const done = await waitForGithubConnected(endpoint, adminToken, status.created_at);
  if (!done) {
    process.stderr.write(
      "\nTimed out. After finishing App creation in the browser, re-run `pulse connect github`.\n",
    );
    process.exit(1);
  }

  if (recreate) {
    process.stderr.write(
      "\nConnection complete. A new GitHub App was created and the credential was replaced.\n\n" +
        "The old App still exists on GitHub — delete it manually from\n" +
        "https://github.com/settings/apps once you've confirmed the new one works.\n",
    );
    return;
  }

  process.stderr.write(
    "\nConnection complete. The GitHub App is created.\n\n" +
      "Next steps:\n" +
      "  1. Select the repositories to watch on GitHub's App installation page\n" +
      "  2. Verify event delivery with `pulse listen`\n",
  );
};

// --- Sentry connect flow ---

const connectSentry = async (
  endpoint: string,
  adminToken: string,
  workerName: string,
): Promise<void> => {
  intro(`pulse connect sentry — ${workerName}`);

  const webhookUrl = `${endpoint}/webhook/sentry`;

  note(
    `1. Open Sentry → Settings → Custom Integrations → Create New Integration\n` +
      `   → select "Internal Integration"\n` +
      `2. Set the Webhook URL to:\n` +
      `   ${webhookUrl}\n` +
      `3. Under "Webhooks", enable the resource types you want to receive\n` +
      `   (e.g. issue, event_alert, metric_alert, error, comment)\n` +
      `4. Save the integration and copy the Client Secret shown on the page`,
    "Sentry setup instructions",
  );

  const secret = await password({
    message: "Paste the Client Secret from Sentry",
    validate: (v) => {
      if (!v || v.trim().length === 0) return "Client Secret is required";
    },
  });

  const s = spinner();
  s.start("Saving webhook secret...");

  try {
    await putSourceSecret(endpoint, adminToken, "sentry", secret.trim());
    s.stop("Webhook secret saved");
  } catch (err) {
    s.stop("Failed to save webhook secret");
    throw err;
  }

  log.success(
    "Sentry is connected!\n\n" +
      "Next steps:\n" +
      `  1. Send a test webhook from Sentry's integration page\n` +
      `  2. Verify event delivery with \`pulse listen\``,
  );
};

// --- Main entry point ---

export const connectCommand = async (args: string[]): Promise<void> => {
  const { values, positionals } = parseArgs({
    args,
    options: {
      recreate: { type: "boolean", default: false },
      owner: { type: "string" },
      "owner-type": { type: "string" },
    },
    allowPositionals: true,
    strict: false,
  });
  const source = positionals[0];
  const recreate = values.recreate === true;
  const ownerFlag = typeof values.owner === "string" ? values.owner : undefined;
  const ownerTypeFlag = typeof values["owner-type"] === "string" ? values["owner-type"] : undefined;

  if (!source) {
    process.stderr.write(
      "error: source is required\n" +
        "  e.g. pulse connect github\n" +
        `  Supported sources: ${SUPPORTED_SOURCES.join(", ")}\n`,
    );
    process.exit(1);
  }
  if (!SUPPORTED_SOURCES.includes(source)) {
    process.stderr.write(
      `error: unsupported source: ${source}\n` +
        `  Supported sources: ${SUPPORTED_SOURCES.join(", ")}\n`,
    );
    process.exit(1);
  }

  const profileName = await resolveProfile();
  const config = await loadConfig(profileName);
  if (!config.admin_token) {
    throw new Error(
      "This profile has no saved admin token.\n" +
        `Run \`pulse setup --name ${config.worker_name}\` first.`,
    );
  }
  const endpoint = config.endpoint;
  const adminToken = config.admin_token;

  switch (source) {
    case "github":
      return connectGitHub({
        endpoint,
        adminToken,
        config,
        profileName,
        recreate,
        ownerFlag,
        ownerTypeFlag,
      });
    case "sentry":
      return connectSentry(endpoint, adminToken, config.worker_name);
    default:
      process.stderr.write(`error: connect flow not implemented for: ${source}\n`);
      process.exit(1);
  }
};

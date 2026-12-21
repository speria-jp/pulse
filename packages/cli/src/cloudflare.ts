/**
 * Shared logic around the Cloudflare API.
 * Used by both the setup (initial provisioning) and deploy (code update) commands.
 * See docs/specs/cli.md §2.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
// Aliased: the test bundle's banner already declares `createRequire` (global-setup.ts)
import { createRequire as createNodeRequire } from "node:module";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { promisify } from "node:util";
import { countSchedules, SCHEDULE_TICK_CRON, type RoutingConfig } from "@pulse/shared";
import { z } from "zod";
import { log } from "./prompts.js";

const execFileAsync = promisify(execFile);

// Base URL is overridable so tests can point at a mock Cloudflare API
const CLOUDFLARE_API =
  process.env["PULSE_CLOUDFLARE_API"] ?? "https://api.cloudflare.com/client/v4";

// --- Reading the wrangler token ---

// Computed per call so tests can point HOME at a temp directory
const wranglerConfigPaths = (): string[] => [
  join(homedir(), "Library", "Preferences", ".wrangler", "config", "default.toml"),
  join(homedir(), ".wrangler", "config", "default.toml"),
  join(homedir(), ".config", ".wrangler", "config", "default.toml"),
];

type WranglerAuth = { token: string; expiresAt: Date | null };

const readWranglerConfig = async (): Promise<WranglerAuth | null> => {
  for (const path of wranglerConfigPaths()) {
    try {
      // try-ok: try the next path when the file does not exist
      const content = await readFile(path, "utf-8");
      const token = content.match(/^oauth_token\s*=\s*"([^"]+)"/m)?.[1];
      if (!token) continue;
      const raw = content.match(/^expiration_time\s*=\s*"([^"]+)"/m)?.[1];
      const parsed = raw ? new Date(raw) : null;
      const expiresAt = parsed && !Number.isNaN(parsed.getTime()) ? parsed : null;
      return { token, expiresAt };
    } catch {
      continue;
    }
  }
  return null;
};

// Treat tokens about to expire as expired so they don't die mid-deploy
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

const isExpired = (auth: WranglerAuth): boolean =>
  auth.expiresAt !== null && auth.expiresAt.getTime() - Date.now() < TOKEN_EXPIRY_MARGIN_MS;

/**
 * Let wrangler itself refresh the OAuth token by running `wrangler whoami`.
 * Cloudflare rotates refresh tokens on use, so pulse must never consume the
 * refresh token directly — that would invalidate wrangler's own login.
 */
/** Resolve the wrangler bin from the CLI's own module graph (dev workspace). */
const resolveLocalWrangler = async (): Promise<string[] | null> => {
  try {
    // try-ok: wrangler is a devDependency, absent in installed environments
    const require = createNodeRequire(import.meta.url);
    const pkgPath = require.resolve("wrangler/package.json");
    const pkg = JSON.parse(await readFile(pkgPath, "utf-8")) as {
      bin?: string | Record<string, string>;
    };
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.["wrangler"];
    if (!bin) return null;
    return [process.execPath, join(dirname(pkgPath), bin)];
  } catch {
    return null;
  }
};

/**
 * Commands to try, in order, for the `wrangler whoami` refresh.
 *
 * Only wranglers that are **already installed**: pulse's own module graph, then `PATH`.
 * The list used to end in `npx --yes wrangler`, which downloads whatever version is
 * currently published — unpinned, unverified — and runs it in a process that is at that
 * moment holding Cloudflare credentials. What it bought was one keystroke: when no
 * wrangler is installed the refresh simply fails, and the caller already tells the user
 * to run `wrangler login` and retry or pick another auth method (cli.md §1.1).
 */
export const wranglerRefreshCandidates = async (): Promise<string[][]> => {
  const override = process.env["PULSE_WRANGLER_BIN"];
  if (override) return [[override]];
  const local = await resolveLocalWrangler();
  return [...(local ? [local] : []), ["wrangler"]];
};

const refreshWranglerToken = async (): Promise<boolean> => {
  for (const [cmd, ...args] of await wranglerRefreshCandidates()) {
    try {
      // try-ok: try the next candidate when the command is missing or fails
      await execFileAsync(cmd!, [...args, "whoami"], { timeout: 120_000 });
      return true;
    } catch {
      continue;
    }
  }
  return false;
};

export const readWranglerToken = async (): Promise<string | null> => {
  const auth = await readWranglerConfig();
  if (!auth) return null;
  if (!isExpired(auth)) return auth.token;

  log.step("wrangler token is expired. Refreshing via `wrangler whoami`...");
  if (!(await refreshWranglerToken())) {
    // Without this the wrangler option just disappears from the auth menu, which
    // reads as "pulse forgot I am logged in" rather than "the token needs a refresh
    // and no wrangler is installed to do it".
    log.warn(
      "Could not refresh the wrangler token: no installed wrangler was found, or it failed.\n" +
        "Run `wrangler login` (or `npx wrangler login`) and retry.\n" +
        "pulse only runs a wrangler that is already installed; it never downloads one.",
    );
    return null;
  }
  const refreshed = await readWranglerConfig();
  if (!refreshed || isExpired(refreshed)) return null;
  return refreshed.token;
};

// --- Listing accounts ---

export type CloudflareAccount = { id: string; name: string };

export const fetchAccounts = async (apiToken: string): Promise<CloudflareAccount[]> => {
  const res = await fetch(`${CLOUDFLARE_API}/accounts?per_page=50`, {
    headers: { Authorization: `Bearer ${apiToken}` },
  });
  if (!res.ok) {
    throw new Error(`Cloudflare API error (${res.status}): failed to list accounts`);
  }
  const body = (await res.json()) as { result: CloudflareAccount[] };
  return body.result;
};

// --- Resolving the Worker bundle ---

export const resolveWorkerBundle = async (): Promise<string> => {
  // src/cloudflare.ts → src/ → cli/ (package root). Same depth under dist/ too
  const cliDir = dirname(dirname(fileURLToPath(import.meta.url)));
  // Path override so tests can supply a dummy bundle
  const bundlePath = process.env["PULSE_WORKER_BUNDLE"] ?? join(cliDir, "assets", "worker.js");
  try {
    // try-ok: error message for when the bundle is not shipped
    return await readFile(bundlePath, "utf-8");
  } catch {
    throw new Error(`Worker bundle not found: ${bundlePath}\nThe CLI package needs to be built.`);
  }
};

// --- Deploying the Worker ---

export type WorkerSecrets = {
  CONSUMER_CREDENTIAL: string;
  ADMIN_TOKEN: string;
  ENCRYPTION_KEY: string;
};

/** A fresh, unique ID injected as a plain text binding on every deploy, used to confirm propagation. */
export const generateDeployId = (): string => randomBytes(16).toString("hex");

// The account ID and Worker name come from config.json, so they are interpolated
// into the API path rather than built from it. `worker_name` is a separate field
// from the profile name and can be hand-edited, so encode both.
const segment = (value: string): string => encodeURIComponent(value);

const fetchWorkersSubdomain = async (accountId: string, apiToken: string): Promise<string> => {
  const res = await fetch(`${CLOUDFLARE_API}/accounts/${segment(accountId)}/workers/subdomain`, {
    headers: { Authorization: `Bearer ${apiToken}` },
  });
  if (!res.ok) {
    throw new Error(`Cloudflare API error (${res.status}): failed to fetch workers subdomain`);
  }
  const body = (await res.json()) as { result: { subdomain: string } };
  return body.result.subdomain;
};

export const deployWorker = async (
  options: { accountId: string; apiToken: string; workerName: string },
  workerScript: string,
  secrets: WorkerSecrets,
  deployId: string,
  routing?: RoutingConfig,
): Promise<string> => {
  const { workerName, accountId, apiToken } = options;
  const url = `${CLOUDFLARE_API}/accounts/${segment(accountId)}/workers/scripts/${segment(workerName)}`;

  // Resolved before the upload so it can be injected as a binding: the connect
  // flow builds the GitHub App manifest from this rather than from the inbound
  // Host header (docs/specs/security.md §5.3).
  const subdomain = await fetchWorkersSubdomain(accountId, apiToken);
  const workerOrigin =
    process.env["PULSE_DEPLOY_ENDPOINT"] ?? `https://${workerName}.${subdomain}.workers.dev`;

  const bindings = [
    { type: "secret_text", name: "CONSUMER_CREDENTIAL", text: secrets.CONSUMER_CREDENTIAL },
    { type: "secret_text", name: "ADMIN_TOKEN", text: secrets.ADMIN_TOKEN },
    { type: "secret_text", name: "ENCRYPTION_KEY", text: secrets.ENCRYPTION_KEY },
    // Not a secret; used to confirm propagation via GET /admin/status
    { type: "plain_text", name: "DEPLOY_ID", text: deployId },
    // Not a secret; the canonical origin the App manifest is built from
    { type: "plain_text", name: "WORKER_ORIGIN", text: workerOrigin },
    { type: "durable_object_namespace", name: "INBOX", class_name: "InboxDO" },
    // Routing config is not a secret; injected as plain text (architecture.md §3.1)
    ...(routing !== undefined
      ? [{ type: "plain_text", name: "ROUTING_CONFIG", text: JSON.stringify(routing) }]
      : []),
  ];

  const buildForm = (includeMigration: boolean): FormData => {
    const metadata: Record<string, unknown> = {
      main_module: "worker.js",
      bindings,
      compatibility_date: "2026-07-01",
      compatibility_flags: ["nodejs_compat"],
    };
    if (includeMigration) {
      metadata["migrations"] = { new_sqlite_classes: ["InboxDO"] };
    }
    const form = new FormData();
    form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
    form.append(
      "worker.js",
      new Blob([workerScript], { type: "application/javascript+module" }),
      "worker.js",
    );
    return form;
  };

  // Deploy with the migration first. If the DO already exists (redeploy), retry without it
  let res = await fetch(url, {
    method: "PUT",
    headers: { Authorization: `Bearer ${apiToken}` },
    body: buildForm(true),
  });

  if (!res.ok) {
    const body = await res.text();
    if (body.includes("10074")) {
      process.stderr.write(
        "  Existing Durable Object detected. Redeploying without migration...\n",
      );
      res = await fetch(url, {
        method: "PUT",
        headers: { Authorization: `Bearer ${apiToken}` },
        body: buildForm(false),
      });
    }
    if (!res.ok) {
      const retryBody = await res.text().catch(() => body);
      throw new Error(`Cloudflare API error (${res.status}): ${retryBody}`);
    }
  }

  // Enable the workers.dev route
  const subdomainRes = await fetch(
    `${CLOUDFLARE_API}/accounts/${segment(accountId)}/workers/scripts/${segment(workerName)}/subdomain`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    },
  );
  if (!subdomainRes.ok) {
    process.stderr.write(
      "  warning: failed to enable the workers.dev route (enable it manually)\n",
    );
  }

  // Endpoint override (PULSE_DEPLOY_ENDPOINT) is applied where workerOrigin is built
  return workerOrigin;
};

// --- Cron Trigger (schedules) ---

const CronTriggersResponseSchema = z.object({
  result: z.object({ schedules: z.array(z.object({ cron: z.string() })) }),
});

/**
 * The error for a failed Cron Triggers call. Like `deployWorker`, it carries
 * Cloudflare's response body, which names the actual cause (a missing token
 * permission, the account's Cron Trigger limit).
 */
const cronTriggerError = async (res: Response, action: "read" | "update"): Promise<Error> =>
  new Error(
    `Cloudflare API error (${res.status}): failed to ${action} the Worker's Cron Triggers ` +
      `(the Worker code is deployed; re-run the deploy to converge): ${await res.text()}`,
  );

/** What `syncCronTrigger` changed on the Worker. */
export type CronTriggerSync = "registered" | "removed" | "unchanged";

/**
 * Converges the Worker's Cron Triggers to the single `* * * * *` trigger while any
 * schedule is declared, and to none otherwise (architecture.md §3.2). Cron Triggers
 * are not part of the script upload, so this runs after it.
 *
 * It reads before it writes. The PUT replaces the whole set and answers with only the
 * new one, so the GET is what tells a first registration — which takes up to 15
 * minutes to start firing — from a trigger already in place; it also keeps the usual
 * deploy, which changes nothing here, from writing at all.
 */
export const syncCronTrigger = async (
  options: { accountId: string; apiToken: string; workerName: string },
  routing: RoutingConfig | undefined,
): Promise<CronTriggerSync> => {
  const { accountId, apiToken, workerName } = options;
  const url = `${CLOUDFLARE_API}/accounts/${segment(accountId)}/workers/scripts/${segment(workerName)}/schedules`;
  const desired = routing !== undefined && countSchedules(routing) > 0 ? [SCHEDULE_TICK_CRON] : [];

  const currentRes = await fetch(url, { headers: { Authorization: `Bearer ${apiToken}` } });
  if (!currentRes.ok) throw await cronTriggerError(currentRes, "read");
  const parsed = CronTriggersResponseSchema.safeParse(await currentRes.json());
  if (!parsed.success) {
    throw new Error("Unexpected response from the Cloudflare API when reading Cron Triggers");
  }
  const current = parsed.data.result.schedules.map((schedule) => schedule.cron);

  if (current.length === desired.length && current.every((cron) => desired.includes(cron))) {
    return "unchanged";
  }

  const res = await fetch(url, {
    method: "PUT",
    headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
    body: JSON.stringify(desired.map((cron) => ({ cron }))),
  });
  if (!res.ok) throw await cronTriggerError(res, "update");
  if (desired.length === 0) return "removed";
  return current.includes(SCHEDULE_TICK_CRON) ? "unchanged" : "registered";
};

/** The line deploy and setup print for a Cron Trigger change, or null for none. */
export const cronTriggerNote = (sync: CronTriggerSync): string | null => {
  switch (sync) {
    case "registered":
      return "Registered the Cron Trigger for schedules. It may take up to 15 minutes to start firing.";
    case "removed":
      return "Removed the Cron Trigger (no schedules are declared).";
    case "unchanged":
      return null;
  }
};

// --- Admin API (Worker) ---
// All /admin/* endpoints are authenticated with `Authorization: Bearer <admin_token>`
// (docs/specs/security.md §5). The token is never put in a URL.

const adminHeaders = (adminToken: string): Record<string, string> => ({
  Authorization: `Bearer ${adminToken}`,
});

export type AdminStatus = { deploy_id: string | null };

export const fetchAdminStatus = async (
  endpoint: string,
  adminToken: string,
): Promise<AdminStatus> => {
  const res = await fetch(`${endpoint}/admin/status`, { headers: adminHeaders(adminToken) });
  if (!res.ok) {
    throw new Error(
      `Failed to check deploy status (${res.status}). The Worker may be outdated. ` +
        `Update the Worker with \`pulse deploy\`.`,
    );
  }
  return (await res.json()) as AdminStatus;
};

export type GithubConnectStatus = {
  app_created: boolean;
  created_at: string | null;
  /**
   * Whether the deployed `ENCRYPTION_KEY` can read what is stored (api.md §4).
   *
   * Optional because a Worker deployed before the field existed omits it. Absent
   * means "this Worker cannot tell us" and must not be read as false — the whole
   * point is to stop reporting a state we have not verified.
   */
  secret_configured?: boolean;
  secret_decryptable?: boolean;
};

export const fetchGithubStatus = async (
  endpoint: string,
  adminToken: string,
): Promise<GithubConnectStatus> => {
  const res = await fetch(`${endpoint}/admin/sources/github/status`, {
    headers: adminHeaders(adminToken),
  });
  if (!res.ok) {
    throw new Error(
      `Failed to check the GitHub connection status (${res.status}). The Worker may be outdated. ` +
        `Update the Worker with \`pulse deploy\`.`,
    );
  }
  return (await res.json()) as GithubConnectStatus;
};

// --- Post-deploy startup check ---

/**
 * Wait for the new version to propagate. A HEAD liveness check cannot detect the
 * "old version is still being served" state, so poll /admin/status until it echoes
 * the DEPLOY_ID injected by *this* deploy (the old version only knows the old ID).
 *
 * @returns true once the new DEPLOY_ID is observed, false on timeout
 */
export const waitForDeployPropagation = async (
  endpoint: string,
  adminToken: string,
  deployId: string,
  maxAttempts = 30,
): Promise<boolean> => {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      // try-ok: before propagation we may hit the old version or network errors, so wait and retry
      const status = await fetchAdminStatus(endpoint, adminToken);
      if (status.deploy_id === deployId) return true;
    } catch {
      // The new version has not propagated yet
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs()));
  }
  return false;
};

// Interval override so tests do not wait on real 2-3s polling delays
export const pollIntervalMs = (defaultMs = 2000): number => {
  const raw = process.env["PULSE_POLL_INTERVAL_MS"];
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : defaultMs;
};

/**
 * pulse setup — idempotent command that converges the instance to "configured".
 * See docs/specs/cli.md §2.1.
 *
 * Safe to run any number of times:
 * - secrets are reused if the profile already has them
 * - the connection flow (GitHub App Manifest flow) is NOT started here;
 *   it runs only via the explicit `pulse connect github`
 */
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import {
  saveConfig,
  loadConfigIfExists,
  configFileExists,
  setCurrentProfile,
  getCurrentProfile,
  isValidProfileName,
  type Config,
} from "../config.js";
import {
  readWranglerToken,
  fetchAccounts,
  resolveWorkerBundle,
  deployWorker,
  generateDeployId,
  waitForDeployPropagation,
  fetchGithubStatus,
} from "../cloudflare.js";
import type { AuthMethod, ResolvedAuth, SavedAuth } from "../cloudflare-auth.js";
import { convergeAfterDeploy } from "../post-deploy.js";
import { intro, outro, note, log, spinner, select, password } from "../prompts.js";

const generateSecret = (): string => randomBytes(32).toString("hex");

// --- Auth resolution ---

/**
 * Resolve Cloudflare auth.
 * If the profile has a saved auth method, use it without re-prompting (already consented on first run).
 * Prompts on a TTY otherwise; commands that must not prompt use `resolveAuthNonInteractive`.
 */
export const resolveAuth = async (saved: SavedAuth): Promise<ResolvedAuth> => {
  const envToken = process.env["CLOUDFLARE_API_TOKEN"];
  const envAccount = process.env["CLOUDFLARE_ACCOUNT_ID"];

  // 0. Reuse the saved auth method
  if (saved.method === "wrangler" && saved.accountId) {
    const token = await readWranglerToken();
    if (token) {
      log.info("Using wrangler login credentials per saved settings");
      return { apiToken: token, accountId: saved.accountId, method: "wrangler" };
    }
    log.warn(
      "wrangler login credentials not found or could not be refreshed.\n" +
        "Run `wrangler login` and retry, or choose another auth method",
    );
  }
  if (saved.method === "env" && envToken) {
    const accountId = envAccount ?? saved.accountId;
    if (accountId) {
      log.info("Using env var credentials per saved settings");
      return { apiToken: envToken, accountId, method: "env" };
    }
  }

  // 1. If both env vars are set, use them as-is (for CI / non-interactive use)
  if (envToken && envAccount) {
    log.info("Using env var credentials");
    return { apiToken: envToken, accountId: envAccount, method: "env" };
  }

  // 2. In non-interactive mode, require env vars
  if (!process.stdin.isTTY) {
    throw new Error(
      "Env vars are required in a non-interactive environment:\n" +
        "  export CLOUDFLARE_ACCOUNT_ID=<your-account-id>\n" +
        "  export CLOUDFLARE_API_TOKEN=<your-api-token>",
    );
  }

  // 3. Interactive: choose an auth method
  const wranglerToken = await readWranglerToken();

  type AuthChoice = "wrangler" | "token" | "env";
  const options: { value: AuthChoice; label: string; hint?: string }[] = [
    ...(wranglerToken
      ? [
          {
            value: "wrangler" as const,
            label: "Use wrangler login credentials",
            hint: "already logged in via wrangler",
          },
        ]
      : []),
    { value: "token", label: "Enter an API token" },
    { value: "env", label: "Use env vars", hint: "CLOUDFLARE_API_TOKEN / CLOUDFLARE_ACCOUNT_ID" },
  ];

  const choice = await select({ message: "Choose a Cloudflare auth method", options });

  let apiToken: string;
  let method: AuthMethod;

  if (choice === "wrangler" && wranglerToken) {
    apiToken = wranglerToken;
    method = "wrangler";
    log.info("Using the wrangler token");
  } else if (choice === "token") {
    apiToken = await password({
      message: "API token",
      validate: (value) => (value ? undefined : "No API token was entered"),
    });
    method = "env";
  } else {
    if (!envToken) throw new Error("CLOUDFLARE_API_TOKEN is not set");
    apiToken = envToken;
    method = "env";
  }

  // Resolve the account ID
  let accountId: string;
  if (saved.accountId) {
    accountId = saved.accountId;
  } else if (envAccount) {
    accountId = envAccount;
  } else {
    const s = spinner();
    s.start("Fetching account info");
    let accounts: Awaited<ReturnType<typeof fetchAccounts>>;
    try {
      accounts = await fetchAccounts(apiToken);
    } catch (err) {
      s.error("Failed to fetch account info");
      throw err;
    }

    if (accounts.length === 0) {
      s.error("No Cloudflare account found");
      throw new Error("No Cloudflare account found");
    } else if (accounts.length === 1) {
      accountId = accounts[0]!.id;
      s.stop(`Account: ${accounts[0]!.name} (${accountId})`);
    } else {
      s.stop(`Found ${accounts.length} accounts`);
      accountId = await select({
        message: "Choose an account to use",
        options: accounts.map((a) => ({ value: a.id, label: a.name, hint: a.id })),
      });
    }
  }

  return { apiToken, accountId, method };
};

// --- Main command ---

export const setupCommand = async (args: string[]): Promise<void> => {
  const { values } = parseArgs({
    args,
    options: {
      name: { type: "string" },
      "force-new-encryption-key": { type: "boolean" },
    },
    strict: false,
  });
  const forceNewEncryptionKey = values["force-new-encryption-key"] === true;

  // Profile resolution: --name > PULSE_PROFILE (including --profile) > current
  const nameArg = values.name as string | undefined;
  const profileName =
    nameArg ?? process.env["PULSE_PROFILE"] ?? (await getCurrentProfile()) ?? undefined;
  if (!profileName) {
    process.stderr.write(
      "error: --name <worker-name> is required on first run\n  e.g. pulse setup --name my-pulse\n",
    );
    process.exit(1);
  }
  // The name becomes both a path segment under profiles/ and the Worker name, so
  // reject it before anything is created (cli.md §1.1).
  if (!isValidProfileName(profileName)) {
    process.stderr.write(
      `error: invalid profile name: ${profileName}\n` +
        "  Use at most 64 characters of letters, digits, hyphen, or underscore,\n" +
        "  starting with a letter or digit.\n",
    );
    process.exit(1);
  }

  intro(`pulse setup — configuring '${profileName}'`);

  // 1. Reuse secrets / deploy info if the profile already exists
  const existing = await loadConfigIfExists(profileName);

  // `loadConfigIfExists` returns null both for "no profile" and for "the file is
  // there but does not load", and everything below reads null as a first run. That
  // would regenerate every secret and deploy a new encryption key over a live
  // instance. A config-file problem must not become an unrecoverable instance.
  if (existing === null && (await configFileExists(profileName))) {
    process.stderr.write(
      `error: profile '${profileName}' has a config.json that could not be read\n` +
        "\n" +
        "  Continuing would treat this as a first-time setup and generate a new\n" +
        "  encryption key, making anything already stored encrypted in the Worker\n" +
        "  unreadable.\n" +
        "\n" +
        "  Fix the file, or remove it to start over deliberately. To see what is\n" +
        "  wrong with it:\n" +
        `    pulse profile show ${profileName}\n`,
    );
    process.exit(1);
  }
  const workerName = existing?.worker_name ?? profileName;

  // A profile that kept its other secrets but lost `encryption_key` is the one
  // combination that must not proceed silently. Generating a fresh key deploys it
  // over a Durable Object holding credentials encrypted with the old one: every
  // webhook then fails on the decrypt, while `app_created` and `created_at` — which
  // live in DO storage, untouched by a key change — keep reporting the instance as
  // configured. It happens for ordinary reasons (a reinstall, a partly restored
  // backup, re-running `setup --name` with the same name after deleting the config
  // directory), which is exactly why a warning is not enough (security.md §6.1).
  const losingEncryptionKey =
    !!existing && !existing.encryption_key && !!(existing.credential || existing.admin_token);

  if (losingEncryptionKey && !forceNewEncryptionKey) {
    process.stderr.write(
      `error: profile '${profileName}' has other secrets but no encryption_key\n` +
        "\n" +
        "  Generating a new one would make anything already stored encrypted in the\n" +
        "  Worker unreadable, and the instance would keep reporting itself configured\n" +
        "  while every webhook failed.\n" +
        "\n" +
        "  If you still have the key, restore it into the profile's config.json.\n" +
        "  To deliberately start over with a new key:\n" +
        "    pulse setup --force-new-encryption-key\n" +
        "  then re-provision each source:\n" +
        "    pulse connect github --recreate      # mints a new App; reinstall it on your repos\n" +
        "    # for a manually entered secret, register it again\n",
    );
    process.exit(1);
  }
  if (losingEncryptionKey) {
    log.warn(
      "Generating a new encryption key (--force-new-encryption-key)\n" +
        "Anything already stored encrypted in the Worker becomes unreadable.\n" +
        "Re-provision each source once this finishes.",
    );
  }

  const hasSecrets = !!(existing?.credential && existing.admin_token && existing.encryption_key);
  // Only reachable for a missing credential / admin_token now, since a missing
  // encryption_key either stopped above or was forced (and warned about).
  if (existing && !hasSecrets && !losingEncryptionKey) {
    log.warn(
      "Some secrets are missing from the existing profile and will be generated\n" +
        "(the remaining secrets are reused, and nothing stored encrypted is affected)",
    );
  }

  const consumerCredential = existing?.credential ?? generateSecret();
  const adminToken = existing?.admin_token ?? generateSecret();
  const encryptionKey = existing?.encryption_key ?? generateSecret();
  log.info(hasSecrets ? "Reusing existing secrets" : "Generated missing secrets");

  // Every deploy gets a fresh DEPLOY_ID so /admin/status can confirm propagation
  const deployId = generateDeployId();

  // 2. Resolve Cloudflare auth (saved settings → env vars → interactive)
  const auth = await resolveAuth({
    method: existing?.cloudflare_auth,
    accountId: existing?.cloudflare_account_id,
  });

  // 3. Load and deploy the Worker bundle
  const cloudflare = { accountId: auth.accountId, apiToken: auth.apiToken, workerName };
  const workerScript = await resolveWorkerBundle();
  const deploySpinner = spinner();
  deploySpinner.start("Deploying Worker");
  let endpoint: string;
  try {
    endpoint = await deployWorker(
      cloudflare,
      workerScript,
      {
        CONSUMER_CREDENTIAL: consumerCredential,
        ADMIN_TOKEN: adminToken,
        ENCRYPTION_KEY: encryptionKey,
      },
      deployId,
      // Only a profile not yet migrated has it: the Worker initializes from it (cli.md §2.2)
      existing?.routing,
    );
  } catch (err) {
    deploySpinner.error("Deploy failed");
    throw err;
  }
  deploySpinner.stop(`Deploy complete: ${endpoint}`);

  // 4. Save the config to the profile (0600 because it contains secrets). The Worker
  //    already runs with these secrets, so this comes before anything that can fail.
  //    `routing` is kept until the definitions are read back (step 6).
  const config: Config = {
    worker_name: workerName,
    endpoint,
    credential: consumerCredential,
    inbox: existing?.inbox ?? "default",
    encryption_key: encryptionKey,
    admin_token: adminToken,
    cloudflare_account_id: auth.accountId,
    cloudflare_auth: auth.method,
    ...(existing?.routing !== undefined ? { routing: existing.routing } : {}),
  };
  await saveConfig(profileName, config);
  log.success("Wrote config file");

  const current = await getCurrentProfile();
  if (current === null) {
    await setCurrentProfile(profileName);
    log.info(`Set default profile to '${profileName}'`);
  }

  // 5. Confirm the new version has propagated before trusting any status it reports
  //    (a HEAD liveness check passes even while the old version is still served, causing a 403 in the browser)
  const verifySpinner = spinner();
  verifySpinner.start("Verifying Worker startup");
  const propagated = await waitForDeployPropagation(endpoint, adminToken, deployId);
  if (!propagated) {
    verifySpinner.error("Verification timed out");
    log.error("Propagation is taking a while. Re-run `pulse setup` after a short wait.");
    process.exit(1);
  }
  verifySpinner.stop("Worker startup verified");

  // 6. Read the deployed inbox definitions back, retire the profile's `routing`, and
  //    converge the Cron Trigger from them (cli.md §2.2 steps 4-6)
  await convergeAfterDeploy({
    command: "setup",
    profileName,
    config,
    endpoint,
    adminToken,
    cloudflare,
    report: { info: log.info, warn: log.warn },
  });

  // 7. If the App is already created, we're done here (idempotent)
  const githubStatus = await fetchGithubStatus(endpoint, adminToken);

  // Before claiming success, check that the key we just deployed can actually read
  // what is stored. Nothing else can tell the user: `app_created` comes from Durable
  // Object storage and stays true through a key change, so the alternative is that
  // they find out from webhooks that quietly stopped arriving (security.md §6.1).
  // `false` is only trusted when the Worker actually reported it — an older Worker
  // omits the field, and "unknown" must not be rendered as "broken".
  if (githubStatus.secret_configured === true && githubStatus.secret_decryptable === false) {
    log.error(
      "The deployed ENCRYPTION_KEY cannot decrypt the stored GitHub credential.\n" +
        "Webhook deliveries are failing. The key in this profile is not the one that\n" +
        "encrypted it.\n" +
        "\n" +
        "  If you have the original key, restore it into the profile's config.json\n" +
        "  and re-run `pulse deploy`. Otherwise re-provision the source:\n" +
        "    pulse connect github --recreate   # mints a new App; reinstall it on your repos",
    );
    process.exit(1);
  }

  if (githubStatus.app_created) {
    outro("The GitHub App is already created. Everything is configured.");
    return;
  }

  // 8. The connection flow is started explicitly with `pulse connect`;
  //    setup never opens a browser
  note("Run `pulse connect github` to create the GitHub App", "Next step");
  outro("Setup is complete. The GitHub App is not created yet.");
};

/**
 * pulse deploy — redeploy only the Worker code.
 * See docs/specs/cli.md §2.2.
 *
 * Uses the secrets and worker name saved in the profile. Does not touch the GitHub App or secrets.
 * Inbox definitions live in the Worker; a profile that still has `routing` is migrated here.
 */
import { loadConfig, resolveProfile } from "../config.js";
import {
  resolveWorkerBundle,
  deployWorker,
  generateDeployId,
  waitForDeployPropagation,
} from "../cloudflare.js";
import { convergeAfterDeploy } from "../post-deploy.js";
import { resolveAuth } from "./setup.js";

export const deployCommand = async (_args: string[]): Promise<void> => {
  const profileName = await resolveProfile();
  const config = await loadConfig(profileName);

  if (!config.encryption_key || !config.admin_token || !config.cloudflare_account_id) {
    throw new Error(
      "This profile has no saved secrets / deploy info.\n" +
        `Run \`pulse setup --name ${config.worker_name}\` first.`,
    );
  }

  process.stderr.write(`pulse deploy: updating code for '${config.worker_name}'\n`);

  const auth = await resolveAuth({
    method: config.cloudflare_auth,
    accountId: config.cloudflare_account_id,
  });
  const cloudflare = {
    accountId: auth.accountId,
    apiToken: auth.apiToken,
    workerName: config.worker_name,
  };

  const workerScript = await resolveWorkerBundle();
  // Every deploy gets a fresh DEPLOY_ID so /admin/status can confirm propagation
  const deployId = generateDeployId();
  process.stderr.write("  Deploying Worker...\n");
  const endpoint = await deployWorker(
    cloudflare,
    workerScript,
    {
      CONSUMER_CREDENTIAL: config.credential,
      ADMIN_TOKEN: config.admin_token,
      ENCRYPTION_KEY: config.encryption_key,
    },
    deployId,
    // Only a profile not yet migrated has it: the Worker initializes from it (cli.md §2.2)
    config.routing,
  );
  process.stderr.write(`  Deploy complete: ${endpoint}\n`);

  // /admin/status echoing this deploy's DEPLOY_ID means the new version has propagated.
  // Everything after this talks to that version, so a timeout stops here.
  process.stderr.write("  Verifying Worker startup...");
  const propagated = await waitForDeployPropagation(endpoint, config.admin_token, deployId);
  if (!propagated) {
    process.stderr.write(" timed out\n");
    throw new Error(
      "The new Worker version did not answer in time (propagation is taking a while).\n" +
        "  Re-run `pulse deploy` after a short wait.",
    );
  }
  process.stderr.write(" OK\n");

  await convergeAfterDeploy({
    command: "deploy",
    profileName,
    config,
    endpoint,
    adminToken: config.admin_token,
    cloudflare,
    report: {
      info: (message) => process.stderr.write(`  ${message}\n`),
      warn: (message) => process.stderr.write(`warning: ${message}`),
    },
  });
};

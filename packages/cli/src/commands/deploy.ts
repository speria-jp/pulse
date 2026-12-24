/**
 * pulse deploy — redeploy only the Worker code.
 * See docs/specs/cli.md §2.2.
 *
 * Uses the secrets and worker name saved in the profile. Does not touch the GitHub App or secrets.
 */
import { countSchedules } from "@pulse/shared";
import { loadConfig } from "../config.js";
import {
  resolveWorkerBundle,
  deployWorker,
  syncCronTrigger,
  cronTriggerNote,
  generateDeployId,
  waitForDeployPropagation,
} from "../cloudflare.js";
import { resolveAuth } from "./setup.js";

export const deployCommand = async (_args: string[]): Promise<void> => {
  const config = await loadConfig();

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

  const workerScript = await resolveWorkerBundle();
  // Every deploy gets a fresh DEPLOY_ID so /admin/status can confirm propagation
  const deployId = generateDeployId();
  process.stderr.write("  Deploying Worker...\n");
  const endpoint = await deployWorker(
    { accountId: auth.accountId, apiToken: auth.apiToken, workerName: config.worker_name },
    workerScript,
    {
      CONSUMER_CREDENTIAL: config.credential,
      ADMIN_TOKEN: config.admin_token,
      ENCRYPTION_KEY: config.encryption_key,
    },
    deployId,
    config.routing,
  );
  process.stderr.write(`  Deploy complete: ${endpoint}\n`);

  const note = cronTriggerNote(
    await syncCronTrigger(
      { accountId: auth.accountId, apiToken: auth.apiToken, workerName: config.worker_name },
      config.routing === undefined ? 0 : countSchedules(config.routing),
    ),
  );
  if (note !== null) process.stderr.write(`  ${note}\n`);

  // /admin/status echoing this deploy's DEPLOY_ID means the new version has propagated
  process.stderr.write("  Verifying Worker startup...");
  const propagated = await waitForDeployPropagation(endpoint, config.admin_token, deployId);
  process.stderr.write(propagated ? " OK\n" : " timed out (propagation is taking a while)\n");
};

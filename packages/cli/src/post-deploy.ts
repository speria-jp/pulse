/**
 * What `pulse deploy` and `pulse setup` do once the new version answers (cli.md §2.1,
 * §2.2): read the deployed inbox definitions, retire the profile's legacy `routing`,
 * and converge the Cron Trigger from the deployed schedules.
 */
import { countSchedules, type InboxConfig } from "@pulse/shared";
import { createAdminClient } from "./admin-api.js";
import { cronTriggerNote, syncCronTrigger } from "./cloudflare.js";
import { loadConfig, saveConfig, type Config } from "./config.js";
import { diffInboxDefinitions } from "./inbox-display.js";

export type DeployReporter = { info: (message: string) => void; warn: (message: string) => void };

export const convergeAfterDeploy = async (options: {
  command: "deploy" | "setup";
  profileName: string;
  /** The profile the deploy started from: its `routing` is what the upload injected */
  config: Config;
  endpoint: string;
  adminToken: string;
  cloudflare: { accountId: string; apiToken: string; workerName: string };
  report: DeployReporter;
}): Promise<void> => {
  const { command, profileName, config, report } = options;

  // The first read initializes the definitions, from the binding this deploy injected
  // when the profile still had `routing` (architecture.md §3.1). `GET /admin/status`
  // does not touch them, so only this read proves the Worker holds them.
  const listed = await createAdminClient(
    options.endpoint,
    options.adminToken,
  ).listInboxDefinitions();
  if (listed.isErr()) {
    throw new Error(
      `Could not read the deployed inbox definitions: ${listed.error.message}\n` +
        `  The profile was not changed. Re-run \`pulse ${command}\`.`,
    );
  }
  const deployed: Record<string, InboxConfig> = Object.fromEntries(
    Object.entries(listed.value.inboxes).map(([name, entry]) => [name, entry.definition]),
  );

  // Removing `routing` before that read succeeded could lose it: the next deploy would
  // inject no binding, and an uninitialized Worker would start from the implicit default.
  if (config.routing !== undefined) {
    const diff = diffInboxDefinitions(deployed, config.routing.inboxes, {
      from: "deployed",
      to: "profile",
    });
    if (diff !== "") {
      report.warn(
        "The profile's routing differs from the inbox definitions deployed to the Worker.\n" +
          "The deployed definitions are the ones in effect; the profile's routing is not used.\n" +
          diff,
      );
    }
    // Read the profile again rather than saving `config`: another command may have
    // written it while the Worker uploaded and propagated (`pulse connect` saving
    // `github_owner`), and saving the copy read at the start would undo that
    const { routing: _legacy, ...rest } = await loadConfig(profileName);
    await saveConfig(profileName, rest);
    report.info(
      "Removed `routing` from the profile: inbox definitions live in the Worker now " +
        "(`pulse inbox show <inbox>` shows one).",
    );
  }

  const note = cronTriggerNote(
    await syncCronTrigger(options.cloudflare, countSchedules({ inboxes: deployed })),
  );
  if (note !== null) report.info(note);
};

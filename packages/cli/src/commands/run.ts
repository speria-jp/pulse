import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import type { ApiClient } from "../api-client.js";
import type { Config } from "../config.js";
import { z } from "zod";
import { DEFAULTS, MAX_BATCH } from "@pulse/shared";

export const runCommand = async (
  api: ApiClient,
  _config: Config,
  args: string[],
): Promise<void> => {
  // Everything after -- is the command to run
  const separatorIndex = args.indexOf("--");
  const cliArgs = separatorIndex >= 0 ? args.slice(0, separatorIndex) : args;
  const commandArgs = separatorIndex >= 0 ? args.slice(separatorIndex + 1) : [];

  const { values } = parseArgs({
    args: cliArgs,
    options: {
      max: { type: "string", default: "1" },
      timeout: { type: "string", default: "60" },
    },
    strict: false,
  });

  if (commandArgs.length === 0) {
    process.stderr.write(
      "error: specify the command to run after --\nusage: pulse run --max 10 -- <command>\n",
    );
    process.exit(1);
  }

  const decimal = z
    .string()
    .regex(/^[0-9]+$/)
    .transform(Number)
    .pipe(z.number().int().positive());
  const max = decimal.pipe(z.number().max(MAX_BATCH)).safeParse(values.max);
  if (!max.success) {
    process.stderr.write(`error: --max must be a positive decimal integer up to ${MAX_BATCH}\n`);
    process.exit(1);
  }
  const timeout = decimal
    .pipe(z.number().lt(DEFAULTS.lease_duration_seconds))
    .safeParse(values.timeout);
  if (!timeout.success) {
    process.stderr.write(
      `error: --timeout must be a positive decimal integer and must be shorter than lease duration (${DEFAULTS.lease_duration_seconds}s)\n`,
    );
    process.exit(1);
  }
  const maxEvents = max.data;
  const timeoutSeconds = timeout.data;

  const res = await api.claimNext(maxEvents);

  if (!res.ok) {
    process.stderr.write(`error: ${res.error.message}\n`);
    process.exit(1);
  }

  const events = res.data as Array<{
    id: string;
    lease_id: string;
    [key: string]: unknown;
  }>;

  if (events.length === 0) {
    process.exit(0);
  }

  for (const event of events) {
    const envelopeJson = JSON.stringify(event);

    const exitCode = await new Promise<number>((resolve) => {
      const child = spawn(commandArgs[0]!, commandArgs.slice(1), {
        stdio: ["pipe", "inherit", "inherit"],
        timeout: timeoutSeconds * 1000,
      });

      child.stdin.write(envelopeJson);
      child.stdin.end();

      child.on("close", (code) => resolve(code ?? 1));
      child.on("error", () => resolve(1));
    });

    if (exitCode === 0) {
      await api.ack(event.id, event.lease_id);
    } else {
      await api.retry(event.id, event.lease_id);
    }
  }
};

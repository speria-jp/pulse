import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { ResultAsync } from "neverthrow";
import type { ApiClient, ApiResponse } from "../api-client.js";
import type { Config } from "../config.js";
import { z } from "zod";
import { MAX_BATCH, MAX_LEASE_DURATION_SECONDS, LeasedEventSchema } from "@pulse/shared";

/**
 * Time between the child's timeout and the lease's expiry, for stopping the child
 * and sending its report (cli.md §5). It assumes the child exits promptly on the
 * timeout's SIGTERM, which is not escalated. The lease is requested per claim, so
 * the runner never has to compare its clock with the server's `lease_expires_at`.
 */
const LEASE_MARGIN_SECONDS = 60;
const MAX_TIMEOUT_SECONDS = MAX_LEASE_DURATION_SECONDS - LEASE_MARGIN_SECONDS;

const checked = async (request: Promise<ApiResponse>, label: string): Promise<unknown> => {
  const result = await ResultAsync.fromPromise(request, () => "request failed");
  if (result.isErr() || !result.value.ok) {
    process.stderr.write(`error: ${label} failed\n`);
    process.exit(1);
  }
  return result.value.data;
};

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
  const timeout = decimal.pipe(z.number().max(MAX_TIMEOUT_SECONDS)).safeParse(values.timeout);
  if (!timeout.success) {
    process.stderr.write(
      `error: --timeout must be a positive decimal integer up to ${MAX_TIMEOUT_SECONDS}\n`,
    );
    process.exit(1);
  }
  const maxEvents = max.data;
  const timeoutSeconds = timeout.data;
  const leaseSeconds = timeoutSeconds + LEASE_MARGIN_SECONDS;

  const grants = z.array(z.object(LeasedEventSchema.shape)).max(1);
  for (let i = 0; i < maxEvents; i++) {
    const data = await checked(api.claimNext(1, leaseSeconds), "claim-next");
    const parsed = grants.safeParse(data);
    if (!parsed.success) {
      process.stderr.write("error: invalid claim-next response\n");
      process.exit(1);
    }
    const [event] = parsed.data;
    if (!event) return;
    const envelopeJson = JSON.stringify(event);

    const exitCode = await new Promise<number>((resolve) => {
      let child;
      try {
        child = spawn(commandArgs[0]!, commandArgs.slice(1), {
          stdio: ["pipe", "inherit", "inherit"],
          timeout: timeoutSeconds * 1000,
        });
      } catch {
        // Invalid spawn arguments throw before a child can emit error or close.
        resolve(1);
        return;
      }

      let failed = false;
      child.on("error", () => {
        failed = true;
      });
      child.stdin.on("error", () => {
        failed = true;
      });
      child.once("close", (code) => resolve(failed || child.killed ? 1 : (code ?? 1)));
      child.stdin.end(envelopeJson);
    });

    if (exitCode === 0) {
      await checked(api.ack(event.id, event.lease_id), `ack ${event.id}`);
    } else {
      await checked(api.retry(event.id, event.lease_id), `retry ${event.id}`);
    }
  }
};

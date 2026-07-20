import { parseArgs } from "node:util";
import type { ApiClient } from "../api-client.js";

const parseDuration = (s: string): number => {
  const match = s.match(/^(\d+)(s|m|h)?$/);
  if (!match) throw new Error(`invalid duration: ${s}`);
  const value = parseInt(match[1]!, 10);
  const unit = match[2] ?? "s";
  switch (unit) {
    case "s":
      return value;
    case "m":
      return value * 60;
    case "h":
      return value * 3600;
    default:
      return value;
  }
};

export const retryCommand = async (api: ApiClient, args: string[]): Promise<void> => {
  const { values, positionals } = parseArgs({
    args,
    options: {
      lease: { type: "string" },
      delay: { type: "string" },
    },
    allowPositionals: true,
    strict: false,
  });

  const eventId = positionals[0];
  const lease = values.lease as string | undefined;
  if (!eventId || !lease) {
    process.stderr.write(
      "error: event ID and --lease are required\nusage: pulse retry <event-id> --lease <lease-id> [--delay 5m]\n",
    );
    process.exit(1);
  }

  const delaySeconds = values.delay ? parseDuration(values.delay as string) : undefined;
  const res = await api.retry(eventId, lease, delaySeconds);

  if (!res.ok) {
    process.stderr.write(`error: ${res.error.message}\n`);
    process.exit(1);
  }

  process.exit(0);
};

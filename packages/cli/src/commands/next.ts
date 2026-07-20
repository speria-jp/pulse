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

export const nextCommand = async (api: ApiClient, args: string[]): Promise<void> => {
  const { values } = parseArgs({
    args,
    options: {
      wait: { type: "string", default: "30s" },
      json: { type: "boolean", default: false },
    },
    strict: false,
  });

  const waitSeconds = parseDuration(values.wait as string);
  const deadline = Date.now() + waitSeconds * 1000;

  while (Date.now() < deadline) {
    const res = await api.claimNext(1);

    if (res.ok) {
      const events = res.data as unknown[];
      if (events.length > 0) {
        process.stdout.write(JSON.stringify(events[0], null, values.json ? 2 : undefined) + "\n");
        process.exit(0);
      }
    }

    // Wait 2 seconds and retry
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(2000, remaining)));
  }

  // Timeout: use a distinguishable exit code
  process.exit(2);
};

import { parseArgs } from "node:util";
import type { ApiClient } from "../api-client.js";

export const claimCommand = async (api: ApiClient, args: string[]): Promise<void> => {
  const { values, positionals } = parseArgs({
    args,
    options: {
      json: { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: false,
  });

  const eventId = positionals[0];
  if (!eventId) {
    process.stderr.write("error: event ID is required\nusage: pulse claim <event-id> [--json]\n");
    process.exit(1);
  }

  const res = await api.claim(eventId);

  if (!res.ok) {
    process.stderr.write(`error: ${res.error.message}\n`);
    process.exit(1);
  }

  process.stdout.write(JSON.stringify(res.data, null, values.json ? 2 : undefined) + "\n");
};

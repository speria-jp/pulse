import { parseArgs } from "node:util";
import type { ApiClient } from "../api-client.js";

export const ackCommand = async (api: ApiClient, args: string[]): Promise<void> => {
  const { values, positionals } = parseArgs({
    args,
    options: {
      lease: { type: "string" },
    },
    allowPositionals: true,
    strict: false,
  });

  const eventId = positionals[0];
  const lease = values.lease as string | undefined;
  if (!eventId || !lease) {
    process.stderr.write(
      "error: event ID and --lease are required\nusage: pulse ack <event-id> --lease <lease-id>\n",
    );
    process.exit(1);
  }

  const res = await api.ack(eventId, lease);

  if (!res.ok) {
    process.stderr.write(`error: ${res.error.message}\n`);
    process.exit(1);
  }

  process.exit(0);
};

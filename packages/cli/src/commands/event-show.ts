import { parseArgs } from "node:util";
import type { ApiClient } from "../api-client.js";

export const eventShowCommand = async (api: ApiClient, args: string[]): Promise<void> => {
  const { positionals } = parseArgs({
    args,
    options: {},
    allowPositionals: true,
    strict: false,
  });

  const eventId = positionals[0];
  if (!eventId) {
    process.stderr.write("error: event ID is required\nusage: pulse event show <event-id>\n");
    process.exit(1);
  }

  // Looked up by ID, not filtered out of a peek window. Peek returns a bounded
  // window ordered by received_at ascending, so filtering it client-side only ever
  // found the oldest 100 events and reported the newest — the ones you inspect after
  // a notification — as "not found" (api.md §3).
  const res = await api.getEvent(eventId);

  if (!res.ok) {
    process.stderr.write(`error: ${res.error.message}\n`);
    process.exit(1);
  }

  process.stdout.write(JSON.stringify(res.data, null, 2) + "\n");
};

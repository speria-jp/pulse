import { parseArgs } from "node:util";
import type { ApiClient } from "../api-client.js";
import type { Config } from "../config.js";

const POLL_INTERVAL_MS = 3000;
const MAX_SEEN_IDS = 10000;

// Poll interval override so tests do not wait on the real 3s polling delay
// (mirrors the `pollIntervalMs` pattern in cloudflare.ts).
const pollIntervalMs = (): number => {
  const raw = process.env["PULSE_LISTEN_POLL_INTERVAL_MS"];
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : POLL_INTERVAL_MS;
};

export const listenCommand = async (
  api: ApiClient,
  config: Config,
  args: string[],
): Promise<void> => {
  // --inbox is a global option applied to config.inbox before this command runs
  const { values } = parseArgs({
    args,
    options: {
      format: { type: "string", default: "jsonl" },
    },
    strict: false,
  });

  if (values.format !== "jsonl") {
    process.stderr.write("error: --format only supports jsonl\n");
    process.exit(1);
  }

  // Set of seen IDs with an LRU cap
  const seenIds = new Set<string>();
  const seenOrder: string[] = [];

  const markSeen = (id: string): boolean => {
    if (seenIds.has(id)) return false;
    seenIds.add(id);
    seenOrder.push(id);
    // LRU: evict oldest IDs first
    while (seenOrder.length > MAX_SEEN_IDS) {
      const oldest = seenOrder.shift()!;
      seenIds.delete(oldest);
    }
    return true;
  };

  process.stderr.write(`listening on inbox: ${config.inbox}\n`);

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      // try-ok: retry on transient API failures
      const res = await api.listAvailable();

      if (!res.ok) {
        const detail = res.error?.message ?? `HTTP ${res.status}`;
        process.stderr.write(`error: ${detail}\n`);
        // A 4xx says the request itself is wrong: an inbox the deployment does not
        // declare (404), a rejected credential (401), a bad parameter (400). Polling
        // cannot fix any of it. This branch used to fall through to the sleep without
        // even reporting, so `pulse listen --inbox <typo>` printed nothing and stayed
        // alive — the exact "the inbox is just quiet" reading the 404 rules out
        // (api.md §3). A 5xx is transient, so keep polling.
        if (res.status >= 400 && res.status < 500) {
          process.exit(1);
        }
      } else if (Array.isArray(res.data)) {
        for (const event of res.data as Array<{
          id: string;
          source: string;
          event_type: string;
          subject: string;
        }>) {
          if (!markSeen(event.id)) continue;

          // subject is stored as a JSON string
          const subject =
            typeof event.subject === "string"
              ? (JSON.parse(event.subject) as Record<string, unknown>)
              : (event.subject as Record<string, unknown>);

          // The subject is embedded as-is; source-specific fields never appear
          // at the top level (events.md §3)
          const notification = {
            v: 1,
            type: "pulse.event.available",
            id: event.id,
            kind: `${event.source}.${event.event_type}`,
            subject,
          };

          process.stdout.write(JSON.stringify(notification) + "\n");
        }
      }
    } catch (err) {
      process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs()));
  }
};

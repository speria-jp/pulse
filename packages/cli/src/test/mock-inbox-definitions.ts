/**
 * A mock of the Worker's inbox definition endpoints (api.md §4) for command tests:
 * `GET /admin/inboxes`, and `GET` / `PUT` / `DELETE /admin/inboxes/{inbox}`, with the
 * admin token check, the compare-and-swap, and the schedule counts.
 *
 * Like the real Worker, it initializes on first use: from the `ROUTING_CONFIG`
 * binding of the last script upload it was shown, else the implicit default
 * (architecture.md §3.1). `initial` stands for an instance already initialized.
 * Without `adminToken`, it accepts the `ADMIN_TOKEN` of the last upload, as the
 * deployed Worker would.
 */
import { SUPPORTED_SOURCES } from "../sources.js";
import type { MockRequest, MockResponse } from "./helpers.js";

type Definition = { subscribe?: unknown[]; schedules?: Record<string, unknown> } & Record<
  string,
  unknown
>;

type Entry = { revision: number; definition: Definition };

export type MockInboxDefinitions = {
  /** The response to an inbox definition request, or null for any other request */
  handle: (req: MockRequest) => MockResponse | null;
  /** Shows the mock a script upload: its ROUTING_CONFIG binding initializes it */
  observeUpload: (body: string) => void;
  /** The stored definitions, by inbox (initializing them, as a read would) */
  definitions: () => Record<string, Definition>;
};

const ROUTING_BINDING = /"name":"ROUTING_CONFIG","text":("(?:[^"\\]|\\.)*")/;
const ADMIN_TOKEN_BINDING = /"name":"ADMIN_TOKEN","text":"([^"]+)"/;

const withSubscribe = (definition: Definition): Definition => ({
  ...definition,
  subscribe: definition.subscribe ?? [],
});

const scheduleCount = (inboxes: Map<string, Entry>): number =>
  [...inboxes.values()].reduce(
    (count, { definition }) => count + Object.keys(definition.schedules ?? {}).length,
    0,
  );

export const mockInboxDefinitions = (options: {
  adminToken?: string;
  initial?: Record<string, Definition>;
}): MockInboxDefinitions => {
  let binding: string | undefined;
  let uploadedToken: string | undefined;
  let inboxes: Map<string, Entry> | undefined;
  let revision = 1;

  const load = (): Map<string, Entry> => {
    if (inboxes !== undefined) return inboxes;
    const source =
      options.initial ??
      (binding !== undefined
        ? (JSON.parse(binding) as { inboxes: Record<string, Definition> }).inboxes
        : {
            default: {
              subscribe: SUPPORTED_SOURCES.map((s) => ({ source: s, event_types: ["*"] })),
            },
          });
    inboxes = new Map(
      Object.entries(source).map(([name, definition]) => [
        name,
        { revision: 1, definition: withSubscribe(definition) },
      ]),
    );
    return inboxes;
  };

  const handle = (req: MockRequest): MockResponse | null => {
    const match = /^\/admin\/inboxes(?:\/([^/]+))?$/.exec(req.path);
    if (match === null) return null;
    const adminToken = options.adminToken ?? uploadedToken;
    if (adminToken === undefined || req.headers.authorization !== `Bearer ${adminToken}`) {
      return { status: 401, body: { code: "unauthorized", message: "Invalid admin token" } };
    }
    const stored = load();
    const name = match[1] === undefined ? undefined : decodeURIComponent(match[1]);

    if (name === undefined) {
      if (req.method !== "GET") return { status: 404, body: {} };
      return { body: { revision, inboxes: Object.fromEntries(stored) } };
    }

    const current = stored.get(name);
    const notFound = { status: 404, body: { code: "not_found", message: "unknown inbox" } };
    switch (req.method) {
      case "GET":
        return current === undefined ? notFound : { body: { inbox: name, ...current } };
      case "PUT": {
        const body = JSON.parse(req.body) as {
          expected_revision: number | null;
          definition: Definition;
        };
        if ((current?.revision ?? null) !== body.expected_revision) {
          return { status: 409, body: { code: "conflict", message: "revision mismatch" } };
        }
        const before = scheduleCount(stored);
        const definition = withSubscribe(body.definition);
        const changed =
          current === undefined ||
          JSON.stringify(current.definition) !== JSON.stringify(definition);
        if (changed) {
          revision += 1;
          stored.set(name, { revision, definition });
        }
        return {
          body: {
            inbox: name,
            revision: stored.get(name)!.revision,
            changed,
            schedule_count_before: before,
            schedule_count_after: scheduleCount(stored),
          },
        };
      }
      case "DELETE": {
        if (current === undefined) return notFound;
        const before = scheduleCount(stored);
        stored.delete(name);
        revision += 1;
        return {
          body: {
            inbox: name,
            revision,
            schedule_count_before: before,
            schedule_count_after: scheduleCount(stored),
          },
        };
      }
      default:
        return { status: 404, body: {} };
    }
  };

  return {
    handle,
    observeUpload: (body) => {
      const literal = ROUTING_BINDING.exec(body)?.[1];
      binding = literal === undefined ? undefined : (JSON.parse(literal) as string);
      uploadedToken = ADMIN_TOKEN_BINDING.exec(body)?.[1] ?? uploadedToken;
    },
    definitions: () =>
      Object.fromEntries([...load()].map(([name, entry]) => [name, entry.definition])),
  };
};

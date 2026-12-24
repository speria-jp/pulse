/**
 * Testcases: docs/specs/testcases/cli.md §Admin API client
 * In-process against a mock Worker on localhost.
 */
import type { Result } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adminClientFor, createAdminClient, type AdminApiError } from "./admin-api.js";
import { startMockServer, type MockResponse, type MockServer } from "./test/helpers.js";

const TOKEN = "test-admin-token";

const valueOf = <T>(result: Result<T, AdminApiError>): T => {
  if (result.isErr()) throw new Error(`expected success, got ${result.error.code}`);
  return result.value;
};

const errorOf = <T>(result: Result<T, AdminApiError>): AdminApiError => {
  if (result.isOk()) throw new Error("expected an error");
  return result.error;
};

const LIST = {
  revision: 3,
  inboxes: {
    default: { revision: 1, definition: { subscribe: [{ source: "github", event_types: ["*"] }] } },
    routine: {
      revision: 3,
      definition: {
        subscribe: [],
        schedules: { weekly_report: { cron: "0 0 * * 1", timezone: "UTC" } },
      },
    },
  },
};

describe("admin API client", () => {
  let server: MockServer;
  let respond: (path: string) => MockResponse;

  beforeEach(async () => {
    respond = () => ({ body: LIST });
    server = await startMockServer((req) => respond(req.path));
  });

  afterEach(async () => {
    await server.close();
  });

  const client = () => createAdminClient(server.url, TOKEN);

  it("sends the admin token as a Bearer header, never in the URL", async () => {
    const result = await client().listInboxDefinitions();

    expect(result.isOk()).toBe(true);
    expect(server.requests).toHaveLength(1);
    const [req] = server.requests;
    expect(req!.method).toBe("GET");
    expect(req!.path).toBe("/admin/inboxes");
    expect(req!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(req!.url.search).toBe("");
  });

  it("returns the parsed definitions, with no status request on success", async () => {
    const result = await client().listInboxDefinitions();

    expect(valueOf(result)).toEqual(LIST);
    expect(server.requests.map((r) => r.path)).toEqual(["/admin/inboxes"]);
  });

  it("ignores an unknown top-level field in a response", async () => {
    respond = () => ({ body: { ...LIST, added_later: true } });

    const result = await client().listInboxDefinitions();

    expect(valueOf(result)).toEqual(LIST);
  });

  it("rejects an unknown field inside a definition", async () => {
    respond = () => ({
      body: { revision: 1, inboxes: { a: { revision: 1, definition: { added_later: 1 } } } },
    });

    const result = await client().listInboxDefinitions();

    expect(errorOf(result).code).toBe("failed");
    expect(errorOf(result).message).toContain("Unexpected response");
  });

  it("sends PUT bodies as JSON and encodes the inbox name", async () => {
    respond = () => ({
      body: {
        inbox: "ci-watch",
        revision: 4,
        changed: true,
        schedule_count_before: 0,
        schedule_count_after: 0,
      },
    });

    const result = await client().putInboxDefinition("ci-watch", {
      expected_revision: null,
      definition: { subscribe: [{ source: "github", event_types: ["push.*"] }] },
    });

    expect(valueOf(result).revision).toBe(4);
    const [req] = server.requests;
    expect(req!.method).toBe("PUT");
    expect(req!.path).toBe("/admin/inboxes/ci-watch");
    expect(req!.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(req!.body)).toEqual({
      expected_revision: null,
      definition: { subscribe: [{ source: "github", event_types: ["push.*"] }] },
    });
  });

  describe("on a 401 from an inbox definition endpoint", () => {
    it.each([
      ["a 401 from /admin/status too", { status: 401, body: { code: "unauthorized" } }],
      [
        "a status that declares inbox_definitions",
        { body: { deploy_id: "d", inbox_definitions: true } },
      ],
    ])("reports an invalid admin token on %s", async (_label, status: MockResponse) => {
      respond = (path) =>
        path === "/admin/status" ? status : { status: 401, body: { code: "unauthorized" } };

      const result = await client().getInboxDefinition("default");

      expect(errorOf(result).code).toBe("unauthorized");
      expect(errorOf(result).message).toContain("401");
      expect(server.requests.map((r) => r.path)).toEqual([
        "/admin/inboxes/default",
        "/admin/status",
      ]);
      expect(server.requests[1]!.headers.authorization).toBe(`Bearer ${TOKEN}`);
    });

    it("reports an outdated Worker when /admin/status omits inbox_definitions", async () => {
      respond = (path) =>
        path === "/admin/status"
          ? { body: { deploy_id: "old" } }
          : { status: 401, body: { code: "unauthorized", message: "Invalid credential" } };

      const result = await client().listInboxDefinitions();

      expect(errorOf(result).code).toBe("outdated_worker");
      expect(errorOf(result).message).toContain("pulse deploy");
    });

    it.each([
      [
        "another status, with the start of its body",
        { status: 502, body: "<html>bad gateway</html>" },
        ["502", "<html>bad gateway</html>"],
      ],
      [
        "a body that does not parse, as an unexpected response",
        { body: "<html>ok</html>" },
        ["Unexpected response"],
      ],
      ["a dropped connection, naming the endpoint", { disconnect: true }, ["Could not reach"]],
    ])(
      "reports a failed /admin/status as %s, not as an invalid token",
      async (_label, status: MockResponse, fragments: string[]) => {
        respond = (path) =>
          path === "/admin/status" ? status : { status: 401, body: { code: "unauthorized" } };

        const result = await client().getInboxDefinition("default");

        const error = errorOf(result);
        expect(error.code).toBe("failed");
        for (const fragment of fragments) expect(error.message).toContain(fragment);
        expect(error.message).not.toContain("admin_token");
      },
    );

    it("applies the same check to the schedule trigger", async () => {
      respond = (path) =>
        path === "/admin/status" ? { body: { deploy_id: "old" } } : { status: 401, body: {} };

      const result = await client().triggerSchedule("routine", "weekly_report");

      expect(errorOf(result).code).toBe("outdated_worker");
      expect(server.requests[0]!.path).toBe(
        "/admin/inboxes/routine/schedules/weekly_report/trigger",
      );
    });
  });

  it.each([
    [400, "invalid_request"],
    [404, "not_found"],
    [409, "conflict"],
  ] as const)("maps %i to %s with the Worker's message", async (status, code) => {
    respond = () => ({ status, body: { code, message: "message from the Worker" } });

    const result = await client().deleteInboxDefinition("ci-watch");

    expect(errorOf(result)).toEqual({ code, message: "message from the Worker" });
    expect(server.requests).toHaveLength(1);
  });

  it("reports another status with the start of its body", async () => {
    const page = `<html>${"<p>Bad gateway</p>".repeat(100)}</html>`;
    respond = () => ({ status: 502, body: page });

    const result = await client().listInboxDefinitions();

    const error = errorOf(result);
    expect(error.code).toBe("failed");
    expect(error.message).toContain("502");
    expect(error.message).toContain(page.slice(0, 200));
    expect(error.message).not.toContain(page.slice(0, 400));
  });

  it("reports a success body that is not JSON as an unexpected response", async () => {
    respond = () => ({ body: "<html>ok</html>" });

    const result = await client().listInboxDefinitions();

    expect(errorOf(result).code).toBe("failed");
    expect(errorOf(result).message).toContain("Unexpected response");
  });

  it("returns a network failure as an error naming the endpoint", async () => {
    const url = server.url;
    await server.close();
    server = await startMockServer(() => ({ body: {} }));

    const result = await createAdminClient(url, TOKEN).listInboxDefinitions();

    expect(errorOf(result).code).toBe("failed");
    expect(errorOf(result).message).toContain(url);
  });
});

describe("adminClientFor", () => {
  const config = {
    worker_name: "pulse-test",
    endpoint: "http://127.0.0.1:1",
    credential: "c",
    inbox: "default",
  };

  it("needs the profile's admin token and names pulse setup without one", () => {
    const result = adminClientFor(config);

    expect(errorOf(result).code).toBe("no_admin_token");
    expect(errorOf(result).message).toContain("pulse setup --name pulse-test");
  });

  it("builds a client when the profile has one", () => {
    expect(adminClientFor({ ...config, admin_token: TOKEN }).isOk()).toBe(true);
  });
});

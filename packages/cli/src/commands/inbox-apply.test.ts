/**
 * Testcases: docs/specs/testcases/cli.md §pulse inbox usage, §pulse inbox show,
 * §pulse inbox diff, §pulse inbox apply
 * Runs against a mock Worker ({mock}/admin/inboxes) and a mock Cloudflare API
 * ({mock}/cf), with definition files in a temp directory.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  makeConfigDir,
  makeEmptyConfigDir,
  runCli,
  startMockServer,
  type MockRequest,
  type MockResponse,
  type MockServer,
  type TestConfigDir,
} from "../test/helpers.js";
import { mockInboxDefinitions, type MockInboxDefinitions } from "../test/mock-inbox-definitions.js";

const ADMIN_TOKEN = "saved-admin-token";
const ACCOUNT_ID = "test-account-id";
const API_TOKEN = "test-api-token";

const SCHEDULES_PATH = /^\/cf\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/schedules$/;

const profileConfig = (endpoint: string): Record<string, unknown> => ({
  worker_name: "pulse-inbox",
  endpoint,
  inbox: "default",
  credential: "saved-credential",
  encryption_key: "saved-encryption-key",
  admin_token: ADMIN_TOKEN,
  cloudflare_account_id: ACCOUNT_ID,
  cloudflare_auth: "env",
});

const DEFAULT_ONLY = { default: { subscribe: [{ source: "github", event_types: ["*"] }] } };

// Keys deliberately out of the display's order
const ORCA_ROUTER = {
  schedules: {
    weekly_report: { data: { prompt: "PRs", channel: "dev" }, timezone: "UTC", cron: "0 0 * * 1" },
  },
  retention_seconds: 86400,
  subscribe: [{ event_types: ["pull_request.*"], source: "github" }],
};

const ORCA_ROUTER_DISPLAY = `{
  "inbox": "orca-router",
  "subscribe": [
    {
      "source": "github",
      "event_types": [
        "pull_request.*"
      ]
    }
  ],
  "retention_seconds": 86400,
  "schedules": {
    "weekly_report": {
      "cron": "0 0 * * 1",
      "timezone": "UTC",
      "data": {
        "channel": "dev",
        "prompt": "PRs"
      }
    }
  }
}
`;

// A Worker deployed before inbox definitions: 401 on the new paths, a status without the flag
const outdatedWorker = (req: MockRequest): MockResponse =>
  req.path === "/admin/status"
    ? { body: { deploy_id: "old" } }
    : { status: 401, body: { code: "unauthorized", message: "Invalid credential" } };

describe("pulse inbox usage", () => {
  let config: TestConfigDir;

  beforeEach(async () => {
    config = await makeEmptyConfigDir();
  });

  afterEach(async () => {
    await config.cleanup();
  });

  const inbox = (args: string[]) =>
    runCli(["inbox", ...args], { env: { PULSE_CONFIG_DIR: config.configDir } });

  it.each([[["--help"]], [["-h"]], [["show", "--help"]]])(
    "%j prints the usage to stderr and exits 0, with no profile",
    async (args) => {
      const result = await inbox(args);

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Usage: pulse inbox <subcommand>");
      expect(result.stderr).toContain("show <inbox>");
      expect(result.stderr).toContain("diff -f <file>");
      expect(result.stderr).toContain("apply -f <file>");
    },
  );

  it.each([[[]], [["bogus"]]])("%j prints the usage and exits 1", async (args) => {
    const result = await inbox(args);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("Usage: pulse inbox <subcommand>");
  });
});

describe("pulse inbox show / diff / apply", () => {
  let server: MockServer;
  let config: TestConfigDir;
  let definitions: MockInboxDefinitions;
  // Overrides the mock Worker's answer, for paths it returns non-null for
  let override: ((req: MockRequest) => MockResponse | null) | undefined;
  // Holds the definition files
  let dir: string;
  // The Worker's Cron Triggers, as the mock Cloudflare API holds them
  let crons: string[];

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pulse-definitions-"));
    definitions = mockInboxDefinitions({
      adminToken: ADMIN_TOKEN,
      initial: { ...DEFAULT_ONLY, "orca-router": ORCA_ROUTER },
    });
    override = undefined;
    crons = ["* * * * *"];
    server = await startMockServer((req) => {
      const overridden = override?.(req);
      if (overridden) return overridden;
      const answered = definitions.handle(req);
      if (answered !== null) return answered;
      if (SCHEDULES_PATH.test(req.path)) {
        if (req.method === "PUT") {
          crons = (JSON.parse(req.body) as { cron: string }[]).map((s) => s.cron);
        }
        return { body: { success: true, result: { schedules: crons.map((cron) => ({ cron })) } } };
      }
      return { status: 404, body: { message: `unexpected request: ${req.method} ${req.path}` } };
    });
    config = await makeConfigDir("pulse-inbox", profileConfig(server.url));
  });

  afterEach(async () => {
    await server.close();
    await config.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  const show = (args: string[]) =>
    runCli(["inbox", "show", ...args], { env: { PULSE_CONFIG_DIR: config.configDir } });

  // Global options go last, where one missing its value cannot take the next argument
  const diff = (args: string[], globalArgs: string[] = []) =>
    runCli(["inbox", "diff", ...args, ...globalArgs], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

  /** Writes a definition file; a string is written as it is */
  const definitionFile = async (content: unknown, name = "definition.json"): Promise<string> => {
    const path = join(dir, name);
    await writeFile(path, typeof content === "string" ? content : JSON.stringify(content));
    return path;
  };

  const apply = (args: string[], extra: Record<string, string> = {}) =>
    runCli(["inbox", "apply", ...args], {
      env: {
        PULSE_CONFIG_DIR: config.configDir,
        PULSE_CLOUDFLARE_API: `${server.url}/cf`,
        CLOUDFLARE_API_TOKEN: API_TOKEN,
        CLOUDFLARE_ACCOUNT_ID: ACCOUNT_ID,
        ...extra,
      },
    });

  const cloudflareRequests = (): MockRequest[] =>
    server.requests.filter((r) => r.path.startsWith("/cf/"));

  const writes = (): MockRequest[] =>
    server.requests.filter((r) => r.method === "PUT" || r.method === "DELETE");

  const replaceProfile = async (profile: Record<string, unknown>): Promise<void> => {
    await config.cleanup();
    config = await makeConfigDir("pulse-inbox", profile);
  };

  describe("show", () => {
    it("writes the deployed definition to stdout as the display", async () => {
      const result = await show(["orca-router"]);

      expect(result.code).toBe(0);
      expect(result.stdout).toBe(ORCA_ROUTER_DISPLAY);
      const [get] = server.requests;
      expect(server.requests).toHaveLength(1);
      expect(get!.method).toBe("GET");
      expect(get!.path).toBe("/admin/inboxes/orca-router");
      expect(get!.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
      expect(get!.url.search).toBe("");
    });

    it("exits 1 with nothing on stdout for an undeclared inbox", async () => {
      const result = await show(["nope"]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("inbox 'nope' is not declared");
    });

    it.each([[[]], [["a", "b"]], [["../etc"]], [["orca-router", "--json"]]])(
      "exits 1 without a request for the arguments %j",
      async (args) => {
        const result = await show(args);

        expect(result.code).toBe(1);
        expect(server.requests).toHaveLength(0);
      },
    );

    it("exits 1 pointing to pulse setup when the profile has no admin_token", async () => {
      const { admin_token: _dropped, ...rest } = profileConfig(server.url);
      await replaceProfile(rest);

      const result = await show(["orca-router"]);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("pulse setup");
      expect(server.requests).toHaveLength(0);
    });

    it("exits 1 telling the user to run pulse deploy on a Worker that predates definitions", async () => {
      override = outdatedWorker;

      const result = await show(["orca-router"]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("pulse deploy");
    });
  });

  describe("diff", () => {
    it("exits 0 with nothing on stdout when the file is the deployed definition", async () => {
      const path = await definitionFile(ORCA_ROUTER_DISPLAY);

      const result = await diff(["-f", path]);

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
      expect(server.requests).toHaveLength(1);
      const [get] = server.requests;
      expect(get!.method).toBe("GET");
      expect(get!.path).toBe("/admin/inboxes/orca-router");
      expect(get!.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
    });

    it("exits 0 for a file that differs only in key order", async () => {
      const path = await definitionFile({ ...ORCA_ROUTER, inbox: "orca-router" });

      const result = await diff(["--file", path]);

      expect(result.code).toBe(0);
      expect(result.stdout).toBe("");
    });

    it("exits 1 and writes the unified diff when the file differs", async () => {
      const path = await definitionFile({
        ...ORCA_ROUTER,
        inbox: "orca-router",
        retention_seconds: 172800,
      });

      const result = await diff(["-f", path]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe(
        [
          "--- deployed/orca-router",
          "+++ file/orca-router",
          "@@ -8,7 +8,7 @@",
          "       ]",
          "     }",
          "   ],",
          '-  "retention_seconds": 86400,',
          '+  "retention_seconds": 172800,',
          '   "schedules": {',
          '     "weekly_report": {',
          '       "cron": "0 0 * * 1",',
          "",
        ].join("\n"),
      );
      expect(writes()).toEqual([]);
    });

    it("exits 1 for a file that omits a retention_seconds deployed as the default", async () => {
      const { retention_seconds: _omitted, ...rest } = ORCA_ROUTER;
      const path = await definitionFile({ ...rest, inbox: "orca-router" });

      const result = await diff(["-f", path]);

      expect(result.code).toBe(1);
      expect(result.stdout).toContain('-  "retention_seconds": 86400,');
    });

    it("exits 1 with every line added for an undeclared inbox", async () => {
      const path = await definitionFile({ inbox: "new-inbox" });

      const result = await diff(["-f", path]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe(
        [
          "--- /dev/null",
          "+++ file/new-inbox",
          "@@ -0,0 +1,4 @@",
          "+{",
          '+  "inbox": "new-inbox",',
          '+  "subscribe": []',
          "+}",
          "",
        ].join("\n"),
      );
      expect(writes()).toEqual([]);
    });

    it.each([
      ["no -f", []],
      ["an unknown option", ["-f", "x.json", "--yes"]],
      ["a missing file", ["-f", "/nonexistent/pulse/definition.json"]],
    ])("exits 2 without a request for %s", async (_case, args) => {
      const result = await diff(args);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(server.requests).toHaveLength(0);
    });

    it("exits 2 without a request for an invalid file", async () => {
      const path = await definitionFile({ inbox: "orca-router", subscribe: [], retention: 7200 });

      const result = await diff(["-f", path]);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain('"retention"');
      expect(server.requests).toHaveLength(0);
    });

    it("exits 2 pointing to pulse setup when the profile has no admin_token", async () => {
      const { admin_token: _dropped, ...rest } = profileConfig(server.url);
      await replaceProfile(rest);

      const result = await diff(["-f", await definitionFile(ORCA_ROUTER_DISPLAY)]);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain("pulse setup");
      expect(server.requests).toHaveLength(0);
    });

    it("exits 2 when no profile is configured", async () => {
      await config.cleanup();
      config = await makeEmptyConfigDir();

      const result = await diff(["-f", await definitionFile(ORCA_ROUTER_DISPLAY)]);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain("No profile is configured");
    });

    it("exits 2 when the profile does not parse", async () => {
      await replaceProfile(profileConfig(server.url));
      await writeFile(join(config.configDir, "profiles", "pulse-inbox", "config.json"), "{");

      const result = await diff(["-f", await definitionFile(ORCA_ROUTER_DISPLAY)]);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
    });

    it.each([[["--profile", "../escape"]], [["--profile"]], [["--inbox"]]])(
      "exits 2 for the invalid global option %j",
      async (globalArgs) => {
        const result = await diff(["-f", await definitionFile(ORCA_ROUTER_DISPLAY)], globalArgs);

        expect(result.code).toBe(2);
        expect(server.requests).toHaveLength(0);
      },
    );

    it.each([
      ["a Worker that predates definitions", outdatedWorker, "pulse deploy"],
      [
        "a rejected admin token",
        (): MockResponse => ({ status: 401, body: { code: "unauthorized", message: "no" } }),
        "admin_token",
      ],
      ["a response the CLI cannot read", (): MockResponse => ({ body: "<html>" }), "Unexpected"],
    ])("exits 2 against %s", async (_case, answer, fragment) => {
      override = answer;

      const result = await diff(["-f", await definitionFile(ORCA_ROUTER_DISPLAY)]);

      expect(result.code).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(fragment);
    });

    it("exits 2 when the Worker cannot be reached", async () => {
      await replaceProfile({ ...profileConfig(server.url), endpoint: "http://127.0.0.1:1" });

      const result = await diff(["-f", await definitionFile(ORCA_ROUTER_DISPLAY)]);

      expect(result.code).toBe(2);
      expect(result.stderr).toContain("Could not reach the Worker");
    });
  });

  describe("apply", () => {
    const CI_WATCH = {
      inbox: "ci-watch",
      subscribe: [{ source: "github", event_types: ["push.*"] }],
    };

    it("creates an undeclared inbox with expected_revision null", async () => {
      const result = await apply(["-f", await definitionFile(CI_WATCH)]);

      expect(result.code).toBe(0);
      expect(result.stdout).toBe('{"inbox":"ci-watch","revision":2,"changed":true}\n');
      expect(result.stderr).toContain("--- /dev/null\n+++ file/ci-watch\n");
      const [put] = writes();
      expect(writes()).toHaveLength(1);
      expect(put!.method).toBe("PUT");
      expect(put!.path).toBe("/admin/inboxes/ci-watch");
      expect(put!.headers.authorization).toBe(`Bearer ${ADMIN_TOKEN}`);
      expect(JSON.parse(put!.body)).toEqual({
        expected_revision: null,
        definition: { subscribe: CI_WATCH.subscribe },
      });
      expect(cloudflareRequests()).toEqual([]);
    });

    it("replaces the whole definition of a declared inbox, naming the revision it read", async () => {
      const file = { inbox: "orca-router", subscribe: [], schedules: ORCA_ROUTER.schedules };

      const result = await apply(["-f", await definitionFile(file)]);

      expect(result.code).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        inbox: "orca-router",
        revision: 2,
        changed: true,
      });
      expect(result.stderr).toContain('-  "retention_seconds": 86400,');
      const [put] = writes();
      expect(writes()).toHaveLength(1);
      expect(put!.path).toBe("/admin/inboxes/orca-router");
      expect(JSON.parse(put!.body)).toEqual({
        expected_revision: 1,
        definition: { subscribe: [], schedules: ORCA_ROUTER.schedules },
      });
      expect(definitions.definitions()).toEqual({
        ...DEFAULT_ONLY,
        "orca-router": { subscribe: [], schedules: ORCA_ROUTER.schedules },
      });
      // 1 schedule before and after: the Cron Trigger stays
      expect(cloudflareRequests()).toEqual([]);
    });

    it("writes nothing for the file pulse inbox show wrote", async () => {
      const shown = await show(["orca-router"]);
      const path = await definitionFile(shown.stdout, "orca-router.json");

      const result = await apply(["-f", path]);

      expect(result.code).toBe(0);
      expect(result.stdout).toBe('{"inbox":"orca-router","revision":1,"changed":false}\n');
      expect(result.stderr).toContain("No changes");
      expect(writes()).toEqual([]);
    });

    it("exits 1 telling the user to re-run when the write loses the compare-and-swap", async () => {
      override = (req) =>
        req.method === "PUT"
          ? { status: 409, body: { code: "conflict", message: "revision mismatch" } }
          : null;

      const result = await apply(["-f", await definitionFile(CI_WATCH)]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("changed between reading and writing it");
      expect(result.stderr).toContain("Re-run");
    });

    it("exits 1 with the Worker's message when the write is rejected", async () => {
      const message = "at most 50 schedules may be declared across all inboxes";
      override = (req) =>
        req.method === "PUT" ? { status: 400, body: { code: "invalid_request", message } } : null;

      const result = await apply(["-f", await definitionFile(CI_WATCH)]);

      expect(result.code).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message);
    });

    it.each([
      ["no -f", async (): Promise<string[]> => []],
      [
        "an invalid file",
        async (): Promise<string[]> => ["-f", await definitionFile({ ...CI_WATCH, owner: "me" })],
      ],
    ])("exits 1 without a request for %s", async (_case, args) => {
      const result = await apply(await args());

      expect(result.code).toBe(1);
      expect(server.requests).toHaveLength(0);
    });

    it("exits 1 pointing to pulse setup when the profile has no admin_token", async () => {
      const { admin_token: _dropped, ...rest } = profileConfig(server.url);
      await replaceProfile(rest);

      const result = await apply(["-f", await definitionFile(CI_WATCH)]);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("pulse setup");
      expect(server.requests).toHaveLength(0);
    });

    it("exits 1 telling the user to run pulse deploy on a Worker that predates definitions", async () => {
      override = outdatedWorker;

      const result = await apply(["-f", await definitionFile(CI_WATCH)]);

      expect(result.code).toBe(1);
      expect(result.stderr).toContain("pulse deploy");
    });

    describe("Cron Trigger", () => {
      const WITH_SCHEDULE = { ...CI_WATCH, schedules: ORCA_ROUTER.schedules };

      it("registers the trigger for the instance's first schedule", async () => {
        definitions = mockInboxDefinitions({ adminToken: ADMIN_TOKEN, initial: DEFAULT_ONLY });
        crons = [];

        const result = await apply(["-f", await definitionFile(WITH_SCHEDULE)]);

        expect(result.code).toBe(0);
        expect(crons).toEqual(["* * * * *"]);
        expect(result.stderr).toContain("Registered the Cron Trigger");
        expect(result.stderr).toContain("15 minutes");
        expect(JSON.parse(result.stdout)).toEqual({
          inbox: "ci-watch",
          revision: 2,
          changed: true,
        });
        const auth = cloudflareRequests().map((r) => r.headers.authorization);
        expect(new Set(auth)).toEqual(new Set([`Bearer ${API_TOKEN}`]));
      });

      it("removes the trigger with the instance's last schedule", async () => {
        const file = { inbox: "orca-router", subscribe: ORCA_ROUTER.subscribe };

        const result = await apply(["-f", await definitionFile(file)]);

        expect(result.code).toBe(0);
        expect(crons).toEqual([]);
        expect(result.stderr).toContain("Removed the Cron Trigger");
      });

      it("makes no Cloudflare request when the count stays above 0, even without credentials", async () => {
        const result = await apply(
          ["-f", await definitionFile({ ...ORCA_ROUTER, inbox: "orca-router", subscribe: [] })],
          { CLOUDFLARE_API_TOKEN: "" },
        );

        expect(result.code).toBe(0);
        expect(cloudflareRequests()).toEqual([]);
      });

      it("exits 1 with the definition applied when no Cloudflare credential is available", async () => {
        definitions = mockInboxDefinitions({ adminToken: ADMIN_TOKEN, initial: DEFAULT_ONLY });
        crons = [];

        const result = await apply(["-f", await definitionFile(WITH_SCHEDULE)], {
          CLOUDFLARE_API_TOKEN: "",
        });

        expect(result.code).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("The definition is applied");
        expect(result.stderr).toContain("pulse deploy");
        expect(definitions.definitions()["ci-watch"]).toEqual({
          subscribe: CI_WATCH.subscribe,
          schedules: ORCA_ROUTER.schedules,
        });
        expect(crons).toEqual([]);
      });
    });
  });
});

import {
  SELF,
  createExecutionContext,
  createScheduledController,
  env,
  waitOnExecutionContext,
} from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { app } from "./app.js";
import worker from "./index.js";

it("smoke: worker returns 401 for requests without consumer auth", async () => {
  const res = await SELF.fetch("https://example.com/");
  expect(res.status).toBe(401);
});

// --- fail-closed guard ---
// A Worker with required secrets unset must reject ALL requests (including admin
// and connect) with a non-2xx. Exercised by calling the exported hono app with an
// env whose secrets are missing (SELF always has the secrets set via vitest.config.ts).

const makeEnv = (overrides: Partial<Record<string, string>>) => ({
  INBOX: env.INBOX,
  ADMIN_TOKEN: "test-admin-token-12345678",
  CONSUMER_CREDENTIAL: "test-consumer-cred",
  ENCRYPTION_KEY: "test-encryption-key-32chars-xxxx",
  DEPLOY_ID: "test-deploy-id",
  ...overrides,
});

const adminAuth = { Authorization: "Bearer test-admin-token-12345678" };

describe("fail-closed guard (missing required secrets)", () => {
  it("rejects all requests (including admin/connect) with 503 when ADMIN_TOKEN is unset", async () => {
    const brokenEnv = makeEnv({ ADMIN_TOKEN: "" });
    const paths = ["/admin/status", "/connect/github", "/webhook/github", "/events", "/"];
    for (const path of paths) {
      const res = await app.request(path, { headers: adminAuth }, brokenEnv);
      expect(res.status).toBe(503);
      const body = (await res.json()) as { code: string; message: string };
      expect(body.code).toBe("internal");
    }
  });

  it("rejects requests with 503 when CONSUMER_CREDENTIAL is unset", async () => {
    const res = await app.request(
      "/admin/status",
      { headers: adminAuth },
      makeEnv({ CONSUMER_CREDENTIAL: "" }),
    );
    expect(res.status).toBe(503);
  });

  it("rejects requests with 503 when ENCRYPTION_KEY is unset", async () => {
    const res = await app.request(
      "/admin/status",
      { headers: adminAuth },
      makeEnv({ ENCRYPTION_KEY: "" }),
    );
    expect(res.status).toBe(503);
  });

  it("treats an ENCRYPTION_KEY shorter than 32 characters as unconfigured", async () => {
    // The AES key is SHA-256(ENCRYPTION_KEY): sound for the 64 hex characters
    // `pulse setup` generates, brute-forceable for a passphrase. The guard used to
    // check presence only (security.md §6).
    for (const key of ["hunter2", "short", "x".repeat(31)]) {
      const res = await app.request(
        "/admin/status",
        { headers: adminAuth },
        makeEnv({ ENCRYPTION_KEY: key }),
      );
      expect(res.status, key).toBe(503);
    }

    // Exactly at the floor is accepted
    const ok = await app.request(
      "/admin/status",
      { headers: adminAuth },
      makeEnv({ ENCRYPTION_KEY: "y".repeat(32) }),
    );
    expect(ok.status).toBe(200);
  });
});

// --- scheduled handler (architecture.md §3.2) ---

describe("scheduled handler", () => {
  it("fires the schedules due at the tick's scheduledTime", async () => {
    const control = env.INBOX.get(env.INBOX.idFromName("default"));
    await control.putInboxDefinition("entry-scheduled", null, {
      subscribe: [],
      schedules: { weekly_report: { cron: "0 0 * * 1", timezone: "UTC" } },
    });
    const controller = createScheduledController({
      scheduledTime: Date.parse("2026-12-21T00:00:00Z"),
      cron: "* * * * *",
    });
    const ctx = createExecutionContext();

    worker.scheduled(controller, makeEnv({}), ctx);
    await waitOnExecutionContext(ctx);

    const events = await env.INBOX.get(env.INBOX.idFromName("entry-scheduled")).peek({});
    expect(events.map((e) => e.source_event_id)).toEqual(["weekly_report:2026-12-21T00:00:00Z"]);
  });
});

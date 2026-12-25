/**
 * Testcases: docs/specs/testcases/cli.md §Cloudflare authentication (non-interactive)
 * Uses a temp HOME for the wrangler config file and PULSE_WRANGLER_BIN to make the
 * refresh fail, as cloudflare.test.ts does.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Result } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resolveAuthNonInteractive,
  type CloudflareAuthError,
  type ResolvedAuth,
} from "./cloudflare-auth.js";

const FUTURE = "2099-01-01T00:00:00.000Z";
const PAST = "2000-01-01T00:00:00.000Z";

let home: string;
let stdout: string[];
let stderr: string[];

const writeWranglerToken = async (token: string, expiresAt: string): Promise<void> => {
  await mkdir(join(home, ".wrangler", "config"), { recursive: true });
  await writeFile(
    join(home, ".wrangler", "config", "default.toml"),
    `oauth_token = "${token}"\nexpiration_time = "${expiresAt}"\n`,
  );
};

const valueOf = (result: Result<ResolvedAuth, CloudflareAuthError>): ResolvedAuth => {
  if (result.isErr()) throw new Error(`expected credentials: ${result.error.message}`);
  return result.value;
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pulse-home-"));
  vi.stubEnv("HOME", home);
  vi.stubEnv("PULSE_WRANGLER_BIN", "/usr/bin/false");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "");
  stdout = [];
  stderr = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe("resolveAuthNonInteractive", () => {
  it("uses the saved wrangler login with the saved account", async () => {
    await writeWranglerToken("wrangler-token", FUTURE);

    const auth = valueOf(await resolveAuthNonInteractive({ method: "wrangler", accountId: "acc" }));

    expect(auth).toEqual({ apiToken: "wrangler-token", accountId: "acc", method: "wrangler" });
  });

  it("falls back to CLOUDFLARE_API_TOKEN when the saved wrangler login cannot be refreshed", async () => {
    await writeWranglerToken("stale-token", PAST);
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "env-token");

    const auth = valueOf(await resolveAuthNonInteractive({ method: "wrangler", accountId: "acc" }));

    expect(auth).toEqual({ apiToken: "env-token", accountId: "acc", method: "env" });
    expect(stderr.join("")).toContain("wrangler login");
  });

  it("uses the saved env method, with CLOUDFLARE_ACCOUNT_ID over the saved account", async () => {
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "env-token");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "env-acc");

    const auth = valueOf(await resolveAuthNonInteractive({ method: "env", accountId: "acc" }));

    expect(auth).toEqual({ apiToken: "env-token", accountId: "env-acc", method: "env" });
  });

  it("uses the environment for a profile with no saved method", async () => {
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "env-token");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "env-acc");

    const auth = valueOf(await resolveAuthNonInteractive({}));

    expect(auth.accountId).toBe("env-acc");
  });

  it.each([
    ["no wrangler login and no token", { method: "wrangler" as const, accountId: "acc" }, {}],
    ["a token but no account anywhere", {}, { CLOUDFLARE_API_TOKEN: "env-token" }],
  ])("fails without prompting on %s, even on a TTY", async (_label, saved, env) => {
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const wasTTY = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const result = await resolveAuthNonInteractive(saved);

      expect(result.isErr()).toBe(true);
      if (result.isErr()) expect(result.error.message).toContain("CLOUDFLARE_API_TOKEN");
    } finally {
      process.stdin.isTTY = wasTTY;
    }
  });

  it("writes nothing to stdout, including the wrangler refresh's diagnostics", async () => {
    await writeWranglerToken("stale-token", PAST);
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "env-token");

    await resolveAuthNonInteractive({ method: "wrangler", accountId: "acc" });
    await resolveAuthNonInteractive({ method: "env", accountId: "acc" });

    expect(stdout).toEqual([]);
    expect(stderr.length).toBeGreaterThan(0);
  });
});

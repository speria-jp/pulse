/**
 * Testcases: docs/specs/testcases/cli.md §Cloudflare authentication (wrangler token)
 * Uses a temp HOME for the wrangler config file and PULSE_WRANGLER_BIN to
 * swap the refresh command (`wrangler whoami`) for a controllable script.
 */
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readWranglerToken, wranglerRefreshCandidates } from "./cloudflare.js";

const FUTURE = "2099-01-01T00:00:00.000Z";
const PAST = "2000-01-01T00:00:00.000Z";

let home: string;
let savedHome: string | undefined;
let savedBin: string | undefined;

const configPath = () => join(home, ".wrangler", "config", "default.toml");

const writeWranglerConfig = async (content: string): Promise<void> => {
  await mkdir(join(home, ".wrangler", "config"), { recursive: true });
  await writeFile(configPath(), content);
};

/** Fake `wrangler` that rewrites the config with a refreshed token on any invocation. */
const installFakeWrangler = async (): Promise<void> => {
  const bin = join(home, "fake-wrangler");
  await writeFile(
    bin,
    `#!/bin/sh\n` +
      `mkdir -p "$HOME/.wrangler/config"\n` +
      `printf 'oauth_token = "refreshed-token"\\nexpiration_time = "${FUTURE}"\\n' > "$HOME/.wrangler/config/default.toml"\n`,
  );
  await chmod(bin, 0o755);
  process.env["PULSE_WRANGLER_BIN"] = bin;
};

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pulse-home-"));
  savedHome = process.env["HOME"];
  savedBin = process.env["PULSE_WRANGLER_BIN"];
  process.env["HOME"] = home;
  // Fail refresh by default so tests catch unexpected refresh attempts
  process.env["PULSE_WRANGLER_BIN"] = "/usr/bin/false";
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  if (savedBin === undefined) delete process.env["PULSE_WRANGLER_BIN"];
  else process.env["PULSE_WRANGLER_BIN"] = savedBin;
  await rm(home, { recursive: true, force: true });
});

describe("readWranglerToken", () => {
  it("returns the token as-is when it is not expired", async () => {
    await writeWranglerConfig(`oauth_token = "valid-token"\nexpiration_time = "${FUTURE}"\n`);
    expect(await readWranglerToken()).toBe("valid-token");
  });

  it("returns the token as-is when the config has no expiration_time", async () => {
    await writeWranglerConfig(`oauth_token = "no-expiry-token"\n`);
    expect(await readWranglerToken()).toBe("no-expiry-token");
  });

  it("refreshes via `wrangler whoami` and re-reads the token when expired", async () => {
    await writeWranglerConfig(`oauth_token = "stale-token"\nexpiration_time = "${PAST}"\n`);
    await installFakeWrangler();
    expect(await readWranglerToken()).toBe("refreshed-token");
  });

  it("returns null when the token is expired and the refresh fails", async () => {
    await writeWranglerConfig(`oauth_token = "stale-token"\nexpiration_time = "${PAST}"\n`);
    // PULSE_WRANGLER_BIN=/usr/bin/false → the refresh command exits non-zero
    expect(await readWranglerToken()).toBeNull();
  });

  it("returns null when no wrangler config file exists", async () => {
    expect(await readWranglerToken()).toBeNull();
  });

  it("reports a failed refresh and names the fix", async () => {
    await writeWranglerConfig(`oauth_token = "stale-token"\nexpiration_time = "${PAST}"\n`);
    // Diagnostics go to stderr — stdout is reserved for data (prompts.ts)
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      expect(await readWranglerToken()).toBeNull();
    } finally {
      spy.mockRestore();
    }
    expect(written.join("")).toContain("wrangler login");
  });
});

describe("wranglerRefreshCandidates", () => {
  // The list used to end in `npx --yes wrangler`: an unpinned, unverified download
  // executed by a process that is at that moment holding Cloudflare credentials. The
  // saved keystroke was not worth it — the refresh already fails over to telling the
  // user to run `wrangler login` (cli.md §1.1).
  it("never fetches a package to run the refresh", async () => {
    delete process.env["PULSE_WRANGLER_BIN"];
    const candidates = await wranglerRefreshCandidates();

    expect(candidates.length).toBeGreaterThan(0);
    for (const candidate of candidates) {
      const joined = candidate.join(" ");
      expect(joined, joined).not.toMatch(/\b(npx|pnpx|bunx|dlx)\b/);
    }
  });

  it("uses PULSE_WRANGLER_BIN as the only candidate when it is set", async () => {
    process.env["PULSE_WRANGLER_BIN"] = "/usr/bin/false";
    expect(await wranglerRefreshCandidates()).toEqual([["/usr/bin/false"]]);
  });
});

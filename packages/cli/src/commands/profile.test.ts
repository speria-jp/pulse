/**
 * Testcases: docs/specs/testcases/cli.md §pulse profile (lines 46-49)
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../test/helpers.js";

const profileConfig = (workerName: string): Record<string, unknown> => ({
  worker_name: workerName,
  endpoint: `https://${workerName}.example.workers.dev`,
  credential: "test-credential",
  inbox: "default",
});

describe("pulse profile", () => {
  let configDir: string;

  beforeEach(async () => {
    configDir = await mkdtemp(join(tmpdir(), "pulse-config-"));
    // Two profiles so `list` has something to enumerate and mark as current.
    for (const name of ["alpha", "beta"]) {
      const dir = join(configDir, "profiles", name);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "config.json"),
        JSON.stringify(profileConfig(name), null, 2) + "\n",
      );
    }
    await writeFile(join(configDir, "current"), "alpha");
  });

  afterEach(async () => {
    await rm(configDir, { recursive: true, force: true });
  });

  it("list lists all profiles and marks the current one with *", async () => {
    const result = await runCli(["profile", "list"], {
      env: { PULSE_CONFIG_DIR: configDir },
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("* alpha\n  beta\n");
  });

  it("use switches the current profile", async () => {
    const result = await runCli(["profile", "use", "beta"], {
      env: { PULSE_CONFIG_DIR: configDir },
    });

    expect(result.code).toBe(0);
    expect(result.stderr).toContain("Switched default profile to 'beta'");

    const current = await readFile(join(configDir, "current"), "utf-8");
    expect(current.trim()).toBe("beta");
  });

  it("use errors when the given profile name does not exist", async () => {
    const result = await runCli(["profile", "use", "nonexistent"], {
      env: { PULSE_CONFIG_DIR: configDir },
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("does not exist");

    // current file must be left untouched
    const current = await readFile(join(configDir, "current"), "utf-8");
    expect(current.trim()).toBe("alpha");
  });

  it("show prints the current profile's config", async () => {
    const result = await runCli(["profile", "show"], {
      env: { PULSE_CONFIG_DIR: configDir },
    });

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      worker_name: "alpha",
      endpoint: "https://alpha.example.workers.dev",
      credential: "test-cre***",
      inbox: "default",
    });
  });
});

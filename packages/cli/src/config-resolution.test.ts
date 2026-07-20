/**
 * Testcases: docs/specs/testcases/cli.md §Config and profile (lines 41-42)
 * Runs the real CLI subprocess so we observe the actual stderr / exit code
 * contract, not just the loadConfig() unit behavior (already covered by config.test.ts).
 */
import { afterEach, describe, expect, it } from "vitest";
import { makeConfigDir, makeEmptyConfigDir, runCli, type TestConfigDir } from "./test/helpers.js";

describe("profile resolution errors", () => {
  let config: TestConfigDir | undefined;

  afterEach(async () => {
    await config?.cleanup();
    config = undefined;
  });

  it("errors with a clear message and non-zero exit when no profile is configured at all", async () => {
    config = await makeEmptyConfigDir();

    const result = await runCli(["claim", "evt_1"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("No profile is configured");
    expect(result.stdout).toBe("");
  });

  // A profile name is a path segment under profiles/, so a traversal used to read
  // and write outside the config directory entirely (cli.md §1.1).
  it("rejects a traversing profile name from --profile and from PULSE_PROFILE", async () => {
    config = await makeEmptyConfigDir();
    const env = { PULSE_CONFIG_DIR: config.configDir };

    const viaOption = await runCli(["--profile", "../../evil", "claim", "evt_1"], { env });
    expect(viaOption.code).not.toBe(0);
    expect(viaOption.stderr).toContain("invalid profile name");
    expect(viaOption.stdout).toBe("");

    const viaEnv = await runCli(["claim", "evt_1"], {
      env: { ...env, PULSE_PROFILE: "../../evil" },
    });
    expect(viaEnv.code).not.toBe(0);
    expect(viaEnv.stderr).toContain("PULSE_PROFILE");
    expect(viaEnv.stdout).toBe("");
  });

  it("errors with a non-zero exit when the config file is missing required fields", async () => {
    // endpoint and credential are required by ConfigSchema; omit both.
    config = await makeConfigDir("broken", { worker_name: "broken" });

    const result = await runCli(["claim", "evt_1"], {
      env: { PULSE_CONFIG_DIR: config.configDir },
    });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("Invalid config file format");
    expect(result.stdout).toBe("");
  });
});

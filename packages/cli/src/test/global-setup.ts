/**
 * vitest global setup: bundles the CLI once per test run.
 * Command tests spawn the bundle as a real subprocess so they observe the
 * actual contract (stdout / stderr / exit codes) instead of in-process calls.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import type { TestProject } from "vitest/node";

const srcDir = dirname(dirname(fileURLToPath(import.meta.url)));

const globalSetup = async (project: TestProject): Promise<() => Promise<void>> => {
  const dir = await mkdtemp(join(tmpdir(), "pulse-cli-test-"));
  const outfile = join(dir, "cli.mjs");
  await build({
    entryPoints: [join(srcDir, "index.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile,
    logLevel: "silent",
    // Bundled CJS dependencies may call require()
    banner: {
      js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
    },
  });
  project.provide("cliPath", outfile);
  return () => rm(dir, { recursive: true, force: true });
};

export default globalSetup;

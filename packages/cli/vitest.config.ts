import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Bundles the CLI once so command tests can spawn it as a subprocess
    globalSetup: ["./src/test/global-setup.ts"],
    // Command tests spawn subprocesses and talk to a local mock server
    testTimeout: 15_000,
    hookTimeout: 15_000,
  },
});

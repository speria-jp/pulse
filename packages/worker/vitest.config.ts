import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          // Set all secrets so the fail-closed guard passes
          ADMIN_TOKEN: "test-admin-token-12345678",
          CONSUMER_CREDENTIAL: "test-consumer-cred",
          ENCRYPTION_KEY: "test-encryption-key-32chars-xxxx",
          DEPLOY_ID: "test-deploy-id",
        },
      },
    }),
  ],
});

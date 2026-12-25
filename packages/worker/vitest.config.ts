import { cloudflareTest } from "@cloudflare/vitest-plugin";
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
          // The binding the default inbox's Durable Object initializes its inbox definitions
          // from (architecture.md §3.1). Every test file starts with empty storage, so its
          // default Durable Object initializes from this on first use.
          ROUTING_CONFIG: JSON.stringify({
            inboxes: {
              default: { subscribe: [{ source: "github", event_types: ["*"] }] },
              "retention-long": { retention_seconds: 172800 },
            },
          }),
        },
      },
    }),
  ],
});

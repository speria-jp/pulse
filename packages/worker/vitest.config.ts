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
          // The routing config InboxDO reads for per-inbox retention (architecture.md §4.6).
          // Routers under test are given their own env objects and do not see this binding.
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

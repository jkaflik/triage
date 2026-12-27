import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          WATCHDOG_AUTH_TOKEN: "test-heartbeat-token-example",
          WATCHDOG_TIMEOUT_SEC: "120",
          WATCHDOG_REPEAT_INTERVAL_SEC: "900",
          WATCHDOG_INSTANCE_ID: "primary",
          APNS_ENVIRONMENT: "production",
        },
      },
    }),
  ],
});

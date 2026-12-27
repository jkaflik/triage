import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          RELAY_PUBLIC_MODE: "false",
          APNS_DEFAULT_ENVIRONMENT: "production",
          RATE_LIMIT_MAX_PER_MIN: "30",
          RATE_LIMIT_IP_MAX_PER_MIN: "120",
          ALLOW_CRITICAL_ALERTS: "false",
        },
      },
    }),
  ],
});

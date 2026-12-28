import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "TRIAGE_");
  const target = env.TRIAGE_API_URL || "http://localhost:8080";
  const proxy = Object.fromEntries(
    ["/api", "/events", "/mcp", "/oauth", "/.well-known", "/healthz", "/metrics", "/sources"].map((path) => [
      path,
      { target, changeOrigin: true },
    ]),
  );
  return {
    plugins: [react(), tailwindcss()],
    resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
    server: { proxy },
    preview: { proxy },
    build: {
      rollupOptions: {
        output: {
          manualChunks: (id) => {
            if (!id.includes("node_modules")) return undefined;
            if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return "react";
            if (/\/node_modules\/(@codemirror|@lezer|style-mod|w3c-keyname|crelt)\//.test(id)) return "codemirror";
            return "vendor";
          },
        },
      },
    },
  };
});

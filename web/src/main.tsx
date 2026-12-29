import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { applyTheme } from "@/lib/hooks";
import { loadLocale, readLocalePreference, resolveLocale } from "@/lib/i18n";
import { prefetchAuthConfig } from "@/lib/session";
import { App } from "./App";
import "./index.css";

applyTheme();
prefetchAuthConfig();

const rootEl = document.getElementById("root");
if (!rootEl) {
  throw new Error("Missing #root element");
}

const initialLocale = resolveLocale(readLocalePreference());
const ready = initialLocale === "en" ? Promise.resolve() : loadLocale(initialLocale).catch(() => {});

void ready.then(() => {
  createRoot(rootEl).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
});

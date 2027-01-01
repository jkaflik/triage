#!/usr/bin/env node
/**
 * Captures high-DPI (2x Retina) screenshots of the Triage Web Console against the shared mock server.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./cdp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const OUT_DIR = path.join(REPO_ROOT, "docs/screenshots");

const BASE_URL = process.env.MOCK_BASE_URL;
if (!BASE_URL) {
  console.error("MOCK_BASE_URL environment variable is required");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForReady(browser, checkExpr, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const ok = await browser.eval(checkExpr);
    if (ok) return;
    await sleep(150);
  }
  throw new Error(`Timed out waiting for readiness condition: ${checkExpr}`);
}

const browser = await launchBrowser({ width: 1440, height: 900, scale: 2 });

try {
  // Refresh mock clock right before capturing so relative countdowns are crisp
  await fetch(`${BASE_URL}/__mock/reset-clock`, { method: "POST" });

  // Seed English locale and signed-in session credentials on the exact mock origin
  await browser.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      try {
        localStorage.setItem("triage.locale", "en");
        localStorage.setItem("triage.baseUrl", "");
        localStorage.setItem("triage.credentials", JSON.stringify({
          kind: "bearer",
          token: "screenshot-demo-token",
          origin: ${JSON.stringify(BASE_URL)},
          remember: true,
          session: "screenshot-session"
        }));
      } catch {}
    `,
  });

  const noErrors = `!document.body.innerText.includes("no longer exists") && !document.body.innerText.includes("undefined") && !document.body.innerText.includes("doesn’t understand")`;

  const shots = [
    {
      name: "web-incidents.png",
      url: `${BASE_URL}/#/incidents`,
      ready: `document.body.innerText.includes("Person at front entrance") && document.body.innerText.includes("Filesystem 93% full") && document.body.innerText.includes("Jan Kowalski") && ${noErrors}`,
    },
    {
      name: "web-incident-promql.png",
      url: `${BASE_URL}/#/incidents/inc_disk_pressure`,
      ready: `document.body.innerText.includes("prod-db-02") && document.body.innerText.includes("Infrastructure") && document.body.innerText.includes("Jan Kowalski") && !!document.querySelector("[data-series-line]") && ${noErrors}`,
    },
    {
      name: "web-incident-frigate.png",
      url: `${BASE_URL}/#/incidents/inc_front_entrance`,
      ready: `document.body.innerText.includes("Person at front entrance") && document.body.innerText.includes("Site security") && Array.from(document.querySelectorAll("img")).some((img) => img.complete && img.naturalWidth > 100) && ${noErrors}`,
      // Down to the strip of snapshots, which a 900px window would cut off.
      scrollTo: `(() => { const el = document.querySelector("[data-camera-media]"); if (el) window.scrollTo(0, Math.max(0, window.scrollY + el.getBoundingClientRect().bottom - window.innerHeight + 24)); return true; })()`,
    },
    {
      name: "web-incident-group.png",
      url: `${BASE_URL}/#/incidents/inc_node_lost`,
      ready: `document.body.innerText.includes("Related incidents") && document.body.innerText.includes("orders-db") && document.body.innerText.includes("Pages separately") && ${noErrors}`,
    },
    {
      name: "web-escalations.png",
      url: `${BASE_URL}/#/paths`,
      ready: `document.body.innerText.includes("Site security") && document.body.innerText.includes("Critical alert") && document.body.innerText.includes("Responders") && !Array.from(document.querySelectorAll("span, div, p")).some((el) => el.children.length === 0 && /^\\d+\\s+problems?$/i.test((el.textContent || "").trim())) && ${noErrors}`,
    },
    {
      name: "web-sources-clickhouse.png",
      url: `${BASE_URL}/#/sources/clickhouse/default`,
      ready: `document.body.innerText.includes("ClickHouse") && document.body.innerText.includes("HTTP 5xx error spike") && document.body.innerText.includes("Event ingestion lag") && ${noErrors}`,
    },
    {
      name: "web-monitor-editor.png",
      url: `${BASE_URL}/#/sources/clickhouse/default/monitors/http_5xx_spike`,
      ready: `document.body.innerText.includes("HTTP 5xx error spike") && document.body.innerText.includes("Live preview") && document.body.innerText.includes("Would fire") && document.body.innerText.includes("checkout-api") && ${noErrors}`,
    },
    {
      name: "web-incident-clickhouse.png",
      url: `${BASE_URL}/#/incidents/inc_clickhouse_errors`,
      ready: `document.body.innerText.includes("HTTP 5xx error spike") && document.body.innerText.includes("checkout-api") && document.body.innerText.includes("812.4") && ${noErrors}`,
    },
    {
      name: "web-ai-profiles.png",
      url: `${BASE_URL}/#/settings`,
      ready: `document.body.innerText.includes("Primary OpenCode") && document.body.innerText.includes("Read-Only Watchdog") && document.body.innerText.includes("https://opencode.example.com") && ${noErrors}`,
    },
    {
      name: "web-profile.png",
      url: `${BASE_URL}/#/profile`,
      ready: `document.body.innerText.includes("Jan Kowalski") && document.body.innerText.includes("Appearance") && document.body.innerText.includes("Language") && ${noErrors}`,
    },
    {
      name: "web-incident-ai-brief.png",
      url: `${BASE_URL}/#/incidents/inc_api_latency`,
      ready: `document.body.innerText.includes("Checkout API p99 latency") && document.body.innerText.includes("Connection pool saturation") && !!document.querySelector("[data-series-line]") && ${noErrors}`,
    },
    {
      name: "web-incident-ai-copilot.png",
      url: `${BASE_URL}/#/incidents/inc_api_latency`,
      ready: `document.body.innerText.includes("Inspect checkout-api pod logs") && document.body.innerText.includes("kubectl logs -n payments") && ${noErrors}`,
      scrollTo: `(() => { const el = document.querySelector("[data-ai-copilot]") || Array.from(document.querySelectorAll("section")).find((e) => /AI Copilot/i.test(e.textContent || "")); if (el) { const rect = el.getBoundingClientRect(); window.scrollTo(0, Math.max(0, window.scrollY + rect.top - 24)); } return true; })()`,
    },
    {
      name: "web-path-ai.png",
      url: `${BASE_URL}/#/paths/infrastructure`,
      ready: `document.body.innerText.includes("Infrastructure") && document.body.innerText.includes("Primary OpenCode") && Array.from(document.querySelectorAll("input, textarea")).some((i) => (i.value || "").includes("sre-triage")) && ${noErrors}`,
      scrollTo: `(() => { const h = Array.from(document.querySelectorAll("h2")).find((el) => /AI Triage/i.test(el.textContent || "")); const panel = h?.closest("section, div"); if (panel) { const rect = panel.getBoundingClientRect(); window.scrollTo(0, Math.max(0, window.scrollY + rect.top - 10)); } else { window.scrollTo(0, document.documentElement.scrollHeight); } return true; })()`,
    },
  ];

  const filter = process.env.SHOTS ? new Set(process.env.SHOTS.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const activeShots = filter ? shots.filter((s) => filter.has(s.name)) : shots;

  for (const shot of activeShots) {
    await browser.navigate(shot.url);
    await waitForReady(browser, shot.ready);
    await browser.eval("document.fonts.ready.then(() => true)");
    if (shot.scrollTo) {
      await browser.eval(shot.scrollTo);
    }
    await sleep(350);
    const outFile = path.join(OUT_DIR, shot.name);
    await browser.screenshot(outFile);
    console.log(`Captured ${path.relative(REPO_ROOT, outFile)}`);
  }
} finally {
  await browser.close();
}

#!/usr/bin/env node
/**
 * Composes the README hero visual (`docs/screenshots/hero.png`) pairing the Web Console
 * (Alertmanager PromQL view) with the native iOS app (Frigate security incident view).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { launchBrowser } from "./cdp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const SHOTS_DIR = path.join(REPO_ROOT, "docs/screenshots");

const webPath = path.join(SHOTS_DIR, "web-incident-promql.png");
const iosPath = path.join(SHOTS_DIR, "ios-incident-frigate.png");
const outPath = path.join(SHOTS_DIR, "hero.png");

if (!fs.existsSync(webPath) || !fs.existsSync(iosPath)) {
  console.error("Missing required screenshots for hero composite:", { web: fs.existsSync(webPath), ios: fs.existsSync(iosPath) });
  process.exit(1);
}

const webDataUrl = `data:image/png;base64,${fs.readFileSync(webPath).toString("base64")}`;
const iosDataUrl = `data:image/png;base64,${fs.readFileSync(iosPath).toString("base64")}`;

const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1600px;
    height: 920px;
    overflow: hidden;
    background:
      radial-gradient(960px 580px at 14% 12%, rgba(122, 27, 44, 0.11), transparent 68%),
      radial-gradient(740px 540px at 88% 82%, rgba(92, 20, 32, 0.09), transparent 65%),
      linear-gradient(155deg, #f6f3f2 0%, #ede8e6 100%);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  .stage {
    position: relative;
    width: 1600px;
    height: 920px;
    padding: 46px 56px;
  }
  .browser {
    position: absolute;
    left: 52px;
    top: 48px;
    width: 1250px;
    border-radius: 16px;
    overflow: hidden;
    background: #ffffff;
    border: 1px solid rgba(28, 22, 24, 0.11);
    box-shadow:
      0 32px 72px -18px rgba(24, 15, 18, 0.22),
      0 8px 20px -6px rgba(24, 15, 18, 0.08);
  }
  .chrome {
    height: 36px;
    background: #f8f6f6;
    border-bottom: 1px solid rgba(28, 22, 24, 0.08);
    display: flex;
    align-items: center;
    padding: 0 14px;
    gap: 8px;
  }
  .dot {
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background: #dcd6d7;
  }
  .dot:nth-child(1) { background: #e89b9b; }
  .dot:nth-child(2) { background: #ebd19a; }
  .dot:nth-child(3) { background: #a8d4ad; }
  .addr {
    margin-left: 16px;
    height: 22px;
    padding: 0 14px;
    border-radius: 6px;
    background: #ffffff;
    border: 1px solid rgba(28, 22, 24, 0.07);
    color: #6b5f62;
    font-size: 11px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    display: flex;
    align-items: center;
  }
  .browser img {
    display: block;
    width: 100%;
    height: auto;
  }
  .phone {
    position: absolute;
    right: 54px;
    top: 108px;
    width: 344px;
    padding: 12px;
    border-radius: 50px;
    background: linear-gradient(160deg, #2a2426 0%, #161214 100%);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow:
      0 38px 80px -16px rgba(18, 10, 12, 0.45),
      0 14px 28px -8px rgba(18, 10, 12, 0.26),
      inset 0 0 0 1px rgba(255, 255, 255, 0.08);
  }
  .phone-screen {
    border-radius: 38px;
    overflow: hidden;
    background: #ffffff;
  }
  .phone-screen img {
    display: block;
    width: 100%;
    height: auto;
  }
</style>
</head>
<body>
  <div class="stage">
    <div class="browser">
      <div class="chrome">
        <span class="dot"></span><span class="dot"></span><span class="dot"></span>
        <span class="addr">triage.example.com/#/incidents/inc_disk_pressure</span>
      </div>
      <img src="${webDataUrl}" alt="Triage Web Console" />
    </div>
    <div class="phone">
      <div class="phone-screen">
        <img src="${iosDataUrl}" alt="Triage iOS App" />
      </div>
    </div>
  </div>
</body>
</html>`;

const browser = await launchBrowser({ width: 1600, height: 920, scale: 1 });
try {
  await browser.send("Page.setDocumentContent", {
    frameId: (await browser.send("Page.getFrameTree")).frameTree.frame.id,
    html,
  });
  await browser.eval(`Promise.all(Array.from(document.images).map(i => i.complete ? true : new Promise(r => { i.onload = r; i.onerror = r; })))`);
  await new Promise((r) => setTimeout(r, 150));
  await browser.screenshot(outPath);
  console.log(`Captured ${path.relative(REPO_ROOT, outPath)}`);
} finally {
  await browser.close();
}

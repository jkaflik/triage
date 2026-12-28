/**
 * Minimal zero-dependency Chrome DevTools Protocol (CDP) client for Node >= 22.
 * Uses Node's built-in `WebSocket` and auto-discovers Chromium / Google Chrome.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function findChromeBinary() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }

  const candidates = [];
  const pwCache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  if (fs.existsSync(pwCache)) {
    const dirs = fs.readdirSync(pwCache).filter((d) => d.startsWith("chromium-")).sort().reverse();
    for (const d of dirs) {
      candidates.push(
        path.join(pwCache, d, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        path.join(pwCache, d, "chrome-mac/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        path.join(pwCache, d, "chrome-linux/chrome"),
      );
    }
  }

  candidates.push(
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
  );

  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error("No Chromium/Chrome binary found. Install Chrome or set CHROME_PATH.");
}

export async function launchBrowser({ width = 1440, height = 900, scale = 2 } = {}) {
  const chrome = findChromeBinary();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "triage-cdp-"));

  const proc = spawn(
    chrome,
    [
      "--headless=new",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--hide-scrollbars",
      "--force-color-profile=srgb",
      "--lang=en-US",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      `--window-size=${width},${height}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = "";
    const timeout = setTimeout(() => reject(new Error(`Timed out starting Chrome:\n${stderr}`)), 20_000);
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    proc.on("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Chrome exited early (${code}):\n${stderr}`));
    });
  });

  // Discover the page target WebSocket URL
  const parsed = new URL(wsUrl);
  const targetsResp = await fetch(`http://127.0.0.1:${parsed.port}/json/list`);
  const targets = await targetsResp.json();
  const pageTarget = targets.find((t) => t.type === "page") || targets[0];
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error("Could not locate Chrome page target WebSocket URL");
  }

  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });

  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (evt) => {
    const msg = JSON.parse(String(evt.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
    }
  });

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", {
    width,
    height,
    deviceScaleFactor: scale,
    mobile: false,
  });

  return {
    send,
    async eval(expression) {
      const res = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error(`Page eval error: ${JSON.stringify(res.exceptionDetails)}`);
      }
      return res.result?.value;
    },
    async navigate(url) {
      await send("Page.navigate", { url });
    },
    async screenshot(outPath, { clip } = {}) {
      const params = { format: "png", fromSurface: true };
      if (clip) params.clip = { ...clip, scale: 1 };
      const { data } = await send("Page.captureScreenshot", params);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, Buffer.from(data, "base64"));
    },
    async close() {
      try { ws.close(); } catch {}
      try { proc.kill("SIGTERM"); } catch {}
      await new Promise((r) => setTimeout(r, 150));
      try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
    },
  };
}

/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
  SELF,
  createExecutionContext,
  env,
  evictDurableObject,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  MAX_TOTAL_APNS_RECIPIENTS,
  base64UrlEncode,
  buildOutageApnsPayload,
  canonicalizeDeviceTokens,
  mergeDeviceTokens,
  resolveApnsBaseUrl,
  sendApnsNotifications,
  sendWebhookNotification,
  signApnsJwt,
  validateWebhookUrl,
} from "../src/apns";
import worker, { WatchdogMonitor } from "../src/index";

const TEST_AUTH_TOKEN = "test-heartbeat-token-example";
const TEST_STATUS_TOKEN = "test-status-token-example";
const TEST_KEY_ID = "TESTKEY123";
const TEST_TEAM_ID = "TESTTEAM12";
const TEST_BUNDLE_ID = "com.example.triage";

const TOKEN_A = "a".repeat(64);
const TOKEN_B = "b".repeat(64);
const TOKEN_C = "c".repeat(64);
const TOKEN_STATIC = "d".repeat(64);

interface TestKeyMaterial {
  privateKeyPem: string;
  publicKey: CryptoKey;
}

let testKeyMaterial: TestKeyMaterial;

function toPem(derBytes: Uint8Array, label: string): string {
  let binary = "";
  for (let i = 0; i < derBytes.length; i += 1) {
    binary += String.fromCharCode(derBytes[i]);
  }
  const b64 = btoa(binary);
  const lines = b64.match(/.{1,64}/g) ?? [b64];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----`;
}

function base64UrlDecode(segment: string): Uint8Array {
  const padded =
    segment.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (segment.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function verifyEs256Jwt(
  jwt: string,
  publicKey: CryptoKey,
): Promise<{
  header: { alg: string; kid: string };
  payload: { iss: string; iat: number };
  valid: boolean;
}> {
  const parts = jwt.split(".");
  expect(parts).toHaveLength(3);
  const [headerB64, payloadB64, sigB64] = parts;

  const decoder = new TextDecoder();
  const header = JSON.parse(decoder.decode(base64UrlDecode(headerB64))) as {
    alg: string;
    kid: string;
  };
  const payload = JSON.parse(decoder.decode(base64UrlDecode(payloadB64))) as {
    iss: string;
    iat: number;
  };
  const signature = base64UrlDecode(sigB64);
  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);

  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    publicKey,
    signature,
    signingInput,
  );

  return { header, payload, valid };
}

async function callWorker(request: Request, envOverrides?: Partial<Env>): Promise<Response> {
  const ctx = createExecutionContext();
  const mergedEnv: Env = {
    ...env,
    ...envOverrides,
  };
  const response = await worker.fetch(request, mergedEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function makeHeartbeatRequest(
  body: unknown,
  token: string | null = TEST_AUTH_TOKEN,
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (token !== null) {
    headers.authorization = `Bearer ${token}`;
  }
  return new Request("https://watchdog.example.com/v1/heartbeat", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeAll(async () => {
  const keyPair = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;

  const pkcs8 = (await crypto.subtle.exportKey("pkcs8", keyPair.privateKey)) as ArrayBuffer;
  testKeyMaterial = {
    privateKeyPem: toPem(new Uint8Array(pkcs8), "PRIVATE KEY"),
    publicKey: keyPair.publicKey,
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  await reset();
});

describe("GET /healthz & routing", () => {
  it("returns 200 ok with Cache-Control: no-store", async () => {
    const res = await SELF.fetch("https://watchdog.example.com/healthz");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      status: "ok",
      service: "triage-watchdog-worker",
    });
  });

  it("returns 405 on wrong method and 404 on unknown path", async () => {
    const methodRes = await SELF.fetch("https://watchdog.example.com/healthz", {
      method: "POST",
    });
    expect(methodRes.status).toBe(405);
    expect(methodRes.headers.get("allow")).toBe("GET");

    const notFoundRes = await SELF.fetch("https://watchdog.example.com/unknown");
    expect(notFoundRes.status).toBe(404);
  });
});

describe("POST /v1/heartbeat authentication & validation", () => {
  it("fails closed with 401 when WATCHDOG_AUTH_TOKEN is unset or mismatched", async () => {
    const nowUnix = Math.floor(Date.now() / 1000);
    const payload = { instance_id: "primary", sent_at_unix: nowUnix, active_incidents: 0 };

    const unsetRes = await callWorker(makeHeartbeatRequest(payload, TEST_AUTH_TOKEN), {
      WATCHDOG_AUTH_TOKEN: "",
    });
    expect(unsetRes.status).toBe(401);

    const missingHeaderRes = await callWorker(makeHeartbeatRequest(payload, null));
    expect(missingHeaderRes.status).toBe(401);

    const wrongTokenRes = await callWorker(makeHeartbeatRequest(payload, "wrong-token-value"));
    expect(wrongTokenRes.status).toBe(401);
  });

  it("fails closed with 503 on both endpoints when WATCHDOG_AUTH_TOKEN and WATCHDOG_STATUS_TOKEN are identical (including whitespace padding)", async () => {
    const nowUnix = Math.floor(Date.now() / 1000);
    const payload = { instance_id: "primary", sent_at_unix: nowUnix, active_incidents: 0 };

    const exactHeartbeat = await callWorker(makeHeartbeatRequest(payload, TEST_AUTH_TOKEN), {
      WATCHDOG_AUTH_TOKEN: TEST_AUTH_TOKEN,
      WATCHDOG_STATUS_TOKEN: TEST_AUTH_TOKEN,
    });
    expect(exactHeartbeat.status).toBe(503);

    const paddedHeartbeat = await callWorker(makeHeartbeatRequest(payload, TEST_AUTH_TOKEN), {
      WATCHDOG_AUTH_TOKEN: `  ${TEST_AUTH_TOKEN}  `,
      WATCHDOG_STATUS_TOKEN: `${TEST_AUTH_TOKEN}\n`,
    });
    expect(paddedHeartbeat.status).toBe(503);

    const exactStatus = await callWorker(
      new Request("https://watchdog.example.com/v1/status", {
        headers: { authorization: `Bearer ${TEST_AUTH_TOKEN}` },
      }),
      {
        WATCHDOG_AUTH_TOKEN: TEST_AUTH_TOKEN,
        WATCHDOG_STATUS_TOKEN: TEST_AUTH_TOKEN,
      },
    );
    expect(exactStatus.status).toBe(503);

    const paddedStatus = await callWorker(
      new Request("https://watchdog.example.com/v1/status", {
        headers: { authorization: `Bearer ${TEST_AUTH_TOKEN}` },
      }),
      {
        WATCHDOG_AUTH_TOKEN: TEST_AUTH_TOKEN,
        WATCHDOG_STATUS_TOKEN: `  ${TEST_AUTH_TOKEN}  `,
      },
    );
    expect(paddedStatus.status).toBe(503);
  });

  it("enforces 64 KiB body size cap with 413 for both fixed and streamed bodies", async () => {
    const oversized = JSON.stringify({
      instance_id: "primary",
      sent_at_unix: Math.floor(Date.now() / 1000),
      padding: "x".repeat(65 * 1024),
    });

    const res = await callWorker(makeHeartbeatRequest(oversized));
    expect(res.status).toBe(413);

    const chunk = new TextEncoder().encode("x".repeat(20 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const streamedReq = new Request("https://watchdog.example.com/v1/heartbeat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TEST_AUTH_TOKEN}`,
      },
      body: stream,
    });
    const streamedRes = await callWorker(streamedReq);
    expect(streamedRes.status).toBe(413);
  });

  it("respects max(timeout, 300s) staleness window and allows multi-instance routing when WATCHDOG_INSTANCE_ID is unset", async () => {
    const nowUnix = Math.floor(Date.now() / 1000);

    const withinCustomTimeout = await callWorker(
      makeHeartbeatRequest({
        instance_id: "cluster-b",
        sent_at_unix: nowUnix - 450,
      }),
      {
        WATCHDOG_INSTANCE_ID: "" as unknown as "primary",
        WATCHDOG_TIMEOUT_SEC: "600" as unknown as "120",
      },
    );
    expect(withinCustomTimeout.status).toBe(200);

    const beyondCustomTimeout = await callWorker(
      makeHeartbeatRequest({
        instance_id: "cluster-b",
        sent_at_unix: nowUnix - 650,
      }),
      {
        WATCHDOG_INSTANCE_ID: "" as unknown as "primary",
        WATCHDOG_TIMEOUT_SEC: "600" as unknown as "120",
      },
    );
    expect(beyondCustomTimeout.status).toBe(400);
  });

  it("validates instance_id, sent_at_unix skew, active_incidents, and JSON shape", async () => {
    const nowUnix = Math.floor(Date.now() / 1000);

    const badJson = await callWorker(makeHeartbeatRequest("{not-json"));
    expect(badJson.status).toBe(400);

    const emptyInstance = await callWorker(
      makeHeartbeatRequest({ instance_id: "   ", sent_at_unix: nowUnix }),
    );
    expect(emptyInstance.status).toBe(400);

    const mismatchInstance = await callWorker(
      makeHeartbeatRequest({ instance_id: "other-cluster", sent_at_unix: nowUnix }),
    );
    expect(mismatchInstance.status).toBe(400);

    const futureSkew = await callWorker(
      makeHeartbeatRequest({ instance_id: "primary", sent_at_unix: nowUnix + 120 }),
    );
    expect(futureSkew.status).toBe(400);

    const staleSkew = await callWorker(
      makeHeartbeatRequest({ instance_id: "primary", sent_at_unix: nowUnix - 400 }),
    );
    expect(staleSkew.status).toBe(400);

    const negativeIncidents = await callWorker(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
        active_incidents: -1,
      }),
    );
    expect(negativeIncidents.status).toBe(400);

    const badTokensField = await callWorker(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
        apns_device_tokens: "not-an-array",
      }),
    );
    expect(badTokensField.status).toBe(400);
  });

  it("accepts valid heartbeat, updates SQLite state, and schedules DO alarm", async () => {
    const nowUnix = Math.floor(Date.now() / 1000);
    const res = await SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
        active_incidents: 2,
        apns_device_tokens: [`  ${TOKEN_A.toUpperCase()}  `, TOKEN_B],
      }),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as {
      status: string;
      instance_id: string;
      monitor_state: string;
      last_heartbeat_unix: number;
    };
    expect(body.status).toBe("accepted");
    expect(body.instance_id).toBe("primary");
    expect(body.monitor_state).toBe("HEALTHY");
    expect(body.last_heartbeat_unix).toBeGreaterThanOrEqual(nowUnix - 1);

    const stub = env.WATCHDOG_MONITOR.getByName("primary");
    await runInDurableObject(stub, async (_instance, state) => {
      const alarm = await state.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeGreaterThan(Date.now() + 100_000);

      const row = state.storage.sql
        .exec<{
          state: string;
          active_incidents: number;
          synced_device_tokens_json: string;
          token_sync_gen: number;
        }>(
          "SELECT state, active_incidents, synced_device_tokens_json, token_sync_gen FROM monitor_state WHERE id = 1",
        )
        .one();
      expect(row.state).toBe("HEALTHY");
      expect(row.active_incidents).toBe(2);
      expect(JSON.parse(row.synced_device_tokens_json)).toEqual([TOKEN_A, TOKEN_B]);
      expect(row.token_sync_gen).toBe(1);
    });
  });

  it("canonicalizes, filters invalid/odd-length tokens, caps at 16, and preserves synced tokens on empty or malformed lists", async () => {
    const nowUnix = Math.floor(Date.now() / 1000);
    const twentyValidTokens = Array.from({ length: 20 }, (_, i) =>
      `${i.toString(16).padStart(2, "0")}${"e".repeat(62)}`.toUpperCase(),
    );

    const res1 = await SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
        apns_device_tokens: [
          "too-short",
          "not-hex-zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz",
          "a".repeat(63), // odd length -> rejected
          twentyValidTokens[0],
          ...twentyValidTokens,
        ],
      }),
    );
    expect(res1.status).toBe(200);

    const stub = env.WATCHDOG_MONITOR.getByName("primary");
    const expectedSixteen = twentyValidTokens.slice(0, 16).map((t) => t.toLowerCase());

    await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ synced_device_tokens_json: string }>(
          "SELECT synced_device_tokens_json FROM monitor_state WHERE id = 1",
        )
        .one();
      expect(JSON.parse(row.synced_device_tokens_json)).toEqual(expectedSixteen);
    });

    // Empty list must preserve previously synced tokens (safety guardrail)
    const res2 = await SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
        apns_device_tokens: [],
      }),
    );
    expect(res2.status).toBe(200);

    // Omitted list must also preserve previously synced tokens
    const res3 = await SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
      }),
    );
    expect(res3.status).toBe(200);

    // Submitting only malformed odd-length hex tokens must also preserve previously synced valid tokens
    const res4 = await SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
        apns_device_tokens: ["a".repeat(63), "b".repeat(33), "f".repeat(255)],
      }),
    );
    expect(res4.status).toBe(200);

    await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ synced_device_tokens_json: string }>(
          "SELECT synced_device_tokens_json FROM monitor_state WHERE id = 1",
        )
        .one();
      expect(JSON.parse(row.synced_device_tokens_json)).toEqual(expectedSixteen);
    });
  });
});

describe("GET /v1/status public, protected, and instance-bound modes", () => {
  it("returns waiting state before first heartbeat and healthy state after", async () => {
    const waitingRes = await SELF.fetch("https://watchdog.example.com/v1/status");
    expect(waitingRes.status).toBe(200);
    expect(waitingRes.headers.get("cache-control")).toBe("no-store");
    expect(waitingRes.headers.get("content-type")).toContain("application/json");
    expect(await waitingRes.json()).toEqual({
      status: "waiting",
      monitor_state: "PENDING_FIRST_HEARTBEAT",
      instance_id: "primary",
      last_heartbeat_unix: 0,
      seconds_since_heartbeat: null,
      timeout_sec: 120,
    });

    const nowUnix = Math.floor(Date.now() / 1000);
    const hbRes = await SELF.fetch(
      makeHeartbeatRequest({ instance_id: "primary", sent_at_unix: nowUnix }),
    );
    expect(hbRes.status).toBe(200);

    const healthyRes = await SELF.fetch("https://watchdog.example.com/v1/status");
    expect(healthyRes.status).toBe(200);
    const healthyBody = (await healthyRes.json()) as {
      status: string;
      monitor_state: string;
      instance_id: string;
      last_heartbeat_unix: number;
      seconds_since_heartbeat: number | null;
      timeout_sec: number;
    };
    expect(healthyBody.status).toBe("healthy");
    expect(healthyBody.monitor_state).toBe("HEALTHY");
    expect(healthyBody.instance_id).toBe("primary");
    expect(healthyBody.last_heartbeat_unix).toBeGreaterThan(0);
    expect(healthyBody.seconds_since_heartbeat).toBeTypeOf("number");
    expect(healthyBody.timeout_sec).toBe(120);
  });

  it("enforces WATCHDOG_STATUS_TOKEN, fails closed on blank configured token, and rejects mismatched ?instance_id", async () => {
    const noAuth = await callWorker(new Request("https://watchdog.example.com/v1/status"), {
      WATCHDOG_STATUS_TOKEN: TEST_STATUS_TOKEN,
    });
    expect(noAuth.status).toBe(401);

    // Heartbeat token must NOT grant access to /v1/status when WATCHDOG_STATUS_TOKEN differs
    const heartbeatTokenOnStatus = await callWorker(
      new Request("https://watchdog.example.com/v1/status", {
        headers: { authorization: `Bearer ${TEST_AUTH_TOKEN}` },
      }),
      { WATCHDOG_STATUS_TOKEN: TEST_STATUS_TOKEN },
    );
    expect(heartbeatTokenOnStatus.status).toBe(401);

    // Blank configured WATCHDOG_STATUS_TOKEN fails closed (503), while undefined permits public read
    const blankStatusToken = await callWorker(
      new Request("https://watchdog.example.com/v1/status"),
      { WATCHDOG_STATUS_TOKEN: "" },
    );
    expect(blankStatusToken.status).toBe(503);

    const whitespaceStatusToken = await callWorker(
      new Request("https://watchdog.example.com/v1/status"),
      { WATCHDOG_STATUS_TOKEN: "   \t  " },
    );
    expect(whitespaceStatusToken.status).toBe(503);

    const publicStatus = await callWorker(
      new Request("https://watchdog.example.com/v1/status?instance_id=primary"),
      { WATCHDOG_STATUS_TOKEN: undefined },
    );
    expect(publicStatus.status).toBe(200);
    expect(((await publicStatus.json()) as { instance_id: string }).instance_id).toBe("primary");

    // Mismatched ?instance_id is rejected with 400 to prevent arbitrary DO creation
    const mismatchedStatus = await callWorker(
      new Request("https://watchdog.example.com/v1/status?instance_id=attacker-random-do"),
      { WATCHDOG_STATUS_TOKEN: undefined },
    );
    expect(mismatchedStatus.status).toBe(400);

    const validProtected = await callWorker(
      new Request("https://watchdog.example.com/v1/status", {
        headers: { authorization: `Bearer ${TEST_STATUS_TOKEN}` },
      }),
      { WATCHDOG_STATUS_TOKEN: TEST_STATUS_TOKEN },
    );
    expect(validProtected.status).toBe(200);
  });
});

describe("Durable Object alarm(), Web Crypto APNs, 410 pruning, idempotent repeats, serialization, and recovery", () => {
  it("reschedules spurious early alarms without alerting", async () => {
    const nowUnix = Math.floor(Date.now() / 1000);
    const hbRes = await SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
        apns_device_tokens: [TOKEN_A],
      }),
    );
    expect(hbRes.status).toBe(200);

    const stub = env.WATCHDOG_MONITOR.getByName("primary");
    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const statusRes = await SELF.fetch("https://watchdog.example.com/v1/status");
    const statusBody = (await statusRes.json()) as { status: string; monitor_state: string };
    expect(statusBody.status).toBe("healthy");
    expect(statusBody.monitor_state).toBe("HEALTHY");

    await runInDurableObject(stub, async (_instance, state) => {
      const nextAlarm = await state.storage.getAlarm();
      expect(nextAlarm).not.toBeNull();
      expect(nextAlarm!).toBeGreaterThan(Date.now() + 100_000);
    });
  });

  it("dispatches signed ES256 Critical Alert APNs, prunes 410/400 BadDeviceToken, suppresses duplicate early repeat alarms, resends after repeat interval, and sends recovery on next heartbeat", async () => {
    const nowUnix = Math.floor(Date.now() / 1000);
    const hbRes = await SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
        apns_device_tokens: [TOKEN_A, TOKEN_B, TOKEN_C],
      }),
    );
    expect(hbRes.status).toBe(200);

    const stub = env.WATCHDOG_MONITOR.getByName("primary");

    await runInDurableObject(stub, async (instance: WatchdogMonitor, state) => {
      const doEnv = (instance as unknown as { env: Env }).env;
      Object.assign(doEnv, {
        APNS_KEY_PEM: testKeyMaterial.privateKeyPem,
        APNS_KEY_ID: TEST_KEY_ID,
        APNS_TEAM_ID: TEST_TEAM_ID,
        APNS_BUNDLE_ID: TEST_BUNDLE_ID,
        APNS_DEVICE_TOKENS: `${TOKEN_STATIC}, ${TOKEN_A}`,
        WEBHOOK_URL: "https://webhook.example.com/hooks/triage",
      });

      state.storage.sql.exec(
        "UPDATE monitor_state SET last_heartbeat_at_ms = ? WHERE id = 1",
        Date.now() - 180_000,
      );
    });

    const capturedApns: Array<{
      url: string;
      redirect: RequestInit["redirect"];
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];
    const capturedWebhooks: Array<{
      redirect: RequestInit["redirect"];
      body: Record<string, unknown>;
    }> = [];
    const warnLogs: string[] = [];

    const origWarn = console.warn;
    vi.spyOn(console, "warn").mockImplementation((...args) => {
      warnLogs.push(args.map(String).join(" "));
      origWarn(...args);
    });

    let apnsResponses: Record<string, { status: number; body: string }> = {
      [TOKEN_A]: { status: 200, body: "" },
      [TOKEN_B]: { status: 410, body: JSON.stringify({ reason: "Unregistered" }) },
      [TOKEN_C]: { status: 400, body: JSON.stringify({ reason: "BadDeviceToken" }) },
      [TOKEN_STATIC]: { status: 200, body: "" },
    };

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const rawHeaders = new Headers(init?.headers);
      const headers: Record<string, string> = {};
      rawHeaders.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const parsedBody =
        typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : {};

      if (url.startsWith("https://api.push.apple.com/3/device/")) {
        capturedApns.push({ url, redirect: init?.redirect, headers, body: parsedBody });
        const token = url.slice("https://api.push.apple.com/3/device/".length);
        const reply = apnsResponses[token] ?? { status: 200, body: "" };
        return new Response(reply.body, {
          status: reply.status,
          headers: { "content-type": "application/json" },
        });
      }

      if (url === "https://webhook.example.com/hooks/triage") {
        capturedWebhooks.push({ redirect: init?.redirect, body: parsedBody });
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }

      throw new Error(`Unexpected outbound fetch in test: ${url}`);
    });

    const ranOutage = await runDurableObjectAlarm(stub);
    expect(ranOutage).toBe(true);

    // 1. Verify APNs requests (4 unique tokens: A, B, C + static D; duplicate A deduplicated)
    expect(capturedApns).toHaveLength(4);
    const firstJwt = capturedApns[0].headers.authorization.replace(/^bearer\s+/i, "");

    for (const req of capturedApns) {
      expect(req.redirect).toBe("manual");
      expect(req.headers["apns-topic"]).toBe(TEST_BUNDLE_ID);
      expect(req.headers["apns-push-type"]).toBe("alert");
      expect(req.headers["apns-priority"]).toBe("10");
      expect(req.headers.authorization).toBe(`bearer ${firstJwt}`);

      expect(req.body.source_type).toBe("watchdog");
      expect(req.body.severity).toBe("critical");
      expect(req.body.watchdog_event).toBe("outage");
      expect(req.body.instance_id).toBe("primary");
      const aps = req.body.aps as {
        alert: { title: string; body: string };
        "interruption-level": string;
        sound: { critical: number; name: string; volume: number };
      };
      expect(aps.alert.title).toBe("Triage API Unreachable");
      expect(aps.alert.body).toMatch(
        /^No heartbeat from primary for 18\ds\. Primary infrastructure may be down\.$/,
      );
      expect(aps["interruption-level"]).toBe("critical");
      expect(aps.sound).toEqual({ critical: 1, name: "default", volume: 1.0 });
    }

    // L2: Verify no device token prefixes were logged in failure warnings
    for (const line of warnLogs) {
      expect(line).not.toContain("token_prefix");
      expect(line).not.toContain(TOKEN_B.slice(0, 8));
      expect(line).not.toContain(TOKEN_C.slice(0, 8));
    }

    // 2. Cryptographically verify ES256 JWT signature with runtime-generated public key!
    const verified = await verifyEs256Jwt(firstJwt, testKeyMaterial.publicKey);
    expect(verified.valid).toBe(true);
    expect(verified.header).toEqual({ alg: "ES256", kid: TEST_KEY_ID });
    expect(verified.payload.iss).toBe(TEST_TEAM_ID);
    expect(verified.payload.iat).toBeGreaterThan(nowUnix - 10);

    // 3. Verify webhook outage payload & redirect: manual
    expect(capturedWebhooks).toHaveLength(1);
    expect(capturedWebhooks[0].redirect).toBe("manual");
    expect(capturedWebhooks[0].body.event).toBe("heartbeat_lost");
    expect(capturedWebhooks[0].body.watchdog_event).toBe("outage");
    expect(capturedWebhooks[0].body.instance_id).toBe("primary");

    // 4. Verify status endpoint reports ALERTING, invalid synced tokens pruned, and repeat alarm scheduled
    const alertingStatusRes = await SELF.fetch("https://watchdog.example.com/v1/status");
    const alertingStatus = (await alertingStatusRes.json()) as {
      status: string;
      monitor_state: string;
      seconds_since_heartbeat: number;
    };
    expect(alertingStatus.status).toBe("alerting");
    expect(alertingStatus.monitor_state).toBe("ALERTING");
    expect(alertingStatus.seconds_since_heartbeat).toBeGreaterThanOrEqual(180);

    await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{
          state: string;
          alerted_at_ms: number | null;
          last_alert_sent_ms: number | null;
          synced_device_tokens_json: string;
        }>(
          "SELECT state, alerted_at_ms, last_alert_sent_ms, synced_device_tokens_json FROM monitor_state WHERE id = 1",
        )
        .one();
      expect(row.state).toBe("ALERTING");
      expect(row.alerted_at_ms).not.toBeNull();
      expect(row.last_alert_sent_ms).not.toBeNull();
      expect(JSON.parse(row.synced_device_tokens_json)).toEqual([TOKEN_A]);

      const repeatAlarm = await state.storage.getAlarm();
      expect(repeatAlarm).not.toBeNull();
      expect(repeatAlarm!).toBeGreaterThan(Date.now() + 850_000);
    });

    // 5a. M3 Idempotency guard: duplicate/early alarm BEFORE repeatIntervalSec does NOT resend!
    capturedApns.length = 0;
    capturedWebhooks.length = 0;

    const ranDuplicate = await runDurableObjectAlarm(stub);
    expect(ranDuplicate).toBe(true);
    expect(capturedApns).toHaveLength(0);
    expect(capturedWebhooks).toHaveLength(0);

    // 5b. Repeat alarm AFTER repeatIntervalSec elapses DOES resend, reuses cached JWT, and survives APNs 500
    await runInDurableObject(stub, async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE monitor_state SET last_alert_sent_ms = ? WHERE id = 1",
        Date.now() - 905_000,
      );
    });

    apnsResponses = {
      [TOKEN_A]: { status: 500, body: JSON.stringify({ reason: "InternalServerError" }) },
      [TOKEN_STATIC]: { status: 200, body: "" },
    };

    const ranRepeat = await runDurableObjectAlarm(stub);
    expect(ranRepeat).toBe(true);
    expect(capturedApns).toHaveLength(2);
    expect(capturedApns[0].headers.authorization).toBe(`bearer ${firstJwt}`);

    await runInDurableObject(stub, async (_instance, state) => {
      const nextRepeatAlarm = await state.storage.getAlarm();
      expect(nextRepeatAlarm).not.toBeNull();
      expect(nextRepeatAlarm!).toBeGreaterThan(Date.now() + 850_000);
    });

    // 6. Recovery notification on next heartbeat!
    capturedApns.length = 0;
    capturedWebhooks.length = 0;
    apnsResponses = {
      [TOKEN_A]: { status: 200, body: "" },
      [TOKEN_STATIC]: { status: 200, body: "" },
    };

    const recoveryRes = await SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: Math.floor(Date.now() / 1000),
        active_incidents: 0,
      }),
    );
    expect(recoveryRes.status).toBe(200);
    const recoveryBody = (await recoveryRes.json()) as { monitor_state: string };
    expect(recoveryBody.monitor_state).toBe("HEALTHY");

    expect(capturedApns).toHaveLength(2);
    for (const req of capturedApns) {
      expect(req.body.watchdog_event).toBe("recovery");
      expect(req.body.source_type).toBe("watchdog");
      expect(req.body.instance_id).toBe("primary");
      const aps = req.body.aps as {
        alert: { title: string; body: string };
        "interruption-level": string;
        sound: string;
      };
      expect(aps.alert.title).toBe("Triage Recovered");
      expect(aps.alert.body).toBe("Heartbeat restored for primary");
      expect(aps["interruption-level"]).toBe("time-sensitive");
      expect(aps.sound).toBe("default");
    }

    expect(capturedWebhooks).toHaveLength(1);
    expect(capturedWebhooks[0].body.event).toBe("heartbeat_recovered");
    expect(capturedWebhooks[0].body.watchdog_event).toBe("recovery");

    await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ state: string; alerted_at_ms: number | null }>(
          "SELECT state, alerted_at_ms FROM monitor_state WHERE id = 1",
        )
        .one();
      expect(row.state).toBe("HEALTHY");
      expect(row.alerted_at_ms).toBeNull();
    });

    // 7. State survives Durable Object eviction (persisted in SQLite, not in-memory only)
    await evictDurableObject(stub);
    const postEvictionStatus = await SELF.fetch("https://watchdog.example.com/v1/status");
    expect(postEvictionStatus.status).toBe(200);
    const postEvictionBody = (await postEvictionStatus.json()) as {
      status: string;
      monitor_state: string;
      instance_id: string;
    };
    expect(postEvictionBody.status).toBe("healthy");
    expect(postEvictionBody.monitor_state).toBe("HEALTHY");
    expect(postEvictionBody.instance_id).toBe("primary");
  });

  it("serializes concurrent outage/recovery dispatches and skips stale 410 pruning when token_sync_gen advances (M2)", async () => {
    const nowUnix = Math.floor(Date.now() / 1000);
    const hbRes = await SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
        apns_device_tokens: [TOKEN_A, TOKEN_B],
      }),
    );
    expect(hbRes.status).toBe(200);

    const stub = env.WATCHDOG_MONITOR.getByName("primary");
    await runInDurableObject(stub, async (instance: WatchdogMonitor, state) => {
      const doEnv = (instance as unknown as { env: Env }).env;
      Object.assign(doEnv, {
        APNS_KEY_PEM: testKeyMaterial.privateKeyPem,
        APNS_KEY_ID: TEST_KEY_ID,
        APNS_TEAM_ID: TEST_TEAM_ID,
        APNS_BUNDLE_ID: TEST_BUNDLE_ID,
      });
      state.storage.sql.exec(
        "UPDATE monitor_state SET last_heartbeat_at_ms = ? WHERE id = 1",
        Date.now() - 200_000,
      );
    });

    const timeline: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = JSON.parse(String(init?.body)) as { watchdog_event: string };
      const token = url.slice("https://api.push.apple.com/3/device/".length);
      timeline.push(`${body.watchdog_event}:start`);

      if (body.watchdog_event === "outage") {
        // Delay inside the DO's own IoContext so a concurrent recovery heartbeat overlaps mid-flight
        await new Promise((resolve) => setTimeout(resolve, 80));
        timeline.push("outage:end");
        if (token === TOKEN_B) {
          return new Response(JSON.stringify({ reason: "Unregistered" }), { status: 410 });
        }
        return new Response("", { status: 200 });
      }

      timeline.push("recovery:end");
      return new Response("", { status: 200 });
    });

    // Trigger outage alarm (will stay in-flight for 80ms)
    const alarmPromise = runDurableObjectAlarm(stub);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(timeline.some((entry) => entry === "outage:start")).toBe(true);

    // While outage APNs is still in-flight, send a concurrent recovery heartbeat with fresh token sync!
    const recoveryPromise = SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: Math.floor(Date.now() / 1000),
        apns_device_tokens: [TOKEN_A, TOKEN_B],
      }),
    );

    const [ranAlarm, recoveryResponse] = await Promise.all([alarmPromise, recoveryPromise]);
    expect(ranAlarm).toBe(true);
    expect(recoveryResponse.status).toBe(200);

    // Verify strict serialization: every outage:end occurred before any recovery:start
    const lastOutageEnd = timeline.lastIndexOf("outage:end");
    const firstRecoveryStart = timeline.indexOf("recovery:start");
    expect(lastOutageEnd).toBeGreaterThan(-1);
    expect(firstRecoveryStart).toBeGreaterThan(lastOutageEnd);

    // Verify TOKEN_B was NOT pruned because token_sync_gen incremented during concurrent recovery heartbeat
    await runInDurableObject(stub, async (_instance, state) => {
      const row = state.storage.sql
        .exec<{ synced_device_tokens_json: string; token_sync_gen: number }>(
          "SELECT synced_device_tokens_json, token_sync_gen FROM monitor_state WHERE id = 1",
        )
        .one();
      expect(row.token_sync_gen).toBe(2);
      expect(JSON.parse(row.synced_device_tokens_json)).toEqual([TOKEN_A, TOKEN_B]);
    });
  });

  it("keeps repeat alarms scheduled and delivers webhook when APNs fetch throws", async () => {
    const nowUnix = Math.floor(Date.now() / 1000);
    const hbRes = await SELF.fetch(
      makeHeartbeatRequest({
        instance_id: "primary",
        sent_at_unix: nowUnix,
        apns_device_tokens: [TOKEN_A],
      }),
    );
    expect(hbRes.status).toBe(200);

    const stub = env.WATCHDOG_MONITOR.getByName("primary");
    await runInDurableObject(stub, async (instance: WatchdogMonitor, state) => {
      const doEnv = (instance as unknown as { env: Env }).env;
      Object.assign(doEnv, {
        APNS_KEY_PEM: testKeyMaterial.privateKeyPem,
        APNS_KEY_ID: TEST_KEY_ID,
        APNS_TEAM_ID: TEST_TEAM_ID,
        APNS_BUNDLE_ID: TEST_BUNDLE_ID,
        APNS_ENVIRONMENT: "development",
        WEBHOOK_URL: "https://webhook.example.com/hooks/fallback",
      });
      state.storage.sql.exec(
        "UPDATE monitor_state SET last_heartbeat_at_ms = ? WHERE id = 1",
        Date.now() - 200_000,
      );
    });

    let sawSandboxUrl = false;
    let webhookDelivered = false;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://api.sandbox.push.apple.com/3/device/")) {
        sawSandboxUrl = true;
        throw new Error("simulated network outage");
      }
      if (url === "https://webhook.example.com/hooks/fallback") {
        webhookDelivered = true;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      throw new Error(`Unexpected outbound fetch: ${url}`);
    });

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);
    expect(sawSandboxUrl).toBe(true);
    expect(webhookDelivered).toBe(true);

    await runInDurableObject(stub, async (_instance, state) => {
      const nextAlarm = await state.storage.getAlarm();
      expect(nextAlarm).not.toBeNull();
      expect(nextAlarm!).toBeGreaterThan(Date.now() + 850_000);
    });
  });
});

describe("APNs & webhook helper hardening tests (H1, M4, M5, L1)", () => {
  it("locks APNs base URLs strictly to Apple production/sandbox endpoints", () => {
    expect(resolveApnsBaseUrl({ APNS_ENVIRONMENT: "production" })).toBe(
      "https://api.push.apple.com",
    );
    expect(resolveApnsBaseUrl({ APNS_ENVIRONMENT: "development" })).toBe(
      "https://api.sandbox.push.apple.com",
    );
    expect(resolveApnsBaseUrl({ APNS_ENVIRONMENT: "sandbox" })).toBe(
      "https://api.sandbox.push.apple.com",
    );
    expect(resolveApnsBaseUrl({})).toBe("https://api.push.apple.com");
  });

  it("strictly requires clean HTTPS webhook URLs (rejects http, loopback, userinfo, fragments)", () => {
    expect(validateWebhookUrl("https://hooks.example.com/watchdog")).not.toBeNull();
    expect(validateWebhookUrl("http://127.0.0.1:9999/hook")).toBeNull();
    expect(validateWebhookUrl("http://localhost:8080/hook")).toBeNull();
    expect(validateWebhookUrl("http://hooks.example.com/watchdog")).toBeNull();
    expect(validateWebhookUrl("ftp://hooks.example.com/watchdog")).toBeNull();
    expect(validateWebhookUrl("https://user:pass@hooks.example.com/watchdog")).toBeNull();
    expect(validateWebhookUrl("https://user@hooks.example.com/watchdog")).toBeNull();
    expect(validateWebhookUrl("https://hooks.example.com/watchdog#fragment")).toBeNull();
    expect(validateWebhookUrl("https://hooks.example.com/watchdog#")).toBeNull();
  });

  it("sets redirect: manual and treats 302/307/308 redirects as failures for both APNs and webhook", async () => {
    const redirectStatuses = [302, 307, 308] as const;

    for (const status of redirectStatuses) {
      let fetchCalls = 0;
      let seenRedirectMode: RequestInit["redirect"];

      vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
        fetchCalls += 1;
        seenRedirectMode = init?.redirect;
        return new Response(null, {
          status,
          headers: { location: "https://evil.example.com/steal-token" },
        });
      });

      const apnsResult = await sendApnsNotifications({
        baseUrl: "https://api.push.apple.com",
        jwt: "synthetic.jwt.value",
        bundleId: TEST_BUNDLE_ID,
        tokens: [TOKEN_A],
        payload: buildOutageApnsPayload("primary", 120),
      });
      expect(seenRedirectMode).toBe("manual");
      expect(fetchCalls).toBe(1);
      expect(apnsResult).toEqual({ sent: 0, failed: 1, invalidTokens: [] });

      fetchCalls = 0;
      seenRedirectMode = undefined;

      const webhookResult = await sendWebhookNotification({
        url: "https://hooks.example.com/watchdog",
        kind: "outage",
        instanceId: "primary",
        silentForSec: 120,
        nowMs: Date.now(),
      });
      expect(seenRedirectMode).toBe("manual");
      expect(fetchCalls).toBe(1);
      expect(webhookResult).toEqual({ ok: false, status });

      vi.restoreAllMocks();
    }
  });

  it("enforces even-length hex tokens (32..256 chars) and caps fan-out to 32 recipients with <=6 concurrent fetches", async () => {
    expect(
      canonicalizeDeviceTokens([
        "  " + "A".repeat(32),
        "a".repeat(32),
        "a".repeat(33), // odd length rejected
        "b".repeat(63), // odd length rejected
        "short",
        123,
      ]),
    ).toEqual(["a".repeat(32)]);
    expect(base64UrlEncode(new Uint8Array([0xfb, 0xff]))).toBe("-_8");

    const fortyTokens = Array.from({ length: 40 }, (_, i) =>
      `${i.toString(16).padStart(2, "0")}${"f".repeat(62)}`,
    );
    const merged = mergeDeviceTokens(fortyTokens.slice(0, 16), fortyTokens.slice(16));
    expect(merged).toHaveLength(MAX_TOTAL_APNS_RECIPIENTS);

    let inFlight = 0;
    let maxInFlight = 0;
    let totalFetched = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      inFlight += 1;
      totalFetched += 1;
      if (inFlight > maxInFlight) {
        maxInFlight = inFlight;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return new Response("", { status: 200 });
    });

    const result = await sendApnsNotifications({
      baseUrl: "https://api.push.apple.com",
      jwt: "synthetic.jwt.value",
      bundleId: TEST_BUNDLE_ID,
      tokens: fortyTokens,
      payload: buildOutageApnsPayload("primary", 120),
    });

    expect(totalFetched).toBe(32);
    expect(result).toEqual({ sent: 32, failed: 0, invalidTokens: [] });
    expect(maxInFlight).toBeLessThanOrEqual(6);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  it("signs verifiable ES256 JWTs directly via Web Crypto", async () => {
    const jwt = await signApnsJwt({
      keyPem: testKeyMaterial.privateKeyPem,
      keyId: TEST_KEY_ID,
      teamId: TEST_TEAM_ID,
    });
    const verified = await verifyEs256Jwt(jwt, testKeyMaterial.publicKey);
    expect(verified.valid).toBe(true);
    expect(verified.header.alg).toBe("ES256");
    expect(verified.header.kid).toBe(TEST_KEY_ID);
    expect(verified.payload.iss).toBe(TEST_TEAM_ID);
  });
});

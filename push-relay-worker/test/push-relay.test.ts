/// <reference types="@cloudflare/vitest-pool-workers/types" />
import {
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
  APNS_JWT_TTL_MS,
  DEFAULT_APNS_TIMEOUT_MS,
  ValidationError,
  buildPreparedRequest,
  clearCachedApnsJwt,
  decodeSendRequest,
  sendPreparedApnsRequest,
  validateSerializedPayload,
} from "../src/apns";
import { timingSafeEqualStrings, verifyBearerToken } from "../src/auth";
import { sha256Hex } from "../src/ratelimit";
import worker from "../src/index";

const TEST_AUTH_TOKEN = "test-relay-auth-token-example";
const TEST_KEY_ID = "TESTKEY123";
const TEST_TEAM_ID = "TESTTEAM12";
const TEST_BUNDLE_ID = "com.example.triage";

const TOKEN_MEDIA = "a".repeat(64);
const TOKEN_VALID = "b".repeat(64);
const TOKEN_ALERT = "c".repeat(64);
const TOKEN_JWT = "d".repeat(64);
const TOKEN_DEFAULT = "e".repeat(64);
const TOKEN_CRITICAL_ON = "f".repeat(64);
const TOKEN_CRITICAL_OFF = "1".repeat(64);
const TOKEN_LIVE = "2".repeat(64);
const TOKEN_ENV_DEV = "3".repeat(64);
const TOKEN_ENV_DEFAULT_SANDBOX = "4".repeat(64);
const TOKEN_ENV_INVALID = "5".repeat(64);
const TOKEN_AUTH_UNCONFIG = "6".repeat(64);
const TOKEN_AUTH_BLANK = "7".repeat(64);
const TOKEN_AUTH_OK = "8".repeat(64);
const TOKEN_AUTH_PADDED = "9".repeat(64);
const TOKEN_AUTH_FAIL = "abcdef01".repeat(8);
const TOKEN_NO_APNS = "abcdef02".repeat(8);
const TOKEN_SIGNING = "abcdef03".repeat(8);
const TOKEN_REDIRECT = "abcdef04".repeat(8);
const TOKEN_NETWORK = "abcdef05".repeat(8);
const TOKEN_TIMEOUT = "abcdef06".repeat(8);
const TOKEN_RATE_A = "abcdef07".repeat(8);
const TOKEN_RATE_B = "abcdef08".repeat(8);
const TOKEN_RATE_BEARER = "abcdef09".repeat(8);
const TOKEN_BODY_CAP = "abcdef0a".repeat(8);
const TOKEN_META = "abcdef0b".repeat(8);
const TOKEN_LOG = "a1b2c3d4".repeat(8);
const TOKEN_LOG_REDIRECT = "a1b2c3d5".repeat(8);
const TOKEN_LOG_NETWORK = "a1b2c3d6".repeat(8);
const TOKEN_LOG_UNKNOWN_REASON = "a1b2c3d7".repeat(8);
const TOKEN_ALARM = "abcdef0c".repeat(8);
const TOKEN_IP_RATE_1 = "abcdef0d".repeat(8);
const TOKEN_IP_RATE_2 = "abcdef0e".repeat(8);
const TOKEN_IP_RATE_3 = "abcdef0f".repeat(8);

function hexToken(seed: number): string {
  return seed.toString(16).padStart(2, "0") + "f".repeat(62);
}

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

type TestEnvOverrides = Partial<Record<keyof Env, unknown>>;

function apnsCredentialsEnv(): TestEnvOverrides {
  return {
    APNS_KEY_PEM: testKeyMaterial.privateKeyPem,
    APNS_KEY_ID: TEST_KEY_ID,
    APNS_TEAM_ID: TEST_TEAM_ID,
    APNS_BUNDLE_ID: TEST_BUNDLE_ID,
  };
}

function withApnsEnv(overrides: TestEnvOverrides = {}): TestEnvOverrides {
  return {
    ...apnsCredentialsEnv(),
    RELAY_AUTH_TOKEN: TEST_AUTH_TOKEN,
    RELAY_PUBLIC_MODE: "false",
    APNS_DEFAULT_ENVIRONMENT: "production",
    RATE_LIMIT_MAX_PER_MIN: "30",
    RATE_LIMIT_IP_MAX_PER_MIN: "120",
    ALLOW_CRITICAL_ALERTS: "false",
    ...overrides,
  };
}

async function callWorker(
  request: Request,
  overrides: TestEnvOverrides = {},
): Promise<Response> {
  const ctx = createExecutionContext();
  const mergedEnv = { ...env, ...overrides } as unknown as Env;
  const response = await worker.fetch(request, mergedEnv, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

function postSend(
  body: unknown,
  authToken: string | null = TEST_AUTH_TOKEN,
  extraHeaders: Record<string, string> = {},
): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...extraHeaders,
  };
  if (authToken !== null) {
    headers.authorization = `Bearer ${authToken}`;
  }
  return new Request("https://relay.example.com/v1/apns/send", {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function baseAlert(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    device_token: TOKEN_ALERT,
    push_type: "alert",
    title: "Incident alert",
    body: "Something needs attention",
    incident_id: "inc_123",
    severity: "high",
    is_test: true,
    escalation_step: 1,
    source_type: "frigate",
    interruption_level: "time-sensitive",
    environment: "production",
    ...overrides,
  };
}

interface CapturedApnsRequest {
  url: string;
  method: string;
  redirect: RequestInit["redirect"];
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

interface SendResultJson {
  ok: boolean;
  status_code: number;
  apns_id: string;
  reason: string;
  retryable: boolean;
  invalid_token: boolean;
}

function mockApnsFetch(
  responder: (
    captured: CapturedApnsRequest,
    index: number,
  ) => Response | Promise<Response> = () =>
    new Response("", {
      status: 200,
      headers: { "apns-id": "test-apns-id" },
    }),
): CapturedApnsRequest[] {
  const captured: CapturedApnsRequest[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const rawHeaders = new Headers(init?.headers);
    const headers: Record<string, string> = {};
    rawHeaders.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {};
    const request: CapturedApnsRequest = {
      url,
      method: init?.method ?? "GET",
      redirect: init?.redirect,
      headers,
      body,
    };
    const index = captured.length;
    captured.push(request);
    return responder(request, index);
  });
  return captured;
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
  it("reports apns_configured and unconfigured/bearer/public auth modes", async () => {
    const unconfigured = await callWorker(new Request("https://relay.example.com/healthz"), {
      RELAY_AUTH_TOKEN: undefined,
      RELAY_PUBLIC_MODE: "false",
      APNS_KEY_PEM: undefined,
      APNS_KEY_ID: undefined,
      APNS_TEAM_ID: undefined,
      APNS_BUNDLE_ID: undefined,
    });
    expect(unconfigured.status).toBe(200);
    expect(unconfigured.headers.get("cache-control")).toBe("no-store");
    expect(unconfigured.headers.get("content-type")).toContain("application/json");
    expect(await unconfigured.json()).toEqual({
      status: "ok",
      service: "triage-push-relay-worker",
      apns_configured: false,
      auth_mode: "unconfigured",
    });

    const bearer = await callWorker(
      new Request("https://relay.example.com/healthz"),
      withApnsEnv(),
    );
    expect(bearer.status).toBe(200);
    expect(await bearer.json()).toEqual({
      status: "ok",
      service: "triage-push-relay-worker",
      apns_configured: true,
      auth_mode: "bearer",
    });

    const publicRes = await callWorker(
      new Request("https://relay.example.com/healthz"),
      {
        ...apnsCredentialsEnv(),
        RELAY_AUTH_TOKEN: undefined,
        RELAY_PUBLIC_MODE: "true",
      },
    );
    expect(publicRes.status).toBe(200);
    expect(await publicRes.json()).toEqual({
      status: "ok",
      service: "triage-push-relay-worker",
      apns_configured: true,
      auth_mode: "public",
    });

    const blankToken = await callWorker(
      new Request("https://relay.example.com/healthz"),
      {
        ...apnsCredentialsEnv(),
        RELAY_AUTH_TOKEN: "   ",
        RELAY_PUBLIC_MODE: "true",
      },
    );
    expect(await blankToken.json()).toEqual({
      status: "ok",
      service: "triage-push-relay-worker",
      apns_configured: true,
      auth_mode: "unconfigured",
    });
  });

  it("returns 405 on wrong methods with Allow and 404 on unknown paths", async () => {
    const healthMethod = await callWorker(
      new Request("https://relay.example.com/healthz", { method: "POST" }),
    );
    expect(healthMethod.status).toBe(405);
    expect(healthMethod.headers.get("allow")).toBe("GET");

    const sendMethod = await callWorker(
      new Request("https://relay.example.com/v1/apns/send", { method: "GET" }),
      withApnsEnv(),
    );
    expect(sendMethod.status).toBe(405);
    expect(sendMethod.headers.get("allow")).toBe("POST");

    const notFound = await callWorker(new Request("https://relay.example.com/unknown"));
    expect(notFound.status).toBe(404);
  });
});

describe("fail-closed authentication & Bearer mode", () => {
  it("fails closed with 503 when neither RELAY_AUTH_TOKEN nor public mode is configured", async () => {
    const res = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_AUTH_UNCONFIG }), null),
      withApnsEnv({ RELAY_AUTH_TOKEN: undefined, RELAY_PUBLIC_MODE: "false" }),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      ok: false,
      status_code: 503,
      apns_id: "",
      reason: "relay authentication not configured",
      retryable: false,
      invalid_token: false,
    });
  });

  it("fails closed with 503 when RELAY_AUTH_TOKEN is explicitly blank even in public mode", async () => {
    for (const blank of ["", "   ", "\t\n"]) {
      const res = await callWorker(
        postSend(baseAlert({ device_token: TOKEN_AUTH_BLANK }), null),
        withApnsEnv({ RELAY_AUTH_TOKEN: blank, RELAY_PUBLIC_MODE: "true" }),
      );
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        ok: false,
        status_code: 503,
        apns_id: "",
        reason: "RELAY_AUTH_TOKEN is configured but blank",
        retryable: false,
        invalid_token: false,
      });
    }
  });

  it("verifies Bearer tokens with SHA-256 timingSafeEqual semantics", async () => {
    expect(await timingSafeEqualStrings("alpha", "alpha")).toBe(true);
    expect(await timingSafeEqualStrings("alpha", "bravo")).toBe(false);
    expect(await timingSafeEqualStrings("short", "a-much-longer-token-value")).toBe(false);

    const req = new Request("https://relay.example.com/v1/apns/send", {
      headers: { authorization: `Bearer ${TEST_AUTH_TOKEN}` },
    });
    expect(await verifyBearerToken(req, `  ${TEST_AUTH_TOKEN}  `)).toBe(true);
    expect(await verifyBearerToken(req, "other-token")).toBe(false);
    expect(await verifyBearerToken(req, "")).toBe(false);
    expect(await verifyBearerToken(req, undefined)).toBe(false);
    expect(
      await verifyBearerToken(
        new Request("https://relay.example.com/v1/apns/send"),
        TEST_AUTH_TOKEN,
      ),
    ).toBe(false);
  });

  it("accepts valid Bearer auth and rejects missing, wrong, or malformed tokens with 401", async () => {
    const captured = mockApnsFetch();

    const okRes = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_AUTH_OK }), TEST_AUTH_TOKEN),
      withApnsEnv(),
    );
    expect(okRes.status).toBe(200);
    expect(((await okRes.json()) as SendResultJson).ok).toBe(true);

    const paddedRes = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_AUTH_PADDED }), TEST_AUTH_TOKEN),
      withApnsEnv({ RELAY_AUTH_TOKEN: `  ${TEST_AUTH_TOKEN}  ` }),
    );
    expect(paddedRes.status).toBe(200);
    expect(((await paddedRes.json()) as SendResultJson).ok).toBe(true);

    const expectedUnauthorized: SendResultJson = {
      ok: false,
      status_code: 401,
      apns_id: "",
      reason: "Unauthorized: missing or invalid Bearer token",
      retryable: false,
      invalid_token: false,
    };

    const noHeader = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_AUTH_FAIL }), null),
      withApnsEnv(),
    );
    expect(noHeader.status).toBe(401);
    expect(noHeader.headers.get("www-authenticate")).toContain("Bearer");
    expect(await noHeader.json()).toEqual(expectedUnauthorized);

    const wrongToken = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_AUTH_FAIL }), "wrong-token-value"),
      withApnsEnv(),
    );
    expect(wrongToken.status).toBe(401);
    expect(await wrongToken.json()).toEqual(expectedUnauthorized);

    const wrongScheme = await callWorker(
      new Request("https://relay.example.com/v1/apns/send", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Basic dGVzdDp0ZXN0",
        },
        body: JSON.stringify(baseAlert({ device_token: TOKEN_AUTH_FAIL })),
      }),
      withApnsEnv(),
    );
    expect(wrongScheme.status).toBe(401);
    expect(await wrongScheme.json()).toEqual(expectedUnauthorized);

    expect(captured).toHaveLength(2);
  });

  it("returns 503 APNsNotConfigured when APNs credentials are incomplete", async () => {
    const captured = mockApnsFetch();
    const res = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_NO_APNS })),
      withApnsEnv({ APNS_KEY_PEM: undefined }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      status_code: 503,
      apns_id: "",
      reason: "APNsNotConfigured",
      retryable: false,
      invalid_token: false,
    });
    expect(captured).toHaveLength(0);
  });
});

describe("APNs ES256 signing, payloads, and headers", () => {
  it("signs a verifiable ES256 JWT with runtime-generated P-256 key and reuses the isolate cache", async () => {
    clearCachedApnsJwt();
    const captured = mockApnsFetch();

    const res1 = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_JWT })),
      withApnsEnv(),
    );
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({
      ok: true,
      status_code: 200,
      apns_id: "test-apns-id",
      reason: "",
      retryable: false,
      invalid_token: false,
    });

    const res2 = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_JWT })),
      withApnsEnv(),
    );
    expect(res2.status).toBe(200);
    expect(((await res2.json()) as SendResultJson).ok).toBe(true);

    expect(captured).toHaveLength(2);
    const req = captured[0];
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("manual");
    expect(req.url).toBe(`https://api.push.apple.com/3/device/${TOKEN_JWT}`);
    expect(req.headers["apns-topic"]).toBe(TEST_BUNDLE_ID);
    expect(req.headers["apns-push-type"]).toBe("alert");
    expect(req.headers["apns-priority"]).toBe("10");
    expect(req.headers["content-type"]).toBe("application/json");
    expect(req.headers.authorization).toMatch(/^bearer /);

    const jwt = req.headers.authorization.slice("bearer ".length);
    const verified = await verifyEs256Jwt(jwt, testKeyMaterial.publicKey);
    expect(verified.valid).toBe(true);
    expect(verified.header).toEqual({ alg: "ES256", kid: TEST_KEY_ID });
    expect(verified.payload.iss).toBe(TEST_TEAM_ID);
    const nowUnix = Math.floor(Date.now() / 1000);
    expect(verified.payload.iat).toBeGreaterThanOrEqual(nowUnix - 15);
    expect(verified.payload.iat).toBeLessThanOrEqual(nowUnix + 15);

    expect(captured[1].headers.authorization).toBe(req.headers.authorization);
    expect(APNS_JWT_TTL_MS).toBe(50 * 60 * 1000);
    expect(DEFAULT_APNS_TIMEOUT_MS).toBe(10_000);
  });

  it("builds alert payloads with alertmanager category, token aliases, trimmed device_id, and no injected fields", async () => {
    const captured = mockApnsFetch();
    const res = await callWorker(
      postSend({
        apns_token: `  ${TOKEN_ALERT.toUpperCase()}  `,
        push_type: "alert",
        title: "Incident alert",
        subtitle: "Front door",
        body: "Something needs attention",
        incident_id: "inc_123",
        device_id: "  device-123  ",
        source_type: "AlertManager",
        severity: "high",
        is_test: true,
        escalation_step: 2,
        interruption_level: "time-sensitive",
        extra_field: "ignored",
        aps: { alert: { title: "injected" } },
      }),
      withApnsEnv(),
    );

    expect(res.status).toBe(200);
    expect(((await res.json()) as SendResultJson).ok).toBe(true);
    expect(captured).toHaveLength(1);

    const req = captured[0];
    expect(req.url).toBe(`https://api.push.apple.com/3/device/${TOKEN_ALERT}`);
    expect(req.headers["apns-topic"]).toBe(TEST_BUNDLE_ID);
    expect(req.headers["apns-push-type"]).toBe("alert");
    expect(req.headers["apns-priority"]).toBe("10");

    const payload = req.body as Record<string, unknown> & { aps: Record<string, unknown> };
    expect(payload.aps.alert).toEqual({
      title: "Incident alert",
      subtitle: "Front door",
      body: "Something needs attention",
    });
    expect(payload.aps["interruption-level"]).toBe("time-sensitive");
    expect(payload.aps.sound).toBe("default");
    expect(payload.aps.category).toBe("TRIAGE_INCIDENT_ALERTMANAGER");
    expect(payload.aps["thread-id"]).toBe("inc_123");
    expect(payload.incident_id).toBe("inc_123");
    expect(payload.device_id).toBe("device-123");
    expect(payload.source_type).toBe("alertmanager");
    expect(payload.severity).toBe("high");
    expect(payload.is_test).toBe(true);
    expect(payload.escalation_step).toBe(2);
    expect(payload).not.toHaveProperty("extra_field");
  });

  it("requires explicit push_type and resolves token alias with active interruption default", async () => {
    const captured = mockApnsFetch();

    const missingPushType = await callWorker(
      postSend({
        device_token: TOKEN_VALID,
        title: "Title only",
        body: "Body only",
      }),
      withApnsEnv(),
    );
    expect(missingPushType.status).toBe(400);
    const missingBody = (await missingPushType.json()) as SendResultJson;
    expect(missingBody.ok).toBe(false);
    expect(missingBody.status_code).toBe(400);
    expect(missingBody.reason).toBe("BadRequest: push_type is required");

    const blankPushType = await callWorker(
      postSend({
        device_token: TOKEN_VALID,
        push_type: "   ",
        title: "Title only",
        body: "Body only",
      }),
      withApnsEnv(),
    );
    expect(blankPushType.status).toBe(400);
    expect(((await blankPushType.json()) as SendResultJson).reason).toBe(
      "BadRequest: push_type is required",
    );
    expect(captured).toHaveLength(0);

    const res = await callWorker(
      postSend({
        token: TOKEN_DEFAULT,
        push_type: "alert",
        title: "Title only",
        body: "Body only",
        incident_id: "inc_default",
      }),
      withApnsEnv(),
    );

    expect(res.status).toBe(200);
    expect(captured).toHaveLength(1);
    const req = captured[0];
    expect(req.url).toBe(`https://api.push.apple.com/3/device/${TOKEN_DEFAULT}`);
    expect(req.headers["apns-push-type"]).toBe("alert");

    const payload = req.body as Record<string, unknown> & { aps: Record<string, unknown> };
    expect(payload.aps.alert).toEqual({ title: "Title only", body: "Body only" });
    expect(payload.aps["interruption-level"]).toBe("active");
    expect(payload.aps.sound).toBe("default");
    expect(payload.aps.category).toBe("TRIAGE_INCIDENT");
    expect(payload.aps["thread-id"]).toBe("inc_default");
    expect(payload.incident_id).toBe("inc_default");
    expect(payload.severity).toBe("");
    expect(payload.is_test).toBe(false);
    expect(payload.escalation_step).toBe(0);
    expect(payload).not.toHaveProperty("source_type");
    expect(payload).not.toHaveProperty("device_id");
  });

  it("sends critical alerts when ALLOW_CRITICAL_ALERTS=true and degrades gracefully when false", async () => {
    const captured = mockApnsFetch();

    const onRes = await callWorker(
      postSend(
        baseAlert({
          device_token: TOKEN_CRITICAL_ON,
          push_type: "critical",
          interruption_level: "critical",
          severity: "critical",
        }),
      ),
      withApnsEnv({ ALLOW_CRITICAL_ALERTS: "true" }),
    );
    expect(onRes.status).toBe(200);
    expect(((await onRes.json()) as SendResultJson).ok).toBe(true);

    const offRes = await callWorker(
      postSend(
        baseAlert({
          device_token: TOKEN_CRITICAL_OFF,
          push_type: "critical",
          interruption_level: "critical",
          severity: "critical",
        }),
      ),
      withApnsEnv({ ALLOW_CRITICAL_ALERTS: "false" }),
    );
    expect(offRes.status).toBe(200);
    expect(((await offRes.json()) as SendResultJson).ok).toBe(true);

    expect(captured).toHaveLength(2);
    for (const req of captured) {
      expect(req.headers["apns-push-type"]).toBe("alert");
      expect(req.headers["apns-priority"]).toBe("10");
      expect(req.headers["apns-topic"]).toBe(TEST_BUNDLE_ID);
    }

    const enabledAps = (captured[0].body as { aps: Record<string, unknown> }).aps;
    expect(enabledAps["interruption-level"]).toBe("critical");
    expect(enabledAps.sound).toEqual({ critical: 1, name: "default", volume: 1.0 });
    expect(enabledAps.category).toBe("TRIAGE_INCIDENT_CRITICAL");

    const degradedAps = (captured[1].body as { aps: Record<string, unknown> }).aps;
    expect(degradedAps["interruption-level"]).toBe("time-sensitive");
    expect(degradedAps.sound).toBe("default");
    expect(degradedAps.category).toBe("TRIAGE_INCIDENT_CRITICAL");
  });

  it("builds liveactivity start, update, and end payloads with the liveactivity topic suffix", async () => {
    const captured = mockApnsFetch();
    const nowUnix = Math.floor(Date.now() / 1000);
    const events = ["start", "update", "end"] as const;

    for (const event of events) {
      const liveRequest: Record<string, unknown> = {
        device_token: TOKEN_LIVE,
        push_type: "liveactivity",
        event,
        incident_id: "inc_live",
        content_state: {
          status: "acknowledged",
          current_step: 2,
          is_test: false,
        },
      };
      if (event === "start") {
        liveRequest.attributes_type = "TriageIncidentAttributes";
        liveRequest.attributes = {
          incident_id: "inc_live",
          title: "Camera motion",
        };
        liveRequest.timestamp = 1_700_000_123;
      } else if (event === "update") {
        liveRequest.attributes_type = "IgnoredOnUpdate";
        liveRequest.timestamp = 1_700_000_223;
      }

      const res = await callWorker(postSend(liveRequest), withApnsEnv());
      expect(res.status).toBe(200);
      expect(((await res.json()) as SendResultJson).ok).toBe(true);
    }

    expect(captured).toHaveLength(3);
    for (let i = 0; i < events.length; i += 1) {
      const req = captured[i];
      expect(req.url).toBe(`https://api.push.apple.com/3/device/${TOKEN_LIVE}`);
      expect(req.headers["apns-topic"]).toBe(`${TEST_BUNDLE_ID}.push-type.liveactivity`);
      expect(req.headers["apns-push-type"]).toBe("liveactivity");
      expect(req.headers["apns-priority"]).toBe("10");

      const aps = req.body.aps as Record<string, unknown>;
      expect(aps.event).toBe(events[i]);
      expect(aps["content-state"]).toEqual({
        status: "acknowledged",
        current_step: 2,
        is_test: false,
      });

      if (events[i] === "start") {
        expect(aps["attributes-type"]).toBe("TriageIncidentAttributes");
        expect(aps.attributes).toEqual({
          incident_id: "inc_live",
          title: "Camera motion",
        });
        expect(aps.timestamp).toBe(1_700_000_123);
      } else if (events[i] === "update") {
        expect(aps).not.toHaveProperty("attributes-type");
        expect(aps).not.toHaveProperty("attributes");
        expect(aps.timestamp).toBe(1_700_000_223);
      } else {
        expect(aps).not.toHaveProperty("attributes-type");
        expect(aps).not.toHaveProperty("attributes");
        expect(typeof aps.timestamp).toBe("number");
        expect(aps.timestamp as number).toBeGreaterThanOrEqual(nowUnix - 5);
        expect(aps.timestamp as number).toBeLessThanOrEqual(nowUnix + 5);
      }
    }
  });

  it("maps development to the sandbox endpoint and uses APNS_DEFAULT_ENVIRONMENT when empty", async () => {
    const captured = mockApnsFetch();

    const devRes = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_ENV_DEV, environment: "development" })),
      withApnsEnv(),
    );
    expect(devRes.status).toBe(200);
    expect(captured[0].url).toBe(
      `https://api.sandbox.push.apple.com/3/device/${TOKEN_ENV_DEV}`,
    );

    const defaultSandboxRes = await callWorker(
      postSend(
        baseAlert({ device_token: TOKEN_ENV_DEFAULT_SANDBOX, environment: "" }),
      ),
      withApnsEnv({ APNS_DEFAULT_ENVIRONMENT: "sandbox" }),
    );
    expect(defaultSandboxRes.status).toBe(200);
    expect(captured[1].url).toBe(
      `https://api.sandbox.push.apple.com/3/device/${TOKEN_ENV_DEFAULT_SANDBOX}`,
    );

    const invalidRes = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_ENV_INVALID, environment: "staging" })),
      withApnsEnv(),
    );
    expect(invalidRes.status).toBe(400);
    const invalidBody = (await invalidRes.json()) as SendResultJson;
    expect(invalidBody.ok).toBe(false);
    expect(invalidBody.status_code).toBe(400);
    expect(invalidBody.reason).toContain("environment must be");

    expect(captured).toHaveLength(2);
  });

  it("rejects malformed request fields with 400 SendResult", async () => {
    const invalidCases: Array<{ name: string; body: string }> = [
      { name: "invalid JSON", body: "{not-json" },
      { name: "JSON array root", body: "[]" },
      { name: "null root", body: "null" },
      {
        name: "missing device token",
        body: JSON.stringify(baseAlert({ device_token: "" })),
      },
      {
        name: "odd-length token (65 chars)",
        body: JSON.stringify(baseAlert({ device_token: "a".repeat(65) })),
      },
      {
        name: "below-minimum token (63 chars)",
        body: JSON.stringify(baseAlert({ device_token: "a".repeat(63) })),
      },
      {
        name: "short token",
        body: JSON.stringify(baseAlert({ device_token: "a".repeat(30) })),
      },
      {
        name: "non-hex token",
        body: JSON.stringify(baseAlert({ device_token: "z".repeat(64) })),
      },
      {
        name: "too-long token",
        body: JSON.stringify(baseAlert({ device_token: "a".repeat(201) })),
      },
      {
        name: "unknown push_type",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_VALID, push_type: "silent" }),
        ),
      },
      {
        name: "missing body for alert",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_VALID, body: "   " })),
      },
      {
        name: "invalid interruption_level for alert",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_VALID, interruption_level: "critical" }),
        ),
      },
      {
        name: "liveactivity missing event",
        body: JSON.stringify({
          device_token: TOKEN_VALID,
          push_type: "liveactivity",
        }),
      },
      {
        name: "liveactivity invalid event",
        body: JSON.stringify({
          device_token: TOKEN_VALID,
          push_type: "liveactivity",
          event: "pause",
        }),
      },
      {
        name: "liveactivity start missing attributes_type",
        body: JSON.stringify({
          device_token: TOKEN_VALID,
          push_type: "liveactivity",
          event: "start",
          attributes: { incident_id: "inc_1" },
        }),
      },
      {
        name: "liveactivity start missing attributes",
        body: JSON.stringify({
          device_token: TOKEN_VALID,
          push_type: "liveactivity",
          event: "start",
          attributes_type: "TriageIncidentAttributes",
        }),
      },
      {
        name: "liveactivity disallowed attribute key",
        body: JSON.stringify({
          device_token: TOKEN_VALID,
          push_type: "liveactivity",
          event: "start",
          attributes_type: "TriageIncidentAttributes",
          attributes: { incident_id: "inc_1", disallowed_field: "x" },
        }),
      },
      {
        name: "liveactivity nested attribute object",
        body: JSON.stringify({
          device_token: TOKEN_VALID,
          push_type: "liveactivity",
          event: "start",
          attributes_type: "TriageIncidentAttributes",
          attributes: { incident_id: "inc_1", metadata: { value: "x" } },
        }),
      },
      {
        name: "liveactivity unknown content_state key",
        body: JSON.stringify({
          device_token: TOKEN_VALID,
          push_type: "liveactivity",
          event: "update",
          content_state: { camera_name: "Front door" },
        }),
      },
      {
        name: "liveactivity nested content_state value",
        body: JSON.stringify({
          device_token: TOKEN_VALID,
          push_type: "liveactivity",
          event: "update",
          content_state: { status: { value: "ok" } },
        }),
      },
      {
        name: "liveactivity null content_state value",
        body: JSON.stringify({
          device_token: TOKEN_VALID,
          push_type: "liveactivity",
          event: "update",
          content_state: { status: null },
        }),
      },
      {
        name: "negative liveactivity timestamp",
        body: JSON.stringify({
          device_token: TOKEN_VALID,
          push_type: "liveactivity",
          event: "update",
          timestamp: -1,
        }),
      },
      {
        name: "negative escalation_step",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_VALID, escalation_step: -1 }),
        ),
      },
      {
        name: "fractional escalation_step",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_VALID, escalation_step: 1.5 }),
        ),
      },
      {
        name: "boolean escalation_step",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_VALID, escalation_step: true }),
        ),
      },
      {
        name: "wrong title type",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_VALID, title: 123 }),
        ),
      },
      {
        name: "wrong is_test type",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_VALID, is_test: "yes" }),
        ),
      },
    ];

    const captured = mockApnsFetch();
    for (const tc of invalidCases) {
      const res = await callWorker(postSend(tc.body), withApnsEnv());
      expect(res.status, tc.name).toBe(400);
      expect(res.headers.get("cache-control"), tc.name).toBe("no-store");
      const body = (await res.json()) as SendResultJson;
      expect(body.ok, tc.name).toBe(false);
      expect(body.status_code, tc.name).toBe(400);
      expect(body.apns_id, tc.name).toBe("");
      expect(body.retryable, tc.name).toBe(false);
      expect(body.invalid_token, tc.name).toBe(false);
      expect(body.reason.startsWith("BadRequest: "), tc.name).toBe(true);
    }
    expect(captured).toHaveLength(0);
  });
});

describe("Privacy-by-Design media firewall", () => {
  it("rejects forbidden media keys and URL/data URI values recursively", async () => {
    const liveUpdate = (contentState: Record<string, unknown>): string =>
      JSON.stringify({
        device_token: TOKEN_MEDIA,
        push_type: "liveactivity",
        event: "update",
        content_state: contentState,
      });

    const cases: Array<{ name: string; body: string }> = [
      {
        name: "top-level image_url",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            image_url: "https://example.com/cam.jpg",
          }),
        ),
      },
      {
        name: "top-level media_url",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            media_url: "https://example.com/clip.mp4",
          }),
        ),
      },
      {
        name: "snapshot key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, snapshot: "abc" })),
      },
      {
        name: "thumbnail key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, thumbnail: "abc" })),
      },
      {
        name: "video key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, video: "abc" })),
      },
      {
        name: "clip key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, clip: "abc" })),
      },
      {
        name: "stream key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, stream: "abc" })),
      },
      {
        name: "media key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, media: "abc" })),
      },
      {
        name: "attachment key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, attachment: "abc" })),
      },
      {
        name: "photo key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, photo: "abc" })),
      },
      {
        name: "picture key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, picture: "abc" })),
      },
      {
        name: "jpeg key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, jpeg: "abc" })),
      },
      {
        name: "png key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, png: "abc" })),
      },
      {
        name: "mp4 key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, mp4: "abc" })),
      },
      {
        name: "hls key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, hls: "abc" })),
      },
      {
        name: "rtsp key",
        body: JSON.stringify(baseAlert({ device_token: TOKEN_MEDIA, rtsp: "abc" })),
      },
      {
        name: "base64 field",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            content_state: { payload_base64: "AAAA" },
          }),
        ),
      },
      {
        name: "https URL in body",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            body: "https://example.com/front-door.jpg?token=1",
          }),
        ),
      },
      {
        name: "http URL in subtitle",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            subtitle: "See http://example.com",
          }),
        ),
      },
      {
        name: "www URL in title",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            title: "Open www.example.com now",
          }),
        ),
      },
      {
        name: "data image URI in body",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            body: "data:image/png;base64,AAAA",
          }),
        ),
      },
      {
        name: "embedded data URI in body",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            body: "foo data:text/plain;base64,AAAA",
          }),
        ),
      },
      {
        name: "blob URL in body",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            body: "blob:https://example.com/abc",
          }),
        ),
      },
      {
        name: "embedded domain in body",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            body: "Visit example.com for details",
          }),
        ),
      },
      {
        name: "jpg suffix",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_MEDIA, body: "See front-door.jpg" }),
        ),
      },
      {
        name: "mp4 suffix",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_MEDIA, body: "clip.mp4" }),
        ),
      },
      {
        name: "m3u8 suffix",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_MEDIA, body: "stream.m3u8" }),
        ),
      },
      {
        name: "liveactivity content_state image_url",
        body: liveUpdate({ image_url: "https://example.com/a.png" }),
      },
      {
        name: "liveactivity nested camera snapshot",
        body: liveUpdate({ camera: { snapshot: "abc" } }),
      },
      {
        name: "liveactivity camelCase frameUrl",
        body: liveUpdate({ frameUrl: "https://example.com/live.webp" }),
      },
      {
        name: "liveactivity start attributes media",
        body: JSON.stringify({
          device_token: TOKEN_MEDIA,
          push_type: "liveactivity",
          event: "start",
          attributes_type: "TriageIncidentAttributes",
          attributes: {
            incident_id: "inc_1",
            image_url: "https://example.com/x.png",
          },
        }),
      },
      {
        name: "liveactivity content_state URL string",
        body: JSON.stringify({
          device_token: TOKEN_MEDIA,
          push_type: "liveactivity",
          event: "update",
          content_state: { summary: "See https://example.com/live" },
        }),
      },
      {
        name: "URL inside an object key",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            "https://example.com/cam": "x",
          }),
        ),
      },
      {
        name: "scheme-relative URL inside an object key",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            "//example.com/clip": "x",
          }),
        ),
      },
      {
        name: "scheme-relative URL in body",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_MEDIA, body: "//example.com/clip" }),
        ),
      },
      {
        name: "scheme-relative IP URL in body",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_MEDIA, body: "//192.0.2.10/cam" }),
        ),
      },
      {
        name: "bare IPv4 with port and path",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            body: "192.0.2.10:8554/cam",
          }),
        ),
      },
      {
        name: "bare IPv4 with path",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_MEDIA, body: "192.0.2.10/snap" }),
        ),
      },
      {
        name: "bare IPv4 address",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_MEDIA, title: "192.0.2.10" }),
        ),
      },
      {
        name: "bracketed IPv6 with path",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_MEDIA, body: "[2001:db8::1]/snap" }),
        ),
      },
      {
        name: "bracketed IPv6 with port",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            body: "[2001:db8::1]:8443",
          }),
        ),
      },
      {
        name: "unlisted TLD with path",
        body: JSON.stringify(
          baseAlert({
            device_token: TOKEN_MEDIA,
            body: "camera.internal/frame",
          }),
        ),
      },
      {
        name: "generic domain with port",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_MEDIA, body: "nvr.home.arpa:5000" }),
        ),
      },
      {
        name: "generic host.tld path",
        body: JSON.stringify(
          baseAlert({ device_token: TOKEN_MEDIA, body: "host.tld/path" }),
        ),
      },
    ];

    const captured = mockApnsFetch();
    for (const tc of cases) {
      const res = await callWorker(postSend(tc.body), withApnsEnv());
      expect(res.status, tc.name).toBe(400);
      const body = (await res.json()) as SendResultJson;
      expect(body.ok, tc.name).toBe(false);
      expect(body.status_code, tc.name).toBe(400);
      expect(body.reason, tc.name).toMatch(
        /forbidden media field|image\/media URLs/,
      );
    }
    expect(captured).toHaveLength(0);
  });

  it("rejects disallowed or nested Live Activity attributes and content_state fields", async () => {
    const captured = mockApnsFetch();
    const liveStart = (attributes: Record<string, unknown>): string =>
      JSON.stringify({
        device_token: TOKEN_MEDIA,
        push_type: "liveactivity",
        event: "start",
        attributes_type: "TriageIncidentAttributes",
        attributes,
      });
    const liveUpdate = (contentState: Record<string, unknown>): string =>
      JSON.stringify({
        device_token: TOKEN_MEDIA,
        push_type: "liveactivity",
        event: "update",
        content_state: contentState,
      });

    const cases: Array<{ name: string; body: string }> = [
      {
        name: "disallowed Live Activity attribute",
        body: liveStart({ incident_id: "inc_1", disallowed_attribute: "x" }),
      },
      {
        name: "nested Live Activity attribute object",
        body: liveStart({ incident_id: "inc_1", metadata: { value: "x" } }),
      },
      {
        name: "array Live Activity attribute",
        body: liveStart({ incident_id: "inc_1", title: ["x"] }),
      },
      {
        name: "URL in allowed Live Activity attribute",
        body: liveStart({ incident_id: "inc_1", title: "See https://example.com/x" }),
      },
      {
        name: "disallowed content_state key",
        body: liveUpdate({ unknown_metric: 1 }),
      },
      {
        name: "nested content_state object",
        body: liveUpdate({ status: { nested: "x" } }),
      },
      {
        name: "null content_state value",
        body: liveUpdate({ status: null }),
      },
    ];

    for (const tc of cases) {
      const res = await callWorker(postSend(tc.body), withApnsEnv());
      expect(res.status, tc.name).toBe(400);
      const body = (await res.json()) as SendResultJson;
      expect(body.ok, tc.name).toBe(false);
      expect(body.status_code, tc.name).toBe(400);
      expect(body.reason, tc.name).toMatch(/^BadRequest: /);
    }
    expect(captured).toHaveLength(0);
  });

  it("allows safe text/metadata, all allowlisted content_state scalars, and validates serialized payloads", async () => {
    const captured = mockApnsFetch();
    const res = await callWorker(
      postSend({
        device_token: TOKEN_META,
        push_type: "liveactivity",
        event: "start",
        attributes_type: "TriageIncidentAttributes",
        attributes: {
          incident_id: "inc_meta",
          title: "Camera motion",
          source_type: "frigate",
        },
        content_state: {
          incident_id: "inc_meta",
          status: "acknowledged",
          activity_state: "active",
          severity: "high",
          current_step: 1,
          escalation_step: 2,
          next_escalation_unix: 1_700_000_600,
          updated_at: 1_700_000_000,
          started_at: 1_699_999_000,
          acknowledged_by: "responder",
          is_test: true,
          title: "Camera motion",
          subtitle: "Front door",
          summary: "Detected",
          source: "frigate",
          alert_count: 3,
        },
        timestamp: 1_700_000_000,
      }),
      withApnsEnv(),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as SendResultJson).ok).toBe(true);

    const aps = captured[0].body.aps as Record<string, unknown>;
    expect(aps.attributes).toEqual({
      incident_id: "inc_meta",
      title: "Camera motion",
      source_type: "frigate",
    });
    expect(aps["content-state"]).toMatchObject({
      status: "acknowledged",
      current_step: 1,
      acknowledged_by: "responder",
      alert_count: 3,
      is_test: true,
    });

    expect(() =>
      validateSerializedPayload(
        JSON.stringify({ aps: { alert: { title: "See https://example.com/x" } } }),
      ),
    ).toThrow(ValidationError);
    expect(() =>
      validateSerializedPayload(
        JSON.stringify({ aps: { image_url: "https://example.com/x.png" } }),
      ),
    ).toThrow(ValidationError);
    expect(() =>
      validateSerializedPayload(
        JSON.stringify({ aps: { alert: { title: "//example.com/clip" } } }),
      ),
    ).toThrow(ValidationError);
    expect(() =>
      validateSerializedPayload(
        JSON.stringify({ aps: { alert: { body: "192.0.2.10:8554/cam" } } }),
      ),
    ).toThrow(ValidationError);
    expect(() =>
      validateSerializedPayload(
        JSON.stringify({ aps: { "https://example.com/cam": "x" } }),
      ),
    ).toThrow(ValidationError);
    expect(() =>
      validateSerializedPayload(
        JSON.stringify({
          aps: { event: "start", "attributes-type": "T", attributes: { bogus: "x" } },
        }),
      ),
    ).toThrow(ValidationError);
    expect(() =>
      validateSerializedPayload(
        JSON.stringify({ aps: { event: "update", "content-state": { bogus: "x" } } }),
      ),
    ).toThrow(ValidationError);
    expect(() =>
      validateSerializedPayload(
        JSON.stringify({ aps: { event: "update", timestamp: 1_700_000_000 } }),
      ),
    ).not.toThrow();
  });
});

describe("APNs upstream error handling & redirects", () => {
  it("maps Apple APNs responses to SendResult flags", async () => {
    const cases: Array<{
      name: string;
      status: number;
      responseBody: string;
      expected: Omit<SendResultJson, "apns_id">;
    }> = [
      {
        name: "200 success",
        status: 200,
        responseBody: "",
        expected: {
          ok: true,
          status_code: 200,
          reason: "",
          retryable: false,
          invalid_token: false,
        },
      },
      {
        name: "410 Unregistered",
        status: 410,
        responseBody: JSON.stringify({ reason: "Unregistered" }),
        expected: {
          ok: false,
          status_code: 410,
          reason: "Unregistered",
          retryable: false,
          invalid_token: true,
        },
      },
      {
        name: "410 missing reason",
        status: 410,
        responseBody: "",
        expected: {
          ok: false,
          status_code: 410,
          reason: "Unknown",
          retryable: false,
          invalid_token: false,
        },
      },
      {
        name: "410 unrecognized reason",
        status: 410,
        responseBody: JSON.stringify({ reason: "UnexpectedGoneReason" }),
        expected: {
          ok: false,
          status_code: 410,
          reason: "UnexpectedGoneReason",
          retryable: false,
          invalid_token: false,
        },
      },
      {
        name: "400 BadDeviceToken",
        status: 400,
        responseBody: JSON.stringify({ reason: "BadDeviceToken" }),
        expected: {
          ok: false,
          status_code: 400,
          reason: "BadDeviceToken",
          retryable: false,
          invalid_token: true,
        },
      },
      {
        name: "400 DeviceTokenNotForTopic",
        status: 400,
        responseBody: JSON.stringify({ reason: "DeviceTokenNotForTopic" }),
        expected: {
          ok: false,
          status_code: 400,
          reason: "DeviceTokenNotForTopic",
          retryable: false,
          invalid_token: true,
        },
      },
      {
        name: "400 BadTopic",
        status: 400,
        responseBody: JSON.stringify({ reason: "BadTopic" }),
        expected: {
          ok: false,
          status_code: 400,
          reason: "BadTopic",
          retryable: false,
          invalid_token: false,
        },
      },
      {
        name: "429 TooManyRequests",
        status: 429,
        responseBody: JSON.stringify({ reason: "TooManyRequests" }),
        expected: {
          ok: false,
          status_code: 429,
          reason: "TooManyRequests",
          retryable: true,
          invalid_token: false,
        },
      },
      {
        name: "500 InternalServerError",
        status: 500,
        responseBody: JSON.stringify({ reason: "InternalServerError" }),
        expected: {
          ok: false,
          status_code: 500,
          reason: "InternalServerError",
          retryable: true,
          invalid_token: false,
        },
      },
      {
        name: "503 empty body",
        status: 503,
        responseBody: "",
        expected: {
          ok: false,
          status_code: 503,
          reason: "Unknown",
          retryable: true,
          invalid_token: false,
        },
      },
      {
        name: "403 ExpiredProviderToken",
        status: 403,
        responseBody: JSON.stringify({ reason: "ExpiredProviderToken" }),
        expected: {
          ok: false,
          status_code: 403,
          reason: "ExpiredProviderToken",
          retryable: true,
          invalid_token: false,
        },
      },
      {
        name: "403 InvalidProviderToken",
        status: 403,
        responseBody: JSON.stringify({ reason: "InvalidProviderToken" }),
        expected: {
          ok: false,
          status_code: 403,
          reason: "InvalidProviderToken",
          retryable: false,
          invalid_token: false,
        },
      },
      {
        name: "413 PayloadTooLarge",
        status: 413,
        responseBody: JSON.stringify({ reason: "PayloadTooLarge" }),
        expected: {
          ok: false,
          status_code: 413,
          reason: "PayloadTooLarge",
          retryable: false,
          invalid_token: false,
        },
      },
    ];

    const captured = mockApnsFetch((_req, index) => {
      const tc = cases[index];
      return new Response(tc.responseBody, {
        status: tc.status,
        headers: {
          "content-type": "application/json",
          "apns-id": `apns-${index}`,
        },
      });
    });

    for (let i = 0; i < cases.length; i += 1) {
      const tc = cases[i];
      const token = hexToken(200 + i);
      const res = await callWorker(
        postSend(baseAlert({ device_token: token })),
        withApnsEnv(),
      );
      expect(res.status, tc.name).toBe(200);
      expect(await res.json(), tc.name).toEqual({
        ...tc.expected,
        apns_id: `apns-${i}`,
      });
    }

    expect(captured).toHaveLength(cases.length);
    for (const req of captured) {
      expect(req.redirect).toBe("manual");
    }
  });

  it("rejects 3xx redirects with redirect: manual and never follows them", async () => {
    const statuses = [302, 307, 308] as const;
    const captured = mockApnsFetch((_req, index) => {
      return new Response(null, {
        status: statuses[index],
        headers: { location: "https://evil.example.com/steal-token" },
      });
    });

    for (const status of statuses) {
      const res = await callWorker(
        postSend(baseAlert({ device_token: TOKEN_REDIRECT })),
        withApnsEnv(),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: false,
        status_code: status,
        apns_id: "",
        reason: "RedirectRejected",
        retryable: false,
        invalid_token: false,
      });
    }

    expect(captured).toHaveLength(3);
    for (const req of captured) {
      expect(req.redirect).toBe("manual");
    }
  });

  it("maps transport errors and request timeouts to retryable NetworkError results", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("simulated network failure"));
    const failedRes = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_NETWORK })),
      withApnsEnv(),
    );
    expect(failedRes.status).toBe(200);
    expect(await failedRes.json()).toEqual({
      ok: false,
      status_code: 0,
      apns_id: "",
      reason: "NetworkError",
      retryable: true,
      invalid_token: false,
    });

    vi.restoreAllMocks();

    const prepared = buildPreparedRequest(
      decodeSendRequest(JSON.stringify(baseAlert({ device_token: TOKEN_TIMEOUT }))),
      {
        bundleId: TEST_BUNDLE_ID,
        defaultEnvironment: "production",
        allowCriticalAlerts: false,
      },
    );

    let sawAbortSignal = false;
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      sawAbortSignal = init?.signal instanceof AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    });

    const startedAt = Date.now();
    const result = await sendPreparedApnsRequest({
      prepared,
      jwt: "synthetic.jwt.token",
      timeoutMs: 25,
    });
    const elapsedMs = Date.now() - startedAt;
    expect(sawAbortSignal).toBe(true);
    expect(result).toEqual({
      ok: false,
      status_code: 0,
      apns_id: "",
      reason: "NetworkError",
      retryable: true,
      invalid_token: false,
    });
    expect(elapsedMs).toBeLessThan(1000);
    expect(DEFAULT_APNS_TIMEOUT_MS).toBe(10_000);
  });

  it("returns a retryable SigningError result when APNS_KEY_PEM cannot be parsed", async () => {
    const captured = mockApnsFetch();
    const res = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_SIGNING })),
      withApnsEnv({
        APNS_KEY_PEM: "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----",
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: false,
      status_code: 0,
      apns_id: "",
      reason: "SigningError",
      retryable: true,
      invalid_token: false,
    });
    expect(captured).toHaveLength(0);
  });
});

describe("rate limiting, request caps, and logging hygiene", () => {
  it("enforces per-device-token rate limiting in public mode with 429 + Retry-After and stores only hashes", async () => {
    const captured = mockApnsFetch();
    const publicEnv = withApnsEnv({
      RELAY_AUTH_TOKEN: undefined,
      RELAY_PUBLIC_MODE: "true",
      RATE_LIMIT_MAX_PER_MIN: "2",
    });

    for (let i = 0; i < 2; i += 1) {
      const res = await callWorker(
        postSend(baseAlert({ device_token: TOKEN_RATE_A }), null),
        publicEnv,
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as SendResultJson).ok).toBe(true);
    }
    expect(captured).toHaveLength(2);

    const limited = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_RATE_A }), null),
      publicEnv,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("cache-control")).toBe("no-store");
    const retryAfter = limited.headers.get("retry-after");
    expect(retryAfter).toBeTruthy();
    const retryAfterSeconds = Number.parseInt(retryAfter ?? "", 10);
    expect(Number.isInteger(retryAfterSeconds)).toBe(true);
    expect(retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(await limited.json()).toEqual({
      ok: false,
      status_code: 429,
      apns_id: "",
      reason: "TooManyRequests: per-device rate limit exceeded",
      retryable: true,
      invalid_token: false,
    });
    expect(captured).toHaveLength(2);

    const expectedHash = await sha256Hex(TOKEN_RATE_A);
    expect(expectedHash).toHaveLength(64);
    expect(expectedHash).not.toBe(TOKEN_RATE_A);

    const stub = env.DEVICE_RATE_LIMITER.getByName(expectedHash);
    expect(stub.id.name).toBe(expectedHash);
    expect(stub.id.name).not.toBe(TOKEN_RATE_A);

    await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{
          bucket_key: string;
          window_start_ms: number;
          count: number;
          last_activity_ms: number;
        }>(
          "SELECT bucket_key, window_start_ms, count, last_activity_ms FROM rate_limit_buckets",
        )
        .toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0].bucket_key).toBe(expectedHash);
      expect(rows[0].count).toBe(2);
      expect(rows[0].last_activity_ms).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toContain(TOKEN_RATE_A);

      const alarm = await state.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeGreaterThan(Date.now() + 100_000);
      expect(alarm!).toBeLessThan(Date.now() + 130_000);
    });

    // The DO boundary rejects malformed bucket keys.
    await runInDurableObject(stub, async (instance) => {
      await expect(
        instance.checkAndConsume({ bucketKey: "not-a-sha256-hash", maxPerMinute: 2 }),
      ).rejects.toThrow(/SHA-256/);
    });

    await evictDurableObject(stub);
    const limitedAfterEviction = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_RATE_A }), null),
      publicEnv,
    );
    expect(limitedAfterEviction.status).toBe(429);
    expect(captured).toHaveLength(2);

    const otherDevice = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_RATE_B }), null),
      publicEnv,
    );
    expect(otherDevice.status).toBe(200);
    expect(((await otherDevice.json()) as SendResultJson).ok).toBe(true);
    expect(captured).toHaveLength(3);
  });

  it("also enforces per-device rate limiting in Bearer token mode", async () => {
    const captured = mockApnsFetch();
    const envOverride = withApnsEnv({ RATE_LIMIT_MAX_PER_MIN: "1" });

    const first = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_RATE_BEARER })),
      envOverride,
    );
    expect(first.status).toBe(200);

    const second = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_RATE_BEARER })),
      envOverride,
    );
    expect(second.status).toBe(429);
    expect(second.headers.get("retry-after")).toBeTruthy();
    expect(captured).toHaveLength(1);
  });

  it("rejects malformed device tokens with 400 before touching any rate limiter DO", async () => {
    const captured = mockApnsFetch();
    const publicEnv = withApnsEnv({
      RELAY_AUTH_TOKEN: undefined,
      RELAY_PUBLIC_MODE: "true",
    });
    const clientIp = "192.0.2.55";

    for (const [index, badToken] of [
      "token-1",
      "z".repeat(64),
      "a".repeat(63),
      "a".repeat(65),
      "b".repeat(201),
    ].entries()) {
      const res = await callWorker(
        postSend(baseAlert({ device_token: badToken }), null, {
          "CF-Connecting-IP": clientIp,
        }),
        publicEnv,
      );
      expect(res.status, `bad token case ${index}`).toBe(400);
      const body = (await res.json()) as SendResultJson;
      expect(body.ok, `bad token case ${index}`).toBe(false);
      expect(body.status_code, `bad token case ${index}`).toBe(400);
      expect(body.reason.startsWith("BadRequest: "), `bad token case ${index}`).toBe(true);
    }
    expect(captured).toHaveLength(0);

    const ipBucketKey = `ip:${await sha256Hex(clientIp)}`;
    const ipStub = env.DEVICE_RATE_LIMITER.getByName(ipBucketKey);
    await runInDurableObject(ipStub, async (_instance, state) => {
      const tables = state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rate_limit_buckets'",
        )
        .toArray();
      expect(tables).toHaveLength(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("enforces aggregate per-client-IP rate limit across distinct tokens before per-device DOs", async () => {
    const captured = mockApnsFetch();
    const publicEnv = withApnsEnv({
      RELAY_AUTH_TOKEN: undefined,
      RELAY_PUBLIC_MODE: "true",
      RATE_LIMIT_IP_MAX_PER_MIN: "2",
    });
    const clientIp = "192.0.2.77";
    const headers = { "CF-Connecting-IP": clientIp };
    const tokens = [TOKEN_IP_RATE_1, TOKEN_IP_RATE_2, TOKEN_IP_RATE_3];

    for (let i = 0; i < 2; i += 1) {
      const res = await callWorker(
        postSend(baseAlert({ device_token: tokens[i] }), null, headers),
        publicEnv,
      );
      expect(res.status).toBe(200);
      expect(((await res.json()) as SendResultJson).ok).toBe(true);
    }
    expect(captured).toHaveLength(2);

    const limited = await callWorker(
      postSend(baseAlert({ device_token: tokens[2] }), null, headers),
      publicEnv,
    );
    expect(limited.status).toBe(429);
    expect(limited.headers.get("cache-control")).toBe("no-store");
    const retryAfter = limited.headers.get("retry-after");
    expect(retryAfter).toBeTruthy();
    const retryAfterSeconds = Number.parseInt(retryAfter ?? "", 10);
    expect(Number.isInteger(retryAfterSeconds)).toBe(true);
    expect(retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(await limited.json()).toEqual({
      ok: false,
      status_code: 429,
      apns_id: "",
      reason: "TooManyRequests: per-client-IP rate limit exceeded",
      retryable: true,
      invalid_token: false,
    });
    expect(captured).toHaveLength(2);

    // The third distinct device token was rejected before touching its per-device DO.
    const thirdDeviceKey = await sha256Hex(tokens[2]);
    const thirdStub = env.DEVICE_RATE_LIMITER.getByName(thirdDeviceKey);
    await runInDurableObject(thirdStub, async (_instance, state) => {
      const tables = state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rate_limit_buckets'",
        )
        .toArray();
      expect(tables).toHaveLength(0);
    });

    const expectedIpKey = `ip:${await sha256Hex(clientIp)}`;
    const ipStub = env.DEVICE_RATE_LIMITER.getByName(expectedIpKey);
    await runInDurableObject(ipStub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ bucket_key: string; count: number }>(
          "SELECT bucket_key, count FROM rate_limit_buckets",
        )
        .toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0].bucket_key).toBe(expectedIpKey);
      expect(rows[0].count).toBe(2);
      expect(JSON.stringify(rows)).not.toContain(clientIp);
    });
  });

  it("schedules a self-cleaning DO alarm and removes expired SQLite state", async () => {
    const captured = mockApnsFetch();
    const bucketKey = await sha256Hex(TOKEN_ALARM);
    const envOverride = withApnsEnv();

    const first = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_ALARM })),
      envOverride,
    );
    expect(first.status).toBe(200);
    expect(captured).toHaveLength(1);

    const stub = env.DEVICE_RATE_LIMITER.getByName(bucketKey);
    await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ bucket_key: string; count: number }>(
          "SELECT bucket_key, count FROM rate_limit_buckets",
        )
        .toArray();
      expect(rows).toHaveLength(1);
      expect(rows[0].count).toBe(1);
      const alarm = await state.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeGreaterThan(Date.now() + 100_000);
      expect(alarm!).toBeLessThan(Date.now() + 130_000);
    });

    // An early alarm while the bucket is still active keeps state and reschedules.
    const earlyRan = await runDurableObjectAlarm(stub);
    expect(earlyRan).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql
        .exec<{ bucket_key: string }>("SELECT bucket_key FROM rate_limit_buckets")
        .toArray();
      expect(rows).toHaveLength(1);
      const alarm = await state.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeGreaterThan(Date.now());
    });

    // Backdate the bucket to simulate two minutes of inactivity.
    await runInDurableObject(stub, async (_instance, state) => {
      const oldMs = Date.now() - 200_000;
      state.storage.sql.exec(
        "UPDATE rate_limit_buckets SET window_start_ms = ?, last_activity_ms = ? WHERE bucket_key = ?",
        oldMs,
        oldMs,
        bucketKey,
      );
    });
    const cleanedRan = await runDurableObjectAlarm(stub);
    expect(cleanedRan).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      const tables = state.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rate_limit_buckets'",
        )
        .toArray();
      expect(tables).toHaveLength(0);
      expect(await state.storage.getAlarm()).toBeNull();
    });

    // The cleaned DO still accepts a returning valid device token.
    const second = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_ALARM })),
      envOverride,
    );
    expect(second.status).toBe(200);
    expect(captured).toHaveLength(2);
  });

  it("sanitizes unexpected upstream APNs error reasons in logs", async () => {
    const logs: string[] = [];
    const capture = (...args: unknown[]): void => {
      logs.push(args.map(String).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      return new Response(JSON.stringify({ reason: "SECRET_MARKER_XYZ" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      });
    });

    const res = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_LOG_UNKNOWN_REASON })),
      withApnsEnv(),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: false,
      status_code: 400,
      apns_id: "",
      reason: "SECRET_MARKER_XYZ",
      retryable: false,
      invalid_token: false,
    });

    const combined = logs.join("\n");
    expect(combined).not.toContain("SECRET_MARKER_XYZ");
    const parsedLogs = logs.map((line) => JSON.parse(line) as Record<string, unknown>);
    const deliveryLog = parsedLogs.find((entry) => entry.event === "apns_delivery_failed");
    expect(deliveryLog).toBeDefined();
    expect(deliveryLog?.reason).toBe("Unknown");
    expect(deliveryLog?.invalid_token).toBe(false);
  });

  it("enforces the streaming 16 KiB body cap with 413 for declared and streamed bodies", async () => {
    const captured = mockApnsFetch();
    const oversized = JSON.stringify(
      baseAlert({
        device_token: TOKEN_BODY_CAP,
        padding: "x".repeat(17 * 1024),
      }),
    );
    expect(new TextEncoder().encode(oversized).byteLength).toBeGreaterThan(16 * 1024);

    const res = await callWorker(postSend(oversized), withApnsEnv());
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      ok: false,
      status_code: 413,
      apns_id: "",
      reason: "RequestEntityTooLarge",
      retryable: false,
      invalid_token: false,
    });

    const chunk = new TextEncoder().encode("x".repeat(6 * 1024));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.enqueue(chunk);
        controller.close();
      },
    });
    const streamedReq = new Request("https://relay.example.com/v1/apns/send", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${TEST_AUTH_TOKEN}`,
      },
      body: stream,
    });
    const streamedRes = await callWorker(streamedReq, withApnsEnv());
    expect(streamedRes.status).toBe(413);
    expect(await streamedRes.json()).toEqual({
      ok: false,
      status_code: 413,
      apns_id: "",
      reason: "RequestEntityTooLarge",
      retryable: false,
      invalid_token: false,
    });

    expect(captured).toHaveLength(0);
  });

  it("never logs device tokens, alert text, or secrets on failure paths", async () => {
    const logs: string[] = [];
    const capture = (...args: unknown[]): void => {
      logs.push(args.map(String).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);

    const secretTitle = "Sensitive incident title marker";
    const secretSubtitle = "Sensitive subtitle marker";
    const secretBody = "Sensitive body marker";

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith(TOKEN_LOG)) {
        return new Response(JSON.stringify({ reason: "Unregistered" }), {
          status: 410,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith(TOKEN_LOG_REDIRECT)) {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.example.com/redirect" },
        });
      }
      throw new Error("network failure marker");
    });

    const res410 = await callWorker(
      postSend(
        baseAlert({
          device_token: TOKEN_LOG,
          title: secretTitle,
          subtitle: secretSubtitle,
          body: secretBody,
        }),
      ),
      withApnsEnv(),
    );
    expect(res410.status).toBe(200);

    const res302 = await callWorker(
      postSend(baseAlert({ device_token: TOKEN_LOG_REDIRECT })),
      withApnsEnv(),
    );
    expect(res302.status).toBe(200);

    const resNetwork = await callWorker(
      postSend(
        baseAlert({
          device_token: TOKEN_LOG_NETWORK,
          title: secretTitle,
          body: secretBody,
        }),
      ),
      withApnsEnv(),
    );
    expect(resNetwork.status).toBe(200);

    const resBad = await callWorker(
      postSend(
        baseAlert({
          device_token: "bad",
          title: secretTitle,
          body: secretBody,
        }),
      ),
      withApnsEnv(),
    );
    expect(resBad.status).toBe(400);

    const combined = logs.join("\n");
    expect(logs.length).toBeGreaterThan(0);
    expect(combined).not.toContain(TOKEN_LOG);
    expect(combined).not.toContain(TOKEN_LOG.slice(0, 8));
    expect(combined).not.toContain(secretTitle);
    expect(combined).not.toContain(secretSubtitle);
    expect(combined).not.toContain(secretBody);
    expect(combined).not.toContain(TEST_AUTH_TOKEN);
    expect(combined).not.toContain(testKeyMaterial.privateKeyPem);
    expect(combined).not.toContain("BEGIN PRIVATE KEY");

    for (const line of logs) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});

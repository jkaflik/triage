const textEncoder = new TextEncoder();

export const MAX_SYNCED_DEVICE_TOKENS = 16;
export const MAX_TOTAL_APNS_RECIPIENTS = 32;
export const MAX_CONCURRENT_APNS_FETCHES = 6;
export const APNS_JWT_TTL_MS = 50 * 60 * 1000;
const MAX_ERROR_BODY_BYTES = 4096;
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
// 16..128 bytes encoded as 32..256 even-length lowercase hex characters.
const HEX_DEVICE_TOKEN_RE = /^(?:[0-9a-f]{2}){16,128}$/;

export interface ApnsCredentials {
  keyPem: string;
  keyId: string;
  teamId: string;
  bundleId: string;
}

export interface CachedApnsJwt {
  token: string;
  issuedAtMs: number;
  cacheKey: string;
}

export interface ApnsOutagePayload {
  aps: {
    alert: {
      title: string;
      body: string;
    };
    "interruption-level": "critical";
    sound: {
      critical: 1;
      name: "default";
      volume: 1.0;
    };
  };
  source_type: "watchdog";
  severity: "critical";
  watchdog_event: "outage";
  instance_id: string;
}

export interface ApnsRecoveryPayload {
  aps: {
    alert: {
      title: string;
      body: string;
    };
    "interruption-level": "time-sensitive";
    sound: "default";
  };
  source_type: "watchdog";
  severity: "info";
  watchdog_event: "recovery";
  instance_id: string;
}

export type ApnsPayload = ApnsOutagePayload | ApnsRecoveryPayload;

export interface ApnsDispatchResult {
  sent: number;
  failed: number;
  invalidTokens: string[];
}

export interface WebhookDispatchResult {
  ok: boolean;
  status: number;
}

/**
 * Canonicalizes a single APNs hex device token (trim + lowercase).
 * Returns null if the token is not 32..256 even-length lowercase hex characters.
 */
export function canonicalizeDeviceToken(raw: string): string | null {
  const normalized = raw.trim().toLowerCase();
  return HEX_DEVICE_TOKEN_RE.test(normalized) ? normalized : null;
}

/**
 * Canonicalizes, filters, deduplicates, and caps a list of candidate APNs device tokens.
 */
export function canonicalizeDeviceTokens(
  rawTokens: readonly unknown[],
  maxTokens = MAX_SYNCED_DEVICE_TOKENS,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const item of rawTokens) {
    if (typeof item !== "string") {
      continue;
    }
    const token = canonicalizeDeviceToken(item);
    if (token === null || seen.has(token)) {
      continue;
    }
    seen.add(token);
    result.push(token);
    if (result.length >= maxTokens) {
      break;
    }
  }

  return result;
}

/**
 * Parses a comma- or whitespace-separated static fallback APNs token list from env/secrets.
 */
export function parseStaticDeviceTokens(raw: string | undefined): string[] {
  if (!raw) {
    return [];
  }
  const parts = raw
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return canonicalizeDeviceTokens(parts, MAX_TOTAL_APNS_RECIPIENTS);
}

/**
 * Deduplicated union of synced tokens and static fallback tokens, capped at MAX_TOTAL_APNS_RECIPIENTS.
 */
export function mergeDeviceTokens(
  synced: readonly string[],
  staticFallback: readonly string[],
  maxRecipients = MAX_TOTAL_APNS_RECIPIENTS,
): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];

  for (const token of [...synced, ...staticFallback]) {
    const normalized = canonicalizeDeviceToken(token);
    if (normalized === null || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    merged.push(normalized);
    if (merged.length >= maxRecipients) {
      break;
    }
  }

  return merged;
}

/**
 * Validates an outbound webhook URL: strictly requires https://,
 * rejects embedded userinfo credentials, and rejects URL fragments.
 */
export function validateWebhookUrl(rawUrl: string): URL | null {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.includes("#")) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:") {
    return null;
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return null;
  }

  if (parsed.hash.length > 0) {
    return null;
  }

  return parsed;
}

/**
 * Resolves the official Apple APNs endpoint for production or development/sandbox.
 * Never accepts arbitrary host overrides from environment variables.
 */
export function resolveApnsBaseUrl(env: { APNS_ENVIRONMENT?: string }): string {
  const environment = env.APNS_ENVIRONMENT?.trim().toLowerCase();
  if (environment === "development" || environment === "sandbox") {
    return "https://api.sandbox.push.apple.com";
  }

  return "https://api.push.apple.com";
}

export function extractApnsCredentials(env: {
  APNS_KEY_PEM?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_BUNDLE_ID?: string;
}): ApnsCredentials | null {
  const keyPem = env.APNS_KEY_PEM?.trim() ?? "";
  const keyId = env.APNS_KEY_ID?.trim() ?? "";
  const teamId = env.APNS_TEAM_ID?.trim() ?? "";
  const bundleId = env.APNS_BUNDLE_ID?.trim() ?? "";

  if (!keyPem || !keyId || !teamId || !bundleId) {
    return null;
  }

  return { keyPem, keyId, teamId, bundleId };
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncode(textEncoder.encode(JSON.stringify(value)));
}

/**
 * Decodes a PKCS#8 PEM private key (Apple .p8) to raw DER bytes.
 */
export function decodePkcs8Pem(pem: string): Uint8Array {
  const normalized = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");

  if (normalized.length === 0) {
    throw new Error("Empty PKCS#8 PEM key");
  }

  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Signs an Apple APNs provider authentication JWT (ES256 / P-256) using native Web Crypto.
 * Web Crypto ECDSA produces a raw 64-byte IEEE P1363 (r || s) signature, matching JWS ES256 directly.
 */
export async function signApnsJwt(
  creds: Pick<ApnsCredentials, "keyPem" | "keyId" | "teamId">,
  nowMs = Date.now(),
): Promise<string> {
  const pkcs8Bytes = decodePkcs8Pem(creds.keyPem);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8Bytes,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const header = base64UrlEncodeJson({ alg: "ES256", kid: creds.keyId });
  const payload = base64UrlEncodeJson({
    iss: creds.teamId,
    iat: Math.floor(nowMs / 1000),
  });
  const signingInput = `${header}.${payload}`;

  const signatureBuffer = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    textEncoder.encode(signingInput),
  );

  const signatureB64 = base64UrlEncode(new Uint8Array(signatureBuffer));
  return `${signingInput}.${signatureB64}`;
}

export function buildOutageApnsPayload(instanceId: string, silentForSec: number): ApnsOutagePayload {
  return {
    aps: {
      alert: {
        title: "Triage API Unreachable",
        body: `No heartbeat from ${instanceId} for ${silentForSec}s. Primary infrastructure may be down.`,
      },
      "interruption-level": "critical",
      sound: {
        critical: 1,
        name: "default",
        volume: 1.0,
      },
    },
    source_type: "watchdog",
    severity: "critical",
    watchdog_event: "outage",
    instance_id: instanceId,
  };
}

export function buildRecoveryApnsPayload(instanceId: string): ApnsRecoveryPayload {
  return {
    aps: {
      alert: {
        title: "Triage Recovered",
        body: `Heartbeat restored for ${instanceId}`,
      },
      "interruption-level": "time-sensitive",
      sound: "default",
    },
    source_type: "watchdog",
    severity: "info",
    watchdog_event: "recovery",
    instance_id: instanceId,
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }

      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel();
        break;
      }

      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel();
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return new TextDecoder().decode(combined);
}

function parseApnsErrorReason(bodyText: string): string | null {
  if (!bodyText) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "reason" in parsed &&
      typeof parsed.reason === "string"
    ) {
      return parsed.reason;
    }
  } catch {
    return null;
  }
  return null;
}

export async function sendApnsNotifications(options: {
  baseUrl: string;
  jwt: string;
  bundleId: string;
  tokens: readonly string[];
  payload: ApnsPayload;
  timeoutMs?: number;
  maxConcurrency?: number;
}): Promise<ApnsDispatchResult> {
  const {
    baseUrl,
    jwt,
    bundleId,
    tokens,
    payload,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
    maxConcurrency = MAX_CONCURRENT_APNS_FETCHES,
  } = options;
  const serializedPayload = JSON.stringify(payload);
  const cappedTokens = tokens.slice(0, MAX_TOTAL_APNS_RECIPIENTS);

  let sent = 0;
  let failed = 0;
  const invalidTokens: string[] = [];

  if (cappedTokens.length === 0) {
    return { sent, failed, invalidTokens };
  }

  let nextIndex = 0;
  const workerCount = Math.max(1, Math.min(maxConcurrency, cappedTokens.length));

  const runWorker = async (): Promise<void> => {
    while (true) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      if (currentIndex >= cappedTokens.length) {
        return;
      }

      const token = cappedTokens[currentIndex];
      const controller = new AbortController();
      const timer = setTimeout(
        () => controller.abort(new Error("APNs request timed out")),
        timeoutMs,
      );

      try {
        const response = await fetch(`${baseUrl}/3/device/${token}`, {
          method: "POST",
          redirect: "manual",
          headers: {
            authorization: `bearer ${jwt}`,
            "apns-topic": bundleId,
            "apns-push-type": "alert",
            "apns-priority": "10",
            "content-type": "application/json",
          },
          body: serializedPayload,
          signal: controller.signal,
        });

        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          failed += 1;
          console.warn(
            JSON.stringify({
              event: "apns_redirect_rejected",
              status: response.status,
            }),
          );
          continue;
        }

        if (response.ok) {
          await response.body?.cancel();
          sent += 1;
          continue;
        }

        const errorText = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
        const reason = parseApnsErrorReason(errorText);
        const invalidToken =
          response.status === 410 || (response.status === 400 && reason === "BadDeviceToken");

        failed += 1;
        if (invalidToken) {
          invalidTokens.push(token);
        }

        console.warn(
          JSON.stringify({
            event: "apns_delivery_failed",
            status: response.status,
            reason,
            invalid_token: invalidToken,
          }),
        );
      } catch (error) {
        failed += 1;
        console.error(
          JSON.stringify({
            event: "apns_fetch_error",
            message: error instanceof Error ? error.message : String(error),
          }),
        );
      } finally {
        clearTimeout(timer);
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  return { sent, failed, invalidTokens };
}

export async function sendWebhookNotification(options: {
  url: string;
  kind: "outage" | "recovery";
  instanceId: string;
  silentForSec: number;
  nowMs: number;
  timeoutMs?: number;
}): Promise<WebhookDispatchResult> {
  const {
    url,
    kind,
    instanceId,
    silentForSec,
    nowMs,
    timeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  } = options;

  const validated = validateWebhookUrl(url);
  if (!validated) {
    console.warn(
      JSON.stringify({
        event: "webhook_url_rejected",
        reason: "must_be_clean_https_url",
      }),
    );
    return { ok: false, status: 0 };
  }

  const body = JSON.stringify({
    event: kind === "outage" ? "heartbeat_lost" : "heartbeat_recovered",
    watchdog_event: kind,
    instance_id: instanceId,
    silent_for_seconds: silentForSec,
    timestamp: new Date(nowMs).toISOString(),
  });

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("Webhook request timed out")),
    timeoutMs,
  );
  try {
    const response = await fetch(validated.toString(), {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
      },
      body,
      signal: controller.signal,
    });

    await response.body?.cancel();

    if (response.status >= 300 && response.status < 400) {
      console.warn(
        JSON.stringify({
          event: "webhook_redirect_rejected",
          status: response.status,
        }),
      );
      return { ok: false, status: response.status };
    }

    if (!response.ok) {
      console.warn(
        JSON.stringify({
          event: "webhook_delivery_failed",
          status: response.status,
        }),
      );
    }

    return { ok: response.ok, status: response.status };
  } finally {
    clearTimeout(timer);
  }
}

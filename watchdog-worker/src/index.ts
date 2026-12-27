import { canonicalizeDeviceTokens, MAX_SYNCED_DEVICE_TOKENS } from "./apns";
import { areSecretsIdentical, verifyBearerToken } from "./auth";
import {
  DEFAULT_INSTANCE_ID,
  WatchdogMonitor,
  getConfiguredInstanceId,
  getTimeoutSec,
} from "./monitor";

export { WatchdogMonitor };

const MAX_HEARTBEAT_BODY_BYTES = 64 * 1024;
const MAX_FUTURE_SKEW_SEC = 60;
const MIN_STALE_WINDOW_SEC = 300;
const INSTANCE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      ...extraHeaders,
    },
  });
}

function errorResponse(
  status: number,
  error: string,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse({ error, message }, status, extraHeaders);
}

type BodyReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: "too_large" };

async function readBodyWithLimit(request: Request, maxBytes: number): Promise<BodyReadResult> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number.parseInt(contentLengthHeader.trim(), 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await request.body?.cancel();
      return { ok: false, reason: "too_large" };
    }
  }

  if (!request.body) {
    return { ok: true, text: "" };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel();
        return { ok: false, reason: "too_large" };
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return { ok: true, text: new TextDecoder().decode(combined) };
}

function validateInstanceId(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!INSTANCE_ID_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

async function handleHeartbeat(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Use POST for /v1/heartbeat", {
      allow: "POST",
    });
  }

  if (await areSecretsIdentical(env.WATCHDOG_AUTH_TOKEN, env.WATCHDOG_STATUS_TOKEN)) {
    return errorResponse(
      503,
      "misconfigured_auth",
      "WATCHDOG_AUTH_TOKEN and WATCHDOG_STATUS_TOKEN must be distinct",
    );
  }

  const authorized = await verifyBearerToken(request, env.WATCHDOG_AUTH_TOKEN);
  if (!authorized) {
    return errorResponse(401, "unauthorized", "Missing or invalid Bearer token", {
      "www-authenticate": 'Bearer realm="triage-watchdog"',
    });
  }

  const bodyResult = await readBodyWithLimit(request, MAX_HEARTBEAT_BODY_BYTES);
  if (!bodyResult.ok) {
    return errorResponse(413, "payload_too_large", "Request body exceeds 64 KiB limit");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyResult.text);
  } catch {
    return errorResponse(400, "invalid_json", "Request body must be valid JSON");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return errorResponse(400, "invalid_payload", "Request body must be a JSON object");
  }

  const payload = parsed as Record<string, unknown>;

  const instanceId = validateInstanceId(payload.instance_id);
  if (instanceId === null) {
    return errorResponse(
      400,
      "invalid_instance_id",
      "instance_id must be a non-empty identifier (1-128 characters)",
    );
  }

  const configuredInstanceId = getConfiguredInstanceId(env);
  if (configuredInstanceId.length > 0 && instanceId !== configuredInstanceId) {
    return errorResponse(
      400,
      "instance_id_mismatch",
      "instance_id does not match configured WATCHDOG_INSTANCE_ID",
    );
  }

  const sentAtUnix = payload.sent_at_unix;
  if (typeof sentAtUnix !== "number" || !Number.isInteger(sentAtUnix) || sentAtUnix <= 0) {
    return errorResponse(
      400,
      "invalid_sent_at_unix",
      "sent_at_unix must be a positive integer Unix timestamp in seconds",
    );
  }

  const nowUnix = Math.floor(Date.now() / 1000);
  const timeoutSec = getTimeoutSec(env);
  const maxStaleSec = Math.max(timeoutSec, MIN_STALE_WINDOW_SEC);

  if (sentAtUnix > nowUnix + MAX_FUTURE_SKEW_SEC) {
    return errorResponse(
      400,
      "sent_at_in_future",
      "sent_at_unix exceeds allowed future clock skew",
    );
  }

  if (nowUnix - sentAtUnix > maxStaleSec) {
    return errorResponse(
      400,
      "sent_at_too_stale",
      "sent_at_unix exceeds allowed staleness window",
    );
  }

  let activeIncidents = 0;
  if (payload.active_incidents !== undefined) {
    if (
      typeof payload.active_incidents !== "number" ||
      !Number.isInteger(payload.active_incidents) ||
      payload.active_incidents < 0
    ) {
      return errorResponse(
        400,
        "invalid_active_incidents",
        "active_incidents must be a non-negative integer",
      );
    }
    activeIncidents = payload.active_incidents;
  }

  let apnsDeviceTokens: string[] = [];
  if (payload.apns_device_tokens !== undefined) {
    if (!Array.isArray(payload.apns_device_tokens)) {
      return errorResponse(
        400,
        "invalid_apns_device_tokens",
        "apns_device_tokens must be an array of hex device tokens",
      );
    }
    apnsDeviceTokens = canonicalizeDeviceTokens(
      payload.apns_device_tokens,
      MAX_SYNCED_DEVICE_TOKENS,
    );
  }

  const stub = env.WATCHDOG_MONITOR.getByName(instanceId);
  const result = await stub.recordHeartbeat({
    instanceId,
    sentAtUnix,
    activeIncidents,
    apnsDeviceTokens,
  });

  return jsonResponse(result, 200);
}

async function handleStatus(request: Request, env: Env, url: URL): Promise<Response> {
  if (request.method !== "GET") {
    return errorResponse(405, "method_not_allowed", "Use GET for /v1/status", {
      allow: "GET",
    });
  }

  if (await areSecretsIdentical(env.WATCHDOG_AUTH_TOKEN, env.WATCHDOG_STATUS_TOKEN)) {
    return errorResponse(
      503,
      "misconfigured_auth",
      "WATCHDOG_AUTH_TOKEN and WATCHDOG_STATUS_TOKEN must be distinct",
    );
  }

  if (env.WATCHDOG_STATUS_TOKEN !== undefined) {
    const statusToken = env.WATCHDOG_STATUS_TOKEN.trim();
    if (statusToken.length === 0) {
      return errorResponse(
        503,
        "misconfigured_auth",
        "WATCHDOG_STATUS_TOKEN is configured but blank",
      );
    }

    const authorized = await verifyBearerToken(request, statusToken);
    if (!authorized) {
      return errorResponse(401, "unauthorized", "Missing or invalid status Bearer token", {
        "www-authenticate": 'Bearer realm="triage-watchdog-status"',
      });
    }
  }

  const expectedInstanceId = getConfiguredInstanceId(env) || DEFAULT_INSTANCE_ID;
  const queryInstanceId = url.searchParams.get("instance_id");
  if (queryInstanceId !== null) {
    const validated = validateInstanceId(queryInstanceId);
    if (validated === null) {
      return errorResponse(
        400,
        "invalid_instance_id",
        "instance_id query parameter must be a non-empty identifier",
      );
    }
    if (validated !== expectedInstanceId) {
      return errorResponse(
        400,
        "instance_id_mismatch",
        "instance_id does not match configured WATCHDOG_INSTANCE_ID",
      );
    }
  }

  const stub = env.WATCHDOG_MONITOR.getByName(expectedInstanceId);
  const status = await stub.getStatus(expectedInstanceId);
  return jsonResponse(status, 200);
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    try {
      const url = new URL(request.url);

      if (url.pathname === "/healthz") {
        if (request.method !== "GET") {
          return errorResponse(405, "method_not_allowed", "Use GET for /healthz", {
            allow: "GET",
          });
        }
        return jsonResponse({ status: "ok", service: "triage-watchdog-worker" }, 200);
      }

      if (url.pathname === "/v1/heartbeat") {
        return await handleHeartbeat(request, env);
      }

      if (url.pathname === "/v1/status") {
        return await handleStatus(request, env, url);
      }

      return errorResponse(404, "not_found", "Route not found");
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "unhandled_request_error",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return errorResponse(500, "internal_error", "Internal server error");
    }
  },
} satisfies ExportedHandler<Env>;

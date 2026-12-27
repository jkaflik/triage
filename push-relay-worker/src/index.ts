import {
  ValidationError,
  badRequestResult,
  buildPreparedRequest,
  decodeSendRequest,
  extractApnsCredentials,
  getOrCreateApnsJwt,
  makeSendResult,
  sendPreparedApnsRequest,
  type SendResult,
} from "./apns";
import { resolveAuthMode, verifyBearerToken } from "./auth";
import {
  DEFAULT_RATE_LIMIT_IP_MAX_PER_MIN,
  DEFAULT_RATE_LIMIT_MAX_PER_MIN,
  DeviceRateLimiter,
  parsePositiveInt,
  sha256Hex,
} from "./ratelimit";

export { DeviceRateLimiter };

const MAX_SEND_BODY_BYTES = 16 * 1024;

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
      "x-content-type-options": "nosniff",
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

function sendResultResponse(
  result: SendResult,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(result, status, extraHeaders);
}

function isFlagEnabled(raw: string | undefined): boolean {
  return raw?.trim() === "true";
}

function rateLimiterUnavailableResponse(error: unknown): Response {
  console.error(
    JSON.stringify({
      event: "rate_limiter_error",
      error_name: error instanceof Error ? error.name : typeof error,
    }),
  );
  return sendResultResponse(
    makeSendResult({
      ok: false,
      status_code: 503,
      reason: "RateLimiterUnavailable",
      retryable: true,
    }),
    503,
  );
}

type BodyReadResult =
  | { ok: true; text: string }
  | { ok: false; error: "too_large" | "read_failed" };

async function readBodyWithLimit(request: Request, maxBytes: number): Promise<BodyReadResult> {
  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await request.body?.cancel();
      return { ok: false, error: "too_large" };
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
        return { ok: false, error: "too_large" };
      }

      chunks.push(value);
    }
  } catch {
    return { ok: false, error: "read_failed" };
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

function handleHealthz(env: Env): Response {
  const credentials = extractApnsCredentials(env);
  return jsonResponse(
    {
      status: "ok",
      service: "triage-push-relay-worker",
      apns_configured: credentials !== null,
      auth_mode: resolveAuthMode(env),
    },
    200,
  );
}

async function handleSend(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") {
    return errorResponse(405, "method_not_allowed", "Use POST for /v1/apns/send", {
      allow: "POST",
    });
  }

  const authMode = resolveAuthMode(env);
  if (authMode === "unconfigured") {
    const blankConfigured = env.RELAY_AUTH_TOKEN !== undefined;
    return sendResultResponse(
      makeSendResult({
        ok: false,
        status_code: 503,
        reason: blankConfigured
          ? "RELAY_AUTH_TOKEN is configured but blank"
          : "relay authentication not configured",
      }),
      503,
    );
  }

  if (authMode === "bearer") {
    const authorized = await verifyBearerToken(request, env.RELAY_AUTH_TOKEN);
    if (!authorized) {
      return sendResultResponse(
        makeSendResult({
          ok: false,
          status_code: 401,
          reason: "Unauthorized: missing or invalid Bearer token",
        }),
        401,
        { "www-authenticate": 'Bearer realm="triage-push-relay"' },
      );
    }
  }
  // authMode === "public": unauthenticated self-hosted Triage servers are
  // admitted subject to strict validation and per-device-token rate limiting.

  const credentials = extractApnsCredentials(env);
  if (credentials === null) {
    return sendResultResponse(
      makeSendResult({
        ok: false,
        status_code: 503,
        reason: "APNsNotConfigured",
      }),
      503,
    );
  }

  const bodyResult = await readBodyWithLimit(request, MAX_SEND_BODY_BYTES);
  if (!bodyResult.ok) {
    if (bodyResult.error === "too_large") {
      return sendResultResponse(
        makeSendResult({
          ok: false,
          status_code: 413,
          reason: "RequestEntityTooLarge",
        }),
        413,
      );
    }
    return sendResultResponse(badRequestResult("failed to read request body"), 400);
  }

  let prepared;
  try {
    const decoded = decodeSendRequest(bodyResult.text);
    prepared = buildPreparedRequest(decoded, {
      bundleId: credentials.bundleId,
      defaultEnvironment: env.APNS_DEFAULT_ENVIRONMENT,
      allowCriticalAlerts: isFlagEnabled(env.ALLOW_CRITICAL_ALERTS),
      nowMs: Date.now(),
    });
  } catch (error) {
    if (error instanceof ValidationError) {
      return sendResultResponse(badRequestResult(error.message), 400);
    }
    throw error;
  }

  const tokenHash = await sha256Hex(prepared.deviceToken);
  const maxPerMinute = parsePositiveInt(
    env.RATE_LIMIT_MAX_PER_MIN,
    DEFAULT_RATE_LIMIT_MAX_PER_MIN,
  );

  // Public App Store relay mode gets an aggregate per-client-IP bucket before
  // any per-device DO is touched, so one abusive IP spraying random valid
  // device tokens is stopped before it can spawn thousands of Durable Objects.
  if (authMode === "public") {
    const clientIp = request.headers.get("cf-connecting-ip")?.trim() || "unknown";
    const ipBucketKey = `ip:${await sha256Hex(clientIp)}`;
    const ipMaxPerMinute = parsePositiveInt(
      env.RATE_LIMIT_IP_MAX_PER_MIN,
      DEFAULT_RATE_LIMIT_IP_MAX_PER_MIN,
    );

    let ipRateLimit;
    try {
      const ipStub = env.DEVICE_RATE_LIMITER.getByName(ipBucketKey);
      ipRateLimit = await ipStub.checkAndConsume({
        bucketKey: ipBucketKey,
        maxPerMinute: ipMaxPerMinute,
      });
    } catch (error) {
      return rateLimiterUnavailableResponse(error);
    }

    if (!ipRateLimit.allowed) {
      return sendResultResponse(
        makeSendResult({
          ok: false,
          status_code: 429,
          reason: "TooManyRequests: per-client-IP rate limit exceeded",
          retryable: true,
        }),
        429,
        { "retry-after": String(Math.max(1, ipRateLimit.retryAfterSeconds)) },
      );
    }
  }

  const bucketKey = tokenHash;
  let rateLimit;
  try {
    const stub = env.DEVICE_RATE_LIMITER.getByName(bucketKey);
    rateLimit = await stub.checkAndConsume({ bucketKey, maxPerMinute });
  } catch (error) {
    return rateLimiterUnavailableResponse(error);
  }

  if (!rateLimit.allowed) {
    return sendResultResponse(
      makeSendResult({
        ok: false,
        status_code: 429,
        reason: "TooManyRequests: per-device rate limit exceeded",
        retryable: true,
      }),
      429,
      { "retry-after": String(Math.max(1, rateLimit.retryAfterSeconds)) },
    );
  }

  let jwt: string;
  try {
    jwt = await getOrCreateApnsJwt(credentials, Date.now());
  } catch (error) {
    console.error(
      JSON.stringify({
        event: "apns_sign_error",
        error_name: error instanceof Error ? error.name : typeof error,
      }),
    );
    return sendResultResponse(
      makeSendResult({
        ok: false,
        status_code: 0,
        reason: "SigningError",
        retryable: true,
      }),
      200,
    );
  }

  const result = await sendPreparedApnsRequest({ prepared, jwt });
  return sendResultResponse(result, 200);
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
        return handleHealthz(env);
      }

      if (url.pathname === "/v1/apns/send") {
        return await handleSend(request, env);
      }

      return errorResponse(404, "not_found", "Route not found");
    } catch (error) {
      console.error(
        JSON.stringify({
          event: "unhandled_request_error",
          error_name: error instanceof Error ? error.name : typeof error,
        }),
      );
      return errorResponse(500, "internal_error", "Internal server error");
    }
  },
} satisfies ExportedHandler<Env>;

# triage-push-relay-worker

Stateless Cloudflare Worker APNs push relay for **Triage**, implementing the same `POST /v1/apns/send` `SendRequest` / `SendResult` wire contract as the Go `apns-relay` sidecar.

All APNs payload handling is stateless. The only persistent state is a lightweight SQLite-backed Durable Object (`DeviceRateLimiter`) used solely for rate limiting (hashed device-token buckets and, in public mode, hashed client-IP buckets). Alert content, titles, bodies, raw device tokens, and raw client IPs are never stored.

> **Critical Alerts migration note:** Unlike local `apns-relay` — which sends `interruption-level: "critical"` whenever `push_type: "critical"` is requested — `push-relay-worker` defaults `ALLOW_CRITICAL_ALERTS="false"` and downgrades `critical` pushes to `interruption-level: "time-sensitive"` with the default sound for App Store builds without Apple's Critical Alerts entitlement. If you are migrating an entitled deployment that expects true Critical Alerts, set `ALLOW_CRITICAL_ALERTS="true"` in `wrangler.jsonc` (or the Cloudflare dashboard).

## Privacy & Security by Design

- **Text-only media firewall:** Every raw request is recursively scanned before parsing, and the final serialized APNs JSON payload is scanned again. Both object keys and string values are checked for media fields/keys (`image`, `image_url`, `snapshot`, `thumbnail`, `video`, `clip`, `stream`, `media`, `attachment`, `photo`, `picture`, `jpeg`, `png`, `mp4`, `hls`, `rtsp`, `base64`, etc.) and forbidden URLs/endpoints: `http://`/`https://`, scheme-relative `//host/path`, bare IPv4 and IPv6 literals (with optional ports/paths), generic domain-with-path/port endpoints (`camera.internal/frame`, `nvr.home.arpa:5000`, `host.tld/path`), `www.`, `data:image/`, `blob:`, and media file extensions.
- **Live Activity allowlists:** `content_state` and `attributes` are restricted to explicitly allowlisted flat scalar/text fields (for example `incident_id`, `status`, `activity_state`, `severity`, `title`, `subtitle`, `summary`, `source`, `source_type`, `escalation_step`, `updated_at`, `started_at`, `acknowledged_by`, `is_test`, `alert_count`). Unknown keys, nested objects/arrays, and URL/media-bearing keys or values are rejected with `400`.
- **Fail-closed authentication:** Bearer tokens are verified in constant time via SHA-256 + `crypto.subtle.timingSafeEqual`. If `RELAY_AUTH_TOKEN` is configured blank, or if neither `RELAY_AUTH_TOKEN` nor `RELAY_PUBLIC_MODE=true` is configured, `POST /v1/apns/send` returns `503`.
- **No content logging:** Device tokens, alert titles/subtitles/bodies, `.p8` keys, and auth tokens are never logged. Upstream APNs error reasons are sanitized against an allowlist of official Apple reason strings; unrecognized values are logged only as `"Unknown"`.
- **Hash-only, self-cleaning rate limiting:** Device tokens are hashed with SHA-256 before addressing a `DeviceRateLimiter` Durable Object or writing to SQLite. In public mode, a per-client-IP aggregate bucket hashes `CF-Connecting-IP` and uses an `ip:` namespace prefix before any per-device DO is touched. Raw tokens/IPs never appear in DO names, RPC inputs, or storage. Every update schedules an alarm two minutes after the last activity; `alarm()` deletes expired SQLite state so inactive/bogus-token DOs self-clean.
- **Strict outbound APNs settings:** Only Apple's official endpoints (`api.push.apple.com` / `api.sandbox.push.apple.com`) are used. Requests set `redirect: "manual"` and reject 3xx responses, abort after 10 seconds, and sign ES256 JWTs with native Web Crypto using a per-isolate 50-minute cache.
- **Request bounds:** Bodies are read as a stream with a hard 16 KiB limit (`413` if exceeded), and `device_token` must be 64–200 hex characters before any rate-limiter DO is touched.

## Deployment Architecture (Blood TLS Rule)

`triage-server` (written in Blood) must not perform internet-facing TLS itself. Keep the local Go `apns-relay` sidecar in front of this Worker:

```
triage-server --plain HTTP--> apns-relay (http://127.0.0.1:8091) --audited Go TLS--> push-relay-worker --> Apple APNs
```

- `triage-server` continues talking plain HTTP to local `apns-relay` (`TRIAGE_APNS_RELAY_URL=http://127.0.0.1:8091`); `TRIAGE_APNS_RELAY_AUTH_TOKEN` matches the local sidecar's `APNS_RELAY_AUTH_TOKEN`. **Do not** point `TRIAGE_APNS_RELAY_URL` directly at an `https://` Worker URL (such as `https://triage-push-relay.<subdomain>.workers.dev`).
- `apns-relay` continues to host `/v1/oidc/*`, `/v1/sms/relay`, and `/v1/watchdog/heartbeat`. To forward APNs sends to this Worker over Go's audited TLS client, configure `apns-relay` with:
  ```bash
  APNS_UPSTREAM_RELAY_URL=https://triage-push-relay.<subdomain>.workers.dev
  APNS_UPSTREAM_RELAY_TOKEN=<RELAY_AUTH_TOKEN>   # Private Bearer mode only; omit in public mode
  ```
- Self-hosted deployments using the App Store Triage app do not need a local Apple `.p8` signing key (`APNS_KEY_PATH` / `APNS_KEY_PEM`, `APNS_KEY_ID`, `APNS_TEAM_ID`) when using `APNS_UPSTREAM_RELAY_URL`; the `.p8` key and identifiers live only as Worker secrets.

## Deployment Modes

### App Store Public Relay Mode

For self-hosted Triage servers that cannot ship a private APNs `.p8` key (for example, App Store client deployments), set `RELAY_PUBLIC_MODE` to `"true"` in `wrangler.jsonc` (or in the Cloudflare dashboard) and leave `RELAY_AUTH_TOKEN` unset:

```jsonc
"vars": {
  "RELAY_PUBLIC_MODE": "true",
  "APNS_DEFAULT_ENVIRONMENT": "production",
  "RATE_LIMIT_MAX_PER_MIN": "30",
  "RATE_LIMIT_IP_MAX_PER_MIN": "120",
  "ALLOW_CRITICAL_ALERTS": "false"
}
```

Configure the local sidecar with `APNS_UPSTREAM_RELAY_URL` (no `APNS_UPSTREAM_RELAY_TOKEN` needed in public mode). Worker requests remain protected by strict hex token validation, the media firewall, the 16 KiB cap, per-device-token rate limiting, and aggregate per-client-IP rate limiting (`429` + `Retry-After`).

Keep `ALLOW_CRITICAL_ALERTS` at `"false"` unless the app's provisioning profile includes Apple's Critical Alerts entitlement. With `"false"`, `push_type: "critical"` gracefully degrades to `interruption-level: "time-sensitive"` with the default sound, so App Store builds still deliver loud alerts instead of failing. See the migration note at the top if you are moving an entitled deployment from local `apns-relay`.

### Private Bearer Token Mode (default)

This is the default and fail-closed configuration (`RELAY_PUBLIC_MODE: "false"`). Configure `RELAY_AUTH_TOKEN` via `wrangler secret put`, then set the same value as `APNS_UPSTREAM_RELAY_TOKEN` on the local `apns-relay` sidecar that forwards to this Worker. `triage-server` still authenticates only to the local sidecar via `APNS_RELAY_AUTH_TOKEN` / `TRIAGE_APNS_RELAY_AUTH_TOKEN`. Requests to the Worker must carry `Authorization: Bearer <RELAY_AUTH_TOKEN>`.

## Quick Deploy (2 Steps)

Prerequisites: Node.js 22.19+, `pnpm` (or `npm`), and an authenticated Wrangler session (`npx wrangler login`).

### 1. Configure Secrets

```bash
cd push-relay-worker
pnpm install

# Required in the Worker: Apple APNs token key (.p8) and identifiers
npx wrangler secret put APNS_KEY_PEM < /path/to/AuthKey_EXAMPLE123.p8
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_TEAM_ID
npx wrangler secret put APNS_BUNDLE_ID

# Private Bearer Token mode only (omit in App Store Public Relay mode)
npx wrangler secret put RELAY_AUTH_TOKEN
```

### 2. Deploy to Cloudflare Workers

```bash
npx wrangler deploy
```

Then configure the local `apns-relay` sidecar with `APNS_UPSTREAM_RELAY_URL=https://triage-push-relay.<subdomain>.workers.dev` (and `APNS_UPSTREAM_RELAY_TOKEN` in Private Bearer mode). Keep `triage-server` pointed at plain HTTP `http://127.0.0.1:8091`; do not point `TRIAGE_APNS_RELAY_URL` directly at the Worker.

## HTTP Contract

### `GET /healthz` (public)

Returns `200 OK` with `Cache-Control: no-store`:

```json
{
  "status": "ok",
  "service": "triage-push-relay-worker",
  "apns_configured": true,
  "auth_mode": "bearer"
}
```

`auth_mode` is `"bearer"`, `"public"`, or `"unconfigured"`.

### `POST /v1/apns/send`

Accepts the Triage `SendRequest` JSON contract:

```json
{
  "device_token": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "push_type": "alert",
  "environment": "production",
  "title": "Incident alert",
  "subtitle": "Optional subtitle",
  "body": "Something needs attention",
  "incident_id": "inc_123",
  "device_id": "device-123",
  "source_type": "alertmanager",
  "severity": "high",
  "is_test": false,
  "escalation_step": 1,
  "interruption_level": "time-sensitive"
}
```

- `device_token` also accepts `apns_token` / `token` aliases and must be 64–200 hex characters (canonicalized lowercase). Malformed tokens are rejected with `400` before any Durable Object is touched.
- `push_type` is **required**; missing or blank values return `400` with `reason: "BadRequest: push_type is required"` (matching Go `apns-relay`). Supported values are `"alert"`, `"critical"`, and `"liveactivity"`.
- `environment` accepts `"production"`, `"sandbox"` / `"development"`; empty uses `APNS_DEFAULT_ENVIRONMENT`. Unknown values return `400`.
- `liveactivity` accepts `event` (`start` | `update` | `end`), `content_state`, `timestamp`, and for `start` also `attributes_type` + `attributes`, using topic `<APNS_BUNDLE_ID>.push-type.liveactivity`. `content_state` and `attributes` accept only the allowlisted flat scalar/text fields; unknown keys or nested objects are rejected with `400`.
- Responses use the shared `SendResult` shape:

```json
{
  "ok": true,
  "status_code": 200,
  "apns_id": "00000000-1111-2222-3333-444444444444",
  "reason": "",
  "retryable": false,
  "invalid_token": false
}
```

`invalid_token` is `true` **only** when Apple's returned `reason` is `"BadDeviceToken"`, `"Unregistered"`, or `"DeviceTokenNotForTopic"` (matching Go `apns-relay`). HTTP `410` with a missing or unrecognized reason is not classified as an invalid token, so a valid Triage device is never falsely deleted. `retryable` is `true` for `429`, `5xx`, retryable Apple reasons, and transport timeouts (`status_code: 0`).

Relay-level HTTP statuses: `400` validation/media-firewall errors, `401` invalid Bearer token, `413` body over 16 KiB, `429` per-device or per-client-IP rate limit (with `Retry-After`), and `503` when relay auth or APNs credentials are not configured. APNs delivery outcomes are returned as HTTP `200` with the structured `SendResult`, matching the Go `apns-relay` contract.

## Configuration

Non-secret defaults in `wrangler.jsonc` (`vars`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `RELAY_PUBLIC_MODE` | `"false"` | `"true"` enables unauthenticated public relay mode with per-device and per-client-IP rate limiting |
| `APNS_DEFAULT_ENVIRONMENT` | `"production"` | Default APNs environment when a request omits `environment` |
| `RATE_LIMIT_MAX_PER_MIN` | `"30"` | Per-device-token fixed-window limit (60 seconds) |
| `RATE_LIMIT_IP_MAX_PER_MIN` | `"120"` | Public-mode aggregate per-client-IP fixed-window limit (60 seconds, hashed `CF-Connecting-IP`) |
| `ALLOW_CRITICAL_ALERTS` | `"false"` | `"true"` sends Critical Alerts sound/level; `"false"` degrades `critical` to `time-sensitive` + default sound |

Secrets (configured via `wrangler secret put`, never committed):

| Secret | Required | Purpose |
| --- | --- | --- |
| `APNS_KEY_PEM` | Yes | PKCS#8 `.p8` private key PEM for ES256 APNs JWT signing |
| `APNS_KEY_ID` | Yes | 10-character Apple APNs Key ID |
| `APNS_TEAM_ID` | Yes | 10-character Apple Developer Team ID |
| `APNS_BUNDLE_ID` | Yes | iOS bundle identifier (`apns-topic`) |
| `RELAY_AUTH_TOKEN` | Private mode only | Bearer token required when `RELAY_PUBLIC_MODE !== "true"` |

## Local Development & Verification

```bash
pnpm install
pnpm run typecheck
pnpm test
pnpm run cf-typegen
npx wrangler deploy --dry-run
```

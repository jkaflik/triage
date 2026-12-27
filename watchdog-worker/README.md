# triage-watchdog-worker

External Dead Man's Switch for **Triage** built on Cloudflare Workers and a SQLite-backed Durable Object (`WatchdogMonitor`).

While your primary Triage instance is healthy, each incoming heartbeat resets the Durable Object alarm (`setAlarm(now + timeout)`), so **zero polling or cron triggers run while healthy**. If heartbeats stop arriving past the configured timeout, the Durable Object alarm fires, transitions state to `ALERTING`, signs an ES256 APNs JWT using native Web Crypto, dispatches text-only Apple Critical Alerts directly to APNs (and/or an optional HTTPS webhook), and schedules repeating alerts until heartbeats resume.

## Privacy & Security by Design

- **Text-only notifications:** Outbound APNs and webhook payloads contain only status text, instance identifier, and silence duration — never camera media, snapshots, or incident details.
- **Constant-time authentication:** Bearer tokens are verified via SHA-256 + `crypto.subtle.timingSafeEqual`. `POST /v1/heartbeat` always fails closed (`401`) if `WATCHDOG_AUTH_TOKEN` is unset.
- **Strict token separation:** `GET /v1/status` is optionally protected by `WATCHDOG_STATUS_TOKEN` (must be distinct from `WATCHDOG_AUTH_TOKEN`; identical or blank configured values fail closed with `503`). When `WATCHDOG_STATUS_TOKEN` is unset, `/v1/status` returns only non-sensitive liveness metadata for the configured `WATCHDOG_INSTANCE_ID`.
- **Token preservation guardrail:** If a heartbeat omits `apns_device_tokens` or sends an empty/malformed list, previously synced device tokens are preserved in SQLite so an empty-DB restart never wipes alerting targets.
- **Automatic invalid-token pruning:** Tokens rejected by APNs with `410 Unregistered` or `400 BadDeviceToken` are automatically removed from synced state (guarded by a monotonic sync generation so stale responses never clobber fresh tokens).
- **Bounded fan-out & strict outbound origins:** APNs requests target only Apple's official endpoints (`api.push.apple.com` / `api.sandbox.push.apple.com`), webhooks strictly require clean `https://` URLs (no userinfo or fragments), HTTP 3xx redirects are never followed (`redirect: "manual"`), and combined unique APNs recipients are capped at **32 devices** (up to 16 synced + static fallback) dispatched with bounded concurrency (max 6 in-flight fetches) to stay well within Cloudflare Workers Free's 50-subrequest limit.

## Quick Deploy (2 Steps)

Prerequisites: Node.js 22.19+, `pnpm` (or `npm`), and an authenticated Wrangler session (`npx wrangler login`).

### 1. Configure Secrets

```bash
cd watchdog-worker
pnpm install

# Required: shared Bearer token sent by your Triage instance
npx wrangler secret put WATCHDOG_AUTH_TOKEN

# Optional: protect GET /v1/status with a dedicated Bearer token
npx wrangler secret put WATCHDOG_STATUS_TOKEN

# Optional: direct Apple APNs Critical Alerts (ES256 .p8 private key)
npx wrangler secret put APNS_KEY_PEM < /path/to/AuthKey_EXAMPLE123.p8
npx wrangler secret put APNS_KEY_ID
npx wrangler secret put APNS_TEAM_ID
npx wrangler secret put APNS_BUNDLE_ID
npx wrangler secret put APNS_DEVICE_TOKENS   # Optional static fallback comma-separated hex tokens

# Optional: generic HTTPS webhook fallback
npx wrangler secret put WEBHOOK_URL
```

### 2. Deploy to Cloudflare Workers

```bash
npx wrangler deploy
```

Point your Triage instance heartbeat target to `https://triage-watchdog-worker.example.workers.dev/v1/heartbeat` (or your custom domain) with `Authorization: Bearer <WATCHDOG_AUTH_TOKEN>`.

## HTTP Contract

### `GET /healthz` (public)

Returns `200 OK` with `Cache-Control: no-store`:

```json
{
  "status": "ok",
  "service": "triage-watchdog-worker"
}
```

### `POST /v1/heartbeat`

Requires `Authorization: Bearer <WATCHDOG_AUTH_TOKEN>`. Enforces a 64 KiB body limit (`413`), `instance_id` match when `WATCHDOG_INSTANCE_ID` is set (`400`), and `sent_at_unix` clock skew bounds (`400`: not more than 60s in the future, not older than `max(timeout, 300s)`).

Request:

```json
{
  "instance_id": "primary",
  "sent_at_unix": 1767200000,
  "active_incidents": 0,
  "apns_device_tokens": ["0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"]
}
```

Response (`200 OK`):

```json
{
  "status": "accepted",
  "instance_id": "primary",
  "monitor_state": "HEALTHY",
  "last_heartbeat_unix": 1767200000
}
```

### `GET /v1/status`

Optional query parameter: `?instance_id=primary` (defaults to `WATCHDOG_INSTANCE_ID` or `"primary"`; mismatched values are rejected with `400` to prevent arbitrary Durable Object creation). If `WATCHDOG_STATUS_TOKEN` is configured, requires `Authorization: Bearer <WATCHDOG_STATUS_TOKEN>`.

Response (`200 OK`, `Cache-Control: no-store`):

```json
{
  "status": "healthy",
  "monitor_state": "HEALTHY",
  "instance_id": "primary",
  "last_heartbeat_unix": 1767200000,
  "seconds_since_heartbeat": 14,
  "timeout_sec": 120
}
```

Before the first heartbeat arrives, `status` is `"waiting"`, `monitor_state` is `"PENDING_FIRST_HEARTBEAT"`, `last_heartbeat_unix` is `0`, and `seconds_since_heartbeat` is `null`.

## Configuration

Non-secret defaults live in `wrangler.jsonc` (`vars`):

| Variable | Default | Purpose |
| --- | --- | --- |
| `WATCHDOG_INSTANCE_ID` | `"primary"` | Expected `instance_id` for `/v1/heartbeat` and default for `/v1/status` |
| `WATCHDOG_TIMEOUT_SEC` | `"120"` | Silence threshold in seconds before alerting |
| `WATCHDOG_REPEAT_INTERVAL_SEC` | `"900"` | Repeat outage alert interval in seconds (15 min) |
| `APNS_ENVIRONMENT` | `"production"` | `"production"` (`api.push.apple.com`) or `"development"` (`api.sandbox.push.apple.com`) |

Secrets (configured via `wrangler secret put`, never committed):

| Secret | Required | Purpose |
| --- | --- | --- |
| `WATCHDOG_AUTH_TOKEN` | Yes | Bearer token authenticating `POST /v1/heartbeat` |
| `WATCHDOG_STATUS_TOKEN` | No | Optional Bearer token protecting `GET /v1/status` |
| `APNS_KEY_PEM` | No* | PKCS#8 `.p8` private key PEM for APNs ES256 JWT signing |
| `APNS_KEY_ID` | No* | 10-character Apple APNs Key ID |
| `APNS_TEAM_ID` | No* | 10-character Apple Developer Team ID |
| `APNS_BUNDLE_ID` | No* | iOS bundle identifier (`apns-topic`) |
| `APNS_DEVICE_TOKENS` | No | Comma-separated fallback hex APNs device tokens |
| `WEBHOOK_URL` | No | HTTPS webhook URL receiving outage/recovery JSON events |

\*All four `APNS_*` credential secrets are required to enable direct APNs notifications.

## Local Development & Verification

```bash
pnpm run typecheck
pnpm test
pnpm run cf-typegen
npx wrangler deploy --dry-run
```

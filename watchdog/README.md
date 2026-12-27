# triage-watchdog

External Dead Man's Switch for Triage. It receives minimal, authenticated heartbeats from a Triage instance and raises outbound alerts when heartbeats disappear.

The watchdog is intentionally small, standard-library-only Go, and carries no camera media or incident contents. APNs and webhook notifications contain only text and timing metadata.

## State machine

```text
PENDING_FIRST_HEARTBEAT --(startup grace expired)--> ALERTING
PENDING_FIRST_HEARTBEAT --(heartbeat received)----> HEALTHY
HEALTHY --(timeout, default 90s)------------------> ALERTING
ALERTING --(repeat every 15m)---------------------> ALERTING
ALERTING --(heartbeat received)-------------------> RECOVERED -> HEALTHY
```

- `WATCHDOG_STARTUP_GRACE` (default `120s`) prevents a fresh deployment from alerting before the first heartbeat can arrive.
- `WATCHDOG_TIMEOUT` (default `90s`) is the maximum silence after a heartbeat.
- `WATCHDOG_REPEAT_INTERVAL` (default `15m`) controls repeat alerts while the instance stays silent.
- A heartbeat received while `ALERTING` enqueues a recovery notification and returns to `HEALTHY`.
- When `WATCHDOG_INSTANCE_ID` is set, heartbeats with a different `instance_id` are rejected with HTTP 400.
- Heartbeat `sent_at_unix` timestamps must be no older than `max(WATCHDOG_TIMEOUT, 5m)`, no more than 60s in the future, and not older than the last accepted heartbeat timestamp.
- Outbound notifications are delivered asynchronously by a bounded worker queue with service-owned timeouts. Slow notifier calls never block incoming heartbeats, client disconnects never cancel recovery notices, and `Shutdown` drains queued notifications.

## HTTP API

- `POST /v1/heartbeat` — requires `Authorization: Bearer $WATCHDOG_AUTH_TOKEN`.

  ```json
  {
    "instance_id": "primary",
    "sent_at_unix": 1735300000,
    "active_incidents": 0,
    "apns_device_tokens": ["..."]
  }
  ```

  `apns_device_tokens` is optional and accepted for compatibility with `triage-server`; the watchdog does not store or expose it.

- `GET /v1/status` — requires `Authorization: Bearer $WATCHDOG_STATUS_TOKEN` when `WATCHDOG_STATUS_TOKEN` is set; otherwise publicly readable. Returns `{ "status": "healthy|alerting|waiting", "monitor_state": "...", "instance_id": "...", "last_heartbeat_unix": 0, "seconds_since_heartbeat": null, "timeout_sec": 90 }` with `Cache-Control: no-store`.
- `GET /healthz` — `{ "status": "ok", "service": "triage-watchdog", "monitor_state": "...", "last_heartbeat_unix": 0, "seconds_since_heartbeat": 0 }`.
- `GET /metrics` — Prometheus text exposition for heartbeats, alerts, recoveries, monitor state, heartbeat age, and per-notifier delivery/retry statistics.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `WATCHDOG_ADDR` | `:8092` | HTTP listen address |
| `WATCHDOG_AUTH_TOKEN` | _(empty, fail closed)_ | Bearer token for heartbeats |
| `WATCHDOG_STATUS_TOKEN` | _(empty, public)_ | Optional Bearer token protecting `GET /v1/status` |
| `WATCHDOG_INSTANCE_ID` | _(unset)_ | Optional instance label; when set, mismatched heartbeat `instance_id` values are rejected |
| `WATCHDOG_TIMEOUT` | `90s` | Silence before alerting |
| `WATCHDOG_CHECK_INTERVAL` | `5s` | Monitor evaluation period |
| `WATCHDOG_STARTUP_GRACE` | `120s` | Grace period before the first heartbeat |
| `WATCHDOG_REPEAT_INTERVAL` | `15m` | Repeat alert period while silent |
| `WATCHDOG_NOTIFY_TIMEOUT` | `10s` | Per-request outbound timeout |
| `WATCHDOG_NOTIFY_RETRIES` | `1` | Additional attempts per notifier per event |
| `WATCHDOG_NOTIFY_RETRY_BACKOFF` | `250ms` | Delay between attempts |
| `WATCHDOG_APNS_RELAY_URL` | _(empty)_ | Base URL of `apns-relay`; `/v1/apns/send` is appended |
| `WATCHDOG_APNS_DEVICE_TOKENS` | _(empty)_ | Comma/whitespace-separated APNs device tokens |
| `WATCHDOG_APNS_RELAY_TOKEN` | _(empty)_ | Optional Bearer token for `apns-relay` |
| `WATCHDOG_WEBHOOK_URL` | _(empty)_ | Generic webhook endpoint |
| `WATCHDOG_WEBHOOK_TOKEN` | _(empty)_ | Optional Bearer token for the webhook |

### APNs relay payload

One `POST $WATCHDOG_APNS_RELAY_URL/v1/apns/send` request is sent per configured device token. Each request uses the single `device_token` field, integer Unix-seconds `timestamp`, `push_type` (`"critical"` on loss/repeats, `"alert"` on recovery), `interruption_level` (`"critical"` / `"time-sensitive"`), `title`, `body`, `incident_id`, `severity`, and `is_test: false`; no media or URLs are included. The relay JSON response (`ok`, `status_code`, `reason`, `retryable`, `invalid_token`) is decoded per device; only retryable errors and transport/5xx failures are retried, while `invalid_token` and other permanent failures are not. Failures are aggregated per device without leaking full device tokens.

### Webhook payload

```json
{
  "event": "heartbeat_lost",
  "instance_id": "primary",
  "silent_for_seconds": 90,
  "timestamp": "2026-12-27T12:00:00Z"
}
```

`event` is either `heartbeat_lost` or `heartbeat_recovered`. All configured notifiers receive each event independently, with independent retry and error statistics.

## Development

```sh
go vet ./...
go test -race -v ./...
```

A generic Helm chart lives in `deploy/chart/triage-watchdog`.

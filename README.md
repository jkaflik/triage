# Triage

Self-hosted, open-source incident response and escalation platform inspired by [incident.io](https://incident.io), built in [Blood](https://github.com/anomalyco/blood) with a native iOS app, Web console, MCP interface, and offline-capable Hardware SMS fallback.

## Highlights

- **Source-agnostic core (`SourceAdapter`)** — Normalizes incoming signals (`TRIGGER`, `UPDATE`, `CLEAR`, `SUPPRESS`) and drives two-way lifecycle callbacks (`on_ack`, `on_false_alarm`, `on_resolve`).
  - Built-in adapters planned: **Prometheus Alertmanager** (webhook, fingerprint deduplication, Silence management) and **Frigate NVR** (MQTT/REST correlation, optional alarm panel integration, local live camera proxy).
- **Configurable escalation engine** — Rule-based routing and multi-step escalation paths (`ios_push` → `ios_critical` → `hardware_sms`) with persistent schedules and automatic cancellation SMS on false alarms.
- **Native iOS app (`ios/`)** — Direct APNs delivery (`time-sensitive` and Critical Alerts that bypass Silent/Focus modes), lock-screen actions, Live Activities, and local-only camera viewing.
- **Offline Hardware SMS fallback** — Local LTE/2G gateway support (HTTP HiLink / AT modems) with two-way SMS ACK so critical alerts still reach responders when internet connectivity is down.
- **Unified HTTP + MCP API** — Every business operation is registered once and served over both `/api/*` and `/mcp` with identical validation, scopes, idempotency, and audit logging.
- **Privacy by design** — Outbound APNs and SMS payloads contain text only; camera snapshots and live streams never leave your private network.

## Repository Structure

```text
triage/
├── backend/       # Blood 0.0.25 workspace (core domain, bsqlite store, HTTP+MCP server)
├── apns-relay/    # Minimal Go localhost sidecar for Apple APNs (HTTP/2 + TLS + ES256 JWT)
├── watchdog/      # External Dead Man's Switch monitor (Go)
├── web/           # Web management console (React 19 + Vite + Tailwind v4 + shadcn/ui)
├── ios/           # Native SwiftUI iOS application
└── deploy/        # Generic Dockerfiles and Helm chart (deploy/chart/triage)
```

## Development

### Backend (Blood 0.0.25)

```sh
cd backend
blood check
blood test
blood lint
blood run triage.server.main
```

### Sidecars (Go)

```sh
cd apns-relay && go test -race ./...
cd watchdog && go test -race ./...
```

### Helm Chart

```sh
helm lint deploy/chart/triage
```

## License

MIT — see [LICENSE](LICENSE).

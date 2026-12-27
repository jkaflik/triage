# Triage

Self-hosted, open-source incident response and escalation platform inspired by [incident.io](https://incident.io), built in [Blood](https://github.com/anomalyco/blood) with a native iOS app, Web console, MCP interface, and offline-capable Hardware SMS fallback.

## Highlights

- **Source-agnostic core (`SourceAdapter`)** — Normalizes incoming signals (`TRIGGER`, `UPDATE`, `CLEAR`, `SUPPRESS`) and drives two-way lifecycle callbacks (`on_ack`, `on_false_alarm`, `on_resolve`).
  - Built-in adapters: **Prometheus Alertmanager** (v4 webhook, fingerprint deduplication, Silence management) and **Frigate NVR** (MQTT/HTTP correlation, optional alarm panel fail-safe cache, authenticated local camera snapshot/stream proxy).
- **Configurable escalation engine** — Rule-based routing and multi-step escalation paths (`ios_push` → `ios_critical` → `hardware_sms`) with persistent schedules, crash-safe recovery, and automatic cancellation SMS on false alarms.
- **Native iOS app (`ios/`)** — Direct APNs delivery (`time-sensitive` and Critical Alerts that bypass Silent/Focus modes), lock-screen actions, Live Activities, OIDC PKCE login, and local-only camera viewing.
- **Offline Hardware SMS fallback** — Local LTE/2G gateway support (HTTP HiLink / AT modems) with two-way SMS ACK and hard `test_redirect_phone` drill isolation so critical alerts still reach responders when internet connectivity is down.
- **Unified HTTP + MCP API with OIDC & OAuth 2.1 DCR** — Every business operation is registered once (`OperationRegistry`) and served over both `/api/*` and `/mcp` with identical validation, scopes, actor-scoped idempotency, and audit logging. Supports OIDC (verified via audited Go JWKS relay) and MCP OAuth 2.1 Dynamic Client Registration (RFC 9728 / RFC 8414 / RFC 7591 + PKCE S256).
- **Privacy by design** — Outbound APNs and SMS payloads contain text only; camera snapshots and live streams never leave your private network.

## Repository Structure

```text
triage/
├── api/           # Blood 0.0.25 workspace (core domain, bsqlite store, HTTP+MCP server)
├── apns-relay/    # Minimal Go localhost sidecar for Apple APNs (HTTP/2+ES256) & OIDC JWKS verification
├── watchdog/      # External Dead Man's Switch monitor (Go)
├── web/           # Web management console (React 19 + Vite + Tailwind v4 + shadcn/ui)
├── ios/           # Native SwiftUI iOS application (SwiftPM packages + XcodeGen project)
└── deploy/        # Generic Dockerfiles and Helm charts (triage + triage-watchdog)
```

## Development

### API (Blood 0.0.25)

```sh
cd api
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

### Web Console

```sh
cd web
pnpm install --frozen-lockfile
pnpm test
pnpm typecheck
pnpm dev
```

### iOS (SwiftPM)

```sh
cd ios
swift test
```

### Helm Charts

```sh
helm lint deploy/chart/triage
helm lint deploy/chart/triage-watchdog
```

## License

MIT — see [LICENSE](LICENSE).

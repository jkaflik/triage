<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/logo-light.svg" />
    <img src="docs/assets/logo-light.svg" alt="Triage" height="56" />
  </picture>
</p>

<p align="center">
  <strong>Self-hosted, open-source incident response and escalation platform.</strong><br />
  Inspired by <a href="https://incident.io">incident.io</a> — built in <a href="https://github.com/anomalyco/blood">Blood</a> with a native SwiftUI iOS app, React Web console, unified HTTP + MCP API, and offline-capable Hardware SMS fallback.
</p>

<p align="center">
  <img src="docs/screenshots/hero.png" alt="Triage Web Console and Native iOS App" width="100%" />
</p>

## Highlights

- **[Intelligent triage preview](docs/intelligent-triage.md)** — Replay alert cascades, inspect simulated pages in Web and iOS, and test grouping changes against historical Kubernetes placement. Production delivery remains unchanged.
- **Source-agnostic core (`SourceAdapter`)** — Normalizes incoming signals (`TRIGGER`, `UPDATE`, `CLEAR`, `SUPPRESS`) and drives two-way lifecycle callbacks (`on_ack`, `on_false_alarm`, `on_resolve`).
  - **Prometheus Alertmanager** — v4 webhook ingestion, fingerprint deduplication, Silence management, and integrated **PromQL chart & table context** queried directly against your local Prometheus.
  - **Frigate NVR** — MQTT/HTTP event correlation, optional alarm panel fail-safe cache, and authenticated local camera snapshot/live MJPEG proxy.
  - **ClickHouse & Scheduled Source Monitors** — Read-only SQL monitors (`rows` and `threshold` evaluation modes) with configurable hysteresis (`for_consecutive` / `clear_after_misses`), dry-run preview, schema autocomplete, and incident row snapshots.
- **Configurable escalation engine** — Rule-based routing and multi-step escalation paths (`iOS Push` → `iOS Critical Alert` → `Hardware SMS`) with persistent schedules, crash-safe recovery, and automatic cancellation SMS on false alarms.
- **Native iOS app (`ios/`)** — Direct APNs delivery (`time-sensitive` and Critical Alerts that bypass Silent/Focus modes), lock-screen actions, Live Activities, Swift Charts PromQL view, OIDC PKCE login, and local-only camera viewing.
- **Offline Hardware SMS fallback** — Local LTE/2G gateway support (HTTP HiLink / AT modems) with two-way SMS ACK and hard `test_redirect_phone` drill isolation so critical alerts still reach responders when internet connectivity is down.
- **Unified HTTP + MCP API with OIDC & OAuth 2.1 DCR** — Every business operation is registered once (`OperationRegistry`) and served identically over `/api/*` and `/mcp` with shared validation, scopes, actor-scoped idempotency, and audit logging (RFC 9728 / RFC 8414 / RFC 7591 + PKCE S256).
- **Bundled Agent Skill (`skills/triage/`)** — Teaches coding and operations agents to reach for Triage first when asked about alerts, incidents, silences, source health, ClickHouse monitors, or escalation configuration.
- **Privacy by design** — Outbound APNs and SMS payloads contain text only; camera snapshots and live streams never leave your private network.

## Agent Skill

Triage ships with an [Agent Skill](skills/triage/SKILL.md) that optimizes how AI agents (OpenCode, Claude Code, Codex, Cursor, and other MCP/Skills clients) work with Triage:

- **Reach for Triage first** whenever asked about active/past alerts, incidents, pages, silences, false alarms, or alert source configuration.
- **Structured incident playbooks** covering `status` vs `activity_state` (`Live`/`Quiet`), `resolve` vs `mark_false_alarm`, idempotent commands, and Alertmanager/Frigate/ClickHouse context.
- **Source, monitor, and routing administration** with exact schemas for ClickHouse monitors, routing rules, escalation paths, text-only templates, and safe `dry_run` simulator drills.

Install the skill with the Skills CLI:

```sh
npx skills add jkaflik/triage
```

Connect your agent's MCP client to your Triage server's Streamable HTTP endpoint (`https://triage.example.com/mcp`) using OAuth 2.1 Dynamic Client Registration or a scoped Bearer token. See [skills/triage/SKILL.md](skills/triage/SKILL.md), [skills/triage/references/operations.md](skills/triage/references/operations.md), and [skills/triage/references/sources-and-routing.md](skills/triage/references/sources-and-routing.md).

## Screenshots

### Web Console

| Incident Console | Alertmanager PromQL Chart |
| :---: | :---: |
| ![Incident Console](docs/screenshots/web-incidents.png) | ![Alertmanager PromQL Chart](docs/screenshots/web-incident-promql.png) |
| **Frigate Security Incident & Local Camera** | **Escalation Paths** |
| ![Frigate Security Incident](docs/screenshots/web-incident-frigate.png) | ![Escalation Paths](docs/screenshots/web-escalations.png) |

### Native iOS App

| Incident List | Alertmanager PromQL (Swift Charts) | Frigate Security & Camera |
| :---: | :---: | :---: |
| <img src="docs/screenshots/ios-incidents.png" alt="iOS Incident List" width="260" /> | <img src="docs/screenshots/ios-incident-promql.png" alt="iOS Alertmanager PromQL" width="260" /> | <img src="docs/screenshots/ios-incident-frigate.png" alt="iOS Frigate Incident" width="260" /> |

## Repository Structure

```text
triage/
├── api/           # Blood 0.0.28 workspace (core domain, bsqlite store, HTTP+MCP server)
├── apns-relay/    # Minimal Go localhost sidecar for Apple APNs (HTTP/2+ES256) & OIDC JWKS verification
├── watchdog/      # External Dead Man's Switch monitor (Go)
├── web/           # Web management console (React 19 + Vite + Tailwind v4 + shadcn/ui)
├── ios/           # Native SwiftUI iOS application (SwiftPM packages + XcodeGen project)
├── deploy/        # Generic Dockerfiles and Helm charts (triage + triage-watchdog)
├── skills/        # Bundled Agent Skill (`skills/triage/SKILL.md`) for MCP & HTTP workflows
├── scripts/       # Reproducible tooling (including README screenshot generator)
└── docs/          # Brand assets and generated README screenshots
```

## Development

### API (Blood 0.0.28)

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

### Regenerating README Screenshots

All screenshots are generated reproducibly against a local mock Triage server using synthetic data (no backend or private deployment required):

```sh
./scripts/generate-screenshots.sh          # Web + iOS Simulator + Hero composite
./scripts/generate-screenshots.sh --web    # Web console only (requires Node 22+ and Chrome/Chromium)
./scripts/generate-screenshots.sh --ios    # iOS Simulator only (requires Xcode and XcodeGen)
./scripts/generate-screenshots.sh --hero   # Recompose hero.png from existing captures
```

## License

MIT — see [LICENSE](LICENSE).

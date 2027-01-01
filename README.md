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

- **[Intelligent triage](docs/intelligent-triage.md)** — Alerts caused by a lost Kubernetes node page once, while Critical alerts always page on their own. Replay past alert cascades in the Web console and see what would have paged.
- **Source-agnostic core (`SourceAdapter`)** — Normalizes incoming signals (`TRIGGER`, `UPDATE`, `CLEAR`, `SUPPRESS`) and drives two-way lifecycle callbacks (`on_ack`, `on_false_alarm`, `on_resolve`).
  - **Prometheus Alertmanager** — v4 webhook ingestion, fingerprint deduplication, Silence management, and integrated **PromQL chart & table context** queried directly against your local Prometheus.
  - **Frigate NVR** — MQTT/HTTP event correlation, face/sub-label and late-event suppression, optional alarm panel fail-safe cache, visual snapshot strip, and authenticated local camera snapshot/live MJPEG proxy.
  - **ClickHouse & Scheduled Source Monitors** — Read-only SQL monitors (`rows` and `threshold` evaluation modes) with configurable hysteresis (`for_consecutive` / `clear_after_misses`), dry-run preview, schema autocomplete, and incident row snapshots.
- **AI Incident Copilot (BYO OpenCode)** — Optional integration with your own OpenCode server for automated incident briefs, camera snapshot analysis, interactive investigation chat with tool approvals, postmortem generation, and routing/monitor config drafting.
- **Configurable escalation engine** — Rule-based routing and multi-step escalation paths (`iOS Push` → `iOS Critical Alert` → `Hardware SMS`) with persistent schedules, crash-safe recovery, and automatic cancellation SMS on false alarms.
- **Native iOS app (`ios/`)** — Direct APNs delivery (`time-sensitive` and Critical Alerts that bypass Silent/Focus modes), lock-screen actions, Live Activities, Swift Charts PromQL view, AI briefs, OIDC PKCE login with durable native Bearer sessions (`90d` sliding / `365d` max), opt-in local notification snapshots, and local-only camera viewing.
- **Offline Hardware SMS fallback** — Local LTE/2G gateway support including **[MikroTik RouterOS v7 REST API](docs/mikrotik-routeros-sms.md)** (GSM 03.40 delivery reports, two-way SMS replies, least-privilege auto-provisioning) as well as HTTP HiLink / AT modems, with hard `test_redirect_phone` drill isolation so critical alerts still reach responders when internet connectivity is down.
- **[High-Availability Raft mode](docs/ha-raft.md)** — Optional 3-replica native Blood Raft cluster with PreVote, leader forwarding, `(term, epoch)` fencing, and fail-operational `DEGRADED-MINORITY` emergency alert dispatch.
- **Unified HTTP + MCP API with OIDC & OAuth 2.1 DCR** — Every business operation is registered once (`OperationRegistry`) and served identically over `/api/*` and `/mcp` with shared validation, scopes, actor-scoped idempotency, audit logging (RFC 9728 / RFC 8414 / RFC 7591 + PKCE S256), durable server-backed Web/iOS sessions, and admin session revocation (`sessions_list` / `sessions_revoke`).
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
| **ClickHouse SQL Monitor & Live Preview** | **ClickHouse Incident Rows** |
| ![ClickHouse SQL Monitor](docs/screenshots/web-monitor-editor.png) | ![ClickHouse Incident Rows](docs/screenshots/web-incident-clickhouse.png) |
| **Intelligent Grouping** | **AI Incident Brief** |
| ![Intelligent Grouping](docs/screenshots/web-incident-group.png) | ![AI Incident Brief](docs/screenshots/web-incident-ai-brief.png) |

### Native iOS App

| Incident List | Alertmanager PromQL (Swift Charts) |
| :---: | :---: |
| <img src="docs/screenshots/ios-incidents.png" alt="iOS Incident List" width="260" /> | <img src="docs/screenshots/ios-incident-promql.png" alt="iOS Alertmanager PromQL" width="260" /> |
| **Frigate Security & Camera** | **ClickHouse Incident Rows** |
| <img src="docs/screenshots/ios-incident-frigate.png" alt="iOS Frigate Incident" width="260" /> | <img src="docs/screenshots/ios-incident-clickhouse.png" alt="iOS ClickHouse Incident" width="260" /> |

## Repository Structure

```text
triage/
├── api/                 # Blood 0.0.28 workspace (core, kube_prometheus, raft, bsqlite store, HTTP+MCP server)
├── watchdog/            # External Dead Man's Switch monitor (Go)
├── watchdog-worker/     # External Dead Man's Switch monitor (Cloudflare Workers + Durable Objects)
├── push-relay-worker/   # Optional stateless APNs push relay (Cloudflare Workers + Durable Objects)
├── web/                 # Web management console (React 19 + Vite + Tailwind v4 + shadcn/ui)
├── ios/                 # Native SwiftUI iOS application (SwiftPM packages + XcodeGen project)
├── deploy/              # Generic Dockerfiles, Helm charts (triage + triage-watchdog), and kind chaos manifests
├── tests/               # End-to-end Raft chaos test suite
├── skills/              # Bundled Agent Skill (`skills/triage/SKILL.md`) for MCP & HTTP workflows
├── scripts/             # Reproducible tooling (including README screenshot generator)
└── docs/                # Guides (HA Raft, Intelligent Triage, MikroTik SMS), brand assets, and screenshots
```

## Documentation

- [Intelligent Triage](docs/intelligent-triage.md) — live alert grouping, Prometheus topology polling, and cascade replay
- [High-Availability Raft Mode](docs/ha-raft.md) — 3-replica Raft setup, fencing, `DEGRADED-MINORITY` mode, and migration
- [MikroTik RouterOS v7 SMS Gateway](docs/mikrotik-routeros-sms.md) — least-privilege user setup, DLR, inbox polling, and auto-provisioning
- [Web Console](web/README.md) · [iOS App](ios/README.md) · [Go Watchdog](watchdog/README.md) · [Cloudflare Watchdog Worker](watchdog-worker/README.md) · [APNs Push Relay Worker](push-relay-worker/README.md)

## Development

### API (Blood 0.0.28)

```sh
cd api
blood check
blood test
blood lint
blood run triage.server.main
```

### Watchdog (Go)

```sh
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

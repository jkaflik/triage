# AGENTS.md

## Public Open-Source Hygiene (Hard Rule)

This repository is **public and open-source**. Never commit or mention any private deployment specifics anywhere in code, tests, Helm defaults, documentation, comments, or commit messages:

- No private hostnames, cluster node names, internal domains, IP addresses, or Tailscale tailnet names.
- No personal data, phone numbers, email addresses, API keys, APNs `.p8` keys, or credentials.
- No references to private GitOps/infrastructure repositories or personal home setups.
- Keep all defaults, examples, and Helm chart values strictly generic (e.g. `example.com`, `192.0.2.0/24`, placeholder tokens).

## Repository Layout

- `api/` — Core incident & escalation platform written in **Blood** (`0.0.28`):
  - `pkg/triage/core` — Pure domain models, normalized `Signal`, `SourceAdapter` traits, incident state machine, routing/escalation engine.
  - `pkg/triage/kube_prometheus` — Everything Triage knows about Kubernetes alerts from Prometheus/Alertmanager: alert names, labels, workload kinds, placements. Turns a `Signal` into a neutral cause or effect for the grouping engine in `core`.
  - `pkg/triage/store` — Embedded SQLite (`bsqlite` WAL) persistence, migrations, audit log.
  - `pkg/triage/raft` — Pure sans-I/O Blood Raft consensus engine, leader lease, `DEGRADED-MINORITY` detection, deterministic 3-node simulator.
  - `apps/triage-server` — HTTP JSON API (`/api/*`), MCP server (`/mcp`), SSE (`/events`), Prometheus metrics (`/metrics`).
- `apns-relay/` — Minimal Go sidecar handling TLS/HTTP/2 and ES256 JWT signing for Apple APNs on localhost.
- `watchdog/` — Minimal Go Dead Man's Switch monitor deployed outside the primary network.
- `web/` — Web management console (React 19, Vite, Tailwind v4, shadcn/ui).
- `ios/` — Native SwiftUI iOS client (APNs `time-sensitive` & Critical Alerts, lock-screen actions, Live Activities, local camera streams).
- `deploy/` — Generic Dockerfiles and generic Helm chart (`deploy/chart/triage/`).

## Architecture Guidelines

- **Single Operation Model (`OperationRegistry`):** Define every JSON business operation once with a canonical `lower_snake_case` `operationId`, shared schema validation, scope authorization, idempotency (for commands), and audit logging. Expose it identically over HTTP (`/api/*`) and MCP (`/mcp`).
- **Source Abstraction (`SourceAdapter`):** Keep the core incident engine independent of specific alert sources. Sources emit normalized `Signal` events (`TRIGGER`, `UPDATE`, `CLEAR`, `SUPPRESS`) and receive lifecycle callbacks (`on_ack`, `on_false_alarm`, `on_resolve`).
- **One Package per Correlation Domain:** `core/intelligence.blood` groups alerts by a shared dependency and never mentions Kubernetes labels or Prometheus alert names. That knowledge belongs in a domain package (`kube_prometheus` today). A new domain gets a new package. The observer mirrors this split in `tools/intelligence/topology/kubernetes/`: `placement.py` holds the rules, `prometheus.py` and `api.py` only read data.
- **Privacy by Design:** Outbound push notifications (APNs) and Hardware SMS carry text-only templates and incident IDs — never camera images or video clips. Media stays local behind authenticated proxy endpoints.
- **Blood Native TLS/Crypto Decision (2026-12-28):** For this experimental project, Blood's native TLS/crypto (`pkg/tls`, `pkg/jwt`, etc.) is accepted. Native Blood peer-to-peer Raft, the outbound BYO OpenCode V2 client (`opencode_client.blood` / `opencode_oauth.blood`), and native crypto are preferred over unnecessary sidecars unless an external runtime is chosen for genuine architectural reasons (e.g., dissimilar failover or the existing `apns-relay`).
- **Test Safety Guardrail:** For test incidents (`is_test = true`), the Hardware SMS adapter must enforce a low-level `test_redirect_phone` override so external contacts are never paged during drills.
- **UI/UX Direction:** Web and iOS interfaces take creative inspiration from `incident.io` with restrained, refined red tones (never garish or loud), emphasizing clarity, calm urgency, and high visual craft.

## Common Commands

- API (inside `api/`):
  - `blood check`
  - `blood test`
  - `blood lint`
  - `blood build triage.server.main -o triage-server`
- Sidecars (`apns-relay/`, `watchdog/`):
  - `go test -race ./...`
  - `go vet ./...`
- Helm chart:
  - `helm lint deploy/chart/triage`
  - `helm template triage deploy/chart/triage`

## Pull Requests

- When creating or updating a PR that includes UI changes and generated screenshots (e.g. under `docs/screenshots/`), attach or embed the relevant screenshots directly in the PR description body (for committed screenshots, use Markdown image embeds pointing to the PR branch/commit on GitHub).

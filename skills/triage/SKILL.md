---
name: triage
description: >-
  Operate and administer Triage — a self-hosted incident response, alert routing,
  and escalation platform — over MCP (/mcp) or HTTP (/api/*). Use whenever the user
  asks about active or past alerts, incidents, pages, on-call escalations, silences,
  false alarms, Alertmanager/Frigate/ClickHouse alert sources, scheduled ClickHouse
  monitors, routing rules, escalation paths, responder contacts, notification templates,
  or incident drills. Reach for Triage first before querying raw upstream systems.
---

# Triage — Incident & Source Operations Skill

Triage is the single source of truth for **incidents, alert correlation, escalation state, silences, source health, scheduled monitors, and audit history**. Every business operation is registered once (`OperationRegistry`) and exposed identically over MCP (`/mcp`) and HTTP (`/api/*`) with shared validation, scope authorization, idempotency, and audit logging.

## Reach for Triage First

When a user asks anything about:
- **"What is firing / alerting right now?"**, **"Did anything alert overnight?"**, **"Check incidents / pages"**
- **"Acknowledge / resolve / mark false alarm / add a note to incident X"**
- **"Silence this Alertmanager alert"** or **"Help me troubleshoot this alert"**
- **"Why did (or didn't) someone get paged?"**, **"Check escalation / delivery status"**
- **"Check alert sources / Frigate / Alertmanager / ClickHouse monitor health"**
- **"Add or tune a ClickHouse SQL monitor, routing rule, escalation path, contact, or template"**
- **"Run a safe drill / simulate an alert"**

Start with Triage tools **before** querying raw Prometheus, Alertmanager, Frigate, ClickHouse, or cluster logs. Triage already correlates duplicate signals into incidents, tracks `Live` vs `Quiet` activity, records escalation & delivery attempts, and preserves an operator timeline.

## Transport: MCP Tools vs HTTP-Only Endpoints

Most workflows work directly through the `triage` MCP server (`/mcp`, Streamable HTTP JSON-RPC 2.0 with OAuth 2.1 DCR or Bearer token).

A few diagnostic/preview/media endpoints are marked `worker_only` and are exposed only over HTTP (`/api/*` or `/sources/*`), not in MCP `tools/list`:
- Alertmanager PromQL chart/table query: `GET /sources/alertmanager/incidents/:id/promql?range=1h`
- Prometheus connectivity test: `POST /api/sources/alertmanager/prometheus/test`
- ClickHouse incident query rows: `GET /api/incidents/:id/clickhouse?refresh=1`
- ClickHouse dry-run monitor preview: `POST /api/sources/:source_type/:source_id/monitors/preview`
- ClickHouse connection test & schema autocomplete: `POST /api/ops/sources_clickhouse_test`, `GET /api/sources/clickhouse/:source_id/schema`
- Frigate metadata discovery & local camera media: `POST /api/sources/frigate/discover`, `GET /sources/frigate/cameras`

See [references/operations.md](references/operations.md) for the complete catalog of MCP tools, HTTP endpoints, and required scopes.

## Core Mental Model & Gotchas

### 1. `status` vs `activity_state` (Critical Distinction)
- **`status`** is the responder workflow state: `New`, `Acked`, `Resolved`, `FalseAlarm`, `AutoSuppressed` (the last three are terminal).
- **`activity_state`** is the underlying signal state: `Live` (still firing/active) or `Quiet` (upstream cleared).
- **Important:** When `requires_ack` is `true` (default), a `Clear` signal moves a `New` incident to `activity_state: "Quiet"` **without closing it** (`status` stays `"New"`). Never tell the user an incident is resolved just because `activity_state == "Quiet"`, and never assume a `Quiet` incident has already been acknowledged.
- When `auto_resolve_on_clear` is `true`, a `Clear` signal auto-resolves an already-`Acked` incident, never an unacknowledged `New` one.

### 2. Wire-Format Casing Gotchas
- **`incidents_list.status` filter** takes **lowercase snake_case**: `"new"`, `"acked"`, `"resolved"`, `"false_alarm"`, `"auto_suppressed"`.
- **JSON object fields & responses** use **PascalCase** enums:
  - `severity`: `"Info" | "Warning" | "High" | "Critical"`
  - `channel`: `"IosPush" | "IosCritical" | "HardwareSms"`
  - `kind` (signals): `"Trigger" | "Update" | "Clear" | "Suppress"`
  - `op` (routing conditions): `"Equals" | "InList" | "Prefix" | "Contains"`
  - `on_delivery_error`: `"AdvanceImmediately" | "WaitNormal"`
- **`incidents_list` defaults to `include_test: true`!** For real incident triage, always pass `include_test: false` so simulator drills do not clutter production results.

### 3. Command Idempotency
Every mutating command accepts an optional `idempotency_key` (in MCP `arguments` or the HTTP `Idempotency-Key` header). Pass a deterministic `idempotency_key` when retrying state-changing calls so Triage replays the original response instead of duplicating notes, silences, or creations. Reusing a key with different parameters returns `409`.

### 4. `resolve` vs `mark_false_alarm`
- Use **`incidents_resolve`** for real incidents that were investigated/mitigated (`on_resolve` callback, stops escalation).
- Use **`incidents_mark_false_alarm`** **only** for genuine false positives (triggers `on_false_alarm` callback and dispatches exact-once cancellation notices/SMS to previously paged contacts). Never mark a real resolved outage as a false alarm.

## Operational Playbooks

### Playbook A: Triaging Active Alerts & Incidents

1. **Snapshot open incidents** (excluding test drills):
   - Call `incidents_list` with `{ "status": "new", "include_test": false, "limit": 50 }` and `{ "status": "acked", "include_test": false, "limit": 50 }` in parallel (or omit `status` with `include_test: false` for a recent overview across all states).
2. **Inspect priority incidents in depth** (parallel per incident):
   - `incidents_get({ incident_id })` — returns `incident` (including `attributes`, `evidence_refs`, `severity`, `activity_state`, `routing_rule_id`, `escalation_path_id`), `escalation_run` (current step & `next_step_due_at_ms`), and `delivery_attempts` (who was paged, via which channel, and whether delivery succeeded or failed).
   - `incidents_timeline({ incident_id })` — ordered milestones, camera/alert transitions, operator notes, and escalation events.
3. **Pull source-specific context**:
   - **Alertmanager incidents** (`source_type == "alertmanager"`): inspect `attributes` (`alertname`, `namespace`, `pod`, `instance`, `severity`, `fingerprint`, `generator_url`). Call `alertmanager_troubleshoot({ incident_id })` for the structured troubleshoot prompt and provider link. If HTTP access is available, query `GET /sources/alertmanager/incidents/:id/promql?range=1h` for the metric series.
   - **Frigate incidents** (`source_type == "frigate"`): inspect `attributes` (`camera`, `label`, `sub_label`, `zones`, `score`, `event_id`) and `evidence_refs`. Remember Privacy by Design: camera snapshots/streams stay local behind authenticated proxy paths and never leave the private network in pushes/SMS.
   - **ClickHouse monitor incidents** (`source_type == "clickhouse"`): inspect `attributes` (monitor ID, correlation tuple, column values) and use `source_monitors_get` to inspect the monitor SQL/thresholds. If HTTP access is available, query `GET /api/incidents/:id/clickhouse` for the triggering result rows.
4. **Summarize clearly before acting**:
   - Group by `status` (`New` vs `Acked`), `severity`, `activity_state` (`Live` vs `Quiet`), source, age, and whether escalation is actively pending or has failed deliveries.
5. **Execute lifecycle actions** (always include a clear `note` explaining why, and confirm with the user first unless explicitly instructed):
   - `incidents_ack({ incident_id, note })` — stops further escalation while work continues.
   - `incidents_add_note({ incident_id, note })` — records findings, links, or mitigation progress on the timeline.
   - `alertmanager_create_silence({ incident_id, duration_sec, comment })` — silences an Alertmanager alert (or pass explicit `matchers` for broader maintenance windows).
   - `incidents_resolve({ incident_id, note })` — closes a mitigated real incident.
   - `incidents_mark_false_alarm({ incident_id, note })` — closes a false positive and sends cancellation notices if SMS/escalations already went out.
   - `incidents_escalate_now({ incident_id, note })` — forces immediate execution of the next pending escalation step (high impact — confirm explicitly).

### Playbook B: Inspecting & Configuring Alert Sources

1. **Check health & inventory first**:
   - Call `sources_status()` and `sources_list()` in parallel.
   - Use `sources_config_get({ source_type, source_id })` before making any config edits (`source_id` defaults to `"default"`).
2. **Never overwrite `config_json` blindly**:
   - `sources_config_update` replaces `config_json` for `(source_type, source_id)`. Always fetch the current JSON via `sources_config_get`, modify only the intended keys, and write back the full valid JSON string.
   - **ClickHouse secret preservation:** `sources_list` and `sources_config_get` redact ClickHouse passwords (`has_password: true`, no raw password). Omitting `password` preserves the stored password **only when `base_url` is unchanged**; changing `base_url` requires supplying a new `password` or `clear_password: true`.
3. **Working with Scheduled Source Monitors (ClickHouse)**:
   - List existing monitors: `source_monitors_list({ source_type: "clickhouse", source_id: "default" })`.
   - Inspect runtime stats (`active_alerts`, `last_run_at_ms`, `last_ok_at_ms`, `last_duration_ms`, `last_match_count`, `last_error`): `source_monitors_get({ source_type: "clickhouse", source_id: "default", id })`.
   - Create/update with `source_monitors_create` / `source_monitors_update`:
     - Set `interval_sec` (`10`..`86400`), hysteresis `for_consecutive` (`1`..`100`) and `clear_after_misses` (`1`..`100`), `severity` (`Info|Warning|High|Critical`), `title_template`/`summary_template` (`{{column_name}}` placeholders), `static_attributes` (useful for routing rules!), and `spec_json`.
     - If HTTP API access is available, dry-run with `POST /api/sources/clickhouse/:source_id/monitors/preview` before enabling a new monitor in production.
   - See [references/sources-and-routing.md](references/sources-and-routing.md) for complete source `config_json` and `ClickHouseMonitorSpec` schemas.

### Playbook C: Routing Rules, Escalation Paths & Contacts

Configure or audit routing in dependency order — read existing records first so you never invent IDs:
1. `contacts_list()` & `contact_groups_list()` — verify responder IDs, phone numbers, `push_enabled`, `sms_enabled`, and `is_external`.
2. `devices_list()` — confirm iOS devices are registered for push-enabled contacts (and whether `critical_alerts_enabled` is true).
3. `destinations_list()` & `hardware_sms_status()` — verify SMS gateway health and `test_redirect_phone` guardrail before using `HardwareSms` steps.
4. `message_templates_list()` — verify text-only templates exist for each channel (`IosPush`, `IosCritical`, `HardwareSms`) and optional `cancel_template_id`.
5. `escalation_paths_list()` — inspect ordered `steps` (`step_index`, `delay_sec`, `channel`, targets, `template_id`, `repeat_every_sec`, `on_delivery_error`, `cancel_template_id`, `destination_id`).
6. `routing_rules_list()` — rules are evaluated in **ascending `priority` order** (lower number = higher priority, first enabled matching rule wins). Check `source_type` (empty matches any), `min_severity`, `conditions` (`AttributeCondition`), `time_window` (minutes `0..1440`, supports overnight wraparound like `1320`..`360`), `grace_window_sec`, `requires_ack`, and `auto_resolve_on_clear`.

See [references/sources-and-routing.md](references/sources-and-routing.md) for exact JSON shapes and template variables.

### Playbook D: Safe Testing & Escalation Drills

Never trigger fake production alerts to test routing or notifications. Use Triage's built-in simulator:
1. Start a drill with `test_incidents_start({ source_type, severity, title, summary, attributes, dry_run: true, time_scale: 10 })`.
   - Always default to `dry_run: true` unless the user explicitly asks for real test delivery.
   - When `is_test: true`, Triage enforces the low-level `test_redirect_phone` guardrail on Hardware SMS so external contacts are never paged during drills.
2. Advance simulated time deterministically with `test_incidents_tick({ advance_ms })` and inspect `incidents_get` + `incidents_timeline` to verify routing rule match, grace window, and escalation step execution.
3. Test follow-up signals (`Update`, `Clear`, `Suppress`) with `test_incidents_inject_signal({ incident_id, kind, ... })`.
4. To verify individual device push or SMS gateway connectivity, confirm with the user first, then use `devices_test_push` or `destinations_test` / `hardware_sms_send_test`.

## Hard Guardrails

- **Confirm before impactful mutations:** Ask before resolving or false-alarming live incidents, calling `incidents_escalate_now`, creating broad Alertmanager silences, deleting sources/monitors/rules/contacts, or sending live test pushes/SMS — unless the user explicitly instructed that exact action.
- **Privacy by Design:** Never put camera image URLs, video links, or credentials into `message_templates` (APNs and SMS must remain strictly text-only).
- **Never guess IDs or scopes:** Always list existing entities before referencing IDs. If an operation is missing from MCP `tools/list`, it is either outside the token's scopes (`incidents:read`, `incidents:write`, `devices:write`, `config:read`, `config:write`, `simulator:write`, `admin`) or a `worker_only` HTTP endpoint.
- **Leave clear audit notes:** Every human-facing incident action (`ack`, `resolve`, `false_alarm`, `add_note`, `escalate_now`) writes to the immutable audit log and incident timeline — include concise, actionable context in `note`.

## Reference Files

- [references/operations.md](references/operations.md) — Complete catalog of all MCP tools, HTTP-only endpoints, scopes, and arguments.
- [references/sources-and-routing.md](references/sources-and-routing.md) — Exact JSON schemas and examples for Alertmanager, Frigate, ClickHouse sources, Source Monitors, Routing Rules, Escalation Paths, and Message Templates.

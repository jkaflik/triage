# Triage Operation & Endpoint Reference

All business operations are registered once in `OperationRegistry` (`api/apps/triage-server/operations.blood`).
- Operations with **MCP: Yes** are exposed both as MCP tools at `POST /mcp` (tool name = `operation_id`) and as HTTP endpoints at `/api/*` (or `/api/ops/<operation_id>`).
- Operations with **MCP: HTTP-only** (`worker_only: true`) are excluded from MCP `tools/list` and called directly over HTTP with a Bearer token.
- Operations marked **Cmd: Yes** support actor-scoped idempotency via `idempotency_key` (MCP argument) or `Idempotency-Key` (HTTP header) and write to the audit log.

## Scopes

| Scope | Grants |
| --- | --- |
| `incidents:read` | Read incidents, timelines, source health, troubleshoot prompts, user profiles |
| `incidents:write` | Ack, resolve, false-alarm, escalate, add notes, create Alertmanager silences |
| `devices:write` | List/register/unregister iOS devices, send test push |
| `config:read` | Read contacts, groups, templates, escalation paths, routing rules, sources, monitors, destinations, SMS status |
| `config:write` | Create/update/delete contacts, groups, templates, escalation paths, routing rules, sources, monitors, destinations |
| `simulator:write` | Send guarded destination test SMS (`destinations_test`) |
| `admin` (`*`) | Full access including simulator drills (`test_incidents_*`) and `hardware_sms_send_test` |

## Incidents

| `operation_id` | HTTP | Scope | Cmd | MCP | Key Parameters |
| --- | --- | --- | --- | --- | --- |
| `incidents_list` | `GET /api/incidents` | `incidents:read` | No | Yes | `status?` (`new`\|`acked`\|`resolved`\|`false_alarm`\|`auto_suppressed`), `include_test?` (default `true` — pass `false` for live triage), `limit?` (default `100`) |
| `incidents_get` | `GET /api/incidents/:id` | `incidents:read` | No | Yes | `incident_id` (returns `{ incident, escalation_run, delivery_attempts }`) |
| `incidents_timeline` | `GET /api/incidents/:id/timeline` | `incidents:read` | No | Yes | `incident_id` |
| `incidents_ack` | `POST /api/incidents/:id/ack` | `incidents:write` | Yes | Yes | `incident_id`, `note?` |
| `incidents_mark_false_alarm` | `POST /api/incidents/:id/false-alarm` | `incidents:write` | Yes | Yes | `incident_id`, `note?` (triggers `on_false_alarm` + exact-once cancel notices) |
| `incidents_escalate_now` | `POST /api/incidents/:id/escalate` | `incidents:write` | Yes | Yes | `incident_id`, `note?` (immediately runs next pending escalation step) |
| `incidents_resolve` | `POST /api/incidents/:id/resolve` | `incidents:write` | Yes | Yes | `incident_id`, `note?` (triggers `on_resolve`, stops escalation) |
| `incidents_add_note` | `POST /api/incidents/:id/notes` | `incidents:write` | Yes | Yes | `incident_id`, `note` |
| `alertmanager_create_silence` | `POST /api/ops/alertmanager_create_silence` | `incidents:write` | Yes | Yes | `incident_id?`, `matchers?`, `duration_sec?` (default `7200`), `comment?` |
| `alertmanager_troubleshoot` | `POST /api/ops/alertmanager_troubleshoot` | `incidents:read` | No | Yes | `incident_id` (returns `{ incident_id, provider_url, prompt }`) |
| `sources_alertmanager_promql` | `GET /sources/alertmanager/incidents/:id/promql` | `incidents:read` | No | HTTP-only | `incident_id`, `range?` (`15m`\|`1h`\|`6h`\|`24h`) |
| `incidents_clickhouse_context` | `GET /api/incidents/:id/clickhouse` | `incidents:read` | No | HTTP-only | `incident_id`, `refresh?` |

## Sources & Scheduled Monitors

| `operation_id` | HTTP | Scope | Cmd | MCP | Key Parameters |
| --- | --- | --- | --- | --- | --- |
| `sources_list` | `GET /api/sources` | `config:read` | No | Yes | — (ClickHouse passwords redacted) |
| `sources_status` | `GET /api/sources/status` | `incidents:read` | No | Yes | — (health + Frigate alarm panel / MQTT state) |
| `sources_config_get` | `GET /api/sources/:type/:id/config` | `config:read` | No | Yes | `source_type`, `source_id?` (default `"default"`) |
| `sources_config_update` | `PUT /api/sources/:type/:id/config` | `config:write` | Yes | Yes | `source_type`, `source_id?`, `enabled?`, `config_json` |
| `sources_config_delete` | `DELETE /api/sources/:type/:id/config` | `config:write` | Yes | Yes | `source_type`, `source_id?` |
| `source_monitors_list` | `GET /api/sources/:source_type/:source_id/monitors` | `config:read` | No | Yes | `source_type` (`clickhouse`), `source_id` |
| `source_monitors_get` | `GET /api/sources/:source_type/:source_id/monitors/:id` | `config:read` | No | Yes | `source_type`, `source_id`, `id` |
| `source_monitors_create` | `POST /api/sources/:source_type/:source_id/monitors` | `config:write` | Yes | Yes | `source_type`, `source_id`, `id`, `name`, `spec_json`, `enabled?`, `interval_sec?`, `for_consecutive?`, `clear_after_misses?`, `severity?`, `title_template?`, `summary_template?`, `static_attributes?` |
| `source_monitors_update` | `PUT /api/sources/:source_type/:source_id/monitors/:id` | `config:write` | Yes | Yes | Same as `source_monitors_create` |
| `source_monitors_delete` | `DELETE /api/sources/:source_type/:source_id/monitors/:id` | `config:write` | Yes | Yes | `source_type`, `source_id`, `id` |
| `source_monitors_preview` | `POST /api/sources/:source_type/:source_id/monitors/preview` | `config:write` | No | HTTP-only | `source_type`, `source_id`, `spec_json`, `id?`, `name?`, `severity?`, `title_template?`, `summary_template?`, `static_attributes?`, `max_rows?` |
| `sources_clickhouse_test` | `POST /api/ops/sources_clickhouse_test` | `config:write` | No | HTTP-only | `source_id?`, `base_url?`, `database?`, `username?`, `password?`, `use_saved_password?`, `timeout_sec?` |
| `sources_clickhouse_schema` | `GET /api/sources/clickhouse/:source_id/schema` | `config:read` | No | HTTP-only | `source_id`, `database?` |
| `sources_alertmanager_prometheus_test` | `POST /api/sources/alertmanager/prometheus/test` | `config:write` | No | HTTP-only | `prometheus_url` |
| `sources_frigate_discover` | `POST /api/sources/frigate/discover` | `config:write` | No | HTTP-only | `base_url` |
| `sources_frigate_cameras` | `GET /sources/frigate/cameras` | `incidents:read` | No | HTTP-only | — |

## Routing, Escalations, Templates & Contacts

| `operation_id` | HTTP | Scope | Cmd | MCP | Key Parameters |
| --- | --- | --- | --- | --- | --- |
| `contacts_list` | `GET /api/contacts` | `config:read` | No | Yes | — |
| `contacts_create` / `contacts_update` | `POST /api/contacts` / `PUT /api/contacts/:id` | `config:write` | Yes | Yes | `id`, `name`, `role?`, `phone?`, `push_enabled?`, `sms_enabled?`, `is_external?`, `owner_key?` |
| `contacts_delete` | `DELETE /api/contacts/:id` | `config:write` | Yes | Yes | `id` |
| `contact_groups_list` | `GET /api/contact-groups` | `config:read` | No | Yes | — |
| `contact_groups_create` | `POST /api/contact-groups` | `config:write` | Yes | Yes | `id`, `name`, `member_contact_ids?` |
| `message_templates_list` | `GET /api/templates` | `config:read` | No | Yes | — |
| `message_templates_create` / `message_templates_update` | `POST /api/templates` / `PUT /api/templates/:id` | `config:write` | Yes | Yes | `id`, `name`, `channel` (`IosPush`\|`IosCritical`\|`HardwareSms`), `title_template?`, `body_template`, `max_length?` |
| `message_templates_delete` | `DELETE /api/templates/:id` | `config:write` | Yes | Yes | `id` |
| `escalation_paths_list` | `GET /api/escalation-paths` | `config:read` | No | Yes | — |
| `escalation_paths_create` / `escalation_paths_update` | `POST /api/escalation-paths` / `PUT /api/escalation-paths/:id` | `config:write` | Yes | Yes | `id`, `name`, `description?`, `steps` |
| `escalation_paths_delete` | `DELETE /api/escalation-paths/:id` | `config:write` | Yes | Yes | `id` |
| `routing_rules_list` | `GET /api/routing-rules` | `config:read` | No | Yes | — |
| `routing_rules_create` / `routing_rules_update` | `POST /api/routing-rules` / `PUT /api/routing-rules/:id` | `config:write` | Yes | Yes | `id`, `name`, `priority?`, `enabled?`, `source_type?`, `min_severity?`, `conditions?`, `time_window?`, `escalation_path_id`, `grace_window_sec?`, `requires_ack?`, `auto_resolve_on_clear?` |
| `routing_rules_delete` | `DELETE /api/routing-rules/:id` | `config:write` | Yes | Yes | `id` |

## Devices, SMS Destinations, Profiles & Simulator

| `operation_id` | HTTP | Scope | Cmd | MCP | Key Parameters |
| --- | --- | --- | --- | --- | --- |
| `devices_list` | `GET /api/devices` | `devices:write` | No | Yes | `contact_id?` |
| `devices_register` | `POST /api/devices` | `devices:write` | Yes | Yes | `id`, `contact_id`, `name`, `apns_token`, `environment?`, `critical_alerts_enabled?`, `live_activities_enabled?`, `push_to_start_token?` |
| `devices_unregister` | `DELETE /api/devices/:id` | `devices:write` | Yes | Yes | `device_id` |
| `devices_test_push` | `POST /api/devices/:id/test-push` | `devices:write` | Yes | Yes | `device_id`, `critical?`, `message?` |
| `destinations_list` | `GET /api/destinations` | `config:read` | No | Yes | — (secrets redacted) |
| `destinations_create` / `destinations_update` | `POST /api/destinations` / `PUT /api/destinations/:id` | `config:write` | Yes | Yes | `id`, `kind?` (`hardware_sms`), `name`, `enabled?`, `sms?` |
| `destinations_delete` | `DELETE /api/destinations/:id` | `config:write` | Yes | Yes | `id` |
| `destinations_test` | `POST /api/destinations/:id/test` | `simulator:write` | Yes | Yes | `destination_id`, `destination_phone`, `message?` (guarded by `test_redirect_phone`) |
| `hardware_sms_status` | `GET /api/channels/hardware-sms/status` | `config:read` | No | Yes | — |
| `hardware_sms_send_test` | `POST /api/channels/hardware-sms/test` | `admin` | Yes | Yes | `destination_phone`, `message?` (guarded by `test_redirect_phone`) |
| `profile_get` / `profiles_list` | `GET /api/profile` / `GET /api/profiles` | `incidents:read` | No | Yes | — |
| `profile_update` | `PUT /api/profile` | `incidents:read` | Yes | Yes | `display_name?`, `avatar_data_url?`, `clear_avatar?` |
| `test_incidents_start` | `POST /api/test-incidents/start` | `admin` | Yes | Yes | `source_type?`, `correlation_key?`, `severity?`, `title?`, `summary?`, `attributes?`, `dry_run?` (default `true`), `time_scale?` (default `10`) |
| `test_incidents_inject_signal` | `POST /api/test-incidents/:id/signals` | `admin` | Yes | Yes | `incident_id`, `kind` (`Trigger`\|`Update`\|`Clear`\|`Suppress`), `severity?`, `title?`, `summary?`, `attributes?` |
| `test_incidents_tick` | `POST /api/test-incidents/tick` | `admin` | Yes | Yes | `advance_ms?`, `at_ms?` |

## Additional HTTP Endpoints (Non-Registry)

- `GET /events` — Server-Sent Events stream of live incident & timeline updates.
- `GET /healthz`, `GET /metrics` — Health check and Prometheus metrics.
- `GET /.well-known/oauth-protected-resource`, `GET /.well-known/oauth-authorization-server` — OAuth 2.1 metadata for MCP clients.
- `POST /webhooks/alertmanager`, `POST /webhooks/frigate`, `POST /webhooks/sms-inbound`, `POST /webhooks/mqtt-frame` — Signal ingestion webhooks (authenticated with `TRIAGE_WEBHOOK_TOKEN`).
- `GET /sources/frigate/cameras/:camera/snapshot.jpg`, `GET /sources/frigate/cameras/:camera/stream`, `GET /sources/frigate/events/:event_id/snapshot.jpg` — Authenticated local-only camera media proxy.

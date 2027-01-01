# Triage Sources, Monitors, Routing & Templates Reference

All examples below use strictly generic placeholder values.

## 1. Alert Source Configurations (`sources_config_update`)

Pass `config_json` as a **JSON-encoded string** (max 32 KiB). Always call `sources_config_get` first and merge changes rather than overwriting fields blindly.

### Alertmanager (`source_type: "alertmanager"`, `source_id: "default"`)

```json
{
  "alertmanager_url": "http://alertmanager.example.com:9093",
  "prometheus_url": "http://prometheus.example.com:9090",
  "troubleshoot_url": "https://runbooks.example.com/alerts"
}
```

- `alertmanager_url` and `prometheus_url` must be plain `http://` on the local network/cluster (and `prometheus_url` host must match `TRIAGE_PROMETHEUS_ALLOWED_HOSTS` when configured).
- `troubleshoot_url` accepts `http://` or `https://` without embedded credentials.
- Alertmanager severity label mapping: `critical|page|p1 -> Critical`, `high|error|p2 -> High`, `info|none -> Info`, otherwise `Warning`.
- `alertmanager_create_silence`:
  - Pass `incident_id` to derive matchers automatically from the incident's Alertmanager labels, **or** pass explicit `matchers`:
    ```json
    {
      "matchers": [
        { "name": "alertname", "value": "HighErrorRate", "isRegex": false, "isEqual": true },
        { "name": "namespace", "value": "payments", "isRegex": false, "isEqual": true }
      ],
      "duration_sec": 3600,
      "comment": "Planned maintenance window"
    }
    ```

### Frigate NVR (`source_type: "frigate"`, `source_id: "default"`)

```json
{
  "base_url": "http://frigate.example.com:5000",
  "go2rtc_url": "http://frigate.example.com:1984",
  "mqtt_broker": "mqtt://broker.example.com:1883",
  "mqtt_topic_prefix": "frigate",
  "correlation_scope": "perimeter",
  "min_score": 0.65,
  "tracked_labels": ["person"],
  "required_zones": ["front_yard", "driveway"],
  "known_sub_labels": ["resident_a"],
  "disarmed_profiles": ["disarmed"],
  "require_alarm_armed": true,
  "require_position_change": true,
  "suppress_after_grace": false,
  "alarm_cache_max_stale_ms": 300000,
  "title_template": "",
  "summary_template": ""
}
```

- `known_sub_labels` and `disarmed_profiles` drive grace-window suppression (`Suppress` signals). Use `["*"]` in `known_sub_labels` to suppress any recognized Frigate sub-label (excluding empty values and `"unknown"`).
- `suppress_after_grace` (default `false`): when `true`, a late `Suppress` signal (known face recognized or Frigate switched to a disarmed profile) arriving **after** the grace window cancels an unacknowledged (`New`) incident as `FalseAlarm` (`closed_by: "source:suppress"`), halting further escalation and triggering cancellation notices if SMS was already sent. Acknowledged (`Acked`) incidents are never overridden.
- Camera media is served strictly locally via `/sources/frigate/cameras/:camera/snapshot.jpg` and `/stream`; never embed media URLs in push/SMS templates.

### ClickHouse (`source_type: "clickhouse"`, `source_id: "default"`)

```json
{
  "base_url": "http://clickhouse.example.com:8123",
  "database": "analytics",
  "username": "triage_readonly",
  "password": "",
  "clear_password": false,
  "timeout_sec": 10,
  "max_result_rows": 100
}
```

- Supports both `http://` and `https://` without embedded credentials (`user:pass@` is rejected).
- **Password handling:** `sources_config_get` returns `has_password: true` without the secret. Leaving `password: ""` keeps the existing password when `base_url` is unchanged; changing `base_url` requires providing a new `password` or setting `clear_password: true`.

## 2. Scheduled Source Monitors (`source_monitors_*`)

Currently supported for `source_type: "clickhouse"`.

### Monitor Payload (`source_monitors_create` / `source_monitors_update`)

```json
{
  "source_type": "clickhouse",
  "source_id": "default",
  "id": "ingest-lag-high",
  "name": "Ingest pipeline lag",
  "enabled": true,
  "interval_sec": 60,
  "for_consecutive": 2,
  "clear_after_misses": 2,
  "severity": "High",
  "title_template": "Ingest lag on {{pipeline}} ({{lag_sec}}s)",
  "summary_template": "Pipeline {{pipeline}} lag is {{lag_sec}}s (threshold > 120s).",
  "static_attributes": {
    "service": "ingest",
    "team": "data-platform"
  },
  "spec_json": "{\"sql\":\"SELECT pipeline, max(lag_sec) AS lag_sec FROM metrics_ingest WHERE ts >= now() - INTERVAL 5 MINUTE GROUP BY pipeline\",\"database_override\":\"\",\"eval_mode\":\"threshold\",\"threshold_op\":\">\",\"threshold_value\":120,\"value_column\":\"lag_sec\",\"severity_column\":\"\",\"correlation_columns\":[\"pipeline\"]}"
}
```

### `ClickHouseMonitorSpec` (`spec_json`) Fields

| Field | Values / Constraints |
| --- | --- |
| `sql` | Required read-only SQL query (max 16,384 chars; Triage executes with `FORMAT JSON` and read-only limits) |
| `database_override` | Optional database name (defaults to source's `database`) |
| `eval_mode` | `"rows"` (fires when query returns matching rows) or `"threshold"` (evaluates `value_column` with `threshold_op` against `threshold_value`) |
| `threshold_op` | `">"`, `">="`, `"<"`, `"<="`, `"=="`, `"!="` |
| `threshold_value` | Finite number |
| `value_column` | Numeric column name checked in `"threshold"` mode |
| `severity_column` | Optional column overriding incident severity per row (`info`/`warning`/`high`/`critical` or PascalCase) |
| `correlation_columns` | Up to 32 column names forming the per-entity correlation key (`mon:clickhouse:<source_id>:<monitor_id>:<tuple>`). Empty = single monitor-level incident. |

### Monitor Constraints & Hysteresis
- `id`: 1–128 chars `[a-zA-Z0-9._-]`; `"new"` and `"preview"` are reserved.
- `interval_sec`: `10..86400`.
- `for_consecutive`: `1..100` consecutive matching runs required before emitting `Trigger`.
- `clear_after_misses`: `1..100` consecutive non-matching runs required before emitting `Clear`.
- `title_template` / `summary_template`: single-pass `{{column_or_attr}}` substitution (bounded to 1024 bytes).

## 3. Escalation Paths (`escalation_paths_create` / `escalation_paths_update`)

```json
{
  "id": "critical-oncall",
  "name": "Critical On-Call",
  "description": "iOS push, then Critical Alert, then Hardware SMS fallback",
  "steps": [
    {
      "step_index": 0,
      "delay_sec": 0,
      "channel": "IosPush",
      "target_contact_ids": ["responder-primary"],
      "target_group_ids": [],
      "template_id": "push-default",
      "repeat_every_sec": null,
      "on_delivery_error": "AdvanceImmediately",
      "cancel_template_id": null,
      "destination_id": null
    },
    {
      "step_index": 1,
      "delay_sec": 120,
      "channel": "IosCritical",
      "target_contact_ids": ["responder-primary"],
      "target_group_ids": [],
      "template_id": "push-critical",
      "repeat_every_sec": 180,
      "on_delivery_error": "AdvanceImmediately",
      "cancel_template_id": null,
      "destination_id": null
    },
    {
      "step_index": 2,
      "delay_sec": 300,
      "channel": "HardwareSms",
      "target_contact_ids": [],
      "target_group_ids": ["group-backup"],
      "template_id": "sms-alert",
      "repeat_every_sec": null,
      "on_delivery_error": "WaitNormal",
      "cancel_template_id": "sms-false-alarm",
      "destination_id": "sms-primary"
    }
  ]
}
```

- `channel`: `"IosPush" | "IosCritical" | "HardwareSms"`.
- `on_delivery_error`: `"AdvanceImmediately"` (skip waiting if primary channel fails) or `"WaitNormal"`.
- `cancel_template_id`: template sent exact-once when an incident is marked `FalseAlarm` after that contact was paged.

## 4. Routing Rules (`routing_rules_create` / `routing_rules_update`)

```json
{
  "id": "route-prod-critical",
  "name": "Production Critical Alerts",
  "priority": 10,
  "enabled": true,
  "source_type": "alertmanager",
  "min_severity": "High",
  "conditions": [
    { "key": "namespace", "op": "InList", "value": "", "values": ["payments", "checkout"] },
    { "key": "alertname", "op": "Prefix", "value": "High", "values": [] }
  ],
  "time_window": { "start_minute": 1320, "end_minute": 360 },
  "escalation_path_id": "critical-oncall",
  "grace_window_sec": 0,
  "requires_ack": true,
  "auto_resolve_on_clear": false
}
```

- Rules are evaluated in **ascending `priority`** (first enabled matching rule wins).
- `source_type: ""` matches any source.
- `conditions[].op`: `"Equals"`, `"InList"` (uses `values`), `"Prefix"`, `"Contains"`.
- `time_window`: `[start_minute, end_minute)` in `0..1440`; if `start_minute > end_minute` it wraps overnight (e.g., `1320..360` = 22:00–06:00).
- `grace_window_sec`: delays escalation start (commonly used with Frigate known-person/disarm suppression).

## 5. Text-Only Message Templates (`message_templates_create`)

Templates must remain **strictly text-only** (no camera URLs or binary media). Supported variables:
- `{{incident_id}}`, `{{title}}`, `{{summary}}`, `{{severity}}`, `{{source_type}}`, `{{status}}`, `{{activity_state}}`, `{{correlation_key}}`
- `{{attr.<key>}}` — any incident attribute (e.g., `{{attr.camera}}`, `{{attr.alertname}}`, `{{attr.namespace}}`, `{{attr.service}}`).

```json
{
  "id": "sms-alert",
  "name": "Hardware SMS Alert",
  "channel": "HardwareSms",
  "title_template": "",
  "body_template": "[{{severity}}] {{title}} ({{source_type}}) — {{summary}} [ID: {{incident_id}}]",
  "max_length": 300
}
```

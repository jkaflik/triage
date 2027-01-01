#!/usr/bin/env node
/**
 * Shared local mock Triage API + static Web console server for reproducible README screenshots.
 * Serves both the built Web UI (`web/dist`) and the exact JSON/SSE/media API used by Web & iOS,
 * using strictly synthetic, generic open-source data (no private hosts, names, or credentials).
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const WEB_DIST = path.join(REPO_ROOT, "web/dist");
const ASSETS_DIR = path.join(__dirname, "assets");
const OPERATIONS_JSON = path.join(REPO_ROOT, "web/src/demo/operations.json");

const PORT = Number(process.env.MOCK_PORT || 0);
const HOST = "127.0.0.1";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".woff2": "font/woff2",
  ".json": "application/json; charset=utf-8",
};

const frontEntranceJpg = fs.readFileSync(path.join(ASSETS_DIR, "front-entrance.jpg"));
const drivewayJpg = fs.readFileSync(path.join(ASSETS_DIR, "driveway.jpg"));
const operations = JSON.parse(fs.readFileSync(OPERATIONS_JSON, "utf8"));

function buildDataset(now) {
  const min = 60_000;
  const hour = 3_600_000;
  const day = 86_400_000;

  const profiles = [
    { owner_key: "jan.kowalski", actor: "jan.kowalski", display_name: "Jan Kowalski", avatar_data_url: "", updated_at_ms: now - 3 * day },
    { owner_key: "anna.nowak", actor: "anna.nowak", display_name: "Anna Nowak", avatar_data_url: "", updated_at_ms: now - 8 * day },
    { owner_key: "piotr.zielinski", actor: "piotr.zielinski", display_name: "Piotr Zieliński", avatar_data_url: "", updated_at_ms: now - 14 * day },
  ];

  const contacts = [
    { id: "jan.kowalski", name: "Jan Kowalski", role: "Primary on-call", phone: "+15550100", push_enabled: true, sms_enabled: true, is_external: false },
    { id: "anna.nowak", name: "Anna Nowak", role: "Secondary on-call", phone: "+15550101", push_enabled: true, sms_enabled: true, is_external: false },
    { id: "piotr.zielinski", name: "Piotr Zieliński", role: "Facilities lead", phone: "+15550102", push_enabled: true, sms_enabled: true, is_external: false },
    { id: "security-desk", name: "Security desk", role: "On-site responder", phone: "+15550110", push_enabled: false, sms_enabled: true, is_external: true },
    { id: "neighbour-contact", name: "Next-door contact", role: "External contact", phone: "+15550111", push_enabled: false, sms_enabled: true, is_external: true },
  ];

  const groups = [
    { id: "responders", name: "Responders", member_contact_ids: ["jan.kowalski", "anna.nowak"] },
    { id: "on-site-help", name: "On-site help", member_contact_ids: ["security-desk", "neighbour-contact"] },
  ];

  const templates = [
    { id: "push-standard", name: "Standard push", channel: "IosPush", title_template: "[{{severity}}] {{title}}", body_template: "{{summary}} Open Triage to respond.", max_length: 240 },
    { id: "push-critical", name: "Critical push", channel: "IosCritical", title_template: "Unacknowledged: {{title}}", body_template: "{{summary}} Repeats until acknowledged.", max_length: 240 },
    { id: "sms-page", name: "SMS escalation", channel: "HardwareSms", title_template: "", body_template: "TRIAGE {{severity}}: {{title}}. {{summary}} Ref {{incident_id}}", max_length: 320 },
    { id: "sms-help", name: "SMS to on-site help", channel: "HardwareSms", title_template: "", body_template: "Please check the site: {{title}} ({{attr.camera}}). You will receive a follow-up SMS if cancelled.", max_length: 320 },
    { id: "sms-cancel", name: "SMS false alarm", channel: "HardwareSms", title_template: "", body_template: "FALSE ALARM: {{title}}. No action needed, thank you.", max_length: 160 },
  ];

  const escalationPaths = [
    {
      id: "site-security",
      name: "Site security",
      description: "Immediate push, Critical Alert bypass at +60s, then offline Hardware SMS.",
      steps: [
        { step_index: 0, delay_sec: 0, channel: "IosPush", template_id: "push-standard", target_contact_ids: ["jan.kowalski"], target_group_ids: [], on_delivery_error: "AdvanceImmediately" },
        { step_index: 1, delay_sec: 60, channel: "IosCritical", template_id: "push-critical", target_contact_ids: [], target_group_ids: ["responders"], on_delivery_error: "AdvanceImmediately" },
        { step_index: 2, delay_sec: 180, channel: "HardwareSms", template_id: "sms-page", cancel_template_id: "sms-cancel", destination_id: "sms-primary", target_contact_ids: [], target_group_ids: ["responders"], on_delivery_error: "AdvanceImmediately" },
        { step_index: 3, delay_sec: 480, channel: "HardwareSms", template_id: "sms-help", cancel_template_id: "sms-cancel", destination_id: "sms-primary", target_contact_ids: [], target_group_ids: ["on-site-help"], on_delivery_error: "WaitNormal", repeat_every_sec: 900 },
      ],
    },
    {
      id: "infrastructure",
      name: "Infrastructure",
      description: "Production monitoring alerts with delayed Hardware SMS fallback.",
      steps: [
        { step_index: 0, delay_sec: 0, channel: "IosPush", template_id: "push-standard", target_contact_ids: ["jan.kowalski"], target_group_ids: [], on_delivery_error: "AdvanceImmediately" },
        { step_index: 1, delay_sec: 300, channel: "IosCritical", template_id: "push-critical", target_contact_ids: [], target_group_ids: ["responders"], on_delivery_error: "AdvanceImmediately" },
        { step_index: 2, delay_sec: 900, channel: "HardwareSms", template_id: "sms-page", destination_id: "sms-primary", target_contact_ids: ["anna.nowak"], target_group_ids: [], on_delivery_error: "WaitNormal" },
      ],
      ai_config: {
        enabled: true,
        auto_investigate: true,
        ai_profile_id: "opencode-primary",
        agent_override: "sre-triage",
        model_override: "",
        permission_policy_override: "ApprovalRequired",
        allow_media_evidence_override: false,
        prompt_instructions: "Summarize likely root cause, correlate recent deploys and downstream latency, and propose safe mitigations.",
      },
    },
    {
      id: "daytime-notice",
      name: "Daytime notice",
      description: "Single quiet push for non-urgent daytime events.",
      steps: [
        { step_index: 0, delay_sec: 0, channel: "IosPush", template_id: "push-standard", target_contact_ids: ["piotr.zielinski"], target_group_ids: [], on_delivery_error: "WaitNormal" },
      ],
    },
  ];

  const routingRules = [
    { id: "person-at-night", name: "Person on site at night", priority: 10, enabled: true, source_type: "frigate", min_severity: "High", conditions: [{ key: "label", op: "Equals", value: "person", values: [] }, { key: "camera", op: "InList", value: "", values: ["front-entrance", "driveway", "loading-dock"] }], time_window: { start_minute: 1260, end_minute: 360 }, escalation_path_id: "site-security", grace_window_sec: 30, requires_ack: true, auto_resolve_on_clear: true },
    { id: "critical-anything", name: "Any critical signal", priority: 20, enabled: true, source_type: "", min_severity: "Critical", conditions: [], escalation_path_id: "site-security", grace_window_sec: 0, requires_ack: true, auto_resolve_on_clear: true },
    { id: "monitoring", name: "Monitoring alerts", priority: 50, enabled: true, source_type: "alertmanager", min_severity: "Warning", conditions: [], escalation_path_id: "infrastructure", grace_window_sec: 0, requires_ack: true, auto_resolve_on_clear: false },
    { id: "camera-daytime", name: "Camera activity by day", priority: 80, enabled: true, source_type: "frigate", conditions: [], escalation_path_id: "daytime-notice", grace_window_sec: 60, requires_ack: false, auto_resolve_on_clear: true },
  ];

  const devices = [
    { id: "dev-jan-iphone", contact_id: "jan.kowalski", name: "Jan's iPhone", platform: "ios", environment: "production", critical_alerts_enabled: true, live_activities_enabled: true, registered_at_ms: now - 40 * day, last_seen_at_ms: now - 2 * min },
    { id: "dev-anna-iphone", contact_id: "anna.nowak", name: "Anna's iPhone", platform: "ios", environment: "production", critical_alerts_enabled: true, live_activities_enabled: true, registered_at_ms: now - 31 * day, last_seen_at_ms: now - 18 * min },
  ];

  const destinations = [
    {
      id: "sms-primary",
      kind: "hardware_sms",
      name: "Primary LTE SMS gateway",
      enabled: true,
      sms: {
        mode: "hilink",
        gateway_url: "http://192.0.2.1",
        test_redirect_phone: "+15550199",
        test_prefix: "[TEST] ",
        auth_username: "admin",
        has_auth_secret: true,
        auth_header: "Authorization",
        from_number: "",
        device_path: "",
        baud_rate: 115200,
      },
      updated_at_ms: now - 12 * day,
      effective_test_redirect_configured: true,
    },
  ];

  const sources = [
    {
      source_type: "alertmanager",
      source_id: "default",
      enabled: true,
      config_json: JSON.stringify({
        alertmanager_url: "http://alertmanager.monitoring.svc.cluster.local:9093",
        prometheus_url: "http://prometheus.monitoring.svc.cluster.local:9090",
        troubleshoot_url: "https://runbooks.example.com/alerts/{{alertname}}",
      }),
      updated_at_ms: now - 4 * day,
    },
    {
      source_type: "frigate",
      source_id: "default",
      enabled: true,
      config_json: JSON.stringify({
        base_url: "http://frigate.security.svc.cluster.local:5000",
        mqtt_broker: "mqtt://mosquitto.security.svc.cluster.local:1883",
        mqtt_topic_prefix: "frigate",
        correlation_scope: "camera",
        grace_window_sec: 30,
      }),
      updated_at_ms: now - 6 * day,
    },
    {
      source_type: "clickhouse",
      source_id: "default",
      enabled: true,
      config_json: JSON.stringify({
        base_url: "https://clickhouse.example.com:8443",
        database: "observability",
        username: "triage_ro",
        has_password: true,
        timeout_sec: 10,
        max_result_rows: 100,
      }),
      updated_at_ms: now - 2 * day,
    },
  ];

  const sourceHealth = [
    { source_type: "alertmanager", source_id: "default", healthy: true, status_message: "Webhook active · Prometheus 3.16 connected", last_signal_at_ms: now - 3 * min },
    { source_type: "frigate", source_id: "default", healthy: true, status_message: "MQTT subscribed · 3 cameras reachable", last_signal_at_ms: now - 1 * min },
    { source_type: "clickhouse", source_id: "default", healthy: true, status_message: "2 monitors active · 0 errors", last_signal_at_ms: now - 45_000 },
  ];

  const clickhouseSql =
    "SELECT service, status_code, count() AS errors, round(quantile(0.95)(duration_ms), 1) AS p95_ms\n" +
    "FROM observability.http_requests\n" +
    "WHERE timestamp >= now() - INTERVAL 5 MINUTE AND status_code >= 500\n" +
    "GROUP BY service, status_code\n" +
    "HAVING errors >= 25\n" +
    "ORDER BY errors DESC";

  const sourceMonitors = [
    {
      id: "http_5xx_spike",
      source_type: "clickhouse",
      source_id: "default",
      name: "HTTP 5xx error spike",
      enabled: true,
      interval_sec: 60,
      for_consecutive: 2,
      clear_after_misses: 2,
      severity: "High",
      title_template: "ClickHouse: {{errors}} HTTP {{status_code}} errors on {{service}}",
      summary_template: "Service {{service}} returned {{errors}} HTTP {{status_code}} responses in the last 5m (p95 {{p95_ms}} ms).",
      static_attributes: { team: "platform" },
      spec_json: JSON.stringify({
        sql: clickhouseSql,
        database_override: "observability",
        eval_mode: "rows",
        threshold_op: ">",
        threshold_value: 0,
        value_column: "",
        severity_column: "",
        correlation_columns: ["service", "status_code"],
      }),
      updated_at_ms: now - 2 * day,
      active_alerts: 1,
      last_run_at_ms: now - 18_000,
      last_ok_at_ms: now - 18_000,
      last_duration_ms: 24,
      last_match_count: 3,
      last_error: "",
    },
    {
      id: "ingestion_lag_threshold",
      source_type: "clickhouse",
      source_id: "default",
      name: "Event ingestion lag",
      enabled: true,
      interval_sec: 120,
      for_consecutive: 2,
      clear_after_misses: 1,
      severity: "Warning",
      title_template: "Ingestion lag {{lag_sec}}s exceeds 30s threshold",
      summary_template: "ClickHouse ingestion pipeline is lagging by {{lag_sec}}s.",
      static_attributes: { team: "data" },
      spec_json: JSON.stringify({
        sql: "SELECT max(dateDiff('second', event_time, ingested_at)) AS lag_sec FROM observability.events WHERE ingested_at >= now() - INTERVAL 10 MINUTE",
        database_override: "observability",
        eval_mode: "threshold",
        threshold_op: ">=",
        threshold_value: 30,
        value_column: "lag_sec",
        severity_column: "",
        correlation_columns: [],
      }),
      updated_at_ms: now - 1 * day,
      active_alerts: 0,
      last_run_at_ms: now - 42_000,
      last_ok_at_ms: now - 42_000,
      last_duration_ms: 14,
      last_match_count: 1,
      last_error: "",
    },
  ];

  const diskExpr = '100 - (node_filesystem_avail_bytes{mountpoint="/var/lib/postgresql"} / node_filesystem_size_bytes{mountpoint="/var/lib/postgresql"}) * 100';
  const latencyExpr = 'histogram_quantile(0.99, sum by (le, service) (rate(http_request_duration_seconds_bucket{service="checkout-api"}[5m]))) * 1000';
  const upsExpr = 'nut_battery_charge_percent{ups="rack-primary"}';

  const incidents = [
    {
      id: "inc_front_entrance",
      source_type: "frigate",
      source_id: "default",
      correlation_key: "frigate:front-entrance",
      title: "Person at front entrance",
      summary: "Person detected near the front door while armed away (confidence 94%).",
      severity: "Critical",
      status: "New",
      activity_state: "Live",
      requires_ack: true,
      is_test: false,
      dry_run: false,
      auto_resolve_on_clear: true,
      time_scale: 1,
      escalation_path_id: "site-security",
      routing_rule_id: "person-at-night",
      grace_until_ms: null,
      attributes: {
        camera: "front-entrance",
        cameras: "front-entrance, driveway",
        label: "person",
        zones: "porch, walkway",
        score: "0.94",
        alarm_state: "armed_away",
      },
      evidence_refs: [
        ...Array.from({ length: 22 }, (_, i) => {
          const camera = ["driveway", "driveway", "front-entrance", "driveway", "front-entrance", "front-entrance"][i % 6];
          const id = `${((now - 2 * min - 15_000 + i * 4_700) / 1000).toFixed(6)}-${camera}`;
          return { kind: "camera_snapshot", id, label: `Camera ${camera} snapshot`, local_path: `/sources/frigate/events/${id}/snapshot.jpg` };
        }),
        { kind: "camera_live", id: "front-entrance", label: "Front entrance LIVE", local_path: "/sources/frigate/cameras/front-entrance/stream" },
      ],
      signal_count: 3,
      created_at_ms: now - 2 * min - 15_000,
      updated_at_ms: now - 35_000,
      last_signal_at_ms: now - 35_000,
      acked_at_ms: null,
      acked_by: null,
      closed_at_ms: null,
      closed_by: null,
    },
    {
      id: "inc_disk_pressure",
      source_type: "alertmanager",
      source_id: "default",
      correlation_key: "alertmanager:disk-prod-db-02",
      title: "Filesystem 93% full on prod-db-02",
      summary: "PostgreSQL data volume on prod-db-02 exceeded the 90% critical threshold.",
      severity: "High",
      status: "Acked",
      activity_state: "Live",
      requires_ack: true,
      is_test: false,
      dry_run: false,
      auto_resolve_on_clear: false,
      time_scale: 1,
      escalation_path_id: "infrastructure",
      routing_rule_id: "monitoring",
      grace_until_ms: null,
      attributes: {
        alertname: "NodeFilesystemAlmostOutOfSpace",
        instance: "prod-db-02.example.com",
        namespace: "databases",
        mountpoint: "/var/lib/postgresql",
        severity: "high",
        expr: diskExpr,
        generator_url: `https://prometheus.example.com/graph?g0.expr=${encodeURIComponent(diskExpr)}&g0.tab=0`,
      },
      evidence_refs: [],
      signal_count: 4,
      created_at_ms: now - 26 * min,
      updated_at_ms: now - 6 * min,
      last_signal_at_ms: now - 6 * min,
      acked_at_ms: now - 21 * min,
      acked_by: "jan.kowalski",
      closed_at_ms: null,
      closed_by: null,
    },
    {
      id: "inc_api_latency",
      source_type: "alertmanager",
      source_id: "default",
      correlation_key: "alertmanager:checkout-latency",
      title: "Checkout API p99 latency above 800ms",
      summary: "Sustained p99 latency spike on checkout-api in eu-west-1 for 5m.",
      severity: "Warning",
      status: "New",
      activity_state: "Live",
      requires_ack: true,
      is_test: false,
      dry_run: false,
      auto_resolve_on_clear: true,
      time_scale: 1,
      escalation_path_id: "infrastructure",
      routing_rule_id: "monitoring",
      grace_until_ms: null,
      attributes: {
        alertname: "CheckoutApiHighLatency",
        service: "checkout-api",
        region: "eu-west-1",
        severity: "warning",
        expr: latencyExpr,
        generator_url: `https://prometheus.example.com/graph?g0.expr=${encodeURIComponent(latencyExpr)}&g0.tab=0`,
      },
      evidence_refs: [],
      signal_count: 2,
      created_at_ms: now - 8 * min,
      updated_at_ms: now - 2 * min,
      last_signal_at_ms: now - 2 * min,
      acked_at_ms: null,
      acked_by: null,
      closed_at_ms: null,
      closed_by: null,
    },
    {
      id: "inc_ups_battery",
      source_type: "alertmanager",
      source_id: "default",
      correlation_key: "alertmanager:ups-battery",
      title: "Rack UPS switched to battery power",
      summary: "Mains power briefly dropped; utility power restored after 4 minutes.",
      severity: "High",
      status: "Resolved",
      activity_state: "Quiet",
      requires_ack: true,
      is_test: false,
      dry_run: false,
      auto_resolve_on_clear: true,
      time_scale: 1,
      escalation_path_id: "infrastructure",
      routing_rule_id: "monitoring",
      grace_until_ms: null,
      attributes: {
        alertname: "UpsOnBattery",
        ups: "rack-primary",
        severity: "high",
        expr: upsExpr,
        generator_url: `https://prometheus.example.com/graph?g0.expr=${encodeURIComponent(upsExpr)}&g0.tab=0`,
      },
      evidence_refs: [],
      signal_count: 2,
      created_at_ms: now - 58 * min,
      updated_at_ms: now - 52 * min,
      last_signal_at_ms: now - 54 * min,
      acked_at_ms: now - 56 * min,
      acked_by: "jan.kowalski",
      closed_at_ms: now - 52 * min,
      closed_by: "jan.kowalski",
    },
    {
      id: "inc_loading_dock",
      source_type: "frigate",
      source_id: "default",
      correlation_key: "frigate:loading-dock",
      title: "Person at loading dock",
      summary: "Scheduled parcel delivery confirmed as false alarm; cancellation SMS sent.",
      severity: "High",
      status: "FalseAlarm",
      activity_state: "Quiet",
      requires_ack: true,
      is_test: false,
      dry_run: false,
      auto_resolve_on_clear: true,
      time_scale: 1,
      escalation_path_id: "site-security",
      routing_rule_id: "person-at-night",
      grace_until_ms: null,
      attributes: {
        camera: "loading-dock",
        label: "person",
        zones: "loading-dock",
        score: "0.91",
      },
      evidence_refs: [
        { kind: "camera_snapshot", id: "evt-20418", label: "Loading dock", local_path: "/sources/frigate/events/evt-20418/snapshot.jpg" },
      ],
      signal_count: 2,
      created_at_ms: now - 3 * hour - 12 * min,
      updated_at_ms: now - 3 * hour - 8 * min,
      last_signal_at_ms: now - 3 * hour - 10 * min,
      acked_at_ms: now - 3 * hour - 9 * min,
      acked_by: "anna.nowak",
      closed_at_ms: now - 3 * hour - 8 * min,
      closed_by: "anna.nowak",
    },
    {
      id: "inc_clickhouse_errors",
      source_type: "clickhouse",
      source_id: "default",
      correlation_key: "mon:clickhouse:default:http_5xx_spike:service=checkout-api|status_code=503",
      title: "ClickHouse: 148 HTTP 503 errors on checkout-api",
      summary: "Service checkout-api returned 148 HTTP 503 responses in the last 5m (p95 812.4 ms).",
      severity: "High",
      status: "Acked",
      activity_state: "Live",
      requires_ack: true,
      is_test: false,
      dry_run: false,
      auto_resolve_on_clear: true,
      time_scale: 1,
      escalation_path_id: "infrastructure",
      routing_rule_id: "monitoring",
      grace_until_ms: null,
      attributes: {
        clickhouse_source_id: "default",
        clickhouse_query_id: "http_5xx_spike",
        clickhouse_query_name: "HTTP 5xx error spike",
        clickhouse_database: "observability",
        clickhouse_eval_mode: "rows",
        clickhouse_sql: clickhouseSql,
        service: "checkout-api",
        status_code: "503",
        errors: "148",
        p95_ms: "812.4",
        row_count: "3",
        team: "platform",
      },
      evidence_refs: [],
      signal_count: 4,
      created_at_ms: now - 12 * min,
      updated_at_ms: now - 18_000,
      last_signal_at_ms: now - 18_000,
      acked_at_ms: now - 9 * min,
      acked_by: "jan.kowalski",
      closed_at_ms: null,
      closed_by: null,
    },
  ];

  // A lost node: one incident pages for the alerts it causes, and the critical one still pages by itself.
  const grouped = (id, title, minutesAgo, attributes, extra = {}) => ({
    id,
    source_type: "alertmanager",
    source_id: "default",
    correlation_key: `alertmanager:${id}`,
    title,
    summary: "",
    severity: "Warning",
    status: "New",
    activity_state: "Live",
    requires_ack: true,
    is_test: false,
    dry_run: false,
    auto_resolve_on_clear: true,
    time_scale: 1,
    escalation_path_id: null,
    routing_rule_id: "monitoring",
    grace_until_ms: null,
    attributes: { cluster: "example", "triage.group_node": "worker-3", "triage.group_scope": "example", ...attributes },
    evidence_refs: [],
    signal_count: 1,
    created_at_ms: now - minutesAgo * min,
    updated_at_ms: now - minutesAgo * min,
    last_signal_at_ms: now - minutesAgo * min,
    acked_at_ms: null,
    acked_by: null,
    closed_at_ms: null,
    closed_by: null,
    ...extra,
  });
  // Pages someone else, so it shows only among everyone's incidents.
  incidents.push(
    grouped("inc_courier_van", "Vehicle in the driveway", 6, { camera: "driveway", label: "car" }, {
      source_type: "frigate", severity: "Info", summary: "A van has been parked for five minutes.", escalation_path_id: "daytime-notice", routing_rule_id: "camera-daytime",
    }),
  );
  const covered = { "triage.group_id": "inc_node_lost", "triage.group_silent": "1", "triage.group_role": "effect" };
  incidents.push(
    grouped(
      "inc_node_lost",
      "Node worker-3 is not ready",
      14,
      { alertname: "KubeNodeNotReady", node: "worker-3", "triage.group_role": "cause", "triage.group_total": "4", "triage.group_active": "3" },
      { summary: "The node has stopped reporting to the cluster.", escalation_path_id: "infrastructure" },
    ),
    grouped("inc_pod_checkout", "Pod is not ready", 12, { alertname: "KubePodNotReady", namespace: "shop", pod: "checkout-7c9f", ...covered }),
    grouped("inc_pod_search", "Pod is not ready", 12, { alertname: "KubePodNotReady", namespace: "shop", pod: "search-0", ...covered }),
    grouped("inc_ds_agent", "Rollout of a DaemonSet is stuck", 9, { alertname: "KubeDaemonSetRolloutStuck", namespace: "monitoring", daemonset: "log-agent", ...covered }),
    grouped("inc_target_down", "Metrics endpoint is down", 11, { alertname: "TargetDown", namespace: "monitoring", job: "node-exporter", ...covered }, { status: "Resolved", activity_state: "Quiet", closed_at_ms: now - 4 * min, closed_by: "source:alertmanager" }),
    grouped(
      "inc_db_primary",
      "Database has no primary",
      10,
      { alertname: "DatabaseNoPrimary", namespace: "databases", statefulset: "orders-db", "triage.group_id": "inc_node_lost", "triage.group_role": "effect" },
      { severity: "Critical", status: "Acked", acked_at_ms: now - 8 * min, acked_by: "jan.kowalski", escalation_path_id: "infrastructure" },
    ),
  );

  // Wire contract: EscalationRun { id, incident_id, escalation_path_id, status, current_step_index, next_step_due_at_ms, started_at_ms, updated_at_ms }
  const escalationRuns = {
    inc_front_entrance: {
      id: "run_front_entrance",
      incident_id: "inc_front_entrance",
      escalation_path_id: "site-security",
      status: "Active",
      current_step_index: 2,
      next_step_due_at_ms: now + 45_000,
      started_at_ms: now - 2 * min - 15_000,
      updated_at_ms: now - 1 * min - 15_000,
    },
    inc_node_lost: {
      id: "run_node_lost",
      incident_id: "inc_node_lost",
      escalation_path_id: "infrastructure",
      status: "Active",
      current_step_index: 1,
      next_step_due_at_ms: now + 4 * min + 20_000,
      started_at_ms: now - 14 * min,
      updated_at_ms: now - min,
    },
    inc_disk_pressure: {
      id: "run_disk_pressure",
      incident_id: "inc_disk_pressure",
      escalation_path_id: "infrastructure",
      status: "Acked",
      current_step_index: 1,
      next_step_due_at_ms: null,
      started_at_ms: now - 26 * min,
      updated_at_ms: now - 21 * min,
    },
    inc_api_latency: {
      id: "run_api_latency",
      incident_id: "inc_api_latency",
      escalation_path_id: "infrastructure",
      status: "Active",
      current_step_index: 1,
      next_step_due_at_ms: now + 2 * min + 15_000,
      started_at_ms: now - 8 * min,
      updated_at_ms: now - 8 * min + 700,
    },
    inc_ups_battery: {
      id: "run_ups_battery",
      incident_id: "inc_ups_battery",
      escalation_path_id: "infrastructure",
      status: "Completed",
      current_step_index: 1,
      next_step_due_at_ms: null,
      started_at_ms: now - 58 * min,
      updated_at_ms: now - 52 * min,
    },
    inc_loading_dock: {
      id: "run_loading_dock",
      incident_id: "inc_loading_dock",
      escalation_path_id: "site-security",
      status: "Cancelled",
      current_step_index: 2,
      next_step_due_at_ms: null,
      started_at_ms: now - 3 * hour - 12 * min,
      updated_at_ms: now - 3 * hour - 8 * min,
    },
    inc_clickhouse_errors: {
      id: "run_clickhouse_errors",
      incident_id: "inc_clickhouse_errors",
      escalation_path_id: "infrastructure",
      status: "Acked",
      current_step_index: 1,
      next_step_due_at_ms: null,
      started_at_ms: now - 12 * min,
      updated_at_ms: now - 9 * min,
    },
  };

  // Wire contract: DeliveryAttempt { id, incident_id, escalation_run_id, step_index, channel, contact_id, destination, template_id, cancel_template_id, is_cancel, status, rendered_text, error_message, created_at_ms }
  const deliveryAttempts = {
    inc_front_entrance: [
      {
        id: "del_1",
        incident_id: "inc_front_entrance",
        escalation_run_id: "run_front_entrance",
        step_index: 0,
        channel: "IosPush",
        contact_id: "jan.kowalski",
        destination: "Jan's iPhone",
        template_id: "push-standard",
        cancel_template_id: null,
        is_cancel: false,
        status: "Sent",
        rendered_text: "[Critical] Person at front entrance — Open Triage to respond.",
        error_message: "",
        created_at_ms: now - 2 * min - 14_000,
      },
      {
        id: "del_2",
        incident_id: "inc_front_entrance",
        escalation_run_id: "run_front_entrance",
        step_index: 1,
        channel: "IosCritical",
        contact_id: "jan.kowalski",
        destination: "Jan's iPhone",
        template_id: "push-critical",
        cancel_template_id: null,
        is_cancel: false,
        status: "Sent",
        rendered_text: "Unacknowledged: Person at front entrance — Repeats until acknowledged.",
        error_message: "",
        created_at_ms: now - 1 * min - 15_000,
      },
      {
        id: "del_3",
        incident_id: "inc_front_entrance",
        escalation_run_id: "run_front_entrance",
        step_index: 1,
        channel: "IosCritical",
        contact_id: "anna.nowak",
        destination: "Anna's iPhone",
        template_id: "push-critical",
        cancel_template_id: null,
        is_cancel: false,
        status: "Sent",
        rendered_text: "Unacknowledged: Person at front entrance — Repeats until acknowledged.",
        error_message: "",
        created_at_ms: now - 1 * min - 15_000,
      },
    ],
    inc_node_lost: [
      {
        id: "del_node_1",
        incident_id: "inc_node_lost",
        escalation_run_id: "run_node_lost",
        step_index: 0,
        channel: "IosPush",
        contact_id: "jan.kowalski",
        destination: "Jan's iPhone",
        template_id: "push-standard",
        cancel_template_id: null,
        is_cancel: false,
        status: "Sent",
        rendered_text: "[Warning] Node worker-3 is not ready",
        error_message: "",
        created_at_ms: now - 14 * min + 600,
      },
    ],
    inc_disk_pressure: [
      {
        id: "del_4",
        incident_id: "inc_disk_pressure",
        escalation_run_id: "run_disk_pressure",
        step_index: 0,
        channel: "IosPush",
        contact_id: "jan.kowalski",
        destination: "Jan's iPhone",
        template_id: "push-standard",
        cancel_template_id: null,
        is_cancel: false,
        status: "Sent",
        rendered_text: "[High] Filesystem 93% full on prod-db-02 — Open Triage to respond.",
        error_message: "",
        created_at_ms: now - 26 * min + 800,
      },
    ],
    inc_api_latency: [
      {
        id: "del_5",
        incident_id: "inc_api_latency",
        escalation_run_id: "run_api_latency",
        step_index: 0,
        channel: "IosPush",
        contact_id: "jan.kowalski",
        destination: "Jan's iPhone",
        template_id: "push-standard",
        cancel_template_id: null,
        is_cancel: false,
        status: "Sent",
        rendered_text: "[Warning] Checkout API p99 latency above 800ms — Open Triage to respond.",
        error_message: "",
        created_at_ms: now - 8 * min + 700,
      },
    ],
    inc_loading_dock: [
      {
        id: "del_6",
        incident_id: "inc_loading_dock",
        escalation_run_id: "run_loading_dock",
        step_index: 2,
        channel: "HardwareSms",
        contact_id: "security-desk",
        destination: "+15550110",
        template_id: "sms-cancel",
        cancel_template_id: null,
        is_cancel: true,
        status: "Sent",
        rendered_text: "FALSE ALARM: Person at loading dock. No action needed, thank you.",
        error_message: "",
        created_at_ms: now - 3 * hour - 8 * min + 1400,
      },
    ],
  };

  // Wire contract: IncidentEvent { id, incident_id, event_type, actor, message, payload_json, created_at_ms }
  const timelines = {
    inc_front_entrance: [
      {
        id: "ev_1",
        incident_id: "inc_front_entrance",
        event_type: "incident_created",
        actor: "frigate/default",
        message: "Person detected on front-entrance (score 0.94, zone: porch)",
        payload_json: JSON.stringify({ summary: "Person detected near the front door while armed away (confidence 94%)." }),
        created_at_ms: now - 2 * min - 15_000,
      },
      {
        id: "ev_2",
        incident_id: "inc_front_entrance",
        event_type: "escalation_step_executed",
        actor: "escalation",
        message: "Step 1 executed via IosPush",
        payload_json: JSON.stringify({ step_index: 0, channel: "IosPush", failed: false }),
        created_at_ms: now - 2 * min - 14_000,
      },
      {
        id: "ev_3",
        incident_id: "inc_front_entrance",
        event_type: "signal_update",
        actor: "frigate/default",
        message: "Person still present near front entrance; snapshot updated",
        payload_json: "{}",
        created_at_ms: now - 1 * min - 30_000,
      },
      {
        id: "ev_4",
        incident_id: "inc_front_entrance",
        event_type: "escalation_step_executed",
        actor: "escalation",
        message: "Step 2 executed via IosCritical",
        payload_json: JSON.stringify({ step_index: 1, channel: "IosCritical", failed: false }),
        created_at_ms: now - 1 * min - 15_000,
      },
      {
        id: "ev_5",
        incident_id: "inc_front_entrance",
        event_type: "signal_update",
        actor: "frigate/default",
        message: "Correlated activity on secondary camera driveway",
        payload_json: "{}",
        created_at_ms: now - 35_000,
      },
    ],
    inc_node_lost: [
      { id: "ev_node_1", incident_id: "inc_node_lost", event_type: "incident_created", actor: "source:alertmanager", message: "KubeNodeNotReady firing on worker-3", payload_json: "{}", created_at_ms: now - 14 * min },
      { id: "ev_node_2", incident_id: "inc_node_lost", event_type: "escalation_step_executed", actor: "escalation", message: "Step 1 executed via IosPush", payload_json: JSON.stringify({ step_index: 0, channel: "IosPush", failed: false }), created_at_ms: now - 14 * min + 600 },
    ],
    inc_pod_checkout: [
      { id: "ev_pod_1", incident_id: "inc_pod_checkout", event_type: "incident_created", actor: "source:alertmanager", message: "KubePodNotReady firing", payload_json: "{}", created_at_ms: now - 12 * min },
      { id: "ev_pod_2", incident_id: "inc_pod_checkout", event_type: "incident_grouped", actor: "system:grouping", message: "Node worker-3 is not ready", payload_json: "{}", created_at_ms: now - 12 * min + 50 },
    ],
    inc_disk_pressure: [
      {
        id: "ev_10",
        incident_id: "inc_disk_pressure",
        event_type: "incident_created",
        actor: "alertmanager/default",
        message: "NodeFilesystemAlmostOutOfSpace firing on prod-db-02.example.com",
        payload_json: JSON.stringify({ summary: "PostgreSQL data volume on prod-db-02 exceeded the 90% critical threshold." }),
        created_at_ms: now - 26 * min,
      },
      {
        id: "ev_11",
        incident_id: "inc_disk_pressure",
        event_type: "escalation_step_executed",
        actor: "escalation",
        message: "Step 1 executed via IosPush",
        payload_json: JSON.stringify({ step_index: 0, channel: "IosPush", failed: false }),
        created_at_ms: now - 26 * min + 800,
      },
      {
        id: "ev_12",
        incident_id: "inc_disk_pressure",
        event_type: "incident_acked",
        actor: "jan.kowalski",
        message: "Acknowledged by jan.kowalski",
        payload_json: "{}",
        created_at_ms: now - 21 * min,
      },
      {
        id: "ev_13",
        incident_id: "inc_disk_pressure",
        event_type: "operator_note",
        actor: "jan.kowalski",
        message: "Paused bulk backfill job and triggered pg_archivecleanup; usage stabilizing at 93.4%.",
        payload_json: "{}",
        created_at_ms: now - 11 * min,
      },
    ],
    inc_api_latency: [
      {
        id: "ev_20",
        incident_id: "inc_api_latency",
        event_type: "incident_created",
        actor: "alertmanager/default",
        message: "CheckoutApiHighLatency firing (p99 = 842ms)",
        payload_json: JSON.stringify({ summary: "Sustained p99 latency spike on checkout-api in eu-west-1 for 5m." }),
        created_at_ms: now - 8 * min,
      },
      {
        id: "ev_21",
        incident_id: "inc_api_latency",
        event_type: "escalation_step_executed",
        actor: "escalation",
        message: "Step 1 executed via IosPush",
        payload_json: JSON.stringify({ step_index: 0, channel: "IosPush", failed: false }),
        created_at_ms: now - 8 * min + 700,
      },
    ],
    inc_ups_battery: [
      {
        id: "ev_30",
        incident_id: "inc_ups_battery",
        event_type: "incident_created",
        actor: "alertmanager/default",
        message: "UpsOnBattery firing (rack-primary)",
        payload_json: "{}",
        created_at_ms: now - 58 * min,
      },
      {
        id: "ev_31",
        incident_id: "inc_ups_battery",
        event_type: "incident_acked",
        actor: "jan.kowalski",
        message: "Acknowledged by jan.kowalski",
        payload_json: "{}",
        created_at_ms: now - 56 * min,
      },
      {
        id: "ev_32",
        incident_id: "inc_ups_battery",
        event_type: "incident_resolved",
        actor: "jan.kowalski",
        message: "Resolved by jan.kowalski: Mains power restored; battery charging back to 100%",
        payload_json: "{}",
        created_at_ms: now - 52 * min,
      },
    ],
    inc_loading_dock: [
      {
        id: "ev_40",
        incident_id: "inc_loading_dock",
        event_type: "incident_created",
        actor: "frigate/default",
        message: "Person detected on loading-dock (score 0.91)",
        payload_json: "{}",
        created_at_ms: now - 3 * hour - 12 * min,
      },
      {
        id: "ev_41",
        incident_id: "inc_loading_dock",
        event_type: "incident_false_alarm",
        actor: "anna.nowak",
        message: "Marked as false alarm by anna.nowak: Scheduled parcel delivery",
        payload_json: "{}",
        created_at_ms: now - 3 * hour - 8 * min,
      },
      {
        id: "ev_42",
        incident_id: "inc_loading_dock",
        event_type: "false_alarm_cancels_dispatched",
        actor: "escalation",
        message: "Sent 1 Hardware SMS cancellation",
        payload_json: "{}",
        created_at_ms: now - 3 * hour - 8 * min + 1400,
      },
    ],
    inc_clickhouse_errors: [
      {
        id: "ev_50",
        incident_id: "inc_clickhouse_errors",
        event_type: "incident_created",
        actor: "clickhouse/default",
        message: "SQL query http_5xx_spike matched 3 rows (for_consecutive=2)",
        payload_json: "{}",
        created_at_ms: now - 12 * min,
      },
      {
        id: "ev_51",
        incident_id: "inc_clickhouse_errors",
        event_type: "incident_acked",
        actor: "jan.kowalski",
        message: "Acknowledged by jan.kowalski",
        payload_json: "{}",
        created_at_ms: now - 9 * min,
      },
      {
        id: "ev_52",
        incident_id: "inc_clickhouse_errors",
        event_type: "operator_note",
        actor: "jan.kowalski",
        message: "Upstream payment gateway timeout spike confirmed; circuit breaker engaged.",
        payload_json: "{}",
        created_at_ms: now - 4 * min,
      },
    ],
  };

  function makePromqlResponse(incident, range = "1h") {
    const durMap = { "15m": 900, "1h": 3600, "6h": 21600, "24h": 86400 };
    const stepMap = { "15m": 15, "1h": 60, "6h": 300, "24h": 900 };
    const validRange = durMap[range] ? range : "1h";
    const durSec = durMap[validRange];
    const stepSec = stepMap[validRange];
    const nowSec = Math.floor(now / 1000);
    const isClosed = incident.status === "Resolved" || incident.status === "FalseAlarm";
    const endSec = isClosed && incident.closed_at_ms ? Math.min(nowSec, Math.floor(incident.closed_at_ms / 1000) + 300) : nowSec;
    const startSec = endSec - durSec;

    const buildSeries = (defs) => {
      const series = defs.map((def, idx) => {
        const points = [];
        const total = Math.max(2, Math.floor((endSec - startSec) / stepSec));
        for (let i = 0; i <= total; i++) {
          const ts = startSec + i * stepSec;
          const frac = i / total;
          const val = Math.round(def.fn(frac, i) * 100) / 100;
          points.push({ ts_ms: ts * 1000, value: val });
        }
        const latest = points[points.length - 1];
        return {
          id: String(idx),
          label: def.label,
          metric: def.metric,
          matched_incident: def.matched,
          match_score: def.matched ? 10 : 0,
          latest_value: latest.value,
          latest_at_ms: latest.ts_ms,
          points,
        };
      });
      const instant = series.map((s) => ({
        label: s.label,
        metric: s.metric,
        matched_incident: s.matched_incident,
        match_score: s.match_score,
        value: s.latest_value,
        timestamp_ms: s.latest_at_ms,
      }));
      return {
        ok: true,
        configured: true,
        incident_id: incident.id,
        expr: incident.attributes.expr || "",
        generator_url: incident.attributes.generator_url || "",
        range: validRange,
        window_mode: isClosed ? "frozen" : "live",
        start_ms: startSec * 1000,
        end_ms: endSec * 1000,
        step_sec: stepSec,
        opened_at_ms: incident.created_at_ms,
        resolved_at_ms: incident.closed_at_ms ?? null,
        truncated_series: 0,
        series,
        instant,
        error: "",
      };
    };

    if (incident.id === "inc_disk_pressure") {
      return buildSeries([
        {
          label: "prod-db-02 · /var/lib/postgresql",
          metric: { instance: "prod-db-02.example.com", mountpoint: "/var/lib/postgresql" },
          matched: true,
          fn: (f) => {
            const ramp = f < 0.45 ? 81.2 + f * 15.5 : 88.2 + Math.pow((f - 0.45) / 0.55, 0.75) * 5.2;
            const wave = Math.sin(f * 19) * 0.25 + Math.cos(f * 7) * 0.15;
            return Math.min(93.8, ramp + wave);
          },
        },
        {
          label: "prod-db-01 · /var/lib/postgresql",
          metric: { instance: "prod-db-01.example.com", mountpoint: "/var/lib/postgresql" },
          matched: false,
          fn: (f) => 68.4 + f * 1.1 + Math.sin(f * 13 + 1.2) * 0.4,
        },
        {
          label: "prod-db-03 · /var/lib/postgresql",
          metric: { instance: "prod-db-03.example.com", mountpoint: "/var/lib/postgresql" },
          matched: false,
          fn: (f) => 62.1 + f * 0.6 + Math.cos(f * 11 + 0.4) * 0.35,
        },
      ]);
    }

    return buildSeries([
      {
        label: "checkout-api · eu-west-1",
        metric: { service: "checkout-api", region: "eu-west-1" },
        matched: true,
        fn: (f) => (f < 0.72 ? 210 + Math.sin(f * 18) * 18 : 240 + ((f - 0.72) / 0.28) * 630 + Math.sin(f * 31) * 25),
      },
      {
        label: "checkout-api · us-east-1",
        metric: { service: "checkout-api", region: "us-east-1" },
        matched: false,
        fn: (f) => 195 + Math.cos(f * 14) * 14,
      },
    ]);
  }

  return {
    me: {
      actor: "jan.kowalski",
      email: "jan.kowalski@example.com",
      groups: ["triage-admins"],
      scopes: ["Admin"],
      role: "admin",
      auth_method: "api_token",
      profile: profiles[0],
      eligible_contacts: contacts.filter((c) => !c.is_external),
      watchdog: null,
    },
    profiles,
    contacts,
    groups,
    templates,
    escalationPaths,
    routingRules,
    devices,
    destinations,
    sources,
    sourceHealth,
    sourceMonitors,
    makeMonitorPreview(sourceType, sourceId, body = {}) {
      const monitorId = typeof body.id === "string" && body.id.trim() ? body.id.trim() : "http_5xx_spike";
      const isLag = monitorId === "ingestion_lag_threshold" || String(body.spec_json || "").includes("lag_sec");
      if (isLag) {
        const payload = {
          database: "observability",
          row_count: 1,
          total_rows: 1,
          columns: [{ name: "lag_sec", type: "UInt32" }],
          rows: [["12"]],
        };
        return {
          ok: true,
          source_type: sourceType,
          duration_ms: 14,
          would_fire: false,
          match_count: 0,
          truncated: false,
          sample_signals: [],
          result_json: JSON.stringify(payload),
          error: "",
        };
      }
      const payload = {
        database: "observability",
        row_count: 3,
        total_rows: 3,
        columns: [
          { name: "service", type: "String" },
          { name: "status_code", type: "UInt16" },
          { name: "errors", type: "UInt64" },
          { name: "p95_ms", type: "Float64" },
        ],
        rows: [
          ["checkout-api", "503", "148", "812.4"],
          ["billing-worker", "502", "41", "465.0"],
          ["search-gateway", "500", "29", "318.7"],
        ],
      };
      return {
        ok: true,
        source_type: sourceType,
        duration_ms: 24,
        would_fire: true,
        match_count: 3,
        truncated: false,
        sample_signals: [
          {
            correlation_key: `mon:clickhouse:${sourceId}:${monitorId}:service=checkout-api|status_code=503`,
            severity: body.severity || "High",
            title: "ClickHouse: 148 HTTP 503 errors on checkout-api",
            summary: "Service checkout-api returned 148 HTTP 503 responses in the last 5m (p95 812.4 ms).",
            attributes: { service: "checkout-api", status_code: "503", errors: "148", p95_ms: "812.4", team: "platform" },
          },
          {
            correlation_key: `mon:clickhouse:${sourceId}:${monitorId}:service=billing-worker|status_code=502`,
            severity: body.severity || "High",
            title: "ClickHouse: 41 HTTP 502 errors on billing-worker",
            summary: "Service billing-worker returned 41 HTTP 502 responses in the last 5m (p95 465.0 ms).",
            attributes: { service: "billing-worker", status_code: "502", errors: "41", p95_ms: "465.0", team: "platform" },
          },
          {
            correlation_key: `mon:clickhouse:${sourceId}:${monitorId}:service=search-gateway|status_code=500`,
            severity: body.severity || "High",
            title: "ClickHouse: 29 HTTP 500 errors on search-gateway",
            summary: "Service search-gateway returned 29 HTTP 500 responses in the last 5m (p95 318.7 ms).",
            attributes: { service: "search-gateway", status_code: "500", errors: "29", p95_ms: "318.7", team: "platform" },
          },
        ],
        result_json: JSON.stringify(payload),
        error: "",
      };
    },
    makeClickHouseContext(incident, refresh = false) {
      return {
        incident_id: incident.id,
        source_id: "default",
        query_id: "http_5xx_spike",
        query_name: "HTTP 5xx error spike",
        database: "observability",
        sql: clickhouseSql,
        eval_mode: "rows",
        threshold_op: ">",
        threshold_value: 0,
        value_column: "",
        mode: refresh ? "live" : "snapshot",
        fetched_at_ms: refresh ? now : now - 18_000,
        duration_ms: refresh ? 19 : 24,
        row_count: 3,
        truncated: false,
        columns: [
          { name: "service", type: "String" },
          { name: "status_code", type: "UInt16" },
          { name: "errors", type: "UInt64" },
          { name: "p95_ms", type: "Float64" },
        ],
        rows: [
          ["checkout-api", "503", "148", "812.4"],
          ["billing-worker", "502", "41", "465.0"],
          ["search-gateway", "500", "29", "318.7"],
        ],
        error: "",
      };
    },
    clickHouseDatabases: ["default", "observability", "analytics", "system"],
    makeClickHouseSchema(source, requestedDatabase = "") {
      let defaultDb = "observability";
      try {
        const cfg = JSON.parse(source.config_json || "{}");
        if (typeof cfg.database === "string" && cfg.database.trim()) defaultDb = cfg.database.trim();
      } catch {
        defaultDb = "observability";
      }
      const database = requestedDatabase.trim() || defaultDb;
      const defaultTables = [
        {
          name: "http_requests",
          engine: "MergeTree",
          columns: [
            { name: "timestamp", type: "DateTime" },
            { name: "service", type: "LowCardinality(String)" },
            { name: "status", type: "UInt16" },
            { name: "latency_ms", type: "Float64" },
            { name: "region", type: "LowCardinality(String)" },
          ],
        },
        {
          name: "service_errors",
          engine: "MergeTree",
          columns: [
            { name: "timestamp", type: "DateTime" },
            { name: "service", type: "LowCardinality(String)" },
            { name: "error_code", type: "String" },
            { name: "message", type: "String" },
          ],
        },
        {
          name: "queue_backlog",
          engine: "MergeTree",
          columns: [
            { name: "timestamp", type: "DateTime" },
            { name: "queue", type: "LowCardinality(String)" },
            { name: "depth", type: "UInt64" },
            { name: "oldest_age_sec", type: "Float64" },
          ],
        },
      ];
      const tablesByDb = {
        default: defaultTables,
        observability: defaultTables,
        analytics: [
          {
            name: "page_views",
            engine: "MergeTree",
            columns: [
              { name: "timestamp", type: "DateTime" },
              { name: "path", type: "String" },
              { name: "country", type: "LowCardinality(String)" },
              { name: "device_type", type: "LowCardinality(String)" },
              { name: "duration_ms", type: "UInt32" },
            ],
          },
          {
            name: "checkout_events",
            engine: "MergeTree",
            columns: [
              { name: "timestamp", type: "DateTime" },
              { name: "order_id", type: "String" },
              { name: "step", type: "LowCardinality(String)" },
              { name: "status", type: "LowCardinality(String)" },
              { name: "amount_usd", type: "Float64" },
            ],
          },
        ],
        system: [
          {
            name: "query_log",
            engine: "MergeTree",
            columns: [
              { name: "event_time", type: "DateTime" },
              { name: "type", type: "Enum8" },
              { name: "query_duration_ms", type: "UInt64" },
              { name: "read_rows", type: "UInt64" },
              { name: "memory_usage", type: "UInt64" },
              { name: "query", type: "String" },
            ],
          },
          {
            name: "metrics",
            engine: "SystemMetrics",
            columns: [
              { name: "metric", type: "String" },
              { name: "value", type: "Int64" },
              { name: "description", type: "String" },
            ],
          },
          {
            name: "parts",
            engine: "SystemParts",
            columns: [
              { name: "database", type: "String" },
              { name: "table", type: "String" },
              { name: "name", type: "String" },
              { name: "rows", type: "UInt64" },
              { name: "bytes_on_disk", type: "UInt64" },
              { name: "active", type: "UInt8" },
            ],
          },
        ],
      };
      return {
        ok: true,
        source_id: source.source_id,
        database,
        databases: ["default", "observability", "analytics", "system"],
        tables: Object.hasOwn(tablesByDb, database) ? tablesByDb[database] : [],
        functions: [
          "count",
          "countIf",
          "sum",
          "sumIf",
          "avg",
          "quantile",
          "uniqExact",
          "now",
          "toStartOfMinute",
          "toStartOfHour",
          "dateDiff",
          "multiIf",
          "round",
        ],
        truncated: false,
        duration_ms: 14,
        error: "",
      };
    },
    incidents,
    escalationRuns,
    deliveryAttempts,
    timelines,
    makePromqlResponse,
    aiProfiles: [
      {
        id: "opencode-primary",
        name: "Primary OpenCode",
        is_default: true,
        enabled: true,
        base_url: "https://opencode.example.com",
        auth_mode: "OAuth2AuthCode",
        auth_configured: true,
        oauth_connected: true,
        auth_status: "Ready",
        oauth_config: {
          issuer_url: "https://auth.example.com/oauth2",
          authorization_endpoint: "https://auth.example.com/oauth2/authorize",
          token_endpoint: "https://auth.example.com/oauth2/token",
          client_id: "triage-opencode-client",
          client_secret_configured: true,
          scopes: "openid profile email offline_access",
          audience: "https://opencode.example.com",
          token_source: "AccessToken",
        },
        extra_header_names: ["X-Workspace-Env"],
        default_agent: "sre-triage",
        default_model: "anthropic/claude-sonnet-4",
        location_directory: "/srv/runbooks",
        allow_media_evidence: false,
        permission_policy: "ApprovalRequired",
        timeout_ms: 45_000,
        created_at_ms: now - 12 * day,
        updated_at_ms: now - 2 * hour,
      },
      {
        id: "opencode-readonly",
        name: "Read-Only Watchdog",
        is_default: false,
        enabled: true,
        base_url: "https://opencode-ro.example.com",
        auth_mode: "Bearer",
        auth_configured: true,
        oauth_connected: false,
        auth_status: "Ready",
        oauth_config: {
          issuer_url: "",
          authorization_endpoint: "",
          token_endpoint: "",
          client_id: "",
          client_secret_configured: false,
          scopes: "openid profile email offline_access",
          audience: "",
          token_source: "AccessToken",
        },
        extra_header_names: [],
        default_agent: "investigator",
        default_model: "",
        location_directory: "/srv/docs",
        allow_media_evidence: false,
        permission_policy: "ReadOnly",
        timeout_ms: 30_000,
        created_at_ms: now - 5 * day,
        updated_at_ms: now - 1 * day,
      },
    ],
    aiProfileAgents: {
      "opencode-primary": [
        { id: "sre-triage", name: "SRE Triage", description: "Investigates production alerts and drafts safe mitigations.", mode: "primary" },
        { id: "postmortem-writer", name: "Postmortem Writer", description: "Synthesizes timelines into structured postmortems.", mode: "subagent" },
      ],
      "opencode-readonly": [
        { id: "investigator", name: "Read-Only Investigator", description: "Advises on alerts without executing write tools.", mode: "primary" },
      ],
    },
    aiProfileModels: {
      "opencode-primary": [
        { id: "anthropic/claude-sonnet-4", provider_id: "anthropic", model_id: "claude-sonnet-4", name: "Claude Sonnet 4", family: "claude", status: "active", variants: ["low", "medium", "high"] },
        { id: "openai/gpt-5.4", provider_id: "openai", model_id: "gpt-5.4", name: "GPT-5.4", family: "gpt", status: "active", variants: ["medium", "high"] },
        { id: "google/gemini-2.5-pro", provider_id: "google", model_id: "gemini-2.5-pro", name: "Gemini 2.5 Pro", family: "gemini", status: "active", variants: [] },
      ],
      "opencode-readonly": [
        { id: "anthropic/claude-sonnet-4", provider_id: "anthropic", model_id: "claude-sonnet-4", name: "Claude Sonnet 4", family: "claude", status: "active", variants: ["low", "high"] },
      ],
    },
    aiIncidentData: {
      inc_api_latency: {
        briefView: {
          enabled: true,
          auto_investigate: true,
          profile_id: "opencode-primary",
          brief: {
            id: "art_brief_checkout",
            incident_id: "inc_api_latency",
            kind: "Brief",
            status: "Ready",
            content_markdown:
              "**Summary:** `checkout-api` p99 latency in `eu-west-1` jumped from 180ms to 890ms four minutes after release `v2.48.3` rolled out.\n\n" +
              "**Likely root cause:** Connection pool saturation against the payments database replica triggered by an unindexed lookup in `VerifyCartDiscount`.\n\n" +
              "**Recommended next steps:**\n" +
              "- Inspect `checkout-api` tail logs for `pg_pool_timeout` warnings\n" +
              "- Verify replica CPU and active queries on `payments-db-ro-1`\n" +
              "- Prepare rollback to `v2.48.2` if p99 stays above 800ms for another 5m",
            structured_json: "{}",
            opencode_session_id: "ses_checkout_brief",
            error: "",
            created_at_ms: now - 7 * min,
            updated_at_ms: now - 6 * min,
          },
          snapshot_analysis: null,
          postmortem: null,
        },
        sessionView: {
          enabled: true,
          profile_id: "opencode-primary",
          permission_policy: "ApprovalRequired",
          session: {
            incident_id: "inc_api_latency",
            ai_profile_id: "opencode-primary",
            opencode_session_id: "ses_checkout_copilot",
            status: "WaitingApproval",
            last_error: "",
            session_generation: 1,
            created_at_ms: now - 5 * min,
            updated_at_ms: now - 1 * min,
          },
          messages: [
            {
              id: "msg_u1",
              role: "user",
              text: "Check whether the latency spike correlates with deploy v2.48.3 and if any database pool timeouts are appearing in checkout-api logs.",
              created_at_ms: now - 4 * min,
            },
            {
              id: "msg_a1",
              role: "assistant",
              text: `Deployment \`v2.48.3\` completed in \`eu-west-1\` at ${new Date(now - 12 * min).toISOString().slice(11, 16)} UTC — 4 minutes before \`CheckoutApiHighLatency\` fired. Prometheus histograms show queueing concentrated on \`POST /v1/checkout/confirm\`.\n\nI would like to inspect the last 100 lines of \`checkout-api\` logs to confirm \`pg_pool_timeout\` errors before recommending a rollback.`,
              created_at_ms: now - 3 * min,
            },
          ],
          pending_approvals: [
            {
              id: "appr_checkout_logs",
              incident_id: "inc_api_latency",
              opencode_session_id: "ses_checkout_copilot",
              opencode_request_id: "perm_logs_01",
              kind: "Permission",
              title: "Inspect checkout-api pod logs",
              detail_json: JSON.stringify({
                permission: "bash",
                command: "kubectl logs -n payments deploy/checkout-api --tail=100 --since=10m",
                reason: "Confirm whether pg_pool_timeout errors match the p99 latency spike after v2.48.3.",
              }),
              status: "Pending",
              resolved_by: "",
              resolution_json: "{}",
              created_at_ms: now - 2 * min,
              updated_at_ms: now - 2 * min,
            },
          ],
          brief: null,
          postmortem: null,
          snapshot_analysis: null,
        },
      },
    },
    smsStatus: {
      configured: true,
      mode: "hilink",
      healthy: true,
      signal_strength: 86,
      network_name: "LTE Home Carrier",
      sim_status: "ready",
      last_checked_at_ms: now - 25_000,
    },
    audit: [
      { id: "aud_1", operation_id: "incidents_ack", actor: "jan.kowalski", target: "inc_disk_pressure", result: "ok", idempotency_key: "idem-01", created_at_ms: now - 21 * min },
      { id: "aud_2", operation_id: "incidents_mark_false_alarm", actor: "anna.nowak", target: "inc_loading_dock", result: "ok", idempotency_key: "idem-02", created_at_ms: now - 3 * hour - 8 * min },
    ],
  };
}

let data = buildDataset(Date.now());

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || "/", `http://${HOST}`);
  const p = url.pathname;

  if (p === "/__mock/reset-clock" && req.method === "POST") {
    data = buildDataset(Date.now());
    return sendJson(res, 200, { ok: true });
  }
  if (p === "/healthz") return sendJson(res, 200, { status: "ok" });
  if (p === "/api/auth/config") return sendJson(res, 200, { oidc_enabled: false, api_token_enabled: true });
  if (p === "/api/auth/me") return sendJson(res, 200, data.me);
  if (p === "/api/profile") return sendJson(res, 200, data.profiles[0]);
  if (p === "/api/profiles") return sendJson(res, 200, data.profiles);
  if (p === "/api/contacts") return sendJson(res, 200, data.contacts);
  if (p === "/api/contact-groups" || p === "/api/groups") return sendJson(res, 200, data.groups);
  if (p === "/api/templates") return sendJson(res, 200, data.templates);
  if (p === "/api/escalation-paths") return sendJson(res, 200, data.escalationPaths);
  if (p === "/api/routing-rules") return sendJson(res, 200, data.routingRules);
  if (p === "/api/destinations") return sendJson(res, 200, data.destinations);
  if (p === "/api/sources") return sendJson(res, 200, data.sources);

  if (p === "/api/ops/sources_clickhouse_test" && req.method === "POST") {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      const database = typeof body.database === "string" && body.database.trim() ? body.database.trim() : "observability";
      const baseUrl =
        typeof body.base_url === "string" && body.base_url.trim()
          ? body.base_url.trim().replace(/\/+$/, "")
          : "https://clickhouse.example.com:8443";
      sendJson(res, 200, {
        ok: true,
        base_url: baseUrl,
        version: "24.8.1.2684",
        database,
        databases: [...data.clickHouseDatabases],
        duration_ms: 18,
        error: "",
      });
    });
    return;
  }

  const mChSchema = /^\/api\/sources\/clickhouse\/([^/]+)\/schema$/.exec(p);
  if (mChSchema && req.method === "GET") {
    let sourceId = mChSchema[1];
    try {
      sourceId = decodeURIComponent(sourceId);
    } catch {
      return sendJson(res, 404, { error: "not_found", message: "Route not found" });
    }
    const source = data.sources.find((s) => s.source_type === "clickhouse" && s.source_id === sourceId);
    if (!source) {
      return sendJson(res, 404, { error: "not_found", message: `ClickHouse source "${sourceId}" not found.` });
    }
    const requestedDb = (url.searchParams.get("database") || "").trim();
    return sendJson(res, 200, data.makeClickHouseSchema(source, requestedDb));
  }

  const mMonitorPreview = /^\/api\/sources\/([^/]+)\/([^/]+)\/monitors\/preview$/.exec(p);
  if (mMonitorPreview && req.method === "POST") {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      let body = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        body = {};
      }
      sendJson(
        res,
        200,
        data.makeMonitorPreview(decodeURIComponent(mMonitorPreview[1]), decodeURIComponent(mMonitorPreview[2]), body),
      );
    });
    return;
  }

  const mMonitorDetail = /^\/api\/sources\/([^/]+)\/([^/]+)\/monitors\/([^/]+)$/.exec(p);
  if (mMonitorDetail && req.method === "GET") {
    const sType = decodeURIComponent(mMonitorDetail[1]);
    const sId = decodeURIComponent(mMonitorDetail[2]);
    const mId = decodeURIComponent(mMonitorDetail[3]);
    const monitor = data.sourceMonitors.find((m) => m.source_type === sType && m.source_id === sId && m.id === mId);
    if (!monitor) return sendJson(res, 404, { error: "not_found", message: "Source monitor not found" });
    return sendJson(res, 200, monitor);
  }

  const mMonitors = /^\/api\/sources\/([^/]+)\/([^/]+)\/monitors$/.exec(p);
  if (mMonitors && req.method === "GET") {
    const sType = decodeURIComponent(mMonitors[1]);
    const sId = decodeURIComponent(mMonitors[2]);
    return sendJson(
      res,
      200,
      data.sourceMonitors.filter((m) => m.source_type === sType && m.source_id === sId),
    );
  }

  if (p === "/api/sources/status" || p === "/api/sources/health") return sendJson(res, 200, data.sourceHealth);
  if (p === "/api/sms/status") return sendJson(res, 200, data.smsStatus);
  if (p === "/api/audit") return sendJson(res, 200, data.audit);
  if (p === "/api/operations") return sendJson(res, 200, operations);

  if (p === "/api/devices" && req.method === "POST") {
    return sendJson(res, 200, data.devices[0]);
  }
  if (p.startsWith("/api/devices/") && (req.method === "PUT" || req.method === "DELETE")) {
    return sendJson(res, 200, data.devices[0]);
  }
  if (p === "/api/devices") {
    const contactId = url.searchParams.get("contact_id");
    const list = contactId ? data.devices.filter((d) => d.contact_id === contactId) : data.devices;
    return sendJson(res, 200, list);
  }

  if (p === "/api/incidents") {
    const statusParam = (url.searchParams.get("status") || "").toLowerCase();
    const includeTest = url.searchParams.get("include_test") !== "false";
    const groupId = url.searchParams.get("group_id");
    let list = data.incidents.filter((i) => includeTest || !i.is_test);
    if (groupId) list = list.filter((i) => i.attributes["triage.group_id"] === groupId);
    else if (url.searchParams.get("include_grouped") !== "true") list = list.filter((i) => i.attributes["triage.group_silent"] !== "1");
    if (url.searchParams.get("mine") === "true") {
      const me = url.searchParams.get("contact_id") || data.me.actor;
      const groups = data.groups.filter((g) => g.member_contact_ids.includes(me)).map((g) => g.id);
      const paths = data.escalationPaths
        .filter((path) => path.steps.some((s) => s.target_contact_ids.includes(me) || s.target_group_ids.some((g) => groups.includes(g))))
        .map((path) => path.id);
      list = list.filter((i) => paths.includes(i.escalation_path_id) || i.acked_by === me);
    }
    if (statusParam) {
      const map = { new: "New", acked: "Acked", resolved: "Resolved", false_alarm: "FalseAlarm", suppressed: "Suppressed" };
      const wanted = map[statusParam] || statusParam;
      list = list.filter((i) => i.status === wanted);
    }
    return sendJson(res, 200, list);
  }

  const mTimeline = /^\/api\/incidents\/([^/]+)\/timeline$/.exec(p);
  if (mTimeline) {
    return sendJson(res, 200, data.timelines[mTimeline[1]] || []);
  }

  // BYO OpenCode AI endpoints
  if (p === "/api/ai/profiles" && req.method === "GET") {
    return sendJson(res, 200, data.aiProfiles);
  }
  const mAiProfileAgents = /^\/api\/ai\/profiles\/([^/]+)\/agents$/.exec(p);
  if (mAiProfileAgents && req.method === "GET") {
    const pid = decodeURIComponent(mAiProfileAgents[1]);
    return sendJson(res, 200, { agents: data.aiProfileAgents[pid] || [] });
  }
  const mAiProfileModels = /^\/api\/ai\/profiles\/([^/]+)\/models$/.exec(p);
  if (mAiProfileModels && req.method === "GET") {
    const pid = decodeURIComponent(mAiProfileModels[1]);
    return sendJson(res, 200, { models: data.aiProfileModels[pid] || [] });
  }
  const mAiProfile = /^\/api\/ai\/profiles\/([^/]+)$/.exec(p);
  if (mAiProfile && req.method === "GET") {
    const pid = decodeURIComponent(mAiProfile[1]);
    const prof = data.aiProfiles.find((x) => x.id === pid);
    if (!prof) return sendJson(res, 404, { error: "not_found", message: "AI profile not found" });
    return sendJson(res, 200, prof);
  }
  const mAiBrief = /^\/api\/incidents\/([^/]+)\/ai\/brief$/.exec(p);
  if (mAiBrief && req.method === "GET") {
    const incId = decodeURIComponent(mAiBrief[1]);
    const ai = data.aiIncidentData[incId];
    if (ai) return sendJson(res, 200, ai.briefView);
    return sendJson(res, 200, { enabled: false, auto_investigate: false, profile_id: "", brief: null, snapshot_analysis: null, postmortem: null });
  }
  const mAiSession = /^\/api\/incidents\/([^/]+)\/ai\/session$/.exec(p);
  if (mAiSession && req.method === "GET") {
    const incId = decodeURIComponent(mAiSession[1]);
    const ai = data.aiIncidentData[incId];
    if (ai) {
      return sendJson(res, 200, {
        ...ai.sessionView,
        brief: ai.briefView.brief,
      });
    }
    return sendJson(res, 200, { enabled: false, profile_id: "", permission_policy: "ReadOnly", session: null, messages: [], pending_approvals: [], brief: null, postmortem: null, snapshot_analysis: null });
  }
  const mAiApprovals = /^\/api\/incidents\/([^/]+)\/ai\/approvals$/.exec(p);
  if (mAiApprovals && req.method === "GET") {
    const incId = decodeURIComponent(mAiApprovals[1]);
    const ai = data.aiIncidentData[incId];
    return sendJson(res, 200, ai ? ai.sessionView.pending_approvals : []);
  }

  const mChCtx = /^\/api\/incidents\/([^/]+)\/clickhouse$/.exec(p);
  if (mChCtx) {
    const inc = data.incidents.find((i) => i.id === mChCtx[1]);
    if (!inc || inc.source_type !== "clickhouse") {
      return sendJson(res, 400, { error: "invalid_source", message: "ClickHouse context is only available for ClickHouse incidents" });
    }
    const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
    return sendJson(res, 200, data.makeClickHouseContext(inc, refresh));
  }

  const mIncident = /^\/api\/incidents\/([^/]+)$/.exec(p);
  if (mIncident) {
    const inc = data.incidents.find((i) => i.id === mIncident[1]);
    if (!inc) return sendJson(res, 404, { error: "not_found", message: "Incident not found" });
    return sendJson(res, 200, {
      incident: inc,
      escalation_run: data.escalationRuns[inc.id] || null,
      delivery_attempts: data.deliveryAttempts[inc.id] || [],
    });
  }

  const mPromql = /^\/sources\/alertmanager\/incidents\/([^/]+)\/promql$/.exec(p);
  if (mPromql) {
    const inc = data.incidents.find((i) => i.id === mPromql[1]);
    if (!inc || inc.source_type !== "alertmanager") {
      return sendJson(res, 400, { error: "invalid_source", message: "PromQL is only available for Alertmanager incidents" });
    }
    return sendJson(res, 200, data.makePromqlResponse(inc, url.searchParams.get("range") || "1h"));
  }

  if (p === "/sources/frigate/cameras") {
    return sendJson(res, 200, { configured: true, cameras: ["front-entrance", "driveway", "loading-dock"] });
  }

  const mEventSnap = /^\/sources\/frigate\/events\/([^/]+)\/snapshot\.jpg$/.exec(p);
  if (mEventSnap) {
    const img = /driveway$|^evt-20418$/.test(mEventSnap[1]) ? drivewayJpg : frontEntranceJpg;
    res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "Content-Length": img.length });
    return res.end(img);
  }

  const mCamSnap = /^\/sources\/frigate\/cameras\/([^/]+)\/snapshot\.jpg$/.exec(p);
  if (mCamSnap) {
    const img = mCamSnap[1] === "driveway" ? drivewayJpg : frontEntranceJpg;
    res.writeHead(200, { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "Content-Length": img.length });
    return res.end(img);
  }

  const mCamStream = /^\/sources\/frigate\/cameras\/([^/]+)\/stream$/.exec(p);
  if (mCamStream) {
    const img = mCamStream[1] === "driveway" ? drivewayJpg : frontEntranceJpg;
    const boundary = "triageframe";
    res.writeHead(200, {
      "Content-Type": `multipart/x-mixed-replace; boundary=${boundary}`,
      "Cache-Control": "no-store",
    });
    const writeFrame = () => {
      res.write(`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${img.length}\r\n\r\n`);
      res.write(img);
      res.write("\r\n");
    };
    writeFrame();
    const timer = setInterval(writeFrame, 1000);
    req.on("close", () => clearInterval(timer));
    return;
  }

  if (p === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    res.write(": connected\n\n");
    const timer = setInterval(() => res.write(": keepalive\n\n"), 15_000);
    req.on("close", () => clearInterval(timer));
    return;
  }

  // Static Web console assets from web/dist
  const relPath = p === "/" ? "index.html" : p.replace(/^\/+/, "");
  const filePath = path.join(WEB_DIST, relPath);
  if (filePath.startsWith(WEB_DIST) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    return fs.createReadStream(filePath).pipe(res);
  }
  const indexHtml = path.join(WEB_DIST, "index.html");
  if (fs.existsSync(indexHtml)) {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return fs.createReadStream(indexHtml).pipe(res);
  }

  sendJson(res, 404, { error: "not_found", message: "Route not found" });
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : PORT;
  console.log(`MOCK_SERVER_READY http://${HOST}:${actualPort}`);
});

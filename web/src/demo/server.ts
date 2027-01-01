/**
 * In-browser stand-in for the Triage server, so every screen works without a backend. It follows the
 * same engine rules (routing, grace, escalation, exact-once cancels, idempotency, audit), holds
 * everything in memory and sends nothing anywhere.
 */
import { isSafeAvatarUrl } from "@/lib/avatar";
import {
  MIKROTIK_SMS_POLICIES,
  isValidMikrotikPassword,
  normalizeMikrotikGatewayBase,
  pathsReferencingDestination,
} from "@/lib/destinations";
import { evaluateRouting, isClosed, minuteOfDayUtc, planCancels, renderTemplate, resolveStepTargets, sanitizePlainText, scaledDelayMs, severityRank, snake } from "@/lib/domain";
import { ApiError, type ApiRequest, type StreamHandlers, type Transport } from "@/lib/http";
import { tStatic } from "@/lib/i18n";
import { HOUR_MS, isReplayScenario, MAX_RANGE_MS, type ReplayOverride } from "@/lib/intelligence";
import { isModelRef } from "@/lib/model-trial";
import { extractIncidentPromql } from "@/lib/promql";
import type {
  AuditEntry,
  ChannelKind,
  ClickHouseEvalMode,
  ClickHouseIncidentContextResponse,
  ClickHouseMonitorSpec,
  ClickHousePreviewPayload,
  ClickHouseSchemaResult,
  ClickHouseSchemaTable,
  ClickHouseTestResult,
  ClickHouseThresholdOp,
  Contact,
  ContactGroup,
  DeliveryAttempt,
  DeliveryStatus,
  Destination,
  DispatchedNotification,
  EscalationPath,
  EscalationRun,
  FrigateCamerasResult,
  FrigateDiscoverResult,
  Incident,
  IncidentEvent,
  IntelligenceStatus,
  MessageTemplate,
  MikrotikProbeResult,
  MikrotikProvisionResult,
  MonitorPreviewInput,
  MonitorPreviewResult,
  MonitorPreviewSampleSignal,
  MqttDiscoverResult,
  OperationSpec,
  PrometheusTestResult,
  PromqlIncidentResponse,
  PromqlInstantRow,
  PromqlPoint,
  PromqlRange,
  PromqlSeries,
  RoutingRule,
  Severity,
  SignalKind,
  SmsDestinationConfigInput,
  SmsDestinationConfigView,
  SmsDispatchPlan,
  SmsGatewayMode,
  SourceConfig,
  SourceMonitor,
  SourceMonitorInput,
  UserProfile,
} from "@/lib/types";
import * as fixtures from "./fixtures";
import { historyReplay, syntheticReplay } from "./intelligence";
import { groupInfo } from "@/lib/groups";
import catalog from "./operations.json";
import * as seed from "./seed";

const ACTOR = "demo-operator";
/** The contact the demo operator is paged as. */
const ACTOR_CONTACT = "primary-on-call";
const REDIRECT_PHONE = "+15550199";
const CORRELATION_WINDOW_MS = 900_000;
const DEMO_FRIGATE_CAMERAS = ["front-entrance", "driveway", "backyard"] as const;
const DEMO_FRIGATE_DISCOVERY = {
  cameras: [...DEMO_FRIGATE_CAMERAS],
  tracked_labels: ["person", "car", "dog"],
  zones: ["front-entrance", "alert", "driveway"],
  sub_labels: ["Alice", "Bob"],
  profiles: ["away", "disarmed", "home", "night"],
  mqtt_topic_prefix: "frigate",
} as const;

const DEMO_CLICKHOUSE_DATABASES = ["default", "observability", "analytics", "system"] as const;
const DEMO_CLICKHOUSE_FUNCTIONS = [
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
] as const;

const DEMO_CLICKHOUSE_DEFAULT_TABLES: readonly ClickHouseSchemaTable[] = [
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

const DEMO_CLICKHOUSE_TABLES: Record<string, readonly ClickHouseSchemaTable[]> = {
  default: DEMO_CLICKHOUSE_DEFAULT_TABLES,
  observability: DEMO_CLICKHOUSE_DEFAULT_TABLES,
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

function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" })[char] ?? char);
}

function normalizePrometheusUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
    return trimmed.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function normalizeClickHouseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (trimmed.includes("?") || trimmed.includes("#") || trimmed.includes("@")) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
    return trimmed.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

const CLICKHOUSE_THRESHOLD_OPS: readonly ClickHouseThresholdOp[] = [">", ">=", "<", "<=", "==", "!="];
const SEVERITY_VALUES: readonly Severity[] = ["Info", "Warning", "High", "Critical"];

function normalizeClickHouseThresholdOp(value: unknown, fallback: ClickHouseThresholdOp = ">"): ClickHouseThresholdOp {
  return typeof value === "string" && (CLICKHOUSE_THRESHOLD_OPS as readonly string[]).includes(value)
    ? (value as ClickHouseThresholdOp)
    : fallback;
}

function normalizeClickHouseEvalMode(value: unknown): ClickHouseEvalMode {
  return value === "threshold" ? "threshold" : "rows";
}

function normalizeClickHouseSeverity(value: unknown, fallback: Severity = "High"): Severity {
  if (typeof value !== "string") return fallback;
  const match = SEVERITY_VALUES.find((severity) => severity.toLowerCase() === value.trim().toLowerCase());
  return match ?? fallback;
}

function compareClickHouseThreshold(actual: number, op: ClickHouseThresholdOp, expected: number): boolean {
  switch (op) {
    case ">":
      return actual > expected;
    case ">=":
      return actual >= expected;
    case "<":
      return actual < expected;
    case "<=":
      return actual <= expected;
    case "==":
      return actual === expected;
    case "!=":
      return actual !== expected;
  }
}

function renderClickHouseTemplate(template: string, values: Record<string, string>): string {
  if (!template) return "";
  return template.replace(/\{\{\s*(?:\.|attr\.)?([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/g, (match, name: string) => values[name] ?? match);
}

function monitorKey(sourceType: string, sourceId: string, id: string): string {
  return `${sourceType}:${sourceId}:${id}`;
}

function parseClickHouseSpec(specJson: string): ClickHouseMonitorSpec {
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(specJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    raw = {};
  }
  const correlationColumns = Array.isArray(raw.correlation_columns)
    ? [
        ...new Set(
          raw.correlation_columns
            .filter((column): column is string => typeof column === "string")
            .map((column) => column.trim())
            .filter(Boolean),
        ),
      ]
    : [];
  return {
    sql: typeof raw.sql === "string" ? raw.sql.trim() : "",
    database_override: typeof raw.database_override === "string" ? raw.database_override.trim() : "",
    eval_mode: normalizeClickHouseEvalMode(raw.eval_mode),
    threshold_op: normalizeClickHouseThresholdOp(raw.threshold_op),
    threshold_value: typeof raw.threshold_value === "number" && Number.isFinite(raw.threshold_value) ? raw.threshold_value : 0,
    value_column: typeof raw.value_column === "string" ? raw.value_column.trim() : "",
    severity_column: typeof raw.severity_column === "string" ? raw.severity_column.trim() : "",
    correlation_columns: correlationColumns,
  };
}

function clickHouseRowValues(columns: { name: string }[], row: string[]): Record<string, string> {
  const values: Record<string, string> = {};
  for (let i = 0; i < columns.length; i++) {
    const name = columns[i]?.name;
    if (name) values[name] = row[i] ?? "";
  }
  return values;
}

function stableHash(input: string): number {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

interface DemoMetricProfile {
  matched: { label: string; metric: Record<string, string>; base: number; drift: number; amp: number };
  secondary: { label: string; metric: Record<string, string>; base: number; drift: number; amp: number }[];
}

function demoMetricProfile(incident: Incident, expr: string): DemoMetricProfile {
  const attrs = incident.attributes ?? {};
  const name = `${attrs.alertname ?? ""} ${incident.title} ${expr}`.toLowerCase();
  if (name.includes("filesystem") || name.includes("disk")) {
    const instance = attrs.instance || "node-b.example.com";
    const mountpoint = attrs.mountpoint || "/var/lib/data";
    return {
      matched: {
        label: `${instance} · ${mountpoint}`,
        metric: { __name__: "node_filesystem_usage_percent", instance, mountpoint },
        base: 92.4,
        drift: -4.1,
        amp: 0.35,
      },
      secondary: [
        {
          label: "node-a.example.com · /var/lib/data",
          metric: { __name__: "node_filesystem_usage_percent", instance: "node-a.example.com", mountpoint: "/var/lib/data" },
          base: 63.8,
          drift: 1.2,
          amp: 0.45,
        },
        {
          label: "node-c.example.com · /var/lib/data",
          metric: { __name__: "node_filesystem_usage_percent", instance: "node-c.example.com", mountpoint: "/var/lib/data" },
          base: 71.5,
          drift: -0.8,
          amp: 0.3,
        },
      ],
    };
  }
  if (name.includes("temperature") || name.includes("cooling") || name.includes("server room")) {
    const room = attrs.room || "server-room";
    const sensor = attrs.sensor || "temp-2";
    return {
      matched: {
        label: `${room} · ${sensor}`,
        metric: { __name__: "room_temperature_celsius", room, sensor },
        base: 31.2,
        drift: -4.0,
        amp: 0.22,
      },
      secondary: [
        {
          label: `${room} · temp-1`,
          metric: { __name__: "room_temperature_celsius", room, sensor: "temp-1" },
          base: 27.8,
          drift: -0.7,
          amp: 0.15,
        },
        {
          label: "office · temp-1",
          metric: { __name__: "room_temperature_celsius", room: "office", sensor: "temp-1" },
          base: 24.1,
          drift: 0.2,
          amp: 0.12,
        },
      ],
    };
  }
  if (name.includes("ssl") || name.includes("certificate")) {
    const instance = attrs.instance || "status.example.com";
    return {
      matched: {
        label: instance,
        metric: { __name__: "ssl_certificate_days_remaining", instance },
        base: 5.9,
        drift: -0.25,
        amp: 0.02,
      },
      secondary: [
        {
          label: "docs.example.com",
          metric: { __name__: "ssl_certificate_days_remaining", instance: "docs.example.com" },
          base: 42.4,
          drift: -0.1,
          amp: 0.03,
        },
        {
          label: "api.example.com",
          metric: { __name__: "ssl_certificate_days_remaining", instance: "api.example.com" },
          base: 64.2,
          drift: -0.05,
          amp: 0.02,
        },
      ],
    };
  }
  const seed = stableHash(incident.correlation_key || incident.id);
  const instance = attrs.instance || attrs.service || "primary";
  const metricName = attrs.alertname || "incident_metric";
  const base = 18 + (seed % 45);
  return {
    matched: {
      label: instance,
      metric: { __name__: metricName, instance },
      base,
      drift: ((seed % 17) - 8) * 0.25,
      amp: 0.8 + (seed % 5) * 0.3,
    },
    secondary: [
      {
        label: `${instance}-secondary`,
        metric: { __name__: metricName, instance: `${instance}-secondary` },
        base: base * 0.72,
        drift: 0.6,
        amp: 0.5,
      },
      {
        label: `${instance}-standby`,
        metric: { __name__: metricName, instance: `${instance}-standby` },
        base: base * 0.58,
        drift: -0.4,
        amp: 0.35,
      },
    ],
  };
}

function demoSeriesPoints(
  startSec: number,
  endSec: number,
  stepSec: number,
  base: number,
  drift: number,
  amp: number,
  phase: number,
  freq: number,
): PromqlPoint[] {
  const span = Math.max(1, endSec - startSec);
  const count = Math.min(240, Math.max(2, Math.floor((endSec - startSec) / stepSec) + 1));
  const points: PromqlPoint[] = [];
  for (let i = 0; i < count; i++) {
    const ts = i === count - 1 ? endSec : Math.min(endSec, startSec + i * stepSec);
    const ratio = (ts - startSec) / span;
    const value = base + drift * ratio + amp * Math.sin(ratio * Math.PI * 2 * freq + phase);
    points.push({ ts_ms: ts * 1_000, value: round3(Math.max(0, value)) });
  }
  return points;
}

function demoPromqlSeries(
  incident: Incident,
  expr: string,
  startSec: number,
  endSec: number,
  stepSec: number,
): { series: PromqlSeries[]; instant: PromqlInstantRow[] } {
  const profile = demoMetricProfile(incident, expr);
  const seed = stableHash(`${incident.id}:${expr}`);
  const definitions = [
    { ...profile.matched, matched: true, score: 6 },
    ...profile.secondary.map((entry) => ({ ...entry, matched: false, score: 0 })),
  ];
  const series: PromqlSeries[] = definitions.map((definition, index) => {
    const points = demoSeriesPoints(
      startSec,
      endSec,
      stepSec,
      definition.base,
      definition.drift,
      definition.amp,
      0.4 + ((seed >> (index * 3)) % 9) * 0.35,
      1.2 + (index % 3) * 0.35,
    );
    const latest = points.at(-1);
    return {
      id: String(index),
      label: definition.label,
      metric: definition.metric,
      matched_incident: definition.matched,
      match_score: definition.score,
      latest_value: latest?.value ?? null,
      latest_at_ms: latest?.ts_ms ?? null,
      points,
    };
  });
  const instant: PromqlInstantRow[] = series
    .filter((item) => item.latest_value !== null && item.latest_at_ms !== null)
    .map((item) => ({
      label: item.label,
      metric: item.metric,
      matched_incident: item.matched_incident,
      match_score: item.match_score,
      value: item.latest_value as number,
      timestamp_ms: item.latest_at_ms as number,
    }));
  return { series, instant };
}

/** Self-contained placeholder SVG used only by the in-browser demo for Frigate media paths. */
function demoCameraImage(label: string, detail: string): string {
  const safeLabel = escapeXml(label);
  const safeDetail = escapeXml(detail);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 540" width="960" height="540">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#1d1a1b"/><stop offset="1" stop-color="#302326"/>
    </linearGradient>
    <radialGradient id="lens" cx="50%" cy="45%" r="35%">
      <stop offset="0" stop-color="#4b3035"/><stop offset="1" stop-color="#20181a"/>
    </radialGradient>
  </defs>
  <rect width="960" height="540" fill="url(#bg)"/>
  <circle cx="480" cy="240" r="120" fill="url(#lens)" stroke="#5a3a40" stroke-width="3"/>
  <circle cx="480" cy="240" r="66" fill="#151013" stroke="#6b454c" stroke-width="2"/>
  <circle cx="480" cy="240" r="20" fill="#2c2024"/>
  <text x="480" y="430" text-anchor="middle" fill="#f1e4e6" font-family="system-ui, sans-serif" font-size="30" font-weight="600">${safeLabel}</text>
  <text x="480" y="468" text-anchor="middle" fill="#b99da2" font-family="ui-monospace, monospace" font-size="18">${safeDetail}</text>
  <text x="480" y="508" text-anchor="middle" fill="#8c7076" font-family="ui-monospace, monospace" font-size="14">OFFLINE DEMO</text>
</svg>`;
}

interface Signal {
  source_type: string;
  source_id?: string;
  correlation_key: string;
  kind: SignalKind;
  severity: Severity;
  title: string;
  summary?: string;
  attributes?: Record<string, string>;
  evidence_refs?: Incident["evidence_refs"];
  is_test?: boolean;
  startsAt?: string;
}

type Body = Record<string, unknown>;
type Answer = { status: number; body: unknown };

const ok = (body: unknown, status = 200): Answer => ({ status, body });
const fail = (status: number, error: string, message: string): Answer => ({ status, body: { error, message } });

function appendCsvUnique(out: string[], raw: string | undefined) {
  for (const part of (raw ?? "").split(",")) {
    const item = part.trim();
    if (item && !out.includes(item)) out.push(item);
  }
}

/** Mirrors `merge_attributes` in the core state machine. */
export function mergeAttributes(
  base: Record<string, string>,
  incoming: Record<string, string> | undefined,
): Record<string, string> {
  const merged: Record<string, string> = { ...base, ...(incoming ?? {}) };
  const cameras: string[] = [];
  appendCsvUnique(cameras, base.cameras);
  appendCsvUnique(cameras, base.camera);
  appendCsvUnique(cameras, incoming?.cameras);
  appendCsvUnique(cameras, incoming?.camera);
  if (cameras.length > 0) merged.cameras = cameras.join(",");
  if (base.zones !== undefined && incoming?.zones !== undefined) {
    const zones: string[] = [];
    appendCsvUnique(zones, base.zones);
    appendCsvUnique(zones, incoming.zones);
    if (zones.length > 0) merged.zones = zones.join(",");
  }
  return merged;
}

function mergeEvidenceRefs(
  base: Incident["evidence_refs"],
  incoming: Incident["evidence_refs"] | undefined,
): Incident["evidence_refs"] {
  const out = [...base];
  for (const item of incoming ?? []) {
    if (!out.some((existing) => existing.kind === item.kind && existing.id === item.id)) out.push(item);
  }
  return out;
}

function signalAttributes(sig: Signal): Record<string, string> {
  const attrs = { ...(sig.attributes ?? {}) };
  const startsAt = sig.startsAt?.trim() || attrs.startsAt?.trim() || attrs.starts_at?.trim() || "";
  if (sig.source_type === "alertmanager" && startsAt && !attrs.startsAt) attrs.startsAt = startsAt;
  return attrs;
}

const operations: OperationSpec[] = catalog;

export class DemoServer {
  private seq = 0;
  private incidents = new Map<string, Incident>();
  private runs = new Map<string, EscalationRun>();
  private events: IncidentEvent[] = [];
  private attempts: DeliveryAttempt[] = [];
  private audit: AuditEntry[] = [];
  private activeFrigateEvents = new Map<string, Map<string, string>>();
  private sourceMonitors = new Map<string, SourceMonitor>();
  private replies = new Map<string, { fingerprint: string; answer: Answer }>();
  private dispatches: DispatchedNotification[] = [];
  private contacts = new Map(fixtures.contacts.map((c) => [c.id, c]));
  private groups = new Map(fixtures.groups.map((g) => [g.id, g]));
  private templates = new Map(fixtures.templates.map((t) => [t.id, t]));
  private paths = new Map(fixtures.paths.map((p) => [p.id, p]));
  private rules = new Map(fixtures.rules.map((r) => [r.id, r]));
  private devices = new Map(fixtures.devices(Date.now()).map((d) => [d.id, d]));
  private profiles = new Map(fixtures.profiles(Date.now()).map((p) => [p.owner_key, p]));
  private destinations = new Map(fixtures.destinations(Date.now()).map((d) => [d.id, d]));
  private mikrotikGroups = new Map<string, string>();
  private mikrotikUsers = new Map<string, { groupName: string }>();
  private sources: SourceConfig[];
  private listeners = new Set<StreamHandlers>();
  private intelligenceConfig = {
    source: "env" as "env" | "stored",
    updated_at_ms: null as number | null,
    enabled: true,
    warning_hold_ms: 30_000,
    high_hold_ms: 10_000,
    window_ms: 30 * 60_000,
    persistence_ms: 120_000,
    advisor_profile_id: "demo",
    advisor_model: "typesafe/jev-1.16.0",
    advisor_profile_name: "Main",
  };

  constructor() {
    const now = Date.now();
    this.rules.set(seed.clickHouseRoutingRule.id, seed.clickHouseRoutingRule);
    this.sourceMonitors = new Map(
      seed.sourceMonitors(now).map((monitor) => [monitorKey(monitor.source_type, monitor.source_id, monitor.id), monitor]),
    );
    this.sources = [
      {
        source_type: "alertmanager",
        source_id: "default",
        enabled: true,
        config_json: JSON.stringify({
          alertmanager_url: "http://alertmanager.example.com:9093",
          prometheus_url: "http://prometheus.example.com:9090",
          troubleshoot_url: "https://runbooks.example.com",
        }),
        updated_at_ms: now - 20 * 86_400_000,
      },
      {
        source_type: "frigate",
        source_id: "default",
        enabled: true,
        config_json: JSON.stringify({
          base_url: "https://nvr.example.com",
          go2rtc_url: "https://nvr.example.com:1984",
          mqtt_broker: "mqtt://mosquitto.example.local:1883",
          mqtt_topic_prefix: "frigate",
          correlation_scope: "camera",
          min_score: 0.75,
          tracked_labels: ["person", "car"],
          required_zones: [],
          known_sub_labels: ["delivery-driver"],
          disarmed_profiles: ["disarmed"],
          require_alarm_armed: false,
          alarm_cache_max_stale_ms: 300_000,
          title_template: "{{attr.label}} at {{attr.camera}}",
          summary_template: "Frigate detected {{attr.label}} on camera {{attr.camera}}",
        }),
        updated_at_ms: now - 9 * 86_400_000,
      },
      {
        source_type: "frigate",
        source_id: "annex",
        enabled: false,
        config_json: JSON.stringify({
          base_url: "https://annex-nvr.example.com",
          go2rtc_url: "https://annex-nvr.example.com:1984",
          correlation_scope: "camera",
          min_score: 0.8,
          tracked_labels: ["person"],
          known_sub_labels: [],
          require_alarm_armed: true,
          alarm_cache_max_stale_ms: 120_000,
        }),
        updated_at_ms: now - 2 * 86_400_000,
      },
      seed.clickHouseSource(now),
    ];
    this.seed(now);
    setInterval(() => this.runDue(Date.now()), 500);
  }

  subscribe(handlers: StreamHandlers) {
    this.listeners.add(handlers);
    handlers.onState("demo");
    return () => void this.listeners.delete(handlers);
  }

  private emit(name: string, payload: unknown) {
    const data = JSON.stringify(payload);
    for (const l of this.listeners) l.onEvent(name, data);
  }

  private id(prefix: string, now: number) {
    return `${prefix}_${now}_${++this.seq}`;
  }

  private record(incidentId: string, type: string, actor: string, message: string, now: number, payload: unknown = {}) {
    const event: IncidentEvent = {
      id: this.id("ev", now),
      incident_id: incidentId,
      event_type: type,
      actor,
      message,
      payload_json: JSON.stringify(payload),
      created_at_ms: now,
    };
    this.events.push(event);
    return event;
  }

  // --- Engine ----------------------------------------------------------------------------------

  private startRun(inc: Incident, path: EscalationPath, now: number) {
    const start = inc.grace_until_ms && now < inc.grace_until_ms ? inc.grace_until_ms : now;
    const first = path.steps[0];
    this.runs.set(inc.id, {
      id: this.id("run", now),
      incident_id: inc.id,
      escalation_path_id: path.id,
      status: !first ? "Completed" : start > now ? "PendingGrace" : "Active",
      current_step_index: 0,
      next_step_due_at_ms: first ? start + scaledDelayMs(first.delay_sec, inc.time_scale) : null,
      started_at_ms: start,
      updated_at_ms: now,
    });
  }

  /** Recounts the alerts a main incident covers. */
  private settleGroup(rootId: string, now: number) {
    const root = this.incidents.get(rootId);
    if (!root) return;
    const silent = [...this.incidents.values()].filter((i) => groupInfo(i).rootId === rootId && groupInfo(i).isSilent);
    const active = silent.filter((i) => !isClosed(i.status) && i.activity_state === "Live").length;
    this.incidents.set(rootId, {
      ...root,
      attributes: { ...root.attributes, "triage.group_role": "cause", "triage.group_total": String(silent.length), "triage.group_active": String(active) },
      updated_at_ms: Math.max(root.updated_at_ms, now),
    });
  }

  private stopRun(incidentId: string, status: "Acked" | "Cancelled", now: number) {
    const run = this.runs.get(incidentId);
    if (run) this.runs.set(incidentId, { ...run, status, next_step_due_at_ms: null, updated_at_ms: now });
  }

  ingest(sig: Signal, now: number, dryRun = false, timeScale = 1): Incident {
    const rules = [...this.rules.values()];
    const attributes = signalAttributes(sig);
    const route = (severity: Severity, attrs: Record<string, string>) =>
      evaluateRouting(rules, { source_type: sig.source_type, severity, attributes: attrs, minute: minuteOfDayUtc(now) });

    const existing = [...this.incidents.values()].find((i) => {
      if (isClosed(i.status)) return false;
      if (i.source_type !== sig.source_type) return false;
      if (i.correlation_key !== sig.correlation_key) return false;
      if (i.is_test !== Boolean(sig.is_test)) return false;
      if (sig.kind !== "Clear") {
        if (sig.source_type !== "alertmanager" && now - i.last_signal_at_ms > CORRELATION_WINDOW_MS) return false;
        if (sig.source_type === "alertmanager" && !this.matchesAlertmanagerOccurrence(i, sig, attributes.startsAt)) {
          return false;
        }
      }
      return true;
    });
    if (existing) return this.applySignal(existing, sig, now, route);

    const rule = route(sig.severity, attributes);
    const scale = Math.max(1, timeScale);
    const suppressed = sig.kind === "Suppress";
    const inc: Incident = {
      id: this.id("inc", now),
      source_type: sig.source_type,
      source_id: sig.source_id ?? "default",
      correlation_key: sig.correlation_key,
      title: sig.title,
      summary: sig.summary ?? "",
      severity: sig.severity,
      status: suppressed ? "AutoSuppressed" : "New",
      activity_state: suppressed || sig.kind === "Clear" ? "Quiet" : "Live",
      requires_ack: rule?.requires_ack ?? true,
      auto_resolve_on_clear: rule?.auto_resolve_on_clear ?? false,
      is_test: Boolean(sig.is_test),
      dry_run: dryRun,
      time_scale: scale,
      escalation_path_id: rule?.escalation_path_id,
      routing_rule_id: rule?.id,
      grace_until_ms: rule?.grace_window_sec ? now + scaledDelayMs(rule.grace_window_sec, scale) : null,
      attributes,
      evidence_refs: sig.evidence_refs ?? [],
      signal_count: 1,
      created_at_ms: now,
      updated_at_ms: now,
      last_signal_at_ms: now,
      closed_at_ms: suppressed ? now : null,
    };
    this.incidents.set(inc.id, inc);
    if (!suppressed) this.markFrigateEventActive(inc.id, sig);
    const path = rule && this.paths.get(rule.escalation_path_id);
    if (path && !suppressed) this.startRun(inc, path, now);
    this.record(inc.id, "incident_created", `source:${sig.source_type}`, inc.title, now, sig);
    this.emit("incident.created", inc);
    return inc;
  }

  private matchesAlertmanagerOccurrence(inc: Incident, sig: Signal, incomingStartsAt: string | undefined): boolean {
    const incoming = sig.startsAt?.trim() || incomingStartsAt || "";
    const existing = inc.attributes.startsAt?.trim() || inc.attributes.starts_at?.trim() || "";
    if (incoming && existing && incoming !== existing) return false;
    // A firing alert arriving after the previous occurrence went Quiet is a new occurrence unless
    // Alertmanager identifies it with the same startsAt timestamp.
    if (inc.activity_state === "Quiet" && sig.kind === "Trigger") {
      return Boolean(incoming && existing && incoming === existing);
    }
    return true;
  }

  private isCameraActive(incidentId: string, camera: string): boolean {
    if (!camera) return false;
    const events = this.activeFrigateEvents.get(incidentId);
    if (!events) return false;
    for (const cam of events.values()) {
      if (cam === camera) return true;
    }
    return false;
  }

  private markFrigateEventActive(incidentId: string, sig: Signal) {
    if (sig.source_type !== "frigate" || (sig.kind !== "Trigger" && sig.kind !== "Update")) return;
    const eventId = sig.attributes?.frigate_event_id?.trim();
    if (!eventId) return;
    const camera = sig.attributes?.camera?.trim() ?? "";
    let events = this.activeFrigateEvents.get(incidentId);
    if (!events) {
      events = new Map();
      this.activeFrigateEvents.set(incidentId, events);
    }
    events.set(eventId, camera);
  }

  /** Removes the cleared detection and reports whether other detections (and same camera) remain active. */
  private clearFrigateEvent(incidentId: string, sig: Signal): { otherActive: boolean; sameCameraActive: boolean } {
    if (sig.source_type !== "frigate") return { otherActive: false, sameCameraActive: false };
    const events = this.activeFrigateEvents.get(incidentId);
    if (!events) return { otherActive: false, sameCameraActive: false };
    const eventId = sig.attributes?.frigate_event_id?.trim();
    const camera = sig.attributes?.camera?.trim() ?? "";
    if (eventId) events.delete(eventId);
    else events.clear();
    if (events.size > 0) {
      return { otherActive: true, sameCameraActive: this.isCameraActive(incidentId, camera) };
    }
    this.activeFrigateEvents.delete(incidentId);
    return { otherActive: false, sameCameraActive: false };
  }

  private applySignal(
    inc: Incident,
    sig: Signal,
    now: number,
    route: (severity: Severity, attrs: Record<string, string>) => RoutingRule | undefined,
  ): Incident {
    const next: Incident = {
      ...inc,
      attributes: mergeAttributes(inc.attributes, signalAttributes(sig)),
      evidence_refs: mergeEvidenceRefs(inc.evidence_refs, sig.evidence_refs),
      signal_count: inc.signal_count + 1,
      updated_at_ms: now,
      last_signal_at_ms: now,
    };
    let type: string;
    let message: string;
    let recordEvent = true;
    if (sig.kind === "Trigger" || sig.kind === "Update") {
      const sigCam = sig.attributes?.camera?.trim() ?? "";
      const cameraWasActive = this.isCameraActive(inc.id, sigCam);
      const addedCamera = sig.source_type === "frigate" && Boolean(sigCam) && !cameraWasActive;
      const resumed = inc.activity_state === "Quiet";
      const sevUp = severityRank(sig.severity) > severityRank(inc.severity);
      const prevZones = new Set((inc.attributes.zones ?? "").split(",").map((s) => s.trim()).filter(Boolean));
      const addedZones = (sig.attributes?.zones ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter((z) => z && !prevZones.has(z));
      const seenSubs = new Set(
        (inc.attributes.seen_sub_labels ?? inc.attributes.sub_label ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const sigSub = sig.attributes?.sub_label?.trim() ?? "";
      const subChanged = Boolean(sigSub) && !seenSubs.has(sigSub);
      if (sigSub) {
        seenSubs.add(sigSub);
        next.attributes.seen_sub_labels = [...seenSubs].join(",");
      }
      const seenLabels = new Set(
        (inc.attributes.seen_labels ?? inc.attributes.label ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
      const sigLabel = sig.attributes?.label?.trim() ?? "";
      const labelChanged = Boolean(sigLabel) && !seenLabels.has(sigLabel);
      if (sigLabel) {
        seenLabels.add(sigLabel);
        next.attributes.seen_labels = [...seenLabels].join(",");
      }
      const textChanged =
        sig.source_type !== "frigate" &&
        ((Boolean(sig.title.trim()) && sig.title !== inc.title) || (Boolean(sig.summary?.trim()) && sig.summary !== inc.summary));

      recordEvent = resumed || addedCamera || sevUp || subChanged || addedZones.length > 0 || labelChanged || textChanged;
      if (resumed) {
        type = "signal_activity_resumed";
        message = sig.title;
      } else if (sevUp) {
        type = "signal_severity_escalated";
        message = `Severity raised to ${sig.severity.toLowerCase()}`;
      } else if (addedCamera) {
        type = "signal_camera_detected";
        message = sig.title || `Activity detected on ${sigCam}`;
      } else if (subChanged) {
        type = "signal_recognition_updated";
        message = `Recognized ${sigSub}`;
      } else if (addedZones.length > 0) {
        type = "signal_zones_updated";
        message = addedZones.join(", ");
      } else {
        type = sig.kind === "Trigger" ? "signal_trigger" : "signal_update";
        message = sig.title;
      }
      next.activity_state = "Live";
      next.summary = sig.summary || inc.summary;
      if (sevUp) next.severity = sig.severity;
      this.markFrigateEventActive(inc.id, sig);
      const upgrade = route(next.severity, next.attributes);
      const current = inc.routing_rule_id ? this.rules.get(inc.routing_rule_id) : undefined;
      if (
        upgrade &&
        upgrade.escalation_path_id !== inc.escalation_path_id &&
        (!current || upgrade.priority < current.priority)
      ) {
        recordEvent = true;
        next.routing_rule_id = upgrade.id;
        next.escalation_path_id = upgrade.escalation_path_id;
        next.requires_ack = next.requires_ack || Boolean(upgrade.requires_ack);
        next.auto_resolve_on_clear = Boolean(upgrade.auto_resolve_on_clear);
        const path = this.paths.get(upgrade.escalation_path_id);
        if (path) this.startRun(next, path, now);
      }
    } else if (sig.kind === "Clear") {
      const { otherActive, sameCameraActive } = this.clearFrigateEvent(inc.id, sig);
      if (otherActive) {
        next.activity_state = "Live";
        type = "signal_clear_partial";
        const cam = sig.attributes?.camera?.trim();
        message = cam ? `${cam} went quiet` : "A correlated detection ended";
        recordEvent = !sameCameraActive;
      } else {
        next.activity_state = "Quiet";
        type = "signal_clear_quiet";
        message = "Source cleared; incident stays open";
        const open = inc.status === "New" || inc.status === "Acked";
        const autoResolve =
          open &&
          (!inc.requires_ack || (inc.status === "Acked" && Boolean(inc.auto_resolve_on_clear)));
        if (autoResolve) {
          type = "signal_clear_resolved";
          message = inc.requires_ack
            ? "Source cleared and auto-resolved acknowledged incident"
            : "Source cleared and auto-resolved non-ACK incident";
          Object.assign(next, { status: "Resolved", closed_at_ms: now, closed_by: "source:clear" });
        }
      }
    } else if (inc.status === "New" && inc.grace_until_ms && now <= inc.grace_until_ms) {
      type = "auto_suppressed";
      message = "Suppressed within grace window";
      Object.assign(next, { status: "AutoSuppressed", activity_state: "Quiet", closed_at_ms: now, closed_by: "source:suppress" });
    } else {
      const supKey = sig.attributes?.sub_label?.trim() || sig.title.trim() || "suppress";
      recordEvent = inc.attributes.last_late_suppress !== supKey;
      next.attributes.last_late_suppress = supKey;
      type = "signal_suppress_late";
      message = "Suppression arrived outside grace window; incident stays open";
    }
    this.incidents.set(inc.id, next);
    if (isClosed(next.status)) {
      this.stopRun(inc.id, "Cancelled", now);
      this.activeFrigateEvents.delete(inc.id);
    }
    if (recordEvent) {
      this.record(inc.id, type, `source:${sig.source_type}`, message, now, sig);
    }
    this.emit("incident.updated", next);
    return next;
  }

  runDue(now: number, drillsOnly = false): number {
    let executed = 0;
    const due = [...this.runs.values()].filter(
      (r) => (r.status === "Active" || r.status === "PendingGrace") && r.next_step_due_at_ms != null && r.next_step_due_at_ms <= now,
    );
    for (const run of due) {
      const inc = this.incidents.get(run.incident_id);
      const path = this.paths.get(run.escalation_path_id);
      const step = path?.steps[run.current_step_index];
      if (!inc || !path || inc.status !== "New" || (drillsOnly && !inc.is_test)) continue;
      if (!step) {
        this.runs.set(inc.id, { ...run, status: "Completed", next_step_due_at_ms: null, updated_at_ms: now });
        continue;
      }
      const template = this.templates.get(step.template_id);
      const title = template?.title_template
        ? renderTemplate(template.title_template, inc, 120)
        : sanitizePlainText(`[${snake(inc.severity)}] ${inc.title}`, 120);
      const body = template
        ? renderTemplate(template.body_template, inc, template.max_length)
        : sanitizePlainText(`Incident ${inc.id}: ${inc.title}`, 320);

      const results = resolveStepTargets(step, [...this.groups.values()])
        .flatMap((id) => this.contacts.get(id) ?? [])
        .map((contact) => this.deliver(inc, run, step.channel, contact, { title, body, step, now }));
      const failed = results.length > 0 && results.every((r) => !r);

      const following = path.steps[run.current_step_index + 1];
      const next: EscalationRun = { ...run, status: "Active", updated_at_ms: now };
      if (following) {
        next.current_step_index += 1;
        const scheduled = run.started_at_ms + scaledDelayMs(following.delay_sec, inc.time_scale);
        next.next_step_due_at_ms = failed && step.on_delivery_error === "AdvanceImmediately" ? now : Math.max(scheduled, now);
      } else if (step.repeat_every_sec) {
        next.next_step_due_at_ms = now + scaledDelayMs(step.repeat_every_sec, inc.time_scale);
      } else {
        Object.assign(next, { status: "Completed", current_step_index: path.steps.length, next_step_due_at_ms: null });
      }
      this.runs.set(inc.id, next);
      const event = this.record(
        inc.id,
        "escalation_step_executed",
        "system:escalation",
        `Executed step ${step.step_index} (${snake(step.channel)})`,
        now,
        { step_index: step.step_index, channel: snake(step.channel), failed },
      );
      this.emit("escalation.step", event);
      executed++;
    }
    return executed;
  }

  private deliver(
    inc: Incident,
    run: EscalationRun,
    channel: ChannelKind,
    contact: Contact,
    { title, body, step, now }: { title: string; body: string; step: EscalationPath["steps"][number]; now: number },
  ): boolean {
    const attempt = (destination: string, text: string, error = "", redirectTo?: string) => {
      const status = error ? "Failed" : inc.dry_run ? "SkippedDryRun" : "Sent";
      this.attempts.push({
        id: this.id("del", now),
        incident_id: inc.id,
        escalation_run_id: run.id,
        step_index: step.step_index,
        channel,
        contact_id: contact.id,
        destination,
        template_id: step.template_id,
        cancel_template_id: step.cancel_template_id,
        is_cancel: false,
        status,
        rendered_text: text,
        error_message: error,
        created_at_ms: now,
      });
      if (error) return;
      const redirected = channel === "HardwareSms" && inc.is_test;
      this.dispatches.push({
        channel,
        destination: redirected ? (redirectTo || REDIRECT_PHONE) : destination,
        original_destination: destination,
        title: channel === "HardwareSms" ? "" : title,
        body: text,
        is_test: inc.is_test,
        is_cancel: false,
        dry_run: inc.dry_run,
        redirected,
        status,
      });
    };
    if (channel === "HardwareSms") {
      if (!contact.sms_enabled) return false;
      const selected =
        (step.destination_id ? this.destinations.get(step.destination_id) : undefined) ??
        [...this.destinations.values()].find((d) => d.kind === "hardware_sms" && d.enabled) ??
        [...this.destinations.values()][0];
      const prefix = selected?.sms.test_prefix || "[TEST] ";
      const text = inc.is_test && !body.startsWith(prefix) ? `${prefix}${body}` : body;
      const reachable = Boolean(contact.phone.trim());
      attempt(
        contact.phone,
        text,
        reachable ? "" : tStatic("demo.errEmptyPhone"),
        inc.is_test ? selected?.sms.test_redirect_phone.trim() || REDIRECT_PHONE : undefined,
      );
      return reachable;
    }
    if (!contact.push_enabled) return false;
    const devices = [...this.devices.values()].filter((d) => d.contact_id === contact.id);
    if (!devices.length) attempt("no-device", body, tStatic("demo.errNoDevicesForContact"));
    for (const d of devices) attempt(d.id, body);
    return devices.length > 0;
  }

  private act(inc: Incident, kind: "ack" | "resolve" | "false-alarm", actor: string, note: string, now: number): Answer {
    const target = kind === "ack" ? "Acked" : kind === "resolve" ? "Resolved" : "FalseAlarm";
    if (inc.status !== target) {
      if (isClosed(inc.status)) return fail(409, "already_terminal", tStatic("demo.errAlreadyClosed"));
      const next: Incident = { ...inc, status: target, updated_at_ms: now };
      if (kind === "ack") Object.assign(next, { acked_at_ms: now, acked_by: actor });
      else Object.assign(next, { activity_state: "Quiet", closed_at_ms: now, closed_by: actor });
      this.incidents.set(inc.id, next);
      if (isClosed(target)) this.activeFrigateEvents.delete(inc.id);
      this.stopRun(inc.id, kind === "ack" ? "Acked" : "Cancelled", now);
      const [type, verb] = {
        ack: ["incident_acked", "Incident acknowledged by"],
        resolve: ["incident_resolved", "Resolved by"],
        "false-alarm": ["incident_false_alarm", "Marked as false alarm by"],
      }[kind] as [string, string];
      const suffix = note.trim() && kind !== "ack" ? `: ${note}` : "";
      this.record(inc.id, type, actor, `${verb} ${actor}${suffix}`, now);
      this.emit(`incident.${kind === "ack" ? "acked" : kind === "resolve" ? "resolved" : "false_alarm"}`, next);
      for (const member of this.incidents.values()) {
        const { rootId, isSilent } = groupInfo(member);
        if (rootId === inc.id && isSilent && !isClosed(member.status)) this.act(member, kind, actor, "", now);
      }
      const { rootId } = groupInfo(next);
      if (rootId) this.settleGroup(rootId, now);
      inc = this.incidents.get(next.id) ?? next;
    }
    return kind === "false-alarm" ? ok({ incident: inc, cancels_dispatched: this.cancel(inc, now) }) : ok(inc);
  }

  private cancel(inc: Incident, now: number): number {
    const plans = planCancels(this.attempts.filter((a) => a.incident_id === inc.id));
    for (const plan of plans) {
      const template = this.templates.get(plan.cancel_template_id ?? "");
      const text = template
        ? renderTemplate(template.body_template, inc, template.max_length)
        : `FALSE ALARM: Incident ${inc.id} (${inc.title}) has been cancelled.`;
      this.attempts.push({
        ...plan,
        id: this.id("can", now),
        escalation_run_id: "cancel",
        step_index: 0,
        template_id: plan.cancel_template_id ?? "",
        cancel_template_id: null,
        is_cancel: true,
        status: inc.dry_run ? "SkippedDryRun" : "Sent",
        rendered_text: inc.is_test && plan.channel === "HardwareSms" ? `[TEST] ${text}` : text,
        created_at_ms: now,
      });
    }
    if (plans.length) {
      const event = this.record(
        inc.id,
        "false_alarm_cancels_dispatched",
        "system:escalation",
        `Dispatched ${plans.length} false-alarm cancellation notice(s)`,
        now,
      );
      this.emit("incident.cancel_dispatched", event);
    }
    return plans.length;
  }

  // --- Seed history ----------------------------------------------------------------------------

  /** Replays a believable week through the engine, so timelines and deliveries agree with each other. */
  private seed(now: number) {
    const min = 60_000;
    const hour = 60 * min;
    const generatorUrl = (expr: string) =>
      `http://prometheus.example.com:9090/graph?g0.expr=${encodeURIComponent(expr)}&g0.tab=0`;
    const script: [number, (t: number) => void][] = [];
    const at = (ago: number, run: (t: number) => void) => script.push([now - ago, run]);
    let last: Record<string, string> = {};
    const open = (key: string, ago: number, sig: Omit<Signal, "correlation_key" | "kind">, dryRun = false, scale = 1) =>
      at(ago, (t) => {
        last = { ...last, [key]: this.ingest({ ...sig, correlation_key: key, kind: "Trigger" }, t, dryRun, scale).id };
      });
    const signal = (key: string, ago: number, kind: SignalKind, title = "", extra: Partial<Signal> = {}) =>
      at(ago, (t) => {
        const inc = this.incidents.get(last[key] ?? "");
        if (inc) {
          this.ingest({ source_type: inc.source_type, correlation_key: key, kind, severity: inc.severity, title, is_test: inc.is_test, ...extra }, t);
        }
      });
    const act = (key: string, ago: number, kind: "ack" | "resolve" | "false-alarm" | "note", actor: string, note = "") =>
      at(ago, (t) => {
        const inc = this.incidents.get(last[key] ?? "");
        if (!inc) return;
        if (kind === "note") this.record(inc.id, "operator_note", actor, note, t);
        else this.act(inc, kind, actor, note, t);
        const op = { ack: "incidents_ack", resolve: "incidents_resolve", "false-alarm": "incidents_mark_false_alarm", note: "incidents_add_note" }[kind];
        this.log(op, actor, inc.id, "ok", t);
      });

    open("cert-expiry", 150 * hour, {
      source_type: "alertmanager",
      severity: "Warning",
      title: "Certificate expires in 6 days",
      summary: "status.example.com renews manually.",
      attributes: {
        alertname: "CertificateExpiry",
        instance: "status.example.com",
        generator_url: generatorUrl('(probe_ssl_earliest_cert_expiry{instance="status.example.com"} - time()) / 86400'),
      },
    });
    act("cert-expiry", 149.8 * hour, "ack", "primary-on-call");
    act("cert-expiry", 146 * hour, "resolve", "primary-on-call", "Renewed and deployed.");

    open("dock-person", 98 * hour, { source_type: "frigate", severity: "Critical", title: "Person at loading dock", summary: "Seen for 40 seconds after closing.", attributes: { camera: "loading-dock", label: "person", zones: "loading-dock", score: "0.93" } });
    signal("dock-person", 98 * hour - 5 * min, "Update", "Person still at loading dock", { severity: "Critical" });
    act("dock-person", 98 * hour - 10 * min, "note", "secondary-on-call", "Late delivery driver, confirmed by phone.");
    act("dock-person", 98 * hour - 11 * min, "false-alarm", "secondary-on-call", "Late delivery");

    open("yard-motion", 74 * hour, { source_type: "frigate", severity: "Info", title: "Vehicle in yard", summary: "Parked for two minutes.", attributes: { camera: "yard", label: "car", zones: "yard" } });
    signal("yard-motion", 74 * hour - 20_000, "Suppress", "Known vehicle");

    open("queue-depth", 51 * hour, {
      source_type: "alertmanager",
      severity: "High",
      title: "Job queue is not draining",
      summary: "12,400 jobs waiting, normally under 200.",
      attributes: {
        alertname: "QueueBacklog",
        service: "worker",
        queue: "email",
        generator_url: generatorUrl('rate(jobs_processed_total{service="worker",queue="email"}[5m])'),
      },
    });
    act("queue-depth", 51 * hour - 4 * min, "ack", "secondary-on-call");
    signal("queue-depth", 51 * hour - 12 * min, "Clear", "Queue drained");
    act("queue-depth", 51 * hour - 30 * min, "resolve", "secondary-on-call", "Restarted two stuck workers.");

    open("yard-motion-2", 27 * hour, { source_type: "frigate", severity: "Info", title: "Movement by the side gate", summary: "Short motion, no person seen.", attributes: { camera: "side-gate", label: "cat", zones: "side-gate" } });
    signal("yard-motion-2", 27 * hour - 3 * min, "Clear", "Movement stopped");

    open("drill-weekly", 5 * hour, { source_type: "simulator", severity: "Critical", title: "Weekly paging drill", summary: "Scheduled drill.", attributes: { drill: "weekly" }, is_test: true }, true, 10);
    act("drill-weekly", 5 * hour - 40_000, "ack", "primary-on-call");
    act("drill-weekly", 5 * hour - 2 * min, "resolve", "primary-on-call", "Drill complete.");

    open("disk-node-b", 96 * min, {
      source_type: "alertmanager",
      severity: "Warning",
      title: "Disk 91% full on node-b",
      summary: "Full in about 9 hours at the current rate.",
      attributes: {
        alertname: "DiskWillFill",
        instance: "node-b.example.com",
        mountpoint: "/var/lib/data",
        troubleshoot_url: "https://dashboards.example.com/d/disk",
        generator_url: generatorUrl(
          '100 * (1 - node_filesystem_avail_bytes{instance="node-b.example.com",mountpoint="/var/lib/data"} / node_filesystem_size_bytes{instance="node-b.example.com",mountpoint="/var/lib/data"})',
        ),
      },
    });
    act("disk-node-b", 90 * min, "ack", "secondary-on-call");
    act("disk-node-b", 84 * min, "note", "secondary-on-call", "Old build artefacts. Pruning them now and watching the trend.");
    signal("disk-node-b", 83 * min, "Update", "Disk 88% full on node-b", { summary: "Falling: 88% now, was 91%." });

    open("cooling", 14 * min, {
      source_type: "alertmanager",
      severity: "High",
      title: "Server room at 31 °C",
      summary: "Cooling unit 2 stopped reporting.",
      attributes: {
        alertname: "RoomTemperatureHigh",
        room: "server-room",
        sensor: "temp-2",
        severity: "high",
        generator_url: generatorUrl('room_temperature_celsius{room="server-room",sensor="temp-2"}'),
      },
    });
    signal("cooling", 5 * min, "Clear", "Temperature back under 28 °C");

    open("clickhouse-http-errors", 18 * min, {
      source_type: "clickhouse",
      source_id: seed.DEMO_CLICKHOUSE_SOURCE_ID,
      severity: seed.demoClickHouseIncident.severity,
      title: seed.demoClickHouseIncident.title,
      summary: seed.demoClickHouseIncident.summary,
      attributes: { ...seed.demoClickHouseIncident.attributes },
    });

    // A lost node: one incident speaks for its workloads, and the critical alert still pages.
    open("node-lost", 26 * min, {
      source_type: "alertmanager",
      severity: "Warning",
      title: "KubeNodeNotReady",
      summary: "worker-a has been unready for more than 15 minutes.",
      attributes: { alertname: "KubeNodeNotReady", node: "worker-a", cluster: "production" },
    });
    seed.lostNodeAlerts.forEach((alert, i) => {
      open(`node-lost-${i}`, 25.9 * min - i * 700, { source_type: "alertmanager", ...alert });
      at(25.9 * min - i * 700 - 1, (t) => {
        const [root, member] = [this.incidents.get(last["node-lost"] ?? ""), this.incidents.get(last[`node-lost-${i}`] ?? "")];
        if (!root || !member) return;
        const isSilent = member.severity !== "Critical";
        if (isSilent) {
          this.runs.delete(member.id);
          this.attempts = this.attempts.filter((a) => a.incident_id !== member.id);
          this.events = this.events.filter((e) => e.incident_id !== member.id || e.event_type !== "escalation_step_executed");
        }
        this.incidents.set(member.id, { ...member, attributes: { ...member.attributes, "triage.group_id": root.id, ...(isSilent && { "triage.group_silent": "1" }) } });
        this.record(member.id, isSilent ? "incident_grouped" : "incident_linked", "system:grouping", root.title, t);
        this.settleGroup(root.id, t);
      });
    });
    act("node-lost", 22 * min, "ack", "primary-on-call");
    act("node-lost", 21 * min, "note", "primary-on-call", "Power supply failed. A replacement is on its way.");

    open("front-person", 2.1 * min, {
      source_type: "frigate",
      severity: "Critical",
      title: "Person at front entrance",
      summary: "Someone has been at the door for over a minute.",
      attributes: { camera: "front-entrance", cameras: "front-entrance, driveway", label: "person", zones: "front-entrance", score: "0.94" },
      evidence_refs: [
        // Someone walking about sets off a new Frigate event, and so a new snapshot, every few seconds.
        ...Array.from({ length: 20 }, (_, i) => {
          const camera = ["driveway", "driveway", "front-entrance", "side-gate", "front-entrance"][i % 5]!;
          const id = `${((now - 2.1 * min + i * 6_000) / 1000).toFixed(3)}-demo${i}`;
          return { kind: "camera_snapshot", id, label: `Camera ${camera} snapshot`, local_path: `/sources/frigate/events/${id}/snapshot.jpg` };
        }),
        { kind: "camera_live", id: "front-entrance", label: "Front entrance LIVE", local_path: "/sources/frigate/cameras/front-entrance/stream" },
        { kind: "clip", id: "clip-20417", label: "Front entrance, 38 s clip" },
        { kind: "snapshot", id: "best-frame-20417", label: "Best frame" },
      ],
    });
    signal("front-person", 1.2 * min, "Update", "Person still at front entrance", { severity: "Critical" });

    script.sort((a, b) => a[0] - b[0]);
    for (const [t, run] of script) {
      this.advanceTo(t);
      run(t);
      this.runDue(t);
    }
    this.advanceTo(now);
    this.dispatches = [];
  }

  /** Runs every step due before `t` at the moment it was due. */
  private advanceTo(t: number) {
    for (;;) {
      const next = Math.min(
        ...[...this.runs.values()].flatMap((r) =>
          r.next_step_due_at_ms != null && (r.status === "Active" || r.status === "PendingGrace") && this.incidents.get(r.incident_id)?.status === "New"
            ? [r.next_step_due_at_ms]
            : [],
        ),
      );
      if (next > t) return;
      this.runDue(next);
    }
  }

  // --- API -------------------------------------------------------------------------------------

  private profileFor(actor: string, now: number): UserProfile {
    const existing = this.profiles.get(actor);
    if (existing) return existing;
    const created: UserProfile = { owner_key: actor, actor, display_name: actor, avatar_data_url: "", updated_at_ms: now };
    this.profiles.set(actor, created);
    return created;
  }

  private destinationView(destination: Destination): Destination {
    return {
      ...destination,
      effective_test_redirect_configured: Boolean(destination.sms.test_redirect_phone.trim() || REDIRECT_PHONE),
    };
  }

  private credentialContextChanged(input: Partial<SmsDestinationConfigInput>, existing: Destination): boolean {
    const mode = input.mode ?? existing.sms.mode;
    const gatewayUrl = typeof input.gateway_url === "string" ? input.gateway_url.trim() : existing.sms.gateway_url.trim();
    const authHeader =
      (typeof input.auth_header === "string" ? input.auth_header.trim() || "Authorization" : existing.sms.auth_header.trim() || "Authorization");
    const authUsername = typeof input.auth_username === "string" ? input.auth_username.trim() : existing.sms.auth_username.trim();
    return (
      mode !== existing.sms.mode ||
      gatewayUrl !== existing.sms.gateway_url.trim() ||
      authHeader !== (existing.sms.auth_header.trim() || "Authorization") ||
      authUsername !== existing.sms.auth_username.trim()
    );
  }

  private resolveSmsView(input: Partial<SmsDestinationConfigInput>, existing?: Destination): SmsDestinationConfigView | null {
    const modes: SmsGatewayMode[] = [
      "mock",
      "hilink",
      "android_sms_gateway",
      "http_json",
      "twilio",
      "at_serial",
      "mikrotik_routeros",
    ];
    const mode = (input.mode ?? existing?.sms.mode ?? "mock") as SmsGatewayMode;
    if (!modes.includes(mode)) return null;
    const previous = existing?.sms;
    const mikrotik = mode === "mikrotik_routeros";
    let hasAuthSecret = previous?.has_auth_secret ?? false;
    if (input.clear_auth_secret === true) hasAuthSecret = false;
    else if (typeof input.auth_secret === "string" && input.auth_secret.length > 0) hasAuthSecret = true;
    const modemPort = typeof input.modem_port === "string" ? input.modem_port.trim() : (previous?.modem_port ?? "");
    const pollIntervalSec =
      typeof input.poll_interval_sec === "number" && Number.isFinite(input.poll_interval_sec)
        ? input.poll_interval_sec
        : (previous?.poll_interval_sec ?? 15);
    return {
      mode,
      gateway_url: typeof input.gateway_url === "string" ? input.gateway_url : (previous?.gateway_url ?? ""),
      test_redirect_phone: typeof input.test_redirect_phone === "string" ? input.test_redirect_phone : (previous?.test_redirect_phone ?? ""),
      test_prefix: typeof input.test_prefix === "string" ? input.test_prefix : (previous?.test_prefix ?? "[TEST] "),
      auth_username: typeof input.auth_username === "string" ? input.auth_username : (previous?.auth_username ?? ""),
      has_auth_secret: hasAuthSecret,
      auth_header: typeof input.auth_header === "string" ? input.auth_header : (previous?.auth_header ?? "Authorization"),
      from_number: typeof input.from_number === "string" ? input.from_number : (previous?.from_number ?? ""),
      device_path: typeof input.device_path === "string" ? input.device_path : (previous?.device_path ?? "/dev/ttyUSB2"),
      baud_rate: typeof input.baud_rate === "number" && Number.isFinite(input.baud_rate) ? input.baud_rate : (previous?.baud_rate ?? 115200),
      modem_port: mikrotik ? modemPort || "lte1" : "",
      request_delivery_report:
        mikrotik
          ? typeof input.request_delivery_report === "boolean"
            ? input.request_delivery_report
            : (previous?.request_delivery_report ?? false)
          : false,
      poll_inbox:
        mikrotik
          ? typeof input.poll_inbox === "boolean"
            ? input.poll_inbox
            : (previous?.poll_inbox ?? false)
          : false,
      poll_interval_sec: mikrotik ? pollIntervalSec : 15,
    };
  }

  private promqlForIncident(id: string, rawRange: string, now: number): Answer {
    const incident = this.incidents.get(id);
    if (!incident) return fail(404, "not_found", tStatic("demo.errIncidentNotFound"));
    if (incident.source_type !== "alertmanager") {
      return fail(400, "invalid_source", "PromQL queries are only supported for Alertmanager incidents");
    }
    const source = this.sources.find((item) => item.source_type === "alertmanager" && item.source_id === "default");
    if (source && !source.enabled) return fail(403, "source_disabled", "Alertmanager source is disabled");
    let prometheusUrl = "";
    try {
      const parsed = JSON.parse(source?.config_json ?? "{}") as { prometheus_url?: unknown };
      if (typeof parsed.prometheus_url === "string") prometheusUrl = parsed.prometheus_url.trim();
    } catch {
      prometheusUrl = "";
    }
    const expr = extractIncidentPromql(incident) ?? "";
    const generatorUrl = incident.attributes.generator_url ?? "";
    const range: PromqlRange = rawRange === "15m" || rawRange === "1h" || rawRange === "6h" || rawRange === "24h" ? rawRange : "1h";
    const durationSec = { "15m": 900, "1h": 3_600, "6h": 21_600, "24h": 86_400 }[range];
    const nowSec = Math.floor(now / 1_000);
    const createdSec = incident.created_at_ms > 0 ? Math.floor(incident.created_at_ms / 1_000) : nowSec;
    const closed = isClosed(incident.status);
    let windowMode: "live" | "frozen" = "live";
    let startSec = 0;
    let endSec = 0;
    if (!closed) {
      endSec = nowSec;
      startSec = endSec > durationSec ? endSec - durationSec : 0;
    } else {
      windowMode = "frozen";
      const resolvedMs =
        incident.closed_at_ms && incident.closed_at_ms > 0
          ? incident.closed_at_ms
          : incident.last_signal_at_ms > incident.created_at_ms
            ? incident.last_signal_at_ms
            : incident.created_at_ms;
      const rawAnchorEnd = Math.floor(resolvedMs / 1_000);
      const anchorEnd = Math.max(rawAnchorEnd, createdSec);
      const incidentSpan = anchorEnd - createdSec;
      const padAfter =
        incidentSpan <= durationSec
          ? Math.min(Math.floor((durationSec - incidentSpan) / 3), 900)
          : Math.min(Math.floor(durationSec / 4), 900);
      endSec = Math.min(nowSec, anchorEnd + padAfter);
      startSec = endSec > durationSec ? endSec - durationSec : 0;
    }
    const span = endSec > startSec ? endSec - startSec : durationSec;
    const rawStep = Math.floor(span / 120);
    const stepSec = rawStep < 15 ? 15 : rawStep;
    const base: PromqlIncidentResponse = {
      ok: true,
      configured: Boolean(prometheusUrl),
      incident_id: incident.id,
      expr,
      generator_url: generatorUrl,
      range,
      window_mode: windowMode,
      start_ms: startSec * 1_000,
      end_ms: endSec * 1_000,
      step_sec: stepSec,
      opened_at_ms: incident.created_at_ms,
      resolved_at_ms: incident.closed_at_ms ?? null,
      truncated_series: 0,
      series: [],
      instant: [],
      error: "",
    };
    if (!prometheusUrl || !expr) return ok(base);
    const demo = demoPromqlSeries(incident, expr, startSec, endSec, stepSec);
    return ok({ ...base, ...demo } satisfies PromqlIncidentResponse);
  }

  private clickHouseConfig(sourceId: string): {
    base_url: string;
    database: string;
    username: string;
    has_password: boolean;
    timeout_sec: number;
    max_result_rows: number;
  } | null {
    const source = this.sources.find((item) => item.source_type === "clickhouse" && item.source_id === sourceId);
    if (!source) return null;
    let parsed: Record<string, unknown> = {};
    try {
      const value = JSON.parse(source.config_json) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    return {
      base_url: typeof parsed.base_url === "string" ? parsed.base_url : "",
      database: typeof parsed.database === "string" && parsed.database ? parsed.database : "default",
      username: typeof parsed.username === "string" && parsed.username ? parsed.username : "default",
      has_password: parsed.has_password === true,
      timeout_sec: typeof parsed.timeout_sec === "number" && Number.isFinite(parsed.timeout_sec) ? parsed.timeout_sec : 10,
      max_result_rows:
        typeof parsed.max_result_rows === "number" && Number.isFinite(parsed.max_result_rows) ? parsed.max_result_rows : 100,
    };
  }

  /** Mirrors the server's redacted ClickHouse config view: passwords are never returned. */
  private redactClickHouseSourceConfig(rawJson: string, previousJson?: string): string {
    const parse = (json: string | undefined): Record<string, unknown> => {
      if (!json) return {};
      try {
        const value = JSON.parse(json) as unknown;
        return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
      } catch {
        return {};
      }
    };
    const previous = parse(previousJson);
    const incoming = parse(rawJson);
    let hasPassword = previous.has_password === true;
    if (incoming.clear_password === true) hasPassword = false;
    else if (typeof incoming.password === "string" && incoming.password.length > 0) hasPassword = true;
    const merged: Record<string, unknown> = { ...previous, ...incoming };
    const rawBaseUrl = typeof merged.base_url === "string" ? merged.base_url.trim() : "";
    let baseUrl = rawBaseUrl;
    const schemeLength = baseUrl.startsWith("https://") ? 8 : baseUrl.startsWith("http://") ? 7 : 0;
    while (baseUrl.length > schemeLength && baseUrl.endsWith("/")) baseUrl = baseUrl.slice(0, -1);
    const database = typeof merged.database === "string" && merged.database.trim() ? merged.database.trim() : "default";
    const username = typeof merged.username === "string" ? merged.username.trim() : "";
    const timeoutRaw = typeof merged.timeout_sec === "number" && Number.isFinite(merged.timeout_sec) ? Math.trunc(merged.timeout_sec) : 10;
    const maxRowsRaw =
      typeof merged.max_result_rows === "number" && Number.isFinite(merged.max_result_rows) ? Math.trunc(merged.max_result_rows) : 100;
    return JSON.stringify({
      base_url: baseUrl,
      database,
      username,
      has_password: hasPassword,
      timeout_sec: Math.min(30, Math.max(1, timeoutRaw)),
      max_result_rows: Math.min(200, Math.max(1, maxRowsRaw)),
    });
  }

  private clickHouseTest(raw: Body): Answer {
    const sourceId =
      typeof raw.source_id === "string" && raw.source_id.trim() ? raw.source_id.trim() : seed.DEMO_CLICKHOUSE_SOURCE_ID;
    const saved = this.clickHouseConfig(sourceId);
    const explicitUrl = typeof raw.base_url === "string" ? raw.base_url.trim() : "";
    const rawUrl = raw.base_url === undefined ? (saved?.base_url ?? "") : explicitUrl;
    const database =
      typeof raw.database === "string" && raw.database.trim()
        ? raw.database.trim()
        : saved?.database ?? "default";
    const failure = (error: string, baseUrl = ""): Answer =>
      ok({
        ok: false,
        base_url: baseUrl,
        version: "",
        database: "",
        databases: [],
        duration_ms: 0,
        error,
      } satisfies ClickHouseTestResult);
    if (!rawUrl) return failure("ClickHouse URL is required.");
    const normalized = normalizeClickHouseUrl(rawUrl);
    if (!normalized) {
      return failure("Invalid ClickHouse URL: expected http:// or https:// without credentials, query parameters or a fragment");
    }
    return ok({
      ok: true,
      base_url: normalized,
      version: "24.8.1.2684",
      database,
      databases: [...DEMO_CLICKHOUSE_DATABASES],
      duration_ms: 18,
      error: "",
    } satisfies ClickHouseTestResult);
  }

  private clickHouseSchema(sourceId: string, requestedDatabase: string): Answer {
    const config = this.clickHouseConfig(sourceId);
    if (!config) return fail(404, "not_found", `ClickHouse source "${sourceId}" not found.`);
    const database = requestedDatabase.trim() || config.database || "default";
    const tables = Object.hasOwn(DEMO_CLICKHOUSE_TABLES, database) ? DEMO_CLICKHOUSE_TABLES[database]! : [];
    return ok({
      ok: true,
      source_id: sourceId,
      database,
      databases: [...DEMO_CLICKHOUSE_DATABASES],
      tables: tables.map((table) => ({
        name: table.name,
        engine: table.engine,
        columns: table.columns.map((column) => ({ ...column })),
      })),
      functions: [...DEMO_CLICKHOUSE_FUNCTIONS],
      truncated: false,
      duration_ms: 14,
      error: "",
    } satisfies ClickHouseSchemaResult);
  }

  private previewSourceMonitor(sourceType: string, sourceId: string, raw: Body): Answer {
    const input = raw as Partial<MonitorPreviewInput>;
    const failure = (error: string): Answer =>
      ok({
        ok: false,
        source_type: sourceType,
        duration_ms: 0,
        would_fire: false,
        match_count: 0,
        truncated: false,
        sample_signals: [],
        result_json: "{}",
        error,
      } satisfies MonitorPreviewResult);
    if (sourceType !== "clickhouse") {
      return failure(`Preview is not supported for source type "${sourceType}".`);
    }
    const config = this.clickHouseConfig(sourceId);
    if (!config) return failure(`ClickHouse source "${sourceId}" is not configured.`);

    const specJson = typeof input.spec_json === "string" ? input.spec_json : "{}";
    let parsedSpec: Record<string, unknown> | null = null;
    try {
      const value = JSON.parse(specJson) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) parsedSpec = value as Record<string, unknown>;
    } catch {
      parsedSpec = null;
    }
    if (!parsedSpec) return failure("spec_json must be a valid JSON object.");

    const spec = parseClickHouseSpec(specJson);
    if (!spec.sql) return failure("SQL query is required.");
    const stripped = spec.sql.replace(/^(\s*--[^\n]*\n|\s*\/\*[\s\S]*?\*\/\s*)*/i, "").trim();
    if (!/^(select|with)\b/i.test(stripped)) return failure("Only read-only SELECT queries are allowed.");

    const dataset = seed.demoClickHouseDataset(spec.sql, false);
    const maxRowsRaw =
      typeof input.max_rows === "number" && Number.isFinite(input.max_rows) ? Math.trunc(input.max_rows) : 50;
    const maxRows = Math.min(10_000, Math.max(1, maxRowsRaw));
    const rows = dataset.rows.slice(0, maxRows);
    const truncated = dataset.rows.length > rows.length;
    const severity = normalizeClickHouseSeverity(input.severity, "High");
    const titleTemplate = typeof input.title_template === "string" ? input.title_template : "";
    const summaryTemplate = typeof input.summary_template === "string" ? input.summary_template : "";
    const staticAttributes: Record<string, string> = {};
    if (input.static_attributes && typeof input.static_attributes === "object" && !Array.isArray(input.static_attributes)) {
      for (const [key, value] of Object.entries(input.static_attributes)) {
        if (typeof value === "string") staticAttributes[key] = value;
      }
    }
    const columnIndex = (name: string) =>
      dataset.columns.findIndex((column) => column.name.toLowerCase() === name.toLowerCase());
    const valueIndex = spec.value_column ? columnIndex(spec.value_column) : -1;
    const severityIndex = spec.severity_column ? columnIndex(spec.severity_column) : -1;
    const monitorId = typeof input.id === "string" && input.id.trim() ? input.id.trim() : "preview";
    const baseKey = `mon:clickhouse:${sourceId}:${monitorId}`;
    const correlationKeyFor = (row: string[]): string => {
      if (!spec.correlation_columns.length) return baseKey;
      return `${baseKey}:${spec.correlation_columns
        .map((column) => {
          const idx = columnIndex(column);
          return `${column}=${idx >= 0 ? (row[idx] ?? "") : ""}`;
        })
        .join("|")}`;
    };
    const signalFor = (row: string[], extra: Record<string, string> = {}): MonitorPreviewSampleSignal => {
      const rowSeverity = severityIndex >= 0 ? normalizeClickHouseSeverity(row[severityIndex], severity) : severity;
      const values = { ...staticAttributes, ...clickHouseRowValues(dataset.columns, row), ...extra };
      const title = renderClickHouseTemplate(titleTemplate, values).trim();
      const summary = renderClickHouseTemplate(summaryTemplate, values).trim();
      const correlationKey = correlationKeyFor(row);
      return {
        correlation_key: correlationKey,
        severity: rowSeverity,
        title: title || `ClickHouse alert ${correlationKey}`,
        summary: summary || Object.entries(values).map(([key, value]) => `${key}=${value}`).join(", "),
        attributes: values,
      };
    };

    const matches: MonitorPreviewSampleSignal[] = [];
    const seenKeys = new Set<string>();
    const pushMatch = (signal: MonitorPreviewSampleSignal) => {
      if (seenKeys.has(signal.correlation_key)) return;
      seenKeys.add(signal.correlation_key);
      matches.push(signal);
    };

    if (spec.eval_mode === "rows") {
      if (spec.correlation_columns.length === 0) {
        if (rows.length > 0) pushMatch(signalFor(rows[0] ?? []));
      } else {
        for (const row of rows) pushMatch(signalFor(row));
      }
    } else if (!spec.value_column) {
      const metric = rows.length;
      if (compareClickHouseThreshold(metric, spec.threshold_op, spec.threshold_value)) {
        pushMatch(
          signalFor(rows[0] ?? [], {
            metric_value: String(metric),
            threshold_op: spec.threshold_op,
            threshold_value: String(spec.threshold_value),
          }),
        );
      }
    } else if (valueIndex >= 0) {
      if (spec.correlation_columns.length === 0) {
        const row = rows[0];
        if (row) {
          const actual = Number(row[valueIndex]);
          if (Number.isFinite(actual) && compareClickHouseThreshold(actual, spec.threshold_op, spec.threshold_value)) {
            pushMatch(
              signalFor(row, {
                metric_value: String(actual),
                threshold_op: spec.threshold_op,
                threshold_value: String(spec.threshold_value),
              }),
            );
          }
        }
      } else {
        for (const row of rows) {
          const actual = Number(row[valueIndex]);
          if (Number.isFinite(actual) && compareClickHouseThreshold(actual, spec.threshold_op, spec.threshold_value)) {
            pushMatch(
              signalFor(row, {
                metric_value: String(actual),
                threshold_op: spec.threshold_op,
                threshold_value: String(spec.threshold_value),
              }),
            );
          }
        }
      }
    }

    const payload: ClickHousePreviewPayload = {
      database: spec.database_override || config.database || "default",
      row_count: rows.length,
      total_rows: dataset.rows.length,
      columns: dataset.columns,
      rows,
    };
    const matchCount = matches.length;
    return ok({
      ok: true,
      source_type: sourceType,
      duration_ms: 36,
      would_fire: matchCount > 0,
      match_count: matchCount,
      truncated,
      sample_signals: matches.slice(0, 5),
      result_json: JSON.stringify(payload),
      error: "",
    } satisfies MonitorPreviewResult);
  }

  private listSourceMonitors(sourceType: string, sourceId: string): Answer {
    const monitors = [...this.sourceMonitors.values()]
      .filter((item) => (!sourceType || item.source_type === sourceType) && (!sourceId || item.source_id === sourceId))
      .sort((a, b) => a.source_type.localeCompare(b.source_type) || a.source_id.localeCompare(b.source_id) || a.id.localeCompare(b.id));
    return ok(monitors);
  }

  private saveSourceMonitor(
    sourceType: string,
    sourceId: string,
    idRaw: string,
    raw: unknown,
    existing: SourceMonitor | undefined,
    now: number,
  ): Answer {
    const body =
      raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<SourceMonitorInput>) : {};
    const id = existing ? existing.id : (idRaw || String(body.id ?? "")).trim();
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      return fail(400, "invalid_input", "monitor.id is required and must be 1-64 characters of [a-zA-Z0-9_-]");
    }
    if (!existing && (id.toLowerCase() === "new" || id.toLowerCase() === "preview")) {
      return fail(400, "invalid_input", 'monitor.id cannot be reserved ("new" or "preview").');
    }
    const key = monitorKey(sourceType, sourceId, id);
    if (!existing && this.sourceMonitors.has(key)) {
      return fail(409, "already_exists", "A monitor with that id already exists for this source.");
    }
    if (existing && !this.sourceMonitors.has(key)) {
      return fail(404, "not_found", "Source monitor not found.");
    }
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(sourceId)) {
      return fail(400, "invalid_input", "source_id is required and must be 1-64 characters of [a-zA-Z0-9_-]");
    }
    if (sourceType === "clickhouse" && !this.clickHouseConfig(sourceId)) {
      return fail(400, "invalid_input", `ClickHouse source "${sourceId}" is not configured.`);
    }
    const name = typeof body.name === "string" ? body.name.trim() : (existing?.name ?? "");
    if (!name || name.length > 120) return fail(400, "invalid_input", "Monitor name is required (max 120 characters).");
    const intervalSec =
      typeof body.interval_sec === "number" && Number.isFinite(body.interval_sec)
        ? Math.trunc(body.interval_sec)
        : (existing?.interval_sec ?? 60);
    if (intervalSec < 10 || intervalSec > 86_400) {
      return fail(400, "invalid_input", "interval_sec must be between 10 and 86400.");
    }
    const forConsecutive =
      typeof body.for_consecutive === "number" && Number.isFinite(body.for_consecutive)
        ? Math.trunc(body.for_consecutive)
        : (existing?.for_consecutive ?? 1);
    if (forConsecutive < 1 || forConsecutive > 100) {
      return fail(400, "invalid_input", "for_consecutive must be between 1 and 100.");
    }
    const clearAfterMisses =
      typeof body.clear_after_misses === "number" && Number.isFinite(body.clear_after_misses)
        ? Math.trunc(body.clear_after_misses)
        : (existing?.clear_after_misses ?? 1);
    if (clearAfterMisses < 1 || clearAfterMisses > 100) {
      return fail(400, "invalid_input", "clear_after_misses must be between 1 and 100.");
    }
    const severity =
      body.severity !== undefined
        ? normalizeClickHouseSeverity(body.severity, existing?.severity ?? "High")
        : (existing?.severity ?? "High");
    const staticAttributes: Record<string, string> = {};
    if (body.static_attributes && typeof body.static_attributes === "object" && !Array.isArray(body.static_attributes)) {
      for (const [attrKey, value] of Object.entries(body.static_attributes)) {
        if (typeof value === "string") staticAttributes[attrKey] = value;
      }
    } else if (existing) {
      Object.assign(staticAttributes, existing.static_attributes);
    }
    const incomingSpecJson = typeof body.spec_json === "string" ? body.spec_json : (existing?.spec_json ?? "{}");
    let normalizedSpecJson = incomingSpecJson;
    if (sourceType === "clickhouse") {
      let rawSpec: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(incomingSpecJson) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) rawSpec = parsed as Record<string, unknown>;
      } catch {
        rawSpec = null;
      }
      if (!rawSpec) return fail(400, "invalid_input", "spec_json must be a valid JSON object.");
      const spec = parseClickHouseSpec(incomingSpecJson);
      if (!spec.sql || spec.sql.length > 16_384) {
        return fail(400, "invalid_input", "SQL query is required (max 16384 characters).");
      }
      if (rawSpec.eval_mode !== undefined && rawSpec.eval_mode !== "rows" && rawSpec.eval_mode !== "threshold") {
        return fail(400, "invalid_input", "eval_mode must be 'rows' or 'threshold'.");
      }
      if (rawSpec.threshold_op !== undefined && !(CLICKHOUSE_THRESHOLD_OPS as readonly string[]).includes(String(rawSpec.threshold_op))) {
        return fail(400, "invalid_input", "threshold_op must be one of >, >=, <, <=, ==, !=");
      }
      normalizedSpecJson = JSON.stringify(spec);
    }
    const record: SourceMonitor = {
      id,
      source_type: sourceType,
      source_id: sourceId,
      name,
      enabled: typeof body.enabled === "boolean" ? body.enabled : (existing?.enabled ?? true),
      interval_sec: intervalSec,
      for_consecutive: forConsecutive,
      clear_after_misses: clearAfterMisses,
      severity,
      title_template:
        typeof body.title_template === "string" ? body.title_template : (existing?.title_template ?? ""),
      summary_template:
        typeof body.summary_template === "string" ? body.summary_template : (existing?.summary_template ?? ""),
      static_attributes: staticAttributes,
      spec_json: normalizedSpecJson,
      updated_at_ms: now,
      active_alerts: existing?.active_alerts ?? 0,
      last_run_at_ms: existing?.last_run_at_ms ?? 0,
      last_ok_at_ms: existing?.last_ok_at_ms ?? 0,
      last_duration_ms: existing?.last_duration_ms ?? 0,
      last_match_count: existing?.last_match_count ?? 0,
      last_error: existing?.last_error ?? "",
    };
    this.sourceMonitors.set(key, record);
    return ok(record, existing ? 200 : 201);
  }

  private clickHouseIncidentContext(id: string, refresh: boolean, now: number): Answer {
    const incident = this.incidents.get(id);
    if (!incident) return fail(404, "not_found", tStatic("demo.errIncidentNotFound"));
    if (incident.source_type !== "clickhouse") {
      return fail(400, "invalid_source", "ClickHouse context is only available for ClickHouse incidents.");
    }
    const sourceId = incident.source_id || seed.DEMO_CLICKHOUSE_SOURCE_ID;
    const source = this.sources.find((item) => item.source_type === "clickhouse" && item.source_id === sourceId);
    if (source && !source.enabled) return fail(403, "source_disabled", "ClickHouse source is disabled");
    const linkedId =
      incident.attributes.monitor_id?.trim() ||
      incident.attributes.query_id?.trim() ||
      incident.attributes.clickhouse_query_id?.trim() ||
      "";
    const allCh = [...this.sourceMonitors.values()].filter((item) => item.source_type === "clickhouse");
    const monitor =
      (linkedId ? this.sourceMonitors.get(monitorKey("clickhouse", sourceId, linkedId)) : undefined) ??
      allCh.find((item) => item.source_id === sourceId) ??
      allCh[0];
    if (!monitor) return fail(404, "not_found", "ClickHouse monitor not found.");
    const spec = parseClickHouseSpec(monitor.spec_json);
    const config = this.clickHouseConfig(monitor.source_id);
    const database = spec.database_override || config?.database || "default";
    const dataset = seed.demoClickHouseIncidentDataset(monitor.id, spec.sql, refresh);
    const maxRows = Math.max(1, Math.trunc(config?.max_result_rows ?? 100));
    const rows = dataset.rows.slice(0, maxRows);
    const response: ClickHouseIncidentContextResponse = {
      incident_id: incident.id,
      source_id: monitor.source_id,
      query_id: monitor.id,
      query_name: monitor.name,
      database,
      sql: spec.sql,
      eval_mode: spec.eval_mode,
      threshold_op: spec.threshold_op,
      threshold_value: spec.threshold_value,
      value_column: spec.value_column,
      mode: refresh ? "live" : "snapshot",
      fetched_at_ms: refresh ? now : incident.created_at_ms || now,
      duration_ms: monitor.last_duration_ms || 42,
      row_count: rows.length,
      truncated: dataset.rows.length > rows.length,
      columns: dataset.columns,
      rows,
      error: "",
    };
    return ok(response);
  }

  /** Mirrors `mine` of `incidents_list`: on the escalation path, contacted, or active on the incident. */
  private takesPart(inc: Incident): boolean {
    const groups = [...this.groups.values()].filter((g) => g.member_contact_ids.includes(ACTOR_CONTACT)).map((g) => g.id);
    const paths = new Set([inc.escalation_path_id, this.runs.get(inc.id)?.escalation_path_id]);
    return (
      [...this.paths.values()].some(
        (p) =>
          paths.has(p.id) &&
          p.steps.some((s) => s.target_contact_ids.includes(ACTOR_CONTACT) || s.target_group_ids.some((g) => groups.includes(g))),
      ) ||
      this.attempts.some((a) => a.incident_id === inc.id && a.contact_id === ACTOR_CONTACT && ["Pending", "Sent", "Delivered"].includes(a.status)) ||
      this.audit.some((a) => a.target_id === inc.id && a.actor === ACTOR && a.outcome === "ok" && a.operation_id.startsWith("incidents_")) ||
      [inc.acked_by, inc.closed_by].includes(ACTOR) ||
      this.events.some((e) => e.incident_id === inc.id && e.actor === ACTOR)
    );
  }

  private log(operation: string, actor: string, target: string, outcome: string, now: number, key?: string) {
    const spec = operations.find((o) => o.operation_id === operation);
    this.audit.unshift({
      id: this.id("aud", now),
      operation_id: operation,
      actor,
      scope: (spec?.required_scope ?? "").replace(/([a-z])([A-Z])/g, "$1:$2").toLowerCase(),
      target_id: target,
      idempotency_key: key ?? `demo-${this.seq}`,
      outcome,
      detail_json: "{}",
      created_at_ms: now,
    });
  }

  private mikrotikProbe(body: Body): Answer {
    const gatewayUrl = typeof body.gateway_url === "string" ? body.gateway_url.trim() : "";
    let username = typeof body.auth_username === "string" ? body.auth_username.trim() : "";
    const secret = typeof body.auth_secret === "string" ? body.auth_secret : "";
    const useSaved = body.use_saved_secret === true;
    if (!gatewayUrl || !/^https?:\/\//.test(gatewayUrl) || /[?#]/.test(gatewayUrl)) {
      return fail(400, "invalid_input", "Invalid RouterOS gateway URL.");
    }
    if (!secret.trim()) {
      if (!useSaved) {
        return fail(400, "invalid_input", "RouterOS username and password are required.");
      }
      const destinationId = typeof body.destination_id === "string" ? body.destination_id.trim() : "";
      const destination = this.destinations.get(destinationId);
      if (!destination) return fail(400, "invalid_input", "Saved destination not found.");
      if (destination.sms.mode !== "mikrotik_routeros") {
        return fail(400, "invalid_input", "Saved destination is not a MikroTik RouterOS gateway.");
      }
      if (!destination.sms.has_auth_secret) {
        return fail(400, "invalid_input", "Saved destination has no password to reuse.");
      }
      if (normalizeMikrotikGatewayBase(destination.sms.gateway_url) !== normalizeMikrotikGatewayBase(gatewayUrl)) {
        return fail(400, "invalid_input", "Saved password cannot be sent to a different RouterOS endpoint.");
      }
      const savedUsername = destination.sms.auth_username.trim();
      if (username && username !== savedUsername) {
        return fail(400, "invalid_input", "Saved password belongs to a different RouterOS username.");
      }
      username = savedUsername;
      if (!username) return fail(400, "invalid_input", "RouterOS username is required.");
    } else if (!username) {
      return fail(400, "invalid_input", "RouterOS username is required.");
    }
    const modemPort = typeof body.modem_port === "string" ? body.modem_port.trim() : "";
    const warnings = modemPort && modemPort !== "lte1" ? ["port_not_found", "sms_port_mismatch"] : [];
    const result: MikrotikProbeResult = {
      ok: true,
      routeros_version: "7.16.2 (stable)",
      lte_ports: ["lte1"],
      port_names: ["ether1", "lte1", "usb1"],
      suggested_port: "lte1",
      sms_port: "lte1",
      sms_receive_enabled: true,
      sms_polling_enabled: true,
      sms_auto_erase: false,
      sms_status: "running",
      sms_allowed_number: "",
      warnings,
      error: "",
    };
    return ok(result);
  }

  private mikrotikProvision(body: Body): Answer {
    const gatewayUrl = typeof body.gateway_url === "string" ? body.gateway_url.trim() : "";
    const adminUsername = typeof body.admin_username === "string" ? body.admin_username.trim() : "";
    const adminPassword = typeof body.admin_password === "string" ? body.admin_password : "";
    const username = typeof body.username === "string" ? body.username.trim() : "";
    const groupName = typeof body.group_name === "string" ? body.group_name.trim() : "";
    const accountPattern = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;
    if (!gatewayUrl || !/^https?:\/\//.test(gatewayUrl) || /[?#]/.test(gatewayUrl)) {
      return fail(400, "invalid_input", "Invalid RouterOS gateway URL.");
    }
    if (!adminUsername || !adminPassword) {
      return fail(400, "invalid_input", "RouterOS admin username and password are required.");
    }
    if (!accountPattern.test(username) || username === adminUsername) {
      return fail(400, "invalid_input", "Invalid target RouterOS username.");
    }
    if (!accountPattern.test(groupName) || ["read", "write", "full"].includes(groupName.toLowerCase())) {
      return fail(400, "invalid_input", "Invalid RouterOS group name.");
    }
    const enteredPassword = typeof body.password === "string" ? body.password.trim() : "";
    if (enteredPassword && !isValidMikrotikPassword(enteredPassword)) {
      return fail(400, "invalid_input", "Password must be 8-128 characters without control characters.");
    }
    const passwordGenerated = enteredPassword.length === 0;
    const overwrite = body.overwrite === true;
    const configureSms = body.configure_sms !== false;
    const warnings: string[] = [];
    let groupCreated = false;
    const routerKey = normalizeMikrotikGatewayBase(gatewayUrl);
    const groupKey = `${routerKey}\n${groupName}`;
    const userKey = `${routerKey}\n${username}`;
    const existingPolicy = this.mikrotikGroups.get(groupKey);
    const groupExists = existingPolicy !== undefined;
    if (existingPolicy !== undefined) {
      if (!overwrite) {
        const result: MikrotikProvisionResult = {
          ok: false,
          username,
          group_name: groupName,
          password: "",
          password_generated: passwordGenerated,
          routeros_version: "7.16.2 (stable)",
          group_created: false,
          user_created: false,
          user_updated: false,
          sms_configured: false,
          sms_polling_supported: true,
          warnings: [],
          error_code: "group_exists",
          error: `RouterOS group already exists: ${groupName}. Enable overwrite to keep it and continue.`,
        };
        return ok(result);
      }
      if (existingPolicy !== MIKROTIK_SMS_POLICIES) {
        const result: MikrotikProvisionResult = {
          ok: false,
          username,
          group_name: groupName,
          password: "",
          password_generated: passwordGenerated,
          routeros_version: "7.16.2 (stable)",
          group_created: false,
          user_created: false,
          user_updated: false,
          sms_configured: false,
          sms_polling_supported: true,
          warnings: [],
          error_code: "group_policy_mismatch",
          error: `RouterOS group ${groupName} exists with different policies; expected exactly ${MIKROTIK_SMS_POLICIES}.`,
        };
        return ok(result);
      }
      warnings.push("group_existing_unchanged");
    }
    const existingUser = this.mikrotikUsers.has(userKey);
    if (existingUser && !overwrite) {
      const result: MikrotikProvisionResult = {
        ok: false,
        username,
        group_name: groupName,
        password: "",
        password_generated: passwordGenerated,
        routeros_version: "7.16.2 (stable)",
        group_created: false,
        user_created: false,
        user_updated: false,
        sms_configured: false,
        sms_polling_supported: true,
        warnings,
        error_code: "user_exists",
        error: `RouterOS user already exists: ${username}. Enable overwrite to update its password and group.`,
      };
      return ok(result);
    }
    if (!groupExists) {
      this.mikrotikGroups.set(groupKey, MIKROTIK_SMS_POLICIES);
      groupCreated = true;
    }
    this.mikrotikUsers.set(userKey, { groupName });
    const result: MikrotikProvisionResult = {
      ok: true,
      username,
      group_name: groupName,
      password: passwordGenerated ? `demo-${username}-password` : "",
      password_generated: passwordGenerated,
      routeros_version: "7.16.2 (stable)",
      group_created: groupCreated,
      user_created: !existingUser,
      user_updated: existingUser,
      sms_configured: configureSms,
      sms_polling_supported: true,
      warnings,
      error_code: "",
      error: "",
    };
    return ok(result);
  }

  handle(req: ApiRequest): Answer {
    const now = Date.now();
    const url = new URL(req.path, "http://demo.invalid");
    if (url.pathname === "/api/destinations/mikrotik/probe") {
      if (req.method !== "POST") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      return this.mikrotikProbe((req.body ?? {}) as Body);
    }
    if (url.pathname === "/api/destinations/mikrotik/provision") {
      if (req.method !== "POST") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      return this.mikrotikProvision((req.body ?? {}) as Body);
    }
    if (url.pathname === "/api/ops/sources_clickhouse_test") {
      if (req.method !== "POST") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      return this.clickHouseTest((req.body ?? {}) as Body);
    }
    const clickHouseSchemaPath = /^\/api\/sources\/clickhouse\/([^/]+)\/schema$/.exec(url.pathname);
    if (clickHouseSchemaPath) {
      if (req.method !== "GET") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      let sourceId = clickHouseSchemaPath[1]!;
      try {
        sourceId = decodeURIComponent(sourceId);
      } catch {
        return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      }
      return this.clickHouseSchema(sourceId, url.searchParams.get("database") ?? "");
    }
    const sourceMonitorPreviewPath = /^\/api\/sources\/([^/]+)\/([^/]+)\/monitors\/preview$/.exec(url.pathname);
    if (sourceMonitorPreviewPath) {
      if (req.method !== "POST") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      let sourceType = sourceMonitorPreviewPath[1]!;
      let sourceId = sourceMonitorPreviewPath[2]!;
      try {
        sourceType = decodeURIComponent(sourceType);
        sourceId = decodeURIComponent(sourceId);
      } catch {
        return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      }
      return this.previewSourceMonitor(sourceType, sourceId, (req.body ?? {}) as Body);
    }
    const sourceMonitorsListPath = /^\/api\/sources\/([^/]+)\/([^/]+)\/monitors$/.exec(url.pathname);
    if (sourceMonitorsListPath) {
      let sourceType = sourceMonitorsListPath[1]!;
      let sourceId = sourceMonitorsListPath[2]!;
      try {
        sourceType = decodeURIComponent(sourceType);
        sourceId = decodeURIComponent(sourceId);
      } catch {
        return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      }
      if (req.method === "GET") return this.listSourceMonitors(sourceType, sourceId);
      if (req.method === "POST") return this.saveSourceMonitor(sourceType, sourceId, "", req.body, undefined, now);
      return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
    }
    const sourceMonitorItemPath = /^\/api\/sources\/([^/]+)\/([^/]+)\/monitors\/([^/]+)$/.exec(url.pathname);
    if (sourceMonitorItemPath) {
      let sourceType = sourceMonitorItemPath[1]!;
      let sourceId = sourceMonitorItemPath[2]!;
      let monitorId = sourceMonitorItemPath[3]!;
      try {
        sourceType = decodeURIComponent(sourceType);
        sourceId = decodeURIComponent(sourceId);
        monitorId = decodeURIComponent(monitorId);
      } catch {
        return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      }
      const key = monitorKey(sourceType, sourceId, monitorId);
      if (req.method === "GET") {
        const monitor = this.sourceMonitors.get(key);
        return monitor ? ok(monitor) : fail(404, "not_found", "Source monitor not found.");
      }
      if (req.method === "PUT") {
        const existing = this.sourceMonitors.get(key);
        if (!existing) return fail(404, "not_found", "Source monitor not found.");
        return this.saveSourceMonitor(sourceType, sourceId, monitorId, req.body, existing, now);
      }
      if (req.method === "DELETE") {
        return ok({ deleted: this.sourceMonitors.delete(key), id: monitorId });
      }
      return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
    }
    const clickHouseIncidentPath = /^\/api\/incidents\/([^/]+)\/clickhouse$/.exec(url.pathname);
    if (clickHouseIncidentPath) {
      if (req.method !== "GET") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      let incidentId = clickHouseIncidentPath[1]!;
      try {
        incidentId = decodeURIComponent(incidentId);
      } catch {
        return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      }
      const refresh = url.searchParams.get("refresh") === "1" || url.searchParams.get("refresh") === "true";
      return this.clickHouseIncidentContext(incidentId, refresh, now);
    }
    if (url.pathname === "/api/operations") return ok(operations);
    if (url.pathname === "/api/audit") return ok(this.audit.slice(0, 100));
    if (url.pathname === "/api/sources/alertmanager/prometheus/test") {
      if (req.method !== "POST") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      const body = (req.body ?? {}) as Body;
      const raw = typeof body.prometheus_url === "string" ? body.prometheus_url : "";
      const base = normalizePrometheusUrl(raw);
      if (!base) {
        return ok({
          ok: false,
          prometheus_url: "",
          version: "",
          error: "Invalid Prometheus URL: expected http:// or https:// without credentials or query parameters",
        } satisfies PrometheusTestResult);
      }
      return ok({ ok: true, prometheus_url: base, version: "2.53.1", error: "" } satisfies PrometheusTestResult);
    }
    if (url.pathname.startsWith("/sources/alertmanager/incidents/") && url.pathname.endsWith("/promql")) {
      if (req.method !== "GET") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      const match = /^\/sources\/alertmanager\/incidents\/([^/]+)\/promql$/.exec(url.pathname);
      if (!match) return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      let incidentId = match[1]!;
      try {
        incidentId = decodeURIComponent(incidentId);
      } catch {
        return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      }
      return this.promqlForIncident(incidentId, url.searchParams.get("range") ?? "1h", now);
    }
    if (url.pathname === "/api/sources/frigate/mqtt/discover") {
      if (req.method !== "POST") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      const body = (req.body ?? {}) as Body;
      const broker = typeof body.broker === "string" ? body.broker.trim() : "";
      if (!broker) {
        return ok({
          ok: false,
          broker: "",
          suggested_prefixes: [],
          topics: [],
          detected_profile: "",
          detected_availability: "",
          error: "MQTT broker is required.",
        } satisfies MqttDiscoverResult);
      }
      return ok({
        ok: true,
        broker,
        suggested_prefixes: ["frigate"],
        topics: [
          { topic: "frigate/profile/state", payload_preview: "disarmed", retained: true },
          { topic: "frigate/available", payload_preview: "online", retained: true },
          { topic: "frigate/front_gate/review_alerts/state", payload_preview: JSON.stringify({ state: "active" }), retained: false },
        ],
        detected_profile: "disarmed",
        detected_availability: "online",
        error: "",
      } satisfies MqttDiscoverResult);
    }
    if (url.pathname === "/api/sources/frigate/discover") {
      if (req.method !== "POST") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      const body = (req.body ?? {}) as Body;
      const baseUrl = typeof body.base_url === "string" ? body.base_url.trim() : "";
      if (!baseUrl) {
        return ok({
          ok: false,
          base_url: "",
          cameras: [],
          tracked_labels: [],
          zones: [],
          sub_labels: [],
          profiles: [],
          mqtt_topic_prefix: "",
          error: "Frigate URL is required.",
        } satisfies FrigateDiscoverResult);
      }
      return ok({
        ok: true,
        base_url: baseUrl,
        cameras: [...DEMO_FRIGATE_DISCOVERY.cameras],
        tracked_labels: [...DEMO_FRIGATE_DISCOVERY.tracked_labels],
        zones: [...DEMO_FRIGATE_DISCOVERY.zones],
        sub_labels: [...DEMO_FRIGATE_DISCOVERY.sub_labels],
        profiles: [...DEMO_FRIGATE_DISCOVERY.profiles],
        mqtt_topic_prefix: DEMO_FRIGATE_DISCOVERY.mqtt_topic_prefix,
        error: "",
      } satisfies FrigateDiscoverResult);
    }
    if (url.pathname === "/sources/frigate/cameras") {
      if (req.method !== "GET") return fail(404, "not_found", tStatic("demo.errRouteNotFound"));
      return ok({ cameras: [...DEMO_FRIGATE_CAMERAS] } satisfies FrigateCamerasResult);
    }
    if (url.pathname === "/api/auth/me") {
      return ok({
        actor: ACTOR,
        email: "operator@example.com",
        groups: ["triage-admins"],
        scopes: ["Admin"],
        role: "admin",
        auth_method: "demo",
        profile: this.profileFor(ACTOR, now),
      });
    }

    const parts = url.pathname.split("/");
    let params: string[] = [];
    const spec = operations.find((o) => {
      const pattern = o.http_path.split("/");
      if (o.http_method !== req.method || pattern.length !== parts.length) return false;
      params = parts.filter((_, i) => pattern[i]?.startsWith(":")).map(decodeURIComponent);
      return pattern.every((p, i) => p.startsWith(":") || p === parts[i]);
    });
    if (!spec) return fail(404, "not_found", tStatic("demo.errRouteNotFound"));

    const fingerprint = `${req.path} ${JSON.stringify(req.body)}`;
    if (spec.is_command) {
      if (!req.idempotencyKey) return fail(400, "idempotency_key_required", tStatic("demo.errIdempotencyRequired"));
      const known = this.replies.get(req.idempotencyKey);
      if (known) {
        return known.fingerprint === fingerprint ? known.answer : fail(409, "idempotency_conflict", tStatic("demo.errIdempotencyConflict"));
      }
    }
    const answer = this.run(spec.operation_id, params, (req.body ?? {}) as Body, url.searchParams, now);
    if (spec.is_command && req.idempotencyKey) {
      this.replies.set(req.idempotencyKey, { fingerprint, answer });
      const target = params.join(":") || String((answer.body as Body | null)?.id ?? "");
      this.log(spec.operation_id, ACTOR, target, answer.status < 400 ? "ok" : `error_${answer.status}`, now, req.idempotencyKey);
    }
    return answer;
  }

  private detail(id: string) {
    return {
      incident: this.incidents.get(id),
      escalation_run: this.runs.get(id) ?? null,
      delivery_attempts: this.attempts.filter((a) => a.incident_id === id),
    };
  }

  /** Demo media proxy: only the safe local Frigate snapshot/stream paths answer, with placeholder SVG. */
  raw(path: string): Response {
    const url = new URL(path, "http://demo.invalid");
    const now = Date.now();
    const event = /^\/sources\/frigate\/events\/([A-Za-z0-9._-]{1,128})\/snapshot\.jpg$/.exec(url.pathname);
    const camera = /^\/sources\/frigate\/cameras\/([A-Za-z0-9_-]{1,64})\/(snapshot\.jpg|stream)$/.exec(url.pathname);
    if ((event && (event[1] === "." || event[1]!.includes(".."))) || (!event && !camera)) {
      return new Response(JSON.stringify({ error: "not_found" }), {
        status: 404,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
    const body = event
      ? demoCameraImage("Event snapshot", `${event[1]} · ${new Date(now).toISOString()}`)
      : demoCameraImage(
          camera![1]!,
          `${camera![2] === "stream" ? "LIVE stream" : "Latest snapshot"} · ${new Date(now).toISOString()}`,
        );
    return new Response(body, {
      status: 200,
      headers: { "Content-Type": "image/svg+xml; charset=utf-8", "Cache-Control": "no-store" },
    });
  }

  private intelligenceStatus(now: number): IntelligenceStatus {
    const cfg = this.intelligenceConfig;
    const advisorEnabled = Boolean(cfg.advisor_profile_id && cfg.advisor_model);
    return {
      source: cfg.source,
      updated_at_ms: cfg.updated_at_ms,
      grouping: {
        enabled: cfg.enabled,
        warning_hold_ms: cfg.warning_hold_ms,
        high_hold_ms: cfg.high_hold_ms,
        window_ms: cfg.window_ms,
        persistence_ms: cfg.persistence_ms,
      },
      topology: { fresh: true, placements: 214, received_at_ms: now - 12_000 },
      advisor: {
        enabled: advisorEnabled,
        model: advisorEnabled ? cfg.advisor_model : "",
        profile_id: advisorEnabled ? cfg.advisor_profile_id : "",
        profile_name: advisorEnabled ? cfg.advisor_profile_name : "",
      },
    };
  }

  private run(op: string, params: string[], body: Body, query: URLSearchParams, now: number): Answer {
    const id = params[0] ?? (op === "incidents_ungroup" ? String(body.incident_id ?? "") : "");
    const upsert = <T extends { id: string }>(map: Map<string, T>) => {
      const record = { ...body, id: id || String(body.id ?? "") } as T;
      if (!record.id.trim()) return fail(400, "invalid_input", tStatic("demo.errIdRequired"));
      map.set(record.id, record);
      return ok(record);
    };
    const remove = (map: Map<string, unknown>) => ok({ deleted: map.delete(id), id });
    const byName = <T extends { name: string }>(map: Map<string, T>) =>
      ok([...map.values()].sort((a, b) => a.name.localeCompare(b.name)));

    if (op.startsWith("incidents_") && op !== "incidents_list" && op !== "incidents_clickhouse_context") {
      const inc = this.incidents.get(id);
      if (!inc) return fail(404, "not_found", tStatic("demo.errIncidentNotFound"));
      const note = String(body.note ?? "");
      switch (op) {
        case "incidents_get":
          return ok(this.detail(id));
        case "incidents_timeline":
          return ok(this.events.filter((e) => e.incident_id === id));
        case "incidents_ack":
          return this.act(inc, "ack", ACTOR, note, now);
        case "incidents_resolve":
          return this.act(inc, "resolve", ACTOR, note, now);
        case "incidents_mark_false_alarm":
          return this.act(inc, "false-alarm", ACTOR, note, now);
        case "incidents_escalate_now": {
          const run = this.runs.get(id);
          if (inc.status !== "New") return fail(409, "not_escalatable", tStatic("demo.errNotEscalatable"));
          if (!run) return fail(409, "no_escalation_run", tStatic("demo.errNoEscalationRun"));
          this.runs.set(id, { ...run, status: "Active", next_step_due_at_ms: now });
          this.runDue(now);
          return ok({
            incident: this.incidents.get(id) ?? inc,
            escalation_run: this.runs.get(id) ?? null,
            delivery_attempts: this.attempts.filter((a) => a.incident_id === id),
          });
        }
        case "incidents_ungroup": {
          const { rootId, isSilent } = groupInfo(inc);
          if (!rootId || isClosed(inc.status)) return fail(409, "not_grouped", tStatic("demo.errIncidentNotFound"));
          const attributes: Record<string, string> = { ...inc.attributes, "triage.group_split": "1" };
          delete attributes["triage.group_id"];
          delete attributes["triage.group_silent"];
          const next = { ...inc, attributes, updated_at_ms: now };
          this.incidents.set(id, next);
          const path = inc.escalation_path_id && this.paths.get(inc.escalation_path_id);
          if (isSilent && path && inc.status === "New") this.startRun(next, path, now);
          this.record(id, "incident_ungrouped", ACTOR, `Separated from its group by ${ACTOR}`, now);
          this.settleGroup(rootId, now);
          this.emit("incident.updated", next);
          return ok(next);
        }
        case "incidents_add_note": {
          if (!note.trim()) return fail(400, "empty_note", tStatic("demo.errEmptyNote"));
          const event = this.record(id, "operator_note", ACTOR, note.trim(), now);
          this.emit("incident.note", event);
          return ok(event, 201);
        }
      }
    }

    switch (op) {
      case "incidents_list": {
        const status = query.get("status");
        const root = query.get("group_id");
        if (root) return ok([...this.incidents.values()].filter((i) => groupInfo(i).rootId === root));
        return ok(
          [...this.incidents.values()]
            .filter((i) => !groupInfo(i).isSilent || query.get("include_grouped") === "true")
            .filter((i) => (!status || snake(i.status) === status) && (query.get("include_test") !== "false" || !i.is_test))
            .filter((i) => query.get("mine") !== "true" || this.takesPart(i))
            .sort((a, b) => b.updated_at_ms - a.updated_at_ms)
            .slice(0, 100),
        );
      }
      case "intelligence_status":
        return ok(this.intelligenceStatus(now));
      case "intelligence_config_update": {
        const enabled = body.enabled;
        const warningHold = body.warning_hold_ms;
        const highHold = body.high_hold_ms;
        const windowMs = body.window_ms;
        const persistenceMs = body.persistence_ms;
        const profileId =
          body.advisor_profile_id === undefined
            ? ""
            : typeof body.advisor_profile_id === "string"
              ? body.advisor_profile_id.trim()
              : null;
        const advisorModel =
          body.advisor_model === undefined
            ? ""
            : typeof body.advisor_model === "string"
              ? body.advisor_model.trim()
              : null;
        if (typeof enabled !== "boolean") {
          return fail(400, "invalid_input", "enabled must be a boolean.");
        }
        const inRange = (val: unknown, min: number, max: number): val is number =>
          typeof val === "number" && Number.isInteger(val) && val >= min && val <= max;
        if (!inRange(warningHold, 0, 120_000)) {
          return fail(400, "invalid_input", "warning_hold_ms must be an integer between 0 and 120000.");
        }
        if (!inRange(highHold, 0, 60_000)) {
          return fail(400, "invalid_input", "high_hold_ms must be an integer between 0 and 60000.");
        }
        if (!inRange(windowMs, 300_000, 7_200_000)) {
          return fail(400, "invalid_input", "window_ms must be an integer between 300000 and 7200000.");
        }
        if (!inRange(persistenceMs, 30_000, 600_000)) {
          return fail(400, "invalid_input", "persistence_ms must be an integer between 30000 and 600000.");
        }
        if (profileId === null || advisorModel === null) {
          return fail(400, "invalid_input", "advisor_profile_id and advisor_model must be strings.");
        }
        if (Boolean(profileId) !== Boolean(advisorModel)) {
          return fail(400, "invalid_input", "advisor_profile_id and advisor_model must both be set or both be empty.");
        }
        if (advisorModel && (advisorModel.includes("#") || !isModelRef(advisorModel))) {
          return fail(400, "invalid_input", "advisor_model must be provider/model without a # variant.");
        }
        this.intelligenceConfig = {
          source: "stored",
          updated_at_ms: now,
          enabled,
          warning_hold_ms: warningHold,
          high_hold_ms: highHold,
          window_ms: windowMs,
          persistence_ms: persistenceMs,
          advisor_profile_id: profileId,
          advisor_model: advisorModel,
          advisor_profile_name: profileId === "demo" ? "Main" : profileId,
        };
        return ok(this.intelligenceStatus(now));
      }
      case "intelligence_config_reset": {
        this.intelligenceConfig = {
          source: "env",
          updated_at_ms: null,
          enabled: true,
          warning_hold_ms: 30_000,
          high_hold_ms: 10_000,
          window_ms: 30 * 60_000,
          persistence_ms: 120_000,
          advisor_profile_id: "demo",
          advisor_model: "typesafe/jev-1.16.0",
          advisor_profile_name: "Main",
        };
        return ok(this.intelligenceStatus(now));
      }
      case "intelligence_replay": {
        const scenario = String(body.scenario ?? "history");
        const until = Number(body.until_ms ?? now);
        const from = Number(body.from_ms ?? until - 24 * HOUR_MS);
        if (!isReplayScenario(scenario) || !(from < until) || until - from > MAX_RANGE_MS ||
            (body.include_delivery_counts !== undefined && typeof body.include_delivery_counts !== "boolean") ||
            (body.include_delivery_counts && scenario !== "history")) {
          return fail(400, "invalid_input", tStatic("demo.errReplayInvalid"));
        }
        if (body.topology !== undefined || body.single_cluster !== undefined || body.correlate_pending)
          return fail(400, "not_in_demo", tStatic("replay.topologyDemo"));
        const overrides = (Array.isArray(body.overrides) ? body.overrides : []) as ReplayOverride[];
        const report = scenario === "history" ? historyReplay([...this.incidents.values()], from, until, overrides) : syntheticReplay(scenario, overrides);
        if (body.include_delivery_counts) {
          report.delivery_counts = report.alerts.map(({ id, started_at_ms }) => {
            const rows = this.attempts.filter((a) => a.incident_id === id && !a.is_cancel &&
              (a.status === "Sent" || a.status === "Failed") && a.created_at_ms >= started_at_ms && a.created_at_ms <= until);
            return { alert_id: id, attempts: rows.length, first_at_ms: rows.length ? Math.min(...rows.map((a) => a.created_at_ms)) : null };
          });
        }
        return report.overrides?.length === overrides.length ? ok(report) : fail(400, "invalid_input", tStatic("demo.errReplayOverride"));
      }
      case "profile_get":
        return ok(this.profileFor(ACTOR, now));
      case "profiles_list":
        return ok([...this.profiles.values()].sort((a, b) => a.display_name.localeCompare(b.display_name) || a.actor.localeCompare(b.actor)));
      case "profile_update": {
        const current = this.profileFor(ACTOR, now);
        let display_name = current.display_name;
        if (typeof body.display_name === "string") {
          const trimmed = body.display_name.trim();
          if ([...trimmed].length > 80) return fail(400, "invalid_input", tStatic("settings.profileNameTooLong"));
          display_name = trimmed;
        }
        let avatar_data_url = current.avatar_data_url;
        if (body.clear_avatar === true) avatar_data_url = "";
        if (typeof body.avatar_data_url === "string") {
          if (body.avatar_data_url !== "" && !isSafeAvatarUrl(body.avatar_data_url)) {
            return fail(400, "invalid_input", tStatic("demo.errProfileAvatarInvalid"));
          }
          avatar_data_url = body.avatar_data_url;
        }
        const updated: UserProfile = { ...current, display_name, avatar_data_url, updated_at_ms: now };
        this.profiles.set(ACTOR, updated);
        return ok(updated);
      }
      case "alertmanager_create_silence": {
        this.record(String(body.incident_id), "alertmanager_silence_created", ACTOR, `Created Alertmanager silence for ${String(body.duration_sec)}s`, now);
        return ok({ silence_id: this.id("sil", now), alertmanager_url: "http://alertmanager.example.com:9093", dispatched: true });
      }
      case "alertmanager_troubleshoot":
        return ok({ incident_id: body.incident_id, provider_url: `https://runbooks.example.com?incident_id=${String(body.incident_id)}`, prompt: "" });
      case "contacts_list":
        return byName(this.contacts);
      case "contacts_create":
      case "contacts_update":
        return upsert<Contact>(this.contacts);
      case "contacts_delete":
        return remove(this.contacts);
      case "contact_groups_list":
        return byName(this.groups);
      case "contact_groups_create":
        return upsert<ContactGroup>(this.groups);
      case "message_templates_list":
        return byName(this.templates);
      case "message_templates_create":
      case "message_templates_update":
        return upsert<MessageTemplate>(this.templates);
      case "message_templates_delete":
        return remove(this.templates);
      case "escalation_paths_list":
        return byName(this.paths);
      case "escalation_paths_create":
      case "escalation_paths_update":
        return upsert<EscalationPath>(this.paths);
      case "escalation_paths_delete":
        return remove(this.paths);
      case "routing_rules_list":
        return ok([...this.rules.values()].sort((a, b) => a.priority - b.priority));
      case "routing_rules_create":
      case "routing_rules_update":
        return upsert<RoutingRule>(this.rules);
      case "routing_rules_delete":
        return remove(this.rules);
      case "devices_list":
        return ok([...this.devices.values()]);
      case "devices_unregister":
        return remove(this.devices);
      case "devices_test_push":
        return this.devices.has(id) ? ok({ status: "SkippedDryRun", dry_run: true, body: `[TEST] ${String(body.message)}` }) : fail(404, "not_found", tStatic("demo.errDeviceNotFound"));
      case "sources_list":
        return ok(this.sources);
      case "sources_status":
        return ok(
          this.sources.map((s) => ({
            source_type: s.source_type,
            source_id: s.source_id,
            healthy: s.enabled,
            status_message: s.enabled ? "enabled" : "disabled",
          })),
        );
      case "sources_config_get":
        return ok(this.sources.find((s) => s.source_type === id && s.source_id === params[1]));
      case "sources_config_update": {
        const record = { source_type: id, source_id: params[1] ?? "default", enabled: true, config_json: "{}", ...body, updated_at_ms: now } as SourceConfig;
        const same = (s: SourceConfig) => s.source_type === record.source_type && s.source_id === record.source_id;
        if (record.source_type === "clickhouse") {
          const previous = this.sources.find(same);
          record.config_json = this.redactClickHouseSourceConfig(
            typeof record.config_json === "string" ? record.config_json : "{}",
            previous?.config_json,
          );
        }
        this.sources = this.sources.some(same) ? this.sources.map((s) => (same(s) ? record : s)) : [...this.sources, record];
        return ok(record);
      }
      case "sources_config_delete": {
        const before = this.sources.length;
        const source_id = params[1] ?? "default";
        this.sources = this.sources.filter((s) => !(s.source_type === id && s.source_id === source_id));
        for (const [key, monitor] of [...this.sourceMonitors.entries()]) {
          if (monitor.source_type === id && monitor.source_id === source_id) this.sourceMonitors.delete(key);
        }
        return ok({ deleted: this.sources.length < before, source_type: id, source_id });
      }
      case "sources_clickhouse_test":
        return this.clickHouseTest(body);
      case "source_monitors_list": {
        const sourceType = String(body.source_type ?? query.get("source_type") ?? "");
        const sourceId = String(body.source_id ?? query.get("source_id") ?? "");
        return this.listSourceMonitors(sourceType, sourceId);
      }
      case "source_monitors_get": {
        const sourceType = String(body.source_type ?? "");
        const sourceId = String(body.source_id ?? "");
        const monitorId = String(body.id ?? body.monitor_id ?? id);
        const item = this.sourceMonitors.get(monitorKey(sourceType, sourceId, monitorId));
        return item ? ok(item) : fail(404, "not_found", "Source monitor not found.");
      }
      case "source_monitors_create": {
        const sourceType = String(body.source_type ?? "clickhouse");
        const sourceId = String(body.source_id ?? seed.DEMO_CLICKHOUSE_SOURCE_ID);
        return this.saveSourceMonitor(sourceType, sourceId, "", body, undefined, now);
      }
      case "source_monitors_update": {
        const sourceType = String(body.source_type ?? "clickhouse");
        const sourceId = String(body.source_id ?? seed.DEMO_CLICKHOUSE_SOURCE_ID);
        const monitorId = String(body.id ?? id);
        const existing = this.sourceMonitors.get(monitorKey(sourceType, sourceId, monitorId));
        if (!existing) return fail(404, "not_found", "Source monitor not found.");
        return this.saveSourceMonitor(sourceType, sourceId, monitorId, body, existing, now);
      }
      case "source_monitors_delete": {
        const sourceType = String(body.source_type ?? "clickhouse");
        const sourceId = String(body.source_id ?? seed.DEMO_CLICKHOUSE_SOURCE_ID);
        const monitorId = String(body.id ?? id);
        return ok({ deleted: this.sourceMonitors.delete(monitorKey(sourceType, sourceId, monitorId)), id: monitorId });
      }
      case "source_monitors_preview": {
        const sourceType = String(body.source_type ?? "clickhouse");
        const sourceId = String(body.source_id ?? seed.DEMO_CLICKHOUSE_SOURCE_ID);
        return this.previewSourceMonitor(sourceType, sourceId, body);
      }
      case "incidents_clickhouse_context": {
        const incidentId = String(body.incident_id ?? id);
        const refresh = body.refresh === true || body.refresh === "1" || body.refresh === "true";
        return this.clickHouseIncidentContext(incidentId, refresh, now);
      }
      case "destinations_list":
        return ok(
          [...this.destinations.values()]
            .map((destination) => this.destinationView(destination))
            .sort((a, b) => a.name.localeCompare(b.name)),
        );
      case "destinations_create": {
        const destinationId = String(body.id ?? "").trim();
        const name = String(body.name ?? "").trim();
        if (!destinationId || !name) return fail(400, "invalid_input", tStatic("demo.errDestinationInvalid"));
        if (this.destinations.has(destinationId)) return fail(409, "already_exists", tStatic("demo.errDestinationExists"));
        const view = this.resolveSmsView((body.sms ?? {}) as Partial<SmsDestinationConfigInput>);
        if (!view) return fail(400, "invalid_input", tStatic("demo.errDestinationInvalid"));
        const destination: Destination = {
          id: destinationId,
          kind: "hardware_sms",
          name,
          enabled: body.enabled !== false,
          sms: view,
          updated_at_ms: now,
        };
        this.destinations.set(destinationId, destination);
        return ok(this.destinationView(destination), 201);
      }
      case "destinations_update": {
        const existing = this.destinations.get(id);
        if (!existing) return fail(404, "not_found", tStatic("demo.errDestinationNotFound"));
        const name = typeof body.name === "string" ? body.name.trim() : existing.name;
        if (!name) return fail(400, "invalid_input", tStatic("demo.errDestinationInvalid"));
        const smsInput = (body.sms ?? {}) as Partial<SmsDestinationConfigInput>;
        if (existing.sms.has_auth_secret) {
          const providesSecret = typeof smsInput.auth_secret === "string" && smsInput.auth_secret.trim().length > 0;
          if (this.credentialContextChanged(smsInput, existing) && smsInput.clear_auth_secret !== true && !providesSecret) {
            return fail(400, "invalid_input", tStatic("demo.errSecretContextChanged"));
          }
        }
        const view = this.resolveSmsView(smsInput, existing);
        if (!view) return fail(400, "invalid_input", tStatic("demo.errDestinationInvalid"));
        const updated: Destination = {
          ...existing,
          name,
          enabled: typeof body.enabled === "boolean" ? body.enabled : existing.enabled,
          sms: view,
          updated_at_ms: now,
        };
        this.destinations.set(id, updated);
        return ok(this.destinationView(updated));
      }
      case "destinations_delete": {
        if (pathsReferencingDestination(id, [...this.paths.values()]).length > 0) {
          return fail(409, "conflict", tStatic("demo.errDestinationInUse"));
        }
        return ok({ deleted: this.destinations.delete(id), id });
      }
      case "destinations_test": {
        const destination = this.destinations.get(String(body.destination_id ?? id) || id);
        if (!destination) return fail(404, "not_found", tStatic("demo.errDestinationNotFound"));
        if (!destination.enabled) return fail(400, "invalid_input", tStatic("demo.errDestinationDisabled"));
        const phone = String(body.destination_phone ?? "").trim();
        const message = String(body.message ?? "").trim();
        if (!phone) return fail(400, "invalid_input", tStatic("demo.errEmptyPhone"));
        const redirect = destination.sms.test_redirect_phone.trim() || REDIRECT_PHONE;
        const prefix = destination.sms.test_prefix || "[TEST] ";
        const plan: SmsDispatchPlan = {
          destination_phone: redirect,
          original_phone: phone,
          message: `${prefix}${message}`,
          redirected: redirect !== phone,
        };
        let status: DeliveryStatus;
        let error = "";
        if (destination.sms.mode === "mock") {
          status = "SkippedDryRun";
        } else if (destination.sms.mode === "at_serial") {
          status = "SkippedDryRun";
          error = tStatic("demo.errAtSerialUnavailable");
        } else {
          status = "Sent";
        }
        return ok({ destination_id: destination.id, mode: destination.sms.mode, plan, status, error });
      }
      case "hardware_sms_status":
        return ok({ mode: "mock", gateway_url_configured: false, test_redirect_phone_configured: true, healthy: true });
      case "hardware_sms_send_test":
        return ok({ destination_phone: REDIRECT_PHONE, original_phone: String(body.destination_phone), message: `[TEST] ${String(body.message)}`, redirected: true });
      case "test_incidents_start": {
        const inc = this.ingest(
          { ...(body as unknown as Signal), source_id: "simulator", kind: "Trigger", is_test: true },
          now,
          body.dry_run !== false,
          Number(body.time_scale ?? 10),
        );
        this.runDue(now);
        return ok(inc, 201);
      }
      case "test_incidents_inject_signal": {
        const inc = this.incidents.get(id);
        if (!inc) return fail(404, "not_found", tStatic("demo.errTestIncidentNotFound"));
        if (!inc.is_test) return fail(400, "not_a_test_incident", tStatic("demo.errNotATestIncident"));
        return ok(
          this.ingest({ ...(body as unknown as Signal), source_type: inc.source_type, correlation_key: inc.correlation_key, is_test: true }, now, inc.dry_run, inc.time_scale),
        );
      }
      case "test_incidents_tick": {
        const at = now + Number(body.advance_ms ?? 0);
        const before = this.dispatches.length;
        const steps = this.runDue(at, true);
        return ok({ now_ms: at, steps_executed: steps, dispatches: this.dispatches.slice(before) });
      }
      default:
        return fail(501, "not_in_demo", tStatic("demo.errNotInDemo"));
    }
  }
}

let server: DemoServer | null = null;

export class DemoTransport implements Transport {
  readonly mode = "demo" as const;

  async send(req: ApiRequest) {
    server ??= new DemoServer();
    await new Promise((resolve) => setTimeout(resolve, 80));
    const answer = server.handle(structuredClone(req));
    if (!answer) throw new ApiError(500, "demo_error", tStatic("http.demoError"));
    return structuredClone(answer);
  }

  async fetchRaw(path: string, init?: { accept?: string; signal?: AbortSignal }): Promise<Response> {
    server ??= new DemoServer();
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const response = server.raw(path);
    await new Promise((resolve) => setTimeout(resolve, 30));
    if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    return response;
  }

  subscribe(handlers: StreamHandlers) {
    server ??= new DemoServer();
    return server.subscribe(handlers);
  }
}

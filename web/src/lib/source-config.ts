/** Structured, schema-aware parsing and serialization for `SourceConfig.config_json`. */
import type { Severity } from "./types";
import { SEVERITIES } from "./domain";

export type SourceKind = "alertmanager" | "frigate" | "clickhouse" | "custom";

export const SOURCE_KINDS: readonly SourceKind[] = ["alertmanager", "frigate", "clickhouse", "custom"];

export function sourceKindOf(sourceType: string): SourceKind {
  if (sourceType === "alertmanager") return "alertmanager";
  if (sourceType === "frigate") return "frigate";
  if (sourceType === "clickhouse") return "clickhouse";
  return "custom";
}

export interface AlertmanagerDraft {
  kind: "alertmanager";
  alertmanager_url: string;
  prometheus_url: string;
  troubleshoot_url: string;
  /** Preserved from existing configs; the webhook endpoint is documented read-only in the UI. */
  webhook_path: string;
  extra: Record<string, unknown>;
}

export interface FrigateDraft {
  kind: "frigate";
  base_url: string;
  go2rtc_url: string;
  mqtt_broker: string;
  mqtt_topic_prefix: string;
  correlation_scope: string;
  min_score: number;
  tracked_labels: string[];
  required_zones: string[];
  known_sub_labels: string[];
  disarmed_profiles: string[];
  require_alarm_armed: boolean;
  require_position_change: boolean;
  suppress_after_grace: boolean;
  alarm_cache_max_stale_ms: number;
  title_template: string;
  summary_template: string;
  extra: Record<string, unknown>;
}

export interface ClickHouseDraft {
  kind: "clickhouse";
  base_url: string;
  database: string;
  username: string;
  /** Entered in the form only; the server never returns a saved password. */
  password: string;
  has_password: boolean;
  clear_password: boolean;
  timeout_sec: number;
  max_result_rows: number;
  extra: Record<string, unknown>;
}

export interface AttributeRow {
  key: string;
  value: string;
}

export interface CustomSourceDraft {
  kind: "custom";
  display_name: string;
  default_severity: Severity | "";
  correlation_key_field: string;
  attributes: AttributeRow[];
  extra: Record<string, unknown>;
}

export type SourceConfigDraft = AlertmanagerDraft | FrigateDraft | ClickHouseDraft | CustomSourceDraft;

export const CLICKHOUSE_DEFAULTS = {
  database: "default",
  username: "",
  timeout_sec: 10,
  max_result_rows: 100,
} as const;

export const FRIGATE_DEFAULTS = {
  mqtt_broker: "",
  mqtt_topic_prefix: "frigate",
  correlation_scope: "perimeter",
  min_score: 0.65,
  tracked_labels: ["person"],
  required_zones: [],
  known_sub_labels: [],
  disarmed_profiles: ["disarmed"],
  require_alarm_armed: true,
  require_position_change: true,
  suppress_after_grace: false,
  alarm_cache_max_stale_ms: 300_000,
  title_template: "",
  summary_template: "",
} as const;

const ALERTMANAGER_KEYS = new Set(["alertmanager_url", "prometheus_url", "troubleshoot_url", "webhook_path", "base_url"]);
const FRIGATE_KEYS = new Set([
  "base_url",
  "go2rtc_url",
  "mqtt_broker",
  "mqtt_topic_prefix",
  "correlation_scope",
  "min_score",
  "tracked_labels",
  "required_zones",
  "known_sub_labels",
  "disarmed_profiles",
  "require_alarm_armed",
  "require_position_change",
  "suppress_after_grace",
  "alarm_cache_max_stale_ms",
  "title_template",
  "summary_template",
]);
const CUSTOM_KEYS = new Set(["display_name", "default_severity", "correlation_key_field", "attributes"]);
const CLICKHOUSE_KEYS = new Set([
  "base_url",
  "database",
  "username",
  "password",
  "has_password",
  "clear_password",
  "timeout_sec",
  "max_result_rows",
]);

function parseObject(json: string): Record<string, unknown> {
  try {
    const value = JSON.parse(json) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const str = (value: unknown, fallback = ""): string => (typeof value === "string" ? value : fallback);
const bool = (value: unknown, fallback: boolean): boolean => (typeof value === "boolean" ? value : fallback);

function num(value: unknown, fallback: number): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : fallback;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function extrasOf(object: Record<string, unknown>, known: Set<string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(object).filter(([key]) => !known.has(key)));
}

export function emptyAlertmanagerDraft(): AlertmanagerDraft {
  return { kind: "alertmanager", alertmanager_url: "", prometheus_url: "", troubleshoot_url: "", webhook_path: "", extra: {} };
}

export function emptyFrigateDraft(): FrigateDraft {
  return {
    kind: "frigate",
    base_url: "",
    go2rtc_url: "",
    mqtt_broker: FRIGATE_DEFAULTS.mqtt_broker,
    mqtt_topic_prefix: FRIGATE_DEFAULTS.mqtt_topic_prefix,
    correlation_scope: FRIGATE_DEFAULTS.correlation_scope,
    min_score: FRIGATE_DEFAULTS.min_score,
    tracked_labels: [...FRIGATE_DEFAULTS.tracked_labels],
    required_zones: [...FRIGATE_DEFAULTS.required_zones],
    known_sub_labels: [...FRIGATE_DEFAULTS.known_sub_labels],
    disarmed_profiles: [...FRIGATE_DEFAULTS.disarmed_profiles],
    require_alarm_armed: FRIGATE_DEFAULTS.require_alarm_armed,
    require_position_change: FRIGATE_DEFAULTS.require_position_change,
    suppress_after_grace: FRIGATE_DEFAULTS.suppress_after_grace,
    alarm_cache_max_stale_ms: FRIGATE_DEFAULTS.alarm_cache_max_stale_ms,
    title_template: FRIGATE_DEFAULTS.title_template,
    summary_template: FRIGATE_DEFAULTS.summary_template,
    extra: {},
  };
}

export function emptyClickHouseDraft(): ClickHouseDraft {
  return {
    kind: "clickhouse",
    base_url: "",
    database: CLICKHOUSE_DEFAULTS.database,
    username: CLICKHOUSE_DEFAULTS.username,
    password: "",
    has_password: false,
    clear_password: false,
    timeout_sec: CLICKHOUSE_DEFAULTS.timeout_sec,
    max_result_rows: CLICKHOUSE_DEFAULTS.max_result_rows,
    extra: {},
  };
}

export function emptyCustomDraft(): CustomSourceDraft {
  return {
    kind: "custom",
    display_name: "",
    default_severity: "",
    correlation_key_field: "",
    attributes: [{ key: "", value: "" }],
    extra: {},
  };
}

export function emptyDraftFor(kind: SourceKind): SourceConfigDraft {
  if (kind === "alertmanager") return emptyAlertmanagerDraft();
  if (kind === "frigate") return emptyFrigateDraft();
  if (kind === "clickhouse") return emptyClickHouseDraft();
  return emptyCustomDraft();
}

export function parseSourceConfig(sourceType: string, configJson: string): SourceConfigDraft {
  const object = parseObject(configJson);
  switch (sourceKindOf(sourceType)) {
    case "alertmanager":
      return {
        kind: "alertmanager",
        alertmanager_url: str(object.alertmanager_url) || str(object.base_url),
        prometheus_url: str(object.prometheus_url),
        troubleshoot_url: str(object.troubleshoot_url),
        webhook_path: str(object.webhook_path),
        extra: extrasOf(object, ALERTMANAGER_KEYS),
      };
    case "frigate": {
      const minScore = num(object.min_score, FRIGATE_DEFAULTS.min_score);
      return {
        kind: "frigate",
        base_url: str(object.base_url),
        go2rtc_url: str(object.go2rtc_url),
        mqtt_broker: str(object.mqtt_broker),
        mqtt_topic_prefix: str(object.mqtt_topic_prefix, FRIGATE_DEFAULTS.mqtt_topic_prefix),
        correlation_scope: str(object.correlation_scope, FRIGATE_DEFAULTS.correlation_scope),
        min_score: Math.min(1, Math.max(0, minScore)),
        tracked_labels: Array.isArray(object.tracked_labels) ? stringList(object.tracked_labels) : [...FRIGATE_DEFAULTS.tracked_labels],
        required_zones: stringList(object.required_zones),
        known_sub_labels: stringList(object.known_sub_labels),
        disarmed_profiles: Array.isArray(object.disarmed_profiles)
          ? stringList(object.disarmed_profiles)
          : [...FRIGATE_DEFAULTS.disarmed_profiles],
        require_alarm_armed: bool(object.require_alarm_armed, FRIGATE_DEFAULTS.require_alarm_armed),
        require_position_change: bool(object.require_position_change, FRIGATE_DEFAULTS.require_position_change),
        suppress_after_grace: bool(object.suppress_after_grace, FRIGATE_DEFAULTS.suppress_after_grace),
        alarm_cache_max_stale_ms: Math.max(0, Math.round(num(object.alarm_cache_max_stale_ms, FRIGATE_DEFAULTS.alarm_cache_max_stale_ms))),
        title_template: str(object.title_template),
        summary_template: str(object.summary_template),
        extra: extrasOf(object, FRIGATE_KEYS),
      };
    }
    case "clickhouse": {
      const rawPassword = typeof object.password === "string" && object.password.length > 0;
      return {
        kind: "clickhouse",
        base_url: str(object.base_url),
        database: str(object.database, CLICKHOUSE_DEFAULTS.database),
        username: str(object.username, CLICKHOUSE_DEFAULTS.username),
        password: "",
        has_password: bool(object.has_password, rawPassword),
        clear_password: false,
        timeout_sec: Math.max(1, Math.round(num(object.timeout_sec, CLICKHOUSE_DEFAULTS.timeout_sec))),
        max_result_rows: Math.max(1, Math.round(num(object.max_result_rows, CLICKHOUSE_DEFAULTS.max_result_rows))),
        extra: extrasOf(object, CLICKHOUSE_KEYS),
      };
    }
    case "custom": {
      const severity = typeof object.default_severity === "string" && (SEVERITIES as string[]).includes(object.default_severity)
        ? (object.default_severity as Severity)
        : "";
      const rawAttributes = object.attributes && typeof object.attributes === "object" && !Array.isArray(object.attributes)
        ? (object.attributes as Record<string, unknown>)
        : {};
      const rows = Object.entries(rawAttributes)
        .filter(([, value]) => typeof value === "string")
        .map(([key, value]) => ({ key, value: value as string }));
      return {
        kind: "custom",
        display_name: str(object.display_name),
        default_severity: severity,
        correlation_key_field: str(object.correlation_key_field),
        attributes: rows.length ? rows : [{ key: "", value: "" }],
        extra: extrasOf(object, CUSTOM_KEYS),
      };
    }
  }
}

export function clampScore(score: number): number {
  if (!Number.isFinite(score)) return FRIGATE_DEFAULTS.min_score;
  return Math.min(1, Math.max(0, Math.round(score * 100) / 100));
}

export function cleanTags(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const tag = raw.trim();
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
  }
  return out;
}

/** Serializes a structured draft back to the canonical `config_json` object. */
export function serializeSourceConfig(draft: SourceConfigDraft): string {
  if (draft.kind === "alertmanager") {
    const out: Record<string, unknown> = { ...draft.extra, alertmanager_url: draft.alertmanager_url.trim() };
    if (draft.prometheus_url.trim()) out.prometheus_url = draft.prometheus_url.trim();
    if (draft.troubleshoot_url.trim()) out.troubleshoot_url = draft.troubleshoot_url.trim();
    if (draft.webhook_path.trim()) out.webhook_path = draft.webhook_path.trim();
    return JSON.stringify(out);
  }
  if (draft.kind === "frigate") {
    const out: Record<string, unknown> = {
      ...draft.extra,
      base_url: draft.base_url.trim(),
      go2rtc_url: draft.go2rtc_url.trim(),
      mqtt_broker: draft.mqtt_broker.trim(),
      mqtt_topic_prefix: draft.mqtt_topic_prefix.trim(),
      correlation_scope: draft.correlation_scope.trim(),
      min_score: clampScore(draft.min_score),
      tracked_labels: cleanTags(draft.tracked_labels),
      required_zones: cleanTags(draft.required_zones),
      known_sub_labels: cleanTags(draft.known_sub_labels),
      disarmed_profiles: cleanTags(draft.disarmed_profiles),
      require_alarm_armed: draft.require_alarm_armed,
      require_position_change: draft.require_position_change,
      suppress_after_grace: draft.suppress_after_grace,
      alarm_cache_max_stale_ms: Math.max(0, Math.round(draft.alarm_cache_max_stale_ms)),
    };
    if (draft.title_template.trim()) out.title_template = draft.title_template.trim();
    if (draft.summary_template.trim()) out.summary_template = draft.summary_template.trim();
    return JSON.stringify(out);
  }
  if (draft.kind === "clickhouse") {
    const out: Record<string, unknown> = {
      ...draft.extra,
      base_url: draft.base_url.trim(),
      database: draft.database.trim(),
      username: draft.username.trim(),
      timeout_sec: Math.max(1, Math.round(Number.isFinite(draft.timeout_sec) ? draft.timeout_sec : CLICKHOUSE_DEFAULTS.timeout_sec)),
      max_result_rows: Math.max(
        1,
        Math.round(Number.isFinite(draft.max_result_rows) ? draft.max_result_rows : CLICKHOUSE_DEFAULTS.max_result_rows),
      ),
    };
    if (draft.clear_password) out.clear_password = true;
    else if (draft.password) out.password = draft.password;
    return JSON.stringify(out);
  }
  const out: Record<string, unknown> = { ...draft.extra };
  if (draft.display_name.trim()) out.display_name = draft.display_name.trim();
  if (draft.default_severity) out.default_severity = draft.default_severity;
  if (draft.correlation_key_field.trim()) out.correlation_key_field = draft.correlation_key_field.trim();
  const attributes: Record<string, string> = {};
  for (const row of draft.attributes) {
    const key = row.key.trim();
    if (!key) continue;
    attributes[key] = row.value.trim();
  }
  if (Object.keys(attributes).length) out.attributes = attributes;
  return JSON.stringify(out);
}

export type SourceConfigIssueCode =
  | "required"
  | "invalid_url"
  | "http_required"
  | "credentials_not_allowed"
  | "invalid_mqtt_broker"
  | "invalid_mqtt_prefix"
  | "out_of_range"
  | "empty_key"
  | "duplicate_key";

export interface SourceConfigIssues {
  alertmanager_url?: SourceConfigIssueCode;
  prometheus_url?: SourceConfigIssueCode;
  troubleshoot_url?: SourceConfigIssueCode;
  base_url?: SourceConfigIssueCode;
  database?: SourceConfigIssueCode;
  username?: SourceConfigIssueCode;
  timeout_sec?: SourceConfigIssueCode;
  max_result_rows?: SourceConfigIssueCode;
  go2rtc_url?: SourceConfigIssueCode;
  mqtt_broker?: SourceConfigIssueCode;
  mqtt_topic_prefix?: SourceConfigIssueCode;
  correlation_scope?: SourceConfigIssueCode;
  min_score?: SourceConfigIssueCode;
  alarm_cache_max_stale_ms?: SourceConfigIssueCode;
  attributes?: SourceConfigIssueCode;
}

function parseHttpUrl(value: string): URL | null {
  const trimmed = value.trim();
  if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const url = new URL(trimmed);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

export function isHttpUrlValue(value: string): boolean {
  return parseHttpUrl(value) !== null;
}

/** Frigate API discovery accepts only a bare http(s) base URL without credentials, query or hash. */
export function isFrigateBaseUrlValue(value: string): boolean {
  const url = parseHttpUrl(value);
  return url !== null && !url.username && !url.password && !url.search && !url.hash;
}

/** ClickHouse HTTP endpoints accept http:// or https:// without credentials, query or hash. */
function clickHouseUrlIssue(value: string): SourceConfigIssueCode | undefined {
  if (!value.trim()) return "required";
  if (/[\s\x00-\x1f\x7f]/.test(value)) return "invalid_url";
  if (value.includes("?") || value.includes("#")) return "invalid_url";
  if (value.includes("@")) return "credentials_not_allowed";
  if (!/^https?:\/\//.test(value)) return "invalid_url";
  const url = parseHttpUrl(value);
  if (!url) return "invalid_url";
  if (url.username || url.password) return "credentials_not_allowed";
  if (url.search || url.hash) return "invalid_url";
  return undefined;
}

export function isClickHouseBaseUrlValue(value: string): boolean {
  return clickHouseUrlIssue(value) === undefined;
}

/** Prometheus connection probes accept only a bare http base URL without credentials, query or hash. */
export function isPrometheusBaseUrlValue(value: string): boolean {
  const url = parseHttpUrl(value);
  return url !== null && url.protocol === "http:" && !url.username && !url.password && !url.search && !url.hash;
}

function prometheusUrlIssue(value: string): SourceConfigIssueCode | undefined {
  const issue = urlIssue(value, { requireHttp: true });
  if (issue) return issue;
  const url = parseHttpUrl(value);
  if (url && (url.search || url.hash)) return "invalid_url";
  return undefined;
}

function urlIssue(value: string, options?: { requireHttp?: boolean }): SourceConfigIssueCode | undefined {
  const url = parseHttpUrl(value);
  if (!url) return "invalid_url";
  if (url.username || url.password) return "credentials_not_allowed";
  if (options?.requireHttp && url.protocol !== "http:") return "http_required";
  return undefined;
}

function isValidPort(port: string): boolean {
  if (!/^\d+$/.test(port)) return false;
  const parsed = Number(port);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535;
}

/** Validates the optional Frigate MQTT broker address, mirroring the server's parser. */
export function mqttBrokerIssue(value: string): SourceConfigIssueCode | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("@")) return "credentials_not_allowed";
  if (trimmed.length > 256) return "invalid_mqtt_broker";
  if (/[\s\x00-\x1f\x7f?#]/.test(trimmed)) return "invalid_mqtt_broker";
  let rest = trimmed;
  const lower = trimmed.toLowerCase();
  if (lower.startsWith("mqtt://")) rest = trimmed.slice(7);
  else if (lower.startsWith("tcp://")) rest = trimmed.slice(6);
  else if (trimmed.includes("://")) return "invalid_mqtt_broker";
  if (!rest || rest.includes("/")) return "invalid_mqtt_broker";
  if (rest.startsWith("[")) {
    const close = rest.indexOf("]");
    if (close <= 1) return "invalid_mqtt_broker";
    const after = rest.slice(close + 1);
    if (!after) return undefined;
    if (!after.startsWith(":")) return "invalid_mqtt_broker";
    return isValidPort(after.slice(1)) ? undefined : "invalid_mqtt_broker";
  }
  const colon = rest.indexOf(":");
  if (colon === -1) return undefined;
  const host = rest.slice(0, colon);
  const port = rest.slice(colon + 1);
  if (!host || port.includes(":") || !isValidPort(port)) return "invalid_mqtt_broker";
  return undefined;
}

/** Validates the optional Frigate MQTT topic prefix (no wildcards or whitespace). */
export function mqttTopicPrefixIssue(value: string): SourceConfigIssueCode | undefined {
  if (!value) return undefined;
  return /[#+\s\x00-\x1f\x7f]/.test(value) ? "invalid_mqtt_prefix" : undefined;
}

export function sourceConfigIssues(draft: SourceConfigDraft): SourceConfigIssues {
  const issues: SourceConfigIssues = {};
  if (draft.kind === "alertmanager") {
    if (!draft.alertmanager_url.trim()) issues.alertmanager_url = "required";
    else issues.alertmanager_url = urlIssue(draft.alertmanager_url, { requireHttp: true });
    if (draft.prometheus_url.trim()) issues.prometheus_url = prometheusUrlIssue(draft.prometheus_url);
    if (draft.troubleshoot_url.trim()) issues.troubleshoot_url = urlIssue(draft.troubleshoot_url);
    return issues;
  }
  if (draft.kind === "clickhouse") {
    const baseUrlIssue = clickHouseUrlIssue(draft.base_url);
    if (baseUrlIssue) issues.base_url = baseUrlIssue;
    if (!Number.isFinite(draft.timeout_sec) || draft.timeout_sec < 1 || draft.timeout_sec > 30) issues.timeout_sec = "out_of_range";
    if (!Number.isFinite(draft.max_result_rows) || draft.max_result_rows < 1 || draft.max_result_rows > 200) {
      issues.max_result_rows = "out_of_range";
    }
    return issues;
  }
  if (draft.kind === "frigate") {
    if (!draft.base_url.trim()) issues.base_url = "required";
    else issues.base_url = urlIssue(draft.base_url);
    if (draft.go2rtc_url.trim()) issues.go2rtc_url = urlIssue(draft.go2rtc_url);
    const brokerIssue = mqttBrokerIssue(draft.mqtt_broker);
    if (brokerIssue) issues.mqtt_broker = brokerIssue;
    const prefixIssue = mqttTopicPrefixIssue(draft.mqtt_topic_prefix);
    if (prefixIssue) issues.mqtt_topic_prefix = prefixIssue;
    if (!draft.correlation_scope.trim()) issues.correlation_scope = "required";
    if (!Number.isFinite(draft.min_score) || draft.min_score < 0 || draft.min_score > 1) issues.min_score = "out_of_range";
    if (!Number.isFinite(draft.alarm_cache_max_stale_ms) || draft.alarm_cache_max_stale_ms < 0) issues.alarm_cache_max_stale_ms = "out_of_range";
    return issues;
  }
  const seen = new Set<string>();
  for (const row of draft.attributes) {
    const key = row.key.trim();
    if (!key) {
      if (row.value.trim()) {
        issues.attributes = "empty_key";
        break;
      }
      continue;
    }
    if (seen.has(key)) {
      issues.attributes = "duplicate_key";
      break;
    }
    seen.add(key);
  }
  return issues;
}

export interface SourceConfigSummary {
  primary: string;
  detail?: string;
}

/** One-line summary of a source's structured configuration for the list row. */
export function sourceConfigSummary(sourceType: string, configJson: string): SourceConfigSummary {
  const draft = parseSourceConfig(sourceType, configJson);
  if (draft.kind === "alertmanager") {
    return { primary: draft.alertmanager_url };
  }
  if (draft.kind === "frigate") {
    const parts: string[] = [];
    if (draft.mqtt_broker.trim()) parts.push(draft.mqtt_broker.trim());
    if (draft.tracked_labels.length) parts.push(`${draft.tracked_labels.join(", ")} · ≥ ${draft.min_score.toFixed(2)}`);
    return parts.length ? { primary: draft.base_url, detail: parts.join(" · ") } : { primary: draft.base_url };
  }
  if (draft.kind === "clickhouse") {
    const parts = [draft.database.trim(), draft.username.trim()].filter(Boolean);
    return parts.length ? { primary: draft.base_url, detail: parts.join(" · ") } : { primary: draft.base_url };
  }
  return {
    primary: draft.display_name || draft.correlation_key_field || draft.default_severity,
    detail: draft.display_name && draft.default_severity ? draft.default_severity : undefined,
  };
}

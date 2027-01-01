import { cn } from "cn";
import {
  AlertTriangleIcon,
  ArrowLeftIcon,
  CheckIcon,
  ChevronRightIcon,
  DatabaseIcon,
  Loader2Icon,
  PlayIcon,
  PlusIcon,
  RadarIcon,
  RefreshCwIcon,
  Trash2Icon,
  WebhookIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useMemo, useReducer, useRef, useState, type KeyboardEvent } from "react";
import { toast } from "sonner";
import { Link, useLocation } from "wouter";
import { ClickHouseIcon, FrigateIcon, PrometheusIcon, type SourceIconComponent } from "@/components/source-icons";
import { CodeEditor } from "@/components/code-editor";
import { DatabaseCombobox } from "@/components/database-combobox";
import { DurationInput, SwitchField, TagListField, TextField } from "@/components/forms";
import { TimeAgo } from "@/components/incident-badges";
import { CommandButton, ConfirmButton, CopyButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker } from "@/components/kit";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { renderAttributeTemplate, SEVERITIES } from "@/lib/domain";
import { sentence, slugify, sourceLabel } from "@/lib/format";
import { useI18n, type TranslationKey } from "@/lib/i18n";
import {
  useClickHouseSchema,
  useCommand,
  useCreateSourceMonitor,
  useDeleteSourceMonitor,
  useDiscoverFrigate,
  useFrigateMqttDiscovery,
  usePreviewSourceMonitor,
  useSourceHealth,
  useSourceMonitor,
  useSourceMonitors,
  useSources,
  useTestClickHouse,
  useTestPrometheus,
  useUpdateSourceMonitor,
  type FrigateDiscoverInput,
  type FrigateMqttDiscoverInput,
} from "@/lib/queries";
import { useSession } from "@/lib/session";
import {
  CLICKHOUSE_DEFAULTS,
  FRIGATE_DEFAULTS,
  cleanTags,
  emptyDraftFor,
  isClickHouseBaseUrlValue,
  isFrigateBaseUrlValue,
  isPrometheusBaseUrlValue,
  mqttBrokerIssue,
  parseSourceConfig,
  serializeSourceConfig,
  sourceConfigIssues,
  sourceConfigSummary,
  sourceKindOf,
  type AlertmanagerDraft,
  type ClickHouseDraft,
  type FrigateDraft,
  type SourceConfigDraft,
  type SourceConfigIssueCode,
  type SourceConfigIssues,
  type SourceKind,
} from "@/lib/source-config";
import type {
  ClickHouseColumn,
  ClickHouseEvalMode,
  ClickHouseMonitorSpec,
  ClickHousePreviewPayload,
  ClickHouseSchemaResult,
  ClickHouseTestInput,
  ClickHouseTestResult,
  ClickHouseThresholdOp,
  FrigateDiscoverResult,
  Incident,
  MonitorPreviewInput,
  MonitorPreviewResult,
  MqttDiscoverResult,
  MqttDiscoverTopic,
  PrometheusTestResult,
  Severity,
  SourceConfig,
  SourceMonitor,
  SourceMonitorInput,
} from "@/lib/types";

export const SOURCE_CHOICES: { kind: SourceKind; icon: SourceIconComponent; titleKey: TranslationKey; descriptionKey: TranslationKey }[] = [
  { kind: "alertmanager", icon: PrometheusIcon, titleKey: "sources.choiceAlertmanager", descriptionKey: "sources.choiceAlertmanagerDesc" },
  { kind: "frigate", icon: FrigateIcon, titleKey: "sources.choiceFrigate", descriptionKey: "sources.choiceFrigateDesc" },
  { kind: "clickhouse", icon: ClickHouseIcon, titleKey: "sources.choiceClickhouse", descriptionKey: "sources.choiceClickhouseDesc" },
  { kind: "custom", icon: WebhookIcon, titleKey: "sources.choiceCustom", descriptionKey: "sources.choiceCustomDesc" },
];

const saveSource = (c: { command: <T>(method: "PUT", path: string, body: unknown) => Promise<T> }, s: SourceConfig) =>
  c.command<SourceConfig>("PUT", `/api/sources/${encodeURIComponent(s.source_type)}/${encodeURIComponent(s.source_id)}/config`, {
    enabled: s.enabled,
    config_json: s.config_json,
  });

function issueText(t: ReturnType<typeof useI18n>["t"], code?: SourceConfigIssueCode): string | undefined {
  switch (code) {
    case "required":
      return t("sources.issueRequired");
    case "invalid_url":
      return t("sources.issueInvalidUrl");
    case "http_required":
      return t("sources.issueHttpRequired");
    case "credentials_not_allowed":
      return t("sources.issueCredentialsNotAllowed");
    case "invalid_mqtt_broker":
      return t("sources.issueInvalidMqttBroker");
    case "invalid_mqtt_prefix":
      return t("sources.issueInvalidMqttPrefix");
    case "out_of_range":
      return t("sources.issueOutOfRange");
    case "empty_key":
      return t("sources.issueEmptyKey");
    case "duplicate_key":
      return t("sources.issueDuplicateKey");
    default:
      return undefined;
  }
}

function WebhookBox({ title, url, copyLabel, yaml, yamlLabel, yamlCopyLabel }: {
  title: string;
  url: string;
  copyLabel: string;
  yaml?: string;
  yamlLabel?: string;
  yamlCopyLabel?: string;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-muted/35 p-4">
      <div className="flex flex-col gap-1.5">
        <p className="text-sm font-medium">{title}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary" className="font-mono">POST</Badge>
          <code className="min-w-0 flex-1 text-xs break-all">{url}</code>
          <CopyButton text={url} label={copyLabel} />
        </div>
      </div>
      {yaml && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-muted-foreground">{yamlLabel}</p>
            <CopyButton text={yaml} label={yamlCopyLabel ?? copyLabel} />
          </div>
          <pre className="overflow-x-auto rounded-md border bg-card p-3 font-mono text-xs/5">{yaml}</pre>
        </div>
      )}
    </div>
  );
}

const cleanMqttPrefix = (value: string): string => value.trim().replace(/\/+$/, "");

export interface MqttSubscriptionPreview {
  key: "events" | "profile" | "available";
  topic: string;
  live?: string;
}

/** Topics Triage subscribes to for the current prefix, with live broker state when scanned. */
export function mqttSubscriptionPreview(prefix: string, discovery: MqttDiscoverResult | null): MqttSubscriptionPreview[] {
  const base = cleanMqttPrefix(prefix) || FRIGATE_DEFAULTS.mqtt_topic_prefix;
  const profileTopic = discovery?.topics.find((entry) => entry.topic === `${base}/profile/state`);
  const availableTopic = discovery?.topics.find((entry) => entry.topic === `${base}/available`);
  return [
    { key: "events", topic: `${base}/events` },
    {
      key: "profile",
      topic: `${base}/profile/state`,
      live: profileTopic ? mqttProfileValue(profileTopic.payload_preview) || undefined : undefined,
    },
    {
      key: "available",
      topic: `${base}/available`,
      live: availableTopic ? availableTopic.payload_preview.trim() || undefined : undefined,
    },
  ];
}

/** Extracts the Frigate base topic prefix from a discovered topic. */
export function mqttTopicPrefix(topic: string, discovery: MqttDiscoverResult | null = null): string {
  const clean = topic.trim().replace(/^\/+|\/+$/g, "");
  if (!clean) return "";
  const suggested = [...(discovery?.suggested_prefixes ?? [])]
    .map(cleanMqttPrefix)
    .filter((prefix) => prefix && (clean === prefix || clean.startsWith(`${prefix}/`)))
    .sort((a, b) => b.length - a.length);
  if (suggested.length > 0) return suggested[0]!;
  for (const suffix of ["/profile/state", "/available", "/events"]) {
    if (clean.endsWith(suffix) && clean.length > suffix.length) return clean.slice(0, -suffix.length);
  }
  const slash = clean.indexOf("/");
  return slash > 0 ? clean.slice(0, slash) : clean;
}

/** Combines live discovered prefixes, prefixes parsed from topics, API discovery and the default prefix. */
export function mqttPrefixSuggestions(
  query: string,
  discovery: MqttDiscoverResult | null,
  extraPrefixes: readonly string[] = [],
): string[] {
  const candidates: string[] = [];
  const add = (value: string) => {
    const prefix = cleanMqttPrefix(value);
    if (!prefix || /[#+\s\x00-\x1f\x7f]/.test(prefix) || candidates.includes(prefix)) return;
    candidates.push(prefix);
  };
  if (discovery) {
    for (const prefix of discovery.suggested_prefixes) add(prefix);
    for (const topic of discovery.topics) add(mqttTopicPrefix(topic.topic, discovery));
  }
  for (const prefix of extraPrefixes) add(prefix);
  add(FRIGATE_DEFAULTS.mqtt_topic_prefix);
  const needle = query.trim().toLowerCase();
  if (!needle) return candidates;
  return candidates.filter((prefix) => prefix.toLowerCase().includes(needle));
}

/** Reads a profile name from a plain or JSON MQTT payload preview. */
export function mqttProfileValue(payloadPreview: string): string {
  const raw = payloadPreview.trim();
  if (!raw) return "";
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === "string") return parsed.trim();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of ["profile", "state", "value"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
  } catch {
    // Plain text payload such as `disarmed`.
  }
  return raw.replace(/^["']|["']$/g, "").trim();
}

export function isDisarmedProfile(profile: string, disarmedProfiles: string[]): boolean {
  const value = profile.trim().toLowerCase();
  if (!value) return false;
  if (value === "disarmed") return true;
  return disarmedProfiles.some((entry) => entry.trim().toLowerCase() === value);
}

export function selectMqttPrefix(draft: FrigateDraft, prefix: string): FrigateDraft {
  return { ...draft, mqtt_topic_prefix: prefix };
}

export function selectDiscoveredMqttTopic(
  draft: FrigateDraft,
  topic: MqttDiscoverTopic | string,
  discovery: MqttDiscoverResult | null,
): FrigateDraft {
  const name = typeof topic === "string" ? topic : topic.topic;
  const prefix = mqttTopicPrefix(name, discovery);
  return prefix ? { ...draft, mqtt_topic_prefix: prefix } : draft;
}

export function addDisarmedProfile(draft: FrigateDraft, profile: string): FrigateDraft {
  const clean = profile.trim();
  if (!clean || draft.disarmed_profiles.some((entry) => entry.trim().toLowerCase() === clean.toLowerCase())) return draft;
  return { ...draft, disarmed_profiles: [...draft.disarmed_profiles, clean] };
}

export interface FrigateMqttState {
  discovery: MqttDiscoverResult | null;
  scanning: boolean;
  scanError: string;
  scanId: number;
  open: boolean;
  activeIndex: number;
}

export const FRIGATE_MQTT_INITIAL_STATE: FrigateMqttState = {
  discovery: null,
  scanning: false,
  scanError: "",
  scanId: 0,
  open: false,
  activeIndex: -1,
};

export type FrigateMqttAction =
  | { type: "brokerEdited" }
  | { type: "scanStarted"; scanId: number }
  | { type: "scanSucceeded"; result: MqttDiscoverResult; scanId: number }
  | { type: "scanFailed"; message: string; scanId: number }
  | { type: "prefixFocus"; suggestionCount: number }
  | { type: "prefixBlur" }
  | { type: "prefixEdited"; suggestionCount: number }
  | { type: "move"; delta: number; suggestionCount: number }
  | { type: "select"; index: number }
  | { type: "close" };

export function frigateMqttReducer(state: FrigateMqttState, action: FrigateMqttAction): FrigateMqttState {
  switch (action.type) {
    case "brokerEdited":
      return {
        ...state,
        scanId: state.scanId + 1,
        discovery: null,
        scanning: false,
        scanError: "",
        open: false,
        activeIndex: -1,
      };
    case "scanStarted":
      return { ...state, scanId: action.scanId, scanning: true, scanError: "", open: false, activeIndex: -1 };
    case "scanSucceeded":
      if (action.scanId !== state.scanId) return state;
      return { ...state, scanning: false, scanError: "", discovery: action.result, open: false, activeIndex: -1 };
    case "scanFailed":
      if (action.scanId !== state.scanId) return state;
      return { ...state, scanning: false, scanError: action.message, discovery: null, open: false, activeIndex: -1 };
    case "prefixFocus":
      return action.suggestionCount > 0
        ? { ...state, open: true, activeIndex: 0 }
        : { ...state, open: false, activeIndex: -1 };
    case "prefixEdited":
      return { ...state, open: true, activeIndex: action.suggestionCount > 0 ? 0 : -1 };
    case "move": {
      if (action.suggestionCount <= 0) return state;
      const next =
        state.activeIndex < 0
          ? action.delta > 0
            ? 0
            : action.suggestionCount - 1
          : (state.activeIndex + action.delta + action.suggestionCount) % action.suggestionCount;
      return { ...state, open: true, activeIndex: next };
    }
    case "select":
      return { ...state, open: false, activeIndex: action.index };
    case "prefixBlur":
    case "close":
      return { ...state, open: false, activeIndex: -1 };
  }
}

/** Runs the discovery request and maps both HTTP errors and `{ ok: false }` answers to an inline error. */
export async function runFrigateMqttDiscovery(
  discover: (input: FrigateMqttDiscoverInput) => Promise<MqttDiscoverResult>,
  input: FrigateMqttDiscoverInput,
  fallbackError: string,
  scanId: number,
): Promise<FrigateMqttAction> {
  try {
    const result = await discover(input);
    if (!result.ok) return { type: "scanFailed", message: result.error.trim() || fallbackError, scanId };
    return { type: "scanSucceeded", result, scanId };
  } catch (error) {
    const message = error instanceof Error ? error.message.trim() : "";
    return { type: "scanFailed", message: message || fallbackError, scanId };
  }
}

export interface FrigateDiscoveryState {
  discovery: FrigateDiscoverResult | null;
  discovering: boolean;
  error: string;
  scanId: number;
}

export const FRIGATE_DISCOVERY_INITIAL_STATE: FrigateDiscoveryState = {
  discovery: null,
  discovering: false,
  error: "",
  scanId: 0,
};

export type FrigateDiscoveryAction =
  | { type: "baseUrlEdited" }
  | { type: "discoverStarted"; scanId: number }
  | { type: "discoverSucceeded"; result: FrigateDiscoverResult; scanId: number }
  | { type: "discoverFailed"; message: string; scanId: number };

export function frigateDiscoveryReducer(state: FrigateDiscoveryState, action: FrigateDiscoveryAction): FrigateDiscoveryState {
  switch (action.type) {
    case "baseUrlEdited":
      return {
        ...state,
        scanId: state.scanId + 1,
        discovery: null,
        discovering: false,
        error: "",
      };
    case "discoverStarted":
      return { ...state, scanId: action.scanId, discovering: true, error: "" };
    case "discoverSucceeded":
      if (action.scanId !== state.scanId) return state;
      return { ...state, discovering: false, error: "", discovery: action.result };
    case "discoverFailed":
      if (action.scanId !== state.scanId) return state;
      return { ...state, discovering: false, error: action.message, discovery: null };
  }
}

/** Runs the API discovery request and maps both HTTP errors and `{ ok: false }` answers to inline errors. */
export async function runFrigateDiscovery(
  discover: (input: FrigateDiscoverInput) => Promise<FrigateDiscoverResult>,
  input: FrigateDiscoverInput,
  fallbackError: string,
  scanId: number,
): Promise<FrigateDiscoveryAction> {
  try {
    const result = await discover(input);
    if (!result.ok) return { type: "discoverFailed", message: result.error.trim() || fallbackError, scanId };
    return { type: "discoverSucceeded", result, scanId };
  } catch (error) {
    const message = error instanceof Error ? error.message.trim() : "";
    return { type: "discoverFailed", message: message || fallbackError, scanId };
  }
}

export interface PrometheusTestState {
  result: PrometheusTestResult | null;
  error: string;
  testing: boolean;
  testId: number;
}

export const PROMETHEUS_TEST_INITIAL_STATE: PrometheusTestState = {
  result: null,
  error: "",
  testing: false,
  testId: 0,
};

export type PrometheusTestAction =
  | { type: "urlEdited" }
  | { type: "testStarted"; testId: number }
  | { type: "testSucceeded"; result: PrometheusTestResult; testId: number }
  | { type: "testFailed"; message: string; testId: number };

export function prometheusTestReducer(state: PrometheusTestState, action: PrometheusTestAction): PrometheusTestState {
  switch (action.type) {
    case "urlEdited":
      return { ...state, testId: state.testId + 1, testing: false, result: null, error: "" };
    case "testStarted":
      return { ...state, testId: action.testId, testing: true, result: null, error: "" };
    case "testSucceeded":
      if (action.testId !== state.testId) return state;
      return { ...state, testing: false, result: action.result, error: "" };
    case "testFailed":
      if (action.testId !== state.testId) return state;
      return { ...state, testing: false, result: null, error: action.message };
  }
}

/** Runs the Prometheus connectivity probe and maps errors and `{ ok: false }` answers inline. */
export async function runPrometheusTest(
  probe: (prometheusUrl: string) => Promise<PrometheusTestResult>,
  prometheusUrl: string,
  fallbackError: string,
  testId: number,
): Promise<PrometheusTestAction> {
  try {
    const result = await probe(prometheusUrl);
    if (!result.ok) return { type: "testFailed", message: result.error.trim() || fallbackError, testId };
    return { type: "testSucceeded", result, testId };
  } catch (error) {
    const message = error instanceof Error ? error.message.trim() : "";
    return { type: "testFailed", message: message || fallbackError, testId };
  }
}

export interface ClickHouseTestState {
  result: ClickHouseTestResult | null;
  error: string;
  testing: boolean;
  testId: number;
}

export const CLICKHOUSE_TEST_INITIAL_STATE: ClickHouseTestState = {
  result: null,
  error: "",
  testing: false,
  testId: 0,
};

export type ClickHouseTestAction =
  | { type: "connectionEdited" }
  | { type: "testStarted"; testId: number }
  | { type: "testSucceeded"; result: ClickHouseTestResult; testId: number }
  | { type: "testFailed"; message: string; testId: number };

export function clickHouseTestReducer(state: ClickHouseTestState, action: ClickHouseTestAction): ClickHouseTestState {
  switch (action.type) {
    case "connectionEdited":
      return { ...state, testId: state.testId + 1, testing: false, result: null, error: "" };
    case "testStarted":
      return { ...state, testId: action.testId, testing: true, result: null, error: "" };
    case "testSucceeded":
      if (action.testId !== state.testId) return state;
      return { ...state, testing: false, result: action.result, error: "" };
    case "testFailed":
      if (action.testId !== state.testId) return state;
      return { ...state, testing: false, result: null, error: action.message };
  }
}

/** Compares ClickHouse endpoints the same way the server stores them (trimmed, no trailing slashes). */
export function normalizeClickHouseBaseUrl(value: string): string {
  const trimmed = value.trim();
  let end = trimmed.length;
  while (end > 0 && trimmed[end - 1] === "/") {
    const prefix = trimmed.slice(0, end);
    if (prefix === "http://" || prefix === "https://") break;
    end -= 1;
  }
  return trimmed.slice(0, end);
}

/** Builds the connection probe payload, reusing the saved password only for its saved endpoint. */
export function clickHouseTestInput(
  draft: ClickHouseDraft,
  sourceId?: string,
  savedBaseUrl?: string,
): ClickHouseTestInput {
  const input: ClickHouseTestInput = {
    base_url: draft.base_url.trim(),
    database: draft.database.trim() || CLICKHOUSE_DEFAULTS.database,
    username: draft.username.trim(),
    timeout_sec: Number.isFinite(draft.timeout_sec) ? Math.round(draft.timeout_sec) : CLICKHOUSE_DEFAULTS.timeout_sec,
  };
  if (draft.clear_password) return input;
  if (draft.password) {
    input.password = draft.password;
  } else if (
    draft.has_password &&
    savedBaseUrl !== undefined &&
    normalizeClickHouseBaseUrl(draft.base_url) === normalizeClickHouseBaseUrl(savedBaseUrl)
  ) {
    input.use_saved_password = true;
    if (sourceId) input.source_id = sourceId;
  }
  return input;
}

/** Runs the ClickHouse connectivity probe and maps errors and `{ ok: false }` answers inline. */
export async function runClickHouseTest(
  probe: (input: ClickHouseTestInput) => Promise<ClickHouseTestResult>,
  input: ClickHouseTestInput,
  fallbackError: string,
  testId: number,
): Promise<ClickHouseTestAction> {
  try {
    const result = await probe(input);
    if (!result.ok) return { type: "testFailed", message: result.error.trim() || fallbackError, testId };
    return { type: "testSucceeded", result, testId };
  } catch (error) {
    const message = error instanceof Error ? error.message.trim() : "";
    return { type: "testFailed", message: message || fallbackError, testId };
  }
}

export const FRIGATE_TEMPLATE_VARIABLES = [
  "attr.camera",
  "attr.label",
  "attr.zones",
  "attr.score",
  "attr.sub_label",
] as const;

export function insertTemplateVariable(
  value: string,
  variable: string,
  start: number,
  end: number,
): { value: string; caret: number } {
  const token = `{{${variable}}}`;
  const from = Math.max(0, Math.min(start, value.length));
  const to = Math.max(from, Math.min(end, value.length));
  return { value: value.slice(0, from) + token + value.slice(to), caret: from + token.length };
}

/** Sample Frigate detection used by the live template preview; prefers discovered values. */
export function frigateSampleIncident(discovery: FrigateDiscoverResult | null): Incident {
  const attributes = {
    camera: discovery?.cameras[0]?.trim() || "front_gate",
    label: discovery?.tracked_labels[0]?.trim() || "person",
    zones: discovery?.zones[0]?.trim() || "alert",
    score: "92%",
    sub_label: discovery?.sub_labels[0]?.trim() || "Alice",
  };
  return {
    id: "inc_sample_frigate",
    source_type: "frigate",
    source_id: "default",
    correlation_key: attributes.camera,
    title: `${attributes.label} detected on ${attributes.camera}`,
    summary: `Frigate detected ${attributes.label} on camera ${attributes.camera}`,
    severity: "High",
    status: "New",
    activity_state: "Live",
    requires_ack: true,
    auto_resolve_on_clear: false,
    is_test: false,
    dry_run: false,
    time_scale: 1,
    attributes,
    evidence_refs: [],
    signal_count: 1,
    created_at_ms: 0,
    updated_at_ms: 0,
    last_signal_at_ms: 0,
  };
}

function FrigateDiscoverySummary({ result }: { result: FrigateDiscoverResult }) {
  const { t } = useI18n();
  const rows = [
    { key: "labels", label: t("sources.frigateSummaryLabels", { count: result.tracked_labels.length }), values: result.tracked_labels },
    { key: "cameras", label: t("sources.frigateSummaryCameras", { count: result.cameras.length }), values: result.cameras },
    { key: "zones", label: t("sources.frigateSummaryZones", { count: result.zones.length }), values: result.zones },
    { key: "faces", label: t("sources.frigateSummaryFaces", { count: result.sub_labels.length }), values: result.sub_labels },
    { key: "profiles", label: t("sources.frigateSummaryProfiles", { count: result.profiles.length }), values: result.profiles },
  ];
  return (
    <div role="status" className="flex flex-col gap-2.5 rounded-lg border bg-muted/25 p-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <CheckIcon className="size-4 shrink-0 text-ok" aria-hidden="true" />
        <p className="text-sm font-medium">{t("sources.frigateDiscoverSuccess")}</p>
        {result.mqtt_topic_prefix.trim() && (
          <code className="ml-auto max-w-40 truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
            {result.mqtt_topic_prefix.trim()}
          </code>
        )}
      </div>
      <dl className="grid gap-x-5 gap-y-1.5 text-xs sm:grid-cols-2">
        {rows.map((row) => (
          <div key={row.key} className="min-w-0">
            <dt className="text-muted-foreground">{row.label}</dt>
            <dd className="truncate font-mono text-foreground/90" title={row.values.join(", ")}>
              {row.values.length ? row.values.join(", ") : t("common.noneLower")}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function previewLabel(t: ReturnType<typeof useI18n>["t"], key: MqttSubscriptionPreview["key"]): string {
  if (key === "events") return t("sources.mqttPreviewEvents");
  if (key === "profile") return t("sources.mqttPreviewProfile");
  return t("sources.mqttPreviewAvailable");
}

function liveBadgeVariant(
  key: MqttSubscriptionPreview["key"],
  value: string,
  disarmedProfiles: string[],
): "ok" | "warning" | "critical" | "secondary" {
  if (key === "available") {
    const lower = value.toLowerCase();
    return lower === "online" ? "ok" : lower === "offline" ? "critical" : "secondary";
  }
  if (key === "profile") return isDisarmedProfile(value, disarmedProfiles) ? "warning" : "ok";
  return "secondary";
}

export function FrigateMqttFields({
  draft,
  onChange,
  brokerError,
  prefixError,
  discover,
  initialState = {},
  extraPrefixes = [],
}: {
  draft: FrigateDraft;
  onChange: (draft: FrigateDraft) => void;
  brokerError?: string;
  prefixError?: string;
  discover?: (input: FrigateMqttDiscoverInput) => Promise<MqttDiscoverResult>;
  initialState?: Partial<FrigateMqttState>;
  extraPrefixes?: string[];
}) {
  const { t } = useI18n();
  const [state, dispatch] = useReducer(frigateMqttReducer, initialState, (partial) => ({
    ...FRIGATE_MQTT_INITIAL_STATE,
    ...partial,
  }));
  const scanIdRef = useRef(initialState.scanId ?? FRIGATE_MQTT_INITIAL_STATE.scanId);
  const broker = draft.mqtt_broker.trim();
  const discovery = state.discovery;
  const suggestions = mqttPrefixSuggestions(draft.mqtt_topic_prefix, discovery, extraPrefixes);
  const preview = mqttSubscriptionPreview(draft.mqtt_topic_prefix, discovery);
  const showPanel = Boolean(broker || discovery);
  const liveBrokerIssue = mqttBrokerIssue(draft.mqtt_broker);
  const canScan = Boolean(discover && broker && !liveBrokerIssue && !state.scanning);
  const listboxId = "frigate-mqtt-prefix-listbox";
  const brokerMessage = brokerError ?? (state.scanError || undefined);

  const scan = () => {
    if (!canScan || !discover) return;
    scanIdRef.current += 1;
    const scanId = scanIdRef.current;
    dispatch({ type: "scanStarted", scanId });
    void runFrigateMqttDiscovery(
      discover,
      { broker, prefix: draft.mqtt_topic_prefix.trim() },
      t("sources.mqttScanFailed"),
      scanId,
    ).then(dispatch);
  };

  const chooseSuggestion = (suggestion: string) => {
    onChange(selectMqttPrefix(draft, suggestion));
    dispatch({ type: "close" });
  };

  const handlePrefixKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (suggestions.length === 0) return;
      e.preventDefault();
      dispatch({ type: "move", delta: e.key === "ArrowDown" ? 1 : -1, suggestionCount: suggestions.length });
      return;
    }
    if (e.key === "Enter" && state.open && suggestions.length > 0) {
      e.preventDefault();
      const index = state.activeIndex >= 0 && state.activeIndex < suggestions.length ? state.activeIndex : 0;
      chooseSuggestion(suggestions[index]!);
      return;
    }
    if (e.key === "Escape" && state.open) {
      e.preventDefault();
      dispatch({ type: "close" });
    }
  };

  return (
    <div className="flex flex-col gap-4 rounded-lg border bg-muted/25 p-4">
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-medium">{t("sources.mqttTitle")}</h3>
        <p className="text-sm text-muted-foreground">{t("sources.mqttDescription")}</p>
      </div>
      <Field data-invalid={Boolean(brokerMessage)}>
        <FieldLabel htmlFor="frigate-mqtt-broker">{t("sources.mqttBroker")}</FieldLabel>
        <div className="flex gap-2">
          <Input
            id="frigate-mqtt-broker"
            type="text"
            inputMode="url"
            placeholder="mqtt://mosquitto.example.local:1883"
            autoComplete="off"
            spellCheck={false}
            value={draft.mqtt_broker}
            aria-invalid={Boolean(brokerMessage)}
            className="bg-card font-mono text-[0.8125rem]"
            onChange={(e) => {
              onChange({ ...draft, mqtt_broker: e.target.value });
              scanIdRef.current += 1;
              dispatch({ type: "brokerEdited" });
            }}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 shrink-0"
            disabled={!canScan}
            aria-busy={state.scanning}
            onClick={scan}
          >
            {state.scanning ? (
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <RadarIcon className="size-4" aria-hidden="true" />
            )}
            {t("sources.mqttScan")}
          </Button>
        </div>
        {brokerMessage ? <FieldError>{brokerMessage}</FieldError> : <FieldDescription>{t("sources.mqttBrokerDesc")}</FieldDescription>}
      </Field>
      <Field data-invalid={Boolean(prefixError)}>
        <FieldLabel htmlFor="frigate-mqtt-topic-prefix">{t("sources.mqttPrefix")}</FieldLabel>
        <div className="relative">
          <Input
            id="frigate-mqtt-topic-prefix"
            role="combobox"
            aria-expanded={state.open}
            aria-controls={listboxId}
            aria-autocomplete="list"
            aria-activedescendant={
              state.open && state.activeIndex >= 0 ? `${listboxId}-option-${state.activeIndex}` : undefined
            }
            autoComplete="off"
            spellCheck={false}
            placeholder="frigate"
            value={draft.mqtt_topic_prefix}
            aria-invalid={Boolean(prefixError)}
            className="bg-card font-mono text-[0.8125rem]"
            onFocus={() => dispatch({ type: "prefixFocus", suggestionCount: suggestions.length })}
            onBlur={() => dispatch({ type: "prefixBlur" })}
            onChange={(e) => {
              const value = e.target.value;
              onChange({ ...draft, mqtt_topic_prefix: value });
              dispatch({
                type: "prefixEdited",
                suggestionCount: mqttPrefixSuggestions(value, discovery, extraPrefixes).length,
              });
            }}
            onKeyDown={handlePrefixKeyDown}
          />
          {state.open && (
            <div className="absolute top-full right-0 left-0 z-30 mt-1 overflow-hidden rounded-md border bg-popover p-1 shadow-md">
              <div
                id={listboxId}
                role="listbox"
                aria-label={t("sources.mqttPrefixSuggestionsAria")}
                className="flex max-h-64 flex-col gap-0.5 overflow-y-auto"
              >
                {suggestions.length === 0 ? (
                  <p className="px-2.5 py-2 text-sm text-muted-foreground">{t("sources.mqttPrefixNoMatches")}</p>
                ) : (
                  suggestions.map((suggestion, index) => {
                    const active = index === state.activeIndex;
                    return (
                      <button
                        key={suggestion}
                        id={`${listboxId}-option-${index}`}
                        type="button"
                        role="option"
                        aria-selected={active}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => chooseSuggestion(suggestion)}
                        className={cn(
                          "flex w-full flex-col items-start gap-0.5 rounded-sm px-2.5 py-1.5 text-left outline-none",
                          active ? "bg-accent text-accent-foreground" : "hover:bg-muted/60 focus-visible:bg-muted/60",
                        )}
                      >
                        <span className="font-mono text-[0.8125rem] font-medium">{suggestion}</span>
                        <span className="w-full truncate font-mono text-[11px] text-muted-foreground">
                          {suggestion}/events · {suggestion}/profile/state · {suggestion}/available
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>
          )}
        </div>
        {prefixError ? <FieldError>{prefixError}</FieldError> : <FieldDescription>{t("sources.mqttPrefixDesc")}</FieldDescription>}
      </Field>
      {showPanel && (
        <div className="flex flex-col gap-3 rounded-md border bg-card p-3.5">
          <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
            <div className="flex flex-col gap-0.5">
              <p className="text-sm font-medium">{t("sources.mqttPreviewTitle")}</p>
              <p className="text-xs text-muted-foreground">{t("sources.mqttPreviewDescription")}</p>
            </div>
            {broker && (
              <code
                className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground"
                title={broker}
              >
                {broker}
              </code>
            )}
          </div>
          <ul className="flex flex-col gap-1.5">
            {preview.map((row) => (
              <li key={row.key} className="flex items-center gap-2">
                <code className="min-w-0 flex-1 truncate font-mono text-xs">{row.topic}</code>
                <span className="shrink-0 text-xs text-muted-foreground">{previewLabel(t, row.key)}</span>
                {row.live && (
                  <Badge variant={liveBadgeVariant(row.key, row.live, draft.disarmed_profiles)}>{row.live}</Badge>
                )}
              </li>
            ))}
          </ul>
          <div className="flex flex-col gap-1.5 border-t pt-3">
            <p className="text-xs font-medium text-muted-foreground">{t("sources.mqttDiscoveredTitle")}</p>
            {discovery ? (
              discovery.topics.length > 0 ? (
                <ul className="flex flex-col gap-1.5">
                  {discovery.topics.map((topic) => {
                    const isProfileState = topic.topic.endsWith("/profile/state");
                    const profile = isProfileState ? mqttProfileValue(topic.payload_preview) : "";
                    const listed =
                      Boolean(profile) &&
                      draft.disarmed_profiles.some((entry) => entry.trim().toLowerCase() === profile.toLowerCase());
                    const disarmed = Boolean(profile) && isDisarmedProfile(profile, draft.disarmed_profiles);
                    return (
                      <li key={topic.topic} className="flex items-start gap-2 rounded-md border bg-muted/20 px-2.5 py-2">
                        <button
                          type="button"
                          className="flex min-w-0 flex-1 flex-col items-start gap-0.5 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          onClick={() => {
                            onChange(selectDiscoveredMqttTopic(draft, topic, discovery));
                            dispatch({ type: "close" });
                          }}
                        >
                          <span className="flex max-w-full flex-wrap items-center gap-1.5">
                            <code className="font-mono text-xs break-all">{topic.topic}</code>
                            {topic.retained && (
                              <Badge variant="outline" className="px-1.5 py-0 text-[10px]">
                                {t("sources.mqttRetained")}
                              </Badge>
                            )}
                            {profile && (
                              <Badge variant={disarmed ? "warning" : "secondary"} className="px-1.5 py-0 text-[10px]">
                                {t("sources.mqttProfileBadge", { profile })}
                              </Badge>
                            )}
                          </span>
                          <span className="w-full truncate font-mono text-[11px] text-muted-foreground">
                            {topic.payload_preview || t("sources.mqttNoPayload")}
                          </span>
                          {disarmed && (
                            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                              <CheckIcon className="size-3 text-warning" aria-hidden="true" />
                              {t("sources.mqttDisarmedHint")}
                            </span>
                          )}
                        </button>
                        {profile && !listed && (
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            className="shrink-0"
                            onClick={() => onChange(addDisarmedProfile(draft, profile))}
                          >
                            {t("sources.mqttAddDisarmedProfile")}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-xs text-muted-foreground">{t("sources.mqttNoTopics")}</p>
              )
            ) : (
              <p className="text-xs text-muted-foreground">{t("sources.mqttScanHint")}</p>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export function FrigateConfigFields({
  draft,
  onChange,
  webhookBaseUrl,
  errors = {},
  discoverMqtt,
  mqttInitialState,
  discoverFrigate,
  discoveryInitialState,
}: {
  draft: FrigateDraft;
  onChange: (draft: FrigateDraft) => void;
  webhookBaseUrl: string;
  errors?: SourceConfigIssues;
  discoverMqtt?: (input: FrigateMqttDiscoverInput) => Promise<MqttDiscoverResult>;
  mqttInitialState?: Partial<FrigateMqttState>;
  discoverFrigate?: (input: FrigateDiscoverInput) => Promise<FrigateDiscoverResult>;
  discoveryInitialState?: Partial<FrigateDiscoveryState>;
}) {
  const { t } = useI18n();
  const [discoveryState, dispatch] = useReducer(frigateDiscoveryReducer, discoveryInitialState ?? {}, (partial) => ({
    ...FRIGATE_DISCOVERY_INITIAL_STATE,
    ...partial,
  }));
  const discoveryScanIdRef = useRef(discoveryInitialState?.scanId ?? FRIGATE_DISCOVERY_INITIAL_STATE.scanId);
  const activeTemplateField = useRef<"title" | "summary">("summary");
  const titleRef = useRef<HTMLInputElement>(null);
  const summaryRef = useRef<HTMLTextAreaElement>(null);
  const origin = webhookBaseUrl.replace(/\/+$/, "");
  const err = (code?: SourceConfigIssueCode) => issueText(t, code);
  const webhookUrl = `${origin}/webhooks/frigate`;
  const staleSeconds = Math.round(draft.alarm_cache_max_stale_ms / 1000);
  const discovery = discoveryState.discovery;
  const canDiscover = Boolean(discoverFrigate && isFrigateBaseUrlValue(draft.base_url) && !discoveryState.discovering);
  const sample = frigateSampleIncident(discovery);
  const previewTitle = draft.title_template.trim()
    ? renderAttributeTemplate(draft.title_template, sample.attributes, 160)
    : "";
  const previewSummary = draft.summary_template.trim()
    ? renderAttributeTemplate(draft.summary_template, sample.attributes, 320)
    : "";
  const extraPrefixes = discovery?.mqtt_topic_prefix.trim() ? [discovery.mqtt_topic_prefix.trim()] : [];

  const runDiscover = () => {
    if (!canDiscover || !discoverFrigate) return;
    discoveryScanIdRef.current += 1;
    const scanId = discoveryScanIdRef.current;
    dispatch({ type: "discoverStarted", scanId });
    void runFrigateDiscovery(
      discoverFrigate,
      { base_url: draft.base_url.trim() },
      t("sources.frigateDiscoverFailed"),
      scanId,
    ).then(dispatch);
  };

  const insertVariable = (name: string) => {
    const fieldKey = activeTemplateField.current;
    if (fieldKey === "title") {
      const field = titleRef.current;
      const start = field?.selectionStart ?? draft.title_template.length;
      const end = field?.selectionEnd ?? start;
      const next = insertTemplateVariable(draft.title_template, name, start, end);
      onChange({ ...draft, title_template: next.value });
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          titleRef.current?.focus();
          titleRef.current?.setSelectionRange(next.caret, next.caret);
        });
      }
    } else {
      const field = summaryRef.current;
      const start = field?.selectionStart ?? draft.summary_template.length;
      const end = field?.selectionEnd ?? start;
      const next = insertTemplateVariable(draft.summary_template, name, start, end);
      onChange({ ...draft, summary_template: next.value });
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          summaryRef.current?.focus();
          summaryRef.current?.setSelectionRange(next.caret, next.caret);
        });
      }
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <Field data-invalid={Boolean(errors.base_url)}>
        <FieldLabel htmlFor="frigate-base-url">{t("sources.frigateUrl")}</FieldLabel>
        <div className="flex gap-2">
          <Input
            id="frigate-base-url"
            type="url"
            inputMode="url"
            placeholder="https://nvr.example.com"
            autoComplete="off"
            spellCheck={false}
            value={draft.base_url}
            aria-invalid={Boolean(errors.base_url)}
            className="bg-card"
            onChange={(e) => {
              const base_url = e.target.value;
              onChange({ ...draft, base_url });
              discoveryScanIdRef.current += 1;
              dispatch({ type: "baseUrlEdited" });
            }}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 shrink-0"
            disabled={!canDiscover}
            aria-busy={discoveryState.discovering}
            onClick={runDiscover}
          >
            {discoveryState.discovering ? (
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCwIcon className="size-4" aria-hidden="true" />
            )}
            {t("sources.frigateDiscover")}
          </Button>
        </div>
        {err(errors.base_url) ? <FieldError>{err(errors.base_url)}</FieldError> : <FieldDescription>{t("sources.frigateUrlDesc")}</FieldDescription>}
      </Field>
      {discoveryState.error && (
        <Alert variant="destructive">
          <AlertTitle>{t("sources.frigateDiscoverFailed")}</AlertTitle>
          <AlertDescription>{discoveryState.error}</AlertDescription>
        </Alert>
      )}
      {discovery && <FrigateDiscoverySummary result={discovery} />}
      <TextField
        id="frigate-go2rtc-url"
        label={t("sources.go2rtcUrl")}
        type="url"
        inputMode="url"
        placeholder="https://nvr.example.com:1984"
        value={draft.go2rtc_url}
        onChange={(go2rtc_url) => onChange({ ...draft, go2rtc_url })}
        error={err(errors.go2rtc_url)}
        description={t("sources.go2rtcUrlDesc")}
      />
      <FrigateMqttFields
        draft={draft}
        onChange={onChange}
        brokerError={err(errors.mqtt_broker)}
        prefixError={err(errors.mqtt_topic_prefix)}
        discover={discoverMqtt}
        initialState={mqttInitialState}
        extraPrefixes={extraPrefixes}
      />
      <div className="grid gap-5 sm:grid-cols-2">
        <TextField
          id="frigate-correlation-scope"
          label={t("sources.correlationScope")}
          placeholder="camera"
          value={draft.correlation_scope}
          onChange={(correlation_scope) => onChange({ ...draft, correlation_scope })}
          error={err(errors.correlation_scope)}
          description={t("sources.correlationScopeDesc")}
        />
        <Field data-invalid={Boolean(errors.min_score)}>
          <FieldLabel htmlFor="frigate-min-score">{t("sources.minScore")}</FieldLabel>
          <Input
            id="frigate-min-score"
            type="number"
            inputMode="decimal"
            min={0}
            max={1}
            step={0.01}
            className="bg-card tabular-nums"
            aria-invalid={Boolean(errors.min_score)}
            value={Number.isFinite(draft.min_score) ? draft.min_score : ""}
            onChange={(e) => onChange({ ...draft, min_score: e.target.value === "" ? Number.NaN : Number(e.target.value) })}
          />
          {err(errors.min_score) ? <FieldError>{err(errors.min_score)}</FieldError> : <FieldDescription>{t("sources.minScoreDesc")}</FieldDescription>}
        </Field>
      </div>
      <TagListField
        id="frigate-tracked-labels"
        label={t("sources.trackedLabels")}
        description={t("sources.trackedLabelsDesc")}
        values={draft.tracked_labels}
        onChange={(tracked_labels) => onChange({ ...draft, tracked_labels })}
        placeholder="person"
        suggestions={discovery?.tracked_labels}
      />
      <TagListField
        id="frigate-required-zones"
        label={t("sources.requiredZones")}
        description={t("sources.requiredZonesDesc")}
        values={draft.required_zones}
        onChange={(required_zones) => onChange({ ...draft, required_zones })}
        placeholder="alert"
        suggestions={discovery?.zones}
      />
      <TagListField
        id="frigate-known-sub-labels"
        label={t("sources.knownSubLabels")}
        description={t("sources.knownSubLabelsDesc")}
        values={draft.known_sub_labels}
        onChange={(known_sub_labels) => onChange({ ...draft, known_sub_labels })}
        placeholder={t("sources.knownSubLabelsPlaceholder")}
        suggestions={discovery?.sub_labels}
      />
      <TagListField
        id="frigate-disarmed-profiles"
        label={t("sources.disarmedProfiles")}
        description={t("sources.disarmedProfilesDesc")}
        values={draft.disarmed_profiles}
        onChange={(disarmed_profiles) => onChange({ ...draft, disarmed_profiles })}
        placeholder="disarmed"
        suggestions={discovery?.profiles}
      />
      <div className="flex flex-col gap-4 rounded-lg border bg-muted/25 p-4">
        <div className="flex flex-col gap-1">
          <h3 className="text-sm font-medium">{t("sources.messageTemplatesTitle")}</h3>
          <p className="text-sm text-muted-foreground">{t("sources.messageTemplatesDesc")}</p>
        </div>
        <Field>
          <FieldLabel htmlFor="frigate-title-template">{t("sources.messageTitleLabel")}</FieldLabel>
          <Input
            ref={titleRef}
            id="frigate-title-template"
            value={draft.title_template}
            placeholder={t("sources.messageTitlePlaceholder")}
            className="bg-card font-mono text-[0.8125rem]"
            spellCheck={false}
            onFocus={() => {
              activeTemplateField.current = "title";
            }}
            onChange={(e) => onChange({ ...draft, title_template: e.target.value })}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="frigate-summary-template">{t("sources.messageSummaryLabel")}</FieldLabel>
          <Textarea
            ref={summaryRef}
            id="frigate-summary-template"
            rows={2}
            value={draft.summary_template}
            placeholder={t("sources.messageSummaryPlaceholder")}
            className="bg-card font-mono text-[0.8125rem]"
            spellCheck={false}
            onFocus={() => {
              activeTemplateField.current = "summary";
            }}
            onChange={(e) => onChange({ ...draft, summary_template: e.target.value })}
          />
        </Field>
        <div className="flex flex-wrap gap-1.5">
          {FRIGATE_TEMPLATE_VARIABLES.map((name) => (
            <Button
              key={name}
              type="button"
              variant="secondary"
              size="xs"
              className="font-mono font-normal"
              onClick={() => insertVariable(name)}
            >
              {`{{${name}}}`}
            </Button>
          ))}
        </div>
        <FieldDescription>{t("sources.messageVariablesHint")}</FieldDescription>
        <div className="flex flex-col gap-2 border-t pt-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-medium text-muted-foreground">{t("sources.messagePreviewTitle")}</p>
            <span className="text-[11px] text-muted-foreground">{t("sources.messagePreviewCaption")}</span>
          </div>
          <div className="flex flex-col gap-1 rounded-lg border bg-card p-3.5 shadow-xs">
            {previewTitle || previewSummary ? (
              <>
                <p className="text-sm font-semibold">
                  {previewTitle || <span className="font-normal text-muted-foreground">{t("sources.messagePreviewEmpty")}</span>}
                </p>
                <p className="text-sm text-muted-foreground">{previewSummary || t("sources.messagePreviewEmpty")}</p>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">{t("sources.messagePreviewEmpty")}</p>
            )}
          </div>
        </div>
      </div>
      <SwitchField
        id="frigate-require-armed"
        label={t("sources.requireAlarmArmed")}
        description={t("sources.requireAlarmArmedDesc")}
        checked={draft.require_alarm_armed}
        onChange={(require_alarm_armed) => onChange({ ...draft, require_alarm_armed })}
      />
      <SwitchField
        id="frigate-require-position-change"
        label={t("sources.requirePositionChange")}
        description={t("sources.requirePositionChangeDesc")}
        checked={draft.require_position_change}
        onChange={(require_position_change) => onChange({ ...draft, require_position_change })}
      />
      <SwitchField
        id="frigate-suppress-after-grace"
        label={t("sources.suppressAfterGrace")}
        description={t("sources.suppressAfterGraceDesc")}
        checked={draft.suppress_after_grace}
        onChange={(suppress_after_grace) => onChange({ ...draft, suppress_after_grace })}
      />
      <Field data-invalid={Boolean(errors.alarm_cache_max_stale_ms)}>
        <FieldLabel htmlFor="frigate-alarm-cache-stale">{t("sources.alarmCacheStale")}</FieldLabel>
        <DurationInput
          id="frigate-alarm-cache-stale"
          seconds={Number.isFinite(staleSeconds) ? Math.max(0, staleSeconds) : 0}
          onChange={(seconds) => onChange({ ...draft, alarm_cache_max_stale_ms: Math.max(0, seconds) * 1000 })}
        />
        {err(errors.alarm_cache_max_stale_ms) ? (
          <FieldError>{err(errors.alarm_cache_max_stale_ms)}</FieldError>
        ) : (
          <FieldDescription>{t("sources.alarmCacheStaleDesc")}</FieldDescription>
        )}
      </Field>
      <WebhookBox title={t("sources.frigateWebhookTitle")} url={webhookUrl} copyLabel={t("sources.copyWebhookUrl")} />
    </div>
  );
}

export function AlertmanagerConfigFields({
  draft,
  onChange,
  webhookBaseUrl,
  errors = {},
  testPrometheus,
  testInitialState,
}: {
  draft: AlertmanagerDraft;
  onChange: (draft: AlertmanagerDraft) => void;
  webhookBaseUrl: string;
  errors?: SourceConfigIssues;
  testPrometheus?: (prometheusUrl: string) => Promise<PrometheusTestResult>;
  testInitialState?: Partial<PrometheusTestState>;
}) {
  const { t } = useI18n();
  const [testState, dispatch] = useReducer(prometheusTestReducer, testInitialState ?? {}, (partial) => ({
    ...PROMETHEUS_TEST_INITIAL_STATE,
    ...partial,
  }));
  const testIdRef = useRef(testInitialState?.testId ?? PROMETHEUS_TEST_INITIAL_STATE.testId);
  const origin = webhookBaseUrl.replace(/\/+$/, "");
  const err = (code?: SourceConfigIssueCode) => issueText(t, code);
  const webhookUrl = `${origin}/webhooks/alertmanager`;
  const yaml = [
    "receivers:",
    "  - name: triage",
    "    webhook_configs:",
    `      - url: '${webhookUrl}'`,
    "        http_config:",
    "          authorization:",
    "            type: Bearer",
    "            credentials_file: /etc/alertmanager/secrets/triage-webhook/token",
  ].join("\n");
  const canTest = Boolean(testPrometheus && isPrometheusBaseUrlValue(draft.prometheus_url) && !testState.testing);

  const runTest = () => {
    if (!canTest || !testPrometheus) return;
    testIdRef.current += 1;
    const testId = testIdRef.current;
    dispatch({ type: "testStarted", testId });
    void runPrometheusTest(testPrometheus, draft.prometheus_url.trim(), t("sources.prometheusTestFailed"), testId).then(dispatch);
  };

  return (
    <div className="flex flex-col gap-5">
      <TextField
        id="alertmanager-url"
        label={t("sources.alertmanagerUrl")}
        type="url"
        inputMode="url"
        placeholder="http://alertmanager.example.com:9093"
        value={draft.alertmanager_url}
        onChange={(alertmanager_url) => onChange({ ...draft, alertmanager_url })}
        error={err(errors.alertmanager_url)}
        description={t("sources.alertmanagerUrlDesc")}
      />
      <Field data-invalid={Boolean(errors.prometheus_url)}>
        <FieldLabel htmlFor="alertmanager-prometheus-url">{t("sources.prometheusUrl")}</FieldLabel>
        <div className="flex gap-2">
          <Input
            id="alertmanager-prometheus-url"
            type="url"
            inputMode="url"
            placeholder="http://prometheus.example.com:9090"
            autoComplete="off"
            spellCheck={false}
            value={draft.prometheus_url}
            aria-invalid={Boolean(errors.prometheus_url)}
            className="bg-card"
            onChange={(e) => {
              const prometheus_url = e.target.value;
              onChange({ ...draft, prometheus_url });
              testIdRef.current += 1;
              dispatch({ type: "urlEdited" });
            }}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 shrink-0"
            disabled={!canTest}
            aria-busy={testState.testing}
            onClick={runTest}
          >
            {testState.testing ? (
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCwIcon className="size-4" aria-hidden="true" />
            )}
            {t("sources.prometheusTest")}
          </Button>
        </div>
        {err(errors.prometheus_url) ? (
          <FieldError>{err(errors.prometheus_url)}</FieldError>
        ) : (
          <FieldDescription>{t("sources.prometheusUrlDesc")}</FieldDescription>
        )}
      </Field>
      {testState.error && (
        <Alert variant="destructive">
          <AlertTitle>{t("sources.prometheusTestFailed")}</AlertTitle>
          <AlertDescription>{testState.error}</AlertDescription>
        </Alert>
      )}
      {testState.result?.ok && (
        <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/25 p-3 text-sm">
          <CheckIcon className="size-4 shrink-0 text-ok" aria-hidden="true" />
          <span className="font-medium">{t("sources.prometheusTestSuccess")}</span>
          {testState.result.version.trim() && (
            <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
              {testState.result.version.trim()}
            </code>
          )}
          {testState.result.prometheus_url.trim() && (
            <span
              className="ml-auto max-w-64 truncate font-mono text-[11px] text-muted-foreground"
              title={testState.result.prometheus_url}
            >
              {testState.result.prometheus_url.trim()}
            </span>
          )}
        </div>
      )}
      <TextField
        id="alertmanager-troubleshoot"
        label={t("sources.troubleshootUrl")}
        type="url"
        inputMode="url"
        placeholder="https://runbooks.example.com"
        value={draft.troubleshoot_url}
        onChange={(troubleshoot_url) => onChange({ ...draft, troubleshoot_url })}
        error={err(errors.troubleshoot_url)}
        description={t("sources.troubleshootUrlDesc")}
      />
      <WebhookBox
        title={t("sources.webhookSetupTitle")}
        url={webhookUrl}
        copyLabel={t("sources.copyWebhookUrl")}
        yaml={yaml}
        yamlLabel={t("sources.alertmanagerYamlLabel")}
        yamlCopyLabel={t("sources.copyYaml")}
      />
    </div>
  );
}

function mergeUniqueStrings(...lists: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      const name = raw.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

const SQL_CLAUSE_KEYWORDS = new Set([
  "WHERE", "PREWHERE", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS",
  "GLOBAL", "ANY", "ALL", "ASOF", "ANTI", "SEMI", "ON", "USING", "GROUP", "ORDER",
  "HAVING", "LIMIT", "OFFSET", "SETTINGS", "FORMAT", "UNION", "INTERSECT", "EXCEPT",
  "FINAL", "SAMPLE", "ARRAY", "WINDOW", "QUALIFY", "SELECT", "FROM", "SET", "INTO",
  "WHEN", "THEN", "ELSE", "END", "AND", "OR", "NOT", "WITH", "VALUES",
]);

function unquoteSqlIdent(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("`") && trimmed.endsWith("`")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Lightweight SQL table-ref extractor kept local to avoid statically importing
 * the lazy-loaded CodeMirror chunk from `sql-codemirror-editor.tsx`.
 */
function referencedSqlTableNames(sqlText: string): Set<string> {
  const cleaned = sqlText.replace(/--[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|''|[^'\\])*'/g, " ");
  const ident = `(?:\\\`[^\\\`]+\\\`|"[^"]+"|[A-Za-z_][A-Za-z0-9_]*)`;
  const pattern = new RegExp(`\\b(?:FROM|JOIN)\\s+(${ident}(?:\\s*\\.\\s*${ident})?)`, "gi");
  const names = new Set<string>();
  for (const match of cleaned.matchAll(pattern)) {
    const rawTarget = match[1];
    if (!rawTarget) continue;
    const parts = rawTarget.split(/\s*\.\s*/).map(unquoteSqlIdent).filter(Boolean);
    const table = parts.length >= 2 ? parts[1] : parts[0];
    if (table && !SQL_CLAUSE_KEYWORDS.has(table.toUpperCase())) names.add(table);
  }
  return names;
}

export function ClickHouseConfigFields({
  draft,
  onChange,
  errors = {},
  testClickHouse,
  testInitialState,
  sourceId,
  savedBaseUrl,
  databases,
}: {
  draft: ClickHouseDraft;
  onChange: (draft: ClickHouseDraft) => void;
  errors?: SourceConfigIssues;
  testClickHouse?: (input: ClickHouseTestInput) => Promise<ClickHouseTestResult>;
  testInitialState?: Partial<ClickHouseTestState>;
  sourceId?: string;
  savedBaseUrl?: string;
  databases?: string[];
}) {
  const { t } = useI18n();
  const [testState, dispatch] = useReducer(clickHouseTestReducer, testInitialState ?? {}, (partial) => ({
    ...CLICKHOUSE_TEST_INITIAL_STATE,
    ...partial,
  }));
  const [discoveredDatabases, setDiscoveredDatabases] = useState<string[]>([]);
  const testIdRef = useRef(testInitialState?.testId ?? CLICKHOUSE_TEST_INITIAL_STATE.testId);
  const err = (code?: SourceConfigIssueCode) => issueText(t, code);
  const canTest = Boolean(testClickHouse && isClickHouseBaseUrlValue(draft.base_url) && !testState.testing);
  const baseUrlChanged =
    savedBaseUrl !== undefined &&
    normalizeClickHouseBaseUrl(draft.base_url) !== normalizeClickHouseBaseUrl(savedBaseUrl);
  const endpointChanged = draft.has_password && baseUrlChanged;
  const showEndpointChangedNote = endpointChanged && !draft.clear_password && !draft.password;
  const schemaEnabled = Boolean(sourceId && !baseUrlChanged);
  const schemaQuery = useClickHouseSchema(sourceId ?? "", undefined, schemaEnabled);
  const schemaDatabases = schemaEnabled ? schemaQuery.data?.databases : undefined;
  const connectionKey = [
    sourceId ?? "",
    savedBaseUrl ?? "",
    normalizeClickHouseBaseUrl(draft.base_url),
    draft.username,
    draft.password,
    draft.clear_password ? "1" : "0",
  ].join("\0");
  const prevConnectionKeyRef = useRef(connectionKey);
  useEffect(() => {
    if (prevConnectionKeyRef.current !== connectionKey) {
      prevConnectionKeyRef.current = connectionKey;
      setDiscoveredDatabases([]);
      testIdRef.current += 1;
      dispatch({ type: "connectionEdited" });
    }
  }, [connectionKey]);
  const availableDatabases = useMemo(
    () =>
      mergeUniqueStrings(
        testState.result?.databases,
        discoveredDatabases,
        schemaDatabases,
        databases,
      ),
    [testState.result?.databases, discoveredDatabases, schemaDatabases, databases],
  );

  const patch = (partial: Partial<ClickHouseDraft>) => {
    const connectionTargetChanged =
      (partial.base_url !== undefined &&
        normalizeClickHouseBaseUrl(partial.base_url) !== normalizeClickHouseBaseUrl(draft.base_url)) ||
      (partial.username !== undefined && partial.username !== draft.username) ||
      partial.password !== undefined ||
      partial.clear_password !== undefined;
    if (connectionTargetChanged) {
      setDiscoveredDatabases([]);
    }
    testIdRef.current += 1;
    dispatch({ type: "connectionEdited" });
    onChange({ ...draft, ...partial });
  };

  const runTest = () => {
    if (!canTest || !testClickHouse) return;
    testIdRef.current += 1;
    const testId = testIdRef.current;
    dispatch({ type: "testStarted", testId });
    void runClickHouseTest(
      testClickHouse,
      clickHouseTestInput(draft, sourceId, savedBaseUrl),
      t("sources.clickhouseTestFailed"),
      testId,
    ).then((action) => {
      if (action.type === "testSucceeded" && action.testId === testIdRef.current && action.result.databases?.length) {
        setDiscoveredDatabases(action.result.databases);
      }
      dispatch(action);
    });
  };

  return (
    <div className="flex flex-col gap-5">
      <Field data-invalid={Boolean(errors.base_url)}>
        <FieldLabel htmlFor="clickhouse-base-url">{t("sources.clickhouseUrl")}</FieldLabel>
        <div className="flex gap-2">
          <Input
            id="clickhouse-base-url"
            type="url"
            inputMode="url"
            placeholder="http://clickhouse.example.com:8123"
            autoComplete="off"
            spellCheck={false}
            value={draft.base_url}
            aria-invalid={Boolean(errors.base_url)}
            className="bg-card font-mono text-[0.8125rem]"
            onChange={(e) => patch({ base_url: e.target.value })}
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 shrink-0"
            disabled={!canTest}
            aria-busy={testState.testing}
            onClick={runTest}
          >
            {testState.testing ? (
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCwIcon className="size-4" aria-hidden="true" />
            )}
            {t("sources.clickhouseTest")}
          </Button>
        </div>
        {err(errors.base_url) ? (
          <FieldError>{err(errors.base_url)}</FieldError>
        ) : (
          <FieldDescription>{t("sources.clickhouseUrlDesc")}</FieldDescription>
        )}
      </Field>
      {testState.error && (
        <Alert variant="destructive">
          <AlertTitle>{t("sources.clickhouseTestFailed")}</AlertTitle>
          <AlertDescription>{testState.error}</AlertDescription>
        </Alert>
      )}
      {testState.result?.ok && (
        <div role="status" className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border bg-muted/25 p-3 text-sm">
          <CheckIcon className="size-4 shrink-0 text-ok" aria-hidden="true" />
          <span className="font-medium">{t("sources.clickhouseTestSuccess")}</span>
          <span className="text-xs text-muted-foreground">
            {t("sources.clickhouseTestDetail", {
              version: testState.result.version.trim() || "—",
              database: testState.result.database.trim() || draft.database.trim() || CLICKHOUSE_DEFAULTS.database,
              duration: Math.max(0, Math.round(testState.result.duration_ms)),
            })}
          </span>
          {testState.result.base_url.trim() && (
            <code
              className="ml-auto max-w-64 truncate font-mono text-[11px] text-muted-foreground"
              title={testState.result.base_url}
            >
              {testState.result.base_url.trim()}
            </code>
          )}
        </div>
      )}
      <div className="grid gap-5 sm:grid-cols-2">
        <Field data-invalid={Boolean(errors.database)}>
          <FieldLabel htmlFor="clickhouse-database">{t("sources.clickhouseDatabase")}</FieldLabel>
          <DatabaseCombobox
            id="clickhouse-database"
            value={draft.database}
            onChange={(database) => patch({ database })}
            databases={availableDatabases}
            defaultDatabase={testState.result?.database?.trim() || CLICKHOUSE_DEFAULTS.database}
            loading={schemaQuery.isFetching || testState.testing}
            placeholder={CLICKHOUSE_DEFAULTS.database}
            searchPlaceholder={t("clickhouse.databaseSearchPlaceholder")}
            emptyLabel={t("clickhouse.databaseEmpty")}
            defaultBadgeLabel={t("clickhouse.databaseDefaultBadge")}
            useCustomLabel={(value) => t("clickhouse.databaseUseCustom", { value })}
            clearLabel={t("clickhouse.databaseClear")}
            chooseLabel={t("clickhouse.databaseChoose")}
            systemGroupLabel={t("clickhouse.databaseSystemGroup")}
            aria-invalid={Boolean(errors.database)}
          />
          {err(errors.database) ? (
            <FieldError>{err(errors.database)}</FieldError>
          ) : (
            <FieldDescription>{t("sources.clickhouseDatabaseDesc")}</FieldDescription>
          )}
        </Field>
        <TextField
          id="clickhouse-username"
          label={t("sources.clickhouseUsername")}
          placeholder="default"
          autoComplete="off"
          value={draft.username}
          onChange={(username) => patch({ username })}
          error={err(errors.username)}
          description={t("sources.clickhouseUsernameDesc")}
        />
      </div>
      <Field>
        <FieldLabel htmlFor="clickhouse-password">{t("sources.clickhousePassword")}</FieldLabel>
        <div className="flex gap-2">
          <Input
            id="clickhouse-password"
            type="password"
            autoComplete="new-password"
            placeholder={draft.has_password && !draft.clear_password ? "••••••••" : undefined}
            value={draft.password}
            disabled={draft.clear_password}
            className="bg-card"
            onChange={(e) => patch({ password: e.target.value })}
          />
          {draft.has_password && (
            <Button
              type="button"
              variant={draft.clear_password ? "secondary" : "outline"}
              size="sm"
              className="h-9 shrink-0"
              aria-pressed={draft.clear_password}
              onClick={() =>
                patch(draft.clear_password ? { clear_password: false } : { clear_password: true, password: "" })
              }
            >
              {t("sources.clickhouseClearPassword")}
            </Button>
          )}
        </div>
        {draft.clear_password ? (
          <FieldDescription>{t("sources.clickhouseClearPasswordDesc")}</FieldDescription>
        ) : draft.has_password ? (
          <FieldDescription>{t("sources.clickhousePasswordSaved")}</FieldDescription>
        ) : (
          <FieldDescription>{t("sources.clickhousePasswordDesc")}</FieldDescription>
        )}
        {showEndpointChangedNote && (
          <p role="status" className="flex items-start gap-2 text-sm text-warning">
            <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{t("sources.clickhouseEndpointChangedPassword")}</span>
          </p>
        )}
      </Field>
      <div className="grid gap-5 sm:grid-cols-2">
        <Field data-invalid={Boolean(errors.timeout_sec)}>
          <FieldLabel htmlFor="clickhouse-timeout">{t("sources.clickhouseTimeout")}</FieldLabel>
          <Input
            id="clickhouse-timeout"
            type="number"
            inputMode="numeric"
            min={1}
            max={30}
            step={1}
            className="bg-card tabular-nums"
            aria-invalid={Boolean(errors.timeout_sec)}
            value={Number.isFinite(draft.timeout_sec) ? draft.timeout_sec : ""}
            onChange={(e) => patch({ timeout_sec: e.target.value === "" ? Number.NaN : Number(e.target.value) })}
          />
          {err(errors.timeout_sec) ? (
            <FieldError>{err(errors.timeout_sec)}</FieldError>
          ) : (
            <FieldDescription>{t("sources.clickhouseTimeoutDesc")}</FieldDescription>
          )}
        </Field>
        <Field data-invalid={Boolean(errors.max_result_rows)}>
          <FieldLabel htmlFor="clickhouse-max-rows">{t("sources.clickhouseMaxRows")}</FieldLabel>
          <Input
            id="clickhouse-max-rows"
            type="number"
            inputMode="numeric"
            min={1}
            max={200}
            step={1}
            className="bg-card tabular-nums"
            aria-invalid={Boolean(errors.max_result_rows)}
            value={Number.isFinite(draft.max_result_rows) ? draft.max_result_rows : ""}
            onChange={(e) => patch({ max_result_rows: e.target.value === "" ? Number.NaN : Number(e.target.value) })}
          />
          {err(errors.max_result_rows) ? (
            <FieldError>{err(errors.max_result_rows)}</FieldError>
          ) : (
            <FieldDescription>{t("sources.clickhouseMaxRowsDesc")}</FieldDescription>
          )}
        </Field>
      </div>
    </div>
  );
}

/** Structured fields for each source schema. Exported so tests can assert there is no raw JSON editor. */
export function SourceConfigFields({
  draft,
  onChange,
  webhookBaseUrl,
  errors = {},
  discoverMqtt,
  mqttInitialState,
  discoverFrigate,
  frigateDiscoveryInitialState,
  testPrometheus,
  prometheusTestInitialState,
  testClickHouse,
  clickHouseTestInitialState,
  sourceId,
  savedBaseUrl,
}: {
  draft: SourceConfigDraft;
  onChange: (draft: SourceConfigDraft) => void;
  webhookBaseUrl: string;
  errors?: SourceConfigIssues;
  discoverMqtt?: (input: FrigateMqttDiscoverInput) => Promise<MqttDiscoverResult>;
  mqttInitialState?: Partial<FrigateMqttState>;
  discoverFrigate?: (input: FrigateDiscoverInput) => Promise<FrigateDiscoverResult>;
  frigateDiscoveryInitialState?: Partial<FrigateDiscoveryState>;
  testPrometheus?: (prometheusUrl: string) => Promise<PrometheusTestResult>;
  prometheusTestInitialState?: Partial<PrometheusTestState>;
  testClickHouse?: (input: ClickHouseTestInput) => Promise<ClickHouseTestResult>;
  clickHouseTestInitialState?: Partial<ClickHouseTestState>;
  sourceId?: string;
  savedBaseUrl?: string;
}) {
  const { t } = useI18n();
  const err = (code?: SourceConfigIssueCode) => issueText(t, code);

  if (draft.kind === "alertmanager") {
    return (
      <AlertmanagerConfigFields
        draft={draft}
        onChange={onChange}
        webhookBaseUrl={webhookBaseUrl}
        errors={errors}
        testPrometheus={testPrometheus}
        testInitialState={prometheusTestInitialState}
      />
    );
  }

  if (draft.kind === "frigate") {
    return (
      <FrigateConfigFields
        draft={draft}
        onChange={onChange}
        webhookBaseUrl={webhookBaseUrl}
        errors={errors}
        discoverMqtt={discoverMqtt}
        mqttInitialState={mqttInitialState}
        discoverFrigate={discoverFrigate}
        discoveryInitialState={frigateDiscoveryInitialState}
      />
    );
  }

  if (draft.kind === "clickhouse") {
    return (
      <ClickHouseConfigFields
        draft={draft}
        onChange={onChange}
        errors={errors}
        testClickHouse={testClickHouse}
        testInitialState={clickHouseTestInitialState}
        sourceId={sourceId}
        savedBaseUrl={savedBaseUrl}
      />
    );
  }

  const attributeError = err(errors.attributes);
  return (
    <div className="flex flex-col gap-5">
      <p className="rounded-lg border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
        {t("sources.customNote")}
      </p>
      <TextField
        id="custom-display-name"
        label={t("sources.displayName")}
        placeholder={t("sources.displayNamePlaceholder")}
        value={draft.display_name}
        onChange={(display_name) => onChange({ ...draft, display_name })}
        description={t("sources.displayNameDesc")}
      />
      <div className="grid gap-5 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="custom-default-severity">{t("sources.defaultSeverity")}</FieldLabel>
          <Picker<Severity>
            id="custom-default-severity"
            value={draft.default_severity}
            none={t("sources.defaultSeverityNone")}
            options={SEVERITIES.map((severity) => ({ value: severity, label: t(`severity.${severity}`) }))}
            onChange={(default_severity) => onChange({ ...draft, default_severity })}
          />
          <FieldDescription>{t("sources.defaultSeverityDesc")}</FieldDescription>
        </Field>
        <TextField
          id="custom-correlation-key"
          label={t("sources.correlationKeyField")}
          placeholder="device_id"
          value={draft.correlation_key_field}
          onChange={(correlation_key_field) => onChange({ ...draft, correlation_key_field })}
          description={t("sources.correlationKeyFieldDesc")}
        />
      </div>
      <Field data-invalid={Boolean(attributeError)}>
        <FieldLabel>{t("sources.attributesLabel")}</FieldLabel>
        <div className="flex flex-col gap-2">
          {draft.attributes.map((row, index) => (
            <div key={index} className="flex items-start gap-2">
              <Input
                aria-label={t("sources.attributeKeyAria", { index: index + 1 })}
                placeholder={t("sources.attributeKeyPlaceholder")}
                value={row.key}
                className="bg-card font-mono text-[0.8125rem]"
                onChange={(e) =>
                  onChange({ ...draft, attributes: draft.attributes.map((item, i) => (i === index ? { ...item, key: e.target.value } : item)) })
                }
              />
              <Input
                aria-label={t("sources.attributeValueAria", { index: index + 1 })}
                placeholder={t("sources.attributeValuePlaceholder")}
                value={row.value}
                className="bg-card"
                onChange={(e) =>
                  onChange({ ...draft, attributes: draft.attributes.map((item, i) => (i === index ? { ...item, value: e.target.value } : item)) })
                }
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("sources.removeAttributeAria", { index: index + 1 })}
                title={t("sources.removeAttribute")}
                onClick={() => onChange({ ...draft, attributes: draft.attributes.filter((_, i) => i !== index) })}
              >
                <XIcon />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-fit"
            onClick={() => onChange({ ...draft, attributes: [...draft.attributes, { key: "", value: "" }] })}
          >
            <PlusIcon data-icon="inline-start" />
            {t("sources.addAttribute")}
          </Button>
        </div>
        {attributeError ? <FieldError>{attributeError}</FieldError> : <FieldDescription>{t("sources.attributesDesc")}</FieldDescription>}
      </Field>
    </div>
  );
}


export function sourceSupportsMonitors(sourceType: string): boolean {
  return sourceKindOf(sourceType) === "clickhouse";
}

export function sourceHref(sourceType: string, sourceId: string): string {
  return `/sources/${encodeURIComponent(sourceType)}/${encodeURIComponent(sourceId)}`;
}

export function newMonitorHref(sourceType: string, sourceId: string): string {
  return `${sourceHref(sourceType, sourceId)}/monitors/new`;
}

export function monitorHref(sourceType: string, sourceId: string, monitorId: string): string {
  return `${sourceHref(sourceType, sourceId)}/monitors/${encodeURIComponent(monitorId)}`;
}

function sourceKindIcon(sourceType: string): SourceIconComponent {
  const kind = sourceKindOf(sourceType);
  return SOURCE_CHOICES.find((choice) => choice.kind === kind)?.icon ?? WebhookIcon;
}

function sourceSummaryLine(source: SourceConfig): string {
  const summary = sourceConfigSummary(source.source_type, source.config_json);
  return [summary.primary, summary.detail].filter((part) => Boolean(part && part.trim())).join(" · ");
}

const THRESHOLD_OPS: readonly ClickHouseThresholdOp[] = [">", ">=", "<", "<=", "==", "!="];

const EVAL_MODES: { value: ClickHouseEvalMode; labelKey: TranslationKey; descKey: TranslationKey }[] = [
  { value: "rows", labelKey: "clickhouse.evalModeRows", descKey: "clickhouse.evalModeRowsDesc" },
  { value: "threshold", labelKey: "clickhouse.evalModeThreshold", descKey: "clickhouse.evalModeThresholdDesc" },
];

export interface MonitorAttributeRow {
  key: string;
  value: string;
}

export interface SourceMonitorDraft {
  id: string;
  name: string;
  enabled: boolean;
  interval_sec: number;
  for_consecutive: number;
  clear_after_misses: number;
  severity: Severity;
  title_template: string;
  summary_template: string;
  static_attributes: MonitorAttributeRow[];
  clickhouse: ClickHouseMonitorSpec;
}

const DEFAULT_CLICKHOUSE_SPEC: ClickHouseMonitorSpec = {
  sql: "",
  database_override: "",
  eval_mode: "rows",
  threshold_op: ">",
  threshold_value: 0,
  value_column: "",
  severity_column: "",
  correlation_columns: [],
};

function isThresholdOp(value: unknown): value is ClickHouseThresholdOp {
  return typeof value === "string" && (THRESHOLD_OPS as readonly string[]).includes(value);
}

export function parseClickHouseMonitorSpec(specJson: string): ClickHouseMonitorSpec {
  let raw: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(specJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>;
  } catch {
    raw = {};
  }
  const thresholdValue =
    typeof raw.threshold_value === "number" && Number.isFinite(raw.threshold_value) ? raw.threshold_value : 0;
  return {
    sql: typeof raw.sql === "string" ? raw.sql : "",
    database_override: typeof raw.database_override === "string" ? raw.database_override : "",
    eval_mode: raw.eval_mode === "threshold" ? "threshold" : "rows",
    threshold_op: isThresholdOp(raw.threshold_op) ? raw.threshold_op : ">",
    threshold_value: thresholdValue,
    value_column: typeof raw.value_column === "string" ? raw.value_column : "",
    severity_column: typeof raw.severity_column === "string" ? raw.severity_column : "",
    correlation_columns: Array.isArray(raw.correlation_columns)
      ? raw.correlation_columns.filter((item): item is string => typeof item === "string")
      : [],
  };
}

export function serializeClickHouseMonitorSpec(spec: ClickHouseMonitorSpec): string {
  return JSON.stringify({
    sql: spec.sql.trim(),
    database_override: spec.database_override.trim(),
    eval_mode: spec.eval_mode,
    threshold_op: spec.threshold_op,
    threshold_value: Number.isFinite(spec.threshold_value) ? spec.threshold_value : 0,
    value_column: spec.value_column.trim(),
    severity_column: spec.severity_column.trim(),
    correlation_columns: cleanTags(spec.correlation_columns),
  });
}

export function parseClickHousePreviewPayload(resultJson: string): ClickHousePreviewPayload | null {
  if (!resultJson.trim()) return null;
  try {
    const parsed = JSON.parse(resultJson) as Partial<ClickHousePreviewPayload> | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const columns = Array.isArray(parsed.columns)
      ? parsed.columns.map((col) => ({
          name: typeof col?.name === "string" ? col.name : "",
          type: typeof col?.type === "string" ? col.type : "",
        }))
      : [];
    const rows = Array.isArray(parsed.rows)
      ? parsed.rows.map((row) => (Array.isArray(row) ? row.map((cell) => String(cell ?? "")) : []))
      : [];
    const rowCount = typeof parsed.row_count === "number" && Number.isFinite(parsed.row_count) ? parsed.row_count : rows.length;
    return {
      database: typeof parsed.database === "string" ? parsed.database : "",
      row_count: rowCount,
      total_rows: typeof parsed.total_rows === "number" && Number.isFinite(parsed.total_rows) ? parsed.total_rows : null,
      columns,
      rows,
    };
  } catch {
    return null;
  }
}

export function emptySourceMonitorDraft(): SourceMonitorDraft {
  return {
    id: "",
    name: "",
    enabled: true,
    interval_sec: 60,
    for_consecutive: 1,
    clear_after_misses: 1,
    severity: "High",
    title_template: "",
    summary_template: "",
    static_attributes: [],
    clickhouse: { ...DEFAULT_CLICKHOUSE_SPEC, correlation_columns: [] },
  };
}

export function sourceMonitorDraftOf(monitor: SourceMonitor): SourceMonitorDraft {
  return {
    id: monitor.id,
    name: monitor.name,
    enabled: monitor.enabled,
    interval_sec: monitor.interval_sec,
    for_consecutive: monitor.for_consecutive,
    clear_after_misses: monitor.clear_after_misses,
    severity: monitor.severity,
    title_template: monitor.title_template,
    summary_template: monitor.summary_template,
    static_attributes: Object.entries(monitor.static_attributes).map(([key, value]) => ({ key, value })),
    clickhouse: parseClickHouseMonitorSpec(monitor.spec_json),
  };
}

function monitorStaticAttributes(rows: MonitorAttributeRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    out[key] = row.value.trim();
  }
  return out;
}

export function sourceMonitorInputOf(draft: SourceMonitorDraft, sourceType: string): SourceMonitorInput {
  return {
    id: draft.id.trim(),
    name: draft.name.trim(),
    enabled: draft.enabled,
    interval_sec: Number.isFinite(draft.interval_sec) ? Math.round(draft.interval_sec) : 60,
    for_consecutive: Number.isFinite(draft.for_consecutive) ? Math.round(draft.for_consecutive) : 1,
    clear_after_misses: Number.isFinite(draft.clear_after_misses) ? Math.round(draft.clear_after_misses) : 1,
    severity: draft.severity,
    title_template: draft.title_template.trim(),
    summary_template: draft.summary_template.trim(),
    static_attributes: monitorStaticAttributes(draft.static_attributes),
    spec_json: sourceKindOf(sourceType) === "clickhouse" ? serializeClickHouseMonitorSpec(draft.clickhouse) : "{}",
  };
}

function monitorInputOf(monitor: SourceMonitor): SourceMonitorInput {
  return {
    id: monitor.id,
    name: monitor.name,
    enabled: monitor.enabled,
    interval_sec: monitor.interval_sec,
    for_consecutive: monitor.for_consecutive,
    clear_after_misses: monitor.clear_after_misses,
    severity: monitor.severity,
    title_template: monitor.title_template,
    summary_template: monitor.summary_template,
    static_attributes: { ...monitor.static_attributes },
    spec_json: monitor.spec_json,
  };
}

export function monitorPreviewInputOf(draft: SourceMonitorDraft, sourceType: string): MonitorPreviewInput {
  return {
    id: draft.id.trim() || undefined,
    name: draft.name.trim() || undefined,
    severity: draft.severity,
    title_template: draft.title_template.trim(),
    summary_template: draft.summary_template.trim(),
    static_attributes: monitorStaticAttributes(draft.static_attributes),
    spec_json: sourceKindOf(sourceType) === "clickhouse" ? serializeClickHouseMonitorSpec(draft.clickhouse) : "{}",
  };
}

export function monitorDraftSignature(draft: SourceMonitorDraft, sourceType: string): string {
  return JSON.stringify(monitorPreviewInputOf(draft, sourceType));
}

function monitorFullSignature(draft: SourceMonitorDraft, sourceType: string): string {
  return JSON.stringify(sourceMonitorInputOf(draft, sourceType));
}

export type MonitorFieldErrorCode =
  | "errorNameRequired"
  | "errorIdRequired"
  | "errorIdInvalid"
  | "errorSqlRequired"
  | "errorIntervalInvalid"
  | "errorThresholdInvalid"
  | "errorForConsecutiveInvalid"
  | "errorClearAfterMissesInvalid";

export interface MonitorFieldErrors {
  name?: MonitorFieldErrorCode;
  id?: MonitorFieldErrorCode;
  sql?: MonitorFieldErrorCode;
  interval_sec?: MonitorFieldErrorCode;
  threshold_value?: MonitorFieldErrorCode;
  for_consecutive?: MonitorFieldErrorCode;
  clear_after_misses?: MonitorFieldErrorCode;
}

const RESERVED_MONITOR_IDS = new Set(["new", "preview"]);

export function monitorFieldErrors(draft: SourceMonitorDraft, sourceType: string, isNew: boolean): MonitorFieldErrors {
  const errors: MonitorFieldErrors = {};
  if (!draft.name.trim()) errors.name = "errorNameRequired";
  if (isNew) {
    const id = draft.id.trim();
    if (!id) errors.id = "errorIdRequired";
    else if (
      id.length > 64 ||
      !/^[A-Za-z0-9_-]{1,64}$/.test(id) ||
      RESERVED_MONITOR_IDS.has(id.toLowerCase())
    ) {
      errors.id = "errorIdInvalid";
    }
  }
  if (sourceKindOf(sourceType) === "clickhouse") {
    if (!draft.clickhouse.sql.trim()) errors.sql = "errorSqlRequired";
    if (draft.clickhouse.eval_mode === "threshold" && !Number.isFinite(draft.clickhouse.threshold_value)) {
      errors.threshold_value = "errorThresholdInvalid";
    }
  }
  if (!Number.isFinite(draft.interval_sec) || draft.interval_sec < 10 || draft.interval_sec > 86_400) {
    errors.interval_sec = "errorIntervalInvalid";
  }
  if (!Number.isFinite(draft.for_consecutive) || draft.for_consecutive < 1 || draft.for_consecutive > 100) {
    errors.for_consecutive = "errorForConsecutiveInvalid";
  }
  if (!Number.isFinite(draft.clear_after_misses) || draft.clear_after_misses < 1 || draft.clear_after_misses > 100) {
    errors.clear_after_misses = "errorClearAfterMissesInvalid";
  }
  return errors;
}

function monitorFieldErrorText(t: ReturnType<typeof useI18n>["t"], code?: MonitorFieldErrorCode): string | undefined {
  switch (code) {
    case "errorNameRequired":
      return t("clickhouse.errorNameRequired");
    case "errorIdRequired":
      return t("clickhouse.errorIdRequired");
    case "errorIdInvalid":
      return t("clickhouse.errorIdInvalid");
    case "errorSqlRequired":
      return t("clickhouse.errorSqlRequired");
    case "errorIntervalInvalid":
      return t("clickhouse.errorIntervalInvalid");
    case "errorThresholdInvalid":
      return t("clickhouse.errorThresholdInvalid");
    case "errorForConsecutiveInvalid":
      return t("clickhouse.errorForConsecutiveInvalid");
    case "errorClearAfterMissesInvalid":
      return t("clickhouse.errorClearAfterMissesInvalid");
    default:
      return undefined;
  }
}

export interface MonitorPreviewState {
  result: MonitorPreviewResult | null;
  error: string;
  running: boolean;
  requestId: number;
  signature: string | null;
}

export const MONITOR_PREVIEW_INITIAL_STATE: MonitorPreviewState = {
  result: null,
  error: "",
  running: false,
  requestId: 0,
  signature: null,
};

export type MonitorPreviewAction =
  | { type: "edited" }
  | { type: "started"; requestId: number }
  | { type: "succeeded"; result: MonitorPreviewResult; requestId: number; signature: string }
  | { type: "failed"; message: string; requestId: number; signature: string };

export function monitorPreviewReducer(state: MonitorPreviewState, action: MonitorPreviewAction): MonitorPreviewState {
  switch (action.type) {
    case "edited":
      return { ...state, requestId: state.requestId + 1, running: false };
    case "started":
      return { ...state, requestId: action.requestId, running: true, error: "" };
    case "succeeded":
      if (action.requestId !== state.requestId) return state;
      return { ...state, running: false, error: "", result: action.result, signature: action.signature };
    case "failed":
      if (action.requestId !== state.requestId) return state;
      return { ...state, running: false, result: null, error: action.message, signature: action.signature };
  }
}

/** Runs a monitor dry-run preview and maps HTTP errors and `{ ok: false }` answers inline. */
export async function runMonitorPreview(
  preview: (input: MonitorPreviewInput) => Promise<MonitorPreviewResult>,
  input: MonitorPreviewInput,
  fallbackError: string,
  requestId: number,
  signature: string,
): Promise<MonitorPreviewAction> {
  try {
    const result = await preview(input);
    if (!result.ok) return { type: "failed", message: result.error.trim() || fallbackError, requestId, signature };
    return { type: "succeeded", result, requestId, signature };
  } catch (error) {
    const message = error instanceof Error ? error.message.trim() : "";
    return { type: "failed", message: message || fallbackError, requestId, signature };
  }
}

function severityBadgeVariant(severity: string): "info" | "warning" | "high" | "critical" | "secondary" {
  switch (severity.trim().toLowerCase()) {
    case "info":
      return "info";
    case "warning":
      return "warning";
    case "high":
      return "high";
    case "critical":
      return "critical";
    default:
      return "secondary";
  }
}

const NUMERIC_CELL = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

function isNumericCell(value: string): boolean {
  const trimmed = value.trim();
  return trimmed !== "" && NUMERIC_CELL.test(trimmed);
}

function previewColumns(columns: ClickHouseColumn[], rows: string[][]): ClickHouseColumn[] {
  const count = Math.max(columns.length, ...rows.map((row) => row.length), 0);
  return Array.from({ length: count }, (_, index) => columns[index] ?? { name: `#${index + 1}`, type: "" });
}

/** Scrollable ClickHouse preview result grid with column types, zebra striping and right-aligned numbers. */
function ClickHouseResultTable({ columns, rows }: { columns: ClickHouseColumn[]; rows: string[][] }) {
  const headers = previewColumns(columns, rows);
  return (
    <div className="max-h-80 overflow-auto rounded-md border bg-card">
      <table data-clickhouse-preview-table className="w-full border-separate border-spacing-0 text-left">
        <thead>
          <tr>
            {headers.map((column, index) => (
              <th
                key={`${column.name}:${index}`}
                scope="col"
                className="sticky top-0 z-10 border-b bg-muted/90 px-3 py-2 align-bottom whitespace-nowrap backdrop-blur"
              >
                <span className="block font-mono text-[11px] font-semibold text-foreground">
                  {column.name || `#${index + 1}`}
                </span>
                {column.type && (
                  <span className="block font-mono text-[10px] font-normal text-muted-foreground">{column.type}</span>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex} className={cn("transition-colors hover:bg-muted/40", rowIndex % 2 === 1 && "bg-muted/20")}>
              {headers.map((_, cellIndex) => {
                const value = row[cellIndex] ?? "";
                const numeric = isNumericCell(value);
                return (
                  <td
                    key={cellIndex}
                    title={value}
                    className={cn(
                      "border-t border-border/60 px-3 py-1.5 align-top font-mono text-xs whitespace-nowrap",
                      numeric ? "text-right tabular-nums" : "text-left",
                    )}
                  >
                    {value.trim() === "" ? (
                      <span className="text-muted-foreground">—</span>
                    ) : (
                      <span className="inline-block max-w-64 truncate align-bottom">{value}</span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Rich monitor preview body: status summary bar, sample signals, and parsed data table. */
export function MonitorPreviewSummary({ result }: { result: MonitorPreviewResult }) {
  const { t } = useI18n();
  const payload = useMemo(() => parseClickHousePreviewPayload(result.result_json), [result.result_json]);
  const rows = payload?.rows ?? [];
  const columns = payload?.columns ?? [];
  const rowCount = payload?.row_count ?? rows.length;
  const totalRows = payload?.total_rows ?? null;

  return (
    <div role="status" className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/25 px-3.5 py-2.5">
        <Badge variant={result.would_fire ? "critical" : "secondary"} className="gap-1.5">
          {result.would_fire ? `${t("clickhouse.previewWouldFire")} (${result.match_count})` : t("clickhouse.previewNoFire")}
        </Badge>
        <span className="text-xs text-muted-foreground tabular-nums">
          {t("clickhouse.previewFiringCount")}:{" "}
          <span className="font-mono font-medium text-foreground">{result.match_count}</span>
        </span>
        <span aria-hidden="true" className="text-muted-foreground/50">·</span>
        <span className="font-mono text-xs text-muted-foreground tabular-nums">
          {Math.max(0, Math.round(result.duration_ms))} ms
        </span>
        {payload?.database && (
          <>
            <span aria-hidden="true" className="text-muted-foreground/50">·</span>
            <Badge variant="outline" className="font-mono text-[10px]">
              {payload.database}
            </Badge>
          </>
        )}
        {result.truncated && (
          <Badge variant="warning" className="ml-auto text-[10px] tracking-wide uppercase">
            {t("clickhouse.contextTruncatedShort")}
          </Badge>
        )}
      </div>

      {result.truncated && (
        <p className="-mt-2 text-xs text-muted-foreground">
          {t("clickhouse.previewTruncated", { count: rows.length })}
        </p>
      )}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {t("monitors.previewSignalsHeading")}
          </h3>
          {result.sample_signals.length > 0 && (
            <span className="text-xs text-muted-foreground tabular-nums">
              {result.sample_signals.length}
            </span>
          )}
        </div>
        {result.sample_signals.length === 0 ? (
          <p className="rounded-md border border-dashed bg-muted/20 px-3.5 py-3 text-xs text-muted-foreground">
            {t("clickhouse.previewNoSignals")}
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {result.sample_signals.map((signal, index) => (
              <li
                key={`${signal.correlation_key}:${index}`}
                className="flex flex-col gap-1.5 rounded-lg border bg-card px-3.5 py-3 shadow-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={severityBadgeVariant(signal.severity)}>{signal.severity}</Badge>
                  <span className="min-w-0 flex-1 text-sm font-medium">{signal.title}</span>
                </div>
                {signal.summary && <p className="text-xs/5 text-muted-foreground">{signal.summary}</p>}
                <code className="w-fit rounded bg-muted/60 px-1.5 py-0.5 font-mono text-[11px] break-all text-muted-foreground">
                  {signal.correlation_key}
                </code>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {t("monitors.previewDataHeading")}
          </h3>
          <span className="text-xs text-muted-foreground tabular-nums">
            {totalRows !== null && totalRows > rowCount
              ? `${rowCount} / ${totalRows}`
              : t("clickhouse.previewRows", { count: rowCount })}
          </span>
        </div>
        {rows.length === 0 ? (
          <p className="rounded-md border border-dashed bg-muted/20 px-3.5 py-6 text-center text-sm text-muted-foreground">
            {t("clickhouse.previewEmpty")}
          </p>
        ) : (
          <ClickHouseResultTable columns={columns} rows={rows} />
        )}
      </div>
    </div>
  );
}

function MonitorNumberField({
  id,
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  error,
  description,
}: {
  id: string;
  label: string;
  value: number;
  onChange: (value: number) => void;
  min?: number;
  max?: number;
  step?: number | "any";
  error?: string;
  description?: string;
}) {
  return (
    <Field data-invalid={Boolean(error)}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Input
        id={id}
        type="number"
        inputMode={step === "any" ? "decimal" : "numeric"}
        min={min}
        max={max}
        step={step}
        className="bg-card tabular-nums"
        aria-invalid={Boolean(error)}
        value={Number.isFinite(value) ? value : ""}
        onChange={(event) => onChange(event.target.value === "" ? Number.NaN : Number(event.target.value))}
      />
      {error ? <FieldError>{error}</FieldError> : description ? <FieldDescription>{description}</FieldDescription> : null}
    </Field>
  );
}

function ClickHouseMonitorSpecFields({
  spec,
  errors,
  columnSuggestions,
  schema,
  databases = [],
  schemaLoading = false,
  defaultDatabase,
  onChange,
  onRunShortcut,
}: {
  spec: ClickHouseMonitorSpec;
  errors: MonitorFieldErrors;
  columnSuggestions?: string[];
  schema?: ClickHouseSchemaResult | null;
  databases?: string[];
  schemaLoading?: boolean;
  defaultDatabase?: string;
  onChange: (patch: Partial<ClickHouseMonitorSpec>) => void;
  onRunShortcut?: () => void;
}) {
  const { t } = useI18n();
  const err = (code?: MonitorFieldErrorCode) => monitorFieldErrorText(t, code);

  return (
    <div className="flex flex-col gap-5">
      <Field data-invalid={Boolean(errors.sql)}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FieldLabel htmlFor="monitor-sql">{t("clickhouse.sql")}</FieldLabel>
          <div className="flex flex-wrap items-center gap-2">
            {schemaLoading ? (
              <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                <Loader2Icon className="size-3 animate-spin" aria-hidden="true" />
                {t("clickhouse.schemaLoading")}
              </span>
            ) : schema?.ok ? (
              <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                <DatabaseIcon className="size-3" aria-hidden="true" />
                {t("clickhouse.schemaLoaded", { tables: schema.tables.length, database: schema.database })}
              </span>
            ) : null}
            <kbd className="rounded border bg-muted/60 px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground">
              {t("monitors.runShortcutHint")}
            </kbd>
          </div>
        </div>
        <CodeEditor
          id="monitor-sql"
          language="sql"
          schema={schema}
          value={spec.sql}
          onChange={(sql) => onChange({ sql })}
          onRunShortcut={onRunShortcut}
          minRows={8}
          placeholder={t("clickhouse.sqlPlaceholder")}
          aria-invalid={Boolean(errors.sql)}
        />
        {err(errors.sql) ? (
          <FieldError>{err(errors.sql)}</FieldError>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
            <FieldDescription>{t("clickhouse.sqlDesc")}</FieldDescription>
            <span className="text-[11px] text-muted-foreground/80">{t("clickhouse.sqlAutocompleteHint")}</span>
          </div>
        )}
      </Field>

      <Field>
        <FieldLabel htmlFor="monitor-database-override">{t("clickhouse.databaseOverride")}</FieldLabel>
        <DatabaseCombobox
          id="monitor-database-override"
          value={spec.database_override}
          onChange={(database_override) => onChange({ database_override })}
          databases={databases}
          defaultDatabase={defaultDatabase}
          allowClear
          clearLabel={t("clickhouse.databaseClear")}
          loading={schemaLoading}
          placeholder={defaultDatabase || t("clickhouse.databaseOverridePlaceholder")}
          searchPlaceholder={t("clickhouse.databaseSearchPlaceholder")}
          emptyLabel={t("clickhouse.databaseEmpty")}
          defaultBadgeLabel={t("clickhouse.databaseDefaultBadge")}
          useCustomLabel={(value) => t("clickhouse.databaseUseCustom", { value })}
          chooseLabel={t("clickhouse.databaseChoose")}
          systemGroupLabel={t("clickhouse.databaseSystemGroup")}
        />
        <FieldDescription>{t("clickhouse.databaseOverrideDesc")}</FieldDescription>
      </Field>

      <div className="flex flex-col gap-4 rounded-lg border bg-muted/20 p-4">
        <Field>
          <FieldLabel>{t("clickhouse.evalMode")}</FieldLabel>
          <div role="radiogroup" aria-label={t("clickhouse.evalMode")} className="grid gap-2 sm:grid-cols-2">
            {EVAL_MODES.map(({ value, labelKey, descKey }) => {
              const selected = spec.eval_mode === value;
              return (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() => onChange({ eval_mode: value })}
                  className={cn(
                    "flex flex-col items-start gap-1 rounded-lg border bg-card p-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                    selected ? "border-primary/50 bg-accent/60 ring-1 ring-primary/25" : "hover:bg-muted/50",
                  )}
                >
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <span
                      className={cn(
                        "grid size-4 shrink-0 place-items-center rounded-full border",
                        selected ? "border-primary" : "border-muted-foreground/40",
                      )}
                      aria-hidden="true"
                    >
                      {selected && <span className="size-2 rounded-full bg-primary" />}
                    </span>
                    {t(labelKey)}
                  </span>
                  <span className="text-xs text-muted-foreground">{t(descKey)}</span>
                </button>
              );
            })}
          </div>
          <FieldDescription>{t("clickhouse.evalModeDesc")}</FieldDescription>
        </Field>

        {spec.eval_mode === "threshold" && (
          <div className="grid gap-4 border-t pt-4 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="monitor-threshold-op">{t("clickhouse.thresholdOp")}</FieldLabel>
              <Picker<ClickHouseThresholdOp>
                id="monitor-threshold-op"
                value={spec.threshold_op}
                options={THRESHOLD_OPS.map((op) => ({
                  value: op,
                  label: <span className="font-mono">{op}</span>,
                }))}
                onChange={(threshold_op) => onChange({ threshold_op })}
              />
              <FieldDescription>{t("clickhouse.thresholdOpDesc")}</FieldDescription>
            </Field>
            <MonitorNumberField
              id="monitor-threshold-value"
              label={t("clickhouse.thresholdValue")}
              value={spec.threshold_value}
              step="any"
              onChange={(threshold_value) => onChange({ threshold_value })}
              error={err(errors.threshold_value)}
              description={t("clickhouse.thresholdValueDesc")}
            />
            <div className="sm:col-span-2">
              <TextField
                id="monitor-value-column"
                label={t("clickhouse.valueColumn")}
                placeholder="error_rate"
                mono
                value={spec.value_column}
                onChange={(value_column) => onChange({ value_column })}
                description={t("clickhouse.valueColumnDesc")}
              />
            </div>
          </div>
        )}
      </div>

      <div className="grid gap-5 sm:grid-cols-2">
        <TagListField
          id="monitor-correlation-columns"
          label={t("clickhouse.correlationColumns")}
          description={t("clickhouse.correlationColumnsDesc")}
          values={spec.correlation_columns}
          onChange={(correlation_columns) => onChange({ correlation_columns })}
          placeholder={t("clickhouse.correlationColumnsPlaceholder")}
          suggestions={columnSuggestions}
        />
        <TextField
          id="monitor-severity-column"
          label={t("clickhouse.severityColumn")}
          placeholder="severity"
          mono
          value={spec.severity_column}
          onChange={(severity_column) => onChange({ severity_column })}
          description={t("clickhouse.severityColumnDesc")}
        />
      </div>
    </div>
  );
}

function monitorEvalBadgeLabel(t: ReturnType<typeof useI18n>["t"], monitor: SourceMonitor): string {
  if (sourceKindOf(monitor.source_type) !== "clickhouse") return sourceLabel(monitor.source_type);
  const spec = parseClickHouseMonitorSpec(monitor.spec_json);
  if (spec.eval_mode === "rows") return t("clickhouse.evalModeRows");
  const valuePart = spec.value_column.trim() ? ` · ${spec.value_column.trim()}` : "";
  return `${t("clickhouse.evalModeThreshold")} ${spec.threshold_op} ${spec.threshold_value}${valuePart}`;
}

export interface SourceMonitorEditorProps {
  sourceType: string;
  sourceId: string;
  initial: SourceMonitor | null;
  save: (input: SourceMonitorInput, isNew: boolean) => Promise<unknown> | unknown;
  remove?: () => Promise<unknown> | unknown;
  preview?: (input: MonitorPreviewInput) => Promise<MonitorPreviewResult>;
  saving?: boolean;
  deleting?: boolean;
  previewInitialState?: Partial<MonitorPreviewState>;
  defaultAutoPreview?: boolean;
  schema?: ClickHouseSchemaResult | null;
}

export function SourceMonitorEditor({
  sourceType,
  sourceId,
  initial,
  save,
  remove,
  preview,
  saving = false,
  deleting = false,
  previewInitialState,
  defaultAutoPreview,
  schema,
}: SourceMonitorEditorProps) {
  const { locale, t } = useI18n();
  const isNew = initial === null;
  const baseline = useMemo(
    () => (initial ? sourceMonitorDraftOf(initial) : emptySourceMonitorDraft()),
    [initial],
  );
  const [draft, setDraft] = useState<SourceMonitorDraft>(baseline);
  const [submitted, setSubmitted] = useState(false);
  const [idTouched, setIdTouched] = useState(!isNew);
  const [autoPreview, setAutoPreview] = useState(defaultAutoPreview ?? !isNew);
  const [previewState, dispatchPreview] = useReducer(
    monitorPreviewReducer,
    previewInitialState ?? {},
    (partial) => ({ ...MONITOR_PREVIEW_INITIAL_STATE, ...partial }),
  );
  const previewIdRef = useRef(previewInitialState?.requestId ?? MONITOR_PREVIEW_INITIAL_STATE.requestId);
  const previewRunningRef = useRef(previewState.running);
  previewRunningRef.current = previewState.running;
  const previewFnRef = useRef(preview);
  previewFnRef.current = preview;
  const hasPreview = Boolean(preview);
  const initialPreviewRanRef = useRef(false);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const isClickHouse = sourceKindOf(sourceType) === "clickhouse";
  const lastDatabasesSourceRef = useRef(sourceId);
  const lastDatabasesRef = useRef<string[]>([]);
  if (lastDatabasesSourceRef.current !== sourceId) {
    lastDatabasesSourceRef.current = sourceId;
    lastDatabasesRef.current = [];
  }
  const rawDatabaseOverride = draft.clickhouse.database_override.trim();
  const [debouncedDatabaseOverride, setDebouncedDatabaseOverride] = useState(rawDatabaseOverride);
  useEffect(() => {
    if (!rawDatabaseOverride || lastDatabasesRef.current.includes(rawDatabaseOverride)) {
      setDebouncedDatabaseOverride(rawDatabaseOverride);
      return;
    }
    const timer = window.setTimeout(() => {
      setDebouncedDatabaseOverride(rawDatabaseOverride);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [rawDatabaseOverride, sourceId]);
  const schemaQuery = useClickHouseSchema(
    isClickHouse ? sourceId : "",
    isClickHouse ? debouncedDatabaseOverride || undefined : undefined,
    isClickHouse && schema === undefined,
  );
  const activeSchema = schema !== undefined ? schema : (schemaQuery.data ?? null);
  const schemaLoading = isClickHouse && schema === undefined && schemaQuery.isFetching;
  const knownDatabases = useMemo(() => {
    const incoming = activeSchema?.databases ?? [];
    if (incoming.length > 0) {
      const merged = mergeUniqueStrings(incoming, activeSchema?.database ? [activeSchema.database] : undefined);
      lastDatabasesRef.current = merged;
      return merged;
    }
    if (activeSchema?.database?.trim()) {
      return mergeUniqueStrings(lastDatabasesRef.current, [activeSchema.database]);
    }
    return lastDatabasesRef.current;
  }, [activeSchema]);
  const sourcesQuery = useSources();
  const sourceDefaultDatabase = useMemo(() => {
    const current = (sourcesQuery.data ?? []).find(
      (item) => item.source_type === sourceType && item.source_id === sourceId,
    );
    if (current) {
      const parsed = parseSourceConfig(current.source_type, current.config_json);
      if (parsed.kind === "clickhouse" && parsed.database.trim()) {
        return parsed.database.trim();
      }
    }
    return activeSchema?.database?.trim() || CLICKHOUSE_DEFAULTS.database;
  }, [sourcesQuery.data, sourceType, sourceId, activeSchema?.database]);
  const effectiveSchema = useMemo<ClickHouseSchemaResult | null>(() => {
    if (!activeSchema) {
      return knownDatabases.length > 0
        ? {
            ok: false,
            source_id: sourceId,
            database: sourceDefaultDatabase,
            databases: knownDatabases,
            tables: [],
            functions: [],
            truncated: false,
            duration_ms: 0,
            error: "",
          }
        : null;
    }
    if (activeSchema.databases.length > 0 || knownDatabases.length === 0) return activeSchema;
    return { ...activeSchema, databases: knownDatabases };
  }, [activeSchema, knownDatabases, sourceId, sourceDefaultDatabase]);
  const errors = monitorFieldErrors(draft, sourceType, isNew);
  const hasErrors = Object.keys(errors).length > 0;
  const dirty = monitorFullSignature(draft, sourceType) !== monitorFullSignature(baseline, sourceType);
  const currentSignature = monitorDraftSignature(draft, sourceType);
  const currentSignatureRef = useRef(currentSignature);
  currentSignatureRef.current = currentSignature;
  const lastTriggeredSignatureRef = useRef<string | null>(
    previewInitialState?.signature ??
      (previewInitialState?.result || previewInitialState?.error ? currentSignature : null),
  );
  const hasSql = !isClickHouse || Boolean(draft.clickhouse.sql.trim());
  const canPreview = Boolean(hasPreview && hasSql && !previewState.running);
  const previewIsStale =
    Boolean(previewState.result) &&
    previewState.signature !== null &&
    previewState.signature !== currentSignature;
  const columnSuggestions = useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    const push = (raw?: string) => {
      const name = raw?.trim();
      if (!name || seen.has(name)) return;
      seen.add(name);
      out.push(name);
    };
    const payload = previewState.result ? parseClickHousePreviewPayload(previewState.result.result_json) : null;
    for (const column of payload?.columns ?? []) push(column.name);

    const tables = activeSchema?.tables ?? [];
    if (tables.length > 0) {
      const referenced = referencedSqlTableNames(draft.clickhouse.sql);
      const matched = referenced.size > 0 ? tables.filter((table) => referenced.has(table.name)) : [];
      const selected = matched.length > 0 ? matched : tables;
      for (const table of selected) {
        for (const column of table.columns) push(column.name);
      }
    }
    return out.length > 0 ? out : undefined;
  }, [previewState.result, activeSchema, draft.clickhouse.sql]);

  const patch = (partial: Partial<SourceMonitorDraft>) => {
    const previous = draftRef.current;
    const next = { ...previous, ...partial };
    if (monitorDraftSignature(next, sourceType) !== monitorDraftSignature(previous, sourceType)) {
      previewIdRef.current += 1;
      previewRunningRef.current = false;
      dispatchPreview({ type: "edited" });
    }
    draftRef.current = next;
    setDraft(next);
  };

  const patchClickHouse = (partial: Partial<ClickHouseMonitorSpec>) => {
    const previous = draftRef.current;
    const next = { ...previous, clickhouse: { ...previous.clickhouse, ...partial } };
    previewIdRef.current += 1;
    previewRunningRef.current = false;
    dispatchPreview({ type: "edited" });
    draftRef.current = next;
    setDraft(next);
  };

  const changeName = (name: string) => {
    if (isNew && !idTouched) patch({ name, id: slugify(name) });
    else patch({ name });
  };

  const changeId = (id: string) => {
    setIdTouched(true);
    patch({ id });
  };

  const runPreviewNow = () => {
    const fn = previewFnRef.current;
    if (!fn || previewRunningRef.current) return;
    const activeDraft = draftRef.current;
    if (isClickHouse && !activeDraft.clickhouse.sql.trim()) return;
    previewIdRef.current += 1;
    const requestId = previewIdRef.current;
    const signature = monitorDraftSignature(activeDraft, sourceType);
    lastTriggeredSignatureRef.current = signature;
    previewRunningRef.current = true;
    dispatchPreview({ type: "started", requestId });
    void runMonitorPreview(
      fn,
      monitorPreviewInputOf(activeDraft, sourceType),
      t("clickhouse.previewFailed"),
      requestId,
      signature,
    ).then((action) => {
      if (requestId === previewIdRef.current) {
        previewRunningRef.current = false;
      }
      if (signature !== currentSignatureRef.current) return;
      dispatchPreview(action);
    });
  };

  // Run an initial live preview when opening an existing monitor with a query.
  useEffect(() => {
    if (initialPreviewRanRef.current) return;
    if (!isNew && hasPreview && hasSql && !previewInitialState?.result && !previewInitialState?.error) {
      initialPreviewRanRef.current = true;
      runPreviewNow();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Debounce auto-preview when toggled on and preview-relevant fields change.
  useEffect(() => {
    if (!autoPreview || !hasPreview || !hasSql) return;
    if (currentSignature === lastTriggeredSignatureRef.current) return;
    const timer = window.setTimeout(() => {
      runPreviewNow();
    }, 800);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoPreview, currentSignature, hasSql, hasPreview]);

  const submit = () => {
    setSubmitted(true);
    if (hasErrors) return;
    void Promise.resolve()
      .then(() => save(sourceMonitorInputOf(draft, sourceType), isNew))
      .catch(() => {});
  };

  const err = (code?: MonitorFieldErrorCode) => monitorFieldErrorText(t, code);

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="flex flex-col gap-6"
    >
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2.5">
            <span>{isNew ? t("monitors.newTitle") : initial.name}</span>
            {!isNew && (
              <Badge variant="outline" className="font-mono text-xs font-normal">
                {initial.id}
              </Badge>
            )}
            {!isNew && initial.active_alerts > 0 && (
              <Badge variant="critical">
                {t("clickhouse.activeAlerts", { count: initial.active_alerts })}
              </Badge>
            )}
          </span>
        }
        description={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
            <span>{sourceLabel(sourceType, locale)}</span>
            <span aria-hidden="true">·</span>
            <code className="font-mono text-xs">{sourceId}</code>
            {!isNew && initial.last_run_at_ms > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span>
                  <TimeAgo ms={initial.last_run_at_ms} />
                </span>
              </>
            )}
          </span>
        }
      >
        {!isNew && remove && (
          <ConfirmButton
            scope="config:write"
            type="button"
            variant="ghost"
            className="text-destructive"
            icon={Trash2Icon}
            label={t("common.delete")}
            title={t("monitors.deleteTitle", { name: initial.name })}
            description={<p>{t("monitors.deleteDesc")}</p>}
            confirm={t("monitors.deleteConfirm")}
            pending={deleting}
            onConfirm={() => void remove()}
          />
        )}
        <CommandButton scope="config:write" type="submit" pending={saving} disabled={!dirty && !isNew}>
          {t("monitors.saveMonitor")}
        </CommandButton>
      </PageHeader>

      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-5">
          <Panel className="p-5">
            <FieldGroup>
              <div className="grid gap-5 sm:grid-cols-2">
                <TextField
                  id="monitor-name"
                  label={t("clickhouse.name")}
                  value={draft.name}
                  placeholder={t("clickhouse.namePlaceholder")}
                  onChange={changeName}
                  autoFocus={isNew}
                  error={submitted ? err(errors.name) : undefined}
                  description={t("clickhouse.nameDesc")}
                />
                <Field data-invalid={Boolean(submitted && errors.id)}>
                  <FieldLabel htmlFor="monitor-id">{t("clickhouse.slug")}</FieldLabel>
                  <Input
                    id="monitor-id"
                    value={draft.id}
                    placeholder={t("clickhouse.slugPlaceholder")}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={!isNew}
                    aria-invalid={Boolean(submitted && errors.id)}
                    className="bg-card font-mono text-[0.8125rem] disabled:opacity-70"
                    onChange={(event) => changeId(event.target.value)}
                  />
                  {submitted && err(errors.id) ? (
                    <FieldError>{err(errors.id)}</FieldError>
                  ) : (
                    <FieldDescription>{t("clickhouse.slugDesc")}</FieldDescription>
                  )}
                </Field>
              </div>
              <SwitchField
                id="monitor-enabled"
                label={t("clickhouse.enabled")}
                description={t("clickhouse.enabledDesc")}
                checked={draft.enabled}
                onChange={(enabled) => patch({ enabled })}
              />
            </FieldGroup>
          </Panel>

          {isClickHouse && (
            <Panel className="p-5">
              <div className="mb-4 flex flex-col gap-0.5">
                <h2 className="text-sm font-semibold">{t("monitors.specSection")}</h2>
              </div>
              <ClickHouseMonitorSpecFields
                spec={draft.clickhouse}
                errors={submitted ? errors : {}}
                columnSuggestions={columnSuggestions}
                schema={effectiveSchema}
                databases={knownDatabases}
                schemaLoading={schemaLoading}
                defaultDatabase={sourceDefaultDatabase}
                onChange={patchClickHouse}
                onRunShortcut={runPreviewNow}
              />
            </Panel>
          )}

          <Panel className="p-5">
            <h2 className="mb-4 text-sm font-semibold">{t("monitors.scheduleSection")}</h2>
            <div className="grid gap-5 sm:grid-cols-3">
              <MonitorNumberField
                id="monitor-interval"
                label={t("clickhouse.intervalSec")}
                value={draft.interval_sec}
                min={10}
                max={86_400}
                onChange={(interval_sec) => patch({ interval_sec })}
                error={submitted ? err(errors.interval_sec) : undefined}
                description={t("clickhouse.intervalDesc")}
              />
              <MonitorNumberField
                id="monitor-for-consecutive"
                label={t("clickhouse.forConsecutive")}
                value={draft.for_consecutive}
                min={1}
                max={100}
                onChange={(for_consecutive) => patch({ for_consecutive })}
                error={submitted ? err(errors.for_consecutive) : undefined}
                description={t("clickhouse.forConsecutiveDesc")}
              />
              <MonitorNumberField
                id="monitor-clear-after-misses"
                label={t("clickhouse.clearAfterMisses")}
                value={draft.clear_after_misses}
                min={1}
                max={100}
                onChange={(clear_after_misses) => patch({ clear_after_misses })}
                error={submitted ? err(errors.clear_after_misses) : undefined}
                description={t("clickhouse.clearAfterMissesDesc")}
              />
            </div>
          </Panel>

          <Panel className="p-5">
            <h2 className="mb-4 text-sm font-semibold">{t("monitors.alertSection")}</h2>
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="monitor-severity">{t("clickhouse.severity")}</FieldLabel>
                <Picker<Severity>
                  id="monitor-severity"
                  value={draft.severity}
                  options={SEVERITIES.map((severity) => ({ value: severity, label: t(`severity.${severity}`) }))}
                  onChange={(severity) => patch({ severity })}
                />
                <FieldDescription>{t("clickhouse.severityDesc")}</FieldDescription>
              </Field>
              <TextField
                id="monitor-title-template"
                label={t("clickhouse.titleTemplate")}
                placeholder={t("clickhouse.titleTemplatePlaceholder")}
                mono
                value={draft.title_template}
                onChange={(title_template) => patch({ title_template })}
                description={t("clickhouse.titleTemplateDesc")}
              />
              <TextField
                id="monitor-summary-template"
                label={t("clickhouse.summaryTemplate")}
                placeholder={t("clickhouse.summaryTemplatePlaceholder")}
                multiline={2}
                mono
                value={draft.summary_template}
                onChange={(summary_template) => patch({ summary_template })}
                description={t("clickhouse.summaryTemplateDesc")}
              />
              <p className="-mt-2 text-xs text-muted-foreground">{t("clickhouse.templateHint")}</p>
              <Field>
                <FieldLabel>{t("clickhouse.staticAttributes")}</FieldLabel>
                <div className="flex flex-col gap-2">
                  {draft.static_attributes.map((row, index) => (
                    <div key={index} className="flex items-start gap-2">
                      <Input
                        aria-label={t("sources.attributeKeyAria", { index: index + 1 })}
                        placeholder={t("sources.attributeKeyPlaceholder")}
                        value={row.key}
                        className="bg-card font-mono text-[0.8125rem]"
                        onChange={(event) =>
                          patch({
                            static_attributes: draft.static_attributes.map((item, i) =>
                              i === index ? { ...item, key: event.target.value } : item,
                            ),
                          })
                        }
                      />
                      <Input
                        aria-label={t("sources.attributeValueAria", { index: index + 1 })}
                        placeholder={t("sources.attributeValuePlaceholder")}
                        value={row.value}
                        className="bg-card"
                        onChange={(event) =>
                          patch({
                            static_attributes: draft.static_attributes.map((item, i) =>
                              i === index ? { ...item, value: event.target.value } : item,
                            ),
                          })
                        }
                      />
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t("forms.removeTag", { tag: row.key || String(index + 1) })}
                        title={t("common.delete")}
                        onClick={() => patch({ static_attributes: draft.static_attributes.filter((_, i) => i !== index) })}
                      >
                        <XIcon />
                      </Button>
                    </div>
                  ))}
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="w-fit"
                    onClick={() => patch({ static_attributes: [...draft.static_attributes, { key: "", value: "" }] })}
                  >
                    <PlusIcon data-icon="inline-start" />
                    {t("clickhouse.staticAttributesAdd")}
                  </Button>
                </div>
                <FieldDescription>{t("clickhouse.staticAttributesDesc")}</FieldDescription>
              </Field>
            </FieldGroup>
          </Panel>

          <div className="sticky bottom-0 flex items-center gap-2 border-t bg-background py-4">
            <CommandButton scope="config:write" type="submit" pending={saving} disabled={!dirty && !isNew}>
              {t("monitors.saveMonitor")}
            </CommandButton>
            {dirty && (
              <Button type="button" variant="ghost" onClick={() => { setDraft(baseline); setSubmitted(false); }}>
                {t("common.discardChanges")}
              </Button>
            )}
            <span role="status" className={cn("ml-auto text-sm", submitted && hasErrors ? "text-critical" : "text-muted-foreground")}>
              {submitted && hasErrors ? t("paths.fixProblems") : dirty && !isNew ? t("paths.unsavedChanges") : ""}
            </span>
          </div>
        </div>

        <aside className="min-w-0 xl:sticky xl:top-6">
          <Panel className="flex flex-col overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b bg-muted/25 px-5 py-3.5">
              <div className="min-w-0 flex-1">
                <h2 className="text-sm font-semibold">{t("monitors.livePreviewTitle")}</h2>
                <p className="text-xs text-muted-foreground">{t("monitors.livePreviewDesc")}</p>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label
                  htmlFor="monitor-auto-preview"
                  className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
                >
                  <Switch
                    id="monitor-auto-preview"
                    size="sm"
                    checked={autoPreview}
                    onCheckedChange={setAutoPreview}
                  />
                  <span>{t("monitors.autoPreview")}</span>
                </label>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-8 shrink-0"
                  disabled={!canPreview}
                  aria-busy={previewState.running}
                  onClick={runPreviewNow}
                >
                  {previewState.running ? (
                    <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <PlayIcon className="size-3.5" aria-hidden="true" />
                  )}
                  {previewState.running ? t("clickhouse.previewRunning") : t("monitors.runPreview")}
                </Button>
              </div>
            </div>

            <div className="flex flex-col gap-4 p-5">
              {previewIsStale && !previewState.running && (
                <div
                  role="status"
                  className="flex items-center gap-2 rounded-md border border-warning/30 bg-warning/10 px-3 py-2 text-xs text-foreground"
                >
                  <AlertTriangleIcon className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                  <span>{t("monitors.previewStaleNotice")}</span>
                </div>
              )}

              {previewState.error && (
                <Alert variant="destructive">
                  <AlertTitle>{t("clickhouse.previewError")}</AlertTitle>
                  <AlertDescription>{previewState.error}</AlertDescription>
                </Alert>
              )}

              {previewState.result ? (
                <div className={cn("transition-opacity", previewState.running && "opacity-60")}>
                  <MonitorPreviewSummary result={previewState.result} />
                </div>
              ) : previewState.running ? (
                <div className="flex items-center justify-center gap-2 rounded-lg border border-dashed bg-muted/15 py-14 text-sm text-muted-foreground">
                  <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
                  <span>{t("clickhouse.previewRunning")}</span>
                </div>
              ) : !previewState.error ? (
                <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed bg-muted/15 px-6 py-14 text-center">
                  <p className="text-sm text-muted-foreground">
                    {hasSql ? t("monitors.previewEmptyPrompt") : t("clickhouse.previewNeedSql")}
                  </p>
                </div>
              ) : null}
            </div>
          </Panel>
        </aside>
      </div>
    </form>
  );
}

export function SourceMonitorPage({
  sourceType,
  sourceId,
  monitorId,
}: {
  sourceType: string;
  sourceId: string;
  monitorId?: string;
}) {
  const { locale, t } = useI18n();
  const [, navigate] = useLocation();
  const isNew = !monitorId;
  const monitorQuery = useSourceMonitor(sourceType, sourceId, monitorId ?? "", !isNew);
  const createMonitor = useCreateSourceMonitor(sourceType, sourceId);
  const updateMonitor = useUpdateSourceMonitor(sourceType, sourceId);
  const deleteMonitor = useDeleteSourceMonitor(sourceType, sourceId);
  const previewMonitor = usePreviewSourceMonitor(sourceType, sourceId);
  const backHref = sourceHref(sourceType, sourceId);

  const save = async (input: SourceMonitorInput, creating: boolean) => {
    try {
      const saved = creating
        ? await createMonitor.mutateAsync(input)
        : await updateMonitor.mutateAsync(input);
      toast.success(t("monitors.savedToast"));
      if (creating) navigate(monitorHref(sourceType, sourceId, saved.id), { replace: true });
    } catch (error) {
      toast.error(error instanceof Error && error.message ? error.message : t("clickhouse.loadFailed"));
      throw error;
    }
  };

  const remove = monitorId
    ? async () => {
        try {
          await deleteMonitor.mutateAsync(monitorId);
          toast.success(t("monitors.deletedToast"));
          navigate(backHref);
        } catch (error) {
          toast.error(error instanceof Error && error.message ? error.message : t("clickhouse.loadFailed"));
        }
      }
    : undefined;

  return (
    <div className="mx-auto flex w-full max-w-[88rem] flex-col gap-6 px-4 py-8 pb-0 sm:px-8">
      <Link href={backHref} className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeftIcon className="size-4" />
        <span>
          {sourceLabel(sourceType, locale)} · <span className="font-mono text-xs">{sourceId}</span>
        </span>
      </Link>
      {isNew ? (
        <SourceMonitorEditor
          key={`${sourceType}:${sourceId}:new`}
          sourceType={sourceType}
          sourceId={sourceId}
          initial={null}
          save={save}
          preview={(input) => previewMonitor.mutateAsync(input)}
          saving={createMonitor.isPending}
        />
      ) : (
        <Loaded query={monitorQuery} rows={3}>
          {(monitor) => (
            <SourceMonitorEditor
              key={`${monitor.source_type}:${monitor.source_id}:${monitor.id}:${monitor.updated_at_ms}`}
              sourceType={sourceType}
              sourceId={sourceId}
              initial={monitor}
              save={save}
              remove={remove}
              preview={(input) => previewMonitor.mutateAsync(input)}
              saving={updateMonitor.isPending}
              deleting={deleteMonitor.isPending}
            />
          )}
        </Loaded>
      )}
    </div>
  );
}

function SourceMonitorsTab({ source }: { source: SourceConfig }) {
  const { t } = useI18n();
  const query = useSourceMonitors(source.source_type, source.source_id);
  const updateMonitor = useUpdateSourceMonitor(source.source_type, source.source_id);
  const deleteMonitor = useDeleteSourceMonitor(source.source_type, source.source_id);
  const addHref = newMonitorHref(source.source_type, source.source_id);

  const toggle = (item: SourceMonitor, enabled: boolean) => {
    updateMonitor.mutate(
      { ...monitorInputOf(item), enabled },
      { onError: (error) => toast.error(error.message) },
    );
  };

  const remove = (item: SourceMonitor) => {
    deleteMonitor.mutate(item.id, {
      onSuccess: () => toast.success(t("monitors.deletedToast")),
      onError: (error) => toast.error(error.message),
    });
  };

  const addButton = (
    <Button asChild size="sm">
      <Link href={addHref}>
        <PlusIcon data-icon="inline-start" />
        {t("monitors.addMonitor")}
      </Link>
    </Button>
  );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 className="text-lg font-semibold tracking-[-0.012em]">{t("monitors.title")}</h2>
          <p className="text-sm text-muted-foreground">{t("sources.clickhouseQueriesDesc")}</p>
        </div>
        {addButton}
      </div>
      <Loaded query={query} rows={2}>
        {(monitors) => (
          <Panel className="overflow-hidden">
            {monitors.length === 0 ? (
              <EmptyState title={t("monitors.emptyTitle")} action={addButton}>
                {t("monitors.emptyDesc")}
              </EmptyState>
            ) : (
              <ul className="divide-y">
                {monitors.map((item) => (
                  <li
                    key={item.id}
                    className="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-4 transition-colors hover:bg-muted/40"
                  >
                    <Link
                      href={monitorHref(source.source_type, source.source_id, item.id)}
                      className="flex min-w-48 flex-1 flex-col items-start gap-1 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    >
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-medium underline-offset-4 hover:underline">{item.name}</span>
                        <Badge variant="outline" className="font-mono text-[10px]">
                          {monitorEvalBadgeLabel(t, item)}
                        </Badge>
                        <Badge variant={severityBadgeVariant(item.severity)}>{t(`severity.${item.severity}`)}</Badge>
                        {!item.enabled && <Badge variant="secondary">{t("clickhouse.disabled")}</Badge>}
                        {item.active_alerts > 0 && (
                          <Badge variant="critical">
                            {t("clickhouse.activeAlerts", { count: item.active_alerts })}
                          </Badge>
                        )}
                      </span>
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm text-muted-foreground">
                        <code className="font-mono text-xs">{item.id}</code>
                        <span aria-hidden="true">·</span>
                        <span>{t("clickhouse.scheduleEvery", { seconds: item.interval_sec })}</span>
                        <span aria-hidden="true">·</span>
                        <span className="inline-flex items-center gap-1.5">
                          {item.last_error ? (
                            <AlertTriangleIcon className="size-3.5 shrink-0 text-destructive" aria-hidden="true" data-run="error" />
                          ) : item.last_ok_at_ms > 0 ? (
                            <CheckIcon className="size-3.5 shrink-0 text-ok" aria-hidden="true" data-run="ok" />
                          ) : null}
                          {item.last_run_at_ms > 0 ? (
                            <TimeAgo ms={item.last_run_at_ms} />
                          ) : (
                            t("clickhouse.neverRun")
                          )}
                          {item.last_duration_ms > 0 && (
                            <span className="font-mono text-xs tabular-nums">
                              {Math.max(0, Math.round(item.last_duration_ms))} ms
                            </span>
                          )}
                          {item.last_error && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span
                                className="max-w-64 truncate text-xs text-critical"
                                title={`${t("clickhouse.runError")}: ${item.last_error}`}
                              >
                                {item.last_error}
                              </span>
                            </>
                          )}
                        </span>
                      </span>
                    </Link>
                    <div className="flex items-center gap-2">
                      <ConfirmButton
                        scope="config:write"
                        type="button"
                        variant="ghost"
                        size="icon-sm"
                        className="text-destructive"
                        icon={Trash2Icon}
                        label={t("common.delete")}
                        title={t("monitors.deleteTitle", { name: item.name })}
                        description={<p>{t("monitors.deleteDesc")}</p>}
                        confirm={t("monitors.deleteConfirm")}
                        pending={deleteMonitor.isPending}
                        onConfirm={() => remove(item)}
                      />
                      <Switch
                        aria-label={t("clickhouse.toggleAria", { name: item.name })}
                        checked={item.enabled}
                        disabled={updateMonitor.isPending}
                        onCheckedChange={(enabled) => toggle(item, enabled)}
                      />
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        )}
      </Loaded>
    </div>
  );
}

function SourceConnectionForm({ source, onSaved }: { source: SourceConfig; onSaved?: (saved: SourceConfig) => void }) {
  const { baseUrl } = useSession();
  const { t } = useI18n();
  const [initialDraft] = useState<SourceConfigDraft>(() => parseSourceConfig(source.source_type, source.config_json));
  const [draft, setDraft] = useState<SourceConfigDraft>(initialDraft);
  const [submitted, setSubmitted] = useState(false);
  const origin = baseUrl || (typeof window !== "undefined" ? window.location.origin : "");
  const savedClickHouseBaseUrl = initialDraft.kind === "clickhouse" ? initialDraft.base_url : undefined;
  const issues = sourceConfigIssues(draft);
  const serialized = serializeSourceConfig(draft);
  const initialSerialized = serializeSourceConfig(initialDraft);
  const dirty = serialized !== initialSerialized;

  const discoverMqtt = useFrigateMqttDiscovery();
  const discoverFrigate = useDiscoverFrigate();
  const testPrometheus = useTestPrometheus();
  const testClickHouse = useTestClickHouse();

  const save = useCommand(saveSource, {
    success: () => t("sources.savedToast"),
    refresh: ["sources", "source-health", "clickhouse-schema"],
    onDone: (saved) => onSaved?.(saved),
  });

  const submit = () => {
    setSubmitted(true);
    if (Object.keys(issues).length > 0) return;
    save.mutate({ ...source, config_json: serialized, updated_at_ms: 0 });
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="flex flex-col gap-6"
    >
      <Panel className="max-w-3xl p-5 sm:p-6">
        <FieldGroup>
          <SourceConfigFields
            draft={draft}
            onChange={setDraft}
            webhookBaseUrl={origin}
            errors={submitted ? issues : {}}
            discoverMqtt={(input) => discoverMqtt.mutateAsync(input)}
            discoverFrigate={(input) => discoverFrigate.mutateAsync(input)}
            testPrometheus={(url) => testPrometheus.mutateAsync(url)}
            testClickHouse={(input) => testClickHouse.mutateAsync(input)}
            sourceId={source.source_id}
            savedBaseUrl={savedClickHouseBaseUrl}
          />
        </FieldGroup>
      </Panel>
      <div className="sticky bottom-0 flex max-w-3xl items-center gap-2 border-t bg-background py-4">
        <CommandButton scope="config:write" type="submit" pending={save.isPending} disabled={!dirty}>
          {t("sources.saveChanges")}
        </CommandButton>
        {dirty && (
          <Button type="button" variant="ghost" onClick={() => { setDraft(initialDraft); setSubmitted(false); }}>
            {t("common.discardChanges")}
          </Button>
        )}
        <span role="status" className={cn("ml-auto text-sm", submitted && Object.keys(issues).length > 0 ? "text-critical" : "text-muted-foreground")}>
          {submitted && Object.keys(issues).length > 0 ? t("paths.fixProblems") : dirty ? t("paths.unsavedChanges") : ""}
        </span>
      </div>
    </form>
  );
}

export function SourceDetailPage({ sourceType, sourceId }: { sourceType: string; sourceId: string }) {
  const query = useSources();
  const health = useSourceHealth().data ?? [];
  const { locale, t } = useI18n();
  const [, navigate] = useLocation();
  const supportsMonitors = sourceSupportsMonitors(sourceType);
  const [tab, setTab] = useState<"monitors" | "connection">("monitors");
  const monitorsQuery = useSourceMonitors(sourceType, sourceId, supportsMonitors);

  const toggle = useCommand(saveSource, {
    success: (s) =>
      s.enabled
        ? t("sources.toggledOn", { source: sourceLabel(s.source_type, locale) })
        : t("sources.toggledOff", { source: sourceLabel(s.source_type, locale) }),
    refresh: ["sources", "source-health", "clickhouse-schema"],
  });

  const remove = useCommand(
    (c) =>
      c.command<{ deleted: boolean }>(
        "DELETE",
        `/api/sources/${encodeURIComponent(sourceType)}/${encodeURIComponent(sourceId)}/config`,
      ),
    {
      success: () => t("sources.deletedToast"),
      refresh: ["sources", "source-health"],
      onDone: () => navigate("/sources"),
    },
  );

  return (
    <Page narrow={!supportsMonitors} className="gap-6 pb-0">
      <Link href="/sources" className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeftIcon className="size-4" />
        {t("sources.title")}
      </Link>
      <Loaded query={query} rows={2}>
        {(sources) => {
          const source = sources.find((s) => s.source_type === sourceType && s.source_id === sourceId);
          if (!source) {
            return (
              <Panel>
                <EmptyState
                  title={t("sources.notFoundTitle")}
                  action={
                    <Button variant="outline" asChild>
                      <Link href="/sources">{t("sources.title")}</Link>
                    </Button>
                  }
                >
                  {t("sources.notFoundDesc")}
                </EmptyState>
              </Panel>
            );
          }

          const h = health.find((x) => x.source_type === source.source_type && x.source_id === source.source_id);
          const problem = source.enabled && h && !h.healthy;
          const summary = sourceSummaryLine(source);
          const statusText = !source.enabled
            ? t("common.off")
            : problem
              ? sentence(h.status_message)
              : h?.status_message
                ? sentence(h.status_message)
                : t("common.on");
          const monitorCount = monitorsQuery.data?.length;
          const SourceIcon = sourceKindIcon(source.source_type);

          return (
            <>
              <PageHeader
                title={
                  <span className="flex flex-wrap items-center gap-2.5">
                    <span className="grid size-8 shrink-0 place-items-center rounded-lg border bg-muted/40 text-muted-foreground">
                      <SourceIcon className="size-4" aria-hidden="true" />
                    </span>
                    <span>{sourceLabel(source.source_type, locale)}</span>
                    <Badge variant="outline" className="font-mono text-xs font-normal">
                      {source.source_id}
                    </Badge>
                    {!source.enabled && <Badge variant="secondary">{t("common.off")}</Badge>}
                  </span>
                }
                description={
                  <span className={cn(problem && "font-medium text-critical")}>
                    {statusText}
                    {summary && <> · {summary}</>}
                  </span>
                }
              >
                <label className="flex cursor-pointer items-center gap-2 rounded-md border bg-card px-3 py-1.5 text-sm select-none">
                  <Switch
                    aria-label={t("sources.acceptSignalsAria", { source: sourceLabel(source.source_type, locale), id: source.source_id })}
                    checked={source.enabled}
                    disabled={toggle.isPending}
                    onCheckedChange={(enabled) => toggle.mutate({ ...source, enabled })}
                  />
                  <span className="text-xs font-medium text-muted-foreground">
                    {source.enabled ? t("common.on") : t("common.off")}
                  </span>
                </label>
                <ConfirmButton
                  scope="config:write"
                  variant="ghost"
                  className="text-destructive"
                  icon={Trash2Icon}
                  label={t("common.delete")}
                  title={t("sources.deleteTitle", { source: `${sourceLabel(source.source_type, locale)} (${source.source_id})` })}
                  description={<p>{t("sources.deleteDesc")}</p>}
                  confirm={t("sources.deleteConfirm")}
                  pending={remove.isPending}
                  onConfirm={() => remove.mutate()}
                />
              </PageHeader>

              {supportsMonitors ? (
                <>
                  <div role="tablist" aria-label={sourceLabel(source.source_type, locale)} className="inline-flex w-fit items-center gap-1 rounded-lg border bg-muted/40 p-1">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab === "monitors"}
                      onClick={() => setTab("monitors")}
                      className={cn(
                        "inline-flex items-center gap-1.5 rounded-md px-3.5 py-1.5 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                        tab === "monitors" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <span>{t("monitors.tabMonitors")}</span>
                      {monitorCount !== undefined && (
                        <span className={cn("rounded-full px-1.5 py-0.5 text-[11px] leading-none tabular-nums", tab === "monitors" ? "bg-muted text-foreground" : "bg-muted/70 text-muted-foreground")}>
                          {monitorCount}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={tab === "connection"}
                      onClick={() => setTab("connection")}
                      className={cn(
                        "inline-flex items-center rounded-md px-3.5 py-1.5 text-sm font-medium outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                        tab === "connection" ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {t("monitors.tabConnection")}
                    </button>
                  </div>

                  {tab === "monitors" ? (
                    <div role="tabpanel">
                      <SourceMonitorsTab source={source} />
                    </div>
                  ) : (
                    <div role="tabpanel">
                      <SourceConnectionForm
                        key={`${source.source_type}:${source.source_id}:${source.updated_at_ms}:${source.config_json}`}
                        source={source}
                      />
                    </div>
                  )}
                </>
              ) : (
                <SourceConnectionForm
                  key={`${source.source_type}:${source.source_id}:${source.updated_at_ms}:${source.config_json}`}
                  source={source}
                />
              )}
            </>
          );
        }}
      </Loaded>
    </Page>
  );
}

export function SourceNewPage() {
  const query = useSources();
  const existing = query.data ?? [];
  const { baseUrl } = useSession();
  const { t } = useI18n();
  const [, navigate] = useLocation();
  const [kind, setKind] = useState<SourceKind>("alertmanager");
  const [customType, setCustomType] = useState("");
  const [id, setId] = useState("default");
  const [enabled, setEnabled] = useState(true);
  const [draft, setDraft] = useState<SourceConfigDraft>(() => emptyDraftFor("alertmanager"));
  const [submitted, setSubmitted] = useState(false);

  const origin = baseUrl || (typeof window !== "undefined" ? window.location.origin : "");
  const source_type = kind === "custom" ? slugify(customType) : kind;
  const source_id = kind === "custom" || kind === "clickhouse" ? slugify(id) || "default" : "default";
  const duplicate = existing.some((s) => s.source_type === source_type && s.source_id === source_id);
  const typeMissing = kind === "custom" && !source_type;
  const typeError = typeMissing ? t("sources.typeRequired") : duplicate ? t("sources.existsError") : undefined;
  const issues = sourceConfigIssues(draft);

  const discoverMqtt = useFrigateMqttDiscovery();
  const discoverFrigate = useDiscoverFrigate();
  const testPrometheus = useTestPrometheus();
  const testClickHouse = useTestClickHouse();

  const save = useCommand(saveSource, {
    success: () => t("sources.savedToast"),
    refresh: ["sources", "source-health", "clickhouse-schema"],
    onDone: (saved) => navigate(sourceHref(saved.source_type, saved.source_id), { replace: true }),
  });

  const chooseKind = (next: SourceKind) => {
    if (next === kind) return;
    setKind(next);
    setDraft(emptyDraftFor(next));
    setSubmitted(false);
  };

  return (
    <Page narrow className="gap-6 pb-0">
      <Link href="/sources" className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeftIcon className="size-4" />
        {t("sources.title")}
      </Link>
      <PageHeader title={t("sources.newTitle")} description={t("sources.newDesc")} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          setSubmitted(true);
          if (!typeError && Object.keys(issues).length === 0) {
            save.mutate({ source_type, source_id, enabled, config_json: serializeSourceConfig(draft), updated_at_ms: 0 });
          }
        }}
        className="flex flex-col gap-6"
      >
        <Panel className="p-5 sm:p-6">
          <FieldGroup>
            <Field>
              <FieldLabel>{t("sources.typeLabel")}</FieldLabel>
              <div className="grid gap-2.5 sm:grid-cols-2">
                {SOURCE_CHOICES.map(({ kind: option, icon: Icon, titleKey, descriptionKey }) => (
                  <button
                    key={option}
                    type="button"
                    aria-pressed={kind === option}
                    onClick={() => chooseKind(option)}
                    className={cn(
                      "flex flex-col items-start gap-1.5 rounded-lg border bg-card p-3.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                      kind === option ? "border-primary/50 bg-accent/60 ring-1 ring-primary/25" : "hover:bg-muted/50",
                    )}
                  >
                    <Icon className={cn("size-4", kind === option ? "text-primary" : "text-muted-foreground")} aria-hidden="true" />
                    <span className="text-sm font-medium">{t(titleKey)}</span>
                    <span className="text-xs text-muted-foreground">{t(descriptionKey)}</span>
                  </button>
                ))}
              </div>
            </Field>
            {kind === "custom" ? (
              <div className="grid gap-5 sm:grid-cols-2">
                <TextField
                  id="source-custom-type"
                  label={t("sources.customTypeLabel")}
                  placeholder="homeassistant"
                  value={customType}
                  onChange={setCustomType}
                  error={submitted ? (typeMissing ? typeError : undefined) : undefined}
                  description={t("sources.customTypeDesc")}
                />
                <TextField
                  id="source-id"
                  label={t("sources.sourceIdLabel")}
                  placeholder="default"
                  value={id}
                  onChange={setId}
                  error={submitted && duplicate ? t("sources.existsError") : undefined}
                  description={t("sources.sourceIdDesc")}
                />
              </div>
            ) : kind === "clickhouse" ? (
              <TextField
                id="source-id"
                label={t("sources.sourceIdLabel")}
                placeholder="default"
                value={id}
                onChange={setId}
                error={submitted && duplicate ? t("sources.existsError") : undefined}
                description={t("sources.sourceIdDesc")}
              />
            ) : (
              <>
                <p className="rounded-lg border border-dashed bg-muted/30 px-3.5 py-2.5 text-sm text-muted-foreground">
                  {t("sources.builtinIdNote")}
                </p>
                {submitted && duplicate && <FieldError>{t("sources.existsError")}</FieldError>}
              </>
            )}
            <SwitchField
              id="source-enabled"
              label={t("sources.acceptSignals")}
              description={t("sources.acceptSignalsDesc")}
              checked={enabled}
              onChange={setEnabled}
            />
            <SourceConfigFields
              draft={draft}
              onChange={setDraft}
              webhookBaseUrl={origin}
              errors={submitted ? issues : {}}
              discoverMqtt={(input) => discoverMqtt.mutateAsync(input)}
              discoverFrigate={(input) => discoverFrigate.mutateAsync(input)}
              testPrometheus={(url) => testPrometheus.mutateAsync(url)}
              testClickHouse={(input) => testClickHouse.mutateAsync(input)}
            />
          </FieldGroup>
        </Panel>
        <div className="sticky bottom-0 flex items-center gap-2 border-t bg-background py-4">
          <CommandButton scope="config:write" type="submit" pending={save.isPending}>
            {t("sources.createSource")}
          </CommandButton>
          <Button type="button" variant="ghost" asChild>
            <Link href="/sources">{t("common.cancel")}</Link>
          </Button>
        </div>
      </form>
    </Page>
  );
}

export function SourcesPage() {
  const query = useSources();
  const health = useSourceHealth().data ?? [];
  const { locale, t } = useI18n();
  const toggle = useCommand(saveSource, {
    success: (s) =>
      s.enabled
        ? t("sources.toggledOn", { source: sourceLabel(s.source_type, locale) })
        : t("sources.toggledOff", { source: sourceLabel(s.source_type, locale) }),
    refresh: ["sources", "source-health"],
  });

  return (
    <Page>
      <PageHeader title={t("sources.title")} description={t("sources.description")}>
        <Button asChild>
          <Link href="/sources/new">
            <PlusIcon data-icon="inline-start" />
            {t("sources.addSource")}
          </Link>
        </Button>
      </PageHeader>
      <Loaded query={query} rows={3}>
        {(sources) => (
          <Panel className="overflow-hidden">
            {sources.length === 0 && <EmptyState title={t("sources.emptyTitle")}>{t("sources.emptyDesc")}</EmptyState>}
            <ul className="divide-y">
              {sources.map((s) => {
                const Icon = sourceKindIcon(s.source_type);
                const h = health.find((x) => x.source_type === s.source_type && x.source_id === s.source_id);
                const problem = s.enabled && h && !h.healthy;
                const summary = sourceSummaryLine(s);
                const statusText = !s.enabled
                  ? t("common.off")
                  : problem
                    ? sentence(h.status_message)
                    : h?.status_message
                      ? sentence(h.status_message)
                      : t("common.on");
                return (
                  <li
                    key={`${s.source_type}:${s.source_id}`}
                    className="flex items-center gap-4 px-5 py-4 transition-colors hover:bg-muted/50"
                  >
                    <Link
                      href={sourceHref(s.source_type, s.source_id)}
                      className="flex min-w-0 flex-1 items-center gap-3.5 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    >
                      <span className="grid size-9 shrink-0 place-items-center rounded-lg border bg-muted/40 text-muted-foreground">
                        <Icon className="size-4" aria-hidden="true" />
                      </span>
                      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="text-base font-semibold tracking-[-0.01em]">
                            {sourceLabel(s.source_type, locale)}
                          </span>
                          <span className="font-mono text-xs text-muted-foreground">{s.source_id}</span>
                          {!s.enabled && <Badge variant="secondary">{t("common.off")}</Badge>}
                        </span>
                        <span className={cn("max-w-full text-sm break-words", problem ? "font-medium text-critical" : "text-muted-foreground")}>
                          {statusText}
                          {summary && <> · {summary}</>}
                          {s.updated_at_ms > 0 && (
                            <>
                              {t("sources.changedPrefix")}
                              <TimeAgo ms={s.updated_at_ms} />
                            </>
                          )}
                        </span>
                      </span>
                      <ChevronRightIcon className="hidden size-4 shrink-0 text-muted-foreground/60 sm:block" aria-hidden="true" />
                    </Link>
                    <Switch
                      aria-label={t("sources.acceptSignalsAria", { source: sourceLabel(s.source_type, locale), id: s.source_id })}
                      checked={s.enabled}
                      disabled={toggle.isPending}
                      onCheckedChange={(enabled) => toggle.mutate({ ...s, enabled })}
                    />
                  </li>
                );
              })}
            </ul>
          </Panel>
        )}
      </Loaded>
    </Page>
  );
}

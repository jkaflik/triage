import { cn } from "cn";
import {
  BellRingIcon,
  CctvIcon,
  CheckIcon,
  Loader2Icon,
  PlusIcon,
  RadarIcon,
  RefreshCwIcon,
  Trash2Icon,
  WebhookIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useReducer, useRef, useState, type KeyboardEvent } from "react";
import { DurationInput, EditSheet, SwitchField, TagListField, TextField } from "@/components/forms";
import { TimeAgo } from "@/components/incident-badges";
import { CommandButton, ConfirmButton, CopyButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker, Section } from "@/components/kit";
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
import { useCommand, useDiscoverFrigate, useFrigateMqttDiscovery, useSourceHealth, useSources, useTestPrometheus, type FrigateDiscoverInput, type FrigateMqttDiscoverInput } from "@/lib/queries";
import { useSession } from "@/lib/session";
import {
  FRIGATE_DEFAULTS,
  emptyDraftFor,
  isFrigateBaseUrlValue,
  isPrometheusBaseUrlValue,
  mqttBrokerIssue,
  parseSourceConfig,
  serializeSourceConfig,
  sourceConfigIssues,
  sourceConfigSummary,
  sourceKindOf,
  type AlertmanagerDraft,
  type FrigateDraft,
  type SourceConfigDraft,
  type SourceConfigIssueCode,
  type SourceConfigIssues,
  type SourceKind,
} from "@/lib/source-config";
import type {
  FrigateDiscoverResult,
  Incident,
  MqttDiscoverResult,
  MqttDiscoverTopic,
  PrometheusTestResult,
  Severity,
  SourceConfig,
} from "@/lib/types";

const SOURCE_CHOICES: { kind: SourceKind; icon: LucideIcon; titleKey: TranslationKey; descriptionKey: TranslationKey }[] = [
  { kind: "alertmanager", icon: BellRingIcon, titleKey: "sources.choiceAlertmanager", descriptionKey: "sources.choiceAlertmanagerDesc" },
  { kind: "frigate", icon: CctvIcon, titleKey: "sources.choiceFrigate", descriptionKey: "sources.choiceFrigateDesc" },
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

function SourceSheet({ initial, existing, onClose }: { initial: SourceConfig; existing: SourceConfig[]; onClose: () => void }) {
  const isNew = !initial.source_type;
  const { baseUrl } = useSession();
  const { locale, t } = useI18n();
  const [kind, setKind] = useState<SourceKind>(() => (isNew ? "alertmanager" : sourceKindOf(initial.source_type)));
  const [customType, setCustomType] = useState(() => (isNew ? "" : sourceKindOf(initial.source_type) === "custom" ? initial.source_type : ""));
  const [id, setId] = useState(isNew ? "default" : initial.source_id);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [draft, setDraft] = useState<SourceConfigDraft>(() =>
    parseSourceConfig(isNew ? "alertmanager" : initial.source_type, initial.config_json),
  );
  const [submitted, setSubmitted] = useState(false);

  const origin = baseUrl || (typeof window !== "undefined" ? window.location.origin : "");
  const source_type = isNew ? (kind === "custom" ? slugify(customType) : kind) : initial.source_type;
  // Built-in ingestion routes are single-instance and always use id "default".
  const source_id = isNew ? (kind === "custom" ? slugify(id) || "default" : "default") : initial.source_id;
  const duplicate = isNew && existing.some((s) => s.source_type === source_type && s.source_id === source_id);
  const typeMissing = isNew && kind === "custom" && !source_type;
  const typeError = typeMissing ? t("sources.typeRequired") : duplicate ? t("sources.existsError") : undefined;
  const issues = sourceConfigIssues(draft);
  const discoverMqtt = useFrigateMqttDiscovery();
  const discoverFrigate = useDiscoverFrigate();
  const testPrometheus = useTestPrometheus();

  const save = useCommand(saveSource, {
    success: () => t("sources.savedToast"),
    refresh: ["sources", "source-health"],
    onDone: onClose,
  });
  const remove = useCommand(
    (c) =>
      c.command<{ deleted: boolean }>(
        "DELETE",
        `/api/sources/${encodeURIComponent(initial.source_type)}/${encodeURIComponent(initial.source_id)}/config`,
      ),
    { success: () => t("sources.deletedToast"), refresh: ["sources", "source-health"], onDone: onClose },
  );

  const chooseKind = (next: SourceKind) => {
    if (!isNew || next === kind) return;
    setKind(next);
    setDraft(emptyDraftFor(next));
  };

  return (
    <EditSheet
      open
      onOpenChange={(o) => !o && onClose()}
      wide
      title={isNew ? t("sources.addSourceTitle") : `${sourceLabel(initial.source_type, locale)} (${initial.source_id})`}
      onSubmit={() => {
        setSubmitted(true);
        if (!typeError && Object.keys(issues).length === 0) {
          save.mutate({ source_type, source_id, enabled, config_json: serializeSourceConfig(draft), updated_at_ms: 0 });
        }
      }}
      footer={
        <>
          <CommandButton scope="config:write" type="submit" pending={save.isPending}>
            {t("sources.saveSource")}
          </CommandButton>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          {!isNew && (
            <ConfirmButton
              scope="config:write"
              type="button"
              variant="ghost"
              className="ml-auto text-destructive"
              icon={Trash2Icon}
              label={t("common.delete")}
              title={t("sources.deleteTitle", { source: `${sourceLabel(initial.source_type, locale)} (${initial.source_id})` })}
              description={<p>{t("sources.deleteDesc")}</p>}
              confirm={t("sources.deleteConfirm")}
              pending={remove.isPending}
              onConfirm={() => remove.mutate()}
            />
          )}
        </>
      }
    >
      <FieldGroup>
        {isNew ? (
          <>
            <Field>
              <FieldLabel>{t("sources.typeLabel")}</FieldLabel>
              <div role="radiogroup" aria-label={t("sources.typeLabel")} className="grid gap-2 sm:grid-cols-3">
                {SOURCE_CHOICES.map(({ kind: option, icon: Icon, titleKey, descriptionKey }) => (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={kind === option}
                    onClick={() => chooseKind(option)}
                    className={cn(
                      "flex flex-col items-start gap-1 rounded-lg border p-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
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
              <>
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
              </>
            ) : (
              <>
                <p className="rounded-lg border border-dashed bg-muted/30 px-3.5 py-2.5 text-sm text-muted-foreground">
                  {t("sources.builtinIdNote")}
                </p>
                {submitted && duplicate && (
                  <FieldError>{t("sources.existsError")}</FieldError>
                )}
              </>
            )}
          </>
        ) : (
          <p className="rounded-lg border bg-muted/35 px-3.5 py-2.5 text-sm text-muted-foreground">
            {t("sources.editingSource")}{" "}
            <span className="font-medium text-foreground">{sourceLabel(initial.source_type, locale)}</span>
            <span className="font-mono text-xs"> · {initial.source_id}</span>
          </p>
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
        />
      </FieldGroup>
    </EditSheet>
  );
}

function sourceSummaryLine(source: SourceConfig): string {
  const summary = sourceConfigSummary(source.source_type, source.config_json);
  return [summary.primary, summary.detail].filter((part) => Boolean(part && part.trim())).join(" · ");
}

function SourcesSection() {
  const query = useSources();
  const health = useSourceHealth().data ?? [];
  const { locale, t } = useI18n();
  const [editing, setEditing] = useState<SourceConfig | null>(null);
  const toggle = useCommand(saveSource, {
    success: (s) =>
      s.enabled
        ? t("sources.toggledOn", { source: sourceLabel(s.source_type, locale) })
        : t("sources.toggledOff", { source: sourceLabel(s.source_type, locale) }),
    refresh: ["sources", "source-health"],
  });
  return (
    <Section
      title={t("sources.sectionTitle")}
      description={t("sources.sectionDesc")}
      actions={
        <CommandButton
          scope="config:write"
          variant="outline"
          size="sm"
          onClick={() => setEditing({ source_type: "", source_id: "", enabled: true, config_json: "{}", updated_at_ms: 0 })}
        >
          <PlusIcon data-icon="inline-start" />
          {t("sources.addSource")}
        </CommandButton>
      }
    >
      <Loaded query={query} rows={2}>
        {(sources) => (
          <Panel className="overflow-hidden">
            {sources.length === 0 && <EmptyState title={t("sources.emptyTitle")}>{t("sources.emptyDesc")}</EmptyState>}
            <ul className="divide-y">
              {sources.map((s) => {
                const h = health.find((x) => x.source_type === s.source_type && x.source_id === s.source_id);
                const problem = s.enabled && h && !h.healthy;
                const summary = sourceSummaryLine(s);
                return (
                  <li key={`${s.source_type}:${s.source_id}`} className="flex items-center gap-4 px-5 py-3.5">
                    <button type="button" onClick={() => setEditing(s)} className="flex min-w-0 flex-1 flex-col items-start text-left">
                      <span className="font-medium underline-offset-4 hover:underline">
                        {sourceLabel(s.source_type, locale)} <span className="font-normal text-muted-foreground">{s.source_id}</span>
                      </span>
                      <span className={cn("max-w-full text-sm break-words", problem ? "font-medium text-critical" : "text-muted-foreground")}>
                        {!s.enabled ? t("common.off") : problem ? sentence(h.status_message) : t("common.on")}
                        {summary && <> · {summary}</>}
                        {s.updated_at_ms > 0 && (
                          <>
                            {t("sources.changedPrefix")}
                            <TimeAgo ms={s.updated_at_ms} />
                          </>
                        )}
                      </span>
                    </button>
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
      {editing && <SourceSheet initial={editing} existing={query.data ?? []} onClose={() => setEditing(null)} />}
    </Section>
  );
}

export function SourcesPage() {
  const { t } = useI18n();
  return (
    <Page>
      <PageHeader title={t("sources.title")} description={t("sources.description")} />
      <SourcesSection />
    </Page>
  );
}

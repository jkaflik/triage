/**
 * In-browser stand-in for the Triage server, so every screen works without a backend. It follows the
 * same engine rules (routing, grace, escalation, exact-once cancels, idempotency, audit), holds
 * everything in memory and sends nothing anywhere.
 */
import { isSafeAvatarUrl } from "@/lib/avatar";
import { pathsReferencingDestination } from "@/lib/destinations";
import { evaluateRouting, isClosed, minuteOfDayUtc, planCancels, renderTemplate, resolveStepTargets, sanitizePlainText, scaledDelayMs, severityRank, snake } from "@/lib/domain";
import { ApiError, type ApiRequest, type StreamHandlers, type Transport } from "@/lib/http";
import { tStatic } from "@/lib/i18n";
import { extractIncidentPromql } from "@/lib/promql";
import type {
  AuditEntry,
  ChannelKind,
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
  MessageTemplate,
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
  UserProfile,
} from "@/lib/types";
import * as fixtures from "./fixtures";
import catalog from "./operations.json";

const ACTOR = "demo-operator";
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
  private sources: SourceConfig[];
  private listeners = new Set<StreamHandlers>();

  constructor() {
    const now = Date.now();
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
      inc = next;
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

    open("front-person", 2.1 * min, {
      source_type: "frigate",
      severity: "Critical",
      title: "Person at front entrance",
      summary: "Someone has been at the door for over a minute.",
      attributes: { camera: "front-entrance", cameras: "front-entrance, driveway", label: "person", zones: "front-entrance", score: "0.94" },
      evidence_refs: [
        { kind: "camera_snapshot", id: "evt-20417", label: "Front entrance", local_path: "/sources/frigate/events/evt-20417/snapshot.jpg" },
        { kind: "camera_snapshot", id: "evt-20418", label: "Driveway", local_path: "/sources/frigate/events/evt-20418/snapshot.jpg" },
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
    const modes: SmsGatewayMode[] = ["mock", "hilink", "android_sms_gateway", "http_json", "twilio", "at_serial"];
    const mode = (input.mode ?? existing?.sms.mode ?? "mock") as SmsGatewayMode;
    if (!modes.includes(mode)) return null;
    const previous = existing?.sms;
    let hasAuthSecret = previous?.has_auth_secret ?? false;
    if (input.clear_auth_secret === true) hasAuthSecret = false;
    else if (typeof input.auth_secret === "string" && input.auth_secret.length > 0) hasAuthSecret = true;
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

  handle(req: ApiRequest): Answer {
    const now = Date.now();
    const url = new URL(req.path, "http://demo.invalid");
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

  private run(op: string, params: string[], body: Body, query: URLSearchParams, now: number): Answer {
    const id = params[0] ?? "";
    const upsert = <T extends { id: string }>(map: Map<string, T>) => {
      const record = { ...body, id: id || String(body.id ?? "") } as T;
      if (!record.id.trim()) return fail(400, "invalid_input", tStatic("demo.errIdRequired"));
      map.set(record.id, record);
      return ok(record);
    };
    const remove = (map: Map<string, unknown>) => ok({ deleted: map.delete(id), id });
    const byName = <T extends { name: string }>(map: Map<string, T>) =>
      ok([...map.values()].sort((a, b) => a.name.localeCompare(b.name)));

    if (op.startsWith("incidents_") && op !== "incidents_list") {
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
          return ok(this.incidents.get(id) ?? inc);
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
        return ok(
          [...this.incidents.values()]
            .filter((i) => (!status || snake(i.status) === status) && (query.get("include_test") !== "false" || !i.is_test))
            .sort((a, b) => b.updated_at_ms - a.updated_at_ms)
            .slice(0, 100),
        );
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
        this.sources = this.sources.some(same) ? this.sources.map((s) => (same(s) ? record : s)) : [...this.sources, record];
        return ok(record);
      }
      case "sources_config_delete": {
        const before = this.sources.length;
        const source_id = params[1] ?? "default";
        this.sources = this.sources.filter((s) => !(s.source_type === id && s.source_id === source_id));
        return ok({ deleted: this.sources.length < before, source_type: id, source_id });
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

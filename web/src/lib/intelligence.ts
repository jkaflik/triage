/** Shapes and pure helpers for the read-only `intelligence_replay` operation. */
import { severityRank } from "./domain";
import { clock, sentence } from "./format";
import type { TranslationKey } from "./i18n";
import type { Severity } from "./types";

export const REPLAY_SCENARIOS = ["history", "node_loss", "missing_topology", "independent_critical", "impact_change"] as const;
export type ReplayScenario = (typeof REPLAY_SCENARIOS)[number];

export interface ReplayRequest {
  scenario: ReplayScenario;
  from_ms?: number;
  /** Inclusive. */
  until_ms?: number;
  /** History only. */
  topology?: ReplayPlacement[];
  include_delivery_counts?: boolean;
  overrides?: ReplayOverride[];
}

export const PLACEMENT_KINDS = ["pod", "daemonset", "deployment", "statefulset", "target"] as const;

/** Where one workload ran, from `from_ms` until just before `until_ms`. */
export interface ReplayPlacement {
  source_id: string;
  cluster: string;
  namespace: string;
  kind: (typeof PLACEMENT_KINDS)[number];
  name: string;
  node: string;
  from_ms: number;
  until_ms: number;
}

/** A trial change to one alert. Its own id splits it off; an earlier group's id merges it there. */
export interface ReplayOverride {
  alert_id: string;
  group_id: string;
}

export interface ReplayEvent {
  at_ms: number;
  group_id: string;
  alert_id: string;
  kind: "ack" | "clear" | "resume" | "severity";
  severity: Severity;
}

export interface ReplayGroup {
  /** Original incident id of the root alert. */
  id: string;
  title: string;
  severity: Severity;
  status: "New" | "Acked" | "Resolved";
  root: string;
  opened_at_ms: number;
  alert_count: number;
  active_count: number;
  reason: string;
}

export interface ReplayAlert {
  /** Original incident id. */
  id: string;
  group_id: string;
  title: string;
  severity: Severity;
  /** Severity when it started. Older servers leave it out. */
  initial_severity?: Severity;
  resource: string;
  node: string;
  active: boolean;
  started_at_ms: number;
  reason: string;
  suggested_group_id: string | null;
}

export interface ReplayPage {
  group_id: string;
  /** The alert that caused the page, when a single one did. */
  alert_id?: string | null;
  at_ms: number;
  reason: string;
  severity: Severity;
  repeat: boolean;
}

export interface ReplayResult {
  scenario: string;
  from_ms: number;
  until_ms: number;
  truncated: boolean;
  alert_count: number;
  incident_count: number;
  initial_pages: number;
  repeat_pages: number;
  /** Null when there is no known answer to compare with, as in production history. */
  missed_criticals: number | null;
  false_merges: number | null;
  groups: ReplayGroup[];
  alerts: ReplayAlert[];
  pages: ReplayPage[];
  /** Opt-in production attempt counts through until_ms. Null for incomplete snapshots. */
  delivery_counts?: { alert_id: string; attempts: number; first_at_ms: number | null }[] | null;
  /** Changes after an alert started. Older servers leave it out. */
  timeline?: ReplayEvent[];
  /** The trial changes that took effect. */
  overrides?: ReplayOverride[];
}

export const HOUR_MS = 3_600_000;
export const MAX_RANGE_MS = 7 * 24 * HOUR_MS;

export type RangePreset = "1h" | "24h" | "3d" | "7d";
const PRESET_MS: Record<RangePreset, number> = { "1h": HOUR_MS, "24h": 24 * HOUR_MS, "3d": 72 * HOUR_MS, "7d": MAX_RANGE_MS };

export type ReplayRange = { kind: RangePreset } | { kind: "custom"; from_ms: number; until_ms: number };

export const isReplayScenario = (value: string | undefined): value is ReplayScenario =>
  REPLAY_SCENARIOS.some((s) => s === value);

/** Presets roll: they are resolved when the request is sent. 24 hours is the server's own default. */
export function replayRequest(scenario: ReplayScenario, range: ReplayRange, now: number): ReplayRequest {
  if (scenario !== "history" || range.kind === "24h") return { scenario };
  if (range.kind === "custom") return { scenario, from_ms: range.from_ms, until_ms: range.until_ms };
  const until = Math.floor(now);
  return { scenario, from_ms: until - PRESET_MS[range.kind], until_ms: until };
}

/**
 * Keeps a rolling period still while trial changes are applied, so their alerts stay inside it.
 * Only the start is taken from the answer: a replay that stopped early reports an earlier end.
 */
export const pinRange = (range: ReplayRange, from_ms: number): ReplayRange =>
  range.kind === "custom" ? range : { kind: "custom", from_ms, until_ms: from_ms + PRESET_MS[range.kind] };

/** Everything the operation takes. The presets resolve against `now`. */
export const replayBody = (
  scenario: ReplayScenario,
  range: ReplayRange,
  now: number,
  placements: ReplayPlacement[] | null = null,
  trial: { from_ms: number; overrides: ReplayOverride[] } | null = null,
): ReplayRequest => ({
  ...replayRequest(scenario, trial ? pinRange(range, trial.from_ms) : range, now),
  ...(placements && { topology: placements }),
  ...(trial && { overrides: trial.overrides }),
});

/** The server refuses larger bodies, whatever they hold. */
export const MAX_REQUEST_BYTES = 512 * 1024;

export const fitsRequest = (body: ReplayRequest) => new TextEncoder().encode(JSON.stringify(body)).length <= MAX_REQUEST_BYTES;

export const MAX_PLACEMENTS = 4096;
export const MAX_OVERRIDES = 256;
/** The last millisecond of the year 9999, the latest time the server takes. */
export const MAX_TIME_MS = 253_402_300_799_999;
export const MAX_TOPOLOGY_BYTES = 4 * 1024 * 1024;

export type TopologyResult =
  | { ok: true; placements: ReplayPlacement[] }
  | { ok: false; problem: "json" | "shape" | "empty" | "tooMany" }
  | { ok: false; problem: "placement"; index: number; field: string }
  | { ok: false; problem: "tooLong"; index: number };

/** Checks a topology file against the server's rules and drops every field the server does not use. */
export function parseTopology(text: string): TopologyResult {
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return { ok: false, problem: "json" };
  }
  const list = typeof root === "object" && root !== null ? (root as { topology?: unknown }).topology : undefined;
  if (!Array.isArray(list)) return { ok: false, problem: "shape" };
  if (!list.length) return { ok: false, problem: "empty" };
  if (list.length > MAX_PLACEMENTS) return { ok: false, problem: "tooMany" };
  const placements: ReplayPlacement[] = [];
  for (const [i, raw] of list.entries()) {
    const p = (typeof raw === "object" && raw !== null ? raw : {}) as Record<keyof ReplayPlacement, unknown>;
    const isName = (v: unknown) => typeof v === "string" && v.trim() !== "";
    const isTime = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= MAX_TIME_MS;
    const field =
      (["source_id", "cluster", "namespace", "name", "node"] as const).find((f) => !isName(p[f])) ??
      (PLACEMENT_KINDS.some((k) => k === p.kind) ? undefined : "kind") ??
      (isTime(p.from_ms) ? undefined : "from_ms") ??
      (isTime(p.until_ms) && Number(p.until_ms) > Number(p.from_ms) ? undefined : "until_ms");
    if (field) return { ok: false, problem: "placement", index: i + 1, field };
    if (Number(p.until_ms) - Number(p.from_ms) > MAX_RANGE_MS) return { ok: false, problem: "tooLong", index: i + 1 };
    const { source_id, cluster, namespace, kind, name, node, from_ms, until_ms } = p as ReplayPlacement;
    placements.push({ source_id, cluster, namespace, kind, name, node, from_ms, until_ms });
  }
  return { ok: true, placements };
}

/** The root is what the group is built on, so only the other members can leave it. */
export const canSplit = (alert: ReplayAlert) => alert.id !== alert.group_id;

/** The earlier group this alert may join, or null. A merge needs the server's own suggestion. */
export function mergeTarget(alert: ReplayAlert, { alerts, groups }: Pick<ReplayResult, "alerts" | "groups">): string | null {
  const target = alert.suggested_group_id;
  if (!target || target === alert.group_id || canSplit(alert)) return null;
  if (!groups.some((g) => g.id === target) || (groups.find((g) => g.id === alert.id)?.alert_count ?? 1) > 1) return null;
  // Alerts arrive in the order the server received them.
  const root = alerts.findIndex((a) => a.id === target);
  return root >= 0 && root < alerts.findIndex((a) => a.id === alert.id) ? target : null;
}

/** Trial changes in the order they were made. One step can move several alerts, and is undone as one. */
export type TrialSteps = readonly (readonly ReplayOverride[])[];

export const withoutAlerts = (steps: TrialSteps, ids: readonly string[]): TrialSteps =>
  steps.map((step) => step.filter((o) => !ids.includes(o.alert_id))).filter((step) => step.length);

export const withStep = (steps: TrialSteps, next: readonly ReplayOverride[]): TrialSteps => [...withoutAlerts(steps, next.map((o) => o.alert_id)), next];

export type RangeProblem = "missing" | "order" | "tooLong" | "future";

export function rangeProblem(from: number, until: number, now: number): RangeProblem | null {
  if (!Number.isFinite(from) || !Number.isFinite(until)) return "missing";
  if (from >= until) return "order";
  if (until - from > MAX_RANGE_MS) return "tooLong";
  if (until > now) return "future";
  return null;
}

/** Value for a `datetime-local` input, in the browser's time zone. */
export function toLocalInput(ms: number): string {
  const d = new Date(ms);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** The server explains itself in a fixed set of English sentences. */
const REASONS = new Map<string, TranslationKey>([
  ["Same failing node and scope", "replay.reason.sameNode"],
  ["Affected resource on the failing node at alert time", "replay.reason.affected"],
  ["Node failure reported directly", "replay.reason.nodeFailure"],
  ["Near a node failure, but placement is unconfirmed", "replay.reason.unconfirmed"],
  ["No verified link to an active cause", "replay.reason.noLink"],
  ["On the failing node, but paged before its failure was reported", "replay.reason.pagedFirst"],
  ["Initial response window elapsed", "replay.reason.windowElapsed"],
  ["Symptoms persist after the likely cause cleared", "replay.reason.persists"],
  ["Critical alert requires immediate response", "replay.reason.critical"],
  ["Incident active again", "replay.reason.again"],
  ["Severity increased", "replay.reason.raised"],
  ["Another responder is required", "replay.reason.responder"],
  ["Impact changed", "replay.reason.impact"],
  ["Split for this replay", "replay.reason.split"],
  ["Grouped for this replay", "replay.reason.grouped"],
]);

/** Translates known reasons. Newer ones stay readable, whether they arrive as a sentence or as a code. */
export function reasonText(reason: string, t: (key: TranslationKey) => string): string {
  const text = reason.trim();
  const key = REASONS.get(text);
  if (key) return t(key);
  return /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/.test(text) ? sentence(text) : text;
}

/** How many alerts of a group the server matched by itself, and how many a trial change put there. */
export function groupMakeup(group: ReplayGroup, { alerts, overrides = [] }: Pick<ReplayResult, "alerts" | "overrides">): { matched: number; joined: number } {
  const own = alerts.filter((a) => a.group_id === group.id);
  const joined = own.filter((a) => a.reason === "Grouped for this replay" || (a.id !== group.id && overrides.some((o) => o.alert_id === a.id && o.group_id === group.id))).length;
  return { matched: own.length - joined, joined };
}

/** Synthetic scenarios have no calendar: their times are offsets such as `+1:20`. */
export const elapsed = (ms: number) => `+${clock(Math.floor(Math.max(0, ms) / 1000) * 1000)}`;

/** The group that gathered the most alerts leads, since it is what grouping did. Then the most severe, then the newest. */
export function sortGroups(groups: readonly ReplayGroup[]): ReplayGroup[] {
  const main = groups.reduce<ReplayGroup | undefined>((a, b) => (b.alert_count > (a?.alert_count ?? 1) ? b : a), undefined);
  return [...groups].sort(
    (a, b) => Number(b === main) - Number(a === main) || severityRank(b.severity) - severityRank(a.severity) || b.alert_count - a.alert_count || b.opened_at_ms - a.opened_at_ms,
  );
}

export interface NodeBranch {
  /** Empty when the alert did not say where it runs. */
  node: string;
  alerts: ReplayAlert[];
}

/** Alerts of one group by node, in the order they started. Alerts without a node come last. */
export function byNode(alerts: readonly ReplayAlert[]): NodeBranch[] {
  const branches = new Map<string, ReplayAlert[]>();
  for (const alert of [...alerts].sort((a, b) => a.started_at_ms - b.started_at_ms)) {
    const node = alert.node.trim();
    branches.set(node, [...(branches.get(node) ?? []), alert]);
  }
  return [...branches].map(([node, list]) => ({ node, alerts: list })).sort((a, b) => Number(!a.node) - Number(!b.node));
}

export type TimelineEntry =
  | { kind: "alert"; at_ms: number; alert: ReplayAlert }
  | { kind: "event"; at_ms: number; event: ReplayEvent }
  | { kind: "page"; at_ms: number; page: ReplayPage };

const ENTRY_ORDER: Record<TimelineEntry["kind"], number> = { alert: 0, event: 1, page: 2 };

/** Everything about one group in time order. At the same instant, a page follows what caused it. */
export function groupTimeline(alerts: readonly ReplayAlert[], pages: readonly ReplayPage[], events: readonly ReplayEvent[] = []): TimelineEntry[] {
  return [
    ...alerts.map((alert) => ({ kind: "alert" as const, at_ms: alert.started_at_ms, alert })),
    ...events.map((event) => ({ kind: "event" as const, at_ms: event.at_ms, event })),
    ...pages.map((page) => ({ kind: "page" as const, at_ms: page.at_ms, page })),
  ].sort((a, b) => a.at_ms - b.at_ms || ENTRY_ORDER[a.kind] - ENTRY_ORDER[b.kind]);
}

export type FoldedEntry = TimelineEntry | { kind: "burst"; at_ms: number; until_ms: number; alerts: ReplayAlert[]; isQuiet: boolean };

/**
 * Folds runs of alerts, so what matters is not lost between near-identical lines. An alert that paged
 * at once is left to its page, which names it.
 */
export function foldTimeline(entries: readonly TimelineEntry[]): FoldedEntry[] {
  const folded: FoldedEntry[] = [];
  let hasPaged = false;
  let run: ReplayAlert[] = [];
  const flush = (cause?: string | null) => {
    const [first] = run;
    const last = run[run.length - 1];
    if (!first || !last) return;
    if (run.length === 1) folded.push({ kind: "alert", at_ms: first.started_at_ms, alert: first });
    else folded.push({ kind: "burst", at_ms: first.started_at_ms, until_ms: last.started_at_ms, alerts: run, isQuiet: hasPaged && !run.some((a) => a.id === cause) });
    run = [];
  };
  entries.forEach((entry, i) => {
    if (entry.kind === "alert") {
      const next = entries[i + 1];
      // The first alert opens the group, so it always stands alone.
      if (i === 0) folded.push(entry);
      else if (next?.kind !== "page" || next.page.alert_id !== entry.alert.id || next.at_ms !== entry.at_ms) run.push(entry.alert);
      return;
    }
    flush(entry.kind === "page" && entry.at_ms === run[run.length - 1]?.started_at_ms ? entry.page.alert_id : null);
    if (entry.kind === "page") hasPaged = true;
    folded.push(entry);
  });
  flush();
  return folded;
}

export interface AlertFamily {
  reason: string;
  title: string;
  alerts: ReplayAlert[];
}

/** Alerts that say the same thing for the same reason, largest family first. */
export function families(alerts: readonly ReplayAlert[]): AlertFamily[] {
  const found = new Map<string, AlertFamily>();
  for (const alert of [...alerts].sort((a, b) => a.started_at_ms - b.started_at_ms)) {
    const key = JSON.stringify([alert.reason, alert.title]);
    const family = found.get(key) ?? { reason: alert.reason, title: alert.title, alerts: [] };
    family.alerts.push(alert);
    found.set(key, family);
  }
  return [...found.values()].sort((a, b) => b.alerts.length - a.alerts.length);
}

/** One uncut stretch of the time axis, placed as a fraction of the axis width. */
export interface TimeSegment {
  from_ms: number;
  until_ms: number;
  start: number;
  size: number;
}

/**
 * Cuts the longest quiet gaps out of a time axis. A cascade is seconds of noise inside minutes of
 * silence, so an even axis would press everything worth reading into one spot. Each stretch stays
 * linear, and busier ones get more room.
 */
export function timeSegments(times: readonly number[], { max, minGap, cut }: { max: number; minGap: number; cut: number }): TimeSegment[] {
  const sorted = [...times].sort((a, b) => a - b);
  if (!sorted.length) return [];
  const cuts = sorted
    .map((at, i) => ({ i, gap: at - (sorted[i - 1] ?? at) }))
    .filter((c) => c.gap >= minGap)
    .sort((a, b) => b.gap - a.gap)
    .slice(0, max - 1)
    .map((c) => c.i)
    .sort((a, b) => a - b);
  const runs = [0, ...cuts].map((from, n) => sorted.slice(from, cuts[n]));
  const weights = runs.map((run) => run.length ** 0.6 + 0.6);
  const unit = (1 - cut * cuts.length) / weights.reduce((a, b) => a + b, 0);
  let start = 0;
  return runs.map((run, n) => {
    const size = (weights[n] ?? 0) * unit;
    const segment = { from_ms: run[0] ?? 0, until_ms: run[run.length - 1] ?? 0, start, size };
    start += size + cut;
    return segment;
  });
}

/** Where a moment falls on an axis `width` wide. A stretch with a single moment puts it in the middle. */
export function placeTime(segments: readonly TimeSegment[], ms: number, width: number, inset = 0): number {
  const segment = segments.find((s) => ms <= s.until_ms) ?? segments[segments.length - 1];
  if (!segment) return 0;
  const length = segment.until_ms - segment.from_ms;
  const share = length ? Math.min(1, Math.max(0, (ms - segment.from_ms) / length)) : 0.5;
  const room = Math.max(0, segment.size * width - inset * 2);
  return segment.start * width + inset + share * room;
}

export interface MarkCluster<T> {
  /** Where the first and the last mark fall. */
  from: number;
  to: number;
  items: T[];
}

export const clusterCentre = ({ from, to }: Pick<MarkCluster<unknown>, "from" | "to">) => (from + to) / 2;

/** Joins marks whose labels would collide, and keeps their order. The centres that remain are at least `room` apart. */
export function clusterMarks<T extends { at_ms: number }>(marks: readonly T[], at: (ms: number) => number, room: number): MarkCluster<T>[] {
  const clusters: MarkCluster<T>[] = [];
  for (const mark of [...marks].sort((a, b) => a.at_ms - b.at_ms)) {
    const x = at(mark.at_ms);
    let next: MarkCluster<T> = { from: x, to: x, items: [mark] };
    for (let last = clusters[clusters.length - 1]; last && clusterCentre(next) - clusterCentre(last) < room; last = clusters[clusters.length - 1]) {
      clusters.pop();
      next = { from: last.from, to: next.to, items: [...last.items, ...next.items] };
    }
    clusters.push(next);
  }
  return clusters;
}

/** Pure helpers for rendering Alertmanager PromQL charts and tables. */
import type {
  Incident,
  PromqlIncidentResponse,
  PromqlInstantRow,
  PromqlPoint,
  PromqlRange,
  PromqlSeries,
} from "./types";

export const PROMQL_RANGES: readonly PromqlRange[] = ["15m", "1h", "6h", "24h"];

function decodeQueryComponent(raw: string): string {
  const spaced = raw.replace(/\+/g, " ");
  try {
    return decodeURIComponent(spaced);
  } catch {
    return spaced;
  }
}

/** Extracts a PromQL expression from an Alertmanager generatorURL (`g0.expr` or `expr`). */
export function extractGeneratorUrlExpression(generatorUrl: string | undefined): string | undefined {
  const trimmed = (generatorUrl ?? "").trim();
  const queryStart = trimmed.indexOf("?");
  if (!trimmed || queryStart < 0) return undefined;
  let query = trimmed.slice(queryStart + 1);
  const hash = query.indexOf("#");
  if (hash >= 0) query = query.slice(0, hash);
  let fallback: string | undefined;
  for (const part of query.split("&")) {
    if (part.startsWith("g0.expr=")) {
      const decoded = decodeQueryComponent(part.slice("g0.expr=".length)).trim();
      if (decoded) return decoded;
    } else if (part.startsWith("expr=") && fallback === undefined) {
      const decoded = decodeQueryComponent(part.slice("expr=".length)).trim();
      if (decoded) fallback = decoded;
    }
  }
  return fallback;
}

/** Explicit `promql`/`expr` incident attributes first, then the generatorURL query string. */
export function extractIncidentPromql(incident: Pick<Incident, "attributes">): string | undefined {
  const attrs = incident.attributes ?? {};
  const direct = attrs.promql?.trim() || attrs.expr?.trim();
  if (direct) return direct;
  return extractGeneratorUrlExpression(attrs.generator_url);
}

/** True when an Alertmanager incident carries enough information to visualize its trigger metric. */
export function hasPromqlTrigger(incident: Pick<Incident, "source_type" | "attributes">): boolean {
  return incident.source_type === "alertmanager" && Boolean(extractIncidentPromql(incident));
}

function trimFixed(value: number, digits: number): string {
  let text = value.toFixed(digits);
  if (text.includes(".")) text = text.replace(/0+$/, "").replace(/\.$/, "");
  return text === "-0" ? "0" : text;
}

function formatCompactExponential(value: number, fractionDigits = 2): string {
  const [mantissa, exponent] = value.toExponential(fractionDigits).split("e");
  const cleanMantissa = mantissa!.includes(".") ? mantissa!.replace(/0+$/, "").replace(/\.$/, "") : mantissa!;
  return `${cleanMantissa}e${exponent}`;
}

/** Compact, readable PromQL values with scientific fallback only at extreme magnitudes. */
export function formatPromqlValue(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Infinity) return "+Inf";
  if (value === -Infinity) return "-Inf";
  if (value === 0) return "0";

  const abs = Math.abs(value);
  if (abs < 1e-10 || abs >= 1e15) {
    return formatCompactExponential(value, 2);
  }
  const sign = value < 0 ? "-" : "";
  const units: { threshold: number; suffix: string }[] = [
    { threshold: 1_000_000_000, suffix: "B" },
    { threshold: 1_000_000, suffix: "M" },
    { threshold: 1_000, suffix: "K" },
  ];
  for (const unit of units) {
    if (abs >= unit.threshold) {
      const scaled = abs / unit.threshold;
      const digits = scaled >= 100 ? 0 : scaled >= 10 ? 1 : 2;
      const rounded = trimFixed(scaled, digits);
      if (Number(rounded) >= 1_000 && unit.suffix !== "B") {
        const larger = units[units.indexOf(unit) - 1]!;
        return `${sign}${trimFixed(abs / larger.threshold, 2)}${larger.suffix}`;
      }
      return `${sign}${rounded}${unit.suffix}`;
    }
  }

  // Four significant digits in plain decimal notation for normal fractional ranges.
  const magnitude = Math.floor(Math.log10(abs));
  const digits = Math.min(12, Math.max(0, 3 - magnitude));
  const rounded = trimFixed(value, digits);
  return rounded === "-0" ? "0" : rounded;
}

/**
 * Formats Y-axis ticks so distinct finite ticks never collapse onto duplicate labels
 * (e.g. high-offset narrow ranges like [1e12, 1e12 + 1] display base + "+delta").
 */
export function formatPromqlTickLabels(ticks: number[]): string[] {
  const baseLabels = ticks.map(formatPromqlValue);
  const distinctValues = new Set(ticks.filter(Number.isFinite));
  if (distinctValues.size <= 1 || new Set(baseLabels).size === ticks.length) {
    return baseLabels;
  }
  let minStep = Infinity;
  for (let i = 1; i < ticks.length; i++) {
    const diff = Math.abs(ticks[i]! - ticks[i - 1]!);
    if (diff > 0 && diff < minStep) minStep = diff;
  }
  if (!Number.isFinite(minStep) || minStep <= 0) return baseLabels;
  const maxAbs = Math.max(...ticks.map((v) => Math.abs(v)));
  if (maxAbs / minStep > 1e5) {
    const anchor = ticks[0]!;
    return ticks.map((tick, index) => {
      if (index === 0) return formatPromqlValue(anchor);
      const delta = tick - anchor;
      return `${delta >= 0 ? "+" : ""}${formatPromqlValue(delta)}`;
    });
  }
  const fracDigits = Math.min(12, Math.max(0, Math.ceil(-Math.log10(minStep)) + 1));
  const fixed = ticks.map((tick) => trimFixed(tick, fracDigits));
  if (new Set(fixed).size === ticks.length) return fixed;
  return ticks.map((tick) => formatCompactExponential(tick, 4));
}

/** Overflow-safe normalization of a finite Y value into [0, 1] for SVG scaling. */
export function normalizePromqlY(value: number, min: number, max: number): number {
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    return 0.5;
  }
  const span = max - min;
  if (Number.isFinite(span) && span > 0) {
    const diff = value - min;
    if (Number.isFinite(diff)) {
      return Math.min(1, Math.max(0, diff / span));
    }
  }
  const halfMin = min * 0.5;
  const halfMax = max * 0.5;
  const halfSpan = halfMax - halfMin;
  if (!Number.isFinite(halfSpan) || halfSpan <= 0) return 0.5;
  return Math.min(1, Math.max(0, (value * 0.5 - halfMin) / halfSpan));
}

/** Splits a sorted point series wherever the sampling gap exceeds 2.5 steps (at least 60 s). */
export function buildPromqlSegments(points: PromqlPoint[], stepSec: number): PromqlPoint[][] {
  const sorted = points
    .filter((point) => Number.isFinite(point.ts_ms) && Number.isFinite(point.value))
    .slice()
    .sort((a, b) => a.ts_ms - b.ts_ms);
  if (sorted.length === 0) return [];
  const step = Number.isFinite(stepSec) ? Math.max(0, stepSec) : 0;
  const gapMs = Math.max(step * 2_500, 60_000);
  const segments: PromqlPoint[][] = [];
  let current: PromqlPoint[] = [sorted[0]!];
  for (let i = 1; i < sorted.length; i++) {
    const previous = sorted[i - 1]!;
    const point = sorted[i]!;
    if (point.ts_ms - previous.ts_ms > gapMs) {
      segments.push(current);
      current = [point];
    } else {
      current.push(point);
    }
  }
  segments.push(current);
  return segments;
}

function clampFiniteMin(value: number): number {
  if (Number.isFinite(value)) return value;
  return value === Infinity ? Number.MAX_VALUE : -Number.MAX_VALUE;
}

function clampFiniteMax(value: number): number {
  if (Number.isFinite(value)) return value;
  return value === -Infinity ? -Number.MAX_VALUE : Number.MAX_VALUE;
}

function domainMidpoint(min: number, max: number): number {
  const span = max - min;
  return Number.isFinite(span) ? min + span / 2 : min / 2 + max / 2;
}

/** Clean padded y-domain with exactly three ticks, preserving precision across all magnitudes. */
export function computeYDomain(series: PromqlSeries[]): { min: number; max: number; ticks: number[] } {
  let dataMin = Infinity;
  let dataMax = -Infinity;
  for (const item of series) {
    for (const point of item.points) {
      if (!Number.isFinite(point.value)) continue;
      if (point.value < dataMin) dataMin = point.value;
      if (point.value > dataMax) dataMax = point.value;
    }
  }
  if (!Number.isFinite(dataMin) || !Number.isFinite(dataMax)) {
    return { min: 0, max: 1, ticks: [0, 0.5, 1] };
  }
  if (dataMin === dataMax) {
    const pad = Math.max(
      Math.abs(dataMin) * 0.1,
      Number.EPSILON * Math.max(1, Math.abs(dataMin)) * 1000,
      dataMin === 0 ? 1 : 0,
    );
    if (dataMin === 0) return { min: 0, max: 1, ticks: [0, 0.5, 1] };
    const min = clampFiniteMin(dataMin - pad);
    const max = clampFiniteMax(dataMin + pad);
    const mid = domainMidpoint(min, max);
    return { min, max, ticks: [min, mid, max] };
  }

  const span = dataMax - dataMin;
  if (!Number.isFinite(span)) {
    const mid = domainMidpoint(dataMin, dataMax);
    return { min: dataMin, max: dataMax, ticks: [dataMin, mid, dataMax] };
  }
  const precisionPad = Number.EPSILON * Math.max(1, Math.abs(dataMin), Math.abs(dataMax)) * 4;
  const pad = Math.max(span * 0.1, precisionPad);
  const anchorAtZero = dataMin >= 0 && dataMin <= span * 0.25;
  const min = clampFiniteMin(anchorAtZero ? 0 : dataMin - pad);
  const max = clampFiniteMax(dataMax + pad);
  const mid = domainMidpoint(min, max);
  return { min, max, ticks: [min, mid, max] };
}

/** Table rows prefer Prometheus' instant query, falling back to each series' latest point. */
export function buildPromqlTableRows(
  data: Pick<PromqlIncidentResponse, "instant" | "series">,
): PromqlInstantRow[] {
  if (data.instant.length > 0) return data.instant;
  const rows: PromqlInstantRow[] = [];
  for (const series of data.series) {
    const last = series.points.filter((point) => Number.isFinite(point.ts_ms) && Number.isFinite(point.value)).at(-1);
    const value = series.latest_value ?? last?.value;
    const timestamp = series.latest_at_ms ?? last?.ts_ms;
    if (value === null || value === undefined || timestamp === null || timestamp === undefined) continue;
    rows.push({
      label: series.label,
      metric: series.metric,
      matched_incident: series.matched_incident,
      match_score: series.match_score,
      value,
      timestamp_ms: timestamp,
    });
  }
  return rows;
}

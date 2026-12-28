import { cn } from "cn";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  LineChartIcon,
  RefreshCwIcon,
  Table2Icon,
} from "lucide-react";
import { useId, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { CopyButton, Panel } from "@/components/kit";
import { fullTime, time } from "@/lib/format";
import { useI18n, type Locale } from "@/lib/i18n";
import {
  PROMQL_RANGES,
  buildPromqlSegments,
  buildPromqlTableRows,
  computeYDomain,
  formatPromqlTickLabels,
  formatPromqlValue,
  hasPromqlTrigger,
  normalizePromqlY,
} from "@/lib/promql";
import { useIncidentPromql } from "@/lib/queries";
import type { Incident, PromqlIncidentResponse, PromqlPoint, PromqlRange, PromqlSeries } from "@/lib/types";

export type PromqlViewMode = "chart" | "table";

const WIDTH = 720;
const HEIGHT = 220;
const PAD = { top: 16, right: 16, bottom: 28, left: 54 };
const PLOT_WIDTH = WIDTH - PAD.left - PAD.right;
const PLOT_HEIGHT = HEIGHT - PAD.top - PAD.bottom;

function safeExternalUrl(value: string | undefined): string | null {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

function finitePoints(series: PromqlSeries): PromqlPoint[] {
  return series.points.filter((point) => Number.isFinite(point.ts_ms) && Number.isFinite(point.value));
}

function latestValueOf(series: PromqlSeries | undefined): number | null {
  if (!series) return null;
  if (series.latest_value !== null && Number.isFinite(series.latest_value)) return series.latest_value;
  const points = finitePoints(series);
  return points.at(-1)?.value ?? null;
}

function nearestIndex(values: number[], target: number): number {
  if (values.length === 0) return -1;
  let best = 0;
  let bestDiff = Math.abs(values[0]! - target);
  for (let i = 1; i < values.length; i++) {
    const diff = Math.abs(values[i]! - target);
    if (diff < bestDiff) {
      best = i;
      bestDiff = diff;
    }
  }
  return best;
}

function nearestPoint(points: PromqlPoint[], timestamp: number): PromqlPoint | undefined {
  let best: PromqlPoint | undefined;
  let bestDiff = Infinity;
  for (const point of points) {
    const diff = Math.abs(point.ts_ms - timestamp);
    if (diff < bestDiff) {
      best = point;
      bestDiff = diff;
    }
  }
  return best;
}

function formatAxisTime(ms: number, range: PromqlRange, locale: Locale): string {
  const tag = locale === "pl" ? "pl-PL" : "en-US";
  try {
    return new Intl.DateTimeFormat(
      tag,
      range === "24h" ? { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" },
    ).format(new Date(ms));
  } catch {
    return time(ms, locale);
  }
}

function metricEntries(metric: Record<string, string>): [string, string][] {
  return Object.entries(metric)
    .filter(([, value]) => value.trim() !== "")
    .sort(([a], [b]) => {
      if (a === "__name__") return -1;
      if (b === "__name__") return 1;
      return a.localeCompare(b);
    });
}

function PromqlChart({ data }: { data: PromqlIncidentResponse }) {
  const { locale, t } = useI18n();
  const clipId = `promql-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [onlyMatched, setOnlyMatched] = useState(false);
  const [hoverTs, setHoverTs] = useState<number | null>(null);

  const allSeries = data.series;
  const matchedCount = allSeries.filter((series) => series.matched_incident).length;
  const canFilter = allSeries.length > 1 && matchedCount > 0 && matchedCount < allSeries.length;
  const shownSeries = canFilter && onlyMatched ? allSeries.filter((series) => series.matched_incident) : allSeries;
  const plotSeries = shownSeries
    .map((series) => ({ series, points: finitePoints(series).slice().sort((a, b) => a.ts_ms - b.ts_ms) }))
    .filter((entry) => entry.points.length > 0);

  const times = Array.from(new Set(plotSeries.flatMap((entry) => entry.points.map((point) => point.ts_ms)))).sort(
    (a, b) => a - b,
  );
  const activeIndex = hoverTs === null ? -1 : nearestIndex(times, hoverTs);
  const activeTime = activeIndex >= 0 ? (times[activeIndex] ?? null) : null;

  const rawStart = data.start_ms;
  const rawEnd = data.end_ms;
  const start = Number.isFinite(rawStart) ? rawStart : 0;
  const end = Number.isFinite(rawEnd) && rawEnd > start ? rawEnd : start + 1;
  const xOf = (timestamp: number) =>
    PAD.left + Math.min(1, Math.max(0, (timestamp - start) / (end - start))) * PLOT_WIDTH;

  const domain = computeYDomain(plotSeries.map((entry) => ({ ...entry.series, points: entry.points })));
  const tickLabels = formatPromqlTickLabels(domain.ticks);
  const yOf = (value: number) => PAD.top + (1 - normalizePromqlY(value, domain.min, domain.max)) * PLOT_HEIGHT;

  const markers: { key: "opened" | "resolved"; at: number; label: string }[] = [];
  if (Number.isFinite(data.opened_at_ms) && data.opened_at_ms >= start && data.opened_at_ms <= end) {
    markers.push({ key: "opened", at: data.opened_at_ms, label: t("promql.markerOpened") });
  }
  if (
    data.resolved_at_ms !== null &&
    Number.isFinite(data.resolved_at_ms) &&
    data.resolved_at_ms >= start &&
    data.resolved_at_ms <= end
  ) {
    markers.push({ key: "resolved", at: data.resolved_at_ms, label: t("promql.markerResolved") });
  }

  const tooltipRows =
    activeTime === null
      ? []
      : plotSeries.flatMap((entry) => {
          const point = nearestPoint(entry.points, activeTime);
          if (!point) return [];
          const tolerance = Math.max(data.step_sec * 1_500, 60_000);
          if (Math.abs(point.ts_ms - activeTime) > tolerance) return [];
          return [{ series: entry.series, point }];
        });

  const handlePointerMove = (event: ReactPointerEvent<SVGSVGElement>) => {
    if (times.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((event.clientX - rect.left) / rect.width) * WIDTH;
    const ratio = Math.min(1, Math.max(0, (svgX - PAD.left) / PLOT_WIDTH));
    const target = start + ratio * (end - start);
    const index = nearestIndex(times, target);
    if (index >= 0) setHoverTs(times[index] ?? null);
  };

  const handleKeyDown = (event: ReactKeyboardEvent<SVGSVGElement>) => {
    if (times.length === 0) return;
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      const direction = event.key === "ArrowRight" ? 1 : -1;
      const current = activeIndex >= 0 ? activeIndex : direction > 0 ? -1 : times.length;
      const next = Math.min(times.length - 1, Math.max(0, current + direction));
      setHoverTs(times[next] ?? null);
    } else if (event.key === "Home") {
      event.preventDefault();
      setHoverTs(times[0] ?? null);
    } else if (event.key === "End") {
      event.preventDefault();
      setHoverTs(times[times.length - 1] ?? null);
    } else if (event.key === "Escape") {
      setHoverTs(null);
    }
  };

  return (
    <div className="px-4 pb-3">
      {plotSeries.length === 0 ? (
        <p role="status" className="py-6 text-center text-sm text-muted-foreground">
          {allSeries.length > 0 ? t("promql.noPoints") : t("promql.noSeries")}
        </p>
      ) : (
        <div className="relative">
          <svg
            role="img"
            tabIndex={0}
            aria-label={t("promql.chartAria")}
            viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
            data-promql-chart
            className="h-auto w-full touch-none rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onPointerMove={handlePointerMove}
            onPointerLeave={() => setHoverTs(null)}
            onBlur={() => setHoverTs(null)}
            onKeyDown={handleKeyDown}
          >
            <defs>
              <clipPath id={clipId}>
                <rect x={PAD.left} y={PAD.top} width={PLOT_WIDTH} height={PLOT_HEIGHT} />
              </clipPath>
            </defs>
            {domain.ticks.map((tick, index) => {
              const y = yOf(tick);
              return (
                <g key={index}>
                  <line
                    data-gridline="true"
                    x1={PAD.left}
                    x2={WIDTH - PAD.right}
                    y1={y}
                    y2={y}
                    stroke="var(--border)"
                    strokeWidth="1"
                  />
                  <text
                    x={PAD.left - 8}
                    y={y + 3.5}
                    textAnchor="end"
                    fill="var(--muted-foreground)"
                    fontSize="10"
                    fontFamily="var(--font-mono)"
                    className="tabular-nums"
                  >
                    {tickLabels[index]}
                  </text>
                </g>
              );
            })}
            {[0, 0.5, 1].map((ratio, index) => (
              <text
                key={ratio}
                x={PAD.left + ratio * PLOT_WIDTH}
                y={HEIGHT - 8}
                textAnchor={index === 0 ? "start" : index === 2 ? "end" : "middle"}
                fill="var(--muted-foreground)"
                fontSize="10"
                fontFamily="var(--font-mono)"
                className="tabular-nums"
              >
                {formatAxisTime(start + ratio * (end - start), data.range, locale)}
              </text>
            ))}
            {markers.map((marker) => {
              const x = xOf(marker.at);
              const anchorEnd = x > WIDTH - 80;
              return (
                <g key={marker.key} data-reference={marker.key}>
                  <line
                    x1={x}
                    x2={x}
                    y1={PAD.top}
                    y2={PAD.top + PLOT_HEIGHT}
                    stroke="var(--muted-foreground)"
                    strokeOpacity="0.45"
                    strokeWidth="1"
                    strokeDasharray="4 4"
                  />
                  <text
                    x={anchorEnd ? x - 3 : x + 3}
                    y={PAD.top + 10}
                    textAnchor={anchorEnd ? "end" : "start"}
                    fill="var(--muted-foreground)"
                    fontSize="9"
                    fontFamily="var(--font-mono)"
                  >
                    {marker.label}
                  </text>
                </g>
              );
            })}
            <g clipPath={`url(#${clipId})`}>
              {plotSeries.map(({ series, points }) => {
                const segments = buildPromqlSegments(points, data.step_sec);
                const stroke = series.matched_incident ? "var(--primary)" : "var(--muted-foreground)";
                const strokeWidth = series.matched_incident ? 2 : 1.25;
                const opacity = series.matched_incident ? 1 : 0.65;
                return (
                  <g key={series.id} data-series-id={series.id} data-matched={series.matched_incident ? "true" : "false"}>
                    {segments.map((segment, segmentIndex) =>
                      segment.length >= 2 ? (
                        <polyline
                          key={`segment-${segmentIndex}`}
                          data-series-line={series.id}
                          points={segment.map((point) => `${xOf(point.ts_ms)},${yOf(point.value)}`).join(" ")}
                          fill="none"
                          stroke={stroke}
                          strokeWidth={strokeWidth}
                          strokeOpacity={opacity}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      ) : (
                        <circle
                          key={`point-${segmentIndex}`}
                          data-isolated-point="true"
                          data-series-dot={series.id}
                          cx={xOf(segment[0]!.ts_ms)}
                          cy={yOf(segment[0]!.value)}
                          r={series.matched_incident ? 3 : 2.5}
                          fill={stroke}
                          fillOpacity={opacity}
                        />
                      ),
                    )}
                  </g>
                );
              })}
            </g>
            {activeTime !== null && (
              <g pointerEvents="none">
                <line
                  x1={xOf(activeTime)}
                  x2={xOf(activeTime)}
                  y1={PAD.top}
                  y2={PAD.top + PLOT_HEIGHT}
                  stroke="var(--foreground)"
                  strokeOpacity="0.22"
                  strokeWidth="1"
                  strokeDasharray="2 3"
                />
                {tooltipRows.map(({ series, point }) => (
                  <circle
                    key={series.id}
                    cx={xOf(point.ts_ms)}
                    cy={yOf(point.value)}
                    r={series.matched_incident ? 3.5 : 2.5}
                    fill={series.matched_incident ? "var(--primary)" : "var(--muted-foreground)"}
                    stroke="var(--card)"
                    strokeWidth="1.5"
                  />
                ))}
              </g>
            )}
          </svg>
          {activeTime !== null && tooltipRows.length > 0 && (
            <div
              role="tooltip"
              className="pointer-events-none absolute top-2 z-10 min-w-44 max-w-72 rounded-md border bg-popover px-3 py-2 text-xs shadow-md"
              style={{
                left: `${(xOf(activeTime) / WIDTH) * 100}%`,
                transform: xOf(activeTime) > WIDTH * 0.65 ? "translateX(calc(-100% - 10px))" : "translateX(10px)",
              }}
            >
              <p className="mb-1.5 font-mono text-[10px] text-muted-foreground">{fullTime(activeTime, locale)}</p>
              <ul className="flex flex-col gap-1">
                {tooltipRows.map(({ series, point }) => (
                  <li key={series.id} className="flex items-center justify-between gap-3">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={cn(
                          "size-1.5 shrink-0 rounded-full",
                          series.matched_incident ? "bg-primary" : "bg-muted-foreground/60",
                        )}
                        aria-hidden="true"
                      />
                      <span className={cn("truncate", !series.matched_incident && "text-muted-foreground")}>{series.label}</span>
                    </span>
                    <span className={cn("shrink-0 font-mono tabular-nums", series.matched_incident && "font-semibold")}>
                      {formatPromqlValue(point.value)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {allSeries.length > 0 && (
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-2">
          {canFilter && (
            <div role="group" aria-label={t("promql.seriesFilterAria")} className="inline-flex overflow-hidden rounded-md border text-[11px]">
              <button
                type="button"
                aria-pressed={!onlyMatched}
                onClick={() => setOnlyMatched(false)}
                className={cn(
                  "px-2 py-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  !onlyMatched ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("promql.filterAll")}
              </button>
              <button
                type="button"
                aria-pressed={onlyMatched}
                onClick={() => setOnlyMatched(true)}
                className={cn(
                  "border-l px-2 py-1 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  onlyMatched ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
                )}
              >
                {t("promql.filterMatched")}
              </button>
            </div>
          )}
          <ul aria-label={t("promql.seriesAria")} className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            {shownSeries.map((series) => (
              <li key={series.id} className="flex min-w-0 items-center gap-1.5 text-xs">
                <span
                  className={cn(
                    "h-0.5 w-4 shrink-0 rounded-full",
                    series.matched_incident ? "bg-primary" : "bg-muted-foreground/50",
                  )}
                  aria-hidden="true"
                />
                <span
                  className={cn(
                    "max-w-52 truncate",
                    series.matched_incident ? "font-medium text-foreground" : "text-muted-foreground",
                  )}
                  title={series.label}
                >
                  {series.label}
                </span>
                {series.latest_value !== null && Number.isFinite(series.latest_value) && (
                  <span
                    className={cn(
                      "font-mono tabular-nums",
                      series.matched_incident ? "text-foreground" : "text-muted-foreground",
                    )}
                  >
                    {formatPromqlValue(series.latest_value)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function PromqlTable({ data }: { data: PromqlIncidentResponse }) {
  const { locale, t } = useI18n();
  const rows = buildPromqlTableRows(data);
  if (rows.length === 0) {
    return (
      <p role="status" className="px-4 py-6 text-center text-sm text-muted-foreground">
        {t("promql.noSeries")}
      </p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table data-promql-table className="w-full border-separate border-spacing-0 text-sm">
        <thead>
          <tr className="text-left text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
            <th scope="col" className="py-2 pr-3 pl-4 font-medium">
              {t("promql.colSeries")}
            </th>
            <th scope="col" className="py-2 pr-3 text-right font-medium">
              {t("promql.colValue")}
            </th>
            <th scope="col" className="py-2 pr-4 text-right font-medium">
              {t("promql.colTime")}
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => {
            const entries = metricEntries(row.metric);
            return (
              <tr key={`${row.label}:${index}`} data-matched={row.matched_incident ? "true" : "false"} className={cn(row.matched_incident && "bg-primary/5")}>
                <td
                  className={cn(
                    "border-t border-border py-2.5 pr-3 pl-4 align-top",
                    row.matched_incident ? "border-l-2 border-l-primary" : "border-l-2 border-l-transparent",
                  )}
                >
                  <p className={cn("font-medium", !row.matched_incident && "text-foreground/80")}>{row.label}</p>
                  {entries.length > 0 && (
                    <div className="mt-1 flex flex-wrap gap-1">
                      {entries.map(([key, value]) => (
                        <span
                          key={key}
                          className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                        >
                          {key}={value}
                        </span>
                      ))}
                    </div>
                  )}
                </td>
                <td className="border-t border-border py-2.5 pr-3 text-right align-top font-mono tabular-nums">
                  {formatPromqlValue(row.value)}
                </td>
                <td className="border-t border-border py-2.5 pr-4 text-right align-top font-mono text-xs text-muted-foreground tabular-nums">
                  {time(row.timestamp_ms, locale)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export interface IncidentPromqlCardViewProps {
  data: PromqlIncidentResponse;
  mode: PromqlViewMode;
  range: PromqlRange;
  onModeChange: (mode: PromqlViewMode) => void;
  onRangeChange: (range: PromqlRange) => void;
  onRefresh: () => void;
  refreshing?: boolean;
  error?: string | null;
}

/** Presentational PromQL card. Kept free of data hooks so every state can be rendered in tests. */
export function IncidentPromqlCardView({
  data,
  mode,
  range,
  onModeChange,
  onRangeChange,
  onRefresh,
  refreshing = false,
  error = null,
}: IncidentPromqlCardViewProps) {
  const { t } = useI18n();
  const [footerOpen, setFooterOpen] = useState(false);
  const expr = data.expr.trim();
  const safeGeneratorUrl = safeExternalUrl(data.generator_url);
  const queryError = error?.trim() ?? "";
  const responseError = data.error.trim();
  const failureMessage =
    queryError || responseError || (data.ok === false ? t("promql.errorTitle") : "");
  const hasFailure = Boolean(failureMessage);

  if (!data.configured) {
    if (!expr) return null;
    return (
      <section data-promql-card data-configured="false" className="rounded-lg border bg-card">
        <div className="flex flex-wrap items-start gap-3 px-4 py-3.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
            <LineChartIcon className="size-4" />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <h2 className="text-sm font-semibold">{t("promql.title")}</h2>
            <div className="flex items-start gap-1.5">
              <code
                data-promql-expr
                className="min-w-0 flex-1 rounded-md bg-muted/60 px-2.5 py-1.5 font-mono text-xs break-all text-foreground/90"
              >
                {expr}
              </code>
              <div className="flex shrink-0 items-center gap-0.5">
                <CopyButton text={data.expr} label={t("promql.copyExpr")} />
                {safeGeneratorUrl && (
                  <Button variant="ghost" size="icon-xs" asChild>
                    <a
                      href={safeGeneratorUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={t("promql.openPrometheus")}
                      title={t("promql.openPrometheus")}
                    >
                      <ExternalLinkIcon />
                    </a>
                  </Button>
                )}
              </div>
            </div>
            <p className="text-xs text-muted-foreground">{t("promql.unconfiguredHint")}</p>
            {hasFailure && (
              <p role="alert" className="text-xs text-destructive/85">
                {failureMessage}
              </p>
            )}
          </div>
        </div>
      </section>
    );
  }

  const headline =
    data.series.find((series) => series.matched_incident && latestValueOf(series) !== null) ??
    data.series.find((series) => series.matched_incident) ??
    data.series.find((series) => latestValueOf(series) !== null) ??
    data.series[0];
  const headlineValue = latestValueOf(headline);
  const displayedRange = data.range;
  const staleRange = displayedRange !== range;
  const hasRetainedData = data.series.length > 0 || data.instant.length > 0;
  const showBody = !hasFailure || hasRetainedData;

  return (
    <section
      data-promql-card
      data-configured="true"
      data-mode={mode}
      data-promql-range={displayedRange}
      className="overflow-hidden rounded-lg border bg-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground" aria-hidden="true">
            <LineChartIcon className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">{t("promql.title")}</h2>
              <Badge
                variant="outline"
                className={cn(
                  "gap-1.5 font-mono text-[10px] tracking-wide uppercase",
                  data.window_mode === "live" ? "border-primary/30 text-primary" : "text-muted-foreground",
                )}
              >
                <span
                  className={cn(
                    "size-1.5 rounded-full",
                    data.window_mode === "live" ? "bg-primary" : "bg-muted-foreground/60",
                  )}
                  aria-hidden="true"
                />
                {data.window_mode === "live" ? t("promql.live") : t("promql.frozen")}
              </Badge>
              <Badge
                variant="outline"
                data-promql-range-badge={displayedRange}
                className="font-mono text-[10px] tracking-wide uppercase text-muted-foreground"
              >
                {displayedRange}
              </Badge>
            </div>
            <div className="flex min-w-0 items-baseline gap-2">
              {headlineValue !== null && (
                <span className="font-mono text-base font-semibold tabular-nums">{formatPromqlValue(headlineValue)}</span>
              )}
              {headline?.label && <span className="truncate text-xs text-muted-foreground">{headline.label}</span>}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={mode}
            onValueChange={(value) => value && onModeChange(value as PromqlViewMode)}
            aria-label={t("promql.modeToggleAria")}
          >
            <ToggleGroupItem value="chart">
              <LineChartIcon className="size-3.5" aria-hidden="true" />
              {t("promql.chart")}
            </ToggleGroupItem>
            <ToggleGroupItem value="table">
              <Table2Icon className="size-3.5" aria-hidden="true" />
              {t("promql.table")}
            </ToggleGroupItem>
          </ToggleGroup>
          <div role="group" aria-label={t("promql.rangeAria")} className="inline-flex items-center gap-0.5 rounded-md border bg-card p-0.5">
            {PROMQL_RANGES.map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={option === displayedRange}
                onClick={() => onRangeChange(option)}
                className={cn(
                  "rounded px-2 py-1 font-mono text-[11px] tabular-nums transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  option === displayedRange
                    ? "bg-primary/10 font-semibold text-primary"
                    : "text-muted-foreground hover:bg-muted hover:text-foreground",
                )}
              >
                {option}
              </button>
            ))}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            onClick={onRefresh}
            disabled={refreshing}
            aria-label={t("promql.refresh")}
            title={t("promql.refresh")}
          >
            <RefreshCwIcon className={cn(refreshing && "animate-spin")} />
          </Button>
        </div>
      </div>
      {hasFailure && (
        <div
          role="alert"
          className="mx-4 my-4 flex items-start gap-2.5 rounded-lg border border-destructive/25 bg-destructive/5 p-3 text-sm"
        >
          <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
          <div className="min-w-0">
            <p className="font-medium text-foreground">{t("promql.errorTitle")}</p>
            {failureMessage !== t("promql.errorTitle") && (
              <p className="break-words text-muted-foreground">{failureMessage}</p>
            )}
            {staleRange && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t("promql.staleError", { requested: range, displayed: displayedRange })}
              </p>
            )}
          </div>
        </div>
      )}
      {staleRange && !hasFailure && (
        <p
          role="status"
          className="mx-4 mt-4 rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
        >
          {refreshing
            ? t("promql.staleLoading", { requested: range, displayed: displayedRange })
            : t("promql.staleRange", { requested: range, displayed: displayedRange })}
        </p>
      )}
      {showBody &&
        (mode === "chart" ? <PromqlChart data={data} /> : <PromqlTable data={data} />)}
      {data.truncated_series > 0 && !hasFailure && (
        <p className="px-4 pb-3 text-xs text-muted-foreground">
          {t("promql.truncated", { count: data.truncated_series })}
        </p>
      )}
      {(expr || safeGeneratorUrl) && (
        <div className="border-t">
          <button
            type="button"
            onClick={() => setFooterOpen((open) => !open)}
            aria-expanded={footerOpen}
            className="flex w-full items-center gap-1.5 px-4 py-2.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            {footerOpen ? (
              <ChevronDownIcon className="size-3.5" aria-hidden="true" />
            ) : (
              <ChevronRightIcon className="size-3.5" aria-hidden="true" />
            )}
            {t("promql.exprToggle")}
          </button>
          {footerOpen && (
            <div className="flex items-start gap-2 border-t bg-muted/20 px-4 py-3">
              <code data-promql-expr className="min-w-0 flex-1 font-mono text-xs break-all text-foreground/90">
                {expr || t("promql.noExpr")}
              </code>
              <div className="flex shrink-0 items-center gap-0.5">
                {expr && <CopyButton text={data.expr} label={t("promql.copyExpr")} />}
                {safeGeneratorUrl && (
                  <Button variant="ghost" size="icon-xs" asChild>
                    <a
                      href={safeGeneratorUrl}
                      target="_blank"
                      rel="noreferrer"
                      aria-label={t("promql.openPrometheus")}
                      title={t("promql.openPrometheus")}
                    >
                      <ExternalLinkIcon />
                    </a>
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** Incident PromQL chart / table card: fetches on demand, never blocks the incident page. */
export function IncidentPromqlCard({ incident }: { incident: Incident }) {
  const { t } = useI18n();
  const [mode, setMode] = useState<PromqlViewMode>("chart");
  const [range, setRange] = useState<PromqlRange>("1h");
  const triggered = hasPromqlTrigger(incident);
  const query = useIncidentPromql(incident.id, range, triggered);
  const queryError =
    query.isError || query.error
      ? (query.error?.message ?? t("promql.errorTitle"))
      : null;

  if (!triggered) return null;
  if (query.data === undefined) {
    if (queryError) {
      return (
        <Panel role="alert" data-promql-card className="flex flex-col gap-2.5 p-4">
          <div className="flex items-center gap-2">
            <AlertTriangleIcon className="size-4 text-destructive" aria-hidden="true" />
            <p className="text-sm font-medium">{t("promql.loadFailed")}</p>
          </div>
          <p className="text-xs text-muted-foreground">{queryError}</p>
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              <RefreshCwIcon data-icon="inline-start" />
              {t("common.tryAgain")}
            </Button>
          </div>
        </Panel>
      );
    }
    return (
      <Panel aria-busy="true" data-promql-card className="overflow-hidden">
        <div className="flex items-center gap-3 border-b px-4 py-3">
          <Skeleton className="size-8 rounded-md" />
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-3 w-48" />
          </div>
        </div>
        <div className="p-4">
          <Skeleton className="h-44 w-full" />
        </div>
      </Panel>
    );
  }
  return (
    <IncidentPromqlCardView
      data={query.data}
      error={queryError}
      mode={mode}
      range={range}
      onModeChange={setMode}
      onRangeChange={setRange}
      onRefresh={() => void query.refetch()}
      refreshing={query.isFetching}
    />
  );
}

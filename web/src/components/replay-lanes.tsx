/** The replay drawn over time: every alert is a dot, every simulated page is a bell. */
import { cn } from "cn";
import { BellIcon, BellRingIcon, CheckIcon } from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { SeverityMeter } from "@/components/incident-badges";
import { day, duration, minuteTime } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { clusterCentre, clusterMarks, elapsed, placeTime, timeSegments, type ReplayAlert, type ReplayEvent, type ReplayGroup, type ReplayPage, type ReplayResult } from "@/lib/intelligence";

const DOT = 9;
const MAX_STACK = 20;
/** Roughly one digit of a marker's time label. */
const CHAR = 7.2;
const INSET = 12;
const MAX_LANES = 5;

const ALERTS = { one: "replay.alertsOne", few: "replay.alertsFew", many: "replay.alertsMany" } as const;
const PAGES = { one: "replay.pagesOne", few: "replay.pagesFew", many: "replay.pagesMany" } as const;

interface Lane {
  id: string;
  /** Empty for the lane that collects everything without a lane of its own. */
  group: ReplayGroup | null;
  groups: ReplayGroup[];
}

/** Groups worth their own lane, then one lane for the rest. `groups` is already in order of importance. */
export function pickLanes(groups: readonly ReplayGroup[]): Lane[] {
  const own = groups.length <= MAX_LANES ? groups : groups.filter((g) => g.alert_count > 1 || g.severity === "Critical").slice(0, MAX_LANES - 1);
  const rest = groups.filter((g) => !own.includes(g));
  return [...own.map((group) => ({ id: group.id, group, groups: [group] })), ...(rest.length ? [{ id: "rest", group: null, groups: rest }] : [])];
}

/** Alert names are long single words, so they may only break where a new one starts. */
export const AlertName = ({ children }: { children: string }) =>
  children.split(/(?<=[a-z])(?=[A-Z])/).map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <wbr />}
      {part}
    </Fragment>
  ));

function useWidth(initial: number) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(initial);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth || initial));
    observer.observe(el);
    return () => observer.disconnect();
  }, [initial]);
  return [ref, width] as const;
}

type DotKind = "cause" | "critical" | "possible" | "affected";

const DOT_CLASS: Record<DotKind, string> = {
  cause: "rounded-[2px] bg-primary",
  critical: "rounded-full bg-critical",
  possible: "rounded-full border-[1.5px] border-muted-foreground/80",
  affected: "rounded-full bg-muted-foreground/75",
};

/** A dot marks the moment an alert opened, so a later rise in severity does not recolour it. */
export const dotKind = (alert: ReplayAlert, group: ReplayGroup | undefined): DotKind =>
  (alert.initial_severity ?? alert.severity) === "Critical" ? "critical" : alert.id === group?.id && group.root ? "cause" : alert.suggested_group_id && alert.suggested_group_id !== alert.group_id ? "possible" : "affected";

/** The time of one marker, or the first and last time of several that share it. */
function timeRange(items: readonly { at_ms: number }[], label: (ms: number) => string): string[] {
  const first = label(items[0]?.at_ms ?? 0);
  const last = label(items[items.length - 1]?.at_ms ?? 0);
  return first === last ? [first] : [`${first} –`, last];
}

const Marker = ({ x, top, className, children, lines }: { x: number; top: number; className: string; children: ReactNode; lines: string[] }) => (
  <span className="absolute flex -translate-x-1/2 flex-col items-center" style={{ left: x, top }}>
    <span className={cn("grid h-5 min-w-5 grid-flow-col place-items-center gap-0.5 rounded-full text-[0.6875rem]/none font-semibold tabular-nums [&_svg]:size-3", className)}>{children}</span>
    <span className="mt-1 flex flex-col items-center text-xs/[13px] whitespace-nowrap text-foreground tabular-nums">
      {lines.map((line) => (
        <span key={line}>{line}</span>
      ))}
    </span>
  </span>
);

export function ReplayLanes({ result, groups, selected, isSynthetic, onSelect }: { result: ReplayResult; groups: ReplayGroup[]; selected: string; isSynthetic: boolean; onSelect: (id: string) => void }) {
  const { locale, t, tp } = useI18n();
  const [ref, width] = useWidth(720);
  const lanes = useMemo(() => pickLanes(groups), [groups]);
  const byId = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);
  const isNarrow = width < 520;
  const segments = useMemo(
    () =>
      timeSegments([...result.alerts.map((a) => a.started_at_ms), ...result.pages.map((p) => p.at_ms), ...(result.timeline ?? []).map((e) => e.at_ms)], {
        max: isNarrow ? 3 : 6,
        minGap: Math.max(45_000, (result.until_ms - result.from_ms) / 200),
        cut: isNarrow ? 0.05 : 0.03,
      }),
    [result, isNarrow],
  );
  const at = (ms: number) => placeTime(segments, ms, width, INSET);
  const label = (ms: number) => (isSynthetic ? elapsed(ms - result.from_ms) : minuteTime(ms, locale));
  const kinds = new Set(result.alerts.map((a) => dotKind(a, byId.get(a.group_id))));
  const resources = new Map(result.alerts.map((a) => [a.id, a.resource]));
  const hasAck = lanes.some((l) => l.group && result.timeline?.some((e) => e.kind === "ack" && e.group_id === l.id));
  const hasWait = lanes.some((l) => l.group && result.pages.some((p) => p.group_id === l.id && !p.repeat && p.at_ms > (l.group?.opened_at_ms ?? 0)));

  return (
    <section aria-label={t("replay.chart")} className="min-w-0 border-t lg:col-span-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1 px-5 pt-5 pb-4">
        <h3 className="font-semibold">{t("replay.chart")}</h3>
        <p className="text-sm text-muted-foreground">
          {t("replay.chartNote")}
          {isSynthetic && ` ${t("replay.periodSynthetic", { duration: duration(result.until_ms - result.from_ms, locale) })}`}
        </p>
      </div>
      <ul className="flex flex-col divide-y border-t">
        {lanes.map((lane) => {
          const ids = new Set(lane.groups.map((g) => g.id));
          const alerts = result.alerts.filter((a) => ids.has(a.group_id));
          const pages = result.pages.filter((p) => ids.has(p.group_id));
          return (
            <li
              key={lane.id}
              className={cn("relative grid gap-x-6 gap-y-3 px-5 py-4 transition-colors lg:grid-cols-[14rem_minmax(0,1fr)] lg:items-center", lanes.length > 1 && (ids.has(selected) ? "bg-muted/60" : "hover:bg-muted/30"))}
            >
              <button
                type="button"
                aria-current={ids.has(selected) ? "true" : undefined}
                onClick={() => onSelect(ids.has(selected) ? selected : (lane.groups[0]?.id ?? ""))}
                className="flex min-w-0 gap-3 text-left text-sm outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
              >
                {lane.group && <SeverityMeter severity={lane.group.severity} className="mt-0.5" />}
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-medium break-words"><AlertName>{lane.group?.title ?? t("replay.restLane", { count: lane.groups.length })}</AlertName></span>
                  {lane.group && resources.get(lane.id) && <span className="font-mono text-xs break-all text-muted-foreground">{resources.get(lane.id)}</span>}
                  <span className="text-muted-foreground tabular-nums">
                    {tp(alerts.length, ALERTS)} · {tp(pages.length, PAGES)}
                  </span>
                </span>
              </button>
              <Plot
                alerts={alerts}
                pages={pages}
                acks={lane.group ? (result.timeline ?? []).filter((e) => e.kind === "ack" && ids.has(e.group_id)) : []}
                opened={lane.group?.opened_at_ms ?? null}
                highlight={lane.group ? "" : selected}
                byId={byId}
                at={at}
                label={label}
              >
                {segments.map((s, i) => (
                  <span key={i} className="absolute border-t border-input" style={{ left: s.start * width, width: s.size * width }} />
                ))}
              </Plot>
            </li>
          );
        })}
      </ul>
      <div className="grid gap-x-6 border-t px-5 py-2.5 lg:grid-cols-[14rem_minmax(0,1fr)]">
        <span className="hidden lg:block" />
        <div ref={ref} className={cn("relative text-xs/4 text-muted-foreground tabular-nums", isSynthetic ? "h-4" : "h-8")} aria-hidden="true">
          {segments.map((s, i) => {
            const previous = segments[i - 1];
            const isPoint = s.from_ms === s.until_ms;
            return (
              <span key={i}>
                {previous && (
                  <span className="absolute top-0.5 flex h-3 -translate-x-1/2 -skew-x-12 gap-[3px]" style={{ left: s.start * width - (isNarrow ? 0.025 : 0.015) * width }} title={t("replay.quiet", { duration: duration(s.from_ms - previous.until_ms, locale) })}>
                    <span className="border-l border-muted-foreground/60" />
                    <span className="border-l border-muted-foreground/60" />
                  </span>
                )}
                <span className={cn("absolute whitespace-nowrap", isPoint && "-translate-x-1/2")} style={{ left: isPoint ? (s.start + s.size / 2) * width : s.start * width }}>
                  {label(s.from_ms)}
                  {!isSynthetic && <span className="block">{day(s.from_ms, locale)}</span>}
                </span>
                {!isPoint && s.size * width > 150 && (
                  <span className="absolute -translate-x-full whitespace-nowrap" style={{ left: (s.start + s.size) * width }}>
                    {label(s.until_ms)}
                  </span>
                )}
              </span>
            );
          })}
        </div>
      </div>
      <ul className="flex flex-wrap gap-x-5 gap-y-1.5 border-t px-5 py-3 text-xs text-muted-foreground">
        {([["cause", "replay.keyCause"], ["affected", "replay.keyAffected"], ["critical", "replay.keyCritical"], ["possible", "replay.keyPossible"]] as const).map(
          ([kind, key]) => kinds.has(kind) && (
            <li key={kind} className="flex items-center gap-1.5">
              <span className={cn("size-2", DOT_CLASS[kind])} />
              {t(key)}
            </li>
          ),
        )}
        {hasWait && (
          <li className="flex items-center gap-1.5">
            <span className="h-[3px] w-4 rounded-full bg-primary/50" />
            {t("replay.keyWait")}
          </li>
        )}
        {result.pages.length > 0 && (
          <li className="flex items-center gap-1.5">
            <BellIcon className="size-3.5 text-primary dark:text-critical" />
            {t("replay.keyPage")}
          </li>
        )}
        {hasAck && (
          <li className="flex items-center gap-1.5">
            <CheckIcon className="size-3.5 text-acked" />
            {t("replay.keyAck")}
          </li>
        )}
      </ul>
    </section>
  );
}

/** The lane's label and the details below say the same in words, so the drawing itself is hidden from screen readers. */
function Plot({ alerts, pages, acks, opened, highlight, byId, at, label, children }: {
  alerts: ReplayAlert[];
  pages: ReplayPage[];
  acks: ReplayEvent[];
  opened: number | null;
  highlight: string;
  byId: Map<string, ReplayGroup>;
  at: (ms: number) => number;
  label: (ms: number) => string;
  children: ReactNode;
}) {
  const columns = new Map<number, ReplayAlert[]>();
  for (const alert of alerts) {
    const column = Math.round(at(alert.started_at_ms) / DOT);
    columns.set(column, [...(columns.get(column) ?? []), alert]);
  }
  const tallest = Math.max(1, ...[...columns.values()].map((c) => c.length));
  const base = Math.min(tallest, MAX_STACK) * DOT + (tallest > MAX_STACK ? 16 : 0) + 4;
  const room = Math.max(0, ...[...pages, ...acks].map((m) => label(m.at_ms).length)) * CHAR + 5;
  const bells = clusterMarks(pages, at, room);
  const checks = clusterMarks(acks, at, room);
  // An acknowledgement never moves sideways, which would change the order of events. It takes a second row instead.
  const isCrowded = checks.some((c) => bells.some((b) => Math.abs(clusterCentre(b) - clusterCentre(c)) < room));
  const height = (clusters: { items: { at_ms: number }[] }[]) => (clusters.length ? 24 + 13 * Math.max(...clusters.map((c) => timeRange(c.items, label).length)) : 0);
  const bellTop = base + 7;
  const checkTop = isCrowded ? bellTop + height(bells) + 6 : bellTop;
  const total = Math.max(bellTop + height(bells), checkTop + height(checks), base + 40) + 2;
  const first = pages.find((p) => !p.repeat);
  const from = opened === null ? 0 : at(opened);
  return (
    <div className="relative" style={{ height: total }} aria-hidden="true">
      <div className="absolute inset-x-0" style={{ top: base }}>{children}</div>
      {opened !== null && first && first.at_ms > opened && (
        <span className="absolute h-[3px] -translate-y-px rounded-full bg-primary/50" style={{ top: base, left: from, width: Math.max(3, at(first.at_ms) - from) }} />
      )}
      {[...columns].map(([column, stack]) => (
        <span key={column}>
          {stack.slice(0, MAX_STACK).map((alert, row) => (
            <span
              key={alert.id}
              title={`${alert.title} ${alert.resource}`}
              className={cn("absolute size-[7px]", DOT_CLASS[dotKind(alert, byId.get(alert.group_id))], highlight === alert.group_id && "ring-2 ring-primary ring-offset-1 ring-offset-card")}
              style={{ left: column * DOT - 3.5, top: base - 4 - (row + 1) * DOT + 2 }}
            />
          ))}
          {stack.length > MAX_STACK && (
            <span className="absolute -translate-x-1/2 text-xs/none text-muted-foreground tabular-nums" style={{ left: column * DOT, top: 0 }}>
              +{stack.length - MAX_STACK}
            </span>
          )}
        </span>
      ))}
      {bells.map((bell) => {
        const count = bell.items.length;
        return (
          <Fragment key={bell.from}>
            {bell.to > bell.from && <span className="absolute h-[3px] rounded-full bg-primary/50" style={{ left: bell.from, width: bell.to - bell.from, top: bellTop + 8.5 }} />}
            <Marker x={clusterCentre(bell)} top={bellTop} className={cn("bg-primary text-primary-foreground", count > 1 && "px-1.5")} lines={timeRange(bell.items, label)}>
              {bell.items.every((p) => p.repeat) ? <BellRingIcon /> : <BellIcon />}
              {count > 1 && <span>{count}</span>}
            </Marker>
          </Fragment>
        );
      })}
      {checks.map((check) => (
        <Marker key={check.from} x={clusterCentre(check)} top={checkTop} className={cn("border border-acked/50 bg-card text-acked", check.items.length > 1 && "px-1.5")} lines={timeRange(check.items, label)}>
          <CheckIcon />
          {check.items.length > 1 && <span>{check.items.length}</span>}
        </Marker>
      ))}
    </div>
  );
}

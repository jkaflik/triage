import { cn } from "cn";
import {
  ActivityIcon, ArrowUpRightIcon, BellIcon, BellRingIcon, CheckIcon, ChevronLeftIcon, ChevronRightIcon, CircleHelpIcon, EyeIcon, InfoIcon, LayersIcon, MergeIcon,
  RefreshCwIcon, RotateCcwIcon, SearchIcon, ServerIcon, SplitIcon, UndoIcon, UploadIcon, XIcon, type LucideIcon,
} from "lucide-react";
import { createContext, use, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation } from "wouter";
import { SeverityMeter, StatusBadge } from "@/components/incident-badges";
import { EmptyState, Loaded, Panel, Picker, Section } from "@/components/kit";
import { ModelTrialSheet } from "@/components/model-trial-sheet";
import { AlertName, pickLanes, ReplayLanes } from "@/components/replay-lanes";
import { SimulatorPanel } from "@/components/simulator-layout";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { day, formatNumber, fullTime, severityLabel, time } from "@/lib/format";
import { serverNow } from "@/lib/http";
import { useI18n, type TranslationKey } from "@/lib/i18n";
import {
  byNode, canSplit, elapsed, families, fitsRequest, foldTimeline, groupMakeup, groupTimeline, HOUR_MS, isReplayScenario, MAX_OVERRIDES, MAX_TOPOLOGY_BYTES, mergeTarget, parseTopology,
  rangeProblem, reasonText, REPLAY_SCENARIOS, replayBody, sortGroups, toLocalInput, withoutAlerts, withStep,
  type AlertFamily, type FoldedEntry, type RangePreset, type RangeProblem, type ReplayAlert, type ReplayEvent, type ReplayGroup, type ReplayOverride, type ReplayPage, type ReplayRange,
  type ReplayResult, type ReplayScenario, type TrialSteps,
} from "@/lib/intelligence";
import { newModelTrial } from "@/lib/model-trial";
import { useIntelligenceReplay, useIntelligenceStatus, type ReplayTopology } from "@/lib/queries";
import { useApi } from "@/lib/session";
import { REPLAY } from "@/lib/simulator";

const SCENARIO_LABEL: Record<ReplayScenario, TranslationKey> = {
  history: "replay.scenarioHistory",
  node_loss: "replay.scenarioNodeLoss",
  missing_topology: "replay.scenarioMissingTopology",
  independent_critical: "replay.scenarioIndependentCritical",
  impact_change: "replay.scenarioImpactChange",
};

const SCENARIO_NOTE: Record<ReplayScenario, TranslationKey> = {
  history: "replay.noteHistory",
  node_loss: "replay.noteNodeLoss",
  missing_topology: "replay.noteMissingTopology",
  independent_critical: "replay.noteIndependentCritical",
  impact_change: "replay.noteImpactChange",
};

const SCENARIO_TAB: Record<ReplayScenario, TranslationKey> = {
  history: "replay.tabHistory",
  node_loss: "replay.tabNodeLoss",
  missing_topology: "replay.tabMissingTopology",
  independent_critical: "replay.tabIndependentCritical",
  impact_change: "replay.tabImpactChange",
};

const PRESETS: [RangePreset, TranslationKey][] = [
  ["1h", "replay.range1h"],
  ["24h", "replay.range24h"],
  ["3d", "replay.range3d"],
  ["7d", "replay.range7d"],
];

const PROBLEM: Record<RangeProblem, TranslationKey> = {
  missing: "replay.rangeMissing",
  order: "replay.rangeOrder",
  tooLong: "replay.rangeTooLong",
  future: "replay.rangeFuture",
};

const ALERT_PLURAL = { one: "replay.alertsOne", few: "replay.alertsFew", many: "replay.alertsMany" } as const;
const PAGE_PLURAL = { one: "replay.pagesOne", few: "replay.pagesFew", many: "replay.pagesMany" } as const;
const ACTIVE_PLURAL = { one: "replay.activeOne", few: "replay.activeFew", many: "replay.activeMany" } as const;
const TRIAL_PLURAL = { one: "replay.trialOne", few: "replay.trialFew", many: "replay.trialMany" } as const;
const FIRST = 8;
const STEP = 25;
/** All five periods have to fit a 320px screen in one row. */
const RANGE_ITEM = "max-sm:h-10 max-sm:flex-auto max-sm:px-1.5";
/** Comfortable to hit on a phone, compact next to a mouse. */
const TAP = "max-sm:h-10 max-sm:px-3 max-sm:text-sm";

/** Start of a synthetic scenario, or null when times are real dates. */
const StartContext = createContext<number | null>(null);

export interface TrialActions {
  overrides: readonly ReplayOverride[];
  busy: boolean;
  onTry: (changes: ReplayOverride[]) => void;
  onUndo: (alertId: string) => void;
}

interface TrialScope extends TrialActions {
  /** Follows a merged alert to its new group, since its old one is gone. */
  onMerged: (groupId: string) => void;
}

const TrialContext = createContext<TrialScope | null>(null);

/** The one trial change that is valid for this alert, or undoing the one already made. */
function TrialButton({ alert, result, isRow }: { alert: ReplayAlert; result: ReplayResult; /** In a row on a phone, the resource needs the room more than the label does. */ isRow?: boolean }) {
  const { t } = useI18n();
  const trial = use(TrialContext);
  const isMoved = Boolean(trial?.overrides.some((o) => o.alert_id === alert.id));
  const target = mergeTarget(alert, result);
  if (!trial || (!isMoved && !target && !canSplit(alert))) return null;
  const label = t(isMoved ? "replay.undo" : target ? "replay.tryGroup" : "replay.trySplit");
  const Icon = isMoved ? UndoIcon : target ? MergeIcon : SplitIcon;
  return (
    <Button
      variant={isMoved ? "outline" : "ghost"}
      size="xs"
      className={cn("shrink-0", TAP)}
      disabled={trial.busy || (!isMoved && trial.overrides.length >= MAX_OVERRIDES)}
      aria-label={t("replay.actionAria", { action: label, alert: [alert.title, alert.resource].filter(Boolean).join(", ") })}
      onClick={() => {
        if (isMoved) return trial.onUndo(alert.id);
        trial.onTry([{ alert_id: alert.id, group_id: target ?? alert.id }]);
        if (target) trial.onMerged(target);
      }}
    >
      <Icon data-icon="inline-start" />
      <span className={cn(isRow && !isMoved && "max-sm:sr-only")}>{label}</span>
    </Button>
  );
}

function useStamp() {
  const { locale } = useI18n();
  const start = use(StartContext);
  // The date is always shown, because a period can cross midnight.
  return (ms: number) => (start === null ? `${day(ms, locale)}, ${time(ms, locale)}` : elapsed(ms - start));
}

function Stamp({ ms, until, className }: { ms: number; until?: number; className?: string }) {
  const { locale } = useI18n();
  const isSynthetic = use(StartContext) !== null;
  const stamp = useStamp();
  const last = until === undefined || stamp(until) === stamp(ms) ? "" : ` – ${isSynthetic ? stamp(until) : time(until, locale)}`;
  // Tabular figures widen the comma in a date, so only bare offsets use them.
  const shared = cn("whitespace-nowrap text-muted-foreground", isSynthetic && "tabular-nums", className);
  if (isSynthetic) return <span className={shared}>{stamp(ms) + last}</span>;
  return (
    <time dateTime={new Date(ms).toISOString()} title={fullTime(ms, locale)} className={shared}>
      {stamp(ms) + last}
    </time>
  );
}

function ShowMore({ total, shown, onMore }: { total: number; shown: number; onMore: () => void }) {
  const { t } = useI18n();
  if (total <= shown) return null;
  return (
    <div className="border-t p-1.5">
      <Button variant="ghost" size="sm" className="w-full max-sm:h-10" onClick={onMore}>
        {t("replay.showMore", { count: total - shown })}
      </Button>
    </div>
  );
}

/** `applied` is the period in use, so coming back to this form shows what the results are for. */
function CustomRange({ applied, onApply }: { applied: { from_ms: number; until_ms: number } | null; onApply: (range: ReplayRange) => void }) {
  const { t } = useI18n();
  const id = useId();
  const [from, setFrom] = useState(() => toLocalInput(applied?.from_ms ?? serverNow() - 24 * HOUR_MS));
  const [until, setUntil] = useState(() => toLocalInput(applied?.until_ms ?? serverNow()));
  const [problem, setProblem] = useState<RangeProblem | null>(null);
  const field = (name: string, label: string, value: string, set: (v: string) => void) => (
    <div className="flex min-w-0 flex-col gap-1.5 max-sm:w-full">
      <Label htmlFor={`${id}-${name}`}>{label}</Label>
      <Input
        id={`${id}-${name}`}
        type="datetime-local"
        required
        className="w-auto bg-card max-sm:h-10 max-sm:w-full"
        value={value}
        max={toLocalInput(serverNow())}
        aria-invalid={problem ? true : undefined}
        aria-describedby={`${id}-help`}
        onChange={(e) => {
          set(e.target.value);
          setProblem(null);
        }}
      />
    </div>
  );
  return (
    <form
      noValidate
      className="flex flex-wrap items-end gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        const range = { from_ms: new Date(from).getTime(), until_ms: new Date(until).getTime() };
        const found = rangeProblem(range.from_ms, range.until_ms, serverNow());
        setProblem(found);
        if (!found) onApply({ kind: "custom", ...range });
      }}
    >
      {field("from", t("replay.from"), from, setFrom)}
      {field("until", t("replay.until"), until, setUntil)}
      <Button type="submit" variant="outline" className="max-sm:h-10">
        {t("replay.apply")}
      </Button>
      <p id={`${id}-help`} role={problem ? "alert" : undefined} className={cn("basis-full text-sm", problem ? "text-critical" : "text-muted-foreground")}>
        {t(problem ? PROBLEM[problem] : "replay.rangeHelp")}
      </p>
    </form>
  );
}

/** Many alerts share a title, so the resource is what tells them apart. */
const Resource = ({ name }: { name: string | undefined }) => (name ? <span className="font-mono text-xs break-all text-muted-foreground">{name}</span> : null);

const LINK = "underline decoration-border underline-offset-4 hover:decoration-current";

/** Synthetic alerts have no incident behind them, so only history links out. */
function AlertTitle({ alert }: { alert: Pick<ReplayAlert, "id" | "title"> }) {
  const isLinked = use(StartContext) === null;
  if (!isLinked) return <span className="font-medium break-words">{alert.title}</span>;
  return (
    <Link href={`/incidents/${encodeURIComponent(alert.id)}`} className={cn("font-medium break-words", LINK)}>
      {alert.title}
    </Link>
  );
}

/** Says in words what the drawing below shows: what was grouped, what was not, and why. */
function Story({ result, groups, onSelect }: { result: ReplayResult; groups: ReplayGroup[]; onSelect: (id: string) => void }) {
  const { t } = useI18n();
  const stamp = useStamp();
  const lines: { id: string; icon: LucideIcon; tone: string; text: ReactNode }[] = [];
  // The name goes in as an element, so it stands out and never breaks at its hyphen.
  const named = (key: TranslationKey, field: "node" | "title", name: string, params: Record<string, string | number>) => {
    const [before, after] = t(key, { ...params, [field]: "\u0000" }).split("\u0000");
    return (
      <>
        {before}
        <span className={cn("font-semibold", field === "node" && "whitespace-nowrap")}>{name}</span>
        {after}
      </>
    );
  };
  const main = groups.reduce<ReplayGroup | undefined>((a, b) => (b.alert_count > (a?.alert_count ?? 1) ? b : a), undefined);
  if (main) {
    const { matched, joined } = groupMakeup(main, result);
    const counts = { count: matched, joined, sum: main.alert_count, total: result.alert_count };
    const text =
      matched > 1 && main.root ? named(joined ? "replay.storyMixed" : "replay.storyShared", "node", main.root, counts)
        : joined ? named("replay.storyJoined", "title", main.title, counts)
          : t("replay.storyGrouped", counts);
    lines.push({ id: main.id, icon: LayersIcon, tone: "text-primary dark:text-critical", text });
    for (const page of result.pages.filter((p) => p.group_id === main.id && p.repeat).slice(0, 2)) {
      const cause = result.alerts.find((a) => a.id === page.alert_id)?.title ?? main.title;
      lines.push({ id: main.id, icon: BellRingIcon, tone: "text-critical", text: named("replay.storyRepeat", "title", cause, { at: stamp(page.at_ms), reason: reasonText(page.reason, t) }) });
    }
  }
  for (const group of groups.filter((g) => g.id !== main?.id && g.severity === "Critical").slice(0, 2)) {
    const page = result.pages.find((p) => p.group_id === group.id);
    if (page) lines.push({ id: group.id, icon: BellIcon, tone: "text-critical", text: named("replay.storySeparate", "title", group.title, { at: stamp(page.at_ms), reason: reasonText(group.reason, t) }) });
  }
  const possible = result.alerts.filter((a) => a.suggested_group_id && a.suggested_group_id !== a.group_id);
  if (possible[0]) lines.push({ id: possible[0].suggested_group_id ?? "", icon: CircleHelpIcon, tone: "text-muted-foreground", text: t("replay.storyPossible", { count: possible.length }) });
  if (!lines.length && result.alert_count) return <p className="text-muted-foreground">{t(result.overrides?.length ? "replay.storyNoneTrial" : "replay.storyNone")}</p>;
  return (
    <ul className="flex flex-col gap-2">
      {lines.map(({ id, icon: Icon, tone, text }, i) => (
        <li key={i}>
          <button type="button" onClick={() => onSelect(id)} className="flex gap-2.5 rounded-sm text-left outline-none hover:underline hover:decoration-border hover:underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring">
            <Icon className={cn("mt-[0.1875rem] size-4 shrink-0", tone)} aria-hidden="true" />
            <span className="max-w-[62ch] text-pretty">{text}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function Results({ result }: { result: ReplayResult }) {
  const { locale, t } = useI18n();
  const check = (value: number | null) =>
    value === null ? (
      <span className="font-normal text-muted-foreground">{t("replay.notMeasured")}</span>
    ) : (
      <span className={cn("inline-flex items-center gap-1.5", value ? "text-critical" : "text-ok")}>
        {value === 0 && <CheckIcon className="size-4" aria-hidden="true" />}
        {formatNumber(value, locale)}
      </span>
    );
  const rows: [TranslationKey, ReactNode][] = [
    ["replay.metricIncidents", formatNumber(result.incident_count, locale)],
    ["replay.metricInitial", formatNumber(result.initial_pages, locale)],
    ["replay.metricRepeat", formatNumber(result.repeat_pages, locale)],
    ["replay.metricMissed", check(result.missed_criticals)],
    ["replay.metricMerges", check(result.false_merges)],
  ];
  const isUnknown = result.missed_criticals === null || result.false_merges === null;
  return (
    <div className="flex flex-col gap-2 text-sm">
      <dl aria-label={t("replay.results")} className="divide-y">
        {rows.map(([label, value]) => (
          <div key={label} className="flex items-center justify-between gap-6 py-1.5 first:pt-0">
            <dt className="text-muted-foreground">{t(label)}</dt>
            <dd className="flex items-center font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {isUnknown && <p className="text-xs text-muted-foreground">{t("replay.checksUnknown")}</p>}
    </div>
  );
}

function GroupList({ groups, pages, resources, selected, onSelect }: { groups: ReplayGroup[]; pages: ReplayPage[]; resources: Map<string, string>; selected: string; onSelect: (id: string) => void }) {
  const { t, tp } = useI18n();
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(FIRST);
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const found = groups.filter((g) => words.every((w) => `${g.title} ${g.root} ${resources.get(g.id) ?? ""} ${g.id}`.toLowerCase().includes(w)));
  const pageCount = useMemo(() => {
    const counts = new Map<string, number>();
    for (const p of pages) counts.set(p.group_id, (counts.get(p.group_id) ?? 0) + 1);
    return counts;
  }, [pages]);
  return (
    <Panel className="flex min-w-0 flex-col overflow-hidden">
      <div className="flex flex-col gap-3 border-b p-4">
        <h2 className="flex items-baseline justify-between gap-2 font-semibold">
          {t("replay.groups")}
          <span className="text-sm font-normal text-muted-foreground tabular-nums">{groups.length}</span>
        </h2>
        <InputGroup className="h-8 max-sm:h-10">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput type="search" aria-label={t("replay.filter")} placeholder={t("replay.filter")} value={search} onChange={(e) => setSearch(e.target.value)} />
        </InputGroup>
      </div>
      {found.length === 0 && <p className="p-4 text-sm text-muted-foreground">{t("replay.filterEmpty")}</p>}
      <ul className="divide-y">
        {found.slice(0, limit).map((g) => (
          <li key={g.id}>
            <button
              type="button"
              aria-current={g.id === selected ? "true" : undefined}
              onClick={() => onSelect(g.id)}
              className={cn(
                "flex w-full gap-3 px-4 py-2.5 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                g.id === selected ? "bg-secondary" : "hover:bg-muted/50",
              )}
            >
              <SeverityMeter severity={g.severity} className="mt-0.5" />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="font-medium break-words">
                  <AlertName>{g.title}</AlertName>
                </span>
                <Resource name={resources.get(g.id)} />
                <span className="flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground">
                  <span>
                    {tp(g.alert_count, ALERT_PLURAL)} · {tp(pageCount.get(g.id) ?? 0, PAGE_PLURAL)}
                  </span>
                  <Stamp ms={g.opened_at_ms} />
                </span>
              </span>
            </button>
          </li>
        ))}
      </ul>
      <ShowMore total={found.length} shown={limit} onMore={() => setLimit(limit + STEP)} />
    </Panel>
  );
}

/** One row per kind of symptom. Its marks are the alerts: filled while active, hollow once cleared. */
function Family({ family, result, label }: { family: AlertFamily; result: ReplayResult; label?: string }) {
  const { t, tp } = useI18n();
  const trial = use(TrialContext);
  const isLinked = use(StartContext) === null;
  const [limit, setLimit] = useState(FIRST);
  const isMoved = (a: ReplayAlert) => Boolean(trial?.overrides.some((o) => o.alert_id === a.id));
  // A trial change must never be hidden behind "show more".
  const alerts = [...family.alerts].sort((a, b) => Number(isMoved(b)) - Number(isMoved(a)));
  const moved = alerts.filter(isMoved).length;
  // A few trial changes are shown at once. After that the row is the reader's to open, and a new answer leaves it alone.
  const [isOpen, setOpen] = useState(moved > 0 && moved <= 3);
  const active = alerts.filter((a) => a.active).length;
  const first = family.alerts[0];
  const isMixed = family.alerts.some((a) => a.title !== first?.title);
  return (
    <details open={isOpen} onToggle={(e) => setOpen(e.currentTarget.open)} className="group/family">
      <summary className="flex cursor-pointer list-none items-start gap-3 px-4 py-3 text-sm outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
        <ChevronRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-open/family:rotate-90" aria-hidden="true" />
        <span className="flex min-w-0 flex-1 flex-col gap-1.5">
          <span className="flex items-baseline justify-between gap-3">
            <span className="min-w-0 font-medium break-words">
              <AlertName>{label ?? family.title}</AlertName>
              {moved > 0 && <span className="font-normal text-muted-foreground"> · {tp(moved, TRIAL_PLURAL)}</span>}
            </span>
            <span className="font-semibold tabular-nums">{alerts.length}</span>
          </span>
          <span className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
            <span className="flex flex-wrap gap-[3px]" role="img" aria-label={t("replay.familyState", { active, cleared: alerts.length - active })} title={t("replay.familyState", { active, cleared: alerts.length - active })}>
              {family.alerts.slice(0, 40).map((a) => (
                <span
                  key={a.id}
                  className={cn("size-[7px] rounded-full", a.active ? (a.severity === "Critical" ? "bg-critical" : "bg-muted-foreground/75") : "border border-muted-foreground/70", label && a.id === a.group_id && a.active && "rounded-[2px] bg-primary")}
                />
              ))}
            </span>
            {first && <Stamp ms={first.started_at_ms} until={family.alerts[family.alerts.length - 1]?.started_at_ms} className="text-xs" />}
          </span>
        </span>
      </summary>
      <ul className="divide-y border-t bg-muted/30">
        {alerts.slice(0, limit).map((a) => (
          <li key={a.id} className="flex items-center gap-3 py-1.5 pr-3 pl-11 text-sm max-sm:pl-4">
            <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
              {(isMixed || isLinked) && <AlertTitle alert={a} />}
              <Resource name={a.resource} />
              <span className="flex gap-x-2 text-xs text-muted-foreground">
                <Stamp ms={a.started_at_ms} />
                {!a.active && <span>{t("replay.cleared")}</span>}
              </span>
            </span>
            <TrialButton alert={a} result={result} isRow />
          </li>
        ))}
      </ul>
      <ShowMore total={alerts.length} shown={limit} onMore={() => setLimit(limit + STEP)} />
    </details>
  );
}

/** The failing node, then what it took down with it. */
function EvidenceMap({ group, alerts, result }: { group: ReplayGroup; alerts: ReplayAlert[]; result: ReplayResult }) {
  const { t } = useI18n();
  const isNodeReport = (a: ReplayAlert) => group.root !== "" && (a.reason === "Node failure reported directly" || a.reason === "Same failing node and scope");
  const reports = alerts.filter(isNodeReport);
  const branches = byNode(alerts.filter((a) => !isNodeReport(a))).flatMap(({ node, alerts: list }) => {
    const reasons = new Map<string, AlertFamily[]>();
    for (const family of families(list)) reasons.set(family.reason, [...(reasons.get(family.reason) ?? []), family]);
    return [...reasons].map(([reason, found]) => ({ node, reason, found }));
  });
  return (
    <div>
      <div className="overflow-hidden rounded-lg border">
        <div className="flex items-center gap-3 px-4 py-3">
          <span className={cn("grid size-8 shrink-0 place-items-center rounded-md", group.root ? "bg-primary text-primary-foreground" : "bg-secondary text-secondary-foreground")}>
            {group.root ? <ServerIcon className="size-4" aria-hidden="true" /> : <CircleHelpIcon className="size-4" aria-hidden="true" />}
          </span>
          <span className="flex min-w-0 flex-col">
            {group.root && <span className="text-xs text-muted-foreground">{t("replay.likelyCause")}</span>}
            <span className={cn("font-semibold break-all", group.root && "font-mono text-sm")}>{group.root || t("replay.rootUnknown")}</span>
          </span>
        </div>
        {reports.length > 0 && (
          <div className="border-t">
            <Family family={{ title: "", reason: "", alerts: reports }} result={result} label={t("replay.causeSignals")} />
          </div>
        )}
      </div>
      <ul className="ml-8 border-l border-input max-sm:ml-4">
        {branches.map(({ node, reason, found }) => (
          <li key={node + reason} className="relative pt-5 pl-6 last:before:absolute last:before:top-8 last:before:bottom-0 last:before:-left-px last:before:w-px last:before:bg-card max-sm:pl-4">
            <span className="absolute top-8 left-0 w-4 border-t border-input max-sm:w-3" aria-hidden="true" />
            <p className="mb-2 text-sm">
              {reason ? reasonText(reason, t) : node || t("replay.nodeUnknown")}
              {node !== group.root && <span className="text-muted-foreground"> · {node || t("replay.nodeUnknown")}</span>}
            </p>
            <div className="divide-y overflow-hidden rounded-lg border">
              {found.map((family) => (
                <Family key={family.title} family={family} result={result} />
              ))}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Alone({ alert, result, onSelect }: { alert: ReplayAlert; result: ReplayResult; onSelect: (id: string) => void }) {
  const { t } = useI18n();
  const target = result.groups.find((g) => g.id === alert.suggested_group_id && g.id !== alert.group_id);
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p>{alert.reason && `${reasonText(alert.reason, t)}.`}</p>
      <div className="flex items-start gap-3 rounded-lg border px-4 py-3">
        {alert.node ? <ServerIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" /> : <CircleHelpIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="font-medium break-all">{alert.node || t("replay.nodeUnknown")}</span>
          {!alert.node && <span className="text-muted-foreground">{t("replay.nodeUnknownNote")}</span>}
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        {target && (
          <span>
            <span className="text-muted-foreground">{t("replay.mayBelongTo")}</span>{" "}
            <button type="button" onClick={() => onSelect(target.id)} className={cn("text-left font-medium", LINK)}>
              {target.title}
            </button>
          </span>
        )}
        <TrialButton alert={alert} result={result} />
      </div>
    </div>
  );
}

const EVENT: Record<ReplayEvent["kind"], [TranslationKey, LucideIcon]> = {
  ack: ["replay.eventAck", CheckIcon],
  clear: ["replay.eventClear", XIcon],
  resume: ["replay.eventResume", RotateCcwIcon],
  severity: ["replay.eventSeverity", ActivityIcon],
};

function Moment({ entry, byId }: { entry: FoldedEntry; byId: Map<string, ReplayAlert> }) {
  const { locale, t, tp } = useI18n();
  if (entry.kind === "page") {
    const cause = byId.get(entry.page.alert_id ?? "");
    return (
      <>
        <span className="font-semibold">
          {t(entry.page.repeat ? "replay.pageRepeat" : "replay.pageInitial")}
          <span className="font-normal text-muted-foreground"> · {severityLabel(entry.page.severity, locale)}</span>
        </span>
        {entry.page.reason && <span>{reasonText(entry.page.reason, t)}</span>}
        {cause && byId.size > 1 && (
          <>
            <span className="break-words text-muted-foreground">{t("replay.triggeredBy", { title: cause.title })}</span>
            <Resource name={cause.resource} />
          </>
        )}
      </>
    );
  }
  if (entry.kind === "burst") {
    const kinds = families(entry.alerts.map((a) => ({ ...a, reason: "" })));
    return (
      <>
        <span className="font-medium">{t(entry.isQuiet ? "replay.burstQuiet" : "replay.burst", { alerts: tp(entry.alerts.length, ALERT_PLURAL) })}</span>
        <span className="flex flex-col text-muted-foreground">
          {kinds.map((k) => (
            <span key={k.title} className="break-words">
              <span className="tabular-nums">{k.alerts.length} × </span>
              {k.title}
            </span>
          ))}
        </span>
      </>
    );
  }
  const alert = entry.kind === "alert" ? entry.alert : byId.get(entry.event.alert_id);
  const initial = entry.kind === "alert" ? entry.alert.initial_severity : undefined;
  return (
    <>
      <span className="break-words">
        {entry.kind === "alert"
          ? t("replay.alertStarted", { title: entry.alert.title })
          : t(EVENT[entry.event.kind][0], { title: alert?.title ?? entry.event.alert_id, severity: severityLabel(entry.event.severity, locale) })}
      </span>
      <Resource name={alert?.resource} />
      {initial && initial !== alert?.severity && <span className="text-muted-foreground">{t("replay.startedAs", { severity: severityLabel(initial, locale) })}</span>}
    </>
  );
}

function Timeline({ alerts, pages, events }: { alerts: ReplayAlert[]; pages: ReplayPage[]; events: ReplayEvent[] }) {
  const { t } = useI18n();
  const [limit, setLimit] = useState(FIRST);
  const byId = new Map(alerts.map((a) => [a.id, a]));
  // Pages, their causes and every change except a clear are the point, so only the rest is ever held back.
  const causes = new Set(pages.map((p) => p.alert_id));
  let rest = 0;
  const entries = foldTimeline(groupTimeline(alerts, pages, events)).filter(
    (e) => e.kind === "page" || (e.kind === "event" && e.event.kind !== "clear") || (e.kind === "alert" && causes.has(e.alert.id)) || ++rest <= limit,
  );
  return (
    <div className="flex flex-col gap-3">
      <ol className="flex flex-col">
        {entries.map((entry, i) => {
          const Icon = entry.kind === "page" ? (entry.page.repeat ? BellRingIcon : BellIcon) : entry.kind === "event" ? EVENT[entry.event.kind][1] : entry.kind === "burst" ? LayersIcon : null;
          return (
            <li key={i} className="group relative flex gap-3 pb-5 text-sm last:pb-0">
              <span className="absolute top-6 bottom-0 left-3 border-l group-last:hidden" aria-hidden="true" />
              <span
                className={cn(
                  "grid size-6 shrink-0 place-items-center rounded-full",
                  entry.kind === "page" ? "bg-primary text-primary-foreground" : "border bg-card",
                  entry.kind === "event" && entry.event.kind === "ack" && "border-acked/50 text-acked",
                )}
              >
                {Icon ? <Icon className="size-3.5" aria-hidden="true" /> : <span className="size-1.5 rounded-full bg-muted-foreground" aria-hidden="true" />}
              </span>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5 pt-0.5">
                <Stamp ms={entry.at_ms} until={entry.kind === "burst" ? entry.until_ms : undefined} className="text-xs" />
                <Moment entry={entry} byId={byId} />
              </div>
            </li>
          );
        })}
      </ol>
      {rest > limit && (
        <Button variant="outline" size="sm" className="self-start max-sm:h-10" onClick={() => setLimit(limit + STEP)}>
          {t("replay.showMore", { count: rest - limit })}
        </Button>
      )}
    </div>
  );
}

const Block = ({ title, note, className, children }: { title: string; note?: string; className?: string; children: ReactNode }) => (
  <section className={cn("flex min-w-0 flex-col gap-4 p-5", className)}>
    <div className="flex flex-col gap-0.5">
      <h3 className="font-semibold">{title}</h3>
      {note && <p className="text-sm text-muted-foreground">{note}</p>}
    </div>
    {children}
  </section>
);

function GroupDetail({ group, groups, result, isWide, headingRef, onStep, onSelect }: { group: ReplayGroup; groups: ReplayGroup[]; result: ReplayResult; isWide: boolean; headingRef: React.Ref<HTMLHeadingElement>; /** Unlike `onSelect` it leaves focus on the button, so it can be pressed again. */ onStep: (id: string) => void; onSelect: (id: string) => void }) {
  const { t, tp } = useI18n();
  const isLinked = use(StartContext) === null;
  const alerts = result.alerts.filter((a) => a.group_id === group.id);
  const pages = result.pages.filter((p) => p.group_id === group.id);
  const events = (result.timeline ?? []).filter((e) => e.group_id === group.id && e.kind in EVENT);
  const index = groups.indexOf(group);
  const only = alerts.length === 1 && !group.root ? alerts[0] : undefined;
  const step = (offset: number, label: TranslationKey, Icon: LucideIcon) => (
    <Button variant="outline" size="icon-sm" className="max-sm:size-10" aria-label={t(label)} title={t(label)} disabled={!groups[index + offset]} onClick={() => onStep(groups[index + offset]?.id ?? group.id)}>
      <Icon />
    </Button>
  );
  return (
    <Panel className="min-w-0 overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3 p-5">
        <div className="flex min-w-0 flex-col gap-2">
          <h2 ref={headingRef} tabIndex={-1} className="scroll-mt-20 text-xl font-semibold tracking-[-0.018em] break-words outline-none">
            {group.title}
          </h2>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
            <SeverityMeter severity={group.severity} />
            <StatusBadge status={group.status} />
            <span className="text-muted-foreground">{tp(group.alert_count, ACTIVE_PLURAL, { active: group.active_count })}</span>
            {isLinked && (
              <Link href={`/incidents/${encodeURIComponent(group.id)}`} className="inline-flex items-center gap-1 font-medium underline underline-offset-4">
                {t("replay.openIncident")}
                <ArrowUpRightIcon className="size-4" aria-hidden="true" />
              </Link>
            )}
          </div>
        </div>
        {groups.length > 1 && (
          <div className="flex items-center gap-2 text-sm text-muted-foreground tabular-nums">
            <span className="mr-1">{t("replay.position", { index: index + 1, total: groups.length })}</span>
            {step(-1, "replay.previous", ChevronLeftIcon)}
            {step(1, "replay.next", ChevronRightIcon)}
          </div>
        )}
      </div>
      <div key={group.id} className={cn("grid border-t max-lg:divide-y", isWide ? "lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)] lg:divide-x" : "lg:divide-y")}>
        <Block title={t(only ? "replay.whySeparate" : "replay.whyTogether")} note={only || !alerts.length ? undefined : t("replay.whyTogetherNote")}>
          {only ? <Alone alert={only} result={result} onSelect={onSelect} /> : alerts.length ? <EvidenceMap group={group} alerts={alerts} result={result} /> : <p className="text-sm text-muted-foreground">{t("replay.alertsMissing")}</p>}
        </Block>
        <Block title={t("replay.timeline")} note={pages.length ? undefined : t("replay.timelineNoPages")}>
          <Timeline alerts={alerts} pages={pages} events={events} />
        </Block>
      </div>
    </Panel>
  );
}

/** Suggestions the server would not act on by itself, gathered by the group they point to. */
function PossibleLinks({ result, onSelect }: { result: ReplayResult; onSelect: (id: string) => void }) {
  const { t, tp } = useI18n();
  const trial = use(TrialContext);
  const targets = new Map<string, ReplayAlert[]>();
  for (const alert of result.alerts) {
    const target = alert.suggested_group_id;
    if (target && target !== alert.group_id && !trial?.overrides.some((o) => o.alert_id === alert.id)) targets.set(target, [...(targets.get(target) ?? []), alert]);
  }
  if (!targets.size) return null;
  return (
    <Section title={t("replay.correlations")} description={t("replay.correlationsNote")}>
      {[...targets].map(([target, alerts]) => {
        const changes = alerts.filter((a) => mergeTarget(a, result) === target).map((a) => ({ alert_id: a.id, group_id: target }));
        return (
          <Panel key={target} className="overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 border-b p-4 text-sm">
              <div className="flex min-w-0 flex-col gap-0.5">
                <p>
                  {t("replay.mayBelongAlerts", { alerts: tp(alerts.length, ALERT_PLURAL) })}{" "}
                  <button type="button" onClick={() => onSelect(target)} className={cn("text-left font-medium", LINK)}>
                    {result.groups.find((g) => g.id === target)?.title ?? target}
                  </button>
                </p>
                {alerts[0]?.reason && <p className="text-muted-foreground">{reasonText(alerts[0].reason, t)}</p>}
              </div>
              {trial && changes.length > 1 && (
                <Button
                  variant="outline"
                  size="sm"
                  className="max-sm:h-10"
                  disabled={trial.busy || trial.overrides.length + changes.length > MAX_OVERRIDES}
                  onClick={() => {
                    trial.onTry(changes);
                    trial.onMerged(target);
                  }}
                >
                  <MergeIcon data-icon="inline-start" />
                  {t("replay.tryGroupAll", { count: changes.length })}
                </Button>
              )}
            </div>
            <div className="divide-y">
              {families(alerts).map((family) => (
                <Family key={family.title + family.reason} family={family} result={result} />
              ))}
            </div>
          </Panel>
        );
      })}
    </Section>
  );
}

function SimulatedPages({ result, resources, onSelect }: { result: ReplayResult; resources: Map<string, string>; onSelect: (id: string) => void }) {
  const { t } = useI18n();
  const [limit, setLimit] = useState(FIRST);
  const titles = new Map([...result.alerts, ...result.groups].map((g) => [g.id, g.title]));
  const pages = [...result.pages].sort((a, b) => a.at_ms - b.at_ms);
  return (
    <Panel className="overflow-hidden">
      <details className="group/pages">
        <summary className="flex cursor-pointer list-none items-center gap-3 px-5 py-4 outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon className="size-4 text-muted-foreground transition-transform group-open/pages:rotate-90" aria-hidden="true" />
          <span className="font-semibold">{t("replay.pages")}</span>
          <span className="ml-auto text-sm text-muted-foreground tabular-nums">{pages.length}</span>
        </summary>
        {pages.length === 0 && <p className="border-t px-5 py-4 text-sm text-muted-foreground">{t("replay.pagesEmpty")}</p>}
        <ol className="divide-y border-t empty:hidden">
          {pages.slice(0, limit).map((p, i) => (
            <li key={i} className="grid gap-x-5 gap-y-0.5 px-5 py-2.5 text-sm sm:grid-cols-[auto_minmax(0,1.2fr)_minmax(0,1fr)] sm:items-baseline">
              <Stamp ms={p.at_ms} className="min-w-12 text-xs" />
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-3">
                <button type="button" onClick={() => onSelect(p.group_id)} className={cn("text-left font-medium break-words", LINK)}>
                  {titles.get(p.group_id) ?? p.group_id}
                </button>
                <Resource name={resources.get(p.group_id)} />
                {p.alert_id && p.alert_id !== p.group_id && (
                  <span className="basis-full text-muted-foreground">
                    {t("replay.triggeredBy", { title: titles.get(p.alert_id) ?? p.alert_id })}
                  </span>
                )}
              </span>
              <span className="text-muted-foreground">
                {t(p.repeat ? "replay.pageRepeat" : "replay.pageInitial")}
                {p.reason && `. ${reasonText(p.reason, t)}`}
              </span>
            </li>
          ))}
        </ol>
        <ShowMore total={pages.length} shown={limit} onMore={() => setLimit(limit + STEP)} />
      </details>
    </Panel>
  );
}

export function ReplayView({ result, scenario, trial = null }: { result: ReplayResult; scenario: ReplayScenario; trial?: TrialActions | null }) {
  const { locale, t, tp } = useI18n();
  const groups = useMemo(() => sortGroups(result.groups), [result.groups]);
  const [picked, setPicked] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const resources = useMemo(() => new Map(result.alerts.map((a) => [a.id, a.resource])), [result.alerts]);
  const isHistory = scenario === "history";
  const group = groups.find((g) => g.id === picked) ?? groups[0];
  const hasList = pickLanes(groups).some((l) => !l.group);
  const pageCount = result.initial_pages + result.repeat_pages;
  const select = (id: string) => {
    setPicked(id);
    // The details can be off screen, below the drawing or above the lower sections.
    requestAnimationFrame(() => {
      const el = heading.current;
      if (!el) return;
      const { top, bottom } = el.getBoundingClientRect();
      el.focus({ preventScroll: true });
      if (top < 0 || bottom > window.innerHeight * 0.8) el.scrollIntoView({ block: "start" });
    });
  };
  return (
    <StartContext value={isHistory ? null : result.from_ms}>
      <TrialContext value={trial && { ...trial, onMerged: setPicked }}>
        <div className="flex flex-col gap-6">
          <Panel className="grid overflow-hidden lg:grid-cols-[minmax(0,1fr)_19rem]">
            <div className="flex min-w-0 flex-col gap-3 p-5">
              <p className="text-sm text-muted-foreground">
                {t(SCENARIO_NOTE[scenario])}
                {isHistory && ` ${t("replay.period", { from: fullTime(result.from_ms, locale), until: fullTime(result.until_ms, locale) })}`}
              </p>
              <h2 className="text-[2.125rem]/[1.1] font-semibold tracking-[-0.03em] max-sm:text-[1.75rem]/[1.15]">
                {t(pageCount && pageCount < result.alert_count ? "replay.headline" : "replay.headlineSame", { alerts: tp(result.alert_count, ALERT_PLURAL), pages: tp(pageCount, PAGE_PLURAL) })}
              </h2>
              <Story result={result} groups={groups} onSelect={select} />
              {result.truncated && (
                <p role="status" className="flex items-start gap-2 text-sm text-warning">
                  <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  {t("replay.truncated")}
                </p>
              )}
            </div>
            {/* On a phone the drawing comes first, and the figures that check it follow. */}
            <div className="p-5 max-lg:order-last max-lg:border-t">
              <Results result={result} />
            </div>
            {group && <ReplayLanes result={result} groups={groups} selected={group.id} isSynthetic={!isHistory} onSelect={select} />}
          </Panel>
          {group ? (
            <>
              <div className={cn("grid items-start gap-6", hasList && "lg:grid-cols-[minmax(0,1fr)_18rem]")}>
                <div className="flex min-w-0 flex-col gap-6">
                  <GroupDetail group={group} groups={groups} result={result} isWide={!hasList} headingRef={heading} onStep={setPicked} onSelect={select} />
                  <PossibleLinks result={result} onSelect={select} />
                </div>
                {hasList && <GroupList groups={groups} pages={result.pages} resources={resources} selected={group.id} onSelect={select} />}
              </div>
              <SimulatedPages result={result} resources={resources} onSelect={select} />
            </>
          ) : (
            <Panel>
              <EmptyState title={t("replay.emptyTitle")}>{t(isHistory ? "replay.emptyHistory" : "replay.emptyScenario")}</EmptyState>
            </Panel>
          )}
        </div>
      </TrialContext>
    </StartContext>
  );
}

let topologyCount = 0;

/** The file stays in this page's memory: it is never stored, put in a URL or used as a cache key. */
function TopologyImport({ topology, range, onChange }: { topology: ReplayTopology | null; range: ReplayRange; onChange: (next: ReplayTopology | null) => void }) {
  const { t, tp } = useI18n();
  const isDemo = useApi().client.transport.mode === "demo";
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState("");
  const load = async (file: File) => {
    setProblem("");
    if (file.size > MAX_TOPOLOGY_BYTES) return setProblem(t("replay.topologyTooBig"));
    let text: string;
    try {
      text = await file.text();
    } catch {
      return setProblem(t("replay.topologyUnreadable"));
    }
    const parsed = parseTopology(text);
    if (parsed.ok) {
      if (!fitsRequest(replayBody("history", range, serverNow(), parsed.placements))) return setProblem(t("replay.requestTooBig"));
      return onChange({ id: ++topologyCount, name: file.name, placements: parsed.placements });
    }
    if (parsed.problem === "placement") return setProblem(t("replay.topologyPlacement", { index: parsed.index, field: parsed.field }));
    if (parsed.problem === "tooLong") return setProblem(t("replay.topologyTooLong", { index: parsed.index }));
    setProblem(t(({ json: "replay.topologyJson", shape: "replay.topologyShape", empty: "replay.topologyEmpty", tooMany: "replay.topologyTooMany" } as const)[parsed.problem]));
  };
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
      <input
        ref={input}
        type="file"
        accept=".json,application/json"
        className="hidden"
        tabIndex={-1}
        aria-label={t("replay.topologyImport")}
        onChange={(e) => {
          const file = e.target.files?.[0];
          // Clearing it lets the same file be chosen again after an edit.
          e.target.value = "";
          if (file) void load(file);
        }}
      />
      <Button variant="outline" size="sm" className="max-sm:h-10" disabled={isDemo} aria-describedby={`${id}-help`} onClick={() => input.current?.click()}>
        <UploadIcon data-icon="inline-start" />
        {t("replay.topologyImport")}
      </Button>
      {topology && (
        <span className="inline-flex max-w-full items-center gap-1.5 rounded-md bg-secondary py-0.5 pr-1 pl-2.5">
          <span className="truncate font-medium">{topology.name}</span>
          <span className="shrink-0 text-muted-foreground">
            {tp(topology.placements.length, { one: "replay.placementsOne", few: "replay.placementsFew", many: "replay.placementsMany" })}
          </span>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("replay.topologyRemove")}
            title={t("replay.topologyRemove")}
            onClick={() => {
              setProblem("");
              onChange(null);
              input.current?.parentElement?.querySelector("button")?.focus();
            }}
          >
            <XIcon />
          </Button>
        </span>
      )}
      <p id={`${id}-help`} className="min-w-0 basis-full text-muted-foreground sm:flex-1 sm:basis-64">
        {t(isDemo ? "replay.topologyDemo" : "replay.topologyHelp")}
      </p>
      {problem && (
        <p role="alert" className="basis-full text-critical">
          {problem}
        </p>
      )}
    </div>
  );
}

interface Outcome {
  incidents: number;
  pages: number;
}

const outcome = (r: ReplayResult): Outcome => ({ incidents: r.incident_count, pages: r.initial_pages + r.repeat_pages });

/** Stays in reach on a phone, and says what the trial changed before anyone scrolls back up. */
function TrialBar({ count, busy, before, after, problem, barRef, onUndo, onClear }: { count: number; busy: boolean; before: Outcome; after: Outcome | null; problem: string; barRef: React.Ref<HTMLDivElement>; onUndo: () => void; onClear: () => void }) {
  const { t, tp } = useI18n();
  const change = (label: TranslationKey, was: number, is: number) => (
    <span className="whitespace-nowrap">
      <span className="text-muted-foreground">{t(label)}</span> <span className="font-semibold tabular-nums">{is}</span>
      {was !== is && <span className="text-muted-foreground tabular-nums"> ({t("replay.trialWas", { count: was })})</span>}
    </span>
  );
  return (
    <div
      ref={barRef}
      tabIndex={-1}
      role="group"
      aria-label={t("replay.trialLabel")}
      className="sticky bottom-4 z-20 flex flex-wrap items-center gap-x-6 gap-y-3 rounded-lg border border-input bg-popover px-4 py-3 text-sm shadow-lg outline-none"
    >
      <span role="status" className="flex min-w-0 flex-wrap items-center gap-x-6 gap-y-1">
        <span>
          <span className="font-semibold">{t("replay.trialLabel")}</span>
          <span className="text-muted-foreground"> · {busy ? t("replay.trialRunning") : tp(count, TRIAL_PLURAL)}</span>
        </span>
        {after && !busy && (
          <span className="flex flex-wrap gap-x-5">
            {change("replay.trialIncidents", before.incidents, after.incidents)}
            {change("replay.trialPages", before.pages, after.pages)}
          </span>
        )}
      </span>
      <span className="flex gap-2 sm:ml-auto max-sm:w-full max-sm:*:h-10 max-sm:*:flex-1">
        <Button variant="outline" size="sm" disabled={busy} onClick={onUndo}>
          <UndoIcon data-icon="inline-start" />
          {t("replay.undoLast")}
        </Button>
        {count > 1 && (
          <Button variant="ghost" size="sm" onClick={onClear}>
            {t("replay.clearTrial")}
          </Button>
        )}
      </span>
      {problem && (
        <p role="alert" className="basis-full text-critical">
          {problem}
        </p>
      )}
    </div>
  );
}

function ScenarioTabs({ scenario, onChange }: { scenario: ReplayScenario; onChange: (next: ReplayScenario) => void }) {
  const { t } = useI18n();
  const [history, ...synthetic] = REPLAY_SCENARIOS;
  const item = (s: ReplayScenario) => (
    <ToggleGroupItem key={s} value={s} className="data-[state=on]:bg-secondary data-[state=on]:font-semibold">
      {t(SCENARIO_TAB[s])}
    </ToggleGroupItem>
  );
  return (
    <>
      <Picker
        className="data-[size=default]:h-10 xl:hidden"
        aria-label={t("replay.scenario")}
        value={scenario}
        options={REPLAY_SCENARIOS.map((s) => ({ value: s, label: t(SCENARIO_LABEL[s]) }))}
        onChange={onChange}
      />
      <ToggleGroup type="single" size="sm" spacing={1} className="hidden items-center xl:flex" aria-label={t("replay.scenario")} value={scenario} onValueChange={(v) => v && onChange(v as ReplayScenario)}>
        {item(history)}
        <span className="mr-1 ml-3 border-l pl-4 text-sm text-muted-foreground">{t("replay.tabSynthetic")}</span>
        {synthetic.map(item)}
      </ToggleGroup>
    </>
  );
}

/** What happens to real alerts right now. The replay below only simulates. */
function LiveGrouping() {
  const { t } = useI18n();
  const status = useIntelligenceStatus().data;
  if (!status) return null;
  const { grouping, topology } = status;
  const isWorking = grouping.enabled && topology.fresh;
  return (
    <p role="status" className="-mt-3 flex items-start gap-2 text-sm text-muted-foreground max-sm:mt-0">
      <LayersIcon className={cn("mt-0.5 size-4 shrink-0", isWorking ? "text-ok" : grouping.enabled ? "text-warning" : "")} aria-hidden="true" />
      <span>
        <span className="font-medium text-foreground">{t(grouping.enabled ? "replay.liveOn" : "replay.liveOff")}</span>{" "}
        {t(!grouping.enabled ? "replay.liveOffNote" : topology.fresh ? "replay.liveOnNote" : "replay.liveNoTopology")}
      </span>
    </p>
  );
}

interface SavedTrial {
  scope: string;
  from_ms: number;
  steps: TrialSteps;
  before: Outcome;
}

export function IntelligencePage({ scenario: requested }: { scenario?: string }) {
  const { t } = useI18n();
  const [, navigate] = useLocation();
  const scenario: ReplayScenario = isReplayScenario(requested) ? requested : "history";
  const isHistory = scenario === "history";
  const [range, setRange] = useState<ReplayRange>({ kind: "24h" });
  const [isCustomOpen, setCustomOpen] = useState(false);
  const [topology, setTopology] = useState<ReplayTopology | null>(null);
  const [saved, setSaved] = useState<SavedTrial | null>(null);
  // Only the local benchmark reads these. The replay never does.
  const [modelTrial, setModelTrial] = useState(newModelTrial);
  const [problem, setProblem] = useState("");
  const bar = useRef<HTMLDivElement>(null);
  // Trial changes belong to one replay, so a new scenario, period or topology drops them.
  const scope = JSON.stringify(isHistory ? [scenario, range, topology?.id] : [scenario]);
  if (saved && saved.scope !== scope) {
    setSaved(null);
    setProblem("");
  }
  const active = saved?.scope === scope ? saved : null;
  const trial = useMemo(() => (active ? { from_ms: active.from_ms, overrides: active.steps.flat() } : null), [active]);
  const overrides = trial?.overrides ?? [];
  const steps = active?.steps ?? [];
  const query = useIntelligenceReplay(scenario, range, topology, trial);
  const change = (next: TrialSteps, result?: ReplayResult) => {
    const from_ms = active?.from_ms ?? result?.from_ms ?? 0;
    const before = active?.before ?? (result && outcome(result)) ?? { incidents: 0, pages: 0 };
    // Undoing only ever makes the request smaller, so it is never refused.
    if (result && isHistory && !fitsRequest(replayBody(scenario, range, serverNow(), topology?.placements, { from_ms, overrides: next.flat() }))) return setProblem(t("replay.trialTooBig"));
    setProblem("");
    setSaved(next.length ? { scope, from_ms, steps: next, before } : null);
    // The button that was pressed goes away, so keyboard focus moves somewhere useful.
    requestAnimationFrame(() => (bar.current ?? document.getElementById("main"))?.focus({ preventScroll: true }));
  };
  return (
    <SimulatorPanel description={t("replay.description")} actions={
      <>
        <ModelTrialSheet value={modelTrial} onChange={setModelTrial} />
        <Button variant="outline" className="max-sm:h-10" disabled={query.isFetching} onClick={() => void query.refetch()}>
          {query.isFetching ? <Spinner data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}
          {t("replay.runAgain")}
        </Button>
      </>
    }>
      <div className="flex flex-col gap-4">
        <LiveGrouping />
        <p className="-mt-3 flex items-start gap-2 text-sm text-muted-foreground max-sm:mt-0">
          <EyeIcon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden="true" />
          <span>
            <span className="font-medium text-foreground">{t("replay.shadow")}</span> {t("replay.shadowNote")}
          </span>
        </p>
        <ScenarioTabs scenario={scenario} onChange={(s) => navigate(s === "history" ? REPLAY : `${REPLAY}/${s}`)} />
        {isHistory && (
          <>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              className="bg-card max-sm:w-full"
              aria-label={t("replay.range")}
              value={isCustomOpen ? "custom" : range.kind}
              onValueChange={(v) => {
                if (!v) return;
                setCustomOpen(v === "custom");
                if (v !== "custom") setRange({ kind: v as RangePreset });
              }}
            >
              {PRESETS.map(([value, label]) => (
                <ToggleGroupItem key={value} value={value} className={RANGE_ITEM}>
                  {t(label)}
                </ToggleGroupItem>
              ))}
              <ToggleGroupItem value="custom" className={RANGE_ITEM}>
                {t("replay.rangeCustom")}
              </ToggleGroupItem>
            </ToggleGroup>
            {isCustomOpen && <CustomRange applied={range.kind === "custom" ? range : null} onApply={setRange} />}
            <TopologyImport topology={topology} range={range} onChange={setTopology} />
          </>
        )}
        {query.data && query.error && (
          <p role="alert" className="text-sm text-critical">
            {t("replay.refreshFailed", { error: query.error.message })}
          </p>
        )}
        {problem && !overrides.length && (
          <p role="alert" className="text-sm text-critical">
            {problem}
          </p>
        )}
      </div>
      <Loaded query={query}>
        {(result) => (
          <ReplayView
            key={scenario}
            result={result}
            scenario={scenario}
            trial={{
              overrides,
              busy: query.isFetching,
              onTry: (changes) => change(withStep(steps, changes), result),
              onUndo: (id) => change(withoutAlerts(steps, [id])),
            }}
          />
        )}
      </Loaded>
      {active && (
        <TrialBar
          count={overrides.length}
          busy={query.isFetching}
          before={active.before}
          after={query.data && !query.error ? outcome(query.data) : null}
          problem={problem}
          barRef={bar}
          onUndo={() => change(steps.slice(0, -1))}
          onClear={() => change([])}
        />
      )}
    </SimulatorPanel>
  );
}

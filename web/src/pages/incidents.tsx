import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { CheckIcon, InfoIcon, LayersIcon, SearchIcon } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Link } from "wouter";
import { Countdown, escalationState, useStepSummary } from "@/components/escalation";
import { ActivityIndicator, SeverityMeter, StatusBadge, TestBadge, TimeAgo } from "@/components/incident-badges";
import { CommandButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker } from "@/components/kit";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { isClosed, SEVERITIES, severityRank } from "@/lib/domain";
import { duration, listOf, severityLabel, sourceLabel, statusLabel } from "@/lib/format";
import { groupInfo } from "@/lib/groups";
import { useI18n, type I18nContextValue } from "@/lib/i18n";
import { INCIDENT_LIMIT, refreshIncident, storeIncident, useCappedIncidents, useCommand, type IncidentList, useDirectory, useIncidentDetails, useIncidents } from "@/lib/queries";
import { useCan, useIsAdmin } from "@/lib/session";
import type { Incident, IncidentDetail, Severity } from "@/lib/types";

export function useAck() {
  const queryClient = useQueryClient();
  const { t } = useI18n();
  return useCommand(
    (client, incident: Incident) => client.command<Incident>("POST", `/api/incidents/${incident.id}/ack`, {}),
    {
      success: () => t("incidents.ackedToast"),
      onDone: (incident) => {
        storeIncident(queryClient, incident);
        refreshIncident(queryClient, incident.id);
      },
    },
  );
}

function NextPage({ detail }: { detail: IncidentDetail | undefined }) {
  const { paths } = useDirectory();
  const canReadConfig = useCan("config:read");
  const summarize = useStepSummary();
  const { t } = useI18n();
  const state = escalationState(detail, paths, { canReadConfig });
  if (!detail) return null;
  if (!state) return <span className="text-muted-foreground">{t("incidents.nobodyPaged")}</span>;
  if (state.recovered) return <span className="text-muted-foreground">{t("incidents.recovered")}</span>;
  if (!state.pending) return <span className="font-medium text-critical">{t("incidents.everyonePaged")}</span>;
  if (state.next && state.dueMs !== null) {
    const { channel, names } = summarize(state.next);
    return (
      <span className="text-muted-foreground">
        {t("incidents.nextPageIn", { channel, names })}
        <Countdown dueMs={state.dueMs} className="text-foreground" />
      </span>
    );
  }
  const stepNumber = state.run.current_step_index + 1;
  if (state.dueMs !== null) {
    return (
      <span className="text-muted-foreground">
        {t("incidents.nextStepIn", { step: stepNumber })}
        <Countdown dueMs={state.dueMs} className="text-foreground" />
      </span>
    );
  }
  return <span className="text-muted-foreground">{t("incidents.escalationActive", { step: stepNumber })}</span>;
}

function IncidentRow({ incident, detail }: { incident: Incident; detail?: IncidentDetail }) {
  const ack = useAck();
  const { locale, t, tp } = useI18n();
  const closed = isClosed(incident.status);
  const related = groupInfo(incident).total;
  return (
    <li className="group relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2.5 px-4 py-3.5 transition-colors hover:bg-muted/50 sm:px-5">
      <SeverityMeter severity={incident.severity} className={cn("self-start mt-1", closed && "opacity-60")} />
      <div className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <Link
            href={`/incidents/${incident.id}`}
            className="min-w-0 font-medium outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset sm:truncate"
          >
            {incident.title}
          </Link>
          {incident.is_test && <TestBadge />}
          {related > 0 && (
            <span className="inline-flex items-center gap-1 text-sm text-muted-foreground tabular-nums">
              <LayersIcon className="size-3.5" aria-hidden="true" />
              {tp(related, { one: "group.relatedOne", few: "group.relatedFew", many: "group.relatedMany" })}
            </span>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
          {!closed && <ActivityIndicator incident={incident} />}
          <span>{sourceLabel(incident.source_type, locale)}</span>
          <span>
            <TimeAgo ms={incident.created_at_ms} />
          </span>
          {incident.status === "New" && <NextPage detail={detail} />}
          {incident.status === "Acked" && (
            <span>{t("incidents.hasIt", { actor: incident.acked_by ?? t("common.someone") })}</span>
          )}
          {closed && incident.closed_at_ms && (
            <span>{t("incidents.closedAfter", { duration: duration(incident.closed_at_ms - incident.created_at_ms, locale) })}</span>
          )}
        </div>
      </div>
      <div className="relative z-10 col-start-2 justify-self-start sm:col-start-3 sm:justify-self-end">
        {incident.status === "New" ? (
          <CommandButton scope="incidents:write" size="sm" pending={ack.isPending} onClick={() => ack.mutate(incident)}>
            {!ack.isPending && <CheckIcon data-icon="inline-start" />}
            {t("incidents.acknowledge")}
          </CommandButton>
        ) : (
          <StatusBadge status={incident.status} />
        )}
      </div>
    </li>
  );
}

function IncidentGroup({ title, incidents, details, urgent }: { title: string; incidents: Incident[]; details?: Map<string, IncidentDetail>; urgent?: boolean }) {
  if (!incidents.length) return null;
  return (
    <section className="flex flex-col gap-2.5">
      <h2 className="flex items-baseline gap-2 font-semibold">
        {title}
        <span className="text-sm font-normal text-muted-foreground tabular-nums">{incidents.length}</span>
      </h2>
      <Panel className={cn("overflow-hidden", urgent && "border-critical/35 shadow-[0_1px_16px_-6px] shadow-critical/25")}>
        <ul className="divide-y">
          {incidents.map((i) => (
            <IncidentRow key={i.id} incident={i} detail={details?.get(i.id)} />
          ))}
        </ul>
      </Panel>
    </section>
  );
}

/** The one question this screen answers first: does anything need a person right now? */
function headline(incidents: Incident[], nextPageMs: number | null, isCapped: boolean, i18n: I18nContextValue): { title: string; description: ReactNode } {
  const { t, tp } = i18n;
  const real = incidents.filter((i) => !i.is_test);
  const waiting = real.filter((i) => i.status === "New").length;
  const handled = real.filter((i) => i.status === "Acked").length;
  const handling =
    handled > 0
      ? tp(handled, {
          one: "incidents.handlingOne",
          few: "incidents.handlingFew",
          many: "incidents.handlingMany",
        })
      : "";
  if (waiting) {
    return {
      title: tp(
        waiting,
        { one: "incidents.needOne", few: "incidents.needFew", many: "incidents.needMany" },
        { prefix: isCapped ? t("incidents.atLeast") : "" },
      ),
      description: (
        <>
          {nextPageMs === null ? (
            t("incidents.noMorePages")
          ) : (
            <>
              {t("incidents.nextPageScheduledPrefix")}
              <Countdown dueMs={nextPageMs} className="text-foreground" />.
            </>
          )}
          {handling}
        </>
      ),
    };
  }
  // Enough open drills can fill the whole answer and hide a real incident.
  if (isCapped) return { title: t("incidents.someHiddenTitle"), description: t("incidents.someHiddenDesc") };
  return { title: t("incidents.allClearTitle"), description: handling.trim() || t("incidents.allClearDesc") };
}

type View = "open" | "closed" | "all";

/** Says what the current view leaves out. Filters run on loaded incidents, so they cannot bring those back. */
function cappedNotice(capped: IncidentList["capped"] | undefined, view: View, i18n: I18nContextValue): string | null {
  if (!capped) return null;
  const { locale, t } = i18n;
  const open =
    view === "closed"
      ? []
      : [
          capped.new && t("incidents.cappedUnacked", { limit: INCIDENT_LIMIT }),
          capped.acked && t("incidents.cappedAcked", { limit: INCIDENT_LIMIT }),
        ].filter((v): v is string => Boolean(v));
  const isHistoryCut = view !== "open" && capped.recent;
  if (!open.length && !isHistoryCut) return null;
  return [
    open.length > 0 && t("incidents.cappedOpen", { parts: listOf(open, locale) }),
    isHistoryCut && t("incidents.cappedHistory", { limit: INCIDENT_LIMIT }),
    t("incidents.cappedTail"),
  ]
    .filter(Boolean)
    .join(" ");
}

export function IncidentsPage() {
  const query = useIncidents();
  const capped = useCappedIncidents();
  const admin = useIsAdmin();
  const i18n = useI18n();
  const { locale, t } = i18n;
  const [view, setView] = useState<View>("open");
  const [severity, setSeverity] = useState<Severity | "">("");
  const [search, setSearch] = useState("");
  const [drills, setDrills] = useState(true);

  const shown = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return (query.data ?? []).filter((i) => {
      if (view !== "all" && isClosed(i.status) !== (view === "closed")) return false;
      if (severity && severityRank(i.severity) < severityRank(severity)) return false;
      if (!drills && i.is_test) return false;
      const text = [i.title, i.summary, i.id, i.source_type, i.correlation_key, statusLabel(i.status, locale), ...Object.values(i.attributes)].join(" ").toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }, [query.data, view, severity, search, drills, locale]);

  const waiting = shown.filter((i) => i.status === "New").sort((a, b) => Number(a.is_test) - Number(b.is_test) || severityRank(b.severity) - severityRank(a.severity) || a.created_at_ms - b.created_at_ms);
  const details = useIncidentDetails((query.data ?? []).filter((i) => i.status === "New").map((i) => i.id));
  const { paths } = useDirectory();
  const canReadConfig = useCan("config:read");
  const due = [...details.values()].filter((d) => !d.incident.is_test).flatMap((d) => escalationState(d, paths, { canReadConfig })?.dueMs ?? []);
  const filtered = Boolean(search || severity || !drills);
  const { title, description } = query.data ? headline(query.data, due.length ? Math.min(...due) : null, capped?.new ?? false, i18n) : { title: t("incidents.title"), description: "" };

  const notice = cappedNotice(capped, view, i18n);

  return (
    <Page>
      <PageHeader title={title} description={description} />
      <div className="flex flex-wrap items-center gap-3">
        <ToggleGroup type="single" variant="outline" size="sm" value={view} onValueChange={(v) => v && setView(v as View)} aria-label={t("incidents.viewAria")} className="bg-card">
          <ToggleGroupItem value="open">{t("incidents.viewOpen")}</ToggleGroupItem>
          <ToggleGroupItem value="closed">{t("incidents.viewClosed")}</ToggleGroupItem>
          <ToggleGroupItem value="all">{t("incidents.viewAll")}</ToggleGroupItem>
        </ToggleGroup>
        <InputGroup className="h-8 min-w-48 flex-1 bg-card sm:max-w-xs">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput type="search" aria-label={t("incidents.filterAria")} placeholder={t("incidents.filterPlaceholder")} value={search} onChange={(e) => setSearch(e.target.value)} />
        </InputGroup>
        <Picker
          size="sm"
          className="w-40"
          aria-label={t("incidents.lowestSeverityAria")}
          value={severity}
          onChange={setSeverity}
          none={t("incidents.anySeverity")}
          options={SEVERITIES.slice(1).reverse().map((s) => ({
            value: s,
            label: s === "Critical" ? severityLabel(s, locale) : t("severity.andUp", { severity: severityLabel(s, locale) }),
          }))}
        />
        <Label className="ml-auto font-normal text-muted-foreground">
          <Switch size="sm" checked={drills} onCheckedChange={setDrills} />
          {t("incidents.showDrills")}
        </Label>
      </div>
      {notice && (
        <p className="-mt-4 flex items-start gap-2 text-sm text-muted-foreground">
          <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          {notice}
        </p>
      )}
      <Loaded query={query}>
        {() =>
          shown.length === 0 ? (
            <Panel>
              <EmptyState title={filtered ? t("incidents.emptyFiltered") : view === "closed" ? t("incidents.emptyClosed") : t("incidents.emptyOpen")}>
                {filtered
                  ? t("incidents.emptyFilteredDesc")
                  : view !== "closed" && (admin ? t("incidents.emptyOpenDescAdmin") : t("incidents.emptyOpenDescResponder"))}
              </EmptyState>
            </Panel>
          ) : (
            <div className="flex flex-col gap-8">
              <IncidentGroup title={t("incidents.groupWaiting")} incidents={waiting} details={details} urgent={waiting.some((i) => !i.is_test)} />
              <IncidentGroup title={t("incidents.groupHandling")} incidents={shown.filter((i) => i.status === "Acked")} />
              <IncidentGroup title={t("incidents.groupClosed")} incidents={shown.filter((i) => isClosed(i.status))} />
            </div>
          )
        }
      </Loaded>
    </Page>
  );
}

import { cn } from "cn";
import { CheckIcon, InfoIcon, SearchIcon } from "lucide-react";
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
import { duration, plural, sourceLabel, STATUS_LABEL } from "@/lib/format";
import { INCIDENT_LIMIT, refreshIncident, storeIncident, useCappedIncidents, useCommand, type IncidentList, useDirectory, useIncidentDetails, useIncidents } from "@/lib/queries";
import type { Incident, IncidentDetail, Severity } from "@/lib/types";
import { useQueryClient } from "@tanstack/react-query";

export function useAck() {
  const queryClient = useQueryClient();
  return useCommand(
    (client, incident: Incident) => client.command<Incident>("POST", `/api/incidents/${incident.id}/ack`, {}),
    {
      success: "Acknowledged. Escalation stopped.",
      onDone: (incident) => {
        storeIncident(queryClient, incident);
        refreshIncident(queryClient, incident.id);
      },
    },
  );
}

function NextPage({ detail }: { detail: IncidentDetail | undefined }) {
  const { paths } = useDirectory();
  const summarize = useStepSummary();
  const state = escalationState(detail, paths);
  if (!detail) return null;
  if (!state) return <span className="text-muted-foreground">Nobody is being paged</span>;
  if (!state.next || state.dueMs === null) return <span className="font-medium text-critical">Everyone paged, no answer</span>;
  const { channel, names } = summarize(state.next);
  return (
    <span className="text-muted-foreground">
      {channel} to {names} in <Countdown dueMs={state.dueMs} className="text-foreground" />
    </span>
  );
}

function IncidentRow({ incident, detail }: { incident: Incident; detail?: IncidentDetail }) {
  const ack = useAck();
  const closed = isClosed(incident.status);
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
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
          {!closed && <ActivityIndicator incident={incident} />}
          <span>{sourceLabel(incident.source_type)}</span>
          <span>
            <TimeAgo ms={incident.created_at_ms} />
          </span>
          {incident.status === "New" && <NextPage detail={detail} />}
          {incident.status === "Acked" && (
            <span>
              {incident.acked_by} has it
            </span>
          )}
          {closed && incident.closed_at_ms && <span>closed after {duration(incident.closed_at_ms - incident.created_at_ms)}</span>}
        </div>
      </div>
      <div className="relative z-10 col-start-2 justify-self-start sm:col-start-3 sm:justify-self-end">
        {incident.status === "New" ? (
          <CommandButton scope="incidents:write" size="sm" pending={ack.isPending} onClick={() => ack.mutate(incident)}>
            {!ack.isPending && <CheckIcon data-icon="inline-start" />}
            Acknowledge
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
function headline(incidents: Incident[], nextPageMs: number | null, isCapped: boolean): { title: string; description: ReactNode } {
  const real = incidents.filter((i) => !i.is_test);
  const waiting = real.filter((i) => i.status === "New").length;
  const handled = real.filter((i) => i.status === "Acked").length;
  const handling = handled > 0 && ` ${plural(handled, "incident")} being handled.`;
  if (waiting) {
    return {
      title: `${isCapped ? "At least " : ""}${waiting === 1 ? "1 incident needs" : `${waiting} incidents need`} someone`,
      description: (
        <>
          {nextPageMs === null ? "No more pages are scheduled." : <>The next page goes out in <Countdown dueMs={nextPageMs} className="text-foreground" />.</>}
          {handling}
        </>
      ),
    };
  }
  // Enough open drills can fill the whole answer and hide a real incident.
  if (isCapped) return { title: "Some open incidents are not shown", description: "Close old drills to see everything that is waiting." };
  return { title: "Nothing needs you right now", description: handling || "New incidents appear here the moment a source reports them." };
}

type View = "open" | "closed" | "all";

/** Says what the current view leaves out. Filters run on loaded incidents, so they cannot bring those back. */
function cappedNotice(capped: IncidentList["capped"] | undefined, view: View): string | null {
  if (!capped) return null;
  const open = view === "closed" ? [] : [capped.new && "unacknowledged", capped.acked && "acknowledged"].filter(Boolean);
  const isHistoryCut = view !== "open" && capped.recent;
  if (!open.length && !isHistoryCut) return null;
  return [
    open.length > 0 && `Showing latest ${open.map((s) => `${INCIDENT_LIMIT} ${s}`).join(" and ")} incidents.`,
    isHistoryCut && `Closed incidents come from the latest ${INCIDENT_LIMIT} updated.`,
    "Older ones are not listed, and filters only search the ones shown.",
  ]
    .filter(Boolean)
    .join(" ");
}

export function IncidentsPage() {
  const query = useIncidents();
  const capped = useCappedIncidents();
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
      const text = [i.title, i.summary, i.id, i.source_type, i.correlation_key, STATUS_LABEL[i.status], ...Object.values(i.attributes)].join(" ").toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }, [query.data, view, severity, search, drills]);

  const waiting = shown.filter((i) => i.status === "New").sort((a, b) => Number(a.is_test) - Number(b.is_test) || severityRank(b.severity) - severityRank(a.severity) || a.created_at_ms - b.created_at_ms);
  const details = useIncidentDetails((query.data ?? []).filter((i) => i.status === "New").map((i) => i.id));
  const { paths } = useDirectory();
  const due = [...details.values()].filter((d) => !d.incident.is_test).flatMap((d) => escalationState(d, paths)?.dueMs ?? []);
  const filtered = Boolean(search || severity || !drills);
  const { title, description } = query.data ? headline(query.data, due.length ? Math.min(...due) : null, capped?.new ?? false) : { title: "Incidents", description: "" };

  const notice = cappedNotice(capped, view);

  return (
    <Page>
      <PageHeader title={title} description={description} />
      <div className="flex flex-wrap items-center gap-3">
        <ToggleGroup type="single" variant="outline" size="sm" value={view} onValueChange={(v) => v && setView(v as View)} aria-label="Which incidents to show" className="bg-card">
          <ToggleGroupItem value="open">Open</ToggleGroupItem>
          <ToggleGroupItem value="closed">Closed</ToggleGroupItem>
          <ToggleGroupItem value="all">All</ToggleGroupItem>
        </ToggleGroup>
        <InputGroup className="h-8 min-w-48 flex-1 bg-card sm:max-w-xs">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput type="search" aria-label="Filter incidents" placeholder="Title, camera, host…" value={search} onChange={(e) => setSearch(e.target.value)} />
        </InputGroup>
        <Picker
          size="sm"
          className="w-40"
          aria-label="Lowest severity"
          value={severity}
          onChange={setSeverity}
          none="Any severity"
          options={SEVERITIES.slice(1).reverse().map((s) => ({ value: s, label: s === "Critical" ? s : `${s} and up` }))}
        />
        <Label className="ml-auto font-normal text-muted-foreground">
          <Switch size="sm" checked={drills} onCheckedChange={setDrills} />
          Show drills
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
              <EmptyState title={filtered ? "No incidents match these filters" : view === "closed" ? "No closed incidents yet" : "No open incidents"}>
                {filtered ? "Clear the search or pick a lower severity." : view !== "closed" && "Run a drill in the simulator to see how paging behaves."}
              </EmptyState>
            </Panel>
          ) : (
            <div className="flex flex-col gap-8">
              <IncidentGroup title="Waiting for acknowledgement" incidents={waiting} details={details} urgent={waiting.some((i) => !i.is_test)} />
              <IncidentGroup title="Being handled" incidents={shown.filter((i) => i.status === "Acked")} />
              <IncidentGroup title="Closed" incidents={shown.filter((i) => isClosed(i.status))} />
            </div>
          )
        }
      </Loaded>
    </Page>
  );
}

import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { FastForwardIcon, FlaskConicalIcon, RotateCcwIcon, ShieldCheckIcon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "wouter";
import { Countdown, EscalationLadder, escalationState } from "@/components/escalation";
import { SwitchField, TextField } from "@/components/forms";
import { ActivityIndicator, SeverityLabel, SeverityMeter, StatusBadge, TestBadge, TimeAgo } from "@/components/incident-badges";
import { CommandButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker } from "@/components/kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { evaluateRouting, isClosed, minuteOfDayUtc, SEVERITIES } from "@/lib/domain";
import { CHANNEL_LABEL, DELIVERY_LABEL, duration, plural, sourceLabel, time } from "@/lib/format";
import { serverNow } from "@/lib/http";
import { refreshIncident, storeIncident, useCommand, useDirectory, useIncident, useIncidents, useRules, useSmsStatus, useSources } from "@/lib/queries";
import type { DispatchedNotification, Incident, IncidentDetail, Severity, SignalKind, TickResult } from "@/lib/types";
import { useAck } from "./incidents";

interface Scenario {
  label: string;
  source_type: string;
  severity: Severity;
  title: string;
  summary: string;
  attributes: string;
}

const SCENARIOS: Scenario[] = [
  { label: "Person at the door", source_type: "frigate", severity: "Critical", title: "Person at front entrance", summary: "Someone has been at the door for a minute.", attributes: "camera=front-entrance\nlabel=person\nzones=front-entrance" },
  { label: "Server problem", source_type: "alertmanager", severity: "High", title: "API error rate above 5%", summary: "Errors have been rising for 10 minutes.", attributes: "alertname=HighErrorRate\nservice=api" },
  { label: "Minor movement", source_type: "frigate", severity: "Info", title: "Movement by the side gate", summary: "Short motion, no person seen.", attributes: "camera=side-gate\nlabel=cat\nzones=side-gate" },
];
const FIRST = SCENARIOS[0] as Scenario;

const parseAttributes = (text: string) =>
  Object.fromEntries(text.split("\n").flatMap((l) => (l.indexOf("=") > 0 ? [[l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]] : [])));

function StartForm() {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const [form, setForm] = useState<Scenario>(FIRST);
  const [dryRun, setDryRun] = useState(true);
  const [speed, setSpeed] = useState("10");
  const rules = useRules().data ?? [];
  const sources = useSources().data ?? [];
  const { paths } = useDirectory();
  const patch = (p: Partial<Scenario>) => setForm({ ...form, ...p });
  const rule = evaluateRouting(rules, { source_type: form.source_type, severity: form.severity, attributes: parseAttributes(form.attributes), minute: minuteOfDayUtc(serverNow()) });
  const path = paths.find((p) => p.id === rule?.escalation_path_id);
  const start = useCommand(
    (c) =>
      c.command<Incident>("POST", "/api/test-incidents/start", {
        source_type: form.source_type,
        // A fresh key per drill, so it never joins an earlier one that is still open.
        correlation_key: `drill-${Date.now()}`,
        severity: form.severity,
        title: form.title.trim(),
        summary: form.summary.trim(),
        attributes: parseAttributes(form.attributes),
        dry_run: dryRun,
        time_scale: Number(speed),
      }),
    {
      success: "Drill started.",
      onDone: (incident) => {
        storeIncident(queryClient, incident);
        navigate(`/simulator/${incident.id}`);
      },
    },
  );
  const sourceTypes = [...new Set(["frigate", "alertmanager", "simulator", ...sources.map((s) => s.source_type)])];
  return (
    <Panel>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          start.mutate();
        }}
        className="flex flex-col gap-5 p-5"
      >
        <h2 className="text-lg font-semibold tracking-[-0.012em]">Start a drill</h2>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="Scenarios">
          {SCENARIOS.map((s) => (
            <Button key={s.label} type="button" size="sm" variant={form.title === s.title ? "secondary" : "outline"} onClick={() => setForm(s)}>
              {s.label}
            </Button>
          ))}
        </div>
        <FieldGroup>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="sim-source">Pretend it came from</FieldLabel>
              <Picker id="sim-source" value={form.source_type} options={sourceTypes.map((s) => ({ value: s, label: sourceLabel(s) }))} onChange={(source_type) => patch({ source_type })} />
            </Field>
            <Field>
              <FieldLabel htmlFor="sim-severity">Severity</FieldLabel>
              <Picker id="sim-severity" value={form.severity} options={SEVERITIES.map((s) => ({ value: s, label: <SeverityLabel severity={s} /> }))} onChange={(severity) => patch({ severity })} />
            </Field>
          </div>
          <TextField id="sim-title" label="Title" value={form.title} onChange={(title) => patch({ title })} />
          <TextField id="sim-summary" label="Summary" value={form.summary} onChange={(summary) => patch({ summary })} />
          <TextField id="sim-attributes" label="Attributes, one per line" multiline={3} mono value={form.attributes} onChange={(attributes) => patch({ attributes })} />
          <Field>
            <FieldLabel>Speed</FieldLabel>
            <ToggleGroup type="single" variant="outline" value={speed} onValueChange={(v) => v && setSpeed(v)} aria-label="Speed">
              {["1", "10", "60"].map((s) => (
                <ToggleGroupItem key={s} value={s}>
                  {s === "1" ? "Real time" : `${s}×`}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <FieldDescription>{speed === "1" ? "Waits are as long as in a real incident." : `A 10-minute wait takes ${duration(600_000 / Number(speed))}.`}</FieldDescription>
          </Field>
          <SwitchField
            id="sim-dry"
            label="Dry run"
            description={dryRun ? "Records every message without sending anything." : "Pushes go to real iPhones. Texts go to the test phone only."}
            checked={dryRun}
            onChange={setDryRun}
          />
        </FieldGroup>
        <p className="border-t pt-4 text-sm text-muted-foreground">
          {path ? (
            <>
              Your rules send this through <span className="font-medium text-foreground">{path.name}</span>, because “{rule?.name}” matches.
            </>
          ) : (
            "No routing rule matches this signal, so the drill will not page anyone."
          )}
        </p>
        <CommandButton scope="simulator:write" type="submit" pending={start.isPending} disabled={!form.title.trim()}>
          {!start.isPending && <FlaskConicalIcon data-icon="inline-start" />}
          Start drill
        </CommandButton>
      </form>
    </Panel>
  );
}

/** What each fast-forward sent, newest first. The server only reports this in the tick response. */
function DispatchLog({ entries }: { entries: (DispatchedNotification & { at: number })[] }) {
  if (!entries.length) return null;
  return (
    <div className="flex flex-col gap-3 border-t pt-5">
      <h3 className="font-semibold">Messages from fast-forwarding</h3>
      <ul className="flex flex-col gap-3 text-sm">
        {entries.map((d, i) => (
          <li key={i} className="flex flex-col gap-0.5">
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">
                {CHANNEL_LABEL[d.channel]} to {d.destination}
              </span>
              <span className="text-xs text-muted-foreground">
                {DELIVERY_LABEL[d.status]}
                {d.redirected && `, redirected from ${d.original_destination}`}
              </span>
              <span className="ml-auto text-xs text-muted-foreground tabular-nums">{time(d.at)}</span>
            </span>
            <span className="text-muted-foreground">{d.body}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function DrillConsole({ detail }: { detail: IncidentDetail }) {
  const { incident } = detail;
  const queryClient = useQueryClient();
  const { paths } = useDirectory();
  const [log, setLog] = useState<(DispatchedNotification & { at: number })[]>([]);
  const [severity, setSeverity] = useState<Severity>(incident.severity);
  const state = escalationState(detail, paths);
  const open = !isClosed(incident.status);

  const ack = useAck();
  const finish = useCommand((c) => c.command<Incident>("POST", `/api/incidents/${incident.id}/resolve`, { note: "Drill finished" }), {
    success: "Drill finished.",
    onDone: (next) => {
      storeIncident(queryClient, next);
      refreshIncident(queryClient, next.id);
    },
  });
  const signal = useCommand(
    (c, kind: SignalKind) =>
      c.command<Incident>("POST", `/api/test-incidents/${incident.id}/signals`, {
        kind,
        severity: kind === "Update" ? severity : incident.severity,
        title: kind === "Update" ? `${incident.title} (update)` : kind === "Clear" ? "Source cleared" : "Source suppressed this",
      }),
    {
      onDone: (next) => {
        storeIncident(queryClient, next);
        refreshIncident(queryClient, incident.id);
      },
    },
  );
  const tick = useCommand((c, advance_ms: number) => c.command<TickResult>("POST", "/api/test-incidents/tick", { advance_ms }), {
    success: (r) => (r.steps_executed ? `${plural(r.steps_executed, "step")} ran.` : "No step was due in that time."),
    onDone: (r) => {
      setLog((l) => [...r.dispatches.map((d) => ({ ...d, at: serverNow() })).reverse(), ...l]);
      refreshIncident(queryClient, incident.id);
    },
  });

  const ticks: [string, () => number][] = [
    ...(state?.dueMs ? ([["To the next step", () => Math.max(0, (state.dueMs ?? 0) - serverNow()) + 50]] as [string, () => number][]) : []),
    ["10 seconds", () => 10_000],
    ["1 minute", () => 60_000],
  ];

  return (
    <Panel className="overflow-hidden">
      <div className="bg-hatch flex flex-col gap-2 border-b p-5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <TestBadge />
          <StatusBadge status={incident.status} />
          {open && <ActivityIndicator incident={incident} />}
          <Badge variant="outline">{incident.dry_run ? "Dry run" : "Sends for real"}</Badge>
          {incident.time_scale > 1 && <Badge variant="outline">{incident.time_scale}× speed</Badge>}
          <Link href={`/incidents/${incident.id}`} className="ml-auto text-sm font-medium underline underline-offset-4">
            Open incident
          </Link>
        </div>
        <h2 className="text-xl font-semibold tracking-[-0.018em]">{incident.title}</h2>
        {state?.dueMs != null && (
          <p className="text-muted-foreground">
            Next step in <Countdown dueMs={state.dueMs} className="text-foreground" />
          </p>
        )}
      </div>
      <div className="grid md:grid-cols-2 md:divide-x">
        <div className="flex flex-col gap-6 p-5">
          {open ? (
            <>
              <div className="flex flex-col gap-2.5">
                <h3 className="font-semibold">Respond</h3>
                <div className="flex flex-wrap gap-2">
                  {incident.status === "New" && (
                    <CommandButton scope="incidents:write" size="sm" pending={ack.isPending} onClick={() => ack.mutate(incident)}>
                      Acknowledge
                    </CommandButton>
                  )}
                  <CommandButton scope="incidents:write" size="sm" variant="outline" pending={finish.isPending} onClick={() => finish.mutate()}>
                    Finish drill
                  </CommandButton>
                </div>
              </div>
              <div className="flex flex-col gap-2.5">
                <h3 className="font-semibold">Send a signal</h3>
                <p className="text-sm text-muted-foreground">Act as the source and see what the incident does.</p>
                <div className="flex flex-wrap gap-2">
                  <Picker size="sm" className="w-32" aria-label="Update severity" value={severity} options={SEVERITIES.map((s) => ({ value: s, label: s }))} onChange={setSeverity} />
                  <CommandButton scope="simulator:write" size="sm" variant="outline" disabled={signal.isPending} onClick={() => signal.mutate("Update")}>
                    Update
                  </CommandButton>
                  <CommandButton scope="simulator:write" size="sm" variant="outline" disabled={signal.isPending} title="The problem has stopped" onClick={() => signal.mutate("Clear")}>
                    Clear
                  </CommandButton>
                  <CommandButton scope="simulator:write" size="sm" variant="outline" disabled={signal.isPending} title="Called off, for example by disarming the alarm. Only works in the grace period." onClick={() => signal.mutate("Suppress")}>
                    Suppress
                  </CommandButton>
                </div>
              </div>
              {incident.status === "New" && (
                <div className="flex flex-col gap-2.5">
                  <h3 className="font-semibold">Fast-forward</h3>
                  <p className="text-sm text-muted-foreground">Runs the steps due in that time. Real incidents are not affected.</p>
                  <div className="flex flex-wrap gap-2">
                    {ticks.map(([label, ms]) => (
                      <CommandButton key={label} scope="simulator:write" size="sm" variant="outline" disabled={tick.isPending} onClick={() => tick.mutate(ms())}>
                        <FastForwardIcon data-icon="inline-start" />
                        {label}
                      </CommandButton>
                    ))}
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="flex flex-col items-start gap-3">
              <p className="text-muted-foreground">
                This drill is over. It ran for {duration((incident.closed_at_ms ?? incident.updated_at_ms) - incident.created_at_ms)} and sent {plural(detail.delivery_attempts.length, "message")}.
              </p>
              <Button variant="outline" size="sm" asChild>
                <Link href="/simulator">
                  <RotateCcwIcon data-icon="inline-start" />
                  Start another
                </Link>
              </Button>
            </div>
          )}
          <DispatchLog entries={log} />
        </div>
        <div className="border-t p-5 md:border-t-0">
          <h3 className="mb-4 font-semibold">Escalation</h3>
          <EscalationLadder detail={detail} />
        </div>
      </div>
    </Panel>
  );
}

function DrillView({ id }: { id: string }) {
  const query = useIncident(id);
  return <Loaded query={query}>{(detail) => <DrillConsole key={id} detail={detail} />}</Loaded>;
}

export function SimulatorPage({ id }: { id?: string }) {
  const drills = (useIncidents().data ?? []).filter((i) => i.is_test);
  const sms = useSmsStatus().data;
  return (
    <Page>
      <PageHeader title="Simulator" description="Practise an incident from first signal to resolution, using your real rules and paths.">
        {id && (
          <Button variant="outline" asChild>
            <Link href="/simulator">
              <FlaskConicalIcon data-icon="inline-start" />
              New drill
            </Link>
          </Button>
        )}
      </PageHeader>
      {sms && (
        <p className={cn("flex items-start gap-2.5 text-sm", sms.test_redirect_phone_configured ? "text-muted-foreground" : "text-warning")}>
          {sms.test_redirect_phone_configured ? <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden="true" /> : <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />}
          <span>
            <span className="mr-2 inline-flex align-middle">
              <TestBadge />
            </span>
            {sms.test_redirect_phone_configured ? "Drills never text your contacts. Every text goes to the test phone and starts with [TEST]." : "No test phone is set, so the server blocks every text in a drill. SMS steps will show as failed."}
          </span>
        </p>
      )}
      <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_17rem]">
        {id ? <DrillView id={id} /> : <StartForm />}
        <section className="flex flex-col gap-2.5">
          <h2 className="font-semibold">Recent drills</h2>
          {drills.length === 0 ? (
            <Panel>
              <EmptyState title="No drills yet" />
            </Panel>
          ) : (
            <Panel className="overflow-hidden">
              <ul className="divide-y">
                {drills.slice(0, 12).map((d) => (
                  <li key={d.id}>
                    <Link href={`/simulator/${d.id}`} aria-current={d.id === id ? "page" : undefined} className={cn("flex gap-3 px-4 py-3 text-sm transition-colors hover:bg-muted/50", d.id === id && "bg-secondary")}>
                      <SeverityMeter severity={d.severity} className="mt-0.5" />
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate font-medium">{d.title}</span>
                        <span className="text-muted-foreground">
                          {isClosed(d.status) ? "Finished" : d.status === "Acked" ? "Acknowledged" : "Running"}, <TimeAgo ms={d.created_at_ms} />
                        </span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </Panel>
          )}
        </section>
      </div>
    </Page>
  );
}

import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { FastForwardIcon, FlaskConicalIcon, RotateCcwIcon, ShieldCheckIcon, TriangleAlertIcon } from "lucide-react";
import { useMemo, useState } from "react";
import { Link, useLocation } from "wouter";
import { Countdown, EscalationLadder, escalationState } from "@/components/escalation";
import { SwitchField, TextField } from "@/components/forms";
import { ActivityIndicator, SeverityLabel, SeverityMeter, StatusBadge, TestBadge, TimeAgo } from "@/components/incident-badges";
import { CommandButton, EmptyState, Loaded, Panel, Picker } from "@/components/kit";
import { SimulatorPanel } from "@/components/simulator-layout";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { evaluateRouting, isClosed, minuteOfDayUtc, SEVERITIES } from "@/lib/domain";
import { channelLabel, deliveryLabel, duration, severityLabel, sourceLabel, time } from "@/lib/format";
import { serverNow } from "@/lib/http";
import { useI18n } from "@/lib/i18n";
import { refreshIncident, storeIncident, useCommand, useDirectory, useIncident, useIncidents, useRules, useSmsStatus, useSources } from "@/lib/queries";
import { DRILLS, drillPath } from "@/lib/simulator";
import type { DispatchedNotification, Incident, IncidentDetail, Severity, SignalKind, TickResult } from "@/lib/types";
import { useAck } from "./incidents";

interface Scenario {
  id: string;
  label: string;
  source_type: string;
  severity: Severity;
  title: string;
  summary: string;
  attributes: string;
}

const parseAttributes = (text: string) =>
  Object.fromEntries(text.split("\n").flatMap((l) => (l.indexOf("=") > 0 ? [[l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]] : [])));

function StartForm() {
  const [, navigate] = useLocation();
  const queryClient = useQueryClient();
  const { locale, t } = useI18n();

  const scenarios = useMemo<Scenario[]>(
    () => [
      {
        id: "door",
        label: t("simulator.scenarioDoorLabel"),
        source_type: "frigate",
        severity: "Critical",
        title: t("simulator.scenarioDoorTitle"),
        summary: t("simulator.scenarioDoorSummary"),
        attributes: "camera=front-entrance\nlabel=person\nzones=front-entrance",
      },
      {
        id: "server",
        label: t("simulator.scenarioServerLabel"),
        source_type: "alertmanager",
        severity: "High",
        title: t("simulator.scenarioServerTitle"),
        summary: t("simulator.scenarioServerSummary"),
        attributes: "alertname=HighErrorRate\nservice=api",
      },
      {
        id: "motion",
        label: t("simulator.scenarioMotionLabel"),
        source_type: "frigate",
        severity: "Info",
        title: t("simulator.scenarioMotionTitle"),
        summary: t("simulator.scenarioMotionSummary"),
        attributes: "camera=side-gate\nlabel=cat\nzones=side-gate",
      },
    ],
    [t],
  );

  const [form, setForm] = useState<Scenario>(() => scenarios[0]!);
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
      success: () => t("simulator.startedToast"),
      onDone: (incident) => {
        storeIncident(queryClient, incident);
        navigate(drillPath(incident.id));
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
        <h2 className="text-lg font-semibold tracking-[-0.012em]">{t("simulator.startHeading")}</h2>
        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("simulator.scenariosAria")}>
          {scenarios.map((s) => (
            <Button key={s.id} type="button" size="sm" variant={form.id === s.id ? "secondary" : "outline"} onClick={() => setForm(s)}>
              {s.label}
            </Button>
          ))}
        </div>
        <FieldGroup>
          <div className="grid gap-5 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="sim-source">{t("simulator.pretendFrom")}</FieldLabel>
              <Picker id="sim-source" value={form.source_type} options={sourceTypes.map((s) => ({ value: s, label: sourceLabel(s, locale) }))} onChange={(source_type) => patch({ source_type })} />
            </Field>
            <Field>
              <FieldLabel htmlFor="sim-severity">{t("common.severity")}</FieldLabel>
              <Picker id="sim-severity" value={form.severity} options={SEVERITIES.map((s) => ({ value: s, label: <SeverityLabel severity={s} /> }))} onChange={(severity) => patch({ severity })} />
            </Field>
          </div>
          <TextField id="sim-title" label={t("common.title")} value={form.title} onChange={(title) => patch({ title })} />
          <TextField id="sim-summary" label={t("common.summary")} value={form.summary} onChange={(summary) => patch({ summary })} />
          <TextField id="sim-attributes" label={t("simulator.attributesLabel")} multiline={3} mono value={form.attributes} onChange={(attributes) => patch({ attributes })} />
          <Field>
            <FieldLabel>{t("simulator.speedLabel")}</FieldLabel>
            <ToggleGroup type="single" variant="outline" value={speed} onValueChange={(v) => v && setSpeed(v)} aria-label={t("simulator.speedLabel")}>
              {["1", "10", "60"].map((s) => (
                <ToggleGroupItem key={s} value={s}>
                  {s === "1" ? t("simulator.speedRealTime") : t("common.speedShort", { scale: s })}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <FieldDescription>
              {speed === "1"
                ? t("simulator.speedRealTimeDesc")
                : t("simulator.speedScaledDesc", { duration: duration(600_000 / Number(speed), locale) })}
            </FieldDescription>
          </Field>
          <SwitchField
            id="sim-dry"
            label={t("common.dryRun")}
            description={dryRun ? t("simulator.dryRunDescOn") : t("simulator.dryRunDescOff")}
            checked={dryRun}
            onChange={setDryRun}
          />
        </FieldGroup>
        <p className="border-t pt-4 text-sm text-muted-foreground">
          {path ? (
            <>
              {t("simulator.routesThrough")}
              <span className="font-medium text-foreground">{path.name}</span>
              {t("simulator.routesBecause", { rule: rule?.name ?? "" })}
            </>
          ) : (
            t("simulator.routesNone")
          )}
        </p>
        <CommandButton scope="simulator:write" type="submit" pending={start.isPending} disabled={!form.title.trim()}>
          {!start.isPending && <FlaskConicalIcon data-icon="inline-start" />}
          {t("simulator.startButton")}
        </CommandButton>
      </form>
    </Panel>
  );
}

/** What each fast-forward sent, newest first. The server only reports this in the tick response. */
function DispatchLog({ entries }: { entries: (DispatchedNotification & { at: number })[] }) {
  const { locale, t } = useI18n();
  if (!entries.length) return null;
  return (
    <div className="flex flex-col gap-3 border-t pt-5">
      <h3 className="font-semibold">{t("simulator.dispatchHeading")}</h3>
      <ul className="flex flex-col gap-3 text-sm">
        {entries.map((d, i) => (
          <li key={i} className="flex flex-col gap-0.5">
            <span className="flex flex-wrap items-baseline gap-x-2">
              <span className="font-medium">
                {t("channel.to", { channel: channelLabel(d.channel, locale), names: d.destination })}
              </span>
              <span className="text-xs text-muted-foreground">
                {deliveryLabel(d.status, locale)}
                {d.redirected && t("simulator.redirectedFrom", { phone: d.original_destination })}
              </span>
              <span className="ml-auto text-xs text-muted-foreground tabular-nums">{time(d.at, locale)}</span>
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
  const { locale, t, tp } = useI18n();
  const [log, setLog] = useState<(DispatchedNotification & { at: number })[]>([]);
  const [severity, setSeverity] = useState<Severity>(incident.severity);
  const state = escalationState(detail, paths);
  const open = !isClosed(incident.status);

  const ack = useAck();
  const finish = useCommand((c) => c.command<Incident>("POST", `/api/incidents/${incident.id}/resolve`, { note: t("simulator.drillFinishedNote") }), {
    success: () => t("simulator.drillFinishedToast"),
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
        title:
          kind === "Update"
            ? t("simulator.updateSuffix", { title: incident.title })
            : kind === "Clear"
              ? t("simulator.clearTitle")
              : t("simulator.suppressTitle"),
      }),
    {
      onDone: (next) => {
        storeIncident(queryClient, next);
        refreshIncident(queryClient, incident.id);
      },
    },
  );
  const tick = useCommand((c, advance_ms: number) => c.command<TickResult>("POST", "/api/test-incidents/tick", { advance_ms }), {
    success: (r) =>
      r.steps_executed
        ? tp(r.steps_executed, {
            one: "simulator.stepsRanOne",
            few: "simulator.stepsRanFew",
            many: "simulator.stepsRanMany",
          })
        : t("simulator.noStepDue"),
    onDone: (r) => {
      setLog((l) => [...r.dispatches.map((d) => ({ ...d, at: serverNow() })).reverse(), ...l]);
      refreshIncident(queryClient, incident.id);
    },
  });

  const ticks: [string, () => number][] = [
    ...(state?.dueMs ? ([[t("simulator.tickNextStep"), () => Math.max(0, (state.dueMs ?? 0) - serverNow()) + 50]] as [string, () => number][]) : []),
    [t("simulator.tick10s"), () => 10_000],
    [t("simulator.tick1m"), () => 60_000],
  ];

  return (
    <Panel className="overflow-hidden">
      <div className="bg-hatch flex flex-col gap-2 border-b p-5">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          <TestBadge />
          <StatusBadge status={incident.status} />
          {open && <ActivityIndicator incident={incident} />}
          <Badge variant="outline">{incident.dry_run ? t("common.dryRun") : t("common.sendsForReal")}</Badge>
          {incident.time_scale > 1 && <Badge variant="outline">{t("common.speed", { scale: incident.time_scale })}</Badge>}
          <Link href={`/incidents/${incident.id}`} className="ml-auto text-sm font-medium underline underline-offset-4">
            {t("simulator.openIncident")}
          </Link>
        </div>
        <h2 className="text-xl font-semibold tracking-[-0.018em]">{incident.title}</h2>
        {state?.dueMs != null && (
          <p className="text-muted-foreground">
            {t("simulator.nextStepIn")}
            <Countdown dueMs={state.dueMs} className="text-foreground" />
          </p>
        )}
      </div>
      <div className="grid md:grid-cols-2 md:divide-x">
        <div className="flex flex-col gap-6 p-5">
          {open ? (
            <>
              <div className="flex flex-col gap-2.5">
                <h3 className="font-semibold">{t("simulator.respond")}</h3>
                <div className="flex flex-wrap gap-2">
                  {incident.status === "New" && (
                    <CommandButton scope="incidents:write" size="sm" pending={ack.isPending} onClick={() => ack.mutate(incident)}>
                      {t("incidents.acknowledge")}
                    </CommandButton>
                  )}
                  <CommandButton scope="incidents:write" size="sm" variant="outline" pending={finish.isPending} onClick={() => finish.mutate()}>
                    {t("simulator.finishDrill")}
                  </CommandButton>
                </div>
              </div>
              <div className="flex flex-col gap-2.5">
                <h3 className="font-semibold">{t("simulator.sendSignal")}</h3>
                <p className="text-sm text-muted-foreground">{t("simulator.sendSignalDesc")}</p>
                <div className="flex flex-wrap gap-2">
                  <Picker
                    size="sm"
                    className="w-36"
                    aria-label={t("simulator.updateSeverityAria")}
                    value={severity}
                    options={SEVERITIES.map((s) => ({ value: s, label: severityLabel(s, locale) }))}
                    onChange={setSeverity}
                  />
                  <CommandButton scope="simulator:write" size="sm" variant="outline" disabled={signal.isPending} onClick={() => signal.mutate("Update")}>
                    {t("simulator.signalUpdate")}
                  </CommandButton>
                  <CommandButton scope="simulator:write" size="sm" variant="outline" disabled={signal.isPending} title={t("simulator.signalClearTitle")} onClick={() => signal.mutate("Clear")}>
                    {t("simulator.signalClear")}
                  </CommandButton>
                  <CommandButton scope="simulator:write" size="sm" variant="outline" disabled={signal.isPending} title={t("simulator.signalSuppressTitle")} onClick={() => signal.mutate("Suppress")}>
                    {t("simulator.signalSuppress")}
                  </CommandButton>
                </div>
              </div>
              {incident.status === "New" && (
                <div className="flex flex-col gap-2.5">
                  <h3 className="font-semibold">{t("simulator.fastForward")}</h3>
                  <p className="text-sm text-muted-foreground">{t("simulator.fastForwardDesc")}</p>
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
                {tp(
                  detail.delivery_attempts.length,
                  {
                    one: "simulator.drillOverOne",
                    few: "simulator.drillOverFew",
                    many: "simulator.drillOverMany",
                  },
                  { duration: duration((incident.closed_at_ms ?? incident.updated_at_ms) - incident.created_at_ms, locale) },
                )}
              </p>
              <Button variant="outline" size="sm" asChild>
                <Link href={DRILLS}>
                  <RotateCcwIcon data-icon="inline-start" />
                  {t("simulator.startAnother")}
                </Link>
              </Button>
            </div>
          )}
          <DispatchLog entries={log} />
        </div>
        <div className="border-t p-5 md:border-t-0">
          <h3 className="mb-4 font-semibold">{t("incident.escalation")}</h3>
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
  const { t } = useI18n();
  return (
    <SimulatorPanel description={t("simulator.description")} actions={id && (
      <Button variant="outline" asChild>
        <Link href={DRILLS}>
          <FlaskConicalIcon data-icon="inline-start" />
          {t("simulator.newDrill")}
        </Link>
      </Button>
    )}>
      {sms && (
        <p className={cn("flex items-start gap-2.5 text-sm", sms.test_redirect_phone_configured ? "text-muted-foreground" : "text-warning")}>
          {sms.test_redirect_phone_configured ? <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden="true" /> : <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-critical" aria-hidden="true" />}
          <span>
            <span className="mr-2 inline-flex align-middle">
              <TestBadge />
            </span>
            {sms.test_redirect_phone_configured ? t("simulator.smsGuarded") : t("simulator.smsBlocked")}
          </span>
        </p>
      )}
      <div className="grid items-start gap-8 lg:grid-cols-[minmax(0,1fr)_17rem]">
        {id ? <DrillView id={id} /> : <StartForm />}
        <section className="flex flex-col gap-2.5">
          <h2 className="font-semibold">{t("simulator.recentDrills")}</h2>
          {drills.length === 0 ? (
            <Panel>
              <EmptyState title={t("simulator.noDrills")} />
            </Panel>
          ) : (
            <Panel className="overflow-hidden">
              <ul className="divide-y">
                {drills.slice(0, 12).map((d) => (
                  <li key={d.id}>
                    <Link href={drillPath(d.id)} aria-current={d.id === id ? "page" : undefined} className={cn("flex gap-3 px-4 py-3 text-sm transition-colors hover:bg-muted/50", d.id === id && "bg-secondary")}>
                      <SeverityMeter severity={d.severity} className="mt-0.5" />
                      <span className="flex min-w-0 flex-col">
                        <span className="truncate font-medium">{d.title}</span>
                        <span className="text-muted-foreground">
                          {isClosed(d.status) ? t("simulator.statusFinished") : d.status === "Acked" ? t("simulator.statusAcked") : t("simulator.statusRunning")},{" "}
                          <TimeAgo ms={d.created_at_ms} />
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
    </SimulatorPanel>
  );
}

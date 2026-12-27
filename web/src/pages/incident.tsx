import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { ArrowLeftIcon, BellOffIcon, CheckCheckIcon, CheckIcon, ExternalLinkIcon, FastForwardIcon, FileVideoIcon, PlayIcon, Undo2Icon } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { Link } from "wouter";
import { Countdown, EscalationLadder, escalationState, useStepSummary } from "@/components/escalation";
import { ActivityIndicator, SeverityLabel, StatusBadge, TestBadge, TimeAgo } from "@/components/incident-badges";
import { CommandButton, CopyButton, EmptyState, Facts, Loaded, Page, Panel, Picker } from "@/components/kit";
import { Timeline } from "@/components/timeline";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { isClosed, planCancels } from "@/lib/domain";
import { actorLabel, duration, fullTime, listOf, plural, sourceLabel } from "@/lib/format";
import { refreshIncident, storeIncident, useCommand, useDirectory, useIncident, useOperations, useRules, useTimeline, useTroubleshootUrl } from "@/lib/queries";
import type { FalseAlarmResult, Incident, IncidentDetail } from "@/lib/types";
import { useAck } from "./incidents";

/** Only http(s) links are followed: attributes come from outside and could hold any scheme. */
function safeUrl(value: string | undefined): string | null {
  try {
    const url = new URL(value ?? "");
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

/** Links an alert may carry itself, most specific first. */
const LINK_KEYS = ["troubleshoot_url", "runbook_url", "dashboard_url"];

function useTroubleshootLink(incident: Incident): string | null {
  const fromServer = safeUrl(useTroubleshootUrl(incident));
  // The server answers with this placeholder host when no address is configured.
  const configured = fromServer && new URL(fromServer).hostname !== "troubleshoot.example.com" ? fromServer : null;
  const own = LINK_KEYS.map((key) => safeUrl(incident.attributes[key])).find(Boolean);
  return own ?? configured ?? safeUrl(incident.attributes.generator_url);
}

/** Confirms an action, explains what it will do, and takes an optional note. */
function ActionDialog({ trigger, title, consequence, confirm, notePlaceholder, pending, onConfirm, children }: {
  trigger: ReactNode;
  title: string;
  consequence: ReactNode;
  confirm: string;
  notePlaceholder: string;
  pending: boolean;
  onConfirm: (note: string) => Promise<unknown>;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void onConfirm(note.trim()).then(
      () => {
        setOpen(false);
        setNote("");
      },
      () => {},
    );
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent>
        <form onSubmit={submit} className="flex flex-col gap-5">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>{consequence}</DialogDescription>
          </DialogHeader>
          <FieldGroup>
            {children}
            <Field>
              <FieldLabel htmlFor="action-note">Note (optional)</FieldLabel>
              <Textarea id="action-note" rows={3} placeholder={notePlaceholder} value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <CommandButton scope="incidents:write" type="submit" pending={pending}>
              {confirm}
            </CommandButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const SILENCE_HOURS = [
  { value: "1", label: "1 hour" },
  { value: "4", label: "4 hours" },
  { value: "24", label: "1 day" },
  { value: "168", label: "1 week" },
] as const;

function Actions({ detail }: { detail: IncidentDetail }) {
  const { incident, delivery_attempts: attempts } = detail;
  const queryClient = useQueryClient();
  const { paths, contactName } = useDirectory();
  const summarize = useStepSummary();
  const operations = useOperations().data;
  const [hours, setHours] = useState<(typeof SILENCE_HOURS)[number]["value"]>("4");
  const path = `/api/incidents/${incident.id}`;
  const settle = (next: Incident) => {
    storeIncident(queryClient, next);
    refreshIncident(queryClient, next.id);
  };

  const ack = useAck();
  const resolve = useCommand((c, note: string) => c.command<Incident>("POST", `${path}/resolve`, { note }), { success: "Resolved.", onDone: settle });
  const falseAlarm = useCommand((c, note: string) => c.command<FalseAlarmResult>("POST", `${path}/false-alarm`, { note }), {
    success: (r) => (r.cancels_dispatched ? `Marked as a false alarm. ${plural(r.cancels_dispatched, "person", "people")} notified.` : "Marked as a false alarm."),
    onDone: (r) => settle(r.incident),
  });
  const escalate = useCommand((c, note: string) => c.command<IncidentDetail>("POST", `${path}/escalate`, { note }), {
    success: "Next step sent.",
    onDone: () => refreshIncident(queryClient, incident.id),
  });
  const silence = useCommand(
    (c, comment: string) =>
      c.command<{ dispatched: boolean }>("POST", "/api/ops/alertmanager_create_silence", {
        incident_id: incident.id,
        duration_sec: Number(hours) * 3600,
        ...(comment ? { comment } : {}),
      }),
    { success: (r) => (r.dispatched ? "Silence requested. Check Alertmanager to confirm it." : "Nothing was silenced: this server has no Alertmanager address."), onDone: () => refreshIncident(queryClient, incident.id) },
  );

  const next = escalationState(detail, paths)?.next;
  const cancels = planCancels(attempts);
  const link = useTroubleshootLink(incident);
  const canSilence = incident.source_type === "alertmanager" || "alertname" in incident.attributes;
  const silenceSupported = operations?.some((o) => o.operation_id === "alertmanager_create_silence");
  const open = !isClosed(incident.status);

  return (
    <div className="flex flex-wrap gap-2 empty:hidden">
      {incident.status === "New" && (
        <CommandButton scope="incidents:write" pending={ack.isPending} onClick={() => ack.mutate(incident)}>
          {!ack.isPending && <CheckIcon data-icon="inline-start" />}
          Acknowledge
        </CommandButton>
      )}
      {open && (
        <ActionDialog
          trigger={
            <CommandButton scope="incidents:write" variant={incident.status === "Acked" ? "default" : "outline"}>
              <CheckCheckIcon data-icon="inline-start" />
              Resolve
            </CommandButton>
          }
          title="Resolve this incident?"
          consequence={incident.status === "New" ? "Paging stops and the incident closes." : "The incident closes. It cannot be reopened."}
          confirm="Resolve"
          notePlaceholder="What fixed it?"
          pending={resolve.isPending}
          onConfirm={resolve.mutateAsync}
        />
      )}
      {open && (
        <ActionDialog
          trigger={
            <CommandButton scope="incidents:write" variant="outline">
              <Undo2Icon data-icon="inline-start" />
              False alarm
            </CommandButton>
          }
          title="Mark as a false alarm?"
          consequence={
            cancels.length
              ? `Paging stops and the incident closes. ${listOf(cancels.map((a) => contactName(a.contact_id)))} will be told it was a false alarm.`
              : "Paging stops and the incident closes. Nobody needs a cancellation message."
          }
          confirm="Mark false alarm"
          notePlaceholder="What was it?"
          pending={falseAlarm.isPending}
          onConfirm={falseAlarm.mutateAsync}
        />
      )}
      {next && (
        <ActionDialog
          trigger={
            <CommandButton scope="incidents:write" variant="outline">
              <FastForwardIcon data-icon="inline-start" />
              Escalate now
            </CommandButton>
          }
          title="Run the next step now?"
          consequence={`This sends a ${summarize(next).channel === "SMS" ? "text" : summarize(next).channel.toLowerCase()} to ${summarize(next).names} without waiting.`}
          confirm="Escalate now"
          notePlaceholder="Why now?"
          pending={escalate.isPending}
          onConfirm={escalate.mutateAsync}
        />
      )}
      {canSilence && (
        <ActionDialog
          trigger={
            <CommandButton
              scope="incidents:write"
              variant="outline"
              disabled={!silenceSupported}
              title={silenceSupported ? undefined : "This server does not offer Alertmanager silences"}
            >
              <BellOffIcon data-icon="inline-start" />
              Silence alert
            </CommandButton>
          }
          title="Silence this alert in Alertmanager?"
          consequence="Alertmanager stops sending it for the chosen time. This incident stays open."
          confirm="Silence"
          notePlaceholder="Shown in Alertmanager"
          pending={silence.isPending}
          onConfirm={silence.mutateAsync}
        >
          <Field>
            <FieldLabel htmlFor="silence-hours">For how long</FieldLabel>
            <Picker id="silence-hours" value={hours} onChange={setHours} options={SILENCE_HOURS} />
          </Field>
        </ActionDialog>
      )}
      {link && (
        <Button variant="outline" asChild>
          <a href={link} target="_blank" rel="noreferrer">
            <ExternalLinkIcon data-icon="inline-start" />
            Troubleshoot
          </a>
        </Button>
      )}
    </div>
  );
}

/** States who is responding and what Triage does next, with the actions that change it. */
function ResponsePanel({ detail }: { detail: IncidentDetail }) {
  const { incident } = detail;
  const { paths } = useDirectory();
  const summarize = useStepSummary();
  const state = escalationState(detail, paths);

  let title: ReactNode;
  let text: ReactNode;
  if (incident.status === "New") {
    title = "Nobody has acknowledged this yet";
    if (state?.next && state.dueMs !== null) {
      const { channel, names } = summarize(state.next);
      const grace = state.run.status === "PendingGrace";
      text = (
        <>
          {grace ? "In its grace period. " : ""}
          {state.repeating ? "Repeats: " : "Next: "}
          {channel} to {names} in <Countdown dueMs={state.dueMs} className="text-foreground" />
        </>
      );
    } else {
      text = state ? "Every escalation step has run. No more pages will go out." : "No routing rule matched, so nobody is being paged.";
    }
  } else if (incident.status === "Acked") {
    title = `${incident.acked_by ?? "Someone"} is handling this`;
    text = (
      <>
        Acknowledged {incident.acked_at_ms ? <TimeAgo ms={incident.acked_at_ms} /> : ""}
        {incident.acked_at_ms ? `, ${duration(incident.acked_at_ms - incident.created_at_ms)} after it opened` : ""}. Paging has stopped.
      </>
    );
  } else {
    title = { Resolved: "Resolved", FalseAlarm: "False alarm", AutoSuppressed: "Suppressed before anyone was paged" }[incident.status];
    text = incident.closed_at_ms && (
      <>
        Closed by {actorLabel(incident.closed_by ?? "system:")} after {duration(incident.closed_at_ms - incident.created_at_ms)}, <TimeAgo ms={incident.closed_at_ms} />.
      </>
    );
  }
  const urgent = incident.status === "New" && !incident.is_test;
  return (
    <div
      className={cn(
        "flex flex-col gap-4 rounded-lg border p-5",
        urgent ? "border-critical/30 bg-critical/6" : incident.is_test && incident.status === "New" ? "bg-hatch border-drill/30" : incident.status === "Acked" ? "border-acked/25 bg-acked/6" : "bg-card",
      )}
    >
      <div className="flex flex-col gap-1">
        <p className="text-lg font-semibold tracking-[-0.012em]">{title}</p>
        <p className="text-muted-foreground">{text}</p>
      </div>
      <Actions detail={detail} />
    </div>
  );
}

function NoteComposer({ incidentId }: { incidentId: string }) {
  const [note, setNote] = useState("");
  const queryClient = useQueryClient();
  const add = useCommand((c, text: string) => c.command("POST", `/api/incidents/${incidentId}/notes`, { note: text }), {
    onDone: () => {
      setNote("");
      void queryClient.invalidateQueries({ queryKey: ["timeline", incidentId] });
    },
  });
  const submit = () => note.trim() && !add.isPending && add.mutate(note.trim());
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="flex items-end gap-2 rounded-lg border bg-card p-2 focus-within:border-ring"
    >
      <Textarea
        aria-label="Add a note"
        placeholder="Add a note for whoever looks at this next"
        rows={1}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
        }}
        className="min-h-8 resize-none border-0 bg-transparent px-2 py-1.5 shadow-none focus-visible:ring-0 dark:bg-transparent"
      />
      <CommandButton scope="incidents:write" type="submit" size="sm" variant="secondary" pending={add.isPending} disabled={!note.trim()}>
        Add note
      </CommandButton>
    </form>
  );
}

function SideSection({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <Panel className="flex flex-col gap-4 p-5">
      <h2 className="font-semibold">{title}</h2>
      {children}
    </Panel>
  );
}

function IncidentView({ detail }: { detail: IncidentDetail }) {
  const { incident } = detail;
  const timeline = useTimeline(incident.id);
  const { paths } = useDirectory();
  const rule = useRules().data?.find((r) => r.id === incident.routing_rule_id);
  const path = paths.find((p) => p.id === (detail.escalation_run?.escalation_path_id ?? incident.escalation_path_id));
  const attributes = Object.entries(incident.attributes).sort(([a], [b]) => a.localeCompare(b));

  return (
    <>
      <header className="flex flex-col gap-3">
        <h1 className="max-w-[28ch] text-[2rem]/9 font-semibold tracking-[-0.026em]">{incident.title}</h1>
        {incident.summary && <p className="max-w-[65ch] text-lg/7 text-muted-foreground">{incident.summary}</p>}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <StatusBadge status={incident.status} />
          <SeverityLabel severity={incident.severity} />
          {!isClosed(incident.status) && <ActivityIndicator incident={incident} />}
          {incident.is_test && <TestBadge />}
          {incident.dry_run && <Badge variant="outline">Dry run</Badge>}
          <span className="text-sm text-muted-foreground">
            {sourceLabel(incident.source_type)}, opened <TimeAgo ms={incident.created_at_ms} />
          </span>
        </div>
      </header>
      <ResponsePanel detail={detail} />
      <div className="grid items-start gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <Loaded query={timeline}>
          {(events) => <Timeline events={events} attempts={detail.delivery_attempts} composer={<NoteComposer incidentId={incident.id} />} />}
        </Loaded>
        <aside className="flex flex-col gap-4">
          <SideSection
            title={
              path ? (
                <Link href={`/paths/${path.id}`} className="underline-offset-4 hover:underline">
                  {path.name} escalation
                </Link>
              ) : (
                "Escalation"
              )
            }
          >
            <EscalationLadder detail={detail} />
          </SideSection>
          {incident.evidence_refs.length > 0 && (
            <SideSection title="Evidence">
              <ul className="flex flex-col gap-2 text-sm">
                {incident.evidence_refs.map((e) => {
                  const url = safeUrl(e.local_path);
                  const Icon = url ? ExternalLinkIcon : FileVideoIcon;
                  return (
                    <li key={`${e.kind}:${e.id}`} className="flex items-center gap-2.5">
                      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 truncate">{url ? <a href={url} target="_blank" rel="noreferrer" className="underline underline-offset-4">{e.label || e.id}</a> : e.label || e.id}</span>
                      <code className="ml-auto max-w-28 truncate font-mono text-xs text-muted-foreground" title={e.id}>{e.id}</code>
                    </li>
                  );
                })}
              </ul>
              <p className="text-xs text-muted-foreground">Media stays on your network. Notifications never include it.</p>
            </SideSection>
          )}
          <SideSection title="Details">
            <Facts
              items={[
                ["Incident", <span className="inline-flex max-w-full items-center gap-1"><code className="truncate font-mono text-xs" title={incident.id}>{incident.id}</code><CopyButton text={incident.id} label="Copy incident id" /></span>],
                ["Source", `${sourceLabel(incident.source_type)} (${incident.source_id || "default"})`],
                ["Routed by", rule ? <Link href="/routing" className="underline underline-offset-4">{rule.name}</Link> : (incident.routing_rule_id ?? "No rule")],
                ["Opened", fullTime(incident.created_at_ms)],
                ["Last signal", <TimeAgo ms={incident.last_signal_at_ms} />],
                ["Signals", incident.signal_count],
                ["Correlation key", <code className="font-mono text-xs break-all">{incident.correlation_key}</code>],
                ...(incident.time_scale > 1 ? ([["Speed", `${incident.time_scale}×`]] as [ReactNode, ReactNode][]) : []),
              ]}
            />
          </SideSection>
          {attributes.length > 0 && (
            <SideSection title="Attributes">
              <dl className="flex flex-col gap-3 font-mono text-xs">
                {attributes.map(([key, value]) => {
                  const url = safeUrl(value);
                  return (
                    <div key={key} className="flex flex-col gap-0.5">
                      <dt className="text-muted-foreground">{key}</dt>
                      <dd className="break-all">{url ? <a href={url} target="_blank" rel="noreferrer" className="underline underline-offset-3">{value}</a> : value}</dd>
                    </div>
                  );
                })}
              </dl>
            </SideSection>
          )}
          {incident.is_test && (
            <Button variant="outline" asChild>
              <Link href={`/simulator/${incident.id}`}>
                <PlayIcon data-icon="inline-start" />
                Open in simulator
              </Link>
            </Button>
          )}
        </aside>
      </div>
    </>
  );
}

export function IncidentPage({ id }: { id: string }) {
  const query = useIncident(id);
  return (
    <Page className="gap-6">
      <Link href="/incidents" className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeftIcon className="size-4" />
        Incidents
      </Link>
      <Loaded query={query}>
        {(detail) => (detail.incident ? <IncidentView detail={detail} /> : <EmptyState title="This incident does not exist" />)}
      </Loaded>
    </Page>
  );
}

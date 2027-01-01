import { useQueryClient } from "@tanstack/react-query";
import { cn } from "cn";
import { ArrowLeftIcon, BellOffIcon, CheckCheckIcon, CheckIcon, ExternalLinkIcon, FastForwardIcon, FileVideoIcon, PlayIcon, Undo2Icon } from "lucide-react";
import { useState, type FormEvent, type ReactNode } from "react";
import { Link } from "wouter";
import { ACTOR_TOKEN, ActorMention, interpolateActor } from "@/components/actor";
import { Countdown, EscalationLadder, escalationState, useStepSummary } from "@/components/escalation";
import { ActivityIndicator, IncidentStatusBadge, SeverityLabel, TestBadge, TimeAgo } from "@/components/incident-badges";
import { IncidentAiBrief } from "@/components/incident-ai-brief";
import { IncidentAiCopilot } from "@/components/incident-ai-copilot";
import { IncidentCameraMedia } from "@/components/incident-camera-media";
import { IncidentClickHouseCard } from "@/components/incident-clickhouse-card";
import { GroupMembership, RelatedAlerts } from "@/components/incident-group";
import { IncidentPromqlCard } from "@/components/incident-promql-card";
import { CommandButton, CopyButton, EmptyState, Facts, Loaded, Page, Panel, Picker } from "@/components/kit";
import { Timeline } from "@/components/timeline";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import { hasCameraSurface, isCameraEvidenceRef } from "@/lib/camera";
import { isClosed, planCancels } from "@/lib/domain";
import { actorLabel, duration, formatNumber, fullTime, listOf, sourceLabel } from "@/lib/format";
import { groupInfo } from "@/lib/groups";
import { useI18n } from "@/lib/i18n";
import { partitionIncidentAttributes } from "@/lib/incident-attributes";
import { hasPromqlTrigger } from "@/lib/promql";
import { refreshIncident, storeIncident, useCommand, useDirectory, useIncident, useOperations, useRules, useTimeline, useTroubleshootUrl } from "@/lib/queries";
import { useCan, useIsAdmin } from "@/lib/session";
import { drillPath } from "@/lib/simulator";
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

/** A same-origin path shown as metadata only; relative media goes through the authenticated proxy. */
function safeRelativePath(value: string | undefined): string | null {
  const trimmed = (value ?? "").trim();
  return trimmed.startsWith("/") && !trimmed.startsWith("//") && !/[\s\x00-\x1f\x7f]/.test(trimmed) ? trimmed : null;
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
  const { t } = useI18n();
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
              <FieldLabel htmlFor="action-note">{t("incident.noteOptional")}</FieldLabel>
              <Textarea id="action-note" rows={3} placeholder={notePlaceholder} value={note} onChange={(e) => setNote(e.target.value)} />
            </Field>
          </FieldGroup>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              {t("common.cancel")}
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
  { value: "1", key: "incident.silence1h" },
  { value: "4", key: "incident.silence4h" },
  { value: "24", key: "incident.silence1d" },
  { value: "168", key: "incident.silence1w" },
] as const;

function Actions({ detail }: { detail: IncidentDetail }) {
  const { incident, delivery_attempts: attempts } = detail;
  const queryClient = useQueryClient();
  const { paths, contactName } = useDirectory();
  const summarize = useStepSummary();
  const operations = useOperations().data;
  const { locale, t, tp } = useI18n();
  const [hours, setHours] = useState<(typeof SILENCE_HOURS)[number]["value"]>("4");
  const path = `/api/incidents/${incident.id}`;
  const settle = (next: Incident) => {
    storeIncident(queryClient, next);
    refreshIncident(queryClient, next.id);
  };

  const ack = useAck();
  const resolve = useCommand((c, note: string) => c.command<Incident>("POST", `${path}/resolve`, { note }), {
    success: () => t("incident.resolvedToast"),
    onDone: settle,
  });
  const falseAlarm = useCommand((c, note: string) => c.command<FalseAlarmResult>("POST", `${path}/false-alarm`, { note }), {
    success: (r) =>
      r.cancels_dispatched
        ? tp(r.cancels_dispatched, {
            one: "incident.falseAlarmToastNotifiedOne",
            few: "incident.falseAlarmToastNotifiedFew",
            many: "incident.falseAlarmToastNotifiedMany",
          })
        : t("incident.falseAlarmToast"),
    onDone: (r) => settle(r.incident),
  });
  const escalate = useCommand((c, note: string) => c.command<IncidentDetail>("POST", `${path}/escalate`, { note }), {
    success: () => t("incident.escalatedToast"),
    onDone: (r) => settle(r.incident),
  });
  const silence = useCommand(
    (c, comment: string) =>
      c.command<{ dispatched: boolean }>("POST", "/api/ops/alertmanager_create_silence", {
        incident_id: incident.id,
        duration_sec: Number(hours) * 3600,
        comment,
      }),
    {
      success: (r) => (r.dispatched ? t("incident.silenceDispatched") : t("incident.silenceNoUrl")),
      onDone: () => refreshIncident(queryClient, incident.id),
    },
  );

  const canReadConfig = useCan("config:read");
  const state = escalationState(detail, paths, { canReadConfig });
  const next = state?.next;
  const nextSummary = next ? summarize(next) : null;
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
          {t("incidents.acknowledge")}
        </CommandButton>
      )}
      {open && (
        <ActionDialog
          trigger={
            <CommandButton scope="incidents:write" variant={incident.status === "Acked" ? "default" : "outline"}>
              <CheckCheckIcon data-icon="inline-start" />
              {t("incident.resolve")}
            </CommandButton>
          }
          title={t("incident.resolveTitle")}
          consequence={incident.status === "New" ? t("incident.resolveDescNew") : t("incident.resolveDescAcked")}
          confirm={t("incident.resolve")}
          notePlaceholder={t("incident.resolvePlaceholder")}
          pending={resolve.isPending}
          onConfirm={resolve.mutateAsync}
        />
      )}
      {open && (
        <ActionDialog
          trigger={
            <CommandButton scope="incidents:write" variant="outline">
              <Undo2Icon data-icon="inline-start" />
              {t("incident.falseAlarm")}
            </CommandButton>
          }
          title={t("incident.falseAlarmTitle")}
          consequence={
            cancels.length
              ? t("incident.falseAlarmDescCancels", { names: listOf(cancels.map((a) => contactName(a.contact_id)), locale) })
              : t("incident.falseAlarmDescNoCancels")
          }
          confirm={t("incident.falseAlarmConfirm")}
          notePlaceholder={t("incident.falseAlarmPlaceholder")}
          pending={falseAlarm.isPending}
          onConfirm={falseAlarm.mutateAsync}
        />
      )}
      {state?.canEscalate && (
        <ActionDialog
          trigger={
            <CommandButton scope="incidents:write" variant="outline">
              <FastForwardIcon data-icon="inline-start" />
              {t("incident.escalateNow")}
            </CommandButton>
          }
          title={t("incident.escalateTitle")}
          consequence={
            nextSummary
              ? nextSummary.channelKind === "HardwareSms"
                ? t("incident.escalateDescSms", { names: nextSummary.names })
                : t("incident.escalateDescOther", { channel: nextSummary.channel.toLowerCase(), names: nextSummary.names })
              : t("incident.escalateDescGeneric")
          }
          confirm={t("incident.escalateNow")}
          notePlaceholder={t("incident.escalatePlaceholder")}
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
              title={silenceSupported ? undefined : t("incident.silenceUnsupported")}
            >
              <BellOffIcon data-icon="inline-start" />
              {t("incident.silenceAlert")}
            </CommandButton>
          }
          title={t("incident.silenceTitle")}
          consequence={t("incident.silenceDesc")}
          confirm={t("incident.silenceConfirm")}
          notePlaceholder={t("incident.silencePlaceholder")}
          pending={silence.isPending}
          onConfirm={silence.mutateAsync}
        >
          <Field>
            <FieldLabel htmlFor="silence-hours">{t("incident.silenceDuration")}</FieldLabel>
            <Picker id="silence-hours" value={hours} onChange={setHours} options={SILENCE_HOURS.map((o) => ({ value: o.value, label: t(o.key) }))} />
          </Field>
        </ActionDialog>
      )}
      {link && (
        <Button variant="outline" asChild>
          <a href={link} target="_blank" rel="noreferrer">
            <ExternalLinkIcon data-icon="inline-start" />
            {t("incident.troubleshoot")}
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
  const canReadConfig = useCan("config:read");
  const summarize = useStepSummary();
  const { locale, t } = useI18n();
  const state = escalationState(detail, paths, { canReadConfig });

  let title: ReactNode;
  let text: ReactNode;
  const group = groupInfo(incident);
  if (incident.status === "New" && group.isSilent) {
    title = t("group.silentTitle");
    text = t("group.silentText");
  } else if (incident.status === "New") {
    title = t("incident.nobodyAcked");
    if (state?.recovered) {
      text = t("incident.recovered");
    } else if (state?.next && state.dueMs !== null) {
      const { channel, names } = summarize(state.next);
      const grace = state.run.status === "PendingGrace";
      text = (
        <>
          {grace ? t("incident.inGrace") : ""}
          {state.repeating ? t("incident.repeatsPrefix") : t("incident.nextPrefix")}
          {t("incidents.nextPageIn", { channel, names })}
          <Countdown dueMs={state.dueMs} className="text-foreground" />
        </>
      );
    } else if (state?.pending) {
      const grace = state.run.status === "PendingGrace";
      const stepNumber = state.run.current_step_index + 1;
      text =
        state.dueMs !== null ? (
          <>
            {grace ? t("incident.inGrace") : ""}
            {state.repeating ? t("incident.repeatsPrefix") : t("incident.nextPrefix")}
            {t("incident.nextStepDuePrefix", { step: stepNumber })}
            <Countdown dueMs={state.dueMs} className="text-foreground" />
          </>
        ) : (
          <>
            {grace ? t("incident.inGrace") : ""}
            {t("incident.escalationActiveStep", { step: stepNumber })}
          </>
        );
    } else {
      text = state ? t("incident.allStepsRan") : t("incident.noRuleMatched");
    }
  } else if (incident.status === "Acked") {
    title = incident.acked_by
      ? interpolateActor(
          t("incident.isHandling", { actor: ACTOR_TOKEN }),
          <ActorMention actor={incident.acked_by} />,
        )
      : t("incident.isHandling", { actor: t("common.someone") });
    text = (
      <>
        {t("incident.ackedPrefix")}
        {incident.acked_at_ms ? <TimeAgo ms={incident.acked_at_ms} /> : ""}
        {incident.acked_at_ms ? t("incident.ackedAfterOpen", { duration: duration(incident.acked_at_ms - incident.created_at_ms, locale) }) : ""}
        {t("incident.pagingStopped")}
      </>
    );
  } else {
    title = {
      Resolved: t("status.Resolved"),
      FalseAlarm: t("status.FalseAlarm"),
      AutoSuppressed: t("incident.autoSuppressedTitle"),
    }[incident.status];
    const closedBy = incident.closed_by ? (
      <ActorMention actor={incident.closed_by} />
    ) : (
      actorLabel("system:", locale)
    );
    text = incident.closed_at_ms && (
      <>
        {interpolateActor(
          t("incident.closedByPrefix", {
            actor: ACTOR_TOKEN,
            duration: duration(incident.closed_at_ms - incident.created_at_ms, locale),
          }),
          closedBy,
        )}
        <TimeAgo ms={incident.closed_at_ms} />.
      </>
    );
  }
  const urgent = incident.status === "New" && !incident.is_test && !group.isSilent;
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
  const { t } = useI18n();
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
        aria-label={t("incident.addNoteAria")}
        placeholder={t("incident.addNotePlaceholder")}
        rows={1}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit();
        }}
        className="min-h-8 resize-none border-0 bg-transparent px-2 py-1.5 shadow-none focus-visible:ring-0 dark:bg-transparent"
      />
      <CommandButton scope="incidents:write" type="submit" size="sm" variant="secondary" pending={add.isPending} disabled={!note.trim()}>
        {t("incident.addNote")}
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

function AttributeList({ items }: { items: [string, string][] }) {
  return (
    <dl className="flex flex-col gap-3 font-mono text-xs">
      {items.map(([key, value]) => {
        const url = safeUrl(value);
        return (
          <div key={key} className="flex flex-col gap-0.5">
            <dt className="text-muted-foreground">{key}</dt>
            <dd className="break-all">
              {url ? (
                <a href={url} target="_blank" rel="noreferrer" className="underline underline-offset-3">
                  {value}
                </a>
              ) : (
                value
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

function AttributesSection({ primary, technical }: { primary: [string, string][]; technical: [string, string][] }) {
  const { t } = useI18n();
  const [showTechnical, setShowTechnical] = useState(false);

  if (primary.length === 0 && technical.length === 0) return null;

  const onlyTechnical = primary.length === 0;
  return (
    <SideSection title={t("incident.attributes")}>
      {primary.length > 0 && <AttributeList items={primary} />}
      {onlyTechnical ? (
        <AttributeList items={technical} />
      ) : (
        technical.length > 0 && (
          <div className="flex flex-col gap-3 border-t pt-3">
            <button
              type="button"
              onClick={() => setShowTechnical((open) => !open)}
              aria-expanded={showTechnical}
              className="w-fit text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              {showTechnical
                ? t("incident.hideTechnicalAttributes")
                : t("incident.showTechnicalAttributes", { count: technical.length })}
            </button>
            {showTechnical && <AttributeList items={technical} />}
          </div>
        )
      )}
    </SideSection>
  );
}

function IncidentView({ detail }: { detail: IncidentDetail }) {
  const { incident } = detail;
  const admin = useIsAdmin();
  const { locale, t } = useI18n();
  const timeline = useTimeline(incident.id);
  const { paths } = useDirectory();
  const rule = useRules().data?.find((r) => r.id === incident.routing_rule_id);
  const path = paths.find((p) => p.id === (detail.escalation_run?.escalation_path_id ?? incident.escalation_path_id));
  const { highlights, primary, technical } = partitionIncidentAttributes(incident.attributes);
  const showCamera = hasCameraSurface(incident);
  const otherEvidence = incident.evidence_refs.filter((ref) => !isCameraEvidenceRef(ref));
  const isRelatedMember = Boolean(groupInfo(incident).rootId);

  return (
    <>
      <header className="flex flex-col gap-3">
        {isRelatedMember && (
          <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{t("group.relatedIncident")}</p>
        )}
        <h1 className="max-w-[28ch] text-[2rem]/9 font-semibold tracking-[-0.026em]">{incident.title}</h1>
        {incident.summary && <p className="max-w-[65ch] text-lg/7 text-muted-foreground">{incident.summary}</p>}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <IncidentStatusBadge incident={incident} />
          <SeverityLabel severity={incident.severity} />
          {!isClosed(incident.status) && <ActivityIndicator incident={incident} />}
          {incident.is_test && <TestBadge />}
          {incident.dry_run && <Badge variant="outline">{t("common.dryRun")}</Badge>}
          <span className="text-sm text-muted-foreground">
            {t("incident.openedMeta", { source: sourceLabel(incident.source_type, locale) })}
            <TimeAgo ms={incident.created_at_ms} />
          </span>
        </div>
        {highlights.length > 0 && (
          <dl aria-label={t("incident.keyAttributesAria")} className="flex flex-wrap gap-1.5 pt-0.5">
            {highlights.map(([key, value]) => (
              <div
                key={key}
                className="inline-flex max-w-full items-baseline gap-1.5 rounded-md border bg-muted/40 px-2.5 py-1 font-mono text-xs"
              >
                <dt className="shrink-0 text-muted-foreground">{key}</dt>
                <dd className="truncate text-foreground" title={value}>
                  {value}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </header>
      <ResponsePanel detail={detail} />
      <GroupMembership incident={incident} />
      <IncidentAiBrief incident={incident} />
      <div className="grid items-start gap-x-10 gap-y-8 lg:grid-cols-[minmax(0,1fr)_21rem]">
        <div className="flex min-w-0 flex-col gap-8">
          <RelatedAlerts incident={incident} />
          {showCamera && <IncidentCameraMedia incident={incident} />}
          {hasPromqlTrigger(incident) && <IncidentPromqlCard incident={incident} />}
          {incident.source_type === "clickhouse" && <IncidentClickHouseCard incident={incident} />}
          <Loaded query={timeline}>
            {(events) => <Timeline events={events} attempts={detail.delivery_attempts} composer={<NoteComposer incidentId={incident.id} />} />}
          </Loaded>
          <IncidentAiCopilot incident={incident} />
        </div>
        <aside className="flex flex-col gap-4">
          <SideSection
            title={
              path ? (
                admin ? (
                  <Link href={`/paths/${path.id}`} className="underline-offset-4 hover:underline">
                    {t("incident.pathEscalation", { name: path.name })}
                  </Link>
                ) : (
                  t("incident.pathEscalation", { name: path.name })
                )
              ) : (
                t("incident.escalation")
              )
            }
          >
            <EscalationLadder detail={detail} />
          </SideSection>
          <AttributesSection primary={primary} technical={technical} />
          {otherEvidence.length > 0 && (
            <SideSection title={t("incident.evidence")}>
              <ul className="flex flex-col gap-2 text-sm">
                {otherEvidence.map((e, index) => {
                  const url = safeUrl(e.local_path);
                  const relative = url ? null : safeRelativePath(e.local_path);
                  const Icon = url ? ExternalLinkIcon : FileVideoIcon;
                  return (
                    <li key={`${e.kind}:${e.id}:${index}`} className="flex items-center gap-2.5">
                      <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="min-w-0 truncate" title={relative ?? undefined}>
                        {url ? (
                          <a href={url} target="_blank" rel="noreferrer" className="underline underline-offset-4">
                            {e.label || e.id}
                          </a>
                        ) : (
                          e.label || e.id
                        )}
                      </span>
                      <code className="ml-auto max-w-28 truncate font-mono text-xs text-muted-foreground" title={relative ?? e.id}>{e.id}</code>
                    </li>
                  );
                })}
              </ul>
              <p className="text-xs text-muted-foreground">{t("incident.evidencePrivacy")}</p>
            </SideSection>
          )}
          <SideSection title={t("incident.details")}>
            <Facts
              items={[
                [
                  t("incident.factIncident"),
                  <span className="inline-flex max-w-full items-center gap-1">
                    <code className="truncate font-mono text-xs" title={incident.id}>{incident.id}</code>
                    <CopyButton text={incident.id} label={t("incident.copyId")} />
                  </span>,
                ],
                [t("incident.factSource"), `${sourceLabel(incident.source_type, locale)} (${incident.source_id || t("incident.defaultSource")})`],
                [
                  t("incident.factRoutedBy"),
                  rule ? (
                    admin ? (
                      <Link href="/routing" className="underline underline-offset-4">{rule.name}</Link>
                    ) : (
                      rule.name
                    )
                  ) : (
                    incident.routing_rule_id ?? t("incident.noRule")
                  ),
                ],
                [t("incident.factOpened"), fullTime(incident.created_at_ms, locale)],
                [t("incident.factLastSignal"), <TimeAgo ms={incident.last_signal_at_ms} />],
                [t("incident.factSignals"), formatNumber(incident.signal_count, locale)],
                [t("incident.factCorrelationKey"), <code className="font-mono text-xs break-all">{incident.correlation_key}</code>],
                ...(incident.time_scale > 1
                  ? ([[t("incident.factSpeed"), t("common.speedShort", { scale: incident.time_scale })]] as [ReactNode, ReactNode][])
                  : []),
              ]}
            />
          </SideSection>
          {admin && incident.is_test && (
            <Button variant="outline" asChild>
              <Link href={drillPath(incident.id)}>
                <PlayIcon data-icon="inline-start" />
                {t("incident.openInSimulator")}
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
  const { t } = useI18n();
  return (
    <Page className="gap-6">
      <Link href="/incidents" className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeftIcon className="size-4" />
        {t("incident.back")}
      </Link>
      <Loaded query={query}>
        {(detail) => (detail.incident ? <IncidentView detail={detail} /> : <EmptyState title={t("incident.notFound")} />)}
      </Loaded>
    </Page>
  );
}

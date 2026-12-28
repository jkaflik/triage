import { cn } from "cn";
import {
  ArrowUpRightIcon,
  BellOffIcon,
  CameraIcon,
  CheckCheckIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CircleDotIcon,
  FastForwardIcon,
  LayersIcon,
  MapPinIcon,
  MessageCircleIcon,
  RadioIcon,
  SirenIcon,
  SplitIcon,
  Undo2Icon,
  UserCheckIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { ACTOR_TOKEN, ActorMention, interpolateActor } from "@/components/actor";
import { CHANNEL_ICON, TimeAgo } from "@/components/incident-badges";
import { Badge } from "@/components/ui/badge";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { channelLabel, day, deliveryLabel, duration, sentence, severityLabel, time } from "@/lib/format";
import { translatePlural, useI18n, type I18nContextValue } from "@/lib/i18n";
import { useDirectory } from "@/lib/queries";
import type { ChannelKind, DeliveryAttempt, IncidentEvent, Severity } from "@/lib/types";

type CollapsibleKind = "updates" | "suppress_late";

export interface TimelineEntry {
  id: string;
  at: number;
  icon: LucideIcon;
  tone?: "critical" | "acked" | "ok";
  text: ReactNode;
  body?: string;
  quote?: string;
  deliveries?: DeliveryAttempt[];
  collapseKind?: CollapsibleKind;
  collapseActor?: string;
  camera?: string;
}

export type TimelineNode =
  | { kind: "entry"; entry: TimelineEntry }
  | {
      kind: "group";
      id: string;
      at: number;
      startAt: number;
      endAt: number;
      collapseKind: CollapsibleKind;
      actor: string;
      cameras: string[];
      items: TimelineEntry[];
    };

function parse(json: string): Record<string, unknown> {
  try {
    return (JSON.parse(json) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

function payloadAttributes(payload: Record<string, unknown>): Record<string, string> {
  const raw = payload.attributes;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

/** Keep only the last three digits of any phone-like number in user-visible text. */
function maskPhoneNumbers(text: string): string {
  return text.replace(/\+?\d{6,}/g, (match) => `••• ${match.slice(-3)}`);
}

function smsDeliveryRecipient(
  payload: Record<string, unknown>,
  contactName?: (id: string) => string,
): string {
  const masked = typeof payload.masked_destination === "string" ? payload.masked_destination.trim() : "";
  const legacy = typeof payload.destination === "string" ? payload.destination.trim() : "";
  const raw = masked || legacy;
  const safe = raw ? maskPhoneNumbers(raw) : "";
  const contactId = typeof payload.contact_id === "string" ? payload.contact_id.trim() : "";
  const name = contactId && contactName ? contactName(contactId).trim() : "";
  if (name && name !== contactId) return name;
  return safe;
}

function smsFailureDetail(message: string): string {
  const trimmed = message.trim();
  if (!trimmed) return "";
  const masked = maskPhoneNumbers(trimmed);
  const match = /^SMS delivery failed(?: for\s+.+?)?\s*\((.+)\)$/i.exec(masked);
  if (match?.[1]) return match[1].trim();
  return masked;
}

function cameraFromEvent(event: IncidentEvent, payload: Record<string, unknown>): string | undefined {
  const attrs = payloadAttributes(payload);
  const cam = attrs.camera?.trim();
  if (cam) return cam;
  const m = /^([A-Za-z0-9_-]+)\s+went quiet$/i.exec(event.message.trim());
  return m?.[1];
}

function severityFromEvent(event: IncidentEvent, payload: Record<string, unknown>): Severity | undefined {
  const raw = typeof payload.severity === "string" ? payload.severity : /to\s+(info|warning|high|critical)$/i.exec(event.message.trim())?.[1];
  if (!raw) return undefined;
  const lower = raw.toLowerCase();
  if (lower === "info") return "Info";
  if (lower === "warning") return "Warning";
  if (lower === "high") return "High";
  if (lower === "critical") return "Critical";
  return undefined;
}

const CHANNEL_BY_NAME: Record<string, ChannelKind> = { ios_push: "IosPush", ios_critical: "IosCritical", hardware_sms: "HardwareSms" };

export function describeEvent(
  event: IncidentEvent,
  i18n: I18nContextValue,
  contactName?: (id: string) => string,
): Omit<TimelineEntry, "id" | "at"> {
  const { locale, t } = i18n;
  const actor = <ActorMention actor={event.actor} />;
  const payload = parse(event.payload_json);
  const attrs = payloadAttributes(payload);
  const camera = cameraFromEvent(event, payload);
  // "Resolved by someone: the reason" keeps the reason only in the message.
  const reason = event.message.includes(": ") ? event.message.slice(event.message.indexOf(": ") + 2) : undefined;
  const rawSummary = typeof payload.summary === "string" && payload.summary.trim() ? payload.summary.trim() : undefined;
  const summary =
    rawSummary && rawSummary.toLowerCase() !== event.message.trim().toLowerCase() ? rawSummary : undefined;

  switch (event.event_type) {
    case "incident_created":
      return { icon: SirenIcon, tone: "critical", text: interpolateActor(t("timeline.opened", { actor: ACTOR_TOKEN }), actor), body: rawSummary, camera };
    case "signal_camera_detected":
      return {
        icon: CameraIcon,
        text: camera
          ? interpolateActor(t("timeline.cameraDetected", { actor: ACTOR_TOKEN, camera }), actor)
          : interpolateActor(t("timeline.reportedAgain", { actor: ACTOR_TOKEN, message: event.message }), actor),
        camera,
      };
    case "signal_activity_resumed":
      return {
        icon: RadioIcon,
        text: interpolateActor(t("timeline.activityResumed", { actor: ACTOR_TOKEN }), actor),
        body: event.message || rawSummary,
        camera,
      };
    case "signal_severity_escalated": {
      const sev = severityFromEvent(event, payload);
      return {
        icon: ArrowUpRightIcon,
        tone: "critical",
        text: interpolateActor(
          t("timeline.severityEscalated", { actor: ACTOR_TOKEN, severity: sev ? severityLabel(sev, locale) : event.message }),
          actor,
        ),
        camera,
      };
    }
    case "signal_recognition_updated": {
      const label = attrs.sub_label?.trim() || event.message.replace(/^Recognized\s+/i, "").trim();
      return {
        icon: UserCheckIcon,
        text: interpolateActor(t("timeline.recognitionUpdated", { actor: ACTOR_TOKEN, label }), actor),
        camera,
      };
    }
    case "signal_zones_updated": {
      const zones = event.message.trim() || attrs.zones?.trim() || "";
      return {
        icon: MapPinIcon,
        text: interpolateActor(t("timeline.zonesUpdated", { actor: ACTOR_TOKEN, zones }), actor),
        camera,
      };
    }
    case "signal_trigger":
    case "signal_update":
      return {
        icon: RadioIcon,
        text: interpolateActor(t("timeline.reportedAgain", { actor: ACTOR_TOKEN, message: event.message }), actor),
        body: summary,
        collapseKind: "updates",
        collapseActor: event.actor,
        camera,
      };
    case "signal_clear_partial":
      return {
        icon: CircleDotIcon,
        text: camera
          ? t("timeline.cameraWentQuiet", { camera })
          : interpolateActor(t("timeline.partialClear", { actor: ACTOR_TOKEN }), actor),
        camera,
      };
    case "signal_clear_quiet":
      return { icon: CircleDotIcon, text: interpolateActor(t("timeline.wentQuiet", { actor: ACTOR_TOKEN }), actor), camera };
    case "signal_clear_resolved":
      return { icon: CheckIcon, tone: "ok", text: interpolateActor(t("timeline.clearedResolved", { actor: ACTOR_TOKEN }), actor), camera };
    case "signal_suppress_late":
      return {
        icon: BellOffIcon,
        text: interpolateActor(t("timeline.suppressLate", { actor: ACTOR_TOKEN }), actor),
        collapseKind: "suppress_late",
        collapseActor: event.actor,
        camera,
      };
    case "auto_suppressed":
      return { icon: BellOffIcon, text: interpolateActor(t("timeline.autoSuppressed", { actor: ACTOR_TOKEN }), actor), camera };
    case "incident_grouped":
      return { icon: LayersIcon, text: t("timeline.grouped", { title: event.message }) };
    case "incident_linked":
      return { icon: LayersIcon, text: t("timeline.linked", { title: event.message }) };
    case "incident_ungrouped":
      return {
        icon: SplitIcon,
        text: event.actor === "system:grouping" ? t("timeline.ungroupedBySystem") : interpolateActor(t("timeline.ungrouped", { actor: ACTOR_TOKEN }), actor),
      };
    case "group_cause_cleared":
      return { icon: CircleDotIcon, text: t("timeline.causeCleared", { count: /(\d+)$/.exec(event.message)?.[1] ?? "" }) };
    case "group_symptoms_persist":
      return { icon: RadioIcon, tone: "critical", text: t("timeline.symptomsPersist", { count: /(\d+)$/.exec(event.message)?.[1] ?? "" }) };
    case "group_recovered":
      return { icon: CheckIcon, tone: "ok", text: t("timeline.groupRecovered") };
    case "incident_acked":
      return { icon: CheckIcon, tone: "acked", text: interpolateActor(t("timeline.acknowledged", { actor: ACTOR_TOKEN }), actor) };
    case "incident_resolved":
      return { icon: CheckIcon, tone: "ok", text: interpolateActor(t("timeline.resolved", { actor: ACTOR_TOKEN }), actor), quote: reason };
    case "incident_false_alarm":
      return { icon: Undo2Icon, text: interpolateActor(t("timeline.falseAlarm", { actor: ACTOR_TOKEN }), actor), quote: reason };
    case "operator_note":
      return { icon: MessageCircleIcon, text: actor, quote: event.message };
    case "escalation_step_executed": {
      const channel = CHANNEL_BY_NAME[String(payload.channel)];
      const step = typeof payload.step_index === "number" ? payload.step_index + 1 : "";
      return {
        icon: channel ? CHANNEL_ICON[channel] : FastForwardIcon,
        tone: payload.failed ? "critical" : undefined,
        text: (
          <>
            {t("timeline.escalationStep", { step })}
            {channel && <>, <strong className="font-semibold">{channelLabel(channel, locale)}</strong></>}
            {Boolean(payload.failed) && t("timeline.nothingGotThrough")}
          </>
        ),
      };
    }
    case "false_alarm_cancels_dispatched":
      return { icon: Undo2Icon, text: t("timeline.falseAlarmNoticesSent") };
    case "sms_delivery_confirmed": {
      const destination = smsDeliveryRecipient(payload, contactName);
      return {
        icon: CheckCheckIcon,
        tone: "ok",
        text: destination
          ? t("timeline.smsDelivered", { destination })
          : maskPhoneNumbers(event.message.trim()) || t("timeline.smsDeliveredGeneric"),
      };
    }
    case "sms_delivery_failed": {
      const destination = smsDeliveryRecipient(payload, contactName);
      const detail = smsFailureDetail(event.message);
      return {
        icon: XIcon,
        tone: "critical",
        text: destination
          ? detail
            ? t("timeline.smsDeliveryFailed", { destination, detail })
            : t("timeline.smsDeliveryFailedNoDetail", { destination })
          : detail || t("timeline.smsDeliveryFailedGeneric"),
      };
    }
    case "alertmanager_silence_created": {
      const seconds = /for (\d+)s/.exec(event.message)?.[1];
      return {
        icon: BellOffIcon,
        text: interpolateActor(
          seconds
            ? t("timeline.silenceRequestedFor", { actor: ACTOR_TOKEN, duration: duration(Number(seconds) * 1000, locale) })
            : t("timeline.silenceRequested", { actor: ACTOR_TOKEN }),
          actor,
        ),
      };
    }
    default:
      return { icon: ArrowUpRightIcon, text: <>{actor}: {event.message || sentence(event.event_type)}</> };
  }
}

/**
 * Folds consecutive routine signal updates (or repeated late suppressions) from the same source
 * into a single compact expandable timeline row. Always operates on chronological (oldest-first)
 * entries so grouping is identical regardless of display order.
 */
export function groupTimelineEntries(chronological: TimelineEntry[], order: "newest" | "oldest"): TimelineNode[] {
  const nodes: TimelineNode[] = [];
  let run: TimelineEntry[] = [];

  const flushRun = () => {
    if (run.length === 0) return;
    if (run.length === 1) {
      nodes.push({ kind: "entry", entry: run[0] });
    } else {
      const first = run[0];
      const last = run[run.length - 1];
      const cameras: string[] = [];
      for (const item of run) {
        if (item.camera && !cameras.includes(item.camera)) cameras.push(item.camera);
      }
      nodes.push({
        kind: "group",
        id: `group:${first.id}:${last.id}`,
        at: order === "newest" ? last.at : first.at,
        startAt: first.at,
        endAt: last.at,
        collapseKind: first.collapseKind!,
        actor: first.collapseActor ?? "",
        cameras,
        items: order === "newest" ? [...run].reverse() : [...run],
      });
    }
    run = [];
  };

  for (const entry of chronological) {
    const canFold = Boolean(entry.collapseKind && (!entry.deliveries || entry.deliveries.length === 0));
    if (!canFold) {
      flushRun();
      nodes.push({ kind: "entry", entry });
      continue;
    }
    const prev = run[0];
    if (prev && prev.collapseKind === entry.collapseKind && prev.collapseActor === entry.collapseActor) {
      run.push(entry);
    } else {
      flushRun();
      run = [entry];
    }
  }
  flushRun();

  return order === "newest" ? nodes.reverse() : nodes;
}

export function Deliveries({ attempts, name }: { attempts: DeliveryAttempt[]; name: (id: string) => string }) {
  const { locale, t } = useI18n();
  const texts = [...new Set(attempts.map((a) => a.rendered_text))];
  return (
    <div className="flex max-w-[65ch] flex-col gap-1.5">
      <ul className="flex flex-col gap-1">
        {attempts.map((a) => {
          const deliveredAt = a.status === "Delivered" && a.delivered_at_ms ? time(a.delivered_at_ms, locale) : undefined;
          return (
            <li key={a.id} className="flex flex-wrap items-center gap-x-2">
              {name(a.contact_id)}
              {a.is_cancel && <Badge variant="secondary">{t("common.cancelBadge")}</Badge>}
              <span
                className={cn(
                  "text-xs",
                  a.status === "Failed" ? "text-critical" : a.status === "Delivered" ? "text-ok" : "text-muted-foreground",
                )}
              >
                {deliveryLabel(a.status, locale)}
                {deliveredAt && ` · ${deliveredAt}`}
                {a.error_message && `: ${a.error_message}`}
              </span>
            </li>
          );
        })}
      </ul>
      {texts.map((text) => (
        <p key={text} className="text-muted-foreground">
          “{text}”
        </p>
      ))}
    </div>
  );
}

export function Timeline({ events, attempts, composer }: { events: IncidentEvent[]; attempts: DeliveryAttempt[]; composer?: ReactNode }) {
  const [order, setOrder] = useState<"newest" | "oldest">("newest");
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const { contactName } = useDirectory();
  const i18n = useI18n();
  const { locale, t } = i18n;

  const toggleGroup = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  // A step's event and its deliveries share a timestamp, so they read as one entry.
  const claimed = new Set<string>();
  const sentBy = (e: IncidentEvent) => {
    const step = e.event_type === "escalation_step_executed" ? parse(e.payload_json).step_index : undefined;
    const cancel = e.event_type === "false_alarm_cancels_dispatched";
    if (step === undefined && !cancel) return [];
    const own = attempts.filter((a) => !claimed.has(a.id) && a.created_at_ms === e.created_at_ms && (cancel ? a.is_cancel : !a.is_cancel && a.step_index === step));
    for (const a of own) claimed.add(a.id);
    return own;
  };
  const entries: TimelineEntry[] = events.map((e) => ({
    id: e.id,
    at: e.created_at_ms,
    ...describeEvent(e, i18n, contactName),
    deliveries: sentBy(e),
  }));
  for (const a of attempts) {
    if (!claimed.has(a.id)) {
      entries.push({
        id: a.id,
        at: a.created_at_ms,
        icon: a.status === "Failed" ? XIcon : CHANNEL_ICON[a.channel],
        text: a.is_cancel ? t("timeline.falseAlarmNotice") : channelLabel(a.channel, locale),
        deliveries: [a],
      });
    }
  }
  const sequence = (id: string) => Number(id.slice(id.lastIndexOf("_") + 1)) || 0;
  entries.sort((a, b) => a.at - b.at || sequence(a.id) - sequence(b.id));
  const nodes = groupTimelineEntries(entries, order);

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold tracking-[-0.012em]">{t("timeline.title")}</h2>
        <ToggleGroup type="single" size="sm" variant="outline" value={order} onValueChange={(v) => v && setOrder(v as typeof order)} aria-label={t("timeline.orderAria")} className="bg-card">
          <ToggleGroupItem value="newest">{t("timeline.newestFirst")}</ToggleGroupItem>
          <ToggleGroupItem value="oldest">{t("timeline.oldestFirst")}</ToggleGroupItem>
        </ToggleGroup>
      </div>
      {composer}
      <ol className="flex flex-col">
        {nodes.map((node, i) => {
          const previous = nodes[i - 1];
          const prevAt = previous ? (previous.kind === "entry" ? previous.entry.at : previous.at) : undefined;

          if (node.kind === "group") {
            const isOpen = expanded.has(node.id);
            const GroupIcon = node.collapseKind === "suppress_late" ? BellOffIcon : RadioIcon;
            const actorEl = <ActorMention actor={node.actor} />;
            const summaryTemplate =
              node.collapseKind === "suppress_late"
                ? translatePlural(
                    locale,
                    node.items.length,
                    { one: "timeline.suppressGroupOne", few: "timeline.suppressGroupFew", many: "timeline.suppressGroupMany" },
                    { actor: ACTOR_TOKEN },
                  )
                : translatePlural(
                    locale,
                    node.items.length,
                    { one: "timeline.updatesGroupOne", few: "timeline.updatesGroupFew", many: "timeline.updatesGroupMany" },
                    { actor: ACTOR_TOKEN },
                  );
            const startLabel = time(node.startAt, locale);
            const endLabel = time(node.endAt, locale);
            const timeLabel = startLabel === endLabel ? startLabel : `${startLabel}–${endLabel}`;

            return (
              <li key={node.id} className="group relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 pb-5 last:pb-0 sm:grid-cols-[5.25rem_1.75rem_minmax(0,1fr)]">
                <span aria-hidden="true" className="absolute top-7 bottom-0 left-[0.84rem] w-px bg-border group-last:hidden sm:left-[calc(5.25rem+0.75rem+0.84rem)]" />
                <span className="hidden pt-1 text-right text-xs/5 whitespace-nowrap text-muted-foreground sm:block">
                  {time(node.at, locale)}
                  {(prevAt === undefined || day(prevAt, locale) !== day(node.at, locale)) && <span className="block">{day(node.at, locale)}</span>}
                </span>
                <span className="relative grid size-7 place-items-center rounded-full bg-secondary/75 text-muted-foreground [&_svg]:size-3.5">
                  <GroupIcon aria-hidden="true" />
                </span>
                <div className="flex min-w-0 flex-col gap-2 pt-0.5 text-sm/5">
                  <button
                    type="button"
                    onClick={() => toggleGroup(node.id)}
                    aria-expanded={isOpen}
                    className="inline-flex w-fit max-w-full cursor-pointer items-center gap-1.5 rounded-lg border bg-card/70 px-2.5 py-1 text-left text-xs/5 text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
                  >
                    {isOpen ? <ChevronDownIcon className="size-3.5 shrink-0" aria-hidden="true" /> : <ChevronRightIcon className="size-3.5 shrink-0" aria-hidden="true" />}
                    <span className="truncate">
                      {interpolateActor(summaryTemplate, actorEl)}
                      {node.cameras.length > 0 && <span className="text-muted-foreground"> · {node.cameras.join(", ")}</span>}
                    </span>
                    <span className="ml-1 shrink-0 font-mono text-[11px] text-muted-foreground/80">{timeLabel}</span>
                  </button>
                  {isOpen && (
                    <ul className="flex flex-col gap-2 rounded-lg border bg-card/40 px-3 py-2.5 text-xs/5">
                      {node.items.map((item) => (
                        <li key={item.id} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{time(item.at, locale)}</span>
                          <span className="min-w-0 text-foreground">{item.text}</span>
                          {item.body && <span className="w-full pl-[3.6rem] text-muted-foreground">{item.body}</span>}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </li>
            );
          }

          const e = node.entry;
          return (
            <li key={e.id} className="group relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 pb-5 last:pb-0 sm:grid-cols-[5.25rem_1.75rem_minmax(0,1fr)]">
              <span aria-hidden="true" className="absolute top-7 bottom-0 left-[0.84rem] w-px bg-border group-last:hidden sm:left-[calc(5.25rem+0.75rem+0.84rem)]" />
              <span className="hidden pt-1 text-right text-xs/5 whitespace-nowrap text-muted-foreground sm:block">
                {time(e.at, locale)}
                {(prevAt === undefined || day(prevAt, locale) !== day(e.at, locale)) && <span className="block">{day(e.at, locale)}</span>}
              </span>
              <span
                className={cn(
                  "relative grid size-7 place-items-center rounded-full bg-secondary text-muted-foreground [&_svg]:size-3.5",
                  e.tone === "critical" && "bg-critical/12 text-critical",
                  e.tone === "acked" && "bg-acked/14 text-acked",
                  e.tone === "ok" && "bg-ok/14 text-ok",
                )}
              >
                <e.icon aria-hidden="true" />
              </span>
              <div className="flex min-w-0 flex-col gap-1.5 pt-1 text-sm/5">
                <div>{e.text}</div>
                {e.quote && <p className="w-fit max-w-[65ch] rounded-lg rounded-tl-sm border bg-card px-3 py-2 whitespace-pre-wrap">{e.quote}</p>}
                {e.deliveries && e.deliveries.length > 0 && <Deliveries attempts={e.deliveries} name={contactName} />}
                {e.body && <p className="max-w-[65ch] text-muted-foreground">{e.body}</p>}
                <span className="text-xs text-muted-foreground sm:hidden">
                  <TimeAgo ms={e.at} />
                </span>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

import { cn } from "cn";
import {
  ArrowUpRightIcon,
  BellOffIcon,
  CheckIcon,
  CircleDotIcon,
  FastForwardIcon,
  MessageCircleIcon,
  RadioIcon,
  SirenIcon,
  Undo2Icon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { CHANNEL_ICON, TimeAgo } from "@/components/incident-badges";
import { Badge } from "@/components/ui/badge";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { actorLabel, channelLabel, day, deliveryLabel, duration, sentence, time } from "@/lib/format";
import { useI18n, type I18nContextValue } from "@/lib/i18n";
import { useDirectory } from "@/lib/queries";
import type { ChannelKind, DeliveryAttempt, IncidentEvent } from "@/lib/types";

interface Entry {
  id: string;
  at: number;
  icon: LucideIcon;
  tone?: "critical" | "acked" | "ok";
  text: ReactNode;
  body?: string;
  quote?: string;
  deliveries?: DeliveryAttempt[];
}

function parse(json: string): Record<string, unknown> {
  try {
    return (JSON.parse(json) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const CHANNEL_BY_NAME: Record<string, ChannelKind> = { ios_push: "IosPush", ios_critical: "IosCritical", hardware_sms: "HardwareSms" };

const ACTOR_TOKEN = "__ACTOR__";

function renderActorTemplate(template: string, actor: ReactNode): ReactNode {
  const parts = template.split(ACTOR_TOKEN);
  if (parts.length === 1) return template;
  return (
    <>
      {parts.map((part, idx) => (
        <span key={idx}>
          {idx > 0 && actor}
          {part}
        </span>
      ))}
    </>
  );
}

function describe(event: IncidentEvent, i18n: I18nContextValue): Omit<Entry, "id" | "at"> {
  const { locale, t } = i18n;
  const actor = <strong className="font-semibold">{actorLabel(event.actor, locale)}</strong>;
  const payload = parse(event.payload_json);
  // "Resolved by someone: the reason" keeps the reason only in the message.
  const reason = event.message.includes(": ") ? event.message.slice(event.message.indexOf(": ") + 2) : undefined;
  const summary = typeof payload.summary === "string" && payload.summary ? payload.summary : undefined;
  switch (event.event_type) {
    case "incident_created":
      return { icon: SirenIcon, tone: "critical", text: renderActorTemplate(t("timeline.opened", { actor: ACTOR_TOKEN }), actor), body: summary };
    case "signal_trigger":
    case "signal_update":
      return { icon: RadioIcon, text: renderActorTemplate(t("timeline.reportedAgain", { actor: ACTOR_TOKEN, message: event.message }), actor), body: summary };
    case "signal_clear_quiet":
      return { icon: CircleDotIcon, text: renderActorTemplate(t("timeline.wentQuiet", { actor: ACTOR_TOKEN }), actor) };
    case "signal_clear_resolved":
      return { icon: CheckIcon, tone: "ok", text: renderActorTemplate(t("timeline.clearedResolved", { actor: ACTOR_TOKEN }), actor) };
    case "signal_suppress_late":
      return { icon: BellOffIcon, text: renderActorTemplate(t("timeline.suppressLate", { actor: ACTOR_TOKEN }), actor) };
    case "auto_suppressed":
      return { icon: BellOffIcon, text: renderActorTemplate(t("timeline.autoSuppressed", { actor: ACTOR_TOKEN }), actor) };
    case "incident_acked":
      return { icon: CheckIcon, tone: "acked", text: renderActorTemplate(t("timeline.acknowledged", { actor: ACTOR_TOKEN }), actor) };
    case "incident_resolved":
      return { icon: CheckIcon, tone: "ok", text: renderActorTemplate(t("timeline.resolved", { actor: ACTOR_TOKEN }), actor), quote: reason };
    case "incident_false_alarm":
      return { icon: Undo2Icon, text: renderActorTemplate(t("timeline.falseAlarm", { actor: ACTOR_TOKEN }), actor), quote: reason };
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
    case "alertmanager_silence_created": {
      const seconds = /for (\d+)s/.exec(event.message)?.[1];
      return {
        icon: BellOffIcon,
        text: renderActorTemplate(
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

function Deliveries({ attempts, name }: { attempts: DeliveryAttempt[]; name: (id: string) => string }) {
  const { locale, t } = useI18n();
  const texts = [...new Set(attempts.map((a) => a.rendered_text))];
  return (
    <div className="flex max-w-[65ch] flex-col gap-1.5">
      <ul className="flex flex-col gap-1">
        {attempts.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-x-2">
            {name(a.contact_id)}
            {a.is_cancel && <Badge variant="secondary">{t("common.cancelBadge")}</Badge>}
            <span className={cn("text-xs", a.status === "Failed" ? "text-critical" : "text-muted-foreground")}>
              {deliveryLabel(a.status, locale)}
              {a.error_message && `: ${a.error_message}`}
            </span>
          </li>
        ))}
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
  const { contactName } = useDirectory();
  const i18n = useI18n();
  const { locale, t } = i18n;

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
  const entries: Entry[] = events.map((e) => ({ id: e.id, at: e.created_at_ms, ...describe(e, i18n), deliveries: sentBy(e) }));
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
  if (order === "newest") entries.reverse();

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
        {entries.map((e, i) => {
          const previous = entries[i - 1];
          return (
            <li key={e.id} className="group relative grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 pb-5 last:pb-0 sm:grid-cols-[5.25rem_1.75rem_minmax(0,1fr)]">
              <span aria-hidden="true" className="absolute top-7 bottom-0 left-[0.84rem] w-px bg-border group-last:hidden sm:left-[calc(5.25rem+0.75rem+0.84rem)]" />
              <span className="hidden pt-1 text-right text-xs/5 whitespace-nowrap text-muted-foreground sm:block">
                {time(e.at, locale)}
                {(!previous || day(previous.at, locale) !== day(e.at, locale)) && <span className="block">{day(e.at, locale)}</span>}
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

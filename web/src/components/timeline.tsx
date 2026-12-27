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
import { actorLabel, CHANNEL_LABEL, day, DELIVERY_LABEL, duration, sentence, time } from "@/lib/format";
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

function describe(event: IncidentEvent): Omit<Entry, "id" | "at"> {
  const actor = <strong className="font-semibold">{actorLabel(event.actor)}</strong>;
  const payload = parse(event.payload_json);
  // "Resolved by someone: the reason" keeps the reason only in the message.
  const reason = event.message.includes(": ") ? event.message.slice(event.message.indexOf(": ") + 2) : undefined;
  const summary = typeof payload.summary === "string" && payload.summary ? payload.summary : undefined;
  switch (event.event_type) {
    case "incident_created":
      return { icon: SirenIcon, tone: "critical", text: <>{actor} opened the incident</>, body: summary };
    case "signal_trigger":
    case "signal_update":
      return { icon: RadioIcon, text: <>{actor} reported again: {event.message}</>, body: summary };
    case "signal_clear_quiet":
      return { icon: CircleDotIcon, text: <>{actor} went quiet. The incident stays open until a person closes it.</> };
    case "signal_clear_resolved":
      return { icon: CheckIcon, tone: "ok", text: <>{actor} cleared, and Triage resolved the incident</> };
    case "signal_suppress_late":
      return { icon: BellOffIcon, text: <>{actor} tried to suppress this too late, so it stays open</> };
    case "auto_suppressed":
      return { icon: BellOffIcon, text: <>{actor} suppressed this before anyone was paged</> };
    case "incident_acked":
      return { icon: CheckIcon, tone: "acked", text: <>{actor} acknowledged</> };
    case "incident_resolved":
      return { icon: CheckIcon, tone: "ok", text: <>{actor} resolved the incident</>, quote: reason };
    case "incident_false_alarm":
      return { icon: Undo2Icon, text: <>{actor} marked this a false alarm</>, quote: reason };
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
            Escalation step {step}
            {channel && <>, <strong className="font-semibold">{CHANNEL_LABEL[channel]}</strong></>}
            {Boolean(payload.failed) && ". Nothing got through."}
          </>
        ),
      };
    }
    case "false_alarm_cancels_dispatched":
      return { icon: Undo2Icon, text: "False alarm notices sent" };
    case "alertmanager_silence_created": {
      const seconds = /for (\d+)s/.exec(event.message)?.[1];
      return { icon: BellOffIcon, text: <>{actor} requested an Alertmanager silence{seconds && ` for ${duration(Number(seconds) * 1000)}`}</> };
    }
    default:
      return { icon: ArrowUpRightIcon, text: <>{actor}: {event.message || sentence(event.event_type)}</> };
  }
}

function Deliveries({ attempts, name }: { attempts: DeliveryAttempt[]; name: (id: string) => string }) {
  const texts = [...new Set(attempts.map((a) => a.rendered_text))];
  return (
    <div className="flex max-w-[65ch] flex-col gap-1.5">
      <ul className="flex flex-col gap-1">
        {attempts.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-x-2">
            {name(a.contact_id)}
            {a.is_cancel && <Badge variant="secondary">CANCEL</Badge>}
            <span className={cn("text-xs", a.status === "Failed" ? "text-critical" : "text-muted-foreground")}>
              {DELIVERY_LABEL[a.status]}
              {a.error_message && `: ${a.error_message}`}
            </span>
          </li>
        ))}
      </ul>
      {texts.map((t) => (
        <p key={t} className="text-muted-foreground">
          “{t}”
        </p>
      ))}
    </div>
  );
}

export function Timeline({ events, attempts, composer }: { events: IncidentEvent[]; attempts: DeliveryAttempt[]; composer?: ReactNode }) {
  const [order, setOrder] = useState<"newest" | "oldest">("newest");
  const { contactName } = useDirectory();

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
  const entries: Entry[] = events.map((e) => ({ id: e.id, at: e.created_at_ms, ...describe(e), deliveries: sentBy(e) }));
  for (const a of attempts) {
    if (!claimed.has(a.id)) entries.push({ id: a.id, at: a.created_at_ms, icon: a.status === "Failed" ? XIcon : CHANNEL_ICON[a.channel], text: a.is_cancel ? "False alarm notice" : CHANNEL_LABEL[a.channel], deliveries: [a] });
  }
  const sequence = (id: string) => Number(id.slice(id.lastIndexOf("_") + 1)) || 0;
  entries.sort((a, b) => a.at - b.at || sequence(a.id) - sequence(b.id));
  if (order === "newest") entries.reverse();

  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-semibold tracking-[-0.012em]">Timeline</h2>
        <ToggleGroup type="single" size="sm" variant="outline" value={order} onValueChange={(v) => v && setOrder(v as typeof order)} aria-label="Timeline order" className="bg-card">
          <ToggleGroupItem value="newest">Newest first</ToggleGroupItem>
          <ToggleGroupItem value="oldest">Oldest first</ToggleGroupItem>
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
                {time(e.at)}
                {(!previous || day(previous.at) !== day(e.at)) && <span className="block">{day(e.at)}</span>}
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

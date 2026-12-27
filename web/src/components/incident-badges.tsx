import { cn } from "cn";
import { BellRingIcon, MessageSquareTextIcon, SmartphoneIcon, type LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { severityRank } from "@/lib/domain";
import { duration, fullTime, STATUS_LABEL } from "@/lib/format";
import { useNow } from "@/lib/hooks";
import type { ChannelKind, Incident, IncidentStatus, Severity } from "@/lib/types";

const SEVERITY_TEXT: Record<Severity, string> = {
  Critical: "text-critical",
  High: "text-high",
  Warning: "text-warning",
  Info: "text-info",
};

/** Four bars, filled to the severity: readable without relying on colour. */
export function SeverityMeter({ severity, className }: { severity: Severity; className?: string }) {
  const rank = severityRank(severity);
  return (
    <span
      role="img"
      aria-label={`${severity} severity`}
      title={severity}
      className={cn("inline-flex h-4 shrink-0 items-end gap-[2px]", SEVERITY_TEXT[severity], className)}
    >
      {[0, 1, 2, 3].map((i) => (
        <span
          key={i}
          className={cn("w-[3px] rounded-[1px] bg-current", i > rank && "opacity-20")}
          style={{ height: `${40 + i * 20}%` }}
        />
      ))}
    </span>
  );
}

export function SeverityLabel({ severity }: { severity: Severity }) {
  return (
    <span className="inline-flex items-center gap-2 text-sm font-medium">
      <SeverityMeter severity={severity} />
      {severity}
    </span>
  );
}

const STATUS_VARIANT = {
  New: "critical",
  Acked: "acked",
  Resolved: "ok",
  FalseAlarm: "secondary",
  AutoSuppressed: "secondary",
} as const satisfies Record<IncidentStatus, string>;

export const StatusBadge = ({ status }: { status: IncidentStatus }) => (
  <Badge variant={STATUS_VARIANT[status]}>{STATUS_LABEL[status]}</Badge>
);

/** Whether the source still sees the problem, which is separate from whether a person has responded. */
export function ActivityIndicator({ incident }: { incident: Incident }) {
  const live = incident.activity_state === "Live";
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 text-xs font-medium", live ? "text-critical" : "text-muted-foreground")}
      title={live ? "The source still reports this" : "The source has gone quiet"}
    >
      <span className={cn("size-2 rounded-full", live ? "beacon bg-current" : "border-[1.5px] border-current")} />
      {live ? "LIVE" : "QUIET"}
    </span>
  );
}

export const TestBadge = () => (
  <Badge variant="drill" className="rounded-sm font-semibold" title="A drill. Texts only go to the test phone.">
    TEST
  </Badge>
);

export const CHANNEL_ICON: Record<ChannelKind, LucideIcon> = {
  IosPush: SmartphoneIcon,
  IosCritical: BellRingIcon,
  HardwareSms: MessageSquareTextIcon,
};

export function TimeAgo({ ms, suffix = " ago" }: { ms: number; suffix?: string }) {
  const now = useNow(1000);
  return (
    <time dateTime={new Date(ms).toISOString()} title={fullTime(ms)}>
      {now - ms < 5000 ? "just now" : duration(now - ms) + suffix}
    </time>
  );
}

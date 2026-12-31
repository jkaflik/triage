import { cn } from "cn";
import { BellRingIcon, MessageSquareTextIcon, SmartphoneIcon, type LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { severityRank } from "@/lib/domain";
import { fullTime, relativeTime, severityLabel, statusLabel } from "@/lib/format";
import { useNow } from "@/lib/hooks";
import { groupInfo } from "@/lib/groups";
import { useI18n } from "@/lib/i18n";
import type { ChannelKind, Incident, IncidentStatus, Severity } from "@/lib/types";

const SEVERITY_TEXT: Record<Severity, string> = {
  Critical: "text-critical",
  High: "text-high",
  Warning: "text-warning",
  Info: "text-info",
};

/** Four bars, filled to the severity: readable without relying on colour. */
export function SeverityMeter({ severity, className }: { severity: Severity; className?: string }) {
  const { locale, t } = useI18n();
  const rank = severityRank(severity);
  const label = severityLabel(severity, locale);
  return (
    <span
      role="img"
      aria-label={t("severity.aria", { severity: label })}
      title={label}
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
  const { locale } = useI18n();
  return (
    <span className="inline-flex items-center gap-2 text-sm font-medium">
      <SeverityMeter severity={severity} />
      {severityLabel(severity, locale)}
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

export function StatusBadge({ status }: { status: IncidentStatus }) {
  const { locale } = useI18n();
  return <Badge variant={STATUS_VARIANT[status]}>{statusLabel(status, locale)}</Badge>;
}

/** Nobody has to acknowledge an alert that its group covers, so it must not look unanswered. */
export function IncidentStatusBadge({ incident }: { incident: Incident }) {
  const { t } = useI18n();
  if (incident.status === "New" && groupInfo(incident).isSilent) return <Badge variant="outline">{t("status.grouped")}</Badge>;
  return <StatusBadge status={incident.status} />;
}

/** Whether the source still sees the problem, which is separate from whether a person has responded. */
export function ActivityIndicator({ incident }: { incident: Incident }) {
  const { t } = useI18n();
  const live = incident.activity_state === "Live";
  return (
    <span
      className={cn("inline-flex items-center gap-1.5 text-xs font-medium", live ? "text-critical" : "text-muted-foreground")}
      title={live ? t("activity.liveTitle") : t("activity.quietTitle")}
    >
      <span className={cn("size-2 rounded-full", live ? "beacon bg-current" : "border-[1.5px] border-current")} />
      {live ? t("activity.live") : t("activity.quiet")}
    </span>
  );
}

export function TestBadge() {
  const { t } = useI18n();
  return (
    <Badge variant="drill" className="rounded-sm font-semibold" title={t("common.testBadgeTitle")}>
      {t("common.testBadge")}
    </Badge>
  );
}

export const CHANNEL_ICON: Record<ChannelKind, LucideIcon> = {
  IosPush: SmartphoneIcon,
  IosCritical: BellRingIcon,
  HardwareSms: MessageSquareTextIcon,
};

export function TimeAgo({ ms }: { ms: number }) {
  const now = useNow(1000);
  const { locale } = useI18n();
  return (
    <time dateTime={new Date(ms).toISOString()} title={fullTime(ms, locale)}>
      {relativeTime(ms, now, locale)}
    </time>
  );
}

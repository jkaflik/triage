import type { ChannelKind, DeliveryStatus, IncidentStatus } from "./types";

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 && m < 10 ? `${m}m ${s % 60}s` : `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  const d = Math.floor(h / 24);
  return h % 24 && d < 3 ? `${d}d ${h % 24}h` : `${d}d`;
}

export function clock(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });
const dayFormat = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });
const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

export const time = (ms: number) => timeFormat.format(ms);
export const day = (ms: number) => dayFormat.format(ms);
export const fullTime = (ms: number) => fullFormat.format(ms);

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function sentence(s: string): string {
  const words = s.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export const listOf = (items: string[]) =>
  items.length < 2 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

export const CHANNEL_LABEL: Record<ChannelKind, string> = {
  IosPush: "Push",
  IosCritical: "Critical alert",
  HardwareSms: "SMS",
};

export const STATUS_LABEL: Record<IncidentStatus, string> = {
  New: "Unacknowledged",
  Acked: "Acknowledged",
  Resolved: "Resolved",
  FalseAlarm: "False alarm",
  AutoSuppressed: "Suppressed",
};

export const DELIVERY_LABEL: Record<DeliveryStatus, string> = {
  Pending: "Pending",
  Sent: "Sent",
  Failed: "Failed",
  SkippedDryRun: "Dry run, not sent",
  Cancelled: "Cancelled",
};

const SOURCE_LABEL: Record<string, string> = {
  alertmanager: "Alertmanager",
  frigate: "Frigate",
  simulator: "Simulator",
};
export const sourceLabel = (type: string) => SOURCE_LABEL[type] ?? sentence(type);

/** `source:frigate` and `system:escalation` are machine actors. */
export function actorLabel(actor: string): string {
  if (actor.startsWith("source:")) return sourceLabel(actor.slice(7).split(":")[0] ?? "");
  if (actor.startsWith("system:")) return "Triage";
  return actor;
}

export const minuteLabel = (minute: number) =>
  `${String(Math.floor(minute / 60) % 24).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

export const localMinuteLabel = (utcMinute: number) => {
  const d = new Date();
  d.setUTCHours(Math.floor(utcMinute / 60), utcMinute % 60, 0, 0);
  return minuteLabel(d.getHours() * 60 + d.getMinutes());
};

export const slugify = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

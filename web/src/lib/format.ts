import { getCurrentLocale, translate, type Locale } from "./i18n";
import type { ChannelKind, DeliveryStatus, IncidentStatus, Severity } from "./types";

const BCP47: Record<Locale, string> = { en: "en-US", pl: "pl-PL" };

const timeFormats = new Map<Locale, Intl.DateTimeFormat>();
const minuteFormats = new Map<Locale, Intl.DateTimeFormat>();
const dayFormats = new Map<Locale, Intl.DateTimeFormat>();
const fullFormats = new Map<Locale, Intl.DateTimeFormat>();
const relativeFormats = new Map<Locale, Intl.RelativeTimeFormat>();
const numberFormats = new Map<Locale, Intl.NumberFormat>();
const listFormats = new Map<Locale, Intl.ListFormat>();

function getFormat<T>(cache: Map<Locale, T>, locale: Locale, build: (tag: string) => T): T {
  let fmt = cache.get(locale);
  if (!fmt) {
    fmt = build(BCP47[locale]);
    cache.set(locale, fmt);
  }
  return fmt;
}

export function duration(ms: number, locale: Locale = getCurrentLocale()): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (locale === "pl") {
    if (s < 60) return `${s} s`;
    const m = Math.floor(s / 60);
    if (m < 60) return s % 60 && m < 10 ? `${m} min ${s % 60} s` : `${m} min`;
    const h = Math.floor(m / 60);
    if (h < 24) return m % 60 ? `${h} godz. ${m % 60} min` : `${h} godz.`;
    const d = Math.floor(h / 24);
    return h % 24 && d < 3 ? `${d} d ${h % 24} godz.` : `${d} d`;
  }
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

export function time(ms: number, locale: Locale = getCurrentLocale()): string {
  return getFormat(timeFormats, locale, (tag) => new Intl.DateTimeFormat(tag, { hour: "numeric", minute: "2-digit", second: "2-digit" })).format(ms);
}

/** For tight spots such as chart axes, where the seconds would not fit. */
export function minuteTime(ms: number, locale: Locale = getCurrentLocale()): string {
  return getFormat(minuteFormats, locale, (tag) => new Intl.DateTimeFormat(tag, { hour: "numeric", minute: "2-digit" })).format(ms);
}

export function day(ms: number, locale: Locale = getCurrentLocale()): string {
  return getFormat(dayFormats, locale, (tag) => new Intl.DateTimeFormat(tag, { day: "numeric", month: "short" })).format(ms);
}

export function fullTime(ms: number, locale: Locale = getCurrentLocale()): string {
  return getFormat(fullFormats, locale, (tag) => new Intl.DateTimeFormat(tag, { dateStyle: "medium", timeStyle: "medium" })).format(ms);
}

export function formatNumber(n: number, locale: Locale = getCurrentLocale()): string {
  return getFormat(numberFormats, locale, (tag) => new Intl.NumberFormat(tag)).format(n);
}

export function relativeTime(ms: number, now: number = Date.now(), locale: Locale = getCurrentLocale()): string {
  const diffMs = ms - now;
  if (Math.abs(diffMs) < 5_000) return translate(locale, "common.justNow");
  const rtf = getFormat(relativeFormats, locale, (tag) => new Intl.RelativeTimeFormat(tag, { numeric: "auto", style: "long" }));
  const sec = Math.round(diffMs / 1000);
  if (Math.abs(sec) < 60) return rtf.format(sec, "second");
  const min = Math.round(sec / 60);
  if (Math.abs(min) < 60) return rtf.format(min, "minute");
  const hours = Math.round(min / 60);
  if (Math.abs(hours) < 24) return rtf.format(hours, "hour");
  const days = Math.round(hours / 24);
  if (Math.abs(days) < 30) return rtf.format(days, "day");
  const months = Math.round(days / 30);
  if (Math.abs(months) < 12) return rtf.format(months, "month");
  return rtf.format(Math.round(days / 365), "year");
}

export const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function sentence(s: string): string {
  const words = s.replace(/[_-]+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function listOf(items: string[], locale: Locale = getCurrentLocale()): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0] ?? "";
  if (typeof Intl !== "undefined" && "ListFormat" in Intl) {
    return getFormat(listFormats, locale, (tag) => new Intl.ListFormat(tag, { style: "long", type: "conjunction" })).format(items);
  }
  const conj = locale === "pl" ? "i" : "and";
  return `${items.slice(0, -1).join(", ")} ${conj} ${items[items.length - 1]}`;
}

export const channelLabel = (channel: ChannelKind, locale: Locale = getCurrentLocale()) =>
  translate(locale, `channel.${channel}`);

export const statusLabel = (status: IncidentStatus, locale: Locale = getCurrentLocale()) =>
  translate(locale, `status.${status}`);

export const deliveryLabel = (status: DeliveryStatus, locale: Locale = getCurrentLocale()) =>
  translate(locale, `delivery.${status}`);

export const severityLabel = (severity: Severity, locale: Locale = getCurrentLocale()) =>
  translate(locale, `severity.${severity}`);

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
  Delivered: "Delivered",
  Failed: "Failed",
  SkippedDryRun: "Dry run, not sent",
  Cancelled: "Cancelled",
};

export function sourceLabel(type: string, locale: Locale = getCurrentLocale()): string {
  if (type === "alertmanager" || type === "frigate" || type === "clickhouse" || type === "simulator") {
    return translate(locale, `source.${type}`);
  }
  return sentence(type);
}

/** `source:frigate` and `system:escalation` are machine actors. */
export function actorLabel(actor: string, locale: Locale = getCurrentLocale()): string {
  if (actor.startsWith("source:")) return sourceLabel(actor.slice(7).split(":")[0] ?? "", locale);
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

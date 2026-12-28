/**
 * Pure ports of the server's domain rules (`api/pkg/triage/core`). The console uses them for previews
 * and validation, and the demo server uses them to behave like the real one. The API stays authoritative.
 */
import { getCurrentLocale, translate, type Locale } from "./i18n";
import type {
  ChannelKind,
  Contact,
  ContactGroup,
  DeliveryAttempt,
  Device,
  EscalationPath,
  EscalationStep,
  Incident,
  IncidentStatus,
  MessageTemplate,
  RoutingRule,
  Severity,
} from "./types";

export const SEVERITIES: Severity[] = ["Info", "Warning", "High", "Critical"];
export const CHANNELS: ChannelKind[] = ["IosPush", "IosCritical", "HardwareSms"];

export const severityRank = (s: Severity) => SEVERITIES.indexOf(s);

/** `FalseAlarm` -> `false_alarm`: how the server stores enums and renders them into templates. */
export const snake = (s: string) => s.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();

export const isClosed = (s: IncidentStatus) => s !== "New" && s !== "Acked";

// --- Templates -------------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();
export const byteLength = (s: string) => encoder.encode(s).length;

/** The server never sends a longer message, whatever a template allows. */
export const MAX_MESSAGE_BYTES = 512;

/** Collapses whitespace, drops control characters and truncates to `maxLength` UTF-8 bytes. */
export function sanitizePlainText(input: string, maxLength: number): string {
  let out = "";
  let previousSpace = false;
  for (const ch of input) {
    const code = ch.codePointAt(0) ?? 0;
    if (code === 9 || code === 10 || code === 13 || code === 32) {
      if (!previousSpace && out) {
        out += " ";
        previousSpace = true;
      }
    } else if (code >= 32 && code !== 127) {
      out += ch;
      previousSpace = false;
    }
  }
  const trimmed = out.trim().replace(/data:(?:image|video)\//g, "[media-redacted]");
  const bytes = encoder.encode(trimmed);
  let cut = maxLength > 0 ? Math.min(maxLength, MAX_MESSAGE_BYTES) : MAX_MESSAGE_BYTES;
  if (bytes.length <= cut) return trimmed;
  while (cut > 0 && ((bytes[cut] ?? 0) & 0xc0) === 0x80) cut--;
  return decoder.decode(bytes.subarray(0, cut));
}

export const TEMPLATE_VARIABLES = [
  "title",
  "summary",
  "severity",
  "status",
  "activity_state",
  "source_type",
  "correlation_key",
  "incident_id",
] as const;

/** Fills in a template without cleaning or shortening it. */
export function fillTemplate(template: string, inc: Incident): string {
  const values: Record<string, string> = {
    incident_id: inc.id,
    title: inc.title,
    summary: inc.summary,
    severity: snake(inc.severity),
    source_type: inc.source_type,
    status: snake(inc.status),
    activity_state: snake(inc.activity_state),
    correlation_key: inc.correlation_key,
  };
  let rendered = template;
  for (const [key, value] of Object.entries(values)) rendered = rendered.replaceAll(`{{${key}}}`, () => value);
  for (const [key, value] of Object.entries(inc.attributes)) {
    rendered = rendered.replaceAll(`{{attr.${key}}}`, () => value);
  }
  return rendered;
}

export const renderTemplate = (template: string, inc: Incident, maxLength: number) =>
  sanitizePlainText(fillTemplate(template, inc), maxLength);

/** Fills only `{{attr.<key>}}` placeholders, leaving incident variables literal (source adapter behavior). */
export function fillAttributeTemplate(template: string, attributes: Record<string, string>): string {
  let rendered = template;
  for (const [key, value] of Object.entries(attributes)) {
    rendered = rendered.replaceAll(`{{attr.${key}}}`, () => value);
  }
  return rendered;
}

export const renderAttributeTemplate = (template: string, attributes: Record<string, string>, maxLength: number) =>
  sanitizePlainText(fillAttributeTemplate(template, attributes), maxLength);

/** Placeholders the server would leave in the message as literal text. */
export const unresolvedPlaceholders = (rendered: string) => [...new Set(rendered.match(/\{\{[^{}]*\}\}/g) ?? [])];

const GSM_BASIC =
  "@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà";
const GSM_EXTENDED = "^{}\\[~]|€";

export function smsSegments(text: string): { units: number; segments: number; unicode: boolean } {
  let units = 0;
  let unicode = false;
  for (const ch of text) {
    if (GSM_BASIC.includes(ch)) units += 1;
    else if (GSM_EXTENDED.includes(ch)) units += 2;
    else {
      unicode = true;
      break;
    }
  }
  if (unicode) units = text.length;
  const [single, multi] = unicode ? [70, 67] : [160, 153];
  return { units, unicode, segments: units === 0 ? 0 : units <= single ? 1 : Math.ceil(units / multi) };
}

// --- Routing ---------------------------------------------------------------------------------

export function windowContains(window: { start_minute: number; end_minute: number }, minute: number): boolean {
  const { start_minute: s, end_minute: e } = window;
  if (s === e) return true;
  return s < e ? minute >= s && minute < e : minute >= s || minute < e;
}

export interface RoutingInput {
  source_type: string;
  severity: Severity;
  attributes: Record<string, string>;
  /** Minute of day in UTC, which is the clock the server routes on. */
  minute: number;
}

/** Returns why a rule does not match, or `null` when it does. */
export function ruleMismatch(rule: RoutingRule, input: RoutingInput, locale: Locale = getCurrentLocale()): string | null {
  if (!rule.enabled) return translate(locale, "domain.ruleOff");
  if (rule.source_type && rule.source_type !== input.source_type) {
    return translate(locale, "domain.sourceNot", { source: rule.source_type });
  }
  if (rule.min_severity && severityRank(input.severity) < severityRank(rule.min_severity)) {
    return translate(locale, "domain.severityBelow", { severity: translate(locale, `severity.${rule.min_severity}`) });
  }
  if (rule.time_window && !windowContains(rule.time_window, input.minute)) return translate(locale, "domain.outsideHours");
  for (const c of rule.conditions) {
    const actual = input.attributes[c.key];
    if (actual === undefined) return translate(locale, "domain.noAttribute", { key: c.key });
    const ok =
      c.op === "Equals"
        ? actual === c.value
        : c.op === "InList"
          ? c.values.includes(actual)
          : c.op === "Prefix"
            ? actual.startsWith(c.value)
            : actual.includes(c.value);
    if (!ok) return translate(locale, "domain.attributeMismatch", { key: c.key });
  }
  return null;
}

/** Lowest priority number wins; ties go to the lower id. */
export const byPriority = (a: RoutingRule, b: RoutingRule) =>
  a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const evaluateRouting = (rules: RoutingRule[], input: RoutingInput) =>
  [...rules].sort(byPriority).find((r) => ruleMismatch(r, input) === null);

export const minuteOfDayUtc = (ms: number) => Math.floor(ms / 60_000) % 1440;

// --- Escalation ------------------------------------------------------------------------------

export const scaledDelayMs = (delaySec: number, timeScale: number) =>
  Math.floor((delaySec * 1000) / Math.max(1, timeScale));

export function resolveStepTargets(step: EscalationStep, groups: ContactGroup[]): string[] {
  const ids = new Set(step.target_contact_ids);
  for (const gid of step.target_group_ids) {
    for (const id of groups.find((g) => g.id === gid)?.member_contact_ids ?? []) ids.add(id);
  }
  return [...ids];
}

/** Deliveries that would get a cancellation if the incident became a false alarm: one per recipient and channel. */
export function planCancels(attempts: DeliveryAttempt[]): DeliveryAttempt[] {
  const delivered = (a: DeliveryAttempt) => a.status === "Sent" || a.status === "Delivered" || a.status === "SkippedDryRun";
  const key = (a: DeliveryAttempt) => `${a.channel}|${a.contact_id}|${a.destination}`;
  const seen = new Set(attempts.filter((a) => a.is_cancel && delivered(a)).map(key));
  return attempts.filter((a) => {
    if (a.is_cancel || !delivered(a) || !a.cancel_template_id?.trim() || seen.has(key(a))) return false;
    seen.add(key(a));
    return true;
  });
}

export interface PathIssue {
  step: number | null;
  level: "error" | "warning";
  message: string;
}

/** Problems that would make a path page the wrong people, or nobody. */
export function checkPath(
  path: EscalationPath,
  ctx: { contacts: Contact[]; groups: ContactGroup[]; templates: MessageTemplate[]; devices?: Device[] },
  locale: Locale = getCurrentLocale(),
): PathIssue[] {
  const issues: PathIssue[] = [];
  if (path.steps.length === 0) {
    issues.push({ step: null, level: "error", message: translate(locale, "domain.pathNoSteps") });
  }
  path.steps.forEach((step, i) => {
    const add = (level: PathIssue["level"], message: string) => issues.push({ step: i, level, message });
    const previous = path.steps[i - 1];
    if (previous && step.delay_sec < previous.delay_sec) {
      add("error", translate(locale, "domain.stepBeforePrev"));
    }
    const targetIds = resolveStepTargets(step, ctx.groups);
    const targets = targetIds.flatMap((id) => ctx.contacts.find((c) => c.id === id) ?? []);
    if (targetIds.length === 0) add("error", translate(locale, "domain.stepNobodySelected"));
    else if (targets.length < targetIds.length) add("warning", translate(locale, "domain.stepMissingContact"));

    const template = ctx.templates.find((t) => t.id === step.template_id);
    if (!step.template_id) add("error", translate(locale, "domain.stepChooseTemplate"));
    else if (!template) add("warning", translate(locale, "domain.stepMissingTemplate"));
    else if ((template.channel === "HardwareSms") !== (step.channel === "HardwareSms")) {
      add("warning", translate(locale, "domain.stepWrongChannel"));
    }

    for (const c of targets) {
      if (step.channel === "HardwareSms") {
        if (!c.sms_enabled) add("warning", translate(locale, "domain.contactSmsOff", { name: c.name }));
        else if (!c.phone.trim()) add("warning", translate(locale, "domain.contactNoPhone", { name: c.name }));
      } else if (!c.push_enabled) add("warning", translate(locale, "domain.contactPushOff", { name: c.name }));
      else if (ctx.devices && !ctx.devices.some((d) => d.contact_id === c.id)) {
        add("warning", translate(locale, "domain.contactNoIphone", { name: c.name }));
      }
    }
    if (step.repeat_every_sec && i < path.steps.length - 1) {
      add("warning", translate(locale, "domain.onlyLastStepRepeats"));
    }
  });
  return issues;
}

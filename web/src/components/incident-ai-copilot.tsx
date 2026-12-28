import { cn } from "cn";
import {
  AlertTriangleIcon,
  BotIcon,
  CheckIcon,
  ChevronRightIcon,
  Loader2Icon,
  MessageCircleQuestionIcon,
  RotateCcwIcon,
  SendIcon,
  ShieldAlertIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { AiMarkdown } from "@/components/incident-ai-brief";
import { CopyButton } from "@/components/kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { fullTime, time } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import {
  aiDeltaMatchesSession,
  subscribeAiMessageDelta,
  useAbortIncidentAiSession,
  useIncidentAiSession,
  useResetIncidentAiSession,
  useRespondIncidentAiApproval,
  useSendIncidentAiPrompt,
  type AiMessageDeltaEvent,
  type IncidentAiApprovalRespondInput,
} from "@/lib/queries";
import { useCan } from "@/lib/session";
import type { AiPendingApproval, AiSessionStatus, Incident, OpenCodeMessage } from "@/lib/types";

const EMPTY_MESSAGES: OpenCodeMessage[] = [];

type ApprovalDecision = "approve" | "approve_always" | "reject" | "answer";

interface ApprovalRespondPayload {
  decision: ApprovalDecision;
  reply?: string;
  answers_json?: string;
}

type QuestionFieldType = "string" | "number" | "integer" | "boolean" | "multiselect" | "external";

interface QuestionFieldOption {
  value: string;
  label: string;
}

interface ParsedQuestionField {
  key: string;
  title: string;
  description?: string;
  required: boolean;
  type: QuestionFieldType;
  options: QuestionFieldOption[];
  defaultValue: unknown;
}

type FormAnswerValue = string | boolean | string[];
type FormAnswerMap = Record<string, FormAnswerValue>;

interface ParsedApprovalDetail {
  /** True only when actionable hydrated details exist (gates Approve / Approve Always). */
  hasDetails: boolean;
  /** True whenever detail_json contains any non-empty payload that should be inspectable. */
  hasNonEmptyPayload: boolean;
  action?: string;
  resources: string[];
  message?: string;
  reason?: string;
  command?: string;
  formattedJson: string;
}

const QUESTION_FIELD_TYPES = new Set<QuestionFieldType>([
  "string",
  "number",
  "integer",
  "boolean",
  "multiselect",
  "external",
]);

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function parseFieldOptions(raw: unknown): QuestionFieldOption[] {
  if (!Array.isArray(raw)) return [];
  const options: QuestionFieldOption[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      if (item.trim()) options.push({ value: item, label: item });
    } else if (item && typeof item === "object") {
      const candidate = item as { value?: unknown; label?: unknown };
      if (typeof candidate.value === "string" && candidate.value.trim()) {
        options.push({
          value: candidate.value,
          label: nonEmptyString(candidate.label) ?? candidate.value,
        });
      }
    }
  }
  return options;
}

function parseQuestionFields(detailJson: string): ParsedQuestionField[] | null {
  const trimmed = detailJson?.trim() ?? "";
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const rawFields = (parsed as { fields?: unknown }).fields;
  if (!Array.isArray(rawFields)) return null;

  const fields: ParsedQuestionField[] = [];
  for (const item of rawFields) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const raw = item as Record<string, unknown>;
    if (raw.hidden === true) continue;
    const key = nonEmptyString(raw.key) ?? nonEmptyString(raw.id);
    if (!key) continue;
    const typeCandidate = nonEmptyString(raw.type) as QuestionFieldType | undefined;
    const type: QuestionFieldType = typeCandidate && QUESTION_FIELD_TYPES.has(typeCandidate) ? typeCandidate : "string";
    fields.push({
      key,
      title: nonEmptyString(raw.title) ?? nonEmptyString(raw.label) ?? key,
      description: nonEmptyString(raw.description),
      required: raw.required === true,
      type,
      options: parseFieldOptions(raw.options),
      defaultValue: raw.default,
    });
  }
  return fields;
}

function initialValueForField(field: ParsedQuestionField): FormAnswerValue {
  if (field.type === "boolean") {
    return typeof field.defaultValue === "boolean" ? field.defaultValue : false;
  }
  if (field.type === "multiselect") {
    if (Array.isArray(field.defaultValue)) {
      return field.defaultValue.filter((item): item is string => typeof item === "string");
    }
    return field.options.length === 0 && typeof field.defaultValue === "string" ? field.defaultValue : [];
  }
  if (field.type === "number" || field.type === "integer") {
    if (typeof field.defaultValue === "number" && Number.isFinite(field.defaultValue)) {
      return String(field.defaultValue);
    }
    return typeof field.defaultValue === "string" ? field.defaultValue : "";
  }
  if (typeof field.defaultValue === "string") return field.defaultValue;
  if (typeof field.defaultValue === "number" || typeof field.defaultValue === "boolean") {
    return String(field.defaultValue);
  }
  return "";
}

function buildInitialFormValues(fields: ParsedQuestionField[]): FormAnswerMap {
  const values: FormAnswerMap = {};
  for (const field of fields) {
    values[field.key] = initialValueForField(field);
  }
  return values;
}

function buildQuestionAnswer(
  fields: ParsedQuestionField[],
  values: FormAnswerMap,
): { valid: boolean; answer: Record<string, unknown>; fieldErrors: Record<string, string> } {
  const answer: Record<string, unknown> = {};
  const fieldErrors: Record<string, string> = {};

  for (const field of fields) {
    const raw = values[field.key];
    if (field.type === "boolean") {
      answer[field.key] = raw === true;
      continue;
    }
    if (field.type === "multiselect") {
      const list = Array.isArray(raw)
        ? raw.map((item) => item.trim()).filter(Boolean)
        : typeof raw === "string"
          ? raw
              .split(",")
              .map((item) => item.trim())
              .filter(Boolean)
          : [];
      if (list.length === 0) {
        if (field.required) fieldErrors[field.key] = "Select at least one option";
      } else {
        answer[field.key] = list;
      }
      continue;
    }
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      if (field.required) fieldErrors[field.key] = "Required";
      continue;
    }
    if (field.type === "number") {
      const num = Number(text);
      if (!Number.isFinite(num)) {
        fieldErrors[field.key] = "Enter a valid number";
      } else {
        answer[field.key] = num;
      }
      continue;
    }
    if (field.type === "integer") {
      const num = Number(text);
      if (!Number.isFinite(num) || !Number.isInteger(num)) {
        fieldErrors[field.key] = "Enter a whole number";
      } else {
        answer[field.key] = num;
      }
      continue;
    }
    answer[field.key] = text;
  }

  return {
    valid: Object.keys(fieldErrors).length === 0,
    answer,
    fieldErrors,
  };
}

function formatAnswerSummary(fields: ParsedQuestionField[], answer: Record<string, unknown>): string {
  const entries = Object.entries(answer);
  if (entries.length === 0) return "";
  if (fields.length === 1 && entries.length === 1) {
    const [, value] = entries[0]!;
    if (typeof value === "string") return value;
    if (Array.isArray(value)) return value.join(", ");
    return String(value);
  }
  return entries
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join(",") : String(value)}`)
    .join(", ");
}

/** True when a JSON value is a non-empty payload worth surfacing in Raw request disclosure. */
function hasInspectablePayload(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((item) => hasInspectablePayload(item));
  if (typeof value === "object") {
    return Object.values(value as Record<string, unknown>).some((entry) => hasInspectablePayload(entry));
  }
  return true;
}

/** True when a `resources` entry is an actionable string or non-empty structured resource object. */
function hasActionableResourceEntry(value: unknown): boolean {
  if (nonEmptyString(value)) return true;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.values(value as Record<string, unknown>).some((entry) => hasActionableResourceEntry(entry));
  }
  return false;
}

function parseApprovalDetail(detailJson: string): ParsedApprovalDetail {
  const trimmed = detailJson?.trim() ?? "";
  if (!trimmed) {
    return { hasDetails: false, hasNonEmptyPayload: false, resources: [], formattedJson: "" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { hasDetails: false, hasNonEmptyPayload: true, resources: [], formattedJson: trimmed };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const inspectable = hasInspectablePayload(parsed);
    return {
      hasDetails: false,
      hasNonEmptyPayload: inspectable,
      resources: [],
      formattedJson: inspectable ? JSON.stringify(parsed, null, 2) : "",
    };
  }
  const obj = parsed as Record<string, unknown>;
  const action = nonEmptyString(obj.action) ?? nonEmptyString(obj.permission) ?? nonEmptyString(obj.tool);
  const resources = Array.isArray(obj.resources)
    ? obj.resources.map((item) => nonEmptyString(item)).filter((item): item is string => Boolean(item))
    : [];
  const message = nonEmptyString(obj.message) ?? nonEmptyString(obj.description) ?? nonEmptyString(obj.question);
  const reason = nonEmptyString(obj.reason);
  const command = nonEmptyString(obj.command);
  const hasActionableResources = Array.isArray(obj.resources)
    ? obj.resources.some((item) => hasActionableResourceEntry(item))
    : hasActionableResourceEntry(obj.resources);
  const hasDetails =
    Boolean(action) ||
    hasActionableResources ||
    Boolean(message) ||
    Boolean(reason) ||
    Boolean(command) ||
    (Array.isArray(obj.fields) && obj.fields.length > 0) ||
    Boolean(nonEmptyString(obj.title)) ||
    Boolean(nonEmptyString(obj.tool)) ||
    Boolean(nonEmptyString(obj.permission));
  const hasNonEmptyPayload = Object.keys(obj).length > 0 && hasInspectablePayload(obj);
  return {
    hasDetails,
    hasNonEmptyPayload,
    action,
    resources,
    message,
    reason,
    command,
    formattedJson: hasNonEmptyPayload ? JSON.stringify(obj, null, 2) : "",
  };
}

/**
 * True when the request holds any non-empty key or value that is not literally rendered by the
 * structured summary fields. The raw request then starts open so nobody approves unseen details.
 */
function hasUnshownApprovalFields(
  detailJson: string,
  rendered: {
    action?: string;
    command?: string;
    resources: string[];
    message?: string;
    reason?: string;
    title?: string;
  },
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(detailJson);
  } catch {
    return true;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return true;
  const shownTitle = rendered.title?.trim();
  const shownReason = rendered.reason && rendered.reason !== rendered.message ? rendered.reason : rendered.message;
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    if (key === "resources" && Array.isArray(value) && value.length === 0) continue;

    if (key === "action" || key === "permission" || key === "tool") {
      if (typeof value !== "string" || value.trim() !== rendered.action) return true;
      continue;
    }
    if (key === "command") {
      if (typeof value !== "string" || value.trim() !== rendered.command) return true;
      continue;
    }
    if (key === "resources") {
      if (!Array.isArray(value)) return true;
      for (const item of value) {
        if (typeof item !== "string") return true;
        const trimmed = item.trim();
        if (trimmed && !rendered.resources.includes(trimmed)) return true;
      }
      continue;
    }
    if (key === "message" || key === "description" || key === "question") {
      if (typeof value !== "string" || value.trim() !== rendered.message) return true;
      continue;
    }
    if (key === "reason") {
      if (typeof value !== "string" || value.trim() !== shownReason) return true;
      continue;
    }
    if (key === "title") {
      if (typeof value !== "string" || value.trim() !== shownTitle) return true;
      continue;
    }
    // Any other key (including `fields` on a Permission request, `cwd`, `env`, `args`, etc.) is unrendered.
    return true;
  }
  return false;
}

function mergeStreamedMessages(server: OpenCodeMessage[], streamed: OpenCodeMessage[]): OpenCodeMessage[] {
  if (streamed.length === 0) return server;
  const merged = [...server];
  for (const item of streamed) {
    const index = merged.findIndex((message) => message.id === item.id);
    if (index >= 0) {
      const existing = merged[index]!;
      if (item.text.length > existing.text.length) {
        merged[index] = { ...existing, role: existing.role || item.role, text: item.text };
      }
    } else {
      merged.push(item);
    }
  }
  return merged;
}

function SessionStatusPill({ status }: { status: AiSessionStatus }) {
  const label: Record<AiSessionStatus, string> = {
    Idle: "Idle",
    Running: "Running",
    WaitingApproval: "Waiting approval",
    Error: "Error",
    Closed: "Closed",
  };
  if (status === "Running") {
    return (
      <Badge variant="outline" data-ai-session-status={status} className="gap-1.5 border-primary/25 text-primary">
        <Loader2Icon className="size-3 animate-spin" aria-hidden="true" />
        {label[status]}
      </Badge>
    );
  }
  if (status === "WaitingApproval") {
    return (
      <Badge variant="warning" data-ai-session-status={status} className="gap-1.5">
        <span>{label[status]}</span>
      </Badge>
    );
  }
  if (status === "Error") {
    return (
      <Badge
        variant="outline"
        data-ai-session-status={status}
        className="gap-1.5 border-destructive/30 text-destructive"
      >
        <AlertTriangleIcon className="size-3" aria-hidden="true" />
        {label[status]}
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      data-ai-session-status={status}
      className="gap-1.5 text-muted-foreground"
    >
      {label[status]}
    </Badge>
  );
}

function MessageTime({ at }: { at: number }) {
  const { locale } = useI18n();
  if (!at) return null;
  return (
    <time dateTime={new Date(at).toISOString()} title={fullTime(at, locale)}>
      {time(at, locale)}
    </time>
  );
}

/** `continued` drops the name and avatar when the same side is still talking. */
function MessageBlock({ message, continued }: { message: OpenCodeMessage; continued: boolean }) {
  const role = (message.role || "assistant").toLowerCase();
  if (role === "user") {
    return (
      <div
        data-ai-message={message.id}
        data-role="user"
        className={cn("flex flex-col items-end gap-1.5", continued ? "mt-2" : "mt-6 first:mt-0")}
      >
        {!continued && (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">Responder</span>
            <MessageTime at={message.created_at_ms} />
          </p>
        )}
        <div className="max-w-[85%] rounded-lg border border-primary/20 bg-primary/8 px-3.5 py-2.5 text-sm/6 break-words whitespace-pre-wrap text-foreground dark:bg-primary/14">
          {message.text}
        </div>
      </div>
    );
  }
  if (role === "assistant") {
    return (
      <div
        data-ai-message={message.id}
        data-role="assistant"
        className={cn("grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3", continued ? "mt-3" : "mt-6 first:mt-0")}
      >
        {!continued && (
          <span
            className="grid size-7 place-items-center rounded-md bg-muted text-muted-foreground"
            aria-hidden="true"
          >
            <BotIcon className="size-4" />
          </span>
        )}
        <div className="col-start-2 flex min-w-0 flex-col gap-1.5">
          {!continued && (
            <p className="flex h-7 items-center gap-2 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">OpenCode</span>
              <MessageTime at={message.created_at_ms} />
            </p>
          )}
          {message.text ? (
            <AiMarkdown content={message.text} className="max-w-[75ch]" />
          ) : (
            <span className="text-sm/6 text-muted-foreground">…</span>
          )}
        </div>
      </div>
    );
  }
  return (
    <div
      data-ai-message={message.id}
      data-role={role}
      className="mt-4 rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground first:mt-0"
    >
      <span className="font-mono">{role}</span>
      {message.text && <p className="mt-1 text-sm/6 break-words whitespace-pre-wrap text-foreground/80">{message.text}</p>}
    </div>
  );
}

/** What OpenCode wants to run: the tool, then the exact command or resources, then the raw request. */
function PermissionRequest({
  detail,
  detailJson,
  title,
  showRawJson,
}: {
  detail: ParsedApprovalDetail;
  detailJson: string;
  title: string;
  showRawJson: boolean;
}) {
  const { action, command, resources, message, reason, formattedJson } = detail;
  const shell = /^(bash|sh|shell|zsh)$/i.test(action ?? "");
  const lines = [...(command ? [command] : []), ...resources];
  const unshown =
    showRawJson &&
    hasUnshownApprovalFields(detailJson, {
      action,
      command,
      resources,
      message,
      reason,
      title,
    });
  const codeLine = (line: string, key: string) => (
    <code key={key} className="flex gap-2 font-mono text-xs/5 text-foreground">
      {shell && (
        <span aria-hidden="true" className="text-muted-foreground select-none">
          $
        </span>
      )}
      {/* Wraps like a terminal: breaking only at hyphens would split flags such as `--since`. */}
      <span className="min-w-0 break-all whitespace-pre-wrap">{line}</span>
    </code>
  );

  if (!action && lines.length === 0 && !showRawJson) return null;
  return (
    <div data-approval-detail={showRawJson ? "" : undefined} className="overflow-hidden rounded-md border bg-background">
      {(action || lines.length > 0) && (
        <div className="flex min-h-9 flex-wrap items-center justify-between gap-2 border-b bg-muted/40 py-1.5 pr-2 pl-3 last:border-b-0">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>Permission</span>
            {action && (
              <Badge
                variant="outline"
                data-approval-action
                className="h-auto max-w-full shrink bg-card text-left font-mono text-[11px] break-all [overflow-wrap:anywhere] whitespace-normal"
              >
                {action}
              </Badge>
            )}
          </div>
          {lines.length > 0 && <CopyButton text={lines.join("\n")} label="Copy request" />}
        </div>
      )}
      {lines.length > 0 && (
        <div className="flex max-h-60 flex-col gap-1.5 overflow-auto px-3 py-2.5">
          {command && codeLine(command, "command")}
          {resources.length > 0 && (
            <div data-approval-resources className="flex flex-col gap-1.5">
              {resources.map((resource, index) => codeLine(resource, `${resource}:${index}`))}
            </div>
          )}
        </div>
      )}
      {showRawJson && (
        <details key={detailJson} open={unshown} className="group not-first:border-t">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm px-3 py-2 text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <ChevronRightIcon className="size-3.5 transition-transform group-open:rotate-90" aria-hidden="true" />
            Raw request
          </summary>
          <pre className="max-h-48 overflow-auto px-3 pb-3 font-mono text-[11px]/5 break-words [overflow-wrap:anywhere] whitespace-pre-wrap text-muted-foreground">
            {formattedJson}
          </pre>
        </details>
      )}
    </div>
  );
}

function ApprovalCard({
  approval,
  readOnly,
  canWrite,
  pending,
  answer,
  onAnswerChange,
  onRespond,
}: {
  approval: AiPendingApproval;
  readOnly: boolean;
  canWrite: boolean;
  pending: boolean;
  answer: string;
  onAnswerChange: (value: string) => void;
  onRespond: (payload: ApprovalRespondPayload) => void;
}) {
  const { t } = useI18n();
  const fieldIdPrefix = useId();
  const noPermission = t("kit.noPermission", { scope: "incidents:write" });
  const isPermission = approval.kind === "Permission";
  const parsedDetail = useMemo(() => parseApprovalDetail(approval.detail_json), [approval.detail_json]);
  const questionFields = useMemo(
    () => (isPermission ? null : parseQuestionFields(approval.detail_json)),
    [isPermission, approval.detail_json],
  );
  const hasStructuredFields = questionFields !== null && questionFields.length > 0;

  const [formValues, setFormValues] = useState<FormAnswerMap>(() =>
    hasStructuredFields ? buildInitialFormValues(questionFields) : {},
  );

  // Sync defaults when approval details transition from redacted `{}` to full fields.
  useEffect(() => {
    if (!hasStructuredFields) return;
    setFormValues((previous) => {
      let changed = false;
      const next = { ...previous };
      for (const field of questionFields) {
        if (!(field.key in next)) {
          next[field.key] = initialValueForField(field);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [hasStructuredFields, questionFields]);

  const formValidation = useMemo(
    () => (hasStructuredFields ? buildQuestionAnswer(questionFields, formValues) : null),
    [hasStructuredFields, questionFields, formValues],
  );

  const detailsMissing = isPermission && !parsedDetail.hasDetails;
  const approveDisabled = !canWrite || readOnly || pending || detailsMissing;
  const approveTitle = !canWrite
    ? noPermission
    : readOnly
      ? "Approvals are disabled under the read-only policy"
      : detailsMissing
        ? "Loading approval details…"
        : undefined;

  const showRawJson =
    parsedDetail.hasNonEmptyPayload &&
    Boolean(parsedDetail.formattedJson) &&
    (isPermission ||
      (!hasStructuredFields &&
        hasUnshownApprovalFields(approval.detail_json, {
          action: parsedDetail.action,
          command: parsedDetail.command,
          resources: parsedDetail.resources,
          message: parsedDetail.message,
          reason: parsedDetail.reason,
          title: approval.title,
        })));

  const setFieldValue = (key: string, value: FormAnswerValue) => {
    setFormValues((previous) => ({ ...previous, [key]: value }));
  };

  const toggleMultiselectOption = (key: string, optionValue: string) => {
    setFormValues((previous) => {
      const current = Array.isArray(previous[key]) ? previous[key] : [];
      const next = current.includes(optionValue)
        ? current.filter((item) => item !== optionValue)
        : [...current, optionValue];
      return { ...previous, [key]: next };
    });
  };

  return (
    <div
      data-ai-approval={approval.id}
      data-approval-kind={approval.kind}
      className="flex flex-col gap-3.5 rounded-lg border border-warning/35 bg-card p-4 shadow-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className="grid size-9 shrink-0 place-items-center rounded-md bg-warning/14 text-warning"
            aria-hidden="true"
          >
            {isPermission ? <ShieldAlertIcon className="size-4" /> : <MessageCircleQuestionIcon className="size-4" />}
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <p className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>{isPermission ? "Permission Request" : "Question"}</span>
              <MessageTime at={approval.created_at_ms} />
            </p>
            <p className="font-semibold break-words [overflow-wrap:anywhere] text-foreground">
              {approval.title || (isPermission ? "Approval needed" : "Copilot question")}
            </p>
          </div>
        </div>
        {isPermission && readOnly && (
          <Badge variant="outline" className="text-muted-foreground">
            Read-only policy
          </Badge>
        )}
      </div>

      {parsedDetail.message && (
        <p data-approval-message className="max-w-[75ch] text-sm/6 break-words [overflow-wrap:anywhere] text-foreground/90">
          {parsedDetail.message}
        </p>
      )}
      {parsedDetail.reason && parsedDetail.reason !== parsedDetail.message && (
        <p data-approval-reason className="max-w-[75ch] text-sm/6 break-words [overflow-wrap:anywhere] text-foreground/90">
          {parsedDetail.reason}
        </p>
      )}

      {isPermission ? (
        <PermissionRequest
          detail={parsedDetail}
          detailJson={approval.detail_json}
          title={approval.title}
          showRawJson={showRawJson}
        />
      ) : (
        showRawJson && (
          <pre
            data-approval-detail
            className="max-h-40 overflow-auto rounded-md border bg-background px-3 py-2 font-mono text-[11px]/5 break-words whitespace-pre-wrap text-muted-foreground"
          >
            {parsedDetail.formattedJson}
          </pre>
        )
      )}

      {isPermission ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              disabled={approveDisabled}
              title={approveTitle}
              onClick={() => onRespond({ decision: "approve" })}
            >
              <CheckIcon data-icon="inline-start" aria-hidden="true" />
              Approve
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={approveDisabled}
              title={approveTitle}
              onClick={() => onRespond({ decision: "approve_always" })}
            >
              Approve Always
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canWrite || pending}
              title={canWrite ? undefined : noPermission}
              onClick={() => onRespond({ decision: "reject" })}
            >
              <XIcon data-icon="inline-start" aria-hidden="true" />
              Reject
            </Button>
          </div>
          {readOnly ? (
            <p className="text-xs text-muted-foreground">
              Approvals are disabled under the read-only policy. Reject to dismiss the request.
            </p>
          ) : (
            detailsMissing && (
              <p data-approval-loading className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2Icon className="size-3 animate-spin" aria-hidden="true" />
                Loading approval details…
              </p>
            )
          )}
        </div>
      ) : hasStructuredFields && formValidation ? (
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!canWrite || pending || !formValidation.valid) return;
            const summary = formatAnswerSummary(questionFields, formValidation.answer);
            onRespond({
              decision: "answer",
              ...(summary ? { reply: summary } : {}),
              answers_json: JSON.stringify({ answer: formValidation.answer }),
            });
          }}
        >
          <div className="flex flex-col gap-2.5">
            {questionFields.map((field) => {
              const inputId = `${fieldIdPrefix}-${field.key}`;
              const value = formValues[field.key];
              const fieldError = formValidation.fieldErrors[field.key];
              const rawText = typeof value === "string" ? value.trim() : "";
              const showFieldError =
                Boolean(fieldError) &&
                (field.type === "number" || field.type === "integer") &&
                rawText.length > 0;

              if (field.type === "boolean") {
                return (
                  <div key={field.key} className="flex flex-col gap-1">
                    <label
                      htmlFor={inputId}
                      className="flex w-fit cursor-pointer items-center gap-2 text-xs font-medium text-foreground"
                    >
                      <input
                        id={inputId}
                        type="checkbox"
                        checked={value === true}
                        disabled={!canWrite || pending}
                        onChange={(event) => setFieldValue(field.key, event.target.checked)}
                        className="size-4 rounded border border-input accent-primary disabled:cursor-not-allowed disabled:opacity-50"
                      />
                      <span>{field.title}</span>
                    </label>
                    {field.description && (
                      <p className="pl-6 text-[11px] text-muted-foreground">{field.description}</p>
                    )}
                  </div>
                );
              }

              if (field.type === "multiselect" && field.options.length > 0) {
                const selected = Array.isArray(value) ? value : [];
                return (
                  <fieldset key={field.key} className="flex flex-col gap-1.5">
                    <legend className="text-xs font-medium text-foreground">
                      {field.title}
                      {field.required && (
                        <span aria-hidden="true" className="ml-0.5 text-destructive">
                          *
                        </span>
                      )}
                    </legend>
                    {field.description && (
                      <p className="text-[11px] text-muted-foreground">{field.description}</p>
                    )}
                    <div className="flex flex-wrap gap-1.5">
                      {field.options.map((option) => {
                        const checked = selected.includes(option.value);
                        const optionId = `${inputId}-${option.value}`;
                        return (
                          <label
                            key={option.value}
                            htmlFor={optionId}
                            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors ${
                              checked
                                ? "border-primary/40 bg-primary/10 font-medium text-foreground"
                                : "border-border bg-background text-muted-foreground hover:text-foreground"
                            } ${!canWrite || pending ? "cursor-not-allowed opacity-50" : ""}`}
                          >
                            <input
                              id={optionId}
                              type="checkbox"
                              checked={checked}
                              disabled={!canWrite || pending}
                              onChange={() => toggleMultiselectOption(field.key, option.value)}
                              className="size-3.5 rounded border border-input accent-primary"
                            />
                            <span>{option.label}</span>
                          </label>
                        );
                      })}
                    </div>
                  </fieldset>
                );
              }

              if ((field.type === "string" || field.type === "external") && field.options.length > 0) {
                const selectedValue = typeof value === "string" ? value : "";
                return (
                  <div key={field.key} className="flex flex-col gap-1.5">
                    <p className="text-xs font-medium text-foreground">
                      {field.title}
                      {field.required && (
                        <span aria-hidden="true" className="ml-0.5 text-destructive">
                          *
                        </span>
                      )}
                    </p>
                    {field.description && (
                      <p className="text-[11px] text-muted-foreground">{field.description}</p>
                    )}
                    <div role="group" aria-label={field.title} className="flex flex-wrap gap-1.5">
                      {field.options.map((option) => {
                        const selected = selectedValue === option.value;
                        return (
                          <Button
                            key={option.value}
                            type="button"
                            size="sm"
                            variant={selected ? "default" : "outline"}
                            aria-pressed={selected}
                            disabled={!canWrite || pending}
                            onClick={() => setFieldValue(field.key, selected && !field.required ? "" : option.value)}
                            className="h-7 px-2.5 text-xs"
                          >
                            {option.label}
                          </Button>
                        );
                      })}
                    </div>
                  </div>
                );
              }

              return (
                <div key={field.key} className="flex flex-col gap-1">
                  <label htmlFor={inputId} className="text-xs font-medium text-foreground">
                    {field.title}
                    {field.required && (
                      <span aria-hidden="true" className="ml-0.5 text-destructive">
                        *
                      </span>
                    )}
                  </label>
                  {field.description && (
                    <p className="text-[11px] text-muted-foreground">{field.description}</p>
                  )}
                  <Input
                    id={inputId}
                    type={field.type === "number" || field.type === "integer" ? "number" : "text"}
                    step={field.type === "integer" ? "1" : field.type === "number" ? "any" : undefined}
                    required={field.required}
                    aria-invalid={showFieldError || undefined}
                    placeholder={
                      field.type === "multiselect"
                        ? "Comma-separated values…"
                        : field.description || undefined
                    }
                    value={typeof value === "string" ? value : Array.isArray(value) ? value.join(", ") : ""}
                    disabled={!canWrite || pending}
                    title={canWrite ? undefined : noPermission}
                    onChange={(event) => setFieldValue(field.key, event.target.value)}
                    className="h-8 text-xs"
                  />
                  {showFieldError && (
                    <p role="alert" className="text-[11px] text-destructive/90">
                      {fieldError}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={!canWrite || pending || !formValidation.valid}
              title={canWrite ? undefined : noPermission}
            >
              <SendIcon data-icon="inline-start" aria-hidden="true" />
              Submit Answer
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canWrite || pending}
              title={canWrite ? undefined : noPermission}
              onClick={() => onRespond({ decision: "reject" })}
            >
              Reject / Dismiss
            </Button>
          </div>
        </form>
      ) : (
        <form
          className="flex flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = answer.trim();
            if (!trimmed || !canWrite || pending) return;
            onRespond({
              decision: "answer",
              reply: trimmed,
              answers_json: JSON.stringify({ answer: { response: trimmed } }),
            });
          }}
        >
          <Input
            aria-label="Your answer"
            placeholder="Type your answer…"
            value={answer}
            disabled={!canWrite || pending}
            title={canWrite ? undefined : noPermission}
            onChange={(event) => onAnswerChange(event.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="submit"
              size="sm"
              disabled={!canWrite || pending || !answer.trim()}
              title={canWrite ? undefined : noPermission}
            >
              <SendIcon data-icon="inline-start" aria-hidden="true" />
              Submit Answer
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canWrite || pending}
              title={canWrite ? undefined : noPermission}
              onClick={() => onRespond({ decision: "reject" })}
            >
              Reject / Dismiss
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

export function IncidentAiCopilot({ incident }: { incident: Incident }) {
  const { t } = useI18n();
  const query = useIncidentAiSession(incident.id);
  const send = useSendIncidentAiPrompt(incident.id);
  const abort = useAbortIncidentAiSession(incident.id);
  const reset = useResetIncidentAiSession(incident.id);
  const respond = useRespondIncidentAiApproval(incident.id);
  const canWrite = useCan("incidents:write");
  const noPermission = t("kit.noPermission", { scope: "incidents:write" });

  const [prompt, setPrompt] = useState("");
  const [streamed, setStreamed] = useState<OpenCodeMessage[]>([]);
  const [answers, setAnswers] = useState<Record<string, string>>({});

  const data = query.data;
  const serverMessages = data?.messages ?? EMPTY_MESSAGES;
  const serverMessagesRef = useRef<OpenCodeMessage[] | undefined>(undefined);
  const activeSessionRef = useRef(data?.session);
  activeSessionRef.current = data?.session;

  // Subscribe to live token deltas from `/events` (ai.message.delta).
  useEffect(() => {
    return subscribeAiMessageDelta(incident.id, (event: AiMessageDeltaEvent) => {
      if (!aiDeltaMatchesSession(activeSessionRef.current, event)) return;
      const delta = typeof event.delta === "string" ? event.delta : "";
      const replacement = typeof event.text === "string" ? event.text : null;
      if (!delta && replacement === null) return;
      const id =
        typeof event.message_id === "string" && event.message_id ? event.message_id : "stream";
      const role = typeof event.role === "string" && event.role ? event.role : "assistant";
      const at = typeof event.created_at_ms === "number" ? event.created_at_ms : Date.now();
      setStreamed((previous) => {
        const index = previous.findIndex((message) => message.id === id);
        if (index >= 0) {
          const existing = previous[index]!;
          const next = [...previous];
          next[index] = {
            ...existing,
            role: event.role ? role : existing.role,
            text: delta ? existing.text + delta : replacement!,
          };
          return next;
        }
        return [...previous, { id, role, text: delta ? delta : replacement!, created_at_ms: at }];
      });
    });
  }, [incident.id]);

  // Drop local streaming shadows when the server transcript updates or the session resets/changes.
  const sessionKey = `${data?.session?.opencode_session_id ?? ""}:${data?.session?.session_generation ?? 0}:${data?.session?.status ?? ""}`;
  useEffect(() => {
    setStreamed([]);
  }, [sessionKey]);

  useEffect(() => {
    if (serverMessagesRef.current !== serverMessages) {
      serverMessagesRef.current = serverMessages;
      setStreamed([]);
    }
  }, [serverMessages]);

  const messages = useMemo(() => mergeStreamedMessages(serverMessages, streamed), [serverMessages, streamed]);

  if (!data) return null;
  if (query.error && query.isError && serverMessages.length === 0 && !data.session) return null;

  const allApprovals = Array.isArray(data.pending_approvals) ? data.pending_approvals : [];
  if (!data.enabled && !data.session && allApprovals.length === 0) return null;

  const pendingApprovals = allApprovals.filter((approval) => approval.status === "Pending");
  const status = data.session?.status ?? "Idle";
  const running = status === "Running";
  const readOnly = data.permission_policy !== "ApprovalRequired";

  const submitPrompt = () => {
    const trimmed = prompt.trim();
    if (!trimmed || !canWrite || send.isPending) return;
    setPrompt("");
    setStreamed([]);
    send.mutate({ prompt: trimmed });
  };

  const respondTo = (approval: AiPendingApproval, payload: ApprovalRespondPayload) => {
    if (payload.decision === "reject") {
      respond.mutate({ approval_id: approval.id, decision: "reject" });
      return;
    }
    const input: IncidentAiApprovalRespondInput = {
      approval_id: approval.id,
      decision: payload.decision,
      ...(payload.reply !== undefined ? { reply: payload.reply } : {}),
      ...(payload.answers_json !== undefined ? { answers_json: payload.answers_json } : {}),
    };
    respond.mutate(input);
  };

  const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submitPrompt();
    }
  };

  return (
    <section data-ai-copilot className="overflow-hidden rounded-lg border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b px-5 py-3.5">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-md bg-primary/12 text-ring" aria-hidden="true">
            <BotIcon className="size-4" />
          </span>
          <div className="flex min-w-0 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h2 className="mr-0.5 text-sm font-semibold">Copilot</h2>
              <SessionStatusPill status={status} />
              <Badge variant="outline" className="text-muted-foreground">
                {readOnly ? "Read-only" : "Approval required"}
              </Badge>
            </div>
            <p className="text-xs text-muted-foreground">
              {readOnly
                ? "Ask about this incident. OpenCode can look things up but not act."
                : "Ask about this incident. OpenCode asks before it acts."}
            </p>
          </div>
        </div>
        <div className="-ml-2.5 flex items-center gap-1.5 sm:ml-0">
          {running && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!canWrite || abort.isPending}
              title={canWrite ? undefined : noPermission}
              onClick={() => abort.mutate()}
            >
              <SquareIcon data-icon="inline-start" aria-hidden="true" />
              Stop
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!canWrite || reset.isPending}
            title={canWrite ? undefined : noPermission}
            onClick={() => {
              setStreamed([]);
              reset.mutate();
            }}
          >
            <RotateCcwIcon data-icon="inline-start" aria-hidden="true" />
            Reset
          </Button>
        </div>
      </div>

      {incident.is_test && (
        <div
          data-ai-drill-mode
          className="flex items-center gap-2 border-b bg-hatch px-5 py-2 text-xs font-medium text-drill"
        >
          <ShieldAlertIcon className="size-3.5 shrink-0" aria-hidden="true" />
          Drill mode — read-only guidance
        </div>
      )}

      {pendingApprovals.length > 0 && (
        <div data-ai-approvals className="flex flex-col gap-3 border-b bg-warning/6 p-5">
          <div className="flex items-center gap-2 text-sm font-semibold text-warning">
            <span className="size-1.5 rounded-full bg-current" aria-hidden="true" />
            <h3>Decision needed</h3>
            {pendingApprovals.length > 1 && (
              <span className="font-normal tabular-nums">{pendingApprovals.length}</span>
            )}
          </div>
          {pendingApprovals.map((approval) => (
            <ApprovalCard
              key={approval.id}
              approval={approval}
              readOnly={readOnly}
              canWrite={canWrite}
              pending={respond.isPending}
              answer={answers[approval.id] ?? ""}
              onAnswerChange={(value) => setAnswers((previous) => ({ ...previous, [approval.id]: value }))}
              onRespond={(payload) => respondTo(approval, payload)}
            />
          ))}
          {respond.error && (
            <p role="alert" className="text-xs text-destructive/90">
              {respond.error.message}
            </p>
          )}
        </div>
      )}

      <div data-ai-transcript className="flex min-h-24 flex-col p-5">
        {messages.length === 0 ? (
          <p className="py-3 text-sm text-muted-foreground">No messages yet. Ask Copilot about this incident.</p>
        ) : (
          messages.map((message, index) => (
            <MessageBlock
              key={`${message.id}:${index}`}
              message={message}
              continued={index > 0 && (messages[index - 1]?.role || "assistant") === (message.role || "assistant")}
            />
          ))
        )}
      </div>

      <form
        className="flex flex-col gap-2 border-t px-5 py-4"
        onSubmit={(event) => {
          event.preventDefault();
          submitPrompt();
        }}
      >
        <div className="flex items-end gap-2 rounded-lg border bg-background p-2 focus-within:border-ring">
          <Textarea
            aria-label="Ask Copilot"
            placeholder="Ask about this incident…"
            rows={2}
            value={prompt}
            disabled={!canWrite || send.isPending}
            title={canWrite ? undefined : noPermission}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={onComposerKeyDown}
            className="min-h-10 resize-none border-0 bg-transparent px-2 py-1.5 shadow-none focus-visible:ring-0 dark:bg-transparent"
          />
          <Button
            type="submit"
            size="sm"
            variant="secondary"
            disabled={!canWrite || send.isPending || !prompt.trim()}
            title={canWrite ? undefined : noPermission}
          >
            {send.isPending ? (
              <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
            ) : (
              <SendIcon data-icon="inline-start" aria-hidden="true" />
            )}
            Send
          </Button>
        </div>
        <p className="text-right text-xs text-muted-foreground">⌘/Ctrl + Enter to send</p>
        {send.error && (
          <p role="alert" className="text-xs text-destructive/90">
            {send.error.message}
          </p>
        )}
        {!pendingApprovals.length && abort.error && (
          <p role="alert" className="text-xs text-destructive/90">
            {abort.error.message}
          </p>
        )}
        {reset.error && (
          <p role="alert" className="text-xs text-destructive/90">
            {reset.error.message}
          </p>
        )}
      </form>
    </section>
  );
}

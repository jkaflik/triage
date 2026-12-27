import { cn } from "cn";
import { BellRingIcon, CctvIcon, PlusIcon, Trash2Icon, WebhookIcon, XIcon, type LucideIcon } from "lucide-react";
import { useState } from "react";
import { DurationInput, EditSheet, SwitchField, TagListField, TextField } from "@/components/forms";
import { TimeAgo } from "@/components/incident-badges";
import { CommandButton, ConfirmButton, CopyButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker, Section } from "@/components/kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { SEVERITIES } from "@/lib/domain";
import { sentence, slugify, sourceLabel } from "@/lib/format";
import { useI18n, type TranslationKey } from "@/lib/i18n";
import { useCommand, useSourceHealth, useSources } from "@/lib/queries";
import { useSession } from "@/lib/session";
import {
  emptyDraftFor,
  parseSourceConfig,
  serializeSourceConfig,
  sourceConfigIssues,
  sourceConfigSummary,
  sourceKindOf,
  type SourceConfigDraft,
  type SourceConfigIssueCode,
  type SourceConfigIssues,
  type SourceKind,
} from "@/lib/source-config";
import type { Severity, SourceConfig } from "@/lib/types";

const SOURCE_CHOICES: { kind: SourceKind; icon: LucideIcon; titleKey: TranslationKey; descriptionKey: TranslationKey }[] = [
  { kind: "alertmanager", icon: BellRingIcon, titleKey: "sources.choiceAlertmanager", descriptionKey: "sources.choiceAlertmanagerDesc" },
  { kind: "frigate", icon: CctvIcon, titleKey: "sources.choiceFrigate", descriptionKey: "sources.choiceFrigateDesc" },
  { kind: "custom", icon: WebhookIcon, titleKey: "sources.choiceCustom", descriptionKey: "sources.choiceCustomDesc" },
];

const saveSource = (c: { command: <T>(method: "PUT", path: string, body: unknown) => Promise<T> }, s: SourceConfig) =>
  c.command<SourceConfig>("PUT", `/api/sources/${encodeURIComponent(s.source_type)}/${encodeURIComponent(s.source_id)}/config`, {
    enabled: s.enabled,
    config_json: s.config_json,
  });

function issueText(t: ReturnType<typeof useI18n>["t"], code?: SourceConfigIssueCode): string | undefined {
  switch (code) {
    case "required":
      return t("sources.issueRequired");
    case "invalid_url":
      return t("sources.issueInvalidUrl");
    case "http_required":
      return t("sources.issueHttpRequired");
    case "credentials_not_allowed":
      return t("sources.issueCredentialsNotAllowed");
    case "out_of_range":
      return t("sources.issueOutOfRange");
    case "empty_key":
      return t("sources.issueEmptyKey");
    case "duplicate_key":
      return t("sources.issueDuplicateKey");
    default:
      return undefined;
  }
}

function WebhookBox({ title, url, copyLabel, yaml, yamlLabel, yamlCopyLabel }: {
  title: string;
  url: string;
  copyLabel: string;
  yaml?: string;
  yamlLabel?: string;
  yamlCopyLabel?: string;
}) {
  return (
    <div className="flex flex-col gap-3 rounded-lg border bg-muted/35 p-4">
      <div className="flex flex-col gap-1.5">
        <p className="text-sm font-medium">{title}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="secondary" className="font-mono">POST</Badge>
          <code className="min-w-0 flex-1 text-xs break-all">{url}</code>
          <CopyButton text={url} label={copyLabel} />
        </div>
      </div>
      {yaml && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs font-medium text-muted-foreground">{yamlLabel}</p>
            <CopyButton text={yaml} label={yamlCopyLabel ?? copyLabel} />
          </div>
          <pre className="overflow-x-auto rounded-md border bg-card p-3 font-mono text-xs/5">{yaml}</pre>
        </div>
      )}
    </div>
  );
}

/** Structured fields for each source schema. Exported so tests can assert there is no raw JSON editor. */
export function SourceConfigFields({
  draft,
  onChange,
  webhookBaseUrl,
  errors = {},
}: {
  draft: SourceConfigDraft;
  onChange: (draft: SourceConfigDraft) => void;
  webhookBaseUrl: string;
  errors?: SourceConfigIssues;
}) {
  const { t } = useI18n();
  const origin = webhookBaseUrl.replace(/\/+$/, "");
  const err = (code?: SourceConfigIssueCode) => issueText(t, code);

  if (draft.kind === "alertmanager") {
    const webhookUrl = `${origin}/webhooks/alertmanager`;
    const yaml = [
      "receivers:",
      "  - name: triage",
      "    webhook_configs:",
      `      - url: '${webhookUrl}'`,
      "        http_config:",
      "          authorization:",
      "            type: Bearer",
      "            credentials_file: /etc/alertmanager/secrets/triage-webhook/token",
    ].join("\n");
    return (
      <div className="flex flex-col gap-5">
        <TextField
          id="alertmanager-url"
          label={t("sources.alertmanagerUrl")}
          type="url"
          inputMode="url"
          placeholder="http://alertmanager.example.com:9093"
          value={draft.alertmanager_url}
          onChange={(alertmanager_url) => onChange({ ...draft, alertmanager_url })}
          error={err(errors.alertmanager_url)}
          description={t("sources.alertmanagerUrlDesc")}
        />
        <TextField
          id="alertmanager-troubleshoot"
          label={t("sources.troubleshootUrl")}
          type="url"
          inputMode="url"
          placeholder="https://runbooks.example.com"
          value={draft.troubleshoot_url}
          onChange={(troubleshoot_url) => onChange({ ...draft, troubleshoot_url })}
          error={err(errors.troubleshoot_url)}
          description={t("sources.troubleshootUrlDesc")}
        />
        <WebhookBox
          title={t("sources.webhookSetupTitle")}
          url={webhookUrl}
          copyLabel={t("sources.copyWebhookUrl")}
          yaml={yaml}
          yamlLabel={t("sources.alertmanagerYamlLabel")}
          yamlCopyLabel={t("sources.copyYaml")}
        />
      </div>
    );
  }

  if (draft.kind === "frigate") {
    const webhookUrl = `${origin}/webhooks/frigate`;
    const staleSeconds = Math.round(draft.alarm_cache_max_stale_ms / 1000);
    return (
      <div className="flex flex-col gap-5">
        <div className="grid gap-5 sm:grid-cols-2">
          <TextField
            id="frigate-base-url"
            label={t("sources.frigateUrl")}
            type="url"
            inputMode="url"
            placeholder="https://nvr.example.com"
            value={draft.base_url}
            onChange={(base_url) => onChange({ ...draft, base_url })}
            error={err(errors.base_url)}
          />
          <TextField
            id="frigate-go2rtc-url"
            label={t("sources.go2rtcUrl")}
            type="url"
            inputMode="url"
            placeholder="https://nvr.example.com:1984"
            value={draft.go2rtc_url}
            onChange={(go2rtc_url) => onChange({ ...draft, go2rtc_url })}
            error={err(errors.go2rtc_url)}
            description={t("sources.go2rtcUrlDesc")}
          />
        </div>
        <div className="grid gap-5 sm:grid-cols-2">
          <TextField
            id="frigate-correlation-scope"
            label={t("sources.correlationScope")}
            placeholder="camera"
            value={draft.correlation_scope}
            onChange={(correlation_scope) => onChange({ ...draft, correlation_scope })}
            error={err(errors.correlation_scope)}
            description={t("sources.correlationScopeDesc")}
          />
          <Field data-invalid={Boolean(errors.min_score)}>
            <FieldLabel htmlFor="frigate-min-score">{t("sources.minScore")}</FieldLabel>
            <Input
              id="frigate-min-score"
              type="number"
              inputMode="decimal"
              min={0}
              max={1}
              step={0.01}
              className="bg-card tabular-nums"
              aria-invalid={Boolean(errors.min_score)}
              value={Number.isFinite(draft.min_score) ? draft.min_score : ""}
              onChange={(e) => onChange({ ...draft, min_score: e.target.value === "" ? Number.NaN : Number(e.target.value) })}
            />
            {err(errors.min_score) ? <FieldError>{err(errors.min_score)}</FieldError> : <FieldDescription>{t("sources.minScoreDesc")}</FieldDescription>}
          </Field>
        </div>
        <TagListField
          id="frigate-tracked-labels"
          label={t("sources.trackedLabels")}
          description={t("sources.trackedLabelsDesc")}
          values={draft.tracked_labels}
          onChange={(tracked_labels) => onChange({ ...draft, tracked_labels })}
          placeholder="person"
        />
        <TagListField
          id="frigate-known-sub-labels"
          label={t("sources.knownSubLabels")}
          description={t("sources.knownSubLabelsDesc")}
          values={draft.known_sub_labels}
          onChange={(known_sub_labels) => onChange({ ...draft, known_sub_labels })}
          placeholder={t("sources.knownSubLabelsPlaceholder")}
        />
        <SwitchField
          id="frigate-require-armed"
          label={t("sources.requireAlarmArmed")}
          description={t("sources.requireAlarmArmedDesc")}
          checked={draft.require_alarm_armed}
          onChange={(require_alarm_armed) => onChange({ ...draft, require_alarm_armed })}
        />
        <Field data-invalid={Boolean(errors.alarm_cache_max_stale_ms)}>
          <FieldLabel htmlFor="frigate-alarm-cache-stale">{t("sources.alarmCacheStale")}</FieldLabel>
          <DurationInput
            id="frigate-alarm-cache-stale"
            seconds={Number.isFinite(staleSeconds) ? Math.max(0, staleSeconds) : 0}
            onChange={(seconds) => onChange({ ...draft, alarm_cache_max_stale_ms: Math.max(0, seconds) * 1000 })}
          />
          {err(errors.alarm_cache_max_stale_ms) ? (
            <FieldError>{err(errors.alarm_cache_max_stale_ms)}</FieldError>
          ) : (
            <FieldDescription>{t("sources.alarmCacheStaleDesc")}</FieldDescription>
          )}
        </Field>
        <WebhookBox title={t("sources.frigateWebhookTitle")} url={webhookUrl} copyLabel={t("sources.copyWebhookUrl")} />
      </div>
    );
  }

  const attributeError = err(errors.attributes);
  return (
    <div className="flex flex-col gap-5">
      <p className="rounded-lg border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
        {t("sources.customNote")}
      </p>
      <TextField
        id="custom-display-name"
        label={t("sources.displayName")}
        placeholder={t("sources.displayNamePlaceholder")}
        value={draft.display_name}
        onChange={(display_name) => onChange({ ...draft, display_name })}
        description={t("sources.displayNameDesc")}
      />
      <div className="grid gap-5 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="custom-default-severity">{t("sources.defaultSeverity")}</FieldLabel>
          <Picker<Severity>
            id="custom-default-severity"
            value={draft.default_severity}
            none={t("sources.defaultSeverityNone")}
            options={SEVERITIES.map((severity) => ({ value: severity, label: t(`severity.${severity}`) }))}
            onChange={(default_severity) => onChange({ ...draft, default_severity })}
          />
          <FieldDescription>{t("sources.defaultSeverityDesc")}</FieldDescription>
        </Field>
        <TextField
          id="custom-correlation-key"
          label={t("sources.correlationKeyField")}
          placeholder="device_id"
          value={draft.correlation_key_field}
          onChange={(correlation_key_field) => onChange({ ...draft, correlation_key_field })}
          description={t("sources.correlationKeyFieldDesc")}
        />
      </div>
      <Field data-invalid={Boolean(attributeError)}>
        <FieldLabel>{t("sources.attributesLabel")}</FieldLabel>
        <div className="flex flex-col gap-2">
          {draft.attributes.map((row, index) => (
            <div key={index} className="flex items-start gap-2">
              <Input
                aria-label={t("sources.attributeKeyAria", { index: index + 1 })}
                placeholder={t("sources.attributeKeyPlaceholder")}
                value={row.key}
                className="bg-card font-mono text-[0.8125rem]"
                onChange={(e) =>
                  onChange({ ...draft, attributes: draft.attributes.map((item, i) => (i === index ? { ...item, key: e.target.value } : item)) })
                }
              />
              <Input
                aria-label={t("sources.attributeValueAria", { index: index + 1 })}
                placeholder={t("sources.attributeValuePlaceholder")}
                value={row.value}
                className="bg-card"
                onChange={(e) =>
                  onChange({ ...draft, attributes: draft.attributes.map((item, i) => (i === index ? { ...item, value: e.target.value } : item)) })
                }
              />
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("sources.removeAttributeAria", { index: index + 1 })}
                title={t("sources.removeAttribute")}
                onClick={() => onChange({ ...draft, attributes: draft.attributes.filter((_, i) => i !== index) })}
              >
                <XIcon />
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-fit"
            onClick={() => onChange({ ...draft, attributes: [...draft.attributes, { key: "", value: "" }] })}
          >
            <PlusIcon data-icon="inline-start" />
            {t("sources.addAttribute")}
          </Button>
        </div>
        {attributeError ? <FieldError>{attributeError}</FieldError> : <FieldDescription>{t("sources.attributesDesc")}</FieldDescription>}
      </Field>
    </div>
  );
}

function SourceSheet({ initial, existing, onClose }: { initial: SourceConfig; existing: SourceConfig[]; onClose: () => void }) {
  const isNew = !initial.source_type;
  const { baseUrl } = useSession();
  const { locale, t } = useI18n();
  const [kind, setKind] = useState<SourceKind>(() => (isNew ? "alertmanager" : sourceKindOf(initial.source_type)));
  const [customType, setCustomType] = useState(() => (isNew ? "" : sourceKindOf(initial.source_type) === "custom" ? initial.source_type : ""));
  const [id, setId] = useState(isNew ? "default" : initial.source_id);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [draft, setDraft] = useState<SourceConfigDraft>(() =>
    parseSourceConfig(isNew ? "alertmanager" : initial.source_type, initial.config_json),
  );
  const [submitted, setSubmitted] = useState(false);

  const origin = baseUrl || (typeof window !== "undefined" ? window.location.origin : "");
  const source_type = isNew ? (kind === "custom" ? slugify(customType) : kind) : initial.source_type;
  // Built-in ingestion routes are single-instance and always use id "default".
  const source_id = isNew ? (kind === "custom" ? slugify(id) || "default" : "default") : initial.source_id;
  const duplicate = isNew && existing.some((s) => s.source_type === source_type && s.source_id === source_id);
  const typeMissing = isNew && kind === "custom" && !source_type;
  const typeError = typeMissing ? t("sources.typeRequired") : duplicate ? t("sources.existsError") : undefined;
  const issues = sourceConfigIssues(draft);

  const save = useCommand(saveSource, {
    success: () => t("sources.savedToast"),
    refresh: ["sources", "source-health"],
    onDone: onClose,
  });
  const remove = useCommand(
    (c) =>
      c.command<{ deleted: boolean }>(
        "DELETE",
        `/api/sources/${encodeURIComponent(initial.source_type)}/${encodeURIComponent(initial.source_id)}/config`,
      ),
    { success: () => t("sources.deletedToast"), refresh: ["sources", "source-health"], onDone: onClose },
  );

  const chooseKind = (next: SourceKind) => {
    if (!isNew || next === kind) return;
    setKind(next);
    setDraft(emptyDraftFor(next));
  };

  return (
    <EditSheet
      open
      onOpenChange={(o) => !o && onClose()}
      wide
      title={isNew ? t("sources.addSourceTitle") : `${sourceLabel(initial.source_type, locale)} (${initial.source_id})`}
      onSubmit={() => {
        setSubmitted(true);
        if (!typeError && Object.keys(issues).length === 0) {
          save.mutate({ source_type, source_id, enabled, config_json: serializeSourceConfig(draft), updated_at_ms: 0 });
        }
      }}
      footer={
        <>
          <CommandButton scope="config:write" type="submit" pending={save.isPending}>
            {t("sources.saveSource")}
          </CommandButton>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          {!isNew && (
            <ConfirmButton
              scope="config:write"
              type="button"
              variant="ghost"
              className="ml-auto text-destructive"
              icon={Trash2Icon}
              label={t("common.delete")}
              title={t("sources.deleteTitle", { source: `${sourceLabel(initial.source_type, locale)} (${initial.source_id})` })}
              description={<p>{t("sources.deleteDesc")}</p>}
              confirm={t("sources.deleteConfirm")}
              pending={remove.isPending}
              onConfirm={() => remove.mutate()}
            />
          )}
        </>
      }
    >
      <FieldGroup>
        {isNew ? (
          <>
            <Field>
              <FieldLabel>{t("sources.typeLabel")}</FieldLabel>
              <div role="radiogroup" aria-label={t("sources.typeLabel")} className="grid gap-2 sm:grid-cols-3">
                {SOURCE_CHOICES.map(({ kind: option, icon: Icon, titleKey, descriptionKey }) => (
                  <button
                    key={option}
                    type="button"
                    role="radio"
                    aria-checked={kind === option}
                    onClick={() => chooseKind(option)}
                    className={cn(
                      "flex flex-col items-start gap-1 rounded-lg border p-3 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
                      kind === option ? "border-primary/50 bg-accent/60 ring-1 ring-primary/25" : "hover:bg-muted/50",
                    )}
                  >
                    <Icon className={cn("size-4", kind === option ? "text-primary" : "text-muted-foreground")} aria-hidden="true" />
                    <span className="text-sm font-medium">{t(titleKey)}</span>
                    <span className="text-xs text-muted-foreground">{t(descriptionKey)}</span>
                  </button>
                ))}
              </div>
            </Field>
            {kind === "custom" ? (
              <>
                <TextField
                  id="source-custom-type"
                  label={t("sources.customTypeLabel")}
                  placeholder="homeassistant"
                  value={customType}
                  onChange={setCustomType}
                  error={submitted ? (typeMissing ? typeError : undefined) : undefined}
                  description={t("sources.customTypeDesc")}
                />
                <TextField
                  id="source-id"
                  label={t("sources.sourceIdLabel")}
                  placeholder="default"
                  value={id}
                  onChange={setId}
                  error={submitted && duplicate ? t("sources.existsError") : undefined}
                  description={t("sources.sourceIdDesc")}
                />
              </>
            ) : (
              <>
                <p className="rounded-lg border border-dashed bg-muted/30 px-3.5 py-2.5 text-sm text-muted-foreground">
                  {t("sources.builtinIdNote")}
                </p>
                {submitted && duplicate && (
                  <FieldError>{t("sources.existsError")}</FieldError>
                )}
              </>
            )}
          </>
        ) : (
          <p className="rounded-lg border bg-muted/35 px-3.5 py-2.5 text-sm text-muted-foreground">
            {t("sources.editingSource")}{" "}
            <span className="font-medium text-foreground">{sourceLabel(initial.source_type, locale)}</span>
            <span className="font-mono text-xs"> · {initial.source_id}</span>
          </p>
        )}
        <SwitchField
          id="source-enabled"
          label={t("sources.acceptSignals")}
          description={t("sources.acceptSignalsDesc")}
          checked={enabled}
          onChange={setEnabled}
        />
        <SourceConfigFields draft={draft} onChange={setDraft} webhookBaseUrl={origin} errors={submitted ? issues : {}} />
      </FieldGroup>
    </EditSheet>
  );
}

function sourceSummaryLine(source: SourceConfig): string {
  const summary = sourceConfigSummary(source.source_type, source.config_json);
  return [summary.primary, summary.detail].filter((part) => Boolean(part && part.trim())).join(" · ");
}

function SourcesSection() {
  const query = useSources();
  const health = useSourceHealth().data ?? [];
  const { locale, t } = useI18n();
  const [editing, setEditing] = useState<SourceConfig | null>(null);
  const toggle = useCommand(saveSource, {
    success: (s) =>
      s.enabled
        ? t("sources.toggledOn", { source: sourceLabel(s.source_type, locale) })
        : t("sources.toggledOff", { source: sourceLabel(s.source_type, locale) }),
    refresh: ["sources", "source-health"],
  });
  return (
    <Section
      title={t("sources.sectionTitle")}
      description={t("sources.sectionDesc")}
      actions={
        <CommandButton
          scope="config:write"
          variant="outline"
          size="sm"
          onClick={() => setEditing({ source_type: "", source_id: "", enabled: true, config_json: "{}", updated_at_ms: 0 })}
        >
          <PlusIcon data-icon="inline-start" />
          {t("sources.addSource")}
        </CommandButton>
      }
    >
      <Loaded query={query} rows={2}>
        {(sources) => (
          <Panel className="overflow-hidden">
            {sources.length === 0 && <EmptyState title={t("sources.emptyTitle")}>{t("sources.emptyDesc")}</EmptyState>}
            <ul className="divide-y">
              {sources.map((s) => {
                const h = health.find((x) => x.source_type === s.source_type && x.source_id === s.source_id);
                const problem = s.enabled && h && !h.healthy;
                const summary = sourceSummaryLine(s);
                return (
                  <li key={`${s.source_type}:${s.source_id}`} className="flex items-center gap-4 px-5 py-3.5">
                    <button type="button" onClick={() => setEditing(s)} className="flex min-w-0 flex-1 flex-col items-start text-left">
                      <span className="font-medium underline-offset-4 hover:underline">
                        {sourceLabel(s.source_type, locale)} <span className="font-normal text-muted-foreground">{s.source_id}</span>
                      </span>
                      <span className={cn("max-w-full text-sm break-words", problem ? "font-medium text-critical" : "text-muted-foreground")}>
                        {!s.enabled ? t("common.off") : problem ? sentence(h.status_message) : t("common.on")}
                        {summary && <> · {summary}</>}
                        {s.updated_at_ms > 0 && (
                          <>
                            {t("sources.changedPrefix")}
                            <TimeAgo ms={s.updated_at_ms} />
                          </>
                        )}
                      </span>
                    </button>
                    <Switch
                      aria-label={t("sources.acceptSignalsAria", { source: sourceLabel(s.source_type, locale), id: s.source_id })}
                      checked={s.enabled}
                      disabled={toggle.isPending}
                      onCheckedChange={(enabled) => toggle.mutate({ ...s, enabled })}
                    />
                  </li>
                );
              })}
            </ul>
          </Panel>
        )}
      </Loaded>
      {editing && <SourceSheet initial={editing} existing={query.data ?? []} onClose={() => setEditing(null)} />}
    </Section>
  );
}

export function SourcesPage() {
  const { t } = useI18n();
  return (
    <Page>
      <PageHeader title={t("sources.title")} description={t("sources.description")} />
      <SourcesSection />
    </Page>
  );
}

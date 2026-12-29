import { cn } from "cn";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  PlusIcon,
  SparklesIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Link, useLocation } from "wouter";
import { AiConfigDraftDialog } from "@/components/ai-config-draft-dialog";
import { RailNode, useStepSummary } from "@/components/escalation";
import { DurationInput, PeoplePicker, saveRecord, SwitchField, TextField } from "@/components/forms";
import { CHANNEL_ICON } from "@/components/incident-badges";
import { CommandButton, ConfirmButton, EmptyState, Loaded, Page, PageHeader, Panel, Picker } from "@/components/kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { CHANNELS, checkPath, resolveStepTargets, type PathIssue } from "@/lib/domain";
import { channelLabel, duration, listOf, slugify } from "@/lib/format";
import { useDraft } from "@/lib/hooks";
import { useI18n } from "@/lib/i18n";
import { OpenCodeAgentField, OpenCodeModelField } from "@/components/opencode-autocomplete";
import { useAiProfileAgents, useAiProfileModels, useAiProfiles, useCommand, useDestinations, useDevices, useDirectory, usePaths, useRules } from "@/lib/queries";
import type { AiPermissionPolicy, AiProfileView, EscalationAiConfig, EscalationPath, EscalationStep, Maybe, OpenCodeAgentInfo, OpenCodeModelInfo } from "@/lib/types";

export const EMPTY_AI_CONFIG: EscalationAiConfig = {
  enabled: false,
  auto_investigate: false,
  ai_profile_id: null,
  agent_override: "",
  model_override: "",
  permission_policy_override: null,
  allow_media_evidence_override: null,
  prompt_instructions: "",
};

/** Returns a cleaned `ai_config` when enabled, or `null` when disabled/unset. */
export function normalizeAiConfigForSave(config?: Maybe<EscalationAiConfig>): EscalationAiConfig | null {
  if (!config || !config.enabled) return null;
  const profileId = config.ai_profile_id?.trim() ?? "";
  return {
    enabled: true,
    auto_investigate: Boolean(config.auto_investigate),
    ai_profile_id: profileId ? profileId : null,
    agent_override: config.agent_override.trim(),
    model_override: config.model_override.trim(),
    permission_policy_override: config.permission_policy_override ?? null,
    allow_media_evidence_override:
      config.allow_media_evidence_override === true
        ? true
        : config.allow_media_evidence_override === false
          ? false
          : null,
    prompt_instructions: config.prompt_instructions.trim(),
  };
}

export function buildPathSavePayload(
  draft: EscalationPath,
  id: string,
  hadSavedAiConfig: boolean,
): EscalationPath {
  const cleanSteps = draft.steps.map(cleanStepForSave);
  const aiConfig = normalizeAiConfigForSave(draft.ai_config);
  const base: EscalationPath = {
    id,
    name: draft.name.trim(),
    description: draft.description,
    steps: cleanSteps,
  };
  if (aiConfig) return { ...base, ai_config: aiConfig };
  if (hadSavedAiConfig) return { ...base, ai_config: null };
  return base;
}

export function PathAiBadge({ aiConfig }: { aiConfig?: Maybe<EscalationAiConfig> }) {
  const { t } = useI18n();
  if (!aiConfig?.enabled) return null;
  return aiConfig.auto_investigate ? (
    <Badge variant="info" className="font-normal">
      <SparklesIcon aria-hidden="true" />
      {t("ai.path.badgeAutoBrief")}
    </Badge>
  ) : (
    <Badge variant="secondary" className="font-normal">
      <SparklesIcon aria-hidden="true" />
      {t("ai.path.badgeEnabled")}
    </Badge>
  );
}

type MediaOverrideValue = "inherit" | "disabled" | "enabled";

function mediaOverrideToValue(value: Maybe<boolean>): MediaOverrideValue {
  if (value === true) return "enabled";
  if (value === false) return "disabled";
  return "inherit";
}

function valueToMediaOverride(value: MediaOverrideValue): boolean | null {
  if (value === "enabled") return true;
  if (value === "disabled") return false;
  return null;
}

/**
 * Mirrors backend `resolve_effective_ai_config` (`api/pkg/triage/core/ai.blood`):
 * - Explicit profile ID must match an enabled profile.
 * - Otherwise selects the enabled default profile, falling back to the first enabled profile.
 */
export function resolveEffectiveAiProfile(
  profiles: readonly AiProfileView[],
  profileId: Maybe<string>,
): AiProfileView | undefined {
  if (profileId && profileId.length > 0) {
    return profiles.find((p) => p.enabled && p.id === profileId);
  }
  let defaultEnabled: AiProfileView | undefined;
  let firstEnabled: AiProfileView | undefined;
  for (const profile of profiles) {
    if (!profile.enabled) continue;
    if (!firstEnabled) firstEnabled = profile;
    if (profile.is_default) defaultEnabled = profile;
  }
  return defaultEnabled ?? firstEnabled;
}

/** Presentational per-path AI triage editor, exported for unit/SSR testing. */
export function PathAiConfigSection({
  config,
  profiles,
  agents = [],
  models = [],
  loadingAgents = false,
  loadingModels = false,
  agentsError = false,
  modelsError = false,
  defaultOpen,
  onChange,
}: {
  config?: Maybe<EscalationAiConfig>;
  profiles: AiProfileView[];
  agents?: readonly OpenCodeAgentInfo[];
  models?: readonly OpenCodeModelInfo[];
  loadingAgents?: boolean;
  loadingModels?: boolean;
  agentsError?: boolean;
  modelsError?: boolean;
  defaultOpen?: boolean;
  onChange: (next: EscalationAiConfig) => void;
}) {
  const { t } = useI18n();
  const value: EscalationAiConfig = {
    ...EMPTY_AI_CONFIG,
    ...(config ?? {}),
  };
  const [open, setOpen] = useState(Boolean(defaultOpen ?? value.enabled));
  const patch = (partial: Partial<EscalationAiConfig>) => onChange({ ...value, ...partial });
  const selectedProfile = resolveEffectiveAiProfile(profiles, value.ai_profile_id);

  const profileDefault = (value: string | undefined) =>
    value ? t("ai.path.profileDefaultHint", { value }) : undefined;

  return (
    <Panel className="overflow-hidden">
      <h2>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((prev) => !prev)}
          className="flex w-full items-center gap-3 px-5 py-4 text-left outline-none transition-colors hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
        >
          <span className="grid size-9 shrink-0 place-items-center rounded-md bg-primary/12 text-ring" aria-hidden="true">
            <SparklesIcon className="size-4" />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-semibold">{t("ai.path.sectionTitle")}</span>
            <span className="hidden text-sm font-normal text-muted-foreground sm:block">{t("ai.path.sectionDesc")}</span>
          </span>
          {value.enabled ? (
            <PathAiBadge aiConfig={value} />
          ) : (
            <Badge variant="outline" className="font-normal text-muted-foreground">
              {t("ai.path.badgeOff")}
            </Badge>
          )}
          {open ? (
            <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          ) : (
            <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          )}
        </button>
      </h2>

      {open && (
        <div className="divide-y border-t">
          <FieldGroup className="gap-4 px-5 py-4">
            <SwitchField
              id="path-ai-enabled"
              label={t("ai.path.enableLabel")}
              description={t("ai.path.enableDesc")}
              checked={value.enabled}
              onChange={(enabled) => patch({ enabled })}
            />
            {value.enabled && (
              <SwitchField
                id="path-ai-auto-investigate"
                label={t("ai.path.autoInvestigateLabel")}
                description={t("ai.path.autoInvestigateDesc")}
                checked={value.auto_investigate}
                onChange={(auto_investigate) => patch({ auto_investigate })}
              />
            )}
          </FieldGroup>

          {value.enabled && (
            <>
              <PathAiGroup title={t("ai.path.groupBackend")}>
                <Field>
                  <FieldLabel htmlFor="path-ai-profile">{t("ai.path.profileLabel")}</FieldLabel>
                  <Picker
                    id="path-ai-profile"
                    value={value.ai_profile_id ?? ""}
                    none={t("ai.path.defaultProfile")}
                    options={profiles.map((profile) => ({
                      value: profile.id,
                      label: `${profile.name}${profile.is_default ? t("ai.path.profileOptionDefaultSuffix") : ""}${!profile.enabled ? t("ai.path.profileOptionDisabledSuffix") : ""}`,
                    }))}
                    onChange={(nextId) => patch({ ai_profile_id: nextId || null })}
                  />
                  <FieldDescription>
                    {selectedProfile ? (
                      <>
                        {!value.ai_profile_id && `${selectedProfile.name}, `}
                        <span className="font-mono text-[0.8125rem] break-all">{selectedProfile.base_url}</span>
                      </>
                    ) : value.ai_profile_id ? (
                      t("ai.path.profileDisabledError")
                    ) : profiles.length === 0 ? (
                      t("ai.path.noProfilesConfigured")
                    ) : (
                      t("ai.path.noProfilesEnabled")
                    )}
                  </FieldDescription>
                </Field>
                <div className="grid gap-5 md:grid-cols-2">
                  <OpenCodeAgentField
                    id="path-ai-agent"
                    label={t("ai.path.agentOverrideLabel")}
                    placeholder={selectedProfile?.default_agent || t("ai.path.inheritFromProfile")}
                    value={value.agent_override}
                    onChange={(agent_override) => patch({ agent_override })}
                    agents={agents}
                    loading={loadingAgents}
                    loadError={agentsError}
                    hasProfile={Boolean(selectedProfile)}
                    description={t("ai.path.agentOverrideDesc")}
                  />
                  <OpenCodeModelField
                    id="path-ai-model"
                    label={t("ai.path.modelOverrideLabel")}
                    placeholder={selectedProfile?.default_model || t("ai.path.inheritFromProfile")}
                    value={value.model_override}
                    onChange={(model_override) => patch({ model_override })}
                    models={models}
                    loading={loadingModels}
                    loadError={modelsError}
                    hasProfile={Boolean(selectedProfile)}
                    description={t("ai.path.modelOverrideDesc")}
                  />
                </div>
              </PathAiGroup>

              <PathAiGroup title={t("ai.path.groupPermissions")}>
                <div className="grid gap-5 md:grid-cols-2">
                  <Field>
                    <FieldLabel htmlFor="path-ai-permission">{t("ai.path.permissionOverrideLabel")}</FieldLabel>
                    <Picker
                      id="path-ai-permission"
                      value={value.permission_policy_override ?? ""}
                      none={t("ai.path.inheritFromProfile")}
                      options={[
                        { value: "ReadOnly" as AiPermissionPolicy, label: t("ai.policy.ReadOnly") },
                        { value: "ApprovalRequired" as AiPermissionPolicy, label: t("ai.policy.ApprovalRequired") },
                      ]}
                      onChange={(policy) =>
                        patch({
                          permission_policy_override: policy ? (policy as AiPermissionPolicy) : null,
                        })
                      }
                    />
                    <FieldDescription>
                      {profileDefault(
                        selectedProfile &&
                          (selectedProfile.permission_policy === "ApprovalRequired"
                            ? t("ai.policy.ApprovalRequired")
                            : t("ai.policy.ReadOnly")),
                      ) ?? t("ai.path.permissionOverrideDesc")}
                    </FieldDescription>
                  </Field>

                  <Field>
                    <FieldLabel htmlFor="path-ai-media">{t("ai.path.mediaOverrideLabel")}</FieldLabel>
                    <Picker
                      id="path-ai-media"
                      value={mediaOverrideToValue(value.allow_media_evidence_override)}
                      options={[
                        { value: "inherit", label: t("ai.path.inheritFromProfile") },
                        { value: "disabled", label: t("ai.path.mediaOverrideDisabled") },
                        { value: "enabled", label: t("ai.path.mediaOverrideEnabled") },
                      ]}
                      onChange={(mode) =>
                        patch({ allow_media_evidence_override: valueToMediaOverride(mode) })
                      }
                    />
                    <FieldDescription>{t("ai.path.mediaOverrideDesc")}</FieldDescription>
                  </Field>
                </div>
              </PathAiGroup>

              <PathAiGroup>
                <TextField
                  id="path-ai-instructions"
                  label={t("ai.path.instructionsLabel")}
                  multiline={4}
                  placeholder={t("ai.path.instructionsPlaceholder")}
                  value={value.prompt_instructions}
                  onChange={(prompt_instructions) => patch({ prompt_instructions })}
                  description={t("ai.path.instructionsDesc")}
                />
              </PathAiGroup>
            </>
          )}
        </div>
      )}
    </Panel>
  );
}

function PathAiGroup({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <FieldGroup className="gap-4 px-5 py-4">
      {title && <h3 className="-mb-1 text-xs font-medium text-muted-foreground">{title}</h3>}
      {children}
    </FieldGroup>
  );
}

/** Longer waits get taller gaps, on a log scale, so the rhythm of a path is visible at a glance. */
const gapHeight = (sec: number) => (sec <= 0 ? 8 : Math.min(64, 8 + Math.log2(1 + sec / 15) * 8));

function PathCard({ path }: { path: EscalationPath }) {
  const summarize = useStepSummary();
  const { groups, contacts, templates } = useDirectory();
  const { locale, t, tp } = useI18n();
  const rules = useRules().data?.filter((r) => r.escalation_path_id === path.id) ?? [];
  const errors = checkPath(path, { groups, contacts, templates }, locale).filter((i) => i.level === "error").length;
  const offset = (sec: number) => (sec === 0 ? t("escalation.straightAway") : t("escalation.after", { duration: duration(sec * 1000, locale) }));
  return (
    <li>
      <Link href={`/paths/${path.id}`} className="flex flex-col gap-4 px-5 py-5 outline-none transition-colors hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
        <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-1">
          <span className="flex flex-wrap items-center gap-2">
            <span className="text-lg font-semibold tracking-[-0.012em]">{path.name}</span>
            <PathAiBadge aiConfig={path.ai_config} />
          </span>
          <span className="text-sm text-muted-foreground">
            {errors > 0 && (
              <span className="mr-3 font-medium text-critical">
                {tp(errors, { one: "paths.problemOne", few: "paths.problemFew", many: "paths.problemMany" })}
              </span>
            )}
            {rules.length ? t("paths.usedBy", { rules: listOf(rules.map((r) => r.name), locale) }) : t("paths.notUsed")}
          </span>
        </div>
        <ol className="flex flex-col gap-3 sm:flex-row sm:gap-0">
          {path.steps.map((step, i) => {
            const Icon = CHANNEL_ICON[step.channel];
            const { channel, names, destinationName } = summarize(step);
            return (
              <li key={i} className="relative flex min-w-0 flex-1 gap-3 sm:flex-col sm:gap-2 sm:pr-4">
                {i < path.steps.length - 1 && <span aria-hidden="true" className="absolute top-3 right-0 left-7 hidden h-px bg-border sm:block" />}
                <span className="relative grid size-6 shrink-0 place-items-center rounded-full bg-secondary text-muted-foreground">
                  <Icon className="size-3.5" aria-hidden="true" />
                </span>
                <span className="flex min-w-0 flex-col text-sm">
                  <span className="text-xs text-muted-foreground">{offset(step.delay_sec)}</span>
                  <span className="font-medium">
                    {channel}
                    {destinationName && <span className="font-normal text-muted-foreground"> · {destinationName}</span>}
                  </span>
                  <span className="truncate text-muted-foreground">{names}</span>
                </span>
              </li>
            );
          })}
        </ol>
      </Link>
    </li>
  );
}

export function PathsPage() {
  const query = usePaths();
  const { t } = useI18n();
  return (
    <Page>
      <PageHeader title={t("paths.title")} description={t("paths.description")}>
        <Button asChild>
          <Link href="/paths/new">
            <PlusIcon data-icon="inline-start" />
            {t("paths.newPath")}
          </Link>
        </Button>
      </PageHeader>
      <Loaded query={query} rows={3}>
        {(paths) => (
          <Panel className="overflow-hidden">
            {paths.length === 0 && <EmptyState title={t("paths.emptyTitle")}>{t("paths.emptyDesc")}</EmptyState>}
            <ul className="divide-y">
              {paths.map((p) => (
                <PathCard key={p.id} path={p} />
              ))}
            </ul>
          </Panel>
        )}
      </Loaded>
    </Page>
  );
}

const newStep = (previous?: EscalationStep): EscalationStep => ({
  step_index: 0,
  delay_sec: previous ? previous.delay_sec + 300 : 0,
  channel: previous?.channel === "IosPush" ? "IosCritical" : previous ? "HardwareSms" : "IosPush",
  target_contact_ids: previous?.target_contact_ids ?? [],
  target_group_ids: previous?.target_group_ids ?? [],
  template_id: "",
  on_delivery_error: "AdvanceImmediately",
});

/** Switching channel keeps the template family and clears fields that no longer apply. */
export function nextStepChannel(step: EscalationStep, channel: EscalationStep["channel"]): EscalationStep {
  const keep = (channel === "HardwareSms") === (step.channel === "HardwareSms");
  return {
    ...step,
    channel,
    ...(keep ? {} : { template_id: "", cancel_template_id: null }),
    ...(channel === "HardwareSms" ? {} : { destination_id: undefined }),
  };
}

/** Omits unset optional step fields so the server reads them as "not set". */
export function cleanStepForSave(step: EscalationStep) {
  const { repeat_every_sec, cancel_template_id, destination_id, ...rest } = step;
  const sms = step.channel === "HardwareSms";
  return {
    ...rest,
    ...(repeat_every_sec ? { repeat_every_sec } : {}),
    ...(cancel_template_id ? { cancel_template_id } : {}),
    ...(sms && destination_id ? { destination_id } : {}),
  };
}

function StepForm({ step, index, isLast, onChange }: { step: EscalationStep; index: number; isLast: boolean; onChange: (step: EscalationStep) => void }) {
  const { contacts, groups, templates } = useDirectory();
  const destinations = useDestinations().data ?? [];
  const { locale, t } = useI18n();
  const patch = (p: Partial<EscalationStep>) => onChange({ ...step, ...p });
  const id = (name: string) => `step-${index}-${name}`;
  const fits = (sms: boolean) => templates.filter((tpl) => (tpl.channel === "HardwareSms") === sms).map((tpl) => ({ value: tpl.id, label: tpl.name }));
  const sms = step.channel === "HardwareSms";
  const smsDestinations = destinations.filter((d) => d.kind === "hardware_sms");
  const channelDesc = {
    IosPush: t("paths.channelDescIosPush"),
    IosCritical: t("paths.channelDescIosCritical"),
    HardwareSms: t("paths.channelDescHardwareSms"),
  }[step.channel];

  return (
    <FieldGroup className="border-t p-5">
      <div className="grid gap-5 md:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={id("delay")}>{t("paths.runsAfter")}</FieldLabel>
          <DurationInput id={id("delay")} seconds={step.delay_sec} onChange={(delay_sec) => patch({ delay_sec })} />
          <FieldDescription>{t("paths.runsAfterDesc")}</FieldDescription>
        </Field>
        <Field>
          <FieldLabel>{t("common.channel")}</FieldLabel>
          <ToggleGroup
            type="single"
            variant="outline"
            value={step.channel}
            aria-label={t("common.channel")}
            onValueChange={(v) => {
              if (!v) return;
              onChange(nextStepChannel(step, v as EscalationStep["channel"]));
            }}
          >
            {CHANNELS.map((c) => (
              <ToggleGroupItem key={c} value={c}>
                {channelLabel(c, locale)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <FieldDescription>{channelDesc}</FieldDescription>
        </Field>
      </div>
      <Field>
        <FieldLabel htmlFor={id("people")}>{t("paths.notify")}</FieldLabel>
        <PeoplePicker id={id("people")} contacts={contacts} groups={groups} contactIds={step.target_contact_ids} groupIds={step.target_group_ids} onChange={({ contactIds, groupIds }) => patch({ target_contact_ids: contactIds, target_group_ids: groupIds })} />
      </Field>
      <div className="grid gap-5 md:grid-cols-2">
        <Field>
          <FieldLabel htmlFor={id("template")}>{t("common.message")}</FieldLabel>
          <Picker id={id("template")} value={step.template_id} placeholder={t("paths.chooseTemplate")} options={fits(sms)} onChange={(template_id) => patch({ template_id })} />
        </Field>
        <Field>
          <FieldLabel htmlFor={id("cancel")}>{t("paths.ifFalseAlarm")}</FieldLabel>
          <Picker id={id("cancel")} value={step.cancel_template_id ?? ""} none={t("paths.sendNothing")} options={fits(sms)} onChange={(v) => patch({ cancel_template_id: v || null })} />
          <FieldDescription>{t("paths.ifFalseAlarmDesc")}</FieldDescription>
        </Field>
      </div>
      {sms && (
        <Field>
          <FieldLabel htmlFor={id("destination")}>{t("paths.smsGateway")}</FieldLabel>
          <Picker
            id={id("destination")}
            value={step.destination_id ?? ""}
            none={t("paths.defaultSmsGateway")}
            options={smsDestinations.map((destination) => ({
              value: destination.id,
              label: destination.enabled ? destination.name : `${destination.name} (${t("common.off")})`,
            }))}
            onChange={(value) => patch({ destination_id: value || undefined })}
          />
          <FieldDescription>{t("paths.smsGatewayDesc")}</FieldDescription>
        </Field>
      )}
      <SwitchField
        id={id("skip")}
        label={t("paths.skipAhead")}
        description={t("paths.skipAheadDesc")}
        checked={step.on_delivery_error === "AdvanceImmediately"}
        onChange={(on) => patch({ on_delivery_error: on ? "AdvanceImmediately" : "WaitNormal" })}
      />
      {(isLast || Boolean(step.repeat_every_sec)) && (
        <div className="flex flex-col gap-3">
          <SwitchField id={id("repeat")} label={t("paths.repeatUntilAck")} description={t("paths.repeatUntilAckDesc")} checked={Boolean(step.repeat_every_sec)} onChange={(on) => patch({ repeat_every_sec: on ? 900 : null })} />
          {Boolean(step.repeat_every_sec) && <DurationInput id={id("repeat-every")} aria-label={t("paths.repeatEveryAria")} seconds={step.repeat_every_sec ?? 0} onChange={(s) => patch({ repeat_every_sec: Math.max(1, s) })} />}
        </div>
      )}
    </FieldGroup>
  );
}

function IssueList({ issues }: { issues: PathIssue[] }) {
  const { t } = useI18n();
  return (
    <ul className="flex flex-col gap-1">
      {issues.map((i, n) => (
        <li key={n} className={cn("flex gap-2 text-sm", i.level === "error" ? "text-critical" : "text-warning")}>
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-label={i.level === "error" ? t("paths.issueErrorAria") : t("paths.issueWarningAria")} />
          {i.message}
        </li>
      ))}
    </ul>
  );
}

function PathEditor({ saved, isNew }: { saved: EscalationPath; isNew: boolean }) {
  const [, navigate] = useLocation();
  const { value: draft, dirty, set, clear } = useDraft(`path:${isNew ? "new" : saved.id}`, saved);
  const [openStep, setOpenStep] = useState<number | null>(isNew ? 0 : null);
  const [submitted, setSubmitted] = useState(false);
  const { contacts, groups, templates, paths } = useDirectory();
  const aiProfiles = useAiProfiles().data ?? [];
  const selectedAiProfile = resolveEffectiveAiProfile(aiProfiles, draft.ai_config?.ai_profile_id);
  const discoveryProfileId = draft.ai_config?.enabled ? (selectedAiProfile?.id ?? null) : null;
  const aiAgentsQuery = useAiProfileAgents(discoveryProfileId);
  const aiModelsQuery = useAiProfileModels(discoveryProfileId);
  const hasEnabledAiProfile = aiProfiles.some((p) => p.enabled);
  const devices = useDevices().data;
  const rules = useRules().data?.filter((r) => r.escalation_path_id === saved.id) ?? [];
  const summarize = useStepSummary();
  const { locale, t, tp } = useI18n();

  const offset = (sec: number) => (sec === 0 ? t("escalation.straightAway") : t("escalation.after", { duration: duration(sec * 1000, locale) }));

  const id = isNew ? slugify(draft.name) : draft.id;
  const nameError = !id ? t("common.enterName") : isNew && paths.some((p) => p.id === id) ? t("paths.nameTaken") : undefined;
  const issues = checkPath(draft, { contacts, groups, templates, devices }, locale);
  const blocked = issues.some((i) => i.level === "error");
  const { steps } = draft;
  const last = steps[steps.length - 1];
  const reached = new Set(steps.flatMap((s) => resolveStepTargets(s, groups)));

  const setSteps = (next: EscalationStep[]) => set({ ...draft, steps: next.map((s, i) => ({ ...s, step_index: i })) });
  /** Swaps who is paged but keeps both times, so the path stays in order. */
  const move = (from: number, to: number) => {
    const a = steps[from];
    const b = steps[to];
    if (!a || !b) return;
    const next = [...steps];
    next[from] = { ...b, delay_sec: a.delay_sec, repeat_every_sec: a.repeat_every_sec };
    next[to] = { ...a, delay_sec: b.delay_sec, repeat_every_sec: b.repeat_every_sec };
    setSteps(next);
    if (openStep === from) setOpenStep(to);
  };

  const save = useCommand((c, p: EscalationPath) => saveRecord(c, "/api/escalation-paths", p, isNew), {
    success: () => t("paths.savedToast"),
    refresh: ["escalation-paths"],
    onDone: (_, p) => {
      clear();
      if (isNew) navigate(`/paths/${p.id}`);
    },
  });
  const remove = useCommand((c) => c.command("DELETE", `/api/escalation-paths/${encodeURIComponent(saved.id)}`), {
    success: () => t("paths.deletedToast"),
    refresh: ["escalation-paths"],
    onDone: () => {
      clear();
      navigate("/paths");
    },
  });
  const submit = () => {
    setSubmitted(true);
    if (nameError || blocked) return;
    // Absent optional fields are left out: the server reads a missing key as "not set".
    save.mutate(buildPathSavePayload(draft, id, Boolean(saved.ai_config)));
  };

  const applyDraftJson = (rawJson: string) => {
    try {
      const parsed = JSON.parse(rawJson) as Partial<EscalationPath>;
      if (!parsed || typeof parsed !== "object") {
        toast.error("Draft JSON did not contain a valid escalation path object.");
        return;
      }
      const nextSteps = Array.isArray(parsed.steps)
        ? parsed.steps.map((step, i) => ({ ...newStep(), ...step, step_index: i }))
        : draft.steps;
      set({
        ...draft,
        ...(typeof parsed.name === "string" && parsed.name.trim() ? { name: parsed.name.trim() } : {}),
        ...(typeof parsed.description === "string" ? { description: parsed.description } : {}),
        steps: nextSteps,
        ...(parsed.ai_config !== undefined ? { ai_config: parsed.ai_config } : {}),
      });
      toast.success("Applied AI draft to this path. Review before saving.");
    } catch {
      toast.error("Could not parse the AI draft JSON.");
    }
  };

  return (
    <>
      <PageHeader
        title={isNew ? t("paths.newTitle") : saved.name}
        description={
          last &&
          (reached.size
            ? tp(
                reached.size,
                {
                  one: "paths.reachesSummaryOne",
                  few: "paths.reachesSummaryFew",
                  many: "paths.reachesSummaryMany",
                },
                {
                  when: last.delay_sec
                    ? t("paths.whenIn", { duration: duration(last.delay_sec * 1000, locale) })
                    : t("paths.whenStraightAway"),
                  repeat: last.repeat_every_sec
                    ? t("paths.repeatsEvery", { duration: duration(last.repeat_every_sec * 1000, locale) })
                    : "",
                },
              )
            : t("paths.reachesNobody"))
        }
      >
        {hasEnabledAiProfile && (
          <AiConfigDraftDialog
            kind="escalation_path"
            aiProfileId={draft.ai_config?.ai_profile_id ?? undefined}
            onApplyJson={applyDraftJson}
          />
        )}
        {!isNew && (
          <ConfirmButton
            scope="config:write"
            variant="ghost"
            className="text-destructive"
            icon={Trash2Icon}
            label={t("common.delete")}
            title={t("paths.deleteTitle", { name: saved.name })}
            description={
              <p>
                {rules.length
                  ? tp(
                      rules.length,
                      { one: "paths.deleteUsedOne", few: "paths.deleteUsedFew", many: "paths.deleteUsedMany" },
                      { rules: listOf(rules.map((r) => r.name), locale) },
                    )
                  : t("paths.deleteUnusedDesc")}
              </p>
            }
            confirm={t("paths.deleteConfirm")}
            pending={remove.isPending}
            onConfirm={() => remove.mutate()}
          />
        )}
      </PageHeader>
      <div className="grid gap-5 sm:grid-cols-2">
        <TextField id="path-name" label={t("common.name")} value={draft.name} autoFocus={isNew} onChange={(name) => set({ ...draft, name })} error={submitted ? nameError : undefined} />
        <TextField id="path-description" label={t("common.description")} value={draft.description} onChange={(description) => set({ ...draft, description })} />
      </div>
      <div className="flex flex-col">
        <ol className="flex flex-col">
          {steps.map((step, i) => {
            const Icon = CHANNEL_ICON[step.channel];
            const { channel, names, destinationName } = summarize(step);
            const own = issues.filter((x) => x.step === i);
            const open = openStep === i;
            const wait = step.delay_sec - (steps[i - 1]?.delay_sec ?? 0);
            const failed = own.some((x) => x.level === "error");
            return (
              <li key={i} className="relative grid grid-cols-[1.5rem_minmax(0,1fr)] gap-x-4">
                {i > 0 && (
                  <div className="col-span-2 grid grid-cols-subgrid" style={{ height: gapHeight(wait) }}>
                    <span aria-hidden="true" className="justify-self-center border-l-[1.5px] border-input" />
                  </div>
                )}
                <div className="flex flex-col items-center">
                  <div className="mt-4">
                    <RailNode tone={failed && (submitted || !isNew || dirty) ? "failed" : "waiting"}>{i + 1}</RailNode>
                  </div>
                  <span aria-hidden="true" className="flex-1 border-l-[1.5px] border-input" />
                </div>
                <Panel className="overflow-hidden">
                  <div className="flex items-center gap-1 pr-2">
                    <button type="button" aria-expanded={open} onClick={() => setOpenStep(open ? null : i)} className="flex min-w-0 flex-1 items-center gap-4 py-3.5 pl-5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset">
                      <span className="flex min-w-0 flex-col">
                        <span className="text-sm text-muted-foreground">
                          {offset(step.delay_sec)}
                          {step.repeat_every_sec && i === steps.length - 1
                            ? t("escalation.thenEvery", { duration: duration(step.repeat_every_sec * 1000, locale) })
                            : ""}
                        </span>
                        <span className="flex items-center gap-2 font-medium">
                          <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                          <span className="truncate">
                            {t("channel.to", { channel, names })}
                            {destinationName && (
                              <span className="font-normal text-muted-foreground">
                                {" · "}
                                {t("escalation.viaDestination", { name: destinationName })}
                              </span>
                            )}
                          </span>
                        </span>
                      </span>
                    </button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={t("paths.moveUpAria", { step: i + 1 })} title={t("paths.moveUp")} disabled={i === 0} onClick={() => move(i, i - 1)} className="hidden sm:inline-flex">
                      <ArrowUpIcon />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={t("paths.moveDownAria", { step: i + 1 })} title={t("paths.moveDown")} disabled={i === steps.length - 1} onClick={() => move(i, i + 1)} className="hidden sm:inline-flex">
                      <ArrowDownIcon />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={t("paths.duplicateAria", { step: i + 1 })} title={t("paths.duplicate")} onClick={() => { setSteps([...steps.slice(0, i + 1), { ...step }, ...steps.slice(i + 1)]); setOpenStep(i + 1); }} className="hidden sm:inline-flex">
                      <CopyIcon />
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" aria-label={t("paths.removeStepAria", { step: i + 1 })} title={t("paths.remove")} onClick={() => { setSteps(steps.filter((_, n) => n !== i)); setOpenStep(null); }}>
                      <Trash2Icon />
                    </Button>
                  </div>
                  {own.length > 0 && (submitted || !isNew || dirty) && <div className="px-5 pb-4"><IssueList issues={own} /></div>}
                  {open && <StepForm key={i} step={step} index={i} isLast={i === steps.length - 1} onChange={(next) => setSteps(steps.map((s, n) => (n === i ? next : s)))} />}
                </Panel>
              </li>
            );
          })}
        </ol>
        <div className="grid grid-cols-[1.5rem_minmax(0,1fr)] items-center gap-x-4">
          <span aria-hidden="true" className={cn("h-full justify-self-center border-l-[1.5px] border-dashed border-input", !steps.length && "invisible")} />
          <Button type="button" variant="outline" className="mt-4 w-fit" onClick={() => { setSteps([...steps, newStep(last)]); setOpenStep(steps.length); }}>
            <PlusIcon data-icon="inline-start" />
            {t("paths.addStep")}
          </Button>
        </div>
      </div>
      {submitted && <IssueList issues={issues.filter((i) => i.step === null)} />}
      <PathAiConfigSection
        config={draft.ai_config}
        profiles={aiProfiles}
        agents={aiAgentsQuery.data?.agents ?? []}
        models={aiModelsQuery.data?.models ?? []}
        loadingAgents={aiAgentsQuery.isLoading}
        loadingModels={aiModelsQuery.isLoading}
        agentsError={aiAgentsQuery.isError}
        modelsError={aiModelsQuery.isError}
        onChange={(ai_config) => set({ ...draft, ai_config })}
      />
      <div className="sticky bottom-0 flex items-center gap-2 border-t bg-background py-4">
        <CommandButton scope="config:write" pending={save.isPending} disabled={!dirty && !isNew} onClick={submit}>
          {t("paths.savePath")}
        </CommandButton>
        {dirty && (
          <Button variant="ghost" onClick={() => { clear(); setOpenStep(null); }}>
            {t("common.discardChanges")}
          </Button>
        )}
        <span role="status" className={cn("ml-auto text-sm", submitted && blocked ? "text-critical" : "text-muted-foreground")}>
          {submitted && blocked ? t("paths.fixProblems") : dirty && !isNew ? t("paths.unsavedChanges") : ""}
        </span>
      </div>
    </>
  );
}

const BLANK: EscalationPath = { id: "", name: "", description: "", steps: [newStep()] };

export function PathPage({ id }: { id: string }) {
  const query = usePaths();
  const { t } = useI18n();
  const isNew = id === "new";
  return (
    <Page narrow className="gap-6 pb-0">
      <Link href="/paths" className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeftIcon className="size-4" />
        {t("paths.title")}
      </Link>
      <Loaded query={query}>
        {(paths) => {
          const saved = isNew ? BLANK : paths.find((p) => p.id === id);
          return saved ? <PathEditor key={id} saved={saved} isNew={isNew} /> : <Panel><EmptyState title={t("paths.notFound")} /></Panel>;
        }}
      </Loaded>
    </Page>
  );
}

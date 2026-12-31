import {
  AlertTriangleIcon,
  ArrowUpRightIcon,
  CheckCircle2Icon,
  InfoIcon,
  LayersIcon,
  RefreshCwIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";
import { toast } from "sonner";
import { Link } from "wouter";
import { SwitchField } from "@/components/forms";
import { TimeAgo } from "@/components/incident-badges";
import { EmptyState, Panel, Picker, Section } from "@/components/kit";
import { OpenCodeModelField } from "@/components/opencode-autocomplete";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import { ApiError } from "@/lib/http";
import { useI18n } from "@/lib/i18n";
import { isModelRef } from "@/lib/model-trial";
import {
  useAiProfileModelsOfType,
  useAiProfiles,
  useIntelligenceStatus,
  useResetIntelligenceConfig,
  useUpdateIntelligenceConfig,
} from "@/lib/queries";
import { useApi, useCan } from "@/lib/session";
import type { IntelligenceConfigInput, IntelligenceStatus } from "@/lib/types";

const DEFAULT_PERSISTENCE_MS = 120_000;

const LIMITS = {
  warningSec: { min: 0, max: 120 },
  highSec: { min: 0, max: 60 },
  windowMin: { min: 5, max: 120 },
  persistenceSec: { min: 30, max: 600 },
} as const;

interface IntelligenceDraft {
  enabled: boolean;
  warningSec: string;
  highSec: string;
  windowMin: string;
  persistenceSec: string;
  advisorProfileId: string;
  advisorModel: string;
}

type DraftField = keyof IntelligenceDraft;

function statusToDraft(status: IntelligenceStatus): IntelligenceDraft {
  return {
    enabled: status.grouping.enabled,
    warningSec: String(Math.round(status.grouping.warning_hold_ms / 1000)),
    highSec: String(Math.round(status.grouping.high_hold_ms / 1000)),
    windowMin: String(Math.round(status.grouping.window_ms / 60_000)),
    persistenceSec: String(Math.round((status.grouping.persistence_ms ?? DEFAULT_PERSISTENCE_MS) / 1000)),
    advisorProfileId: status.advisor.enabled ? status.advisor.profile_id : "",
    advisorModel: status.advisor.enabled ? status.advisor.model : "",
  };
}

function mergeUntouchedFields(
  prev: IntelligenceDraft,
  server: IntelligenceDraft,
  touched: Set<DraftField>,
): IntelligenceDraft {
  const next: IntelligenceDraft = {
    enabled: touched.has("enabled") ? prev.enabled : server.enabled,
    warningSec: touched.has("warningSec") ? prev.warningSec : server.warningSec,
    highSec: touched.has("highSec") ? prev.highSec : server.highSec,
    windowMin: touched.has("windowMin") ? prev.windowMin : server.windowMin,
    persistenceSec: touched.has("persistenceSec") ? prev.persistenceSec : server.persistenceSec,
    advisorProfileId: touched.has("advisorProfileId") ? prev.advisorProfileId : server.advisorProfileId,
    advisorModel: touched.has("advisorModel") ? prev.advisorModel : server.advisorModel,
  };
  const same =
    next.enabled === prev.enabled &&
    next.warningSec === prev.warningSec &&
    next.highSec === prev.highSec &&
    next.windowMin === prev.windowMin &&
    next.persistenceSec === prev.persistenceSec &&
    next.advisorProfileId === prev.advisorProfileId &&
    next.advisorModel === prev.advisorModel;
  return same ? prev : next;
}

function draftsEqual(a: IntelligenceDraft, b: IntelligenceDraft): boolean {
  return (
    a.enabled === b.enabled &&
    a.warningSec.trim() === b.warningSec.trim() &&
    a.highSec.trim() === b.highSec.trim() &&
    a.windowMin.trim() === b.windowMin.trim() &&
    a.persistenceSec.trim() === b.persistenceSec.trim() &&
    a.advisorProfileId.trim() === b.advisorProfileId.trim() &&
    a.advisorModel.trim() === b.advisorModel.trim()
  );
}

function parseWholeNumber(raw: string, min: number, max: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return num >= min && num <= max ? num : null;
}

function TimingField({
  id,
  label,
  unit,
  value,
  onChange,
  description,
  error,
  disabled,
}: {
  id: string;
  label: string;
  unit: string;
  value: string;
  onChange: (next: string) => void;
  description: string;
  error?: string;
  disabled?: boolean;
}) {
  return (
    <Field data-invalid={Boolean(error)} data-disabled={disabled}>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <InputGroup className="bg-card">
        <InputGroupInput
          id={id}
          inputMode="numeric"
          autoComplete="off"
          className="tabular-nums"
          value={value}
          disabled={disabled}
          aria-invalid={Boolean(error)}
          aria-describedby={`${id}-help`}
          onChange={(e) => onChange(e.target.value)}
        />
        <InputGroupAddon align="inline-end">
          <InputGroupText>{unit}</InputGroupText>
        </InputGroupAddon>
      </InputGroup>
      {error ? (
        <FieldError id={`${id}-help`}>{error}</FieldError>
      ) : (
        <FieldDescription id={`${id}-help`}>{description}</FieldDescription>
      )}
    </Field>
  );
}

function TopologyRow({ status }: { status: IntelligenceStatus }) {
  const { t, tp } = useI18n();
  const { fresh, placements, received_at_ms } = status.topology;
  const groupingEnabled = status.grouping.enabled;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/30 px-5 py-3.5 text-sm">
      <div className="flex min-w-0 flex-1 basis-56 items-start gap-2.5">
        {!groupingEnabled ? (
          <InfoIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        ) : fresh ? (
          <CheckCircle2Icon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden="true" />
        ) : (
          <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
        )}
        <div className="min-w-0">
          <p className="font-medium leading-5">
            {t("intelligence.settings.topologyTitle")}
          </p>
          <p className="text-muted-foreground">
            {!groupingEnabled
              ? t("intelligence.settings.topologyPaused")
              : fresh
                ? tp(placements, {
                    one: "intelligence.settings.topologyFreshOne",
                    few: "intelligence.settings.topologyFreshFew",
                    many: "intelligence.settings.topologyFreshMany",
                  })
                : t("intelligence.settings.topologyStale")}
            {received_at_ms != null && (
              <>
                {" "}
                <span>
                  {t("intelligence.settings.topologyUpdated")} <TimeAgo ms={received_at_ms} />.
                </span>
              </>
            )}
          </p>
        </div>
      </div>
      <Button variant="ghost" size="sm" asChild className="shrink-0">
        <Link href="/system/simulator/intelligence">
          {t("intelligence.settings.openSimulator")}
          <ArrowUpRightIcon data-icon="inline-end" />
        </Link>
      </Button>
    </div>
  );
}

export function IntelligenceSettingsPanel() {
  const { t } = useI18n();
  const { demo } = useApi();
  const canRead = useCan("config:read");
  const canWrite = useCan("config:write");
  const id = useId();

  const statusQuery = useIntelligenceStatus(canRead);
  const profilesQuery = useAiProfiles();
  const updateConfig = useUpdateIntelligenceConfig();
  const resetConfig = useResetIntelligenceConfig();

  const [draft, setDraft] = useState<IntelligenceDraft | null>(null);
  const [touched, setTouched] = useState<Set<DraftField>>(() => new Set());

  const status = statusQuery.data;

  // Merge untouched fields from polled server status while preserving local edits.
  useEffect(() => {
    if (!status) return;
    const serverDraft = statusToDraft(status);
    setDraft((prev) => (prev ? mergeUntouchedFields(prev, serverDraft, touched) : serverDraft));
  }, [status, touched]);

  const activeProfileId = draft?.advisorProfileId.trim() ?? "";
  const modelsQuery = useAiProfileModelsOfType(
    canRead && !demo && activeProfileId ? activeProfileId : null,
    "decision",
  );

  // Strip variants so autocomplete never inserts a `#variant` suffix rejected by the backend.
  const decisionModels = useMemo(() => {
    const raw = modelsQuery.isError ? [] : (modelsQuery.data?.models ?? []);
    return raw.map((m) => ({ ...m, variants: [] }));
  }, [modelsQuery.data, modelsQuery.isError]);

  const profileOptions = useMemo(() => {
    const enabled = (profilesQuery.data ?? []).filter((p) => p.enabled);
    const options = enabled.map((p) => ({
      value: p.id,
      label: p.name + (p.is_default ? t("ai.path.profileOptionDefaultSuffix") : ""),
    }));
    const savedId = status?.advisor.enabled ? status.advisor.profile_id : "";
    const keepIds = [savedId, activeProfileId].filter(Boolean);
    for (const keepId of keepIds) {
      if (!options.some((o) => o.value === keepId)) {
        const label =
          savedId === keepId && status?.advisor.profile_name
            ? status.advisor.profile_name
            : keepId;
        options.push({ value: keepId, label });
      }
    }
    return options;
  }, [profilesQuery.data, status, activeProfileId, t]);

  if (!canRead) return null;

  const title = (
    <span className="inline-flex flex-wrap items-center gap-2">
      <LayersIcon className="size-4 text-muted-foreground" aria-hidden="true" />
      {t("intelligence.settings.title")}
      {status && (
        <>
          <Badge variant={status.grouping.enabled ? "ok" : "secondary"}>
            {status.grouping.enabled
              ? t("intelligence.settings.statusEnabled")
              : t("intelligence.settings.statusDisabled")}
          </Badge>
          {status.source && (
            <Badge variant="outline" className="font-normal">
              {status.source === "stored"
                ? t("intelligence.settings.sourceStored")
                : t("intelligence.settings.sourceEnv")}
            </Badge>
          )}
        </>
      )}
    </span>
  );

  if (statusQuery.error && !status) {
    const unsupported = statusQuery.error instanceof ApiError && statusQuery.error.status === 404;
    return (
      <Section title={title} description={t("intelligence.settings.description")}>
        <Panel>
          <EmptyState
            title={unsupported ? t("intelligence.settings.unsupportedTitle") : t("kit.loadFailed")}
            action={
              unsupported ? undefined : (
                <Button variant="outline" onClick={() => void statusQuery.refetch()}>
                  <RefreshCwIcon data-icon="inline-start" />
                  {t("common.tryAgain")}
                </Button>
              )
            }
          >
            {unsupported ? t("intelligence.settings.unsupportedDesc") : statusQuery.error.message}
          </EmptyState>
        </Panel>
      </Section>
    );
  }

  if (!status || !draft) {
    return (
      <Section title={title} description={t("intelligence.settings.description")}>
        <Panel className="divide-y" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className="flex items-center gap-4 p-5">
              <Skeleton className="h-4" style={{ width: `${52 - i * 10}%` }} />
              <Skeleton className="ml-auto h-4 w-24" />
            </div>
          ))}
        </Panel>
      </Section>
    );
  }

  const serverDraft = statusToDraft(status);

  const patch = (next: Partial<IntelligenceDraft>) => {
    const keys = Object.keys(next) as DraftField[];
    setDraft((prev) => (prev ? { ...prev, ...next } : prev));
    setTouched((prev) => {
      const updated = new Set(prev);
      let changed = false;
      for (const key of keys) {
        const value = next[key];
        if (value === undefined) continue;
        const sameAsServer =
          typeof value === "boolean"
            ? value === serverDraft[key]
            : value.trim() === String(serverDraft[key]).trim();
        if (sameAsServer) {
          if (updated.delete(key)) changed = true;
        } else if (!updated.has(key)) {
          updated.add(key);
          changed = true;
        }
      }
      return changed ? updated : prev;
    });
  };

  const isFieldDirty = (field: DraftField) =>
    typeof draft[field] === "boolean"
      ? draft[field] !== serverDraft[field]
      : String(draft[field]).trim() !== String(serverDraft[field]).trim();

  const warningSec = parseWholeNumber(draft.warningSec, LIMITS.warningSec.min, LIMITS.warningSec.max);
  const highSec = parseWholeNumber(draft.highSec, LIMITS.highSec.min, LIMITS.highSec.max);
  const windowMin = parseWholeNumber(draft.windowMin, LIMITS.windowMin.min, LIMITS.windowMin.max);
  const persistenceSec = parseWholeNumber(
    draft.persistenceSec,
    LIMITS.persistenceSec.min,
    LIMITS.persistenceSec.max,
  );

  const warningError =
    warningSec === null
      ? t("intelligence.settings.errIntegerRange", LIMITS.warningSec)
      : undefined;
  const highError =
    highSec === null
      ? t("intelligence.settings.errIntegerRange", LIMITS.highSec)
      : undefined;
  const windowError =
    windowMin === null
      ? t("intelligence.settings.errIntegerRange", LIMITS.windowMin)
      : undefined;
  const persistenceError =
    persistenceSec === null
      ? t("intelligence.settings.errIntegerRange", LIMITS.persistenceSec)
      : undefined;

  const profileLoadError = profilesQuery.isError
    ? t("intelligence.settings.advisorProfilesFailed")
    : undefined;
  const profileMissing =
    profilesQuery.isSuccess &&
    Boolean(activeProfileId) &&
    !profilesQuery.data.some((p) => p.id === activeProfileId);
  const profileMissingError = profileMissing
    ? t("intelligence.settings.advisorProfileMissing")
    : undefined;
  const profileFieldError = profileLoadError ?? profileMissingError;

  const trimmedModel = draft.advisorModel.trim();
  const modelError = activeProfileId
    ? !trimmedModel
      ? t("intelligence.settings.advisorModelRequired")
      : trimmedModel.includes("#")
        ? t("intelligence.settings.advisorModelNoVariant")
        : !isModelRef(trimmedModel)
          ? t("intelligence.settings.advisorModelInvalid")
          : undefined
    : undefined;

  const isDirty = !draftsEqual(draft, serverDraft);
  const isValid =
    warningSec !== null &&
    highSec !== null &&
    windowMin !== null &&
    persistenceSec !== null &&
    !modelError;
  const isBusy = updateConfig.isPending || resetConfig.isPending;

  const modelHelp = () => {
    if (demo) return t("intelligence.settings.advisorModelsDemo");
    if (modelsQuery.isFetching || modelsQuery.isPending) {
      return t("intelligence.settings.advisorModelsLoading");
    }
    if (modelsQuery.isError) return t("intelligence.settings.advisorModelsFailed");
    if (!decisionModels.length) return t("intelligence.settings.advisorModelsEmpty");
    return t("intelligence.settings.advisorModelDesc");
  };

  const handleSave = () => {
    if (!canWrite || !isValid || !isDirty || isBusy) return;
    const payload: IntelligenceConfigInput = {
      enabled: draft.enabled,
      warning_hold_ms: isFieldDirty("warningSec")
        ? warningSec * 1000
        : status.grouping.warning_hold_ms,
      high_hold_ms: isFieldDirty("highSec")
        ? highSec * 1000
        : status.grouping.high_hold_ms,
      window_ms: isFieldDirty("windowMin")
        ? windowMin * 60_000
        : status.grouping.window_ms,
      persistence_ms: isFieldDirty("persistenceSec")
        ? persistenceSec * 1000
        : (status.grouping.persistence_ms ?? DEFAULT_PERSISTENCE_MS),
      advisor_profile_id: activeProfileId,
      advisor_model: activeProfileId ? trimmedModel : "",
    };
    updateConfig.mutate(payload, {
      onSuccess: (updated) => {
        setTouched(new Set());
        setDraft(statusToDraft(updated));
        toast.success(t("intelligence.settings.savedToast"));
      },
      onError: (err) => {
        toast.error(err.message || t("intelligence.settings.saveFailed"));
      },
    });
  };

  const handleReset = () => {
    if (!canWrite || isBusy) return;
    resetConfig.mutate(undefined, {
      onSuccess: (updated) => {
        setTouched(new Set());
        setDraft(statusToDraft(updated));
        toast.success(t("intelligence.settings.resetToast"));
      },
      onError: (err) => {
        toast.error(err.message || t("intelligence.settings.resetFailed"));
      },
    });
  };

  return (
    <Section title={title} description={t("intelligence.settings.description")}>
      <Panel className="overflow-hidden">
        <TopologyRow status={status} />
        <form
          noValidate
          className="flex flex-col gap-6 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            handleSave();
          }}
        >
          <SwitchField
            id={`${id}-enabled`}
            label={t("intelligence.settings.enableLabel")}
            description={t("intelligence.settings.enableDesc")}
            checked={draft.enabled}
            disabled={!canWrite || isBusy}
            onChange={(enabled) => patch({ enabled })}
          />

          <div className="flex flex-col gap-4 border-t pt-5">
            <div className="flex flex-col gap-0.5">
              <h3 className="text-sm font-medium">{t("intelligence.settings.timingsTitle")}</h3>
              <p className="text-sm text-muted-foreground">{t("intelligence.settings.timingsDesc")}</p>
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <TimingField
                id={`${id}-warning`}
                label={t("intelligence.settings.warningHoldLabel")}
                unit={t("intelligence.settings.unitSeconds")}
                value={draft.warningSec}
                onChange={(warningSec) => patch({ warningSec })}
                description={t("intelligence.settings.warningHoldDesc")}
                error={warningError}
                disabled={!canWrite || isBusy}
              />
              <TimingField
                id={`${id}-high`}
                label={t("intelligence.settings.highHoldLabel")}
                unit={t("intelligence.settings.unitSeconds")}
                value={draft.highSec}
                onChange={(highSec) => patch({ highSec })}
                description={t("intelligence.settings.highHoldDesc")}
                error={highError}
                disabled={!canWrite || isBusy}
              />
              <TimingField
                id={`${id}-window`}
                label={t("intelligence.settings.windowLabel")}
                unit={t("intelligence.settings.unitMinutes")}
                value={draft.windowMin}
                onChange={(windowMin) => patch({ windowMin })}
                description={t("intelligence.settings.windowDesc")}
                error={windowError}
                disabled={!canWrite || isBusy}
              />
              <TimingField
                id={`${id}-persistence`}
                label={t("intelligence.settings.persistenceLabel")}
                unit={t("intelligence.settings.unitSeconds")}
                value={draft.persistenceSec}
                onChange={(persistenceSec) => patch({ persistenceSec })}
                description={t("intelligence.settings.persistenceDesc")}
                error={persistenceError}
                disabled={!canWrite || isBusy}
              />
            </div>
          </div>

          <div className="flex flex-col gap-4 border-t pt-5">
            <div className="flex flex-col gap-0.5">
              <h3 className="text-sm font-medium">{t("intelligence.settings.advisorTitle")}</h3>
              <p className="text-sm text-muted-foreground">{t("intelligence.settings.advisorDesc")}</p>
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <Field data-invalid={Boolean(profileFieldError)} data-disabled={!canWrite || isBusy}>
                <FieldLabel htmlFor={`${id}-advisor-profile`}>
                  {t("intelligence.settings.advisorProfileLabel")}
                </FieldLabel>
                <Picker
                  id={`${id}-advisor-profile`}
                  value={draft.advisorProfileId}
                  none={t("intelligence.settings.advisorNone")}
                  options={profileOptions}
                  disabled={!canWrite || isBusy}
                  onChange={(profileId) =>
                    patch(
                      profileId
                        ? { advisorProfileId: profileId }
                        : { advisorProfileId: "", advisorModel: "" },
                    )
                  }
                />
                {profileFieldError ? (
                  <FieldError>{profileFieldError}</FieldError>
                ) : (
                  <FieldDescription>{t("intelligence.settings.advisorProfileDesc")}</FieldDescription>
                )}
              </Field>

              {activeProfileId && (
                <OpenCodeModelField
                  id={`${id}-advisor-model`}
                  label={t("intelligence.settings.advisorModelLabel")}
                  placeholder="provider/model"
                  value={draft.advisorModel}
                  onChange={(advisorModel) => patch({ advisorModel })}
                  models={decisionModels}
                  loading={!demo && (modelsQuery.isFetching || modelsQuery.isPending)}
                  loadError={!demo && modelsQuery.isError}
                  hasProfile={!demo}
                  noProfileLabel={t("intelligence.settings.advisorModelsDemo")}
                  description={modelHelp()}
                  error={modelError}
                  disabled={!canWrite || isBusy}
                />
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-5">
            {canWrite ? (
              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={!isDirty || !isValid || isBusy}>
                  {updateConfig.isPending && <Spinner data-icon="inline-start" />}
                  {t("intelligence.settings.save")}
                </Button>

                {status.source === "stored" && (
                  <AlertDialog>
                    <AlertDialogTrigger asChild>
                      <Button type="button" variant="outline" disabled={isBusy}>
                        {resetConfig.isPending ? (
                          <Spinner data-icon="inline-start" />
                        ) : (
                          <RotateCcwIcon data-icon="inline-start" />
                        )}
                        {t("intelligence.settings.reset")}
                      </Button>
                    </AlertDialogTrigger>
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>{t("intelligence.settings.resetTitle")}</AlertDialogTitle>
                        <AlertDialogDescription>
                          {t("intelligence.settings.resetDesc")}
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>{t("common.cancel")}</AlertDialogCancel>
                        <AlertDialogAction onClick={handleReset}>
                          {t("intelligence.settings.resetConfirm")}
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                )}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t("intelligence.settings.readOnlyNote")}
              </p>
            )}

            {status.updated_at_ms != null && (
              <p className="text-xs text-muted-foreground">
                {t("intelligence.settings.updatedLabel")} <TimeAgo ms={status.updated_at_ms} />
              </p>
            )}
          </div>
        </form>
      </Panel>
    </Section>
  );
}

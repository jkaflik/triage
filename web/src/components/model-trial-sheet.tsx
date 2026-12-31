import { CheckIcon, DownloadIcon, InfoIcon, RefreshCwIcon, SlidersHorizontalIcon } from "lucide-react";
import { Fragment, useEffect, useId, useState, type ReactNode } from "react";
import { CopyButton, Picker } from "@/components/kit";
import { OpenCodeModelField } from "@/components/opencode-autocomplete";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldTitle } from "@/components/ui/field";
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput, InputGroupText } from "@/components/ui/input-group";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { formatNumber } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import {
  BENCH_COMMAND, isModelRef, MAX_CONTEXT_TOKENS, MIN_CONTEXT_TOKENS, parseContextTokens, settingsJson, SETTINGS_FILE, SUGGESTED_CONTEXT_TOKENS,
  withActiveModel, type ModelTrial, type ModelType,
} from "@/lib/model-trial";
import { useAiProfiles, useAiProfileModelsOfType, useIntelligenceStatus } from "@/lib/queries";
import { useApi, useCan } from "@/lib/session";
import type { IntelligenceStatus } from "@/lib/types";

function download(json: string) {
  const url = URL.createObjectURL(new Blob([json], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = SETTINGS_FILE;
  document.body.append(link);
  link.click();
  link.remove();
  // Safari reads the blob after the click returns.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

const Note = ({ children }: { children: ReactNode }) => (
  <p className="flex items-start gap-2 text-sm text-muted-foreground">
    <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
    <span>{children}</span>
  </p>
);

/** The advisor that already runs on real alerts, so the reader does not have to look for it below. */
function ActiveModel({ status }: { status: IntelligenceStatus }) {
  const { t } = useI18n();
  const { enabled, model, profile_name } = status.advisor;
  return (
    <section className="flex flex-col gap-1 border-b bg-muted/40 px-6 py-5 max-sm:px-4">
      <h3 className="text-sm text-muted-foreground">{t("modelTrial.activeTitle")}</h3>
      {enabled ? (
        <>
          <p className="font-mono text-[0.9375rem] font-medium break-all" translate="no">{model}</p>
          <p className="text-sm text-muted-foreground">
            {profile_name && `${t("modelTrial.activeProfile", { name: profile_name })} `}
            {t("modelTrial.activeHelp")}
          </p>
        </>
      ) : (
        <p className="text-sm">{t("modelTrial.activeNone")}</p>
      )}
    </section>
  );
}

/** Mounted only while the sheet is open, so nothing is listed until someone asks for it. */
function ModelTrialForm({ value, onChange }: { value: ModelTrial; onChange: (next: ModelTrial) => void }) {
  const { locale, t, tp } = useI18n();
  const { demo } = useApi();
  const canList = useCan("config:read") && !demo;
  const id = useId();
  const [submitted, setSubmitted] = useState(false);
  const patch = (next: Partial<ModelTrial>) => onChange({ ...value, ...next });
  const status = useIntelligenceStatus().data;
  const active = status?.advisor.enabled ? status.advisor : undefined;
  useEffect(() => {
    if (active) onChange(withActiveModel(value, active.model, active.profile_id));
    // Only when the answer arrives: later edits belong to the reader.
  }, [active?.model, active?.profile_id]);

  const profilesQuery = useAiProfiles();
  // A disabled query can still contain cached results from before a scope change.
  const profiles = canList && !profilesQuery.isError ? (profilesQuery.data ?? []).filter((p) => p.enabled) : [];
  const profile = profiles.find((p) => p.id === value.profileId) ?? profiles.find((p) => p.is_default) ?? profiles[0];
  const modelsQuery = useAiProfileModelsOfType(profile?.id ?? null, value.modelType);
  const models = profile && !modelsQuery.isError ? modelsQuery.data?.models ?? [] : [];

  const model = value.models[value.modelType];
  const [ref, variant] = model.trim().split("#");
  const isUnlisted = isModelRef(model) && !models.some((m) => m.id === ref && (!variant || m.variants?.includes(variant)));
  const modelError = submitted && !isModelRef(model) ? t(model.trim() ? "modelTrial.modelInvalid" : "modelTrial.modelMissing") : undefined;
  const range = { min: MIN_CONTEXT_TOKENS, max: MAX_CONTEXT_TOKENS };
  const isTokensBad = parseContextTokens(value.contextTokens) === null;
  const suggested = formatNumber(SUGGESTED_CONTEXT_TOKENS, locale);

  const json = settingsJson(value);
  const save = () => {
    setSubmitted(true);
    if (!json) {
      document.getElementById(`${id}-${isModelRef(model) ? "tokens" : "model"}`)?.focus();
      return;
    }
    download(json);
    patch({ downloaded: json });
  };

  const discovery = () => {
    if (demo) return t("modelTrial.demo");
    if (!canList) return t("modelTrial.noPermission");
    if (profilesQuery.isFetching || profilesQuery.isPending) return t("modelTrial.profilesLoading");
    if (profilesQuery.isError) return t("modelTrial.profilesFailed");
    if (!profile) return t(profilesQuery.data?.length ? "ai.path.noProfilesEnabled" : "ai.path.noProfilesConfigured") + ` ${t("modelTrial.typeInstead")}`;
    if (modelsQuery.isFetching || modelsQuery.isPending) return t("modelTrial.modelsLoading");
    if (modelsQuery.isError) return t("modelTrial.modelsFailed");
    if (!models.length) return t(value.modelType === "decision" ? "modelTrial.noDecisionModels" : "modelTrial.noChatModels");
    if (isUnlisted) return t("modelTrial.unlisted");
    const providers = new Set(models.map((m) => m.provider_id || m.id.split("/", 1)[0])).size;
    return t("modelTrial.listed", {
      models: tp(models.length, { one: "modelTrial.modelsOne", few: "modelTrial.modelsFew", many: "modelTrial.modelsMany" }),
      providers: tp(providers, { one: "modelTrial.providersOne", few: "modelTrial.providersFew", many: "modelTrial.providersMany" }),
    });
  };
  const failed = !canList ? null : profilesQuery.isError ? profilesQuery : profile && modelsQuery.isError ? modelsQuery : null;

  return (
    // Not a form: Enter in the model field confirms the text and must not start a download.
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto overscroll-contain">
      {status && <ActiveModel status={status} />}
      <FieldGroup className="px-6 py-6 max-sm:px-4">
        {profiles.length > 0 && (
          <Field>
            <FieldLabel htmlFor={`${id}-profile`}>{t("ai.path.profileLabel")}</FieldLabel>
            <Picker
              id={`${id}-profile`}
              className="max-sm:data-[size=default]:h-11"
              value={profile?.id ?? ""}
              options={profiles.map((p) => ({ value: p.id, label: p.name + (p.is_default ? t("ai.path.profileOptionDefaultSuffix") : "") }))}
              onChange={(profileId) => patch({ profileId })}
            />
            <FieldDescription>{t("modelTrial.profileHelp")}</FieldDescription>
          </Field>
        )}
        <Field>
          <FieldTitle id={`${id}-type`}>{t("modelTrial.type")}</FieldTitle>
          <ToggleGroup
            type="single"
            variant="outline"
            className="bg-card"
            aria-labelledby={`${id}-type`}
            aria-describedby={`${id}-type-help`}
            value={value.modelType}
            onValueChange={(v) => {
              if (!v) return;
              setSubmitted(false);
              patch({ modelType: v as ModelType });
            }}
          >
            <ToggleGroupItem value="chat" className="flex-1 max-sm:h-11">{t("modelTrial.typeChat")}</ToggleGroupItem>
            <ToggleGroupItem value="decision" className="flex-1 max-sm:h-11">{t("modelTrial.typeDecision")}</ToggleGroupItem>
          </ToggleGroup>
          <FieldDescription id={`${id}-type-help`}>{t(value.modelType === "chat" ? "modelTrial.typeChatHelp" : "modelTrial.typeDecisionHelp")}</FieldDescription>
        </Field>
        <div className="flex flex-col gap-2">
          <OpenCodeModelField
            id={`${id}-model`}
            label={t("modelTrial.model")}
            placeholder="provider/model"
            value={model}
            onChange={(next) => patch({ models: { ...value.models, [value.modelType]: next } })}
            models={models}
            loading={canList && (profilesQuery.isFetching || modelsQuery.isFetching)}
            loadError={Boolean(failed)}
            hasProfile={Boolean(profile)}
            noProfileLabel={discovery()}
            error={modelError}
            description={failed ? undefined : discovery()}
          />
          {failed && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-md border px-3 py-2 text-sm">
              <p className="min-w-0 flex-1 basis-52 break-words">
                {t(failed === profilesQuery ? "modelTrial.profilesFailed" : "modelTrial.modelsFailed")} <span className="text-muted-foreground">{failed.error?.message}</span>
              </p>
              <Button type="button" variant="outline" size="sm" className="max-sm:h-10" disabled={failed.isFetching} onClick={() => void failed.refetch()}>
                {failed.isFetching ? <Spinner data-icon="inline-start" /> : <RefreshCwIcon data-icon="inline-start" />}
                {t("common.tryAgain")}
              </Button>
            </div>
          )}
        </div>
        <Field data-invalid={isTokensBad}>
          <FieldLabel htmlFor={`${id}-tokens`}>{t("modelTrial.context")}</FieldLabel>
          <InputGroup className="bg-card max-sm:h-11">
            <InputGroupInput
              id={`${id}-tokens`}
              name="context_tokens"
              inputMode="numeric"
              autoComplete="off"
              className="tabular-nums"
              value={value.contextTokens}
              aria-invalid={isTokensBad}
              aria-describedby={`${id}-tokens-help`}
              onChange={(e) => patch({ contextTokens: e.target.value })}
            />
            <InputGroupAddon align="inline-end">
              <InputGroupText>{t("modelTrial.tokens")}</InputGroupText>
              {value.contextTokens.trim() !== String(SUGGESTED_CONTEXT_TOKENS) && (
                <InputGroupButton variant="secondary" className="max-sm:h-10" onClick={() => patch({ contextTokens: String(SUGGESTED_CONTEXT_TOKENS) })}>
                  {t("modelTrial.useSuggested", { count: suggested })}
                </InputGroupButton>
              )}
            </InputGroupAddon>
          </InputGroup>
          {isTokensBad ? (
            <FieldError id={`${id}-tokens-help`}>{t("modelTrial.contextInvalid", range)}</FieldError>
          ) : (
            <FieldDescription id={`${id}-tokens-help`}>{t("modelTrial.contextHelp", { ...range, suggested })}</FieldDescription>
          )}
        </Field>
      </FieldGroup>

      <section aria-labelledby={`${id}-run`} className="flex flex-1 flex-col gap-5 border-t bg-muted/40 px-6 py-6 max-sm:px-4">
        <h3 id={`${id}-run`} className="font-semibold">{t("modelTrial.runTitle")}</h3>
        <ol className="flex flex-col gap-5 text-sm">
          <li className="flex flex-col items-start gap-2.5">
            <p>{t("modelTrial.stepDownload")}</p>
            <Button type="button" className="max-sm:h-11 max-sm:w-full" onClick={save}>
              <DownloadIcon data-icon="inline-start" />
              {t("modelTrial.download", { file: SETTINGS_FILE })}
            </Button>
            <p role="status" className="flex items-start gap-2 text-muted-foreground empty:hidden">
              {value.downloaded && json && (
                <>
                  {value.downloaded === json ? <CheckIcon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden="true" /> : <InfoIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />}
                  <span>{t(value.downloaded === json ? "modelTrial.downloaded" : "modelTrial.downloadStale", { file: SETTINGS_FILE })}</span>
                </>
              )}
            </p>
          </li>
          <li className="flex flex-col gap-2.5">
            <p>{t("modelTrial.stepRun")}</p>
            <div className="flex items-start gap-2 rounded-md border bg-card py-2 pr-2 pl-3">
              <code translate="no" className="min-w-0 flex-1 py-0.5 font-mono text-[0.8125rem]/5 break-words select-all">
                {/* Lines break between words only, never inside a flag. */}
                {BENCH_COMMAND.split(" ").map((word, i) => (
                  <Fragment key={i}>
                    {i > 0 && " "}
                    <span className="whitespace-nowrap">{word}</span>
                  </Fragment>
                ))}
              </code>
              <CopyButton text={BENCH_COMMAND} label={t("modelTrial.copyCommand")} className="max-sm:size-10" />
            </div>
          </li>
        </ol>
        <div className="flex flex-col gap-2.5">
          <Note>{t("modelTrial.noteLocal")}</Note>
          <Note>{t("modelTrial.noteData")}</Note>
        </div>
      </section>
    </div>
  );
}

/** Settings live in the page, so closing the sheet or changing the scenario keeps them. */
export function ModelTrialSheet({ value, onChange }: { value: ModelTrial; onChange: (next: ModelTrial) => void }) {
  const { t } = useI18n();
  return (
    <Sheet>
      <SheetTrigger asChild>
        <Button variant="outline" className="max-sm:h-10">
          <SlidersHorizontalIcon data-icon="inline-start" />
          {t("modelTrial.open")}
        </Button>
      </SheetTrigger>
      <SheetContent className="gap-0">
        <SheetHeader className="border-b px-6 py-5 pr-12 max-sm:px-4">
          <SheetTitle className="text-lg">{t("modelTrial.title")}</SheetTitle>
          <SheetDescription>{t("modelTrial.description")}</SheetDescription>
        </SheetHeader>
        <ModelTrialForm value={value} onChange={onChange} />
      </SheetContent>
    </Sheet>
  );
}

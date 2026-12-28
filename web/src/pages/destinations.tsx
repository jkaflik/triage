import { cn } from "cn";
import {
  BellRingIcon,
  ChevronRightIcon,
  Loader2Icon,
  MessageSquareTextIcon,
  PlusIcon,
  RefreshCwIcon,
  SendIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { EditSheet, SwitchField, TextField } from "@/components/forms";
import { TimeAgo } from "@/components/incident-badges";
import { CommandButton, ConfirmButton, CopyButton, EmptyState, Facts, Loaded, Page, PageHeader, Panel, Picker, Section } from "@/components/kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import {
  DEFAULT_MODEM_PORT,
  MAX_POLL_INTERVAL_SEC,
  MIKROTIK_DEFAULT_USERNAME,
  MIN_POLL_INTERVAL_SEC,
  SMS_MODES,
  buildDestinationCreateBody,
  buildDestinationToggleBody,
  buildDestinationUpdateBody,
  buildMikrotikPermissionCommands,
  buildMikrotikProbeInput,
  buildMikrotikProvisionInput,
  buildSmsTestHttpBody,
  destinationIdFor,
  draftFromDestination,
  emptyMikrotikProvisionForm,
  emptySmsDraft,
  isDestinationGuarded,
  isValidPhone,
  mikrotikDetectedPorts,
  mikrotikProbeWarnings,
  mikrotikProvisionErrorKey,
  mikrotikWarningKey,
  modeMeta,
  pathsReferencingDestination,
  smsEndpointSummary,
  smsModeFields,
  validateMikrotikProvision,
  validateSmsDraft,
  type MikrotikProvisionErrorField,
  type MikrotikProvisionForm,
  type MikrotikSavedDestination,
  type SmsFormDraft,
  type SmsValidationErrors,
} from "@/lib/destinations";
import { deliveryLabel, listOf } from "@/lib/format";
import { ApiError } from "@/lib/http";
import type { TranslationKey } from "@/lib/i18n";
import { useI18n } from "@/lib/i18n";
import {
  probeMikrotikRouter,
  provisionMikrotikRouter,
  useCommand,
  useDestinations,
  useDevices,
  useDirectory,
  usePaths,
  useSmsStatus,
} from "@/lib/queries";
import { useApi } from "@/lib/session";
import type {
  Destination,
  DestinationTestResult,
  Device,
  MikrotikProbeInput,
  MikrotikProbeResult,
  MikrotikProvisionInput,
  MikrotikProvisionResult,
  SmsGatewayMode,
} from "@/lib/types";

function smsErrorText(t: ReturnType<typeof useI18n>["t"], field: keyof SmsValidationErrors, code?: string): string | undefined {
  if (!code) return undefined;
  switch (`${field}:${code}`) {
    case "name:required":
      return t("destinations.errorNameRequired");
    case "name:taken":
      return t("destinations.errorNameTaken");
    case "name:invalid":
      return t("destinations.errorNameInvalid");
    case "gateway_url:required":
      return t("destinations.errorGatewayRequired");
    case "gateway_url:invalid":
      return t("destinations.errorGatewayInvalid");
    case "test_redirect_phone:invalid":
    case "from_number:invalid":
      return t("destinations.errorPhoneInvalid");
    case "test_prefix:required":
      return t("destinations.errorTestPrefixRequired");
    case "auth_username:required":
      return t("destinations.errorUsernameRequired");
    case "auth_secret:required":
      return t("destinations.errorSecretRequired");
    case "auth_secret:context_changed":
      return t("destinations.errorSecretContext");
    case "auth_header:required":
      return t("destinations.errorAuthHeaderRequired");
    case "from_number:required":
      return t("destinations.errorFromNumberRequired");
    case "device_path:required":
      return t("destinations.errorDevicePathRequired");
    case "baud_rate:invalid":
      return t("destinations.errorBaudInvalid");
    case "modem_port:invalid":
      return t("destinations.errorModemPortInvalid");
    case "poll_interval_sec:invalid":
      return t("destinations.errorPollIntervalInvalid");
    default:
      return t("destinations.errorInvalid");
  }
}

function mikrotikProvisionErrorText(
  t: ReturnType<typeof useI18n>["t"],
  field: MikrotikProvisionErrorField,
  code?: string,
): string | undefined {
  if (!code) return undefined;
  switch (`${field}:${code}`) {
    case "gateway_url:required":
      return t("destinations.errorGatewayRequired");
    case "gateway_url:invalid":
      return t("destinations.errorGatewayInvalid");
    case "admin_username:required":
      return t("destinations.errorRouterAdminUsernameRequired");
    case "admin_username:invalid":
      return t("destinations.errorRouterAdminUsernameInvalid");
    case "admin_password:required":
      return t("destinations.errorRouterAdminPasswordRequired");
    case "admin_password:invalid":
      return t("destinations.errorRouterAdminPasswordInvalid");
    case "password:invalid":
      return t("destinations.errorRouterPasswordInvalid");
    case "username:invalid":
      return t("destinations.errorRouterUsernameInvalid");
    case "username:same_as_admin":
      return t("destinations.errorRouterUsernameSameAsAdmin");
    case "group_name:invalid":
      return t("destinations.errorRouterGroupInvalid");
    case "group_name:reserved":
      return t("destinations.errorRouterGroupReserved");
    case "allowed_address:invalid":
      return t("destinations.errorMikrotikAllowedAddressInvalid");
    case "modem_port:invalid":
      return t("destinations.errorModemPortInvalid");
    default:
      return t("destinations.errorInvalid");
  }
}

function ModeBadge({ mode }: { mode: SmsGatewayMode }) {
  const { t } = useI18n();
  return <Badge variant="secondary">{t(modeMeta(mode).labelKey)}</Badge>;
}

function GuardrailBadge({ guarded }: { guarded: boolean }) {
  const { t } = useI18n();
  return guarded ? (
    <Badge variant="ok">
      <ShieldCheckIcon />
      {t("destinations.guarded")}
    </Badge>
  ) : (
    <Badge variant="critical">
      <TriangleAlertIcon />
      {t("destinations.unguarded")}
    </Badge>
  );
}

export interface SmsModeFieldsProps {
  draft: SmsFormDraft;
  onChange: (draft: SmsFormDraft) => void;
  errors?: SmsValidationErrors;
  showErrors?: boolean;
  savedDestination?: MikrotikSavedDestination | null;
  probeMikrotik?: (input: MikrotikProbeInput) => Promise<MikrotikProbeResult>;
  provisionMikrotik?: (input: MikrotikProvisionInput) => Promise<MikrotikProvisionResult>;
  onProvisionPendingChange?: (pending: boolean) => void;
}

/** Mode-specific destination fields. Exported for component tests. */
export function SmsModeFields(props: SmsModeFieldsProps) {
  return props.draft.mode === "mikrotik_routeros" ? <MikrotikSmsFields {...props} /> : <StandardSmsModeFields {...props} />;
}

function StandardSmsModeFields({
  draft,
  onChange,
  errors = {},
  showErrors = false,
}: SmsModeFieldsProps) {
  const { t } = useI18n();
  const fields = smsModeFields(draft.mode);
  const patch = (partial: Partial<SmsFormDraft>) => onChange({ ...draft, ...partial });
  const err = (field: keyof SmsValidationErrors) => (showErrors ? smsErrorText(t, field, errors[field]) : undefined);
  const canClearSecret = draft.has_auth_secret && draft.mode !== "mikrotik_routeros";
  const hiddenSecret = !fields.authSecret && canClearSecret ? (
    <div className="flex flex-col gap-3 rounded-lg border border-dashed bg-muted/30 p-4">
      <p className="text-sm text-muted-foreground">{t("destinations.secretModeHidden")}</p>
      <SwitchField
        id="sms-clear-secret"
        label={t("destinations.clearSecret")}
        description={t("destinations.clearSecretDesc")}
        checked={draft.clear_auth_secret}
        onChange={(clear_auth_secret) => patch({ clear_auth_secret, ...(clear_auth_secret ? { auth_secret: "" } : {}) })}
      />
    </div>
  ) : null;

  if (fields.simulationNote) {
    return (
      <div className="flex flex-col gap-5">
        <div className="rounded-lg border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
          {t("destinations.mockNote")}
        </div>
        {hiddenSecret}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      {fields.gatewayUrl && (
        <TextField
          id="sms-gateway-url"
          label={draft.mode === "twilio" ? t("destinations.apiBaseUrl") : t("destinations.gatewayUrl")}
          type="url"
          inputMode="url"
          placeholder={
            draft.mode === "twilio"
              ? "https://api.twilio.com"
              : draft.mode === "android_sms_gateway"
                ? "http://192.0.2.50:8080"
                : "http://192.0.2.1"
          }
          value={draft.gateway_url}
          onChange={(gateway_url) => patch({ gateway_url })}
          error={err("gateway_url")}
          description={
            draft.mode === "twilio"
              ? t("destinations.apiBaseUrlDesc")
              : draft.mode === "mikrotik_routeros"
                ? t("destinations.gatewayUrlMikrotikDesc")
                : t("destinations.gatewayUrlDesc")
          }
        />
      )}
      {fields.authHeader && (
        <Field data-invalid={Boolean(showErrors && errors.auth_header)}>
          <FieldLabel htmlFor="sms-auth-header">{t("destinations.authHeader")}</FieldLabel>
          <Picker
            id="sms-auth-header"
            value={draft.auth_header || "Authorization"}
            options={[
              { value: "Authorization", label: "Authorization" },
              { value: "X-API-Key", label: "X-API-Key" },
              ...(!["Authorization", "X-API-Key"].includes(draft.auth_header) && draft.auth_header
                ? [{ value: draft.auth_header, label: draft.auth_header }]
                : []),
            ]}
            onChange={(auth_header) => patch({ auth_header })}
          />
          {err("auth_header") ? (
            <FieldError>{err("auth_header")}</FieldError>
          ) : (
            <FieldDescription>{t("destinations.authHeaderDesc")}</FieldDescription>
          )}
        </Field>
      )}
      {fields.authUsername && (
        <TextField
          id="sms-auth-username"
          label={draft.mode === "twilio" ? t("destinations.accountSid") : t("destinations.authUsername")}
          autoComplete="off"
          value={draft.auth_username}
          onChange={(auth_username) => patch({ auth_username })}
          error={err("auth_username")}
          description={
            draft.mode === "twilio"
              ? t("destinations.accountSidDesc")
              : draft.mode === "http_json"
                ? t("destinations.authUsernameOptionalDesc")
                : undefined
          }
        />
      )}
      {fields.authSecret && (
        <>
          <TextField
            id="sms-auth-secret"
            label={draft.mode === "twilio" ? t("destinations.authToken") : t("destinations.authSecret")}
            type="password"
            autoComplete="new-password"
            placeholder={draft.has_auth_secret && !draft.clear_auth_secret ? "••••••••" : undefined}
            disabled={draft.clear_auth_secret}
            value={draft.auth_secret}
            onChange={(auth_secret) => patch({ auth_secret })}
            error={err("auth_secret")}
            description={
              draft.has_auth_secret && !draft.clear_auth_secret
                ? t("destinations.secretSaved")
                : draft.mode === "twilio"
                  ? t("destinations.authTokenDesc")
                  : t("destinations.authSecretDesc")
            }
          />
          {canClearSecret && (
            <SwitchField
              id="sms-clear-secret"
              label={t("destinations.clearSecret")}
              description={t("destinations.clearSecretDesc")}
              checked={draft.clear_auth_secret}
              onChange={(clear_auth_secret) => patch({ clear_auth_secret, ...(clear_auth_secret ? { auth_secret: "" } : {}) })}
            />
          )}
        </>
      )}
      {fields.fromNumber && (
        <TextField
          id="sms-from-number"
          label={t("destinations.fromNumber")}
          type="tel"
          inputMode="tel"
          placeholder="+15550100"
          value={draft.from_number}
          onChange={(from_number) => patch({ from_number })}
          error={err("from_number")}
          description={t("destinations.fromNumberDesc")}
        />
      )}
      {fields.modemPort && (
        <TextField
          id="sms-modem-port"
          label={t("destinations.modemPort")}
          mono
          placeholder={DEFAULT_MODEM_PORT}
          value={draft.modem_port}
          onChange={(modem_port) => patch({ modem_port })}
          error={err("modem_port")}
          description={t("destinations.modemPortDesc")}
        />
      )}
      {fields.deliveryReport && (
        <SwitchField
          id="sms-request-delivery-report"
          label={t("destinations.requestDeliveryReport")}
          description={t("destinations.requestDeliveryReportDesc")}
          checked={draft.request_delivery_report}
          onChange={(request_delivery_report) => patch({ request_delivery_report })}
        />
      )}
      {fields.inboxPolling && (
        <>
          <SwitchField
            id="sms-poll-inbox"
            label={t("destinations.pollInbox")}
            description={t("destinations.pollInboxDesc")}
            checked={draft.poll_inbox}
            onChange={(poll_inbox) => patch({ poll_inbox })}
          />
          {draft.poll_inbox && (
            <Field data-invalid={Boolean(showErrors && errors.poll_interval_sec)}>
              <FieldLabel htmlFor="sms-poll-interval">{t("destinations.pollIntervalSec")}</FieldLabel>
              <Input
                id="sms-poll-interval"
                type="number"
                inputMode="numeric"
                min={MIN_POLL_INTERVAL_SEC}
                max={MAX_POLL_INTERVAL_SEC}
                step={1}
                className="bg-card tabular-nums"
                aria-invalid={Boolean(showErrors && errors.poll_interval_sec)}
                value={draft.poll_interval_sec || ""}
                onChange={(e) => patch({ poll_interval_sec: e.target.value === "" ? 0 : Number(e.target.value) })}
              />
              {err("poll_interval_sec") ? (
                <FieldError>{err("poll_interval_sec")}</FieldError>
              ) : (
                <FieldDescription>{t("destinations.pollIntervalSecDesc")}</FieldDescription>
              )}
            </Field>
          )}
          <p className="rounded-lg border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
            {t("destinations.mikrotikGsm7Note")}
          </p>
        </>
      )}
      {fields.devicePath && (
        <div className="grid gap-5 sm:grid-cols-2">
          <TextField
            id="sms-device-path"
            label={t("destinations.devicePath")}
            mono
            placeholder="/dev/ttyUSB2"
            value={draft.device_path}
            onChange={(device_path) => patch({ device_path })}
            error={err("device_path")}
            description={t("destinations.devicePathDesc")}
          />
          <Field data-invalid={Boolean(showErrors && errors.baud_rate)}>
            <FieldLabel htmlFor="sms-baud-rate">{t("destinations.baudRate")}</FieldLabel>
            <Input
              id="sms-baud-rate"
              type="number"
              inputMode="numeric"
              min={1}
              step={1}
              className="bg-card tabular-nums"
              aria-invalid={Boolean(showErrors && errors.baud_rate)}
              value={draft.baud_rate || ""}
              onChange={(e) => patch({ baud_rate: e.target.value === "" ? 0 : Number(e.target.value) })}
            />
            {err("baud_rate") ? <FieldError>{err("baud_rate")}</FieldError> : <FieldDescription>{t("destinations.baudRateDesc")}</FieldDescription>}
          </Field>
        </div>
      )}
      {hiddenSecret}
    </div>
  );
}

function MikrotikWarningList({ warnings }: { warnings: string[] }) {
  const { t } = useI18n();
  if (warnings.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1.5">
      {warnings.map((code, index) => {
        const key = mikrotikWarningKey(code);
        return (
          <li key={`${code}-${index}`} className="flex items-start gap-2 text-sm text-warning">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span>{key ? t(key) : code}</span>
          </li>
        );
      })}
    </ul>
  );
}

function MikrotikPermissionsCard({ username, port }: { username: string; port: string }) {
  const { t } = useI18n();
  const commands = buildMikrotikPermissionCommands(username, port);
  const policies: [string, TranslationKey][] = [
    ["read", "destinations.mikrotikPermissionRead"],
    ["write", "destinations.mikrotikPermissionWrite"],
    ["test", "destinations.mikrotikPermissionTest"],
    ["api", "destinations.mikrotikPermissionApi"],
    ["rest-api", "destinations.mikrotikPermissionRestApi"],
  ];
  return (
    <div className="flex flex-col gap-3.5 rounded-lg border bg-muted/20 p-4">
      <div className="flex items-start gap-2.5">
        <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden="true" />
        <div className="flex flex-col gap-1">
          <p className="text-sm font-medium">{t("destinations.mikrotikPermissionsTitle")}</p>
          <p className="text-sm text-muted-foreground">{t("destinations.mikrotikPermissionsDesc")}</p>
        </div>
      </div>
      <ul className="grid gap-2 text-sm sm:grid-cols-2">
        {policies.map(([policy, key]) => (
          <li key={policy} className="flex items-start gap-2">
            <code className="mt-0.5 shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{policy}</code>
            <span className="text-muted-foreground">{t(key)}</span>
          </li>
        ))}
      </ul>
      <div className="overflow-hidden rounded-md border bg-card">
        <div className="flex items-center justify-between gap-2 border-b bg-muted/40 px-3 py-1.5">
          <span className="text-xs font-medium text-muted-foreground">
            {t("destinations.mikrotikPermissionsCommandsLabel")}
          </span>
          <CopyButton text={commands} label={t("destinations.mikrotikCopyCommands")} />
        </div>
        <pre className="px-3 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words">
          {commands}
        </pre>
      </div>
      <p className="text-xs text-muted-foreground">{t("destinations.mikrotikPermissionsHint")}</p>
    </div>
  );
}

function MikrotikProbeResultView({ result, warnings }: { result: MikrotikProbeResult; warnings: string[] }) {
  const { t } = useI18n();
  if (!result.ok) {
    return (
      <div role="status" className="flex flex-col gap-1 rounded-md border border-critical/40 bg-critical/10 p-3 text-sm">
        <p className="font-medium text-critical">{t("destinations.mikrotikProbeFailed")}</p>
        <p className="text-muted-foreground">{result.error || t("destinations.mikrotikProbeFailedHint")}</p>
      </div>
    );
  }
  const onOff = (value: boolean) => (value ? t("destinations.mikrotikStateOn") : t("destinations.mikrotikStateOff"));
  const facts: [ReactNode, ReactNode][] = [
    [
      t("destinations.mikrotikRouterosVersion"),
      <span className="font-mono text-xs">{result.routeros_version || t("destinations.mikrotikUnknown")}</span>,
    ],
    [
      t("destinations.mikrotikLteInterfaces"),
      <span className="font-mono text-xs">
        {result.lte_ports.length > 0 ? result.lte_ports.join(", ") : t("destinations.mikrotikNone")}
      </span>,
    ],
    [
      t("destinations.mikrotikToolSmsPort"),
      <span className="font-mono text-xs">{result.sms_port || t("destinations.mikrotikUnknown")}</span>,
    ],
    [t("destinations.mikrotikSmsReceive"), onOff(result.sms_receive_enabled)],
    [t("destinations.mikrotikSmsPolling"), onOff(result.sms_polling_enabled)],
    [t("destinations.mikrotikSmsAutoErase"), onOff(result.sms_auto_erase)],
  ];
  if (result.sms_status) {
    facts.push([t("destinations.mikrotikSmsStatus"), result.sms_status]);
  }
  return (
    <div role="status" className="flex flex-col gap-3 rounded-md border bg-card p-3.5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant="ok">
          <ShieldCheckIcon />
          {t("destinations.mikrotikProbeConnected")}
        </Badge>
        <span className="font-medium">{t("destinations.mikrotikProbeResultTitle")}</span>
      </div>
      <Facts items={facts} />
      <MikrotikWarningList warnings={warnings} />
    </div>
  );
}

function MikrotikProvisionPasswordNote({
  password,
  notApplied,
}: {
  password: string;
  notApplied: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span>
        {t(
          notApplied
            ? "destinations.mikrotikProvisionPasswordNotApplied"
            : "destinations.mikrotikProvisionPasswordFilled",
        )}
      </span>
      <CopyButton text={password} label={t("destinations.mikrotikCopyPassword")} />
    </div>
  );
}

function MikrotikSmsFields({
  draft,
  onChange,
  errors = {},
  showErrors = false,
  savedDestination = null,
  probeMikrotik,
  provisionMikrotik,
  onProvisionPendingChange,
}: SmsModeFieldsProps) {
  const { t } = useI18n();
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const [probeResult, setProbeResult] = useState<MikrotikProbeResult | null>(null);
  const [probeError, setProbeError] = useState("");
  const [probePending, setProbePending] = useState(false);
  const probeSeqRef = useRef(0);
  const [provisionForm, setProvisionForm] = useState<MikrotikProvisionForm>(() => emptyMikrotikProvisionForm(draft));
  const [provisionAttempted, setProvisionAttempted] = useState(false);
  const [provisionPending, setProvisionPending] = useState(false);
  const provisionSeqRef = useRef(0);
  const [provisionResult, setProvisionResult] = useState<MikrotikProvisionResult | null>(null);
  const [provisionError, setProvisionError] = useState("");
  const [provisionUncertain, setProvisionUncertain] = useState(false);
  const [provisionContextChanged, setProvisionContextChanged] = useState(false);

  useEffect(
    () => () => {
      probeSeqRef.current += 1;
      provisionSeqRef.current += 1;
    },
    [],
  );

  const probeInput = buildMikrotikProbeInput(draft, savedDestination);
  const canProbe = Boolean(probeMikrotik && probeInput && !probePending);
  const patch = (partial: Partial<SmsFormDraft>) => {
    if (
      (partial.gateway_url !== undefined && partial.gateway_url !== draft.gateway_url) ||
      (partial.auth_username !== undefined && partial.auth_username !== draft.auth_username) ||
      (partial.auth_secret !== undefined && partial.auth_secret !== draft.auth_secret)
    ) {
      probeSeqRef.current += 1;
      setProbePending(false);
      setProbeResult(null);
      setProbeError("");
    }
    onChange({ ...draft, ...partial });
  };
  const runProbe = (override?: MikrotikProbeInput) => {
    if (!probeMikrotik) return;
    const input = override ?? buildMikrotikProbeInput(draft, savedDestination);
    if (!input) return;
    probeSeqRef.current += 1;
    const seq = probeSeqRef.current;
    setProbePending(true);
    setProbeError("");
    setProbeResult(null);
    void probeMikrotik(input)
      .then((result) => {
        if (probeSeqRef.current !== seq) return;
        setProbeResult(result);
      })
      .catch((err: unknown) => {
        if (probeSeqRef.current !== seq) return;
        setProbeError(err instanceof Error && err.message ? err.message : t("destinations.mikrotikProbeFailed"));
      })
      .finally(() => {
        if (probeSeqRef.current === seq) setProbePending(false);
      });
  };

  const provisionErrors = validateMikrotikProvision(draft, provisionForm);
  const patchProvision = (partial: Partial<MikrotikProvisionForm>) =>
    setProvisionForm((previous) => ({ ...previous, ...partial }));
  const runProvision = () => {
    if (!provisionMikrotik) return;
    setProvisionAttempted(true);
    if (Object.keys(provisionErrors).length > 0) return;
    const input = buildMikrotikProvisionInput(draft, provisionForm);
    const enteredPassword = input.password;
    provisionSeqRef.current += 1;
    const seq = provisionSeqRef.current;
    setProvisionPending(true);
    onProvisionPendingChange?.(true);
    setProvisionError("");
    setProvisionUncertain(false);
    setProvisionContextChanged(false);
    setProvisionResult(null);
    void provisionMikrotik(input)
      .then((result) => {
        if (provisionSeqRef.current !== seq) return;
        setProvisionResult(result);
        const appliedUsername = result.username || input.username;
        const appliedPassword =
          result.password || (result.ok || result.user_created || result.user_updated ? enteredPassword : "");
        if (result.ok || result.user_created || result.user_updated) {
          const latestDraft = draftRef.current;
          const sameContext =
            latestDraft.mode === "mikrotik_routeros" &&
            latestDraft.gateway_url.trim() === input.gateway_url &&
            latestDraft.auth_username.trim() === draft.auth_username.trim() &&
            latestDraft.auth_secret === draft.auth_secret;
          if (!sameContext) {
            setProvisionContextChanged(true);
            return;
          }
          const nextDraft: SmsFormDraft = {
            ...latestDraft,
            auth_username: appliedUsername,
            clear_auth_secret: false,
            ...(appliedPassword ? { auth_secret: appliedPassword } : {}),
          };
          probeSeqRef.current += 1;
          setProbePending(false);
          setProbeResult(null);
          setProbeError("");
          onChange(nextDraft);
          if (result.ok && appliedPassword) {
            runProbe({
              gateway_url: nextDraft.gateway_url.trim(),
              auth_username: appliedUsername,
              auth_secret: appliedPassword,
              modem_port: nextDraft.modem_port.trim() || DEFAULT_MODEM_PORT,
            });
          }
        }
      })
      .catch((err: unknown) => {
        if (provisionSeqRef.current !== seq) return;
        setProvisionResult(null);
        setProvisionUncertain(
          !(err instanceof ApiError) || err.status === 0 || err.status === 502 || err.status === 504,
        );
        setProvisionError(
          err instanceof Error && err.message ? err.message : t("destinations.mikrotikProvisionFailed"),
        );
      })
      .finally(() => {
        if (provisionSeqRef.current !== seq) return;
        setProvisionPending(false);
        onProvisionPendingChange?.(false);
        // The admin password is transient: clear it once the attempt finishes.
        setProvisionForm((previous) => ({ ...previous, admin_password: "" }));
        setProvisionAttempted(false);
      });
  };

  const detectedPorts = mikrotikDetectedPorts(probeResult);
  const probeWarnings = probeResult ? mikrotikProbeWarnings(probeResult, draft.modem_port) : [];
  const savedSecretHint = draft.has_auth_secret && !draft.clear_auth_secret;
  const provisionFieldError = (field: MikrotikProvisionErrorField) =>
    provisionAttempted ? mikrotikProvisionErrorText(t, field, provisionErrors[field]) : undefined;
  const provisionErrorKey =
    provisionResult && !provisionResult.ok ? mikrotikProvisionErrorKey(provisionResult.error_code) : null;
  const provisionSummary =
    provisionResult && !provisionResult.ok
      ? provisionErrorKey
        ? t(provisionErrorKey)
        : t("destinations.mikrotikProvisionFailed")
      : "";

  return (
    <div className="flex flex-col gap-5">
      <TextField
        id="sms-gateway-url"
        label={t("destinations.gatewayUrl")}
        type="url"
        inputMode="url"
        placeholder="http://192.0.2.1"
        value={draft.gateway_url}
        onChange={(gateway_url) => patch({ gateway_url })}
        error={provisionFieldError("gateway_url") ?? (showErrors ? smsErrorText(t, "gateway_url", errors.gateway_url) : undefined)}
        description={t("destinations.gatewayUrlMikrotikDesc")}
      />
      <TextField
        id="sms-auth-username"
        label={t("destinations.authUsername")}
        autoComplete="off"
        disabled={provisionPending}
        value={draft.auth_username}
        onChange={(auth_username) => patch({ auth_username })}
        error={showErrors ? smsErrorText(t, "auth_username", errors.auth_username) : undefined}
        description={t("destinations.mikrotikUsernameDesc")}
      />
      <TextField
        id="sms-auth-secret"
        label={t("destinations.authSecret")}
        type="password"
        autoComplete="new-password"
        placeholder={savedSecretHint ? "••••••••" : undefined}
        disabled={provisionPending || draft.clear_auth_secret}
        value={draft.auth_secret}
        onChange={(auth_secret) => patch({ auth_secret })}
        error={showErrors ? smsErrorText(t, "auth_secret", errors.auth_secret) : undefined}
        description={savedSecretHint ? t("destinations.secretSaved") : t("destinations.authSecretDesc")}
      />
      <div className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-3.5">
        <div className="flex flex-wrap items-start gap-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!canProbe}
            aria-busy={probePending}
            onClick={() => runProbe()}
          >
            {probePending ? (
              <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCwIcon className="size-4" aria-hidden="true" />
            )}
            {t("destinations.mikrotikProbe")}
          </Button>
          <p className="min-w-0 flex-1 text-xs text-muted-foreground">{t("destinations.mikrotikProbeHint")}</p>
        </div>
        {probeError && (
          <p
            role="alert"
            className="flex items-start gap-2 rounded-md border border-critical/40 bg-critical/10 p-3 text-sm text-critical"
          >
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            {probeError}
          </p>
        )}
        {probeResult && <MikrotikProbeResultView result={probeResult} warnings={probeWarnings} />}
      </div>
      <TextField
        id="sms-modem-port"
        label={t("destinations.modemPort")}
        mono
        placeholder={DEFAULT_MODEM_PORT}
        value={draft.modem_port}
        onChange={(modem_port) => patch({ modem_port })}
        error={provisionFieldError("modem_port") ?? (showErrors ? smsErrorText(t, "modem_port", errors.modem_port) : undefined)}
        description={t("destinations.modemPortDesc")}
      />
      {detectedPorts.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-xs text-muted-foreground">{t("destinations.mikrotikDetectedPorts")}</span>
          {detectedPorts.map((port) => (
            <Button
              key={port}
              type="button"
              size="xs"
              variant={draft.modem_port.trim() === port ? "secondary" : "outline"}
              className="font-mono"
              aria-pressed={draft.modem_port.trim() === port}
              onClick={() => patch({ modem_port: port })}
            >
              {port}
            </Button>
          ))}
        </div>
      )}
      <SwitchField
        id="sms-request-delivery-report"
        label={t("destinations.requestDeliveryReport")}
        description={t("destinations.requestDeliveryReportDesc")}
        checked={draft.request_delivery_report}
        onChange={(request_delivery_report) => patch({ request_delivery_report })}
      />
      <SwitchField
        id="sms-poll-inbox"
        label={t("destinations.pollInbox")}
        description={t("destinations.pollInboxDesc")}
        checked={draft.poll_inbox}
        onChange={(poll_inbox) => patch({ poll_inbox })}
      />
      <p className="-mt-2 text-xs text-muted-foreground">{t("destinations.mikrotikPollInboxScope")}</p>
      {draft.poll_inbox && (
        <Field data-invalid={Boolean(showErrors && errors.poll_interval_sec)}>
          <FieldLabel htmlFor="sms-poll-interval">{t("destinations.pollIntervalSec")}</FieldLabel>
          <Input
            id="sms-poll-interval"
            type="number"
            inputMode="numeric"
            min={MIN_POLL_INTERVAL_SEC}
            max={MAX_POLL_INTERVAL_SEC}
            step={1}
            className="bg-card tabular-nums"
            aria-invalid={Boolean(showErrors && errors.poll_interval_sec)}
            value={draft.poll_interval_sec || ""}
            onChange={(e) => patch({ poll_interval_sec: e.target.value === "" ? 0 : Number(e.target.value) })}
          />
          {showErrors && errors.poll_interval_sec ? (
            <FieldError>{smsErrorText(t, "poll_interval_sec", errors.poll_interval_sec)}</FieldError>
          ) : (
            <FieldDescription>{t("destinations.pollIntervalSecDesc")}</FieldDescription>
          )}
        </Field>
      )}
      <p className="rounded-lg border border-dashed bg-muted/30 p-4 text-sm text-muted-foreground">
        {t("destinations.mikrotikGsm7Note")}
      </p>
      <MikrotikPermissionsCard
        username={draft.auth_username.trim() || MIKROTIK_DEFAULT_USERNAME}
        port={draft.modem_port.trim() || DEFAULT_MODEM_PORT}
      />
      <details className="group rounded-lg border bg-muted/20">
        <summary className="flex cursor-pointer list-none flex-wrap items-center gap-2 px-4 py-3 [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            className="size-4 text-muted-foreground transition-transform group-open:rotate-90"
            aria-hidden="true"
          />
          <span className="text-sm font-medium">{t("destinations.mikrotikProvisionTitle")}</span>
          <Badge variant="secondary">{t("destinations.mikrotikProvisionOptional")}</Badge>
        </summary>
        <div className="flex flex-col gap-5 border-t p-4">
          <p className="text-sm text-muted-foreground">{t("destinations.mikrotikProvisionDesc")}</p>
          {provisionResult && provisionResult.ok && (
            <div role="status" className="flex flex-col gap-3 rounded-md border bg-card p-3.5 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="ok">
                  <ShieldCheckIcon />
                  {t("destinations.mikrotikProvisionSuccess")}
                </Badge>
                <span className="font-mono text-xs">
                  {provisionResult.routeros_version || t("destinations.mikrotikUnknown")}
                </span>
              </div>
              <Facts
                items={[
                  [
                    t("destinations.mikrotikProvisionGroup"),
                    provisionResult.group_created
                      ? t("destinations.mikrotikProvisionCreated")
                      : t("destinations.mikrotikProvisionKept"),
                  ],
                  [
                    t("destinations.mikrotikProvisionUser"),
                    provisionResult.user_created
                      ? t("destinations.mikrotikProvisionCreated")
                      : provisionResult.user_updated
                        ? t("destinations.mikrotikProvisionUpdated")
                        : t("destinations.mikrotikProvisionUnchanged"),
                  ],
                  [
                    t("destinations.mikrotikProvisionToolSms"),
                    provisionResult.sms_configured
                      ? t("destinations.mikrotikProvisionConfigured")
                      : t("destinations.mikrotikProvisionUnchanged"),
                  ],
                  [
                    t("destinations.mikrotikSmsPolling"),
                    provisionResult.sms_polling_supported
                      ? t("destinations.mikrotikProvisionPollingSupported")
                      : t("destinations.mikrotikProvisionPollingUnsupported"),
                  ],
                ]}
              />
              <MikrotikWarningList warnings={provisionResult.warnings} />
              {provisionResult.password_generated && provisionResult.password && (
                <MikrotikProvisionPasswordNote
                  password={provisionResult.password}
                  notApplied={provisionContextChanged}
                />
              )}
            </div>
          )}
          {provisionResult && !provisionResult.ok && (
            <div
              role="alert"
              className="flex flex-col gap-2 rounded-md border border-critical/40 bg-critical/10 p-3 text-sm"
            >
              <p className="font-medium text-critical">{provisionSummary}</p>
              {provisionResult.error && <p className="text-xs text-muted-foreground">{provisionResult.error}</p>}
              <MikrotikWarningList warnings={provisionResult.warnings} />
              {provisionResult.password_generated && provisionResult.password && (
                <MikrotikProvisionPasswordNote
                  password={provisionResult.password}
                  notApplied={provisionContextChanged}
                />
              )}
            </div>
          )}
          {provisionError && (
            <p
              role="alert"
              className="flex items-start gap-2 rounded-md border border-critical/40 bg-critical/10 p-3 text-sm text-critical"
            >
              <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              {provisionError}
            </p>
          )}
          {provisionUncertain && (
            <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning">
              <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              {t("destinations.mikrotikProvisionUncertain")}
            </p>
          )}
          {provisionContextChanged && (
            <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning">
              <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              {t("destinations.mikrotikProvisionContextChanged")}
            </p>
          )}
          <div className="grid gap-5 sm:grid-cols-2">
            <TextField
              id="mikrotik-provision-admin-username"
              label={t("destinations.mikrotikProvisionAdminUsername")}
              autoComplete="off"
              value={provisionForm.admin_username}
              onChange={(admin_username) => patchProvision({ admin_username })}
              error={provisionFieldError("admin_username")}
            />
            <TextField
              id="mikrotik-provision-admin-password"
              label={t("destinations.mikrotikProvisionAdminPassword")}
              type="password"
              autoComplete="off"
              value={provisionForm.admin_password}
              onChange={(admin_password) => patchProvision({ admin_password })}
              error={provisionFieldError("admin_password")}
            />
          </div>
          <div className="grid gap-5 sm:grid-cols-2">
            <TextField
              id="mikrotik-provision-username"
              label={t("destinations.mikrotikProvisionUsername")}
              mono
              autoComplete="off"
              value={provisionForm.username}
              onChange={(username) => patchProvision({ username })}
              error={provisionFieldError("username")}
            />
            <TextField
              id="mikrotik-provision-password"
              label={t("destinations.mikrotikProvisionPassword")}
              type="password"
              autoComplete="new-password"
              placeholder={t("destinations.mikrotikProvisionPasswordPlaceholder")}
              value={provisionForm.password}
              onChange={(password) => patchProvision({ password })}
              error={provisionFieldError("password")}
              description={t("destinations.mikrotikProvisionPasswordDesc")}
            />
          </div>
          <div className="grid gap-5 sm:grid-cols-2">
            <TextField
              id="mikrotik-provision-group"
              label={t("destinations.mikrotikProvisionGroupName")}
              mono
              autoComplete="off"
              value={provisionForm.group_name}
              onChange={(group_name) => patchProvision({ group_name })}
              error={provisionFieldError("group_name")}
            />
            <TextField
              id="mikrotik-provision-allowed-address"
              label={t("destinations.mikrotikProvisionAllowedAddress")}
              mono
              autoComplete="off"
              placeholder="192.0.2.10/32"
              value={provisionForm.allowed_address}
              onChange={(allowed_address) => patchProvision({ allowed_address })}
              error={provisionFieldError("allowed_address")}
              description={t("destinations.mikrotikProvisionAllowedAddressDesc")}
            />
          </div>
          <SwitchField
            id="mikrotik-provision-configure-sms"
            label={t("destinations.mikrotikProvisionConfigureSms")}
            description={t("destinations.mikrotikProvisionConfigureSmsDesc")}
            checked={provisionForm.configure_sms}
            onChange={(configure_sms) => patchProvision({ configure_sms })}
          />
          {provisionForm.configure_sms && (
            <div className="flex flex-col gap-4 rounded-md border bg-card p-4">
              <SwitchField
                id="mikrotik-provision-enable-receive"
                label={t("destinations.mikrotikProvisionEnableReceive")}
                description={t("destinations.mikrotikProvisionEnableReceiveDesc")}
                checked={provisionForm.enable_receive}
                onChange={(enable_receive) => patchProvision({ enable_receive })}
              />
              <SwitchField
                id="mikrotik-provision-enable-polling"
                label={t("destinations.mikrotikProvisionEnablePolling")}
                description={t("destinations.mikrotikProvisionEnablePollingDesc")}
                checked={provisionForm.enable_polling}
                onChange={(enable_polling) => patchProvision({ enable_polling })}
              />
              <SwitchField
                id="mikrotik-provision-auto-erase"
                label={t("destinations.mikrotikProvisionAutoErase")}
                description={t("destinations.mikrotikProvisionAutoEraseDesc")}
                checked={provisionForm.auto_erase}
                onChange={(auto_erase) => patchProvision({ auto_erase })}
              />
            </div>
          )}
          <SwitchField
            id="mikrotik-provision-overwrite"
            label={t("destinations.mikrotikProvisionOverwrite")}
            description={t("destinations.mikrotikProvisionOverwriteDesc")}
            checked={provisionForm.overwrite}
            onChange={(overwrite) => patchProvision({ overwrite })}
          />
          <div className="flex flex-wrap items-center gap-3">
            <Button
              type="button"
              variant="outline"
              disabled={!provisionMikrotik || provisionPending}
              aria-busy={provisionPending}
              onClick={runProvision}
            >
              {provisionPending ? (
                <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <ShieldCheckIcon className="size-4" aria-hidden="true" />
              )}
              {t("destinations.mikrotikProvisionSubmit")}
            </Button>
          </div>
        </div>
      </details>
    </div>
  );
}

function SmsGatewaySheet({ initial, destinations, referencingPaths, usagePending, onClose }: {
  initial: Destination | null;
  destinations: Destination[];
  referencingPaths: string[];
  usagePending: boolean;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const { client } = useApi();
  const isNew = !initial;
  const [draft, setDraft] = useState<SmsFormDraft>(() => (initial ? draftFromDestination(initial) : emptySmsDraft()));
  const [submitted, setSubmitted] = useState(false);
  const [provisioningPending, setProvisioningPending] = useState(false);
  const errors = validateSmsDraft(draft, {
    isNew,
    existingIds: destinations.map((d) => d.id),
    existing: initial,
  });
  const patch = (partial: Partial<SmsFormDraft>) => setDraft((previous) => ({ ...previous, ...partial }));
  const id = destinationIdFor(draft, isNew);
  const selectedMode = modeMeta(draft.mode);
  const contextChanged = errors.auth_secret === "context_changed";
  const pathsText = listOf(referencingPaths, locale);

  const save = useCommand(
    (c, next: SmsFormDraft) =>
      isNew
        ? c.command<Destination>("POST", "/api/destinations", buildDestinationCreateBody(next))
        : c.command<Destination>("PUT", `/api/destinations/${encodeURIComponent(initial.id)}`, buildDestinationUpdateBody(next)),
    { success: () => t("destinations.savedToast"), refresh: ["destinations"], onDone: onClose },
  );
  const remove = useCommand(
    (c) => c.command<{ deleted: boolean; id: string }>("DELETE", `/api/destinations/${encodeURIComponent(initial?.id ?? "")}`),
    { success: () => t("destinations.deletedToast"), refresh: ["destinations"], onDone: onClose },
  );
  return (
    <EditSheet
      open
      wide
      onOpenChange={(open) => !open && onClose()}
      title={isNew ? t("destinations.addGatewayTitle") : initial.name}
      description={t("destinations.sheetDesc")}
      onSubmit={() => {
        if (provisioningPending) return;
        setSubmitted(true);
        if (Object.keys(errors).length === 0) save.mutate(draft);
      }}
      footer={
        <>
          <CommandButton scope="config:write" type="submit" pending={save.isPending} disabled={provisioningPending}>
            {t("destinations.saveGateway")}
          </CommandButton>
          <Button type="button" variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          {!isNew && !usagePending && referencingPaths.length === 0 && (
            <ConfirmButton
              scope="config:write"
              type="button"
              variant="ghost"
              className="ml-auto text-destructive"
              icon={Trash2Icon}
              label={t("common.delete")}
              title={t("destinations.deleteTitle", { name: initial.name })}
              description={<p>{t("destinations.deleteDesc")}</p>}
              confirm={t("destinations.deleteConfirm")}
              pending={remove.isPending}
              onConfirm={() => remove.mutate()}
            />
          )}
          {!isNew && (usagePending || referencingPaths.length > 0) && (
            <Button
              type="button"
              variant="ghost"
              className="ml-auto text-destructive"
              disabled
              title={usagePending ? t("common.loading") : t("destinations.deleteBlockedHint", { paths: pathsText })}
            >
              <Trash2Icon data-icon="inline-start" />
              {t("common.delete")}
            </Button>
          )}
        </>
      }
    >
      <FieldGroup>
        <TextField
          id="sms-name"
          label={t("common.name")}
          autoFocus={isNew}
          value={draft.name}
          onChange={(name) => patch({ name })}
          error={submitted ? smsErrorText(t, "name", errors.name) : undefined}
          description={
            id ? (
              <>
                {t("destinations.idPrefix")} <code className="font-mono text-xs">{id}</code>
              </>
            ) : undefined
          }
        />
        <SwitchField
          id="sms-enabled"
          label={t("destinations.enabled")}
          description={t("destinations.enabledDesc")}
          checked={draft.enabled}
          onChange={(enabled) => patch({ enabled })}
        />
        <Field>
          <FieldLabel htmlFor="sms-mode">{t("destinations.modeLabel")}</FieldLabel>
          <Picker<SmsGatewayMode>
            id="sms-mode"
            value={draft.mode}
            options={SMS_MODES.map((mode) => ({ value: mode.value, label: t(mode.labelKey) }))}
            onChange={(mode) => {
              if (mode !== "mikrotik_routeros") setProvisioningPending(false);
              patch({
                mode,
                ...(mode === "mikrotik_routeros" ? { clear_auth_secret: false } : {}),
              });
            }}
          />
          <FieldDescription>{t(selectedMode.descriptionKey)}</FieldDescription>
        </Field>
        <SmsModeFields
          draft={draft}
          onChange={setDraft}
          errors={errors}
          showErrors={submitted}
          savedDestination={initial}
          probeMikrotik={(input) => probeMikrotikRouter(client, input)}
          provisionMikrotik={(input) => provisionMikrotikRouter(client, input)}
          onProvisionPendingChange={setProvisioningPending}
        />
        {contextChanged && (
          <p role="alert" className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            {t("destinations.errorSecretContext")}
          </p>
        )}
        {!isNew && !usagePending && referencingPaths.length > 0 && (
          <div className="flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/10 p-4 text-sm">
            <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
            <div className="flex flex-col gap-1">
              <p className="font-medium">{t("destinations.deleteBlocked")}</p>
              <p className="text-muted-foreground">{t("destinations.deleteBlockedHint", { paths: pathsText })}</p>
            </div>
          </div>
        )}
        <div className="flex flex-col gap-4 rounded-lg border p-4">
          <div className="flex items-start gap-2.5">
            <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden="true" />
            <div className="flex flex-col gap-0.5">
              <p className="text-sm font-medium">{t("destinations.guardrailTitle")}</p>
              <p className="text-sm text-muted-foreground">{t("destinations.guardrailDesc")}</p>
            </div>
          </div>
          <div className="grid gap-5 sm:grid-cols-2">
            <TextField
              id="sms-test-phone"
              label={t("destinations.testRedirectPhone")}
              type="tel"
              inputMode="tel"
              placeholder="+15550100"
              value={draft.test_redirect_phone}
              onChange={(test_redirect_phone) => patch({ test_redirect_phone })}
              error={submitted ? smsErrorText(t, "test_redirect_phone", errors.test_redirect_phone) : undefined}
              description={t("destinations.testRedirectPhoneDesc")}
            />
            <TextField
              id="sms-test-prefix"
              label={t("destinations.testPrefix")}
              mono
              placeholder="[TEST] "
              value={draft.test_prefix}
              onChange={(test_prefix) => patch({ test_prefix })}
              error={submitted ? smsErrorText(t, "test_prefix", errors.test_prefix) : undefined}
              description={t("destinations.testPrefixDesc")}
            />
          </div>
          {!draft.test_redirect_phone.trim() && (
            <p className="flex items-start gap-2 text-sm text-warning">
              <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              {t("destinations.guardrailMissing")}
            </p>
          )}
        </div>
      </FieldGroup>
    </EditSheet>
  );
}

function SmsTestSheet({ destinations, initialId, onClose }: {
  destinations: Destination[];
  initialId: string;
  onClose: () => void;
}) {
  const { locale, t } = useI18n();
  const [destinationId, setDestinationId] = useState(initialId);
  const [phone, setPhone] = useState("");
  const [message, setMessage] = useState(() => t("destinations.testDefaultMessage"));
  const [result, setResult] = useState<DestinationTestResult | null>(null);
  const destination = destinations.find((d) => d.id === destinationId);
  const missing = !destination;
  useEffect(() => {
    if (!missing) return;
    setDestinationId("");
    setResult(null);
    onClose();
  }, [missing, onClose]);
  const guarded = destination ? isDestinationGuarded(destination) : false;
  const disabled = Boolean(destination && !destination.enabled);
  const phoneError = phone.trim() && !isValidPhone(phone) ? t("destinations.errorPhoneInvalid") : undefined;
  const test = useCommand(
    (c, id: string) =>
      c.command<DestinationTestResult>(
        "POST",
        `/api/destinations/${encodeURIComponent(id)}/test`,
        buildSmsTestHttpBody(phone, message),
      ),
    { onDone: setResult },
  );
  const canSubmit = Boolean(
    destination && destination.enabled && guarded && phone.trim() && !phoneError && message.trim(),
  );

  if (!destination) return null;

  const resultFacts: [ReactNode, ReactNode][] = [];
  if (result) {
    const failedOrDry = result.status === "Failed" || result.status === "SkippedDryRun";
    resultFacts.push([
      t(failedOrDry ? "destinations.testDestination" : "destinations.testSentTo"),
      result.plan.destination_phone,
    ]);
    if (result.plan.redirected) resultFacts.push([t("destinations.testInsteadOf"), result.plan.original_phone]);
    resultFacts.push([t("common.message"), `“${result.plan.message}”`]);
    resultFacts.push([t("destinations.modeLabel"), t(modeMeta(destination.sms.mode).labelKey)]);
  }
  const localRedirectPhone = destination.sms.test_redirect_phone.trim();

  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="gap-0">
        <SheetHeader className="border-b px-6 py-5 pr-12">
          <SheetTitle className="text-lg">{t("destinations.testTitle")}</SheetTitle>
          <SheetDescription>{t("destinations.testDesc")}</SheetDescription>
        </SheetHeader>
        <form
          noValidate
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            if (!canSubmit) return;
            setResult(null);
            test.mutate(destination.id);
          }}
        >
          <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-6 py-6">
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="sms-test-destination">{t("destinations.gatewayLabel")}</FieldLabel>
                <Picker
                  id="sms-test-destination"
                  value={destinationId}
                  options={destinations.map((d) => ({
                    value: d.id,
                    label: `${d.name} — ${t(modeMeta(d.sms.mode).labelKey)}`,
                  }))}
                  onChange={(id) => {
                    setDestinationId(id);
                    setResult(null);
                  }}
                />
                <FieldDescription>
                  {smsEndpointSummary(destination.sms) || t("destinations.modeMock")}
                </FieldDescription>
              </Field>
              <div className="flex flex-wrap items-center gap-2">
                <GuardrailBadge guarded={guarded} />
                {guarded && (
                  <span className="text-sm text-muted-foreground">
                    {localRedirectPhone
                      ? t("destinations.testRedirectsTo", { phone: localRedirectPhone })
                      : t("destinations.testRedirectsFallback")}
                  </span>
                )}
              </div>
              {disabled && (
                <p className="flex items-start gap-2 text-sm text-warning">
                  <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  {t("destinations.testDisabled")}
                </p>
              )}
              {!guarded && (
                <p className="flex items-start gap-2 text-sm text-warning">
                  <TriangleAlertIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                  {t("destinations.testBlocked")}
                </p>
              )}
              <TextField
                id="sms-test-recipient"
                label={t("destinations.testRecipient")}
                type="tel"
                inputMode="tel"
                placeholder="+15550100"
                value={phone}
                onChange={(value) => {
                  setPhone(value);
                  setResult(null);
                }}
                error={phoneError}
                description={t("destinations.testRecipientDesc")}
              />
              <TextField
                id="sms-test-message"
                label={t("common.message")}
                value={message}
                onChange={(value) => {
                  setMessage(value);
                  setResult(null);
                }}
              />
            </FieldGroup>
            {result && (
              <div role="status" className="flex flex-col gap-3 rounded-lg border bg-muted/35 p-4 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={result.status === "Sent" ? "ok" : result.status === "Failed" ? "critical" : "secondary"}>
                    {deliveryLabel(result.status, locale)}
                  </Badge>
                  <span className="font-medium">{t("destinations.testResultTitle")}</span>
                </div>
                {result.error && <p className="text-critical">{result.error}</p>}
                <Facts items={resultFacts} />
                {result.plan.redirected && (
                  <p className="flex items-start gap-2 text-muted-foreground">
                    <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden="true" />
                    {t("destinations.testRedirectedPlan")}
                  </p>
                )}
              </div>
            )}
          </div>
          <div className="flex items-center gap-2 border-t px-6 py-4">
            <CommandButton scope="simulator:write" type="submit" pending={test.isPending} disabled={!canSubmit}>
              <SendIcon data-icon="inline-start" />
              {t("destinations.testSend")}
            </CommandButton>
            <Button type="button" variant="ghost" onClick={onClose}>
              {t("common.close")}
            </Button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  );
}

function LegacySmsNotice() {
  const query = useSmsStatus();
  const { t } = useI18n();
  return (
    <Loaded query={query} rows={1}>
      {(sms) => {
        const guarded = sms.test_redirect_phone_configured;
        return (
          <Panel className="flex flex-col gap-4 p-5">
            <div className="flex flex-col gap-1">
              <h3 className="font-medium">{t("destinations.legacyTitle")}</h3>
              <p className="text-sm text-muted-foreground">{t("destinations.legacyDesc")}</p>
            </div>
            <Facts
              items={[
                [t("destinations.legacyHealth"), <span className={cn("font-medium", !sms.healthy && "text-critical")}>{sms.healthy ? t("sources.smsHealthy") : t("sources.smsNotResponding")}</span>],
                [t("destinations.modeLabel"), sms.mode === "mock" ? t("sources.smsModeMock") : sms.mode],
                [t("destinations.legacyGateway"), sms.gateway_url_configured ? t("common.set") : t("common.notSet")],
                [
                  t("destinations.testRedirectPhone"),
                  guarded ? t("common.set") : <span className="font-medium text-critical">{t("common.notSet")}</span>,
                ],
              ]}
            />
            <p className="flex items-start gap-2 border-t pt-4 text-sm text-muted-foreground">
              {guarded ? (
                <ShieldCheckIcon className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden="true" />
              ) : (
                <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-critical" aria-hidden="true" />
              )}
              {guarded ? t("sources.smsGuardedDesc") : t("sources.smsUnguardedDesc")}
            </p>
            <p className="text-sm text-muted-foreground">{t("destinations.legacyHint")}</p>
          </Panel>
        );
      }}
    </Loaded>
  );
}

function SmsGatewaysSection() {
  const query = useDestinations();
  const pathsQuery = usePaths();
  const paths = pathsQuery.data ?? [];
  const usagePending = pathsQuery.isPending;
  const { t } = useI18n();
  const [editing, setEditing] = useState<{ initial: Destination | null } | null>(null);
  const [testing, setTesting] = useState<string | null>(null);
  const referencingPaths = editing?.initial
    ? pathsReferencingDestination(editing.initial.id, paths).map((path) => path.name)
    : [];
  const toggle = useCommand(
    (c, { destination, enabled }: { destination: Destination; enabled: boolean }) =>
      c.command<Destination>(
        "PUT",
        `/api/destinations/${encodeURIComponent(destination.id)}`,
        buildDestinationToggleBody(destination, enabled),
      ),
    {
      success: (destination) =>
        destination.enabled
          ? t("destinations.toggledOn", { name: destination.name })
          : t("destinations.toggledOff", { name: destination.name }),
      refresh: ["destinations"],
    },
  );
  const addButton = (
    <CommandButton scope="config:write" variant="outline" size="sm" onClick={() => setEditing({ initial: null })}>
      <PlusIcon data-icon="inline-start" />
      {t("destinations.addGateway")}
    </CommandButton>
  );

  return (
    <Section title={t("destinations.smsTitle")} description={t("destinations.smsDesc")} actions={addButton}>
      <Loaded query={query} rows={2}>
        {(all) => {
          const destinations = all.filter((d) => d.kind === "hardware_sms");
          if (destinations.length === 0) {
            return (
              <>
                <Panel>
                  <EmptyState title={t("destinations.emptyTitle")} action={addButton}>
                    {t("destinations.emptyDesc")}
                  </EmptyState>
                </Panel>
                <LegacySmsNotice />
              </>
            );
          }
          return (
            <Panel className="overflow-hidden">
              <ul className="divide-y">
                {destinations.map((destination) => {
                  const guarded = isDestinationGuarded(destination);
                  const summary = smsEndpointSummary(destination.sms);
                  return (
                    <li key={destination.id} className="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-3.5">
                      <MessageSquareTextIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <button
                        type="button"
                        onClick={() => setEditing({ initial: destination })}
                        className="flex min-w-48 flex-1 flex-col items-start gap-1 text-left"
                      >
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="font-medium underline-offset-4 hover:underline">{destination.name}</span>
                          <ModeBadge mode={destination.sms.mode} />
                          <GuardrailBadge guarded={guarded} />
                        </span>
                        <span className="text-sm text-muted-foreground">
                          <span className="font-mono text-xs">{destination.id}</span>
                          {summary && <> · {summary}</>}
                          {destination.updated_at_ms > 0 && (
                            <>
                              {t("sources.changedPrefix")}
                              <TimeAgo ms={destination.updated_at_ms} />
                            </>
                          )}
                        </span>
                      </button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!destination.enabled}
                        title={!destination.enabled ? t("destinations.testDisabled") : undefined}
                        onClick={() => setTesting(destination.id)}
                      >
                        <SendIcon data-icon="inline-start" />
                        {t("destinations.test")}
                      </Button>
                      <Switch
                        aria-label={t("destinations.enabledAria", { name: destination.name })}
                        checked={destination.enabled}
                        disabled={toggle.isPending}
                        onCheckedChange={(enabled) => toggle.mutate({ destination, enabled })}
                      />
                    </li>
                  );
                })}
              </ul>
            </Panel>
          );
        }}
      </Loaded>
      {editing && (
        <SmsGatewaySheet
          initial={editing.initial}
          destinations={query.data ?? []}
          referencingPaths={referencingPaths}
          usagePending={usagePending}
          onClose={() => setEditing(null)}
        />
      )}
      {testing && (
        <SmsTestSheet
          destinations={(query.data ?? []).filter((d) => d.kind === "hardware_sms")}
          initialId={testing}
          onClose={() => setTesting(null)}
        />
      )}
    </Section>
  );
}

function DeviceRow({ device, owner }: { device: Device; owner: string }) {
  const { t } = useI18n();
  const test = useCommand(
    (c, critical: boolean) =>
      c.command<{ dry_run: boolean }>("POST", `/api/devices/${encodeURIComponent(device.id)}/test-push`, {
        critical,
        message: critical ? t("sources.testCriticalMsg") : t("sources.testPushMsg"),
      }),
    {
      success: (r) =>
        r.dry_run
          ? t("sources.pushDryRunToast", { name: device.name })
          : t("sources.pushSentToast", { name: device.name }),
    },
  );
  const remove = useCommand((c) => c.command("DELETE", `/api/devices/${encodeURIComponent(device.id)}`), {
    success: () => t("sources.deviceRemovedToast"),
    refresh: ["devices"],
  });
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-3 px-5 py-3.5">
      <SmartphoneIcon className="size-4 text-muted-foreground" aria-hidden="true" />
      <div className="flex min-w-40 flex-1 flex-col">
        <span className="font-medium">
          {device.name} <span className="font-normal text-muted-foreground">{owner}</span>
        </span>
        <span className="text-sm text-muted-foreground">
          {t("sources.lastSeen")}
          <TimeAgo ms={device.last_seen_at_ms} />
          {device.environment !== "production" && `, ${device.environment}`}
        </span>
      </div>
      <Badge variant={device.critical_alerts_enabled ? "ok" : "warning"}>
        {device.critical_alerts_enabled ? t("sources.criticalAllowed") : t("sources.criticalNotAllowed")}
      </Badge>
      <div className="flex items-center gap-1">
        <CommandButton scope="devices:write" size="sm" variant="outline" pending={test.isPending && !test.variables} disabled={test.isPending} onClick={() => test.mutate(false)}>
          <SendIcon data-icon="inline-start" />
          {t("sources.testPush")}
        </CommandButton>
        <CommandButton
          scope="devices:write"
          size="sm"
          variant="outline"
          pending={test.isPending && test.variables}
          disabled={test.isPending || !device.critical_alerts_enabled}
          title={device.critical_alerts_enabled ? t("sources.criticalAllowedTitle") : t("sources.criticalNotAllowedTitle")}
          onClick={() => test.mutate(true)}
        >
          <BellRingIcon data-icon="inline-start" />
          {t("sources.testCritical")}
        </CommandButton>
        <ConfirmButton
          scope="devices:write"
          size="icon-sm"
          variant="ghost"
          icon={Trash2Icon}
          label={t("sources.removeDeviceLabel", { name: device.name })}
          title={t("sources.removeDeviceTitle", { name: device.name })}
          description={<p>{t("sources.removeDeviceDesc", { owner })}</p>}
          confirm={t("sources.removeDeviceConfirm")}
          pending={remove.isPending}
          onConfirm={() => remove.mutate()}
        />
      </div>
    </li>
  );
}

function DevicesSection() {
  const query = useDevices();
  const { contactName } = useDirectory();
  const { t } = useI18n();
  return (
    <Section title={t("sources.iphonesTitle")} description={t("sources.iphonesDesc")}>
      <Loaded query={query} rows={2}>
        {(devices) => (
          <Panel className="overflow-hidden">
            {devices.length === 0 && <EmptyState title={t("sources.noIphonesTitle")}>{t("sources.noIphonesDesc")}</EmptyState>}
            <ul className="divide-y">
              {devices.map((d) => (
                <DeviceRow key={d.id} device={d} owner={contactName(d.contact_id)} />
              ))}
            </ul>
          </Panel>
        )}
      </Loaded>
    </Section>
  );
}

export function DestinationsPage() {
  const { t } = useI18n();
  return (
    <Page>
      <PageHeader title={t("destinations.title")} description={t("destinations.description")} />
      <SmsGatewaysSection />
      <DevicesSection />
    </Page>
  );
}

/** SMS gateway destination form model, validation and wire payload builders. */
import { slugify } from "./format";
import type { TranslationKey } from "./i18n";
import { isHttpUrlValue } from "./source-config";
import type {
  Destination,
  EscalationPath,
  MikrotikProbeInput,
  MikrotikProbeResult,
  MikrotikProvisionInput,
  SmsDestinationConfigInput,
  SmsDestinationConfigView,
  SmsGatewayMode,
} from "./types";

export interface SmsModeMeta {
  value: SmsGatewayMode;
  labelKey: TranslationKey;
  descriptionKey: TranslationKey;
}

export const SMS_MODES: readonly SmsModeMeta[] = [
  { value: "mock", labelKey: "destinations.modeMock", descriptionKey: "destinations.modeMockDesc" },
  { value: "hilink", labelKey: "destinations.modeHilink", descriptionKey: "destinations.modeHilinkDesc" },
  { value: "android_sms_gateway", labelKey: "destinations.modeAndroid", descriptionKey: "destinations.modeAndroidDesc" },
  { value: "http_json", labelKey: "destinations.modeHttpJson", descriptionKey: "destinations.modeHttpJsonDesc" },
  { value: "twilio", labelKey: "destinations.modeTwilio", descriptionKey: "destinations.modeTwilioDesc" },
  { value: "at_serial", labelKey: "destinations.modeAtSerial", descriptionKey: "destinations.modeAtSerialDesc" },
  {
    value: "mikrotik_routeros",
    labelKey: "destinations.modeMikrotik",
    descriptionKey: "destinations.modeMikrotikDesc",
  },
];

export const DEFAULT_TEST_PREFIX = "[TEST] ";
export const DEFAULT_AUTH_HEADER = "Authorization";
export const DEFAULT_DEVICE_PATH = "/dev/ttyUSB2";
export const DEFAULT_BAUD_RATE = 115200;
export const DEFAULT_MODEM_PORT = "lte1";
export const DEFAULT_POLL_INTERVAL_SEC = 15;
export const MIN_POLL_INTERVAL_SEC = 5;
export const MAX_POLL_INTERVAL_SEC = 300;

export interface SmsFormDraft {
  id: string;
  name: string;
  enabled: boolean;
  mode: SmsGatewayMode;
  gateway_url: string;
  test_redirect_phone: string;
  test_prefix: string;
  auth_username: string;
  /** Newly entered secret. Empty means "keep existing" unless `clear_auth_secret` is set. */
  auth_secret: string;
  has_auth_secret: boolean;
  clear_auth_secret: boolean;
  auth_header: string;
  from_number: string;
  device_path: string;
  baud_rate: number;
  modem_port: string;
  request_delivery_report: boolean;
  poll_inbox: boolean;
  poll_interval_sec: number;
}

export function emptySmsDraft(): SmsFormDraft {
  return {
    id: "",
    name: "",
    enabled: true,
    mode: "mock",
    gateway_url: "",
    test_redirect_phone: "",
    test_prefix: DEFAULT_TEST_PREFIX,
    auth_username: "",
    auth_secret: "",
    has_auth_secret: false,
    clear_auth_secret: false,
    auth_header: DEFAULT_AUTH_HEADER,
    from_number: "",
    device_path: DEFAULT_DEVICE_PATH,
    baud_rate: DEFAULT_BAUD_RATE,
    modem_port: DEFAULT_MODEM_PORT,
    request_delivery_report: false,
    poll_inbox: false,
    poll_interval_sec: DEFAULT_POLL_INTERVAL_SEC,
  };
}

export function draftFromDestination(destination: Destination): SmsFormDraft {
  const { sms } = destination;
  return {
    id: destination.id,
    name: destination.name,
    enabled: destination.enabled,
    mode: sms.mode,
    gateway_url: sms.gateway_url,
    test_redirect_phone: sms.test_redirect_phone,
    auth_username: sms.auth_username,
    auth_secret: "",
    has_auth_secret: sms.has_auth_secret,
    clear_auth_secret: false,
    auth_header: sms.auth_header || DEFAULT_AUTH_HEADER,
    test_prefix: sms.test_prefix || DEFAULT_TEST_PREFIX,
    from_number: sms.from_number,
    device_path: sms.device_path || DEFAULT_DEVICE_PATH,
    baud_rate: sms.baud_rate || DEFAULT_BAUD_RATE,
    modem_port: sms.modem_port || DEFAULT_MODEM_PORT,
    request_delivery_report: sms.request_delivery_report ?? false,
    poll_inbox: sms.poll_inbox ?? false,
    poll_interval_sec: sms.poll_interval_sec || DEFAULT_POLL_INTERVAL_SEC,
  };
}

export function normalizePhone(value: string): string {
  return value.replace(/[\s().-]/g, "");
}

export function isValidPhone(value: string): boolean {
  return /^\+[1-9]\d{5,14}$/.test(normalizePhone(value));
}

export function modeMeta(mode: SmsGatewayMode): SmsModeMeta {
  return SMS_MODES.find((item) => item.value === mode) ?? SMS_MODES[0]!;
}

export interface SmsModeFields {
  gatewayUrl: boolean;
  authUsername: boolean;
  authSecret: boolean;
  authHeader: boolean;
  fromNumber: boolean;
  devicePath: boolean;
  baudRate: boolean;
  modemPort: boolean;
  deliveryReport: boolean;
  inboxPolling: boolean;
  simulationNote: boolean;
}

export function smsModeFields(mode: SmsGatewayMode): SmsModeFields {
  switch (mode) {
    case "mock":
      return { gatewayUrl: false, authUsername: false, authSecret: false, authHeader: false, fromNumber: false, devicePath: false, baudRate: false, modemPort: false, deliveryReport: false, inboxPolling: false, simulationNote: true };
    case "hilink":
      return { gatewayUrl: true, authUsername: false, authSecret: false, authHeader: false, fromNumber: false, devicePath: false, baudRate: false, modemPort: false, deliveryReport: false, inboxPolling: false, simulationNote: false };
    case "android_sms_gateway":
      return { gatewayUrl: true, authUsername: true, authSecret: true, authHeader: false, fromNumber: false, devicePath: false, baudRate: false, modemPort: false, deliveryReport: false, inboxPolling: false, simulationNote: false };
    case "http_json":
      return { gatewayUrl: true, authUsername: true, authSecret: true, authHeader: true, fromNumber: false, devicePath: false, baudRate: false, modemPort: false, deliveryReport: false, inboxPolling: false, simulationNote: false };
    case "twilio":
      return { gatewayUrl: true, authUsername: true, authSecret: true, authHeader: false, fromNumber: true, devicePath: false, baudRate: false, modemPort: false, deliveryReport: false, inboxPolling: false, simulationNote: false };
    case "at_serial":
      return { gatewayUrl: false, authUsername: false, authSecret: false, authHeader: false, fromNumber: false, devicePath: true, baudRate: true, modemPort: false, deliveryReport: false, inboxPolling: false, simulationNote: false };
    case "mikrotik_routeros":
      return { gatewayUrl: true, authUsername: true, authSecret: true, authHeader: false, fromNumber: false, devicePath: false, baudRate: false, modemPort: true, deliveryReport: true, inboxPolling: true, simulationNote: false };
  }
}

export function destinationIdFor(draft: Pick<SmsFormDraft, "id" | "name">, isNew: boolean): string {
  return isNew ? slugify(draft.name) : draft.id;
}

/** A gateway is guarded when its own test phone is set or the server reports an effective fallback. */
export function isDestinationGuarded(
  destination: Pick<Destination, "sms" | "effective_test_redirect_configured">,
): boolean {
  return destination.effective_test_redirect_configured ?? Boolean(destination.sms.test_redirect_phone.trim());
}

export interface SmsCredentialContext {
  mode: SmsGatewayMode;
  gateway_url: string;
  auth_header: string;
  auth_username: string;
}

/** Credential-bearing settings that must not silently inherit a previously saved secret. */
export function hasCredentialContextChanged(
  draft: Pick<SmsFormDraft, "mode" | "gateway_url" | "auth_header" | "auth_username">,
  original: SmsCredentialContext | null | undefined,
): boolean {
  if (!original) return false;
  return (
    draft.mode !== original.mode ||
    draft.gateway_url.trim() !== original.gateway_url.trim() ||
    (draft.auth_header.trim() || DEFAULT_AUTH_HEADER) !== (original.auth_header.trim() || DEFAULT_AUTH_HEADER) ||
    draft.auth_username.trim() !== original.auth_username.trim()
  );
}

export function pathsReferencingDestination(destinationId: string, paths: readonly EscalationPath[]): EscalationPath[] {
  return paths.filter((path) => path.steps.some((step) => step.destination_id === destinationId));
}

export function smsInputFromView(view: SmsDestinationConfigView): SmsDestinationConfigInput {
  return {
    mode: view.mode,
    gateway_url: view.gateway_url,
    test_redirect_phone: view.test_redirect_phone,
    test_prefix: view.test_prefix,
    auth_username: view.auth_username,
    auth_header: view.auth_header,
    from_number: view.from_number,
    device_path: view.device_path,
    baud_rate: view.baud_rate,
    modem_port: view.modem_port ?? "",
    request_delivery_report: view.request_delivery_report ?? false,
    poll_inbox: view.poll_inbox ?? false,
    poll_interval_sec: view.poll_interval_sec ?? DEFAULT_POLL_INTERVAL_SEC,
  };
}

export function buildSmsConfigInput(draft: SmsFormDraft): SmsDestinationConfigInput {
  const mikrotik = draft.mode === "mikrotik_routeros";
  const input: SmsDestinationConfigInput = {
    mode: draft.mode,
    gateway_url: draft.gateway_url.trim(),
    test_redirect_phone: normalizePhone(draft.test_redirect_phone),
    test_prefix: draft.test_prefix,
    auth_username: draft.auth_username.trim(),
    auth_header: draft.auth_header.trim() || DEFAULT_AUTH_HEADER,
    from_number: normalizePhone(draft.from_number),
    device_path: draft.device_path.trim(),
    baud_rate: draft.baud_rate,
    modem_port: mikrotik ? draft.modem_port.trim() || DEFAULT_MODEM_PORT : "",
    request_delivery_report: mikrotik ? draft.request_delivery_report : false,
    poll_inbox: mikrotik ? draft.poll_inbox : false,
    poll_interval_sec: mikrotik ? draft.poll_interval_sec : DEFAULT_POLL_INTERVAL_SEC,
  };
  // RouterOS Basic auth always needs a password, so clearing the saved secret is not allowed.
  if (draft.clear_auth_secret && !mikrotik) input.clear_auth_secret = true;
  else if (draft.auth_secret.trim()) input.auth_secret = draft.auth_secret.trim();
  return input;
}

export function buildDestinationCreateBody(draft: SmsFormDraft) {
  return {
    id: destinationIdFor(draft, true),
    kind: "hardware_sms" as const,
    name: draft.name.trim(),
    enabled: draft.enabled,
    sms: buildSmsConfigInput(draft),
  };
}

export function buildDestinationUpdateBody(draft: SmsFormDraft) {
  return {
    name: draft.name.trim(),
    enabled: draft.enabled,
    sms: buildSmsConfigInput(draft),
  };
}

/** Body for a quick enable switch flip, reusing the stored secret without clearing it. */
export function buildDestinationToggleBody(destination: Destination, enabled: boolean) {
  return {
    name: destination.name,
    enabled,
    sms: smsInputFromView(destination.sms),
  };
}

export interface SmsValidationErrors {
  name?: "required" | "taken" | "invalid";
  gateway_url?: "required" | "invalid";
  test_redirect_phone?: "invalid";
  test_prefix?: "required";
  auth_username?: "required";
  auth_secret?: "required" | "context_changed";
  auth_header?: "required";
  from_number?: "required" | "invalid";
  device_path?: "required";
  baud_rate?: "invalid";
  modem_port?: "invalid";
  poll_interval_sec?: "invalid";
}

const MODEM_PORT_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export function validateSmsDraft(
  draft: SmsFormDraft,
  options: { isNew: boolean; existingIds: readonly string[]; existing?: Pick<Destination, "sms"> | null },
): SmsValidationErrors {
  const errors: SmsValidationErrors = {};
  const name = draft.name.trim();
  const id = destinationIdFor(draft, options.isNew);
  if (!name) errors.name = "required";
  else if (options.isNew && !id) errors.name = "invalid";
  else if (options.isNew && options.existingIds.includes(id)) errors.name = "taken";

  if (!draft.test_prefix.trim()) errors.test_prefix = "required";
  if (draft.test_redirect_phone.trim() && !isValidPhone(draft.test_redirect_phone)) errors.test_redirect_phone = "invalid";

  const fields = smsModeFields(draft.mode);
  const hasSavedSecret = draft.has_auth_secret && !draft.clear_auth_secret;
  const hasNewSecret = Boolean(draft.auth_secret.trim());

  if (
    draft.mode === "hilink" ||
    draft.mode === "android_sms_gateway" ||
    draft.mode === "http_json" ||
    draft.mode === "mikrotik_routeros"
  ) {
    if (!draft.gateway_url.trim()) errors.gateway_url = "required";
    else if (!isHttpUrlValue(draft.gateway_url)) errors.gateway_url = "invalid";
    else if (draft.mode === "mikrotik_routeros" && /[?#]/.test(draft.gateway_url)) errors.gateway_url = "invalid";
  } else if (draft.mode === "twilio") {
    if (draft.gateway_url.trim() && !isHttpUrlValue(draft.gateway_url)) errors.gateway_url = "invalid";
  }

  if (fields.authUsername && (draft.mode === "twilio" || draft.mode === "mikrotik_routeros") && !draft.auth_username.trim()) {
    errors.auth_username = "required";
  }
  if (fields.authHeader && !draft.auth_header.trim()) {
    errors.auth_header = "required";
  }
  const clearWaivesSecret = draft.clear_auth_secret && draft.mode !== "mikrotik_routeros";
  if (
    fields.authSecret &&
    !clearWaivesSecret &&
    !hasSavedSecret &&
    !hasNewSecret &&
    (draft.mode === "twilio" ||
      draft.mode === "mikrotik_routeros" ||
      ((draft.mode === "android_sms_gateway" || draft.mode === "http_json") && draft.auth_username.trim() !== ""))
  ) {
    errors.auth_secret = "required";
  }
  const original = options.existing?.sms;
  if (
    original?.has_auth_secret &&
    !draft.clear_auth_secret &&
    !hasNewSecret &&
    hasCredentialContextChanged(draft, original)
  ) {
    errors.auth_secret = "context_changed";
  }
  if (draft.mode === "twilio") {
    if (!draft.from_number.trim()) errors.from_number = "required";
    else if (!isValidPhone(draft.from_number)) errors.from_number = "invalid";
  }
  if (draft.mode === "at_serial") {
    if (!draft.device_path.trim()) errors.device_path = "required";
    if (!Number.isInteger(draft.baud_rate) || draft.baud_rate <= 0) errors.baud_rate = "invalid";
  }
  if (draft.mode === "mikrotik_routeros") {
    const modemPort = draft.modem_port.trim();
    if (modemPort && !MODEM_PORT_PATTERN.test(modemPort)) errors.modem_port = "invalid";
    if (
      draft.poll_inbox &&
      (!Number.isInteger(draft.poll_interval_sec) ||
        draft.poll_interval_sec < MIN_POLL_INTERVAL_SEC ||
        draft.poll_interval_sec > MAX_POLL_INTERVAL_SEC)
    ) {
      errors.poll_interval_sec = "invalid";
    }
  }
  return errors;
}

export function smsEndpointSummary(
  sms: Pick<SmsDestinationConfigView, "mode" | "gateway_url" | "device_path" | "from_number" | "modem_port">,
): string {
  switch (sms.mode) {
    case "mock":
      return "";
    case "hilink":
    case "android_sms_gateway":
    case "http_json":
      return sms.gateway_url;
    case "twilio":
      return sms.from_number || sms.gateway_url;
    case "at_serial":
      return sms.device_path;
    case "mikrotik_routeros":
      return sms.modem_port ? `${sms.gateway_url} (${sms.modem_port})` : sms.gateway_url;
  }
}

export function buildSmsTestRequest(destinationId: string, destinationPhone: string, message: string) {
  return {
    destination_id: destinationId,
    destination_phone: normalizePhone(destinationPhone),
    message: message.trim(),
  };
}

/**
 * HTTP routes inject the path `{id}` as `destination_id`; sending it again would duplicate the
 * JSON key and be rejected, so the wire body carries only the phone and message.
 */
export function buildSmsTestHttpBody(destinationPhone: string, message: string) {
  return {
    destination_phone: normalizePhone(destinationPhone),
    message: message.trim(),
  };
}

// ---------------------------------------------------------------------------
// MikroTik RouterOS discovery (probe) and optional auto-provisioning
// ---------------------------------------------------------------------------

export const MIKROTIK_DEFAULT_USERNAME = "triage-sms";
export const MIKROTIK_DEFAULT_ADMIN_USERNAME = "admin";
export const MIKROTIK_SMS_POLICIES = "read,write,test,api,rest-api";
const MIKROTIK_ACCOUNT_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;
const MIKROTIK_DECIMAL_PATTERN = /^(0|[1-9]\d{0,2})$/;

export function isValidMikrotikAccountName(value: string): boolean {
  return MIKROTIK_ACCOUNT_PATTERN.test(value);
}

export function isValidMikrotikGroupName(value: string): boolean {
  if (!isValidMikrotikAccountName(value)) return false;
  const lower = value.toLowerCase();
  return lower !== "read" && lower !== "write" && lower !== "full";
}

export function isValidMikrotikPassword(value: string): boolean {
  return value.length >= 8 && value.length <= 128 && !CONTROL_CHARS_PATTERN.test(value);
}

function isValidMikrotikIpv4(value: string): boolean {
  const parts = value.split(".");
  if (parts.length !== 4) return false;
  return parts.every((part) => MIKROTIK_DECIMAL_PATTERN.test(part) && Number(part) <= 255);
}

function countMikrotikIpv6SideGroups(part: string, allowIpv4Tail: boolean): number | null {
  if (!part) return 0;
  const tokens = part.split(":");
  let groups = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (!token) return null;
    if (token.includes(".")) {
      if (!allowIpv4Tail || i !== tokens.length - 1 || !isValidMikrotikIpv4(token)) return null;
      groups += 2;
    } else {
      if (!/^[0-9A-Fa-f]{1,4}$/.test(token)) return null;
      groups += 1;
    }
  }
  return groups;
}

function isValidMikrotikIpv6(value: string): boolean {
  if (!value || value.length > 45) return false;
  const idx = value.indexOf("::");
  if (idx >= 0) {
    const left = value.slice(0, idx);
    const right = value.slice(idx + 2);
    if (right.includes("::")) return false;
    const leftGroups = countMikrotikIpv6SideGroups(left, false);
    const rightGroups = countMikrotikIpv6SideGroups(right, true);
    return leftGroups !== null && rightGroups !== null && leftGroups + rightGroups <= 7;
  }
  return countMikrotikIpv6SideGroups(value, true) === 8;
}

export function isValidMikrotikAllowedAddress(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.length > 256) return false;
  for (const entry of trimmed.split(",")) {
    if (!entry || entry.trim() !== entry) return false;
    const parts = entry.split("/");
    if (parts.length > 2) return false;
    const address = parts[0] ?? "";
    const isV4 = isValidMikrotikIpv4(address);
    const isV6 = !isV4 && isValidMikrotikIpv6(address);
    if (!isV4 && !isV6) return false;
    if (parts.length === 2) {
      const prefixRaw = parts[1] ?? "";
      if (!MIKROTIK_DECIMAL_PATTERN.test(prefixRaw)) return false;
      const prefix = Number(prefixRaw);
      if (isV4 && prefix > 32) return false;
      if (isV6 && prefix > 128) return false;
    }
  }
  return true;
}

/** Strips a RouterOS REST suffix so a gateway URL can be compared with its saved form. */
export function normalizeMikrotikGatewayBase(raw: string): string {
  let base = raw.trim().replace(/\/+$/, "");
  const suffixes = ["/rest/tool/sms/send", "/rest/tool/sms", "/rest"];
  let changed = true;
  while (changed) {
    changed = false;
    const lower = base.toLowerCase();
    for (const suffix of suffixes) {
      if (lower.endsWith(suffix)) {
        base = base.slice(0, base.length - suffix.length).replace(/\/+$/, "");
        changed = true;
        break;
      }
    }
  }
  return base;
}

/** RouterOS terminal commands for the least-privilege user, group and `/tool/sms` setup shown in the UI. */
export function buildMikrotikPermissionCommands(username: string, port: string): string {
  const candidate = username.trim();
  const user =
    isValidMikrotikAccountName(candidate) && isValidMikrotikGroupName(candidate)
      ? candidate
      : MIKROTIK_DEFAULT_USERNAME;
  const modemPort = MODEM_PORT_PATTERN.test(port.trim()) ? port.trim() : DEFAULT_MODEM_PORT;
  return [
    `/user/group/add name=${user} policy=${MIKROTIK_SMS_POLICIES}`,
    `/user/add name=${user} group=${user} password="<strong-password>" address=192.0.2.10/32`,
    `/tool/sms/set port=${modemPort} receive-enabled=yes polling=yes allowed-number="" auto-erase=no`,
  ].join("\n");
}

export type MikrotikSavedDestination = Pick<Destination, "id" | "sms">;

/** A saved RouterOS password may be reused for a probe only for the exact same URL and username. */
export function canReuseMikrotikSavedSecret(
  draft: Pick<SmsFormDraft, "gateway_url" | "auth_username" | "auth_secret" | "has_auth_secret" | "clear_auth_secret">,
  savedDestination: MikrotikSavedDestination | null | undefined,
): boolean {
  if (!savedDestination || !savedDestination.sms.has_auth_secret) return false;
  if (!draft.has_auth_secret || draft.clear_auth_secret || draft.auth_secret.trim()) return false;
  return (
    savedDestination.sms.mode === "mikrotik_routeros" &&
    draft.gateway_url.trim() === savedDestination.sms.gateway_url.trim() &&
    draft.auth_username.trim() === savedDestination.sms.auth_username.trim()
  );
}

/**
 * Builds the probe request, or `null` when the form lacks a valid URL, username or password.
 * When the saved secret is reused, the password field stays empty and only the destination id travels.
 */
export function buildMikrotikProbeInput(
  draft: SmsFormDraft,
  savedDestination?: MikrotikSavedDestination | null,
): MikrotikProbeInput | null {
  const gateway_url = draft.gateway_url.trim();
  const auth_username = draft.auth_username.trim();
  if (!gateway_url || !isHttpUrlValue(gateway_url) || /[?#]/.test(gateway_url)) return null;
  if (!auth_username) return null;
  const reuseSaved = canReuseMikrotikSavedSecret(draft, savedDestination);
  const auth_secret = reuseSaved ? "" : draft.auth_secret.trim();
  if (!reuseSaved && !auth_secret) return null;
  const input: MikrotikProbeInput = {
    gateway_url,
    auth_username,
    auth_secret,
    modem_port: draft.modem_port.trim() || DEFAULT_MODEM_PORT,
  };
  if (reuseSaved && savedDestination) {
    input.use_saved_secret = true;
    input.destination_id = savedDestination.id;
  }
  return input;
}

export interface MikrotikProvisionForm {
  admin_username: string;
  admin_password: string;
  username: string;
  password: string;
  group_name: string;
  allowed_address: string;
  configure_sms: boolean;
  enable_receive: boolean;
  enable_polling: boolean;
  auto_erase: boolean;
  overwrite: boolean;
}

export function emptyMikrotikProvisionForm(
  draft?: Pick<SmsFormDraft, "auth_username"> | null,
): MikrotikProvisionForm {
  const hinted = draft?.auth_username.trim() ?? "";
  const username =
    isValidMikrotikAccountName(hinted) && hinted.toLowerCase() !== MIKROTIK_DEFAULT_ADMIN_USERNAME
      ? hinted
      : MIKROTIK_DEFAULT_USERNAME;
  return {
    admin_username: MIKROTIK_DEFAULT_ADMIN_USERNAME,
    admin_password: "",
    username,
    password: "",
    group_name: isValidMikrotikGroupName(username) ? username : MIKROTIK_DEFAULT_USERNAME,
    allowed_address: "",
    configure_sms: true,
    enable_receive: true,
    enable_polling: true,
    auto_erase: false,
    overwrite: false,
  };
}

export function buildMikrotikProvisionInput(
  draft: Pick<SmsFormDraft, "gateway_url" | "modem_port">,
  form: MikrotikProvisionForm,
): MikrotikProvisionInput {
  return {
    gateway_url: draft.gateway_url.trim(),
    admin_username: form.admin_username.trim() || MIKROTIK_DEFAULT_ADMIN_USERNAME,
    admin_password: form.admin_password,
    username: form.username.trim(),
    password: form.password.trim(),
    group_name: form.group_name.trim(),
    allowed_address: form.allowed_address.trim(),
    modem_port: draft.modem_port.trim() || DEFAULT_MODEM_PORT,
    configure_sms: form.configure_sms,
    enable_receive: form.enable_receive,
    enable_polling: form.enable_polling,
    auto_erase: form.auto_erase,
    overwrite: form.overwrite,
  };
}

export interface MikrotikProvisionErrors {
  gateway_url?: "required" | "invalid";
  admin_username?: "required" | "invalid";
  admin_password?: "required" | "invalid";
  username?: "invalid" | "same_as_admin";
  password?: "invalid";
  group_name?: "invalid" | "reserved";
  allowed_address?: "invalid";
  modem_port?: "invalid";
}

export function validateMikrotikProvision(
  draft: Pick<SmsFormDraft, "gateway_url" | "modem_port">,
  form: MikrotikProvisionForm,
): MikrotikProvisionErrors {
  const errors: MikrotikProvisionErrors = {};
  const input = buildMikrotikProvisionInput(draft, form);
  if (!input.gateway_url) errors.gateway_url = "required";
  else if (!isHttpUrlValue(input.gateway_url) || /[?#]/.test(input.gateway_url)) errors.gateway_url = "invalid";

  const adminUsername = form.admin_username.trim();
  if (!adminUsername) errors.admin_username = "required";
  else if (adminUsername.length > 128 || CONTROL_CHARS_PATTERN.test(adminUsername)) errors.admin_username = "invalid";

  if (!form.admin_password) errors.admin_password = "required";
  else if (CONTROL_CHARS_PATTERN.test(form.admin_password)) errors.admin_password = "invalid";

  if (!isValidMikrotikAccountName(input.username)) errors.username = "invalid";
  else if (input.username === adminUsername) errors.username = "same_as_admin";

  if (input.password && !isValidMikrotikPassword(input.password)) errors.password = "invalid";

  if (!isValidMikrotikAccountName(input.group_name)) errors.group_name = "invalid";
  else if (!isValidMikrotikGroupName(input.group_name)) errors.group_name = "reserved";

  if (!isValidMikrotikAllowedAddress(input.allowed_address)) errors.allowed_address = "invalid";

  if (input.configure_sms && !MODEM_PORT_PATTERN.test(input.modem_port)) errors.modem_port = "invalid";

  return errors;
}

export type MikrotikProvisionErrorField = keyof MikrotikProvisionErrors;

const MIKROTIK_PORT_WARNINGS = new Set(["port_not_found", "sms_port_mismatch"]);

/** Keeps probe warnings current when the user edits the modem port after a probe. */
export function mikrotikProbeWarnings(
  result: Pick<MikrotikProbeResult, "ok" | "warnings" | "lte_ports" | "port_names" | "sms_port">,
  draftModemPort: string,
): string[] {
  const out = result.warnings.filter((code) => !MIKROTIK_PORT_WARNINGS.has(code));
  if (!result.ok) return out;
  const draftPort = draftModemPort.trim() || DEFAULT_MODEM_PORT;
  const knownPorts = result.lte_ports.length > 0 || result.port_names.length > 0;
  if (knownPorts && !result.lte_ports.includes(draftPort) && !result.port_names.includes(draftPort)) {
    out.push("port_not_found");
  }
  if (result.sms_port && result.sms_port !== draftPort) {
    out.push("sms_port_mismatch");
  }
  return out;
}

/** Ports detected on the router that can be suggested as clickable modem-port chips. */
export function mikrotikDetectedPorts(
  result: Pick<MikrotikProbeResult, "ok" | "lte_ports" | "port_names" | "suggested_port" | "sms_port"> | null | undefined,
): string[] {
  if (!result?.ok) return [];
  const out: string[] = [];
  for (const raw of [...result.lte_ports, result.suggested_port, result.sms_port, ...result.port_names]) {
    const port = raw.trim();
    if (!port || out.includes(port)) continue;
    if (
      result.lte_ports.includes(port) ||
      port === result.suggested_port ||
      port === result.sms_port ||
      /^(lte|usb)/i.test(port)
    ) {
      out.push(port);
      if (out.length >= 8) break;
    }
  }
  return out;
}

const MIKROTIK_WARNING_KEYS: Record<string, TranslationKey> = {
  no_lte_interface: "destinations.mikrotikWarningNoLte",
  tool_sms_unavailable: "destinations.mikrotikWarningToolSmsUnavailable",
  sms_receive_disabled: "destinations.mikrotikWarningReceiveDisabled",
  sms_polling_disabled: "destinations.mikrotikWarningPollingDisabled",
  sms_auto_erase_enabled: "destinations.mikrotikWarningAutoErase",
  port_not_found: "destinations.mikrotikWarningPortNotFound",
  sms_port_mismatch: "destinations.mikrotikWarningPortMismatch",
  group_existing_unchanged: "destinations.mikrotikWarningGroupExisting",
  polling_unsupported_routeros: "destinations.mikrotikWarningPollingUnsupported",
};

export function mikrotikWarningKey(code: string): TranslationKey | null {
  return MIKROTIK_WARNING_KEYS[code] ?? null;
}

const MIKROTIK_PROVISION_ERROR_KEYS: Record<string, TranslationKey> = {
  router_unreachable: "destinations.mikrotikProvisionErrRouterUnreachable",
  group_lookup_failed: "destinations.mikrotikProvisionErrGroupLookup",
  group_exists: "destinations.mikrotikProvisionErrGroupExists",
  group_policy_mismatch: "destinations.mikrotikProvisionErrGroupPolicyMismatch",
  group_create_failed: "destinations.mikrotikProvisionErrGroupCreate",
  user_lookup_failed: "destinations.mikrotikProvisionErrUserLookup",
  user_exists: "destinations.mikrotikProvisionErrUserExists",
  user_update_failed: "destinations.mikrotikProvisionErrUserUpdate",
  user_create_failed: "destinations.mikrotikProvisionErrUserCreate",
  sms_config_failed: "destinations.mikrotikProvisionErrSmsConfig",
  verification_failed: "destinations.mikrotikProvisionErrVerification",
};

export function mikrotikProvisionErrorKey(code: string): TranslationKey | null {
  return MIKROTIK_PROVISION_ERROR_KEYS[code] ?? null;
}

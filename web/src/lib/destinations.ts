/** SMS gateway destination form model, validation and wire payload builders. */
import { slugify } from "./format";
import type { TranslationKey } from "./i18n";
import { isHttpUrlValue } from "./source-config";
import type { Destination, EscalationPath, SmsDestinationConfigInput, SmsDestinationConfigView, SmsGatewayMode } from "./types";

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

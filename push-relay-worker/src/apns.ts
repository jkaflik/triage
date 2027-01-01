const textEncoder = new TextEncoder();

export const APNS_JWT_TTL_MS = 50 * 60 * 1000;
export const DEFAULT_APNS_TIMEOUT_MS = 10_000;
const MAX_ERROR_BODY_BYTES = 4096;
const MAX_JSON_NESTING_DEPTH = 64;
const MAX_SAFE_ESCALATION_STEP = Number.MAX_SAFE_INTEGER;

const PRODUCTION_BASE_URL = "https://api.push.apple.com";
const SANDBOX_BASE_URL = "https://api.sandbox.push.apple.com";
const LIVE_ACTIVITY_TOPIC_SUFFIX = ".push-type.liveactivity";

export const CATEGORY_INCIDENT = "TRIAGE_INCIDENT";
export const CATEGORY_INCIDENT_ALERTMANAGER = "TRIAGE_INCIDENT_ALERTMANAGER";
export const CATEGORY_INCIDENT_CRITICAL = "TRIAGE_INCIDENT_CRITICAL";

// APNs device tokens: 32..100 raw bytes encoded as 64..200 even-length hex characters.
const HEX_DEVICE_TOKEN_RE = /^(?:[0-9a-fA-F]{2}){32,100}$/;

export type ApnsEnvironment = "production" | "sandbox";
export type EscalationStep = number | string;

export interface SendRequest {
  deviceToken: string;
  apnsToken: string;
  token: string;
  environment: string;
  pushType: string;
  title: string;
  subtitle: string;
  body: string;
  incidentId: string;
  deviceId: string;
  sourceType: string;
  severity: string;
  isTest: boolean;
  escalationStep: EscalationStep;
  interruptionLevel: string;
  event: string;
  attributesType: string;
  attributesTypeHyphen: string;
  attributes: Record<string, unknown> | null;
  contentState: Record<string, unknown> | null;
  timestamp: number;
}

export interface PreparedRequest {
  deviceToken: string;
  environment: ApnsEnvironment;
  url: string;
  topic: string;
  apnsPushType: "alert" | "liveactivity";
  priority: "10";
  body: string;
  payload: Record<string, unknown>;
}

export interface SendResult {
  ok: boolean;
  status_code: number;
  apns_id: string;
  reason: string;
  retryable: boolean;
  invalid_token: boolean;
}

export interface ApnsCredentials {
  keyPem: string;
  keyId: string;
  teamId: string;
  bundleId: string;
}

export interface CachedApnsJwt {
  token: string;
  issuedAtMs: number;
  cacheKey: string;
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export function makeSendResult(
  result: Pick<SendResult, "ok" | "status_code" | "reason"> & Partial<SendResult>,
): SendResult {
  return {
    ok: result.ok,
    status_code: result.status_code,
    apns_id: result.apns_id ?? "",
    reason: result.reason,
    retryable: result.retryable ?? false,
    invalid_token: result.invalid_token ?? false,
  };
}

export function badRequestResult(reason: string): SendResult {
  const trimmed = reason.trim();
  return makeSendResult({
    ok: false,
    status_code: 400,
    reason: `BadRequest: ${trimmed.length > 0 ? trimmed : "invalid request"}`,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/* -------------------------------------------------------------------------- */
/* Privacy-by-Design media firewall (mirrors triage-server APNs privacy firewall) */
/* -------------------------------------------------------------------------- */

const forbiddenMediaTokens = new Set([
  "image",
  "images",
  "img",
  "imgs",
  "photo",
  "photos",
  "picture",
  "pictures",
  "video",
  "videos",
  "vid",
  "vids",
  "thumbnail",
  "thumbnails",
  "thumb",
  "thumbs",
  "snapshot",
  "snapshots",
  "snap",
  "attachment",
  "attachments",
  "media",
  "binary",
  "base64",
  "blob",
  "jpeg",
  "jpg",
  "png",
  "gif",
  "webp",
  "heic",
  "heif",
  "bmp",
  "tiff",
  "mp4",
  "mov",
  "m4v",
  "webm",
  "mkv",
  "avi",
  "hls",
  "m3u8",
  "rtsp",
  "recording",
  "recordings",
  "file",
  "files",
]);

// Media-adjacent words are only rejected alone or when paired with a
// URL/data-ish word, so metadata such as "camera_name" stays allowed.
const mediaContextTokens = new Set(["camera", "stream", "clip", "frame"]);
const mediaLocationTokens = new Set([
  "url",
  "uri",
  "link",
  "endpoint",
  "src",
  "data",
  "bytes",
  "path",
  "blob",
]);

const LETTER_RE = /\p{L}/u;
const DIGIT_RE = /\p{Nd}/u;
const UPPER_RE = /\p{Lu}/u;
const LOWER_RE = /\p{Ll}/u;

const EMBEDDED_URL_RE =
  /\b[a-z][a-z0-9-]*\.(?:com|net|org|io|app|dev|local|internal|example|info|biz|co|me|tv|xyz|top|site|online|tech|cloud|link|ly|arpa|lan|corp|home|test|invalid)\b(?:[/:?#][^\s]*)?/;
// Catch generic domain-with-path or domain-with-port endpoints regardless of TLD,
// such as cam.example.internal/live, nvr.home.arpa:5000, or host.tld/path.
const GENERIC_DOMAIN_ENDPOINT_RE =
  /(?<![a-z0-9.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5}|[/?#])/i;
const SCHEME_RELATIVE_URL_RE = /(^|[^a-z0-9:])\/\/[^\s/]+/i;
const BARE_IPV4_RE =
  /(?<![0-9.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![0-9.])/;
const BRACKETED_IPV6_RE = /\[(?=[0-9a-f:.]*:)[0-9a-f:.]+\]/i;
const BARE_IPV6_COMPRESSED_RE =
  /(?<![0-9a-z:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4})*::[0-9a-f]{0,4}(?::[0-9a-f]{0,4})*(?![0-9a-z:])/i;
const BARE_IPV6_FULL_RE =
  /(?<![0-9a-z:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![0-9a-z:])/i;
const DATA_URI_RE = /(^|[^a-z0-9])data:/i;

const forbiddenMediaExtensions = [
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".heic",
  ".heif",
  ".bmp",
  ".tiff",
  ".tif",
  ".svg",
  ".mp4",
  ".mov",
  ".m4v",
  ".webm",
  ".mkv",
  ".avi",
  ".m3u8",
];

function splitKeyTokens(key: string): string[] {
  const tokens: string[] = [];
  const runes = Array.from(key);
  let current: string[] = [];
  const flush = (): void => {
    if (current.length > 0) {
      tokens.push(current.join("").toLowerCase());
      current = [];
    }
  };

  for (let i = 0; i < runes.length; i += 1) {
    const r = runes[i];
    if (!LETTER_RE.test(r) && !DIGIT_RE.test(r)) {
      flush();
      continue;
    }
    if (UPPER_RE.test(r) && current.length > 0) {
      const prev = runes[i - 1];
      if (LOWER_RE.test(prev) || DIGIT_RE.test(prev)) {
        flush();
      } else if (UPPER_RE.test(prev) && i + 1 < runes.length && LOWER_RE.test(runes[i + 1])) {
        flush();
      }
    }
    current.push(r);
  }
  flush();
  return tokens;
}

export function isForbiddenMediaKey(key: string): boolean {
  const tokens = splitKeyTokens(key);
  if (tokens.length === 0) {
    return false;
  }

  let hasContext = false;
  let hasLocation = false;
  for (const token of tokens) {
    if (forbiddenMediaTokens.has(token)) {
      return true;
    }
    if (mediaContextTokens.has(token)) {
      hasContext = true;
    }
    if (mediaLocationTokens.has(token)) {
      hasLocation = true;
    }
  }
  if (tokens.length === 1 && hasContext) {
    return true;
  }
  return hasContext && hasLocation;
}

function containsForbiddenContent(value: string): boolean {
  if (value === "") {
    return false;
  }
  const lower = value.toLowerCase();
  if (
    lower.includes("://") ||
    lower.includes("http://") ||
    lower.includes("https://") ||
    lower.includes("www.") ||
    lower.includes("blob:") ||
    DATA_URI_RE.test(value) ||
    SCHEME_RELATIVE_URL_RE.test(value) ||
    BARE_IPV4_RE.test(value) ||
    BRACKETED_IPV6_RE.test(value) ||
    BARE_IPV6_COMPRESSED_RE.test(value) ||
    BARE_IPV6_FULL_RE.test(value)
  ) {
    return true;
  }
  return EMBEDDED_URL_RE.test(lower) || GENERIC_DOMAIN_ENDPOINT_RE.test(lower);
}

export function isForbiddenMediaValue(value: string): boolean {
  const lower = value.trim().toLowerCase();
  if (lower === "") {
    return false;
  }
  if (containsForbiddenContent(value)) {
    return true;
  }
  if (
    lower.startsWith("data:image/") ||
    lower.startsWith("data:video/") ||
    lower.startsWith("data:application/octet-stream")
  ) {
    return true;
  }

  let candidate = lower;
  const queryIndex = candidate.search(/[?#]/);
  if (queryIndex >= 0) {
    candidate = candidate.slice(0, queryIndex);
  }
  candidate = candidate.replace(/\/+$/, "");
  for (const ext of forbiddenMediaExtensions) {
    if (candidate.endsWith(ext)) {
      return true;
    }
  }
  return false;
}

export function validateNoMedia(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_NESTING_DEPTH) {
    throw new ValidationError("request nesting is too deep");
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      validateNoMedia(item, depth + 1);
    }
    return;
  }

  if (isPlainObject(value)) {
    for (const [key, nested] of Object.entries(value)) {
      if (isForbiddenMediaKey(key)) {
        throw new ValidationError(`forbidden media field "${key}" in APNs request`);
      }
      // Apply the same URL/forbidden-content validation to object keys as to values.
      if (isForbiddenMediaValue(key)) {
        throw new ValidationError(
          "image/media URLs and binary data URIs are not allowed in APNs payloads",
        );
      }
      validateNoMedia(nested, depth + 1);
    }
    return;
  }

  if (typeof value === "string") {
    if (isForbiddenMediaValue(value)) {
      throw new ValidationError(
        "image/media URLs and binary data URIs are not allowed in APNs payloads",
      );
    }
    return;
  }

  if (typeof value === "number" && !Number.isFinite(value)) {
    throw new ValidationError("invalid JSON number");
  }
}

const allowedLiveActivityContentKeys = new Set([
  "incident_id",
  "status",
  "activity_state",
  "severity",
  "current_step",
  "escalation_step",
  "next_escalation_unix",
  "updated_at",
  "started_at",
  "acknowledged_at",
  "acknowledged_by",
  "is_test",
  "title",
  "subtitle",
  "summary",
  "source",
  "source_type",
  "alert_count",
  "resolved_at",
]);

const allowedLiveActivityAttributeKeys = new Set([
  "incident_id",
  "title",
  "subtitle",
  "source_type",
  "source",
  "severity",
  "status",
  "summary",
  "device_id",
  "is_test",
  "activity_state",
  "current_step",
  "escalation_step",
  "next_escalation_unix",
  "updated_at",
  "started_at",
  "acknowledged_by",
  "alert_count",
]);

function validateLiveActivityScalarFieldValue(
  key: string,
  value: unknown,
  fieldName: "content_state" | "attributes",
): string | number | boolean {
  if (typeof value === "string") {
    if (isForbiddenMediaValue(value)) {
      throw new ValidationError(
        `liveactivity ${fieldName} "${key}" must not contain URLs or media data`,
      );
    }
    return value;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ValidationError(`liveactivity ${fieldName} "${key}" must be a finite number`);
    }
    return value;
  }
  throw new ValidationError(
    `liveactivity ${fieldName} "${key}" must be a string, number, or boolean`,
  );
}

function validateLiveActivityScalarMap(
  map: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  fieldName: "content_state" | "attributes",
): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(map)) {
    if (isForbiddenMediaKey(key) || isForbiddenMediaValue(key)) {
      throw new ValidationError(
        `forbidden media field or URL key "${key}" in liveactivity ${fieldName}`,
      );
    }
    if (!allowedKeys.has(key)) {
      throw new ValidationError(`unsupported liveactivity ${fieldName} key "${key}"`);
    }
    result[key] = validateLiveActivityScalarFieldValue(key, value, fieldName);
  }
  return result;
}

export function validateSerializedPayload(serialized: string): Record<string, unknown> {
  let root: unknown;
  try {
    root = JSON.parse(serialized);
  } catch {
    throw new ValidationError("invalid serialized APNs payload");
  }
  if (!isPlainObject(root)) {
    throw new ValidationError("APNs payload must be a JSON object");
  }
  validateNoMedia(root);

  // Re-apply the strict Live Activity scalar allowlist to the exact JSON bytes
  // that will be handed to APNs.
  const aps = root.aps;
  if (isPlainObject(aps)) {
    if ("content-state" in aps) {
      if (!isPlainObject(aps["content-state"])) {
        throw new ValidationError("liveactivity content_state must be a JSON object");
      }
      validateLiveActivityScalarMap(
        aps["content-state"],
        allowedLiveActivityContentKeys,
        "content_state",
      );
    }
    if ("attributes" in aps) {
      if (!isPlainObject(aps.attributes)) {
        throw new ValidationError("liveactivity attributes must be a JSON object");
      }
      validateLiveActivityScalarMap(
        aps.attributes,
        allowedLiveActivityAttributeKeys,
        "attributes",
      );
    }
  }

  return root;
}

/* -------------------------------------------------------------------------- */
/* Request decoding                                                           */
/* -------------------------------------------------------------------------- */

function readOptionalString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (value === undefined || value === null) {
    return "";
  }
  if (typeof value !== "string") {
    throw new ValidationError(`field "${key}" must be a string`);
  }
  return value;
}

function readOptionalBoolean(obj: Record<string, unknown>, key: string): boolean {
  const value = obj[key];
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value !== "boolean") {
    throw new ValidationError(`field "${key}" must be a boolean`);
  }
  return value;
}

function readOptionalObject(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown> | null {
  const value = obj[key];
  if (value === undefined || value === null) {
    return null;
  }
  if (!isPlainObject(value)) {
    throw new ValidationError(`field "${key}" must be a JSON object`);
  }
  return value;
}

function normalizeEscalationStep(raw: unknown): EscalationStep {
  if (raw === undefined || raw === null) {
    return 0;
  }
  if (typeof raw === "string") {
    return raw;
  }
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || !Number.isInteger(raw)) {
      throw new ValidationError("escalation_step must be a non-negative integer or string");
    }
    if (raw < 0) {
      throw new ValidationError("escalation_step must be non-negative");
    }
    if (raw > MAX_SAFE_ESCALATION_STEP) {
      throw new ValidationError("escalation_step is too large");
    }
    return raw;
  }
  throw new ValidationError("escalation_step must be a non-negative integer or string");
}

function parseTimestamp(raw: unknown): number {
  if (raw === undefined || raw === null) {
    return 0;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || !Number.isInteger(raw)) {
    throw new ValidationError('field "timestamp" must be an integer');
  }
  if (raw > MAX_SAFE_ESCALATION_STEP) {
    throw new ValidationError("timestamp is too large");
  }
  return raw;
}

/**
 * Strictly decodes a relay send request JSON string.
 * Rejects invalid JSON, non-object roots, media fields, URLs/data URIs, and
 * fields with unexpected types before any APNs payload is constructed.
 */
export function decodeSendRequest(data: string): SendRequest {
  let root: unknown;
  try {
    root = JSON.parse(data);
  } catch {
    throw new ValidationError("invalid JSON");
  }
  if (!isPlainObject(root)) {
    throw new ValidationError("request body must be a JSON object");
  }

  // Run the media firewall over the raw request (including unknown fields)
  // before extracting or validating business fields.
  validateNoMedia(root);

  return {
    deviceToken: readOptionalString(root, "device_token"),
    apnsToken: readOptionalString(root, "apns_token"),
    token: readOptionalString(root, "token"),
    environment: readOptionalString(root, "environment"),
    pushType: readOptionalString(root, "push_type"),
    title: readOptionalString(root, "title"),
    subtitle: readOptionalString(root, "subtitle"),
    body: readOptionalString(root, "body"),
    incidentId: readOptionalString(root, "incident_id"),
    deviceId: readOptionalString(root, "device_id"),
    sourceType: readOptionalString(root, "source_type"),
    severity: readOptionalString(root, "severity"),
    isTest: readOptionalBoolean(root, "is_test"),
    escalationStep: normalizeEscalationStep(root.escalation_step),
    interruptionLevel: readOptionalString(root, "interruption_level"),
    event: readOptionalString(root, "event"),
    attributesType: readOptionalString(root, "attributes_type"),
    attributesTypeHyphen: readOptionalString(root, "attributes-type"),
    attributes: readOptionalObject(root, "attributes"),
    contentState: readOptionalObject(root, "content_state"),
    timestamp: parseTimestamp(root.timestamp),
  };
}

export function canonicalizeDeviceToken(raw: string): string | null {
  const trimmed = raw.trim();
  return HEX_DEVICE_TOKEN_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function resolveDeviceToken(req: SendRequest): string {
  for (const candidate of [req.deviceToken, req.apnsToken, req.token]) {
    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return "";
}

function validateRequestStrings(req: SendRequest): void {
  for (const value of [
    req.title,
    req.subtitle,
    req.body,
    req.incidentId,
    req.deviceId,
    req.sourceType,
    req.severity,
    req.interruptionLevel,
    req.event,
    req.attributesType,
    req.attributesTypeHyphen,
  ]) {
    if (isForbiddenMediaValue(value)) {
      throw new ValidationError(
        "image/media URLs and binary data URIs are not allowed in APNs payloads",
      );
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Payload preparation                                                        */
/* -------------------------------------------------------------------------- */

export function normalizeEnvironment(
  rawEnvironment: string,
  rawDefaultEnvironment: string | undefined,
): ApnsEnvironment {
  let normalized = rawEnvironment.trim().toLowerCase();
  if (normalized === "") {
    normalized = (rawDefaultEnvironment ?? "").trim().toLowerCase();
  }
  if (normalized === "") {
    normalized = "production";
  }

  if (normalized === "production") {
    return "production";
  }
  if (normalized === "sandbox" || normalized === "development") {
    return "sandbox";
  }
  throw new ValidationError('environment must be "production", "sandbox", or "development"');
}

export function resolveApnsBaseUrl(environment: ApnsEnvironment): string {
  return environment === "sandbox" ? SANDBOX_BASE_URL : PRODUCTION_BASE_URL;
}

interface BuiltAlertPayload {
  aps: Record<string, unknown>;
  custom: Record<string, unknown>;
}

function buildAlertPayload(
  req: SendRequest,
  critical: boolean,
  allowCriticalAlerts: boolean,
): BuiltAlertPayload {
  if (req.body.trim() === "") {
    throw new ValidationError("body is required for alert pushes");
  }

  const alert: Record<string, unknown> = {
    title: req.title,
    body: req.body,
  };
  if (req.subtitle !== "") {
    alert.subtitle = req.subtitle;
  }

  const aps: Record<string, unknown> = { alert };
  if (critical) {
    if (allowCriticalAlerts) {
      aps.sound = { critical: 1, name: "default", volume: 1.0 };
      aps["interruption-level"] = "critical";
    } else {
      // App Store builds without Apple's Critical Alerts entitlement still
      // deliver a loud time-sensitive alert with the default sound.
      aps.sound = "default";
      aps["interruption-level"] = "time-sensitive";
    }
    aps.category = CATEGORY_INCIDENT_CRITICAL;
  } else {
    const level = req.interruptionLevel.trim().toLowerCase();
    const resolvedLevel = level === "" ? "active" : level;
    if (resolvedLevel !== "active" && resolvedLevel !== "time-sensitive") {
      throw new ValidationError(
        "interruption_level must be active or time-sensitive for alert pushes",
      );
    }
    aps.sound = "default";
    aps["interruption-level"] = resolvedLevel;
    const sourceType = req.sourceType.trim().toLowerCase();
    aps.category =
      sourceType === "alertmanager" ? CATEGORY_INCIDENT_ALERTMANAGER : CATEGORY_INCIDENT;
  }

  if (req.incidentId !== "") {
    aps["thread-id"] = req.incidentId;
  }

  const sourceType = req.sourceType.trim().toLowerCase();
  const custom: Record<string, unknown> = {
    incident_id: req.incidentId,
    severity: req.severity,
    is_test: req.isTest,
    escalation_step: req.escalationStep,
  };
  if (sourceType !== "") {
    custom.source_type = sourceType;
  }
  const deviceId = req.deviceId.trim();
  if (deviceId !== "") {
    custom.device_id = deviceId;
  }

  return { aps, custom };
}

function buildLiveActivityPayload(req: SendRequest, nowMs: number): Record<string, unknown> {
  const event = req.event.trim().toLowerCase();
  if (event === "") {
    throw new ValidationError("event is required for liveactivity pushes");
  }
  if (event !== "start" && event !== "update" && event !== "end") {
    throw new ValidationError(
      `unsupported liveactivity event "${req.event}" (expected start, update, or end)`,
    );
  }

  const contentState =
    req.contentState === null
      ? {}
      : validateLiveActivityScalarMap(
          req.contentState,
          allowedLiveActivityContentKeys,
          "content_state",
        );
  const aps: Record<string, unknown> = {
    event,
    "content-state": contentState,
  };

  if (event === "start") {
    const attributesType =
      req.attributesType.trim() !== ""
        ? req.attributesType.trim()
        : req.attributesTypeHyphen.trim();
    if (attributesType === "") {
      throw new ValidationError("attributes_type is required for liveactivity start events");
    }
    if (isForbiddenMediaValue(attributesType)) {
      throw new ValidationError("attributes_type must not contain URLs or media data");
    }
    if (req.attributes === null) {
      throw new ValidationError("attributes is required for liveactivity start events");
    }
    validateNoMedia(req.attributes);
    const attributes = validateLiveActivityScalarMap(
      req.attributes,
      allowedLiveActivityAttributeKeys,
      "attributes",
    );
    aps["attributes-type"] = attributesType;
    aps.attributes = attributes;
  } else if (req.attributes !== null) {
    validateNoMedia(req.attributes);
    validateLiveActivityScalarMap(
      req.attributes,
      allowedLiveActivityAttributeKeys,
      "attributes",
    );
  }

  let timestamp = req.timestamp;
  if (timestamp === 0) {
    timestamp = Math.floor(nowMs / 1000);
  } else if (timestamp < 0) {
    throw new ValidationError("timestamp must be non-negative");
  }
  aps.timestamp = timestamp;

  return aps;
}

export interface PrepareOptions {
  bundleId: string;
  defaultEnvironment?: string;
  allowCriticalAlerts?: boolean;
  nowMs?: number;
}

export function buildPreparedRequest(req: SendRequest, options: PrepareOptions): PreparedRequest {
  const bundleId = options.bundleId.trim();
  if (bundleId === "") {
    throw new ValidationError("APNs bundle ID is not configured");
  }

  const rawToken = resolveDeviceToken(req);
  if (rawToken === "") {
    throw new ValidationError("device_token is required");
  }
  const deviceToken = canonicalizeDeviceToken(rawToken);
  if (deviceToken === null) {
    throw new ValidationError("device_token must be 64-200 hex characters");
  }

  validateRequestStrings(req);
  const environment = normalizeEnvironment(req.environment, options.defaultEnvironment);
  const nowMs = options.nowMs ?? Date.now();
  const allowCriticalAlerts = options.allowCriticalAlerts === true;

  const pushType = req.pushType.trim().toLowerCase();
  if (pushType === "") {
    throw new ValidationError("push_type is required");
  }

  let payload: Record<string, unknown>;
  let topic: string;
  let apnsPushType: "alert" | "liveactivity";

  switch (pushType) {
    case "alert":
    case "critical": {
      const { aps, custom } = buildAlertPayload(
        req,
        pushType === "critical",
        allowCriticalAlerts,
      );
      payload = { ...custom, aps };
      topic = bundleId;
      apnsPushType = "alert";
      break;
    }
    case "liveactivity": {
      const aps = buildLiveActivityPayload(req, nowMs);
      payload = { aps };
      topic = `${bundleId}${LIVE_ACTIVITY_TOPIC_SUFFIX}`;
      apnsPushType = "liveactivity";
      break;
    }
    default:
      throw new ValidationError(`unsupported push_type "${req.pushType}"`);
  }

  const deviceId = req.deviceId.trim();
  if (deviceId !== "") {
    payload.device_id = deviceId;
  }

  const serialized = JSON.stringify(payload);
  validateSerializedPayload(serialized);

  const baseUrl = resolveApnsBaseUrl(environment);
  const url = `${baseUrl}/3/device/${encodeURIComponent(deviceToken)}`;

  return {
    deviceToken,
    environment,
    url,
    topic,
    apnsPushType,
    priority: "10",
    body: serialized,
    payload,
  };
}

export function prepareSendRequest(data: string, options: PrepareOptions): PreparedRequest {
  return buildPreparedRequest(decodeSendRequest(data), options);
}

/* -------------------------------------------------------------------------- */
/* APNs credentials, ES256 JWT signing, and per-isolate token caching         */
/* -------------------------------------------------------------------------- */

export function extractApnsCredentials(env: {
  APNS_KEY_PEM?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
  APNS_BUNDLE_ID?: string;
}): ApnsCredentials | null {
  const keyPem = env.APNS_KEY_PEM?.trim() ?? "";
  const keyId = env.APNS_KEY_ID?.trim() ?? "";
  const teamId = env.APNS_TEAM_ID?.trim() ?? "";
  const bundleId = env.APNS_BUNDLE_ID?.trim() ?? "";

  if (!keyPem || !keyId || !teamId || !bundleId) {
    return null;
  }

  return { keyPem, keyId, teamId, bundleId };
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlEncodeJson(value: unknown): string {
  return base64UrlEncode(textEncoder.encode(JSON.stringify(value)));
}

/**
 * Decodes a PKCS#8 PEM private key (Apple .p8) to raw DER bytes.
 */
export function decodePkcs8Pem(pem: string): Uint8Array {
  const normalized = pem
    .replace(/\\n/g, "\n")
    .replace(/-----BEGIN PRIVATE KEY-----/g, "")
    .replace(/-----END PRIVATE KEY-----/g, "")
    .replace(/\s+/g, "");

  if (normalized.length === 0) {
    throw new Error("Empty PKCS#8 PEM key");
  }

  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Signs an Apple APNs provider authentication JWT (ES256 / P-256) using native Web Crypto.
 * Web Crypto ECDSA produces a raw 64-byte IEEE P1363 (r || s) signature, matching JWS ES256 directly.
 */
export async function signApnsJwt(
  creds: Pick<ApnsCredentials, "keyPem" | "keyId" | "teamId">,
  nowMs = Date.now(),
): Promise<string> {
  const pkcs8Bytes = decodePkcs8Pem(creds.keyPem);
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8Bytes,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );

  const header = base64UrlEncodeJson({ alg: "ES256", kid: creds.keyId });
  const payload = base64UrlEncodeJson({
    iss: creds.teamId,
    iat: Math.floor(nowMs / 1000),
  });
  const signingInput = `${header}.${payload}`;

  const signatureBuffer = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    textEncoder.encode(signingInput),
  );

  const signatureB64 = base64UrlEncode(new Uint8Array(signatureBuffer));
  return `${signingInput}.${signatureB64}`;
}

let cachedApnsJwt: CachedApnsJwt | null = null;

export async function getOrCreateApnsJwt(
  creds: ApnsCredentials,
  nowMs = Date.now(),
): Promise<string> {
  const cacheKey = `${creds.keyId}:${creds.teamId}:${creds.keyPem}`;
  if (cachedApnsJwt !== null && cachedApnsJwt.cacheKey === cacheKey) {
    const ageMs = nowMs - cachedApnsJwt.issuedAtMs;
    if (ageMs >= 0 && ageMs < APNS_JWT_TTL_MS) {
      return cachedApnsJwt.token;
    }
  }

  const token = await signApnsJwt(creds, nowMs);
  cachedApnsJwt = {
    token,
    issuedAtMs: nowMs,
    cacheKey,
  };
  return token;
}

export function clearCachedApnsJwt(): void {
  cachedApnsJwt = null;
}

/* -------------------------------------------------------------------------- */
/* APNs dispatch                                                              */
/* -------------------------------------------------------------------------- */

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return "";
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value) {
        continue;
      }

      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel();
        break;
      }

      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        await reader.cancel();
        break;
      }

      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}

// Official Apple APNs error reason strings. Logs only ever emit these known
// identifiers (or "Unknown"), never arbitrary upstream response text.
const KNOWN_APNS_REASONS = new Set([
  "BadCollapseId",
  "BadDeviceToken",
  "BadExpirationDate",
  "BadMessageId",
  "BadPriority",
  "BadTopic",
  "DeviceTokenNotForTopic",
  "DuplicateHeaders",
  "IdleTimeout",
  "InvalidPushType",
  "MissingDeviceToken",
  "MissingTopic",
  "PayloadEmpty",
  "TopicDisallowed",
  "BadCertificate",
  "BadCertificateEnvironment",
  "ExpiredProviderToken",
  "Forbidden",
  "InvalidProviderToken",
  "MissingProviderToken",
  "TooManyProviderTokenUpdates",
  "BadPath",
  "MethodNotAllowed",
  "ExpiredToken",
  "Unregistered",
  "PayloadTooLarge",
  "TooManyRequests",
  "InternalServerError",
  "ServiceUnavailable",
  "Shutdown",
]);

function parseApnsErrorReason(bodyText: string): string | null {
  if (!bodyText) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (
      isPlainObject(parsed) &&
      "reason" in parsed &&
      typeof parsed.reason === "string" &&
      parsed.reason.length > 0
    ) {
      return parsed.reason;
    }
  } catch {
    return null;
  }
  return null;
}

function isRetryableApnsResponse(statusCode: number, reason: string): boolean {
  switch (reason) {
    case "ExpiredProviderToken":
    case "TooManyProviderTokenUpdates":
    case "TooManyRequests":
    case "InternalServerError":
    case "ServiceUnavailable":
    case "Shutdown":
      return true;
    default:
      break;
  }
  return statusCode === 429 || statusCode >= 500;
}

function isInvalidTokenReason(reason: string): boolean {
  switch (reason) {
    case "BadDeviceToken":
    case "Unregistered":
    case "DeviceTokenNotForTopic":
      return true;
    default:
      return false;
  }
}

export interface DispatchApnsOptions {
  prepared: PreparedRequest;
  jwt: string;
  timeoutMs?: number;
}

/**
 * Sends one prepared APNs request and maps the result to the shared SendResult contract.
 * Never logs device tokens, alert title/subtitle/body, or credentials.
 */
export async function sendPreparedApnsRequest(
  options: DispatchApnsOptions,
): Promise<SendResult> {
  const { prepared, jwt, timeoutMs = DEFAULT_APNS_TIMEOUT_MS } = options;

  // Defense-in-depth: revalidate the exact serialized JSON handed to APNs.
  validateSerializedPayload(prepared.body);

  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new Error("APNs request timed out")),
    timeoutMs,
  );

  try {
    const response = await fetch(prepared.url, {
      method: "POST",
      redirect: "manual",
      headers: {
        authorization: `bearer ${jwt}`,
        "apns-topic": prepared.topic,
        "apns-push-type": prepared.apnsPushType,
        "apns-priority": prepared.priority,
        "content-type": "application/json",
      },
      body: prepared.body,
      signal: controller.signal,
    });

    const apnsId = response.headers.get("apns-id") ?? "";

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      console.warn(
        JSON.stringify({
          event: "apns_redirect_rejected",
          status: response.status,
        }),
      );
      return makeSendResult({
        ok: false,
        status_code: response.status,
        apns_id: apnsId,
        reason: "RedirectRejected",
        retryable: false,
        invalid_token: false,
      });
    }

    if (response.status === 200) {
      await response.body?.cancel();
      return makeSendResult({
        ok: true,
        status_code: 200,
        apns_id: apnsId,
        reason: "",
      });
    }

    const errorText = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
    const reason = parseApnsErrorReason(errorText) ?? "Unknown";
    const invalidToken = isInvalidTokenReason(reason);
    const retryable = isRetryableApnsResponse(response.status, reason);
    const logReason = KNOWN_APNS_REASONS.has(reason) ? reason : "Unknown";

    console.warn(
      JSON.stringify({
        event: "apns_delivery_failed",
        status: response.status,
        reason: logReason,
        invalid_token: invalidToken,
      }),
    );

    return makeSendResult({
      ok: false,
      status_code: response.status,
      apns_id: apnsId,
      reason,
      retryable,
      invalid_token: invalidToken,
    });
  } catch (error) {
    const timedOut =
      controller.signal.aborted || (error instanceof Error && error.name === "AbortError");
    console.error(
      JSON.stringify({
        event: "apns_fetch_error",
        timeout: timedOut,
        error_name: error instanceof Error ? error.name : typeof error,
      }),
    );
    return makeSendResult({
      ok: false,
      status_code: 0,
      reason: "NetworkError",
      retryable: true,
      invalid_token: false,
    });
  } finally {
    clearTimeout(timer);
  }
}

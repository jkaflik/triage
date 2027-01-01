/** OIDC Authorization Code flow with PKCE for direct browser or server-assisted token exchange. */
import { tStatic } from "./i18n";
import type { AuthConfig, TokenExchangeMode } from "./types";

const PENDING_KEY = "triage.oidc.pending";
const OIDC_TIMEOUT_MS = 15_000;

export type OidcErrorKind = "terminal" | "transient";

export class OidcError extends Error {
  constructor(
    readonly kind: OidcErrorKind,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "OidcError";
  }
}

export const isTerminalOidcError = (error: unknown): boolean =>
  error instanceof OidcError && error.kind === "terminal";

export interface OidcTokens {
  token: string;
  refreshToken?: string;
  refreshCookie?: boolean;
  /** True when the server set a durable `triage_session` cookie for this sign-in. */
  webSession?: boolean;
  subject?: string;
  expiresAtMs?: number;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint?: string;
}

interface Pending {
  /** API address, issuer, client and mode the sign-in was started for. */
  origin: string;
  issuer: string;
  clientId: string;
  exchangeMode: TokenExchangeMode;
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
}

interface TokenResponse {
  id_token?: string;
  access_token?: string;
  refresh_token?: string;
  refresh_cookie?: boolean;
  web_session?: boolean;
  expires_in?: number;
  token_type?: string;
  error?: string;
  error_description?: string;
  message?: string;
}

interface IdTokenClaims {
  iss?: unknown;
  sub?: unknown;
  aud?: unknown;
  azp?: unknown;
  nonce?: unknown;
  exp?: unknown;
}

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const random = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

const redirectUri = () => window.location.origin + window.location.pathname;

export const normalizeIssuer = (url: string) => url.trim().replace(/\/+$/, "");

export const exchangeModeOf = (config: Pick<AuthConfig, "token_exchange_mode"> | null | undefined): TokenExchangeMode =>
  config?.token_exchange_mode === "server" ? "server" : "direct";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isSecureUrl(url: string | undefined): boolean {
  const parsed = url && URL.canParse(url) ? new URL(url) : null;
  if (!parsed) return false;
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname);
}

/** Codes and tokens travel to these addresses, so plain HTTP is only allowed on loopback. */
function requireSecure(url: string | undefined, what: string) {
  if (!isSecureUrl(url)) throw new OidcError("terminal", tStatic("oidc.httpsRequired", { what }));
}

function requireSecureRelay(origin: string) {
  if (!isSecureUrl(origin)) throw new OidcError("terminal", tStatic("oidc.relayHttpsRequired"));
}

/** Keeps the abort timer active across both header receipt and full response body reading. */
export async function fetchBodyWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = OIDC_TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; text: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } catch {
    throw new OidcError("transient", tStatic("http.unreachable"));
  } finally {
    clearTimeout(timer);
  }
}

function parseJsonBody<T>(text: string): T | null {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

async function discover(config: AuthConfig): Promise<Discovery> {
  const issuer = normalizeIssuer(config.issuer_url);
  requireSecure(issuer, tStatic("oidc.whatAddress"));
  const res = await fetchBodyWithTimeout(`${issuer}/.well-known/openid-configuration`, { redirect: "error" }).catch(() => null);
  if (!res?.ok) throw new OidcError("transient", tStatic("oidc.discoveryFailed"), res?.status);
  const doc = parseJsonBody<Discovery>(res.text);
  if (!doc) throw new OidcError("transient", tStatic("oidc.discoveryFailed"), res.status);
  if (normalizeIssuer(doc.issuer ?? "") !== issuer) throw new OidcError("terminal", tStatic("oidc.issuerMismatch"));
  requireSecure(doc.authorization_endpoint, tStatic("oidc.whatAuth"));
  if (exchangeModeOf(config) === "direct") {
    requireSecure(doc.token_endpoint, tStatic("oidc.whatToken"));
  }
  return doc;
}

export async function startSignIn(config: AuthConfig, origin: string): Promise<void> {
  if (!crypto.subtle) throw new OidcError("terminal", tStatic("oidc.subtleRequired"));
  const mode = exchangeModeOf(config);
  if (mode === "server") requireSecureRelay(origin);
  const doc = await discover(config);
  const pending: Pending = {
    origin,
    issuer: normalizeIssuer(config.issuer_url),
    clientId: config.client_id,
    exchangeMode: mode,
    state: random(),
    nonce: random(),
    verifier: random(),
    returnTo: window.location.hash,
  };
  sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pending.verifier));
  const url = new URL(doc.authorization_endpoint);
  url.search = new URLSearchParams({
    ...Object.fromEntries(url.searchParams),
    response_type: "code",
    client_id: config.client_id,
    redirect_uri: redirectUri(),
    scope: config.scopes || "openid profile email",
    state: pending.state,
    nonce: pending.nonce,
    code_challenge: base64Url(new Uint8Array(digest)),
    code_challenge_method: "S256",
  }).toString();
  window.location.assign(url);
}

function parseClaims(jwt: string): IdTokenClaims | null {
  try {
    const parts = jwt.split(".");
    if (parts.length !== 3 || !parts[1]) return null;
    const base64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), "=");
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as IdTokenClaims) : null;
  } catch {
    return null;
  }
}

function validateAudience(claims: IdTokenClaims, clientId: string): boolean {
  const { aud, azp } = claims;
  if (azp !== undefined && (typeof azp !== "string" || azp !== clientId)) {
    return false;
  }
  if (typeof aud === "string") {
    return aud.length > 0 && aud === clientId;
  }
  if (Array.isArray(aud)) {
    if (aud.length === 0) return false;
    if (!aud.every((entry): entry is string => typeof entry === "string" && entry.length > 0)) return false;
    if (!aud.includes(clientId)) return false;
    if (aud.length > 1 && azp !== clientId) return false;
    return true;
  }
  return false;
}

function validateIdToken(
  idToken: string,
  config: AuthConfig,
  options: { nonce?: string; expectedSubject?: string; strict: boolean },
): { exp?: number; sub?: string } {
  const claims = parseClaims(idToken);
  if (!claims) throw new OidcError("terminal", tStatic("oidc.nonceMismatch"));
  if (options.nonce !== undefined && claims.nonce !== options.nonce) {
    throw new OidcError("terminal", tStatic("oidc.nonceMismatch"));
  }
  if (options.strict || claims.iss !== undefined) {
    if (typeof claims.iss !== "string" || !claims.iss || normalizeIssuer(claims.iss) !== normalizeIssuer(config.issuer_url)) {
      throw new OidcError("terminal", tStatic("oidc.tokenIssuerMismatch"));
    }
  }
  if (options.strict || claims.aud !== undefined || claims.azp !== undefined) {
    if (!validateAudience(claims, config.client_id)) {
      throw new OidcError("terminal", tStatic("oidc.tokenAudienceMismatch"));
    }
  }
  if (options.strict || claims.exp !== undefined) {
    if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || claims.exp * 1000 <= Date.now()) {
      throw new OidcError("terminal", tStatic("oidc.tokenExpired"));
    }
  }
  const sub = typeof claims.sub === "string" && claims.sub.trim() ? claims.sub.trim() : undefined;
  if (options.expectedSubject !== undefined && sub !== options.expectedSubject) {
    throw new OidcError("terminal", tStatic("oidc.differentServer"));
  }
  return { exp: typeof claims.exp === "number" ? claims.exp : undefined, sub };
}

function extractTokens(
  body: TokenResponse,
  config: AuthConfig,
  options: { nonce?: string; expectedSubject?: string; strict: boolean; fallbackRefreshToken?: string },
): OidcTokens {
  const rawIdToken = typeof body.id_token === "string" ? body.id_token.trim() : "";
  const requireIdToken = options.strict || options.nonce !== undefined;

  let idClaims: { exp?: number; sub?: string } | undefined;
  if (requireIdToken) {
    if (!rawIdToken) throw new OidcError("terminal", tStatic("oidc.noIdToken"));
    idClaims = validateIdToken(rawIdToken, config, {
      nonce: options.nonce,
      expectedSubject: options.expectedSubject,
      strict: options.strict,
    });
  } else if (rawIdToken) {
    idClaims = validateIdToken(rawIdToken, config, { expectedSubject: options.expectedSubject, strict: false });
  }

  // Server mode strictly uses the validated ID token; never fall back to an unvalidated access_token.
  const token = options.strict ? rawIdToken : rawIdToken || (typeof body.access_token === "string" ? body.access_token.trim() : "");
  if (!token) throw new OidcError("terminal", tStatic("oidc.noToken"));
  const exp = idClaims?.exp;
  const refreshCookie = typeof body.refresh_cookie === "boolean" ? body.refresh_cookie : undefined;
  return {
    token,
    refreshToken: refreshCookie === true ? undefined : body.refresh_token || options.fallbackRefreshToken,
    refreshCookie,
    webSession: body.web_session === true,
    subject: idClaims?.sub,
    expiresAtMs: exp ? exp * 1000 : body.expires_in ? Date.now() + body.expires_in * 1000 : undefined,
  };
}

function errorKindForStatus(status: number): OidcErrorKind {
  return status === 400 || status === 401 || status === 403 ? "terminal" : "transient";
}

function errorMessageFromText(text: string, fallback: string): string {
  const body = parseJsonBody<TokenResponse>(text);
  return body?.error_description || body?.message || body?.error || fallback;
}

/** `nonce` is set for a new sign-in, which must return an ID token that repeats it. */
async function requestDirectTokens(
  config: AuthConfig,
  params: Record<string, string>,
  options: { nonce?: string; expectedSubject?: string; fallbackRefreshToken?: string } = {},
): Promise<OidcTokens> {
  const doc = await discover(config);
  const res = await fetchBodyWithTimeout(doc.token_endpoint!, {
    method: "POST",
    redirect: "error",
    body: new URLSearchParams({ client_id: config.client_id, ...params }),
  });
  if (!res.ok) {
    throw new OidcError(
      errorKindForStatus(res.status),
      errorMessageFromText(res.text, tStatic("oidc.refused")),
      res.status,
    );
  }
  const body = parseJsonBody<TokenResponse>(res.text);
  if (!body) throw new OidcError("transient", tStatic("oidc.refused"), res.status);
  return extractTokens(body, config, { ...options, strict: false });
}

async function requestServerTokens(
  config: AuthConfig,
  origin: string,
  path: string,
  payload: Record<string, string>,
  fallbackError: string,
  options: { nonce?: string; expectedSubject?: string; fallbackRefreshToken?: string } = {},
): Promise<OidcTokens> {
  requireSecureRelay(origin);
  const cleanOrigin = origin.replace(/\/+$/, "");
  const res = await fetchBodyWithTimeout(`${cleanOrigin}${path}`, {
    method: "POST",
    redirect: "error",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new OidcError(
      errorKindForStatus(res.status),
      errorMessageFromText(res.text, fallbackError),
      res.status,
    );
  }
  const body = parseJsonBody<TokenResponse>(res.text);
  if (!body) throw new OidcError("transient", fallbackError, res.status);
  return extractTokens(body, config, { ...options, strict: true });
}

/** Asks the API to mint a durable browser session from an ID token the browser already holds. */
export async function establishWebSession(origin: string, idToken: string): Promise<boolean> {
  if (!isSecureUrl(origin) || !idToken.trim()) return false;
  const cleanOrigin = origin.replace(/\/+$/, "");
  try {
    const res = await fetchBodyWithTimeout(`${cleanOrigin}/api/auth/session`, {
      method: "POST",
      redirect: "error",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${idToken.trim()}`,
      },
      body: "{}",
    });
    if (!res.ok) return false;
    const body = parseJsonBody<{ web_session?: boolean }>(res.text);
    return body?.web_session === true;
  } catch {
    return false;
  }
}

export async function logoutWebSession(origin: string): Promise<boolean> {
  if (!isSecureUrl(origin)) return false;
  const cleanOrigin = origin.replace(/\/+$/, "");
  try {
    const res = await fetchBodyWithTimeout(
      `${cleanOrigin}/api/auth/session/logout`,
      {
        method: "POST",
        redirect: "error",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
      5_000,
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function logoutServerSession(origin: string): Promise<boolean> {
  if (!isSecureUrl(origin)) return false;
  const cleanOrigin = origin.replace(/\/+$/, "");
  try {
    const res = await fetchBodyWithTimeout(
      `${cleanOrigin}/api/auth/oidc/logout`,
      {
        method: "POST",
        redirect: "error",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      },
      5_000,
    );
    return res.ok;
  } catch {
    return false;
  }
}

export async function refreshTokens(
  config: AuthConfig,
  refreshToken: string | undefined,
  origin?: string,
  exchangeMode: TokenExchangeMode = exchangeModeOf(config),
  expectedSubject?: string,
): Promise<OidcTokens> {
  if (exchangeMode === "server") {
    const targetOrigin = origin || (typeof window !== "undefined" ? window.location.origin : "");
    const payload: Record<string, string> = { session_mode: "cookie" };
    if (refreshToken) payload.refresh_token = refreshToken;
    return requestServerTokens(
      config,
      targetOrigin,
      "/api/auth/oidc/refresh",
      payload,
      tStatic("oidc.refreshFailed"),
      { fallbackRefreshToken: refreshToken, expectedSubject },
    );
  }
  if (!refreshToken) throw new OidcError("terminal", tStatic("oidc.refreshFailed"));
  return requestDirectTokens(
    config,
    { grant_type: "refresh_token", refresh_token: refreshToken },
    { fallbackRefreshToken: refreshToken, expectedSubject },
  );
}

/** True when this page load is the identity provider sending the user back. */
export function isCallback(): boolean {
  const params = new URLSearchParams(window.location.search);
  return params.has("state") && (params.has("code") || params.has("error"));
}

export async function finishSignIn(config: AuthConfig, origin: string): Promise<OidcTokens> {
  const params = new URLSearchParams(window.location.search);
  const pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) ?? "null") as Pending | null;
  sessionStorage.removeItem(PENDING_KEY);
  window.history.replaceState(null, "", window.location.pathname + (pending?.returnTo ?? ""));
  if (!pending || params.get("state") !== pending.state) throw new OidcError("terminal", tStatic("oidc.linkExpired"));
  const failure = params.get("error");
  if (failure) throw new OidcError("terminal", params.get("error_description") ?? tStatic("oidc.failedWith", { error: failure }));
  const mode = exchangeModeOf(config);
  if (
    !pending.nonce ||
    pending.origin !== origin ||
    pending.issuer !== normalizeIssuer(config.issuer_url) ||
    pending.clientId !== config.client_id ||
    pending.exchangeMode !== mode
  ) {
    throw new OidcError("terminal", tStatic("oidc.differentServer"));
  }
  if (mode === "server") {
    return requestServerTokens(
      config,
      origin,
      "/api/auth/oidc/exchange",
      {
        code: params.get("code") ?? "",
        code_verifier: pending.verifier,
        redirect_uri: redirectUri(),
        nonce: pending.nonce,
        session_mode: "cookie",
      },
      tStatic("oidc.exchangeFailed"),
      { nonce: pending.nonce },
    );
  }
  return requestDirectTokens(
    config,
    {
      grant_type: "authorization_code",
      code: params.get("code") ?? "",
      redirect_uri: redirectUri(),
      code_verifier: pending.verifier,
    },
    { nonce: pending.nonce },
  );
}

/** Stored sign-in. Every credential is bound to the API address, and for OIDC the issuer, client, and mode. */
import { ApiError, uuid } from "./http";
import { tStatic } from "./i18n";
import { exchangeModeOf, isTerminalOidcError, normalizeIssuer, refreshTokens } from "./oidc";
import type { AuthConfig, TokenExchangeMode } from "./types";

export const CREDENTIALS_KEY = "triage.credentials";
/** Cross-tab signal that a cookie session is active. The value is a non-secret generation, not a credential. */
export const WEB_SESSION_KEY = "triage.webSession";
export const SIGNED_OUT_KEY = "triage.signedOut";
export const TOKEN_REFRESH_MARGIN_MS = 60_000;
const REFRESH_KEY = "triage.refresh";

export interface SignIn {
  kind: "bearer" | "oidc";
  token: string;
  /** Normalized API address; see `apiOrigin`. */
  origin: string;
  /** Set for OIDC only. */
  issuer?: string;
  clientId?: string;
  subject?: string;
  exchangeMode?: TokenExchangeMode;
  refreshToken?: string;
  /** True when the server holds the refresh token in an HttpOnly cookie. */
  refreshCookie?: boolean;
  expiresAtMs?: number;
  remember: boolean;
}

/** `session` ties the refresh token, which is stored apart, to the sign-in it came from. */
export type Credentials = SignIn & { session: string };

/** The address credentials are bound to. An empty base URL means the server hosts this page. */
export function apiOrigin(baseUrl: string): string {
  try {
    const url = new URL(baseUrl || "/", window.location.origin);
    return url.origin + url.pathname.replace(/\/+$/, "");
  } catch {
    return baseUrl;
  }
}

function parse<T>(raw: string | null): T | null {
  try {
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** The saved sign-in for this API address, or null when there is none or it belongs to another one. */
export function readCredentials(origin: string): Credentials | null {
  for (const storage of [sessionStorage, localStorage]) {
    const saved = parse<Credentials>(storage.getItem(CREDENTIALS_KEY));
    if (!saved?.token || !saved.session || saved.origin !== origin) continue;
    const refresh = parse<{ session: string; refreshToken: string }>(sessionStorage.getItem(REFRESH_KEY));
    return { ...saved, refreshToken: refresh?.session === saved.session ? refresh.refreshToken : undefined };
  }
  return null;
}

/** Checks whether stored OIDC credentials still match the server's authoritative AuthConfig. */
export function isCredentialCompatible(saved: Pick<Credentials, "kind" | "issuer" | "clientId" | "exchangeMode">, config: AuthConfig): boolean {
  if (saved.kind !== "oidc") return true;
  if (!config.enabled) return false;
  if (saved.issuer !== normalizeIssuer(config.issuer_url)) return false;
  if (saved.clientId !== undefined && saved.clientId !== config.client_id) return false;
  if (saved.exchangeMode !== undefined && saved.exchangeMode !== exchangeModeOf(config)) return false;
  return true;
}

/** Grows on every sign-in and sign-out, so work started before one can tell that it is out of date. */
let epoch = 0;

function erase() {
  sessionStorage.removeItem(CREDENTIALS_KEY);
  sessionStorage.removeItem(REFRESH_KEY);
  localStorage.removeItem(CREDENTIALS_KEY);
}

function store({ refreshToken, ...saved }: Credentials) {
  const primary = saved.remember ? localStorage : sessionStorage;
  const secondary = saved.remember ? sessionStorage : localStorage;
  // Write the new value before removing the other copy. Removing localStorage first emits a
  // cross-tab `storage` event with a null value and signs the other tab out mid-refresh.
  primary.setItem(CREDENTIALS_KEY, JSON.stringify(saved));
  secondary.removeItem(CREDENTIALS_KEY);
  sessionStorage.removeItem(REFRESH_KEY);
  // A refresh token outlives the session it came from, so it is never written to localStorage.
  if (refreshToken) sessionStorage.setItem(REFRESH_KEY, JSON.stringify({ session: saved.session, refreshToken }));
}

export function saveSignIn(signIn: SignIn): string {
  epoch++;
  localStorage.removeItem(SIGNED_OUT_KEY);
  localStorage.removeItem(WEB_SESSION_KEY);
  const session = uuid();
  store({ ...signIn, session });
  return session;
}

export function clearCredentials() {
  epoch++;
  erase();
}

export function markSignedOut() {
  localStorage.setItem(SIGNED_OUT_KEY, "1");
  localStorage.removeItem(WEB_SESSION_KEY);
}

/** Records a durable cookie session and clears an explicit sign-out so the next tab can restore it. */
export function noteWebSession(ref = "1") {
  const next = ref.trim() || "1";
  localStorage.setItem(WEB_SESSION_KEY, next);
  localStorage.removeItem(SIGNED_OUT_KEY);
}

export function webSessionRef(): string | null {
  return localStorage.getItem(WEB_SESSION_KEY);
}

export function isSignedOut(): boolean {
  return localStorage.getItem(SIGNED_OUT_KEY) === "1";
}

/**
 * Signs out locally (setting a persistent sign-out marker so cold-boot cookie recovery cannot
 * silently log the user back in) and serializes server-side cookie clearing under the cross-tab
 * refresh lock so an in-flight refresh cannot race and re-issue a cookie afterwards.
 */
export async function signOutCredentials(origin: string, serverLogout?: () => Promise<boolean>): Promise<boolean> {
  epoch++;
  markSignedOut();
  erase();
  if (!serverLogout) return true;
  return withCrossTabRefreshLock(origin, async () => serverLogout());
}

let refreshing: { session: string; result: Promise<string | null> } | null = null;

export interface CurrentTokenOptions {
  /** If set, rejects with a `session_changed` error when stored credentials belong to a different session. */
  expectedSession?: string;
  /** Invoked when a bound session detects that storage switched to another session or cleared. */
  onSessionChanged?: () => void;
  /** Invoked when an OIDC token refresh succeeds and is committed to storage. */
  onRefreshed?: (session: string) => void;
  /** Token that just received 401 from the API; forces a refresh unless another tab already rotated it. */
  rejectedToken?: string;
}

export async function withCrossTabRefreshLock<T>(origin: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (locks && typeof locks.request === "function") {
    return locks.request(`triage.oidc.refresh:${origin}`, fn);
  }
  return fn();
}

/**
 * Returns the bearer token for one API address, renewing an OIDC token shortly before it expires.
 * A renewal that finishes after the user signed out, signed in again or changed server is dropped.
 * Transient network/5xx errors preserve the refresh token and avoid sending an already-expired token.
 */
export async function currentToken(
  origin: string,
  config: AuthConfig | null,
  refresh: typeof refreshTokens = refreshTokens,
  options?: CurrentTokenOptions,
): Promise<string | null> {
  const saved = readCredentials(origin);
  if (options?.expectedSession !== undefined && saved?.session !== options.expectedSession) {
    options.onSessionChanged?.();
    throw new ApiError(401, "session_changed", tStatic("signIn.problemExpiredText"));
  }
  if (!saved) return null;
  if (saved.kind === "oidc" && config && !isCredentialCompatible(saved, config)) {
    if (options?.rejectedToken && saved.token === options.rejectedToken) return null;
    return saved.expiresAtMs !== undefined && saved.expiresAtMs <= Date.now() ? null : saved.token;
  }
  const forced = Boolean(options?.rejectedToken && saved.token === options.rejectedToken);
  const expiring = saved.expiresAtMs !== undefined && saved.expiresAtMs - Date.now() < TOKEN_REFRESH_MARGIN_MS;
  const authoritativeMode = config ? exchangeModeOf(config) : undefined;
  const hasCookieRefresh = saved.kind === "oidc" && authoritativeMode === "server" && saved.refreshCookie === true;
  const canRefresh = Boolean(config) && (Boolean(saved.refreshToken) || hasCookieRefresh);
  if ((!expiring && !forced) || !canRefresh || !config || !authoritativeMode) {
    if (forced) return null;
    return saved.token;
  }
  if (refreshing?.session === saved.session) return refreshing.result;

  const started = epoch;
  // The session check also covers a sign-out in another tab, which this tab's epoch cannot see.
  const isCurrent = () => epoch === started && !isSignedOut() && readCredentials(origin)?.session === saved.session;
  const run = {
    session: saved.session,
    result: withCrossTabRefreshLock(origin, async () => {
      const latest = readCredentials(origin);
      if (!isCurrent() || !latest) return null;
      const latestFresh = latest.expiresAtMs === undefined || latest.expiresAtMs - Date.now() >= TOKEN_REFRESH_MARGIN_MS;
      if (latest.token !== saved.token && latestFresh && latest.token !== options?.rejectedToken) {
        options?.onRefreshed?.(latest.session);
        return latest.token;
      }
      try {
        const next = latest.subject !== undefined
          ? await refresh(config, latest.refreshToken, origin, authoritativeMode, latest.subject)
          : await refresh(config, latest.refreshToken, origin, authoritativeMode);
        if (!isCurrent()) return null;
        if (latest.subject && next.subject && next.subject !== latest.subject) {
          clearCredentials();
          return null;
        }
        const nextCookie = next.refreshCookie !== undefined ? next.refreshCookie : latest.refreshCookie;
        store({
          ...latest,
          ...next,
          clientId: config.client_id,
          subject: next.subject ?? latest.subject,
          exchangeMode: authoritativeMode,
          refreshToken: nextCookie === true ? undefined : (next.refreshToken ?? latest.refreshToken),
          refreshCookie: nextCookie,
        });
        options?.onRefreshed?.(latest.session);
        return next.token;
      } catch (error: unknown) {
        if (!isCurrent()) return null;
        if (isTerminalOidcError(error)) {
          clearCredentials();
          return null;
        }
        // Transient connectivity/5xx error: preserve refreshToken. If the current token is already
        // expired or was just rejected with 401, fail transiently instead of sending it again.
        if (forced || (latest.expiresAtMs !== undefined && latest.expiresAtMs <= Date.now())) {
          throw new ApiError(0, "unreachable", tStatic("http.unreachable"));
        }
        return latest.token;
      }
    }).finally(() => {
      if (refreshing === run) refreshing = null;
    }),
  };
  refreshing = run;
  return run.result;
}

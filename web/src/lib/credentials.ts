/** Stored sign-in. Every credential is bound to the API address, and for OIDC the issuer, client, and mode. */
import { ApiError, uuid } from "./http";
import { tStatic } from "./i18n";
import { exchangeModeOf, isTerminalOidcError, normalizeIssuer, refreshTokens, type OidcTokens } from "./oidc";
import type { AuthConfig, TokenExchangeMode } from "./types";

export const CREDENTIALS_KEY = "triage.credentials";
const REFRESH_KEY = "triage.refresh";

export interface SignIn {
  kind: "bearer" | "oidc";
  token: string;
  /** Normalized API address; see `apiOrigin`. */
  origin: string;
  /** Set for OIDC only. */
  issuer?: string;
  clientId?: string;
  exchangeMode?: TokenExchangeMode;
  refreshToken?: string;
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
  erase();
  (saved.remember ? localStorage : sessionStorage).setItem(CREDENTIALS_KEY, JSON.stringify(saved));
  // A refresh token outlives the session it came from, so it is never written to localStorage.
  if (refreshToken) sessionStorage.setItem(REFRESH_KEY, JSON.stringify({ session: saved.session, refreshToken }));
}

export function saveSignIn(signIn: SignIn): string {
  epoch++;
  const session = uuid();
  store({ ...signIn, session });
  return session;
}

export function clearCredentials() {
  epoch++;
  erase();
}

let refreshing: { session: string; result: Promise<string | null> } | null = null;

export interface CurrentTokenOptions {
  /** If set, rejects with a `session_changed` error when stored credentials belong to a different session. */
  expectedSession?: string;
  /** Invoked when a bound session detects that storage switched to another session or cleared. */
  onSessionChanged?: () => void;
  /** Invoked when an OIDC token refresh succeeds and is committed to storage. */
  onRefreshed?: (session: string) => void;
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
    return saved.expiresAtMs !== undefined && saved.expiresAtMs <= Date.now() ? null : saved.token;
  }
  const expiring = saved.expiresAtMs !== undefined && saved.expiresAtMs - Date.now() < 60_000;
  if (!expiring || !saved.refreshToken || !config) return saved.token;
  if (refreshing?.session === saved.session) return refreshing.result;

  const started = epoch;
  // The session check also covers a sign-out in another tab, which this tab's epoch cannot see.
  const isCurrent = () => epoch === started && readCredentials(origin)?.session === saved.session;
  const authoritativeMode = exchangeModeOf(config);
  const run = {
    session: saved.session,
    result: refresh(config, saved.refreshToken, origin, authoritativeMode)
      .then(
        (next: OidcTokens) => {
          if (!isCurrent()) return null;
          store({
            ...saved,
            ...next,
            clientId: config.client_id,
            exchangeMode: authoritativeMode,
            refreshToken: next.refreshToken ?? saved.refreshToken,
          });
          options?.onRefreshed?.(saved.session);
          return next.token;
        },
        (error: unknown) => {
          if (!isCurrent()) return null;
          if (isTerminalOidcError(error)) {
            clearCredentials();
            return null;
          }
          // Transient connectivity/5xx error: preserve refreshToken. If the current token is already
          // expired, fail transiently instead of sending it to `/api/*` where a 401 would wipe the session.
          if (saved.expiresAtMs !== undefined && saved.expiresAtMs <= Date.now()) {
            throw new ApiError(0, "unreachable", tStatic("http.unreachable"));
          }
          return saved.token;
        },
      )
      .finally(() => {
        if (refreshing === run) refreshing = null;
      }),
  };
  refreshing = run;
  return run.result;
}

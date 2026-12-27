/** Stored sign-in. Every credential is bound to the API address, and for OIDC the issuer, it was obtained for. */
import { uuid } from "./http";
import { normalizeIssuer, refreshTokens, type OidcTokens } from "./oidc";
import type { AuthConfig } from "./types";

const CREDENTIALS_KEY = "triage.credentials";
const REFRESH_KEY = "triage.refresh";

export interface SignIn {
  kind: "bearer" | "oidc";
  token: string;
  /** Normalized API address; see `apiOrigin`. */
  origin: string;
  /** Set for OIDC only. */
  issuer?: string;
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

export function saveSignIn(signIn: SignIn) {
  epoch++;
  store({ ...signIn, session: uuid() });
}

export function clearCredentials() {
  epoch++;
  erase();
}

let refreshing: { session: string; result: Promise<string | null> } | null = null;

/**
 * Returns the bearer token for one API address, renewing an OIDC token shortly before it expires.
 * A renewal that finishes after the user signed out, signed in again or changed server is dropped.
 */
export async function currentToken(origin: string, config: AuthConfig | null, refresh: typeof refreshTokens = refreshTokens): Promise<string | null> {
  const saved = readCredentials(origin);
  if (!saved) return null;
  const expiring = saved.expiresAtMs !== undefined && saved.expiresAtMs - Date.now() < 60_000;
  if (!expiring || !saved.refreshToken || !config || normalizeIssuer(config.issuer_url) !== saved.issuer) return saved.token;
  if (refreshing?.session === saved.session) return refreshing.result;

  const started = epoch;
  // The session check also covers a sign-out in another tab, which this tab's epoch cannot see.
  const isCurrent = () => epoch === started && readCredentials(origin)?.session === saved.session;
  const run = {
    session: saved.session,
    result: refresh(config, saved.refreshToken)
      .then(
        (next: OidcTokens) => {
          if (!isCurrent()) return null;
          store({ ...saved, ...next, refreshToken: next.refreshToken ?? saved.refreshToken });
          return next.token;
        },
        () => (isCurrent() ? saved.token : null),
      )
      .finally(() => {
        if (refreshing === run) refreshing = null;
      }),
  };
  refreshing = run;
  return run.result;
}

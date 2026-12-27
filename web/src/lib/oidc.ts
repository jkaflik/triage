/** OIDC Authorization Code flow with PKCE for a public browser client. */
import type { AuthConfig } from "./types";

const PENDING_KEY = "triage.oidc.pending";

export interface OidcTokens {
  token: string;
  refreshToken?: string;
  expiresAtMs?: number;
}

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
}

interface Pending {
  /** API address and issuer the sign-in was started for. */
  origin: string;
  issuer: string;
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
}

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

const random = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

const redirectUri = () => window.location.origin + window.location.pathname;

export const normalizeIssuer = (url: string) => url.trim().replace(/\/+$/, "");

/** Codes and tokens travel to these addresses, so plain HTTP is only allowed on this computer. */
function requireSecure(url: string | undefined, what: string) {
  const parsed = url && URL.canParse(url) ? new URL(url) : null;
  const local = parsed?.protocol === "http:" && ["localhost", "127.0.0.1"].includes(parsed.hostname);
  if (parsed?.protocol !== "https:" && !local) throw new Error(`The identity provider's ${what} must use HTTPS.`);
}

async function discover(config: AuthConfig): Promise<Discovery> {
  const issuer = normalizeIssuer(config.issuer_url);
  requireSecure(issuer, "address");
  const res = await fetch(`${issuer}/.well-known/openid-configuration`, { redirect: "error" }).catch(() => null);
  if (!res?.ok) throw new Error("Could not reach the identity provider. Check its address and CORS settings.");
  const doc = (await res.json()) as Discovery;
  if (normalizeIssuer(doc.issuer ?? "") !== issuer) throw new Error("The identity provider reports a different issuer.");
  requireSecure(doc.authorization_endpoint, "sign-in address");
  requireSecure(doc.token_endpoint, "token address");
  return doc;
}

export async function startSignIn(config: AuthConfig, origin: string): Promise<void> {
  if (!crypto.subtle) throw new Error("Single sign-on needs HTTPS or localhost. Use an API token instead.");
  const doc = await discover(config);
  const pending: Pending = {
    origin,
    issuer: normalizeIssuer(config.issuer_url),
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

function claims(jwt: string): { nonce?: string; exp?: number } {
  try {
    const payload = (jwt.split(".")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(atob(payload)) as { nonce?: string; exp?: number };
  } catch {
    return {};
  }
}

/** `nonce` is set for a new sign-in, which must return an ID token that repeats it. */
async function requestTokens(config: AuthConfig, params: Record<string, string>, nonce?: string): Promise<OidcTokens> {
  const doc = await discover(config);
  const res = await fetch(doc.token_endpoint, {
    method: "POST",
    redirect: "error",
    body: new URLSearchParams({ client_id: config.client_id, ...params }),
  }).catch(() => null);
  if (!res?.ok) throw new Error("The identity provider refused the sign-in. Try again.");
  const body = (await res.json()) as {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (nonce !== undefined) {
    if (!body.id_token) throw new Error("The identity provider did not return an ID token. Check that the openid scope is allowed.");
    if (claims(body.id_token).nonce !== nonce) throw new Error("The sign-in response did not match this request. Try again.");
  }
  // Triage only knows its client id, and the ID token is the one issued for that audience.
  const token = body.id_token ?? body.access_token;
  if (!token) throw new Error("The identity provider did not return a token.");
  const exp = body.id_token ? claims(body.id_token).exp : undefined;
  return {
    token,
    refreshToken: body.refresh_token,
    expiresAtMs: exp ? exp * 1000 : body.expires_in ? Date.now() + body.expires_in * 1000 : undefined,
  };
}

export const refreshTokens = (config: AuthConfig, refreshToken: string) =>
  requestTokens(config, { grant_type: "refresh_token", refresh_token: refreshToken });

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
  if (!pending || params.get("state") !== pending.state) throw new Error("That sign-in link has expired. Try again.");
  const failure = params.get("error");
  if (failure) throw new Error(params.get("error_description") ?? `Sign-in failed: ${failure}`);
  if (!pending.nonce || pending.origin !== origin || pending.issuer !== normalizeIssuer(config.issuer_url)) {
    throw new Error("That sign-in was started for a different server. Try again.");
  }
  return requestTokens(
    config,
    {
      grant_type: "authorization_code",
      code: params.get("code") ?? "",
      redirect_uri: redirectUri(),
      code_verifier: pending.verifier,
    },
    pending.nonce,
  );
}

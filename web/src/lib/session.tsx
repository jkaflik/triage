import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  apiOrigin,
  clearCredentials,
  CREDENTIALS_KEY,
  currentToken,
  isCredentialCompatible,
  isSignedOut,
  noteWebSession,
  readCredentials,
  saveSignIn,
  SIGNED_OUT_KEY,
  signOutCredentials,
  TOKEN_REFRESH_MARGIN_MS,
  WEB_SESSION_KEY,
  webSessionRef,
  withCrossTabRefreshLock,
  type Credentials,
} from "./credentials";
import { ApiClient, ApiError, HttpTransport, type ConnectionState } from "./http";
import { establishWebSession, exchangeModeOf, finishSignIn, isCallback, logoutServerSession, logoutWebSession, normalizeIssuer, refreshTokens, startSignIn } from "./oidc";
import { getRole, hasScope, isAdmin, scopeName, type Scope } from "./permissions";
import type { AuthConfig, Principal, PrincipalRole } from "./types";

export const BASE_URL_KEY = "triage.baseUrl";
const DEMO_KEY = "triage.demo";

export const readBaseUrl = () => localStorage.getItem(BASE_URL_KEY) ?? "";

let prefetchedConfig: { url: string; promise: Promise<AuthConfig> } | null = null;

/**
 * Starts fetching `/api/auth/config` before React mounts so network I/O overlaps
 * with bundle hydration and optional lazy locale loading.
 */
export function prefetchAuthConfig(): void {
  if (typeof window === "undefined") return;
  try {
    if (new URLSearchParams(window.location.search).has("demo") || sessionStorage.getItem(DEMO_KEY)) return;
  } catch {
    return;
  }
  const url = readBaseUrl();
  if (prefetchedConfig?.url === url) return;
  const transport = new HttpTransport(url, async () => null);
  const client = new ApiClient(transport, () => {});
  const promise = client.query<AuthConfig>("/api/auth/config");
  // Prevent unhandled rejection if boot() never consumes this prefetch or consumes a different URL.
  promise.catch(() => {});
  prefetchedConfig = { url, promise };
}

function takePrefetchedAuthConfig(url: string): Promise<AuthConfig> | null {
  if (prefetchedConfig && prefetchedConfig.url === url) {
    const { promise } = prefetchedConfig;
    prefetchedConfig = null;
    return promise;
  }
  prefetchedConfig = null;
  return null;
}

function canSpeculateMe(saved: Credentials | null): saved is Credentials {
  if (!saved?.token) return false;
  if (saved.kind === "bearer") return true;
  return saved.expiresAtMs !== undefined && saved.expiresAtMs - Date.now() >= TOKEN_REFRESH_MARGIN_MS;
}

export type SignInProblem = "unreachable" | "expired" | "rejected" | "sso" | "logout";

export type SessionState =
  | { phase: "boot" }
  | { phase: "signin"; config: AuthConfig | null; problem?: SignInProblem; detail?: string; manualSignOut?: boolean }
  | { phase: "ready"; client: ApiClient; me: Principal; sessionId: string | null };

interface SessionActions {
  baseUrl: string;
  signInWithToken: (token: string, remember: boolean) => Promise<void>;
  signInWithSso: () => Promise<void>;
  startDemo: () => void;
  signOut: () => void;
  setBaseUrl: (url: string) => void;
  retry: () => void;
  /** Re-reads `/api/auth/me` after the signed-in user edits their own profile. */
  refreshMe: () => Promise<void>;
}

const SessionContext = createContext<(SessionActions & { state: SessionState }) | null>(null);

/** Stable identity fingerprint used to detect actor/role/permission changes across refreshes or tabs. */
export function cookieSessionId(me: Pick<Principal, "session_ref">): string {
  return `cookie:${me.session_ref?.trim() || "1"}`;
}

export function identityKey(me: Principal): string {
  const role = getRole(me);
  const scopes = [...me.scopes].map(scopeName).sort().join(",");
  return `${me.actor}|${role}|${scopes}`;
}

/**
 * Applies a newly fetched `/api/auth/me` result for an active session, clearing cached queries whenever
 * the authenticated session or effective permissions changed (e.g. admin → responder).
 */
export function reconcileIdentity(
  previous: { sessionId: string | null; identity: string | null },
  next: { sessionId: string | null; me: Principal },
  queryClient: Pick<QueryClient, "clear">,
): { changed: boolean; identity: string } {
  const nextIdentity = identityKey(next.me);
  const changed =
    previous.sessionId !== next.sessionId ||
    (previous.identity !== null && previous.identity !== nextIdentity);
  if (changed) queryClient.clear();
  return { changed, identity: nextIdentity };
}

/** True when a cross-tab `storage` event only reflects an ID-token refresh for the already-active session. */
export function shouldIgnoreSameSessionStorageEvent(
  eventKey: string | null,
  active: { sessionId: string | null; origin: string | null },
  nextOrigin: string,
  nextCredentials: Credentials | null,
): boolean {
  return (
    eventKey === CREDENTIALS_KEY &&
    active.sessionId !== null &&
    active.origin === nextOrigin &&
    nextCredentials?.session === active.sessionId
  );
}

/** Immediate UI transition when storage changes across tabs so stale admin UI never renders a single frame. */
export function nextStateForStorageChange(
  nextCredentials: Credentials | null,
  lastConfig: AuthConfig | null,
): SessionState {
  if (nextCredentials) return { phase: "boot" };
  if (lastConfig && !lastConfig.proxy_auth_enabled) {
    return { phase: "signin", config: lastConfig, problem: "expired" };
  }
  return { phase: "boot" };
}

export interface IdentityRevalidator {
  trigger: () => void;
  retryIfStale: () => void;
  isStale: () => boolean;
  dispose: () => void;
}

/**
 * Revalidates `/api/auth/me` after a token refresh. Transient errors mark identity stale and retry with
 * bounded exponential backoff (as well as on window focus/online or subsequent requests); 401/403 calls `onDenied`.
 */
export function createIdentityRevalidator(options: {
  fetchMe: () => Promise<Principal>;
  onSuccess: (me: Principal) => void;
  onDenied: (status: number) => void;
  baseDelayMs?: number;
  maxDelayMs?: number;
  listenToWindow?: boolean;
}): IdentityRevalidator {
  const baseDelayMs = options.baseDelayMs ?? 2_000;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  let stale = false;
  let inFlight = false;
  let disposed = false;
  let attempt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const run = () => {
    if (disposed || inFlight) return;
    inFlight = true;
    clearTimer();
    void options
      .fetchMe()
      .then(
        (me) => {
          inFlight = false;
          if (disposed) return;
          stale = false;
          attempt = 0;
          options.onSuccess(me);
        },
        (error: unknown) => {
          inFlight = false;
          if (disposed) return;
          if (error instanceof ApiError && error.code === "session_changed") {
            stale = false;
            return;
          }
          if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
            stale = false;
            options.onDenied(error.status);
            return;
          }
          stale = true;
          const wait = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt++);
          timer = setTimeout(run, wait);
        },
      );
  };

  const onWake = () => {
    if (stale) run();
  };
  const listen = options.listenToWindow ?? typeof window !== "undefined";
  if (listen && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("focus", onWake);
    window.addEventListener("online", onWake);
  }

  return {
    trigger: () => {
      attempt = 0;
      run();
    },
    retryIfStale: () => {
      if (stale) run();
    },
    isStale: () => stale,
    dispose: () => {
      disposed = true;
      stale = false;
      clearTimer();
      if (listen && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("focus", onWake);
        window.removeEventListener("online", onWake);
      }
    },
  };
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ phase: "boot" });
  const [baseUrl, setBaseUrlState] = useState(readBaseUrl);
  const queryClient = useQueryClient();
  const bootId = useRef(0);
  const lastConfigRef = useRef<AuthConfig | null>(null);
  const revalidatorRef = useRef<IdentityRevalidator | null>(null);
  const suppressAutoSsoRef = useRef(false);
  const activeRef = useRef<{ sessionId: string | null; identity: string | null; origin: string | null }>({
    sessionId: null,
    identity: null,
    origin: null,
  });

  const disposeRevalidator = useCallback(() => {
    revalidatorRef.current?.dispose();
    revalidatorRef.current = null;
  }, []);

  const boot = useCallback(
    async (bearer?: { token: string; remember: boolean }) => {
      // Signing out, changing server and retrying all start a new boot; an older one must not touch anything.
      const id = ++bootId.current;
      const isStale = () => id !== bootId.current;
      disposeRevalidator();
      const url = readBaseUrl();
      const origin = apiOrigin(url);

      if (new URLSearchParams(window.location.search).has("demo")) sessionStorage.setItem(DEMO_KEY, "1");
      if (sessionStorage.getItem(DEMO_KEY)) {
        const { DemoTransport } = await import("@/demo/server");
        const client = new ApiClient(new DemoTransport(), () => {});
        const me = await client.query<Principal>("/api/auth/me");
        if (isStale()) return;
        const { identity } = reconcileIdentity(activeRef.current, { sessionId: "demo", me }, queryClient);
        activeRef.current = { sessionId: "demo", identity, origin: null };
        setState({ phase: "ready", client, me, sessionId: "demo" });
        return;
      }

      let config: AuthConfig | null = null;
      const probeTransport = new HttpTransport(
        url,
        () => currentToken(origin, config),
        (rejectedToken) => currentToken(origin, config, undefined, { rejectedToken }),
      );
      const probe = new ApiClient(probeTransport, () => {});

      const isSsoReturn = isCallback();
      const preSaved = !bearer && !isSsoReturn ? readCredentials(origin) : null;
      const configPromise = takePrefetchedAuthConfig(url) ?? probe.query<AuthConfig>("/api/auth/config");

      // When a non-expiring token is already stored, fire `/api/auth/me` in parallel with
      // `/api/auth/config` to eliminate a full round-trip on returning visits.
      // The result is only accepted after `config` confirms the credential is still compatible.
      const speculativeMePromise: Promise<Principal | null> | null = canSpeculateMe(preSaved)
        ? new ApiClient(new HttpTransport(url, async () => preSaved.token), () => {})
            .query<Principal>("/api/auth/me")
            .catch(() => null)
        : null;

      try {
        const answer = await configPromise;
        if (isStale()) return;
        config = answer;
        lastConfigRef.current = answer;
      } catch (error) {
        if (!isStale()) setState({ phase: "signin", config: null, problem: "unreachable", detail: (error as Error).message });
        return;
      }

      const saved = readCredentials(origin);
      const preSavedCompatible = Boolean(
        preSaved &&
          saved &&
          saved.session === preSaved.session &&
          isCredentialCompatible(preSaved, config),
      );
      if (saved && !isCredentialCompatible(saved, config)) {
        clearCredentials();
        queryClient.clear();
      }

      if (isSsoReturn) {
        try {
          const tokens = await finishSignIn(config, origin);
          if (isStale()) return;
          queryClient.clear();
          const durable =
            tokens.webSession ||
            (exchangeModeOf(config) === "direct" && (await establishWebSession(origin, tokens.token)));
          if (durable) {
            // The HttpOnly session cookie is the credential. Do not keep the short-lived ID token.
            clearCredentials();
            noteWebSession();
          } else {
            saveSignIn({
              ...tokens,
              kind: "oidc",
              origin,
              issuer: normalizeIssuer(config.issuer_url),
              clientId: config.client_id,
              exchangeMode: exchangeModeOf(config),
              remember: true,
            });
          }
        } catch (error) {
          if (!isStale()) setState({ phase: "signin", config, problem: "sso", detail: (error as Error).message });
          return;
        }
      }
      if (bearer) {
        queryClient.clear();
        saveSignIn({ ...bearer, kind: "bearer", origin });
      }

      // An explicit sign-out wins over a cookie that the server has not cleared yet.
      if (!bearer && !isSsoReturn && (isSignedOut() || suppressAutoSsoRef.current)) {
        if (!isStale()) {
          setState({
            phase: "signin",
            config,
            manualSignOut: true,
            problem: undefined,
          });
        }
        return;
      }

      // Cookie first. Legacy refresh recovery runs only after a definitive missing-session response,
      // so a short-lived ID token is not written back over a durable browser session.
      let cookieMe: Principal | null = null;
      if (!bearer && !isSsoReturn && (!readCredentials(origin) || webSessionRef())) {
        try {
          const cookieProbe = new ApiClient(new HttpTransport(url, async () => null), () => {});
          cookieMe = await cookieProbe.query<Principal>("/api/auth/me");
          if (isStale()) return;
          if (cookieMe.auth_method !== "oidc_session") {
            cookieMe = null;
          } else {
            clearCredentials();
          }
        } catch (error) {
          if (isStale()) return;
          const status = error instanceof ApiError ? error.status : 0;
          if (status !== 401 && !readCredentials(origin)) {
            setState({ phase: "signin", config, problem: status === 403 ? "rejected" : "unreachable", detail: (error as Error).message });
            return;
          }
          if (!readCredentials(origin) && !webSessionRef() && config.enabled && exchangeModeOf(config) === "server") {
            try {
              await withCrossTabRefreshLock(origin, async () => {
                if (isStale() || isSignedOut() || readCredentials(origin)) return;
                const tokens = await refreshTokens(config!, undefined, origin, "server");
                if (isStale() || isSignedOut()) return;
                saveSignIn({
                  ...tokens,
                  kind: "oidc",
                  origin,
                  issuer: normalizeIssuer(config!.issuer_url),
                  clientId: config!.client_id,
                  exchangeMode: "server",
                  remember: true,
                });
              });
            } catch {
              // No refresh cookie either. The probe below shows the sign-in screen.
            }
          }
        }
      }

      const activeCreds = readCredentials(origin);
      let sessionId = activeCreds?.session ?? (cookieMe ? cookieSessionId(cookieMe) : null);

      try {
        let speculativeMe: Principal | null = null;
        if (
          preSavedCompatible &&
          speculativeMePromise &&
          preSaved &&
          activeCreds?.session === preSaved.session &&
          activeCreds.token === preSaved.token &&
          canSpeculateMe(activeCreds)
        ) {
          const candidate = await speculativeMePromise;
          if (isStale()) return;
          const latestCreds = readCredentials(origin);
          if (
            candidate &&
            latestCreds?.session === preSaved.session &&
            latestCreds.token === preSaved.token &&
            canSpeculateMe(latestCreds)
          ) {
            speculativeMe = candidate;
          }
        }
        const me = speculativeMe ?? cookieMe ?? (await probe.query<Principal>("/api/auth/me"));
        if (isStale()) return;
        if (me.auth_method === "oidc_session" && !isSignedOut()) {
          sessionId = sessionId ?? cookieSessionId(me);
          const ref = me.session_ref?.trim() || "1";
          if (webSessionRef() !== ref) noteWebSession(ref);
        }
        const onDenied = (status: number) => {
          if (isStale()) return;
          bootId.current++;
          disposeRevalidator();
          clearCredentials();
          activeRef.current = { sessionId: null, identity: null, origin: null };
          queryClient.clear();
          setState({ phase: "signin", config, problem: status === 403 ? "rejected" : "expired" });
        };

        const onSessionChanged = () => {
          if (isStale()) return;
          bootId.current++;
          disposeRevalidator();
          activeRef.current = { sessionId: null, identity: null, origin: null };
          const nextCreds = readCredentials(origin);
          setState(nextStateForStorageChange(nextCreds, config));
          queryClient.clear();
          void boot();
        };

        // Bind the active client strictly to `sessionId` so it can never send another user's token.
        let revalidator: IdentityRevalidator | null = null;
        const getSessionToken = async (rejectedToken?: string) => {
          const token = await currentToken(origin, config, undefined, {
            expectedSession: sessionId && !sessionId.startsWith("cookie:") ? sessionId : undefined,
            onSessionChanged,
            rejectedToken,
            onRefreshed: (refreshedSession) => {
              if (!isStale() && refreshedSession === activeRef.current.sessionId) {
                revalidator?.trigger();
              }
            },
          });
          revalidator?.retryIfStale();
          return token;
        };
        const sessionTransport = new HttpTransport(
          url,
          () => getSessionToken(),
          (rejectedToken) => getSessionToken(rejectedToken),
        );

        const client = new ApiClient(sessionTransport, onDenied);
        const { identity } = reconcileIdentity(activeRef.current, { sessionId, me }, queryClient);
        activeRef.current = { sessionId, identity, origin };

        revalidator = createIdentityRevalidator({
          fetchMe: () => client.query<Principal>("/api/auth/me"),
          onSuccess: (nextMe) => {
            if (isStale() || sessionId !== activeRef.current.sessionId) return;
            const result = reconcileIdentity(activeRef.current, { sessionId, me: nextMe }, queryClient);
            activeRef.current = { sessionId, identity: result.identity, origin };
            if (result.changed) {
              setState((prev) =>
                prev.phase === "ready" && prev.sessionId === sessionId ? { ...prev, me: nextMe } : prev,
              );
            }
          },
          onDenied,
        });
        revalidatorRef.current = revalidator;

        setState({ phase: "ready", client, me, sessionId });
      } catch (error) {
        if (isStale()) return;
        const status = error instanceof ApiError ? error.status : 0;
        if (status !== 401 && status !== 403) {
          setState({ phase: "signin", config, problem: "unreachable", detail: (error as Error).message });
          return;
        }
        clearCredentials();
        activeRef.current = { sessionId: null, identity: null, origin: null };
        queryClient.clear();
        const isNew = Boolean(bearer) || isSsoReturn;
        setState({
          phase: "signin",
          config,
          problem: status === 403 || isNew ? "rejected" : saved ? "expired" : undefined,
          manualSignOut: suppressAutoSsoRef.current,
        });
      }
    },
    [disposeRevalidator, queryClient],
  );

  useEffect(() => {
    void boot();
    return disposeRevalidator;
  }, [boot, disposeRevalidator]);

  // A cookie session has no local token refresh. Touch `/api/auth/me` often enough to slide its lifetime.
  useEffect(() => {
    if (state.phase !== "ready" || !state.sessionId?.startsWith("cookie:")) return;
    const { client, sessionId } = state;
    if (!sessionId) return;
    let last = 0;
    const renew = () => {
      const now = Date.now();
      if (now - last < 30 * 60 * 1000) return;
      last = now;
      void client.query<Principal>("/api/auth/me").then((me) => {
        const nextId = cookieSessionId(me);
        if (nextId !== sessionId) {
          noteWebSession(me.session_ref);
          bootId.current++;
          disposeRevalidator();
          activeRef.current = { sessionId: null, identity: null, origin: null };
          queryClient.clear();
          void boot();
          return;
        }
        const result = reconcileIdentity(activeRef.current, { sessionId, me }, queryClient);
        activeRef.current = { sessionId, identity: result.identity, origin: activeRef.current.origin };
        if (result.changed) {
          setState((prev) => (prev.phase === "ready" && prev.sessionId === sessionId ? { ...prev, me } : prev));
        }
      }).catch(() => {});
    };
    const timer = window.setInterval(renew, 12 * 60 * 60 * 1000);
    window.addEventListener("focus", renew);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", renew);
    };
  }, [state, boot, disposeRevalidator, queryClient]);

  // Synchronize sign-in, sign-out, or identity switches across browser tabs immediately.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (
        event.key !== null &&
        event.key !== CREDENTIALS_KEY &&
        event.key !== BASE_URL_KEY &&
        event.key !== WEB_SESSION_KEY &&
        event.key !== SIGNED_OUT_KEY
      ) {
        return;
      }
      const nextBaseUrl = readBaseUrl();
      const nextOrigin = apiOrigin(nextBaseUrl);
      const nextCreds = readCredentials(nextOrigin);
      // Same-session token refresh in a sibling tab updates the ID token in localStorage without
      // changing the active session — keep current UI intact and revalidate permissions in background.
      if (shouldIgnoreSameSessionStorageEvent(event.key, activeRef.current, nextOrigin, nextCreds)) {
        revalidatorRef.current?.trigger();
        return;
      }
      bootId.current++;
      disposeRevalidator();
      setBaseUrlState(nextBaseUrl);
      activeRef.current = { sessionId: null, identity: null, origin: null };
      suppressAutoSsoRef.current = !nextCreds;
      // Immediately leave `"ready"` before clearing queries and re-bootstrapping so stale UI never renders.
      setState(nextStateForStorageChange(nextCreds, lastConfigRef.current));
      queryClient.clear();
      void boot();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [boot, disposeRevalidator, queryClient]);

  const value = useMemo(
    () => ({
      state,
      baseUrl,
      signInWithToken: (token: string, remember: boolean) => {
        suppressAutoSsoRef.current = false;
        return boot({ token, remember });
      },
      signInWithSso: async () => {
        suppressAutoSsoRef.current = false;
        if (state.phase === "signin" && state.config) await startSignIn(state.config, apiOrigin(baseUrl));
      },
      startDemo: () => {
        suppressAutoSsoRef.current = false;
        sessionStorage.setItem(DEMO_KEY, "1");
        disposeRevalidator();
        activeRef.current = { sessionId: null, identity: null, origin: null };
        setState({ phase: "boot" });
        queryClient.clear();
        void boot();
      },
      signOut: () => {
        suppressAutoSsoRef.current = true;
        sessionStorage.removeItem(DEMO_KEY);
        disposeRevalidator();
        const cfg = lastConfigRef.current;
        const origin = apiOrigin(readBaseUrl());
        const serverLogout = async () => {
          // Refresh-cookie logout must run first so it can still evict the grace cache.
          if (cfg?.enabled && exchangeModeOf(cfg) === "server") {
            const cleared = await logoutServerSession(origin);
            if (!cleared) return false;
          }
          return logoutWebSession(origin);
        };
        activeRef.current = { sessionId: null, identity: null, origin: null };
        setState(nextStateForStorageChange(null, lastConfigRef.current));
        queryClient.clear();
        if (window.location.search) window.history.replaceState(null, "", window.location.pathname + window.location.hash);
        void signOutCredentials(origin, serverLogout).then((confirmed) => {
          if (!confirmed) {
            setState({
              phase: "signin",
              config: lastConfigRef.current,
              problem: "logout",
              manualSignOut: true,
            });
            return;
          }
          void boot();
        });
      },
      setBaseUrl: (url: string) => {
        const clean = url.trim().replace(/\/+$/, "");
        // A token belongs to the server it was issued for; never send it to another one.
        if (apiOrigin(clean) !== apiOrigin(readBaseUrl())) clearCredentials();
        if (clean) localStorage.setItem(BASE_URL_KEY, clean);
        else localStorage.removeItem(BASE_URL_KEY);
        sessionStorage.removeItem(DEMO_KEY);
        disposeRevalidator();
        setBaseUrlState(clean);
        activeRef.current = { sessionId: null, identity: null, origin: null };
        setState({ phase: "boot" });
        queryClient.clear();
        void boot();
      },
      retry: () => void boot(),
      refreshMe: async () => {
        if (state.phase !== "ready") return;
        const { client, sessionId } = state;
        const id = bootId.current;
        const me = await client.query<Principal>("/api/auth/me");
        if (id !== bootId.current) return;
        setState((prev) =>
          prev.phase === "ready" && prev.sessionId === sessionId && prev.client === client ? { ...prev, me } : prev,
        );
      },
    }),
    [state, baseUrl, boot, disposeRevalidator, queryClient],
  );

  return <SessionContext value={value}>{children}</SessionContext>;
}

export function useSession() {
  const session = use(SessionContext);
  if (!session) throw new Error("useSession must be used inside SessionProvider");
  return session;
}

/** Client and identity for screens that only render once signed in. */
export function useApi() {
  const { state } = useSession();
  if (state.phase !== "ready") throw new Error("useApi needs an active session");
  return { client: state.client, me: state.me, demo: state.client.transport.mode === "demo" };
}

export { scopeName, type Scope };

export function useCan(scope: Scope): boolean {
  const { me } = useApi();
  return hasScope(me, scope);
}

export function useRole(): PrincipalRole {
  const { me } = useApi();
  return getRole(me);
}

export function useIsAdmin(): boolean {
  const { me } = useApi();
  return isAdmin(me);
}

export const ConnectionContext = createContext<ConnectionState>("reconnecting");
export const useConnection = () => use(ConnectionContext);

import { useQueryClient } from "@tanstack/react-query";
import { createContext, use, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { apiOrigin, clearCredentials, currentToken, readCredentials, saveSignIn } from "./credentials";
import { ApiClient, ApiError, HttpTransport, type ConnectionState } from "./http";
import { finishSignIn, isCallback, normalizeIssuer, startSignIn } from "./oidc";
import type { AuthConfig, Principal } from "./types";

const BASE_URL_KEY = "triage.baseUrl";
const DEMO_KEY = "triage.demo";

export const readBaseUrl = () => localStorage.getItem(BASE_URL_KEY) ?? "";

export type SignInProblem = "unreachable" | "expired" | "rejected" | "sso";

type State =
  | { phase: "boot" }
  | { phase: "signin"; config: AuthConfig | null; problem?: SignInProblem; detail?: string }
  | { phase: "ready"; client: ApiClient; me: Principal };

interface SessionActions {
  baseUrl: string;
  signInWithToken: (token: string, remember: boolean) => Promise<void>;
  signInWithSso: () => Promise<void>;
  startDemo: () => void;
  signOut: () => void;
  setBaseUrl: (url: string) => void;
  retry: () => void;
}

const SessionContext = createContext<(SessionActions & { state: State }) | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<State>({ phase: "boot" });
  const [baseUrl, setBaseUrlState] = useState(readBaseUrl);
  const queryClient = useQueryClient();
  const bootId = useRef(0);

  const boot = useCallback(
    async (bearer?: { token: string; remember: boolean }) => {
      // Signing out, changing server and retrying all start a new boot; an older one must not touch anything.
      const id = ++bootId.current;
      const isStale = () => id !== bootId.current;
      const url = readBaseUrl();
      const origin = apiOrigin(url);

      if (new URLSearchParams(window.location.search).has("demo")) sessionStorage.setItem(DEMO_KEY, "1");
      if (sessionStorage.getItem(DEMO_KEY)) {
        const { DemoTransport } = await import("@/demo/server");
        const client = new ApiClient(new DemoTransport(), () => {});
        const me = await client.query<Principal>("/api/auth/me");
        if (!isStale()) setState({ phase: "ready", client, me });
        return;
      }

      let config: AuthConfig | null = null;
      const transport = new HttpTransport(url, () => currentToken(origin, config));
      const probe = new ApiClient(transport, () => {});
      try {
        const answer = await probe.query<AuthConfig>("/api/auth/config");
        if (isStale()) return;
        config = answer;
      } catch (error) {
        if (!isStale()) setState({ phase: "signin", config: null, problem: "unreachable", detail: (error as Error).message });
        return;
      }

      const saved = readCredentials(origin);
      const issuerChanged = saved?.kind === "oidc" && (!config.enabled || saved.issuer !== normalizeIssuer(config.issuer_url));
      if (issuerChanged) clearCredentials();

      const isSsoReturn = isCallback();
      if (isSsoReturn) {
        try {
          const tokens = await finishSignIn(config, origin);
          if (isStale()) return;
          saveSignIn({ ...tokens, kind: "oidc", origin, issuer: normalizeIssuer(config.issuer_url), remember: true });
        } catch (error) {
          if (!isStale()) setState({ phase: "signin", config, problem: "sso", detail: (error as Error).message });
          return;
        }
      }
      if (bearer) saveSignIn({ ...bearer, kind: "bearer", origin });

      try {
        const me = await probe.query<Principal>("/api/auth/me");
        if (isStale()) return;
        const onDenied = (status: number) => {
          if (isStale()) return;
          bootId.current++;
          clearCredentials();
          queryClient.clear();
          setState({ phase: "signin", config, problem: status === 403 ? "rejected" : "expired" });
        };
        setState({ phase: "ready", client: new ApiClient(transport, onDenied), me });
      } catch (error) {
        if (isStale()) return;
        const status = error instanceof ApiError ? error.status : 0;
        if (status !== 401 && status !== 403) {
          setState({ phase: "signin", config, problem: "unreachable", detail: (error as Error).message });
          return;
        }
        clearCredentials();
        const isNew = Boolean(bearer) || isSsoReturn;
        setState({ phase: "signin", config, problem: status === 403 || isNew ? "rejected" : saved ? "expired" : undefined });
      }
    },
    [queryClient],
  );

  useEffect(() => {
    void boot();
  }, [boot]);

  const value = useMemo(
    () => ({
      state,
      baseUrl,
      signInWithToken: (token: string, remember: boolean) => boot({ token, remember }),
      signInWithSso: async () => {
        if (state.phase === "signin" && state.config) await startSignIn(state.config, apiOrigin(baseUrl));
      },
      startDemo: () => {
        sessionStorage.setItem(DEMO_KEY, "1");
        queryClient.clear();
        void boot();
      },
      signOut: () => {
        sessionStorage.removeItem(DEMO_KEY);
        clearCredentials();
        queryClient.clear();
        if (window.location.search) window.history.replaceState(null, "", window.location.pathname);
        void boot();
      },
      setBaseUrl: (url: string) => {
        const clean = url.trim().replace(/\/+$/, "");
        // A token belongs to the server it was issued for; never send it to another one.
        if (apiOrigin(clean) !== apiOrigin(readBaseUrl())) clearCredentials();
        if (clean) localStorage.setItem(BASE_URL_KEY, clean);
        else localStorage.removeItem(BASE_URL_KEY);
        sessionStorage.removeItem(DEMO_KEY);
        setBaseUrlState(clean);
        queryClient.clear();
        void boot();
      },
      retry: () => void boot(),
    }),
    [state, baseUrl, boot, queryClient],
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

export type Scope =
  | "incidents:read"
  | "incidents:write"
  | "devices:write"
  | "config:read"
  | "config:write"
  | "simulator:write";

/** The API encodes scopes as enum names (`IncidentsWrite`); tokens are configured as `incidents:write`. */
export const scopeName = (raw: string) => raw.replace(/([a-z])([A-Z])/g, "$1:$2").toLowerCase();

export function useCan(scope: Scope): boolean {
  const { me } = useApi();
  const held = me.scopes.map(scopeName);
  return held.includes("admin") || held.includes("*") || held.includes(scope);
}

export const ConnectionContext = createContext<ConnectionState>("reconnecting");
export const useConnection = () => use(ConnectionContext);

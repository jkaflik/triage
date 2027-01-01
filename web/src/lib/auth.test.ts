import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiOrigin, clearCredentials, currentToken, isCredentialCompatible, isSignedOut, readCredentials, saveSignIn, signOutCredentials, type SignIn } from "./credentials";
import { ApiError } from "./http";
import { setActiveLocale } from "./i18n";
import { establishWebSession, finishSignIn, fetchBodyWithTimeout, logoutServerSession, logoutWebSession, OidcError, refreshTokens, startSignIn, type OidcTokens } from "./oidc";
import { createIdentityRevalidator, nextStateForStorageChange, reconcileIdentity, shouldIgnoreSameSessionStorageEvent } from "./session";
import type { AuthConfig, Principal } from "./types";

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (k: string) => items.get(k) ?? null,
    setItem: (k: string, v: string) => void items.set(k, v),
    removeItem: (k: string) => void items.delete(k),
    dump: () => [...items.values()].join("\n"),
  };
}

const API = "https://triage.example.com";
const ISSUER = "https://id.example.com";
const config = { enabled: true, issuer_url: `${ISSUER}/`, client_id: "triage", scopes: "openid" } as AuthConfig;
const serverConfig: AuthConfig = { ...config, token_exchange_mode: "server" };
let local: ReturnType<typeof memoryStorage>;
let assign: ReturnType<typeof vi.fn>;
let location: { origin: string; pathname: string; search: string; hash: string; assign: typeof assign };

beforeEach(() => {
  setActiveLocale("en");
  local = memoryStorage();
  assign = vi.fn();
  location = { origin: "https://console.example.com", pathname: "/", search: "", hash: "", assign };
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("window", { location, history: { replaceState: vi.fn() } });
});
afterEach(() => {
  setActiveLocale(null);
  vi.unstubAllGlobals();
});

describe("credentials", () => {
  const expiring = (over: Partial<SignIn> = {}): SignIn => ({
    kind: "oidc",
    token: "old",
    origin: API,
    issuer: ISSUER,
    clientId: "triage",
    exchangeMode: "direct",
    refreshToken: "r1",
    expiresAtMs: Date.now() + 1000,
    remember: true,
    ...over,
  });
  const deferred = () => {
    let resolve!: (t: OidcTokens) => void;
    const promise = new Promise<OidcTokens>((r) => (resolve = r));
    return { resolve, refresh: vi.fn(() => promise) };
  };
  const renewed = { token: "new", refreshToken: "r2", expiresAtMs: Date.now() + 3_600_000 };

  it("normalizes the API address", () => {
    expect(apiOrigin("")).toBe("https://console.example.com");
    expect(apiOrigin("HTTPS://Triage.example.com:443/")).toBe(API);
    expect(apiOrigin(`${API}/a/`)).toBe(`${API}/a`);
  });
  it("only gives a token to the address it was saved for", async () => {
    saveSignIn({ kind: "bearer", token: "t", origin: API, remember: true });
    expect(await currentToken(API, null)).toBe("t");
    expect(await currentToken("https://other.example.com", null)).toBeNull();
  });
  it("ignores credentials saved without an address", () => {
    local.setItem("triage.credentials", JSON.stringify({ kind: "bearer", token: "t", remember: true }));
    expect(readCredentials(API)).toBeNull();
  });
  it("never writes the refresh token to localStorage, also after a renewal", async () => {
    saveSignIn(expiring());
    expect(local.dump()).not.toContain("r1");
    expect(await currentToken(API, config, async () => renewed)).toBe("new");
    expect(readCredentials(API)).toMatchObject({ token: "new", refreshToken: "r2" });
    expect(local.dump()).toContain("new");
    expect(local.dump()).not.toMatch(/r1|r2|refreshToken/);
  });
  it("uses authoritative server exchangeMode and invokes onRefreshed on renewal", async () => {
    saveSignIn(expiring({ exchangeMode: "server" }));
    const onRefreshed = vi.fn();
    const { refresh, resolve } = deferred();
    const tokenPromise = currentToken(API, serverConfig, refresh, { onRefreshed });
    resolve(renewed);
    expect(await tokenPromise).toBe("new");
    expect(refresh).toHaveBeenCalledWith(serverConfig, "r1", API, "server");
    expect(onRefreshed).toHaveBeenCalledOnce();
  });
  it("invalidates credentials when issuer, clientId, or exchangeMode no longer matches server config", async () => {
    saveSignIn(expiring({ exchangeMode: "direct", clientId: "triage" }));
    const saved = readCredentials(API)!;
    expect(isCredentialCompatible(saved, config)).toBe(true);
    expect(isCredentialCompatible(saved, { ...config, issuer_url: "https://evil.example.com" })).toBe(false);
    expect(isCredentialCompatible(saved, { ...config, client_id: "other-client" })).toBe(false);
    expect(isCredentialCompatible(saved, serverConfig)).toBe(false);

    // Does not send refresh token to mismatched server config.
    const { refresh } = deferred();
    expect(await currentToken(API, serverConfig, refresh)).toBe("old");
    expect(refresh).not.toHaveBeenCalled();
  });
  it("preserves existing refresh token when renewal response omits it", async () => {
    saveSignIn(expiring({ exchangeMode: "server" }));
    expect(
      await currentToken(API, serverConfig, async () => ({ token: "new-no-rot", expiresAtMs: Date.now() + 3_600_000 })),
    ).toBe("new-no-rot");
    expect(readCredentials(API)).toMatchObject({ token: "new-no-rot", refreshToken: "r1" });
  });
  it("preserves refresh credential on transient 502/network failure and throws unreachable when expired", async () => {
    saveSignIn(expiring({ exchangeMode: "server", expiresAtMs: Date.now() - 5_000 }));
    const transientFailure = vi.fn(async () => {
      throw new OidcError("transient", "Bad gateway", 502);
    });
    await expect(currentToken(API, serverConfig, transientFailure)).rejects.toMatchObject({
      name: "ApiError",
      status: 0,
      code: "unreachable",
    } satisfies Partial<ApiError>);
    // Stored refresh token MUST still be preserved!
    expect(readCredentials(API)).toMatchObject({ token: "old", refreshToken: "r1" });
  });
  it("still uses an unexpired token when proactive refresh hits a transient failure", async () => {
    saveSignIn(expiring({ exchangeMode: "server", expiresAtMs: Date.now() + 30_000 }));
    const transientFailure = vi.fn(async () => {
      throw new OidcError("transient", "Network timeout");
    });
    expect(await currentToken(API, serverConfig, transientFailure)).toBe("old");
    expect(readCredentials(API)).toMatchObject({ token: "old", refreshToken: "r1" });
  });
  it("clears stored credentials on terminal 400 invalid_grant refresh failure", async () => {
    saveSignIn(expiring({ exchangeMode: "server", expiresAtMs: Date.now() - 5_000 }));
    const terminalFailure = vi.fn(async () => {
      throw new OidcError("terminal", "invalid_grant", 400);
    });
    expect(await currentToken(API, serverConfig, terminalFailure)).toBeNull();
    expect(readCredentials(API)).toBeNull();
  });
  it("does not send the refresh token to another issuer", async () => {
    saveSignIn(expiring());
    const { refresh } = deferred();
    expect(await currentToken(API, { ...config, issuer_url: "https://evil.example.com" }, refresh)).toBe("old");
    expect(refresh).not.toHaveBeenCalled();
  });
  it("shares one renewal between requests", async () => {
    saveSignIn(expiring());
    const { refresh, resolve } = deferred();
    const both = Promise.all([currentToken(API, config, refresh), currentToken(API, config, refresh)]);
    resolve(renewed);
    expect(await both).toEqual(["new", "new"]);
    expect(refresh).toHaveBeenCalledOnce();
  });
  it("drops a renewal that finishes after sign-out", async () => {
    saveSignIn(expiring());
    const { refresh, resolve } = deferred();
    const token = currentToken(API, config, refresh);
    clearCredentials();
    resolve(renewed);
    expect(await token).toBeNull();
    expect(readCredentials(API)).toBeNull();
  });
  it("drops a renewal that finishes after signing in elsewhere", async () => {
    saveSignIn(expiring());
    const { refresh, resolve } = deferred();
    const token = currentToken(API, config, refresh);
    saveSignIn({ kind: "bearer", token: "b", origin: "https://other.example.com", remember: false });
    resolve(renewed);
    expect(await token).toBeNull();
    expect(readCredentials("https://other.example.com")?.token).toBe("b");
    expect(readCredentials(API)).toBeNull();
  });
  it("drops a renewal after a sign-out in another tab", async () => {
    saveSignIn(expiring());
    const { refresh, resolve } = deferred();
    const token = currentToken(API, config, refresh);
    local.removeItem("triage.credentials");
    resolve(renewed);
    expect(await token).toBeNull();
    expect(readCredentials(API)).toBeNull();
  });
  it("clears cached queries on admin-to-responder session or role replacement", () => {
    const clear = vi.fn();
    const adminMe: Principal = { actor: "alice@example.com", role: "admin", scopes: ["Admin"], auth_method: "oidc" };
    const responderMe: Principal = {
      actor: "bob@example.com",
      role: "responder",
      scopes: ["IncidentsRead", "IncidentsWrite"],
      auth_method: "oidc",
    };

    const s1 = saveSignIn({ kind: "bearer", token: "admin-tok", origin: API, remember: true });
    const first = reconcileIdentity({ sessionId: null, identity: null }, { sessionId: s1, me: adminMe }, { clear });
    expect(first.changed).toBe(true);
    expect(clear).toHaveBeenCalledTimes(1);

    // Same session + same identity does not clear cache.
    const same = reconcileIdentity({ sessionId: s1, identity: first.identity }, { sessionId: s1, me: adminMe }, { clear });
    expect(same.changed).toBe(false);
    expect(clear).toHaveBeenCalledTimes(1);

    // Replacing admin session with responder session clears cache immediately.
    const s2 = saveSignIn({ kind: "bearer", token: "resp-tok", origin: API, remember: true });
    expect(s2).not.toBe(s1);
    const replaced = reconcileIdentity({ sessionId: s1, identity: first.identity }, { sessionId: s2, me: responderMe }, { clear });
    expect(replaced.changed).toBe(true);
    expect(clear).toHaveBeenCalledTimes(2);

    // Same session after token refresh where server demoted role from admin to responder also clears cache.
    const demoted = reconcileIdentity(
      { sessionId: s1, identity: first.identity },
      { sessionId: s1, me: { ...adminMe, role: "responder", scopes: ["IncidentsRead", "IncidentsWrite"] } },
      { clear },
    );
    expect(demoted.changed).toBe(true);
    expect(clear).toHaveBeenCalledTimes(3);
  });
  it("rejects with session_changed and refuses to send the new user's token when expectedSession mismatches", async () => {
    const adminSession = saveSignIn({ kind: "bearer", token: "admin-tok", origin: API, remember: true });
    expect(await currentToken(API, null, undefined, { expectedSession: adminSession })).toBe("admin-tok");

    // Another tab replaces the stored credentials with a responder session.
    saveSignIn({ kind: "bearer", token: "responder-tok", origin: API, remember: true });
    const onSessionChanged = vi.fn();
    await expect(
      currentToken(API, null, undefined, { expectedSession: adminSession, onSessionChanged }),
    ).rejects.toMatchObject({ status: 401, code: "session_changed" });
    expect(onSessionChanged).toHaveBeenCalledOnce();
    // Must not have erased the new responder credentials.
    expect(readCredentials(API)?.token).toBe("responder-tok");
  });
  it("immediately suspends authenticated UI on cross-tab storage replacement or clear", () => {
    const s1 = saveSignIn({ kind: "bearer", token: "resp-tok", origin: API, remember: true });
    expect(nextStateForStorageChange(readCredentials(API), config)).toEqual({ phase: "boot" });
    expect(s1).toBeTruthy();

    clearCredentials();
    expect(nextStateForStorageChange(readCredentials(API), { ...config, proxy_auth_enabled: false })).toEqual({
      phase: "signin",
      config: { ...config, proxy_auth_enabled: false },
      problem: "expired",
    });
  });
  it("retries transient /api/auth/me revalidation failures after token refresh and signs out on 401/403", async () => {
    vi.useFakeTimers();
    try {
      const responderMe: Principal = {
        actor: "alice@example.com",
        role: "responder",
        scopes: ["IncidentsRead", "IncidentsWrite"],
        auth_method: "oidc",
      };
      const fetchMe = vi
        .fn<() => Promise<Principal>>()
        .mockRejectedValueOnce(new ApiError(0, "unreachable", "offline"))
        .mockResolvedValueOnce(responderMe);
      const onSuccess = vi.fn();
      const onDenied = vi.fn();

      const rev = createIdentityRevalidator({ fetchMe, onSuccess, onDenied, baseDelayMs: 500, listenToWindow: false });
      rev.trigger();
      await Promise.resolve();
      await Promise.resolve();
      expect(rev.isStale()).toBe(true);
      expect(onSuccess).not.toHaveBeenCalled();
      expect(onDenied).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(500);
      expect(rev.isStale()).toBe(false);
      expect(onSuccess).toHaveBeenCalledWith(responderMe);
      rev.dispose();

      // Terminal 403 immediately triggers onDenied.
      const onDenied403 = vi.fn();
      const revDenied = createIdentityRevalidator({
        fetchMe: async () => {
          throw new ApiError(403, "forbidden", "Forbidden");
        },
        onSuccess: vi.fn(),
        onDenied: onDenied403,
        listenToWindow: false,
      });
      revDenied.trigger();
      await Promise.resolve();
      await Promise.resolve();
      expect(onDenied403).toHaveBeenCalledWith(403);
      revDenied.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("OIDC", () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;
  const jwt = (claims: object) => `h.${btoa(JSON.stringify(claims))}.s`;
  const provider = (
    over: object = {},
    tokens: (nonce: string) => object = (nonce) => ({ id_token: jwt({ nonce, exp: 2_000_000_000 }) }),
  ) => {
    const fetched: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      fetched.push(url);
      const nonce = new URL(String(assign.mock.calls[0]?.[0] ?? "https://x.example.com")).searchParams.get("nonce") ?? "";
      const body = url.includes(".well-known")
        ? { issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token`, ...over }
        : tokens(nonce);
      return new Response(JSON.stringify(body));
    });
    return fetched;
  };
  const comeBack = () => {
    const sent = new URL(String(assign.mock.calls[0]![0]));
    location.search = `?code=c&state=${sent.searchParams.get("state")}`;
  };
  const roundTrip = async (cfg: AuthConfig = config, origin: string = API) => {
    await startSignIn(cfg, origin);
    comeBack();
    return finishSignIn(cfg, origin);
  };

  it("accepts an ID token that repeats the nonce", async () => {
    provider();
    await expect(roundTrip()).resolves.toMatchObject({ expiresAtMs: 2_000_000_000_000 });
  });
  it.each([
    ["no ID token", () => ({ access_token: "a" }), "did not return an ID token"],
    ["no nonce", () => ({ id_token: jwt({}) }), "did not match"],
    ["another nonce", () => ({ id_token: jwt({ nonce: "x" }) }), "did not match"],
    ["an unreadable ID token", () => ({ id_token: "opaque" }), "did not match"],
  ])("rejects %s", async (_, tokens, message) => {
    provider({}, tokens);
    await expect(roundTrip()).rejects.toThrow(message);
  });
  it("rejects a callback for another server, issuer, client_id, or mode without sending the code", async () => {
    for (const [cfg, origin] of [
      [config, "https://other.example.com"],
      [{ ...config, issuer_url: "https://evil.example.com" }, API],
      [{ ...config, client_id: "other-client" }, API],
      [serverConfig, API],
    ] as const) {
      const fetched = provider();
      assign.mockClear();
      await startSignIn(config, API);
      comeBack();
      await expect(finishSignIn(cfg, origin)).rejects.toThrow("different server");
      expect(fetched.filter((u) => !u.startsWith(`${ISSUER}/.well-known`))).toEqual([]);
    }
  });
  it.each([
    { authorization_endpoint: "http://id.example.com/auth" },
    { token_endpoint: "http://id.example.com/token" },
    { token_endpoint: "http://localhost.example.com/token" },
    { token_endpoint: undefined },
  ])("rejects an insecure endpoint: %o", async (over) => {
    provider(over);
    await expect(startSignIn(config, API)).rejects.toThrow("must use HTTPS");
    expect(assign).not.toHaveBeenCalled();
  });
  it("rejects a plain HTTP issuer before contacting it, except on this computer", async () => {
    const fetched = provider({ issuer: "http://localhost:9000" });
    await expect(startSignIn({ ...config, issuer_url: "http://id.example.com" }, API)).rejects.toThrow("must use HTTPS");
    expect(fetched).toEqual([]);
    await expect(startSignIn({ ...config, issuer_url: "http://localhost:9000" }, API)).resolves.toBeUndefined();
  });

  describe("server token exchange mode", () => {
    const serverFetch = (tokenHandler: (url: string, body: Record<string, string>) => Response) => {
      const calls: { url: string; method?: string; body?: Record<string, string> }[] = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        const parsedBody = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, string>) : undefined;
        calls.push({ url, method: init?.method, body: parsedBody });
        if (url.includes(".well-known")) {
          return new Response(
            JSON.stringify({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token` }),
          );
        }
        return tokenHandler(url, parsedBody ?? {});
      });
      return calls;
    };

    it("exchanges code via POST /api/auth/oidc/exchange without calling IdP token_endpoint", async () => {
      const calls = serverFetch((_url, body) =>
        new Response(
          JSON.stringify({
            id_token: jwt({ iss: ISSUER, aud: "triage", nonce: body.nonce, exp: futureExp }),
            refresh_token: "srv-refresh-1",
            expires_in: 3600,
          }),
        ),
      );
      const result = await roundTrip(serverConfig);
      expect(result).toMatchObject({
        refreshToken: "srv-refresh-1",
        expiresAtMs: futureExp * 1000,
      });
      expect(calls.map((c) => c.url)).toEqual([
        `${ISSUER}/.well-known/openid-configuration`,
        `${API}/api/auth/oidc/exchange`,
      ]);
      expect(calls[1]).toMatchObject({
        method: "POST",
        body: {
          code: "c",
          redirect_uri: "https://console.example.com/",
        },
      });
      expect(calls[1]?.body?.code_verifier).toBeTruthy();
      expect(calls[1]?.body?.nonce).toBeTruthy();
    });

    it("rejects non-HTTPS server relay origins on startSignIn and refreshTokens, allowing loopback", async () => {
      const calls = serverFetch(() =>
        new Response(JSON.stringify({ id_token: jwt({ iss: ISSUER, aud: "triage", exp: futureExp }) })),
      );
      await expect(startSignIn(serverConfig, "http://triage.example.com")).rejects.toThrow("must use HTTPS");
      await expect(refreshTokens(serverConfig, "r1", "http://triage.example.com", "server")).rejects.toThrow("must use HTTPS");
      expect(calls).toEqual([]);

      // Loopback HTTP is allowed for local development.
      for (const loopback of ["http://localhost:8080", "http://127.0.0.1:8080", "http://[::1]:8080"]) {
        await expect(refreshTokens(serverConfig, "r1", loopback, "server")).resolves.toMatchObject({ refreshToken: "r1" });
      }
    });

    it("strictly validates aud (rejects missing, empty, non-string, mismatched, and azp-without-aud)", async () => {
      const badAudiences: [string, (nonce: string) => object][] = [
        ["missing aud with matching azp", (nonce) => ({ iss: ISSUER, azp: "triage", nonce, exp: futureExp })],
        ["empty string aud", (nonce) => ({ iss: ISSUER, aud: "", azp: "triage", nonce, exp: futureExp })],
        ["empty array aud", (nonce) => ({ iss: ISSUER, aud: [], azp: "triage", nonce, exp: futureExp })],
        ["non-string aud entry", (nonce) => ({ iss: ISSUER, aud: ["triage", 123], azp: "triage", nonce, exp: futureExp })],
        ["non-string aud scalar", (nonce) => ({ iss: ISSUER, aud: 42, nonce, exp: futureExp })],
        ["mismatched aud", (nonce) => ({ iss: ISSUER, aud: "other-app", nonce, exp: futureExp })],
        ["multi-aud missing azp", (nonce) => ({ iss: ISSUER, aud: ["triage", "other"], nonce, exp: futureExp })],
        ["multi-aud mismatched azp", (nonce) => ({ iss: ISSUER, aud: ["triage", "other"], azp: "other", nonce, exp: futureExp })],
      ];
      for (const [, makeClaims] of badAudiences) {
        assign.mockClear();
        serverFetch((_url, body) =>
          new Response(JSON.stringify({ id_token: jwt(makeClaims(body.nonce ?? "")) })),
        );
        await expect(roundTrip(serverConfig)).rejects.toThrow("not issued for this application");
      }

      // Single-element string array and multi-element array with matching azp succeed.
      for (const goodAud of [
        { aud: ["triage"] },
        { aud: ["triage", "other"], azp: "triage" },
      ]) {
        assign.mockClear();
        serverFetch((_url, body) =>
          new Response(JSON.stringify({ id_token: jwt({ iss: ISSUER, ...goodAud, nonce: body.nonce, exp: futureExp }) })),
        );
        await expect(roundTrip(serverConfig)).resolves.toMatchObject({ expiresAtMs: futureExp * 1000 });
      }
    });

    it("validates id_token iss, nonce, and exp in server mode", async () => {
      const cases: [string, (nonce: string) => object, string][] = [
        ["wrong issuer", (nonce) => ({ iss: "https://evil.example.com", aud: "triage", nonce, exp: futureExp }), "issuer"],
        ["expired token", (nonce) => ({ iss: ISSUER, aud: "triage", nonce, exp: Math.floor(Date.now() / 1000) - 60 }), "expired"],
        ["mismatched nonce", () => ({ iss: ISSUER, aud: "triage", nonce: "wrong", exp: futureExp }), "did not match"],
      ];
      for (const [, makeClaims, expectedError] of cases) {
        assign.mockClear();
        serverFetch((_url, body) =>
          new Response(JSON.stringify({ id_token: jwt(makeClaims(body.nonce ?? "")) })),
        );
        await expect(roundTrip(serverConfig)).rejects.toThrow(expectedError);
      }
    });

    it("surfaces server error descriptions on exchange failure and classifies 400 vs 502", async () => {
      serverFetch(
        () =>
          new Response(JSON.stringify({ error: "invalid_grant", error_description: "Authorization code expired" }), {
            status: 400,
          }),
      );
      await expect(roundTrip(serverConfig)).rejects.toMatchObject({
        name: "OidcError",
        kind: "terminal",
        message: "Authorization code expired",
      });

      serverFetch(() => new Response(JSON.stringify({ message: "Upstream unavailable" }), { status: 502 }));
      await expect(refreshTokens(serverConfig, "r1", API, "server")).rejects.toMatchObject({
        name: "OidcError",
        kind: "transient",
        status: 502,
      });
    });

    it("requires a strictly validated id_token on server-mode refresh (never falls back to access_token)", async () => {
      const invalidRefreshBodies: [string, object, string][] = [
        ["missing id_token with access_token", { access_token: "opaque-access", expires_in: 3600 }, "did not return an ID token"],
        ["malformed id_token", { id_token: "not-a-jwt", access_token: "opaque-access" }, "did not match"],
        ["expired id_token", { id_token: jwt({ iss: ISSUER, aud: "triage", exp: Math.floor(Date.now() / 1000) - 60 }) }, "expired"],
        ["wrong-audience id_token", { id_token: jwt({ iss: ISSUER, aud: "other-app", exp: futureExp }) }, "not issued for this application"],
      ];
      for (const [, body, expectedError] of invalidRefreshBodies) {
        serverFetch(() => new Response(JSON.stringify(body)));
        await expect(refreshTokens(serverConfig, "r1", API, "server")).rejects.toThrow(expectedError);
      }
    });

    it("refreshes via POST /api/auth/oidc/refresh and preserves refresh_token when not rotated", async () => {
      const calls = serverFetch(() =>
        new Response(
          JSON.stringify({
            id_token: jwt({ iss: ISSUER, aud: "triage", exp: futureExp }),
            expires_in: 3600,
          }),
        ),
      );
      const refreshed = await refreshTokens(serverConfig, "keep-me", API, "server");
      expect(refreshed).toMatchObject({
        refreshToken: "keep-me",
        expiresAtMs: futureExp * 1000,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        url: `${API}/api/auth/oidc/refresh`,
        method: "POST",
        body: { refresh_token: "keep-me" },
      });
    });

    it("rotates refresh_token when server refresh returns a new one", async () => {
      serverFetch(() =>
        new Response(
          JSON.stringify({
            id_token: jwt({ iss: ISSUER, aud: "triage", exp: futureExp }),
            refresh_token: "rotated-refresh",
          }),
        ),
      );
      const refreshed = await refreshTokens(serverConfig, "old-refresh", API, "server");
      expect(refreshed.refreshToken).toBe("rotated-refresh");
    });

    it("records a durable web session from the exchange response and can establish one from an ID token", async () => {
      const calls: { url: string; credentials?: RequestCredentials; authorization?: string }[] = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({ url, credentials: init?.credentials, authorization: headers.get("Authorization") ?? undefined });
        if (url.includes(".well-known")) {
          return new Response(
            JSON.stringify({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token` }),
          );
        }
        if (url.endsWith("/api/auth/oidc/exchange")) {
          const parsed = JSON.parse(String(init?.body)) as { nonce?: string };
          return new Response(
            JSON.stringify({
              id_token: jwt({ iss: ISSUER, aud: "triage", nonce: parsed.nonce, exp: futureExp }),
              web_session: true,
              refresh_cookie: true,
            }),
          );
        }
        if (url.endsWith("/api/auth/session")) {
          return new Response(JSON.stringify({ ok: true, web_session: true }));
        }
        if (url.endsWith("/api/auth/session/logout")) {
          return new Response(JSON.stringify({ ok: true }));
        }
        return new Response("no", { status: 404 });
      });
      const issued = await roundTrip(serverConfig);
      expect(issued.webSession).toBe(true);
      expect(issued.refreshToken).toBeUndefined();
      await expect(establishWebSession(API, "id-token")).resolves.toBe(true);
      expect(calls.some((call) => call.url.endsWith("/api/auth/session") && call.authorization === "Bearer id-token" && call.credentials === "include")).toBe(true);
      await expect(logoutWebSession(API)).resolves.toBe(true);
    });

    it("supports HttpOnly cookie sessions across tabs without storing any refresh token in JS storage", async () => {
      const fetchCalls: { url: string; credentials?: RequestCredentials; body: Record<string, string> }[] = [];
      vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        if (url.includes(".well-known")) {
          return new Response(
            JSON.stringify({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/auth`, token_endpoint: `${ISSUER}/token` }),
          );
        }
        const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, string>) : {};
        fetchCalls.push({ url, credentials: init?.credentials, body: parsed });
        if (url.endsWith("/api/auth/oidc/exchange")) {
          return new Response(
            JSON.stringify({
              id_token: jwt({ iss: ISSUER, aud: "triage", nonce: parsed.nonce, exp: Math.floor(Date.now() / 1000) + 10 }),
              refresh_cookie: true,
            }),
          );
        }
        if (url.endsWith("/api/auth/oidc/refresh")) {
          return new Response(
            JSON.stringify({
              id_token: jwt({ iss: ISSUER, aud: "triage", exp: futureExp }),
              refresh_cookie: true,
            }),
          );
        }
        return new Response(JSON.stringify({ ok: true }));
      });

      const initial = await roundTrip(serverConfig);
      expect(initial.refreshCookie).toBe(true);
      expect(initial.refreshToken).toBeUndefined();
      expect(fetchCalls[0]).toMatchObject({
        url: `${API}/api/auth/oidc/exchange`,
        credentials: "include",
        body: { session_mode: "cookie" },
      });

      const sessionId = saveSignIn({
        ...initial,
        kind: "oidc",
        origin: API,
        issuer: ISSUER,
        clientId: "triage",
        exchangeMode: "server",
        remember: true,
      });

      // Simulate opening a brand-new tab: sessionStorage is completely empty, only localStorage persists.
      vi.stubGlobal("sessionStorage", memoryStorage());
      expect(local.dump()).not.toContain("refreshToken");

      const renewedToken = await currentToken(API, serverConfig);
      expect(renewedToken).toBeTruthy();
      expect(renewedToken).not.toBe(initial.token);
      expect(fetchCalls[1]).toEqual({
        url: `${API}/api/auth/oidc/refresh`,
        credentials: "include",
        body: { session_mode: "cookie" },
      });

      // Sibling tab receiving a storage event for the same session must NOT reset UI or query cache.
      expect(
        shouldIgnoreSameSessionStorageEvent("triage.credentials", { sessionId, origin: API }, API, readCredentials(API)),
      ).toBe(true);
      expect(
        shouldIgnoreSameSessionStorageEvent("triage.credentials", { sessionId, origin: API }, API, null),
      ).toBe(false);

      // Logout clears server cookie via POST /api/auth/oidc/logout with credentials: "include".
      await logoutServerSession(API);
      expect(fetchCalls[2]).toEqual({
        url: `${API}/api/auth/oidc/logout`,
        credentials: "include",
        body: {},
      });
    });

    it("forces a refresh when rejectedToken matches current token, and reuses a sibling refresh without refetching", async () => {
      const longLived = Date.now() + 3_600_000;
      saveSignIn({
        kind: "oidc",
        token: "stale-id-token",
        origin: API,
        issuer: ISSUER,
        clientId: "triage",
        exchangeMode: "server",
        refreshCookie: true,
        expiresAtMs: longLived,
        remember: true,
      });
      const refreshFn = vi.fn(async () => ({
        token: "fresh-id-token",
        refreshCookie: true,
        expiresAtMs: longLived + 60_000,
      }));
      // Normal call would return cached token because expiresAtMs is far in the future.
      expect(await currentToken(API, serverConfig, refreshFn)).toBe("stale-id-token");
      expect(refreshFn).not.toHaveBeenCalled();

      // Passing rejectedToken forces a refresh.
      expect(await currentToken(API, serverConfig, refreshFn, { rejectedToken: "stale-id-token" })).toBe("fresh-id-token");
      expect(refreshFn).toHaveBeenCalledOnce();

      // A second caller still holding the old rejectedToken gets the newly saved token without another refresh.
      expect(await currentToken(API, serverConfig, refreshFn, { rejectedToken: "stale-id-token" })).toBe("fresh-id-token");
      expect(refreshFn).toHaveBeenCalledOnce();
    });

    it("rejects a refreshed ID token whose subject differs from the established session", async () => {
      saveSignIn({
        kind: "oidc",
        token: "alice-tok",
        origin: API,
        issuer: ISSUER,
        clientId: "triage",
        subject: "user-alice",
        exchangeMode: "server",
        refreshCookie: true,
        expiresAtMs: Date.now() + 1_000,
        remember: true,
      });
      serverFetch(() =>
        new Response(
          JSON.stringify({
            id_token: jwt({ iss: ISSUER, aud: "triage", sub: "user-bob", exp: futureExp }),
            refresh_cookie: true,
          }),
        ),
      );
      expect(await currentToken(API, serverConfig)).toBeNull();
      expect(readCredentials(API)).toBeNull();
    });

    it("persists signed-out marker even when server logout fails and clears it on next sign-in", async () => {
      saveSignIn({ kind: "bearer", token: "tok", origin: API, remember: true });
      expect(isSignedOut()).toBe(false);
      await signOutCredentials(API, async () => false);
      expect(readCredentials(API)).toBeNull();
      expect(isSignedOut()).toBe(true);

      saveSignIn({ kind: "bearer", token: "tok-2", origin: API, remember: true });
      expect(isSignedOut()).toBe(false);
    });

    it("keeps the abort timer active while reading a stalled response body", async () => {
      vi.useFakeTimers();
      try {
        vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => ({
          ok: true,
          status: 200,
          text: () =>
            new Promise<string>((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
            }),
        }));
        const pending = fetchBodyWithTimeout(`${API}/api/auth/oidc/refresh`, { method: "POST" }, 50);
        const caught = pending.catch((err: unknown) => err);
        await vi.advanceTimersByTimeAsync(60);
        await expect(caught).resolves.toMatchObject({ name: "OidcError", kind: "transient" });
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

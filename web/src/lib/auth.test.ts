import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiOrigin, clearCredentials, currentToken, readCredentials, saveSignIn, type SignIn } from "./credentials";
import { finishSignIn, startSignIn, type OidcTokens } from "./oidc";
import type { AuthConfig } from "./types";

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
let local: ReturnType<typeof memoryStorage>;
let assign: ReturnType<typeof vi.fn>;
let location: { origin: string; pathname: string; search: string; hash: string; assign: typeof assign };

beforeEach(() => {
  local = memoryStorage();
  assign = vi.fn();
  location = { origin: "https://console.example.com", pathname: "/", search: "", hash: "", assign };
  vi.stubGlobal("localStorage", local);
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("window", { location, history: { replaceState: vi.fn() } });
});
afterEach(() => vi.unstubAllGlobals());

describe("credentials", () => {
  const expiring = (over: Partial<SignIn> = {}): SignIn => ({ kind: "oidc", token: "old", origin: API, issuer: ISSUER, refreshToken: "r1", expiresAtMs: Date.now() + 1000, remember: true, ...over });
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
});

describe("OIDC", () => {
  const jwt = (claims: object) => `h.${btoa(JSON.stringify(claims))}.s`;
  const provider = (over: object = {}, tokens: (nonce: string) => object = (nonce) => ({ id_token: jwt({ nonce, exp: 2_000_000_000 }) })) => {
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
  const roundTrip = async () => {
    await startSignIn(config, API);
    comeBack();
    return finishSignIn(config, API);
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
  it("rejects a callback for another server or issuer without sending the code", async () => {
    for (const [cfg, origin] of [[config, "https://other.example.com"], [{ ...config, issuer_url: "https://evil.example.com" }, API]] as const) {
      const fetched = provider();
      assign.mockClear();
      await startSignIn(config, API);
      comeBack();
      await expect(finishSignIn(cfg, origin)).rejects.toThrow("different server");
      expect(fetched.filter((u) => !u.startsWith(`${ISSUER}/.well-known`))).toEqual([]);
    }
  });
  it.each([{ authorization_endpoint: "http://id.example.com/auth" }, { token_endpoint: "http://id.example.com/token" }, { token_endpoint: "http://localhost.example.com/token" }, { token_endpoint: undefined }])("rejects an insecure endpoint: %o", async (over) => {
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
});

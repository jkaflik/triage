// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/lib/i18n";
import { useSession } from "@/lib/session";
import { describeCallbackOrigin, extractOAuthAuthorizeQuery, isSafeOAuthRedirect, OAuthAuthorizePage } from "./oauth-authorize";

vi.mock("@/lib/session", () => ({
  useSession: vi.fn(),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function mockReadySession(client: { query: ReturnType<typeof vi.fn>; probe: ReturnType<typeof vi.fn> }) {
  vi.mocked(useSession).mockReturnValue({
    state: {
      phase: "ready",
      client: client as never,
      me: {
        actor: "jan.kowalski",
        role: "admin",
        scopes: ["Admin"],
        auth_method: "oidc",
        profile: { owner_key: "jan.kowalski", actor: "jan.kowalski", display_name: "Jan Kowalski", avatar_data_url: "", updated_at_ms: 1 },
      },
      sessionId: "sess-1",
    },
    baseUrl: "",
    signInWithToken: vi.fn(),
    signInWithSso: vi.fn(),
    startDemo: vi.fn(),
    signOut: vi.fn(),
    setBaseUrl: vi.fn(),
    retry: vi.fn(),
    refreshMe: vi.fn(),
  });
}

describe("extractOAuthAuthorizeQuery", () => {
  it("extracts raw query string for #/oauth/authorize routes", () => {
    expect(
      extractOAuthAuthorizeQuery("#/oauth/authorize?response_type=code&client_id=triage_dcr_1&state=a%26b"),
    ).toBe("response_type=code&client_id=triage_dcr_1&state=a%26b");
    expect(extractOAuthAuthorizeQuery("#/oauth/authorize")).toBe("");
    expect(extractOAuthAuthorizeQuery("#/oauth/authorize/?client_id=x")).toBe("client_id=x");
  });

  it("returns null for non-authorize routes", () => {
    expect(extractOAuthAuthorizeQuery("")).toBeNull();
    expect(extractOAuthAuthorizeQuery("#/incidents")).toBeNull();
    expect(extractOAuthAuthorizeQuery("#/oauth/token?x=1")).toBeNull();
  });
});

describe("isSafeOAuthRedirect", () => {
  it("matches server callback allowlist (https, loopback http, native schemes) and base matching", () => {
    expect(isSafeOAuthRedirect("http://127.0.0.1:43123/callback?code=abc&state=1", "http://127.0.0.1:43123/callback")).toBe(true);
    expect(isSafeOAuthRedirect("https://client.example.com/oauth/cb?code=abc", "https://client.example.com/oauth/cb")).toBe(true);
    expect(isSafeOAuthRedirect("opencode://oauth/callback?code=abc&state=1", "opencode://oauth/callback")).toBe(true);
    expect(isSafeOAuthRedirect("cursor://auth/callback?code=abc", "cursor://auth/callback")).toBe(true);
    expect(isSafeOAuthRedirect("triage://oauth/callback?code=abc", "triage://oauth/callback")).toBe(true);

    // Reject non-loopback plain HTTP, mismatched redirect_to, fragments, userinfo, and dangerous schemes
    expect(isSafeOAuthRedirect("http://evil.example.com/cb?code=abc")).toBe(false);
    expect(isSafeOAuthRedirect("https://other.example.com/cb?code=abc", "https://client.example.com/cb")).toBe(false);
    expect(isSafeOAuthRedirect("https://client.example.com/cb#frag")).toBe(false);
    expect(isSafeOAuthRedirect("https://user@client.example.com/cb")).toBe(false);
    expect(isSafeOAuthRedirect("javascript:alert(1)")).toBe(false);
    expect(isSafeOAuthRedirect("data:text/html,hi")).toBe(false);
  });

  it("describes parsed callback origin for both web and native URIs", () => {
    expect(describeCallbackOrigin("http://127.0.0.1:43123/callback")).toBe("http://127.0.0.1:43123");
    expect(describeCallbackOrigin("opencode://oauth/callback")).toBe("opencode://oauth");
  });
});

describe("OAuthAuthorizePage", () => {
  it("loads consent challenge, shows client_id and full callback, and redirects on approve", async () => {
    const query = vi.fn().mockResolvedValue({
      consent_nonce: "triage_consent_123",
      client_id: "triage_dcr_abc",
      client_name: "OpenCode MCP",
      redirect_uri: "opencode://oauth/callback",
      scopes: ["incidents:read", "incidents:write"],
      actor: "jan.kowalski",
      approve_endpoint: "/oauth/authorize",
    });
    const probe = vi.fn().mockResolvedValue({
      redirect_to: "opencode://oauth/callback?code=triage_code_xyz&state=s1",
    });
    const onRedirect = vi.fn();
    mockReadySession({ query, probe });

    render(
      <LocaleProvider>
        <OAuthAuthorizePage rawQuery="response_type=code&client_id=triage_dcr_abc&state=s1" onRedirect={onRedirect} />
      </LocaleProvider>,
    );

    await screen.findByText("triage_dcr_abc");
    expect(screen.getByText("opencode://oauth/callback")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /Approve access/i }));
    await waitFor(() => {
      expect(probe).toHaveBeenCalledWith("/oauth/authorize", {
        consent_nonce: "triage_consent_123",
        decision: "approve",
      });
      expect(onRedirect).toHaveBeenCalledWith("opencode://oauth/callback?code=triage_code_xyz&state=s1");
    });
  });

  it("blocks unsupported callback URIs before offering approval", async () => {
    const query = vi.fn().mockResolvedValue({
      consent_nonce: "triage_consent_bad",
      client_id: "triage_dcr_bad",
      client_name: "Untrusted",
      redirect_uri: "http://evil.example.com/steal",
      scopes: ["incidents:read"],
      actor: "jan.kowalski",
    });
    const probe = vi.fn();
    mockReadySession({ query, probe });

    render(
      <LocaleProvider>
        <OAuthAuthorizePage rawQuery="response_type=code&client_id=triage_dcr_bad" />
      </LocaleProvider>,
    );

    await screen.findByText(/invalid redirect address/i);
    expect(screen.queryByRole("button", { name: /Approve access/i })).toBeNull();
    expect(probe).not.toHaveBeenCalled();
  });
});

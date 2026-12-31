// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AiProfilesList,
  buildAiProfileInput,
  createAiProfileDraft,
  PairProfileDialog,
} from "@/components/ai-profiles-panel";
import { visibleNav } from "@/components/shell";
import type { AiProfileView } from "@/lib/types";
import { isDisplayNameWithinLimit, ProfileEditorForm } from "./profile";
import {
  clearAiOAuthQuery,
  formatAiOAuthErrorReason,
  parseAiOAuthNotice,
} from "./system";

const pairMocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  reset: vi.fn(),
  isPending: false,
}));

vi.mock("@/lib/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/queries")>();
  return {
    ...actual,
    usePairAiProfile: () => ({
      mutate: pairMocks.mutate,
      reset: pairMocks.reset,
      isPending: pairMocks.isPending,
    }),
  };
});

beforeEach(() => {
  pairMocks.mutate.mockReset();
  pairMocks.reset.mockReset();
  pairMocks.isPending = false;
});

afterEach(() => {
  cleanup();
});

const baseProps = {
  name: "Demo Operator",
  onNameChange: () => {},
  previewName: "Demo Operator",
  processing: false,
  providerName: "demo-operator",
  saving: false,
  onFile: () => {},
  onRemovePhoto: () => {},
  onSubmit: () => {},
};

describe("ProfileEditorForm", () => {
  it("renders the file picker with the accepted image types, avatar preview and display name field", () => {
    const url = "data:image/png;base64,AAAA";
    const html = renderToStaticMarkup(<ProfileEditorForm {...baseProps} avatarUrl={url} />);
    expect(html).toContain('type="file"');
    expect(html).toContain('accept="image/png,image/jpeg,image/webp"');
    expect(html).toContain(`src="${url}"`);
    expect(html).toContain("Display name");
    expect(html).toContain('value="Demo Operator"');
    expect(html).toContain("Remove photo");
    expect(html).toContain("Save");
    expect(html).toContain("256×256");
  });

  it("shows initials when there is no photo and hides Remove photo", () => {
    const html = renderToStaticMarkup(<ProfileEditorForm {...baseProps} />);
    expect(html).not.toContain("<img");
    expect(html).toContain(">DO</span>");
    expect(html).not.toContain("Remove photo");
  });

  it("shows validation and photo errors", () => {
    const html = renderToStaticMarkup(
      <ProfileEditorForm {...baseProps} name="" nameError="Enter a display name." photoError="Could not read that image." />,
    );
    expect(html).toContain("Enter a display name.");
    expect(html).toContain("Could not read that image.");
  });

  it("measures the display name limit in Unicode code points", () => {
    expect(isDisplayNameWithinLimit("😀".repeat(80))).toBe(true);
    expect(isDisplayNameWithinLimit("😀".repeat(81))).toBe(false);
    expect(isDisplayNameWithinLimit(` ${"a".repeat(80)} `)).toBe(true);
    expect(isDisplayNameWithinLimit("a".repeat(81))).toBe(false);
  });
});

const baseOAuthConfig = {
  issuer_url: "https://idp.example.com",
  authorization_endpoint: "",
  token_endpoint: "",
  client_id: "triage-opencode",
  client_secret_configured: false,
  scopes: "openid profile email",
  audience: "",
  token_source: "IdToken" as const,
};

const sampleProfiles: AiProfileView[] = [
  {
    id: "prof-ready",
    name: "Primary OpenCode",
    is_default: true,
    enabled: true,
    base_url: "https://opencode.example.com",
    auth_mode: "Bearer",
    auth_configured: true,
    oauth_connected: false,
    auth_status: "Ready",
    oauth_config: { ...baseOAuthConfig, issuer_url: "", client_id: "", scopes: "" },
    extra_header_names: ["X-Proxy-Token", "CF-Access-Client-Id"],
    default_agent: "triage-responder",
    default_model: "provider/model",
    location_directory: "/workspace",
    allow_media_evidence: true,
    permission_policy: "ReadOnly",
    timeout_ms: 30000,
    created_at_ms: 1,
    updated_at_ms: 1,
  },
  {
    id: "prof-pending",
    name: "OAuth Backend",
    is_default: false,
    enabled: true,
    base_url: "https://opencode-oauth.example.com",
    auth_mode: "OAuth2AuthCode",
    auth_configured: false,
    oauth_connected: false,
    auth_status: "PendingOAuth",
    oauth_config: { ...baseOAuthConfig, client_secret_configured: true },
    extra_header_names: [],
    default_agent: "",
    default_model: "",
    location_directory: "",
    allow_media_evidence: false,
    permission_policy: "ApprovalRequired",
    timeout_ms: 30000,
    created_at_ms: 2,
    updated_at_ms: 2,
  },
  {
    id: "prof-reauth",
    name: "Connected OAuth",
    is_default: false,
    enabled: false,
    base_url: "https://opencode-eu.example.com",
    auth_mode: "OAuth2AuthCode",
    auth_configured: false,
    oauth_connected: true,
    auth_status: "ReauthRequired",
    oauth_config: { ...baseOAuthConfig, client_secret_configured: true },
    extra_header_names: ["X-Gate-Key"],
    default_agent: "",
    default_model: "",
    location_directory: "",
    allow_media_evidence: false,
    permission_policy: "ReadOnly",
    timeout_ms: 45000,
    created_at_ms: 3,
    updated_at_ms: 3,
  },
];

describe("AiProfilesList", () => {
  it("renders status badges, default badge, auth modes, metadata chips, and saved header names only", () => {
    // Inject unexpected secret fields to guarantee the renderer ignores them.
    const leaked = {
      ...sampleProfiles[0]!,
      auth_secret: "SUPER_SECRET_BEARER_VALUE",
      extra_headers: { "X-Proxy-Token": "SECRET_PROXY_HEADER_VALUE" },
      oauth_config: {
        ...sampleProfiles[0]!.oauth_config,
        client_secret: "SECRET_CLIENT_VALUE",
      },
    } as unknown as AiProfileView;

    const html = renderToStaticMarkup(
      <AiProfilesList
        profiles={[leaked, sampleProfiles[1]!, sampleProfiles[2]!]}
        testResults={{
          "prof-ready": {
            ok: true,
            version: "2.1.0",
            instance_id: "inst-1",
            ready: true,
            latency_ms: 142,
            auth_status: "Ready",
            error: "",
          },
          "prof-pending": {
            ok: false,
            version: "",
            instance_id: "",
            ready: false,
            latency_ms: 88,
            auth_status: "PendingOAuth",
            error: "Unauthorized (401)",
          },
        }}
        onTest={() => {}}
        onPair={() => {}}
        onStartOAuth={() => {}}
        onDisconnectOAuth={() => {}}
        onEdit={() => {}}
        onDelete={() => {}}
      />,
    );

    expect(html).toContain("Primary OpenCode");
    expect(html).toContain("Default");
    expect(html).toContain("Disabled");
    expect(html).toContain("Ready");
    expect(html).toContain("Pending OAuth");
    expect(html).toContain("Reauth required");
    expect(html).toContain("Bearer");
    expect(html).toContain("OAuth2 Auth Code");
    expect(html).toContain("Read-only");
    expect(html).toContain("Approval required");
    expect(html).toContain("Media opt-in");
    expect(html).toContain("Secret saved");
    expect(html).toContain("Client secret saved");
    expect(html).toContain("OAuth connected");
    expect(html).toContain("X-Proxy-Token");
    expect(html).toContain("CF-Access-Client-Id");
    expect(html).toContain("X-Gate-Key");
    expect(html).toContain("Connect with OAuth");
    expect(html).toContain("Reconnect OAuth");
    expect(html).toContain("Disconnect");
    expect(html).toContain("v2.1.0");
    expect(html).toContain("142 ms");
    expect(html).toContain("Unauthorized (401)");

    // Hard secret non-disclosure assertions
    expect(html).not.toContain("SUPER_SECRET_BEARER_VALUE");
    expect(html).not.toContain("SECRET_PROXY_HEADER_VALUE");
    expect(html).not.toContain("SECRET_CLIENT_VALUE");
  });

  it("renders empty state when no profiles exist", () => {
    const html = renderToStaticMarkup(<AiProfilesList profiles={[]} />);
    expect(html).toContain("No AI backends configured");
  });
});

describe("buildAiProfileInput", () => {
  it("omits blank write-only secrets and sends only newly added or removed headers", () => {
    const draft = createAiProfileDraft(sampleProfiles[0]!);
    expect(draft.auth_secret).toBe("");
    expect(draft.client_secret).toBe("");
    draft.remove_extra_headers = ["CF-Access-Client-Id"];
    draft.new_headers = [{ name: "X-Custom-Auth", value: "new-secret" }];

    const payload = buildAiProfileInput(draft);
    expect(payload).not.toHaveProperty("auth_secret");
    expect(payload).not.toHaveProperty("clear_auth_secret");
    expect(payload.remove_extra_headers).toEqual(["CF-Access-Client-Id"]);
    expect(payload.extra_headers).toEqual({ "X-Custom-Auth": "new-secret" });
  });

  it("sends clear_auth_secret and clear_client_secret when requested", () => {
    const bearerDraft = createAiProfileDraft(sampleProfiles[0]!);
    bearerDraft.clear_auth_secret = true;
    bearerDraft.auth_secret = "ignored";
    const bearerPayload = buildAiProfileInput(bearerDraft);
    expect(bearerPayload.clear_auth_secret).toBe(true);
    expect(bearerPayload).not.toHaveProperty("auth_secret");

    const oauthDraft = createAiProfileDraft(sampleProfiles[1]!);
    oauthDraft.clear_client_secret = true;
    oauthDraft.client_secret = "ignored";
    const oauthPayload = buildAiProfileInput(oauthDraft);
    expect(oauthPayload.clear_client_secret).toBe(true);
    expect(oauthPayload.oauth_config?.token_source).toBe("IdToken");
    expect(oauthPayload.oauth_config).not.toHaveProperty("client_secret");
  });
});

describe("parseAiOAuthNotice", () => {
  it("parses connected and error query params from search or hash and maps known reasons", () => {
    expect(parseAiOAuthNotice("?ai_oauth=connected")).toEqual({ status: "connected" });
    expect(parseAiOAuthNotice("", "#/settings?ai_oauth=connected&profile_id=prof-1")).toEqual({
      status: "connected",
      profileId: "prof-1",
    });

    for (const code of [
      "oauth_denied",
      "invalid_state",
      "token_exchange_failed",
      "missing_token_source",
    ]) {
      const notice = parseAiOAuthNotice("", `#/settings?ai_oauth=error&profile_id=prof-1&reason=${code}`);
      expect(notice).toEqual({
        status: "error",
        profileId: "prof-1",
        reasonCode: code,
        reason: formatAiOAuthErrorReason(code),
      });
      expect(notice?.reason).not.toBe(code);
    }

    const unknown = parseAiOAuthNotice("?ai_oauth=error&reason=untrusted_raw_text");
    expect(unknown).toEqual({
      status: "error",
      reasonCode: "untrusted_raw_text",
      reason: "Check the profile OAuth settings and try connecting again.",
    });
    expect(unknown?.reason).not.toContain("untrusted_raw_text");

    expect(parseAiOAuthNotice("?other=1", "#/settings")).toBeNull();
  });

  it("clears ai_oauth, profile_id, and reason from the hash without breaking wouter hash routing", () => {
    window.history.replaceState(null, "", "/?keep=1#/settings?ai_oauth=connected&profile_id=prof-1&reason=oauth_denied&tab=ai");
    clearAiOAuthQuery();
    expect(window.location.search).toBe("?keep=1");
    expect(window.location.hash).toBe("#/settings?tab=ai");

    window.history.replaceState(null, "", "/#/settings?ai_oauth=error&profile_id=prof-1&reason=invalid_state");
    clearAiOAuthQuery();
    expect(window.location.search).toBe("");
    expect(window.location.hash).toBe("#/settings");
  });
});

describe("navigation separation", () => {
  it("restricts /settings to admins while keeping /incidents visible to responders", () => {
    const adminHrefs = visibleNav(true).flatMap((g) => g.items.map((i) => i.href));
    const responderHrefs = visibleNav(false).flatMap((g) => g.items.map((i) => i.href));

    expect(adminHrefs).toContain("/settings");
    expect(adminHrefs).toContain("/incidents");
    expect(responderHrefs).toContain("/incidents");
    expect(responderHrefs).not.toContain("/settings");
  });
});

describe("PairProfileDialog", () => {
  it("clears pairing code and resets mutation state when cancelled on Profile A and opened on Profile B", () => {
    const profileA = sampleProfiles[0]!;
    const profileB = sampleProfiles[1]!;
    const onClose = vi.fn();

    const { rerender } = render(<PairProfileDialog profile={profileA} onClose={onClose} />);
    const inputA = screen.getByLabelText("Pairing code") as HTMLInputElement;
    fireEvent.change(inputA, { target: { value: "SECRET-CODE-A" } });
    expect(inputA.value).toBe("SECRET-CODE-A");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(pairMocks.reset).toHaveBeenCalled();

    // Parent closes dialog, then opens it for Profile B.
    rerender(<PairProfileDialog profile={null} onClose={onClose} />);
    pairMocks.reset.mockClear();
    rerender(<PairProfileDialog profile={profileB} onClose={onClose} />);

    const inputB = screen.getByLabelText("Pairing code") as HTMLInputElement;
    expect(inputB.value).toBe("");
    expect(pairMocks.reset).toHaveBeenCalled();
    expect((screen.getByRole("button", { name: "Pair profile" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

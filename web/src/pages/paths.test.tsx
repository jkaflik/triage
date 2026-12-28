import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { AiProfileView, EscalationAiConfig, EscalationPath, EscalationStep } from "@/lib/types";
import {
  buildPathSavePayload,
  cleanStepForSave,
  nextStepChannel,
  normalizeAiConfigForSave,
  PathAiBadge,
  PathAiConfigSection,
  resolveEffectiveAiProfile,
} from "./paths";

const smsStep: EscalationStep = {
  step_index: 1,
  delay_sec: 180,
  channel: "HardwareSms",
  target_contact_ids: ["primary-on-call"],
  target_group_ids: [],
  template_id: "sms-page",
  cancel_template_id: "sms-cancel",
  on_delivery_error: "AdvanceImmediately",
  destination_id: "sms-primary",
};

describe("escalation step destination_id", () => {
  it("keeps destination_id for SMS steps and drops unset optional fields on save", () => {
    expect(cleanStepForSave(smsStep)).toMatchObject({ channel: "HardwareSms", destination_id: "sms-primary", cancel_template_id: "sms-cancel" });
    expect(cleanStepForSave({ ...smsStep, destination_id: undefined })).not.toHaveProperty("destination_id");
    expect(cleanStepForSave({ ...smsStep, destination_id: null })).not.toHaveProperty("destination_id");
    expect(cleanStepForSave({ ...smsStep, channel: "IosPush", destination_id: "sms-primary" })).not.toHaveProperty("destination_id");
  });

  it("clears destination_id when switching away from SMS and keeps it on SMS steps", () => {
    expect(nextStepChannel(smsStep, "IosPush")).toMatchObject({
      channel: "IosPush",
      destination_id: undefined,
      template_id: "",
      cancel_template_id: null,
    });
    expect(nextStepChannel(smsStep, "IosCritical").destination_id).toBeUndefined();
    expect(nextStepChannel(smsStep, "HardwareSms").destination_id).toBe("sms-primary");
  });
});

const aiProfile: AiProfileView = {
  id: "prof-default",
  name: "Primary OpenCode",
  is_default: true,
  enabled: true,
  base_url: "https://opencode.example.com",
  auth_mode: "None",
  auth_configured: false,
  oauth_connected: false,
  auth_status: "Ready",
  oauth_config: {
    issuer_url: "",
    authorization_endpoint: "",
    token_endpoint: "",
    client_id: "",
    client_secret_configured: false,
    scopes: "",
    audience: "",
    token_source: "AccessToken",
  },
  extra_header_names: [],
  default_agent: "responder",
  default_model: "provider/model",
  location_directory: "",
  allow_media_evidence: false,
  permission_policy: "ReadOnly",
  timeout_ms: 30000,
  created_at_ms: 1,
  updated_at_ms: 1,
};

const enabledAiConfig: EscalationAiConfig = {
  enabled: true,
  auto_investigate: true,
  ai_profile_id: " prof-default ",
  agent_override: " incident-brief ",
  model_override: " provider/fast ",
  permission_policy_override: "ApprovalRequired",
  allow_media_evidence_override: true,
  prompt_instructions: " Check upstream latency first. ",
};

describe("escalation path ai_config", () => {
  it("normalizes enabled ai_config and returns null when disabled or unset", () => {
    expect(normalizeAiConfigForSave(undefined)).toBeNull();
    expect(normalizeAiConfigForSave(null)).toBeNull();
    expect(normalizeAiConfigForSave({ ...enabledAiConfig, enabled: false })).toBeNull();
    expect(normalizeAiConfigForSave(enabledAiConfig)).toEqual({
      enabled: true,
      auto_investigate: true,
      ai_profile_id: "prof-default",
      agent_override: "incident-brief",
      model_override: "provider/fast",
      permission_policy_override: "ApprovalRequired",
      allow_media_evidence_override: true,
      prompt_instructions: "Check upstream latency first.",
    });
  });

  it("preserves paths without ai_config and sends ai_config: null only when clearing an existing one", () => {
    const basePath: EscalationPath = {
      id: "on-call",
      name: " Primary On-Call ",
      description: "Standard paging",
      steps: [smsStep],
    };

    const untouched = buildPathSavePayload(basePath, "on-call", false);
    expect(untouched).not.toHaveProperty("ai_config");
    expect(untouched.name).toBe("Primary On-Call");

    const disabledExisting = buildPathSavePayload(
      { ...basePath, ai_config: { ...enabledAiConfig, enabled: false } },
      "on-call",
      true,
    );
    expect(disabledExisting.ai_config).toBeNull();

    const enabledPayload = buildPathSavePayload({ ...basePath, ai_config: enabledAiConfig }, "on-call", false);
    expect(enabledPayload.ai_config).toMatchObject({
      enabled: true,
      auto_investigate: true,
      ai_profile_id: "prof-default",
      permission_policy_override: "ApprovalRequired",
      allow_media_evidence_override: true,
    });
  });

  it("renders badges and editor overrides for per-path AI configuration", () => {
    expect(renderToStaticMarkup(<PathAiBadge aiConfig={undefined} />)).toBe("");
    expect(renderToStaticMarkup(<PathAiBadge aiConfig={{ ...enabledAiConfig, enabled: false }} />)).toBe("");
    expect(renderToStaticMarkup(<PathAiBadge aiConfig={{ ...enabledAiConfig, auto_investigate: false }} />)).toContain(
      "AI Enabled",
    );
    expect(renderToStaticMarkup(<PathAiBadge aiConfig={enabledAiConfig} />)).toContain("AI Auto-Brief");

    const html = renderToStaticMarkup(
      <PathAiConfigSection config={enabledAiConfig} profiles={[aiProfile]} onChange={() => {}} />,
    );
    expect(html).toContain("AI Triage (OpenCode)");
    expect(html).toContain("Enable AI for this escalation path");
    expect(html).toContain("Auto-investigate new incidents");
    expect(html).toContain("OpenCode profile");
    expect(html).toContain("Agent override");
    expect(html).toContain("Model override");
    expect(html).toContain("Permission policy override");
    expect(html).toContain("Allow media evidence (snapshot analysis)");
    expect(html).toContain("Runbook / prompt instructions");
    expect(html).toContain("Double opt-in");
    expect(html).toContain("Check upstream latency first.");
  });

  it("resolves effective AI profile identically to backend (enabled only, default then first enabled)", () => {
    const disabledDefault: AiProfileView = { ...aiProfile, id: "disabled-def", is_default: true, enabled: false };
    const firstEnabled: AiProfileView = { ...aiProfile, id: "enabled-1", is_default: false, enabled: true };
    const secondEnabled: AiProfileView = { ...aiProfile, id: "enabled-2", is_default: false, enabled: true };
    const enabledDefault: AiProfileView = { ...aiProfile, id: "enabled-def", is_default: true, enabled: true };

    expect(resolveEffectiveAiProfile([disabledDefault, firstEnabled, secondEnabled], null)?.id).toBe("enabled-1");
    expect(resolveEffectiveAiProfile([disabledDefault, firstEnabled, enabledDefault], null)?.id).toBe("enabled-def");
    expect(resolveEffectiveAiProfile([disabledDefault, firstEnabled], "disabled-def")).toBeUndefined();
    expect(resolveEffectiveAiProfile([disabledDefault, firstEnabled], " enabled-1 ")).toBeUndefined();
    expect(resolveEffectiveAiProfile([disabledDefault, firstEnabled], "   ")).toBeUndefined();
    expect(resolveEffectiveAiProfile([disabledDefault, firstEnabled], "enabled-1")?.id).toBe("enabled-1");

    const disabledExplicitHtml = renderToStaticMarkup(
      <PathAiConfigSection
        config={{ ...enabledAiConfig, ai_profile_id: "disabled-def" }}
        profiles={[disabledDefault, firstEnabled]}
        onChange={() => {}}
      />,
    );
    expect(disabledExplicitHtml).toContain("Selected profile is disabled or unavailable.");
  });
});

import { describe, expect, it } from "vitest";
import * as fixtures from "@/demo/fixtures";
import {
  DEFAULT_TEST_PREFIX,
  SMS_MODES,
  buildDestinationCreateBody,
  buildDestinationToggleBody,
  buildDestinationUpdateBody,
  buildSmsConfigInput,
  buildSmsTestHttpBody,
  buildSmsTestRequest,
  destinationIdFor,
  draftFromDestination,
  emptySmsDraft,
  hasCredentialContextChanged,
  isDestinationGuarded,
  modeMeta,
  pathsReferencingDestination,
  smsEndpointSummary,
  smsModeFields,
  validateSmsDraft,
  type SmsFormDraft,
} from "./destinations";
import type { Destination } from "./types";

const destination = (over: Partial<Destination> = {}): Destination => ({
  id: "sms-primary",
  kind: "hardware_sms",
  name: "Primary SMS gateway",
  enabled: true,
  sms: {
    mode: "android_sms_gateway",
    gateway_url: "http://192.0.2.50:8080",
    test_redirect_phone: "+15550199",
    test_prefix: "[TEST] ",
    auth_username: "triage",
    has_auth_secret: true,
    auth_header: "Authorization",
    from_number: "",
    device_path: "/dev/ttyUSB2",
    baud_rate: 115200,
  },
  updated_at_ms: 1_700_000_000_000,
  ...over,
});

const validMock = (over: Partial<SmsFormDraft> = {}): SmsFormDraft => ({
  ...emptySmsDraft(),
  name: "Office modem",
  test_redirect_phone: "+15550199",
  ...over,
});

describe("SMS destination model", () => {
  it("offers all six gateway modes with distinct labels", () => {
    expect(SMS_MODES.map((m) => m.value)).toEqual(["mock", "hilink", "android_sms_gateway", "http_json", "twilio", "at_serial"]);
    expect(new Set(SMS_MODES.map((m) => m.labelKey)).size).toBe(6);
    expect(modeMeta("twilio").value).toBe("twilio");
    expect(emptySmsDraft()).toMatchObject({ mode: "mock", test_prefix: DEFAULT_TEST_PREFIX, auth_header: "Authorization", device_path: "/dev/ttyUSB2", baud_rate: 115200 });
  });

  it("shows only the fields each mode needs", () => {
    expect(smsModeFields("mock")).toMatchObject({ simulationNote: true, gatewayUrl: false });
    expect(smsModeFields("hilink")).toMatchObject({ gatewayUrl: true, authUsername: false, authSecret: false, devicePath: false });
    expect(smsModeFields("android_sms_gateway")).toMatchObject({ gatewayUrl: true, authUsername: true, authSecret: true, authHeader: false });
    expect(smsModeFields("http_json")).toMatchObject({ gatewayUrl: true, authUsername: true, authSecret: true, authHeader: true });
    expect(smsModeFields("twilio")).toMatchObject({ gatewayUrl: true, authUsername: true, authSecret: true, fromNumber: true });
    expect(smsModeFields("at_serial")).toMatchObject({ devicePath: true, baudRate: true, gatewayUrl: false });
  });

  it("strips server-only fields from views and never exposes a saved secret", () => {
    const draft = draftFromDestination(destination());
    expect(draft).toMatchObject({ id: "sms-primary", name: "Primary SMS gateway", has_auth_secret: true, auth_secret: "", clear_auth_secret: false });
    const keep = buildSmsConfigInput(draft);
    expect("has_auth_secret" in keep).toBe(false);
    expect(keep).not.toHaveProperty("auth_secret");
    expect(keep).not.toHaveProperty("clear_auth_secret");

    expect(buildSmsConfigInput({ ...draft, auth_secret: " new-secret " })).toMatchObject({ auth_secret: "new-secret" });
    const cleared = buildSmsConfigInput({ ...draft, auth_secret: "ignored", clear_auth_secret: true });
    expect(cleared).toMatchObject({ clear_auth_secret: true });
    expect(cleared).not.toHaveProperty("auth_secret");
  });

  it("builds create, update and toggle payloads with slugged ids on create", () => {
    const draft = { ...validMock(), name: "Office SMS Gateway!" };
    expect(destinationIdFor(draft, true)).toBe("office-sms-gateway");
    expect(destinationIdFor({ id: "fixed", name: "Renamed" }, false)).toBe("fixed");
    expect(buildDestinationCreateBody(draft)).toMatchObject({
      id: "office-sms-gateway",
      kind: "hardware_sms",
      name: "Office SMS Gateway!",
      enabled: true,
      sms: { mode: "mock", test_redirect_phone: "+15550199" },
    });
    expect(buildDestinationUpdateBody(draft)).toEqual({
      name: "Office SMS Gateway!",
      enabled: true,
      sms: expect.objectContaining({ mode: "mock" }),
    });
    expect(buildDestinationUpdateBody(draft)).not.toHaveProperty("id");
    const toggle = buildDestinationToggleBody(destination(), false);
    expect(toggle).toMatchObject({ name: "Primary SMS gateway", enabled: false, sms: { mode: "android_sms_gateway", auth_username: "triage" } });
    expect(toggle.sms).not.toHaveProperty("has_auth_secret");
    expect(toggle.sms).not.toHaveProperty("auth_secret");
  });

  it("validates common fields and mode-specific requirements", () => {
    const options = { isNew: true, existingIds: [] as string[] };
    expect(validateSmsDraft(validMock(), options)).toEqual({});
    expect(validateSmsDraft(validMock({ name: " " }), options)).toEqual({ name: "required" });
    expect(validateSmsDraft(validMock({ name: "!!!" }), options)).toEqual({ name: "invalid" });
    expect(validateSmsDraft(validMock({ name: "Office modem" }), { isNew: true, existingIds: ["office-modem"] })).toEqual({ name: "taken" });
    expect(validateSmsDraft(validMock({ test_redirect_phone: "5550100" }), options)).toEqual({ test_redirect_phone: "invalid" });
    expect(validateSmsDraft(validMock({ test_prefix: "  " }), options)).toEqual({ test_prefix: "required" });

    expect(validateSmsDraft(validMock({ mode: "hilink" }), options)).toEqual({ gateway_url: "required" });
    expect(validateSmsDraft(validMock({ mode: "hilink", gateway_url: "not-a-url" }), options)).toEqual({ gateway_url: "invalid" });
    expect(validateSmsDraft(validMock({ mode: "hilink", gateway_url: "http://192.0.2.1" }), options)).toEqual({});

    expect(
      validateSmsDraft(validMock({ mode: "android_sms_gateway", gateway_url: "http://192.0.2.50:8080" }), options),
    ).toEqual({});
    expect(
      validateSmsDraft(validMock({ mode: "android_sms_gateway", gateway_url: "http://192.0.2.50:8080", auth_username: "triage" }), options),
    ).toMatchObject({ auth_secret: "required" });
    expect(
      validateSmsDraft(
        validMock({ mode: "android_sms_gateway", gateway_url: "http://192.0.2.50:8080", auth_username: "triage", has_auth_secret: true }),
        { isNew: false, existingIds: ["office-modem"] },
      ),
    ).toEqual({});
    expect(
      validateSmsDraft(
        validMock({ mode: "android_sms_gateway", gateway_url: "http://192.0.2.50:8080", auth_username: "triage", has_auth_secret: true, clear_auth_secret: true }),
        { isNew: false, existingIds: ["office-modem"] },
      ),
    ).toEqual({});

    expect(
      validateSmsDraft(validMock({ mode: "http_json", gateway_url: "https://sms.example.com", auth_header: "" }), options),
    ).toMatchObject({ auth_header: "required" });
    expect(
      validateSmsDraft(validMock({ mode: "http_json", gateway_url: "https://sms.example.com", auth_header: "X-API-Key" }), options),
    ).toEqual({});
    expect(
      validateSmsDraft(
        validMock({ mode: "http_json", gateway_url: "https://sms.example.com", auth_username: "basic-user" }),
        options,
      ),
    ).toMatchObject({ auth_secret: "required" });
    expect(
      validateSmsDraft(
        validMock({ mode: "http_json", gateway_url: "https://sms.example.com", auth_username: "basic-user", has_auth_secret: true }),
        { isNew: false, existingIds: ["office-modem"] },
      ),
    ).toEqual({});

    expect(
      validateSmsDraft(validMock({ mode: "twilio", gateway_url: "https://api.twilio.com" }), options),
    ).toMatchObject({ auth_username: "required", auth_secret: "required", from_number: "required" });
    expect(
      validateSmsDraft(
        validMock({
          mode: "twilio",
          auth_username: "AC00000000000000000000000000000000",
          auth_secret: "token",
          from_number: "+15550100",
        }),
        options,
      ),
    ).toEqual({});
    expect(
      validateSmsDraft(
        validMock({ mode: "twilio", auth_username: "AC1", auth_secret: "token", from_number: "12345" }),
        options,
      ),
    ).toMatchObject({ from_number: "invalid" });

    expect(validateSmsDraft(validMock({ mode: "at_serial", device_path: "", baud_rate: 0 }), options)).toEqual({
      device_path: "required",
      baud_rate: "invalid",
    });
    expect(validateSmsDraft(validMock({ mode: "at_serial", device_path: "/dev/ttyUSB2", baud_rate: 115200 }), options)).toEqual({});
  });

  it("requires re-entering or clearing a saved secret when credential context changes", () => {
    const existing = destination();
    const original = draftFromDestination(existing);
    const options = { isNew: false, existingIds: [existing.id], existing };
    expect(hasCredentialContextChanged(original, existing.sms)).toBe(false);
    expect(validateSmsDraft(original, options)).toEqual({});
    for (const change of [
      { mode: "hilink" as const },
      { gateway_url: "http://192.0.2.51:8080" },
      { auth_header: "X-API-Key" },
      { auth_username: "other-user" },
    ]) {
      const changed = { ...original, ...change };
      expect(hasCredentialContextChanged(changed, existing.sms)).toBe(true);
      expect(validateSmsDraft(changed, options)).toMatchObject({ auth_secret: "context_changed" });
      expect(validateSmsDraft({ ...changed, auth_secret: "new-secret" }, options)).toEqual({});
      expect(validateSmsDraft({ ...changed, clear_auth_secret: true }, options)).toEqual({});
    }
    const noSecret = destination({ sms: { ...destination().sms, auth_username: "", has_auth_secret: false } });
    expect(
      validateSmsDraft(
        { ...draftFromDestination(noSecret), gateway_url: "http://192.0.2.51:8080" },
        { isNew: false, existingIds: [noSecret.id], existing: noSecret },
      ),
    ).toEqual({});
  });

  it("treats effective_test_redirect_configured as authoritative over the local field", () => {
    const base = destination().sms;
    expect(isDestinationGuarded({ sms: { ...base, test_redirect_phone: "" }, effective_test_redirect_configured: true })).toBe(true);
    expect(isDestinationGuarded({ sms: { ...base, test_redirect_phone: "" }, effective_test_redirect_configured: false })).toBe(false);
    expect(isDestinationGuarded({ sms: { ...base, test_redirect_phone: "+15550199" }, effective_test_redirect_configured: false })).toBe(false);
    expect(isDestinationGuarded({ sms: { ...base, test_redirect_phone: " " } })).toBe(false);
    expect(isDestinationGuarded({ sms: { ...base, test_redirect_phone: "+15550199" } })).toBe(true);
  });

  it("finds escalation paths referencing a destination", () => {
    expect(pathsReferencingDestination("sms-primary", fixtures.paths).map((path) => path.id)).toEqual(["site-security"]);
    expect(pathsReferencingDestination("missing", fixtures.paths)).toEqual([]);
  });

  it("summarizes endpoints and builds test SMS requests with the destination id", () => {
    expect(smsEndpointSummary(destination().sms)).toBe("http://192.0.2.50:8080");
    expect(smsEndpointSummary({ ...destination().sms, mode: "twilio", from_number: "+15550100" })).toBe("+15550100");
    expect(smsEndpointSummary({ ...destination().sms, mode: "at_serial", device_path: "/dev/ttyUSB2" })).toBe("/dev/ttyUSB2");
    expect(smsEndpointSummary({ ...destination().sms, mode: "mock" })).toBe("");
    expect(buildSmsTestRequest("sms-primary", " +1 (555) 0100 ", "  Hello  ")).toEqual({
      destination_id: "sms-primary",
      destination_phone: "+15550100",
      message: "Hello",
    });
    // HTTP route injects destination_id from the path; the body must not duplicate the key.
    expect(buildSmsTestHttpBody(" +1 (555) 0100 ", "  Hello  ")).toEqual({
      destination_phone: "+15550100",
      message: "Hello",
    });
    expect(buildSmsTestHttpBody("+15550100", "Hi")).not.toHaveProperty("destination_id");
  });
});

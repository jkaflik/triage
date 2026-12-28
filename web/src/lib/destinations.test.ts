import { describe, expect, it } from "vitest";
import * as fixtures from "@/demo/fixtures";
import {
  DEFAULT_MODEM_PORT,
  DEFAULT_POLL_INTERVAL_SEC,
  DEFAULT_TEST_PREFIX,
  MIKROTIK_DEFAULT_USERNAME,
  MIKROTIK_SMS_POLICIES,
  SMS_MODES,
  buildDestinationCreateBody,
  buildDestinationToggleBody,
  buildDestinationUpdateBody,
  buildMikrotikPermissionCommands,
  buildMikrotikProbeInput,
  buildMikrotikProvisionInput,
  buildSmsConfigInput,
  buildSmsTestHttpBody,
  buildSmsTestRequest,
  canReuseMikrotikSavedSecret,
  destinationIdFor,
  draftFromDestination,
  emptyMikrotikProvisionForm,
  emptySmsDraft,
  hasCredentialContextChanged,
  isDestinationGuarded,
  isValidMikrotikAccountName,
  isValidMikrotikAllowedAddress,
  isValidMikrotikGroupName,
  isValidMikrotikPassword,
  mikrotikDetectedPorts,
  mikrotikProbeWarnings,
  mikrotikProvisionErrorKey,
  mikrotikWarningKey,
  modeMeta,
  normalizeMikrotikGatewayBase,
  pathsReferencingDestination,
  smsEndpointSummary,
  smsInputFromView,
  smsModeFields,
  validateMikrotikProvision,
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
    modem_port: "",
    request_delivery_report: false,
    poll_inbox: false,
    poll_interval_sec: DEFAULT_POLL_INTERVAL_SEC,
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
  it("offers all seven gateway modes with distinct labels", () => {
    expect(SMS_MODES.map((m) => m.value)).toEqual([
      "mock",
      "hilink",
      "android_sms_gateway",
      "http_json",
      "twilio",
      "at_serial",
      "mikrotik_routeros",
    ]);
    expect(new Set(SMS_MODES.map((m) => m.labelKey)).size).toBe(7);
    expect(modeMeta("twilio").value).toBe("twilio");
    expect(modeMeta("mikrotik_routeros")).toMatchObject({
      value: "mikrotik_routeros",
      labelKey: "destinations.modeMikrotik",
      descriptionKey: "destinations.modeMikrotikDesc",
    });
    expect(emptySmsDraft()).toMatchObject({
      mode: "mock",
      test_prefix: DEFAULT_TEST_PREFIX,
      auth_header: "Authorization",
      device_path: "/dev/ttyUSB2",
      baud_rate: 115200,
      modem_port: DEFAULT_MODEM_PORT,
      request_delivery_report: false,
      poll_inbox: false,
      poll_interval_sec: DEFAULT_POLL_INTERVAL_SEC,
    });
  });

  it("shows only the fields each mode needs", () => {
    expect(smsModeFields("mock")).toMatchObject({ simulationNote: true, gatewayUrl: false });
    expect(smsModeFields("hilink")).toMatchObject({ gatewayUrl: true, authUsername: false, authSecret: false, devicePath: false });
    expect(smsModeFields("android_sms_gateway")).toMatchObject({ gatewayUrl: true, authUsername: true, authSecret: true, authHeader: false });
    expect(smsModeFields("http_json")).toMatchObject({ gatewayUrl: true, authUsername: true, authSecret: true, authHeader: true });
    expect(smsModeFields("twilio")).toMatchObject({ gatewayUrl: true, authUsername: true, authSecret: true, fromNumber: true });
    expect(smsModeFields("at_serial")).toMatchObject({ devicePath: true, baudRate: true, gatewayUrl: false });
    expect(smsModeFields("mikrotik_routeros")).toEqual({
      gatewayUrl: true,
      authUsername: true,
      authSecret: true,
      authHeader: false,
      fromNumber: false,
      devicePath: false,
      baudRate: false,
      modemPort: true,
      deliveryReport: true,
      inboxPolling: true,
      simulationNote: false,
    });
  });

  it("maps RouterOS fields between views and drafts with safe defaults", () => {
    const withoutNewFields = destination({
      sms: {
        ...destination().sms,
        mode: "mikrotik_routeros",
        gateway_url: "http://192.0.2.1",
        modem_port: undefined,
        request_delivery_report: undefined,
        poll_inbox: undefined,
        poll_interval_sec: undefined,
      },
    });
    expect(draftFromDestination(withoutNewFields)).toMatchObject({
      modem_port: DEFAULT_MODEM_PORT,
      request_delivery_report: false,
      poll_inbox: false,
      poll_interval_sec: DEFAULT_POLL_INTERVAL_SEC,
    });
    expect(smsInputFromView(withoutNewFields.sms)).toMatchObject({
      modem_port: "",
      request_delivery_report: false,
      poll_inbox: false,
      poll_interval_sec: DEFAULT_POLL_INTERVAL_SEC,
    });

    const configured = destination({
      sms: {
        ...destination().sms,
        mode: "mikrotik_routeros",
        gateway_url: "http://192.0.2.1",
        modem_port: "lte2",
        request_delivery_report: true,
        poll_inbox: true,
        poll_interval_sec: 30,
      },
    });
    expect(draftFromDestination(configured)).toMatchObject({
      mode: "mikrotik_routeros",
      gateway_url: "http://192.0.2.1",
      modem_port: "lte2",
      request_delivery_report: true,
      poll_inbox: true,
      poll_interval_sec: 30,
    });
    expect(smsInputFromView(configured.sms)).toMatchObject({
      gateway_url: "http://192.0.2.1",
      modem_port: "lte2",
      request_delivery_report: true,
      poll_inbox: true,
      poll_interval_sec: 30,
    });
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

  it("never sends clear_auth_secret for RouterOS and still sends a replacement secret", () => {
    const router = destination({
      sms: {
        ...destination().sms,
        mode: "mikrotik_routeros",
        gateway_url: "http://192.0.2.1",
        auth_username: "triage",
        has_auth_secret: true,
      },
    });
    const draft = draftFromDestination(router);
    const cleared = buildSmsConfigInput({ ...draft, clear_auth_secret: true });
    expect(cleared).not.toHaveProperty("clear_auth_secret");
    expect(cleared).not.toHaveProperty("auth_secret");
    const rotated = buildSmsConfigInput({ ...draft, clear_auth_secret: true, auth_secret: " new-secret " });
    expect(rotated).not.toHaveProperty("clear_auth_secret");
    expect(rotated).toMatchObject({ auth_secret: "new-secret" });
  });

  it("sends RouterOS options only for the RouterOS mode and defaults an empty modem port", () => {
    const mikrotik = buildSmsConfigInput(
      validMock({
        mode: "mikrotik_routeros",
        gateway_url: "http://192.0.2.1",
        auth_username: "triage",
        auth_secret: "secret",
        modem_port: " lte2 ",
        request_delivery_report: true,
        poll_inbox: true,
        poll_interval_sec: 30,
      }),
    );
    expect(mikrotik).toMatchObject({
      mode: "mikrotik_routeros",
      gateway_url: "http://192.0.2.1",
      modem_port: "lte2",
      request_delivery_report: true,
      poll_inbox: true,
      poll_interval_sec: 30,
    });
    expect(
      buildSmsConfigInput({
        ...validMock({ mode: "mikrotik_routeros" }),
        modem_port: "   ",
        request_delivery_report: true,
        poll_inbox: true,
        poll_interval_sec: 60,
      }),
    ).toMatchObject({ modem_port: "lte1", request_delivery_report: true, poll_inbox: true, poll_interval_sec: 60 });

    expect(
      buildSmsConfigInput(
        validMock({ modem_port: "lte2", request_delivery_report: true, poll_inbox: true, poll_interval_sec: 42 }),
      ),
    ).toMatchObject({
      modem_port: "",
      request_delivery_report: false,
      poll_inbox: false,
      poll_interval_sec: DEFAULT_POLL_INTERVAL_SEC,
    });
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

    const lte = destination({
      id: "sms-lte",
      sms: {
        ...destination().sms,
        mode: "mikrotik_routeros",
        gateway_url: "http://192.0.2.1",
        modem_port: "lte2",
        request_delivery_report: true,
        poll_inbox: true,
        poll_interval_sec: 45,
      },
    });
    expect(buildDestinationToggleBody(lte, false).sms).toMatchObject({
      mode: "mikrotik_routeros",
      modem_port: "lte2",
      request_delivery_report: true,
      poll_inbox: true,
      poll_interval_sec: 45,
    });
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

    expect(validateSmsDraft(validMock({ mode: "mikrotik_routeros" }), options)).toEqual({
      gateway_url: "required",
      auth_username: "required",
      auth_secret: "required",
    });
    expect(
      validateSmsDraft(validMock({ mode: "mikrotik_routeros", gateway_url: "not-a-url" }), options),
    ).toMatchObject({ gateway_url: "invalid" });
    expect(
      validateSmsDraft(
        validMock({
          mode: "mikrotik_routeros",
          gateway_url: "http://192.0.2.1?foo=bar",
          auth_username: "triage",
          auth_secret: "router-password",
        }),
        options,
      ),
    ).toEqual({ gateway_url: "invalid" });
    expect(
      validateSmsDraft(
        validMock({
          mode: "mikrotik_routeros",
          gateway_url: "http://192.0.2.1#frag",
          auth_username: "triage",
          auth_secret: "router-password",
        }),
        options,
      ),
    ).toEqual({ gateway_url: "invalid" });
    const validRouterOs = validMock({
      mode: "mikrotik_routeros",
      gateway_url: "http://192.0.2.1",
      auth_username: "triage",
      auth_secret: "router-password",
    });
    expect(validateSmsDraft(validRouterOs, options)).toEqual({});
    expect(validateSmsDraft(validRouterOs, { isNew: false, existingIds: ["office-modem"] })).toEqual({});
    expect(validateSmsDraft({ ...validRouterOs, modem_port: "" }, options)).toEqual({});
    expect(validateSmsDraft({ ...validRouterOs, modem_port: "lte-1.apn_a" }, options)).toEqual({});
    expect(validateSmsDraft({ ...validRouterOs, modem_port: "lte 1" }, options)).toEqual({ modem_port: "invalid" });
    expect(validateSmsDraft({ ...validRouterOs, modem_port: "lte/1" }, options)).toEqual({ modem_port: "invalid" });
    expect(validateSmsDraft({ ...validRouterOs, modem_port: "a".repeat(65) }, options)).toEqual({ modem_port: "invalid" });
    expect(validateSmsDraft({ ...validRouterOs, poll_inbox: false, poll_interval_sec: 1 }, options)).toEqual({});
    expect(validateSmsDraft({ ...validRouterOs, poll_inbox: true, poll_interval_sec: 5 }, options)).toEqual({});
    expect(validateSmsDraft({ ...validRouterOs, poll_inbox: true, poll_interval_sec: 300 }, options)).toEqual({});
    expect(validateSmsDraft({ ...validRouterOs, poll_inbox: true, poll_interval_sec: 4 }, options)).toEqual({
      poll_interval_sec: "invalid",
    });
    expect(validateSmsDraft({ ...validRouterOs, poll_inbox: true, poll_interval_sec: 301 }, options)).toEqual({
      poll_interval_sec: "invalid",
    });
    expect(validateSmsDraft({ ...validRouterOs, poll_inbox: true, poll_interval_sec: 15.5 }, options)).toEqual({
      poll_interval_sec: "invalid",
    });
    // RouterOS polling settings do not leak validation errors into other modes.
    expect(validateSmsDraft(validMock({ mode: "mock", poll_inbox: true, modem_port: "bad port", poll_interval_sec: 1 }), options)).toEqual({});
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

    const router = destination({
      id: "sms-router",
      sms: {
        ...destination().sms,
        mode: "mikrotik_routeros",
        gateway_url: "http://192.0.2.1",
        auth_username: "triage",
        has_auth_secret: true,
        modem_port: "lte1",
        request_delivery_report: true,
        poll_inbox: true,
        poll_interval_sec: 30,
      },
    });
    const routerDraft = draftFromDestination(router);
    const routerOptions = { isNew: false, existingIds: [router.id], existing: router };
    expect(hasCredentialContextChanged(routerDraft, router.sms)).toBe(false);
    expect(validateSmsDraft(routerDraft, routerOptions)).toEqual({});
    expect(validateSmsDraft({ ...routerDraft, clear_auth_secret: true }, routerOptions)).toEqual({
      auth_secret: "required",
    });
    expect(
      validateSmsDraft({ ...routerDraft, clear_auth_secret: true, auth_secret: "new-secret" }, routerOptions),
    ).toEqual({});
    for (const change of [{ gateway_url: "http://192.0.2.2" }, { auth_username: "admin" }]) {
      const changed = { ...routerDraft, ...change };
      expect(validateSmsDraft(changed, routerOptions)).toMatchObject({ auth_secret: "context_changed" });
      expect(validateSmsDraft({ ...changed, auth_secret: "new-secret" }, routerOptions)).toEqual({});
      expect(validateSmsDraft({ ...changed, clear_auth_secret: true }, routerOptions)).toEqual({
        auth_secret: "required",
      });
    }
    const changedToMock = { ...routerDraft, mode: "mock" as const };
    expect(validateSmsDraft(changedToMock, routerOptions)).toMatchObject({ auth_secret: "context_changed" });
    expect(validateSmsDraft({ ...changedToMock, clear_auth_secret: true }, routerOptions)).toEqual({});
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
    expect(
      smsEndpointSummary({
        ...destination().sms,
        mode: "mikrotik_routeros",
        gateway_url: "http://192.0.2.1",
        modem_port: "lte1",
      }),
    ).toBe("http://192.0.2.1 (lte1)");
    expect(
      smsEndpointSummary({
        ...destination().sms,
        mode: "mikrotik_routeros",
        gateway_url: "http://192.0.2.1",
        modem_port: "",
      }),
    ).toBe("http://192.0.2.1");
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

describe("MikroTik RouterOS discovery and provisioning model", () => {
  const routerDestination = destination({
    id: "sms-router",
    sms: {
      ...destination().sms,
      mode: "mikrotik_routeros",
      gateway_url: "http://192.0.2.1",
      auth_username: "triage-sms",
      has_auth_secret: true,
      modem_port: "lte1",
    },
  });
  const routerDraft = (over: Partial<SmsFormDraft> = {}): SmsFormDraft => ({
    ...draftFromDestination(routerDestination),
    ...over,
  });

  it("validates RouterOS account names, passwords and address restrictions", () => {
    expect(isValidMikrotikAccountName("triage-sms")).toBe(true);
    expect(isValidMikrotikAccountName("a")).toBe(true);
    expect(isValidMikrotikAccountName("-bad")).toBe(false);
    expect(isValidMikrotikAccountName("bad-")).toBe(false);
    expect(isValidMikrotikAccountName("bad name")).toBe(false);
    expect(isValidMikrotikAccountName("bad/name")).toBe(false);
    expect(isValidMikrotikAccountName("a".repeat(65))).toBe(false);

    expect(isValidMikrotikGroupName("triage-sms")).toBe(true);
    expect(isValidMikrotikGroupName("read")).toBe(false);
    expect(isValidMikrotikGroupName("WRITE")).toBe(false);
    expect(isValidMikrotikGroupName("full")).toBe(false);

    expect(isValidMikrotikPassword("strong-pass-123")).toBe(true);
    expect(isValidMikrotikPassword("short")).toBe(false);
    expect(isValidMikrotikPassword("bad\npass-123")).toBe(false);
    expect(isValidMikrotikPassword("a".repeat(129))).toBe(false);

    expect(isValidMikrotikAllowedAddress("")).toBe(true);
    expect(isValidMikrotikAllowedAddress("192.0.2.10/32")).toBe(true);
    expect(isValidMikrotikAllowedAddress("2001:db8::/64")).toBe(true);
    expect(isValidMikrotikAllowedAddress("::ffff:192.0.2.1/128")).toBe(true);
    expect(isValidMikrotikAllowedAddress("192.0.2.10/32,192.0.2.11/32")).toBe(true);
    expect(isValidMikrotikAllowedAddress("192.0.2.10/32,2001:db8::/64")).toBe(true);
    expect(isValidMikrotikAllowedAddress("192.0.2.10/32; rm")).toBe(false);
    expect(isValidMikrotikAllowedAddress("not an ip")).toBe(false);
    expect(isValidMikrotikAllowedAddress("999.999.999.999/99")).toBe(false);
    expect(isValidMikrotikAllowedAddress("192.0.2.10/33")).toBe(false);
    expect(isValidMikrotikAllowedAddress("2001:db8::/129")).toBe(false);
    expect(isValidMikrotikAllowedAddress(",,,")).toBe(false);
    expect(isValidMikrotikAllowedAddress("deadbeef")).toBe(false);
    expect(isValidMikrotikAllowedAddress("192.0.2.10/32,")).toBe(false);
    expect(isValidMikrotikAllowedAddress("192.0.2.10/32, 192.0.2.11/32")).toBe(false);
    expect(isValidMikrotikAllowedAddress("192.0.2.010/32")).toBe(false);
    expect(isValidMikrotikAllowedAddress("1:2:3:4:5:6:7:8:9")).toBe(false);
    expect(isValidMikrotikAllowedAddress("1:::2")).toBe(false);
    expect(isValidMikrotikAllowedAddress("::1::2")).toBe(false);
  });

  it("builds least-privilege RouterOS terminal commands with safe placeholders", () => {
    expect(MIKROTIK_SMS_POLICIES).toBe("read,write,test,api,rest-api");
    expect(MIKROTIK_DEFAULT_USERNAME).toBe("triage-sms");
    const commands = buildMikrotikPermissionCommands("triage-sms", "lte2");
    expect(commands.split("\n")).toEqual([
      "/user/group/add name=triage-sms policy=read,write,test,api,rest-api",
      '/user/add name=triage-sms group=triage-sms password="<strong-password>" address=192.0.2.10/32',
      '/tool/sms/set port=lte2 receive-enabled=yes polling=yes allowed-number="" auto-erase=no',
    ]);
    // Invalid draft values must never be injected into the snippet.
    const fallback = buildMikrotikPermissionCommands("bad name\nrm", "bad port");
    expect(fallback).toContain("name=triage-sms");
    expect(fallback).toContain("port=lte1");
    expect(fallback).not.toContain("bad name");
    // Reserved built-in group names are never used as the group in the copied commands.
    const defaults = buildMikrotikPermissionCommands("triage-sms", "lte1");
    for (const reserved of ["read", "write", "full"]) {
      expect(buildMikrotikPermissionCommands(reserved, "lte1")).toBe(defaults);
    }
  });

  it("reuses a saved RouterOS secret only for the same URL and username", () => {
    const draft = routerDraft({ auth_secret: "" });
    expect(canReuseMikrotikSavedSecret(draft, routerDestination)).toBe(true);
    expect(buildMikrotikProbeInput(draft, routerDestination)).toEqual({
      gateway_url: "http://192.0.2.1",
      auth_username: "triage-sms",
      auth_secret: "",
      modem_port: "lte1",
      use_saved_secret: true,
      destination_id: "sms-router",
    });

    expect(buildMikrotikProbeInput({ ...draft, auth_secret: "entered" }, routerDestination)).toEqual({
      gateway_url: "http://192.0.2.1",
      auth_username: "triage-sms",
      auth_secret: "entered",
      modem_port: "lte1",
    });

    for (const changed of [
      { gateway_url: "http://192.0.2.2" },
      { auth_username: "other-user" },
      { has_auth_secret: false },
    ]) {
      const next = { ...draft, ...changed };
      expect(canReuseMikrotikSavedSecret(next, routerDestination)).toBe(false);
      expect(buildMikrotikProbeInput(next, routerDestination)).toBeNull();
    }
    expect(buildMikrotikProbeInput({ ...draft, auth_secret: "" }, null)).toBeNull();
    expect(buildMikrotikProbeInput({ ...draft, auth_secret: "" }, destination())).toBeNull();
    expect(canReuseMikrotikSavedSecret(draft, destination())).toBe(false);

    expect(
      buildMikrotikProbeInput({
        ...routerDraft(),
        gateway_url: "http://192.0.2.1?foo=bar",
      }),
    ).toBeNull();
    expect(buildMikrotikProbeInput({ ...routerDraft(), gateway_url: "" })).toBeNull();
    expect(buildMikrotikProbeInput({ ...routerDraft(), auth_username: "" })).toBeNull();
    expect(
      buildMikrotikProbeInput({ ...routerDraft({ auth_secret: "secret" }), modem_port: "" }),
    ).toMatchObject({ modem_port: DEFAULT_MODEM_PORT });
  });

  it("prefills and validates the provisioning form", () => {
    const form = emptyMikrotikProvisionForm(routerDraft());
    expect(form).toMatchObject({
      admin_username: "admin",
      admin_password: "",
      username: "triage-sms",
      password: "",
      group_name: "triage-sms",
      allowed_address: "",
      configure_sms: true,
      enable_receive: true,
      enable_polling: true,
      auto_erase: false,
      overwrite: false,
    });
    expect(emptyMikrotikProvisionForm({ auth_username: "admin" }).username).toBe("triage-sms");
    expect(emptyMikrotikProvisionForm({ auth_username: "ops-sms" })).toMatchObject({
      username: "ops-sms",
      group_name: "ops-sms",
    });

    const input = buildMikrotikProvisionInput({ gateway_url: " http://192.0.2.1 ", modem_port: "" }, {
      ...form,
      admin_username: " ",
      admin_password: "admin-pass",
      username: " triage-sms ",
      password: "  new-secret-1  ",
      group_name: " triage-sms ",
      allowed_address: " 192.0.2.10/32 ",
      overwrite: true,
    });
    expect(input).toEqual({
      gateway_url: "http://192.0.2.1",
      admin_username: "admin",
      admin_password: "admin-pass",
      username: "triage-sms",
      password: "new-secret-1",
      group_name: "triage-sms",
      allowed_address: "192.0.2.10/32",
      modem_port: "lte1",
      configure_sms: true,
      enable_receive: true,
      enable_polling: true,
      auto_erase: false,
      overwrite: true,
    });

    const validDraft = { gateway_url: "http://192.0.2.1", modem_port: "lte1" };
    const validForm = { ...form, admin_password: "admin-pass" };
    expect(validateMikrotikProvision(validDraft, validForm)).toEqual({});
    expect(
      validateMikrotikProvision({ gateway_url: "", modem_port: "bad port" }, { ...form, admin_username: "" }),
    ).toMatchObject({
      gateway_url: "required",
      admin_username: "required",
      admin_password: "required",
      modem_port: "invalid",
    });
    expect(
      validateMikrotikProvision({ gateway_url: "http://192.0.2.1?x=1", modem_port: "lte1" }, validForm),
    ).toEqual({ gateway_url: "invalid" });
    expect(validateMikrotikProvision(validDraft, { ...validForm, admin_username: "a".repeat(129) })).toEqual({
      admin_username: "invalid",
    });
    expect(validateMikrotikProvision(validDraft, { ...validForm, admin_password: "bad\npass" })).toEqual({
      admin_password: "invalid",
    });
    expect(validateMikrotikProvision(validDraft, { ...validForm, username: "admin" })).toEqual({
      username: "same_as_admin",
    });
    expect(validateMikrotikProvision(validDraft, { ...validForm, username: "bad name" })).toEqual({
      username: "invalid",
    });
    expect(validateMikrotikProvision(validDraft, { ...validForm, password: "short" })).toEqual({
      password: "invalid",
    });
    expect(validateMikrotikProvision(validDraft, { ...validForm, group_name: "full" })).toEqual({
      group_name: "reserved",
    });
    expect(validateMikrotikProvision(validDraft, { ...validForm, group_name: "bad/group" })).toEqual({
      group_name: "invalid",
    });
    expect(validateMikrotikProvision(validDraft, { ...validForm, allowed_address: "bad;ip" })).toEqual({
      allowed_address: "invalid",
    });
    expect(
      validateMikrotikProvision(
        { gateway_url: "http://192.0.2.1", modem_port: "bad port" },
        { ...validForm, configure_sms: false },
      ),
    ).toEqual({});
  });

  it("orders detected ports and maps warning and error codes", () => {
    expect(
      mikrotikDetectedPorts({
        ok: true,
        lte_ports: ["lte2", "lte1"],
        port_names: ["ether1", "lte2", "usb1", "wlan1"],
        suggested_port: "lte1",
        sms_port: "lte2",
      }),
    ).toEqual(["lte2", "lte1", "usb1"]);
    expect(
      mikrotikDetectedPorts({ ok: true, lte_ports: [], port_names: [], suggested_port: "", sms_port: "usb0" }),
    ).toEqual(["usb0"]);
    expect(
      mikrotikDetectedPorts({ ok: false, lte_ports: ["lte1"], port_names: [], suggested_port: "lte1", sms_port: "" }),
    ).toEqual([]);
    expect(mikrotikDetectedPorts(null)).toEqual([]);

    expect(mikrotikWarningKey("no_lte_interface")).toBe("destinations.mikrotikWarningNoLte");
    expect(mikrotikWarningKey("polling_unsupported_routeros")).toBe(
      "destinations.mikrotikWarningPollingUnsupported",
    );
    expect(mikrotikWarningKey("something_else")).toBeNull();
    expect(mikrotikProvisionErrorKey("user_exists")).toBe("destinations.mikrotikProvisionErrUserExists");
    expect(mikrotikProvisionErrorKey("group_policy_mismatch")).toBe(
      "destinations.mikrotikProvisionErrGroupPolicyMismatch",
    );
    expect(mikrotikProvisionErrorKey("verification_failed")).toBe(
      "destinations.mikrotikProvisionErrVerification",
    );
    expect(mikrotikProvisionErrorKey("unknown")).toBeNull();
  });

  it("recomputes port-dependent probe warnings and normalizes gateway bases", () => {
    const base = {
      ok: true,
      warnings: ["no_lte_interface", "port_not_found", "sms_port_mismatch"],
      lte_ports: ["lte1"],
      port_names: ["ether1", "lte1"],
      sms_port: "lte1",
    };
    expect(mikrotikProbeWarnings(base, "lte1")).toEqual(["no_lte_interface"]);
    expect(mikrotikProbeWarnings(base, "lte2")).toEqual([
      "no_lte_interface",
      "port_not_found",
      "sms_port_mismatch",
    ]);
    expect(mikrotikProbeWarnings({ ...base, lte_ports: [], port_names: [] }, "lte9")).toEqual([
      "no_lte_interface",
      "sms_port_mismatch",
    ]);
    expect(mikrotikProbeWarnings({ ...base, sms_port: "" }, "lte1")).toEqual(["no_lte_interface"]);
    expect(mikrotikProbeWarnings({ ...base, ok: false }, "lte2")).toEqual(["no_lte_interface"]);

    expect(normalizeMikrotikGatewayBase("https://router.example.com/rest/tool/sms/send")).toBe(
      "https://router.example.com",
    );
    expect(normalizeMikrotikGatewayBase("http://192.0.2.1/gw/rest/")).toBe("http://192.0.2.1/gw");
    expect(normalizeMikrotikGatewayBase("http://192.0.2.1///")).toBe("http://192.0.2.1");
  });
});

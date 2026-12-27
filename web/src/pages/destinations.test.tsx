import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { emptySmsDraft, type SmsFormDraft } from "@/lib/destinations";
import type { SmsGatewayMode } from "@/lib/types";
import { SmsModeFields } from "./destinations";

const draft = (mode: SmsGatewayMode, over: Partial<SmsFormDraft> = {}): SmsFormDraft => ({
  ...emptySmsDraft(),
  mode,
  gateway_url: "http://192.0.2.1",
  ...over,
});

const render = (mode: SmsGatewayMode, over: Partial<SmsFormDraft> = {}) =>
  renderToStaticMarkup(<SmsModeFields draft={draft(mode, over)} onChange={() => {}} />);

describe("destination mode fields", () => {
  it("renders Huawei HiLink gateway URL only", () => {
    const html = render("hilink");
    expect(html).toContain("Gateway URL");
    expect(html).toContain("http://192.0.2.1");
    expect(html).not.toContain("Username");
    expect(html).not.toContain("Device path");
  });

  it("renders Android SMS Gateway credentials and saved-secret controls", () => {
    const html = render("android_sms_gateway", { auth_username: "triage", has_auth_secret: true });
    expect(html).toContain("Gateway URL");
    expect(html).toContain("Username");
    expect(html).toContain("Password / secret");
    expect(html).toContain('type="password"');
    expect(html).toContain("Saved — leave blank to keep.");
    expect(html).toContain("Clear saved secret");
  });

  it("renders HTTP JSON auth header, username and secret fields", () => {
    const html = render("http_json", { auth_username: "basic-user" });
    expect(html).toContain("Gateway URL");
    expect(html).toContain("Auth header");
    expect(html).toContain("Username");
    expect(html).toContain("Password / secret");
  });

  it("renders Twilio Account SID, auth token, from number and API base override", () => {
    const html = render("twilio", { gateway_url: "", auth_username: "AC123", from_number: "+15550100" });
    expect(html).toContain("API base URL (optional)");
    expect(html).toContain("Account SID");
    expect(html).toContain("Auth token");
    expect(html).toContain("From number");
    expect(html).toContain("+15550100");
  });

  it("renders USB AT modem device path and baud rate", () => {
    const html = render("at_serial", { device_path: "/dev/ttyUSB2", baud_rate: 115200 });
    expect(html).toContain("Device path");
    expect(html).toContain("/dev/ttyUSB2");
    expect(html).toContain("Baud rate");
    expect(html).toContain("115200");
    expect(html).not.toContain("Gateway URL");
  });

  it("renders the simulation note for mock mode", () => {
    const html = render("mock");
    expect(html).toContain("Simulation mode");
    expect(html).not.toContain("<input");
  });

  it("offers Clear saved secret when a saved credential is hidden by the selected mode", () => {
    const html = render("mock", { has_auth_secret: true });
    expect(html).toContain("Clear saved secret");
    expect(html).toContain("saved secret that the selected mode does not use");
  });
});

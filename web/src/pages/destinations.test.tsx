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

  it("renders MikroTik RouterOS endpoint, credentials, modem port and options", () => {
    const html = render("mikrotik_routeros", { auth_username: "triage", has_auth_secret: true, modem_port: "lte2" });
    expect(html).toContain("Gateway URL");
    expect(html).toContain("http://192.0.2.1");
    expect(html).toContain("/rest/tool/sms/send");
    expect(html).toContain("Username");
    expect(html).toContain("Password / secret");
    expect(html).toContain("Saved — leave blank to keep.");
    expect(html).toContain("Modem port");
    expect(html).toContain("lte2");
    expect(html).toContain("Request delivery reports");
    expect(html).toContain("Poll router inbox");
    expect(html).toContain("GSM-7");
    expect(html).not.toContain("Poll interval (seconds)");
    expect(html).not.toContain("Clear saved secret");
  });

  it("explains RouterOS permissions, discovery and optional provisioning", () => {
    const html = render("mikrotik_routeros", { auth_username: "triage-sms", modem_port: "lte2" });
    expect(html).toContain("Required RouterOS permissions");
    for (const policy of ["read", "write", "test", "api", "rest-api"]) {
      expect(html).toContain(`>${policy}<`);
    }
    expect(html).toContain(
      "/user/group/add name=triage-sms policy=read,write,test,api,rest-api",
    );
    expect(html).toContain(
      '/user/add name=triage-sms group=triage-sms password=&quot;&lt;strong-password&gt;&quot; address=192.0.2.10/32',
    );
    expect(html).toContain(
      '/tool/sms/set port=lte2 receive-enabled=yes polling=yes allowed-number=&quot;&quot; auto-erase=no',
    );
    expect(html).toContain("incidents:write");
    expect(html).toContain("Test connection &amp; discover");
    expect(html).toContain("Provision router automatically");
    expect(html).toContain("RouterOS admin password (not stored)");
    expect(html).toContain("Also configure /tool/sms");
    expect(html).toContain("New RouterOS username");
  });

  it("does not offer to clear a saved secret for RouterOS destinations", () => {
    const html = render("mikrotik_routeros", { auth_username: "triage", has_auth_secret: true });
    expect(html).toContain("Saved — leave blank to keep.");
    expect(html).not.toContain("Clear saved secret");
    expect(html).not.toContain("sms-clear-secret");
  });

  it("shows the RouterOS poll interval only when inbox polling is enabled", () => {
    const off = render("mikrotik_routeros", { poll_inbox: false });
    expect(off).not.toContain("Poll interval (seconds)");
    const html = render("mikrotik_routeros", { poll_inbox: true, poll_interval_sec: 30 });
    expect(html).toContain("Poll interval (seconds)");
    expect(html).toContain('id="sms-poll-interval"');
    expect(html).toContain('min="5"');
    expect(html).toContain('max="300"');
    expect(html).toContain('value="30"');
  });

  it("renders RouterOS validation messages for the modem port and poll interval", () => {
    const html = renderToStaticMarkup(
      <SmsModeFields
        draft={draft("mikrotik_routeros", { modem_port: "bad port", poll_inbox: true, poll_interval_sec: 1 })}
        onChange={() => {}}
        errors={{ modem_port: "invalid", poll_interval_sec: "invalid" }}
        showErrors
      />,
    );
    expect(html).toContain("Use 1–64 letters, digits, dots, dashes or underscores.");
    expect(html).toContain("Enter a whole number of seconds from 5 to 300.");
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

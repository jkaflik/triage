import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { emptyAlertmanagerDraft, emptyCustomDraft, emptyFrigateDraft } from "@/lib/source-config";
import { SourceConfigFields } from "./sources";

describe("structured source forms", () => {
  it("renders Alertmanager fields, Bearer webhook YAML and no JSON textarea", () => {
    const html = renderToStaticMarkup(
      <SourceConfigFields
        draft={{ ...emptyAlertmanagerDraft(), alertmanager_url: "http://alertmanager.example.com:9093" }}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
      />,
    );
    expect(html).toContain("Alertmanager URL");
    expect(html).toContain("Troubleshoot URL (optional)");
    expect(html).toContain("https://triage.example.com/webhooks/alertmanager");
    expect(html).toContain("receivers:");
    expect(html).toContain("webhook_configs:");
    expect(html).toContain("authorization:");
    expect(html).toContain("type: Bearer");
    expect(html).toContain("credentials_file: /etc/alertmanager/secrets/triage-webhook/token");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("config_json");
  });

  it("renders Frigate structured fields, tag lists and switch without raw JSON", () => {
    const html = renderToStaticMarkup(
      <SourceConfigFields
        draft={{ ...emptyFrigateDraft(), base_url: "https://nvr.example.com", tracked_labels: ["person", "car"] }}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
      />,
    );
    expect(html).toContain("Frigate URL");
    expect(html).toContain("go2rtc URL");
    expect(html).toContain("Correlation scope");
    expect(html).toContain("Minimum score");
    expect(html).toContain("Tracked labels");
    expect(html).toContain("Known faces / sub-labels");
    expect(html).toContain("Require armed alarm");
    expect(html).toContain("Alarm cache staleness");
    expect(html).toContain("https://triage.example.com/webhooks/frigate");
    expect(html).toContain("person");
    expect(html).toContain("car");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("config_json");
  });

  it("renders custom webhook key-value rows without raw JSON", () => {
    const draft = emptyCustomDraft();
    draft.display_name = "Home Assistant";
    draft.attributes = [{ key: "device_id", value: "front-door" }];
    const html = renderToStaticMarkup(
      <SourceConfigFields draft={draft} onChange={() => {}} webhookBaseUrl="https://triage.example.com" />,
    );
    expect(html).toContain("Display name");
    expect(html).toContain("Default severity");
    expect(html).toContain("Correlation key field");
    expect(html).toContain("Default attributes");
    expect(html).toContain("device_id");
    expect(html).toContain("front-door");
    expect(html).toContain("No /webhooks/&lt;type&gt; endpoint is registered");
    expect(html).not.toContain("/webhooks/homeassistant");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("config_json");
  });
});

import { describe, expect, it } from "vitest";
import {
  emptyAlertmanagerDraft,
  emptyCustomDraft,
  emptyFrigateDraft,
  parseSourceConfig,
  serializeSourceConfig,
  sourceConfigIssues,
  sourceConfigSummary,
  sourceKindOf,
} from "./source-config";

describe("structured source config", () => {
  it("classifies known types and treats everything else as custom", () => {
    expect(sourceKindOf("alertmanager")).toBe("alertmanager");
    expect(sourceKindOf("frigate")).toBe("frigate");
    expect(sourceKindOf("homeassistant")).toBe("custom");
    expect(sourceKindOf("webhook")).toBe("custom");
  });

  it("parses Alertmanager configs, migrating legacy base_url and preserving unknown keys", () => {
    const draft = parseSourceConfig("alertmanager", JSON.stringify({ alertmanager_url: "https://alertmanager.example.com", troubleshoot_url: "https://runbooks.example.com", legacy_flag: true }));
    expect(draft).toMatchObject({ kind: "alertmanager", alertmanager_url: "https://alertmanager.example.com", troubleshoot_url: "https://runbooks.example.com" });
    expect(serializeSourceConfig(draft)).toBe(JSON.stringify({ legacy_flag: true, alertmanager_url: "https://alertmanager.example.com", troubleshoot_url: "https://runbooks.example.com" }));

    const legacy = parseSourceConfig("alertmanager", JSON.stringify({ base_url: "https://am.example.com", webhook_path: "/custom-path" }));
    expect(legacy).toMatchObject({ alertmanager_url: "https://am.example.com", webhook_path: "/custom-path" });
    expect(serializeSourceConfig(legacy)).toBe(JSON.stringify({ alertmanager_url: "https://am.example.com", webhook_path: "/custom-path" }));
  });

  it("parses Frigate configs with defaults and clamps scores", () => {
    expect(parseSourceConfig("frigate", "{}")).toMatchObject({
      kind: "frigate",
      base_url: "",
      go2rtc_url: "",
      correlation_scope: "perimeter",
      min_score: 0.65,
      tracked_labels: ["person"],
      known_sub_labels: [],
      require_alarm_armed: true,
      alarm_cache_max_stale_ms: 300_000,
    });
    expect(emptyFrigateDraft()).toMatchObject({ tracked_labels: ["person"], min_score: 0.65, require_alarm_armed: true });
    const draft = parseSourceConfig(
      "frigate",
      JSON.stringify({
        base_url: "https://nvr.example.com",
        min_score: 1.5,
        tracked_labels: ["person", " person ", ""],
        alarm_cache_max_stale_ms: 60000,
        extra_setting: "kept",
      }),
    );
    expect(draft).toMatchObject({
      kind: "frigate",
      base_url: "https://nvr.example.com",
      min_score: 1,
      tracked_labels: ["person"],
      alarm_cache_max_stale_ms: 60000,
      correlation_scope: "perimeter",
    });
    const serialized = JSON.parse(serializeSourceConfig(draft)) as Record<string, unknown>;
    expect(serialized).toMatchObject({ extra_setting: "kept", base_url: "https://nvr.example.com", min_score: 1, require_alarm_armed: true });
    expect(serialized.tracked_labels).toEqual(["person"]);
    expect(serialized.known_sub_labels).toEqual([]);
  });

  it("parses custom webhook configs and serializes clean attribute rows", () => {
    const draft = parseSourceConfig(
      "homeassistant",
      JSON.stringify({
        display_name: "Home Assistant",
        default_severity: "High",
        correlation_key_field: "device_id",
        attributes: { site: "home", zone: "front" },
        extra_setting: 7,
      }),
    );
    expect(draft).toMatchObject({
      kind: "custom",
      display_name: "Home Assistant",
      default_severity: "High",
      correlation_key_field: "device_id",
      attributes: [
        { key: "site", value: "home" },
        { key: "zone", value: "front" },
      ],
    });
    const serialized = JSON.parse(serializeSourceConfig(draft)) as Record<string, unknown>;
    expect(serialized).toMatchObject({
      extra_setting: 7,
      display_name: "Home Assistant",
      default_severity: "High",
      correlation_key_field: "device_id",
      attributes: { site: "home", zone: "front" },
    });

    const blank = emptyCustomDraft();
    blank.attributes = [
      { key: "  ", value: "" },
      { key: "site", value: " home " },
      { key: "", value: "" },
    ];
    expect(JSON.parse(serializeSourceConfig(blank))).toEqual({ attributes: { site: "home" } });

    const invalidSeverity = parseSourceConfig("webhook", JSON.stringify({ default_severity: "Extreme" }));
    expect(invalidSeverity).toMatchObject({ default_severity: "" });
  });

  it("validates required URLs, ranges and attribute rows", () => {
    expect(sourceConfigIssues(emptyAlertmanagerDraft())).toEqual({ alertmanager_url: "required" });
    expect(sourceConfigIssues({ ...emptyAlertmanagerDraft(), alertmanager_url: "not-a-url" })).toEqual({ alertmanager_url: "invalid_url" });
    expect(sourceConfigIssues({ ...emptyAlertmanagerDraft(), alertmanager_url: "https://am.example.com" })).toEqual({
      alertmanager_url: "http_required",
    });
    expect(sourceConfigIssues({ ...emptyAlertmanagerDraft(), alertmanager_url: "http://user:pass@am.example.com" })).toEqual({
      alertmanager_url: "credentials_not_allowed",
    });
    expect(sourceConfigIssues({ ...emptyAlertmanagerDraft(), alertmanager_url: "http://user@am.example.com" })).toEqual({
      alertmanager_url: "credentials_not_allowed",
    });
    expect(
      sourceConfigIssues({ ...emptyAlertmanagerDraft(), alertmanager_url: "http://am.example.com:9093", troubleshoot_url: "ftp://bad" }),
    ).toEqual({ troubleshoot_url: "invalid_url" });
    expect(
      sourceConfigIssues({ ...emptyAlertmanagerDraft(), alertmanager_url: "http://am.example.com:9093", troubleshoot_url: "https://runbooks.example.com" }),
    ).toEqual({});

    const frigate = { ...emptyFrigateDraft(), base_url: "https://nvr.example.com", min_score: 1.4 };
    expect(sourceConfigIssues(frigate)).toEqual({ min_score: "out_of_range" });
    expect(sourceConfigIssues({ ...frigate, min_score: 0.5, go2rtc_url: "bad" })).toEqual({ go2rtc_url: "invalid_url" });
    expect(sourceConfigIssues({ ...frigate, min_score: 0.5, correlation_scope: " " })).toEqual({ correlation_scope: "required" });

    const custom = emptyCustomDraft();
    custom.attributes = [{ key: "", value: "orphan" }];
    expect(sourceConfigIssues(custom)).toEqual({ attributes: "empty_key" });
    custom.attributes = [
      { key: "site", value: "home" },
      { key: "site", value: "office" },
    ];
    expect(sourceConfigIssues(custom)).toEqual({ attributes: "duplicate_key" });
  });

  it("summarizes each config for the source list", () => {
    expect(sourceConfigSummary("alertmanager", JSON.stringify({ alertmanager_url: "https://am.example.com" }))).toEqual({ primary: "https://am.example.com" });
    expect(sourceConfigSummary("frigate", JSON.stringify({ base_url: "https://nvr.example.com", tracked_labels: ["person", "car"], min_score: 0.75 }))).toEqual({ primary: "https://nvr.example.com", detail: "person, car · ≥ 0.75" });
    expect(sourceConfigSummary("webhook", JSON.stringify({ display_name: "Home Assistant", default_severity: "Warning" }))).toEqual({ primary: "Home Assistant", detail: "Warning" });
  });
});

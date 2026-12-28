import { describe, expect, it } from "vitest";
import {
  emptyAlertmanagerDraft,
  emptyCustomDraft,
  emptyFrigateDraft,
  isPrometheusBaseUrlValue,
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

  it("parses and serializes the optional Alertmanager Prometheus URL", () => {
    expect(emptyAlertmanagerDraft()).toMatchObject({ prometheus_url: "" });
    expect(parseSourceConfig("alertmanager", JSON.stringify({}))).toMatchObject({ prometheus_url: "" });
    const draft = parseSourceConfig(
      "alertmanager",
      JSON.stringify({
        alertmanager_url: "http://alertmanager.example.com:9093",
        prometheus_url: " http://prometheus.example.com:9090 ",
        legacy_flag: true,
      }),
    );
    expect(draft).toMatchObject({
      kind: "alertmanager",
      alertmanager_url: "http://alertmanager.example.com:9093",
      prometheus_url: " http://prometheus.example.com:9090 ",
    });
    const serialized = JSON.parse(serializeSourceConfig(draft)) as Record<string, unknown>;
    expect(serialized).toMatchObject({
      legacy_flag: true,
      alertmanager_url: "http://alertmanager.example.com:9093",
      prometheus_url: "http://prometheus.example.com:9090",
    });
    const blank = JSON.parse(
      serializeSourceConfig({ ...emptyAlertmanagerDraft(), alertmanager_url: "http://alertmanager.example.com:9093", prometheus_url: "   " }),
    ) as Record<string, unknown>;
    expect(blank).not.toHaveProperty("prometheus_url");
    expect(parseSourceConfig("alertmanager", JSON.stringify({ prometheus_url: 123 }))).toMatchObject({ prometheus_url: "" });
  });

  it("parses Frigate configs with defaults and clamps scores", () => {
    expect(parseSourceConfig("frigate", "{}")).toMatchObject({
      kind: "frigate",
      base_url: "",
      go2rtc_url: "",
      mqtt_broker: "",
      mqtt_topic_prefix: "frigate",
      correlation_scope: "perimeter",
      min_score: 0.65,
      tracked_labels: ["person"],
      required_zones: [],
      known_sub_labels: [],
      disarmed_profiles: ["disarmed"],
      require_alarm_armed: true,
      alarm_cache_max_stale_ms: 300_000,
      title_template: "",
      summary_template: "",
    });
    expect(emptyFrigateDraft()).toMatchObject({
      mqtt_broker: "",
      mqtt_topic_prefix: "frigate",
      tracked_labels: ["person"],
      required_zones: [],
      disarmed_profiles: ["disarmed"],
      min_score: 0.65,
      require_alarm_armed: true,
      title_template: "",
      summary_template: "",
    });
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
    expect(serialized.mqtt_broker).toBe("");
    expect(serialized.mqtt_topic_prefix).toBe("frigate");
    expect(serialized.required_zones).toEqual([]);
    expect(serialized.disarmed_profiles).toEqual(["disarmed"]);
  });

  it("round-trips Frigate MQTT broker, topic prefix, required zones and disarmed profiles", () => {
    const draft = parseSourceConfig(
      "frigate",
      JSON.stringify({
        base_url: "https://nvr.example.com",
        mqtt_broker: " mqtt://mosquitto.example.local:1883 ",
        mqtt_topic_prefix: " site/frigate ",
        required_zones: ["alert", " alert ", "perimeter"],
        disarmed_profiles: ["disarmed", "away", "away"],
        extra_setting: "kept",
      }),
    );
    expect(draft).toMatchObject({
      kind: "frigate",
      mqtt_broker: " mqtt://mosquitto.example.local:1883 ",
      mqtt_topic_prefix: " site/frigate ",
      required_zones: ["alert", "perimeter"],
      disarmed_profiles: ["disarmed", "away"],
    });
    const serialized = JSON.parse(serializeSourceConfig(draft)) as Record<string, unknown>;
    expect(serialized).toMatchObject({
      mqtt_broker: "mqtt://mosquitto.example.local:1883",
      mqtt_topic_prefix: "site/frigate",
      required_zones: ["alert", "perimeter"],
      disarmed_profiles: ["disarmed", "away"],
      extra_setting: "kept",
    });
    expect(parseSourceConfig("frigate", JSON.stringify({ disarmed_profiles: [] }))).toMatchObject({
      disarmed_profiles: [],
      required_zones: [],
    });
  });

  it("parses and serializes Frigate incident message templates", () => {
    const draft = parseSourceConfig(
      "frigate",
      JSON.stringify({
        base_url: "https://nvr.example.com",
        title_template: " {{attr.label}} at {{attr.camera}} ",
        summary_template: "Frigate detected {{attr.label}} on {{attr.camera}}",
        extra_setting: "kept",
      }),
    );
    expect(draft).toMatchObject({
      kind: "frigate",
      title_template: " {{attr.label}} at {{attr.camera}} ",
      summary_template: "Frigate detected {{attr.label}} on {{attr.camera}}",
    });
    const serialized = JSON.parse(serializeSourceConfig(draft)) as Record<string, unknown>;
    expect(serialized).toMatchObject({
      base_url: "https://nvr.example.com",
      title_template: "{{attr.label}} at {{attr.camera}}",
      summary_template: "Frigate detected {{attr.label}} on {{attr.camera}}",
      extra_setting: "kept",
    });

    const blank = JSON.parse(
      serializeSourceConfig({ ...emptyFrigateDraft(), base_url: "https://nvr.example.com", title_template: "   ", summary_template: "" }),
    ) as Record<string, unknown>;
    expect(blank).not.toHaveProperty("title_template");
    expect(blank).not.toHaveProperty("summary_template");
    expect(parseSourceConfig("frigate", JSON.stringify({ title_template: 42, summary_template: null }))).toMatchObject({
      title_template: "",
      summary_template: "",
    });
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
    expect(
      sourceConfigIssues({
        ...emptyAlertmanagerDraft(),
        alertmanager_url: "http://am.example.com:9093",
        prometheus_url: "http://prometheus.example.com:9090",
      }),
    ).toEqual({});
    expect(
      sourceConfigIssues({
        ...emptyAlertmanagerDraft(),
        alertmanager_url: "http://am.example.com:9093",
        prometheus_url: "http://prometheus.example.com/prometheus",
      }),
    ).toEqual({});
    expect(
      sourceConfigIssues({
        ...emptyAlertmanagerDraft(),
        alertmanager_url: "http://am.example.com:9093",
        prometheus_url: "https://prometheus.example.com/prometheus",
      }),
    ).toEqual({ prometheus_url: "http_required" });
    expect(
      sourceConfigIssues({ ...emptyAlertmanagerDraft(), alertmanager_url: "http://am.example.com:9093", prometheus_url: "not-a-url" }),
    ).toEqual({ prometheus_url: "invalid_url" });
    expect(
      sourceConfigIssues({
        ...emptyAlertmanagerDraft(),
        alertmanager_url: "http://am.example.com:9093",
        prometheus_url: "ftp://prometheus.example.com:9090",
      }),
    ).toEqual({ prometheus_url: "invalid_url" });
    expect(
      sourceConfigIssues({
        ...emptyAlertmanagerDraft(),
        alertmanager_url: "http://am.example.com:9093",
        prometheus_url: "http://user:pass@prometheus.example.com:9090",
      }),
    ).toEqual({ prometheus_url: "credentials_not_allowed" });
    expect(
      sourceConfigIssues({
        ...emptyAlertmanagerDraft(),
        alertmanager_url: "http://am.example.com:9093",
        prometheus_url: "http://prometheus.example.com:9090?tenant=1",
      }),
    ).toEqual({ prometheus_url: "invalid_url" });
    expect(isPrometheusBaseUrlValue("hips://prometheus.example.com")).toBe(false);
    expect(isPrometheusBaseUrlValue("http://prometheus.example.com:9090")).toBe(true);
    expect(isPrometheusBaseUrlValue("http://prometheus.example.com/prometheus")).toBe(true);
    expect(isPrometheusBaseUrlValue("https://prometheus.example.com/prometheus")).toBe(false);
    expect(isPrometheusBaseUrlValue("http://user:pass@prometheus.example.com")).toBe(false);
    expect(isPrometheusBaseUrlValue("http://prometheus.example.com?x=1")).toBe(false);
    expect(isPrometheusBaseUrlValue("http://prometheus.example.com#graph")).toBe(false);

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

  it("validates Frigate MQTT broker addresses and topic prefixes", () => {
    const base = { ...emptyFrigateDraft(), base_url: "https://nvr.example.com" };
    for (const valid of [
      "",
      "mosquitto.example.local",
      "mosquitto.example.local:1883",
      "mqtt://mosquitto.example.local:1883",
      "MQTT://mosquitto.example.local",
      "tcp://192.0.2.10:1883",
      "[::1]:1883",
      "[::1]",
      "mqtt://[::1]:1883",
    ]) {
      expect(sourceConfigIssues({ ...base, mqtt_broker: valid }), valid).toEqual({});
    }
    expect(sourceConfigIssues({ ...base, mqtt_broker: "mqtt://user:pass@mosquitto.example.local:1883" })).toEqual({
      mqtt_broker: "credentials_not_allowed",
    });
    expect(sourceConfigIssues({ ...base, mqtt_broker: "user:pass@mosquitto.example.local:1883" })).toEqual({
      mqtt_broker: "credentials_not_allowed",
    });
    for (const invalid of [
      "http://mosquitto.example.local:1883",
      "ws://mosquitto.example.local:1883",
      "mqtt://mosquitto.example.local:1883/topic",
      "mqtt://mosquitto.example.local:0",
      "mqtt://mosquitto.example.local:65536",
      "mqtt://mosquitto.example.local:abc",
      "mqtt://mosquitto example.local:1883",
      "mqtt://mosquitto.example.local:",
      "mqtt://",
      "[::1",
      "[::1]:0",
      ":1883",
      "mosquitto.example.local:1883:9000",
    ]) {
      expect(sourceConfigIssues({ ...base, mqtt_broker: invalid }), invalid).toEqual({
        mqtt_broker: "invalid_mqtt_broker",
      });
    }

    for (const valid of ["", "frigate", "site/frigate", "site-frigate_01"]) {
      expect(sourceConfigIssues({ ...base, mqtt_topic_prefix: valid }), valid).toEqual({});
    }
    for (const invalid of ["frigate/#", "frigate/+", "fr igate", " frigate", "frigate\t", "frigate\n"]) {
      expect(sourceConfigIssues({ ...base, mqtt_topic_prefix: invalid }), invalid).toEqual({
        mqtt_topic_prefix: "invalid_mqtt_prefix",
      });
    }
  });

  it("summarizes each config for the source list", () => {
    expect(sourceConfigSummary("alertmanager", JSON.stringify({ alertmanager_url: "https://am.example.com" }))).toEqual({ primary: "https://am.example.com" });
    expect(sourceConfigSummary("frigate", JSON.stringify({ base_url: "https://nvr.example.com", tracked_labels: ["person", "car"], min_score: 0.75 }))).toEqual({ primary: "https://nvr.example.com", detail: "person, car · ≥ 0.75" });
    expect(
      sourceConfigSummary(
        "frigate",
        JSON.stringify({
          base_url: "https://nvr.example.com",
          mqtt_broker: "mqtt://mosquitto.example.local:1883",
          tracked_labels: ["person"],
          min_score: 0.75,
        }),
      ),
    ).toEqual({ primary: "https://nvr.example.com", detail: "mqtt://mosquitto.example.local:1883 · person · ≥ 0.75" });
    expect(
      sourceConfigSummary(
        "frigate",
        JSON.stringify({ base_url: "https://nvr.example.com", mqtt_broker: "mosquitto.example.local", tracked_labels: [] }),
      ),
    ).toEqual({ primary: "https://nvr.example.com", detail: "mosquitto.example.local" });
    expect(sourceConfigSummary("webhook", JSON.stringify({ display_name: "Home Assistant", default_severity: "Warning" }))).toEqual({ primary: "Home Assistant", detail: "Warning" });
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { tagSuggestions } from "@/components/forms";
import { renderAttributeTemplate } from "@/lib/domain";
import { emptyAlertmanagerDraft, emptyCustomDraft, emptyFrigateDraft, isFrigateBaseUrlValue } from "@/lib/source-config";
import type { FrigateDiscoverResult, MqttDiscoverResult, PrometheusTestResult } from "@/lib/types";
import {
  FRIGATE_DISCOVERY_INITIAL_STATE,
  FRIGATE_MQTT_INITIAL_STATE,
  PROMETHEUS_TEST_INITIAL_STATE,
  SourceConfigFields,
  addDisarmedProfile,
  frigateDiscoveryReducer,
  frigateMqttReducer,
  frigateSampleIncident,
  insertTemplateVariable,
  isDisarmedProfile,
  mqttPrefixSuggestions,
  mqttProfileValue,
  mqttSubscriptionPreview,
  mqttTopicPrefix,
  prometheusTestReducer,
  runFrigateDiscovery,
  runFrigateMqttDiscovery,
  runPrometheusTest,
  selectDiscoveredMqttTopic,
  selectMqttPrefix,
} from "./sources";

const broker = "mqtt://mosquitto.example.local:1883";

const demoDiscovery: MqttDiscoverResult = {
  ok: true,
  broker,
  suggested_prefixes: ["frigate"],
  topics: [
    { topic: "frigate/profile/state", payload_preview: "disarmed", retained: true },
    { topic: "frigate/available", payload_preview: "online", retained: true },
    {
      topic: "frigate/front_gate/review_alerts/state",
      payload_preview: JSON.stringify({ state: "active" }),
      retained: false,
    },
  ],
  detected_profile: "disarmed",
  detected_availability: "online",
  error: "",
};

const frigateDraft = (over: Partial<ReturnType<typeof emptyFrigateDraft>> = {}) => ({
  ...emptyFrigateDraft(),
  base_url: "https://nvr.example.com",
  ...over,
});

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
    expect(html).toContain("Prometheus URL (optional)");
    expect(html).toContain("http://prometheus.example.com:9090");
    expect(html).toContain("Internal http:// address on your local cluster or LAN.");
    expect(html).toContain("Use plain HTTP without user:pass@ credentials.");
    expect(html).toContain("Test connection");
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
    expect(html).toContain("MQTT broker");
    expect(html).toContain("Topic prefix");
    expect(html).toContain("Scan topics");
    expect(html).toContain("Correlation scope");
    expect(html).toContain("Minimum score");
    expect(html).toContain("Tracked labels");
    expect(html).toContain("Required zones");
    expect(html).toContain("Known faces / sub-labels");
    expect(html).toContain("Disarmed profiles");
    expect(html).toContain("Require armed alarm");
    expect(html).toContain("frigate/profile/state");
    expect(html).toContain("Alarm cache staleness");
    expect(html).toContain("https://triage.example.com/webhooks/frigate");
    expect(html).toContain("Fetch from Frigate");
    expect(html).toContain("Incident message templates");
    expect(html).toContain("Title template");
    expect(html).toContain("Summary template");
    expect(html).toContain("{{attr.camera}}");
    expect(html).toContain("{{attr.label}}");
    expect(html).toContain("{{attr.zones}}");
    expect(html).toContain("{{attr.score}}");
    expect(html).toContain("{{attr.sub_label}}");
    expect(html).toContain("Enter a template to preview it.");
    expect(html).toContain("person");
    expect(html).toContain("car");
    expect(html).not.toContain("config_json");
  });

  it("updates the live MQTT subscription preview as the topic prefix changes", () => {
    const draft = frigateDraft({ mqtt_broker: broker, mqtt_topic_prefix: "frigate" });
    const initial = renderToStaticMarkup(
      <SourceConfigFields draft={draft} onChange={() => {}} webhookBaseUrl="https://triage.example.com" />,
    );
    expect(initial).toContain('id="frigate-mqtt-broker"');
    expect(initial).toContain('placeholder="mqtt://mosquitto.example.local:1883"');
    expect(initial).toContain('id="frigate-mqtt-topic-prefix"');
    expect(initial).toContain('placeholder="frigate"');
    expect(initial).toContain("Live subscription preview");
    expect(initial).toContain("Detections");
    expect(initial).toContain("Active profile");
    expect(initial).toContain("Availability");
    expect(initial).toContain("frigate/events");
    expect(initial).toContain("frigate/profile/state");
    expect(initial).toContain("frigate/available");
    expect(initial).toContain("Scan the broker to list topics and suggest a prefix.");

    const changed = renderToStaticMarkup(
      <SourceConfigFields
        draft={{ ...draft, mqtt_topic_prefix: "site/front" }}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
      />,
    );
    expect(changed).toContain("site/front/events");
    expect(changed).toContain("site/front/profile/state");
    expect(changed).toContain("site/front/available");
    expect(changed).not.toContain(">frigate/events<");
    expect(changed).not.toContain(">frigate/profile/state<");

    expect(mqttSubscriptionPreview("", null).map((row) => row.topic)).toEqual([
      "frigate/events",
      "frigate/profile/state",
      "frigate/available",
    ]);
    expect(mqttSubscriptionPreview("frigate", demoDiscovery)).toEqual([
      { key: "events", topic: "frigate/events" },
      { key: "profile", topic: "frigate/profile/state", live: "disarmed" },
      { key: "available", topic: "frigate/available", live: "online" },
    ]);
    expect(mqttSubscriptionPreview("home/yard/", demoDiscovery)).toEqual([
      { key: "events", topic: "home/yard/events" },
      { key: "profile", topic: "home/yard/profile/state", live: undefined },
      { key: "available", topic: "home/yard/available", live: undefined },
    ]);
  });

  it("scans MQTT topics, renders discovered badges and payload previews, and picks a prefix suggestion", async () => {
    const discover = vi.fn().mockResolvedValue(demoDiscovery);
    let state = frigateMqttReducer(FRIGATE_MQTT_INITIAL_STATE, { type: "scanStarted", scanId: 1 });
    expect(state.scanning).toBe(true);
    const action = await runFrigateMqttDiscovery(
      discover,
      { broker, prefix: "frigate" },
      "Could not scan the broker.",
      1,
    );
    expect(discover).toHaveBeenCalledTimes(1);
    expect(discover).toHaveBeenCalledWith({ broker, prefix: "frigate" });
    state = frigateMqttReducer(state, action);
    expect(state).toMatchObject({ scanning: false, scanError: "", discovery: demoDiscovery, scanId: 1 });

    const draft = frigateDraft({ mqtt_broker: broker, mqtt_topic_prefix: "frigate" });
    const scanned = renderToStaticMarkup(
      <SourceConfigFields
        draft={draft}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        discoverMqtt={discover}
        mqttInitialState={state}
      />,
    );
    expect(scanned).toContain("frigate/profile/state");
    expect(scanned).toContain("frigate/available");
    expect(scanned).toContain("frigate/front_gate/review_alerts/state");
    expect(scanned).toContain(">disarmed</span>");
    expect(scanned).toContain(">online</span>");
    expect(scanned).toContain("profile: disarmed");
    expect(scanned).toContain("Treated as disarmed");
    expect(scanned).toContain("retained");
    expect(scanned).toContain("{&quot;state&quot;:&quot;active&quot;}");

    const suggestions = mqttPrefixSuggestions("", demoDiscovery);
    expect(suggestions).toEqual(["frigate"]);
    state = frigateMqttReducer(state, { type: "prefixFocus", suggestionCount: suggestions.length });
    expect(state).toMatchObject({ open: true, activeIndex: 0 });
    const open = renderToStaticMarkup(
      <SourceConfigFields
        draft={draft}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        discoverMqtt={discover}
        mqttInitialState={state}
      />,
    );
    expect(open).toContain('role="listbox"');
    expect(open).toContain('role="option"');
    expect(open).toContain("frigate/events · frigate/profile/state · frigate/available");

    state = frigateMqttReducer(state, { type: "move", delta: 1, suggestionCount: suggestions.length });
    expect(state.activeIndex).toBe(0);
    expect(suggestions[state.activeIndex]).toBe("frigate");
    const selected = selectMqttPrefix(draft, suggestions[state.activeIndex]!);
    state = frigateMqttReducer(state, { type: "select", index: state.activeIndex });
    expect(state.open).toBe(false);
    expect(selected.mqtt_topic_prefix).toBe("frigate");

    const multiDiscovery: MqttDiscoverResult = {
      ...demoDiscovery,
      suggested_prefixes: ["frigate", "site/frigate"],
      topics: [...demoDiscovery.topics, { topic: "site/frigate/events", payload_preview: "{}", retained: false }],
    };
    expect(mqttPrefixSuggestions("site", multiDiscovery)).toEqual(["site/frigate"]);
    const filtered = mqttPrefixSuggestions("site", multiDiscovery);
    const picked = selectMqttPrefix({ ...draft, mqtt_topic_prefix: "site" }, filtered[0]!);
    expect(picked.mqtt_topic_prefix).toBe("site/frigate");
    const openMulti = frigateMqttReducer(
      { ...FRIGATE_MQTT_INITIAL_STATE, discovery: multiDiscovery },
      { type: "prefixFocus", suggestionCount: filtered.length },
    );
    const suggestionView = renderToStaticMarkup(
      <SourceConfigFields
        draft={{ ...picked, mqtt_topic_prefix: "site" }}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        mqttInitialState={openMulti}
      />,
    );
    expect(suggestionView).toContain('role="option"');
    expect(suggestionView).toContain("site/frigate/events · site/frigate/profile/state · site/frigate/available");
    const pickedView = renderToStaticMarkup(
      <SourceConfigFields
        draft={picked}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        mqttInitialState={frigateMqttReducer(openMulti, { type: "select", index: 0 })}
      />,
    );
    expect(pickedView).toContain("site/frigate/events");
    expect(pickedView).toContain("site/frigate/profile/state");
    expect(pickedView).toContain("site/frigate/available");
  });

  it("extracts topic prefixes, offers disarmed-profile actions, and shows inline scan errors", async () => {
    expect(mqttTopicPrefix("frigate/profile/state", demoDiscovery)).toBe("frigate");
    expect(mqttTopicPrefix("site/frigate/events", null)).toBe("site/frigate");
    expect(mqttTopicPrefix("frigate/front_gate/review_alerts/state", demoDiscovery)).toBe("frigate");
    expect(selectDiscoveredMqttTopic(emptyFrigateDraft(), "frigate/profile/state", demoDiscovery).mqtt_topic_prefix).toBe("frigate");

    expect(mqttProfileValue('"disarmed"')).toBe("disarmed");
    expect(mqttProfileValue('{"profile":"away"}')).toBe("away");
    expect(mqttProfileValue("online")).toBe("online");
    expect(isDisarmedProfile("away", ["disarmed", "away"])).toBe(true);
    expect(isDisarmedProfile("away", ["disarmed"])).toBe(false);
    expect(isDisarmedProfile("disarmed", [])).toBe(true);

    const baseDraft = frigateDraft({ mqtt_broker: broker });
    const withAway = addDisarmedProfile(baseDraft, "away");
    expect(withAway.disarmed_profiles).toEqual(["disarmed", "away"]);
    expect(addDisarmedProfile(withAway, "AWAY")).toBe(withAway);

    const awayDiscovery: MqttDiscoverResult = {
      ...demoDiscovery,
      detected_profile: "away",
      topics: [{ topic: "frigate/profile/state", payload_preview: "away", retained: true }],
    };
    const awayState = { ...FRIGATE_MQTT_INITIAL_STATE, discovery: awayDiscovery };
    const awayHtml = renderToStaticMarkup(
      <SourceConfigFields
        draft={baseDraft}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        mqttInitialState={awayState}
      />,
    );
    expect(awayHtml).toContain("profile: away");
    expect(awayHtml).toContain("Add to disarmed profiles");
    const listedHtml = renderToStaticMarkup(
      <SourceConfigFields
        draft={withAway}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        mqttInitialState={awayState}
      />,
    );
    expect(listedHtml).toContain("Treated as disarmed");
    expect(listedHtml).not.toContain("Add to disarmed profiles");

    const rejected = await runFrigateMqttDiscovery(
      vi.fn().mockRejectedValue(new Error("Broker unreachable")),
      { broker },
      "Could not scan the broker.",
      1,
    );
    expect(rejected).toEqual({ type: "scanFailed", message: "Broker unreachable", scanId: 1 });
    const notOk = await runFrigateMqttDiscovery(
      vi.fn().mockResolvedValue({ ...demoDiscovery, ok: false, error: "Connection refused" }),
      { broker },
      "Could not scan the broker.",
      1,
    );
    expect(notOk).toEqual({ type: "scanFailed", message: "Connection refused", scanId: 1 });
    const fallback = await runFrigateMqttDiscovery(
      vi.fn().mockResolvedValue({ ...demoDiscovery, ok: false, error: "" }),
      { broker },
      "Could not scan the broker.",
      1,
    );
    expect(fallback).toEqual({ type: "scanFailed", message: "Could not scan the broker.", scanId: 1 });
    const failedState = frigateMqttReducer(
      frigateMqttReducer(FRIGATE_MQTT_INITIAL_STATE, { type: "scanStarted", scanId: 1 }),
      notOk,
    );
    const failedHtml = renderToStaticMarkup(
      <SourceConfigFields
        draft={baseDraft}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        mqttInitialState={failedState}
      />,
    );
    expect(failedHtml).toContain("Connection refused");
    expect(failedHtml).toContain('role="alert"');
  });

  it("does not carry live profile or availability badges over to a different MQTT prefix", () => {
    expect(mqttSubscriptionPreview("garage_frigate", demoDiscovery)).toEqual([
      { key: "events", topic: "garage_frigate/events" },
      { key: "profile", topic: "garage_frigate/profile/state", live: undefined },
      { key: "available", topic: "garage_frigate/available", live: undefined },
    ]);
    expect(mqttSubscriptionPreview("frigate", demoDiscovery)).toEqual([
      { key: "events", topic: "frigate/events" },
      { key: "profile", topic: "frigate/profile/state", live: "disarmed" },
      { key: "available", topic: "frigate/available", live: "online" },
    ]);
  });

  it("ignores stale discovery results after the broker is edited or a newer scan starts", async () => {
    const started = frigateMqttReducer(FRIGATE_MQTT_INITIAL_STATE, { type: "scanStarted", scanId: 1 });
    expect(started).toMatchObject({ scanId: 1, scanning: true });
    const edited = frigateMqttReducer(started, { type: "brokerEdited" });
    expect(edited).toMatchObject({ scanId: 2, scanning: false, discovery: null });

    expect(frigateMqttReducer(edited, { type: "scanSucceeded", scanId: 1, result: demoDiscovery })).toBe(edited);
    expect(
      frigateMqttReducer(edited, { type: "scanFailed", scanId: 1, message: "Broker unreachable" }),
    ).toBe(edited);

    const staleSuccess = await runFrigateMqttDiscovery(
      vi.fn().mockResolvedValue(demoDiscovery),
      { broker, prefix: "frigate" },
      "Could not scan the broker.",
      1,
    );
    expect(frigateMqttReducer(edited, staleSuccess)).toBe(edited);

    const restarted = frigateMqttReducer(edited, { type: "scanStarted", scanId: 3 });
    expect(restarted).toMatchObject({ scanId: 3, scanning: true });
    expect(frigateMqttReducer(restarted, staleSuccess)).toBe(restarted);
    expect(
      frigateMqttReducer(restarted, { type: "scanFailed", scanId: 2, message: "Connection refused" }),
    ).toBe(restarted);

    const fresh = frigateMqttReducer(edited, { type: "scanSucceeded", scanId: 2, result: demoDiscovery });
    expect(fresh).toMatchObject({ scanId: 2, scanning: false, discovery: demoDiscovery });
  });

  it("renders Frigate incident templates and previews them with sample attributes", () => {
    const draft = frigateDraft({
      title_template: "{{attr.label}} at {{attr.camera}}",
      summary_template: "Score {{attr.score}} in {{attr.zones}}",
    });
    const html = renderToStaticMarkup(
      <SourceConfigFields draft={draft} onChange={() => {}} webhookBaseUrl="https://triage.example.com" />,
    );
    expect(html).toContain("Sample Frigate detection");
    expect(html).toContain("person at front_gate");
    expect(html).toContain("Score 92% in alert");

    const sample = frigateSampleIncident(null);
    expect(sample.attributes).toMatchObject({
      camera: "front_gate",
      label: "person",
      zones: "alert",
      score: "92%",
      sub_label: "Alice",
    });

    const typed = insertTemplateVariable("Hello  world", "attr.camera", 6, 6);
    expect(typed).toEqual({ value: "Hello {{attr.camera}} world", caret: 21 });
    expect(insertTemplateVariable("A B", "attr.label", 0, 1)).toEqual({ value: "{{attr.label}} B", caret: 14 });
  });

  it("previews Frigate templates with attribute-only expansion and backend UTF-8 byte limits", () => {
    const html = renderToStaticMarkup(
      <SourceConfigFields
        draft={frigateDraft({ title_template: "{{incident_id}} at {{attr.camera}}", summary_template: "" })}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
      />,
    );
    expect(html).toContain("{{incident_id}} at front_gate");
    expect(html).not.toContain("inc_sample_frigate at front_gate");

    const attrs = { label: "person", camera: "front_gate" };
    expect(renderAttributeTemplate("{{title}} {{attr.label}} {{incident_id}}", attrs, 160)).toBe(
      "{{title}} person {{incident_id}}",
    );
    expect(renderAttributeTemplate("🙂".repeat(50), attrs, 160)).toBe("🙂".repeat(40));
    expect(renderAttributeTemplate("a".repeat(400), attrs, 320)).toBe("a".repeat(320));
  });

  it("renders discovered Frigate metadata, suggestions and MQTT prefix autocomplete", () => {
    const discovery: FrigateDiscoverResult = {
      ok: true,
      base_url: "https://nvr.example.com",
      cameras: ["front_gate", "driveway", "backyard"],
      tracked_labels: ["person", "car", "dog"],
      zones: ["alert", "driveway"],
      sub_labels: ["Alice", "Bob"],
      profiles: ["disarmed", "away", "night"],
      mqtt_topic_prefix: "site/frigate",
      error: "",
    };
    const draft = frigateDraft({
      tracked_labels: ["person"],
      known_sub_labels: ["Bob"],
      mqtt_topic_prefix: "site",
    });
    const html = renderToStaticMarkup(
      <SourceConfigFields
        draft={draft}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        discoverFrigate={vi.fn()}
        frigateDiscoveryInitialState={{ discovery, scanId: 1 }}
        mqttInitialState={{ open: true, activeIndex: 0 }}
      />,
    );
    expect(html).toContain("Discovered from Frigate");
    expect(html).toContain("Labels (3)");
    expect(html).toContain("Cameras (3)");
    expect(html).toContain("Zones (2)");
    expect(html).toContain("Faces (2)");
    expect(html).toContain("Profiles (3)");
    expect(html).toContain("front_gate, driveway, backyard");
    expect(html).toContain("Alice, Bob");
    expect(html).toContain("disarmed, away, night");
    // Quick-add chips exclude already selected tags and include discovered values.
    expect(html).toContain('aria-label="Add car"');
    expect(html).toContain('aria-label="Add dog"');
    expect(html).toContain('aria-label="Add driveway"');
    expect(html).toContain('aria-label="Add Alice"');
    expect(html).not.toContain('aria-label="Add person"');
    expect(html).not.toContain('aria-label="Add Bob"');
    expect(html).toContain('aria-label="Add away"');
    // Discovered MQTT prefix is suggested for the edited prefix.
    expect(html).toContain("site/frigate");
    expect(html).toContain('role="option"');
    expect(mqttPrefixSuggestions("site", null, ["site/frigate/"])).toEqual(["site/frigate"]);
    expect(mqttPrefixSuggestions("", null, ["site/frigate"])).toEqual(["site/frigate", "frigate"]);

    const errorHtml = renderToStaticMarkup(
      <SourceConfigFields
        draft={draft}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        discoverFrigate={vi.fn()}
        frigateDiscoveryInitialState={{ error: "Could not reach Frigate API at /api/config", scanId: 1 }}
      />,
    );
    expect(errorHtml).toContain("Could not fetch from Frigate");
    expect(errorHtml).toContain("Could not reach Frigate API at /api/config");
    expect(errorHtml).toContain('role="alert"');
  });

  it("filters tag suggestions case-insensitively and excludes selected values", () => {
    expect(tagSuggestions(["Person", "car", "Dog", "person"], ["person"], "P")).toEqual([]);
    expect(tagSuggestions(["Person", "car", "Dog"], ["CAR"], "")).toEqual(["Person", "Dog"]);
    expect(tagSuggestions(["Alice", "Bob", "Charlie"], [], "li")).toEqual(["Alice", "Charlie"]);
    expect(tagSuggestions(undefined, [], "x")).toEqual([]);
  });

  it("runs Frigate API discovery, maps errors and ignores stale responses", async () => {
    const discovery: FrigateDiscoverResult = {
      ok: true,
      base_url: "https://nvr.example.com",
      cameras: ["driveway"],
      tracked_labels: ["person"],
      zones: ["alert"],
      sub_labels: ["Alice"],
      profiles: ["disarmed"],
      mqtt_topic_prefix: "frigate",
      error: "",
    };
    const discover = vi.fn().mockResolvedValue(discovery);
    let state = frigateDiscoveryReducer(FRIGATE_DISCOVERY_INITIAL_STATE, { type: "discoverStarted", scanId: 1 });
    expect(state.discovering).toBe(true);
    const action = await runFrigateDiscovery(discover, { base_url: "https://nvr.example.com" }, "Fallback", 1);
    expect(discover).toHaveBeenCalledWith({ base_url: "https://nvr.example.com" });
    state = frigateDiscoveryReducer(state, action);
    expect(state).toMatchObject({ discovering: false, error: "", discovery });

    const edited = frigateDiscoveryReducer(state, { type: "baseUrlEdited" });
    expect(edited).toMatchObject({ discovering: false, error: "", discovery: null, scanId: 2 });
    expect(frigateDiscoveryReducer(edited, { type: "discoverSucceeded", result: discovery, scanId: 1 })).toBe(edited);
    expect(frigateDiscoveryReducer(edited, { type: "discoverFailed", message: "Old error", scanId: 1 })).toBe(edited);

    expect(
      await runFrigateDiscovery(
        vi.fn().mockResolvedValue({ ...discovery, ok: false, error: "Invalid Frigate base URL" }),
        { base_url: "bad" },
        "Fallback",
        2,
      ),
    ).toEqual({ type: "discoverFailed", message: "Invalid Frigate base URL", scanId: 2 });
    expect(
      await runFrigateDiscovery(
        vi.fn().mockRejectedValue(new Error("Network down")),
        { base_url: "https://nvr.example.com" },
        "Fallback",
        3,
      ),
    ).toEqual({ type: "discoverFailed", message: "Network down", scanId: 3 });
    expect(
      await runFrigateDiscovery(
        vi.fn().mockResolvedValue({ ...discovery, ok: false, error: "" }),
        { base_url: "https://nvr.example.com" },
        "Fallback",
        4,
      ),
    ).toEqual({ type: "discoverFailed", message: "Fallback", scanId: 4 });

    expect(isFrigateBaseUrlValue("https://nvr.example.com:5000")).toBe(true);
    expect(isFrigateBaseUrlValue("http://nvr.example.com")).toBe(true);
    expect(isFrigateBaseUrlValue("ftp://nvr.example.com")).toBe(false);
    expect(isFrigateBaseUrlValue("https://user:pass@nvr.example.com")).toBe(false);
    expect(isFrigateBaseUrlValue("https://nvr.example.com?token=x")).toBe(false);
    expect(isFrigateBaseUrlValue("")).toBe(false);
  });

  it("tests the optional Alertmanager Prometheus URL and shows inline success or failure feedback", async () => {
    const draft = {
      ...emptyAlertmanagerDraft(),
      alertmanager_url: "http://alertmanager.example.com:9093",
      prometheus_url: "http://prometheus.example.com:9090",
    };
    const success: PrometheusTestResult = {
      ok: true,
      prometheus_url: "http://prometheus.example.com:9090",
      version: "2.55.1",
      error: "",
    };
    const probe = vi.fn().mockResolvedValue(success);
    let state = prometheusTestReducer(PROMETHEUS_TEST_INITIAL_STATE, { type: "testStarted", testId: 1 });
    expect(state.testing).toBe(true);
    const action = await runPrometheusTest(
      probe,
      "http://prometheus.example.com:9090",
      "Could not reach Prometheus",
      1,
    );
    expect(probe).toHaveBeenCalledWith("http://prometheus.example.com:9090");
    state = prometheusTestReducer(state, action);
    expect(state).toMatchObject({ testing: false, error: "", result: success });
    expect(prometheusTestReducer(state, { type: "testFailed", message: "Stale", testId: 0 })).toBe(state);
    expect(prometheusTestReducer(state, { type: "urlEdited" })).toMatchObject({
      testing: false,
      error: "",
      result: null,
      testId: 2,
    });

    const html = renderToStaticMarkup(
      <SourceConfigFields
        draft={draft}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        testPrometheus={probe}
        prometheusTestInitialState={state}
      />,
    );
    expect(html).toContain('id="alertmanager-prometheus-url"');
    expect(html).toContain('placeholder="http://prometheus.example.com:9090"');
    expect(html).toContain("Connected to Prometheus");
    expect(html).toContain("2.55.1");
    expect(html).toContain("http://prometheus.example.com:9090");
    expect(html).toContain('role="status"');

    const errorHtml = renderToStaticMarkup(
      <SourceConfigFields
        draft={draft}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        testPrometheus={probe}
        prometheusTestInitialState={{ error: "Connection refused", testId: 1 }}
      />,
    );
    expect(errorHtml).toContain("Could not reach Prometheus");
    expect(errorHtml).toContain("Connection refused");
    expect(errorHtml).toContain('role="alert"');

    const httpsHtml = renderToStaticMarkup(
      <SourceConfigFields
        draft={{
          ...emptyAlertmanagerDraft(),
          alertmanager_url: "http://alertmanager.example.com:9093",
          prometheus_url: "https://prometheus.example.com:9090",
        }}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        errors={{ prometheus_url: "http_required" }}
        testPrometheus={probe}
      />,
    );
    expect(httpsHtml).toContain("Use an http:// address. Local services stay on your local cluster or LAN.");
    expect(httpsHtml).toContain('aria-invalid="true"');

    expect(
      await runPrometheusTest(
        vi.fn().mockResolvedValue({ ...success, ok: false, error: "Connection refused" }),
        draft.prometheus_url,
        "Fallback",
        2,
      ),
    ).toEqual({ type: "testFailed", message: "Connection refused", testId: 2 });
    expect(
      await runPrometheusTest(vi.fn().mockRejectedValue(new Error("Network down")), draft.prometheus_url, "Fallback", 3),
    ).toEqual({ type: "testFailed", message: "Network down", testId: 3 });
    expect(
      await runPrometheusTest(vi.fn().mockResolvedValue({ ...success, ok: false, error: "" }), draft.prometheus_url, "Fallback", 4),
    ).toEqual({ type: "testFailed", message: "Fallback", testId: 4 });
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

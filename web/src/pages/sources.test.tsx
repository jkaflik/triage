// @vitest-environment jsdom
import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeBlock, CodeEditor, tokenizeSql } from "@/components/code-editor";
import { tagSuggestions } from "@/components/forms";
import { IncidentClickHouseCard, IncidentClickHouseCardView } from "@/components/incident-clickhouse-card";
import { renderAttributeTemplate } from "@/lib/domain";
import {
  emptyAlertmanagerDraft,
  emptyClickHouseDraft,
  emptyCustomDraft,
  emptyFrigateDraft,
  isFrigateBaseUrlValue,
  type ClickHouseDraft,
} from "@/lib/source-config";
import type {
  ClickHouseIncidentContextResponse,
  ClickHousePreviewPayload,
  ClickHouseSchemaResult,
  ClickHouseTestInput,
  ClickHouseTestResult,
  FrigateDiscoverResult,
  Incident,
  MonitorPreviewResult,
  MqttDiscoverResult,
  PrometheusTestResult,
  SourceConfig,
  SourceHealth,
  SourceMonitor,
} from "@/lib/types";
import {
  CLICKHOUSE_TEST_INITIAL_STATE,
  FRIGATE_DISCOVERY_INITIAL_STATE,
  FRIGATE_MQTT_INITIAL_STATE,
  MONITOR_PREVIEW_INITIAL_STATE,
  PROMETHEUS_TEST_INITIAL_STATE,
  SOURCE_CHOICES,
  ClickHouseConfigFields,
  SourceConfigFields,
  SourceDetailPage,
  SourceMonitorEditor,
  SourceMonitorPage,
  SourceNewPage,
  SourcesPage,
  addDisarmedProfile,
  clickHouseTestReducer,
  emptySourceMonitorDraft,
  frigateDiscoveryReducer,
  frigateMqttReducer,
  frigateSampleIncident,
  insertTemplateVariable,
  isDisarmedProfile,
  monitorFieldErrors,
  monitorPreviewReducer,
  mqttPrefixSuggestions,
  mqttProfileValue,
  mqttSubscriptionPreview,
  mqttTopicPrefix,
  parseClickHousePreviewPayload,
  prometheusTestReducer,
  runClickHouseTest,
  runFrigateDiscovery,
  runFrigateMqttDiscovery,
  runMonitorPreview,
  runPrometheusTest,
  selectDiscoveredMqttTopic,
  selectMqttPrefix,
  sourceMonitorInputOf,
  sourceSupportsMonitors,
} from "./sources";

const monitorMocks = vi.hoisted(() => ({
  useSources: vi.fn(),
  useSourceHealth: vi.fn(),
  useSourceMonitors: vi.fn(),
  useSourceMonitor: vi.fn(),
  useCreateSourceMonitor: vi.fn(),
  useUpdateSourceMonitor: vi.fn(),
  useDeleteSourceMonitor: vi.fn(),
  usePreviewSourceMonitor: vi.fn(),
  useIncidentClickHouse: vi.fn(),
  useTestClickHouse: vi.fn(),
  useClickHouseSchema: vi.fn(),
}));

const apiMocks = vi.hoisted(() => ({
  query: vi.fn(),
  command: vi.fn(),
}));

vi.mock("@/lib/queries", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/queries")>();
  return { ...actual, ...monitorMocks };
});

vi.mock("@/lib/session", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/session")>();
  return {
    ...actual,
    useCan: () => true,
    useApi: () => ({ client: { query: apiMocks.query, command: apiMocks.command }, me: {}, demo: false }),
    useSession: () => ({ baseUrl: "https://triage.example.com" }),
  };
});

const emptyMutation = () => ({
  mutate: vi.fn(),
  mutateAsync: vi.fn().mockResolvedValue({}),
  isPending: false,
});

const mockSourcesList: SourceConfig[] = [
  {
    source_type: "clickhouse",
    source_id: "default",
    enabled: true,
    config_json: JSON.stringify({
      base_url: "http://clickhouse.example.com:8123",
      database: "observability",
      username: "triage",
      has_password: true,
      timeout_sec: 10,
      max_result_rows: 100,
    }),
    updated_at_ms: 1_700_000_000_000,
  },
];

const mockSourceHealthList: SourceHealth[] = [
  {
    source_type: "clickhouse",
    source_id: "default",
    healthy: true,
    status_message: "2 monitors active · 0 errors",
    last_signal_at_ms: 1_700_000_000_000,
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  monitorMocks.useSources.mockReturnValue({
    data: mockSourcesList,
    error: null,
    isPending: false,
    refetch: vi.fn(),
  });
  monitorMocks.useSourceHealth.mockReturnValue({
    data: mockSourceHealthList,
    error: null,
    isPending: false,
    refetch: vi.fn(),
  });
  monitorMocks.useSourceMonitors.mockReturnValue({
    data: [],
    error: null,
    isPending: false,
    refetch: vi.fn(),
  });
  monitorMocks.useSourceMonitor.mockReturnValue({
    data: undefined,
    error: null,
    isPending: false,
    refetch: vi.fn(),
  });
  monitorMocks.useCreateSourceMonitor.mockReturnValue(emptyMutation());
  monitorMocks.useUpdateSourceMonitor.mockReturnValue(emptyMutation());
  monitorMocks.useDeleteSourceMonitor.mockReturnValue(emptyMutation());
  monitorMocks.usePreviewSourceMonitor.mockReturnValue(emptyMutation());
  monitorMocks.useTestClickHouse.mockReturnValue(emptyMutation());
  monitorMocks.useClickHouseSchema.mockReturnValue({
    data: undefined,
    error: null,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  });
  monitorMocks.useIncidentClickHouse.mockReturnValue({
    data: undefined,
    error: null,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  });
  apiMocks.query.mockReset();
  apiMocks.command.mockReset();
});

afterEach(() => {
  cleanup();
});

if (typeof globalThis.ResizeObserver === "undefined") {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
}
if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = () => {};
}

function setSqlEditorValue(el: HTMLElement, sql: string) {
  const cmRoot = el.closest<HTMLElement>(".cm-editor") ?? el;
  const view = EditorView.findFromDOM(cmRoot);
  if (view) {
    act(() => {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: sql } });
    });
  } else {
    fireEvent.change(el, { target: { value: sql } });
  }
}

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

function ClickHouseConnectionHarness({
  probe,
  initial,
  savedBaseUrl,
}: {
  probe: (input: ClickHouseTestInput) => Promise<ClickHouseTestResult>;
  initial?: Partial<ClickHouseDraft>;
  savedBaseUrl?: string;
}) {
  const [draft, setDraft] = useState<ClickHouseDraft>(() => ({ ...emptyClickHouseDraft(), ...initial }));
  return (
    <SourceConfigFields
      draft={draft}
      onChange={(next) => {
        if (next.kind === "clickhouse") setDraft(next);
      }}
      webhookBaseUrl="https://triage.example.com"
      testClickHouse={probe}
      sourceId="default"
      savedBaseUrl={savedBaseUrl}
    />
  );
}

function TestWrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function makeSourceMonitor(over: Partial<SourceMonitor> = {}): SourceMonitor {
  const spec = JSON.stringify({
    sql: "SELECT service, error_rate FROM observability.http_requests",
    database_override: "",
    eval_mode: "threshold",
    threshold_op: ">",
    threshold_value: 5,
    value_column: "error_rate",
    severity_column: "",
    correlation_columns: ["service"],
  });
  return {
    id: "http_5xx_spike",
    source_type: "clickhouse",
    source_id: "default",
    name: "HTTP 5xx rate above 5%",
    enabled: true,
    interval_sec: 60,
    for_consecutive: 2,
    clear_after_misses: 2,
    severity: "High",
    title_template: "{{service}} HTTP 5xx rate is {{error_rate}}%",
    summary_template: "{{service}} is returning 5xx errors.",
    static_attributes: { team: "platform" },
    spec_json: spec,
    updated_at_ms: 0,
    active_alerts: 1,
    last_run_at_ms: Date.now() - 30_000,
    last_ok_at_ms: Date.now() - 30_000,
    last_duration_ms: 42,
    last_match_count: 3,
    last_error: "",
    ...over,
  };
}

function makePreviewPayload(over: Partial<ClickHousePreviewPayload> = {}): ClickHousePreviewPayload {
  return {
    database: "observability",
    row_count: 2,
    total_rows: 2,
    columns: [
      { name: "service", type: "String" },
      { name: "errors", type: "UInt64" },
    ],
    rows: [
      ["checkout", "12"],
      ["payments", "3"],
    ],
    ...over,
  };
}

function makePreviewResult(over: Partial<MonitorPreviewResult> = {}): MonitorPreviewResult {
  return {
    ok: true,
    source_type: "clickhouse",
    duration_ms: 36,
    would_fire: true,
    match_count: 2,
    truncated: false,
    sample_signals: [
      {
        correlation_key: "mon:clickhouse:default:preview:service=checkout",
        severity: "High",
        title: "checkout errors",
        summary: "12 errors in the last minute",
        attributes: { service: "checkout", errors: "12" },
      },
    ],
    result_json: JSON.stringify(makePreviewPayload()),
    error: "",
    ...over,
  };
}

describe("CodeEditor and SQL highlighting", () => {
  it("tokenizes ClickHouse SQL losslessly and triggers Cmd/Ctrl+Enter shortcut", async () => {
    const sql = "-- comment\nSELECT count() AS n FROM observability.http_requests WHERE service = 'api' AND n >= 5";
    const tokens = tokenizeSql(sql);
    expect(tokens.map((t) => t.value).join("")).toBe(sql);
    expect(tokens.some((t) => t.kind === "comment")).toBe(true);
    expect(tokens.some((t) => t.kind === "keyword" && t.value === "SELECT")).toBe(true);
    expect(tokens.some((t) => t.kind === "function" && t.value === "count")).toBe(true);
    expect(tokens.some((t) => t.kind === "string" && t.value === "'api'")).toBe(true);
    expect(tokens.some((t) => t.kind === "number" && t.value === "5")).toBe(true);

    const onChange = vi.fn();
    const onRunShortcut = vi.fn();
    render(
      <CodeEditor
        id="test-sql"
        language="sql"
        value="SELECT 1"
        onChange={onChange}
        onRunShortcut={onRunShortcut}
      />,
    );
    await waitFor(() => expect(document.querySelector('[data-engine="codemirror"]')).toBeTruthy());
    const editor = screen.getByRole("textbox");

    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true });
    expect(onRunShortcut).toHaveBeenCalledTimes(1);
    setSqlEditorValue(editor, "SELECT 2");
    expect(onChange).toHaveBeenCalledWith("SELECT 2");
  });

  it("renders CodeBlock with showLineNumbers using non-wrapping whitespace-pre", () => {
    const html = renderToStaticMarkup(
      <CodeBlock code={"SELECT 1\nSELECT 2"} language="sql" showLineNumbers />,
    );
    expect(html).toContain("whitespace-pre");
    expect(html).not.toContain("whitespace-pre-wrap");
  });
});

describe("ClickHouse source and full-page monitor editor", () => {
  it("renders ClickHouse connection fields and lists the ClickHouse source kind", () => {
    expect(SOURCE_CHOICES.map((choice) => choice.kind)).toEqual(["alertmanager", "frigate", "clickhouse", "custom"]);
    expect(sourceSupportsMonitors("clickhouse")).toBe(true);
    expect(sourceSupportsMonitors("alertmanager")).toBe(false);
    expect(sourceSupportsMonitors("frigate")).toBe(false);

    const html = renderToStaticMarkup(
      <SourceConfigFields
        draft={{
          ...emptyClickHouseDraft(),
          base_url: "http://clickhouse.example.com:8123",
          database: "observability",
          username: "triage",
          has_password: true,
        }}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
      />,
    );
    expect(html).toContain("ClickHouse URL");
    expect(html).toContain('placeholder="http://clickhouse.example.com:8123"');
    expect(html).toContain("Test connection");
    expect(html).toContain("Database");
    expect(html).toContain('value="observability"');
    expect(html).toContain("Username");
    expect(html).toContain('value="triage"');
    expect(html).toContain("Password");
    expect(html).toContain('type="password"');
    expect(html).toContain("A password is saved. Leave empty to keep it unchanged.");
    expect(html).toContain("Clear saved password");
    expect(html).toContain("Query timeout (seconds)");
    expect(html).toContain("Maximum result rows");
    expect(html).toContain("HTTP or HTTPS address of your ClickHouse server");
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("config_json");
  });

  it("edits ClickHouse connection fields and tests the connection with saved password semantics", async () => {
    const success: ClickHouseTestResult = {
      ok: true,
      base_url: "http://clickhouse.example.com:8123",
      version: "24.8.1.2684",
      database: "observability",
      duration_ms: 18,
      error: "",
    };
    const probe = vi.fn().mockResolvedValue(success);
    render(
      <ClickHouseConnectionHarness
        probe={probe}
        savedBaseUrl="http://clickhouse.example.com:8123"
        initial={{
          base_url: "http://clickhouse.example.com:8123",
          database: "observability",
          username: "triage",
          has_password: true,
        }}
      />,
    );
    expect((screen.getByRole("button", { name: "Test connection" }) as HTMLButtonElement).disabled).toBe(false);

    fireEvent.change(screen.getByLabelText("Maximum result rows"), { target: { value: "50" } });
    expect((screen.getByLabelText("Maximum result rows") as HTMLInputElement).value).toBe("50");

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Connected to ClickHouse")).toBeTruthy();
    expect(probe).toHaveBeenCalledWith({
      base_url: "http://clickhouse.example.com:8123",
      database: "observability",
      username: "triage",
      timeout_sec: 10,
      use_saved_password: true,
      source_id: "default",
    });
    expect(screen.getByText("ClickHouse 24.8.1.2684 · observability · 18 ms")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear saved password" }));
    expect(screen.getByText("Remove the stored password and connect without one.")).toBeTruthy();
    expect((screen.getByLabelText("Password") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByText("Connected to ClickHouse")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    expect(probe).toHaveBeenLastCalledWith({
      base_url: "http://clickhouse.example.com:8123",
      database: "observability",
      username: "triage",
      timeout_sec: 10,
    });

    fireEvent.change(screen.getByLabelText("ClickHouse URL"), { target: { value: "ftp://clickhouse.example.com" } });
    expect(screen.queryByText("Connected to ClickHouse")).toBeNull();
    expect((screen.getByRole("button", { name: "Test connection" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("only reuses the saved ClickHouse password for its saved endpoint", async () => {
    const success: ClickHouseTestResult = {
      ok: true,
      base_url: "http://clickhouse.example.com:8123",
      version: "24.8.1.2684",
      database: "observability",
      duration_ms: 18,
      error: "",
    };
    const probe = vi.fn().mockResolvedValue(success);
    const note = "Changing the endpoint requires entering a new password or clearing the saved password.";
    render(
      <ClickHouseConnectionHarness
        probe={probe}
        savedBaseUrl="http://clickhouse.example.com:8123/"
        initial={{
          base_url: "http://clickhouse.example.com:8123",
          database: "observability",
          username: "triage",
          has_password: true,
        }}
      />,
    );
    expect(screen.queryByText(note)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
    expect(probe).toHaveBeenLastCalledWith({
      base_url: "http://clickhouse.example.com:8123",
      database: "observability",
      username: "triage",
      timeout_sec: 10,
      use_saved_password: true,
      source_id: "default",
    });
    await screen.findByText("Connected to ClickHouse");

    fireEvent.change(screen.getByLabelText("ClickHouse URL"), {
      target: { value: "http://clickhouse-other.example.com:8123" },
    });
    expect(screen.getByText(note)).toBeTruthy();
    expect(screen.queryByText("Connected to ClickHouse")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
    const changedInput = probe.mock.calls[1]![0] as ClickHouseTestInput;
    expect(changedInput).toEqual({
      base_url: "http://clickhouse-other.example.com:8123",
      database: "observability",
      username: "triage",
      timeout_sec: 10,
    });
    expect(changedInput.use_saved_password).not.toBe(true);
    expect(changedInput.source_id).toBeUndefined();

    fireEvent.change(screen.getByLabelText("ClickHouse URL"), {
      target: { value: "http://clickhouse.example.com:8123///" },
    });
    expect(screen.queryByText(note)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    await waitFor(() => expect(probe).toHaveBeenCalledTimes(3));
    expect(probe).toHaveBeenLastCalledWith({
      base_url: "http://clickhouse.example.com:8123///",
      database: "observability",
      username: "triage",
      timeout_sec: 10,
      use_saved_password: true,
      source_id: "default",
    });
  });

  it("shows ClickHouse test failures inline and ignores stale results", async () => {
    const success: ClickHouseTestResult = {
      ok: true,
      base_url: "http://clickhouse.example.com:8123",
      version: "24.8.1.2684",
      database: "observability",
      duration_ms: 18,
      error: "",
    };
    let state = clickHouseTestReducer(CLICKHOUSE_TEST_INITIAL_STATE, { type: "testStarted", testId: 1 });
    expect(state.testing).toBe(true);
    const answered = await runClickHouseTest(
      vi.fn().mockResolvedValue(success),
      { base_url: "http://clickhouse.example.com:8123" },
      "Could not reach ClickHouse",
      1,
    );
    state = clickHouseTestReducer(state, answered);
    expect(state).toMatchObject({ testing: false, error: "", result: success });
    expect(clickHouseTestReducer(state, { type: "testFailed", message: "Stale", testId: 0 })).toBe(state);
    expect(clickHouseTestReducer(state, { type: "connectionEdited" })).toMatchObject({
      testId: 2,
      testing: false,
      error: "",
      result: null,
    });
    expect(
      await runClickHouseTest(
        vi.fn().mockResolvedValue({ ...success, ok: false, error: "Connection refused" }),
        { base_url: "http://clickhouse.example.com:8123" },
        "Fallback",
        2,
      ),
    ).toEqual({ type: "testFailed", message: "Connection refused", testId: 2 });
    expect(
      await runClickHouseTest(
        vi.fn().mockRejectedValue(new Error("Network down")),
        { base_url: "http://clickhouse.example.com:8123" },
        "Fallback",
        3,
      ),
    ).toEqual({ type: "testFailed", message: "Network down", testId: 3 });
    expect(
      await runClickHouseTest(
        vi.fn().mockResolvedValue({ ...success, ok: false, error: "" }),
        { base_url: "http://clickhouse.example.com:8123" },
        "Fallback",
        4,
      ),
    ).toEqual({ type: "testFailed", message: "Fallback", testId: 4 });

    const html = renderToStaticMarkup(
      <SourceConfigFields
        draft={{ ...emptyClickHouseDraft(), base_url: "http://clickhouse.example.com:8123" }}
        onChange={() => {}}
        webhookBaseUrl="https://triage.example.com"
        clickHouseTestInitialState={{ error: "Connection refused", testId: 1 }}
      />,
    );
    expect(html).toContain("Could not reach ClickHouse");
    expect(html).toContain("Connection refused");
    expect(html).toContain('role="alert"');
  });

  it("renders a clean /sources list without monitors below and links to detail/new pages", () => {
    monitorMocks.useSourceMonitors.mockReturnValue({
      data: [makeSourceMonitor()],
      error: null,
      isPending: false,
      refetch: vi.fn(),
    });
    render(
      <TestWrapper>
        <SourcesPage />
      </TestWrapper>,
    );
    expect(screen.getByText("ClickHouse")).toBeTruthy();
    expect(screen.getByText(/2 monitors active · 0 errors/)).toBeTruthy();
    expect(screen.queryByText("HTTP 5xx rate above 5%")).toBeNull();
    expect(screen.queryByText("SQL query rules")).toBeNull();
    const addLink = screen.getByRole("link", { name: "Add source" });
    expect(addLink.getAttribute("href")).toBe("/sources/new");
    const rowLink = screen.getByRole("link", { name: /ClickHouse/ });
    expect(rowLink.getAttribute("href")).toBe("/sources/clickhouse/default");
  });

  it("renders full-page ClickHouse SourceDetailPage with Monitors and Connection tabs", async () => {
    const monitors: SourceMonitor[] = [
      makeSourceMonitor(),
      makeSourceMonitor({
        id: "failed-jobs",
        name: "Failed batch jobs",
        enabled: false,
        interval_sec: 300,
        severity: "Warning",
        active_alerts: 0,
        last_run_at_ms: 0,
        last_ok_at_ms: 0,
        last_duration_ms: 0,
        last_error: "ClickHouse HTTP status 500",
        spec_json: JSON.stringify({
          sql: "SELECT job FROM jobs WHERE status = 'failed'",
          database_override: "",
          eval_mode: "rows",
          threshold_op: ">",
          threshold_value: 0,
          value_column: "",
          severity_column: "",
          correlation_columns: [],
        }),
      }),
    ];
    const updateMutate = vi.fn();
    const deleteMutate = vi.fn();
    monitorMocks.useSourceMonitors.mockReturnValue({
      data: monitors,
      error: null,
      isPending: false,
      refetch: vi.fn(),
    });
    monitorMocks.useUpdateSourceMonitor.mockReturnValue({
      mutate: updateMutate,
      mutateAsync: vi.fn().mockResolvedValue({}),
      isPending: false,
    });
    monitorMocks.useDeleteSourceMonitor.mockReturnValue({
      mutate: deleteMutate,
      mutateAsync: vi.fn().mockResolvedValue({}),
      isPending: false,
    });

    render(
      <TestWrapper>
        <SourceDetailPage sourceType="clickhouse" sourceId="default" />
      </TestWrapper>,
    );

    expect(screen.getByRole("tab", { name: /Monitors/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("HTTP 5xx rate above 5%")).toBeTruthy();
    expect(screen.getByText("Failed batch jobs")).toBeTruthy();
    expect(screen.getByText("Threshold > 5 · error_rate")).toBeTruthy();
    expect(screen.getByText("Every row")).toBeTruthy();
    expect(screen.getByText("1 active")).toBeTruthy();
    expect(screen.getByText("Disabled")).toBeTruthy();
    expect(screen.getByText("Every 60 s")).toBeTruthy();
    expect(screen.getByText("Every 300 s")).toBeTruthy();
    expect(screen.getByText("Never run")).toBeTruthy();
    expect(screen.getByText("ClickHouse HTTP status 500")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Add monitor" }).getAttribute("href")).toBe(
      "/sources/clickhouse/default/monitors/new",
    );
    expect(screen.getByRole("link", { name: /HTTP 5xx rate above 5%/ }).getAttribute("href")).toBe(
      "/sources/clickhouse/default/monitors/http_5xx_spike",
    );

    // Toggle second monitor (switches[0] is source enabled, switches[1] is monitor 1, switches[2] is monitor 2).
    const switches = screen.getAllByRole("switch");
    fireEvent.click(switches[2]!);
    expect(updateMutate).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "failed-jobs",
        name: "Failed batch jobs",
        enabled: true,
      }),
      expect.any(Object),
    );

    // Switch to Connection tab and verify saved password semantics & Test connection button.
    fireEvent.click(screen.getByRole("tab", { name: "Connection" }));
    expect(screen.getByLabelText("ClickHouse URL")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Test connection" })).toBeTruthy();
    expect(screen.getByText("A password is saved. Leave empty to keep it unchanged.")).toBeTruthy();
  });

  it("creates a monitor in rows mode with syntax-highlighted SQL and rich live preview", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const sql = "SELECT service, count() AS errors FROM observability.http_requests GROUP BY service";
    const preview = vi.fn().mockResolvedValue(makePreviewResult());

    render(
      <SourceMonitorEditor
        sourceType="clickhouse"
        sourceId="default"
        initial={null}
        save={save}
        preview={preview}
      />,
    );

    expect(screen.getByText("New monitor")).toBeTruthy();
    expect(screen.getByText("Live preview")).toBeTruthy();
    expect(screen.getByText("⌘↵ to run")).toBeTruthy();
    expect(screen.queryByText("Operator")).toBeNull();
    expect(screen.getByRole("radio", { name: /Every row/ }).getAttribute("aria-checked")).toBe("true");

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "HTTP errors" } });
    expect((screen.getByLabelText("Query id") as HTMLInputElement).value).toBe("http-errors");
    expect(screen.getByText("Enter a SQL query to preview.")).toBeTruthy();
    setSqlEditorValue(screen.getByLabelText("SQL query"), sql);
    expect(screen.queryByText("Enter a SQL query to preview.")).toBeNull();

    // Run preview via button.
    fireEvent.click(screen.getByRole("button", { name: "Run preview" }));
    expect(await screen.findByText("Would fire (2)")).toBeTruthy();
    expect(preview).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "http-errors",
        name: "HTTP errors",
        severity: "High",
        spec_json: expect.stringContaining(sql),
      }),
    );
    expect(screen.getAllByText("observability").length).toBeGreaterThan(0);
    expect(screen.getByText("2 rows")).toBeTruthy();
    expect(screen.getByText("36 ms")).toBeTruthy();
    expect(screen.getByText("checkout errors")).toBeTruthy();
    expect(screen.getByText("mon:clickhouse:default:preview:service=checkout")).toBeTruthy();
    expect(screen.getByText("checkout")).toBeTruthy();
    expect(screen.getByText("12")).toBeTruthy();
    expect(screen.getAllByText("String").length).toBeGreaterThan(0);

    // Editing SQL with auto-preview OFF shows stale notice instead of wiping results.
    setSqlEditorValue(screen.getByLabelText("SQL query"), `${sql} LIMIT 10`);
    expect(screen.getByText("Inputs changed since the last preview. Run preview to refresh.")).toBeTruthy();
    expect(screen.getByText("checkout errors")).toBeTruthy();

    fireEvent.click(screen.getAllByRole("button", { name: "Save monitor" })[0]!);
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "http-errors",
          name: "HTTP errors",
          enabled: true,
          spec_json: expect.stringContaining("LIMIT 10"),
        }),
        true,
      ),
    );
  });

  it("edits a monitor in threshold mode, auto-runs live preview on load and handles truncation", async () => {
    const save = vi.fn().mockResolvedValue(undefined);
    const preview = vi.fn().mockResolvedValue(
      makePreviewResult({
        would_fire: false,
        match_count: 0,
        truncated: true,
        duration_ms: 24,
        sample_signals: [],
        result_json: JSON.stringify(
          makePreviewPayload({
            row_count: 10,
            total_rows: 10,
            columns: [
              { name: "service", type: "String" },
              { name: "error_rate", type: "Float64" },
            ],
            rows: [["payments", "6.4"]],
          }),
        ),
      }),
    );

    render(
      <SourceMonitorEditor
        sourceType="clickhouse"
        sourceId="default"
        initial={makeSourceMonitor()}
        save={save}
        preview={preview}
      />,
    );

    // Auto-runs preview on mount for existing monitor.
    expect(await screen.findByText("Would not fire")).toBeTruthy();
    expect(preview).toHaveBeenCalledTimes(1);
    expect((screen.getByLabelText("Query id") as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole("radio", { name: /Threshold/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("Operator")).toBeTruthy();
    expect((screen.getByLabelText("Threshold value") as HTMLInputElement).value).toBe("5");
    expect((screen.getByLabelText("Value column") as HTMLInputElement).value).toBe("error_rate");
    expect(screen.getByText("Results were truncated to 1 rows.")).toBeTruthy();
    expect(screen.getByText("No signals would be created.")).toBeTruthy();
    expect(screen.getByText("payments")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Threshold value"), { target: { value: "10" } });
    fireEvent.click(screen.getByRole("button", { name: "Run preview" }));
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));

    fireEvent.click(screen.getAllByRole("button", { name: "Save monitor" })[0]!);
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "http_5xx_spike",
          spec_json: expect.stringContaining('"threshold_value":10'),
        }),
        false,
      ),
    );
  });

  it("renders SourceMonitorPage for edit route using useSourceMonitor", async () => {
    const monitor = makeSourceMonitor();
    monitorMocks.useSourceMonitor.mockReturnValue({
      data: monitor,
      error: null,
      isPending: false,
      refetch: vi.fn(),
    });
    const previewMutateAsync = vi.fn().mockResolvedValue(makePreviewResult());
    monitorMocks.usePreviewSourceMonitor.mockReturnValue({
      mutate: vi.fn(),
      mutateAsync: previewMutateAsync,
      isPending: false,
    });

    render(
      <TestWrapper>
        <SourceMonitorPage sourceType="clickhouse" sourceId="default" monitorId="http_5xx_spike" />
      </TestWrapper>,
    );
    expect(await screen.findByText("HTTP 5xx rate above 5%")).toBeTruthy();
    expect(screen.getByRole("link", { name: /ClickHouse/ }).getAttribute("href")).toBe("/sources/clickhouse/default");
    await waitFor(() => expect(previewMutateAsync).toHaveBeenCalledTimes(1));
  });

  it("validates monitor drafts, parses preview payloads and guards stale preview responses", async () => {
    const empty = emptySourceMonitorDraft();
    expect(monitorFieldErrors(empty, "clickhouse", true)).toMatchObject({
      name: "errorNameRequired",
      id: "errorIdRequired",
      sql: "errorSqlRequired",
    });
    expect(
      monitorFieldErrors(
        {
          ...empty,
          name: "Bad",
          id: "bad id!",
          interval_sec: 9,
          clickhouse: { ...empty.clickhouse, sql: "SELECT 1" },
        },
        "clickhouse",
        true,
      ),
    ).toMatchObject({ id: "errorIdInvalid", interval_sec: "errorIntervalInvalid" });
    for (const reserved of ["new", "NEW", "preview", "Preview"]) {
      expect(
        monitorFieldErrors(
          {
            ...empty,
            name: "Reserved",
            id: reserved,
            interval_sec: 10,
            clickhouse: { ...empty.clickhouse, sql: "SELECT 1" },
          },
          "clickhouse",
          true,
        ),
      ).toMatchObject({ id: "errorIdInvalid" });
      expect(
        monitorFieldErrors(
          {
            ...empty,
            name: "Reserved",
            id: reserved,
            interval_sec: 10,
            clickhouse: { ...empty.clickhouse, sql: "SELECT 1" },
          },
          "clickhouse",
          true,
        ).interval_sec,
      ).toBeUndefined();
    }
    expect(
      monitorFieldErrors(
        {
          ...empty,
          name: "Underscore ok",
          id: "http_5xx_spike",
          clickhouse: { ...empty.clickhouse, sql: "SELECT 1", eval_mode: "threshold", threshold_value: Number.NaN },
        },
        "clickhouse",
        true,
      ),
    ).toMatchObject({ threshold_value: "errorThresholdInvalid" });
    expect(
      monitorFieldErrors(
        { ...empty, name: "Ok", id: "http_5xx_spike", clickhouse: { ...empty.clickhouse, sql: "SELECT 1" } },
        "clickhouse",
        false,
      ),
    ).toEqual({});

    expect(
      sourceMonitorInputOf(
        {
          ...empty,
          id: "errors",
          name: "  Errors  ",
          interval_sec: 60.4,
          static_attributes: [
            { key: "team", value: " platform " },
            { key: "", value: "ignored" },
          ],
          clickhouse: {
            ...empty.clickhouse,
            sql: " SELECT 1 ",
            correlation_columns: [" service ", "service", ""],
          },
        },
        "clickhouse",
      ),
    ).toMatchObject({
      id: "errors",
      name: "Errors",
      interval_sec: 60,
      static_attributes: { team: "platform" },
    });

    expect(parseClickHousePreviewPayload("not-json")).toBeNull();
    expect(parseClickHousePreviewPayload(JSON.stringify(makePreviewPayload()))).toMatchObject({
      database: "observability",
      row_count: 2,
    });

    const result = makePreviewResult({ would_fire: false, match_count: 0, sample_signals: [] });
    const started = monitorPreviewReducer(MONITOR_PREVIEW_INITIAL_STATE, { type: "started", requestId: 2 });
    expect(started.running).toBe(true);
    expect(
      await runMonitorPreview(
        vi.fn().mockResolvedValue({ ...result, ok: false, error: "" }),
        { spec_json: "{}" },
        "Preview failed",
        2,
        "sig-2",
      ),
    ).toEqual({ type: "failed", message: "Preview failed", requestId: 2, signature: "sig-2" });
    const failed = monitorPreviewReducer(started, {
      type: "failed",
      message: "Preview failed",
      requestId: 2,
      signature: "sig-2",
    });
    expect(failed).toMatchObject({ running: false, result: null, error: "Preview failed" });
    expect(monitorPreviewReducer(failed, { type: "succeeded", result, requestId: 1, signature: "sig-1" })).toBe(failed);
    const succeeded = monitorPreviewReducer(
      monitorPreviewReducer(failed, { type: "started", requestId: 3 }),
      { type: "succeeded", result, requestId: 3, signature: "sig-3" },
    );
    expect(monitorPreviewReducer(succeeded, { type: "edited" })).toMatchObject({
      running: false,
      result,
      signature: "sig-3",
      requestId: 4,
    });
  });

  it("renders the ClickHouse incident context card and runs a one-shot live refresh", async () => {
    const now = Date.now();
    const snapshot: ClickHouseIncidentContextResponse = {
      incident_id: "inc_ch",
      source_id: "default",
      query_id: "http-5xx-rate",
      query_name: "HTTP 5xx rate above 5%",
      database: "observability",
      sql: "SELECT service, error_rate FROM observability.http_requests",
      eval_mode: "threshold",
      threshold_op: ">",
      threshold_value: 5,
      value_column: "error_rate",
      mode: "snapshot",
      fetched_at_ms: now - 60_000,
      duration_ms: 42,
      row_count: 25,
      truncated: true,
      columns: [
        { name: "service", type: "String" },
        { name: "error_rate", type: "Float64" },
      ],
      rows: [
        ["checkout", "8.4"],
        ["payments", "6.1"],
      ],
      error: "",
    };
    const live: ClickHouseIncidentContextResponse = {
      ...snapshot,
      mode: "live",
      fetched_at_ms: now,
      duration_ms: 21,
      truncated: false,
      rows: [
        ["checkout", "9.1"],
        ["payments", "6.4"],
      ],
    };
    monitorMocks.useIncidentClickHouse.mockReturnValue({
      data: snapshot,
      error: null,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    });
    apiMocks.query.mockResolvedValue(live);
    const incident: Incident = {
      id: "inc_ch",
      source_type: "clickhouse",
      source_id: "default",
      correlation_key: "mon:clickhouse:default:http-5xx-rate:service=checkout",
      title: "checkout HTTP 5xx rate is 8.4%",
      summary: "checkout is returning 5xx errors.",
      severity: "High",
      status: "New",
      activity_state: "Live",
      requires_ack: true,
      is_test: false,
      dry_run: false,
      time_scale: 1,
      attributes: {},
      evidence_refs: [],
      signal_count: 1,
      created_at_ms: now,
      updated_at_ms: now,
      last_signal_at_ms: now,
    };
    const view = render(<IncidentClickHouseCard incident={incident} />);
    expect(monitorMocks.useIncidentClickHouse).toHaveBeenCalledWith("inc_ch", false, true);
    expect(screen.getByText("HTTP 5xx rate above 5%")).toBeTruthy();
    expect(screen.getByText("observability")).toBeTruthy();
    expect(screen.getByText("Snapshot")).toBeTruthy();
    expect(screen.getByText("Truncated")).toBeTruthy();
    expect(screen.getByText("Results are truncated to 2 rows.")).toBeTruthy();
    expect(screen.getByText("checkout")).toBeTruthy();
    expect(screen.getByText("8.4")).toBeTruthy();
    expect(document.querySelector("[data-clickhouse-sql]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show SQL query" }));
    expect(document.querySelector("[data-clickhouse-sql]")?.textContent).toBe(
      "SELECT service, error_rate FROM observability.http_requests",
    );
    expect(apiMocks.query).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Refresh live" }));
    await waitFor(() =>
      expect(apiMocks.query).toHaveBeenCalledWith("/api/incidents/inc_ch/clickhouse?refresh=1"),
    );
    expect(apiMocks.query).toHaveBeenCalledTimes(1);
    expect(monitorMocks.useIncidentClickHouse).toHaveBeenLastCalledWith("inc_ch", false, true);
    expect(await screen.findByText("Live")).toBeTruthy();
    expect(screen.getByText("9.1")).toBeTruthy();
    expect(screen.queryByText("Truncated")).toBeNull();

    // Background snapshot refetches (SSE invalidations) must never re-run live SQL.
    monitorMocks.useIncidentClickHouse.mockReturnValue({
      data: {
        ...snapshot,
        rows: [
          ["checkout", "7.7"],
          ["payments", "6.1"],
        ],
      },
      error: null,
      isError: false,
      isFetching: false,
      refetch: vi.fn(),
    });
    view.rerender(<IncidentClickHouseCard incident={incident} />);
    expect(apiMocks.query).toHaveBeenCalledTimes(1);
    expect(monitorMocks.useIncidentClickHouse).toHaveBeenLastCalledWith("inc_ch", false, true);
    expect(screen.getByText("Live")).toBeTruthy();
    expect(screen.getByText("9.1")).toBeTruthy();

    // A different incident starts from its own snapshot.
    view.rerender(<IncidentClickHouseCard incident={{ ...incident, id: "inc_other" }} />);
    expect(monitorMocks.useIncidentClickHouse).toHaveBeenLastCalledWith("inc_other", false, true);
    expect(screen.getByText("Snapshot")).toBeTruthy();
    expect(screen.queryByText("Live")).toBeNull();

    const errorHtml = renderToStaticMarkup(
      <IncidentClickHouseCardView
        data={{ ...snapshot, fetched_at_ms: 0, row_count: 0, truncated: false, rows: [], error: "ClickHouse timed out" }}
        onRefresh={() => {}}
      />,
    );
    expect(errorHtml).toContain("ClickHouse query failed");
    expect(errorHtml).toContain("ClickHouse timed out");
    expect(errorHtml).toContain('role="alert"');
  });

  it("allows entering a custom source_id when creating a ClickHouse source", async () => {
    apiMocks.command.mockResolvedValue({
      source_type: "clickhouse",
      source_id: "analytics",
      enabled: true,
      config_json: "{}",
      updated_at_ms: 1_700_000_000_000,
    });
    render(
      <TestWrapper>
        <SourceNewPage />
      </TestWrapper>,
    );

    fireEvent.click(screen.getByRole("button", { name: /ClickHouse/ }));
    const idInput = screen.getByLabelText("Source name") as HTMLInputElement;
    expect(idInput.value).toBe("default");
    fireEvent.change(idInput, { target: { value: "analytics" } });
    fireEvent.change(screen.getByLabelText("ClickHouse URL"), {
      target: { value: "https://analytics.example.com:8443" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Save|Create|Add source/i }));

    await waitFor(() =>
      expect(apiMocks.command).toHaveBeenCalledWith(
        "PUT",
        "/api/sources/clickhouse/analytics/config",
        expect.objectContaining({
          enabled: true,
          config_json: expect.stringContaining("https://analytics.example.com:8443"),
        }),
      ),
    );
  });

  it("keeps auto-preview debounce running across parent re-renders and shows stale notice", async () => {
    vi.useFakeTimers();
    try {
      const preview = vi.fn().mockResolvedValue(makePreviewResult());
      const save = vi.fn().mockResolvedValue(undefined);
      const initial = makeSourceMonitor();
      const view = render(
        <SourceMonitorEditor
          sourceType="clickhouse"
          sourceId="default"
          initial={initial}
          save={save}
          preview={(input) => preview(input)}
          defaultAutoPreview
          previewInitialState={{
            result: makePreviewResult(),
            signature: JSON.stringify({
              id: initial.id,
              name: initial.name,
              severity: initial.severity,
              title_template: initial.title_template,
              summary_template: initial.summary_template,
              static_attributes: initial.static_attributes,
              spec_json: initial.spec_json,
            }),
          }}
        />,
      );

      expect(preview).not.toHaveBeenCalled();

      // Edit SQL while Auto-preview is ON: stale notice should appear during debounce window.
      setSqlEditorValue(
        screen.getByLabelText("SQL query"),
        "SELECT service FROM observability.http_requests LIMIT 5",
      );
      expect(screen.getByText("Inputs changed since the last preview. Run preview to refresh.")).toBeTruthy();

      // Re-render parent with a new inline preview callback halfway through the 800ms debounce.
      vi.advanceTimersByTime(400);
      view.rerender(
        <SourceMonitorEditor
          sourceType="clickhouse"
          sourceId="default"
          initial={initial}
          save={save}
          preview={(input) => preview(input)}
          defaultAutoPreview
        />,
      );
      expect(preview).not.toHaveBeenCalled();

      // Timer should still fire at 800ms total without having been cancelled.
      vi.advanceTimersByTime(400);
      expect(preview).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("populates DatabaseCombobox in ClickHouseConfigFields after testing connection and lets user pick a database", async () => {
    const probe = vi.fn().mockResolvedValue({
      ok: true,
      base_url: "http://clickhouse.example.com:8123",
      version: "24.8.1.2684",
      database: "default",
      databases: ["default", "observability", "analytics", "system"],
      duration_ms: 14,
      error: "",
    } satisfies ClickHouseTestResult);

    function NewClickHouseHarness() {
      const [draft, setDraft] = useState<ClickHouseDraft>(() => ({
        ...emptyClickHouseDraft(),
        base_url: "http://clickhouse.example.com:8123",
      }));
      return <ClickHouseConfigFields draft={draft} onChange={setDraft} testClickHouse={probe} />;
    }

    render(<NewClickHouseHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Test connection" }));
    expect(await screen.findByText("Connected to ClickHouse")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Choose database" }));
    expect(await screen.findByText("observability")).toBeTruthy();
    expect(screen.getByText("analytics")).toBeTruthy();
    expect(screen.getByText("System")).toBeTruthy();

    fireEvent.click(screen.getByRole("option", { name: /analytics/ }));
    expect((screen.getByLabelText("Database") as HTMLInputElement).value).toBe("analytics");

    // Reopening after picking a database still shows the discovered databases without re-testing.
    fireEvent.click(screen.getByRole("button", { name: "Choose database" }));
    expect(await screen.findByRole("option", { name: /observability/ })).toBeTruthy();
  });

  it("hides stale schema databases when ClickHouse base_url is edited to a new host", async () => {
    monitorMocks.useClickHouseSchema.mockReturnValue({
      data: {
        ok: true,
        source_id: "default",
        database: "observability",
        databases: ["old_host_db", "observability"],
        tables: [],
        functions: [],
        truncated: false,
        duration_ms: 5,
        error: "",
      } satisfies ClickHouseSchemaResult,
      error: null,
      isPending: false,
      isFetching: false,
      refetch: vi.fn(),
    });

    function EditClickHouseHarness() {
      const [draft, setDraft] = useState<ClickHouseDraft>(() => ({
        ...emptyClickHouseDraft(),
        base_url: "http://old-clickhouse.example.com:8123",
      }));
      return (
        <ClickHouseConfigFields
          draft={draft}
          onChange={setDraft}
          sourceId="default"
          savedBaseUrl="http://old-clickhouse.example.com:8123"
        />
      );
    }

    render(<EditClickHouseHarness />);
    fireEvent.click(screen.getByRole("button", { name: "Choose database" }));
    expect(await screen.findByRole("option", { name: /old_host_db/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose database" }));

    fireEvent.change(screen.getByLabelText("ClickHouse URL"), {
      target: { value: "http://new-clickhouse.example.com:8123" },
    });
    expect(monitorMocks.useClickHouseSchema).toHaveBeenLastCalledWith("default", undefined, false);

    fireEvent.click(screen.getByRole("button", { name: "Choose database" }));
    expect(screen.queryByRole("option", { name: /old_host_db/ })).toBeNull();
  });

  it("shows schema status and lets user select and clear database_override in SourceMonitorEditor", async () => {
    const schema: ClickHouseSchemaResult = {
      ok: true,
      source_id: "default",
      database: "observability",
      databases: ["default", "observability", "analytics", "system"],
      tables: [
        {
          name: "http_requests",
          engine: "MergeTree",
          columns: [
            { name: "service", type: "String" },
            { name: "status_code", type: "UInt16" },
          ],
        },
        {
          name: "jobs",
          engine: "MergeTree",
          columns: [{ name: "job_id", type: "String" }],
        },
      ],
      functions: ["countIf"],
      truncated: false,
      duration_ms: 9,
      error: "",
    };
    const save = vi.fn().mockResolvedValue(undefined);

    render(
      <SourceMonitorEditor
        sourceType="clickhouse"
        sourceId="default"
        initial={null}
        save={save}
        schema={schema}
      />,
    );

    expect(screen.getByText("2 tables · observability")).toBeTruthy();
    expect(screen.getByText("Ctrl+Space for SQL suggestions")).toBeTruthy();

    const dbInput = screen.getByLabelText("Database override") as HTMLInputElement;
    expect(dbInput.value).toBe("");
    expect(dbInput.placeholder).toBe("observability");

    fireEvent.click(screen.getByRole("button", { name: "Choose database" }));
    expect(await screen.findByRole("option", { name: /analytics/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /analytics/ }));
    expect(dbInput.value).toBe("analytics");

    fireEvent.click(screen.getByRole("button", { name: "Use source default" }));
    expect(dbInput.value).toBe("");
  });
});

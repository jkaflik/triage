import { describe, expect, it } from "vitest";
import { ApiClient } from "@/lib/http";
import type {
  Destination,
  DestinationTestResult,
  EscalationPath,
  FrigateCamerasResult,
  FrigateDiscoverResult,
  Incident,
  IntelligenceStatus,
  MikrotikProbeResult,
  MikrotikProvisionResult,
  MqttDiscoverResult,
  Principal,
  PromqlIncidentResponse,
  RoutingRule,
  SourceConfig,
  UserProfile,
} from "@/lib/types";
import { DemoServer, DemoTransport } from "./server";

const api = new ApiClient(new DemoTransport(), () => {});
const png = "data:image/png;base64,AAAA";

const smsConfig = {
  mode: "android_sms_gateway" as const,
  gateway_url: "http://192.0.2.50:8080",
  test_redirect_phone: "+15550199",
  test_prefix: "[TEST] ",
  auth_username: "triage",
  auth_secret: "secret-token",
  auth_header: "Authorization",
  from_number: "",
  device_path: "/dev/ttyUSB2",
  baud_rate: 115200,
};

describe("demo server profile and destination support", () => {
  it("reads and updates the current profile and exposes it on /api/auth/me and /api/profiles", async () => {
    const initial = await api.query<UserProfile>("/api/profile");
    expect(initial.actor).toBe("demo-operator");
    expect(initial.display_name).toBe("Demo Operator");

    const updated = await api.command<UserProfile>("PUT", "/api/profile", { display_name: "Demo Operator", avatar_data_url: png });
    expect(updated).toMatchObject({ display_name: "Demo Operator", avatar_data_url: png });
    expect((await api.query<Principal>("/api/auth/me")).profile).toMatchObject({ avatar_data_url: png });

    const profiles = await api.query<UserProfile[]>("/api/profiles");
    expect(profiles.some((p) => p.owner_key === "demo-operator" && p.avatar_data_url === png)).toBe(true);

    const cleared = await api.command<UserProfile>("PUT", "/api/profile", { clear_avatar: true });
    expect(cleared.avatar_data_url).toBe("");
    expect(cleared.display_name).toBe("Demo Operator");
    await expect(api.command("PUT", "/api/profile", { avatar_data_url: "data:image/svg+xml;base64,AAAA" })).rejects.toMatchObject({ status: 400 });
  });

  it("creates, edits, guards, tests and deletes an SMS destination", async () => {
    const seeded = await api.query<Destination[]>("/api/destinations");
    const primary = seeded.find((d) => d.id === "sms-primary");
    expect(primary).toMatchObject({ kind: "hardware_sms", effective_test_redirect_configured: true });

    const created = await api.command<Destination>("POST", "/api/destinations", {
      id: "sms-test-demo",
      kind: "hardware_sms",
      name: "Test gateway",
      enabled: true,
      sms: smsConfig,
    });
    expect(created).toMatchObject({ id: "sms-test-demo", name: "Test gateway", enabled: true, effective_test_redirect_configured: true });
    expect(created.sms).toMatchObject({ mode: "android_sms_gateway", has_auth_secret: true, auth_username: "triage" });
    expect("auth_secret" in created.sms).toBe(false);

    const result = await api.command<DestinationTestResult>("POST", "/api/destinations/sms-test-demo/test", {
      destination_id: "sms-test-demo",
      destination_phone: "+15550100",
      message: "Hello there",
    });
    expect(result).toMatchObject({
      destination_id: "sms-test-demo",
      mode: "android_sms_gateway",
      status: "Sent",
      error: "",
      plan: {
        destination_phone: "+15550199",
        original_phone: "+15550100",
        message: "[TEST] Hello there",
        redirected: true,
      },
    });

    // Changing credential context without a new secret or clear flag is rejected.
    await expect(
      api.command("PUT", "/api/destinations/sms-test-demo", {
        name: "Renamed gateway",
        enabled: true,
        sms: { ...smsConfig, auth_secret: undefined, gateway_url: "http://192.0.2.51:8080" },
      }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_input" });

    const updated = await api.command<Destination>("PUT", "/api/destinations/sms-test-demo", {
      name: "Renamed gateway",
      enabled: true,
      sms: { ...smsConfig, auth_secret: "new-secret", gateway_url: "http://192.0.2.51:8080" },
    });
    expect(updated).toMatchObject({ name: "Renamed gateway", enabled: true });
    expect(updated.sms).toMatchObject({ gateway_url: "http://192.0.2.51:8080", has_auth_secret: true });

    // Same credential context now preserves the saved secret when the secret is omitted.
    const disabled = await api.command<Destination>("PUT", "/api/destinations/sms-test-demo", {
      name: "Renamed gateway",
      enabled: false,
      sms: { ...smsConfig, auth_secret: undefined, gateway_url: "http://192.0.2.51:8080" },
    });
    expect(disabled).toMatchObject({ enabled: false });
    expect(disabled.sms.has_auth_secret).toBe(true);

    await expect(
      api.command("POST", "/api/destinations/sms-test-demo/test", { destination_phone: "+15550100", message: "Disabled" }),
    ).rejects.toMatchObject({ status: 400, code: "invalid_input" });

    const cleared = await api.command<Destination>("PUT", "/api/destinations/sms-test-demo", {
      name: "Renamed gateway",
      enabled: false,
      sms: { ...smsConfig, auth_secret: undefined, gateway_url: "http://192.0.2.51:8080", clear_auth_secret: true },
    });
    expect(cleared.sms.has_auth_secret).toBe(false);

    // A gateway referenced by an escalation path cannot be deleted.
    await expect(api.command("DELETE", "/api/destinations/sms-primary")).rejects.toMatchObject({
      status: 409,
      code: "conflict",
    });

    const removed = await api.command<{ deleted: boolean; id: string }>("DELETE", "/api/destinations/sms-test-demo");
    expect(removed).toEqual({ deleted: true, id: "sms-test-demo" });
    expect((await api.query<Destination[]>("/api/destinations")).some((d) => d.id === "sms-test-demo")).toBe(false);
  });

  it("serves demo MikroTik RouterOS probe and provisioning routes", async () => {
    const probe = await api.probe<MikrotikProbeResult>("/api/destinations/mikrotik/probe", {
      gateway_url: "http://192.0.2.1",
      auth_username: "triage-sms",
      auth_secret: "secret",
      modem_port: "lte2",
    });
    expect(probe).toMatchObject({
      ok: true,
      routeros_version: "7.16.2 (stable)",
      lte_ports: ["lte1"],
      sms_port: "lte1",
      suggested_port: "lte1",
      sms_receive_enabled: true,
      sms_polling_enabled: true,
    });
    expect(probe.warnings).toContain("sms_port_mismatch");
    await expect(
      api.probe("/api/destinations/mikrotik/probe", {
        gateway_url: "http://192.0.2.1?x=1",
        auth_username: "triage-sms",
        auth_secret: "secret",
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      api.probe("/api/destinations/mikrotik/probe", {
        gateway_url: "http://192.0.2.1",
        auth_username: "triage-sms",
        auth_secret: "",
      }),
    ).rejects.toMatchObject({ status: 400 });

    const provision = await api.probe<MikrotikProvisionResult>("/api/destinations/mikrotik/provision", {
      gateway_url: "http://192.0.2.1",
      admin_username: "admin",
      admin_password: "admin-pass",
      username: "triage-sms",
      password: "",
      group_name: "triage-sms",
      allowed_address: "192.0.2.10/32",
      modem_port: "lte1",
      configure_sms: true,
      enable_receive: true,
      enable_polling: true,
      auto_erase: false,
      overwrite: false,
    });
    expect(provision).toMatchObject({
      ok: true,
      username: "triage-sms",
      group_name: "triage-sms",
      password_generated: true,
      sms_configured: true,
      sms_polling_supported: true,
    });
    expect(provision.password).toMatch(/^demo-/);
    await expect(
      api.probe("/api/destinations/mikrotik/provision", {
        gateway_url: "http://192.0.2.1",
        admin_username: "admin",
        admin_password: "admin-pass",
        username: "admin",
        group_name: "triage-sms",
      }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      api.probe("/api/destinations/mikrotik/provision", {
        gateway_url: "http://192.0.2.1",
        admin_username: "admin",
        admin_password: "admin-pass",
        username: "triage-sms",
        group_name: "full",
      }),
    ).rejects.toMatchObject({ status: 400 });

    // A second run reports collisions; overwrite keeps the matching group and updates the user.
    const provisionBody = {
      gateway_url: "http://192.0.2.1",
      admin_username: "admin",
      admin_password: "admin-pass",
      username: "triage-sms",
      password: "",
      group_name: "triage-sms",
      allowed_address: "192.0.2.10/32",
      modem_port: "lte1",
      configure_sms: true,
      enable_receive: true,
      enable_polling: true,
      auto_erase: false,
      overwrite: false,
    };
    const groupCollision = await api.probe<MikrotikProvisionResult>(
      "/api/destinations/mikrotik/provision",
      provisionBody,
    );
    expect(groupCollision).toMatchObject({ ok: false, error_code: "group_exists", password: "" });
    const overwritten = await api.probe<MikrotikProvisionResult>("/api/destinations/mikrotik/provision", {
      ...provisionBody,
      overwrite: true,
    });
    expect(overwritten).toMatchObject({
      ok: true,
      group_created: false,
      user_created: false,
      user_updated: true,
      password_generated: true,
    });
    expect(overwritten.warnings).toContain("group_existing_unchanged");
    const otherRouter = await api.probe<MikrotikProvisionResult>("/api/destinations/mikrotik/provision", {
      ...provisionBody,
      gateway_url: "http://192.0.2.2",
    });
    expect(otherRouter).toMatchObject({ ok: true, group_created: true, user_created: true });
    const userCollision = await api.probe<MikrotikProvisionResult>("/api/destinations/mikrotik/provision", {
      ...provisionBody,
      group_name: "triage-sms-2",
    });
    expect(userCollision).toMatchObject({
      ok: false,
      error_code: "user_exists",
      group_created: false,
      user_created: false,
      password: "",
    });

    // Saved-secret probes reuse credentials only for the matching destination URL and username.
    await api.command<Destination>("POST", "/api/destinations", {
      id: "demo-mikrotik-probe",
      kind: "hardware_sms",
      name: "Demo RouterOS",
      enabled: true,
      sms: {
        ...smsConfig,
        mode: "mikrotik_routeros",
        gateway_url: "http://192.0.2.1",
        auth_username: "triage-sms",
        auth_secret: "router-secret",
        modem_port: "lte1",
      },
    });
    try {
      const savedProbe = await api.probe<MikrotikProbeResult>("/api/destinations/mikrotik/probe", {
        gateway_url: "http://192.0.2.1",
        auth_username: "triage-sms",
        auth_secret: "",
        use_saved_secret: true,
        destination_id: "demo-mikrotik-probe",
        modem_port: "lte1",
      });
      expect(savedProbe.ok).toBe(true);
      await expect(
        api.probe("/api/destinations/mikrotik/probe", {
          gateway_url: "http://192.0.2.9",
          auth_username: "triage-sms",
          auth_secret: "",
          use_saved_secret: true,
          destination_id: "demo-mikrotik-probe",
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        api.probe("/api/destinations/mikrotik/probe", {
          gateway_url: "http://192.0.2.1",
          auth_username: "other-user",
          auth_secret: "",
          use_saved_secret: true,
          destination_id: "demo-mikrotik-probe",
        }),
      ).rejects.toMatchObject({ status: 400 });
      await expect(
        api.probe("/api/destinations/mikrotik/probe", {
          gateway_url: "http://192.0.2.1",
          auth_username: "triage-sms",
          auth_secret: "",
          use_saved_secret: true,
          destination_id: "missing-destination",
        }),
      ).rejects.toMatchObject({ status: 400 });
    } finally {
      await api.command("DELETE", "/api/destinations/demo-mikrotik-probe");
    }
  });

  it("deletes source configs and persists destination_id on escalation path steps", async () => {
    const source = await api.command<SourceConfig>("PUT", "/api/sources/homeassistant/demo-site/config", {
      enabled: true,
      config_json: JSON.stringify({ display_name: "Home Assistant" }),
    });
    expect(source).toMatchObject({ source_type: "homeassistant", source_id: "demo-site" });
    const removed = await api.command<{ deleted: boolean }>("DELETE", "/api/sources/homeassistant/demo-site/config");
    expect(removed.deleted).toBe(true);
    expect((await api.query<SourceConfig[]>("/api/sources")).some((s) => s.source_type === "homeassistant")).toBe(false);

    const path = await api.command<EscalationPath>("POST", "/api/escalation-paths", {
      id: "dest-path-demo",
      name: "Destination path",
      description: "",
      steps: [
        {
          step_index: 0,
          delay_sec: 0,
          channel: "HardwareSms",
          target_contact_ids: ["primary-on-call"],
          target_group_ids: [],
          template_id: "sms-page",
          on_delivery_error: "AdvanceImmediately",
          destination_id: "sms-primary",
        },
      ],
    });
    expect(path.steps[0]!.destination_id).toBe("sms-primary");
    const saved = (await api.query<EscalationPath[]>("/api/escalation-paths")).find((p) => p.id === "dest-path-demo");
    expect(saved?.steps[0]!.destination_id).toBe("sms-primary");
    await api.command("DELETE", "/api/escalation-paths/dest-path-demo");
  });

  it("answers Frigate MQTT discovery in demo mode with generic sample topics", async () => {
    const result = await api.command<MqttDiscoverResult>("POST", "/api/sources/frigate/mqtt/discover", {
      broker: "mqtt://mosquitto.example.local:1883",
      prefix: "frigate",
    });
    expect(result).toMatchObject({
      ok: true,
      broker: "mqtt://mosquitto.example.local:1883",
      suggested_prefixes: ["frigate"],
      detected_profile: "disarmed",
      detected_availability: "online",
      error: "",
    });
    expect(result.topics.map((topic) => topic.topic)).toEqual([
      "frigate/profile/state",
      "frigate/available",
      "frigate/front_gate/review_alerts/state",
    ]);
    const empty = await api.command<MqttDiscoverResult>("POST", "/api/sources/frigate/mqtt/discover", { broker: "" });
    expect(empty.ok).toBe(false);
  });

  it("discovers Frigate metadata, lists cameras and serves demo media only on safe proxy paths", async () => {
    const discovery = await api.command<FrigateDiscoverResult>("POST", "/api/sources/frigate/discover", {
      base_url: "https://nvr.example.com",
    });
    expect(discovery).toEqual({
      ok: true,
      base_url: "https://nvr.example.com",
      cameras: ["front-entrance", "driveway", "backyard"],
      tracked_labels: ["person", "car", "dog"],
      zones: ["front-entrance", "alert", "driveway"],
      sub_labels: ["Alice", "Bob"],
      profiles: ["away", "disarmed", "home", "night"],
      mqtt_topic_prefix: "frigate",
      error: "",
    });
    const empty = await api.command<FrigateDiscoverResult>("POST", "/api/sources/frigate/discover", { base_url: "" });
    expect(empty.ok).toBe(false);

    const cameras = await api.query<FrigateCamerasResult>("/sources/frigate/cameras");
    expect(cameras.cameras).toEqual(["front-entrance", "driveway", "backyard"]);

    const snapshot = await api.fetchRaw("/sources/frigate/events/evt-20417/snapshot.jpg", { accept: "image/*" });
    expect(snapshot.status).toBe(200);
    expect(snapshot.headers.get("Content-Type")).toContain("image/svg+xml");
    expect(await snapshot.text()).toContain("<svg");
    const stream = await api.fetchRaw("/sources/frigate/cameras/driveway/stream", {
      accept: "multipart/x-mixed-replace",
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("Content-Type")).toContain("image/");
    expect((await api.fetchRaw("/sources/frigate/events/../snapshot.jpg")).status).toBe(404);
    expect((await api.fetchRaw("https://example.com/private.jpg")).status).toBe(404);
  });

  it("mirrors auto_resolve_on_clear for acknowledged and non-acknowledged incidents", async () => {
    const rule = (id: string, requiresAck: boolean, autoResolve: boolean) =>
      api.command<RoutingRule>("POST", "/api/routing-rules", {
        id,
        name: id,
        priority: 1,
        enabled: true,
        source_type: id,
        conditions: [],
        escalation_path_id: "site-security",
        grace_window_sec: 0,
        requires_ack: requiresAck,
        auto_resolve_on_clear: autoResolve,
      });
    const start = (sourceType: string) =>
      api.command<Incident>("POST", "/api/test-incidents/start", {
        source_type: sourceType,
        correlation_key: `key-${Math.random()}`,
        severity: "High",
        title: "Clear behaviour",
        dry_run: true,
        time_scale: 1,
      });
    const clear = (id: string) =>
      api.command<Incident>("POST", `/api/test-incidents/${id}/signals`, {
        kind: "Clear",
        severity: "High",
        title: "Source cleared",
      });

    await rule("sim-clear-auto", true, true);
    const auto = await start("sim-clear-auto");
    expect(auto.auto_resolve_on_clear).toBe(true);
    await api.command("POST", `/api/incidents/${auto.id}/ack`, {});
    const autoCleared = await clear(auto.id);
    expect(autoCleared).toMatchObject({ status: "Resolved", closed_by: "source:clear", activity_state: "Quiet" });

    await rule("sim-clear-manual", true, false);
    const manual = await start("sim-clear-manual");
    await api.command("POST", `/api/incidents/${manual.id}/ack`, {});
    const manualCleared = await clear(manual.id);
    expect(manualCleared).toMatchObject({ status: "Acked", activity_state: "Quiet" });

    await rule("sim-clear-noack", false, false);
    const noAck = await start("sim-clear-noack");
    const noAckCleared = await clear(noAck.id);
    expect(noAckCleared).toMatchObject({ status: "Resolved", closed_by: "source:clear" });
  });

  it("correlates long-running Alertmanager clears and starts a new occurrence after Quiet", () => {
    const server = new DemoServer();
    const t0 = Date.now();
    const correlationKey = `fp-long-${Math.random()}`;
    const startsAt = "2026-01-01T00:00:00Z";
    const inc = server.ingest(
      {
        source_type: "alertmanager",
        correlation_key: correlationKey,
        kind: "Trigger",
        severity: "Warning",
        title: "HighLatency",
        attributes: { alertname: "HighLatency" },
        startsAt,
      },
      t0,
      true,
    );

    // Repeat webhook after 20 minutes still correlates while the alert is live.
    const repeated = server.ingest(
      {
        source_type: "alertmanager",
        correlation_key: correlationKey,
        kind: "Trigger",
        severity: "Warning",
        title: "HighLatency",
        attributes: { alertname: "HighLatency" },
        startsAt,
      },
      t0 + 20 * 60_000,
      true,
    );
    expect(repeated.id).toBe(inc.id);
    expect(repeated.signal_count).toBe(2);

    // Resolved webhook 45 minutes later (past the 15-minute window) still correlates.
    const cleared = server.ingest(
      {
        source_type: "alertmanager",
        correlation_key: correlationKey,
        kind: "Clear",
        severity: "Warning",
        title: "HighLatency",
        attributes: { alertname: "HighLatency" },
        startsAt,
      },
      t0 + 45 * 60_000,
      true,
    );
    expect(cleared.id).toBe(inc.id);
    expect(cleared.activity_state).toBe("Quiet");
    expect(cleared.status).toBe("New");

    // A new firing occurrence with a new startsAt opens a fresh incident after Quiet.
    const nextOccurrence = server.ingest(
      {
        source_type: "alertmanager",
        correlation_key: correlationKey,
        kind: "Trigger",
        severity: "Warning",
        title: "HighLatency",
        attributes: { alertname: "HighLatency" },
        startsAt: "2026-01-01T01:00:00Z",
      },
      t0 + 46 * 60_000,
      true,
    );
    expect(nextOccurrence.id).not.toBe(inc.id);
    expect(nextOccurrence.activity_state).toBe("Live");
  });

  it("accumulates overlapping Frigate detections and clears only when the last detection ends", () => {
    const server = new DemoServer();
    const t0 = Date.now();
    const correlationKey = `frigate-${Math.random()}`;
    const first = server.ingest(
      {
        source_type: "frigate",
        correlation_key: correlationKey,
        kind: "Trigger",
        severity: "Critical",
        title: "Person at front gate",
        attributes: { camera: "front_gate", cameras: "front_gate", zones: "alert", frigate_event_id: "evt-1" },
      },
      t0,
      true,
    );
    const second = server.ingest(
      {
        source_type: "frigate",
        correlation_key: correlationKey,
        kind: "Trigger",
        severity: "Critical",
        title: "Person in driveway",
        attributes: {
          camera: "driveway",
          cameras: "driveway",
          zones: "alert,yard",
          frigate_event_id: "evt-2",
        },
      },
      t0 + 5_000,
      true,
    );
    expect(second.id).toBe(first.id);
    expect(second.attributes.cameras).toBe("front_gate,driveway");
    expect(second.attributes.zones).toBe("alert,yard");

    const firstEnded = server.ingest(
      {
        source_type: "frigate",
        correlation_key: correlationKey,
        kind: "Clear",
        severity: "Critical",
        title: "Person at front gate ended",
        attributes: { camera: "front_gate", frigate_event_id: "evt-1" },
      },
      t0 + 20 * 60_000,
      true,
    );
    expect(firstEnded.id).toBe(first.id);
    expect(firstEnded.activity_state).toBe("Live");

    const lastEnded = server.ingest(
      {
        source_type: "frigate",
        correlation_key: correlationKey,
        kind: "Clear",
        severity: "Critical",
        title: "Person in driveway ended",
        attributes: { camera: "driveway", frigate_event_id: "evt-2" },
      },
      t0 + 21 * 60_000,
      true,
    );
    expect(lastEnded.id).toBe(first.id);
    expect(lastEnded.activity_state).toBe("Quiet");
  });

  it("serves demo Alertmanager PromQL series, instant rows and Prometheus test probes", async () => {
    const incidents = await api.query<Incident[]>("/api/incidents?include_test=true");
    const liveIncident = incidents.find((item) => item.source_type === "alertmanager" && item.title.includes("Disk"));
    expect(liveIncident).toBeTruthy();

    const live = await api.getIncidentPromql(liveIncident!.id, "1h");
    expect(live).toMatchObject({
      ok: true,
      configured: true,
      incident_id: liveIncident!.id,
      range: "1h",
      window_mode: "live",
    });
    expect(live.expr).toContain("node_filesystem_avail_bytes");
    expect(live.generator_url).toContain("prometheus.example.com");
    expect(live.series.length).toBeGreaterThan(1);
    expect(live.series[0]!.matched_incident).toBe(true);
    expect(live.series[0]!.points.length).toBeGreaterThan(1);
    expect(live.series[1]!.matched_incident).toBe(false);
    expect(live.instant[0]!.matched_incident).toBe(true);
    expect(live.instant.length).toBe(live.series.length);
    expect(live.step_sec).toBeGreaterThanOrEqual(15);
    expect(live.end_ms).toBeGreaterThan(live.start_ms);
    expect(live.opened_at_ms).toBeGreaterThan(0);

    const closedIncident = incidents.find((item) => item.title.includes("Certificate expires"));
    expect(closedIncident).toBeTruthy();
    const frozen = await api.query<PromqlIncidentResponse>(
      `/sources/alertmanager/incidents/${encodeURIComponent(closedIncident!.id)}/promql?range=15m`,
    );
    expect(frozen.range).toBe("15m");
    expect(frozen.window_mode).toBe("frozen");
    expect(frozen.resolved_at_ms).not.toBeNull();
    expect(frozen.series[0]!.matched_incident).toBe(true);

    const fallbackRange = await api.query<PromqlIncidentResponse>(
      `/sources/alertmanager/incidents/${encodeURIComponent(liveIncident!.id)}/promql?range=bogus`,
    );
    expect(fallbackRange.range).toBe("1h");

    const frigateIncident = incidents.find((item) => item.source_type === "frigate");
    expect(frigateIncident).toBeTruthy();
    await expect(api.getIncidentPromql(frigateIncident!.id, "1h")).rejects.toMatchObject({ status: 400 });
    await expect(api.getIncidentPromql("inc_missing", "1h")).rejects.toMatchObject({ status: 404 });

    const tested = await api.testPrometheus("http://prometheus.example.com:9090/");
    expect(tested).toEqual({
      ok: true,
      prometheus_url: "http://prometheus.example.com:9090",
      version: "2.53.1",
      error: "",
    });
    const rejected = await api.testPrometheus("http://user:pass@prometheus.example.com:9090");
    expect(rejected.ok).toBe(false);
    expect(rejected.error).toContain("Invalid Prometheus URL");
    const queryRejected = await api.testPrometheus("http://prometheus.example.com:9090?tenant=1");
    expect(queryRejected.ok).toBe(false);

    const original = (await api.query<SourceConfig[]>("/api/sources")).find(
      (item) => item.source_type === "alertmanager" && item.source_id === "default",
    );
    try {
      await api.command<SourceConfig>("PUT", "/api/sources/alertmanager/default/config", {
        enabled: true,
        config_json: JSON.stringify({ alertmanager_url: "http://alertmanager.example.com:9093" }),
      });
      const unconfigured = await api.getIncidentPromql(liveIncident!.id, "1h");
      expect(unconfigured).toMatchObject({ ok: true, configured: false });
      expect(unconfigured.expr).toContain("node_filesystem_avail_bytes");
      expect(unconfigured.series).toEqual([]);
      expect(unconfigured.instant).toEqual([]);
    } finally {
      if (original) {
        await api.command<SourceConfig>("PUT", "/api/sources/alertmanager/default/config", {
          enabled: original.enabled,
          config_json: original.config_json,
        });
      }
    }
  });

  it("groups alerts from a lost node, covers them with one acknowledgment and lets one leave", async () => {
    const all = await api.query<Incident[]>("/api/incidents");
    const root = all.find((i) => i.title === "KubeNodeNotReady")!;
    const members = await api.query<Incident[]>(`/api/incidents?group_id=${root.id}`);
    expect(root.attributes["triage.group_total"]).toBe("10");
    expect(members).toHaveLength(11);
    expect(all.filter((i) => members.some((m) => m.id === i.id)).map((i) => i.severity)).toEqual(["Critical"]);
    expect(members.filter((m) => m.status === "New").map((m) => m.severity)).toEqual(["Critical"]);

    const leaving = members.find((m) => m.severity !== "Critical")!;
    await api.command("POST", "/api/ops/incidents_ungroup", { incident_id: leaving.id });
    expect((await api.query<Incident[]>("/api/incidents")).some((i) => i.id === leaving.id)).toBe(true);
    expect((await api.query<Incident[]>(`/api/incidents?group_id=${root.id}`))).toHaveLength(10);
  });

  it("updates, validates, and resets intelligent grouping config", async () => {
    const initial = await api.read<IntelligenceStatus>("intelligence_status", {});
    expect(initial.source).toBe("env");
    expect(initial.updated_at_ms).toBeNull();
    expect(initial.grouping.persistence_ms).toBe(120_000);

    await expect(
      api.command("POST", "/api/ops/intelligence_config_update", {
        enabled: true,
        warning_hold_ms: 120_001,
        high_hold_ms: 10_000,
        window_ms: 1_800_000,
        persistence_ms: 120_000,
        advisor_profile_id: "",
        advisor_model: "",
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      api.command("POST", "/api/ops/intelligence_config_update", {
        enabled: true,
        warning_hold_ms: 30_000,
        high_hold_ms: 10_000,
        window_ms: 1_800_000,
        persistence_ms: 120_000,
        advisor_profile_id: "demo",
        advisor_model: "",
      }),
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      api.command("POST", "/api/ops/intelligence_config_update", {
        enabled: true,
        warning_hold_ms: 30_000,
        high_hold_ms: 10_000,
        window_ms: 1_800_000,
        persistence_ms: 120_000,
        advisor_profile_id: "demo",
        advisor_model: "typesafe/jev-1.16.0#high",
      }),
    ).rejects.toMatchObject({ status: 400 });

    const routerModel = await api.command<IntelligenceStatus>("POST", "/api/ops/intelligence_config_update", {
      enabled: true,
      warning_hold_ms: 30_000,
      high_hold_ms: 10_000,
      window_ms: 1_800_000,
      persistence_ms: 120_000,
      advisor_profile_id: "demo",
      advisor_model: "openrouter/vendor/small",
    });
    expect(routerModel.advisor).toMatchObject({
      enabled: true,
      profile_id: "demo",
      model: "openrouter/vendor/small",
    });

    const omittedAdvisor = await api.command<IntelligenceStatus>("POST", "/api/ops/intelligence_config_update", {
      enabled: false,
      warning_hold_ms: 45_000,
      high_hold_ms: 20_000,
      window_ms: 3_600_000,
      persistence_ms: 180_000,
    });
    expect(omittedAdvisor.source).toBe("stored");
    expect(omittedAdvisor.advisor.enabled).toBe(false);

    const updated = await api.command<IntelligenceStatus>("POST", "/api/ops/intelligence_config_update", {
      enabled: false,
      warning_hold_ms: 45_000,
      high_hold_ms: 20_000,
      window_ms: 3_600_000,
      persistence_ms: 180_000,
      advisor_profile_id: "",
      advisor_model: "",
    });
    expect(updated.source).toBe("stored");
    expect(typeof updated.updated_at_ms).toBe("number");
    expect(updated.grouping).toEqual({
      enabled: false,
      warning_hold_ms: 45_000,
      high_hold_ms: 20_000,
      window_ms: 3_600_000,
      persistence_ms: 180_000,
    });
    expect(updated.advisor.enabled).toBe(false);

    const fetched = await api.read<IntelligenceStatus>("intelligence_status", {});
    expect(fetched.source).toBe("stored");
    expect(fetched.grouping.enabled).toBe(false);

    const reset = await api.command<IntelligenceStatus>("POST", "/api/ops/intelligence_config_reset", {});
    expect(reset.source).toBe("env");
    expect(reset.updated_at_ms).toBeNull();
    expect(reset.grouping).toEqual({
      enabled: true,
      warning_hold_ms: 30_000,
      high_hold_ms: 10_000,
      window_ms: 1_800_000,
      persistence_ms: 120_000,
    });
    expect(reset.advisor.enabled).toBe(true);
  });
});

describe("incidents that involve the operator", () => {
  it("follows escalation paths and own actions, and is a part of the full list", async () => {
    const server = new ApiClient(new DemoTransport(), () => {});
    const list = (query = "") => server.query<Incident[]>(`/api/incidents?include_test=false${query}`);
    const all = await list();
    const mine = await list("&mine=true");
    expect(mine.length).toBeGreaterThan(0);
    expect(mine.length).toBeLessThan(all.length);
    const ids = new Set(all.map((i) => i.id));
    expect(mine.every((i) => ids.has(i.id))).toBe(true);

    const other = all.find((i) => !mine.some((m) => m.id === i.id))!;
    await server.command("POST", `/api/incidents/${other.id}/notes`, { note: "Having a look" });
    expect((await list("&mine=true")).some((i) => i.id === other.id)).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import { ApiClient } from "@/lib/http";
import type {
  Destination,
  DestinationTestResult,
  EscalationPath,
  MqttDiscoverResult,
  Principal,
  SourceConfig,
  UserProfile,
} from "@/lib/types";
import { DemoTransport } from "./server";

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
});

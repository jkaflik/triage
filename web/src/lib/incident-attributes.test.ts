import { describe, expect, it } from "vitest";
import { partitionIncidentAttributes } from "./incident-attributes";

describe("partitionIncidentAttributes", () => {
  it("surfaces Kubernetes workload attributes first and separates Alertmanager technical noise", () => {
    const result = partitionIncidentAttributes({
      alertname: "KubeDaemonSetRolloutStuck",
      alertmanager_starts_at: "2026-12-28T01:39:29.698Z",
      alertmanager_status: "firing",
      container: "kube-state-metrics",
      daemonset: "example-daemonset",
      endpoint: "http",
      fingerprint: "ba9ed588ccf59583",
      generator_url: "https://prometheus.example.com/graph",
      instance: "192.0.2.10:8080",
      job: "kube-state-metrics",
      namespace: "monitoring",
      pod: "kube-state-metrics-abc",
      prometheus: "monitoring/kube-prometheus-stack",
      receiver: "triage",
      service: "kube-state-metrics",
      severity: "warning",
      runbook_url: "https://runbooks.example.com/daemonset",
    });

    expect(result.highlights.map(([k]) => k)).toEqual([
      "namespace",
      "daemonset",
      "pod",
      "container",
      "service",
      "job",
    ]);
    expect(result.primary.map(([k]) => k)).toEqual([
      "namespace",
      "daemonset",
      "pod",
      "container",
      "service",
      "job",
      "instance",
      "runbook_url",
    ]);
    expect(result.technical.map(([k]) => k)).toContain("fingerprint");
    expect(result.technical.map(([k]) => k)).toContain("generator_url");
    expect(result.technical.map(([k]) => k)).toContain("alertmanager_starts_at");
  });

  it("prioritizes Frigate detection fields and avoids duplicating camera when cameras is present", () => {
    const result = partitionIncidentAttributes({
      active_frigate_events: "evt-1,evt-2",
      camera: "front_gate",
      cameras: "front_gate,driveway",
      frigate_event_id: "evt-1",
      has_snapshot: "true",
      label: "person",
      score: "94%",
      zones: "entry_zone",
    });

    expect(result.highlights).toEqual([
      ["cameras", "front_gate,driveway"],
      ["zones", "entry_zone"],
      ["label", "person"],
      ["score", "94%"],
    ]);
    expect(result.technical.map(([k]) => k)).toEqual([
      "active_frigate_events",
      "frigate_event_id",
      "has_snapshot",
    ]);
  });

  it("skips empty values and URLs in header highlights", () => {
    const result = partitionIncidentAttributes({
      dashboard_url: "https://grafana.example.com/d/123",
      empty_attr: "   ",
      region: "eu-central",
    });

    expect(result.highlights).toEqual([["region", "eu-central"]]);
    expect(result.primary.map(([k]) => k)).toEqual(["dashboard_url", "region"]);
  });
});

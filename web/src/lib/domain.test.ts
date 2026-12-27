import { describe, expect, it } from "vitest";
import * as fixtures from "@/demo/fixtures";
import { byteLength, checkPath, evaluateRouting, planCancels, renderTemplate, ruleMismatch, sanitizePlainText, smsSegments, unresolvedPlaceholders, windowContains } from "./domain";
import type { DeliveryAttempt, Incident, RoutingRule } from "./types";

const incident = { id: "inc_1", title: "Door $& open", summary: "Line one\nline two", severity: "High", status: "FalseAlarm", activity_state: "Quiet", source_type: "frigate", correlation_key: "k", attributes: { camera: "front" } } as unknown as Incident;

describe("templates", () => {
  it("renders values the way the server stores them", () => {
    expect(renderTemplate("{{severity}} {{status}} {{attr.camera}}: {{title}}. {{summary}}", incident, 200)).toBe("high false_alarm front: Door $& open. Line one line two");
  });
  it("leaves unknown placeholders visible", () => {
    expect(unresolvedPlaceholders(renderTemplate("{{attr.zone}} {{title}}", incident, 200))).toEqual(["{{attr.zone}}"]);
  });
  it("cuts on a character boundary, in bytes", () => {
    expect(sanitizePlainText("ééé", 3)).toBe("é");
    expect(byteLength(sanitizePlainText("x".repeat(900), 0))).toBe(512);
  });
  it("counts text segments", () => {
    expect(smsSegments("a".repeat(160)).segments).toBe(1);
    expect(smsSegments("a".repeat(161)).segments).toBe(2);
    expect(smsSegments("ż".repeat(71))).toMatchObject({ segments: 2, unicode: true });
  });
});

describe("routing", () => {
  const input = { source_type: "frigate", severity: "High" as const, attributes: { label: "person", camera: "front-entrance" }, minute: 1380 };
  it("handles overnight windows", () => {
    const night = { start_minute: 1320, end_minute: 360 };
    expect([1320, 0, 359, 360, 720].map((m) => windowContains(night, m))).toEqual([true, true, true, false, false]);
  });
  it("picks the lowest priority number, then the lower id", () => {
    expect(evaluateRouting(fixtures.rules, input)?.id).toBe("person-at-night");
    const tied = fixtures.rules.map((r): RoutingRule => ({ ...r, priority: 1, source_type: "", conditions: [], min_severity: null, time_window: null, enabled: true }));
    expect(evaluateRouting(tied, input)?.id).toBe("camera-daytime");
  });
  it("explains a mismatch", () => {
    const rule = fixtures.rules[0] as RoutingRule;
    expect(ruleMismatch(rule, { ...input, minute: 720 })).toBe("Outside its hours");
    expect(ruleMismatch(rule, { ...input, attributes: { label: "person" } })).toContain("camera");
  });
});

describe("escalation", () => {
  const sent = { contact_id: "a", destination: "+15550100", channel: "HardwareSms", status: "Sent", is_cancel: false, cancel_template_id: "c" } as DeliveryAttempt;
  it("cancels once per recipient and channel, and only what was delivered", () => {
    expect(planCancels([sent, sent, { ...sent, channel: "IosPush" }, { ...sent, contact_id: "b", status: "Failed" }])).toHaveLength(2);
    expect(planCancels([sent, { ...sent, is_cancel: true }])).toHaveLength(0);
  });
  it("accepts the demo paths and rejects steps out of order", () => {
    const ctx = { contacts: fixtures.contacts, groups: fixtures.groups, templates: fixtures.templates, devices: fixtures.devices(0) };
    for (const path of fixtures.paths) expect(checkPath(path, ctx)).toEqual([]);
    const path = structuredClone(fixtures.paths[0]!);
    path.steps[1]!.delay_sec = 600;
    expect(checkPath(path, ctx)).toMatchObject([{ step: 2, level: "error" }]);
  });
});

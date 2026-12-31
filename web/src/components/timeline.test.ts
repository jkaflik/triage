import { BellOffIcon, CheckCheckIcon, CircleDotIcon, RadioIcon, SirenIcon, XIcon } from "lucide-react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { deliveryLabel, time } from "@/lib/format";
import {
  registerLocaleDictionary,
  setActiveLocale,
  translate,
  translatePlural,
  type I18nContextValue,
} from "@/lib/i18n";
import { pl } from "@/lib/i18n/pl";
import type { DeliveryAttempt, IncidentEvent } from "@/lib/types";
import { Deliveries, describeEvent, groupTimelineEntries, type TimelineEntry } from "./timeline";

registerLocaleDictionary("pl", pl);

function entry(partial: Partial<TimelineEntry> & { id: string; at: number }): TimelineEntry {
  return {
    icon: RadioIcon,
    text: partial.id,
    ...partial,
  };
}

describe("groupTimelineEntries", () => {
  it("folds consecutive routine updates from the same source while preserving milestones", () => {
    const items: TimelineEntry[] = [
      entry({ id: "ev_1", at: 1000, icon: SirenIcon }),
      entry({ id: "ev_2", at: 2000, collapseKind: "updates", collapseActor: "source:frigate", camera: "cam_front" }),
      entry({ id: "ev_3", at: 3000, collapseKind: "updates", collapseActor: "source:frigate", camera: "cam_front" }),
      entry({ id: "ev_4", at: 4000, collapseKind: "updates", collapseActor: "source:frigate", camera: "cam_side" }),
      entry({ id: "ev_5", at: 5000, icon: CircleDotIcon, camera: "cam_front" }),
      entry({ id: "ev_6", at: 6000, collapseKind: "updates", collapseActor: "source:frigate", camera: "cam_side" }),
      entry({ id: "ev_7", at: 7000, icon: CircleDotIcon }),
    ];

    const oldest = groupTimelineEntries(items, "oldest");
    expect(oldest).toHaveLength(5);
    expect(oldest[0]).toMatchObject({ kind: "entry", entry: { id: "ev_1" } });
    expect(oldest[1]).toMatchObject({
      kind: "group",
      collapseKind: "updates",
      actor: "source:frigate",
      cameras: ["cam_front", "cam_side"],
      startAt: 2000,
      endAt: 4000,
      at: 2000,
    });
    if (oldest[1].kind === "group") {
      expect(oldest[1].items.map((i) => i.id)).toEqual(["ev_2", "ev_3", "ev_4"]);
    }
    // Single isolated update is NOT wrapped in a group
    expect(oldest[3]).toMatchObject({ kind: "entry", entry: { id: "ev_6" } });

    // Newest-first reverses both top-level nodes and inner group items
    const newest = groupTimelineEntries(items, "newest");
    expect(newest).toHaveLength(5);
    expect(newest[3]).toMatchObject({ kind: "group", at: 4000, startAt: 2000, endAt: 4000 });
    if (newest[3].kind === "group") {
      expect(newest[3].items.map((i) => i.id)).toEqual(["ev_4", "ev_3", "ev_2"]);
    }
  });

  it("folds repeated late suppressions separately from routine updates", () => {
    const items: TimelineEntry[] = [
      entry({ id: "ev_1", at: 1000, collapseKind: "updates", collapseActor: "source:frigate" }),
      entry({ id: "ev_2", at: 2000, collapseKind: "updates", collapseActor: "source:frigate" }),
      entry({ id: "ev_3", at: 3000, icon: BellOffIcon, collapseKind: "suppress_late", collapseActor: "source:frigate" }),
      entry({ id: "ev_4", at: 4000, icon: BellOffIcon, collapseKind: "suppress_late", collapseActor: "source:frigate" }),
    ];

    const grouped = groupTimelineEntries(items, "oldest");
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ kind: "group", collapseKind: "updates" });
    expect(grouped[1]).toMatchObject({ kind: "group", collapseKind: "suppress_late" });
  });
});

afterEach(() => setActiveLocale(null));

function i18n(locale: "en" | "pl"): I18nContextValue {
  return {
    locale,
    preference: locale,
    setPreference: () => {},
    t: (key, vars) => translate(locale, key, vars),
    tp: (count, keys, vars) => translatePlural(locale, count, keys, vars),
  };
}

function event(over: Partial<IncidentEvent> & Pick<IncidentEvent, "event_type">): IncidentEvent {
  return {
    id: "ev_1",
    incident_id: "inc_1",
    actor: "system:sms",
    message: "",
    payload_json: "{}",
    created_at_ms: 1_700_000_000_000,
    ...over,
  };
}

function attempt(over: Partial<DeliveryAttempt> = {}): DeliveryAttempt {
  return {
    id: "del_1",
    incident_id: "inc_1",
    escalation_run_id: "run_1",
    step_index: 0,
    channel: "HardwareSms",
    contact_id: "primary-on-call",
    destination: "+15550100",
    template_id: "sms-page",
    is_cancel: false,
    status: "Sent",
    rendered_text: "Disk almost full",
    error_message: "",
    created_at_ms: 1_700_000_000_000,
    ...over,
  };
}

describe("SMS delivery status and timeline events", () => {
  it("labels the Delivered status in both locales", () => {
    expect(deliveryLabel("Delivered", "en")).toBe("Delivered");
    expect(deliveryLabel("Delivered", "pl")).toBe("Dostarczono");
  });

  it("describes confirmed delivery reports with a masked destination or contact name", () => {
    const confirmed = event({
      event_type: "sms_delivery_confirmed",
      message: "SMS delivered to ••• 100",
      payload_json: JSON.stringify({
        contact_id: "primary-on-call",
        masked_destination: "••• 100",
        delivered_at_ms: 1_700_000_060_000,
      }),
    });
    const en = describeEvent(confirmed, i18n("en"));
    expect(en.icon).toBe(CheckCheckIcon);
    expect(en.tone).toBe("ok");
    expect(renderToStaticMarkup(en.text as string)).toContain("SMS to ••• 100 delivered");
    const pl = describeEvent(confirmed, i18n("pl"));
    expect(renderToStaticMarkup(pl.text as string)).toContain("SMS do ••• 100 dostarczony");

    const named = describeEvent(confirmed, i18n("en"), (id) =>
      id === "primary-on-call" ? "Alex" : id,
    );
    expect(renderToStaticMarkup(named.text as string)).toContain("SMS to Alex delivered");

    // Legacy payloads that only have a raw destination must never expose the full number.
    const legacy = event({
      event_type: "sms_delivery_confirmed",
      payload_json: JSON.stringify({ destination: "+15550100" }),
    });
    const legacyText = renderToStaticMarkup(describeEvent(legacy, i18n("en")).text as string);
    expect(legacyText).toContain("••• 100");
    expect(legacyText).not.toContain("+15550100");

    const generic = describeEvent(event({ event_type: "sms_delivery_confirmed" }), i18n("en"));
    expect(renderToStaticMarkup(generic.text as string)).toContain("SMS delivery confirmed");
    const messageOnly = describeEvent(
      event({ event_type: "sms_delivery_confirmed", message: "Delivery confirmed by network" }),
      i18n("en"),
    );
    expect(renderToStaticMarkup(messageOnly.text as string)).toContain("Delivery confirmed by network");
  });

  it("describes failed delivery reports with a masked destination and the failure detail", () => {
    const failed = event({
      event_type: "sms_delivery_failed",
      message: "Delivery report: absent subscriber",
      payload_json: JSON.stringify({ contact_id: "primary-on-call", masked_destination: "••• 100" }),
    });
    const en = describeEvent(failed, i18n("en"));
    expect(en.icon).toBe(XIcon);
    expect(en.tone).toBe("critical");
    expect(renderToStaticMarkup(en.text as string)).toContain(
      "SMS to ••• 100 failed: Delivery report: absent subscriber",
    );
    const pl = describeEvent(failed, i18n("pl"));
    expect(renderToStaticMarkup(pl.text as string)).toContain(
      "SMS do ••• 100 nie został dostarczony: Delivery report: absent subscriber",
    );

    const named = describeEvent(failed, i18n("en"), (id) =>
      id === "primary-on-call" ? "Alex" : id,
    );
    expect(renderToStaticMarkup(named.text as string)).toContain(
      "SMS to Alex failed: Delivery report: absent subscriber",
    );

    const routerDetail = event({
      event_type: "sms_delivery_failed",
      message: "SMS delivery failed for ••• 100 (GSM TP-ST 0xE0)",
      payload_json: JSON.stringify({ masked_destination: "••• 100" }),
    });
    const cleanDetail = renderToStaticMarkup(describeEvent(routerDetail, i18n("en")).text as string);
    expect(cleanDetail).toContain("SMS to ••• 100 failed: GSM TP-ST 0xE0");
    expect(cleanDetail).not.toContain("SMS delivery failed for");

    // Legacy payloads with a raw destination are still masked on screen.
    const legacy = event({
      event_type: "sms_delivery_failed",
      payload_json: JSON.stringify({ destination: "+15550100" }),
    });
    const legacyText = renderToStaticMarkup(describeEvent(legacy, i18n("en")).text as string);
    expect(legacyText).toContain("SMS to ••• 100 failed");
    expect(legacyText).not.toContain("+15550100");

    const noDetail = describeEvent(
      event({ event_type: "sms_delivery_failed", payload_json: JSON.stringify({ masked_destination: "••• 100" }) }),
      i18n("en"),
    );
    expect(renderToStaticMarkup(noDetail.text as string)).toContain("SMS to ••• 100 failed");
    const messageOnly = describeEvent(
      event({ event_type: "sms_delivery_failed", message: "Modem rejected message" }),
      i18n("en"),
    );
    expect(renderToStaticMarkup(messageOnly.text as string)).toContain("Modem rejected message");
    const generic = describeEvent(event({ event_type: "sms_delivery_failed" }), i18n("en"));
    expect(renderToStaticMarkup(generic.text as string)).toContain("SMS delivery failed");
  });

  it("renders delivered attempts positively with the delivery time and keeps failures critical", () => {
    setActiveLocale("en");
    const deliveredAt = 1_700_000_060_000;
    const html = renderToStaticMarkup(
      createElement(Deliveries, {
        attempts: [
          attempt({ id: "del_ok", status: "Delivered", delivered_at_ms: deliveredAt }),
          attempt({ id: "del_fail", contact_id: "secondary-on-call", status: "Failed", error_message: "Rejected by modem" }),
          attempt({ id: "del_sent", contact_id: "facilities-lead", status: "Sent", delivered_at_ms: deliveredAt }),
        ],
        name: (id) => (id === "primary-on-call" ? "Alex" : id),
      }),
    );
    expect(html).toContain("Alex");
    expect(html).toContain("text-ok");
    expect(html).toContain(`Delivered · ${time(deliveredAt, "en")}`);
    expect(html).toContain("text-critical");
    expect(html).toContain("Failed: Rejected by modem");
    // A timestamp only accompanies the Delivered label.
    expect(html.match(new RegExp(time(deliveredAt, "en").replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))).toHaveLength(1);
  });
});

import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { Router } from "wouter";
import { DemoTransport } from "@/demo/server";
import { ApiClient } from "@/lib/http";
import { registerLocaleDictionary, setActiveLocale, translate, type TranslationKey } from "@/lib/i18n";
import { en } from "@/lib/i18n/en";
import { pl } from "@/lib/i18n/pl";
import {
  byNode,
  canSplit,
  clusterCentre,
  clusterMarks,
  fitsRequest,
  foldTimeline,
  groupMakeup,
  groupTimeline,
  HOUR_MS,
  MAX_PLACEMENTS,
  MAX_RANGE_MS,
  MAX_REQUEST_BYTES,
  MAX_TIME_MS,
  placeTime,
  mergeTarget,
  parseTopology,
  pinRange,
  rangeProblem,
  reasonText,
  REPLAY_SCENARIOS,
  replayBody,
  replayRequest,
  sortGroups,
  timeSegments,
  withStep,
  type ReplayRequest,
  type ReplayResult,
  type ReplayScenario,
} from "@/lib/intelligence";
import type { Incident } from "@/lib/types";
import { dotKind } from "@/components/replay-lanes";
import { ReplayView } from "./intelligence";

const api = new ApiClient(new DemoTransport(), () => {});
const replay = (body: ReplayRequest) => api.read<ReplayResult>("intelligence_replay", body);
const render = (result: ReplayResult, scenario: ReplayScenario) =>
  renderToStaticMarkup(
    <Router ssrPath="/system/simulator/intelligence">
      <ReplayView result={result} scenario={scenario} />
    </Router>,
  );

beforeAll(() => {
  registerLocaleDictionary("pl", pl);
  setActiveLocale("en");
});

describe("replay requests", () => {
  const now = 1_700_000_000_000;

  it("only exposes aggregate delivery attempts for explicitly requested history", async () => {
    expect(await replay({ scenario: "history" })).not.toHaveProperty("delivery_counts");
    const report = await replay({ scenario: "history", include_delivery_counts: true });
    expect(report.delivery_counts?.map((row) => row.alert_id)).toEqual(report.alerts.map((a) => a.id));
    for (const row of report.delivery_counts ?? []) {
      expect(Object.keys(row).sort()).toEqual(["alert_id", "attempts", "first_at_ms"]);
      expect(row.first_at_ms === null).toBe(row.attempts === 0);
    }
    await expect(replay({ scenario: "node_loss", include_delivery_counts: true })).rejects.toThrow();
  });

  it("leaves the rolling default to the server and resolves other periods when sent", () => {
    expect(replayRequest("history", { kind: "24h" }, now)).toEqual({ scenario: "history" });
    expect(replayRequest("history", { kind: "7d" }, now)).toEqual({ scenario: "history", from_ms: now - MAX_RANGE_MS, until_ms: now });
    expect(replayRequest("history", { kind: "custom", from_ms: 1, until_ms: 2 }, now)).toEqual({ scenario: "history", from_ms: 1, until_ms: 2 });
    expect(replayRequest("node_loss", { kind: "7d" }, now)).toEqual({ scenario: "node_loss" });
  });

  it("rejects periods the server would refuse", () => {
    expect(rangeProblem(now - MAX_RANGE_MS, now, now)).toBeNull();
    expect(rangeProblem(now - MAX_RANGE_MS - 1, now, now)).toBe("tooLong");
    expect(rangeProblem(now, now, now)).toBe("order");
    expect(rangeProblem(Number.NaN, now, now)).toBe("missing");
    expect(rangeProblem(now, now + 1, now)).toBe("future");
  });

  it("translates known reasons and keeps unknown ones readable", () => {
    const t = (key: TranslationKey) => translate("pl", key);
    expect(reasonText("same_node", t)).toBe("Same node");
    expect(reasonText("Both run on worker-2.", t)).toBe("Both run on worker-2.");
    expect(reasonText("Severity increased", t)).toBe("Wzrosła ważność");
  });
});

describe("topology files", () => {
  const edge = { source_id: "demo", cluster: "cluster-a", namespace: "shop", kind: "pod", name: "cart-1", node: "worker-a", from_ms: 0, until_ms: 10 };
  const parse = (topology: unknown) => parseTopology(JSON.stringify({ topology }));

  it("accepts valid placements and drops unknown fields", () => {
    expect(parse([{ ...edge, note: "private" }])).toEqual({ ok: true, placements: [edge] });
  });

  it("explains what is wrong", () => {
    expect(parseTopology("{")).toMatchObject({ problem: "json" });
    for (const text of ["[]", "null", "{}"]) expect(parseTopology(text)).toMatchObject({ problem: "shape" });
    expect(parse([])).toMatchObject({ problem: "empty" });
    expect(parse(Array(MAX_PLACEMENTS).fill(edge))).toMatchObject({ ok: true });
    expect(parse(Array(MAX_PLACEMENTS + 1).fill(edge))).toMatchObject({ problem: "tooMany" });
    const bad: [object | null, string][] = [
      [null, "source_id"], [{ ...edge, node: " " }, "node"], [{ ...edge, kind: "job" }, "kind"],
      [{ ...edge, from_ms: 1.5 }, "from_ms"], [{ ...edge, until_ms: 0 }, "until_ms"],
    ];
    for (const [value, field] of bad) expect(parse([edge, value])).toEqual({ ok: false, problem: "placement", index: 2, field });
  });

  it("holds the server's limits on time, to the millisecond", () => {
    expect(parse([{ ...edge, until_ms: MAX_RANGE_MS }])).toMatchObject({ ok: true });
    expect(parse([{ ...edge, until_ms: MAX_RANGE_MS + 1 }])).toEqual({ ok: false, problem: "tooLong", index: 1 });
    expect(parse([{ ...edge, from_ms: MAX_TIME_MS - 1, until_ms: MAX_TIME_MS }])).toMatchObject({ ok: true });
    expect(parse([{ ...edge, from_ms: MAX_TIME_MS, until_ms: MAX_TIME_MS + 1 }])).toMatchObject({ field: "until_ms" });
    expect(parse([{ ...edge, from_ms: MAX_TIME_MS + 1, until_ms: MAX_TIME_MS + 2 }])).toMatchObject({ field: "from_ms" });
  });
});

describe("request size", () => {
  it("measures the whole request in bytes, trial changes included", () => {
    const edge = { source_id: "demo", cluster: "c", namespace: "shop", kind: "pod" as const, name: "", node: "worker-a", from_ms: 0, until_ms: 10 };
    const body = (name: string, overrides: { alert_id: string; group_id: string }[] = []) => replayBody("history", { kind: "24h" }, 0, [{ ...edge, name }], overrides.length ? { from_ms: 0, overrides } : null);
    const room = MAX_REQUEST_BYTES - JSON.stringify(body("")).length;
    expect(fitsRequest(body("x".repeat(room)))).toBe(true);
    expect(fitsRequest(body("x".repeat(room + 1)))).toBe(false);
    expect(fitsRequest(body("ż".repeat(room / 2 + 1)))).toBe(false);
    expect(fitsRequest(body("x".repeat(room), [{ alert_id: "a", group_id: "a" }]))).toBe(false);
  });
});

describe("time axis", () => {
  it("cuts quiet gaps, keeps order and stays inside its width", () => {
    const times = [0, 14_000, 15_000, 30_000, 900_000];
    const segments = timeSegments(times, { max: 6, minGap: 45_000, cut: 0.03 });
    expect(segments.map((s) => [s.from_ms, s.until_ms])).toEqual([[0, 30_000], [900_000, 900_000]]);
    const x = times.map((ms) => placeTime(segments, ms, 1000, 10));
    expect(x).toEqual([...x].sort((a, b) => a - b));
    expect(Math.max(...x)).toBeLessThanOrEqual(1000);
    expect(timeSegments([], { max: 6, minGap: 1, cut: 0.03 })).toEqual([]);
    expect(timeSegments([0, 100, 200, 300], { max: 2, minGap: 1, cut: 0.03 })).toHaveLength(2);
  });
});

describe("markers", () => {
  it("joins only marks that would collide, keeps their order and their real span", () => {
    const marks = [0, 10, 80, 500].map((at_ms) => ({ at_ms }));
    const clusters = clusterMarks(marks, (ms) => ms, 40);
    expect(clusters.map((c) => [c.from, c.to, c.items.length])).toEqual([[0, 10, 2], [80, 80, 1], [500, 500, 1]]);
    const dense = clusterMarks(Array.from({ length: 200 }, (_, i) => ({ at_ms: i * 7 })), (ms) => ms, 40).map(clusterCentre);
    expect(dense.every((x, i) => i === 0 || x - (dense[i - 1] ?? 0) >= 40)).toBe(true);
  });

  it("colours a dot by the severity its alert opened with", async () => {
    const alert = (await replay({ scenario: "independent_critical" })).alerts.find((a) => a.id === "payments");
    if (!alert) throw new Error("no alert");
    expect(dotKind({ ...alert, initial_severity: "Warning" }, undefined)).toBe("affected");
    expect(dotKind({ ...alert, severity: "Warning", initial_severity: "Critical" }, undefined)).toBe("critical");
    expect(dotKind({ ...alert, initial_severity: undefined }, undefined)).toBe("critical");
  });

  it("labels a shared page marker with its first and last time", async () => {
    const html = render(await replay({ scenario: "missing_topology" }), "missing_topology");
    expect(html).toMatch(/<span>\+0:44 –<\/span><span>\+0:5\d<\/span>/);
  });

  it("keeps an acknowledgement where it happened, on its own row when a page is close", async () => {
    const r = await replay({ scenario: "node_loss" });
    const page = r.pages[0];
    const ack = r.timeline?.[0];
    if (!page || !ack) throw new Error("no events");
    const markers = (ackAt: number, pageAt: number) => {
      const html = render({ ...r, pages: [{ ...page, at_ms: pageAt }], timeline: [{ ...ack, at_ms: ackAt }] }, "node_loss");
      return [...html.matchAll(/-translate-x-1\/2 flex-col items-center" style="left:([\d.]+)px;top:([\d.]+)px"/g)].map((m) => [Number(m[1]), Number(m[2])] as const);
    };
    const [bell, check] = markers(30_000, 31_000);
    if (!bell || !check) throw new Error("no markers");
    expect(check[0]).toBeLessThan(bell[0]);
    expect(check[1]).toBeGreaterThan(bell[1]);
  });
});

describe("what the summary claims", () => {
  const near = (missing: ReplayResult) => missing.alerts.filter((a) => a.suggested_group_id).map((a) => ({ alert_id: a.id, group_id: "alert-1" }));

  it("tells confirmed alerts from the ones a trial change joined", async () => {
    const missing = await replay({ scenario: "missing_topology" });
    const r = await replay({ scenario: "missing_topology", overrides: near(missing) });
    const main = r.groups.find((g) => g.id === "alert-1");
    if (!main) throw new Error("no group");
    expect([groupMakeup(main, r), main.alert_count]).toEqual([{ matched: 3, joined: 29 }, 32]);
    const html = render(r, "missing_topology");
    expect(html).toContain("explains 3 of 41 alerts. Trial changes joined 29 more, so 32 are one incident.");
  });

  it("still says what is grouped once the other node reports are split off", async () => {
    const missing = await replay({ scenario: "missing_topology" });
    const reports = missing.alerts.filter((a) => a.group_id === "alert-1" && a.id !== "alert-1").map((a) => ({ alert_id: a.id, group_id: a.id }));
    expect(reports).toHaveLength(2);
    const html = render(await replay({ scenario: "missing_topology", overrides: [...near(missing), ...reports] }), "missing_topology");
    expect(html).toContain("so 30 alerts are one incident. A shared cause is not confirmed.");
    expect(html).not.toMatch(/none were grouped|no alerts are grouped|One failing node/);
  });

  it("says nothing is grouped only when every group has one alert", async () => {
    const history = await replay({ scenario: "history" });
    const calm = { ...history, groups: history.groups.map((g) => ({ ...g, severity: "Warning" as const })) };
    expect(render(calm, "history")).toContain("none were grouped");
    expect(render({ ...calm, groups: calm.groups.map((g, i) => (i ? g : { ...g, alert_count: 2 })) }, "history")).not.toContain("none were grouped");
    expect(render(calm, "history")).toContain("1 of 1 alert active");
  });

  it("uses the agreed Polish and English wording", () => {
    const values = (dictionary: object) => Object.entries(dictionary).filter(([key]) => key.startsWith("replay.")).map(([, value]) => String(value)).join("\n");
    expect(values(pl)).not.toMatch(/zmyślon|niezależny/i);
    expect(values(en)).not.toMatch(/invented/i);
    expect([pl["replay.scenarioIndependentCritical"], pl["replay.tabIndependentCritical"]]).toEqual(["Syntetyczny: osobny alert krytyczny", "Osobny alert krytyczny"]);
  });
});

describe("trial changes", () => {
  it("moves an alert once and undoes a batch as one step", () => {
    const [a, b] = [{ alert_id: "a", group_id: "x" }, { alert_id: "b", group_id: "x" }];
    const steps = withStep(withStep([], [a, b]), [{ ...a, group_id: "a" }]);
    expect(steps).toEqual([[b], [{ alert_id: "a", group_id: "a" }]]);
  });

  it("keeps the whole period even if the replay stopped early", () => {
    expect(pinRange({ kind: "1h" }, 5)).toEqual({ kind: "custom", from_ms: 5, until_ms: 5 + HOUR_MS });
  });

  it("offers only valid changes", async () => {
    const missing = await replay({ scenario: "missing_topology" });
    const pod = missing.alerts.find((a) => a.id === "alert-2");
    const root = missing.alerts.find((a) => a.id === "alert-1");
    if (!pod || !root) throw new Error("no alert");
    expect([mergeTarget(pod, missing), canSplit(pod)]).toEqual(["alert-1", false]);
    expect([mergeTarget(root, missing), canSplit(root)]).toEqual([null, false]);
    expect(mergeTarget({ ...pod, suggested_group_id: "alert-9" }, missing)).toBeNull();
    expect(mergeTarget({ ...root, suggested_group_id: "alert-2" }, missing)).toBeNull();
  });

  it("applies them in the demo with the server's rules", async () => {
    const merged = await replay({ scenario: "missing_topology", overrides: [{ alert_id: "alert-2", group_id: "alert-1" }] });
    expect([merged.incident_count, merged.alerts.find((a) => a.id === "alert-2")?.group_id]).toEqual([38, "alert-1"]);
    const split = await replay({ scenario: "node_loss", overrides: [{ alert_id: "alert-2", group_id: "alert-2" }] });
    expect([split.incident_count, split.initial_pages]).toEqual([2, 2]);
    expect(split.timeline).toEqual([{ at_ms: 35_000, group_id: "alert-1", alert_id: "alert-1", kind: "ack", severity: "Warning" }]);
    for (const [alert_id, group_id] of [["alert-1", "alert-1"], ["alert-2", "alert-3"], ["nope", "nope"]] as const) {
      await expect(replay({ scenario: "node_loss", overrides: [{ alert_id, group_id }] })).rejects.toMatchObject({ status: 400 });
    }
  });
});

describe("demo replay", () => {
  it("returns consistent counts for every scenario", async () => {
    for (const scenario of REPLAY_SCENARIOS) {
      const r = await replay({ scenario });
      const ids = new Set(r.groups.map((g) => g.id));
      expect(r.scenario).toBe(scenario);
      expect(r.alert_count).toBe(r.alerts.length);
      expect(r.incident_count).toBe(r.groups.length);
      expect(r.initial_pages + r.repeat_pages).toBe(r.pages.length);
      expect(r.missed_criticals).toBe(scenario === "history" ? null : 0);
      for (const g of r.groups) {
        const own = r.alerts.filter((a) => a.group_id === g.id);
        expect(own.some((a) => a.id === g.id)).toBe(true);
        expect([own.length, own.filter((a) => a.active).length]).toEqual([g.alert_count, g.active_count]);
      }
      expect(r.pages.every((p) => ids.has(p.group_id))).toBe(true);
      expect(r.alerts.every((a) => a.suggested_group_id === null || ids.has(a.suggested_group_id))).toBe(true);
    }
  });

  it("follows the server's paging rules", async () => {
    const node = await replay({ scenario: "node_loss" });
    expect([node.alert_count, node.incident_count, node.initial_pages, node.repeat_pages]).toEqual([41, 1, 1, 0]);
    expect(node.pages[0]).toMatchObject({ at_ms: 30_000, reason: "Initial response window elapsed", repeat: false });
    const independent = await replay({ scenario: "independent_critical" });
    expect(independent.pages.find((p) => p.group_id === "payments")).toMatchObject({ at_ms: 20_000, severity: "Critical", repeat: false });
    const impact = await replay({ scenario: "impact_change" });
    expect(impact.pages.map((p) => [p.at_ms, p.repeat])).toEqual([[30_000, false], [80_000, true]]);
    const missing = await replay({ scenario: "missing_topology" });
    expect(missing.incident_count).toBeGreaterThan(1);
    expect(missing.alerts.some((a) => a.suggested_group_id === "alert-1")).toBe(true);
  });

  it("replays only production incidents, honours the period and changes nothing", async () => {
    const list = () => api.query<Incident[]>("/api/incidents?include_test=true&include_grouped=true");
    const before = await list();
    const week = await replay({ scenario: "history", from_ms: Date.now() - MAX_RANGE_MS, until_ms: Date.now() });
    const recent = await replay({ scenario: "history", from_ms: Date.now() - HOUR_MS, until_ms: Date.now() });
    const real = new Set(before.filter((i) => !i.is_test).map((i) => i.id));
    expect(week.alerts.every((a) => real.has(a.id))).toBe(true);
    expect(recent.alert_count).toBeGreaterThan(0);
    expect(recent.alert_count).toBeLessThan(week.alert_count);
    expect((await list()).map((i) => i.id).sort()).toEqual(before.map((i) => i.id).sort());
    await expect(replay({ scenario: "history", from_ms: 0, until_ms: Date.now() })).rejects.toMatchObject({ status: 400 });
  });
});

describe("reading order", () => {
  it("leads with the group that gathered the most, then with severity", async () => {
    const r = await replay({ scenario: "independent_critical" });
    expect(sortGroups(r.groups).map((g) => g.id)).toEqual(["alert-1", "payments"]);
  });

  it("folds runs of alerts but never the one that paged", async () => {
    const r = await replay({ scenario: "impact_change" });
    const folded = foldTimeline(groupTimeline(r.alerts, r.pages, r.timeline));
    expect(folded.map((e) => e.kind)).toEqual(["alert", "burst", "page", "burst", "event", "page", "burst"]);
    expect(folded.flatMap((e) => (e.kind === "burst" ? [[e.alerts.length, e.isQuiet]] : []))).toEqual([[29, false], [2, true], [9, true]]);
    expect(r.pages.map((p) => p.alert_id)).toEqual(["alert-1", "checkout"]);
  });
});

describe("replay view", () => {
  it("links to incidents only for history", async () => {
    expect(render(await replay({ scenario: "history" }), "history")).toContain("/incidents/inc_");
    const synthetic = render(await replay({ scenario: "node_loss" }), "node_loss");
    expect(synthetic).not.toContain("/incidents/");
    expect(synthetic).toContain("node/worker-a");
    expect(synthetic).not.toContain("Possible links");
    expect(render(await replay({ scenario: "missing_topology" }), "missing_topology")).toContain("29 alerts may belong to");
    expect(synthetic).toContain("+0:30");
    expect(synthetic).not.toContain("1970");
  });

  it("says when checks were not measured, data is cut or nothing was found", async () => {
    const base = await replay({ scenario: "history" });
    expect(render(base, "history")).toContain("Not measured");
    expect(render({ ...base, truncated: true }, "history")).toContain("replay stopped early");
    expect(render({ ...base, groups: [], alerts: [], pages: [] }, "history")).toContain("Nothing to replay");
  });

  it("keeps pages and full counts visible while a long alert list is collapsed", async () => {
    const html = render(await replay({ scenario: "impact_change" }), "impact_change");
    expect(html).toContain("42 alerts became 2 pages");
    expect(html).toContain("Repeat page<");
    // Which alert paged is said in the summary and next to the page itself.
    expect(html).toContain("paged again at +1:20: <span");
    expect(html).toContain("Triggered by Checkout unavailable");
    expect(html).toContain("9 alerts joined, with no new page");
  });

  it("shows timeline events and survives servers without them", async () => {
    const r = await replay({ scenario: "node_loss" });
    expect(render(r, "node_loss")).toContain("Acknowledged: KubeletInstanceUnreachable");
    const severity = { at_ms: 1_000, group_id: "alert-1", alert_id: "alert-1", kind: "severity" as const, severity: "High" as const };
    expect(render({ ...r, timeline: [severity] }, "node_loss")).toContain("Severity is now High");
    const unknown = { ...severity, kind: "later" as never };
    expect(render({ ...r, timeline: [unknown] }, "node_loss")).toContain("What happened");
    expect(render({ ...r, timeline: undefined }, "node_loss")).not.toContain("Acknowledged:");
  });

  it("places alerts without a node last and explains the gap", async () => {
    const r = await replay({ scenario: "missing_topology" });
    const a = r.alerts.find((x) => !x.node);
    if (!a) throw new Error("no alert");
    expect(render({ ...r, groups: r.groups.filter((g) => g.id === a.group_id) }, "missing_topology")).toContain("Node unknown");
    expect(byNode([a, { ...a, id: "b", node: "worker-1" }]).map((b) => b.node)).toEqual(["worker-1", ""]);
    const page = { group_id: a.group_id, at_ms: a.started_at_ms, reason: "", severity: a.severity, repeat: false };
    expect(groupTimeline([a], [page]).map((e) => e.kind)).toEqual(["alert", "page"]);
  });
});

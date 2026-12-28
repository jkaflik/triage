import { describe, expect, it } from "vitest";
import {
  buildPromqlSegments,
  buildPromqlTableRows,
  computeYDomain,
  extractGeneratorUrlExpression,
  extractIncidentPromql,
  formatPromqlTickLabels,
  formatPromqlValue,
  hasPromqlTrigger,
  normalizePromqlY,
} from "./promql";
import type { Incident, PromqlPoint, PromqlSeries } from "./types";

function incident(over: Partial<Incident> = {}): Incident {
  return {
    id: "inc_1",
    source_type: "alertmanager",
    source_id: "default",
    correlation_key: "fp-1",
    title: "Disk almost full",
    summary: "Disk usage is high.",
    severity: "Warning",
    status: "New",
    activity_state: "Live",
    requires_ack: true,
    is_test: false,
    dry_run: false,
    time_scale: 1,
    attributes: {},
    evidence_refs: [],
    signal_count: 1,
    created_at_ms: 0,
    updated_at_ms: 0,
    last_signal_at_ms: 0,
    ...over,
  };
}

function series(points: PromqlPoint[], over: Partial<PromqlSeries> = {}): PromqlSeries {
  return {
    id: "0",
    label: "up",
    metric: { __name__: "up" },
    matched_incident: true,
    match_score: 3,
    latest_value: points.at(-1)?.value ?? null,
    latest_at_ms: points.at(-1)?.ts_ms ?? null,
    points,
    ...over,
  };
}

function expectFiniteDomainEnclosing(
  domain: ReturnType<typeof computeYDomain>,
  low: number,
  high: number,
): void {
  expect(Number.isFinite(domain.min)).toBe(true);
  expect(Number.isFinite(domain.max)).toBe(true);
  expect(domain.min).toBeLessThan(domain.max);
  expect(domain.min).toBeLessThanOrEqual(low);
  expect(domain.max).toBeGreaterThanOrEqual(high);
  expect(domain.ticks).toHaveLength(3);
  expect(domain.ticks[0]).toBe(domain.min);
  expect(domain.ticks[1]).toBeGreaterThan(domain.min);
  expect(domain.ticks[1]).toBeLessThan(domain.max);
  expect(domain.ticks[2]).toBe(domain.max);
  for (const tick of domain.ticks) expect(Number.isFinite(tick)).toBe(true);
}

describe("PromQL trigger detection", () => {
  it("extracts expressions from explicit attributes and generatorURL queries", () => {
    expect(extractGeneratorUrlExpression("https://prometheus.example.com/graph?g0.expr=up%7Bjob%3D%22api%22%7D+%3D%3D+0&g0.tab=1")).toBe(
      'up{job="api"} == 0',
    );
    expect(extractGeneratorUrlExpression("https://vm.example.com/vmui?foo=1&expr=rate(http_errors%5B5m%5D)%3E0#graph")).toBe(
      "rate(http_errors[5m])>0",
    );
    expect(extractGeneratorUrlExpression("https://prometheus.example.com/graph?g0.tab=1")).toBeUndefined();
    expect(extractGeneratorUrlExpression("not a url")).toBeUndefined();
    expect(extractGeneratorUrlExpression("")).toBeUndefined();
    expect(extractGeneratorUrlExpression("https://prometheus.example.com/graph?g0.expr=up+%3D%3D+0")).toBe("up == 0");
  });

  it("detects trigger attributes only for Alertmanager incidents", () => {
    expect(hasPromqlTrigger(incident({ attributes: { promql: "up == 0" } }))).toBe(true);
    expect(hasPromqlTrigger(incident({ attributes: { expr: "  rate(jobs[5m]) > 0 " } }))).toBe(true);
    expect(
      hasPromqlTrigger(
        incident({ attributes: { generator_url: "https://prometheus.example.com/graph?g0.expr=up%20%3D%3D%200" } }),
      ),
    ).toBe(true);
    expect(hasPromqlTrigger(incident({ attributes: { generator_url: "https://prometheus.example.com/graph?g0.tab=1" } }))).toBe(false);
    expect(hasPromqlTrigger(incident({ attributes: { promql: "   " } }))).toBe(false);
    expect(hasPromqlTrigger(incident({ attributes: {} }))).toBe(false);
    expect(hasPromqlTrigger(incident({ source_type: "frigate", attributes: { promql: "up == 0" } }))).toBe(false);
    expect(extractIncidentPromql(incident({ attributes: { promql: "up", expr: "other" } }))).toBe("up");
  });
});

describe("PromQL value formatting", () => {
  it("formats integers, decimals and compact magnitudes cleanly", () => {
    expect(formatPromqlValue(0)).toBe("0");
    expect(formatPromqlValue(1)).toBe("1");
    expect(formatPromqlValue(42)).toBe("42");
    expect(formatPromqlValue(123.456)).toBe("123.5");
    expect(formatPromqlValue(12.3456)).toBe("12.35");
    expect(formatPromqlValue(1.23456)).toBe("1.235");
    expect(formatPromqlValue(0.9532)).toBe("0.9532");
    expect(formatPromqlValue(0.5)).toBe("0.5");
    expect(formatPromqlValue(0.0000123)).toBe("0.0000123");
    expect(formatPromqlValue(1250)).toBe("1.25K");
    expect(formatPromqlValue(12_400)).toBe("12.4K");
    expect(formatPromqlValue(2_500_000)).toBe("2.5M");
    expect(formatPromqlValue(1_200_000_000)).toBe("1.2B");
    expect(formatPromqlValue(-0.25)).toBe("-0.25");
    expect(formatPromqlValue(999_950)).toBe("1M");
    expect(formatPromqlValue(-1_500)).toBe("-1.5K");
  });

  it("handles non-finite values without producing scientific notation", () => {
    expect(formatPromqlValue(Number.NaN)).toBe("NaN");
    expect(formatPromqlValue(Infinity)).toBe("+Inf");
    expect(formatPromqlValue(-Infinity)).toBe("-Inf");
    expect(formatPromqlValue(1e-9)).not.toContain("e");
  });
});

describe("PromQL segment building", () => {
  it("splits points across gaps larger than 2.5 steps or 60 seconds", () => {
    const points: PromqlPoint[] = [
      { ts_ms: 30_000, value: 1 },
      { ts_ms: 0, value: 1 },
      { ts_ms: 30_000 + 75_000, value: 1 },
      { ts_ms: 120_000 + 75_001, value: 1 },
    ];
    expect(buildPromqlSegments(points, 30)).toEqual([
      [
        { ts_ms: 0, value: 1 },
        { ts_ms: 30_000, value: 1 },
        { ts_ms: 105_000, value: 1 },
      ],
      [{ ts_ms: 195_001, value: 1 }],
    ]);
  });

  it("keeps single isolated points as one-point segments and ignores non-finite points", () => {
    expect(buildPromqlSegments([], 30)).toEqual([]);
    expect(buildPromqlSegments([{ ts_ms: 1_000, value: 1 }], 30)).toEqual([[{ ts_ms: 1_000, value: 1 }]]);
    expect(
      buildPromqlSegments(
        [
          { ts_ms: 0, value: 1 },
          { ts_ms: 0, value: Number.NaN },
          { ts_ms: 20_000, value: 2 },
          { ts_ms: 80_000, value: 3 },
        ],
        15,
      ),
    ).toEqual([
      [
        { ts_ms: 0, value: 1 },
        { ts_ms: 20_000, value: 2 },
        { ts_ms: 80_000, value: 3 },
      ],
    ]);
  });
});

describe("PromQL y-domain", () => {
  it("returns three nice ticks covering the data", () => {
    const domain = computeYDomain([series([{ ts_ms: 0, value: 91 }, { ts_ms: 1, value: 94 }])]);
    expect(domain.ticks).toHaveLength(3);
    expect(domain.min).toBe(domain.ticks[0]);
    expect(domain.max).toBe(domain.ticks[2]);
    expect(domain.min).toBeLessThanOrEqual(91);
    expect(domain.max).toBeGreaterThanOrEqual(94);
    expect(domain.ticks[1]).toBeGreaterThan(domain.min);
    expect(domain.ticks[1]).toBeLessThan(domain.max);
  });

  it("handles flat constant series like 1, 0 and 42 gracefully", () => {
    const one = computeYDomain([series([{ ts_ms: 0, value: 1 }, { ts_ms: 30_000, value: 1 }])]);
    expect(one.ticks).toHaveLength(3);
    expect(one.min).toBeLessThan(1);
    expect(one.max).toBeGreaterThan(1);
    expect(one.ticks).toContain(1);

    const zero = computeYDomain([series([{ ts_ms: 0, value: 0 }])]);
    expect(zero).toEqual({ min: 0, max: 1, ticks: [0, 0.5, 1] });

    const fortyTwo = computeYDomain([series([{ ts_ms: 0, value: 42 }])]);
    expect(fortyTwo.ticks).toHaveLength(3);
    expect(fortyTwo.min).toBeLessThan(42);
    expect(fortyTwo.max).toBeGreaterThan(42);
  });

  it("returns a safe default domain when there are no finite values", () => {
    expect(computeYDomain([])).toEqual({ min: 0, max: 1, ticks: [0, 0.5, 1] });
    expect(computeYDomain([series([{ ts_ms: 0, value: Number.NaN }])])).toEqual({ min: 0, max: 1, ticks: [0, 0.5, 1] });
  });

  it("covers negative and fractional ranges", () => {
    const negative = computeYDomain([series([{ ts_ms: 0, value: -10 }, { ts_ms: 1, value: -2 }])]);
    expect(negative.ticks).toHaveLength(3);
    expect(negative.min).toBeLessThanOrEqual(-10);
    expect(negative.max).toBeGreaterThanOrEqual(-2);
    const fractional = computeYDomain([series([{ ts_ms: 0, value: 0.1 }, { ts_ms: 1, value: 0.3 }])]);
    expect(fractional.ticks).toHaveLength(3);
    expect(fractional.min).toBeLessThanOrEqual(0.1);
    expect(fractional.max).toBeGreaterThanOrEqual(0.3);
  });

  it("keeps tiny-magnitude ranges strictly increasing with distinct tick labels for [1e-14, 2e-14]", () => {
    const domain = computeYDomain([series([{ ts_ms: 0, value: 1e-14 }, { ts_ms: 1, value: 2e-14 }])]);
    expectFiniteDomainEnclosing(domain, 1e-14, 2e-14);
    const labels = formatPromqlTickLabels(domain.ticks);
    expect(new Set(labels).size).toBe(3);
    expect(labels.every((l) => l !== "0")).toBe(true);
  });

  it("preserves ULP precision and distinct tick labels for [1e12, 1e12 + 1]", () => {
    const domain = computeYDomain([series([{ ts_ms: 0, value: 1e12 }, { ts_ms: 1, value: 1e12 + 1 }])]);
    expectFiniteDomainEnclosing(domain, 1e12, 1e12 + 1);
    const labels = formatPromqlTickLabels(domain.ticks);
    expect(new Set(labels).size).toBe(3);
  });

  it("does not clip small ranges enclosing [1.2e-10, 3.2e-10]", () => {
    const domain = computeYDomain([series([{ ts_ms: 0, value: 1.2e-10 }, { ts_ms: 1, value: 3.2e-10 }])]);
    expectFiniteDomainEnclosing(domain, 1.2e-10, 3.2e-10);
  });

  it("handles extreme float ranges [-9.5e307, 9.5e307] without span overflow or NaN", () => {
    const domain = computeYDomain([series([{ ts_ms: 0, value: -9.5e307 }, { ts_ms: 1, value: 9.5e307 }])]);
    expectFiniteDomainEnclosing(domain, -9.5e307, 9.5e307);
    expect(normalizePromqlY(-9.5e307, domain.min, domain.max)).toBe(0);
    expect(normalizePromqlY(0, domain.min, domain.max)).toBe(0.5);
    expect(normalizePromqlY(9.5e307, domain.min, domain.max)).toBe(1);
    const labels = formatPromqlTickLabels(domain.ticks);
    expect(new Set(labels).size).toBe(3);
  });
});

describe("PromQL table rows", () => {
  it("prefers instant rows and falls back to the latest series points", () => {
    const instant = [
      { label: "up", metric: {}, matched_incident: true, match_score: 1, value: 1, timestamp_ms: 10 },
    ];
    expect(buildPromqlTableRows({ instant, series: [] })).toEqual(instant);
    const fallback = buildPromqlTableRows({
      instant: [],
      series: [
        series([{ ts_ms: 1_000, value: 2 }, { ts_ms: 2_000, value: 3 }], { label: "node-b", matched_incident: false }),
        series([{ ts_ms: 3_000, value: 4 }], { label: "empty", latest_value: null, latest_at_ms: null, points: [] }),
      ],
    });
    expect(fallback).toEqual([
      {
        label: "node-b",
        metric: { __name__: "up" },
        matched_incident: false,
        match_score: 3,
        value: 3,
        timestamp_ms: 2_000,
      },
    ]);
  });
});

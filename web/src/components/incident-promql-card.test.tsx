// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IncidentPromqlCard } from "@/components/incident-promql-card";
import { setActiveLocale } from "@/lib/i18n";
import type { Incident, PromqlIncidentResponse, PromqlRange, PromqlSeries } from "@/lib/types";

const mocks = vi.hoisted(() => ({ useIncidentPromql: vi.fn() }));
vi.mock("@/lib/queries", () => ({ useIncidentPromql: mocks.useIncidentPromql }));

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);
const T_END = T0 + 3_600_000;

function makeSeries(over: Partial<PromqlSeries> = {}): PromqlSeries {
  const points = over.points ?? [
    { ts_ms: T0, value: 90.2 },
    { ts_ms: T0 + 30_000, value: 90.8 },
    { ts_ms: T0 + 60_000, value: 90.5 },
  ];
  const last = points.at(-1);
  return {
    id: "0",
    label: "node-b.example.com · /var/lib/data",
    metric: {
      __name__: "node_filesystem_usage_percent",
      instance: "node-b.example.com",
      mountpoint: "/var/lib/data",
    },
    matched_incident: true,
    match_score: 6,
    latest_value: last?.value ?? null,
    latest_at_ms: last?.ts_ms ?? null,
    points,
    ...over,
  };
}

function makeData(over: Partial<PromqlIncidentResponse> = {}): PromqlIncidentResponse {
  const matched = over.series?.[0] ?? makeSeries();
  const secondary =
    over.series?.[1] ??
    makeSeries({
      id: "1",
      label: "node-a.example.com · /var/lib/data",
      metric: { __name__: "node_filesystem_usage_percent", instance: "node-a.example.com" },
      matched_incident: false,
      match_score: 0,
      points: [
        { ts_ms: T0, value: 64.1 },
        { ts_ms: T0 + 30_000, value: 64.4 },
        { ts_ms: T0 + 60_000, value: 64.2 },
      ],
    });
  const series = over.series ?? [matched, secondary];
  const instant =
    over.instant ??
    series.map((item) => ({
      label: item.label,
      metric: item.metric,
      matched_incident: item.matched_incident,
      match_score: item.match_score,
      value: item.latest_value ?? 0,
      timestamp_ms: item.latest_at_ms ?? T_END,
    }));
  return {
    ok: true,
    configured: true,
    incident_id: "inc_1",
    expr: "100 * (1 - node_filesystem_avail_bytes / node_filesystem_size_bytes)",
    generator_url: "https://prometheus.example.com/graph?g0.expr=100&g0.tab=0",
    range: "1h",
    window_mode: "live",
    start_ms: T0,
    end_ms: T_END,
    step_sec: 30,
    opened_at_ms: T0 + 120_000,
    resolved_at_ms: null,
    truncated_series: 0,
    series,
    instant,
    error: "",
    ...over,
  };
}

function makeIncident(over: Partial<Incident> = {}): Incident {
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
    attributes: { generator_url: "https://prometheus.example.com/graph?g0.expr=up%20%3D%3D%200" },
    evidence_refs: [],
    signal_count: 1,
    created_at_ms: T0,
    updated_at_ms: T0,
    last_signal_at_ms: T0,
    ...over,
  };
}

const refetch = vi.fn();

function mockQuery(
  data: PromqlIncidentResponse | undefined,
  options: { error?: Error | null; isError?: boolean; isFetching?: boolean } = {},
) {
  mocks.useIncidentPromql.mockImplementation(() => ({
    data,
    error: options.error ?? null,
    isError: options.isError ?? Boolean(options.error),
    isFetching: options.isFetching ?? false,
    refetch,
  }));
}

function clickLabel(text: string) {
  const node = screen.getByText(text);
  fireEvent.click(node.closest("button") ?? node);
}

beforeEach(() => {
  setActiveLocale("en");
  refetch.mockReset();
  mocks.useIncidentPromql.mockReset();
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
    configurable: true,
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("IncidentPromqlCard", () => {
  it("renders a calm chart with three gridlines, reference markers, series styling and refresh", () => {
    mockQuery(makeData({ truncated_series: 2 }));
    const { container } = render(<IncidentPromqlCard incident={makeIncident()} />);

    expect(mocks.useIncidentPromql).toHaveBeenCalledWith("inc_1", "1h", true);
    expect(screen.getByText("Metric over time")).toBeTruthy();
    expect(screen.getByText("live")).toBeTruthy();
    expect(screen.getAllByText("90.5").length).toBeGreaterThan(0);

    expect(screen.getByRole("img", { name: /PromQL metric chart/i })).toBeTruthy();
    expect(container.querySelectorAll('[data-gridline="true"]')).toHaveLength(3);
    expect(container.querySelector('[data-reference="opened"]')).toBeTruthy();
    expect(container.querySelector('[data-reference="resolved"]')).toBeNull();

    const matchedLine = container.querySelector('polyline[data-series-line="0"]');
    const secondaryLine = container.querySelector('polyline[data-series-line="1"]');
    expect(matchedLine?.getAttribute("stroke")).toBe("var(--primary)");
    expect(matchedLine?.getAttribute("stroke-width")).toBe("2");
    expect(secondaryLine?.getAttribute("stroke")).toBe("var(--muted-foreground)");
    expect(secondaryLine?.getAttribute("stroke-width")).toBe("1.25");

    expect(screen.getAllByText("node-b.example.com · /var/lib/data").length).toBeGreaterThan(0);
    expect(screen.getByText("node-a.example.com · /var/lib/data")).toBeTruthy();
    expect(screen.getByText("2 more series not shown.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Refresh metrics" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("switches between Chart and Table and requests another range", () => {
    mocks.useIncidentPromql.mockImplementation((_id: string, range: PromqlRange) => ({
      data: makeData({
        range,
        series: [makeSeries({ label: `range ${range}` })],
      }),
      error: null,
      isFetching: false,
      refetch,
    }));
    const { container } = render(<IncidentPromqlCard incident={makeIncident()} />);
    expect(container.querySelector("svg[data-promql-chart]")).toBeTruthy();
    expect(screen.getAllByText("range 1h").length).toBeGreaterThan(0);

    clickLabel("Table");
    expect(container.querySelector("table[data-promql-table]")).toBeTruthy();
    expect(container.querySelector("svg[data-promql-chart]")).toBeNull();
    expect(container.querySelector("table")?.textContent).toContain("range 1h");
    expect(container.querySelector("table")?.textContent).toContain("__name__=node_filesystem_usage_percent");
    expect(container.querySelector("table")?.textContent).toContain("90.5");

    fireEvent.click(screen.getByRole("button", { name: "6h" }));
    expect(mocks.useIncidentPromql).toHaveBeenLastCalledWith("inc_1", "6h", true);
    expect(screen.getByRole("button", { name: "6h" }).getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector("table")?.textContent).toContain("range 6h");

    clickLabel("Chart");
    expect(container.querySelector("svg[data-promql-chart]")).toBeTruthy();
    expect(container.querySelector("table[data-promql-table]")).toBeNull();
  });

  it("shows a keyboard tooltip with timestamp and formatted values, and filters secondary series", () => {
    mockQuery(makeData());
    const { container } = render(<IncidentPromqlCard incident={makeIncident()} />);
    const chart = screen.getByRole("img", { name: /PromQL metric chart/i });

    chart.focus();
    fireEvent.keyDown(chart, { key: "ArrowRight" });
    let tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("90.2");
    expect(tooltip.textContent).toContain("64.1");

    fireEvent.keyDown(chart, { key: "ArrowRight" });
    tooltip = screen.getByRole("tooltip");
    expect(tooltip.textContent).toContain("90.8");
    expect(tooltip.textContent).toContain("64.4");

    fireEvent.keyDown(chart, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();

    vi.spyOn(chart, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      right: 720,
      bottom: 220,
      width: 720,
      height: 220,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    fireEvent.pointerMove(chart, { clientX: 55 });
    expect(screen.getByRole("tooltip").textContent).toContain("90.2");
    fireEvent.pointerLeave(chart);
    expect(screen.queryByRole("tooltip")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Only matched" }));
    expect(screen.queryByText("node-a.example.com · /var/lib/data")).toBeNull();
    expect(container.querySelector('polyline[data-series-line="1"]')).toBeNull();
    expect(screen.getAllByText("node-b.example.com · /var/lib/data").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(screen.getByText("node-a.example.com · /var/lib/data")).toBeTruthy();
  });

  it("breaks lines across gaps, draws isolated points as dots and marks resolved incidents", () => {
    mockQuery(
      makeData({
        window_mode: "frozen",
        resolved_at_ms: T0 + 500_000,
        series: [
          makeSeries({
            points: [
              { ts_ms: T0, value: 1 },
              { ts_ms: T0 + 30_000, value: 2 },
              { ts_ms: T0 + 60_000, value: 3 },
              { ts_ms: T0 + 600_000, value: 4 },
              { ts_ms: T0 + 630_000, value: 5 },
            ],
          }),
          makeSeries({
            id: "1",
            label: "isolated",
            matched_incident: false,
            points: [{ ts_ms: T0 + 300_000, value: 7 }],
          }),
        ],
        instant: [],
      }),
    );
    const { container } = render(<IncidentPromqlCard incident={makeIncident()} />);
    const lines = container.querySelectorAll('polyline[data-series-line="0"]');
    expect(lines).toHaveLength(2);
    expect(lines[0]!.getAttribute("points")?.split(" ")).toHaveLength(3);
    expect(lines[1]!.getAttribute("points")?.split(" ")).toHaveLength(2);
    expect(container.querySelectorAll('[data-isolated-point="true"]')).toHaveLength(1);
    expect(container.querySelector('[data-reference="resolved"]')).toBeTruthy();
    expect(screen.getByText("frozen")).toBeTruthy();
  });

  it("renders the unconfigured compact fallback with expression, copy and safe link only", () => {
    mockQuery(
      makeData({
        configured: false,
        expr: "up == 0",
        generator_url: "https://prometheus.example.com/graph?g0.expr=up%20%3D%3D%200",
        series: [],
        instant: [],
        ok: true,
        error: "",
      }),
    );
    const { container, unmount } = render(<IncidentPromqlCard incident={makeIncident()} />);
    expect(screen.getByText("up == 0")).toBeTruthy();
    expect(screen.getByText(/Add a Prometheus URL in Sources/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy PromQL expression" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in Prometheus" }).getAttribute("href")).toBe(
      "https://prometheus.example.com/graph?g0.expr=up%20%3D%3D%200",
    );
    expect(container.querySelector("svg[data-promql-chart]")).toBeNull();
    unmount();

    mockQuery(
      makeData({
        configured: false,
        expr: "up == 0",
        generator_url: "javascript:alert(1)",
        series: [],
        instant: [],
        ok: true,
        error: "",
      }),
    );
    const unsafe = render(<IncidentPromqlCard incident={makeIncident()} />);
    expect(unsafe.queryByRole("link", { name: "Open in Prometheus" })).toBeNull();
    unsafe.unmount();

    mockQuery(makeData({ configured: false, expr: "", generator_url: "", series: [], instant: [], ok: true, error: "" }));
    const hidden = render(<IncidentPromqlCard incident={makeIncident()} />);
    expect(hidden.container.firstChild).toBeNull();
  });

  it("renders configured errors, collapsible PromQL footer and query failures with retry", () => {
    mockQuery(
      makeData({
        ok: false,
        error: "Could not reach Prometheus API",
        series: [],
        instant: [],
      }),
    );
    const { unmount } = render(<IncidentPromqlCard incident={makeIncident()} />);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Could not reach Prometheus API");

    fireEvent.click(screen.getByText("PromQL expression"));
    expect(screen.getByText(/node_filesystem_avail_bytes/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Open in Prometheus" }).getAttribute("href")).toBe(
      "https://prometheus.example.com/graph?g0.expr=100&g0.tab=0",
    );
    unmount();

    mockQuery(undefined, { error: new Error("Network down") });
    render(<IncidentPromqlCard incident={makeIncident()} />);
    expect(screen.getByRole("alert").textContent).toContain("Network down");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("surfaces refetch errors alongside retained data and labels the actual displayed range", () => {
    mockQuery(makeData({ range: "1h" }), { error: new Error("Refresh failed"), isError: true });
    const first = render(<IncidentPromqlCard incident={makeIncident()} />);
    expect(screen.getByRole("alert").textContent).toContain("Refresh failed");
    expect(first.container.querySelector("svg[data-promql-chart]")).toBeTruthy();
    expect(first.container.querySelector('[data-promql-range="1h"]')).toBeTruthy();
    expect(screen.getByRole("button", { name: "1h" }).getAttribute("aria-pressed")).toBe("true");
    first.unmount();

    mocks.useIncidentPromql.mockImplementation((_id: string, requested: PromqlRange) => ({
      data: makeData({ range: "1h", series: [makeSeries({ label: "retained 1h" })] }),
      error: new Error(requested === "6h" ? "6h query failed" : "Refresh failed"),
      isError: true,
      isFetching: false,
      refetch,
    }));
    const { container } = render(<IncidentPromqlCard incident={makeIncident()} />);
    fireEvent.click(screen.getByRole("button", { name: "6h" }));
    expect(mocks.useIncidentPromql).toHaveBeenLastCalledWith("inc_1", "6h", true);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("6h query failed");
    expect(alert.textContent).toContain("Could not load 6h metrics. Showing 1h instead.");
    expect(container.querySelector('[data-promql-range-badge="1h"]')?.textContent).toBe("1h");
    expect(screen.getByRole("button", { name: "1h" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByRole("button", { name: "6h" }).getAttribute("aria-pressed")).toBe("false");
    expect(container.querySelector("svg[data-promql-chart]")).toBeTruthy();
    expect(screen.getAllByText("retained 1h").length).toBeGreaterThan(0);
  });

  it("shows a clear loading state while a requested range has not loaded", () => {
    mocks.useIncidentPromql.mockImplementation((_id: string, requested: PromqlRange) => ({
      data: makeData({ range: "1h", series: [makeSeries({ label: "retained 1h" })] }),
      error: null,
      isError: false,
      isFetching: requested === "6h",
      refetch,
    }));
    const { container } = render(<IncidentPromqlCard incident={makeIncident()} />);
    fireEvent.click(screen.getByRole("button", { name: "6h" }));
    expect(screen.getByRole("status").textContent).toContain("Loading 6h metrics; showing 1h.");
    expect(container.querySelector('[data-promql-range-badge="1h"]')?.textContent).toBe("1h");
    expect(container.querySelector("svg[data-promql-chart]")).toBeTruthy();
  });

  it("shows an error response notice alongside retained series data", () => {
    mockQuery(makeData({ ok: false, error: "Partial query failure" }));
    const { container } = render(<IncidentPromqlCard incident={makeIncident()} />);
    expect(screen.getByRole("alert").textContent).toContain("Partial query failure");
    expect(container.querySelector("svg[data-promql-chart]")).toBeTruthy();
  });

  it("renders table rows from instant data and falls back to series latest points", () => {
    mockQuery(makeData({ instant: [] }));
    const { container } = render(<IncidentPromqlCard incident={makeIncident()} />);
    clickLabel("Table");
    const rows = container.querySelectorAll("tr[data-matched]");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.getAttribute("data-matched")).toBe("true");
    expect(rows[1]!.getAttribute("data-matched")).toBe("false");
    expect(rows[0]!.textContent).toContain("node-b.example.com · /var/lib/data");
    expect(rows[0]!.textContent).toContain("90.5");
    expect(rows[0]!.textContent).toContain("instance=node-b.example.com");
    expect(rows[1]!.textContent).toContain("64.2");
    expect(rows[0]!.querySelector("td")?.className).toContain("border-l-primary");
  });
});

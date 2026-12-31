// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { DemoTransport } from "@/demo/server";
import { ApiClient, type ApiRequest } from "@/lib/http";
import { setActiveLocale } from "@/lib/i18n";
import type { ReplayRequest } from "@/lib/intelligence";
import { useApi } from "@/lib/session";
import { IntelligencePage } from "./intelligence";

vi.mock("@/lib/session", async (original) => ({ ...(await original<typeof import("@/lib/session")>()), useApi: vi.fn() }));

const edge = { source_id: "demo", cluster: "cluster-a", namespace: "shop", kind: "pod", name: "cart-secret", node: "worker-a", from_ms: 0, until_ms: 10 };
const file = (text: string) => new File([text], "placements.json", { type: "application/json" });
let sent: ReplayRequest[] = [];

/** Answers like the demo, but as a live server that accepts topology. */
function setup(scenario?: string, mode: "live" | "demo" = "live") {
  const demo = new DemoTransport();
  const send = (req: ApiRequest) => {
    if (!req.path.endsWith("/intelligence_replay")) return demo.send(req);
    const { topology, ...body } = req.body as ReplayRequest;
    sent.push({ ...body, ...(topology && { topology }) });
    return demo.send({ ...req, body });
  };
  const client = new ApiClient({ mode, send, subscribe: () => () => {} }, () => {});
  vi.mocked(useApi).mockReturnValue({ client, demo: mode === "demo" } as ReturnType<typeof useApi>);
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { hook } = memoryLocation({ path: "/system/simulator/intelligence" });
  const view = (name?: string) => (
    <QueryClientProvider client={queries}>
      <Router hook={hook}>
        <IntelligencePage scenario={name} />
      </Router>
    </QueryClientProvider>
  );
  const { rerender, container } = render(view(scenario));
  return { queries, container, show: (name?: string) => rerender(view(name)) };
}

const settled = () => waitFor(() => expect((screen.getByRole("button", { name: "Run again" }) as HTMLButtonElement).disabled).toBe(false));
const last = () => sent[sent.length - 1];

beforeEach(() => {
  sent = [];
  setActiveLocale("en");
});
afterEach(cleanup);

describe("trial changes on the page", () => {
  it("splits an alert, labels the simulation and undoes it", async () => {
    setup("node_loss");
    fireEvent.click(await screen.findByRole("button", { name: "Try splitting: KubePodNotReady, demo/pod/workload-2" }));
    await settled();
    expect(last()).toEqual({ scenario: "node_loss", overrides: [{ alert_id: "alert-2", group_id: "alert-2" }] });
    expect(screen.getByRole("group", { name: "Read-only simulation" }).textContent).toContain("1 trial change");
    expect(screen.queryByRole("button", { name: /Try splitting: KubeletInstanceUnreachable/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Undo last" }));
    await settled();
    expect(screen.queryByRole("group", { name: "Read-only simulation" })).toBeNull();
  });

  it("accepts a suggestion and drops it with the scenario", async () => {
    const { show } = setup("missing_topology");
    fireEvent.click(await screen.findByRole("button", { name: "Try grouping: KubePodNotReady, demo/pod/workload-2" }));
    await settled();
    expect(last()?.overrides).toEqual([{ alert_id: "alert-2", group_id: "alert-1" }]);
    expect(await screen.findByRole("button", { name: "Undo: KubePodNotReady, demo/pod/workload-2" })).toBeTruthy();
    show("node_loss");
    await settled();
    expect(last()).toEqual({ scenario: "node_loss" });
    show("missing_topology");
    await settled();
    expect(screen.queryByRole("group", { name: "Read-only simulation" })).toBeNull();
  });
});

describe("following a trial change", () => {
  it("opens the group an alert was merged into, not the first one", async () => {
    setup("missing_topology");
    const next = await screen.findByRole("button", { name: "Next group" });
    const heading = () => screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    // Walk to a group that has a suggestion, then merge it from its own details.
    let merge: HTMLElement | undefined;
    for (let i = 0; i < 39 && !merge; i++) {
      fireEvent.click(next);
      const block = screen.queryByText("Why this stands alone")?.closest("section");
      merge = [...(block?.querySelectorAll("button") ?? [])].find((b) => b.textContent === "Try grouping");
    }
    if (!merge) throw new Error("no suggestion");
    fireEvent.click(merge);
    await settled();
    expect(last()?.overrides?.[0]?.group_id).toBe("alert-1");
    expect(heading()).toContain("KubeletInstanceUnreachable");
    expect(screen.getByRole("group", { name: "Read-only simulation" }).textContent).toContain("(was 39)");
  });

  it("keeps the row open that an alert was split from", async () => {
    setup("node_loss");
    const split = await screen.findByRole("button", { name: "Try splitting: KubePodNotReady, demo/pod/workload-2" });
    const row = split.closest("details");
    if (!row) throw new Error("no row");
    row.open = true;
    fireEvent(row, new Event("toggle"));
    fireEvent.click(split);
    await settled();
    expect(row.isConnected && row.open).toBe(true);
  });

  it("groups every suggestion at once and undoes it as one step", async () => {
    setup("missing_topology");
    fireEvent.click(await screen.findByRole("button", { name: "Try grouping all 29" }));
    await settled();
    expect(last()?.overrides).toHaveLength(29);
    fireEvent.click(screen.getByRole("button", { name: "Undo last" }));
    await settled();
    expect(screen.queryByRole("group", { name: "Read-only simulation" })).toBeNull();
  });
});

describe("custom period", () => {
  it("shows the applied dates again after another scenario", async () => {
    const { show } = setup();
    await settled();
    fireEvent.click(screen.getByRole("radio", { name: "Custom" }));
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-01-05T08:00" } });
    fireEvent.change(screen.getByLabelText("Until"), { target: { value: "2026-01-06T09:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await settled();
    show("node_loss");
    await settled();
    show();
    await settled();
    expect((screen.getByLabelText("From") as HTMLInputElement).value).toBe("2026-01-05T08:00");
    expect((screen.getByLabelText("Until") as HTMLInputElement).value).toBe("2026-01-06T09:30");
  });
});

describe("topology import", () => {
  const choose = (container: HTMLElement, text: string) => {
    const input = container.querySelector('input[type="file"]');
    if (!input) throw new Error("no file input");
    fireEvent.change(input, { target: { files: [file(text)] } });
  };

  it("sends the file with history only and keeps it out of storage, the URL and cache keys", async () => {
    const { container, queries, show } = setup();
    await settled();
    choose(container, JSON.stringify({ topology: [edge] }));
    expect(await screen.findByText("1 placement")).toBeTruthy();
    await settled();
    expect(last()).toEqual({ scenario: "history", topology: [edge] });
    const stored = [JSON.stringify({ ...globalThis.localStorage }), JSON.stringify({ ...globalThis.sessionStorage }), window.location.href];
    const cached = JSON.stringify(queries.getQueryCache().getAll().map((q) => q.queryKey));
    expect([...stored, cached].join()).not.toContain("cart-secret");
    show("node_loss");
    await settled();
    expect(last()).toEqual({ scenario: "node_loss" });
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Remove topology" }));
    await settled();
    expect(screen.queryByText("placements.json")).toBeNull();
  });

  it("rejects a bad file without running the replay again", async () => {
    const { container } = setup();
    await settled();
    choose(container, JSON.stringify({ topology: [{ ...edge, kind: "job" }] }));
    expect((await screen.findByRole("alert")).textContent).toBe("Placement 1: check kind.");
    expect(sent).toHaveLength(1);
  });

  it("refuses a file that would not fit in one request, and clears the message with the file", async () => {
    const { container } = setup();
    await settled();
    choose(container, JSON.stringify({ topology: [edge] }));
    await screen.findByText("1 placement");
    await settled();
    const count = sent.length;
    choose(container, JSON.stringify({ topology: Array.from({ length: 4000 }, (_, i) => ({ ...edge, name: `cart-${i}` })) }));
    expect((await screen.findByRole("alert")).textContent).toContain("512 KB");
    expect(sent).toHaveLength(count);
    fireEvent.click(screen.getByRole("button", { name: "Remove topology" }));
    await settled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("is off in the demo and says why", async () => {
    setup(undefined, "demo");
    await settled();
    expect((screen.getByRole("button", { name: "Import topology" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/needs a connected server/)).toBeTruthy();
  });
});

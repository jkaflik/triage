// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DemoTransport } from "@/demo/server";
import { App } from "./App";

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => key === "triage.locale" ? "en" : null,
    setItem: vi.fn(),
    removeItem: vi.fn(),
  });
  sessionStorage.setItem("triage.demo", "1");
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function visit(path: string) {
  history.replaceState(null, "", `#${path}`);
  render(<App />);
}

it.each(["/intelligence", "/intelligence/node_loss", "/simulator", "/simulator/test-1"])(
  "leaves retired URL %s unmatched",
  async (path) => {
    visit(path);
    await screen.findByText("There is nothing at this address");
    expect(location.hash).toBe(`#${path}`);
  },
);

it("keeps the System entry selected across drill and replay pages", async () => {
  visit("/system/simulator");
  await screen.findByText("Start a drill");
  const nav = within(screen.getByRole("navigation", { name: "Main" }));
  const simulator = nav.getByRole("link", { name: "Simulator" });
  expect(nav.getByText("System").parentElement?.contains(simulator)).toBe(true);
  expect(nav.queryByText("Intelligent triage")).toBeNull();
  expect(location.hash).toBe("#/system/simulator/drills");
  const replay = screen.getByRole("link", { name: "Intelligent triage" });
  replay.focus();
  fireEvent.click(replay);
  await screen.findByRole("button", { name: "Run again" });
  expect(document.activeElement).toBe(replay);
  expect(simulator.getAttribute("aria-current")).toBe("page");
  fireEvent.click(screen.getByText("Node loss"));
  expect(location.hash).toBe("#/system/simulator/intelligence/node_loss");
  fireEvent.click(screen.getByRole("link", { name: "Drills" }));
  await screen.findByText("Start a drill");
});

it.each([
  ["/system/simulator", "Intelligent triage"],
  ["/system/simulator/drills/test-1", "Admin access required"],
])("preserves responder access at %s", async (path, title) => {
  const send = DemoTransport.prototype.send;
  vi.spyOn(DemoTransport.prototype, "send").mockImplementation(function (this: DemoTransport, req) {
    if (req.path === "/api/auth/me") {
      return Promise.resolve({ status: 200, body: { actor: "responder", scopes: ["IncidentsRead"], role: "responder" } });
    }
    return send.call(this, req);
  });
  visit(path);
  await screen.findByText(title);
  expect(screen.queryByRole("link", { name: "Drills" })).toBeNull();
  expect(screen.getByText("System").parentElement?.contains(screen.getByRole("link", { name: "Simulator" }))).toBe(true);
});

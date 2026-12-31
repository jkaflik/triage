// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { DemoTransport } from "@/demo/server";
import { ApiClient, ApiError, type ApiRequest } from "@/lib/http";
import { registerLocaleDictionary, setActiveLocale } from "@/lib/i18n";
import { pl } from "@/lib/i18n/pl";
import { BENCH_COMMAND, isModelRef, newModelTrial, parseContextTokens, settingsJson } from "@/lib/model-trial";
import { useApi } from "@/lib/session";
import type { OpenCodeModelInfo } from "@/lib/types";
import { IntelligencePage } from "@/pages/intelligence";

vi.mock("@/lib/session", async (original) => ({
  ...(await original<typeof import("@/lib/session")>()),
  useApi: vi.fn(),
  useCan: (scope: string) => scope !== "config:read" || canRead,
}));

registerLocaleDictionary("pl", pl);

const model = (id: string, variants: string[] = []): OpenCodeModelInfo => {
  const [provider_id = "", ...rest] = id.split("/");
  return { id, provider_id, model_id: rest.join("/"), name: "", family: "", status: "active", variants };
};
const CHAT = [model("acme/large", ["low", "high"]), model("router/vendor/small"), model("other/mini")];
const PROFILES = [
  { id: "p-off", name: "Retired", enabled: false, is_default: false },
  { id: "p-1", name: "Team", enabled: true, is_default: false },
  { id: "p-2", name: "Main", enabled: true, is_default: true },
];

let canRead = true;
let hasAdvisor = false;
let sent: ApiRequest[] = [];
let files: Blob[] = [];
let names: string[] = [];

function setup({ mode = "live", models = () => CHAT }: { mode?: "live" | "demo"; models?: (body: { id: string; model_type: string }) => OpenCodeModelInfo[] } = {}) {
  const demo = new DemoTransport();
  const send = async (req: ApiRequest) => {
    sent.push(req);
    if (req.path === "/api/ops/intelligence_status" && !hasAdvisor) return { status: 404, body: { error: "unknown_operation", message: "Unknown operation" } };
    if (req.path === "/api/ai/profiles") return { status: 200, body: PROFILES };
    if (req.path === "/api/ops/ai_profiles_models_list") return { status: 200, body: { models: models(req.body as never) } };
    return demo.send(req);
  };
  const client = new ApiClient({ mode, send, subscribe: () => () => {} }, () => {});
  vi.mocked(useApi).mockReturnValue({ client, demo: mode === "demo" } as ReturnType<typeof useApi>);
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { hook } = memoryLocation({ path: "/system/simulator/intelligence" });
  const view = (scenario?: string) => (
    <QueryClientProvider client={queries}>
      <Router hook={hook}>
        <IntelligencePage scenario={scenario} />
      </Router>
    </QueryClientProvider>
  );
  const { rerender } = render(view());
  return { show: (scenario?: string) => rerender(view(scenario)) };
}

const open = () => fireEvent.click(screen.getByRole("button", { name: "Model and context" }));
const field = () => screen.getByRole("combobox", { name: "Model" }) as HTMLInputElement;
const tokens = () => screen.getByLabelText("Context per alert") as HTMLInputElement;
const type = (input: HTMLInputElement, value: string) => fireEvent.change(input, { target: { value } });
const save = () => fireEvent.click(screen.getByRole("button", { name: "Download triage-model.json" }));
const aiRequests = () => sent.filter((r) => /\/ai|ai_/.test(r.path));

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
beforeEach(() => {
  canRead = true;
  hasAdvisor = false;
  sent = [];
  files = [];
  names = [];
  setActiveLocale("en");
  URL.createObjectURL = (blob) => (files.push(blob as Blob), "blob:test");
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    names.push(this.download);
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("benchmark settings", () => {
  it("accepts provider/model with an optional variant, and nothing a shell or parser would trip on", () => {
    for (const ok of ["acme/large", "acme/large#high", "router/vendor/small", "router/~vendor/model", "router/vendor/small:free#low", " acme/large "]) expect(isModelRef(ok), ok).toBe(true);
    for (const bad of ["", "large", "/large", "acme/", "acme/large#", "acme/lar ge", "acme/large#a#b", "acme/large\nx"]) expect(isModelRef(bad), bad).toBe(false);
    for (const bad of ["acme/..", "p/a//b", "p/a/", "acme/large#high/x", "p/a?b", "p/a#.", "p/$(cmd)"]) expect(isModelRef(bad), bad).toBe(false);
  });

  it("limits the context to whole numbers from 1 to 32000", () => {
    expect(["1", " 7900 ", "32000"].map(parseContextTokens)).toEqual([1, 7900, 32000]);
    for (const bad of ["", "0", "32001", "-1", "1.5", "1e3", "7,900"]) expect(parseContextTokens(bad), bad).toBeNull();
  });

  it("writes exactly the three agreed fields", () => {
    const trial = { ...newModelTrial(), models: { chat: " acme/large#high ", decision: "" } };
    expect(settingsJson(trial)).toBe('{"model":"acme/large#high","model_type":"chat","context_tokens":7900}');
    expect(settingsJson({ ...trial, modelType: "decision" })).toBeNull();
  });
});

describe("model and context sheet", () => {
  it("asks for nothing until it is opened, then lists models of the default profile from every provider", async () => {
    setup();
    await waitFor(() => expect(sent.some((r) => r.path.endsWith("/intelligence_replay"))).toBe(true));
    expect(aiRequests()).toEqual([]);
    open();
    expect(await screen.findByText(/3 models from 3 providers/)).toBeTruthy();
    expect(aiRequests().map((r) => [r.path, r.body])).toEqual([
      ["/api/ai/profiles", undefined],
      ["/api/ops/ai_profiles_models_list", { id: "p-2", model_type: "chat" }],
    ]);
    fireEvent.focus(field());
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([expect.stringContaining("acme/large"), "router/vendor/small", "other/mini"]);
  });

  it("hides cached profile and model suggestions after config access is revoked", async () => {
    const { show } = setup();
    open();
    await screen.findByText(/3 models from/);
    canRead = false;
    show();
    expect(screen.queryByLabelText("OpenCode profile")).toBeNull();
    fireEvent.focus(field());
    expect(screen.queryByText("acme/large")).toBeNull();
    expect(aiRequests()).toHaveLength(2);
  });

  it("downloads the chosen model, variant and context without another request", async () => {
    setup();
    open();
    await screen.findByText(/3 models from/);
    fireEvent.focus(field());
    fireEvent.click(screen.getAllByRole("option")[0]!);
    fireEvent.click(screen.getByRole("button", { name: "#high" }));
    type(tokens(), "12000");
    const count = sent.length;
    save();
    expect(names).toEqual(["triage-model.json"]);
    expect(await files[0]!.text()).toBe('{"model":"acme/large#high","model_type":"chat","context_tokens":12000}');
    expect(sent).toHaveLength(count);
    expect(screen.getByText(/^Downloaded\./)).toBeTruthy();
    type(tokens(), "12001");
    expect(screen.getByText(/changed after the last download/)).toBeTruthy();
  });

  it("keeps the choices after closing and after another scenario, one model per type", async () => {
    const { show } = setup({ models: ({ model_type }) => (model_type === "chat" ? CHAT : []) });
    open();
    await screen.findByText(/3 models from/);
    type(field(), "acme/large");
    fireEvent.click(screen.getByRole("radio", { name: "Decision" }));
    expect(await screen.findByText(/lists no decision models/)).toBeTruthy();
    expect(field().value).toBe("");
    type(field(), "acme/judge");
    type(tokens(), "4000");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    show("node_loss");
    open();
    expect([field().value, tokens().value]).toEqual(["acme/judge", "4000"]);
    fireEvent.click(screen.getByRole("radio", { name: "Chat" }));
    expect(field().value).toBe("acme/large");
    expect(sent.filter((r) => r.path.includes("intelligence_replay")).map((r) => r.body)).toEqual([expect.objectContaining({ scenario: "history" }), { scenario: "node_loss" }]);
  });

  it("explains a failed list, retries it, and still accepts a typed model", async () => {
    let isUp = false;
    setup({
      models: () => {
        if (!isUp) throw new ApiError(502, "opencode_unreachable", "OpenCode did not answer.");
        return CHAT;
      },
    });
    open();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("OpenCode did not answer.");
    type(field(), "custom/one");
    save();
    expect(files).toHaveLength(1);
    isUp = true;
    fireEvent.click(within(alert).getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(/does not list that model/)).toBeTruthy();
  });

  it("points at what is missing instead of downloading", async () => {
    setup();
    open();
    await screen.findByText(/3 models from/);
    save();
    expect(document.activeElement).toBe(field());
    expect(screen.getByText("Choose a model or type one as provider/model.")).toBeTruthy();
    type(field(), "acme/large");
    type(tokens(), "32001");
    save();
    expect(document.activeElement).toBe(tokens());
    expect(screen.getByText("Enter a whole number from 1 to 32,000.")).toBeTruthy();
    expect(files).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Use 7,900" }));
    expect(tokens().value).toBe("7900");
  });

  it("shows a fixed command that never contains what was typed", async () => {
    setup();
    open();
    type(field(), "acme/$(touch${IFS}x)");
    const code = document.querySelector("code");
    expect(code?.textContent).toBe("python3 -m tools.intelligence.bench --settings triage-model.json --opencode-cli --allow-network");
    expect(code?.textContent).toBe(BENCH_COMMAND);
  });

  it("allows manual entry in the demo and without permission, with no request", async () => {
    setup({ mode: "demo" });
    open();
    expect(screen.getAllByText(/demo does not connect to OpenCode/).length).toBeGreaterThan(0);
    type(field(), "acme/large");
    save();
    expect(files).toHaveLength(1);
    expect(aiRequests()).toEqual([]);
    cleanup();
    canRead = false;
    setup();
    open();
    expect(screen.getAllByText(/needs the config:read permission/).length).toBeGreaterThan(0);
    expect(aiRequests()).toEqual([]);
  });

  it("is in Polish, including the shared model field", async () => {
    setActiveLocale("pl");
    setup();
    fireEvent.click(screen.getByRole("button", { name: "Model i kontekst" }));
    expect(await screen.findByText("3 modele od 3 dostawców. Możesz też wpisać inny.")).toBeTruthy();
    type(field(), "acme/large");
    expect(screen.getByRole("group", { name: "Model: wariant" }).textContent).toContain("Domyślny");
    type(field(), "zzz");
    expect(screen.getByRole("listbox").textContent).toContain("Żaden model OpenCode nie pasuje");
  });

  it("shows the model that runs in production and starts with it, without undoing later choices", async () => {
    hasAdvisor = true;
    setup();
    open();
    expect(await screen.findByText("typesafe/jev-1.16.0")).toBeTruthy();
    await waitFor(() => expect(field().value).toBe("typesafe/jev-1.16.0"));
    expect(screen.getByRole("radio", { name: "Decision" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("radio", { name: "Chat" }));
    await waitFor(() => expect(field().value).toBe(""));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    open();
    expect(field().value).toBe("");
  });
});

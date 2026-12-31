// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { ApiClient, type ApiRequest } from "@/lib/http";
import { registerLocaleDictionary, setActiveLocale } from "@/lib/i18n";
import { pl } from "@/lib/i18n/pl";
import { useApi } from "@/lib/session";
import type { IntelligenceConfigInput, IntelligenceStatus, OpenCodeModelInfo } from "@/lib/types";
import { IntelligenceSettingsPanel } from "./intelligence-settings-panel";

vi.mock("@/lib/session", async (original) => ({
  ...(await original<typeof import("@/lib/session")>()),
  useApi: vi.fn(),
  useCan: (scope: string) => allowedScopes.has(scope),
}));

registerLocaleDictionary("pl", pl);

const PROFILES = [
  { id: "p-off", name: "Retired", enabled: false, is_default: false },
  { id: "p-main", name: "Main", enabled: true, is_default: true },
  { id: "p-alt", name: "Backup", enabled: true, is_default: false },
];

const DECISION_MODELS: OpenCodeModelInfo[] = [
  {
    id: "typesafe/jev-1.16.0",
    provider_id: "typesafe",
    model_id: "jev-1.16.0",
    name: "JEV 1.16",
    family: "jev",
    status: "active",
    variants: ["high"],
  },
];

const DEFAULT_STATUS: IntelligenceStatus = {
  source: "env",
  updated_at_ms: null,
  grouping: {
    enabled: true,
    warning_hold_ms: 30_000,
    high_hold_ms: 10_000,
    window_ms: 30 * 60_000,
    persistence_ms: 120_000,
  },
  topology: { fresh: true, placements: 214, received_at_ms: Date.now() - 12_000 },
  advisor: { enabled: false, model: "", profile_id: "", profile_name: "" },
};

let allowedScopes = new Set<string>(["incidents:read", "config:read", "config:write"]);
let currentStatus: IntelligenceStatus = structuredClone(DEFAULT_STATUS);
let sent: ApiRequest[] = [];
let statusHttpCode = 200;
let profilesHttpCode = 200;

function renderPanel() {
  const send = async (req: ApiRequest) => {
    sent.push(req);
    if (req.path === "/api/ops/intelligence_status") {
      if (statusHttpCode !== 200) {
        return { status: statusHttpCode, body: { error: "unknown_operation", message: "Unknown operation" } };
      }
      return { status: 200, body: currentStatus };
    }
    if (req.path === "/api/ops/intelligence_config_update") {
      const input = req.body as IntelligenceConfigInput;
      const profile = PROFILES.find((p) => p.id === input.advisor_profile_id);
      currentStatus = {
        ...currentStatus,
        source: "stored",
        updated_at_ms: Date.now(),
        grouping: {
          enabled: input.enabled,
          warning_hold_ms: input.warning_hold_ms,
          high_hold_ms: input.high_hold_ms,
          window_ms: input.window_ms,
          persistence_ms: input.persistence_ms,
        },
        advisor: {
          enabled: Boolean(input.advisor_profile_id && input.advisor_model),
          profile_id: input.advisor_profile_id,
          model: input.advisor_model,
          profile_name: profile?.name ?? input.advisor_profile_id,
        },
      };
      return { status: 200, body: currentStatus };
    }
    if (req.path === "/api/ops/intelligence_config_reset") {
      currentStatus = structuredClone(DEFAULT_STATUS);
      return { status: 200, body: currentStatus };
    }
    if (req.path === "/api/ai/profiles") {
      if (profilesHttpCode !== 200) {
        return { status: profilesHttpCode, body: { error: "unavailable", message: "Profiles unavailable" } };
      }
      return { status: 200, body: PROFILES };
    }
    if (req.path === "/api/ops/ai_profiles_models_list") {
      return { status: 200, body: { models: DECISION_MODELS } };
    }
    return { status: 404, body: { error: "not_found", message: "Not found" } };
  };

  const client = new ApiClient({ mode: "live", send, subscribe: () => () => {} }, () => {});
  vi.mocked(useApi).mockReturnValue({ client, demo: false } as ReturnType<typeof useApi>);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { hook } = memoryLocation({ path: "/settings" });
  const result = render(
    <QueryClientProvider client={queryClient}>
      <Router hook={hook}>
        <IntelligenceSettingsPanel />
      </Router>
    </QueryClientProvider>,
  );
  return { ...result, queryClient };
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

beforeEach(() => {
  allowedScopes = new Set(["incidents:read", "config:read", "config:write"]);
  currentStatus = structuredClone(DEFAULT_STATUS);
  sent = [];
  statusHttpCode = 200;
  profilesHttpCode = 200;
  setActiveLocale("en");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("IntelligenceSettingsPanel", () => {
  it("hides completely without config:read scope", () => {
    allowedScopes = new Set(["incidents:read"]);
    const { container } = renderPanel();
    expect(container.innerHTML).toBe("");
    expect(sent).toHaveLength(0);
  });

  it("renders status, badges, live topology row, and simulator link", async () => {
    renderPanel();
    expect(await screen.findByText("Enabled")).toBeTruthy();
    expect(screen.getByText("Intelligent grouping")).toBeTruthy();
    expect(screen.getByText("Server defaults")).toBeTruthy();
    expect(screen.getByText(/Fresh placement data \(214 placements\)\./)).toBeTruthy();
    const link = screen.getByRole("link", { name: /Open simulator/ });
    expect(link.getAttribute("href")).toBe("/system/simulator/intelligence");
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Reset to server defaults" })).toBeNull();
  });

  it("shows stale topology warning when fresh is false", async () => {
    currentStatus = {
      ...currentStatus,
      topology: { fresh: false, placements: 0, received_at_ms: null },
    };
    renderPanel();
    expect(await screen.findByText(/Placement data is stale or unavailable/)).toBeTruthy();
  });

  it("shows neutral paused topology state when grouping is disabled", async () => {
    currentStatus = {
      ...currentStatus,
      grouping: { ...currentStatus.grouping, enabled: false },
      topology: { fresh: false, placements: 0, received_at_ms: null },
    };
    renderPanel();
    expect(await screen.findByText(/Topology polling paused while grouping is off\./)).toBeTruthy();
    expect(screen.queryByText(/Placement data is stale or unavailable/)).toBeNull();
  });

  it("preserves exact untouched milliseconds when saving an unrelated edit", async () => {
    currentStatus = {
      ...currentStatus,
      grouping: {
        ...currentStatus.grouping,
        window_ms: 330_000,
        warning_hold_ms: 30_500,
      },
    };
    renderPanel();
    const windowInput = (await screen.findByLabelText("Correlation window")) as HTMLInputElement;
    expect(windowInput.value).toBe("6");

    fireEvent.click(screen.getByRole("switch", { name: "Enable live grouping" }));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      const call = sent.find((r) => r.path === "/api/ops/intelligence_config_update");
      expect(call?.body).toMatchObject({
        enabled: false,
        window_ms: 330_000,
        warning_hold_ms: 30_500,
      });
    });
  });

  it("merges untouched fields from background polls while preserving local edits", async () => {
    const { queryClient } = renderPanel();
    const warningInput = (await screen.findByLabelText("Warning hold")) as HTMLInputElement;
    const highInput = screen.getByLabelText("High hold") as HTMLInputElement;

    fireEvent.change(warningInput, { target: { value: "45" } });

    currentStatus = {
      ...currentStatus,
      grouping: {
        ...currentStatus.grouping,
        warning_hold_ms: 50_000,
        high_hold_ms: 25_000,
      },
    };
    await queryClient.invalidateQueries({ queryKey: ["intelligence-status"] });

    await waitFor(() => {
      expect(highInput.value).toBe("25");
    });
    expect(warningInput.value).toBe("45");
  });

  it("warns when the selected advisor profile no longer exists", async () => {
    currentStatus = {
      ...currentStatus,
      source: "stored",
      advisor: {
        enabled: true,
        profile_id: "p-deleted",
        profile_name: "Deleted profile",
        model: "typesafe/jev-1.16.0",
      },
    };
    renderPanel();
    expect(
      await screen.findByText("Selected AI profile no longer exists. Choose another profile or select None."),
    ).toBeTruthy();
  });

  it("shows an inline error when loading OpenCode profiles fails", async () => {
    profilesHttpCode = 500;
    renderPanel();
    expect(
      await screen.findByText("Could not load OpenCode profiles. Saved selection is preserved, or choose None."),
    ).toBeTruthy();
  });

  it("validates bounds, saves changes in milliseconds, and resets to server defaults", async () => {
    renderPanel();
    const warningInput = (await screen.findByLabelText("Warning hold")) as HTMLInputElement;
    const highInput = screen.getByLabelText("High hold") as HTMLInputElement;
    const windowInput = screen.getByLabelText("Correlation window") as HTMLInputElement;
    const persistenceInput = screen.getByLabelText("Re-page after cause clears") as HTMLInputElement;
    const saveButton = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;

    // Out-of-range validation disables save
    fireEvent.change(warningInput, { target: { value: "121" } });
    expect(screen.getByText("Enter a whole number between 0 and 120.")).toBeTruthy();
    expect(saveButton.disabled).toBe(true);

    // Valid edits + toggle off
    fireEvent.click(screen.getByRole("switch", { name: "Enable live grouping" }));
    fireEvent.change(warningInput, { target: { value: "45" } });
    fireEvent.change(highInput, { target: { value: "15" } });
    fireEvent.change(windowInput, { target: { value: "60" } });
    fireEvent.change(persistenceInput, { target: { value: "180" } });

    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);

    await waitFor(() => {
      const call = sent.find((r) => r.path === "/api/ops/intelligence_config_update");
      expect(call?.body).toEqual({
        enabled: false,
        warning_hold_ms: 45_000,
        high_hold_ms: 15_000,
        window_ms: 60 * 60_000,
        persistence_ms: 180_000,
        advisor_profile_id: "",
        advisor_model: "",
      });
    });

    expect(await screen.findByText("Custom")).toBeTruthy();
    expect(screen.getByText("Disabled")).toBeTruthy();
    expect(saveButton.disabled).toBe(true);

    // Reset flow via AlertDialog
    fireEvent.click(screen.getByRole("button", { name: "Reset to server defaults" }));
    fireEvent.click(await screen.findByRole("button", { name: "Reset to defaults" }));

    await waitFor(() => {
      expect(sent.some((r) => r.path === "/api/ops/intelligence_config_reset")).toBe(true);
    });
    expect(await screen.findByText("Server defaults")).toBeTruthy();
    expect((screen.getByLabelText("Warning hold") as HTMLInputElement).value).toBe("30");
  });

  it("supports selecting advisor profile, validating model without #, and clearing profile", async () => {
    currentStatus = {
      ...currentStatus,
      source: "stored",
      advisor: {
        enabled: true,
        profile_id: "p-main",
        profile_name: "Main",
        model: "typesafe/jev-1.16.0",
      },
    };
    renderPanel();

    const modelInput = (await screen.findByRole("combobox", { name: "Decision model" })) as HTMLInputElement;
    expect(modelInput.value).toBe("typesafe/jev-1.16.0");
    await waitFor(() => {
      expect(
        sent.some(
          (r) =>
            r.path === "/api/ops/ai_profiles_models_list" &&
            (r.body as { id: string; model_type: string }).model_type === "decision",
        ),
      ).toBe(true);
    });

    // Reject #variant suffix
    fireEvent.change(modelInput, { target: { value: "typesafe/jev-1.16.0#high" } });
    expect(screen.getByText("Use provider/model without a # variant.")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement).disabled).toBe(true);

    // Accept valid model without #
    fireEvent.change(modelInput, { target: { value: "other/decision-model" } });
    const saveButton = screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);

    await waitFor(() => {
      const call = sent.find((r) => r.path === "/api/ops/intelligence_config_update");
      expect(call?.body).toMatchObject({
        advisor_profile_id: "p-main",
        advisor_model: "other/decision-model",
      });
    });

    // Clear profile via Select dropdown -> hides model input and saves empty advisor pair
    fireEvent.click(screen.getByRole("combobox", { name: "OpenCode profile" }));
    fireEvent.click(await screen.findByRole("option", { name: "None (disabled)" }));
    expect(screen.queryByRole("combobox", { name: "Decision model" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      const calls = sent.filter((r) => r.path === "/api/ops/intelligence_config_update");
      expect(calls[calls.length - 1]?.body).toMatchObject({
        advisor_profile_id: "",
        advisor_model: "",
      });
    });
  });

  it("renders read-only view when user lacks config:write", async () => {
    allowedScopes = new Set(["incidents:read", "config:read"]);
    renderPanel();
    expect(await screen.findByText(/Read-only: changing these settings requires the config:write permission/)).toBeTruthy();
    expect((screen.getByRole("switch", { name: "Enable live grouping" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText("Warning hold") as HTMLInputElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reset to server defaults" })).toBeNull();
  });

  it("handles older servers returning 404 gracefully", async () => {
    statusHttpCode = 404;
    renderPanel();
    expect(await screen.findByText("Live configuration is unavailable")).toBeTruthy();
  });
});

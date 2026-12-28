// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import {
  buildAgentOptions,
  buildModelOptions,
  filterOpenCodeOptions,
  OpenCodeAgentField,
  OpenCodeModelField,
} from "./opencode-autocomplete";
import type { OpenCodeAgentInfo, OpenCodeModelInfo } from "@/lib/types";

const sampleAgents: OpenCodeAgentInfo[] = [
  { id: "sre-triage", name: "SRE Triage", description: "Investigates production alerts", mode: "primary" },
  { id: "postmortem-writer", name: "Postmortem Writer", description: "Writes postmortems", mode: "subagent" },
  { id: "build", name: "Build", description: "", mode: "primary" },
];

const sampleModels: OpenCodeModelInfo[] = [
  {
    id: "anthropic/claude-sonnet-4",
    provider_id: "anthropic",
    model_id: "claude-sonnet-4",
    name: "Claude Sonnet 4",
    family: "claude",
    status: "active",
    variants: ["low", "high"],
  },
  {
    id: "openai/gpt-5.4",
    provider_id: "openai",
    model_id: "gpt-5.4",
    name: "GPT-5.4",
    family: "gpt",
    status: "beta",
    variants: ["medium"],
  },
  {
    id: "anthropic/claude-opus-4",
    provider_id: "anthropic",
    model_id: "claude-opus-4",
    name: "Claude Opus 4",
    family: "claude",
    status: "active",
    variants: [],
  },
];

afterEach(() => {
  cleanup();
});

describe("OpenCode autocomplete option builders", () => {
  it("deduplicates agents and builds searchable metadata", () => {
    const opts = buildAgentOptions([...sampleAgents, sampleAgents[0]!]);
    expect(opts).toHaveLength(3);
    expect(opts[0]).toMatchObject({ value: "sre-triage", detail: "Investigates production alerts" });
    expect(opts[1]).toMatchObject({ value: "postmortem-writer", badge: "subagent" });
    expect(opts[2]?.badge).toBeUndefined();
  });

  it("expands model variants only when the query contains # and ranks prefix matches first", () => {
    const base = buildModelOptions(sampleModels, "claude");
    expect(filterOpenCodeOptions(base, "claude").map((o) => o.value)).toEqual([
      "anthropic/claude-sonnet-4",
      "anthropic/claude-opus-4",
    ]);

    const withHash = buildModelOptions(sampleModels, "claude#");
    const filtered = filterOpenCodeOptions(withHash, "claude#h");
    expect(filtered.map((o) => o.value)).toEqual(["anthropic/claude-sonnet-4#high"]);
  });
});

describe("OpenCodeAgentField & OpenCodeModelField", () => {
  it("supports typing, filtering, keyboard selection, aria-controls visibility, and clearing on agents", () => {
    function Harness() {
      const [val, setVal] = useState("");
      return (
        <OpenCodeAgentField
          id="agent"
          label="Default agent"
          description="Used by default."
          value={val}
          onChange={setVal}
          agents={sampleAgents}
        />
      );
    }

    render(<Harness />);
    const input = screen.getByRole("combobox", { name: "Default agent" }) as HTMLInputElement;
    // When closed, aria-controls is omitted so it never points at an unmounted listbox.
    expect(input.getAttribute("aria-controls")).toBeNull();
    expect(input.getAttribute("aria-describedby")).toBeTruthy();

    fireEvent.focus(input);
    expect(input.getAttribute("aria-controls")).toBeTruthy();
    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(screen.getByText("sre-triage")).toBeTruthy();

    fireEvent.change(input, { target: { value: "post" } });
    expect(screen.queryByText("sre-triage")).toBeNull();
    expect(screen.getByText("postmortem-writer")).toBeTruthy();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("postmortem-writer");
    expect(input.getAttribute("aria-controls")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Clear default agent" }));
    expect(input.value).toBe("");
  });

  it("navigates grouped models in visual display order, scrolls active options into view, and exposes an accessible standalone variant picker", () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    const onChange = vi.fn();
    function Harness() {
      const [val, setVal] = useState("");
      return (
        <OpenCodeModelField
          id="model"
          label="Model override"
          value={val}
          onChange={(next) => {
            setVal(next);
            onChange(next);
          }}
          models={sampleModels}
        />
      );
    }

    render(<Harness />);
    const input = screen.getByRole("combobox", { name: "Model override" }) as HTMLInputElement;
    fireEvent.focus(input);

    // Options inside listbox must never contain nested interactive buttons.
    const optionEls = screen.getAllByRole("option");
    expect(optionEls.map((el) => el.textContent)).toEqual([
      expect.stringContaining("anthropic/claude-sonnet-4"),
      expect.stringContaining("anthropic/claude-opus-4"),
      expect.stringContaining("openai/gpt-5.4"),
    ]);
    for (const opt of optionEls) {
      expect(opt.querySelector("button")).toBeNull();
    }

    // ArrowDown traverses display order: anthropic/claude-sonnet-4 -> anthropic/claude-opus-4 -> openai/gpt-5.4.
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toContain(
      "anthropic/claude-sonnet-4",
    );
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toContain(
      "anthropic/claude-opus-4",
    );
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(document.getElementById(input.getAttribute("aria-activedescendant")!)?.textContent).toContain(
      "openai/gpt-5.4",
    );
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });

    // Select anthropic/claude-sonnet-4 via click, then pick #high from the standalone variant group.
    fireEvent.click(optionEls[0]!);
    expect(input.value).toBe("anthropic/claude-sonnet-4");
    const variantGroup = screen.getByRole("group", { name: "Model override variant" });
    expect(variantGroup).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "#high" }));
    expect(input.value).toBe("anthropic/claude-sonnet-4#high");
    expect(onChange).toHaveBeenLastCalledWith("anthropic/claude-sonnet-4#high");

    // Typing a custom uncatalogued model works freely.
    fireEvent.change(input, { target: { value: "custom/my-model" } });
    expect(input.value).toBe("custom/my-model");
    expect(screen.getByRole("listbox").textContent).toMatch(/No matching OpenCode models/i);
  });

  it("shows calm fallback guidance when profile is unsaved or OpenCode discovery errors", () => {
    const { rerender } = render(
      <OpenCodeModelField
        id="m-unsaved"
        label="Default model"
        value=""
        onChange={() => {}}
        models={[]}
        hasProfile={false}
      />,
    );
    const input = screen.getByRole("combobox", { name: "Default model" });
    fireEvent.focus(input);
    expect(screen.getByRole("listbox").textContent).toMatch(/Save or select an OpenCode profile/i);

    rerender(
      <OpenCodeModelField
        id="m-unsaved"
        label="Default model"
        value=""
        onChange={() => {}}
        models={[]}
        hasProfile
        loadError
      />,
    );
    expect(screen.getByRole("listbox").textContent).toMatch(/Couldn't load models from OpenCode/i);
  });
});

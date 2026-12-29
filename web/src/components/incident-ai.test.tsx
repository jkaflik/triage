// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IncidentAiBrief } from "@/components/incident-ai-brief";
import { IncidentAiCopilot } from "@/components/incident-ai-copilot";
import { setActiveLocale } from "@/lib/i18n";
import type { AiMessageDeltaListener } from "@/lib/queries";
import type {
  AiArtifact,
  AiPendingApproval,
  Incident,
  IncidentAiBriefView,
  IncidentAiSession,
  IncidentAiSessionView,
} from "@/lib/types";

const mocks = vi.hoisted(() => ({
  useIncidentAiBrief: vi.fn(),
  useRefreshIncidentAiBrief: vi.fn(),
  useAnalyzeIncidentSnapshot: vi.fn(),
  useGenerateIncidentPostmortem: vi.fn(),
  useIncidentAiSession: vi.fn(),
  useSendIncidentAiPrompt: vi.fn(),
  useAbortIncidentAiSession: vi.fn(),
  useResetIncidentAiSession: vi.fn(),
  useRespondIncidentAiApproval: vi.fn(),
  subscribeAiMessageDelta: vi.fn(),
  useCan: vi.fn(),
}));

vi.mock("@/lib/queries", async () => {
  const actual = await vi.importActual<typeof import("@/lib/queries")>("@/lib/queries");
  return {
    aiDeltaMatchesSession: actual.aiDeltaMatchesSession,
    useIncidentAiBrief: mocks.useIncidentAiBrief,
    useRefreshIncidentAiBrief: mocks.useRefreshIncidentAiBrief,
    useAnalyzeIncidentSnapshot: mocks.useAnalyzeIncidentSnapshot,
    useGenerateIncidentPostmortem: mocks.useGenerateIncidentPostmortem,
    useIncidentAiSession: mocks.useIncidentAiSession,
    useSendIncidentAiPrompt: mocks.useSendIncidentAiPrompt,
    useAbortIncidentAiSession: mocks.useAbortIncidentAiSession,
    useResetIncidentAiSession: mocks.useResetIncidentAiSession,
    useRespondIncidentAiApproval: mocks.useRespondIncidentAiApproval,
    subscribeAiMessageDelta: mocks.subscribeAiMessageDelta,
  };
});

vi.mock("@/lib/session", () => ({
  useCan: mocks.useCan,
}));

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

const mutate = {
  refresh: vi.fn(),
  analyze: vi.fn(),
  postmortem: vi.fn(),
  send: vi.fn(),
  abort: vi.fn(),
  reset: vi.fn(),
  respond: vi.fn(),
};

function mutation(mutateFn: ReturnType<typeof vi.fn>, overrides: { isPending?: boolean; error?: Error | null } = {}) {
  return {
    mutate: mutateFn,
    mutateAsync: vi.fn(),
    isPending: overrides.isPending ?? false,
    error: overrides.error ?? null,
    reset: vi.fn(),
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
    attributes: {},
    evidence_refs: [],
    signal_count: 1,
    created_at_ms: T0,
    updated_at_ms: T0,
    last_signal_at_ms: T0,
    ...over,
  };
}

function makeArtifact(over: Partial<AiArtifact> = {}): AiArtifact {
  return {
    id: "art-1",
    incident_id: "inc_1",
    kind: "Brief",
    status: "Ready",
    content_markdown: "",
    structured_json: "{}",
    opencode_session_id: "oc-1",
    error: "",
    created_at_ms: T0,
    updated_at_ms: T0,
    ...over,
  };
}

function makeBriefView(over: Partial<IncidentAiBriefView> = {}): IncidentAiBriefView {
  return {
    enabled: true,
    auto_investigate: true,
    profile_id: "prof-1",
    brief: null,
    snapshot_analysis: null,
    postmortem: null,
    ...over,
  };
}

function makeSession(over: Partial<IncidentAiSession> = {}): IncidentAiSession {
  return {
    incident_id: "inc_1",
    ai_profile_id: "prof-1",
    opencode_session_id: "oc-1",
    status: "Idle",
    last_error: "",
    created_at_ms: T0,
    updated_at_ms: T0,
    ...over,
  };
}

function makeSessionView(over: Partial<IncidentAiSessionView> = {}): IncidentAiSessionView {
  return {
    enabled: true,
    profile_id: "prof-1",
    permission_policy: "ApprovalRequired",
    session: makeSession(),
    messages: [],
    pending_approvals: [],
    brief: null,
    postmortem: null,
    snapshot_analysis: null,
    ...over,
  };
}

function makeApproval(over: Partial<AiPendingApproval> = {}): AiPendingApproval {
  return {
    id: "ap-1",
    incident_id: "inc_1",
    opencode_session_id: "oc-1",
    opencode_request_id: "req-1",
    kind: "Permission",
    title: "Run shell command",
    detail_json: JSON.stringify({ permission: "bash", command: "uptime" }),
    status: "Pending",
    resolved_by: "",
    resolution_json: "",
    created_at_ms: T0,
    updated_at_ms: T0,
    ...over,
  };
}

let deltaListener: AiMessageDeltaListener | undefined;

function mockBriefQuery(data: IncidentAiBriefView | undefined, options: { error?: Error | null; isError?: boolean } = {}) {
  mocks.useIncidentAiBrief.mockReturnValue({
    data,
    error: options.error ?? null,
    isError: options.isError ?? Boolean(options.error),
  });
}

function mockSessionQuery(
  data: IncidentAiSessionView | undefined,
  options: { error?: Error | null; isError?: boolean } = {},
) {
  mocks.useIncidentAiSession.mockReturnValue({
    data,
    error: options.error ?? null,
    isError: options.isError ?? Boolean(options.error),
  });
}

beforeEach(() => {
  setActiveLocale("en");
  vi.clearAllMocks();
  deltaListener = undefined;

  mocks.useCan.mockReturnValue(true);
  mocks.useRefreshIncidentAiBrief.mockReturnValue(mutation(mutate.refresh));
  mocks.useAnalyzeIncidentSnapshot.mockReturnValue(mutation(mutate.analyze));
  mocks.useGenerateIncidentPostmortem.mockReturnValue(mutation(mutate.postmortem));
  mocks.useSendIncidentAiPrompt.mockReturnValue(mutation(mutate.send));
  mocks.useAbortIncidentAiSession.mockReturnValue(mutation(mutate.abort));
  mocks.useResetIncidentAiSession.mockReturnValue(mutation(mutate.reset));
  mocks.useRespondIncidentAiApproval.mockReturnValue(mutation(mutate.respond));
  mocks.subscribeAiMessageDelta.mockImplementation((_id: string, listener: AiMessageDeltaListener) => {
    deltaListener = listener;
    return vi.fn();
  });
  mockBriefQuery(undefined);
  mockSessionQuery(undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("IncidentAiBrief", () => {
  it("degrades cleanly when AI is disabled without artifacts or the query fails", () => {
    mockBriefQuery(makeBriefView({ enabled: false }));
    const disabled = render(<IncidentAiBrief incident={makeIncident()} />);
    expect(disabled.container.firstChild).toBeNull();
    disabled.unmount();

    mockBriefQuery(undefined, { error: new Error("AI offline"), isError: true });
    const failed = render(<IncidentAiBrief incident={makeIncident()} />);
    expect(failed.container.firstChild).toBeNull();
  });

  it("still shows an existing artifact when AI is disabled for new work", () => {
    mockBriefQuery(
      makeBriefView({
        enabled: false,
        postmortem: makeArtifact({
          kind: "Postmortem",
          content_markdown: "Closed cleanly after log rotation.",
        }),
      }),
    );
    render(<IncidentAiBrief incident={makeIncident({ status: "Resolved" })} />);
    expect(screen.getByRole("heading", { name: "Postmortem" })).toBeTruthy();
    expect(screen.getByText("Closed cleanly after log rotation.")).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "AI Brief" })).toBeNull();
  });

  it("renders the Running state and triggers a brief refresh", () => {
    mockBriefQuery(makeBriefView({ brief: makeArtifact({ status: "Running" }) }));
    render(<IncidentAiBrief incident={makeIncident()} />);

    expect(mocks.useRefreshIncidentAiBrief).toHaveBeenCalledWith("inc_1");
    expect(screen.getByRole("heading", { name: "AI Brief" })).toBeTruthy();
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Writing brief");

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(mutate.refresh).toHaveBeenCalledTimes(1);
  });

  it("renders the Ready state with structured sections and markdown content", () => {
    mockBriefQuery(
      makeBriefView({
        brief: makeArtifact({
          status: "Ready",
          content_markdown: "# Disk alert\n\nDisk usage is **high** on node-b.\n\n- Review volume mounts",
          structured_json: JSON.stringify({
            probable_cause: "Disk usage crossed 95% on node-b.",
            evidence: [
              "Node exporter reports 4% free space",
              { label: "PromQL", detail: "avg_over_time > 90%" },
            ],
            next_steps: ["Check largest log files", "Rotate logs"],
          }),
        }),
      }),
    );
    render(<IncidentAiBrief incident={makeIncident()} />);

    expect(screen.getByText("Ready")).toBeTruthy();
    expect(screen.getByText("Probable cause")).toBeTruthy();
    expect(screen.getByText("Disk usage crossed 95% on node-b.")).toBeTruthy();
    expect(screen.getByText("Evidence")).toBeTruthy();
    expect(screen.getByText("Node exporter reports 4% free space")).toBeTruthy();
    expect(screen.getByText("PromQL: avg_over_time > 90%")).toBeTruthy();
    expect(screen.getByText("Next steps")).toBeTruthy();
    expect(screen.getByText("Check largest log files")).toBeTruthy();
    expect(screen.getByText("Rotate logs")).toBeTruthy();
    // Bold renders as an element, so the sentence spans several text nodes.
    const strong = screen.getByText("high");
    expect(strong.tagName).toBe("STRONG");
    expect(strong.closest("p")?.textContent).toBe("Disk usage is high on node-b.");
    expect(screen.getByText("Review volume mounts")).toBeTruthy();
  });

  it("renders lead labels as sections and inline markdown as escaped elements", () => {
    mockBriefQuery(
      makeBriefView({
        brief: makeArtifact({
          content_markdown:
            "**Summary:** `checkout-api` slowed down, see `pg_pool_timeout`.\n" +
            "**Likely root cause:** pool_size_max is too low <img src=x onerror=alert(1)>\n\n" +
            "**Next actions:**\n1. Read the *latest* logs\n\n2. Follow the [runbook](javascript:alert(1))",
        }),
      }),
    );
    const { container } = render(<IncidentAiBrief incident={makeIncident()} />);

    for (const name of ["Summary", "Likely root cause", "Next actions"]) {
      expect(screen.getByRole("heading", { name })).toBeTruthy();
    }
    expect(Array.from(container.querySelectorAll("code"), (el) => el.textContent)).toEqual([
      "checkout-api",
      "pg_pool_timeout",
    ]);
    expect(screen.getByText("pool_size_max is too low <img src=x onerror=alert(1)>")).toBeTruthy();
    expect(screen.getByText("latest").tagName).toBe("EM");
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
    expect(container.textContent).not.toContain("**");
    expect(container.querySelector("img, a")).toBeNull();
  });

  it("falls back to markdown prose when structured_json is malformed", () => {
    mockBriefQuery(
      makeBriefView({
        brief: makeArtifact({
          status: "Ready",
          content_markdown: "Raw fallback prose from the brief.",
          structured_json: "{not-valid-json",
        }),
      }),
    );
    render(<IncidentAiBrief incident={makeIncident()} />);
    expect(screen.getByText("Raw fallback prose from the brief.")).toBeTruthy();
  });

  it("renders the Failed state with its error message", () => {
    mockBriefQuery(
      makeBriefView({
        brief: makeArtifact({ status: "Failed", error: "Model timed out." }),
      }),
    );
    render(<IncidentAiBrief incident={makeIncident()} />);
    expect(screen.getByText("Failed")).toBeTruthy();
    expect(screen.getByText("Model timed out.")).toBeTruthy();
  });

  it("gates Refresh and Generate Postmortem on incidents:write", () => {
    mocks.useCan.mockReturnValue(false);
    mockBriefQuery(makeBriefView({ brief: makeArtifact({ status: "Running" }) }));
    const brief = render(<IncidentAiBrief incident={makeIncident({ status: "Resolved" })} />);
    expect((screen.getByRole("button", { name: "Refresh" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Generate Postmortem" }) as HTMLButtonElement).disabled).toBe(true);
    brief.unmount();
  });

  it("offers snapshot analysis for snapshot evidence and surfaces policy errors gracefully", () => {
    mocks.useAnalyzeIncidentSnapshot.mockReturnValue(
      mutation(mutate.analyze, { error: new Error("Snapshot analysis requires AI media opt-in.") }),
    );
    mockBriefQuery(makeBriefView({ allow_media_evidence: true }));
    const incident = makeIncident({
      evidence_refs: [
        {
          kind: "camera_snapshot",
          id: "evt-1",
          label: "Front gate snapshot",
          local_path: "/sources/frigate/events/evt-1/snapshot.jpg",
        },
      ],
    });
    const { container } = render(<IncidentAiBrief incident={incident} />);
    expect(screen.getByRole("heading", { name: "Snapshot Analysis" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Analyze Snapshot" }));
    expect(mutate.analyze).toHaveBeenCalledTimes(1);
    expect(container.querySelector("[role='alert']")?.textContent).toContain("Snapshot analysis requires AI media opt-in.");
  });

  it.each([undefined, false])(
    "hides Snapshot Analysis when allow_media_evidence is %s and no snapshot artifact exists",
    (allowMediaEvidence) => {
      mockBriefQuery(
        makeBriefView(allowMediaEvidence === undefined ? {} : { allow_media_evidence: allowMediaEvidence }),
      );
      const incident = makeIncident({
        evidence_refs: [
          {
            kind: "camera_snapshot",
            id: "evt-1",
            label: "Front gate snapshot",
            local_path: "/sources/frigate/events/evt-1/snapshot.jpg",
          },
        ],
      });
      render(<IncidentAiBrief incident={incident} />);
      expect(screen.queryByRole("heading", { name: "Snapshot Analysis" })).toBeNull();
    },
  );

  it("hides Snapshot Analysis without snapshot evidence or an artifact", () => {
    mockBriefQuery(makeBriefView());
    render(<IncidentAiBrief incident={makeIncident()} />);
    expect(screen.queryByRole("heading", { name: "Snapshot Analysis" })).toBeNull();
  });

  it.each(["Resolved", "FalseAlarm"] as const)(
    "shows Generate Postmortem for %s incidents and triggers generation",
    (status) => {
      mockBriefQuery(makeBriefView());
      render(<IncidentAiBrief incident={makeIncident({ status })} />);
      expect(screen.getByRole("heading", { name: "Postmortem" })).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Generate Postmortem" }));
      expect(mutate.postmortem).toHaveBeenCalledTimes(1);
    },
  );

  it("hides Postmortem for New incidents without a postmortem artifact", () => {
    mockBriefQuery(makeBriefView());
    render(<IncidentAiBrief incident={makeIncident({ status: "New" })} />);
    expect(screen.queryByRole("heading", { name: "Postmortem" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Generate Postmortem" })).toBeNull();
  });

  it("renders generated postmortem metrics, timeline, root cause and follow-ups", () => {
    mockBriefQuery(
      makeBriefView({
        postmortem: makeArtifact({
          kind: "Postmortem",
          status: "Ready",
          content_markdown: "Closed cleanly after log rotation.",
          structured_json: JSON.stringify({
            mtta_ms: 120_000,
            mttr_ms: 3_600_000,
            root_cause: "Disk filled by verbose logs",
            timeline: [{ at_ms: T0, text: "Incident opened" }],
            follow_ups: ["Add log rotation"],
          }),
        }),
      }),
    );
    render(<IncidentAiBrief incident={makeIncident({ status: "Resolved" })} />);
    expect(screen.getByText("MTTA")).toBeTruthy();
    expect(screen.getByText("2m")).toBeTruthy();
    expect(screen.getByText("MTTR")).toBeTruthy();
    expect(screen.getByText("1h")).toBeTruthy();
    expect(screen.getByText("Root cause")).toBeTruthy();
    expect(screen.getByText("Disk filled by verbose logs")).toBeTruthy();
    expect(screen.getByText("Timeline")).toBeTruthy();
    expect(screen.getByText(/Incident opened/)).toBeTruthy();
    expect(screen.getByText("Follow-ups")).toBeTruthy();
    expect(screen.getByText("Add log rotation")).toBeTruthy();
    expect(screen.getByText("Closed cleanly after log rotation.")).toBeTruthy();
  });
});

describe("IncidentAiCopilot", () => {
  it("degrades cleanly when AI is disabled and never opened a session", () => {
    mockSessionQuery(
      makeSessionView({ enabled: false, session: null, messages: [], pending_approvals: [] }),
    );
    const { container } = render(<IncidentAiCopilot incident={makeIncident()} />);
    expect(container.firstChild).toBeNull();
  });

  it("degrades cleanly when the session query fails", () => {
    mockSessionQuery(undefined, { error: new Error("AI offline"), isError: true });
    const { container } = render(<IncidentAiCopilot incident={makeIncident()} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders message history and sends prompts from the composer", () => {
    const messages = [
      { id: "m1", role: "user", text: "What changed?", created_at_ms: T0 },
      { id: "m2", role: "assistant", text: "No recent deploys.", created_at_ms: T0 + 1 },
    ];
    mockSessionQuery(makeSessionView({ messages }));
    render(<IncidentAiCopilot incident={makeIncident()} />);

    expect(screen.getByRole("heading", { name: "Copilot" })).toBeTruthy();
    expect(screen.getByText("Idle")).toBeTruthy();
    expect(screen.getByText("Approval required")).toBeTruthy();
    expect(screen.getByText("What changed?")).toBeTruthy();
    expect(screen.getByText("No recent deploys.")).toBeTruthy();

    const textarea = screen.getByRole("textbox", { name: "Ask Copilot" }) as HTMLTextAreaElement;
    const sendButton = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(sendButton.disabled).toBe(true);

    fireEvent.change(textarea, { target: { value: "Check recent error rate" } });
    expect(sendButton.disabled).toBe(false);
    fireEvent.click(sendButton);
    expect(mutate.send).toHaveBeenLastCalledWith({ prompt: "Check recent error rate" });
    expect(textarea.value).toBe("");

    fireEvent.change(textarea, { target: { value: "Summarize timeline" } });
    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(mutate.send).toHaveBeenLastCalledWith({ prompt: "Summarize timeline" });
  });

  it("disables the composer without incidents:write", () => {
    mocks.useCan.mockReturnValue(false);
    mockSessionQuery(makeSessionView());
    render(<IncidentAiCopilot incident={makeIncident()} />);
    const textarea = screen.getByRole("textbox", { name: "Ask Copilot" }) as HTMLTextAreaElement;
    const sendButton = screen.getByRole("button", { name: "Send" }) as HTMLButtonElement;
    expect(textarea.disabled).toBe(true);
    expect(sendButton.disabled).toBe(true);
  });

  it("stops a running session and resets the thread", () => {
    mockSessionQuery(makeSessionView({ session: makeSession({ status: "Running" }) }));
    render(<IncidentAiCopilot incident={makeIncident()} />);

    expect(screen.getByText("Running")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stop" }));
    expect(mutate.abort).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Reset" }));
    expect(mutate.reset).toHaveBeenCalledTimes(1);
  });

  it("hides Stop while the session is idle", () => {
    mockSessionQuery(makeSessionView({ session: makeSession({ status: "Idle" }) }));
    render(<IncidentAiCopilot incident={makeIncident()} />);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    expect(screen.getByRole("button", { name: "Reset" })).toBeTruthy();
  });

  it("streams live ai.message.delta updates into the transcript and ignores mismatched/stale deltas", () => {
    const data = makeSessionView({
      session: makeSession({ status: "Running", session_generation: 2 }),
      messages: [{ id: "m1", role: "user", text: "Investigate the disk alert", created_at_ms: T0 }],
    });
    mockSessionQuery(data);
    render(<IncidentAiCopilot incident={makeIncident()} />);

    expect(screen.getByText("Investigate the disk alert")).toBeTruthy();
    expect(deltaListener).toBeTypeOf("function");

    // Stale session_id or stale session_generation must be ignored.
    act(() => {
      deltaListener?.({
        incident_id: "inc_1",
        session_id: "oc-old",
        session_generation: 1,
        message_id: "m-stale",
        role: "assistant",
        delta: "Stale session text",
      });
      deltaListener?.({
        incident_id: "inc_1",
        session_id: "oc-1",
        session_generation: 1,
        message_id: "m-stale-gen",
        role: "assistant",
        delta: "Stale gen text",
      });
    });
    expect(screen.queryByText("Stale session text")).toBeNull();
    expect(screen.queryByText("Stale gen text")).toBeNull();

    act(() => {
      deltaListener?.({
        incident_id: "inc_1",
        session_id: "oc-1",
        session_generation: 2,
        message_id: "m-live",
        role: "assistant",
        delta: "Checking ",
      });
    });
    expect(screen.getByText("Checking")).toBeTruthy();

    act(() => {
      deltaListener?.({
        incident_id: "inc_1",
        session_id: "oc-1",
        session_generation: 2,
        message_id: "m-live",
        role: "assistant",
        delta: "logs...",
      });
    });
    expect(screen.getByText("Checking logs...")).toBeTruthy();
  });

  it("renders messages in chronological ascending order when server returns them newest-first", () => {
    const messages = [
      { id: "m-new", role: "assistant", text: "Newer reply", created_at_ms: 2000 },
      { id: "m-old", role: "user", text: "Older question", created_at_ms: 1000 },
    ];
    mockSessionQuery(makeSessionView({ messages }));
    const { container } = render(<IncidentAiCopilot incident={makeIncident()} />);

    const renderedIds = Array.from(container.querySelectorAll("[data-ai-message]")).map((el) =>
      el.getAttribute("data-ai-message"),
    );
    expect(renderedIds).toEqual(["m-old", "m-new"]);
  });

  it("omits empty or idle assistant messages instead of rendering lonely ellipsis bubbles", () => {
    const messages = [
      { id: "m-user", role: "user", text: "Any updates?", created_at_ms: 1000 },
      { id: "m-empty", role: "assistant", text: "", created_at_ms: 1500 },
      { id: "m-blank-parts", role: "assistant", text: "   ", parts: [{ kind: "text", text: "  " }], created_at_ms: 1600 },
    ];
    mockSessionQuery(makeSessionView({ session: makeSession({ status: "Idle" }), messages }));
    const { container } = render(<IncidentAiCopilot incident={makeIncident()} />);

    const transcript = container.querySelector("[data-ai-transcript]");
    const renderedIds = Array.from(container.querySelectorAll("[data-ai-message]")).map((el) =>
      el.getAttribute("data-ai-message"),
    );
    expect(renderedIds).toEqual(["m-user"]);
    expect(transcript?.textContent).not.toContain("…");
  });

  it("strips the # Incident Context wrapper from user prompts", () => {
    const wrapped = "# Incident Context\n- Title: Disk almost full\n- Severity: Warning\n\n## Task\nWhen did this happen?";
    const messages = [{ id: "m-ctx", role: "user", text: wrapped, created_at_ms: 1000 }];
    mockSessionQuery(makeSessionView({ messages }));
    const { container } = render(<IncidentAiCopilot incident={makeIncident()} />);

    const bubble = container.querySelector('[data-ai-message="m-ctx"]')?.textContent ?? "";
    expect(bubble).toContain("When did this happen?");
    expect(bubble).not.toContain("# Incident Context");
    expect(bubble).not.toContain("## Task");
  });

  it("renders structured reasoning, expandable tool details, and final text parts", () => {
    const messages = [
      {
        id: "m-parts",
        role: "assistant",
        text: "",
        created_at_ms: 1000,
        parts: [
          { kind: "reasoning", text: "Checking timeline..." },
          {
            kind: "tool",
            id: "t1",
            tool_name: "incidents_get",
            tool_status: "completed",
            tool_input: '{"id":"inc-1"}',
            tool_output: "ok",
          },
          { kind: "text", text: "Final answer" },
        ],
      },
    ];
    mockSessionQuery(makeSessionView({ messages }));
    const { container } = render(<IncidentAiCopilot incident={makeIncident()} />);

    const reasoningToggle = screen.getByRole("button", { name: /Thinking/ });
    expect(reasoningToggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Checking timeline...")).toBeNull();

    fireEvent.click(reasoningToggle);
    expect(reasoningToggle.getAttribute("aria-expanded")).toBe("true");
    expect(reasoningToggle.textContent).toContain("Hide reasoning");
    expect(screen.getByText("Checking timeline...")).toBeTruthy();

    const toolCard = container.querySelector('[data-ai-part="tool"]');
    expect(toolCard?.getAttribute("data-tool-status")).toBe("completed");
    expect(screen.getByText("incidents_get")).toBeTruthy();
    expect(screen.getByText("Completed")).toBeTruthy();
    expect(screen.queryByText('{"id":"inc-1"}')).toBeNull();

    const detailsToggle = screen.getByRole("button", { name: "Show details" });
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(detailsToggle);
    expect(detailsToggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("button", { name: "Hide details" })).toBeTruthy();
    expect(screen.getByText("Input")).toBeTruthy();
    expect(screen.getByText('{"id":"inc-1"}')).toBeTruthy();
    expect(screen.getByText("Output")).toBeTruthy();
    expect(screen.getByText("ok")).toBeTruthy();

    expect(screen.getByText("Final answer")).toBeTruthy();
  });

  it("streams live reasoning and tool lifecycle deltas over SSE", () => {
    mockSessionQuery(
      makeSessionView({
        session: makeSession({ status: "Running", session_generation: 3 }),
        messages: [{ id: "m1", role: "user", text: "Check the incident", created_at_ms: T0 }],
      }),
    );
    const { container } = render(<IncidentAiCopilot incident={makeIncident()} />);
    expect(deltaListener).toBeTypeOf("function");

    act(() => {
      deltaListener?.({
        incident_id: "inc_1",
        session_id: "oc-1",
        session_generation: 3,
        message_id: "m-stream",
        role: "assistant",
        part_kind: "reasoning",
        part_id: "r1",
        delta: "Inspecting ",
        created_at_ms: T0 + 1,
      });
      deltaListener?.({
        incident_id: "inc_1",
        session_id: "oc-1",
        session_generation: 3,
        message_id: "m-stream",
        role: "assistant",
        part_kind: "reasoning",
        part_id: "r1",
        delta: "alerts...",
        created_at_ms: T0 + 1,
      });
    });

    const reasoningButton = screen.getByRole("button", { name: /Thinking/ });
    expect(reasoningButton.textContent).toContain("Thinking…");
    fireEvent.click(reasoningButton);
    expect(screen.getByText("Inspecting alerts...")).toBeTruthy();

    act(() => {
      deltaListener?.({
        incident_id: "inc_1",
        session_id: "oc-1",
        session_generation: 3,
        message_id: "m-stream",
        role: "assistant",
        part_kind: "tool",
        part_id: "t-live",
        tool_name: "incidents_get",
        tool_status: "streaming",
        created_at_ms: T0 + 2,
      });
    });

    let toolCard = container.querySelector('[data-ai-part="tool"]');
    expect(toolCard?.getAttribute("data-tool-status")).toBe("streaming");
    expect(toolCard?.textContent).toContain("incidents_get");
    expect(toolCard?.textContent).toContain("Streaming");

    act(() => {
      deltaListener?.({
        incident_id: "inc_1",
        session_id: "oc-1",
        session_generation: 3,
        message_id: "m-stream",
        role: "assistant",
        part_kind: "tool",
        part_id: "t-live",
        tool_status: "running",
        tool_input: '{"id":"inc_1"}',
        created_at_ms: T0 + 2,
      });
    });

    toolCard = container.querySelector('[data-ai-part="tool"]');
    expect(toolCard?.getAttribute("data-tool-status")).toBe("running");
    expect(toolCard?.textContent).toContain("Running");

    act(() => {
      deltaListener?.({
        incident_id: "inc_1",
        session_id: "oc-1",
        session_generation: 3,
        message_id: "m-stream",
        role: "assistant",
        part_kind: "tool",
        part_id: "t-live",
        tool_status: "completed",
        tool_output: "done",
        created_at_ms: T0 + 2,
      });
    });

    toolCard = container.querySelector('[data-ai-part="tool"]');
    expect(toolCard?.getAttribute("data-tool-status")).toBe("completed");
    expect(toolCard?.textContent).toContain("Completed");

    fireEvent.click(screen.getByRole("button", { name: "Show details" }));
    expect(screen.getByText('{"id":"inc_1"}')).toBeTruthy();
    expect(screen.getByText("done")).toBeTruthy();
  });

  it("shows the drill-mode safety indicator for test incidents", () => {
    mockSessionQuery(makeSessionView());
    const { container } = render(<IncidentAiCopilot incident={makeIncident({ is_test: true })} />);
    expect(container.querySelector("[data-ai-drill-mode]")?.textContent).toContain(
      "Drill mode — read-only guidance",
    );
  });

  it("renders Permission approval cards and sends approve, approve always and reject decisions", () => {
    const approval = makeApproval({
      id: "ap-1",
      kind: "Permission",
      title: "Run shell command",
      detail_json: JSON.stringify({ permission: "bash", command: "uptime" }),
    });
    mockSessionQuery(makeSessionView({ pending_approvals: [approval] }));
    const { container } = render(<IncidentAiCopilot incident={makeIncident()} />);

    expect(screen.getByText("Decision needed")).toBeTruthy();
    expect(screen.getByText("Permission Request")).toBeTruthy();
    expect(screen.getByText("Run shell command")).toBeTruthy();
    const detail = container.querySelector("[data-approval-detail]")?.textContent ?? "";
    expect(detail).toContain('"permission": "bash"');
    expect(detail).toContain("uptime");

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(mutate.respond).toHaveBeenLastCalledWith({ approval_id: "ap-1", decision: "approve" });
    mutate.respond.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Approve Always" }));
    expect(mutate.respond).toHaveBeenLastCalledWith({ approval_id: "ap-1", decision: "approve_always" });
    mutate.respond.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(mutate.respond).toHaveBeenLastCalledWith({ approval_id: "ap-1", decision: "reject" });
  });

  it("shows the reason and command, and opens the raw request only when it holds more", () => {
    const base = { permission: "bash", command: "uptime", reason: "Check the load average." };
    mockSessionQuery(makeSessionView({ pending_approvals: [makeApproval({ detail_json: JSON.stringify(base) })] }));
    const plain = render(<IncidentAiCopilot incident={makeIncident()} />);
    expect(screen.getByText("Check the load average.")).toBeTruthy();
    expect(screen.getByText("uptime")).toBeTruthy();
    expect(plain.container.querySelector("[data-approval-action]")?.textContent).toBe("bash");
    expect(plain.container.querySelector("details")?.open).toBe(false);
    plain.unmount();

    const detail_json = JSON.stringify({ ...base, cwd: "/srv/app" });
    mockSessionQuery(makeSessionView({ pending_approvals: [makeApproval({ detail_json })] }));
    const extra = render(<IncidentAiCopilot incident={makeIncident()} />);
    expect(extra.container.querySelector("details")?.open).toBe(true);
    expect(extra.container.querySelector("details")?.textContent).toContain("/srv/app");
  });

  it("enforces the read-only policy on Permission requests", () => {
    const approval = makeApproval({ id: "ap-ro", kind: "Permission", title: "Delete pod" });
    mockSessionQuery(
      makeSessionView({
        permission_policy: "ReadOnly",
        pending_approvals: [approval],
      }),
    );
    render(<IncidentAiCopilot incident={makeIncident()} />);

    expect(screen.getByText("Read-only")).toBeTruthy();
    expect(screen.getByText("Read-only policy")).toBeTruthy();
    const approve = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
    const approveAlways = screen.getByRole("button", { name: "Approve Always" }) as HTMLButtonElement;
    const reject = screen.getByRole("button", { name: "Reject" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(approveAlways.disabled).toBe(true);
    expect(reject.disabled).toBe(false);

    fireEvent.click(reject);
    expect(mutate.respond).toHaveBeenCalledWith({ approval_id: "ap-ro", decision: "reject" });
  });

  it("submits operator answers for Question approvals and ignores already resolved approvals", () => {
    const approval = makeApproval({
      id: "ap-q",
      kind: "Question",
      title: "Which service is affected?",
      detail_json: JSON.stringify({ question: "Which service?" }),
    });
    const resolved = makeApproval({
      id: "ap-old",
      kind: "Permission",
      title: "Already handled",
      status: "Approved",
    });
    mockSessionQuery(makeSessionView({ pending_approvals: [approval, resolved] }));
    render(<IncidentAiCopilot incident={makeIncident()} />);

    expect(screen.getByText("Question")).toBeTruthy();
    expect(screen.getByText("Which service is affected?")).toBeTruthy();
    expect(screen.queryByText("Already handled")).toBeNull();

    const submit = screen.getByRole("button", { name: "Submit Answer" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    const input = screen.getByRole("textbox", { name: "Your answer" });
    fireEvent.change(input, { target: { value: "payments-api" } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    expect(mutate.respond).toHaveBeenLastCalledWith({
      approval_id: "ap-q",
      decision: "answer",
      reply: "payments-api",
      answers_json: JSON.stringify({ answer: { response: "payments-api" } }),
    });
    mutate.respond.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Reject / Dismiss" }));
    expect(mutate.respond).toHaveBeenLastCalledWith({ approval_id: "ap-q", decision: "reject" });
  });

  it("includes answers_json for structured Question approvals and omits it on reject", () => {
    const approval = makeApproval({
      id: "ap-q-form",
      kind: "Question",
      title: "Select target environment",
      detail_json: JSON.stringify({
        fields: [{ id: "service_name", label: "Service" }],
      }),
    });
    mockSessionQuery(makeSessionView({ pending_approvals: [approval] }));
    render(<IncidentAiCopilot incident={makeIncident()} />);

    const input = screen.getByRole("textbox", { name: "Service" });
    fireEvent.change(input, { target: { value: "payments-api" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit Answer" }));
    expect(mutate.respond).toHaveBeenLastCalledWith({
      approval_id: "ap-q-form",
      decision: "answer",
      reply: "payments-api",
      answers_json: JSON.stringify({ answer: { service_name: "payments-api" } }),
    });
    mutate.respond.mockClear();

    fireEvent.click(screen.getByRole("button", { name: "Reject / Dismiss" }));
    const rejectCall = mutate.respond.mock.calls.at(-1)?.[0];
    expect(rejectCall).toEqual({ approval_id: "ap-q-form", decision: "reject" });
    expect(rejectCall).not.toHaveProperty("reply");
    expect(rejectCall).not.toHaveProperty("answers_json");
  });

  it("renders multi-field V2 Form.Field controls, validates required/typed inputs, and submits typed answers_json", () => {
    const approval = makeApproval({
      id: "ap-q-v2",
      kind: "Question",
      title: "Confirm remediation target",
      detail_json: JSON.stringify({
        fields: [
          { key: "host", title: "Host", type: "string", required: true },
          { key: "retries", title: "Retries", type: "integer", required: true },
          { key: "dry_run", title: "Dry run", type: "boolean" },
          {
            key: "zones",
            title: "Zones",
            type: "multiselect",
            required: true,
            options: [
              { value: "eu", label: "EU" },
              { value: "us", label: "US" },
              "ap",
            ],
          },
          { key: "optional_note", title: "Optional note", type: "string" },
          { key: "internal_token", title: "Hidden", type: "string", hidden: true },
        ],
      }),
    });
    mockSessionQuery(makeSessionView({ pending_approvals: [approval] }));
    render(<IncidentAiCopilot incident={makeIncident()} />);

    expect(screen.queryByLabelText("Hidden")).toBeNull();
    const submit = screen.getByRole("button", { name: "Submit Answer" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);

    fireEvent.change(screen.getByRole("textbox", { name: "Host" }), { target: { value: "db-1" } });
    expect(submit.disabled).toBe(true);

    const retriesInput = screen.getByRole("spinbutton", { name: "Retries" });
    fireEvent.change(retriesInput, { target: { value: "2.5" } });
    expect(screen.getByText("Enter a whole number")).toBeTruthy();
    expect(submit.disabled).toBe(true);

    fireEvent.change(retriesInput, { target: { value: "3" } });
    expect(screen.queryByText("Enter a whole number")).toBeNull();
    expect(submit.disabled).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: "Dry run" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "EU" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "US" }));
    expect(submit.disabled).toBe(false);

    fireEvent.click(submit);
    const call = mutate.respond.mock.calls.at(-1)?.[0];
    expect(call?.approval_id).toBe("ap-q-v2");
    expect(call?.decision).toBe("answer");
    expect(call?.answers_json).toBe('{"answer":{"host":"db-1","retries":3,"dry_run":true,"zones":["eu","us"]}}');
    expect(call).not.toHaveProperty("answers");
  });

  it("renders V2 Permission.Request action, message, and resources", () => {
    const approval = makeApproval({
      id: "ap-v2-perm",
      kind: "Permission",
      title: "Inspect system service",
      detail_json: JSON.stringify({
        action: "bash",
        message: "Check nginx service status",
        resources: ["systemctl status nginx", "journalctl -u nginx -n 50"],
      }),
    });
    mockSessionQuery(makeSessionView({ pending_approvals: [approval] }));
    const { container } = render(<IncidentAiCopilot incident={makeIncident()} />);

    expect(container.querySelector("[data-approval-action]")?.textContent).toBe("bash");
    expect(container.querySelector("[data-approval-message]")?.textContent).toBe("Check nginx service status");
    const resources = container.querySelector("[data-approval-resources]")?.textContent ?? "";
    expect(resources).toContain("systemctl status nginx");
    expect(resources).toContain("journalctl -u nginx -n 50");
    // Full raw payload disclosure is always available on permission requests, collapsed when all fields are rendered.
    const rawDetails = container.querySelector("[data-approval-detail] details") as HTMLDetailsElement | null;
    expect(rawDetails).not.toBeNull();
    expect(rawDetails?.open).toBe(false);

    const approve = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
    const approveAlways = screen.getByRole("button", { name: "Approve Always" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(false);
    expect(approveAlways.disabled).toBe(false);
  });

  it("auto-expands Raw request whenever a permission payload contains unrendered fields or values", () => {
    const cases: Array<{ name: string; detail: Record<string, unknown>; expectedToken: string }> = [
      {
        name: "object-valued resources",
        detail: { action: "fs_read", resources: [{ path: "/etc/secret.conf", mode: "ro" }] },
        expectedToken: "/etc/secret.conf",
      },
      {
        name: "message plus distinct description",
        detail: { action: "bash", message: "Inspect logs", description: "Includes auth headers" },
        expectedToken: "Includes auth headers",
      },
      {
        name: "fields key on permission request",
        detail: { action: "deploy", fields: [{ name: "force", type: "boolean" }] },
        expectedToken: '"force"',
      },
      {
        name: "unrecognized key only (cwd)",
        detail: { cwd: "/srv/app" },
        expectedToken: "/srv/app",
      },
      {
        name: "object-valued resources without array wrapper",
        detail: { resources: { path: "/etc/triage.conf" } },
        expectedToken: "/etc/triage.conf",
      },
    ];

    for (const testCase of cases) {
      const approval = makeApproval({
        id: `ap-unshown-${testCase.name}`,
        kind: "Permission",
        title: "Verify request transparency",
        detail_json: JSON.stringify(testCase.detail),
      });
      mockSessionQuery(makeSessionView({ pending_approvals: [approval] }));
      const view = render(<IncidentAiCopilot incident={makeIncident()} />);
      const rawDetails = view.container.querySelector("[data-approval-detail] details") as HTMLDetailsElement | null;
      expect(rawDetails, testCase.name).not.toBeNull();
      expect(rawDetails?.open, testCase.name).toBe(true);
      expect(rawDetails?.textContent, testCase.name).toContain(testCase.expectedToken);
      view.unmount();
    }
  });

  it("keeps Approve disabled for non-actionable payloads (blank/primitive resources, primitives, malformed JSON)", () => {
    const cases = [
      JSON.stringify({ resources: ["   "] }),
      JSON.stringify({ resources: [false] }),
      JSON.stringify({ resources: [0] }),
      "false",
      "0",
      "null",
      "not-json",
    ];
    for (const detail_json of cases) {
      const approval = makeApproval({
        id: `ap-non-actionable-${detail_json}`,
        kind: "Permission",
        title: "Non-actionable payload",
        detail_json,
      });
      mockSessionQuery(makeSessionView({ pending_approvals: [approval] }));
      const view = render(<IncidentAiCopilot incident={makeIncident()} />);
      const approve = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
      const approveAlways = screen.getByRole("button", { name: "Approve Always" }) as HTMLButtonElement;
      expect(approve.disabled, detail_json).toBe(true);
      expect(approveAlways.disabled, detail_json).toBe(true);
      view.unmount();
    }
  });

  it("renders adversarial unmatched Markdown delimiters in linear time and preserves snake_case headings", () => {
    const distinctBackticks = Array.from({ length: 80 }, (_, idx) => "`".repeat(idx + 1)).join(" a ");
    const unmatchedBrackets = "[".repeat(8192);
    const repeatedBackticks = "prefix " + "`".repeat(2400) + " trailing";
    mockBriefQuery(
      makeBriefView({
        brief: makeArtifact({
          id: "b-md",
          content_markdown: `## pg_pool_timeout\n\n${repeatedBackticks}\n\n${distinctBackticks}\n\n${unmatchedBrackets}\n\n## **Summary:**\n\nDone.`,
        }),
      }),
    );
    const start = performance.now();
    const { container, unmount } = render(<IncidentAiBrief incident={makeIncident()} />);
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(250);
    const headings = Array.from(container.querySelectorAll("h3")).map((h) => h.textContent);
    expect(headings).toContain("pg_pool_timeout");
    expect(headings).toContain("Summary");
    expect(container.textContent).toContain("trailing");
    unmount();
  });

  it("disables Approve and Approve Always when a Permission approval has redacted detail_json", () => {
    const approval = makeApproval({
      id: "ap-redacted",
      kind: "Permission",
      title: "Pending permission",
      detail_json: "{}",
    });
    mockSessionQuery(makeSessionView({ pending_approvals: [approval] }));
    render(<IncidentAiCopilot incident={makeIncident()} />);

    expect(screen.getByText("Loading approval details…")).toBeTruthy();
    const approve = screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
    const approveAlways = screen.getByRole("button", { name: "Approve Always" }) as HTMLButtonElement;
    const reject = screen.getByRole("button", { name: "Reject" }) as HTMLButtonElement;
    expect(approve.disabled).toBe(true);
    expect(approveAlways.disabled).toBe(true);
    expect(reject.disabled).toBe(false);

    fireEvent.click(reject);
    expect(mutate.respond).toHaveBeenCalledWith({ approval_id: "ap-redacted", decision: "reject" });
  });
});

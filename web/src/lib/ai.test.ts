import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import {
  applyLiveEvent,
  keys,
  refreshIncidentAiApprovals,
  refreshIncidentAiBrief,
  subscribeAiMessageDelta,
  type AiMessageDeltaEvent,
} from "./queries";
import type {
  AiProfileView,
  EscalationPath,
  IncidentAiAbortResult,
  IncidentAiResetResult,
  IncidentAiSessionView,
} from "./types";

function makeSessionView(incidentId: string, messages: IncidentAiSessionView["messages"] = []): IncidentAiSessionView {
  return {
    enabled: true,
    profile_id: "prof-1",
    permission_policy: "ApprovalRequired",
    session: {
      incident_id: incidentId,
      ai_profile_id: "prof-1",
      opencode_session_id: "oc-sess-1",
      status: "Running",
      last_error: "",
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    },
    messages,
    pending_approvals: [],
    brief: null,
    postmortem: null,
    snapshot_analysis: null,
  };
}

describe("AI query keys", () => {
  it("builds stable, scoped query keys for profiles and incident AI resources", () => {
    expect(keys.aiProfiles).toEqual(["ai-profiles"]);
    expect(keys.aiProfileAgents("prof-1")).toEqual(["ai-profile-agents", "prof-1"]);
    expect(keys.aiProfileModels("prof-1")).toEqual(["ai-profile-models", "prof-1"]);
    expect(keys.incidentAiBrief("inc-1")).toEqual(["incident-ai-brief", "inc-1"]);
    expect(keys.incidentAiSession("inc-1")).toEqual(["incident-ai-session", "inc-1"]);
    expect(keys.incidentAiApprovals("inc-1")).toEqual(["incident-ai-approvals", "inc-1"]);
  });
});

describe("AI wire contract types", () => {
  it("accepts generic OpenCode profile and EscalationPath.ai_config payloads", () => {
    const profile: AiProfileView = {
      id: "prof-1",
      name: "Default OpenCode",
      is_default: true,
      enabled: true,
      base_url: "https://opencode.example.com",
      auth_mode: "OAuth2AuthCode",
      auth_configured: true,
      oauth_connected: true,
      auth_status: "Ready",
      oauth_config: {
        issuer_url: "https://idp.example.com",
        authorization_endpoint: "https://idp.example.com/authorize",
        token_endpoint: "https://idp.example.com/token",
        client_id: "triage-client",
        client_secret_configured: true,
        scopes: "openid profile offline_access",
        audience: "https://opencode.example.com",
        token_source: "IdToken",
      },
      extra_header_names: ["X-Proxy-Auth"],
      default_agent: "investigator",
      default_model: "default",
      location_directory: "/workspace",
      allow_media_evidence: false,
      permission_policy: "ReadOnly",
      timeout_ms: 30_000,
      created_at_ms: 1_700_000_000_000,
      updated_at_ms: 1_700_000_000_000,
    };

    const path: EscalationPath = {
      id: "path-1",
      name: "Primary",
      description: "Primary escalation path",
      steps: [],
      ai_config: {
        enabled: true,
        auto_investigate: true,
        ai_profile_id: profile.id,
        agent_override: "",
        model_override: "",
        permission_policy_override: "ApprovalRequired",
        allow_media_evidence_override: false,
        prompt_instructions: "Summarize root cause and recent changes.",
      },
    };

    expect(profile.base_url).toBe("https://opencode.example.com");
    expect(profile.oauth_config.issuer_url).toBe("https://idp.example.com");
    expect(path.ai_config?.permission_policy_override).toBe("ApprovalRequired");
  });

  it("matches backend abort and reset mutation result shapes", () => {
    const abortRes: IncidentAiAbortResult = {
      aborted: true,
      remote_confirmed: false,
      warning: "Remote abort timed out",
      session: makeSessionView("inc-1").session,
    };
    const resetRes: IncidentAiResetResult = {
      reset: true,
      remote_confirmed: true,
      expired_approvals: 2,
    };

    expect(abortRes.aborted).toBe(true);
    expect(abortRes.warning).toBe("Remote abort timed out");
    expect(resetRes.reset).toBe(true);
    expect(resetRes.expired_approvals).toBe(2);
  });
});

describe("AI cache invalidation helpers", () => {
  it("invalidates brief, session, and timeline for refreshIncidentAiBrief", () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    refreshIncidentAiBrief(qc, "inc-42");
    expect(spy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      keys.incidentAiBrief("inc-42"),
      keys.incidentAiSession("inc-42"),
      keys.timeline("inc-42"),
    ]);
  });

  it("invalidates approvals and session for refreshIncidentAiApprovals", () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    refreshIncidentAiApprovals(qc, "inc-42");
    expect(spy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      keys.incidentAiApprovals("inc-42"),
      keys.incidentAiSession("inc-42"),
    ]);
  });
});

describe("AI SSE live updates", () => {
  it("invalidates brief, session, and timeline on ai.brief.updated", () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyLiveEvent(qc, "ai.brief.updated", JSON.stringify({ incident_id: "inc-1" }));
    expect(spy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      keys.incidentAiBrief("inc-1"),
      keys.incidentAiSession("inc-1"),
      keys.timeline("inc-1"),
    ]);
  });

  it("invalidates session only on ai.session.status", () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyLiveEvent(qc, "ai.session.status", JSON.stringify({ incident_id: "inc-1", status: "Running" }));
    expect(spy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([keys.incidentAiSession("inc-1")]);
  });

  it.each(["ai.approval.requested", "ai.approval.resolved"])(
    "invalidates approvals and session on %s",
    (eventName) => {
      const qc = new QueryClient();
      const spy = vi.spyOn(qc, "invalidateQueries");
      applyLiveEvent(qc, eventName, JSON.stringify({ incident_id: "inc-9", approval_id: "ap-1" }));
      expect(spy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
        keys.incidentAiApprovals("inc-9"),
        keys.incidentAiSession("inc-9"),
      ]);
    },
  );

  it("dispatches ai.message.delta only to matching incident subscribers and cleans up on unsubscribe", () => {
    const qc = new QueryClient();
    const receivedA: AiMessageDeltaEvent[] = [];
    const receivedB: AiMessageDeltaEvent[] = [];
    const unsubA = subscribeAiMessageDelta("inc-a", (ev) => receivedA.push(ev));
    const unsubB = subscribeAiMessageDelta("inc-b", (ev) => receivedB.push(ev));

    applyLiveEvent(qc, "ai.message.delta", JSON.stringify({ incident_id: "inc-a", message_id: "m1", delta: "Hello " }));
    expect(receivedA).toHaveLength(1);
    expect(receivedA[0]?.delta).toBe("Hello ");
    expect(receivedB).toHaveLength(0);

    unsubA();
    applyLiveEvent(qc, "ai.message.delta", JSON.stringify({ incident_id: "inc-a", message_id: "m1", delta: "world" }));
    expect(receivedA).toHaveLength(1);

    unsubB();
  });

  it("merges streamed ai.message.delta tokens into cached session and invalidates when done", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.incidentAiSession("inc-1"), makeSessionView("inc-1"));
    const spy = vi.spyOn(qc, "invalidateQueries");

    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({
        incident_id: "inc-1",
        session_id: "oc-sess-1",
        session_generation: 1,
        message_id: "msg-1",
        role: "assistant",
        delta: "Checking ",
      }),
    );
    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({
        incident_id: "inc-1",
        session_id: "oc-sess-1",
        session_generation: 1,
        message_id: "msg-1",
        role: "assistant",
        delta: "logs...",
      }),
    );

    const mid = qc.getQueryData<IncidentAiSessionView>(keys.incidentAiSession("inc-1"));
    expect(mid?.messages).toHaveLength(1);
    expect(mid?.messages[0]).toMatchObject({ id: "msg-1", role: "assistant", text: "Checking logs..." });
    expect(spy).not.toHaveBeenCalled();

    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({
        incident_id: "inc-1",
        session_id: "oc-sess-1",
        session_generation: 1,
        message_id: "msg-1",
        role: "assistant",
        delta: " done.",
        done: true,
      }),
    );
    const done = qc.getQueryData<IncidentAiSessionView>(keys.incidentAiSession("inc-1"));
    expect(done?.messages[0]?.text).toBe("Checking logs... done.");
    expect(spy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([keys.incidentAiSession("inc-1")]);
  });

  it("replaces text when text is provided without delta and appends anonymous stream chunks", () => {
    const qc = new QueryClient();
    qc.setQueryData(keys.incidentAiSession("inc-2"), makeSessionView("inc-2"));

    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({ incident_id: "inc-2", session_id: "oc-sess-1", delta: "Part 1 " }),
    );
    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({ incident_id: "inc-2", session_id: "oc-sess-1", delta: "Part 2" }),
    );
    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({ incident_id: "inc-2", session_id: "oc-sess-1", message_id: "msg-final", text: "Full reply" }),
    );

    const view = qc.getQueryData<IncidentAiSessionView>(keys.incidentAiSession("inc-2"));
    expect(view?.messages.map((m) => [m.id, m.text])).toEqual([
      ["stream", "Part 1 Part 2"],
      ["msg-final", "Full reply"],
    ]);
  });

  it("rejects stale, mismatched-session, or post-reset ai.message.delta events", () => {
    const qc = new QueryClient();
    const received: AiMessageDeltaEvent[] = [];
    const unsub = subscribeAiMessageDelta("inc-reset", (ev) => received.push(ev));

    const view = makeSessionView("inc-reset");
    view.session = { ...view.session!, opencode_session_id: "oc-gen2", session_generation: 2, status: "Running" };
    qc.setQueryData(keys.incidentAiSession("inc-reset"), view);

    // Mismatched session_id, missing session_id, or older session_generation are dropped.
    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({ incident_id: "inc-reset", session_id: "oc-gen1", session_generation: 1, delta: "stale-sid" }),
    );
    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({ incident_id: "inc-reset", session_id: "oc-gen2", session_generation: 1, delta: "stale-gen" }),
    );
    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({ incident_id: "inc-reset", delta: "missing-sid" }),
    );
    expect(received).toHaveLength(0);
    expect(qc.getQueryData<IncidentAiSessionView>(keys.incidentAiSession("inc-reset"))?.messages).toHaveLength(0);

    // After Closed status (reset), even matching session_id deltas are rejected and transcript stays cleared.
    applyLiveEvent(
      qc,
      "ai.session.status",
      JSON.stringify({
        incident_id: "inc-reset",
        session: { ...view.session!, status: "Closed" },
      }),
    );
    // After Closed status (reset), a delayed Running status from the same closed session/generation
    // MUST NOT resurrect the session or allow subsequent stale deltas through!
    applyLiveEvent(
      qc,
      "ai.session.status",
      JSON.stringify({
        incident_id: "inc-reset",
        session: { ...view.session!, status: "Running", session_generation: 2 },
      }),
    );
    expect(qc.getQueryData<IncidentAiSessionView>(keys.incidentAiSession("inc-reset"))?.session?.status).toBe("Closed");
    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({ incident_id: "inc-reset", session_id: "oc-gen2", session_generation: 2, delta: "post-reset" }),
    );
    expect(received).toHaveLength(0);
    expect(qc.getQueryData<IncidentAiSessionView>(keys.incidentAiSession("inc-reset"))?.messages).toHaveLength(0);

    // With null session (cleared), delayed status from closed generation is still rejected.
    qc.setQueryData(keys.incidentAiSession("inc-reset"), { ...view, session: null, messages: [] });
    applyLiveEvent(
      qc,
      "ai.session.status",
      JSON.stringify({
        incident_id: "inc-reset",
        session: { ...view.session!, status: "Running", session_generation: 2 },
      }),
    );
    expect(qc.getQueryData<IncidentAiSessionView>(keys.incidentAiSession("inc-reset"))?.session).toBeNull();
    applyLiveEvent(
      qc,
      "ai.message.delta",
      JSON.stringify({ incident_id: "inc-reset", session_id: "oc-gen2", session_generation: 2, delta: "ghost" }),
    );
    expect(received).toHaveLength(0);
    expect(qc.getQueryData<IncidentAiSessionView>(keys.incidentAiSession("inc-reset"))?.messages).toHaveLength(0);

    unsub();
  });

  it("invalidates session on ai.message.delta when no cached session exists yet", () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyLiveEvent(qc, "ai.message.delta", JSON.stringify({ incident_id: "inc-new", delta: "hi" }));
    expect(spy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([keys.incidentAiSession("inc-new")]);
  });

  it("ignores malformed JSON and AI events missing incident_id", () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyLiveEvent(qc, "ai.brief.updated", "{not-json");
    applyLiveEvent(qc, "ai.brief.updated", JSON.stringify({}));
    applyLiveEvent(qc, "ai.session.status", JSON.stringify({ incident_id: "" }));
    applyLiveEvent(qc, "ai.approval.requested", JSON.stringify({ approval_id: "ap-1" }));
    expect(spy).not.toHaveBeenCalled();
  });

  it("preserves existing incident event handling for non-AI SSE events", () => {
    const qc = new QueryClient();
    const spy = vi.spyOn(qc, "invalidateQueries");
    applyLiveEvent(qc, "incident.timeline", JSON.stringify({ incident_id: "inc-7" }));
    expect(spy.mock.calls.map(([arg]) => arg?.queryKey)).toEqual([
      keys.incident("inc-7"),
      keys.timeline("inc-7"),
      ["incident-promql", "inc-7"],
      ["incident-clickhouse", "inc-7"],
    ]);
  });
});

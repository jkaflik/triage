import { describe, expect, it } from "vitest";
import * as fixtures from "@/demo/fixtures";
import type { IncidentDetail } from "@/lib/types";
import { escalationState } from "./escalation";

const baseDetail = (over?: {
  status?: IncidentDetail["incident"]["status"];
  runStatus?: NonNullable<IncidentDetail["escalation_run"]>["status"];
  stepIndex?: number;
  dueMs?: number | null;
  withAttempt?: boolean;
}): IncidentDetail => ({
  incident: {
    id: "inc_test_1",
    source_type: "alertmanager",
    source_id: "default",
    correlation_key: "api-errors",
    title: "API error rate high",
    summary: "Errors elevated",
    severity: "Critical",
    status: over?.status ?? "New",
    activity_state: "Live",
    requires_ack: true,
    is_test: false,
    dry_run: false,
    time_scale: 1,
    attributes: {},
    evidence_refs: [],
    signal_count: 1,
    created_at_ms: 1_700_000_000_000,
    updated_at_ms: 1_700_000_000_000,
    last_signal_at_ms: 1_700_000_000_000,
  },
  escalation_run: {
    id: "run_1",
    incident_id: "inc_test_1",
    escalation_path_id: fixtures.paths[0]!.id,
    current_step_index: over?.stepIndex ?? 0,
    status: over?.runStatus ?? "Active",
    next_step_due_at_ms: over?.dueMs === undefined ? 1_700_000_120_000 : over.dueMs,
    started_at_ms: 1_700_000_000_000,
    updated_at_ms: 1_700_000_000_000,
  },
  delivery_attempts: over?.withAttempt
    ? [
        {
          id: "att_1",
          incident_id: "inc_test_1",
          escalation_run_id: "run_1",
          step_index: over.stepIndex ?? 0,
          contact_id: "c_1",
          channel: "IosPush",
          destination: "dev_1",
          template_id: "tpl_1",
          rendered_text: "Alert",
          error_message: "",
          status: "Sent",
          is_cancel: false,
          created_at_ms: 1_700_000_000_000,
        },
      ]
    : [],
});

describe("escalationState", () => {
  it("allows responders without config:read to escalate and see countdowns even when paths are empty", () => {
    const active = escalationState(baseDetail({ runStatus: "Active", stepIndex: 1, dueMs: 1_700_000_300_000 }), [], {
      canReadConfig: false,
    });
    expect(active).toMatchObject({
      path: undefined,
      pathRestricted: true,
      pending: true,
      canEscalate: true,
      next: undefined,
      repeating: false,
      dueMs: 1_700_000_300_000,
    });

    const grace = escalationState(baseDetail({ runStatus: "PendingGrace", stepIndex: 0, dueMs: 1_700_000_030_000 }), [], {
      canReadConfig: false,
    });
    expect(grace).toMatchObject({
      pathRestricted: true,
      pending: true,
      canEscalate: true,
      dueMs: 1_700_000_030_000,
    });

    const repeating = escalationState(baseDetail({ runStatus: "Active", stepIndex: 2, withAttempt: true }), [], {
      canReadConfig: false,
    });
    expect(repeating?.repeating).toBe(true);
    expect(repeating?.canEscalate).toBe(true);
  });

  it("disables escalation once the run is completed or the incident is acknowledged", () => {
    const completed = escalationState(baseDetail({ runStatus: "Completed", dueMs: null }), [], {
      canReadConfig: false,
    });
    expect(completed).toMatchObject({ pending: false, canEscalate: false, dueMs: null });

    const acked = escalationState(baseDetail({ status: "Acked", runStatus: "Acked", dueMs: null }), [], {
      canReadConfig: false,
    });
    expect(acked).toMatchObject({ pending: false, canEscalate: false, dueMs: null });
  });

  it("resolves step details when the user can read config and paths are loaded", () => {
    const state = escalationState(baseDetail({ runStatus: "Active", stepIndex: 0 }), fixtures.paths, {
      canReadConfig: true,
    });
    expect(state?.pathRestricted).toBe(false);
    expect(state?.canEscalate).toBe(true);
    expect(state?.path?.id).toBe(fixtures.paths[0]!.id);
    expect(state?.next).toEqual(fixtures.paths[0]!.steps[0]);
  });

  it("returns null when no escalation run is attached", () => {
    const detail = baseDetail();
    detail.escalation_run = null;
    expect(escalationState(detail, fixtures.paths, { canReadConfig: false })).toBeNull();
  });
});

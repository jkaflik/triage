import { describe, expect, it } from "vitest";
import { groupInfo, hasRecovered } from "./groups";
import type { Incident } from "./types";

const incident = (attributes: Record<string, string>, extra: Partial<Incident> = {}) =>
  ({ source_type: "alertmanager", activity_state: "Live", attributes, ...extra }) as Incident;

describe("alert groups", () => {
  it("reads membership and counts, and treats anything unreadable as no group", () => {
    expect(groupInfo(incident({}))).toEqual({ rootId: null, isSilent: false, total: 0, active: 0, outlivedCause: false });
    expect(groupInfo(incident({ "triage.group_id": "inc_1", "triage.group_silent": "1" }))).toMatchObject({ rootId: "inc_1", isSilent: true });
    expect(groupInfo(incident({ "triage.group_total": "38", "triage.group_active": "x" }))).toMatchObject({ total: 38, active: 0 });
    expect(groupInfo(incident({ "triage.group_active": "2", "triage.group_cleared_at": "1" })).outlivedCause).toBe(true);
  });

  it("stops paging after recovery only where a clear means the problem is over", () => {
    const quiet = { activity_state: "Quiet" as const };
    expect(hasRecovered(incident({}))).toBe(false);
    expect(hasRecovered(incident({}, quiet))).toBe(true);
    expect(hasRecovered(incident({ "triage.group_active": "1" }, quiet))).toBe(false);
    expect(hasRecovered(incident({}, { ...quiet, source_type: "frigate" }))).toBe(false);
  });
});

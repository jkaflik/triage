import { RadioIcon, SirenIcon, CircleDotIcon, BellOffIcon } from "lucide-react";
import { describe, expect, it } from "vitest";
import { groupTimelineEntries, type TimelineEntry } from "./timeline";

function entry(partial: Partial<TimelineEntry> & { id: string; at: number }): TimelineEntry {
  return {
    icon: RadioIcon,
    text: partial.id,
    ...partial,
  };
}

describe("groupTimelineEntries", () => {
  it("folds consecutive routine updates from the same source while preserving milestones", () => {
    const items: TimelineEntry[] = [
      entry({ id: "ev_1", at: 1000, icon: SirenIcon }),
      entry({ id: "ev_2", at: 2000, collapseKind: "updates", collapseActor: "source:frigate", camera: "cam_front" }),
      entry({ id: "ev_3", at: 3000, collapseKind: "updates", collapseActor: "source:frigate", camera: "cam_front" }),
      entry({ id: "ev_4", at: 4000, collapseKind: "updates", collapseActor: "source:frigate", camera: "cam_side" }),
      entry({ id: "ev_5", at: 5000, icon: CircleDotIcon, camera: "cam_front" }),
      entry({ id: "ev_6", at: 6000, collapseKind: "updates", collapseActor: "source:frigate", camera: "cam_side" }),
      entry({ id: "ev_7", at: 7000, icon: CircleDotIcon }),
    ];

    const oldest = groupTimelineEntries(items, "oldest");
    expect(oldest).toHaveLength(5);
    expect(oldest[0]).toMatchObject({ kind: "entry", entry: { id: "ev_1" } });
    expect(oldest[1]).toMatchObject({
      kind: "group",
      collapseKind: "updates",
      actor: "source:frigate",
      cameras: ["cam_front", "cam_side"],
      startAt: 2000,
      endAt: 4000,
      at: 2000,
    });
    if (oldest[1].kind === "group") {
      expect(oldest[1].items.map((i) => i.id)).toEqual(["ev_2", "ev_3", "ev_4"]);
    }
    // Single isolated update is NOT wrapped in a group
    expect(oldest[3]).toMatchObject({ kind: "entry", entry: { id: "ev_6" } });

    // Newest-first reverses both top-level nodes and inner group items
    const newest = groupTimelineEntries(items, "newest");
    expect(newest).toHaveLength(5);
    expect(newest[3]).toMatchObject({ kind: "group", at: 4000, startAt: 2000, endAt: 4000 });
    if (newest[3].kind === "group") {
      expect(newest[3].items.map((i) => i.id)).toEqual(["ev_4", "ev_3", "ev_2"]);
    }
  });

  it("folds repeated late suppressions separately from routine updates", () => {
    const items: TimelineEntry[] = [
      entry({ id: "ev_1", at: 1000, collapseKind: "updates", collapseActor: "source:frigate" }),
      entry({ id: "ev_2", at: 2000, collapseKind: "updates", collapseActor: "source:frigate" }),
      entry({ id: "ev_3", at: 3000, icon: BellOffIcon, collapseKind: "suppress_late", collapseActor: "source:frigate" }),
      entry({ id: "ev_4", at: 4000, icon: BellOffIcon, collapseKind: "suppress_late", collapseActor: "source:frigate" }),
    ];

    const grouped = groupTimelineEntries(items, "oldest");
    expect(grouped).toHaveLength(2);
    expect(grouped[0]).toMatchObject({ kind: "group", collapseKind: "updates" });
    expect(grouped[1]).toMatchObject({ kind: "group", collapseKind: "suppress_late" });
  });
});

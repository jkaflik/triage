import type { Incident } from "./types";

/**
 * The server keeps group state in reserved attributes. A silent alert has no paging of its own,
 * because the main incident of its group already covers it.
 */
export const GROUP_PREFIX = "triage.group_";

const read = (incident: Incident, key: string) => incident.attributes[GROUP_PREFIX + key] ?? "";
const count = (incident: Incident, key: string) => Number(read(incident, key)) || 0;

export interface IncidentGroupInfo {
  /** Main incident of the group this alert belongs to, or null. */
  rootId: string | null;
  isSilent: boolean;
  /** Silent alerts behind this incident: all of them, and those still firing. */
  total: number;
  active: number;
  /** The cause cleared, but alerts behind it still fire. */
  outlivedCause: boolean;
}

export function groupInfo(incident: Incident): IncidentGroupInfo {
  const active = count(incident, "active");
  return {
    rootId: read(incident, "id") || null,
    isSilent: read(incident, "silent") === "1",
    total: count(incident, "total"),
    active,
    outlivedCause: Boolean(read(incident, "cleared_at")) && active > 0,
  };
}

/** Same rule as the server: a cleared camera alert keeps paging, because only the person left the frame. */
export function hasRecovered(incident: Incident): boolean {
  const reportsRecovery = incident.source_type === "alertmanager" || incident.source_type === "clickhouse" || "monitor_id" in incident.attributes;
  return reportsRecovery && incident.activity_state === "Quiet" && groupInfo(incident).active === 0;
}

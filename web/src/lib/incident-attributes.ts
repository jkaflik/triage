import { GROUP_PREFIX } from "./groups";

/**
 * Prioritizes and partitions incident attributes so operators immediately see
 * what is affected (e.g. Kubernetes namespace/workload or camera/zone/label)
 * above the fold without scrolling through internal webhook metadata.
 */

const PRIORITY_KEYS = [
  "namespace",
  "daemonset",
  "deployment",
  "statefulset",
  "cronjob",
  "job_name",
  "pod",
  "container",
  "node",
  "cluster",
  "service",
  "job",
  "instance",
  "device",
  "mountpoint",
  "host",
  "cameras",
  "camera",
  "zones",
  "label",
  "sub_label",
  "score",
] as const;

const PRIORITY_RANK = new Map<string, number>(PRIORITY_KEYS.map((key, index) => [key, index]));

const TECHNICAL_KEYS = new Set<string>([
  "alertname",
  "severity",
  "fingerprint",
  "alertmanager_status",
  "alertmanager_starts_at",
  "receiver",
  "prometheus",
  "endpoint",
  "generator_url",
  "active_frigate_events",
  "active_frigate_camera_events",
  "frigate_event_id",
  "last_late_suppress",
  "seen_labels",
  "seen_sub_labels",
  "has_snapshot",
  "has_clip",
]);

const MAX_HIGHLIGHTS = 6;

export interface PartitionedAttributes {
  /** Compact high-signal attributes surfaced directly in the incident header. */
  highlights: [string, string][];
  /** Domain-relevant attributes shown first in the sidebar, ordered by priority then name. */
  primary: [string, string][];
  /** Internal / protocol-level metadata tucked behind a toggle when primary attributes exist. */
  technical: [string, string][];
}

function isUrlValue(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

function comparePrimaryKeys(a: string, b: string): number {
  const rankA = PRIORITY_RANK.get(a);
  const rankB = PRIORITY_RANK.get(b);
  if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
  if (rankA !== undefined) return -1;
  if (rankB !== undefined) return 1;
  return a.localeCompare(b);
}

export function partitionIncidentAttributes(attributes: Record<string, string>): PartitionedAttributes {
  const primary: [string, string][] = [];
  const technical: [string, string][] = [];

  for (const [key, rawValue] of Object.entries(attributes)) {
    const value = rawValue.trim();
    // Group state has its own place on the page.
    if (!value || key.startsWith(GROUP_PREFIX)) continue;
    if (TECHNICAL_KEYS.has(key)) {
      technical.push([key, rawValue]);
    } else {
      primary.push([key, rawValue]);
    }
  }

  primary.sort(([a], [b]) => comparePrimaryKeys(a, b));
  technical.sort(([a], [b]) => a.localeCompare(b));

  const hasCamerasList = Boolean(attributes.cameras?.trim());
  const highlights: [string, string][] = [];
  for (const [key, value] of primary) {
    if (highlights.length >= MAX_HIGHLIGHTS) break;
    if (isUrlValue(value)) continue;
    if (key === "camera" && hasCamerasList) continue;
    highlights.push([key, value]);
  }

  return { highlights, primary, technical };
}

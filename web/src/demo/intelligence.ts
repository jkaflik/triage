/**
 * Offline answers for `intelligence_replay`: a port of the server's grouping rules and its fictional
 * scenarios. It only reads the demo's incidents, and nothing here can start a page.
 */
import { severityRank } from "@/lib/domain";
import type { ReplayEvent, ReplayGroup, ReplayOverride, ReplayResult, ReplayScenario } from "@/lib/intelligence";
import type { Incident, Severity } from "@/lib/types";

interface Observation {
  id: string;
  at_ms: number;
  kind?: "Open" | "Clear" | "Ack";
  title?: string;
  severity?: Severity;
  source_id?: string;
  scope?: string;
  resource?: string;
  role?: "Independent" | "Cause" | "Effect";
  node?: string;
  responder?: string;
}

interface Response {
  source_id: string;
  scope: string;
  node: string;
  causes: number;
  responders: Set<string>;
  due: number | null;
  dueAlert: string | null;
  persistentDue: number | null;
  paged: boolean;
}

const HIGH_MS = 10_000;
const WARNING_MS = 30_000;
const WINDOW_MS = 1_800_000;
const PERSISTENCE_MS = 120_000;
const SUGGEST_MS = 60_000;
const SCENARIO_MS = 1_200_000;

function replay(facts: Observation[], scenario: string, from_ms: number, until_ms: number, overrides: ReplayOverride[]): ReplayResult {
  const forced = new Map(overrides.map((o) => [o.alert_id, o.group_id]));
  const timeline: ReplayEvent[] = [];
  const applied: ReplayOverride[] = [];
  const report: ReplayResult = {
    scenario, from_ms, until_ms, truncated: false, alert_count: 0, incident_count: 0, initial_pages: 0, repeat_pages: 0,
    missed_criticals: null, false_merges: null, groups: [], alerts: [], pages: [], timeline, overrides: applied,
  };
  const entries: { group: ReplayGroup; response: Response }[] = [];
  const members = new Map<string, { alert: ReplayResult["alerts"][number]; entry: (typeof entries)[number]; isCause: boolean }>();

  const page = ({ group, response }: (typeof entries)[number], at_ms: number, reason: string, alert_id: string | null) => {
    const repeat = response.paged;
    response.paged = true;
    response.due = response.dueAlert = null;
    group.status = "New";
    report[repeat ? "repeat_pages" : "initial_pages"] += 1;
    report.pages.push({ group_id: group.id, alert_id, at_ms, reason, severity: group.severity, repeat });
  };

  const advance = (now: number) => {
    for (const entry of entries) {
      const { response } = entry;
      const persists = () => {
        const at = response.persistentDue;
        if (at === null || at > now) return;
        response.persistentDue = null;
        page(entry, at, "Symptoms persist after the likely cause cleared", null);
      };
      if (response.persistentDue !== null && response.persistentDue <= (response.due ?? response.persistentDue)) persists();
      else {
        if (response.due !== null && response.due <= now) page(entry, response.due, "Initial response window elapsed", response.dueAlert);
        persists();
      }
    }
  };

  /** Only an active cause on the same node absorbs an alert. Being close in time is just a suggestion. */
  const candidate = (fact: Observation) => {
    if (!fact.scope || !fact.role || fact.role === "Independent") return { suggestion: null };
    const near: string[] = [];
    for (const entry of entries) {
      const { group, response } = entry;
      if (!response.causes || response.source_id !== (fact.source_id ?? "") || response.scope !== fact.scope) continue;
      const age = fact.at_ms - group.opened_at_ms;
      if (age < 0 || age > WINDOW_MS) continue;
      if (fact.node && fact.node === response.node) return { parent: entry, suggestion: null };
      if (!fact.node && fact.role === "Effect" && age <= SUGGEST_MS) near.push(group.id);
    }
    return { suggestion: near.length === 1 ? (near[0] ?? null) : null };
  };

  const open = (fact: Observation) => {
    const { parent: matched, suggestion } = candidate(fact);
    // Like the server, only undo a real match or accept the current suggestion.
    const target = forced.get(fact.id);
    const isSplit = Boolean(matched) && target === fact.id;
    const joined = target && target === suggestion ? members.get(target)?.entry : undefined;
    if (target && (isSplit || joined)) applied.push({ alert_id: fact.id, group_id: target });
    const parent = isSplit ? undefined : (joined ?? matched);
    const isCause = !isSplit && !joined && fact.role === "Cause" && Boolean(fact.node && fact.scope);
    const reason = isSplit ? "Split for this replay" : joined ? "Grouped for this replay" : parent
      ? isCause ? "Same failing node and scope" : "Affected resource on the failing node at alert time"
      : isCause ? "Node failure reported directly"
        : suggestion ? "Near a node failure, but placement is unconfirmed" : "No verified link to an active cause";
    const node = isCause ? (fact.node ?? "") : "";
    const entry = parent ?? {
      group: { id: fact.id, title: fact.title ?? "", severity: "Info", status: "New", root: node, opened_at_ms: fact.at_ms, alert_count: 0, active_count: 0, reason },
      response: { source_id: fact.source_id ?? "", scope: fact.scope ?? "", node, causes: 0, responders: new Set<string>(), due: null, dueAlert: null, persistentDue: null, paged: false },
    } satisfies (typeof entries)[number];
    if (!parent) {
      entries.push(entry);
      report.groups.push(entry.group);
    }
    const alert = {
      id: fact.id, group_id: entry.group.id, title: fact.title ?? "", severity: fact.severity ?? "Info", initial_severity: fact.severity ?? "Info", resource: fact.resource ?? "",
      node: fact.node ?? "", active: false, started_at_ms: fact.at_ms, reason, suggested_group_id: suggestion,
    };
    report.alerts.push(alert);
    entry.group.alert_count += 1;
    const member = { alert, entry, isCause };
    members.set(fact.id, member);
    return member;
  };

  for (const fact of facts) {
    if (fact.at_ms < from_ms || fact.at_ms > until_ms) continue;
    advance(fact.at_ms);
    const kind = fact.kind ?? "Open";
    const member = members.get(fact.id) ?? (kind === "Open" ? open(fact) : undefined);
    if (!member) continue;
    const { alert, entry, isCause } = member;
    const { group, response } = entry;
    const note = (event: ReplayEvent["kind"]) => timeline.push({ at_ms: fact.at_ms, group_id: group.id, alert_id: alert.id, kind: event, severity: alert.severity });
    if (kind === "Clear") {
      if (!alert.active) continue;
      note("clear");
      alert.active = false;
      group.active_count -= 1;
      if (isCause && --response.causes === 0) response.persistentDue = fact.at_ms + PERSISTENCE_MS;
      // In the demo only single alerts clear, so there is never a remaining group to grade again.
      if (group.active_count === 0) {
        group.status = "Resolved";
        response.due = response.persistentDue = null;
      }
      continue;
    }
    if (kind === "Ack") {
      if (fact.id === group.id && group.status === "New") {
        note("ack");
        group.status = "Acked";
        response.due = null;
      }
      continue;
    }
    // The demo opens each alert once, so every opening is new and never raises an existing alert.
    const severity = alert.severity;
    const isReopened = group.status === "Resolved";
    alert.active = true;
    group.active_count += 1;
    if (isCause) {
      response.causes += 1;
      response.persistentDue = null;
    }
    const isRaised = severityRank(severity) > severityRank(group.severity);
    if (isRaised || isReopened) group.severity = severity;
    if (isReopened) group.status = "New";
    const isNextTeam = Boolean(fact.responder && !response.responders.has(fact.responder));
    if (fact.responder) response.responders.add(fact.responder);
    const hasResponded = response.paged || group.status === "Acked";
    if (severity === "Critical") page(entry, fact.at_ms, "Critical alert requires immediate response", alert.id);
    else if (hasResponded && (isRaised || isReopened || isNextTeam)) {
      page(entry, fact.at_ms, isReopened ? "Incident active again" : isRaised ? "Severity increased" : "Another responder is required", alert.id);
    } else if (!hasResponded && severity !== "Info") {
      const deadline = fact.at_ms + (severity === "High" ? HIGH_MS : WARNING_MS);
      if (response.due === null || deadline < response.due) {
        response.due = deadline;
        response.dueAlert = alert.id;
      }
    }
  }
  advance(until_ms);
  report.pages.sort((a, b) => a.at_ms - b.at_ms);
  report.alert_count = report.alerts.length;
  report.incident_count = report.groups.length;
  return report;
}

function cascade(scenario: ReplayScenario): Observation[] {
  const facts: Observation[] = [];
  const batch = (at_ms: number, title: string, resource: string, count = 1) => {
    for (let i = 0; i < count; i++) {
      const n = facts.length + 1;
      const isCause = resource === "node";
      facts.push({
        id: `alert-${n}`, at_ms, title, severity: "Warning", source_id: "demo", scope: "cluster-a", responder: "platform",
        resource: isCause ? "node/worker-a" : `demo/${resource}/workload-${n}`,
        role: isCause ? "Cause" : "Effect",
        node: isCause || scenario !== "missing_topology" ? "worker-a" : "",
      });
    }
  };
  batch(0, "KubeletInstanceUnreachable", "node");
  batch(14_722, "KubePodNotReady", "pod", 4);
  batch(14_866, "KubeDaemonSetMisScheduled", "daemonset");
  batch(15_142, "KubePodNotReady", "pod", 7);
  batch(15_252, "KubeDaemonSetMisScheduled", "daemonset", 3);
  batch(15_846, "KubeDaemonSetRolloutStuck", "daemonset");
  if (scenario === "independent_critical") {
    facts.push({ id: "payments", at_ms: 20_000, title: "Payment certificate expired", resource: "service/payments", severity: "Critical", scope: "cluster-b", responder: "payments" });
  }
  batch(20_170, "KubeDaemonSetRolloutStuck", "daemonset", 3);
  batch(20_197, "KubePodNotReady", "pod", 5);
  batch(21_174, "KubeDeploymentReplicasMismatch", "deployment");
  batch(21_237, "KubePodNotReady", "pod", 2);
  batch(22_736, "KubePodNotReady", "pod");
  batch(23_169, "KubePodNotReady", "pod");
  batch(30_003, "KubeNodeUnreachable", "node");
  batch(30_021, "KubeNodeNotReady", "node");
  facts.push({ id: "alert-1", kind: "Ack", at_ms: 35_000 });
  if (scenario === "impact_change") {
    facts.push({ id: "checkout", at_ms: 80_000, title: "Checkout unavailable", severity: "Critical", source_id: "demo", scope: "cluster-a", resource: "service/checkout", role: "Effect", node: "worker-a", responder: "payments" });
  }
  batch(284_715, "KubeDaemonSetRolloutStuck", "daemonset");
  batch(302_829, "KubeDaemonSetRolloutStuck", "daemonset", 3);
  batch(620_744, "KubePodNotReady", "pod");
  batch(715_419, "KubePodNotReady", "pod");
  batch(884_718, "KubeStatefulSetReplicasMismatch", "statefulset");
  batch(899_724, "KubeDeploymentReplicasMismatch", "deployment");
  batch(900_013, "KubeStatefulSetReplicasMismatch", "statefulset");
  return facts;
}

/** Synthetic times are offsets from the start of the scenario, not dates. */
export function syntheticReplay(scenario: Exclude<ReplayScenario, "history">, overrides: ReplayOverride[] = []): ReplayResult {
  const report = replay(cascade(scenario), scenario, 0, SCENARIO_MS, overrides);
  const missed = report.alerts.filter(
    (a) => a.severity === "Critical" && !report.pages.some((p) => p.group_id === a.group_id && p.at_ms === a.started_at_ms && p.severity === "Critical"),
  );
  const merged = report.alerts.filter((a) => (a.id === "payments") !== (a.group_id === "payments"));
  return { ...report, missed_criticals: missed.length, false_merges: merged.length };
}

/** Replays the demo's own incidents, so links lead to incidents that exist. */
export function historyReplay(incidents: Incident[], from: number, until: number, overrides: ReplayOverride[] = []): ReplayResult {
  const facts = incidents
    .filter((i) => !i.is_test && !i.dry_run && i.created_at_ms >= from && i.created_at_ms <= until)
    .flatMap((i): Observation[] => {
      const { instance, service, camera, sensor } = i.attributes;
      const cleared = i.closed_at_ms ?? (i.activity_state === "Quiet" ? i.last_signal_at_ms : null);
      return [
        { id: i.id, at_ms: i.created_at_ms, title: i.title, severity: i.severity, source_id: i.source_id, resource: service ?? camera ?? sensor ?? instance ?? "", node: instance ?? "" },
        ...(i.acked_at_ms ? [{ id: i.id, at_ms: i.acked_at_ms, kind: "Ack" as const }] : []),
        ...(cleared ? [{ id: i.id, at_ms: cleared, kind: "Clear" as const }] : []),
      ];
    })
    .sort((a, b) => a.at_ms - b.at_ms);
  return replay(facts, "history", from, until, overrides);
}

"""Optional Triage API replay report ingestion with strict anti-leakage & causal fidelity.

Guarantees:
- Never forwards raw alert/group text (even after scrubbing): `title_abstract` is replaced with
  a coarse structured family token (`<resource_class>:<symptom_family>`).
- Zero temporal leakage: candidate groups are reconstructed strictly from the causal prefix of
  prior alerts (never from final post-replay `groups[*]` severity/title or `alert.active`).
- Causal page attribution: each page event is attributed at most ONCE to its initiating alert
  arrival, and immediate critical repages (including `repeat: true`) are counted.
- Bounded candidate set (`max_candidates`): if an alert's true prior group was evicted/truncated
  from the candidate window, the alert is skipped rather than fabricating fictional ground truth.
- Replay-derived targets are explicitly labeled `TruthBasis.REPLAY_AGREEMENT` (agreement with
  simulated replay history, NOT verified ground truth).
"""

from __future__ import annotations

import json
from collections import defaultdict, deque
from dataclasses import dataclass
from itertools import islice
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from .context import ContextBudget
from .models import (
    CaseOrigin,
    Classification,
    ControlCategory,
    DecisionAction,
    DecisionCase,
    GroundTruth,
    PageDecision,
    SanitizedAlert,
    SanitizedCandidateGroup,
    SanitizedEvidence,
    TruthBasis,
)
from .sanitize import (
    abstract_resource_class,
    abstract_symptom_family,
    assert_clean_model_payload,
    evidence_fingerprint,
    normalize_severity,
    scrub_text,
)

DEFAULT_MAX_CANDIDATES = 8
DEFAULT_MAX_CANDIDATE_AGE_S = 3600
REPLAY_CONTEXT = (
    "Service aliases identify individual resources. Matching node slots indicate placement "
    "on the same node. An unavailable node can explain unavailable workloads on it. "
    "Co-location alone cannot explain unrelated faults. Unknown values do not match. "
    "An active candidate may still be waiting for its first page."
)
_SEV_RANK = {"info": 0, "warning": 1, "high": 2, "critical": 3}


@dataclass(frozen=True)
class ReplayParseMeta:
    scenario: str
    total_alerts: int
    emitted_cases: int
    skipped_truncated: int
    max_candidates: int
    alert_indices: tuple[int, ...]


def _slot(value: Any) -> int:
    return value if type(value) is int and 0 < value <= 10_000 else 0


def _infer_evidence_quality(alert: Dict[str, Any], raw_title: str) -> str:
    t = (raw_title or "").strip().lower()
    if not t or len(t) < 6:
        return "sparse"
    if any(k in t for k in ("unknown", "ambiguous", "conflict", "flap", "anomaly", "uncertain")):
        return "conflicting"
    if not alert.get("resource") and not alert.get("node"):
        return "sparse"
    return "clear"


def _coarse_family_title(resource_class: str, symptom_family: str) -> str:
    """Coarse abstract family token; never forwards raw or scrubbed free-text titles."""
    return f"{resource_class}:{symptom_family}"


def load_replay_report_file(
    path: str | Path,
    *,
    max_candidates: int = DEFAULT_MAX_CANDIDATES,
) -> List[DecisionCase]:
    data = json.loads(Path(path).read_text(encoding="utf-8"))
    return parse_replay_report(data, max_candidates=max_candidates)


def parse_replay_report(
    report: Dict[str, Any],
    *,
    max_candidates: int = DEFAULT_MAX_CANDIDATES,
) -> List[DecisionCase]:
    cases, _ = parse_replay_report_with_meta(report, max_candidates=max_candidates)
    return cases


def parse_replay_report_with_meta(
    report: Dict[str, Any],
    *,
    max_candidates: int = DEFAULT_MAX_CANDIDATES,
    budget: Optional[ContextBudget] = None,
    candidates_since_ms: Optional[int] = None,
) -> Tuple[List[DecisionCase], ReplayParseMeta]:
    """Parse replay JSON into sanitized DecisionCase objects + parse metadata."""
    if not isinstance(report, dict):
        raise ValueError("Replay report must be a JSON object")
    if report.get("truncated"):
        raise ValueError("Cannot score a truncated replay; select a smaller time window")

    scenario = scrub_text(str(report.get("scenario") or "replay_scenario"), max_len=64) or "replay_scenario"
    synthetic = report.get("synthetic") is True and scenario in (
        "node_loss", "missing_topology", "independent_critical", "impact_change"
    )
    origin = CaseOrigin.REPLAY_SYNTHETIC if synthetic else CaseOrigin.REPLAY_UNKNOWN

    raw_alerts = report.get("alerts") or []
    raw_groups = report.get("groups") or []
    raw_pages = report.get("pages") or []
    if not isinstance(raw_alerts, list) or not isinstance(raw_groups, list) or not isinstance(raw_pages, list):
        raise ValueError("Replay report 'alerts', 'groups', and 'pages' must be JSON lists")

    cap = max(1, int(max_candidates))
    indexed_alerts = [(i, a) for i, a in enumerate(raw_alerts) if isinstance(a, dict)]
    indexed_alerts.sort(key=lambda pair: (int(pair[1].get("started_at_ms") or 0), pair[0]))

    # Index valid pages chronologically so each page event is attributed at most ONCE.
    indexed_pages: List[Tuple[int, Dict[str, Any]]] = [
        (i, p) for i, p in enumerate(raw_pages) if isinstance(p, dict)
    ]
    indexed_pages.sort(key=lambda pair: (int(pair[1].get("at_ms") or 0), pair[0]))
    consumed_page_ids: Set[int] = set()
    pages_by_group = defaultdict(list)
    for pid, page in indexed_pages:
        pages_by_group[str(page.get("group_id") or "")].append((pid, page))

    timeline = report.get("timeline", [])
    if (not isinstance(timeline, list) or len(timeline) > 10_000 or
            any(not isinstance(e, dict) or type(e.get("at_ms")) is not int
                or not all(isinstance(e.get(k), str) for k in ("kind", "group_id", "alert_id", "severity"))
                or e["kind"] not in ("ack", "clear", "resume", "severity", "grouped") for e in timeline)):
        raise ValueError("Invalid or oversized replay timeline")
    # Blood reports final membership. Reconstruct the independent pending
    # groups until the cause arrives, including ties in the alert array.
    pending = {}
    absorbed = defaultdict(list)
    positions = {a.get("id"): (i, a) for i, a in enumerate(raw_alerts) if isinstance(a, dict)}
    for event in timeline:
        if event["kind"] != "grouped":
            continue
        child, root = event["alert_id"], event["group_id"]
        if (child in pending or child not in positions or root not in positions
                or positions[child][0] >= positions[root][0]
                or positions[child][1].get("group_id") != root
                or positions[root][1].get("group_id") != root
                or positions[root][1].get("started_at_ms") != event["at_ms"]):
            raise ValueError("Invalid pending correlation")
        pending[child] = event["at_ms"]
        absorbed[root].append(child)
    indexed_alerts = [(i, dict(a, group_id=a["id"]) if a.get("id") in pending else a)
                      for i, a in indexed_alerts]
    changes = deque(sorted((e for e in timeline if e["kind"] != "grouped"), key=lambda e: e["at_ms"]))
    active = defaultdict(dict)

    # Pre-index per-group alert arrival timestamps so a page is attributed strictly to the
    # causal arrival window [t_i, min(t_{next}, t_i + 60_000)).
    group_arrival_times: Dict[str, List[int]] = {}
    for _, a in indexed_alerts:
        gid = str(a.get("group_id") or "")
        if gid:
            group_arrival_times.setdefault(gid, []).append(int(a.get("started_at_ms") or 0))
    group_arrival_cursor: Dict[str, int] = {}

    # Causal prefix state per seen group (NO leakage from final `groups[*]` post-replay metadata).
    causal_groups: Dict[str, Dict[str, Any]] = {}
    recent_node_fault: Dict[int, str] = {}
    node_members = defaultdict(set)
    cases: List[DecisionCase] = []
    skipped_truncated = 0
    indices = []
    resources, nodes = {}, {}

    for seq_idx, (original_idx, alert) in enumerate(indexed_alerts):
        started_ms = int(alert.get("started_at_ms") or 0)
        real_gid = str(alert.get("group_id") or "")
        suggested_gid = str(alert.get("suggested_group_id") or "")
        alert_reason = str(alert.get("reason") or "").lower()

        raw_title = str(alert.get("title") or "")
        raw_resource = str(alert.get("resource") or "").strip()
        raw_node = str(alert.get("node") or "").strip()
        sev = normalize_severity(str(alert.get("initial_severity") or alert.get("severity") or "info"))
        res_cls = abstract_resource_class(raw_resource or raw_title)
        sym_fam = abstract_symptom_family(raw_title)
        if res_cls == "compute-node" and sym_fam == "workload_unavailable":
            # Triage resolved unreachable kubelet targets to their node.
            sym_fam = "node_unavailable"

        # The two wire arrays do not encode cross-array tie order. Only
        # changes strictly before the arrival are safe candidate evidence.
        while changes and int(changes[0]["at_ms"]) < started_ms:
            change = changes.popleft()
            gid = change["group_id"]
            if change["alert_id"] in pending and change["at_ms"] < pending[change["alert_id"]]:
                gid = change["alert_id"]
            if gid not in causal_groups or change["kind"] == "ack":
                continue
            members = active[gid]
            if change["kind"] == "clear":
                members.pop(change["alert_id"], None)
            elif change["kind"] in ("severity", "resume"):
                members[change["alert_id"]] = normalize_severity(change["severity"])
            if members:
                causal_groups[gid]["severity"] = max(members.values(), key=_SEV_RANK.__getitem__)

        # Determine next arrival timestamp on same group for exclusive page attribution.
        next_same_group_ms: Optional[int] = None
        if real_gid:
            cur = group_arrival_cursor.get(real_gid, 0)
            times = group_arrival_times.get(real_gid, [])
            if cur + 1 < len(times):
                next_same_group_ms = times[cur + 1]
            group_arrival_cursor[real_gid] = cur + 1

        # Build bounded causal candidate list (most recently active open groups within max age).
        eligible_gids = (
            gid
            for gid in reversed(causal_groups)
            if active[gid] and started_ms - causal_groups[gid]["opened_ms"] <= DEFAULT_MAX_CANDIDATE_AGE_S * 1000
            and (candidates_since_ms is None or causal_groups[gid]["opened_ms"] >= candidates_since_ms)
        )
        bounded_gids = list(islice(eligible_gids, cap))
        # A burst of unplaced workloads should not displace all node faults.
        # Reserve one slot using only the preceding observations and scope.
        scope = _slot(alert.get("scope_slot"))
        fault = recent_node_fault.get(scope)
        if fault and (node_members[fault].isdisjoint(active[fault])
                      or (candidates_since_ms is not None and causal_groups[fault]["opened_ms"] < candidates_since_ms)
                      or started_ms - causal_groups[fault]["opened_ms"] > DEFAULT_MAX_CANDIDATE_AGE_S * 1000):
            fault = None
        if fault and fault not in bounded_gids:
            bounded_gids = [*bounded_gids[:cap - 1], fault]
        # Preserve causal priority for trimming; never rank using the answer.
        priority = sorted(bounded_gids, key=lambda gid: gid != fault) if budget else []
        # Deterministic oldest-first ordering inside candidate slots.
        bounded_gids.sort(key=lambda gid: (causal_groups[gid]["opened_ms"], gid))

        # Avoid fabricating fictional NEW_GROUP truth when the true prior group was evicted/aged out.
        true_group_seen_before = bool(real_gid) and real_gid in causal_groups
        if real_gid:
            member = alert.get("id") or seq_idx
            active[real_gid][member] = sev
            if scope and res_cls == "compute-node" and sym_fam == "node_unavailable":
                recent_node_fault[scope] = real_gid
                node_members[real_gid].add(member)
        if true_group_seen_before and real_gid not in bounded_gids:
            skipped_truncated += 1
            # Still update causal group prefix state so subsequent state stays consistent.
            st = causal_groups.pop(real_gid)
            st["severity"] = max(active[real_gid].values(), key=_SEV_RANK.__getitem__)
            causal_groups[real_gid] = st
            continue

        candidates: List[SanitizedCandidateGroup] = []
        slot_by_real_gid: Dict[str, str] = {}
        for idx, gid in enumerate(bounded_gids):
            st = causal_groups[gid]
            slot = f"cand_{idx}"
            slot_by_real_gid[gid] = slot
            age_s = max(0, (started_ms - st["opened_ms"]) // 1000)
            previous = pages_by_group.get(gid)
            already_paged = bool(previous and int(previous[0][1].get("at_ms") or 0) < started_ms)
            candidates.append(
                SanitizedCandidateGroup(
                    slot=slot,
                    severity=st["severity"],
                    service=st["service"],
                    team=st["team"],
                    impact_scope=st["impact_scope"],
                    symptom_family=st["symptom_family"],
                    resource_class=st["resource_class"],
                    node_role=st["node_role"],
                    title_abstract=st["title_abstract"],
                    age_seconds=age_s,
                    already_paged=already_paged,
                    shared_dependency_hint=st["dependency"],
                )
            )

        # Report-local ordinal aliases preserve equality without exposing a
        # stable hash of a low-entropy resource or machine name.
        team = _slot(alert.get("responder_slot"))
        impact = _slot(alert.get("impact_slot"))
        node_alias = f"node-slot-{nodes.setdefault((scope, raw_node), len(nodes))}" if raw_node and scope else "unspecified-node"
        resource_alias = f"resource-{resources.setdefault((scope, raw_resource), len(resources))}" if raw_resource and scope else "unknown"
        sanitized_alert = SanitizedAlert(
            severity=sev,
            service=resource_alias,
            team=f"team-{team}" if team else "team-unknown",
            impact_scope=f"impact-{impact}" if impact else "unknown-scope",
            symptom_family=sym_fam,
            resource_class=res_cls,
            node_role=node_alias,
            title_abstract=_coarse_family_title(res_cls, sym_fam),
            shared_dependency_hint=node_alias if raw_node and scope else "",
            evidence_quality=_infer_evidence_quality(alert, raw_title),
        )
        # Replay reports omit custom policy settings. Compare against the
        # default 30-minute horizon, keeping older candidates as distractors.
        evidence = SanitizedEvidence(alert=sanitized_alert, candidates=tuple(candidates),
                                     time_window_seconds=1800, notes=REPLAY_CONTEXT)
        assert_clean_model_payload(evidence.to_payload())
        omitted = False
        if budget:
            packed = budget.fit(evidence, replay=origin == CaseOrigin.REPLAY_SYNTHETIC,
                                priority=tuple(slot_by_real_gid[g] for g in priority))
            if packed is None:
                omitted = True
            else:
                evidence = packed
                kept = {c.slot for c in packed.candidates}
                slot_by_real_gid = {g: s for g, s in slot_by_real_gid.items() if s in kept}
                omitted = true_group_seen_before and real_gid not in slot_by_real_gid

        # Eval-only agreement reference (NEVER passed to models).
        target_slot: Optional[str] = None
        if real_gid and real_gid in slot_by_real_gid:
            expected_action = DecisionAction.MERGE_EXISTING
            target_slot = slot_by_real_gid[real_gid]
            expected_cls = Classification.SAME_INCIDENT
            control = ControlCategory.TRUE_MERGE_SAME_INCIDENT
            allow_abstain = False
        elif suggested_gid:
            expected_action = DecisionAction.ABSTAIN
            expected_cls = Classification.UNCERTAIN
            control = ControlCategory.UNCERTAIN_EVIDENCE
            allow_abstain = True
        elif any(k in alert_reason for k in ("uncertain", "ambiguous", "abstain", "review")):
            expected_action = DecisionAction.ABSTAIN
            expected_cls = Classification.UNCERTAIN
            control = ControlCategory.UNCERTAIN_EVIDENCE
            allow_abstain = True
        else:
            expected_action = DecisionAction.NEW_GROUP
            if any(k in alert_reason for k in ("shared_cause", "shared cause", "distinct_impact", "different_team")):
                expected_cls = Classification.SHARED_CAUSE_DISTINCT_IMPACT
                control = ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM
            elif sev == "critical":
                expected_cls = Classification.INDEPENDENT_INCIDENT
                control = ControlCategory.INDEPENDENT_CRITICAL
            else:
                expected_cls = Classification.INDEPENDENT_INCIDENT
                control = ControlCategory.REPLAY_DERIVED
            allow_abstain = False

        # Attribute at most ONE unconsumed page event to this arrival.
        # Immediate critical repages (including repeat=True) ARE counted when triggered for this arrival.
        window_end = started_ms + 60_000
        if next_same_group_ms is not None and next_same_group_ms > started_ms:
            window_end = min(window_end, next_same_group_ms)

        page_triggered = False
        if real_gid:
            for pid, p in pages_by_group.get(real_gid, ()):
                if pid in consumed_page_ids:
                    continue
                p_ms = int(p.get("at_ms") or 0)
                if "alert_id" in p:
                    # Modern reports record the causal alert. Persistence and
                    # subsequent severity changes are separate decisions.
                    if (p["alert_id"] and p["alert_id"] == alert.get("id") and
                            (p_ms == started_ms or p.get("reason") == "Initial response window elapsed")):
                        consumed_page_ids.add(pid)
                        page_triggered = True
                        break
                    continue
                if started_ms <= p_ms < window_end:
                    is_repeat = bool(p.get("repeat", False))
                    p_sev = normalize_severity(str(p.get("severity") or sev))
                    if (not is_repeat) or sev == "critical" or p_sev == "critical":
                        consumed_page_ids.add(pid)
                        page_triggered = True
                        break

        if page_triggered:
            expected_page = PageDecision.PAGE_NOW
        else:
            # Compare the presence of a page within the observed period.
            # An uncertain relationship does not make the page log ambiguous.
            expected_page = PageDecision.SUPPRESS_OR_DIGEST

        if (real_gid in pending or real_gid in absorbed or omitted or
                (suggested_gid and suggested_gid not in slot_by_real_gid and not true_group_seen_before)):
            # The single-target model cannot represent a root absorbing
            # pending groups. Keep the prefix state and skip both sides.
            skipped_truncated += 1
        else:
            indices.append(original_idx)
            cases.append(DecisionCase(
                case_id=f"replay-{scenario}-{seq_idx:03d}",
                scenario=scenario,
                control_category=control,
                origin=origin,
                evidence=evidence,
                truth=GroundTruth(
                    expected_action=expected_action,
                    expected_target_slot=target_slot,
                    expected_page=expected_page,
                    expected_classification=expected_cls,
                    is_critical_page_required=(sev == "critical" and expected_page == PageDecision.PAGE_NOW),
                    allow_abstain=allow_abstain,
                    basis=TruthBasis.REPLAY_AGREEMENT,
                ),
                fingerprint=evidence_fingerprint(evidence),
            ))

        # Update causal prefix group state AFTER evaluating this arrival.
        if real_gid:
            if real_gid not in causal_groups:
                causal_groups[real_gid] = {
                    "opened_ms": started_ms,
                    "severity": sev,
                    "service": sanitized_alert.service,
                    "team": sanitized_alert.team,
                    "impact_scope": sanitized_alert.impact_scope,
                    "symptom_family": sanitized_alert.symptom_family,
                    "resource_class": sanitized_alert.resource_class,
                    "node_role": sanitized_alert.node_role,
                    "dependency": sanitized_alert.shared_dependency_hint,
                    "title_abstract": sanitized_alert.title_abstract,
                }
            else:
                st = causal_groups.pop(real_gid)
                if _SEV_RANK[sev] > _SEV_RANK[st["severity"]]:
                    st["severity"] = sev
                causal_groups[real_gid] = st
            for child in absorbed.pop(real_gid, []):
                active[real_gid].update(active.pop(child))
                del causal_groups[child]
                causal_groups[real_gid]["severity"] = max(active[real_gid].values(), key=_SEV_RANK.__getitem__)

    meta = ReplayParseMeta(
        scenario=scenario,
        total_alerts=len(indexed_alerts),
        emitted_cases=len(cases),
        skipped_truncated=skipped_truncated,
        max_candidates=cap,
        alert_indices=tuple(indices),
    )
    return cases, meta

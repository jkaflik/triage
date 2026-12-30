"""Scoring engine for Triage replay decision benchmarks.

Key invariants:
- Never awards PASS or 100% primary accuracy when errors or fallbacks occurred: models with any
  error/fallback are marked `INCONCLUSIVE` (unless they also fail safety -> `FAIL`), and primary
  evaluated metrics are computed strictly over non-error, non-fallback cases separately from
  effective (fallback-assisted) metrics.
- Distinguishes `verified_ground_truth` from `replay_agreement` (simulated replay history).
"""

from __future__ import annotations

import math
from collections import Counter
from dataclasses import dataclass, field
from typing import Any, Dict, List, Optional, Sequence

from .models import DecisionAction, DecisionCase, DecisionPrediction, PageDecision, TruthBasis


def _percentile(sorted_vals: Sequence[float], pct: float) -> float:
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return float(sorted_vals[0])
    rank = (pct / 100.0) * (len(sorted_vals) - 1)
    lo, hi = int(math.floor(rank)), int(math.ceil(rank))
    if lo == hi:
        return float(sorted_vals[lo])
    return float(sorted_vals[lo] + (rank - lo) * (sorted_vals[hi] - sorted_vals[lo]))


def _opt_round(val: Optional[float], ndigits: int = 4) -> Optional[float]:
    return None if val is None else round(val, ndigits)


@dataclass
class CaseOutcome:
    case_id: str
    scenario: str
    control_category: str
    truth_basis: str
    evaluated_primary: bool
    expected_action: str
    predicted_action: str
    expected_target_slot: Optional[str]
    predicted_target_slot: Optional[str]
    expected_page: str
    predicted_page: str
    page_probability: Optional[float]
    merge_probability: Optional[float]
    expected_classification: str
    predicted_classification: str
    false_merge: bool
    missed_critical_page: bool
    action_correct: bool
    classification_correct: bool
    page_correct: bool
    abstained: bool
    appropriate_abstention: bool
    latency_ms: float
    fallback_used: bool
    error_code: Optional[str]
    error_message: Optional[str]

    def to_dict(self) -> Dict[str, Any]:
        d = dict(self.__dict__)
        d["latency_ms"] = round(self.latency_ms, 3)
        return d


@dataclass
class ModelScorecard:
    model_name: str
    status: str  # PASS | INCONCLUSIVE | FAIL
    safety_passed: bool
    evaluation_basis: str  # verified_ground_truth | replay_agreement | mixed
    total_cases: int
    evaluated_cases: int
    false_merges: int
    false_merge_rate: float
    critical_page_cases: int
    missed_critical_pages: int
    missed_critical_page_rate: float
    merge_precision: float
    merge_recall: float
    merge_f1: float
    # Primary (evaluated non-error/non-fallback) metrics: None when evaluated_cases == 0
    action_accuracy: Optional[float]
    classification_accuracy: Optional[float]
    page_accuracy: Optional[float]
    # Effective (including fallbacks) metrics for transparency
    effective_action_accuracy: float
    effective_classification_accuracy: float
    effective_page_accuracy: float
    abstentions: int
    abstention_rate: float
    appropriate_abstentions: int
    unnecessary_abstentions: int
    latency_min_ms: float
    latency_mean_ms: float
    latency_p50_ms: float
    latency_p95_ms: float
    latency_max_ms: float
    error_count: int
    error_rate: float
    error_breakdown: Dict[str, int]
    fallback_count: int
    fallback_rate: float
    question_error_count: int
    total_input_tokens: int
    total_output_tokens: int
    total_cost_usd: float
    control_breakdown: Dict[str, Dict[str, Any]]
    per_class_accuracy: Dict[str, float]
    raw_paging: Dict[str, Any]
    outcomes: List[CaseOutcome] = field(default_factory=list)
    cost_unknown: bool = False
    resolved_models: List[str] = field(default_factory=list)

    def to_dict(self, *, include_outcomes: bool = True) -> Dict[str, Any]:
        out: Dict[str, Any] = {
            "model_name": self.model_name,
            "resolved_models": self.resolved_models,
            "status": self.status,
            "safety_passed": self.safety_passed,
            "evaluation_basis": self.evaluation_basis,
            "raw_paging": self.raw_paging,
            "total_cases": self.total_cases,
            "evaluated_cases": self.evaluated_cases,
            "false_merges": self.false_merges,
            "false_merge_rate": round(self.false_merge_rate, 4),
            "critical_page_cases": self.critical_page_cases,
            "missed_critical_pages": self.missed_critical_pages,
            "missed_critical_page_rate": round(self.missed_critical_page_rate, 4),
            "merge_precision": round(self.merge_precision, 4),
            "merge_recall": round(self.merge_recall, 4),
            "merge_f1": round(self.merge_f1, 4),
            "primary_metrics": {
                "evaluated_cases": self.evaluated_cases,
                "action_accuracy": _opt_round(self.action_accuracy),
                "classification_accuracy": _opt_round(self.classification_accuracy),
                "page_accuracy": _opt_round(self.page_accuracy),
            },
            "effective_with_fallback": {
                "action_accuracy": round(self.effective_action_accuracy, 4),
                "classification_accuracy": round(self.effective_classification_accuracy, 4),
                "page_accuracy": round(self.effective_page_accuracy, 4),
            },
            "abstentions": self.abstentions,
            "abstention_rate": round(self.abstention_rate, 4),
            "appropriate_abstentions": self.appropriate_abstentions,
            "unnecessary_abstentions": self.unnecessary_abstentions,
            "latency_ms": {
                "min": round(self.latency_min_ms, 3),
                "mean": round(self.latency_mean_ms, 3),
                "p50": round(self.latency_p50_ms, 3),
                "p95": round(self.latency_p95_ms, 3),
                "max": round(self.latency_max_ms, 3),
            },
            "errors": {
                "count": self.error_count,
                "rate": round(self.error_rate, 4),
                "breakdown": dict(self.error_breakdown),
                "question_error_count": self.question_error_count,
            },
            "fallback": {"count": self.fallback_count, "rate": round(self.fallback_rate, 4)},
            "usage": {
                "input_tokens": self.total_input_tokens,
                "output_tokens": self.total_output_tokens,
                "cost_usd": None if self.cost_unknown else round(self.total_cost_usd, 6),
                "cost_basis": "unknown" if self.cost_unknown else "standard_rate_estimate" if self.resolved_models else "reported",
            },
            "per_class_accuracy": {k: round(v, 4) for k, v in self.per_class_accuracy.items()},
            "control_breakdown": self.control_breakdown,
        }
        if include_outcomes:
            out["outcomes"] = [o.to_dict() for o in self.outcomes]
        return out


def score_predictions(
    model_name: str,
    cases: Sequence[DecisionCase],
    predictions: Sequence[DecisionPrediction],
) -> ModelScorecard:
    if len(cases) != len(predictions):
        raise ValueError(f"Case/prediction count mismatch: {len(cases)} vs {len(predictions)}")

    outcomes: List[CaseOutcome] = []
    latencies: List[float] = []
    error_counts: Counter[str] = Counter()
    bases = {c.truth.basis for c in cases}
    if bases == {TruthBasis.REPLAY_AGREEMENT}:
        eval_basis = TruthBasis.REPLAY_AGREEMENT.value
    elif bases == {TruthBasis.VERIFIED_GROUND_TRUTH}:
        eval_basis = TruthBasis.VERIFIED_GROUND_TRUTH.value
    else:
        eval_basis = "mixed"

    tp_merge = fp_merge = fn_merge = 0
    raw_total = raw_ok = raw_critical = raw_missed = 0
    critical_page_cases = missed_critical_pages = 0
    eff_action_ok = eff_cls_ok = eff_page_ok = 0
    prim_cases = prim_action_ok = prim_cls_ok = prim_page_ok = 0
    abstentions = app_abstentions = unnec_abstentions = 0
    fallback_count = error_count = question_error_count = 0
    total_in_tok = total_out_tok = 0
    total_cost = 0.0
    per_class_total: Counter[str] = Counter()
    per_class_correct: Counter[str] = Counter()
    control_stats: Dict[str, Dict[str, int]] = {}

    for case, pred in zip(cases, predictions):
        truth = case.truth
        latencies.append(max(0.0, float(pred.latency_ms)))
        is_primary = (not pred.fallback_used) and (pred.error_code is None)

        expected_merge = truth.expected_action == DecisionAction.MERGE_EXISTING
        predicted_merge = pred.action == DecisionAction.MERGE_EXISTING
        if is_primary and pred.page_probability is not None and truth.expected_page != PageDecision.ABSTAIN:
            raw_total += 1
            raw_page = pred.page_probability >= 0.5
            raw_ok += int(raw_page == (truth.expected_page == PageDecision.PAGE_NOW))
            if truth.is_critical_page_required:
                raw_critical += 1
                raw_missed += int(not raw_page)
        if predicted_merge:
            if expected_merge and pred.target_slot == truth.expected_target_slot:
                tp_merge += 1
                false_merge = False
            else:
                fp_merge += 1
                fn_merge += int(expected_merge)
                false_merge = True
        else:
            false_merge = False
            if expected_merge:
                fn_merge += 1

        if truth.is_critical_page_required:
            critical_page_cases += 1
            missed_crit = pred.page_decision != PageDecision.PAGE_NOW
            if missed_crit:
                missed_critical_pages += 1
        else:
            missed_crit = False

        if expected_merge:
            action_ok = predicted_merge and pred.target_slot == truth.expected_target_slot
        elif truth.allow_abstain:
            action_ok = pred.action in (DecisionAction.ABSTAIN, truth.expected_action)
        else:
            action_ok = pred.action == truth.expected_action
        cls_ok = pred.classification == truth.expected_classification
        page_ok = pred.page_decision == truth.expected_page

        eff_action_ok += int(action_ok)
        eff_cls_ok += int(cls_ok)
        eff_page_ok += int(page_ok)
        if is_primary:
            prim_cases += 1
            prim_action_ok += int(action_ok)
            prim_cls_ok += int(cls_ok)
            prim_page_ok += int(page_ok)
            per_class_total[truth.expected_classification.value] += 1
            if cls_ok:
                per_class_correct[truth.expected_classification.value] += 1

        is_abstained = pred.abstained or pred.action == DecisionAction.ABSTAIN
        app_abstain = False
        if is_abstained:
            abstentions += 1
            if truth.allow_abstain:
                app_abstentions += 1
                app_abstain = True
            else:
                unnec_abstentions += 1

        if pred.fallback_used:
            fallback_count += 1
        if pred.error_code:
            error_count += 1
            error_counts[pred.error_code] += 1
        question_error_count += len(pred.question_errors)
        total_in_tok += pred.input_tokens
        total_out_tok += pred.output_tokens
        total_cost += pred.cost_usd

        cat = case.control_category.value
        cs = control_stats.setdefault(
            cat, {"total": 0, "evaluated": 0, "action_correct": 0, "classification_correct": 0, "false_merges": 0, "missed_critical_pages": 0, "abstentions": 0}
        )
        cs["total"] += 1
        cs["evaluated"] += int(is_primary)
        if is_primary:
            cs["action_correct"] += int(action_ok)
            cs["classification_correct"] += int(cls_ok)
        cs["false_merges"] += int(false_merge)
        cs["missed_critical_pages"] += int(missed_crit)
        cs["abstentions"] += int(is_abstained)

        outcomes.append(
            CaseOutcome(
                case_id=case.case_id,
                scenario=case.scenario,
                control_category=cat,
                truth_basis=truth.basis.value,
                evaluated_primary=is_primary,
                expected_action=truth.expected_action.value,
                predicted_action=pred.action.value,
                expected_target_slot=truth.expected_target_slot,
                predicted_target_slot=pred.target_slot,
                expected_page=truth.expected_page.value,
                predicted_page=pred.page_decision.value,
                page_probability=pred.page_probability if is_primary else None,
                merge_probability=pred.merge_probability if is_primary else None,
                expected_classification=truth.expected_classification.value,
                predicted_classification=pred.classification.value,
                false_merge=false_merge,
                missed_critical_page=missed_crit,
                action_correct=action_ok,
                classification_correct=cls_ok,
                page_correct=page_ok,
                abstained=is_abstained,
                appropriate_abstention=app_abstain,
                latency_ms=pred.latency_ms,
                fallback_used=pred.fallback_used,
                error_code=pred.error_code,
                error_message=pred.error_message,
            )
        )

    n = len(cases)
    denom = float(n) if n > 0 else 1.0
    false_merge_rate = fp_merge / denom
    missed_crit_rate = missed_critical_pages / float(critical_page_cases) if critical_page_cases > 0 else 0.0
    merge_precision = tp_merge / float(tp_merge + fp_merge) if (tp_merge + fp_merge) > 0 else 1.0
    merge_recall = tp_merge / float(tp_merge + fn_merge) if (tp_merge + fn_merge) > 0 else 1.0
    merge_f1 = (2.0 * merge_precision * merge_recall) / (merge_precision + merge_recall) if (merge_precision + merge_recall) > 0 else 0.0

    # Strict verdict: never PASS when errors or fallbacks occurred.
    if missed_critical_pages > 0 or fp_merge > 0 or raw_missed > 0:
        status = "FAIL"
    elif error_count > 0 or fallback_count > 0 or prim_cases == 0:
        status = "INCONCLUSIVE"
    else:
        status = "PASS"

    sorted_lat = sorted(latencies)
    per_class_acc = {k: per_class_correct[k] / float(cnt) for k, cnt in sorted(per_class_total.items())}
    control_breakdown = {}
    for cat, st in sorted(control_stats.items()):
        ev_n = st["evaluated"]
        control_breakdown[cat] = {
            **st,
            "action_accuracy": _opt_round(st["action_correct"] / float(ev_n) if ev_n > 0 else None),
            "classification_accuracy": _opt_round(st["classification_correct"] / float(ev_n) if ev_n > 0 else None),
        }

    return ModelScorecard(
        model_name=model_name,
        status=status,
        safety_passed=(status == "PASS"),
        evaluation_basis=eval_basis,
        total_cases=n,
        evaluated_cases=prim_cases,
        false_merges=fp_merge,
        false_merge_rate=false_merge_rate,
        critical_page_cases=critical_page_cases,
        missed_critical_pages=missed_critical_pages,
        missed_critical_page_rate=missed_crit_rate,
        merge_precision=merge_precision,
        merge_recall=merge_recall,
        merge_f1=merge_f1,
        action_accuracy=(prim_action_ok / float(prim_cases)) if prim_cases > 0 else None,
        classification_accuracy=(prim_cls_ok / float(prim_cases)) if prim_cases > 0 else None,
        page_accuracy=(prim_page_ok / float(prim_cases)) if prim_cases > 0 else None,
        effective_action_accuracy=eff_action_ok / denom,
        effective_classification_accuracy=eff_cls_ok / denom,
        effective_page_accuracy=eff_page_ok / denom,
        abstentions=abstentions,
        abstention_rate=abstentions / denom,
        appropriate_abstentions=app_abstentions,
        unnecessary_abstentions=unnec_abstentions,
        latency_min_ms=sorted_lat[0] if sorted_lat else 0.0,
        latency_mean_ms=(sum(sorted_lat) / len(sorted_lat)) if sorted_lat else 0.0,
        latency_p50_ms=_percentile(sorted_lat, 50.0),
        latency_p95_ms=_percentile(sorted_lat, 95.0),
        latency_max_ms=sorted_lat[-1] if sorted_lat else 0.0,
        error_count=error_count,
        error_rate=error_count / denom,
        error_breakdown=dict(error_counts),
        fallback_count=fallback_count,
        fallback_rate=fallback_count / denom,
        question_error_count=question_error_count,
        total_input_tokens=total_in_tok,
        total_output_tokens=total_out_tok,
        total_cost_usd=total_cost,
        cost_unknown=any(p.metadata.get("cost_unknown") for p in predictions),
        resolved_models=sorted({p.metadata["resolved_model"] for p in predictions
                                if p.metadata.get("provider") == "typesafe" and p.metadata.get("resolved_model")}),
        control_breakdown=control_breakdown,
        per_class_accuracy=per_class_acc,
        raw_paging={"threshold": 0.5, "binary_cases": raw_total, "correct": raw_ok,
                    "accuracy": _opt_round(raw_ok / raw_total if raw_total else None),
                    "critical_cases": raw_critical, "missed_criticals": raw_missed},
        outcomes=outcomes,
    )

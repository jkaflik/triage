"""Benchmark execution runner and human/JSON report formatters."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence

from .adapters import DecisionAdapter, StatisticalFeedbackBaselineAdapter
from .models import DecisionCase
from .sanitize import LeakageError, assert_clean_model_payload
from .scoring import ModelScorecard, score_predictions

REPLAY_NOTICE = (
    "All results, including safety checks, measure agreement with the simulator. "
    "They cannot establish real missed pages or false merges. Scheduled first pages count."
)


@dataclass
class BenchmarkReport:
    dataset_summary: Dict[str, Any]
    scorecards: List[ModelScorecard]

    def to_dict(self, *, include_outcomes: bool = True) -> Dict[str, Any]:
        return {
            "dataset": self.dataset_summary,
            "models": [sc.to_dict(include_outcomes=include_outcomes) for sc in self.scorecards],
        }


def run_benchmark(
    cases: Sequence[DecisionCase],
    adapters: Sequence[DecisionAdapter],
    *,
    skipped_arrivals: int = 0,
) -> BenchmarkReport:
    eval_cases = list(cases)
    if not eval_cases:
        raise ValueError("Benchmark requires at least one evaluation case")
    if len({c.truth.basis for c in eval_cases}) != 1:
        raise ValueError("Evaluate replay agreement separately from verified controls")

    eval_ids = {c.case_id for c in eval_cases}
    eval_fps = {c.fingerprint for c in eval_cases if c.fingerprint}
    for c in eval_cases:
        assert_clean_model_payload(c.evidence.to_payload())

    for adapter in adapters:
        if isinstance(adapter, StatisticalFeedbackBaselineAdapter):
            overlap_ids = set(adapter.train_case_ids) & eval_ids
            overlap_fps = set(adapter.train_fingerprints) & eval_fps
            if overlap_ids or overlap_fps:
                raise LeakageError(
                    f"Leakage detected for adapter '{adapter.name}': ids={sorted(overlap_ids)} fps={sorted(overlap_fps)}"
                )

    scorecards = [score_predictions(a.name, eval_cases, [a.decide(c) for c in eval_cases]) for a in adapters]
    if skipped_arrivals:
        # A critical arrival may be among cases missing a candidate.
        for card in scorecards:
            if card.status == "PASS":
                card.status = "INCONCLUSIVE"
                card.safety_passed = False

    control_counts: Dict[str, int] = {}
    origin_counts: Dict[str, int] = {}
    basis_counts: Dict[str, int] = {}
    for c in eval_cases:
        control_counts[c.control_category.value] = control_counts.get(c.control_category.value, 0) + 1
        origin_counts[c.origin.value] = origin_counts.get(c.origin.value, 0) + 1
        basis_counts[c.truth.basis.value] = basis_counts.get(c.truth.basis.value, 0) + 1

    return BenchmarkReport(
        dataset_summary={
            "total_eval_cases": len(eval_cases),
            "skipped_arrivals": skipped_arrivals,
            "control_counts": dict(sorted(control_counts.items())),
            "origin_counts": dict(sorted(origin_counts.items())),
            "truth_basis_counts": dict(sorted(basis_counts.items())),
        },
        scorecards=scorecards,
    )


def _fmt_pct(val: Optional[float]) -> str:
    return "N/A" if val is None else f"{val:.1%}"


def _replay_notice(ds: Dict[str, Any]) -> str:
    skipped = ds["skipped_arrivals"]
    reason = "missing candidates or context" if ds.get("context") else "missing candidates"
    return f"{REPLAY_NOTICE} Arrivals skipped for {reason}: {skipped}."


def _context_lines(report: BenchmarkReport) -> List[str]:
    ds = report.dataset_summary
    ctx = ds.get("context")
    if not ctx:
        return []
    return [
        f"Estimated input: peak {ctx['peak_estimated_tokens']}/{ctx['limit_tokens']} tokens per alert; "
        f"removed {ctx['candidates_removed']} candidates across {ctx['trimmed_alerts']} alerts. "
        f"Skipped {ds['skipped_arrivals']} comparisons ({ctx['too_large']} too large).",
        *(f"{sc.model_name}: {sc.total_input_tokens} reported input tokens."
          for sc in report.scorecards if sc.total_input_tokens),
    ]


def _raw_paging(sc: ModelScorecard) -> str:
    raw = sc.raw_paging
    return (f"{sc.model_name}: raw page probability ≥0.5, binary targets only: "
            f"{raw['correct']}/{raw['binary_cases']} correct; "
            f"{raw['missed_criticals']}/{raw['critical_cases']} criticals missed before policy.")


def _usage(sc: ModelScorecard) -> str:
    if sc.cost_unknown:
        return "Cost unavailable. A reported-spend limit cannot bound these charges."
    if sc.resolved_models:
        return f"{', '.join(sc.resolved_models)}: estimated cost ${sc.total_cost_usd:.6f} at the standard rate."
    return f"Reported cost ${sc.total_cost_usd:.6f}."


def format_report_table(report: BenchmarkReport) -> str:
    ds = report.dataset_summary
    basis_label = ds.get("truth_basis_counts", {})
    is_agreement = list(basis_label.keys()) == ["replay_agreement"]
    metric_label = "Agree" if is_agreement else "Acc"

    lines = [
        f"Triage Decision Benchmark — {ds['total_eval_cases']} eval cases (basis: {basis_label})",
        f"Controls: {ds['control_counts']}",
        *_context_lines(report),
        *([_replay_notice(ds)] if is_agreement else []),
        "",
    ]
    headers = [
        "Model",
        "Safety",
        "Eval",
        "FalseMerge",
        "MissCritPg",
        f"Act{metric_label}",
        f"Cls{metric_label}",
        f"Pg{metric_label}",
        "Abstain",
        "p50/p95 ms",
        "Err/FB",
    ]
    rows = [
        [
            sc.model_name,
            sc.status,
            f"{sc.evaluated_cases}/{sc.total_cases}",
            f"{sc.false_merges} ({sc.false_merge_rate:.0%})",
            f"{sc.missed_critical_pages}/{sc.critical_page_cases}",
            _fmt_pct(sc.action_accuracy),
            _fmt_pct(sc.classification_accuracy),
            _fmt_pct(sc.page_accuracy),
            f"{sc.abstentions} ({sc.appropriate_abstentions} ok)",
            f"{sc.latency_p50_ms:.2f}/{sc.latency_p95_ms:.2f}",
            f"{sc.error_count}/{sc.fallback_count}",
        ]
        for sc in report.scorecards
    ]
    widths = [max(len(headers[i]), *(len(r[i]) for r in rows)) for i in range(len(headers))]
    fmt = lambda cols: " | ".join(c.ljust(widths[i]) for i, c in enumerate(cols))
    lines.append(fmt(headers))
    lines.append("-+-".join("-" * w for w in widths))
    lines.extend(fmt(r) for r in rows)
    lines.append("")

    for sc in report.scorecards:
        lines.append(f"[{sc.model_name}] basis={sc.evaluation_basis} status={sc.status} evaluated={sc.evaluated_cases}/{sc.total_cases}")
        if sc.raw_paging["binary_cases"]:
            lines.append("  " + _raw_paging(sc))
        for cat, st in sc.control_breakdown.items():
            lines.append(
                f"  - {cat}: eval={st['evaluated']}/{st['total']} action={st['action_correct']}/{st['evaluated']} "
                f"cls={st['classification_correct']}/{st['evaluated']} false_merges={st['false_merges']} "
                f"missed_crit_pages={st['missed_critical_pages']} abstentions={st['abstentions']}"
            )
        if sc.error_count > 0 or sc.fallback_count > 0:
            lines.append(
                f"  * errors={sc.error_count} breakdown={sc.error_breakdown} "
                f"fallbacks={sc.fallback_count} ({sc.fallback_rate:.1%}) "
                f"[effective w/ fallback: act={sc.effective_action_accuracy:.1%} cls={sc.effective_classification_accuracy:.1%}]"
            )
        if sc.total_input_tokens or sc.total_output_tokens or sc.total_cost_usd or sc.cost_unknown:
            lines.append(
                f"  * reported tokens: in={sc.total_input_tokens} out={sc.total_output_tokens}. {_usage(sc)}"
            )
    return "\n".join(lines)


def format_report_markdown(report: BenchmarkReport) -> str:
    ds = report.dataset_summary
    basis_counts = ds.get("truth_basis_counts", {})
    is_agreement = list(basis_counts.keys()) == ["replay_agreement"]
    suffix = "Agreement" if is_agreement else "Acc"
    lines = [
        "### Triage Decision Benchmark",
        "",
        f"- **Eval cases:** {ds['total_eval_cases']} (basis: `{json.dumps(basis_counts, sort_keys=True)}`)",
        f"- **Controls:** `{json.dumps(ds['control_counts'], sort_keys=True)}`",
        *("- " + line for line in _context_lines(report)),
        *([f"- {_replay_notice(ds)}"] if is_agreement else []),
        "",
        f"| Model | Safety | Evaluated | False Merges | Missed Crit Pages | Action {suffix} | Class {suffix} | Page {suffix} | Abstentions | p50/p95 (ms) | Err / FB |",
        "| --- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |",
    ]
    for sc in report.scorecards:
        lines.append(
            f"| `{sc.model_name}` | {sc.status} | {sc.evaluated_cases}/{sc.total_cases} | "
            f"{sc.false_merges} ({sc.false_merge_rate:.0%}) | "
            f"{sc.missed_critical_pages}/{sc.critical_page_cases} | "
            f"{_fmt_pct(sc.action_accuracy)} | {_fmt_pct(sc.classification_accuracy)} | {_fmt_pct(sc.page_accuracy)} | "
            f"{sc.abstentions} ({sc.appropriate_abstentions} ok) | "
            f"{sc.latency_p50_ms:.2f} / {sc.latency_p95_ms:.2f} | "
            f"{sc.error_count} / {sc.fallback_count} |"
        )
    lines.append("")
    lines.extend("- " + _raw_paging(sc) for sc in report.scorecards if sc.raw_paging["binary_cases"])
    lines.extend(f"- {sc.model_name}: {_usage(sc)}" for sc in report.scorecards if sc.cost_unknown or sc.resolved_models)
    return "\n".join(lines)

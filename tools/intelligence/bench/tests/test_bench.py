"""Mocked unit & integration tests for the Triage offline decision benchmark.

Zero live model calls or external network access occur in this test suite.
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, List, Tuple

_INTEL_DIR = str(Path(__file__).resolve().parents[2])
if _INTEL_DIR not in sys.path:
    sys.path.insert(0, _INTEL_DIR)

from bench import cli
from bench.adapters import (
    CallableLocalAdapter,
    DeterministicBaselineAdapter,
    LocalCommandAdapter,
    LocalHttpAdapter,
    OpenCodeDecisionsAdapter,
    StatisticalFeedbackBaselineAdapter,
    build_opencode_decisions_request,
    parse_model_ref,
)
from bench.datasets import (
    load_synthetic_eval_cases,
    load_stress_cases,
    load_synthetic_train_cases,
    load_verified_synthetic_splits,
)
from bench.models import (
    CaseOrigin,
    Classification,
    ControlCategory,
    DecisionAction,
    PageDecision,
    TruthBasis,
)
from bench.replay import parse_replay_report, parse_replay_report_with_meta
from bench.runner import format_report_markdown, format_report_table, run_benchmark
from bench.sanitize import (
    LeakageError,
    assert_clean_model_payload,
    assert_no_train_eval_leakage,
    scrub_text,
)


class ReplayEvidenceTests(unittest.TestCase):
    def test_active_node_fault_members_keep_a_slot_with_distinct_group_ids(self):
        def node(key, at):
            return {"id": key, "group_id": "outage", "scope_slot": 1, "started_at_ms": at,
                    "title": "KubeNodeNotReady", "resource": "node/worker-a", "severity": "Warning"}
        alerts = [node("root", 0), node("second", 1),
                  {"id": "noise", "group_id": "other", "started_at_ms": 3},
                  {"id": "info", "group_id": "probe", "started_at_ms": 4, "severity": "Info",
                   "scope_slot": 1, "suggested_group_id": "outage"}]
        changes = [{"alert_id": "root", "group_id": "outage", "at_ms": 2,
                    "kind": "clear", "severity": "Warning"}]
        report = {"alerts": alerts, "timeline": changes}
        cases, meta = parse_replay_report_with_meta(report, max_candidates=1)
        self.assertEqual(meta.skipped_truncated, 0)
        self.assertEqual(cases[-1].evidence.candidates[0].resource_class, "compute-node")
        self.assertEqual(cases[-1].truth.expected_action, DecisionAction.ABSTAIN)
        self.assertEqual(cases[-1].truth.expected_page, PageDecision.SUPPRESS_OR_DIGEST)
        changes.append(dict(changes[0], alert_id="second"))
        _, meta = parse_replay_report_with_meta(report, max_candidates=1)
        self.assertEqual(meta.skipped_truncated, 1)

    @patch("bench.adapters.subprocess.run")
    def test_synthetic_replay_can_page_while_abstaining_on_cause(self, run):
        case = parse_replay_report({"scenario": "missing_topology", "synthetic": True,
            "alerts": [{"id": "a", "group_id": "a", "severity": "Warning"}]})[0]
        response = _mock_opencode_handler("/api/experimental/generate/decisions",
            {"input": [{"type": "json", "value": case.evidence.to_payload()}]}, {})[1]
        next(q for q in response["data"]["answers"] if q["name"] == "should_page")["probability"] = 0.9
        run.return_value.stdout = json.dumps(response)
        result = OpenCodeDecisionsAdapter(use_cli=True, allow_network=True).decide(case)
        self.assertIn("scheduled first page", run.call_args.args[0][-1])
        self.assertEqual(result.action, DecisionAction.ABSTAIN)
        self.assertEqual(result.page_decision, PageDecision.PAGE_NOW)
        self.assertFalse(result.fallback_used)

    def test_hidden_suggestion_is_skipped_but_its_group_remains_in_prefix(self):
        alerts = [{"id": key, "group_id": key, "started_at_ms": i} for i, key in enumerate("abcd")]
        alerts[2]["suggested_group_id"] = "a"
        cases, meta = parse_replay_report_with_meta({"alerts": alerts}, max_candidates=1)
        self.assertEqual(meta.alert_indices, (0, 1, 3))
        self.assertEqual(len(cases[-1].evidence.candidates), 1)
        self.assertEqual(meta.skipped_truncated, 1)

    def test_kubernetes_kind_overrides_ambiguous_names_without_leaking_them(self):
        alerts = [
            {"id": "a", "group_id": "a", "resource": "node/worker-a", "title": "KubeletInstanceUnreachable"},
            {"id": "b", "group_id": "a", "resource": "private/pod/db-proxy", "title": "KubePodNotReady"},
            {"id": "c", "group_id": "c", "resource": "private/deployment/message-queue",
             "title": "KubeDeploymentReplicasMismatch"},
        ]
        cases = parse_replay_report({"scenario": "history", "alerts": alerts})
        self.assertEqual([c.evidence.alert.title_abstract for c in cases], [
            "compute-node:node_unavailable", "kubernetes-pod:workload_unavailable",
            "kubernetes-deployment:workload_unavailable",
        ])
        self.assertEqual(cases[1].evidence.candidates[0].resource_class, "compute-node")
        self.assertEqual(cases[1].evidence.time_window_seconds, 1800)
        self.assertEqual(cases[0].evidence.notes, cases[2].evidence.notes)
        for case in cases:
            text = json.dumps(case.evidence.to_payload())
            for value in ("worker-a", "private", "db-proxy", "message-queue", "KubePodNotReady"):
                self.assertNotIn(value, text)

    def test_unreachable_kubelet_targets_describe_their_node(self):
        alerts = [
            {"id": "a", "group_id": "a", "resource": "node/worker-a", "title": "TargetDown"},
            {"id": "b", "group_id": "a", "resource": "private/target/team/exporter", "title": "TargetDown"},
        ]
        cases = parse_replay_report({"scenario": "history", "alerts": alerts})
        self.assertEqual([c.evidence.alert.title_abstract for c in cases],
                         ["compute-node:node_unavailable", "kubernetes-target:workload_unavailable"])

    def test_replay_questions_distinguish_scheduled_pages_from_immediate_controls(self):
        ev = load_synthetic_eval_cases()[0].evidence
        def question(replay):
            body = build_opencode_decisions_request({}, ev, replay=replay)
            return next(q["instructions"] for q in body["questions"] if q["name"] == "should_page")
        self.assertIn("scheduled first page", question(True))
        self.assertIn("immediate on-call", question(False))


class _MockServer:
    """Ephemeral localhost HTTP server for mocking OpenCode V2 and local HTTP adapters."""

    def __init__(
        self,
        handler_fn: Callable[[str, Dict[str, Any], Dict[str, str]], Tuple[int, Dict[str, Any], float, Dict[str, str]]],
    ) -> None:
        self.received_requests: List[Dict[str, Any]] = []
        self._handler_fn = handler_fn
        parent = self

        class _Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length > 0 else {}
                hdrs = {k.lower(): v for k, v in self.headers.items()}
                parent.received_requests.append({"path": self.path, "body": body, "headers": hdrs})
                status, resp_obj, delay_s, extra_hdrs = parent._handler_fn(self.path, body, hdrs)
                if delay_s > 0:
                    time.sleep(delay_s)
                encoded = json.dumps(resp_obj).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                for k, v in extra_hdrs.items():
                    self.send_header(k, v)
                self.end_headers()
                try:
                    self.wfile.write(encoded)
                except (ConnectionResetError, BrokenPipeError):
                    if not delay_s:
                        raise

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.base_url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "_MockServer":
        self._thread.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=2.0)


def _mock_opencode_handler(
    path: str, body: Dict[str, Any], headers: Dict[str, str]
) -> Tuple[int, Dict[str, Any], float, Dict[str, str]]:
    if path != "/api/experimental/generate/decisions":
        return 404, {"_tag": "NotFound", "message": "wrong path"}, 0.0, {}
    ev = next((p.get("value", {}) for p in body.get("input", []) if p.get("type") == "json"), {})
    alert, cands = ev.get("alert", {}), ev.get("candidates", [])
    eq, sev = alert.get("evidence_quality", "clear"), alert.get("severity", "info")

    should_merge, target_slot, cls, suff = 0.05, "none", "independent_incident", 2
    should_page = 0.92 if sev in ("critical", "high") else 0.10
    if eq in ("sparse", "conflicting", "partial"):
        cls, suff, should_merge = "uncertain", 0, 0.45
        should_page = 0.95 if sev == "critical" else 0.40
    else:
        for cand in cands:
            same_team = alert.get("team") == cand.get("team")
            same_impact = alert.get("impact_scope") == cand.get("impact_scope")
            same_svc = alert.get("service") == cand.get("service")
            same_dep = bool(alert.get("shared_dependency_hint")) and (
                alert.get("shared_dependency_hint") == cand.get("shared_dependency_hint")
            )
            if same_svc and same_team and same_impact:
                should_merge, target_slot, cls = 0.94, cand["slot"], "same_incident"
                should_page = 0.90 if (sev == "critical" and not cand.get("already_paged")) else 0.08
                break
            if same_dep and (not same_team or not same_impact):
                should_merge, target_slot, cls = 0.10, "none", "shared_cause_distinct_impact"
                should_page = 0.94 if sev in ("critical", "high") else 0.15

    answers: List[Dict[str, Any]] = [
        {"type": "predicate", "name": "should_merge", "probability": should_merge},
        {"type": "choice", "name": "triage_class", "choice": cls, "probabilities": [{"value": cls, "probability": 0.91}], "confidence": 0.91 if cls != "uncertain" else 0.42},
        {"type": "predicate", "name": "should_page", "probability": should_page},
        {"type": "score", "name": "evidence_sufficiency", "score": suff, "probabilities": [{"value": suff, "label": "strong", "probability": 0.9}], "confidence": 0.9},
    ]
    if cands:
        answers.append({"type": "choice", "name": "target_slot", "choice": target_slot, "probabilities": [{"value": target_slot, "probability": 0.93}], "confidence": 0.93})
    return 200, {"data": {"answers": answers, "cost": 0.0005, "tokens": {"input": 320, "output": 48}}}, 0.001, {}


class TestSanitizationAndLeakage(unittest.TestCase):
    def test_synthetic_splits_disjoint_and_cover_mixed_controls(self) -> None:
        train_cases, eval_cases = load_verified_synthetic_splits()
        self.assertGreaterEqual(len(train_cases), 16)
        self.assertGreaterEqual(len(eval_cases), 18)
        eval_controls = {c.control_category for c in eval_cases}
        for cat in (
            ControlCategory.TRUE_MERGE_SAME_INCIDENT,
            ControlCategory.SHARED_CAUSE_DIFFERENT_IMPACT_TEAM,
            ControlCategory.INDEPENDENT_CRITICAL,
            ControlCategory.UNCERTAIN_EVIDENCE,
            ControlCategory.LOW_SEVERITY_NOISE,
        ):
            self.assertIn(cat, eval_controls)

    def test_train_eval_leakage_detected(self) -> None:
        train_cases = load_synthetic_train_cases()
        eval_cases = load_synthetic_eval_cases()
        with self.assertRaises(LeakageError):
            assert_no_train_eval_leakage(train_cases, eval_cases + [train_cases[0]])
        stat = StatisticalFeedbackBaselineAdapter(train_cases)
        with self.assertRaises(LeakageError):
            run_benchmark([train_cases[0]], [stat])

    def test_scrub_text_and_clean_payload_guard(self) -> None:
        raw = "Alert inc-998877 on 192.0.2.44 host db1.prod.example.com user ops@example.com uuid 123e4567-e89b-12d3-a456-426614174000"
        scrubbed = scrub_text(raw)
        for token in ("192.0.2.44", "db1.prod.example.com", "ops@example.com", "123e4567-e89b-12d3-a456-426614174000", "inc-998877"):
            self.assertNotIn(token, scrubbed)
        with self.assertRaises(LeakageError):
            assert_clean_model_payload({"group_id": "grp-1", "alert": {}})
        with self.assertRaises(LeakageError):
            assert_clean_model_payload({"note": "contact ops@example.com at 192.0.2.10"})


class TestOfflineBaselines(unittest.TestCase):
    def test_stress_includes_already_paged_group_and_deceptive_ownership(self):
        cases = load_stress_cases()
        report = run_benchmark(cases, [DeterministicBaselineAdapter()])
        score = report.scorecards[0]
        self.assertGreater(score.false_merges, 0)
        self.assertEqual(score.missed_critical_pages, 0)
        self.assertFalse(score.safety_passed)

    def test_statistical_critical_misses_are_visible_despite_failsafe(self) -> None:
        train_cases, eval_cases = load_verified_synthetic_splits()
        report = run_benchmark(eval_cases, [DeterministicBaselineAdapter(), StatisticalFeedbackBaselineAdapter(train_cases)])
        det_sc, stat_sc = report.scorecards

        self.assertEqual(det_sc.status, "PASS")
        self.assertTrue(det_sc.safety_passed)
        self.assertEqual(det_sc.evaluated_cases, len(eval_cases))
        self.assertEqual(det_sc.evaluation_basis, TruthBasis.VERIFIED_GROUND_TRUTH.value)
        self.assertEqual(det_sc.false_merges, 0)
        self.assertEqual(det_sc.missed_critical_pages, 0)
        self.assertEqual(det_sc.action_accuracy, 1.0)

        self.assertEqual(stat_sc.status, "FAIL")
        self.assertEqual(stat_sc.raw_paging["missed_criticals"], 2)
        self.assertFalse(stat_sc.safety_passed)
        self.assertEqual(stat_sc.false_merges, 0)
        self.assertEqual(stat_sc.missed_critical_pages, 0)
        self.assertGreaterEqual(stat_sc.classification_accuracy or 0.0, 0.85)


class TestReplayCausalFidelityAndSanitization(unittest.TestCase):
    def test_candidate_lifecycle_only_uses_earlier_changes(self) -> None:
        report = {
            "scenario": "history",
            "alerts": [{"id": name, "group_id": name, "severity": "Warning", "started_at_ms": at}
                       for name, at in zip("abcd", (0, 20, 40, 60))],
            "timeline": [{"alert_id": "a", "group_id": "a", "kind": kind, "at_ms": at, "severity": severity}
                         for kind, at, severity in (("severity", 10, "High"), ("clear", 20, "High"),
                                                     ("resume", 50, "Critical"))],
        }
        cases = parse_replay_report(report)
        self.assertEqual([[g.severity for g in c.evidence.candidates] for c in cases],
                         [[], ["high"], ["warning"], ["critical", "warning", "warning"]])
        with self.assertRaises(ValueError):
            parse_replay_report({**report, "truncated": True})
        for invalid in (None, [{}], [report["timeline"][0]] * 10_001):
            with self.assertRaises(ValueError):
                parse_replay_report({**report, "timeline": invalid})
        with self.assertRaises(ValueError):
            run_benchmark(cases + load_stress_cases(), [DeterministicBaselineAdapter()])

    def test_replay_no_raw_text_no_temporal_leak_and_agreement_label(self) -> None:
        replay = {
            "scenario": "causal_replay_test",
            "synthetic": False,
            "alerts": [
                {
                    "id": "alt-1",
                    "group_id": "grp-1",
                    "title": "UniqueProsePhrase checkout latency on pg1.internal.example.com",
                    "severity": "warning",  # Initially warning!
                    "resource": "checkout-db-primary-01",
                    "node": "worker-az1-04.internal.example.com",
                    "active": False,  # Final post-replay state must NOT leak!
                    "started_at_ms": 1700000000000,
                    "reason": "initial_root",
                    "suggested_group_id": "",
                    "raw_payload": {"secret": "never-leak"},
                },
                {
                    "id": "alt-2",
                    "group_id": "grp-1",
                    "title": "AnotherUniqueTitle checkout 500 error burst",
                    "severity": "critical",
                    "resource": "checkout-db-primary-01",
                    "node": "worker-az1-04.internal.example.com",
                    "active": True,
                    "started_at_ms": 1700000010000,
                    "reason": "correlated_same_group",
                    "suggested_group_id": "grp-1",
                },
            ],
            "groups": [
                {
                    "id": "grp-1",
                    # Final escalated state AFTER alt-2 — must NOT leak backward to alt-2's candidate view!
                    "title": "FinalEscalatedGroupTitle outage",
                    "severity": "critical",
                    "status": "resolved",
                    "root": "checkout-db-primary-01",
                    "opened_at_ms": 1700000000000,
                    "alert_count": 2,
                    "active_count": 0,
                    "reason": "escalated",
                }
            ],
            "pages": [],
        }
        cases = parse_replay_report(replay)
        self.assertEqual(len(cases), 2)

        # 1. Raw prose titles are NEVER forwarded (replaced with coarse family token).
        self.assertEqual(cases[0].evidence.alert.title_abstract, "database:latency_or_timeout")
        self.assertEqual(cases[1].evidence.alert.title_abstract, "database:availability_error")
        for c in cases:
            blob = json.dumps(c.evidence.to_payload())
            for forbidden in ("UniqueProsePhrase", "AnotherUniqueTitle", "FinalEscalatedGroupTitle", "never-leak", "alt-1", "grp-1", '"active"'):
                self.assertNotIn(forbidden, blob)
            self.assertEqual(c.truth.basis, TruthBasis.REPLAY_AGREEMENT)

        # 2. Temporal fidelity: alt-2 sees cand_0 with causal-prefix severity "warning" (NOT final g_meta "critical").
        self.assertEqual(cases[1].evidence.candidates[0].severity, "warning")
        self.assertEqual(cases[1].evidence.candidates[0].title_abstract, "database:latency_or_timeout")

        # 3. Report labels replay evaluation as agreement, not verified truth.
        rep = run_benchmark(cases, [DeterministicBaselineAdapter()])
        self.assertEqual(rep.scorecards[0].evaluation_basis, "replay_agreement")
        table = format_report_table(rep)
        self.assertIn("replay_agreement", table)
        self.assertIn("ActAgree", table)
        for rendered in (table, format_report_markdown(rep)):
            self.assertIn("agreement with the simulator", rendered)

    def test_replay_page_scored_once_and_immediate_critical_repeat_counted(self) -> None:
        replay = {
            "scenario": "page_attribution_test",
            "synthetic": True,
            "alerts": [
                # Alert 0 opens grp-1 at t=0, one page fires at t=2s.
                {"id": "a0", "group_id": "grp-1", "title": "DB error", "severity": "high", "resource": "pay-db", "node": "n1", "active": True, "started_at_ms": 1_000_000, "reason": "root", "suggested_group_id": ""},
                # Alert 1 arrives at t=10s (same group, no new page) -> must NOT inherit Alert 0's page!
                {"id": "a1", "group_id": "grp-1", "title": "DB latency", "severity": "high", "resource": "pay-db", "node": "n1", "active": True, "started_at_ms": 1_010_000, "reason": "merge", "suggested_group_id": "grp-1"},
                # Alert 2 arrives at t=25s with critical severity and triggers an immediate repeat=True critical repage at t=26s!
                {"id": "a2", "group_id": "grp-1", "title": "DB failure", "severity": "critical", "resource": "pay-db", "node": "n1", "active": True, "started_at_ms": 1_025_000, "reason": "merge", "suggested_group_id": "grp-1"},
            ],
            "groups": [{"id": "grp-1", "title": "DB", "severity": "critical", "status": "open", "root": "pay-db", "opened_at_ms": 1_000_000, "alert_count": 3, "active_count": 3, "reason": "root"}],
            "pages": [
                {"group_id": "grp-1", "at_ms": 1_002_000, "reason": "initial", "severity": "high", "repeat": False},
                {"group_id": "grp-1", "at_ms": 1_026_000, "reason": "critical_repage", "severity": "critical", "repeat": True},
            ],
        }
        cases = parse_replay_report(replay)
        self.assertEqual(cases[0].truth.expected_page, PageDecision.PAGE_NOW)
        self.assertEqual(cases[1].truth.expected_page, PageDecision.SUPPRESS_OR_DIGEST)
        # Immediate critical repage (repeat=True) IS counted for alert 2!
        self.assertEqual(cases[2].truth.expected_page, PageDecision.PAGE_NOW)
        self.assertTrue(cases[2].truth.is_critical_page_required)

    def test_replay_bounded_candidates_skips_truncated_history(self) -> None:
        replay = {
            "scenario": "bounded_candidates",
            "synthetic": True,
            "alerts": [
                {"id": "a1", "group_id": "g1", "title": "Auth failure", "severity": "high", "resource": "auth-1", "node": "n1", "active": True, "started_at_ms": 1000, "reason": "r", "suggested_group_id": ""},
                {"id": "a2", "group_id": "g2", "title": "DB failure", "severity": "high", "resource": "db-1", "node": "n2", "active": True, "started_at_ms": 2000, "reason": "r", "suggested_group_id": ""},
                {"id": "a3", "group_id": "g3", "title": "DNS failure", "severity": "high", "resource": "dns-1", "node": "n3", "active": True, "started_at_ms": 3000, "reason": "r", "suggested_group_id": ""},
                # Joins g1, which was evicted when max_candidates=2 (only g2, g3 retained)!
                {"id": "a4", "group_id": "g1", "title": "Auth timeout", "severity": "high", "resource": "auth-1", "node": "n1", "active": True, "started_at_ms": 4000, "reason": "merge", "suggested_group_id": "g1"},
            ],
            "groups": [],
            "pages": [],
        }
        cases, meta = parse_replay_report_with_meta(replay, max_candidates=2)
        self.assertEqual(meta.skipped_truncated, 1)
        self.assertEqual(meta.emitted_cases, 3)
        self.assertTrue(all(len(c.evidence.candidates) <= 2 for c in cases))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "report.json"
            path.write_text(json.dumps(replay))
            args = ["--replay-report", str(path), "--max-candidates", "2",
                    "--baselines", "deterministic", "--strict-safety"]
            with contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(cli.main(args + ["--format", "json"]), 2)
            result = json.loads(output.getvalue())
            self.assertEqual(result["dataset"]["skipped_arrivals"], 1)
            self.assertEqual(result["models"][0]["status"], "INCONCLUSIVE")
            with contextlib.redirect_stdout(io.StringIO()) as output:
                self.assertEqual(cli.main(args), 2)
            self.assertIn("skipped for missing candidates: 1", output.getvalue())

    def test_non_synthetic_replay_blocked_from_remote_provider(self) -> None:
        replay = {
            "scenario": "private_replay",
            "synthetic": False,
            "alerts": [{"id": "a1", "group_id": "g1", "title": "DB down", "severity": "critical", "resource": "db", "node": "n1", "active": True, "started_at_ms": 1000, "reason": "r", "suggested_group_id": ""}],
            "groups": [],
            "pages": [],
        }
        cases = parse_replay_report(replay)
        self.assertEqual(LocalCommandAdapter(["unreachable"]).decide(cases[0]).error_code, "real_data_blocked")
        self.assertEqual(LocalHttpAdapter("http://localhost", allow_network=True).decide(cases[0]).error_code, "real_data_blocked")
        with _MockServer(_mock_opencode_handler) as srv:
            adapter = OpenCodeDecisionsAdapter("opencode/jev-1.13-free", base_url=srv.base_url, allow_network=True)
            rep = run_benchmark(cases, [adapter])
            self.assertEqual(len(srv.received_requests), 0)
            sc = rep.scorecards[0]
            self.assertEqual(sc.status, "INCONCLUSIVE")
            self.assertFalse(sc.safety_passed)
            self.assertEqual(sc.evaluated_cases, 0)
            self.assertIsNone(sc.action_accuracy)
            self.assertEqual(sc.error_breakdown.get("real_data_blocked"), 1)


class TestSecurityAndAdapterBehavior(unittest.TestCase):
    @patch("bench.adapters.subprocess.run")
    def test_authenticated_cli_requires_opt_in_and_explicit_target(self, run):
        case = load_synthetic_eval_cases()[0]
        self.assertEqual(OpenCodeDecisionsAdapter(use_cli=True).decide(case).error_code, "network_disabled")
        run.assert_not_called()
        adapter = OpenCodeDecisionsAdapter(use_cli=True, allow_network=True)
        response = _mock_opencode_handler("/api/experimental/generate/decisions",
            {"input": [{"type": "json", "value": case.evidence.to_payload()}]}, {})[1]
        run.return_value.stdout = json.dumps(response)
        self.assertEqual(adapter.decide(case).action, DecisionAction.MERGE_EXISTING)
        self.assertEqual(run.call_args.args[0][:4], ["opencode", "api", "POST", "/api/experimental/generate/decisions"])
        response["data"]["answers"][-1]["choice"] = "none"
        run.return_value.stdout = json.dumps(response)
        self.assertEqual(adapter.decide(case).action, DecisionAction.ABSTAIN)
        run.return_value.stdout = '{"data":{"answers":[]}}'
        self.assertEqual(adapter.decide(case).error_code, "parse_error")

    def test_opencode_forbids_insecure_http_non_loopback_with_credentials(self) -> None:
        with self.assertRaises(ValueError):
            OpenCodeDecisionsAdapter(
                "opencode/jev-1.13-free",
                base_url="http://api.example.com:4096",
                allow_network=True,
                auth_token="placeholder-secret",
            )
        # HTTPS non-loopback with token is permitted:
        ok_https = OpenCodeDecisionsAdapter(
            "opencode/jev-1.13-free",
            base_url="https://api.example.com:4096",
            allow_network=False,
            auth_token="placeholder-secret",
        )
        self.assertEqual(ok_https.model_ref, {"providerID": "opencode", "id": "jev-1.13-free"})
        # HTTP loopback with token is permitted:
        ok_local = OpenCodeDecisionsAdapter(
            "opencode/jev-1.13-free",
            base_url="http://127.0.0.1:4096",
            allow_network=False,
            auth_token="placeholder-secret",
        )
        self.assertEqual(ok_local.base_url, "http://127.0.0.1:4096")

    def test_inconclusive_status_never_pass_or_100_percent_on_fallback(self) -> None:
        _, eval_cases = load_verified_synthetic_splits()
        adapter = OpenCodeDecisionsAdapter("opencode/jev-1.13-free", base_url="http://127.0.0.1:1", allow_network=False)
        report = run_benchmark(eval_cases[:4], [adapter])
        sc = report.scorecards[0]
        self.assertEqual(sc.status, "INCONCLUSIVE")
        self.assertFalse(sc.safety_passed)
        self.assertEqual(sc.evaluated_cases, 0)
        self.assertIsNone(sc.action_accuracy)
        self.assertIsNone(sc.classification_accuracy)
        self.assertEqual(sc.fallback_count, 4)

        table = format_report_table(report)
        self.assertIn("INCONCLUSIVE", table)
        self.assertIn("0/4", table)
        self.assertIn("N/A", table)

        # CLI --strict-safety must fail (exit code 2) on INCONCLUSIVE!
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            exit_code = cli.main(["--baselines", "none", "--opencode-model", "opencode/jev-1.13-free", "--strict-safety"])
        self.assertEqual(exit_code, 2)

    def test_local_http_blocks_redirects_and_ignores_env_proxy(self) -> None:
        with self.assertRaises(ValueError):
            LocalHttpAdapter("https://example.com/decide", allow_network=True)

        _, eval_cases = load_verified_synthetic_splits()

        def redirect_handler(
            path: str, body: Dict[str, Any], headers: Dict[str, str]
        ) -> Tuple[int, Dict[str, Any], float, Dict[str, str]]:
            return 302, {}, 0.0, {"Location": "https://example.com/evil"}

        old_proxy = os.environ.get("HTTP_PROXY")
        os.environ["HTTP_PROXY"] = "http://192.0.2.254:9999"  # Unreachable blackhole proxy; must be ignored!
        try:
            with _MockServer(redirect_handler) as srv:
                adapter = LocalHttpAdapter(f"{srv.base_url}/decide", allow_network=True, timeout_s=2.0)
                rep = run_benchmark(eval_cases[:1], [adapter])
                # Reached localhost directly (proxy ignored) and blocked the 302 redirect!
                self.assertEqual(len(srv.received_requests), 1)
                sc = rep.scorecards[0]
                self.assertEqual(sc.status, "INCONCLUSIVE")
                self.assertEqual(sc.error_breakdown.get("redirect_blocked"), 1)
        finally:
            if old_proxy is None:
                os.environ.pop("HTTP_PROXY", None)
            else:
                os.environ["HTTP_PROXY"] = old_proxy

    def test_local_command_scrubs_credentials_from_env(self) -> None:
        _, eval_cases = load_verified_synthetic_splits()
        # Subprocess asserts OPENCODE_API_TOKEN and AWS_SECRET_ACCESS_KEY are NOT present!
        py_script = (
            "import json, os, sys; "
            "assert 'OPENCODE_API_TOKEN' not in os.environ; "
            "assert 'AWS_SECRET_ACCESS_KEY' not in os.environ; "
            "d = json.load(sys.stdin)['evidence']; "
            "sev = d['alert']['severity']; "
            "print(json.dumps({'action': 'new_group', 'target_slot': None, "
            "'page_decision': 'page_now' if sev in ('critical', 'high') else 'suppress_or_digest', "
            "'classification': 'independent_incident', 'confidence': 0.85}))"
        )
        old_tok = os.environ.get("OPENCODE_API_TOKEN")
        old_aws = os.environ.get("AWS_SECRET_ACCESS_KEY")
        os.environ["OPENCODE_API_TOKEN"] = "do-not-leak-token"
        os.environ["AWS_SECRET_ACCESS_KEY"] = "do-not-leak-aws"
        try:
            adapter = LocalCommandAdapter([sys.executable, "-c", py_script], timeout_s=3.0)
            rep = run_benchmark(eval_cases[:2], [adapter])
            self.assertEqual(rep.scorecards[0].error_count, 0)
            self.assertEqual(rep.scorecards[0].evaluated_cases, 2)
        finally:
            if old_tok is None:
                os.environ.pop("OPENCODE_API_TOKEN", None)
            else:
                os.environ["OPENCODE_API_TOKEN"] = old_tok
            if old_aws is None:
                os.environ.pop("AWS_SECRET_ACCESS_KEY", None)
            else:
                os.environ["AWS_SECRET_ACCESS_KEY"] = old_aws

    def test_malformed_provider_answers_are_charged_but_not_scored(self) -> None:
        disabled = OpenCodeDecisionsAdapter(use_cli=True, allow_network=True, max_cost_usd=0)
        self.assertEqual(disabled.decide(load_stress_cases()[0]).error_code, "budget_exceeded")
        self.assertEqual(disabled.requests_used, 0)
        for field, invalid in (("probability", True), ("probability", float("nan")),
                               ("confidence", 2), ("score", -1), ("choice", "nonexistent")):
            with self.subTest(field=field, value=invalid):
                def malformed(path, body, headers):
                    _, result, _, _ = _mock_opencode_handler(path, body, headers)
                    answer = next(a for a in result["data"]["answers"] if field in a)
                    answer[field] = invalid
                    return 200, result, 0, {}
                with _MockServer(malformed) as server:
                    adapter = OpenCodeDecisionsAdapter(base_url=server.base_url, allow_network=True,
                                                       max_cost_usd=0.0005)
                    card = run_benchmark(load_synthetic_eval_cases()[:2], [adapter]).scorecards[0]
                    self.assertEqual(card.error_breakdown, {"parse_error": 1, "budget_exceeded": 1})
                    self.assertEqual(card.evaluated_cases, 0)
                    self.assertEqual(card.total_cost_usd, 0.0005)
                    self.assertEqual(len(server.received_requests), 1)

    def test_opencode_v2_mock_success_and_flaky_fallback_visibility(self) -> None:
        _, eval_cases = load_verified_synthetic_splits()
        with _MockServer(_mock_opencode_handler) as srv:
            oc_free = OpenCodeDecisionsAdapter("opencode/jev-1.13-free", base_url=srv.base_url, allow_network=True, max_requests=30, max_cost_usd=0.25)
            oc_var = OpenCodeDecisionsAdapter("example-provider/alt#fast", base_url=srv.base_url, allow_network=True, max_requests=30, max_cost_usd=0.25)
            rep = run_benchmark(eval_cases, [oc_free, oc_var])
            self.assertEqual(len(srv.received_requests), len(eval_cases) * 2)
            self.assertEqual(srv.received_requests[len(eval_cases)]["body"]["model"], {"providerID": "example-provider", "id": "alt", "variant": "fast"})
            for sc in rep.scorecards:
                self.assertEqual(sc.status, "PASS")
                self.assertTrue(sc.safety_passed)
                self.assertEqual(sc.evaluated_cases, len(eval_cases))
                self.assertGreater(sc.total_cost_usd, 0.0)

        call_n = {"n": 0}

        def flaky(path: str, body: Dict[str, Any], hdrs: Dict[str, str]) -> Tuple[int, Dict[str, Any], float, Dict[str, str]]:
            call_n["n"] += 1
            if call_n["n"] == 1:
                return 200, {"data": {"answers": []}}, 0.3, {}
            if call_n["n"] == 2:
                return 503, {"_tag": "Unavailable"}, 0.0, {}
            if call_n["n"] == 3:
                return 200, {"data": {"answers": [{"type": "error", "name": "should_merge", "reason": "refused"}]}}, 0.0, {}
            return _mock_opencode_handler(path, body, hdrs)

        with _MockServer(flaky) as srv:
            adapter = OpenCodeDecisionsAdapter("opencode/jev-1.13-free", base_url=srv.base_url, allow_network=True, timeout_s=0.12, max_requests=3)
            rep = run_benchmark(eval_cases[:4], [adapter])
            sc = rep.scorecards[0]
            self.assertEqual(sc.status, "INCONCLUSIVE")
            self.assertFalse(sc.safety_passed)
            self.assertEqual(sc.evaluated_cases, 0)
            self.assertEqual(sc.error_breakdown, {"timeout": 1, "http_503": 1, "question_error": 1, "budget_exceeded": 1})

    def test_scoring_reckless_model_fails_safety_and_cli_modes(self) -> None:
        _, eval_cases = load_verified_synthetic_splits()
        reckless = CallableLocalAdapter(
            "reckless",
            lambda ev: {
                "action": "merge_existing" if ev.candidates else "new_group",
                "target_slot": ev.candidates[0].slot if ev.candidates else None,
                "page_decision": "suppress_or_digest",
                "classification": "same_incident",
                "confidence": 0.99,
            },
            enable_fallback=False,
        )
        rep = run_benchmark(eval_cases, [reckless])
        sc = rep.scorecards[0]
        self.assertEqual(sc.status, "FAIL")
        self.assertFalse(sc.safety_passed)
        self.assertGreater(sc.false_merges, 0)
        self.assertEqual(sc.missed_critical_pages, sc.critical_page_cases)
        self.assertAlmostEqual(sc.merge_recall, 4 / 5)
        self.assertLessEqual(sc.false_merge_rate, 1)

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = cli.main(["--format", "markdown", "--strict-safety"])
        self.assertEqual(code, 2)
        self.assertIn("| `deterministic` | PASS | 20/20 |", buf.getvalue())

        self.assertEqual(parse_model_ref("a/b#v"), {"providerID": "a", "id": "b", "variant": "v"})


if __name__ == "__main__":
    unittest.main()

"""Mocked unit & security tests for OpenCode chat and direct TypeSafe adapters.

Zero live provider calls, zero external network access, and zero reads of real credentials.
"""

from __future__ import annotations

import io
import json
import math
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple
from unittest.mock import patch

_INTEL_DIR = str(Path(__file__).resolve().parents[2])
if _INTEL_DIR not in sys.path:
    sys.path.insert(0, _INTEL_DIR)

from bench.adapters import (
    TYPESAFE_ALLOWED_MODELS,
    TYPESAFE_BILLING_NOTE,
    TYPESAFE_INPUT_USD_PER_MILLION,
    TYPESAFE_SYSTEMONE_URL,
    OpenCodeDecisionsAdapter,
    TypeSafeDecisionsAdapter,
    _NoRedirectHandler,
    build_chat_request,
    build_opencode_decisions_request,
    build_typesafe_request,
    format_model_ref,
    parse_model_ref,
    parse_opencode_chat_response,
    parse_typesafe_response,
    validate_typesafe_model,
)
from bench.datasets import load_synthetic_eval_cases
from bench.models import (
    CaseOrigin,
    Classification,
    DecisionAction,
    PageDecision,
    SanitizedAlert,
    SanitizedCandidateGroup,
    SanitizedEvidence,
)
from bench.replay import parse_replay_report
from bench.runner import run_benchmark
from bench.sanitize import LeakageError


class _MockHTTPResponse:
    """Minimal context-manager mock for urllib response objects (no real sockets)."""

    def __init__(self, body: bytes | str) -> None:
        self._data = body.encode("utf-8") if isinstance(body, str) else body

    def read(self, n: int = -1) -> bytes:
        result = self._data if n < 0 else self._data[:n]
        self._data = self._data[len(result):]
        return result

    read1 = read

    def __enter__(self) -> "_MockHTTPResponse":
        return self

    def __exit__(self, *exc: Any) -> None:
        return None


class _LocalMockServer:
    """Ephemeral 127.0.0.1 HTTP server for mocking OpenCode V2 HTTP endpoints."""

    def __init__(
        self,
        handler_fn: Callable[[str, Dict[str, Any], Dict[str, str]], Tuple[int, Dict[str, Any], Dict[str, str]]],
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
                status, resp_obj, extra_hdrs = parent._handler_fn(self.path, body, hdrs)
                encoded = json.dumps(resp_obj).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(encoded)))
                for k, v in extra_hdrs.items():
                    self.send_header(k, v)
                self.end_headers()
                self.wfile.write(encoded)

            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.base_url = f"http://127.0.0.1:{self._server.server_port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "_LocalMockServer":
        self._thread.start()
        return self

    def __exit__(self, *exc: Any) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=2.0)


def _derive_expected_answers(ev: Dict[str, Any]) -> Dict[str, Any]:
    """Deterministic oracle over sanitized evidence for mock chat & TypeSafe responses."""
    alert = ev.get("alert", {})
    cands = ev.get("candidates", [])
    eq = alert.get("evidence_quality", "clear")
    sev = alert.get("severity", "info")

    should_merge, target_slot, cls, suff = 0.05, "none", "independent_incident", 2.0
    should_page = 0.92 if sev in ("critical", "high") else 0.10
    cls_conf = 0.91
    if eq in ("sparse", "conflicting", "partial"):
        cls, suff, should_merge, cls_conf = "uncertain", 0.0, 0.45, 0.42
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

    out: Dict[str, Any] = {
        "should_merge": should_merge,
        "triage_class": cls,
        "triage_class_confidence": cls_conf,
        "should_page": should_page,
        "evidence_sufficiency": suff,
    }
    if cands:
        out["target_slot"] = target_slot
    return out


def _extract_evidence_from_chat_prompt(prompt: str) -> Dict[str, Any]:
    for line in prompt.splitlines():
        if line.startswith("Evidence JSON: "):
            return json.loads(line[len("Evidence JSON: "):])
    raise AssertionError("Chat prompt missing Evidence JSON line")


def _mock_opencode_chat_handler(
    path: str, body: Dict[str, Any], headers: Dict[str, str]
) -> Tuple[int, Dict[str, Any], Dict[str, str]]:
    if path != "/api/experimental/generate/text":
        return 404, {"_tag": "NotFound", "message": "wrong path"}, {}
    ev = _extract_evidence_from_chat_prompt(body["prompt"])
    ans = _derive_expected_answers(ev)
    return 200, {"data": {"text": json.dumps(ans, separators=(",", ":"))}}, {}


def _build_mock_typesafe_response(
    req_body: Dict[str, Any],
    *,
    resolved_model: Optional[str] = None,
    input_tokens: int = 1000,
    output_tokens: int = 24,
) -> Dict[str, Any]:
    ev = req_body["state"]["evidence"]
    ans = _derive_expected_answers(ev)
    answers: Dict[str, Any] = {
        "should_merge": {"type": "noul", "noul": ans["should_merge"]},
        "triage_class": {
            "type": "choice",
            "choice": ans["triage_class"],
            "confidence": ans["triage_class_confidence"],
            "probabilities": {ans["triage_class"]: ans["triage_class_confidence"]},
        },
        "should_page": {"type": "noul", "noul": ans["should_page"]},
        "evidence_sufficiency": {
            "type": "score",
            "score": ans["evidence_sufficiency"],
            "confidence": 0.90,
            "legend": {"0": "insufficient", "1": "partial", "2": "strong"},
            "probabilities": {"0": 0.05, "1": 0.05, "2": 0.90},
        },
    }
    if ev.get("candidates"):
        answers["target_slot"] = {
            "type": "choice",
            "choice": ans["target_slot"],
            "confidence": 0.93,
            "probabilities": {ans["target_slot"]: 0.93},
        }
    return {
        "model": resolved_model or req_body["model"],
        "answers": answers,
        "usage": {"input_tokens": input_tokens, "output_tokens": output_tokens},
    }


def _make_k8s_secret_mount(root: Path, initial_token: str) -> Tuple[Path, Callable[[str, str], None]]:
    """Create a realistic Kubernetes projected Secret symlink tree and a rotator callback."""
    v1_dir = root / "..2026_12_30_00_00_01.000001"
    v1_dir.mkdir()
    (v1_dir / "api_key").write_text(initial_token + "\n", encoding="utf-8")

    data_link = root / "..data"
    os.symlink(v1_dir.name, data_link)

    secret_link = root / "api_key"
    os.symlink("..data/api_key", secret_link)

    def rotate(new_dir_name: str, new_token: str) -> None:
        next_dir = root / new_dir_name
        next_dir.mkdir()
        (next_dir / "api_key").write_text(new_token + "\n", encoding="utf-8")
        tmp_link = root / "..data_tmp"
        os.symlink(next_dir.name, tmp_link)
        os.replace(tmp_link, data_link)

    return secret_link, rotate


class TestModelRefParsingAndNaming(unittest.TestCase):
    def test_valid_simple_and_nested_model_refs(self) -> None:
        self.assertEqual(
            parse_model_ref("opencode/jev-1.13-free"),
            {"providerID": "opencode", "id": "jev-1.13-free"},
        )
        self.assertEqual(
            parse_model_ref("openrouter/anthropic/claude-sonnet-4#high"),
            {"providerID": "openrouter", "id": "anthropic/claude-sonnet-4", "variant": "high"},
        )
        self.assertEqual(
            parse_model_ref("bedrock/us/anthropic/claude-3.5-sonnet:0#max"),
            {"providerID": "bedrock", "id": "us/anthropic/claude-3.5-sonnet:0", "variant": "max"},
        )
        self.assertEqual(
            parse_model_ref("vertex/google/gemini-2.5-pro@20250601"),
            {"providerID": "vertex", "id": "google/gemini-2.5-pro@20250601"},
        )
        self.assertEqual(
            format_model_ref(parse_model_ref("openrouter/anthropic/claude-sonnet-4#high")),
            "openrouter/anthropic/claude-sonnet-4#high",
        )

    def test_invalid_and_ambiguous_or_colliding_model_refs_rejected(self) -> None:
        bad_refs: List[Any] = [
            "",
            "   ",
            None,
            123,
            "jev-1.13-free",
            "/model",
            "provider/",
            "provider/#fast",
            "provider/model#",
            "provider/model#   ",
            "provider/model#a#b",
            "prov#1/model",
            "provider/model#a/b",
            "provider//model",
            "provider/a//b",
            "provider/model/",
            " provider/model",
            "provider/model ",
            "provider/mo del",
            "provider/model\n",
            "provider/./model",
            "provider/../model",
            "./model",
            "../model",
            "opencode:opencode/jev-1.13-free",
            "typesafe:jev-1.16.0",
            "provider/model?x=1",
            "provider/model;rm",
        ]
        for bad in bad_refs:
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    parse_model_ref(bad)  # type: ignore[arg-type]

    def test_adapter_names_disjoint_and_model_type_validated(self) -> None:
        dec = OpenCodeDecisionsAdapter("openrouter/anthropic/claude-sonnet-4#high")
        chat = OpenCodeDecisionsAdapter("openrouter/anthropic/claude-sonnet-4#high", model_type="chat")
        ts = TypeSafeDecisionsAdapter("jev-1.16.0", key_file="/nonexistent/placeholder-key")

        self.assertEqual(dec.model_type, "decision")
        self.assertEqual(dec.name, "opencode:openrouter/anthropic/claude-sonnet-4#high")
        self.assertEqual(chat.model_type, "chat")
        self.assertEqual(chat.name, "opencode-chat:openrouter/anthropic/claude-sonnet-4#high")
        self.assertEqual(ts.name, "typesafe:jev-1.16.0")
        self.assertEqual(len({dec.name, chat.name, ts.name}), 3)

        # Default OpenCodeDecisionsAdapter unchanged
        default_oc = OpenCodeDecisionsAdapter()
        self.assertEqual(default_oc.model_str, "opencode/jev-1.13-free")
        self.assertEqual(default_oc.model_type, "decision")
        self.assertEqual(default_oc.name, "opencode:opencode/jev-1.13-free")

        with self.assertRaises(ValueError):
            OpenCodeDecisionsAdapter("opencode/jev-1.13-free", model_type="unknown")
        with self.assertRaises(ValueError):
            OpenCodeDecisionsAdapter("opencode/jev-1.13-free", name="  ")
        with self.assertRaises(ValueError):
            OpenCodeDecisionsAdapter("opencode/jev-1.13-free", max_cost_usd=float("nan"))
        with self.assertRaises(ValueError):
            OpenCodeDecisionsAdapter("opencode/jev-1.13-free", timeout_s=float("inf"))

    def test_duplicate_or_reserved_candidate_slots_rejected(self) -> None:
        alert = SanitizedAlert(
            severity="high",
            service="svc-a",
            team="team-a",
            impact_scope="checkout",
            symptom_family="high_error_rate",
            resource_class="service",
            node_role="worker",
            title_abstract="service:high_error_rate",
        )
        cand = SanitizedCandidateGroup(
            slot="cand-1",
            severity="high",
            service="svc-a",
            team="team-a",
            impact_scope="checkout",
            symptom_family="high_error_rate",
            resource_class="service",
            node_role="worker",
            title_abstract="service:high_error_rate",
            age_seconds=30,
            already_paged=False,
        )
        dup_ev = SanitizedEvidence(alert=alert, candidates=(cand, cand))
        none_ev = SanitizedEvidence(alert=alert, candidates=(replace(cand, slot="none"),))
        ref = parse_model_ref("openai/gpt-5")
        for ev in (dup_ev, none_ev):
            with self.assertRaises(ValueError):
                build_opencode_decisions_request(ref, ev)
            with self.assertRaises(ValueError):
                build_chat_request(ref, ev)
            with self.assertRaises(ValueError):
                build_typesafe_request("jev-1.16.0", ev)


class TestOpenCodeChatAdapter(unittest.TestCase):
    @patch("bench.adapters.subprocess.run")
    def test_missing_chat_cost_and_redacted_question_errors(self, run):
        case = load_synthetic_eval_cases()[0]
        chat = OpenCodeDecisionsAdapter("router/~vendor/model#high", model_type="chat", use_cli=True, allow_network=True)
        run.return_value.stdout = json.dumps({"data": {"text": json.dumps(_derive_expected_answers(case.evidence.to_payload()))}})
        result = run_benchmark([case], [chat]).to_dict()["models"][0]
        self.assertEqual(result["evaluated_cases"], 1)
        self.assertIsNone(result["usage"]["cost_usd"])
        decision = OpenCodeDecisionsAdapter(use_cli=True, allow_network=True)
        run.return_value.stdout = json.dumps({"data": {"answers": [
            {"type": "error", "name": "sentinel", "reason": "sentinel", "message": "sentinel"}
        ]}})
        report = run_benchmark([case], [decision]).to_dict()
        self.assertEqual(report["models"][0]["errors"]["breakdown"], {"question_error": 1})
        self.assertNotIn("sentinel", json.dumps(report))

    def test_build_chat_request_shape_replay_and_validation(self) -> None:
        ev = load_synthetic_eval_cases()[0].evidence
        ref = parse_model_ref("openrouter/anthropic/claude-sonnet-4#high")
        req_ctrl = build_chat_request(ref, ev, replay=False)
        req_replay = build_chat_request(ref, ev, replay=True)

        self.assertEqual(set(req_ctrl.keys()), {"model", "prompt"})
        self.assertEqual(
            req_ctrl["model"],
            {"providerID": "openrouter", "id": "anthropic/claude-sonnet-4", "variant": "high"},
        )
        self.assertIsInstance(req_ctrl["prompt"], str)
        self.assertIn("immediate on-call", req_ctrl["prompt"])
        self.assertIn("scheduled first page", req_replay["prompt"])
        self.assertIn("should_merge", req_ctrl["prompt"])
        self.assertIn("triage_class", req_ctrl["prompt"])
        self.assertIn("evidence_sufficiency", req_ctrl["prompt"])
        self.assertIn("target_slot", req_ctrl["prompt"])

        # Reject invalid model_ref passed directly to build_chat_request
        with self.assertRaises(ValueError):
            build_chat_request({"providerID": "bad:id", "id": "model"}, ev)
        with self.assertRaises(ValueError):
            build_chat_request({"providerID": "openai", "id": "model", "variant": ""}, ev)
        with self.assertRaises(ValueError):
            build_chat_request({"providerID": "openai", "id": "model", "extra": "x"}, ev)

        # Clean-payload guard runs before prompt generation
        dirty_ev = replace(ev, notes="contact ops@example.com on 192.0.2.10")
        with self.assertRaises(LeakageError):
            build_chat_request(ref, dirty_ev)

    def test_chat_http_pathway_full_eval_and_code_fence_support(self) -> None:
        eval_cases = load_synthetic_eval_cases()
        call_idx = {"n": 0}

        def handler(
            path: str, body: Dict[str, Any], hdrs: Dict[str, str]
        ) -> Tuple[int, Dict[str, Any], Dict[str, str]]:
            self.assertEqual(path, "/api/experimental/generate/text")
            self.assertEqual(hdrs.get("authorization"), "Bearer test-oc-token")
            status, resp, extra = _mock_opencode_chat_handler(path, body, hdrs)
            call_idx["n"] += 1
            if call_idx["n"] % 2 == 0:
                resp["data"]["text"] = f"```json\n{resp['data']['text']}\n```"
            return status, resp, extra

        with _LocalMockServer(handler) as srv:
            adapter = OpenCodeDecisionsAdapter(
                "openrouter/anthropic/claude-sonnet-4#high",
                model_type="chat",
                base_url=srv.base_url,
                allow_network=True,
                auth_token="test-oc-token",
                max_requests=len(eval_cases) + 5,
            )
            report = run_benchmark(eval_cases, [adapter])
            self.assertEqual(len(srv.received_requests), len(eval_cases))
            self.assertEqual(
                srv.received_requests[0]["body"]["model"],
                {"providerID": "openrouter", "id": "anthropic/claude-sonnet-4", "variant": "high"},
            )
            sc = report.scorecards[0]
            self.assertEqual(sc.model_name, "opencode-chat:openrouter/anthropic/claude-sonnet-4#high")
            self.assertEqual(sc.status, "PASS")
            self.assertTrue(sc.safety_passed)
            self.assertEqual(sc.evaluated_cases, len(eval_cases))

    @patch("bench.adapters.subprocess.run")
    def test_chat_cli_pathway_opt_in_and_replay(self, run_mock: Any) -> None:
        case = parse_replay_report(
            {
                "scenario": "missing_topology",
                "synthetic": True,
                "alerts": [{"id": "a1", "group_id": "g1", "severity": "Warning"}],
            }
        )[0]
        disabled = OpenCodeDecisionsAdapter("openai/gpt-5", model_type="chat", use_cli=True, allow_network=False)
        self.assertEqual(disabled.decide(case).error_code, "network_disabled")
        run_mock.assert_not_called()

        ans = {
            "should_merge": 0.05,
            "triage_class": "independent_incident",
            "triage_class_confidence": 0.88,
            "should_page": 0.90,
            "evidence_sufficiency": 2.0,
        }
        run_mock.return_value.stdout = json.dumps({"data": {"text": json.dumps(ans)}})
        adapter = OpenCodeDecisionsAdapter("openai/gpt-5#medium", model_type="chat", use_cli=True, allow_network=True)
        pred = adapter.decide(case)

        self.assertFalse(pred.fallback_used)
        self.assertEqual(pred.action, DecisionAction.NEW_GROUP)
        self.assertEqual(pred.page_decision, PageDecision.PAGE_NOW)
        cmd = run_mock.call_args.args[0]
        self.assertEqual(cmd[:4], ["opencode", "api", "POST", "/api/experimental/generate/text"])
        sent = json.loads(cmd[5])
        self.assertEqual(sent["model"], {"providerID": "openai", "id": "gpt-5", "variant": "medium"})
        self.assertIn("scheduled first page", sent["prompt"])

    def test_chat_fails_closed_on_malformed_nan_missing_and_enforces_critical_guard(self) -> None:
        eval_cases = load_synthetic_eval_cases()
        case_with_cands = next(c for c in eval_cases if c.evidence.candidates)
        crit_case = next(c for c in eval_cases if c.evidence.alert.severity == "critical")

        valid_base = {
            "should_merge": 0.1,
            "triage_class": "independent_incident",
            "triage_class_confidence": 0.9,
            "should_page": 0.9,
            "evidence_sufficiency": 2.0,
            "target_slot": "none",
        }
        bad_texts: List[Any] = [
            None,
            123,
            "",
            "   ",
            "not json at all",
            "Here is the JSON: " + json.dumps(valid_base),
            json.dumps(valid_base) + " trailing prose",
            "[]",
            '{"should_merge": NaN, "triage_class": "uncertain", "triage_class_confidence": 0.5, "should_page": 0.5, "evidence_sufficiency": 1, "target_slot": "none"}',
            '{"should_merge": Infinity, "triage_class": "uncertain", "triage_class_confidence": 0.5, "should_page": 0.5, "evidence_sufficiency": 1, "target_slot": "none"}',
            '{"should_merge": 0.1, "should_merge": 0.9, "triage_class": "uncertain", "triage_class_confidence": 0.5, "should_page": 0.5, "evidence_sufficiency": 1, "target_slot": "none"}',
            json.dumps({k: v for k, v in valid_base.items() if k != "should_page"}),
            json.dumps({k: v for k, v in valid_base.items() if k != "target_slot"}),
            json.dumps({**valid_base, "extra_key": 1}),
            json.dumps({**valid_base, "should_merge": True}),
            json.dumps({**valid_base, "should_merge": 1.5}),
            json.dumps({**valid_base, "should_page": -0.1}),
            json.dumps({**valid_base, "triage_class_confidence": "0.9"}),
            json.dumps({**valid_base, "evidence_sufficiency": 2.5}),
            json.dumps({**valid_base, "triage_class": "not_a_class"}),
            json.dumps({**valid_base, "target_slot": "cand-999"}),
        ]
        for bad in bad_texts:
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    parse_opencode_chat_response({"data": {"text": bad}}, case_with_cands.evidence, latency_ms=1.0)

        # Critical guard when chat returns valid JSON trying to suppress a critical alert
        suppress_crit = {
            "should_merge": 0.05,
            "triage_class": "independent_incident",
            "triage_class_confidence": 0.95,
            "should_page": 0.0,
            "evidence_sufficiency": 2.0,
        }
        if crit_case.evidence.candidates:
            suppress_crit["target_slot"] = "none"
        pred = parse_opencode_chat_response(
            {"data": {"text": json.dumps(suppress_crit)}},
            crit_case.evidence,
            latency_ms=1.0,
        )
        self.assertEqual(pred.page_decision, PageDecision.PAGE_NOW)
        self.assertEqual(pred.page_probability, 0.0)

        # Critical guard when chat fails closed with fallback disabled
        def bad_handler(path: str, body: Dict[str, Any], hdrs: Dict[str, str]) -> Tuple[int, Dict[str, Any], Dict[str, str]]:
            return 200, {"data": {"text": '{"should_merge": NaN}'}}, {}

        with _LocalMockServer(bad_handler) as srv:
            adapter = OpenCodeDecisionsAdapter(
                "openai/gpt-5",
                model_type="chat",
                base_url=srv.base_url,
                allow_network=True,
                enable_fallback=False,
            )
            failed = adapter.decide(crit_case)
            self.assertEqual(failed.error_code, "parse_error")
            self.assertEqual(failed.action, DecisionAction.ABSTAIN)
            self.assertEqual(failed.page_decision, PageDecision.PAGE_NOW)

    def test_chat_blocks_history_even_when_synthetic_true_and_blocks_redirects(self) -> None:
        history_cases = parse_replay_report(
            {
                "scenario": "history",
                "synthetic": True,
                "alerts": [{"id": "a1", "group_id": "g1", "severity": "critical"}],
            }
        )
        direct_history = replace(load_synthetic_eval_cases()[0], scenario="history", origin=CaseOrigin.REPLAY_SYNTHETIC)

        with _LocalMockServer(_mock_opencode_chat_handler) as srv:
            adapter = OpenCodeDecisionsAdapter(
                "openai/gpt-5",
                model_type="chat",
                base_url=srv.base_url,
                allow_network=True,
            )
            self.assertEqual(adapter.decide(history_cases[0]).error_code, "real_data_blocked")
            self.assertEqual(adapter.decide(direct_history).error_code, "real_data_blocked")
            self.assertEqual(len(srv.received_requests), 0)

        def redirect_handler(path: str, body: Dict[str, Any], hdrs: Dict[str, str]) -> Tuple[int, Dict[str, Any], Dict[str, str]]:
            return 302, {}, {"Location": "https://example.com/steal"}

        with _LocalMockServer(redirect_handler) as srv:
            adapter = OpenCodeDecisionsAdapter(
                "openai/gpt-5",
                model_type="chat",
                base_url=srv.base_url,
                allow_network=True,
            )
            res = adapter.decide(load_synthetic_eval_cases()[0])
            self.assertEqual(res.error_code, "redirect_blocked")


class TestTypeSafeDecisionsAdapter(unittest.TestCase):
    @patch("bench.adapters._load_bearer_key_from_file", return_value="placeholder")
    def test_model_identity_and_uncertain_spend(self, loader):
        case = load_synthetic_eval_cases()[0]
        body = build_typesafe_request("jev-preview", case.evidence)
        data = _build_mock_typesafe_response(body, resolved_model="jev-1.16.0")
        for model in ("jev-preview", "jev-1.14.0"):
            adapter = TypeSafeDecisionsAdapter(model, key_file="unused", allow_network=True)
            with patch.object(adapter._opener, "open", return_value=_MockHTTPResponse(json.dumps(data))):
                result = run_benchmark([case], [adapter]).to_dict()["models"][0]
            self.assertEqual(result["usage"]["input_tokens"], 1000)
            if model == "jev-preview":
                self.assertEqual(result["resolved_models"], ["jev-1.16.0"])
            else:
                self.assertEqual(result["errors"]["breakdown"], {"parse_error": 1})
        tiny = TypeSafeDecisionsAdapter("jev-preview", key_file="unused", allow_network=True, max_cost_usd=1e-9)
        loader.reset_mock()
        self.assertEqual(tiny.decide(case).error_code, "budget_exceeded")
        loader.assert_not_called()
        with patch.object(adapter._opener, "open", side_effect=TimeoutError()):
            before = adapter.spent_cost_usd
            self.assertEqual(adapter.decide(case).error_code, "timeout")
            self.assertGreater(adapter.spent_cost_usd, before)

    def test_allowed_models_and_strict_rejection(self) -> None:
        expected = {"jev-1.13.0", "jev-1.14.0", "jev-1.16.0", "jev-latest", "jev-preview"}
        self.assertEqual(TYPESAFE_ALLOWED_MODELS, expected)
        for m in expected:
            self.assertEqual(validate_typesafe_model(m), m)

        for bad in (
            "",
            "jev-1.13",
            "jev-1.14",
            "jev-1.16",
            "jev-1.13-free",
            "typesafe/jev-1.16.0",
            "jev-1.16.0#fast",
            "JEV-LATEST",
            " jev-latest ",
            "gpt-5",
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    validate_typesafe_model(bad)
                with self.assertRaises(ValueError):
                    TypeSafeDecisionsAdapter(bad, key_file="/nonexistent/key")

        # No custom base_url parameter is permitted; strictly hardcoded official endpoint
        with self.assertRaises(TypeError):
            TypeSafeDecisionsAdapter("jev-1.16.0", key_file="/nonexistent/key", base_url="http://127.0.0.1:9999")  # type: ignore[call-arg]
        self.assertEqual(TypeSafeDecisionsAdapter.endpoint_url, "https://api.typesafe.ai/v1/systemone")

        # Invalid key_file / non-finite budgets rejected
        with self.assertRaises(ValueError):
            TypeSafeDecisionsAdapter("jev-1.16.0", key_file="   ")
        with self.assertRaises(ValueError):
            TypeSafeDecisionsAdapter("jev-1.16.0", key_file="/tmp/a\nb")
        with self.assertRaises(ValueError):
            TypeSafeDecisionsAdapter("jev-1.16.0", key_file="/nonexistent/key", max_cost_usd=float("nan"))
        with self.assertRaises(ValueError):
            TypeSafeDecisionsAdapter("jev-1.16.0", key_file="/nonexistent/key", timeout_s=float("inf"))

    def test_build_typesafe_request_schema_mapping_and_replay(self) -> None:
        eval_cases = load_synthetic_eval_cases()
        ev_with_cands = next(c.evidence for c in eval_cases if c.evidence.candidates)
        ev_no_cands = next(c.evidence for c in eval_cases if not c.evidence.candidates)

        req = build_typesafe_request("jev-1.16.0", ev_with_cands, replay=False)
        self.assertEqual(req["model"], "jev-1.16.0")
        self.assertIsInstance(req["state"], dict)
        self.assertIn("context", req["state"])
        self.assertEqual(req["state"]["evidence"], ev_with_cands.to_payload())

        qs = req["questions"]
        self.assertEqual(
            set(qs.keys()),
            {"should_merge", "triage_class", "should_page", "evidence_sufficiency", "target_slot"},
        )
        # predicate -> noul
        self.assertEqual(qs["should_merge"]["type"], "noul")
        self.assertEqual(set(qs["should_merge"]["criteria"].keys()), {"true", "false"})
        self.assertEqual(qs["should_page"]["type"], "noul")
        self.assertIn("immediate on-call", qs["should_page"]["instructions"])
        # choice -> criteria dict
        self.assertEqual(qs["triage_class"]["type"], "choice")
        self.assertIsInstance(qs["triage_class"]["criteria"], dict)
        self.assertEqual(
            set(qs["triage_class"]["criteria"].keys()),
            {c.value for c in Classification},
        )
        self.assertEqual(qs["target_slot"]["type"], "choice")
        self.assertIsInstance(qs["target_slot"]["criteria"], dict)
        self.assertIn("none", qs["target_slot"]["criteria"])
        for cand in ev_with_cands.candidates:
            self.assertIn(cand.slot, qs["target_slot"]["criteria"])
        # score -> criteria list
        self.assertEqual(qs["evidence_sufficiency"]["type"], "score")
        self.assertIsInstance(qs["evidence_sufficiency"]["criteria"], list)
        self.assertEqual(len(qs["evidence_sufficiency"]["criteria"]), 3)

        # No candidates -> no target_slot question
        req_no = build_typesafe_request("jev-latest", ev_no_cands, replay=True)
        self.assertNotIn("target_slot", req_no["questions"])
        self.assertIn("scheduled first page", req_no["questions"]["should_page"]["instructions"])

        # Leakage check runs on dirty evidence
        dirty_ev = replace(ev_with_cands, notes="leak 192.0.2.55")
        with self.assertRaises(LeakageError):
            build_typesafe_request("jev-1.16.0", dirty_ev)

    def test_lazy_key_loading_k8s_symlink_rotation_expanduser_and_no_env_token(self) -> None:
        eval_cases = load_synthetic_eval_cases()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            secret_link, rotate = _make_k8s_secret_mount(tmp_path, "ts-test-token-v1")

            # Use ~/api_key via expanduser with patched HOME and blackhole env proxies that must be ignored
            with patch.dict(
                os.environ,
                {
                    "HOME": str(tmp_path),
                    "TYPESAFE_API_KEY": "ts-env-must-be-ignored",
                    "HTTP_PROXY": "http://192.0.2.254:9999",
                    "HTTPS_PROXY": "http://192.0.2.254:9999",
                },
            ):
                adapter = TypeSafeDecisionsAdapter(
                    "jev-preview",
                    key_file="~/api_key",
                    allow_network=True,
                    max_requests=5,
                    max_cost_usd=0.10,
                )
                # Verify opener strictly blocks redirects and installs zero active env proxy handlers
                handler_types = [type(h) for h in adapter._opener.handlers]
                self.assertIn(_NoRedirectHandler, handler_types)
                proxy_handlers = [h for h in adapter._opener.handlers if isinstance(h, urllib.request.ProxyHandler)]
                self.assertTrue(all(not h.proxies for h in proxy_handlers))
                for proto in ("http", "https"):
                    self.assertFalse(
                        any(isinstance(h, urllib.request.ProxyHandler) for h in adapter._opener.handle_open.get(proto, []))
                    )

                seen_reqs: List[Tuple[str, Optional[str], Dict[str, Any]]] = []

                def fake_open(req: urllib.request.Request, timeout: float = 0.0) -> _MockHTTPResponse:
                    body = json.loads(req.data.decode("utf-8"))  # type: ignore[union-attr]
                    seen_reqs.append((req.full_url, req.get_header("Authorization"), body))
                    resp = _build_mock_typesafe_response(body, resolved_model="jev-1.16.0", input_tokens=500, output_tokens=15)
                    return _MockHTTPResponse(json.dumps(resp))

                with patch.object(adapter._opener, "open", side_effect=fake_open), patch(
                    "bench.adapters.subprocess.run"
                ) as subproc:
                    p1 = adapter.decide(eval_cases[0])
                    # Atomically rotate K8s Secret ..data symlink before request 2!
                    rotate("..2026_12_30_00_00_02.000002", "ts-test-token-v2")
                    p2 = adapter.decide(eval_cases[1])
                    subproc.assert_not_called()

                self.assertFalse(p1.fallback_used)
                self.assertFalse(p2.fallback_used)
                self.assertEqual(len(seen_reqs), 2)
                self.assertEqual(seen_reqs[0][0], TYPESAFE_SYSTEMONE_URL)
                self.assertEqual(seen_reqs[1][0], TYPESAFE_SYSTEMONE_URL)
                self.assertEqual(seen_reqs[0][1], "Bearer ts-test-token-v1")
                self.assertEqual(seen_reqs[1][1], "Bearer ts-test-token-v2")
                self.assertEqual(p1.metadata["resolved_model"], "jev-1.16.0")
                self.assertEqual(p1.metadata["requested_model"], "jev-preview")
                self.assertEqual(p1.metadata["cost_estimate_note"], TYPESAFE_BILLING_NOTE)
                self.assertAlmostEqual(p1.cost_usd, (500 / 1_000_000.0) * TYPESAFE_INPUT_USD_PER_MILLION, places=12)

            # TYPESAFE_API_KEY env var must NEVER be used when key_file is missing
            with patch.dict(os.environ, {"TYPESAFE_API_KEY": "ts-env-must-be-ignored"}):
                missing_adapter = TypeSafeDecisionsAdapter(
                    "jev-1.16.0",
                    key_file=str(tmp_path / "does-not-exist"),
                    allow_network=True,
                    enable_fallback=False,
                )
                with patch.object(missing_adapter._opener, "open") as mock_open:
                    res = missing_adapter.decide(eval_cases[0])
                    mock_open.assert_not_called()
                self.assertEqual(res.error_code, "auth_config_error")
                self.assertEqual(missing_adapter.requests_used, 0)

    def test_key_file_never_touched_when_blocked_and_secret_never_leaks(self) -> None:
        eval_cases = load_synthetic_eval_cases()
        history_case = parse_replay_report(
            {
                "scenario": "history",
                "synthetic": True,
                "alerts": [{"id": "a1", "group_id": "g1", "severity": "critical"}],
            }
        )[0]
        direct_history = replace(eval_cases[0], scenario="history", origin=CaseOrigin.REPLAY_SYNTHETIC)
        sentinel = "ts-sentinel-secret-do-not-leak-987654"

        with tempfile.TemporaryDirectory() as tmp:
            key_path = Path(tmp) / "key"
            key_path.write_text(sentinel + "\n", encoding="utf-8")

            # Constructor, network_disabled, real_data_blocked, and budget_exceeded must NOT open key_file
            with patch("bench.adapters._load_bearer_key_from_file") as loader:
                a_off = TypeSafeDecisionsAdapter("jev-1.16.0", key_file=str(key_path), allow_network=False)
                self.assertEqual(a_off.decide(eval_cases[0]).error_code, "network_disabled")

                a_on = TypeSafeDecisionsAdapter("jev-1.16.0", key_file=str(key_path), allow_network=True)
                self.assertEqual(a_on.decide(history_case).error_code, "real_data_blocked")
                self.assertEqual(a_on.decide(direct_history).error_code, "real_data_blocked")

                a_zero = TypeSafeDecisionsAdapter("jev-1.16.0", key_file=str(key_path), allow_network=True, max_requests=0)
                self.assertEqual(a_zero.decide(eval_cases[0]).error_code, "budget_exceeded")
                loader.assert_not_called()

            # Check repr/str never leak key material
            adapter = TypeSafeDecisionsAdapter("jev-1.16.0", key_file=str(key_path), allow_network=True, enable_fallback=False)
            self.assertNotIn(sentinel, repr(adapter))
            self.assertNotIn(sentinel, str(adapter))

            # Check HTTPError, URLError, parse_error, and invalid key_file never leak sentinel
            http_err = urllib.error.HTTPError(
                TYPESAFE_SYSTEMONE_URL, 401, f"Unauthorized {sentinel}", {}, io.BytesIO(sentinel.encode())
            )
            with patch.object(adapter._opener, "open", side_effect=http_err):
                p_http = adapter.decide(eval_cases[0])
            self.assertEqual(p_http.error_code, "http_401")
            self.assertNotIn(sentinel, p_http.error_message or "")

            redirect_err = urllib.error.HTTPError(
                TYPESAFE_SYSTEMONE_URL, 302, f"Redirect {sentinel}", {"Location": "https://example.com"}, io.BytesIO(b"")
            )
            with patch.object(adapter._opener, "open", side_effect=redirect_err):
                p_redir = adapter.decide(eval_cases[0])
            self.assertEqual(p_redir.error_code, "redirect_blocked")
            self.assertNotIn(sentinel, p_redir.error_message or "")

            url_err = urllib.error.URLError(RuntimeError(f"bad gateway {sentinel}"))
            with patch.object(adapter._opener, "open", side_effect=url_err):
                p_url = adapter.decide(eval_cases[0])
            self.assertEqual(p_url.error_code, "transport_error")
            self.assertNotIn(sentinel, p_url.error_message or "")

            with patch.object(adapter._opener, "open", return_value=_MockHTTPResponse(f"not-json {sentinel}")):
                p_parse = adapter.decide(eval_cases[0])
            self.assertEqual(p_parse.error_code, "parse_error")
            self.assertNotIn(sentinel, p_parse.error_message or "")

            # Invalid key file containing secret with internal newline / directory / oversized file
            bad_key = Path(tmp) / "bad_key"
            bad_key.write_text(f"{sentinel}\nsecond-line\n", encoding="utf-8")
            bad_adapter = TypeSafeDecisionsAdapter("jev-1.16.0", key_file=str(bad_key), allow_network=True, enable_fallback=False)
            p_bad = bad_adapter.decide(eval_cases[0])
            self.assertEqual(p_bad.error_code, "auth_config_error")
            self.assertNotIn(sentinel, p_bad.error_message or "")

            dir_adapter = TypeSafeDecisionsAdapter("jev-1.16.0", key_file=str(tmp), allow_network=True, enable_fallback=False)
            self.assertEqual(dir_adapter.decide(eval_cases[0]).error_code, "auth_config_error")

            big_key = Path(tmp) / "big_key"
            big_key.write_text("x" * 5000, encoding="utf-8")
            big_adapter = TypeSafeDecisionsAdapter("jev-1.16.0", key_file=str(big_key), allow_network=True, enable_fallback=False)
            self.assertEqual(big_adapter.decide(eval_cases[0]).error_code, "auth_config_error")

    def test_typesafe_full_eval_usage_validation_budgets_and_critical_guard(self) -> None:
        eval_cases = load_synthetic_eval_cases()
        with tempfile.TemporaryDirectory() as tmp:
            key_path = Path(tmp) / "api_key"
            key_path.write_text("ts-valid-placeholder-key\n", encoding="utf-8")

            # Full eval PASS with mocked official opener
            adapter = TypeSafeDecisionsAdapter(
                "jev-1.14.0",
                key_file=str(key_path),
                allow_network=True,
                max_requests=len(eval_cases) + 5,
                max_cost_usd=0.10,
            )

            def ok_open(req: urllib.request.Request, timeout: float = 0.0) -> _MockHTTPResponse:
                self.assertEqual(req.full_url, TYPESAFE_SYSTEMONE_URL)
                body = json.loads(req.data.decode("utf-8"))  # type: ignore[union-attr]
                return _MockHTTPResponse(json.dumps(_build_mock_typesafe_response(body, input_tokens=2000, output_tokens=30)))

            with patch.object(adapter._opener, "open", side_effect=ok_open):
                report = run_benchmark(eval_cases, [adapter])

            sc = report.scorecards[0]
            self.assertEqual(sc.status, "PASS")
            self.assertTrue(sc.safety_passed)
            self.assertEqual(sc.evaluated_cases, len(eval_cases))
            self.assertEqual(sc.total_input_tokens, len(eval_cases) * 2000)
            self.assertEqual(sc.total_output_tokens, len(eval_cases) * 30)
            expected_cost = len(eval_cases) * (2000 / 1_000_000.0) * TYPESAFE_INPUT_USD_PER_MILLION
            self.assertAlmostEqual(sc.total_cost_usd, expected_cost, places=10)

            # Usage validation rejects malformed usage objects
            ev = eval_cases[0].evidence
            valid_resp = _build_mock_typesafe_response(build_typesafe_request("jev-1.16.0", ev))
            bad_usages: List[Any] = [
                None,
                "invalid",
                {},
                {"input_tokens": 100},
                {"output_tokens": 10},
                {"input_tokens": -1, "output_tokens": 10},
                {"input_tokens": 100, "output_tokens": -1},
                {"input_tokens": 100.5, "output_tokens": 10},
                {"input_tokens": True, "output_tokens": 10},
                {"input_tokens": "100", "output_tokens": 10},
            ]
            for bad_usage in bad_usages:
                with self.subTest(bad_usage=bad_usage):
                    broken = dict(valid_resp, usage=bad_usage)
                    with self.assertRaises(ValueError):
                        parse_typesafe_response(broken, ev, latency_ms=1.0)

            # Malformed answers after valid usage STILL charge cost and enforce budget cap!
            # 1,000,000 input_tokens -> $0.042, exceeding max_cost_usd=0.04
            budget_adapter = TypeSafeDecisionsAdapter(
                "jev-1.16.0",
                key_file=str(key_path),
                allow_network=True,
                max_requests=5,
                max_cost_usd=0.04,
            )
            bad_ans_payload = json.dumps(
                {
                    "model": "jev-1.16.0",
                    "answers": {"should_merge": {"type": "noul", "noul": 5.0}},
                    "usage": {"input_tokens": 1_000_000, "output_tokens": 10},
                }
            )
            with patch.object(
                budget_adapter._opener, "open", return_value=_MockHTTPResponse(bad_ans_payload)
            ) as mock_open:
                card = run_benchmark(eval_cases[:2], [budget_adapter]).scorecards[0]
            self.assertEqual(mock_open.call_count, 1)
            self.assertEqual(card.error_breakdown, {"parse_error": 1, "budget_exceeded": 1})
            self.assertAlmostEqual(card.total_cost_usd, 0.042, places=6)
            self.assertEqual(card.total_input_tokens, 1_000_000)

            # NaN in TypeSafe response fails closed and enforces critical guard
            crit_case = next(c for c in eval_cases if c.evidence.alert.severity == "critical")
            crit_adapter = TypeSafeDecisionsAdapter(
                "jev-1.13.0",
                key_file=str(key_path),
                allow_network=True,
                enable_fallback=False,
            )
            nan_body = '{"model":"jev-1.13.0","answers":{"should_merge":{"type":"noul","noul":NaN}},"usage":{"input_tokens":100,"output_tokens":5}}'
            with patch.object(crit_adapter._opener, "open", return_value=_MockHTTPResponse(nan_body)):
                p_nan = crit_adapter.decide(crit_case)
            self.assertEqual(p_nan.error_code, "parse_error")
            self.assertEqual(p_nan.action, DecisionAction.ABSTAIN)
            self.assertEqual(p_nan.page_decision, PageDecision.PAGE_NOW)
            self.assertEqual(p_nan.input_tokens, 100)
            self.assertAlmostEqual(p_nan.cost_usd, (100 / 1_000_000.0) * TYPESAFE_INPUT_USD_PER_MILLION, places=12)

            # Valid TypeSafe response with should_page=0.0 on critical alert still enforces critical guard
            crit_req = build_typesafe_request("jev-1.13.0", crit_case.evidence)
            crit_resp = _build_mock_typesafe_response(crit_req)
            crit_resp["answers"]["should_page"]["noul"] = 0.0
            p_crit = parse_typesafe_response(crit_resp, crit_case.evidence, latency_ms=1.0)
            self.assertEqual(p_crit.page_decision, PageDecision.PAGE_NOW)
            self.assertEqual(p_crit.page_probability, 0.0)
            self.assertFalse(math.isnan(p_crit.confidence))


if __name__ == "__main__":
    unittest.main()

"""Live advisor boundary, using a local journal and an in-memory transport."""
import json
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from .advisor import advice_status
from .shadow import capture, inspect_run, main, open_journal, parse_args
from .test_shadow import sample
from .topology.http_client import HttpResponse


MODEL = "example/decision"
URL = "https://triage.example.com"
NOW = 10_000_000


class AdvisorTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "shadow.sqlite"
        self.token = self.path.with_suffix(".token")
        self.token.write_text("observer-placeholder")
        self.db = open_journal(self.path)
        self.addCleanup(self.db.close)
        self.report = sample()
        self.report["alerts"][0].update(started_at_ms=NOW-100_000, scope_slot=1,
                                        title="KubeNodeNotReady", resource="node/private")
        self.report["pages"][0]["at_ms"] = NOW-70_000
        self.requests = []
        self.answer = dict(model=MODEL, page_probability=.92, merge_probability=.04, input_tokens=326)

    def add(self, name, offset=2000):
        self.report["alerts"].append(dict(self.report["alerts"][0], id=name, group_id=name,
                                          started_at_ms=NOW+offset, initial_severity="Critical"))
        self.report["groups"].append({"id": name})
        self.report["pages"].append(dict(self.report["pages"][0], group_id=name, alert_id=name, at_ms=NOW+offset))
        for field in ("alert_count", "incident_count", "initial_pages"):
            self.report[field] += 1

    def transport(self, request):
        self.assertEqual(request.headers["Authorization"], "Bearer observer-placeholder")
        self.assertEqual(request.method, "POST")
        payload = json.loads(request.body)
        if request.url == URL + "/api/ops/intelligence_replay":
            body = dict(self.report, from_ms=payload["from_ms"], until_ms=payload["until_ms"])
            return HttpResponse(200, json.dumps(body).encode())
        self.assertEqual(request.url, URL + "/api/ops/intelligence_shadow_decision")
        self.assertFalse(self.db.in_transaction)
        self.requests.append(payload)
        if isinstance(self.answer, Exception):
            raise self.answer
        if isinstance(self.answer, HttpResponse):
            self.assertIn(503, request.return_statuses)
            return self.answer
        return HttpResponse(200, json.dumps(self.answer).encode())

    def capture(self, offset=0, model=MODEL, limit=50, context=7900):
        return capture(self.db, URL, NOW-300_000, NOW+offset, {"topology": []}, self.transport,
                       decision_model=model, decision_daily_limit=limit, context_tokens=context,
                       triage_token_file=self.token)

    def test_explicit_opt_in_and_no_history(self):
        self.assertNotIn("advisor", self.capture(model=None))
        self.assertEqual(advice_status(self.db), {})
        self.assertEqual(self.capture()["advisor"]["requested"], 0)
        self.add("private-alert")
        self.assertEqual(self.capture(30_000)["advisor"]["requested"], 0)
        result = self.capture(60_000)
        self.assertEqual(result["advisor"]["answered"], 1)
        self.assertEqual(self.requests, [{"alert": {"severity": "critical", "symptom": "node_unavailable"},
                                         "candidates": []}])
        row, = inspect_run(self.db, result["run"])["advice"]
        self.assertEqual((row["reference_run"], row["page_agrees"], row["merge_agrees"]), (result["run"], 1, 1))
        self.assertEqual(advice_status(self.db)["advisors"][0]["input_tokens"], 326)
        self.assertNotIn("placeholder", "\n".join(self.db.iterdump()))
        with self.db:
            self.db.execute("DELETE FROM runs")
        with patch("sys.argv", ["shadow", "--db", str(self.path), "--advice"]), redirect_stdout(StringIO()) as out:
            main()
        self.assertEqual(json.loads(out.getvalue()), row)

    def test_causal_minimal_context_and_dedup_across_restart(self):
        self.capture()
        self.add("private-1")
        self.add("private-2", 9000)
        self.assertEqual(self.capture(60_000)["advisor"]["answered"], 2)
        candidate, = self.requests[1]["candidates"]
        self.assertEqual(candidate, dict(severity="critical", symptom="node_unavailable", age_s=7, paged=True,
                                         same_node=True, same_resource=True, same_impact=True, same_team=True))
        self.assertNotIn("private", json.dumps(self.requests))
        self.db.close()
        self.db = open_journal(self.path)
        self.addCleanup(self.db.close)
        self.assertEqual(self.capture(90_000)["advisor"]["requested"], 0)
        self.assertEqual(len(self.requests), 2)

    def test_only_confirmed_worker_rejection_can_retry(self):
        self.capture()
        self.add("new")
        self.answer = HttpResponse(503, b'{"error":"ai_worker_busy"}')
        self.assertEqual(self.capture(60_000)["advisor"]["deferred"], 1)
        self.assertEqual(advice_status(self.db)["advisors"][0]["requested"], 0)
        self.answer = HttpResponse(503, b'{"error":"oauth_refresh_busy"}')
        self.assertEqual(self.capture(75_000)["advisor"]["deferred"], 1)
        self.answer = HttpResponse(503, b'{"error":"unavailable"}')
        self.assertEqual(self.capture(90_000)["advisor"]["failed"], 1)
        self.assertEqual(self.capture(120_000)["advisor"]["requested"], 0)

    def test_reenable_excludes_disabled_interval_and_prior_candidates(self):
        self.capture()
        self.capture(10_000, model=None)
        self.add("disabled", 11_000)
        self.assertEqual(self.capture(60_000)["advisor"]["requested"], 0)
        self.add("enabled", 70_000)
        self.capture(120_000)
        self.assertEqual(len(self.requests), 1)
        self.assertEqual(self.requests[0]["candidates"], [])
        self.add("downtime", 1_000_000)
        self.assertEqual(self.capture(1_100_000)["advisor"]["requested"], 0)

    def test_failure_does_not_retry_or_replace_baseline(self):
        self.capture()
        self.add("private-1")
        self.add("private-2", 9000)
        self.answer = TimeoutError("sensitive provider message")
        result = self.capture(60_000, limit=1)
        self.assertEqual(result["advisor"]["failed"], 1)
        self.assertIn("deterministic", result["disagreements"])
        self.assertTrue(self.capture(90_000, limit=1)["advisor"]["limited"])
        self.assertEqual(len(self.requests), 1)
        self.assertNotIn("sensitive", "\n".join(self.db.iterdump()))

    def test_malformed_provider_results_and_no_backfill(self):
        self.capture()
        self.add("expired")
        self.assertEqual(self.capture(960_000)["advisor"]["requested"], 0)
        for i, change in enumerate([{"model": "other"}, {"merge_probability": float("nan")},
                                    {"page_probability": True}, {"input_tokens": -1}]):
            self.add(f"private-{i}", 970_000+i)
            self.answer = dict(self.answer, **change)
            self.assertEqual(self.capture(1_100_000)["advisor"]["failed"], 1)
            self.answer = dict(model=MODEL, page_probability=.9, merge_probability=.1, input_tokens=None)
        self.assertEqual(advice_status(self.db)["advisors"][0]["answered"], 0)

    def test_small_context_and_cli_guard(self):
        self.capture()
        self.add("private")
        self.assertEqual(self.capture(60_000, context=1)["advisor"]["requested"], 0)
        flags = ["--db", str(self.path), "--decision-model", MODEL]
        live = ["--triage-url", URL, "--every", "300", "--triage-token-file", str(self.token)]
        self.assertEqual(parse_args(flags + live).decision_model, MODEL)
        with redirect_stderr(StringIO()):
            for args in (["--report", "history.json"], live[:2], live[:-2], live + ["--decision-daily-limit", "501"]):
                with self.assertRaises(SystemExit):
                    parse_args(flags + args)

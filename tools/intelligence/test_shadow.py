import json
import os
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from .bench.models import PageDecision
from .bench.replay import parse_replay_report
from .shadow import capture, inspect_run, observe, open_journal
from .topology.http_client import HttpResponse


def sample():
    return {
        "scenario": "history", "from_ms": 0, "until_ms": 100_000, "truncated": False,
        "alert_count": 1, "incident_count": 1, "initial_pages": 1, "repeat_pages": 0,
        "alerts": [{"id": "a", "group_id": "a", "started_at_ms": 10_000, "active": True,
                    "severity": "High", "initial_severity": "Warning", "title": "Private text",
                    "resource": "private-resource", "node": "private-node"}],
        "groups": [{"id": "a"}],
        "pages": [{"alert_id": "a", "group_id": "a", "at_ms": 40_000, "severity": "High",
                   "repeat": False, "reason": "Initial response window elapsed"}],
    }


class ShadowTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "shadow.db"
        self.db = open_journal(self.path)
        self.addCleanup(self.db.close)

    def test_idempotent_private_journal_and_review_history(self):
        report = sample()
        first = observe(self.db, report)
        report["until_ms"] += 5000
        self.assertEqual(observe(self.db, report), first)
        self.assertEqual(observe(self.db, report, "refreshed-ttl"), first)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        inspect_run(self.db, first["run"], ("a", "missed_link"))
        detail = inspect_run(self.db, first["run"], ("a", "withdraw"))
        self.assertEqual([x["verdict"] for x in detail["reviews"]], ["missed_link", "withdraw"])
        self.assertNotIn("private", json.dumps(detail).lower())
        with self.assertRaises(ValueError):
            inspect_run(self.db, first["run"], ("other", "agree"))
        with self.assertRaises(ValueError):
            observe(self.db, {**report, "truncated": True})
        self.assertEqual(self.db.execute("SELECT COUNT(*) FROM runs").fetchone()[0], 1)
        report["alerts"][0]["node"] = "moved"
        self.assertNotEqual(observe(self.db, report)["run"], first["run"])

    def test_pending_symptoms_stay_separate_until_cause_arrives(self):
        report = sample()
        alert = report["alerts"][0]
        report["alerts"] = [dict(alert, id=name, started_at_ms=start)
                            for name, start in (("x", 9960), ("y", 9960), ("a", 10000), ("z", 10100))]
        report["alert_count"] = 4
        report["timeline"] = [dict(kind="grouped", alert_id=name, group_id="a", at_ms=10000,
                                   severity="Warning") for name in ("x", "y")]
        summary = observe(self.db, report)
        self.assertEqual((summary["compared"], summary["skipped"]), (1, 3))
        later, = parse_replay_report(report)
        self.assertEqual(len(later.evidence.candidates), 1)
        self.assertEqual(later.truth.expected_target_slot, "cand_0")

    def test_context_limit_is_part_of_journal_identity(self):
        report = sample()
        original = observe(self.db, report)
        limited = observe(self.db, report, context_tokens=1)
        self.assertNotEqual(original["run"], limited["run"])
        self.assertEqual(limited["compared"], 0)
        self.assertEqual(limited["context"]["too_large"], 1)
        full = observe(self.db, report, context_tokens=7900)
        self.assertEqual(full["compared"], 1)
        self.assertEqual(observe(self.db, report, context_tokens=7900), full)

    def test_declines_foreign_db(self):
        path = self.path.with_name("another.db")
        db = sqlite3.connect(path)
        db.execute("CREATE TABLE unrelated (id INTEGER)")
        db.close()
        path.chmod(0o600)
        with self.assertRaises(ValueError):
            open_journal(path)

    def test_readonly_and_retention(self):
        other = self.path.with_name("missing.db")
        with self.assertRaises(FileNotFoundError):
            open_journal(other, readonly=True)
        self.assertFalse(other.exists())
        run = observe(self.db, sample())["run"]
        inspect_run(self.db, run, ("a", "agree"))
        with patch("tools.intelligence.observations.JOURNAL_BUDGET", 1):
            with self.assertRaisesRegex(ValueError, "budget exhausted"):
                observe(self.db, sample(), context_tokens=10)
        ro = open_journal(self.path, readonly=True)
        self.addCleanup(ro.close)
        self.assertEqual(inspect_run(ro, run)["reviews"][0]["verdict"], "agree")
        with self.assertRaises(sqlite3.OperationalError):
            inspect_run(ro, run, ("a", "withdraw"))

    def test_first_severity_and_mixed_group_deadline(self):
        report = sample()
        report["alerts"].append(dict(report["alerts"][0], id="b", started_at_ms=35_000, initial_severity="High"))
        first, second = parse_replay_report(report)
        self.assertEqual(first.evidence.alert.severity, "warning")
        self.assertEqual(second.evidence.candidates[0].severity, "warning")
        self.assertEqual(first.truth.expected_page, PageDecision.PAGE_NOW)
        self.assertEqual(second.truth.expected_page, PageDecision.SUPPRESS_OR_DIGEST)
        report["alerts"][1].update(group_id="b", suggested_group_id="a")
        report["pages"][0].update(group_id="b", alert_id="b")
        self.assertEqual(parse_replay_report(report)[1].truth.expected_page, PageDecision.PAGE_NOW)

    @patch.dict(os.environ, {"TRIAGE_API_TOKEN": "placeholder"})
    def test_single_operation_and_window_edges(self):
        report = sample()
        report.update(from_ms=200_000, until_ms=2_100_000, alert_count=3)
        report["alerts"] = [dict(report["alerts"][0], id=str(i), started_at_ms=t)
                            for i, t in enumerate([1_999_999, 2_000_000, 2_070_001])]
        def transport(req):
            self.assertEqual(req.method, "POST")
            self.assertEqual(req.url, "https://triage.example.com/api/ops/intelligence_replay")
            body = json.loads(req.body)
            self.assertEqual((body["from_ms"], body["until_ms"]), (200_000, 2_100_000))
            return HttpResponse(200, json.dumps(report).encode())
        result = capture(self.db, "https://triage.example.com", 2_000_000, 2_100_000, {"topology": []}, transport)
        self.assertEqual(result["compared"], 1)
        self.assertEqual(result["skipped"], 2)

    @unittest.skipUnless(os.getenv("TRIAGE_REPLAY_BIN"), "Set TRIAGE_REPLAY_BIN to run Blood integration")
    def test_blood_cli(self):
        for scenario, count in (("node_loss", 1), ("missing_topology", 39), ("impact_change", 2), ("independent_critical", 2)):
            report = json.loads(subprocess.check_output([os.environ["TRIAGE_REPLAY_BIN"], "--replay", scenario], timeout=10))
            result = observe(self.db, report)
            self.assertEqual(result["initial_pages"] + result["repeat_pages"], count)
            if scenario == "missing_topology":
                self.assertEqual(result["compared"], 41)
                self.assertEqual(result["group_disagreements"]["deterministic"], 29)
                self.assertEqual(result["page_disagreements"]["deterministic"], 39)
            cases = parse_replay_report(report, max_candidates=64)
            self.assertEqual(sum(c.truth.expected_page == PageDecision.PAGE_NOW for c in cases), count)

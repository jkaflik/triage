"""Model settings and input limits; no network calls."""

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from bench import cli
from bench.context import ContextBudget, estimate
from bench.datasets import load_stress_cases
from bench.replay import parse_replay_report_with_meta


class ContextTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "settings.json"
        self.settings = {"model": "custom/a/b#high", "model_type": "chat", "context_tokens": 7900}
        self.report = {"alerts": [
            dict(id=k, group_id=g, started_at_ms=i * 1000)
            for i, (k, g) in enumerate(zip("abcde", "abcae"))
        ]}

    def test_exact_limit_includes_questions_and_never_rewrites_a_control(self):
        evidence = load_stress_cases()[0].evidence
        args = cli.build_parser().parse_args(["--opencode-model", "custom/a/b", "--context-tokens", "7900"])
        budget = cli.configure_models(args)
        size = estimate(budget.builders[0](evidence))
        self.assertGreater(size, estimate(evidence.to_payload()))
        self.assertIs(ContextBudget(size, budget.builders).fit(evidence), evidence)
        self.assertIsNone(ContextBudget(size - 1, budget.builders).fit(evidence))

    def test_trim_uses_recency_not_reference_and_keeps_causal_prefix(self):
        budget = ContextBudget(400)
        cases, meta = parse_replay_report_with_meta(self.report, budget=budget)
        self.assertEqual(meta.alert_indices, (0, 1, 2, 4))
        self.assertEqual(meta.skipped_truncated, 1)
        self.assertEqual(cases[-1].evidence.candidates[0].slot, "cand_0")
        self.assertTrue(all(estimate(c.evidence.to_payload()) <= budget.limit for c in cases))
        self.assertEqual(budget.candidates_removed, 5)
        self.report["alerts"][3].update(group_id="d", suggested_group_id="a")
        _, meta = parse_replay_report_with_meta(self.report, budget=ContextBudget(400))
        self.assertEqual(meta.skipped_truncated, 1)

    def test_context_skip_prevents_pass(self):
        self.path.write_text(json.dumps(self.report))
        with contextlib.redirect_stdout(io.StringIO()) as out:
            code = cli.main(["--baselines", "deterministic", "--replay-report", str(self.path),
                             "--context-tokens", "400", "--format", "json", "--strict-safety"])
        report = json.loads(out.getvalue())
        self.assertEqual(code, 2)
        self.assertEqual(report["dataset"]["skipped_arrivals"], 1)
        self.assertEqual(report["dataset"]["context"]["trimmed_alerts"], 3)
        self.assertNotEqual(report["models"][0]["status"], "PASS")

    def test_only_active_node_fault_has_priority_under_trimming(self):
        report = {"alerts": [
            dict(id=k, group_id=g, scope_slot=1, started_at_ms=i * 1000)
            for i, (k, g) in enumerate(zip("abcd", "aabc"))
        ]}
        report["alerts"][0].update(title="KubeNodeNotReady", resource="node/worker-a")
        for cleared, expected_slot in ((False, "cand_0"), (True, "cand_1")):
            if cleared:
                report["timeline"] = [dict(kind="clear", at_ms=2500, group_id="a", alert_id="a", severity="Warning")]
            cases, _ = parse_replay_report_with_meta(report, budget=ContextBudget(400))
            self.assertEqual([c.slot for c in cases[-1].evidence.candidates], [expected_slot])

    def test_external_model_requires_explicit_synthetic_scenario(self):
        for scenario in ("history", "History", "", "unexpected"):
            cases, _ = parse_replay_report_with_meta(dict(self.report, scenario=scenario, synthetic=True))
            self.assertFalse(any(c.allow_remote_provider for c in cases))

    @patch("bench.adapters.subprocess.run")
    def test_settings_are_data_only(self, run):
        self.path.write_text(json.dumps(self.settings))
        for transport in ([], ["--opencode-cli"]):
            with contextlib.redirect_stdout(io.StringIO()) as out:
                cli.main(["--settings", str(self.path), "--baselines", "none", *transport, "--format", "json"])
            report = json.loads(out.getvalue())
            self.assertIn(self.settings["model"], report["models"][0]["model_name"])
            self.assertEqual(report["dataset"]["context"]["limit_tokens"], 7900)
            self.assertEqual(report["models"][0]["errors"]["count"], 20)
        run.assert_not_called()
        args = cli.build_parser().parse_args(["--settings", str(self.path)])
        budget = cli.configure_models(args)
        request = budget.builders[0](load_stress_cases()[0].evidence)
        self.assertEqual(request["model"], {"providerID": "custom", "id": "a/b", "variant": "high"})
        self.assertIn("prompt", request)

    @patch("bench.adapters.subprocess.run")
    def test_invalid_or_tiny_settings_never_send(self, run):
        for override in ({"context_tokens": n} for n in (False, 1, 0, 1.5, 32001, "7900")):
            self.assert_rejected(override)
        for override in ({"allow_network": True}, {"key_file": "forbidden"}, {"model": "missing-provider"},
                         {"model_type": "unknown"}, {"model": []}):
            self.assert_rejected(override)
        self.assert_rejected({}, "--context-tokens", "8000")
        run.assert_not_called()

    def assert_rejected(self, override, *flags):
        self.path.write_text(json.dumps({**self.settings, **override}))
        with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as exc:
            cli.main(["--settings", str(self.path), "--opencode-cli", "--allow-network", *flags])
        self.assertEqual(exc.exception.code, 2)

    @patch.dict("os.environ", {"TRIAGE_TYPESAFE_KEY_FILE": "unused"})
    def test_secret_path_alone_does_not_enable_provider(self):
        with contextlib.redirect_stderr(io.StringIO()) as err, self.assertRaises(SystemExit):
            cli.main(["--typesafe-model", "unknown-model", "--context-tokens", "7900"])
        self.assertNotIn("unknown-model", err.getvalue())
        with contextlib.redirect_stdout(io.StringIO()) as out:
            cli.main(["--format", "json"])
        self.assertEqual(len(json.loads(out.getvalue())["models"]), 2)
        with contextlib.redirect_stdout(io.StringIO()) as out:
            cli.main(["--typesafe-model", "jev-1.16.0", "--context-tokens", "7900",
                      "--baselines", "none", "--format", "json"])
        report = json.loads(out.getvalue())
        self.assertEqual(report["models"][0]["errors"]["count"], 20)
        self.assertNotIn("unused", out.getvalue())

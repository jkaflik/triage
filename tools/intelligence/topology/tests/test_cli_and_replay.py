"""End-to-end CLI and intelligence_replay integration tests (zero network calls)."""

from __future__ import annotations

import io
import json
import os
import stat
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

_INTELLIGENCE_DIR = str(Path(__file__).resolve().parent.parent.parent)
if _INTELLIGENCE_DIR not in sys.path:
    sys.path.insert(0, _INTELLIGENCE_DIR)

from unittest import mock

from topology.cli import main
from topology.http_client import HttpClientError, HttpRequest, HttpResponse
from topology.models import MAX_WINDOW_MS

FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"
PROM_FIXTURE = FIXTURES_DIR / "prom_node_outage.json"
K8S_FIXTURE = FIXTURES_DIR / "k8s_snapshot.json"


class TestCliAndReplay(unittest.TestCase):
    def test_rolling_kubernetes_history_closes_old_edges_and_keeps_gaps(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            output = Path(tmpdir) / "history.json"
            fixture = Path(tmpdir) / "snapshot.json"
            snapshot = json.loads(K8S_FIXTURE.read_text())
            pod = snapshot["pods"][0]
            def capture(at, *extra):
                fixture.write_text(json.dumps(snapshot))
                return self._run_cli([
                    "discover", "--mode", "k8s", "--k8s-fixture", str(fixture), "--out", str(output),
                    "--source-id", "default", "--cluster", "example", "--history-minutes", "3",
                    "--snapshot-ttl-ms", "60000", "--observed-at-ms", str(at), *extra,
                ])[0]
            def placements():
                return [(e["node"], e["from_ms"], e["until_ms"]) for e in json.loads(output.read_text())["topology"]
                        if e["name"] == pod["metadata"]["name"]]
            self.assertEqual(capture(0), 0)
            self.assertEqual(capture(30_000), 0)
            self.assertEqual(placements(), [("worker-01", 0, 90_000)])
            pod["spec"]["nodeName"] = "worker-02"
            self.assertEqual(capture(50_000), 0)
            self.assertEqual(placements(), [("worker-01", 0, 50_000), ("worker-02", 50_000, 110_000)])
            saved = output.read_bytes()
            self.assertEqual(capture(40_000), 2)
            self.assertEqual(capture(55_000, "--on-limit", "truncate"), 2)
            self.assertEqual(capture(55_000, "--cluster", "other"), 2)
            self.assertEqual(capture(55_000, "--namespace", "payments"), 2)
            self.assertEqual(capture(55_000, "--every", "30"), 2)
            output.chmod(0o644)
            self.assertEqual(capture(55_000), 2)
            output.chmod(0o600)
            link = output.with_name("link.json")
            link.symlink_to(output)
            self.assertEqual(capture(55_000, "--out", str(link)), 2)
            self.assertTrue(link.is_symlink())
            self.assertEqual(output.read_bytes(), saved)
            snapshot["pods"].pop(0)
            self.assertEqual(capture(75_000), 0)
            snapshot["pods"].append(pod)
            self.assertEqual(capture(150_000), 0)
            self.assertEqual(placements(), [("worker-01", 30_000, 50_000), ("worker-02", 50_000, 75_000),
                                             ("worker-02", 150_000, 210_000)])

    def test_watch_does_not_extend_expiry_on_network_failure_or_slow_pagination(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            output = Path(tmpdir) / "placements.json"
            args = ["discover", "--mode", "k8s", "--k8s-url", "https://k8s.example.com",
                    "--source-id", "default", "--cluster", "example", "--namespace", "payments",
                    "--snapshot-ttl-ms", "60000", "--history-minutes", "10", "--out", str(output)]
            snapshots = []
            def transport(req):
                if len(snapshots) == 1:
                    raise HttpClientError("service unavailable")
                items = [json.loads(K8S_FIXTURE.read_text())["pods"][0]] if "/pods?" in req.url else []
                return HttpResponse(200, json.dumps({"metadata": {}, "items": items}).encode())

            def tick(_):
                snapshots.append(output.read_bytes())
                if len(snapshots) == 4:
                    raise StopIteration

            times = [1000, 1100, 31_000, 61_000, 130_000, 140_000, 140_100]
            with mock.patch("topology.cli._now_ms", side_effect=times), \
                    mock.patch("topology.cli.time.sleep", side_effect=tick), self.assertRaises(StopIteration):
                self._run_cli(args + ["--every", "30"], transport=transport)
            self.assertEqual(len(snapshots), 4)
            self.assertEqual(snapshots[0], snapshots[1])
            self.assertEqual(snapshots[1], snapshots[2])
            self.assertEqual([(e["from_ms"], e["until_ms"]) for e in json.loads(snapshots[3])["topology"]],
                             [(1100, 61_000), (140_100, 200_000)])

    def _run_cli(
        self,
        argv: list[str],
        *,
        transport=None,
    ) -> tuple[int, str, str]:
        out_buf = io.StringIO()
        err_buf = io.StringIO()
        with redirect_stdout(out_buf), redirect_stderr(err_buf):
            code = main(argv, transport=transport)
        return code, out_buf.getvalue(), err_buf.getvalue()

    def test_discover_prometheus_fixture_to_secure_file_and_validate(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            out_file = Path(tmpdir) / "topology.json"
            code, stdout, stderr = self._run_cli(
                [
                    "discover",
                    "--mode",
                    "prometheus",
                    "--prom-fixture",
                    str(PROM_FIXTURE),
                    "--source-id",
                    "prom-prod",
                    "--cluster",
                    "prod-cluster-a",
                    "--from-ms",
                    "1700000000000",
                    "--until-ms",
                    "1700000240000",
                    "--step-seconds",
                    "60",
                    "--out",
                    str(out_file),
                    "--stats",
                ]
            )
            self.assertEqual(code, 0, msg=stderr)
            self.assertEqual(stdout, "")
            # Stats JSON written to stderr, not stdout.
            stats_obj = json.loads(stderr)
            self.assertEqual(stats_obj["timestamps_evaluated"], 4)

            # Local file must have restrictive 0600 permissions.
            file_mode = stat.S_IMODE(os.stat(out_file).st_mode)
            self.assertEqual(file_mode, 0o600)

            data = json.loads(out_file.read_text(encoding="utf-8"))
            self.assertEqual(list(data.keys()), ["topology"])
            self.assertGreater(len(data["topology"]), 0)

            # Validate command succeeds on generated topology file.
            v_code, v_out, v_err = self._run_cli(
                [
                    "validate",
                    str(out_file),
                    "--from-ms",
                    "1700000000000",
                    "--until-ms",
                    "1700000240000",
                ]
            )
            self.assertEqual(v_code, 0, msg=v_err)
            v_summary = json.loads(v_out)
            self.assertTrue(v_summary["valid"])
            self.assertEqual(v_summary["edge_count"], len(data["topology"]))

    def test_discover_k8s_fixture_past_window_emits_empty_topology(self) -> None:
        code, stdout, stderr = self._run_cli(
            [
                "discover",
                "--mode",
                "k8s",
                "--k8s-fixture",
                str(K8S_FIXTURE),
                "--source-id",
                "k8s-prod",
                "--cluster",
                "prod-cluster-a",
                "--from-ms",
                "1700000000000",
                "--until-ms",
                "1700000060000",
                "--observed-at-ms",
                "1700003600000",
            ]
        )
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout), {"topology": []})
        self.assertIn("no future evidence for past state", stderr)

    def test_discover_replay_format_and_submit_to_mocked_triage_endpoint(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            topo_file = Path(tmpdir) / "topology.json"
            token_file = Path(tmpdir) / "triage.token"
            token_file.write_text("placeholder-triage-token\n", encoding="utf-8")

            code, _, err = self._run_cli(
                [
                    "discover",
                    "--mode",
                    "prometheus",
                    "--prom-fixture",
                    str(PROM_FIXTURE),
                    "--source-id",
                    "prom-prod",
                    "--cluster",
                    "prod-cluster-a",
                    "--from-ms",
                    "1700000000000",
                    "--until-ms",
                    "1700000240000",
                    "--out",
                    str(topo_file),
                ]
            )
            self.assertEqual(code, 0, msg=err)

            # Dry-run outputs exact POST /api/ops/intelligence_replay request body.
            # CLI half-open [1700000000000, 1700000240000) maps to inclusive wire until_ms = until - 1
            # while keeping half-open topology edges ending at 1700000240000.
            d_code, d_out, d_err = self._run_cli(
                [
                    "replay",
                    "--topology",
                    str(topo_file),
                    "--from-ms",
                    "1700000000000",
                    "--until-ms",
                    "1700000240000",
                    "--dry-run",
                ]
            )
            self.assertEqual(d_code, 0, msg=d_err)
            dry_body = json.loads(d_out)
            self.assertEqual(dry_body["scenario"], "history")
            self.assertEqual(dry_body["from_ms"], 1700000000000)
            self.assertEqual(dry_body["until_ms"], 1700000239999)
            self.assertIsInstance(dry_body["topology"], list)
            self.assertTrue(any(e["until_ms"] == 1700000240000 for e in dry_body["topology"]))

            # Live replay with injected mock transport (zero real network calls).
            captured: list[HttpRequest] = []

            def fake_triage_transport(req: HttpRequest) -> HttpResponse:
                captured.append(req)
                return HttpResponse(
                    status=200,
                    body=json.dumps({"ok": True, "replayed_incidents": 3}).encode("utf-8"),
                )

            r_code, r_out, r_err = self._run_cli(
                [
                    "replay",
                    "--topology",
                    str(topo_file),
                    "--from-ms",
                    "1700000000000",
                    "--until-ms",
                    "1700000240000",
                    "--triage-url",
                    "https://triage.example.com",
                    "--triage-token-file",
                    str(token_file),
                ],
                transport=fake_triage_transport,
            )
            self.assertEqual(r_code, 0, msg=r_err)
            self.assertEqual(json.loads(r_out), {"ok": True, "replayed_incidents": 3})
            self.assertEqual(len(captured), 1)
            req = captured[0]
            self.assertEqual(req.method, "POST")
            self.assertEqual(req.url, "https://triage.example.com/api/ops/intelligence_replay")
            self.assertEqual(req.headers.get("Authorization"), "Bearer placeholder-triage-token")
            self.assertEqual(req.headers.get("Content-Type"), "application/json")
            sent_body = json.loads(req.body.decode("utf-8"))  # type: ignore[union-attr]
            self.assertEqual(sent_body, dry_body)

    def test_cli_rejects_window_over_7_days_and_edge_limit_overflow(self) -> None:
        start = 1700000000000
        too_long = start + MAX_WINDOW_MS + 1000
        code, _, stderr = self._run_cli(
            [
                "discover",
                "--mode",
                "prometheus",
                "--prom-fixture",
                str(PROM_FIXTURE),
                "--source-id",
                "prom-prod",
                "--cluster",
                "prod-cluster-a",
                "--from-ms",
                str(start),
                "--until-ms",
                str(too_long),
            ]
        )
        self.assertEqual(code, 2)
        self.assertIn("7 days", stderr)

        # --max-edges 2 with --on-limit error fails cleanly.
        code2, _, stderr2 = self._run_cli(
            [
                "discover",
                "--mode",
                "prometheus",
                "--prom-fixture",
                str(PROM_FIXTURE),
                "--source-id",
                "prom-prod",
                "--cluster",
                "prod-cluster-a",
                "--from-ms",
                "1700000000000",
                "--until-ms",
                "1700000240000",
                "--max-edges",
                "2",
                "--on-limit",
                "error",
            ]
        )
        self.assertEqual(code2, 2)
        self.assertIn("exceeding max_edges=2", stderr2)

        # --max-edges 2 with --on-limit truncate bounds output deterministically.
        code3, stdout3, stderr3 = self._run_cli(
            [
                "discover",
                "--mode",
                "prometheus",
                "--prom-fixture",
                str(PROM_FIXTURE),
                "--source-id",
                "prom-prod",
                "--cluster",
                "prod-cluster-a",
                "--from-ms",
                "1700000000000",
                "--until-ms",
                "1700000240000",
                "--max-edges",
                "2",
                "--on-limit",
                "truncate",
            ]
        )
        self.assertEqual(code3, 0)
        self.assertEqual(len(json.loads(stdout3)["topology"]), 2)
        self.assertIn("truncated topology", stderr3)

    def test_live_k8s_rejects_observed_at_ms_and_timestamps_after_pagination(self) -> None:
        # 1. Explicit --observed-at-ms is forbidden with live --k8s-url (no backdating).
        bad_code, _, bad_err = self._run_cli(
            [
                "discover",
                "--mode",
                "k8s",
                "--k8s-url",
                "https://k8s-api.example.com:6443",
                "--source-id",
                "k8s-prod",
                "--cluster",
                "prod-cluster-a",
                "--observed-at-ms",
                "1700000000000",
            ]
        )
        self.assertEqual(bad_code, 2)
        self.assertIn("cannot be used with live --k8s-url", bad_err)

        # 2. Live K8s discovery records observed_at_ms AFTER pagination finishes and caps
        #    edge lifetime relative to fetch start.
        clock_ms = [1700000000000]

        def fake_now_ms() -> int:
            return clock_ms[0]

        def fake_k8s_transport(req: HttpRequest) -> HttpResponse:
            # Advance clock 2 seconds per API page to simulate pagination latency.
            clock_ms[0] += 2_000
            if req.url.endswith("/pods?limit=500"):
                payload = {
                    "metadata": {"continue": "p2"},
                    "items": [
                        {
                            "metadata": {"namespace": "payments", "name": "pod-1"},
                            "spec": {"nodeName": "worker-01"},
                            "status": {
                                "phase": "Running",
                                "conditions": [{"type": "Ready", "status": "True"}],
                            },
                        }
                    ],
                }
            else:
                payload = {"metadata": {}, "items": []}
            return HttpResponse(status=200, body=json.dumps(payload).encode("utf-8"))

        with mock.patch("topology.cli._now_ms", side_effect=fake_now_ms):
            code, stdout, stderr = self._run_cli(
                [
                    "discover",
                    "--mode",
                    "k8s",
                    "--k8s-url",
                    "https://k8s-api.example.com:6443",
                    "--source-id",
                    "k8s-prod",
                    "--cluster",
                    "prod-cluster-a",
                    "--namespace",
                    "payments",
                    "--snapshot-ttl-ms",
                    "60000",
                ],
                transport=fake_k8s_transport,
            )

        self.assertEqual(code, 0, msg=stderr)
        doc = json.loads(stdout)
        self.assertEqual(len(doc["topology"]), 1)
        edge = doc["topology"][0]
        # 6 HTTP calls (2 pod pages + 4 other resources) * 2s = 12s after fetch_start.
        self.assertEqual(edge["from_ms"], 1700000012000)
        # Lifetime capped at fetch_start (1700000000000) + 60_000.
        self.assertEqual(edge["until_ms"], 1700000060000)

    def test_replay_cli_rejects_over_512kib_body_before_network_call(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            topo_file = Path(tmpdir) / "big_topology.json"
            big_edges = [
                {
                    "source_id": "prom-prod",
                    "cluster": "prod-cluster-a",
                    "namespace": "payments",
                    "kind": "pod",
                    "name": f"checkout-service-pod-{i:04d}-" + ("a" * 90),
                    "node": "worker-node-01.example.com",
                    "from_ms": 1700000000000,
                    "until_ms": 1700000060000,
                }
                for i in range(3500)
            ]
            topo_file.write_text(json.dumps({"topology": big_edges}), encoding="utf-8")

            called = []

            def fail_if_called(req: HttpRequest) -> HttpResponse:
                called.append(req)
                raise AssertionError("transport must not be called for oversized replay payload")

            code, _, stderr = self._run_cli(
                [
                    "replay",
                    "--topology",
                    str(topo_file),
                    "--from-ms",
                    "1700000000000",
                    "--until-ms",
                    "1700000060000",
                    "--triage-url",
                    "https://triage.example.com",
                ],
                transport=fail_if_called,
            )
            self.assertEqual(code, 2)
            self.assertIn("512 KiB", stderr)
            self.assertEqual(called, [])


if __name__ == "__main__":
    unittest.main()

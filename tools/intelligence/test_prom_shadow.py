"""Contract checks for the PromQL-only shadow observer. No network required."""
import json
import tempfile
import unittest
from contextlib import redirect_stderr
from io import StringIO
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from unittest.mock import patch

from .observations import poll_status
from .shadow import inspect_run, observe, open_journal, parse_args, poll, publish
from .test_shadow import sample
from .topology.http_client import HttpClientError, HttpResponse


END = 7_200_000


def series(node="worker", **extra):
    return {"metric": dict(namespace="demo", cluster="example", pod="app", node=node, uid="new") | extra,
            "values": [[7140, "1"]]}


class PromShadowTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        self.prom_key = root / "prom"
        self.prom_key.write_text("metrics-placeholder")
        self.triage_key = root / "triage"
        self.triage_key.write_text("replay-placeholder")
        self.cli = ["--db", str(root / "journal"), "--triage-url", "https://triage.example.com",
                    "--triage-token-file", str(self.triage_key), "--include-delivery-counts",
                    "--prom-url", "https://prometheus.example.com", "--cluster", "example",
                    "--namespace", "demo", "--prom-token-file", str(self.prom_key)]
        self.args = parse_args(self.cli)
        self.db = open_journal(self.args.db)
        self.addCleanup(self.db.close)
        self.metrics = {"kube_pod_info": [series()]}
        self.requests = []
        self.bodies = []
        self.warnings = []

    def transport(self, req):
        self.requests.append(req)
        parsed = urlsplit(req.url)
        if parsed.hostname == "prometheus.example.com":
            self.assertEqual((req.method, parsed.path), ("GET", "/api/v1/query_range"))
            self.assertEqual(req.headers["Authorization"], "Bearer " + self.prom_key.read_text())
            params = parse_qs(parsed.query)
            expr = params["query"][0]
            self.assertIn("timestamp(", expr)
            self.assertIn('namespace="demo"', expr)
            self.assertNotIn("Private text", expr)
            if not self.args.prom_single_cluster:
                self.assertIn('cluster="example"', expr)
            data = self.metrics.get(expr.lstrip("(").split("{")[0].split()[0], [])
            result = dict(status="success", warnings=self.warnings, data={"resultType": "matrix", "result": data})
        else:
            self.assertEqual(req.url, "https://triage.example.com/api/ops/intelligence_replay")
            self.assertEqual(req.method, "POST")
            self.assertEqual(req.headers["Authorization"], "Bearer " + self.triage_key.read_text())
            body = json.loads(req.body)
            self.bodies.append(body)
            self.assertTrue(body["include_delivery_counts"])
            result = sample()
            result.update(from_ms=body["from_ms"], until_ms=body["until_ms"])
            result["alerts"][0]["started_at_ms"] = END - 50_000
            result["pages"][0]["at_ms"] = END - 20_000
            result["delivery_counts"] = [{"alert_id": "a", "attempts": 2, "first_at_ms": END - 20_000}]
        return HttpResponse(200, json.dumps(result).encode())

    def test_publishes_only_current_placements(self):
        cli = ["--publish-topology"] + [x for x in self.cli[2:] if x != "--include-delivery-counts"]
        args = parse_args(cli + ["--prom-single-cluster", "--alert-prometheus", "demo/metrics"])
        self.assertEqual((args.window_minutes, args.step_seconds), (10, 30))
        fresh, gone = series(), series(pod="old", uid="old")
        fresh["values"] = [[t, "1"] for t in range(6600, 7201, 30)]
        gone["values"] = [[t, "1"] for t in range(6600, 6901, 30)]
        sent = []

        def transport(req):
            if req.method == "GET":
                data = [fresh, gone] if "kube_pod_info" in req.url else []
                return HttpResponse(200, json.dumps(dict(status="success", data=dict(resultType="matrix", result=data))).encode())
            self.assertEqual(req.url, "https://triage.example.com/api/ops/intelligence_topology_publish")
            self.assertEqual(req.headers["Authorization"], "Bearer replay-placeholder")
            sent.append(json.loads(req.body))
            return HttpResponse(status[0], json.dumps(dict(placements=1, expires_at_ms=END + 180_000)).encode())

        status = [200]
        self.assertEqual(publish(args, END, transport)["placements"], 1)
        self.assertEqual(sent[0]["observed_at_ms"], END)
        self.assertEqual(sent[0]["single_cluster"]["prometheus"], "demo/metrics")
        self.assertEqual([(e["name"], e["node"], e["until_ms"]) for e in sent[0]["placements"]],
                         [("app", "worker", END + 150_000)])
        status[0] = 403
        with self.assertRaises(HttpClientError):
            publish(args, END, transport)
        for bad in (["--publish-topology"], cli + ["--db", "journal"], self.cli[2:]):
            with redirect_stderr(StringIO()), self.assertRaises(SystemExit):
                parse_args(bad)

    def test_service_http_is_scoped_and_unauthenticated(self):
        url = "http://metrics.monitoring.svc.cluster.local:9090"
        cli = self.cli[:-2] + ["--prom-url", url, "--prom-service-http", "--prom-single-cluster",
                              "--alert-prometheus", "demo/metrics", "--correlate-pending"]
        with redirect_stderr(StringIO()):
            for flags in (["--prom-token-file", str(self.prom_key)], ["--prom-url", "http://example.com"],
                          ["--prom-url", url + "/extra"], ["--prom-url", url + "@example.com"]):
                with self.assertRaises(SystemExit):
                    parse_args(cli + flags)
            with patch.dict("os.environ", TRIAGE_TOPOLOGY_PROM_TOKEN="placeholder"):
                with self.assertRaises(SystemExit):
                    parse_args(cli)
            with self.assertRaises(SystemExit):
                parse_args(self.cli + ["--alert-prometheus", "demo/metrics"])

        def transport(req):
            if req.method == "POST":
                return self.transport(req)
            self.assertTrue(req.url.startswith(url + "/api/v1/query_range?"))
            self.assertNotIn("Authorization", req.headers)
            return HttpResponse(200, b'{"status":"success","data":{"resultType":"matrix","result":[]}}')

        poll(self.db, parse_args(cli), END, transport)
        self.assertEqual(self.bodies[0]["single_cluster"],
                         {"source_id": "default", "cluster": "example", "prometheus": "demo/metrics"})
        self.assertTrue(self.bodies[0]["correlate_pending"])

    def test_poll_rotates_keys_preserves_dedup_and_records_coverage(self):
        result = poll(self.db, self.args, END + 123, self.transport)
        self.assertEqual(result["delivery_baseline"]["attempts"], 2)
        self.assertEqual(result["delivery_baseline"]["simulated_groups_with_attempts"], 1)
        self.assertEqual(result["delivery_baseline"]["simulated_pages"], 1)
        self.assertEqual(result["prometheus"]["pod_intervals"], 1)
        body = self.bodies[0]
        self.assertNotIn("single_cluster", body)
        self.assertNotIn("correlate_pending", body)
        self.assertEqual((body["from_ms"], body["until_ms"]), (1_800_123, END + 123))
        self.assertEqual(body["topology"], [{"source_id": "default", "namespace": "demo", "kind": "pod",
                                             "name": "app", "node": "worker", "cluster": "example",
                                             "from_ms": END - 60_000, "until_ms": END}])
        self.prom_key.write_text("metrics-next")
        self.triage_key.write_text("replay-next")
        again = poll(self.db, self.args, END + 10_123, self.transport)
        self.assertEqual(result["run"], again["run"])
        status = poll_status(self.db)
        self.assertEqual(status["last_prometheus"], again["prometheus"])
        self.assertEqual(status["partial_topology_polls"], 2)
        self.assertEqual(status["last_prometheus"]["pod_info_points"], 1)
        self.assertEqual(self.db.execute("SELECT attempts,through_ms FROM latest_delivery_counts").fetchall(),
                         [(2, END + 10_123)])
        self.assertEqual((status["polls"], status["covered_ms"], status["uncovered_ms"]), (2, 3_580_001, 0))
        self.assertNotIn("private", json.dumps(inspect_run(self.db, result["run"])).lower())
        self.assertNotIn("placeholder", "\n".join(self.db.iterdump()))

    def test_rejects_partial_out_of_scope_and_off_grid_metrics(self):
        for invalid in [series(cluster="other"), series(namespace="other"), dict(series(), values=[[7141, "1"]]),
                        dict(series(), values=[[7201, "1"]]), dict(series(), values=[[7140, "NaN"]])]:
            self.metrics["kube_pod_info"] = [series(), invalid]
            with self.assertRaises((HttpClientError, ValueError)):
                poll(self.db, self.args, END, self.transport)
        self.metrics["kube_pod_info"] = [series()]
        self.warnings = ["partial results containing sensitive text"]
        with self.assertRaisesRegex(HttpClientError, "partial Prometheus"):
            poll(self.db, self.args, END, self.transport)
        self.assertFalse(self.bodies)
        self.assertEqual(poll_status(self.db)["failed"], 6)
        self.assertEqual(poll_status(self.db)["last_outcome"], "topology_error:partial")
        self.assertEqual(poll_status(self.db)["covered_ms"], 0)
        self.assertNotIn("sensitive", "\n".join(self.db.iterdump()))

    def test_unknown_topology_is_reported_and_old_uid_does_not_match(self):
        self.metrics["kube_pod_owner"] = [series(uid="old", owner_kind="StatefulSet", owner_name="demo")]
        self.assertEqual(poll(self.db, self.args, END, self.transport)["prometheus"]["conflicted_pods"], 1)
        self.assertFalse(self.bodies[-1]["topology"])
        self.metrics.clear()
        self.args = parse_args(self.cli + ["--pods-only", "--prom-single-cluster"])
        self.requests.clear()
        summary = poll(self.db, self.args, END, self.transport)
        self.assertEqual(len(self.requests), 3)
        self.assertIn("kube_pod_info", summary["prometheus"]["missing_metrics"])
        self.assertEqual(poll_status(self.db)["last_outcome"], "topology_empty")
        self.assertFalse(self.bodies[-1]["topology"])
        row = series()
        del row["metric"]["cluster"]
        self.metrics["kube_pod_info"] = [row]
        poll(self.db, self.args, END, self.transport)
        self.assertEqual(self.bodies[-1]["topology"][0]["cluster"], "example")
        self.metrics["kube_pod_status_phase"] = [series(phase="Succeeded")]
        poll(self.db, self.args, END, self.transport)
        self.assertFalse(self.bodies[-1]["topology"])

    def test_domain_views_and_unknown_delivery_history(self):
        report = sample()
        report["timeline"] = [dict(group_id="a", alert_id="a", kind="severity", severity="High", at_ms=20_000)]
        original = observe(self.db, report)
        self.assertNotIn("delivery_baseline", original)
        report["alert_count"] = 2
        report["alerts"].append(dict(report["alerts"][0], id="b", active=False))
        report["delivery_counts"] = [dict(alert_id="b", attempts=0, first_at_ms=None),
                                     dict(alert_id="a", attempts=3, first_at_ms=41_000)]
        current = observe(self.db, report)
        self.assertEqual(current["delivery_baseline"]["alerts_with_attempts"], 1)
        self.assertEqual(self.db.execute("SELECT alert_count,active_count FROM shadow_incidents WHERE run_id=?",
                                         (current["run"],)).fetchone(), (2, 1))
        self.assertEqual(self.db.execute("SELECT count(*) FROM shadow_changes").fetchone()[0], 2)
        self.assertEqual(self.db.execute("SELECT count(*) FROM shadow_pages").fetchone()[0], 2)
        self.assertEqual(self.db.execute("SELECT count(*),sum(attempts) FROM observed_delivery_counts").fetchone(), (2, 3))
        for invalid in [{"attempts": True}, {"attempts": 0}, {"alert_id": "b"}, {"first_at_ms": 100_001},
                        {"first_at_ms": 1}, {"destination": "private"}]:
            original_row = report["delivery_counts"][1]
            report["delivery_counts"][1] = dict(original_row, **invalid)
            with self.assertRaises(ValueError):
                observe(self.db, report)
            report["delivery_counts"][1] = original_row
        self.assertEqual(self.db.execute("SELECT count(*) FROM runs").fetchone()[0], 2)

    def test_cli_guards_before_network(self):
        with redirect_stderr(StringIO()):
            for args in [self.cli + ["--topology", "other.json"], self.cli + ["--step-seconds", "301"],
                         ["--db", "unused", "--list", "--prom-url", "https://example.com"],
                         self.cli + ["--window-minutes", "1440", "--step-seconds", "1"],
                         self.cli + ["--prom-cluster-label", "unsafe{}"],
                         self.cli + ["--prom-url", "http://example.com"]]:
                with self.assertRaises((HttpClientError, ValueError, SystemExit)):
                    parse_args(args)

    def test_baseline_uses_only_attributed_eligible_arrivals(self):
        report = sample()
        report.update(alert_count=2, initial_pages=1, repeat_pages=2)
        report["alerts"].append(dict(report["alerts"][0], id="b", started_at_ms=50_000))
        report["pages"] += [dict(report["pages"][0], alert_id=key, at_ms=when, repeat=True)
                            for key, when in (("b", 60_000), (None, 90_000))]
        report["delivery_counts"] = [dict(alert_id="a", attempts=2, first_at_ms=40_000),
                                     dict(alert_id="b", attempts=0, first_at_ms=None)]
        comparison = observe(self.db, report, score_from=45_000)["delivery_baseline"]
        self.assertEqual(comparison["eligible_alerts"], 1)
        self.assertEqual(comparison["attempts"], 0)
        self.assertEqual(comparison["simulated_pages"], 1)
        self.assertEqual(comparison["boundary_groups"], 1)
        self.assertEqual(comparison["simulated_paged_groups_without_attempt"], 0)
        self.assertEqual(comparison["unattributed_pages_in_full_replay"], 1)
        report["pages"] = report["pages"][-1:]
        report.update(initial_pages=0, repeat_pages=1)
        full = observe(self.db, report)["delivery_baseline"]
        self.assertEqual(full["attempted_groups_without_simulated_page"], 0)
        self.assertEqual(full["simulated_paged_groups"], 1)

    def test_interruption_and_missing_baseline_are_visible(self):
        def interrupted(_):
            raise SystemExit

        with self.assertRaises(SystemExit):
            poll(self.db, self.args, END, interrupted)
        self.assertEqual(poll_status(self.db)["last_outcome"], "started")

        def missing(req):
            res = self.transport(req)
            if req.method == "POST":
                report = res.json()
                del report["delivery_counts"]
                return HttpResponse(200, json.dumps(report).encode())
            return res

        with self.assertRaisesRegex(ValueError, "Missing requested"):
            poll(self.db, self.args, END, missing)
        self.assertEqual(poll_status(self.db)["failed"], 2)
        self.assertEqual(poll_status(self.db)["covered_ms"], 0)
        self.assertEqual(self.db.execute("SELECT count(*) FROM runs").fetchone()[0], 0)

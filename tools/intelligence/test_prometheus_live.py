"""Optional end-to-end test with isolated Prometheus TSDB and Triage instances."""
import json
import os
from pathlib import Path
import secrets
import socket
import sqlite3
import subprocess
import tempfile
import threading
import time
import unittest
from contextlib import closing

from .shadow import capture, discover, inspect_run, open_journal, parse_args, poll
from .topology.http_client import HttpClientError, HttpRequest, make_urllib_transport


@unittest.skipUnless(os.getenv("PROMETHEUS_BIN") and os.getenv("PROMTOOL_BIN"),
                     "Set PROMETHEUS_BIN and PROMTOOL_BIN for local TSDB tests")
class PrometheusReplay(unittest.TestCase):
    def server(self, args, marker, env):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = str(sock.getsockname()[1])
        proc = subprocess.Popen([arg.replace("{port}", port) for arg in args], cwd=self.root,
                                env={k: v.replace("{port}", port) for k, v in env.items()},
                                stderr=subprocess.PIPE, stdout=subprocess.DEVNULL)
        ready = threading.Event()

        def drain():
            for line in proc.stderr:
                if marker in line:
                    ready.set()

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()

        def cleanup():
            proc.kill()
            proc.wait(timeout=10)
            reader.join(timeout=5)
            proc.stderr.close()

        self.addCleanup(cleanup)
        self.assertTrue(ready.wait(15), "Isolated server failed to start")
        # Triage logs its configured address before the HTTP listener binds.
        deadline = time.monotonic() + 5
        while True:
            try:
                with socket.create_connection(("127.0.0.1", int(port)), timeout=1):
                    break
            except ConnectionRefusedError:
                if proc.poll() is not None or time.monotonic() >= deadline:
                    raise
                time.sleep(0.02)
        return "http://127.0.0.1:" + port

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.transport = make_urllib_transport()
        self.now = int(time.time()) // 60 * 60
        # A hole at -120s would be filled by the standard Prometheus lookback.
        data = ["# TYPE kube_pod_info gauge"]
        for offset, node in ((-180, "old"), (-60, "current"), (0, "current"), (60, "current")):
            data.append(f'kube_pod_info{{namespace="demo",cluster="example",pod="app",node="{node}"}} 1 {self.now+offset}')
        data.append(f'kube_pod_info{{namespace="demo",cluster="other",pod="app",node="wrong"}} 1 {self.now}')
        (self.root / "input.om").write_text("\n".join(data) + "\n# EOF\n")
        (self.root / "prom.yml").write_text("scrape_configs: []\n")
        subprocess.run([os.environ["PROMTOOL_BIN"], "tsdb", "create-blocks-from", "openmetrics",
                        "--quiet", "input.om", "db"], check=True, cwd=self.root, timeout=15, env={})
        prom = self.server([os.environ["PROMETHEUS_BIN"], "--config.file=prom.yml", "--storage.tsdb.path=db",
                            "--web.listen-address=127.0.0.1:{port}"], b"ready to receive web requests", {})
        self.options = ["--db", str(self.root / "journal.db"), "--prom-url", prom,
                        "--cluster", "example", "--namespace", "demo"]

    def test_promql_preserves_gap_and_node_change(self):
        args = parse_args(self.options + ["--triage-url", "https://triage.example.com"])
        end = self.now * 1000
        topology, stats = discover(args, end - 120_000, end, self.transport)
        self.assertEqual(stats["pod_intervals"], 2)
        self.assertEqual([(e["node"], e["from_ms"] - end, e["until_ms"] - end) for e in topology["topology"]],
                         [("old", -180_000, -120_000), ("current", -60_000, 1)])

    @unittest.skipUnless(os.getenv("TRIAGE_REPLAY_BIN"), "Set TRIAGE_REPLAY_BIN to run the Triage server")
    def test_shadow_through_real_webhook(self):
        token, hook = secrets.token_hex(24), secrets.token_hex(24)
        url = self.server([os.environ["TRIAGE_REPLAY_BIN"]], b"triage-server listening", {
            "TRIAGE_PORT": "{port}", "TRIAGE_DB_PATH": str(self.root / "triage.db"),
            "TRIAGE_SHADOW_READ_TOKEN": token, "TRIAGE_WEBHOOK_TOKEN": hook,
        })
        key = self.root / "read-token"
        key.write_text(token)
        for path in ("/api/incidents", "/api/auth/me", "/api/profile"):
            with self.assertRaisesRegex(HttpClientError, "HTTP 403"):
                self.transport(HttpRequest("GET", url + path, headers={"Authorization": "Bearer " + token}))
        args = parse_args(self.options + ["--triage-url", url, "--triage-token-file", str(key),
                                          "--include-delivery-counts"])
        alerts = [dict(status="firing", fingerprint=str(i), labels=dict(
            alertname=name, severity=severity, cluster="example", namespace="demo", **labels))
            for i, (name, severity, labels) in enumerate([
                ("KubeNodeNotReady", "warning", {"node": "current"}),
                ("KubePodNotReady", "warning", {"pod": "app"}),
                ("CertificateExpired", "critical", {"node": "current"}),
            ])]
        response = self.transport(HttpRequest("POST", url + "/webhooks/alertmanager",
            headers={"Authorization": "Bearer " + hook, "Content-Type": "application/json"},
            body=json.dumps({"receiver": "example", "alerts": alerts}).encode()))
        self.assertEqual(response.json()["accepted"], 3)
        end = time.time_ns() // 1_000_000 + 35_000
        def production_counts():
            with closing(sqlite3.connect((self.root / "triage.db").as_uri() + "?mode=ro", uri=True)) as prod:
                return [prod.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                        for table in ("incidents", "incident_events", "escalation_runs", "delivery_attempts")]

        before = production_counts()
        with closing(open_journal(args.db)) as db:
            plain = capture(db, url, end - 3_600_000, end, {"topology": []}, self.transport,
                            triage_token_file=key, include_delivery_counts=True)
            auto = poll(db, args, end, self.transport)
            self.assertEqual((plain["incident_count"], auto["incident_count"]), (3, 2))
            self.assertEqual((plain["delivery_baseline"]["simulated_pages"],
                              auto["delivery_baseline"]["simulated_pages"]), (3, 2))
            self.assertEqual(auto["delivery_baseline"]["attempts"], 0)
            data = inspect_run(db, auto["run"])
            self.assertEqual(data["delivery_counts"], inspect_run(db, plain["run"])["delivery_counts"])
            self.assertEqual(len(data["delivery_counts"]), 3)
            critical = next(a for a in data["alerts"] if a["severity"] == "Critical")
            page = next(p for p in data["pages"] if p["severity"] == "Critical")
            self.assertEqual((page["alert_id"], page["at_ms"]), (critical["id"], critical["started_at_ms"]))
        self.assertEqual(production_counts(), before)

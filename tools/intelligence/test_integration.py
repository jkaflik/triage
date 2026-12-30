"""Offline contract between discovery, the Blood replay binary and the observer."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing

from .shadow import observe, open_journal


ROOT = Path(__file__).resolve().parents[2]
FIXTURES = Path(__file__).parent / "topology/tests/fixtures"
START = 1_700_000_000_000


def event(key, offset, title, *, severity="Warning", **labels):
    signal = dict(source_type="alertmanager", source_id="default", correlation_key=key,
                  kind="Trigger", severity=severity, title=title,
                  attributes=dict(cluster="prod-cluster-a", namespace="payments", alertname=title, **labels))
    return dict(id=f"event-{key}", incident_id=key, event_type="incident_created",
                actor="source:alertmanager", message="", created_at_ms=START + offset,
                payload_json=json.dumps(signal))


@unittest.skipUnless(os.getenv("TRIAGE_REPLAY_BIN"), "Set TRIAGE_REPLAY_BIN to run Blood integration")
class DiscoveryReplayTests(unittest.TestCase):
    def replay(self, mode, workload, offset, args):
        payload = json.loads(subprocess.check_output([
            sys.executable, "-B", "-m", "tools.intelligence.topology", "discover",
            "--source-id", "default", "--cluster", "prod-cluster-a", "--namespace", "payments",
            "--format", "replay", "--mode", mode, *args,
        ], cwd=ROOT, timeout=10))
        payload["events"] = [
            event("cause", 0, "KubeNodeNotReady", node="worker-02"),
            event("critical", 500, "CertificateExpired", severity="Critical", node="worker-02"),
            event("symptom", offset, "KubeDeploymentReplicasMismatch", deployment=workload),
            event("last", payload["until_ms"] - START, "CertificateExpired", severity="Critical"),
        ]
        report = json.loads(subprocess.check_output(
            [os.environ["TRIAGE_REPLAY_BIN"], "--replay", "-"], timeout=10, input=json.dumps(payload).encode()))
        self.assertFalse(report["truncated"])
        self.assertEqual(report["alert_count"], 4)
        criticals = [(p["alert_id"], p["at_ms"]) for p in report["pages"] if p["severity"] == "Critical"]
        self.assertEqual(criticals, [("critical", START + 500), ("last", payload["until_ms"])])
        with tempfile.TemporaryDirectory() as tmp, closing(open_journal(Path(tmp) / "shadow.db")) as db:
            self.assertEqual(observe(db, report)["compared"], 4)
        return report["incident_count"]

    def test_prometheus_movement_at_exact_boundary(self):
        args = ["--prom-fixture", FIXTURES / "prom_node_outage.json", "--step-seconds", "60",
                "--from-ms", str(START), "--until-ms", str(START + 240_000)]
        self.assertEqual(self.replay("prometheus", "billing-worker", 119_999, args), 4)
        self.assertEqual(self.replay("prometheus", "billing-worker", 120_000, args), 3)

    def test_kubernetes_verified_deficit(self):
        args = ["--k8s-fixture", FIXTURES / "k8s_snapshot.json", "--observed-at-ms", str(START),
                "--snapshot-ttl-ms", "60000"]
        self.assertEqual(self.replay("k8s", "degraded-api", 1_000, args), 3)
        self.assertEqual(self.replay("k8s", "single-app", 1_000, args), 4)

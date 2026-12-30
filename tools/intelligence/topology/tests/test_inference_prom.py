"""Tests for Prometheus kube-state-metrics historical topology inference."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

_INTELLIGENCE_DIR = str(Path(__file__).resolve().parent.parent.parent)
if _INTELLIGENCE_DIR not in sys.path:
    sys.path.insert(0, _INTELLIGENCE_DIR)

from topology.inference import MAX_PROM_PROJECTION_MS, infer_from_prometheus_metrics
from topology.sources import load_prom_fixture

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "prom_node_outage.json"


class TestPrometheusInference(unittest.TestCase):
    def test_node_outage_fixture_all_rules(self) -> None:
        metrics = load_prom_fixture(FIXTURE_PATH)
        from_ms = 1700000000000
        until_ms = 1700000240000
        step_ms = 60_000

        edges, stats = infer_from_prometheus_metrics(
            metrics,
            source_id="prom-prod",
            cluster="prod-cluster-a",
            from_ms=from_ms,
            until_ms=until_ms,
            step_ms=step_ms,
        )

        # Out-of-window future samples at 1700000240 (== until_ms) and 1700000300 were ignored.
        self.assertEqual(stats.ignored_out_of_window_samples, 2)
        self.assertEqual(stats.timestamps_evaluated, 4)

        by_key: dict[tuple[str, str, str], list[tuple[str, int, int]]] = {}
        for e in edges:
            self.assertEqual(e.source_id, "prom-prod")
            self.assertEqual(e.cluster, "prod-cluster-a")
            self.assertGreaterEqual(e.from_ms, from_ms)
            self.assertLessEqual(e.until_ms, until_ms)
            self.assertLess(e.from_ms, e.until_ms)
            by_key.setdefault((e.kind, e.namespace, e.name), []).append(
                (e.node, e.from_ms, e.until_ms)
            )

        # 1. Single-replica deployment moved from worker-01 [t0, t2) to worker-02 [t2, t4).
        self.assertEqual(
            by_key[("deployment", "payments", "billing-worker")],
            [
                ("worker-01", 1700000000000, 1700000120000),
                ("worker-02", 1700000120000, 1700000240000),
            ],
        )

        # 2. Multi-replica checkout-api: ONLY linked to worker-02 during [t1, t3) when
        #    sole verified missing instance was NotReady on worker-02; NEVER linked during
        #    healthy intervals [t0, t1) or [t3, t4), and NEVER linked to healthy worker-01.
        self.assertEqual(
            by_key[("deployment", "payments", "checkout-api")],
            [("worker-02", 1700000060000, 1700000180000)],
        )

        # 3. Missing pod data -> NO deployment edge for missing-pod-app.
        self.assertNotIn(("deployment", "payments", "missing-pod-app"), by_key)
        #    Its single observed pod still emits a pod edge.
        self.assertIn(("pod", "payments", "missing-pod-rs1-1"), by_key)

        # 4. Conflicted evidence (controller says available=1, both pods Ready) -> NO deployment edge.
        self.assertNotIn(("deployment", "payments", "conflicted-app"), by_key)

        # 5. Multi-node failure (2 unready pods on worker-02 and worker-03) -> NO deployment edge.
        self.assertNotIn(("deployment", "payments", "double-down-app"), by_key)

        # 6. DaemonSet node-agent: ONLY linked to worker-02 during [t1, t3) when sole unready.
        self.assertEqual(
            by_key[("daemonset", "payments", "node-agent")],
            [("worker-02", 1700000060000, 1700000180000)],
        )

        # 7. StatefulSet ledger-db: ONLY linked to worker-02 during [t1, t2) when sole unready.
        self.assertEqual(
            by_key[("statefulset", "payments", "ledger-db")],
            [("worker-02", 1700000060000, 1700000120000)],
        )

        # 8. Conflicted pod split-brain-pod: skipped at t0, emitted ONLY for [t1, t2).
        self.assertEqual(
            by_key[("pod", "payments", "split-brain-pod")],
            [("worker-02", 1700000060000, 1700000120000)],
        )

        # 9. Succeeded pod, unscheduled pending pod, and future-only pod must be absent.
        self.assertNotIn(("pod", "payments", "nightly-batch-1"), by_key)
        self.assertNotIn(("pod", "payments", "pending-pod-1"), by_key)
        self.assertNotIn(("pod", "payments", "future-only-pod"), by_key)

    def test_missing_gap_never_bridged_and_no_future_backfill(self) -> None:
        # Pod observed at t1=60s and t3=180s; missing at t0=0s and t2=120s.
        metrics = {
            "kube_pod_info": [
                {
                    "metric": {"namespace": "core", "pod": "api-0", "node": "worker-01"},
                    "values": [[1700000060, "1"], [1700000180, "1"]],
                }
            ]
        }
        edges, _ = infer_from_prometheus_metrics(
            metrics,
            source_id="prom-1",
            cluster="cluster-a",
            from_ms=1700000000000,
            until_ms=1700000240000,
            step_ms=60_000,
        )
        # Must NOT backfill [0, 60s) and must NOT bridge gap [120s, 180s).
        self.assertEqual(
            [(e.from_ms, e.until_ms) for e in edges],
            [
                (1700000060000, 1700000120000),
                (1700000180000, 1700000240000),
            ],
        )

    def test_dense_irregular_timestamps_never_overlap_across_node_move(self) -> None:
        # Irregular timestamps 30s apart with step_ms=60s; pod moves worker-01 -> worker-02.
        metrics = {
            "kube_pod_info": [
                {
                    "metric": {"namespace": "core", "pod": "sts-0", "node": "worker-01"},
                    "values": [[1700000000, "1"]],
                },
                {
                    "metric": {"namespace": "core", "pod": "sts-0", "node": "worker-02"},
                    "values": [[1700000030, "1"]],
                },
            ]
        }
        edges, _ = infer_from_prometheus_metrics(
            metrics,
            source_id="prom-1",
            cluster="cluster-a",
            from_ms=1700000000000,
            until_ms=1700000090000,
            step_ms=60_000,
        )
        self.assertEqual(
            [(e.node, e.from_ms, e.until_ms) for e in edges],
            [
                ("worker-01", 1700000000000, 1700000030000),
                ("worker-02", 1700000030000, 1700000090000),
            ],
        )

    def test_surge_rollout_extra_pods_rejected_for_deployment_inference(self) -> None:
        # Deployment desired=2, available=1, but 3 active pods exist (surge rollout).
        metrics = {
            "kube_pod_info": [
                {"metric": {"namespace": "app", "pod": "web-1", "node": "worker-01"}, "values": [[1700000000, "1"]]},
                {"metric": {"namespace": "app", "pod": "web-2", "node": "worker-02"}, "values": [[1700000000, "1"]]},
                {"metric": {"namespace": "app", "pod": "web-3", "node": "worker-03"}, "values": [[1700000000, "1"]]},
            ],
            "kube_pod_owner": [
                {"metric": {"namespace": "app", "pod": "web-1", "owner_kind": "ReplicaSet", "owner_name": "web-rs1"}, "values": [[1700000000, "1"]]},
                {"metric": {"namespace": "app", "pod": "web-2", "owner_kind": "ReplicaSet", "owner_name": "web-rs1"}, "values": [[1700000000, "1"]]},
                {"metric": {"namespace": "app", "pod": "web-3", "owner_kind": "ReplicaSet", "owner_name": "web-rs2"}, "values": [[1700000000, "1"]]},
            ],
            "kube_replicaset_owner": [
                {"metric": {"namespace": "app", "replicaset": "web-rs1", "owner_kind": "Deployment", "owner_name": "web"}, "values": [[1700000000, "1"]]},
                {"metric": {"namespace": "app", "replicaset": "web-rs2", "owner_kind": "Deployment", "owner_name": "web"}, "values": [[1700000000, "1"]]},
            ],
            "kube_pod_status_ready": [
                {"metric": {"namespace": "app", "pod": "web-1", "condition": "true"}, "values": [[1700000000, "1"]]},
                {"metric": {"namespace": "app", "pod": "web-2", "condition": "true"}, "values": [[1700000000, "0"]]},
                {"metric": {"namespace": "app", "pod": "web-3", "condition": "true"}, "values": [[1700000000, "0"]]},
            ],
            "kube_deployment_spec_replicas": [
                {"metric": {"namespace": "app", "deployment": "web"}, "values": [[1700000000, "2"]]},
            ],
            "kube_deployment_status_replicas_available": [
                {"metric": {"namespace": "app", "deployment": "web"}, "values": [[1700000000, "1"]]},
            ],
        }
        edges, stats = infer_from_prometheus_metrics(
            metrics,
            source_id="prom-1",
            cluster="cluster-a",
            from_ms=1700000000000,
            until_ms=1700000060000,
            step_ms=60_000,
        )
        kinds = [e.kind for e in edges]
        self.assertNotIn("deployment", kinds)
        self.assertEqual(stats.conflicted_controllers, 1)

    def test_nan_and_conflicting_duplicate_series_rejected(self) -> None:
        metrics = {
            "kube_pod_info": [
                {"metric": {"namespace": "app", "pod": "p1", "node": "worker-01", "uid": "u1"}, "values": [[1700000000, "1"]]},
                {"metric": {"namespace": "app", "pod": "p1", "node": "worker-01", "uid": "u2"}, "values": [[1700000000, "1"]]},
                {"metric": {"namespace": "app", "pod": "p2", "node": "worker-02"}, "values": [[1700000000, "NaN"]]},
            ],
        }
        edges, stats = infer_from_prometheus_metrics(
            metrics,
            source_id="prom-1",
            cluster="cluster-a",
            from_ms=1700000000000,
            until_ms=1700000060000,
            step_ms=60_000,
        )
        self.assertEqual(edges, [])
        self.assertEqual(stats.conflicted_pods, 1)
        self.assertEqual(stats.ignored_invalid_samples, 1)

    def test_large_step_caps_projection_at_5_minutes_no_multi_day_extrapolation(self) -> None:
        # Even if a caller passes a 1-day step, a single sample must project at most 5 minutes.
        t0_s = 1700000000
        t0_ms = t0_s * 1000
        day_ms = 24 * 60 * 60 * 1000
        metrics = {
            "kube_pod_info": [
                {
                    "metric": {"namespace": "core", "pod": "api-0", "node": "worker-01"},
                    "values": [[t0_s, "1"]],
                }
            ]
        }
        edges, _ = infer_from_prometheus_metrics(
            metrics,
            source_id="prom-1",
            cluster="cluster-a",
            from_ms=t0_ms,
            until_ms=t0_ms + 2 * day_ms,
            step_ms=day_ms,
        )
        self.assertEqual(len(edges), 1)
        self.assertEqual(edges[0].from_ms, t0_ms)
        self.assertEqual(edges[0].until_ms, t0_ms + MAX_PROM_PROJECTION_MS)
        self.assertEqual(MAX_PROM_PROJECTION_MS, 5 * 60 * 1000)

    def test_namespace_scoping_filters_metrics(self) -> None:
        metrics = load_prom_fixture(FIXTURE_PATH)
        edges, _ = infer_from_prometheus_metrics(
            metrics,
            source_id="prom-prod",
            cluster="prod-cluster-a",
            from_ms=1700000000000,
            until_ms=1700000240000,
            step_ms=60_000,
            namespaces=["other-ns"],
        )
        self.assertEqual(edges, [])


if __name__ == "__main__":
    unittest.main()

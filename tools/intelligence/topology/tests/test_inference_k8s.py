"""Tests for read-only Kubernetes current API topology inference and temporal guards."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

_INTELLIGENCE_DIR = str(Path(__file__).resolve().parent.parent.parent)
if _INTELLIGENCE_DIR not in sys.path:
    sys.path.insert(0, _INTELLIGENCE_DIR)

from topology.inference import _k8s_generation_consistent, infer_from_k8s_snapshot
from topology.sources import load_k8s_fixture

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "k8s_snapshot.json"


class TestK8sInference(unittest.TestCase):
    def test_snapshot_rules_for_live_window(self) -> None:
        snapshot = load_k8s_fixture(FIXTURE_PATH)
        observed_at_ms = 1700000000000
        edges, stats = infer_from_k8s_snapshot(
            snapshot,
            source_id="k8s-prod",
            cluster="prod-cluster-a",
            from_ms=observed_at_ms,
            until_ms=observed_at_ms + 60_000,
            observed_at_ms=observed_at_ms,
            snapshot_ttl_ms=60_000,
        )

        self.assertFalse(stats.temporal_guard_skipped)
        links = {(e.kind, e.namespace, e.name): e.node for e in edges}
        for e in edges:
            self.assertEqual(e.from_ms, observed_at_ms)
            self.assertEqual(e.until_ms, observed_at_ms + 60_000)

        # Single-replica deployment: unambiguous placement on worker-01.
        self.assertEqual(links[("deployment", "payments", "single-app")], "worker-01")
        # Multi-node healthy deployment: NOT emitted (no healthy-replica inference).
        self.assertNotIn(("deployment", "payments", "healthy-web"), links)
        # Multi-node degraded deployment with old evicted Failed pod ignored:
        # sole verified missing instance is on worker-02.
        self.assertEqual(links[("deployment", "payments", "degraded-api")], "worker-02")
        # Unreconciled generation (observedGeneration != generation): skipped.
        self.assertNotIn(("deployment", "payments", "rolling-app"), links)
        # DaemonSet sole verified missing instance on worker-02.
        self.assertEqual(links[("daemonset", "payments", "log-shipper")], "worker-02")
        # StatefulSet sole verified missing instance on worker-02.
        self.assertEqual(links[("statefulset", "payments", "cache-sts")], "worker-02")
        # Unscheduled pending pod and completed Succeeded pod omitted.
        self.assertNotIn(("pod", "payments", "unscheduled-pod"), links)
        self.assertNotIn(("pod", "payments", "done-job-pod"), links)

    def test_no_future_evidence_for_past_window(self) -> None:
        snapshot = load_k8s_fixture(FIXTURE_PATH)
        # Requested window is strictly in the past relative to observed_at_ms.
        edges, stats = infer_from_k8s_snapshot(
            snapshot,
            source_id="k8s-prod",
            cluster="prod-cluster-a",
            from_ms=1700000000000,
            until_ms=1700003600000,
            observed_at_ms=1700003600000,
            snapshot_ttl_ms=60_000,
        )
        self.assertTrue(stats.temporal_guard_skipped)
        self.assertEqual(edges, [])

    def test_overlapping_window_only_populates_from_observed_at_forward(self) -> None:
        snapshot = load_k8s_fixture(FIXTURE_PATH)
        # Window starts 1 hour ago and extends 2 minutes past observed_at_ms.
        observed_at_ms = 1700003600000
        edges, stats = infer_from_k8s_snapshot(
            snapshot,
            source_id="k8s-prod",
            cluster="prod-cluster-a",
            from_ms=1700000000000,
            until_ms=observed_at_ms + 120_000,
            observed_at_ms=observed_at_ms,
            snapshot_ttl_ms=60_000,
        )
        self.assertFalse(stats.temporal_guard_skipped)
        self.assertGreater(len(edges), 0)
        # Every edge MUST start at observed_at_ms (never backfilling past) and cap at TTL.
        for e in edges:
            self.assertEqual(e.from_ms, observed_at_ms)
            self.assertEqual(e.until_ms, observed_at_ms + 60_000)

    def test_missing_deployment_status_skips_multinode_inference(self) -> None:
        snapshot = {
            "pods": [
                {
                    "metadata": {
                        "namespace": "app",
                        "name": "svc-1",
                        "ownerReferences": [{"kind": "ReplicaSet", "name": "svc-rs", "controller": True}],
                    },
                    "spec": {"nodeName": "worker-01"},
                    "status": {"phase": "Running", "conditions": [{"type": "Ready", "status": "True"}]},
                },
                {
                    "metadata": {
                        "namespace": "app",
                        "name": "svc-2",
                        "ownerReferences": [{"kind": "ReplicaSet", "name": "svc-rs", "controller": True}],
                    },
                    "spec": {"nodeName": "worker-02"},
                    "status": {"phase": "Running", "conditions": [{"type": "Ready", "status": "False"}]},
                },
            ],
            "replicasets": [
                {
                    "metadata": {
                        "namespace": "app",
                        "name": "svc-rs",
                        "ownerReferences": [{"kind": "Deployment", "name": "svc", "controller": True}],
                    }
                }
            ],
            "deployments": [
                {
                    "metadata": {"namespace": "app", "name": "svc"},
                    "spec": {"replicas": 2},
                    "status": {},
                }
            ],
            "daemonsets": [],
            "statefulsets": [],
        }
        edges, stats = infer_from_k8s_snapshot(
            snapshot,
            source_id="k8s-prod",
            cluster="prod-cluster-a",
            from_ms=1700000000000,
            until_ms=1700000060000,
            observed_at_ms=1700000000000,
        )
        self.assertNotIn("deployment", [e.kind for e in edges])
        self.assertEqual(stats.skipped_missing_data_controllers, 1)

    def test_generation_consistent_requires_equal_non_bool_int_and_mapping_status(self) -> None:
        # Equal valid ints -> True.
        self.assertTrue(
            _k8s_generation_consistent(
                {"metadata": {"generation": 3}, "status": {"observedGeneration": 3}}
            )
        )
        # Missing observedGeneration when generation is present -> False.
        self.assertFalse(
            _k8s_generation_consistent({"metadata": {"generation": 1}, "status": {}})
        )
        self.assertFalse(
            _k8s_generation_consistent({"metadata": {"generation": 1}})
        )
        # Bool or non-int observedGeneration / generation -> False.
        self.assertFalse(
            _k8s_generation_consistent(
                {"metadata": {"generation": 1}, "status": {"observedGeneration": True}}
            )
        )
        self.assertFalse(
            _k8s_generation_consistent(
                {"metadata": {"generation": True}, "status": {"observedGeneration": 1}}
            )
        )
        self.assertFalse(
            _k8s_generation_consistent(
                {"metadata": {"generation": 1}, "status": {"observedGeneration": "1"}}
            )
        )
        # Non-mapping status or metadata -> False (even when generation absent).
        self.assertFalse(_k8s_generation_consistent({"metadata": {}, "status": []}))
        self.assertFalse(_k8s_generation_consistent({"metadata": {}, "status": "bad"}))
        self.assertFalse(_k8s_generation_consistent({"metadata": [], "status": {}}))

    def test_non_mapping_status_and_missing_observed_generation_rejected_in_snapshot(self) -> None:
        snapshot = {
            "pods": [
                {
                    "metadata": {
                        "namespace": "app",
                        "name": "p1",
                        "ownerReferences": [{"kind": "ReplicaSet", "name": "rs1", "controller": True}],
                    },
                    "spec": {"nodeName": "worker-01"},
                    "status": {"phase": "Running", "conditions": [{"type": "Ready", "status": "True"}]},
                },
                {
                    "metadata": {"namespace": "app", "name": "bad-status-pod"},
                    "spec": {"nodeName": "worker-01"},
                    "status": ["not-a-mapping"],
                },
            ],
            "replicasets": [
                {
                    "metadata": {
                        "namespace": "app",
                        "name": "rs1",
                        "ownerReferences": [{"kind": "Deployment", "name": "dep1", "controller": True}],
                    }
                }
            ],
            "deployments": [
                {
                    # generation present without observedGeneration -> must be rejected as conflicted.
                    "metadata": {"namespace": "app", "name": "dep1", "generation": 2},
                    "spec": {"replicas": 1},
                    "status": {"availableReplicas": 1},
                }
            ],
            "daemonsets": [],
            "statefulsets": [],
        }
        edges, stats = infer_from_k8s_snapshot(
            snapshot,
            source_id="k8s-prod",
            cluster="prod-cluster-a",
            from_ms=1700000000000,
            until_ms=1700000060000,
            observed_at_ms=1700000000000,
        )
        names = {(e.kind, e.name) for e in edges}
        self.assertIn(("pod", "p1"), names)
        self.assertNotIn(("pod", "bad-status-pod"), names)
        self.assertNotIn(("deployment", "dep1"), names)
        self.assertEqual(stats.conflicted_controllers, 1)

    def test_fetch_started_at_ms_caps_snapshot_lifetime_and_rejects_slow_expired_fetch(self) -> None:
        snapshot = load_k8s_fixture(FIXTURE_PATH)
        fetch_start = 1700000000000
        # Pagination took 15 seconds; TTL is 60s from fetch_start.
        fetch_finish = fetch_start + 15_000
        edges, stats = infer_from_k8s_snapshot(
            snapshot,
            source_id="k8s-prod",
            cluster="prod-cluster-a",
            from_ms=fetch_start,
            until_ms=fetch_start + 120_000,
            observed_at_ms=fetch_finish,
            fetch_started_at_ms=fetch_start,
            snapshot_ttl_ms=60_000,
        )
        self.assertFalse(stats.temporal_guard_skipped)
        self.assertGreater(len(edges), 0)
        for e in edges:
            # Must NOT start before pagination finished, and must expire at fetch_start + ttl.
            self.assertEqual(e.from_ms, fetch_finish)
            self.assertEqual(e.until_ms, fetch_start + 60_000)

        # If pagination exceeded TTL, snapshot is stale and emits 0 edges.
        expired_edges, expired_stats = infer_from_k8s_snapshot(
            snapshot,
            source_id="k8s-prod",
            cluster="prod-cluster-a",
            from_ms=fetch_start,
            until_ms=fetch_start + 120_000,
            observed_at_ms=fetch_start + 65_000,
            fetch_started_at_ms=fetch_start,
            snapshot_ttl_ms=60_000,
        )
        self.assertTrue(expired_stats.temporal_guard_skipped)
        self.assertEqual(expired_edges, [])


if __name__ == "__main__":
    unittest.main()

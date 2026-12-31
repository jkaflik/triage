"""What a lost node does to workloads, and everything that must not look like it."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

_INTELLIGENCE_DIR = str(Path(__file__).resolve().parent.parent.parent)
if _INTELLIGENCE_DIR not in sys.path:
    sys.path.insert(0, _INTELLIGENCE_DIR)

from topology.kubernetes.placement import ClusterSlice, InferenceStats, Instance, common_node, evaluate_slice
from topology.kubernetes.prometheus import infer_from_prometheus_metrics

UP, DOWN = True, False


def workload(kind, desired, ready, pods):
    """pods is a list of (node, ready). A node of None is still unscheduled."""
    cluster = ClusterSlice()
    ctrl = cluster.controller(kind, "app", "web")
    ctrl.desired_values.add(desired)
    (ctrl.available_values if kind == "deployment" else ctrl.ready_values).add(ready)
    owner = {"daemonset": ("DaemonSet", "web"), "statefulset": ("StatefulSet", "web"),
             "deployment": ("ReplicaSet", "web-rs")}[kind]
    if kind == "deployment":
        cluster.rs_owner("app", "web-rs").deployments.add("web")
    for i, (node, healthy) in enumerate(pods):
        pod = cluster.pod("app", f"web-{i}")
        pod.owners.add(owner)
        if node:
            pod.nodes.add(node)
        else:
            pod.unscheduled_seen = True
        if healthy is not None:
            pod.ready_values.add(healthy)
    links = evaluate_slice(cluster, namespace_filter=None, stats=InferenceStats())
    return next((node for k, _, _, node in links if k == kind), None)


class PlacementTests(unittest.TestCase):
    def test_a_lost_node_explains_every_kind_of_workload(self) -> None:
        others = [("a", UP), ("b", UP)]
        for kind in ("daemonset", "deployment", "statefulset"):
            with self.subTest(kind):
                self.assertEqual(workload(kind, 3, 2, others + [("lost", DOWN)]), "lost")
                # Kubernetes no longer counts the pod stranded on the node.
                self.assertEqual(workload(kind, 2, 2, others + [("lost", DOWN)]), "lost")
                # The only replica is terminating, its replacement not created.
                self.assertEqual(workload(kind, 1, 0, [("lost", DOWN)]), "lost")
                # The node failed before its pods were marked unready.
                self.assertEqual(workload(kind, 1, 1, [("lost", UP)]), "lost")

    def test_weak_evidence_never_names_a_node(self) -> None:
        for reason, desired, ready, pods in (
            ("a second fault elsewhere", 3, 1, [("a", UP), ("b", DOWN), ("lost", DOWN)]),
            ("replacement not scheduled", 1, 0, [(None, DOWN), ("lost", DOWN)]),
            ("missing replica", 3, 1, [("a", UP), ("lost", DOWN)]),
            ("unknown readiness", 2, 1, [("a", None), ("lost", DOWN)]),
            ("counts disagree", 2, 2, [("a", UP), ("lost", DOWN)]),
            ("ready but uncounted", 2, 2, [("a", UP), ("b", UP), ("lost", UP)]),
            ("healthy", 2, 2, [("a", UP), ("lost", UP)]),
            ("no pods", 1, 0, []),
        ):
            for kind in ("daemonset", "deployment", "statefulset"):
                with self.subTest(reason, kind=kind):
                    self.assertIsNone(workload(kind, desired, ready, pods))

    def test_order_never_matters(self) -> None:
        pods = [Instance("a", UP), Instance("lost", DOWN), Instance("b", UP)]
        for order in (pods, pods[::-1], pods[1:] + pods[:1]):
            self.assertEqual(common_node(order, expected=2, healthy=2)[0], "lost")


class ScrapeTargetTests(unittest.TestCase):
    def targets(self, *series, **metrics):
        def matrix(labels, value):
            return {"metric": {"namespace": "app"} | labels, "values": [[60, str(int(value))]]}
        data = {"up": [matrix({"job": "web"} | labels, value) for labels, value in series]}
        data |= {name: [matrix(labels, 1) for labels in rows] for name, rows in metrics.items()}
        edges, stats = infer_from_prometheus_metrics(
            data, source_id="am", cluster="c", from_ms=0, until_ms=120_000, step_ms=60_000)
        self.assertEqual(stats.ignored_invalid_samples, 0)
        return [(e.name, e.node) for e in edges if e.kind == "target"]

    def test_down_targets_share_a_node(self) -> None:
        # The kubelet has several endpoints and names its node directly.
        self.assertEqual(self.targets(({"node": "a", "path": "1"}, UP), ({"node": "lost", "path": "1"}, DOWN),
                                      ({"node": "lost", "path": "2"}, DOWN)), [("web", "lost")])
        # Other exporters name only their pod.
        info = [{"pod": "p1", "node": "a"}, {"pod": "p2", "node": "lost"}]
        self.assertEqual(self.targets(({"pod": "p1"}, UP), ({"pod": "p2"}, DOWN), kube_pod_info=info), [("web", "lost")])

    def test_abstains_without_one_verified_node(self) -> None:
        lost = {"node": "lost"}
        info = [{"pod": "p", "node": "a"}]
        self.assertEqual(self.targets((lost, UP)), [])
        self.assertEqual(self.targets((lost, DOWN), ({"node": "a"}, DOWN)), [])
        self.assertEqual(self.targets((lost, DOWN), ({"pod": "gone"}, DOWN)), [])
        self.assertEqual(self.targets((lost | {"pod": "p"}, DOWN), kube_pod_info=info), [])
        self.assertEqual(self.targets((lost | {"namespace": ""}, DOWN)), [])


if __name__ == "__main__":
    unittest.main()

"""Which node explains a Kubernetes symptom? Pure rules, independent of the data source.

`prometheus.py` and `api.py` both fill a ClusterSlice, one per instant. The rules
never look ahead, never guess through missing data and abstain on conflicts.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field

from ..models import TopologyValidationError

_TERMINAL_PHASES = frozenset({"Succeeded", "Failed"})
KNOWN_PHASES = frozenset({"Pending", "Running", "Succeeded", "Failed", "Unknown"})
_K8S_NAMESPACE_RE = re.compile(r"^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$")


def validate_k8s_namespace(namespace: str) -> str:
    if not isinstance(namespace, str) or not _K8S_NAMESPACE_RE.fullmatch(namespace):
        raise TopologyValidationError(
            f"invalid Kubernetes namespace {namespace!r}; must be an RFC 1123 DNS label"
        )
    return namespace


@dataclass
class InferenceStats:
    """Diagnostic counters from topology inference (never emitted into topology JSON)."""

    timestamps_evaluated: int = 0
    ignored_out_of_window_samples: int = 0
    ignored_invalid_samples: int = 0
    conflicted_pods: int = 0
    conflicted_controllers: int = 0
    skipped_missing_data_controllers: int = 0
    skipped_healthy_multinode_controllers: int = 0
    skipped_multinode_failure_controllers: int = 0
    temporal_guard_skipped: bool = False
    raw_edges: int = 0
    coalesced_edges: int = 0
    truncated: bool = False


@dataclass
class PodObs:
    namespace: str
    name: str
    nodes: set[str] = field(default_factory=set)
    uids: set[str] = field(default_factory=set)
    unscheduled_seen: bool = False
    node_conflicted: bool = False
    phases: set[str] = field(default_factory=set)
    phase_conflicted: bool = False
    ready_values: set[bool] = field(default_factory=set)
    ready_conflicted: bool = False
    owners: set[tuple[str, str]] = field(default_factory=set)
    owner_conflicted: bool = False

    def unambiguous_node(self) -> str | None:
        if self.node_conflicted or self.unscheduled_seen:
            return None
        if len(self.uids) > 1:
            return None
        if len(self.nodes) != 1:
            return None
        return next(iter(self.nodes))

    def unambiguous_phase(self) -> str | None:
        if self.phase_conflicted or len(self.phases) != 1:
            return None
        return next(iter(self.phases))

    def unambiguous_ready(self) -> bool | None:
        if self.ready_conflicted or len(self.ready_values) != 1:
            return None
        return next(iter(self.ready_values))

    def unambiguous_owner(self) -> tuple[str, str] | None:
        if self.owner_conflicted or len(self.owners) != 1:
            return None
        return next(iter(self.owners))

    def has_conflict(self) -> bool:
        return (
            self.node_conflicted
            or len(self.nodes) > 1
            or (len(self.nodes) >= 1 and self.unscheduled_seen)
            or len(self.uids) > 1
            or self.phase_conflicted
            or len(self.phases) > 1
            or self.ready_conflicted
            or len(self.ready_values) > 1
            or self.owner_conflicted
            or len(self.owners) > 1
        )


@dataclass
class ReplicaSetOwnerObs:
    deployments: set[str] = field(default_factory=set)
    other_owners: set[tuple[str, str]] = field(default_factory=set)
    conflicted: bool = False

    def unambiguous_deployment(self) -> str | None:
        if self.conflicted or self.other_owners or len(self.deployments) != 1:
            return None
        return next(iter(self.deployments))


@dataclass
class ControllerObs:
    kind: str
    namespace: str
    name: str
    desired_values: set[int] = field(default_factory=set)
    available_values: set[int] = field(default_factory=set)
    ready_values: set[int] = field(default_factory=set)
    conflicted: bool = False

    def unambiguous_desired(self) -> int | None:
        if self.conflicted or len(self.desired_values) != 1:
            return None
        return next(iter(self.desired_values))

    def unambiguous_healthy(self) -> int | None:
        if self.conflicted:
            return None
        if self.kind == "deployment":
            if len(self.available_values) != 1:
                return None
            return next(iter(self.available_values))
        if self.kind == "statefulset":
            if len(self.ready_values) != 1:
                return None
            ready_val = next(iter(self.ready_values))
            if self.available_values:
                if len(self.available_values) != 1:
                    return None
                if next(iter(self.available_values)) != ready_val:
                    return None
            return ready_val
        if self.kind == "daemonset":
            if self.available_values:
                if len(self.available_values) != 1:
                    return None
                avail = next(iter(self.available_values))
                if self.ready_values:
                    if len(self.ready_values) != 1:
                        return None
                    if next(iter(self.ready_values)) != avail:
                        return None
                return avail
            if len(self.ready_values) == 1:
                return next(iter(self.ready_values))
            return None
        return None


@dataclass
class ClusterSlice:
    pods: dict[tuple[str, str], PodObs] = field(default_factory=dict)
    rs_owners: dict[tuple[str, str], ReplicaSetOwnerObs] = field(default_factory=dict)
    controllers: dict[tuple[str, str, str], ControllerObs] = field(default_factory=dict)
    # (namespace, job) to (node label, pod label, up) for each scrape target.
    targets: dict[tuple[str, str], list[tuple[str, str, bool]]] = field(default_factory=dict)

    def pod(self, namespace: str, name: str) -> PodObs:
        key = (namespace, name)
        obs = self.pods.get(key)
        if obs is None:
            obs = PodObs(namespace=namespace, name=name)
            self.pods[key] = obs
        return obs

    def rs_owner(self, namespace: str, name: str) -> ReplicaSetOwnerObs:
        key = (namespace, name)
        obs = self.rs_owners.get(key)
        if obs is None:
            obs = ReplicaSetOwnerObs()
            self.rs_owners[key] = obs
        return obs

    def controller(self, kind: str, namespace: str, name: str) -> ControllerObs:
        key = (kind, namespace, name)
        obs = self.controllers.get(key)
        if obs is None:
            obs = ControllerObs(kind=kind, namespace=namespace, name=name)
            self.controllers[key] = obs
        return obs


@dataclass(frozen=True)
class Instance:
    """One pod or scrape target. None means unknown, never healthy."""

    node: str | None
    healthy: bool | None


def common_node(
    instances: list[Instance], *, expected: int, healthy: int | None
) -> tuple[str | None, str]:
    """The one node that holds every unhealthy instance, or the counter to blame.

    The same rule serves every kind of workload. Extra instances are normal: a
    lost node keeps its old pods while Kubernetes no longer counts them. With no
    unhealthy instance yet, a workload that lives on one node still depends on it.
    `healthy` is the reported count. Across several nodes it must confirm ours.
    """
    if not instances or len(instances) < expected:
        return None, "skipped_missing_data_controllers"
    known = all(i.healthy is not None for i in instances)
    ready = sum(i.healthy is True for i in instances)
    if known and healthy is not None and ready != healthy:
        return None, "conflicted_controllers"
    everywhere = {i.node for i in instances}
    if len(everywhere) > 1 and (healthy is None or not known):
        return None, "skipped_missing_data_controllers"
    nodes = {i.node for i in instances if i.healthy is False} or everywhere
    if None in nodes:
        return None, "skipped_missing_data_controllers"
    if len(nodes) == 1:
        return nodes.pop(), ""
    if known and ready == len(instances):
        return None, "skipped_healthy_multinode_controllers"
    return None, "skipped_multinode_failure_controllers"


def evaluate_slice(
    cluster_slice: ClusterSlice,
    *,
    namespace_filter: frozenset[str] | None,
    stats: InferenceStats,
) -> list[tuple[str, str, str, str]]:
    """Evaluate one instant slice into unambiguous (kind, namespace, name, node) links."""
    links: list[tuple[str, str, str, str]] = []
    conflicted_controllers: set[tuple[str, str, str]] = set()
    controller_pods: dict[tuple[str, str, str], list[PodObs]] = {}

    # Taint deployments referenced by conflicted ReplicaSet owner records.
    for (ns, _rs_name), rs_obs in cluster_slice.rs_owners.items():
        if rs_obs.conflicted or len(rs_obs.deployments) > 1 or (rs_obs.deployments and rs_obs.other_owners):
            for dep_name in rs_obs.deployments:
                conflicted_controllers.add(("deployment", ns, dep_name))

    # Step 1: Pod-level edges + controller pod grouping.
    for (ns, pod_name), pod in cluster_slice.pods.items():
        if namespace_filter is not None and ns not in namespace_filter:
            continue

        node = pod.unambiguous_node()
        phase = pod.unambiguous_phase()
        node_or_phase_conflict = (
            pod.node_conflicted
            or len(pod.nodes) > 1
            or (len(pod.nodes) >= 1 and pod.unscheduled_seen)
            or len(pod.uids) > 1
            or pod.phase_conflicted
            or len(pod.phases) > 1
        )
        if node_or_phase_conflict:
            stats.conflicted_pods += 1
        elif node is not None and phase != "Succeeded":
            links.append(("pod", ns, pod_name, node))

        # Controller accounting excludes confirmed terminal pods (Succeeded / Failed).
        if not pod.phase_conflicted and len(pod.phases) == 1 and phase in _TERMINAL_PHASES:
            continue

        # If owner is conflicted, taint any candidate controllers owned by this pod.
        if pod.owner_conflicted or len(pod.owners) > 1:
            for owner_kind, owner_name in pod.owners:
                if owner_kind == "DaemonSet":
                    conflicted_controllers.add(("daemonset", ns, owner_name))
                elif owner_kind == "StatefulSet":
                    conflicted_controllers.add(("statefulset", ns, owner_name))
                elif owner_kind == "ReplicaSet":
                    rs_obs = cluster_slice.rs_owners.get((ns, owner_name))
                    if rs_obs:
                        for dep_name in rs_obs.deployments:
                            conflicted_controllers.add(("deployment", ns, dep_name))
            continue

        owner = pod.unambiguous_owner()
        if owner is None:
            continue
        owner_kind, owner_name = owner
        ctrl_key: tuple[str, str, str] | None = None
        if owner_kind == "DaemonSet":
            ctrl_key = ("daemonset", ns, owner_name)
        elif owner_kind == "StatefulSet":
            ctrl_key = ("statefulset", ns, owner_name)
        elif owner_kind == "ReplicaSet":
            rs_obs = cluster_slice.rs_owners.get((ns, owner_name))
            if rs_obs is not None:
                dep_name = rs_obs.unambiguous_deployment()
                if dep_name is not None:
                    ctrl_key = ("deployment", ns, dep_name)
                elif rs_obs.deployments:
                    for candidate in rs_obs.deployments:
                        conflicted_controllers.add(("deployment", ns, candidate))

        if ctrl_key is not None:
            if node_or_phase_conflict:
                conflicted_controllers.add(ctrl_key)
            controller_pods.setdefault(ctrl_key, []).append(pod)

    # Step 2: Controller-level inference (deployment, daemonset, statefulset).
    for ctrl_key, ctrl in cluster_slice.controllers.items():
        kind, ns, name = ctrl_key
        if namespace_filter is not None and ns not in namespace_filter:
            continue

        if ctrl.conflicted or ctrl_key in conflicted_controllers:
            stats.conflicted_controllers += 1
            continue

        if len(ctrl.desired_values) > 1 or len(ctrl.available_values) > 1 or len(ctrl.ready_values) > 1:
            stats.conflicted_controllers += 1
            continue

        desired = ctrl.unambiguous_desired()
        if desired is None:
            stats.skipped_missing_data_controllers += 1
            continue
        if desired <= 0:
            continue

        pods = controller_pods.get(ctrl_key, [])
        if any(p.ready_conflicted or len(p.ready_values) > 1 for p in pods):
            stats.conflicted_controllers += 1
            continue
        node, outcome = common_node(
            [Instance(p.unambiguous_node(), p.unambiguous_ready()) for p in pods],
            expected=desired,
            healthy=ctrl.unambiguous_healthy(),
        )
        if node is not None:
            links.append((kind, ns, name, node))
        else:
            setattr(stats, outcome, getattr(stats, outcome) + 1)

    # Step 3: Scrape targets that stopped answering. The target names its node
    # itself or through its pod.
    for (ns, job), targets in cluster_slice.targets.items():
        if namespace_filter is not None and ns not in namespace_filter:
            continue
        if all(up for _, _, up in targets):
            continue
        instances = []
        for named, pod_name, up in targets:
            pod = cluster_slice.pods.get((ns, pod_name))
            nodes = {named, pod.unambiguous_node() if pod else None} - {None, ""}
            instances.append(Instance(nodes.pop() if len(nodes) == 1 else None, up))
        node, _ = common_node(instances, expected=1, healthy=sum(up for _, _, up in targets))
        if node is not None:
            links.append(("target", ns, job, node))

    return links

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
    unavailable_values: set[int] = field(default_factory=set)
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

    def unambiguous_unavailable(self) -> tuple[bool, int | None]:
        """Return (ok, value). ok=False indicates conflicting unavailable values."""
        if not self.unavailable_values:
            return True, None
        if len(self.unavailable_values) > 1:
            return False, None
        return True, next(iter(self.unavailable_values))


@dataclass
class ClusterSlice:
    pods: dict[tuple[str, str], PodObs] = field(default_factory=dict)
    rs_owners: dict[tuple[str, str], ReplicaSetOwnerObs] = field(default_factory=dict)
    controllers: dict[tuple[str, str, str], ControllerObs] = field(default_factory=dict)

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

        unavail_ok, unavail_val = ctrl.unambiguous_unavailable()
        if not unavail_ok:
            stats.conflicted_controllers += 1
            continue

        desired = ctrl.unambiguous_desired()
        if desired is None:
            stats.skipped_missing_data_controllers += 1
            continue
        if desired <= 0:
            continue

        active_pods = controller_pods.get(ctrl_key, [])
        # Exact accounting: all desired active replicas must be observed and bound.
        if len(active_pods) != desired:
            if len(active_pods) < desired:
                stats.skipped_missing_data_controllers += 1
            else:
                stats.conflicted_controllers += 1
            continue

        pod_nodes: list[str] = []
        missing_node = False
        for pod in active_pods:
            pnode = pod.unambiguous_node()
            if pnode is None:
                missing_node = True
                break
            pod_nodes.append(pnode)
        if missing_node:
            stats.skipped_missing_data_controllers += 1
            continue

        healthy = ctrl.unambiguous_healthy()
        # Cross-check controller status numbers if present.
        if healthy is not None:
            if healthy < 0 or healthy > desired:
                stats.conflicted_controllers += 1
                continue
            if unavail_val is not None and healthy + unavail_val != desired:
                stats.conflicted_controllers += 1
                continue

        unique_nodes = set(pod_nodes)

        # Rule A: Unambiguous single-node placement of all desired replicas.
        if len(unique_nodes) == 1:
            # If controller reports both healthy count and pod readiness, reject obvious contradictions.
            if healthy is not None:
                all_have_ready = all(p.unambiguous_ready() is not None for p in active_pods)
                any_ready_conflict = any(
                    p.ready_conflicted or len(p.ready_values) > 1 for p in active_pods
                )
                if any_ready_conflict:
                    stats.conflicted_controllers += 1
                    continue
                if all_have_ready:
                    ready_count = sum(1 for p in active_pods if p.unambiguous_ready() is True)
                    if ready_count != healthy:
                        stats.conflicted_controllers += 1
                        continue
            links.append((kind, ns, name, next(iter(unique_nodes))))
            continue

        # Rule B: Multi-node controller -> ONLY link on sole verified missing instance(s)
        # located on one single node. Never infer from healthy replicas, missing data,
        # or conflicted evidence.
        if healthy is None:
            stats.skipped_missing_data_controllers += 1
            continue

        deficit = desired - healthy
        if deficit == 0:
            stats.skipped_healthy_multinode_controllers += 1
            continue

        ready_pods: list[PodObs] = []
        unready_pods: list[PodObs] = []
        readiness_missing = False
        readiness_conflicted = False
        for pod in active_pods:
            if pod.ready_conflicted or len(pod.ready_values) > 1:
                readiness_conflicted = True
                break
            r = pod.unambiguous_ready()
            if r is None:
                readiness_missing = True
                break
            if r:
                ready_pods.append(pod)
            else:
                unready_pods.append(pod)

        if readiness_conflicted:
            stats.conflicted_controllers += 1
            continue
        if readiness_missing:
            stats.skipped_missing_data_controllers += 1
            continue

        # Controller counts MUST agree exactly with verified pod readiness.
        if len(ready_pods) != healthy or len(unready_pods) != deficit:
            stats.conflicted_controllers += 1
            continue

        unready_nodes = {p.unambiguous_node() for p in unready_pods}
        unready_nodes.discard(None)
        if len(unready_nodes) != 1:
            stats.skipped_multinode_failure_controllers += 1
            continue

        links.append((kind, ns, name, next(iter(unready_nodes))))

    return links

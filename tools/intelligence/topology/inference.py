"""Pure topology inference engine for Prometheus kube-state-metrics and Kubernetes snapshots.

Design invariants:
- Half-open intervals [from_ms, until_ms): from_ms inclusive, until_ms exclusive.
- Never use future evidence to infer past state (no backward extrapolation, no gap
  bridging, and current K8s snapshots never populate timestamps before observed_at_ms).
- Only emit unambiguous pod placements and controller links backed by either:
  (a) unambiguous single-node placement of all desired active replicas, or
  (b) verified missing/unavailable instance(s) where all desired active pods are
      accounted for, controller status matches pod readiness, and every unready
      instance lies on one single node.
- Never infer controller fault from healthy replicas, missing pod/owner data,
  transitional/unreconciled generations, or conflicted metric evidence.
"""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import Any, Iterable, Mapping, Sequence

from .models import (
    MAX_EDGES,
    MAX_WINDOW_MS,
    TopologyEdge,
    TopologyValidationError,
    apply_edge_limit,
    coalesce_edges,
    validate_non_empty_text,
    validate_window,
)

DEFAULT_SNAPSHOT_TTL_MS: int = 60_000
MAX_SNAPSHOT_TTL_MS: int = 15 * 60 * 1000  # 15 minutes
MAX_PROM_PROJECTION_MS: int = 5 * 60 * 1000  # 5 minutes max per-sample forward projection

_TERMINAL_PHASES = frozenset({"Succeeded", "Failed"})
_KNOWN_PHASES = frozenset({"Pending", "Running", "Succeeded", "Failed", "Unknown"})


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
class _PodObs:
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
class _ReplicaSetOwnerObs:
    deployments: set[str] = field(default_factory=set)
    other_owners: set[tuple[str, str]] = field(default_factory=set)
    conflicted: bool = False

    def unambiguous_deployment(self) -> str | None:
        if self.conflicted or self.other_owners or len(self.deployments) != 1:
            return None
        return next(iter(self.deployments))


@dataclass
class _ControllerObs:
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
class _ClusterSlice:
    pods: dict[tuple[str, str], _PodObs] = field(default_factory=dict)
    rs_owners: dict[tuple[str, str], _ReplicaSetOwnerObs] = field(default_factory=dict)
    controllers: dict[tuple[str, str, str], _ControllerObs] = field(default_factory=dict)

    def pod(self, namespace: str, name: str) -> _PodObs:
        key = (namespace, name)
        obs = self.pods.get(key)
        if obs is None:
            obs = _PodObs(namespace=namespace, name=name)
            self.pods[key] = obs
        return obs

    def rs_owner(self, namespace: str, name: str) -> _ReplicaSetOwnerObs:
        key = (namespace, name)
        obs = self.rs_owners.get(key)
        if obs is None:
            obs = _ReplicaSetOwnerObs()
            self.rs_owners[key] = obs
        return obs

    def controller(self, kind: str, namespace: str, name: str) -> _ControllerObs:
        key = (kind, namespace, name)
        obs = self.controllers.get(key)
        if obs is None:
            obs = _ControllerObs(kind=kind, namespace=namespace, name=name)
            self.controllers[key] = obs
        return obs


def _parse_prom_timestamp_ms(raw_ts: Any) -> int | None:
    if isinstance(raw_ts, bool) or not isinstance(raw_ts, (int, float)):
        return None
    ts_float = float(raw_ts)
    if not math.isfinite(ts_float) or ts_float < 0:
        return None
    return int(round(ts_float * 1000.0))


def _parse_prom_float(raw_val: Any) -> float | None:
    if isinstance(raw_val, bool):
        return None
    try:
        val = float(raw_val)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(val):
        return None
    return val


def _parse_prom_nonneg_int(raw_val: Any) -> int | None:
    val = _parse_prom_float(raw_val)
    if val is None or val < 0:
        return None
    rounded = int(round(val))
    if abs(val - rounded) > 1e-9:
        return None
    return rounded


def _parse_prom_bool_indicator(raw_val: Any) -> bool | None:
    val = _parse_prom_float(raw_val)
    if val is None:
        return None
    if abs(val - 1.0) <= 1e-9:
        return True
    if abs(val - 0.0) <= 1e-9:
        return False
    return None


def _iter_prom_samples(
    series_list: Sequence[Mapping[str, Any]],
    *,
    from_ms: int,
    until_ms: int,
    namespace_filter: frozenset[str] | None,
    stats: InferenceStats,
) -> Iterable[tuple[int, Mapping[str, str], Any]]:
    for series in series_list:
        if not isinstance(series, Mapping):
            stats.ignored_invalid_samples += 1
            continue
        metric = series.get("metric")
        values = series.get("values")
        if not isinstance(metric, Mapping) or not isinstance(values, list):
            stats.ignored_invalid_samples += 1
            continue
        ns = metric.get("namespace")
        if namespace_filter is not None and ns not in namespace_filter:
            continue
        for pair in values:
            if not isinstance(pair, (list, tuple)) or len(pair) != 2:
                stats.ignored_invalid_samples += 1
                continue
            ts_ms = _parse_prom_timestamp_ms(pair[0])
            if ts_ms is None:
                stats.ignored_invalid_samples += 1
                continue
            # Strictly enforce [from_ms, until_ms): never use samples at or past until_ms.
            if ts_ms < from_ms or ts_ms >= until_ms:
                stats.ignored_out_of_window_samples += 1
                continue
            yield ts_ms, metric, pair[1]


def _evaluate_slice(
    cluster_slice: _ClusterSlice,
    *,
    namespace_filter: frozenset[str] | None,
    stats: InferenceStats,
) -> list[tuple[str, str, str, str]]:
    """Evaluate one instant slice into unambiguous (kind, namespace, name, node) links."""
    links: list[tuple[str, str, str, str]] = []
    conflicted_controllers: set[tuple[str, str, str]] = set()
    controller_pods: dict[tuple[str, str, str], list[_PodObs]] = {}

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

        ready_pods: list[_PodObs] = []
        unready_pods: list[_PodObs] = []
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


def infer_from_prometheus_metrics(
    metrics: Mapping[str, Sequence[Mapping[str, Any]]],
    *,
    source_id: str,
    cluster: str,
    from_ms: int,
    until_ms: int,
    step_ms: int,
    namespaces: Iterable[str] | None = None,
    max_edges: int = MAX_EDGES,
    on_limit: str = "error",
) -> tuple[list[TopologyEdge], InferenceStats]:
    """Infer bounded, time-versioned topology edges from Prometheus KSM query_range results.

    Expected keys in `metrics` (each value is a Prometheus matrix `data.result` list):
      - kube_pod_info
      - kube_pod_owner (optional)
      - kube_replicaset_owner (optional)
      - kube_pod_status_phase (optional)
      - kube_pod_status_ready (optional)
      - kube_deployment_spec_replicas (optional)
      - kube_deployment_status_replicas_available (optional)
      - kube_deployment_status_replicas_unavailable (optional)
      - kube_daemonset_status_desired_number_scheduled (optional)
      - kube_daemonset_status_number_available (optional)
      - kube_daemonset_status_number_ready (optional)
      - kube_daemonset_status_number_unavailable (optional)
      - kube_statefulset_replicas (optional)
      - kube_statefulset_status_replicas_ready (optional)
      - kube_statefulset_status_replicas_available (optional)
    """
    validate_non_empty_text(source_id, "source_id")
    validate_non_empty_text(cluster, "cluster")
    validate_window(from_ms, until_ms)
    if isinstance(step_ms, bool) or not isinstance(step_ms, int) or step_ms <= 0:
        raise TopologyValidationError("step_ms must be a positive integer")
    if step_ms > MAX_WINDOW_MS:
        raise TopologyValidationError(f"step_ms exceeds maximum window {MAX_WINDOW_MS}ms")

    ns_filter = frozenset(namespaces) if namespaces else None
    stats = InferenceStats()
    slices: dict[int, _ClusterSlice] = {}

    def get_slice(ts_ms: int) -> _ClusterSlice:
        sl = slices.get(ts_ms)
        if sl is None:
            sl = _ClusterSlice()
            slices[ts_ms] = sl
        return sl

    def pod_observation(ts_ms: int, labels: Mapping[str, str]) -> _PodObs:
        # A replacement may reuse a pod name. Do not mix the previous UID's
        # owner or readiness with the replacement's node assignment.
        pod = get_slice(ts_ms).pod(str(labels["namespace"]).strip(), str(labels["pod"]).strip())
        uid = str(labels.get("uid", "")).strip()
        if uid:
            pod.uids.add(uid)
        return pod

    # 1. kube_pod_info
    for ts_ms, labels, raw_val in _iter_prom_samples(
        metrics.get("kube_pod_info", ()),
        from_ms=from_ms,
        until_ms=until_ms,
        namespace_filter=ns_filter,
        stats=stats,
    ):
        active = _parse_prom_bool_indicator(raw_val)
        if active is None:
            stats.ignored_invalid_samples += 1
            continue
        if not active:
            continue
        ns = str(labels.get("namespace", "")).strip()
        pod_name = str(labels.get("pod", "")).strip()
        if not ns or not pod_name:
            stats.ignored_invalid_samples += 1
            continue
        pod = pod_observation(ts_ms, labels)
        node = str(labels.get("node", "")).strip()
        if node:
            pod.nodes.add(node)
        else:
            pod.unscheduled_seen = True

    # 2. kube_pod_owner
    for ts_ms, labels, raw_val in _iter_prom_samples(
        metrics.get("kube_pod_owner", ()),
        from_ms=from_ms,
        until_ms=until_ms,
        namespace_filter=ns_filter,
        stats=stats,
    ):
        active = _parse_prom_bool_indicator(raw_val)
        if active is None:
            stats.ignored_invalid_samples += 1
            continue
        if not active:
            continue
        if str(labels.get("owner_is_controller", "true")).strip().lower() == "false":
            continue
        ns = str(labels.get("namespace", "")).strip()
        pod_name = str(labels.get("pod", "")).strip()
        owner_kind = str(labels.get("owner_kind", "")).strip()
        owner_name = str(labels.get("owner_name", "")).strip()
        if not ns or not pod_name:
            stats.ignored_invalid_samples += 1
            continue
        if not owner_kind or owner_kind == "<none>" or not owner_name or owner_name == "<none>":
            continue
        pod_observation(ts_ms, labels).owners.add((owner_kind, owner_name))

    # 3. kube_replicaset_owner
    for ts_ms, labels, raw_val in _iter_prom_samples(
        metrics.get("kube_replicaset_owner", ()),
        from_ms=from_ms,
        until_ms=until_ms,
        namespace_filter=ns_filter,
        stats=stats,
    ):
        active = _parse_prom_bool_indicator(raw_val)
        if active is None:
            stats.ignored_invalid_samples += 1
            continue
        if not active:
            continue
        if str(labels.get("owner_is_controller", "true")).strip().lower() == "false":
            continue
        ns = str(labels.get("namespace", "")).strip()
        rs_name = str(labels.get("replicaset", "")).strip()
        owner_kind = str(labels.get("owner_kind", "")).strip()
        owner_name = str(labels.get("owner_name", "")).strip()
        if not ns or not rs_name:
            stats.ignored_invalid_samples += 1
            continue
        if not owner_kind or owner_kind == "<none>" or not owner_name or owner_name == "<none>":
            continue
        rs_obs = get_slice(ts_ms).rs_owner(ns, rs_name)
        if owner_kind == "Deployment":
            rs_obs.deployments.add(owner_name)
        else:
            rs_obs.other_owners.add((owner_kind, owner_name))

    # 4. kube_pod_status_phase
    for ts_ms, labels, raw_val in _iter_prom_samples(
        metrics.get("kube_pod_status_phase", ()),
        from_ms=from_ms,
        until_ms=until_ms,
        namespace_filter=ns_filter,
        stats=stats,
    ):
        active = _parse_prom_bool_indicator(raw_val)
        if active is None:
            stats.ignored_invalid_samples += 1
            continue
        if not active:
            continue
        ns = str(labels.get("namespace", "")).strip()
        pod_name = str(labels.get("pod", "")).strip()
        phase = str(labels.get("phase", "")).strip()
        if not ns or not pod_name or phase not in _KNOWN_PHASES:
            stats.ignored_invalid_samples += 1
            continue
        pod_observation(ts_ms, labels).phases.add(phase)

    # 5. kube_pod_status_ready
    for ts_ms, labels, raw_val in _iter_prom_samples(
        metrics.get("kube_pod_status_ready", ()),
        from_ms=from_ms,
        until_ms=until_ms,
        namespace_filter=ns_filter,
        stats=stats,
    ):
        active = _parse_prom_bool_indicator(raw_val)
        if active is None:
            stats.ignored_invalid_samples += 1
            continue
        ns = str(labels.get("namespace", "")).strip()
        pod_name = str(labels.get("pod", "")).strip()
        cond = str(labels.get("condition", "")).strip().lower()
        if not ns or not pod_name:
            stats.ignored_invalid_samples += 1
            continue
        if cond == "true":
            pod_observation(ts_ms, labels).ready_values.add(active)
        elif cond in ("false", "unknown"):
            if active:
                pod_observation(ts_ms, labels).ready_values.add(False)
        else:
            stats.ignored_invalid_samples += 1

    # 6. Controller count metrics
    controller_metric_specs: tuple[tuple[str, str, str, str], ...] = (
        ("kube_deployment_spec_replicas", "deployment", "deployment", "desired"),
        ("kube_deployment_status_replicas_available", "deployment", "deployment", "available"),
        ("kube_deployment_status_replicas_unavailable", "deployment", "deployment", "unavailable"),
        ("kube_daemonset_status_desired_number_scheduled", "daemonset", "daemonset", "desired"),
        ("kube_daemonset_status_number_available", "daemonset", "daemonset", "available"),
        ("kube_daemonset_status_number_ready", "daemonset", "daemonset", "ready"),
        ("kube_daemonset_status_number_unavailable", "daemonset", "daemonset", "unavailable"),
        ("kube_statefulset_replicas", "statefulset", "statefulset", "desired"),
        ("kube_statefulset_status_replicas_ready", "statefulset", "statefulset", "ready"),
        ("kube_statefulset_status_replicas_available", "statefulset", "statefulset", "available"),
    )
    for metric_name, kind, name_label, field_kind in controller_metric_specs:
        for ts_ms, labels, raw_val in _iter_prom_samples(
            metrics.get(metric_name, ()),
            from_ms=from_ms,
            until_ms=until_ms,
            namespace_filter=ns_filter,
            stats=stats,
        ):
            ns = str(labels.get("namespace", "")).strip()
            ctrl_name = str(labels.get(name_label, "")).strip()
            if not ns or not ctrl_name:
                stats.ignored_invalid_samples += 1
                continue
            int_val = _parse_prom_nonneg_int(raw_val)
            ctrl = get_slice(ts_ms).controller(kind, ns, ctrl_name)
            if int_val is None:
                ctrl.conflicted = True
                stats.ignored_invalid_samples += 1
                continue
            if field_kind == "desired":
                ctrl.desired_values.add(int_val)
            elif field_kind == "available":
                ctrl.available_values.add(int_val)
            elif field_kind == "ready":
                ctrl.ready_values.add(int_val)
            elif field_kind == "unavailable":
                ctrl.unavailable_values.add(int_val)

    # Evaluate slices strictly forward over
    # [ts_ms, min(ts_ms + min(step_ms, MAX_PROM_PROJECTION_MS), next_ts, until_ms)).
    # Never extrapolate backward, never bridge gaps, never project more than 5 minutes
    # (or smaller step), and never leak past until_ms.
    projection_ms = min(step_ms, MAX_PROM_PROJECTION_MS)
    sorted_timestamps = sorted(slices.keys())
    raw_edges: list[TopologyEdge] = []
    for idx, ts_ms in enumerate(sorted_timestamps):
        stats.timestamps_evaluated += 1
        bucket_until = min(ts_ms + projection_ms, until_ms)
        if idx + 1 < len(sorted_timestamps):
            bucket_until = min(bucket_until, sorted_timestamps[idx + 1])
        if bucket_until <= ts_ms:
            continue
        links = _evaluate_slice(
            slices[ts_ms],
            namespace_filter=ns_filter,
            stats=stats,
        )
        for kind, ns, name, node in links:
            raw_edges.append(
                TopologyEdge(
                    source_id=source_id,
                    cluster=cluster,
                    namespace=ns,
                    kind=kind,
                    name=name,
                    node=node,
                    from_ms=ts_ms,
                    until_ms=bucket_until,
                )
            )

    stats.raw_edges = len(raw_edges)
    coalesced = coalesce_edges(raw_edges)
    stats.coalesced_edges = len(coalesced)
    bounded, truncated = apply_edge_limit(coalesced, max_edges=max_edges, on_limit=on_limit)
    stats.truncated = truncated
    return bounded, stats


def _k8s_int_field(mapping: Mapping[str, Any], key: str) -> tuple[bool, int | None]:
    """Read an optional non-negative integer field from a K8s dict.

    Returns (valid, value). If absent, returns (True, None).
    """
    if key not in mapping or mapping[key] is None:
        return True, None
    val = mapping[key]
    if isinstance(val, bool) or not isinstance(val, int) or val < 0:
        return False, None
    return True, val


def _k8s_generation_consistent(obj: Mapping[str, Any]) -> bool:
    """Verify K8s metadata.generation matches status.observedGeneration.

    Rejects non-mapping metadata or status. Whenever metadata.generation is present,
    status must be a mapping containing an equal non-bool integer observedGeneration.
    """
    metadata = obj.get("metadata")
    if not isinstance(metadata, Mapping):
        return False
    status = obj.get("status")
    if status is not None and not isinstance(status, Mapping):
        return False

    gen = metadata.get("generation")
    if gen is None:
        if isinstance(status, Mapping):
            obs_gen = status.get("observedGeneration")
            if obs_gen is not None and (isinstance(obs_gen, bool) or not isinstance(obs_gen, int)):
                return False
        return True

    if isinstance(gen, bool) or not isinstance(gen, int):
        return False
    if not isinstance(status, Mapping):
        return False
    obs_gen = status.get("observedGeneration")
    if isinstance(obs_gen, bool) or not isinstance(obs_gen, int):
        return False
    return obs_gen == gen


def infer_from_k8s_snapshot(
    snapshot: Mapping[str, Sequence[Mapping[str, Any]]],
    *,
    source_id: str,
    cluster: str,
    from_ms: int,
    until_ms: int,
    observed_at_ms: int,
    fetch_started_at_ms: int | None = None,
    snapshot_ttl_ms: int = DEFAULT_SNAPSHOT_TTL_MS,
    namespaces: Iterable[str] | None = None,
    max_edges: int = MAX_EDGES,
    on_limit: str = "error",
) -> tuple[list[TopologyEdge], InferenceStats]:
    """Infer bounded topology edges from a read-only current Kubernetes API snapshot.

    Strict temporal safety (no future evidence for past state):
      - `observed_at_ms` must be captured AFTER paginated fetching finishes so no
        object read during pagination is ever backdated.
      - Snapshot lifetime is capped relative to `fetch_started_at_ms` (defaulting to
        `observed_at_ms` for offline fixtures), ensuring slow pagination cannot extend
        stale reads past `fetch_started_at_ms + snapshot_ttl_ms`.
      - Effective interval is [max(from_ms, observed_at_ms), min(until_ms, fetch_started_at_ms + snapshot_ttl_ms)).
      - If `until_ms <= observed_at_ms` (a historical past window) or pagination
        exceeded `snapshot_ttl_ms`, emits 0 edges.
    """
    validate_non_empty_text(source_id, "source_id")
    validate_non_empty_text(cluster, "cluster")
    validate_window(from_ms, until_ms)
    if isinstance(observed_at_ms, bool) or not isinstance(observed_at_ms, int) or observed_at_ms < 0:
        raise TopologyValidationError("observed_at_ms must be a non-negative integer")
    if fetch_started_at_ms is None:
        fetch_started_at_ms = observed_at_ms
    if (
        isinstance(fetch_started_at_ms, bool)
        or not isinstance(fetch_started_at_ms, int)
        or fetch_started_at_ms < 0
    ):
        raise TopologyValidationError("fetch_started_at_ms must be a non-negative integer")
    if fetch_started_at_ms > observed_at_ms:
        raise TopologyValidationError("fetch_started_at_ms must be <= observed_at_ms")
    if (
        isinstance(snapshot_ttl_ms, bool)
        or not isinstance(snapshot_ttl_ms, int)
        or snapshot_ttl_ms <= 0
        or snapshot_ttl_ms > MAX_SNAPSHOT_TTL_MS
    ):
        raise TopologyValidationError(
            f"snapshot_ttl_ms must be an integer in 1..{MAX_SNAPSHOT_TTL_MS}"
        )

    stats = InferenceStats()
    effective_from = max(from_ms, observed_at_ms)
    effective_until = min(until_ms, fetch_started_at_ms + snapshot_ttl_ms)
    if effective_from >= effective_until:
        stats.temporal_guard_skipped = True
        return [], stats

    ns_filter = frozenset(namespaces) if namespaces else None
    cluster_slice = _ClusterSlice()

    # 1. Pods
    for pod_obj in snapshot.get("pods", ()):
        if not isinstance(pod_obj, Mapping):
            stats.ignored_invalid_samples += 1
            continue
        meta = pod_obj.get("metadata")
        spec = pod_obj.get("spec")
        status = pod_obj.get("status")
        if (
            not isinstance(meta, Mapping)
            or (spec is not None and not isinstance(spec, Mapping))
            or (status is not None and not isinstance(status, Mapping))
        ):
            stats.ignored_invalid_samples += 1
            continue
        spec = spec or {}
        status = status or {}
        ns = str(meta.get("namespace", "")).strip()
        name = str(meta.get("name", "")).strip()
        if not ns or not name:
            stats.ignored_invalid_samples += 1
            continue
        if ns_filter is not None and ns not in ns_filter:
            continue

        pod = cluster_slice.pod(ns, name)
        node = str(spec.get("nodeName") or "").strip()
        if node:
            pod.nodes.add(node)
        else:
            pod.unscheduled_seen = True

        uid = str(meta.get("uid") or "").strip()
        if uid:
            pod.uids.add(uid)

        phase = str(status.get("phase") or "").strip()
        if phase:
            if phase in _KNOWN_PHASES:
                pod.phases.add(phase)
            else:
                pod.phase_conflicted = True

        conditions = status.get("conditions")
        if isinstance(conditions, list):
            for cond in conditions:
                if not isinstance(cond, Mapping):
                    continue
                if cond.get("type") == "Ready":
                    cond_status = str(cond.get("status") or "").strip()
                    if cond_status == "True":
                        pod.ready_values.add(True)
                    elif cond_status in ("False", "Unknown"):
                        pod.ready_values.add(False)
                    else:
                        pod.ready_conflicted = True

        owner_refs = meta.get("ownerReferences")
        if isinstance(owner_refs, list):
            for ref in owner_refs:
                if not isinstance(ref, Mapping):
                    continue
                if ref.get("controller") is not True:
                    continue
                okind = str(ref.get("kind") or "").strip()
                oname = str(ref.get("name") or "").strip()
                if okind and oname:
                    pod.owners.add((okind, oname))

    # 2. ReplicaSets -> Deployment mapping
    for rs_obj in snapshot.get("replicasets", ()):
        if not isinstance(rs_obj, Mapping):
            stats.ignored_invalid_samples += 1
            continue
        meta = rs_obj.get("metadata")
        if not isinstance(meta, Mapping):
            stats.ignored_invalid_samples += 1
            continue
        ns = str(meta.get("namespace", "")).strip()
        rs_name = str(meta.get("name", "")).strip()
        if not ns or not rs_name:
            stats.ignored_invalid_samples += 1
            continue
        if ns_filter is not None and ns not in ns_filter:
            continue
        owner_refs = meta.get("ownerReferences")
        if isinstance(owner_refs, list):
            for ref in owner_refs:
                if not isinstance(ref, Mapping):
                    continue
                if ref.get("controller") is not True:
                    continue
                okind = str(ref.get("kind") or "").strip()
                oname = str(ref.get("name") or "").strip()
                if not okind or not oname:
                    continue
                rs_obs = cluster_slice.rs_owner(ns, rs_name)
                if okind == "Deployment":
                    rs_obs.deployments.add(oname)
                else:
                    rs_obs.other_owners.add((okind, oname))

    # 3. Deployments
    for dep_obj in snapshot.get("deployments", ()):
        if not isinstance(dep_obj, Mapping):
            stats.ignored_invalid_samples += 1
            continue
        meta = dep_obj.get("metadata")
        spec = dep_obj.get("spec")
        status = dep_obj.get("status")
        if not isinstance(meta, Mapping) or (spec is not None and not isinstance(spec, Mapping)):
            stats.ignored_invalid_samples += 1
            continue
        spec = spec or {}
        ns = str(meta.get("namespace", "")).strip()
        name = str(meta.get("name", "")).strip()
        if not ns or not name:
            stats.ignored_invalid_samples += 1
            continue
        if ns_filter is not None and ns not in ns_filter:
            continue
        ctrl = cluster_slice.controller("deployment", ns, name)
        if not _k8s_generation_consistent(dep_obj):
            ctrl.conflicted = True
            continue
        ok_des, des = _k8s_int_field(spec, "replicas")
        if not ok_des:
            ctrl.conflicted = True
            continue
        # K8s Deployment defaults omitted spec.replicas to 1.
        ctrl.desired_values.add(1 if des is None else des)
        if isinstance(status, Mapping) and status:
            ok_avail, avail = _k8s_int_field(status, "availableReplicas")
            ok_unavail, unavail = _k8s_int_field(status, "unavailableReplicas")
            if not ok_avail or not ok_unavail:
                ctrl.conflicted = True
                continue
            ctrl.available_values.add(0 if avail is None else avail)
            if unavail is not None:
                ctrl.unavailable_values.add(unavail)

    # 4. DaemonSets
    for ds_obj in snapshot.get("daemonsets", ()):
        if not isinstance(ds_obj, Mapping):
            stats.ignored_invalid_samples += 1
            continue
        meta = ds_obj.get("metadata")
        status = ds_obj.get("status")
        if not isinstance(meta, Mapping):
            stats.ignored_invalid_samples += 1
            continue
        ns = str(meta.get("namespace", "")).strip()
        name = str(meta.get("name", "")).strip()
        if not ns or not name:
            stats.ignored_invalid_samples += 1
            continue
        if ns_filter is not None and ns not in ns_filter:
            continue
        ctrl = cluster_slice.controller("daemonset", ns, name)
        if not _k8s_generation_consistent(ds_obj):
            ctrl.conflicted = True
            continue
        if not isinstance(status, Mapping) or not status:
            continue
        ok_des, des = _k8s_int_field(status, "desiredNumberScheduled")
        ok_avail, avail = _k8s_int_field(status, "numberAvailable")
        ok_ready, ready = _k8s_int_field(status, "numberReady")
        ok_unavail, unavail = _k8s_int_field(status, "numberUnavailable")
        if not (ok_des and ok_avail and ok_ready and ok_unavail):
            ctrl.conflicted = True
            continue
        if des is not None:
            ctrl.desired_values.add(des)
        if avail is not None:
            ctrl.available_values.add(avail)
        elif "numberUnavailable" in status or "desiredNumberScheduled" in status:
            # Go omitempty omits 0; only default to 0 when numberReady isn't contradicting.
            if ready is None:
                ctrl.available_values.add(0)
        if ready is not None:
            ctrl.ready_values.add(ready)
        if unavail is not None:
            ctrl.unavailable_values.add(unavail)

    # 5. StatefulSets
    for sts_obj in snapshot.get("statefulsets", ()):
        if not isinstance(sts_obj, Mapping):
            stats.ignored_invalid_samples += 1
            continue
        meta = sts_obj.get("metadata")
        spec = sts_obj.get("spec")
        status = sts_obj.get("status")
        if not isinstance(meta, Mapping) or (spec is not None and not isinstance(spec, Mapping)):
            stats.ignored_invalid_samples += 1
            continue
        spec = spec or {}
        ns = str(meta.get("namespace", "")).strip()
        name = str(meta.get("name", "")).strip()
        if not ns or not name:
            stats.ignored_invalid_samples += 1
            continue
        if ns_filter is not None and ns not in ns_filter:
            continue
        ctrl = cluster_slice.controller("statefulset", ns, name)
        if not _k8s_generation_consistent(sts_obj):
            ctrl.conflicted = True
            continue
        ok_des, des = _k8s_int_field(spec, "replicas")
        if not ok_des:
            ctrl.conflicted = True
            continue
        ctrl.desired_values.add(1 if des is None else des)
        if isinstance(status, Mapping) and status:
            ok_ready, ready = _k8s_int_field(status, "readyReplicas")
            ok_avail, avail = _k8s_int_field(status, "availableReplicas")
            if not ok_ready or not ok_avail:
                ctrl.conflicted = True
                continue
            ctrl.ready_values.add(0 if ready is None else ready)
            if avail is not None:
                ctrl.available_values.add(avail)

    stats.timestamps_evaluated = 1
    links = _evaluate_slice(
        cluster_slice,
        namespace_filter=ns_filter,
        stats=stats,
    )
    raw_edges = [
        TopologyEdge(
            source_id=source_id,
            cluster=cluster,
            namespace=ns,
            kind=kind,
            name=name,
            node=node,
            from_ms=effective_from,
            until_ms=effective_until,
        )
        for kind, ns, name, node in links
    ]
    stats.raw_edges = len(raw_edges)
    coalesced = coalesce_edges(raw_edges)
    stats.coalesced_edges = len(coalesced)
    bounded, truncated = apply_edge_limit(coalesced, max_edges=max_edges, on_limit=on_limit)
    stats.truncated = truncated
    return bounded, stats

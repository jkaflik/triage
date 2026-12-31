"""Current Kubernetes state, read from its API. Optional: Prometheus alone is enough.

A snapshot says nothing about the past. Its placements start only once the
whole snapshot has been read.
"""

from __future__ import annotations

import json
import urllib.parse
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

from ..http_client import (
    DEFAULT_MAX_RESPONSE_BYTES,
    DEFAULT_TIMEOUT_SECONDS,
    HttpClientError,
    HttpRequest,
    Transport,
    validate_endpoint_url,
)
from ..models import (
    MAX_EDGES,
    TopologyEdge,
    TopologyValidationError,
    apply_edge_limit,
    coalesce_edges,
    validate_non_empty_text,
    validate_window,
)
from .placement import (
    KNOWN_PHASES,
    InferenceStats,
    ClusterSlice,
    evaluate_slice,
    validate_k8s_namespace,
)

DEFAULT_SNAPSHOT_TTL_MS: int = 60_000
MAX_SNAPSHOT_TTL_MS: int = 15 * 60 * 1000  # 15 minutes
DEFAULT_K8S_PAGE_LIMIT: int = 500
DEFAULT_K8S_MAX_PAGES: int = 100
DEFAULT_K8S_MAX_OBJECTS: int = 50_000


_K8S_RESOURCE_PATHS: tuple[tuple[str, str, str], ...] = (
    ("pods", "/api/v1/pods", "/api/v1/namespaces/{ns}/pods"),
    ("replicasets", "/apis/apps/v1/replicasets", "/apis/apps/v1/namespaces/{ns}/replicasets"),
    ("deployments", "/apis/apps/v1/deployments", "/apis/apps/v1/namespaces/{ns}/deployments"),
    ("daemonsets", "/apis/apps/v1/daemonsets", "/apis/apps/v1/namespaces/{ns}/daemonsets"),
    ("statefulsets", "/apis/apps/v1/statefulsets", "/apis/apps/v1/namespaces/{ns}/statefulsets"),
)


def fetch_k8s_snapshot(
    *,
    base_url: str,
    transport: Transport,
    namespaces: Sequence[str] | None = None,
    bearer_token: str | None = None,
    allow_insecure_http: bool = False,
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
    max_response_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
    page_limit: int = DEFAULT_K8S_PAGE_LIMIT,
    max_pages: int = DEFAULT_K8S_MAX_PAGES,
    max_objects: int = DEFAULT_K8S_MAX_OBJECTS,
) -> dict[str, list[dict[str, Any]]]:
    """Execute read-only GET list queries against the Kubernetes API with bounded pagination."""
    clean_base = validate_endpoint_url(base_url, allow_insecure_http=allow_insecure_http)
    if page_limit < 1 or page_limit > 5000:
        raise TopologyValidationError("page_limit must be in 1..5000")
    if max_pages < 1 or max_pages > 1000:
        raise TopologyValidationError("max_pages must be in 1..1000")
    if max_objects < 1:
        raise TopologyValidationError("max_objects must be >= 1")

    clean_namespaces: list[str] | None = None
    if namespaces:
        clean_namespaces = sorted({validate_k8s_namespace(ns) for ns in namespaces})

    headers: dict[str, str] = {"Accept": "application/json"}
    if bearer_token:
        headers["Authorization"] = f"Bearer {bearer_token}"

    snapshot: dict[str, list[dict[str, Any]]] = {key: [] for key, _, _ in _K8S_RESOURCE_PATHS}
    total_objects = 0

    for resource_key, cluster_path, namespaced_tpl in _K8S_RESOURCE_PATHS:
        paths = (
            [namespaced_tpl.format(ns=urllib.parse.quote(ns, safe="")) for ns in clean_namespaces]
            if clean_namespaces
            else [cluster_path]
        )
        for path in paths:
            continue_token: str | None = None
            pages = 0
            while True:
                pages += 1
                if pages > max_pages:
                    raise HttpClientError(
                        f"Kubernetes list for {path} exceeded max_pages={max_pages}; narrow --namespace"
                    )
                params: dict[str, str] = {"limit": str(page_limit)}
                if continue_token:
                    params["continue"] = continue_token
                url = f"{clean_base}{path}?{urllib.parse.urlencode(params)}"
                resp = transport(
                    HttpRequest(
                        method="GET",
                        url=url,
                        headers=headers,
                        timeout_seconds=timeout_seconds,
                        max_response_bytes=max_response_bytes,
                    )
                )
                if resp.status != 200:
                    raise HttpClientError(
                        f"Kubernetes GET {path} returned HTTP {resp.status}"
                    )
                payload = resp.json()
                if not isinstance(payload, Mapping) or not isinstance(payload.get("items"), list):
                    raise HttpClientError(
                        f"Kubernetes GET {path} returned invalid list payload"
                    )
                items = payload["items"]
                for item in items:
                    if isinstance(item, dict):
                        total_objects += 1
                        if total_objects > max_objects:
                            raise HttpClientError(
                                f"Kubernetes snapshot exceeded max_objects={max_objects}; narrow --namespace"
                            )
                        snapshot[resource_key].append(item)

                meta = payload.get("metadata")
                next_token = meta.get("continue") if isinstance(meta, Mapping) else None
                if not next_token:
                    break
                continue_token = str(next_token)

    return snapshot


def load_k8s_fixture(path: str | Path) -> dict[str, list[dict[str, Any]]]:
    """Load a local JSON fixture of Kubernetes list objects."""
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(raw, Mapping):
        raise TopologyValidationError("Kubernetes fixture must be a JSON object")
    normalized: dict[str, list[dict[str, Any]]] = {}
    for key in ("pods", "replicasets", "deployments", "daemonsets", "statefulsets"):
        value = raw.get(key, [])
        if isinstance(value, Mapping) and isinstance(value.get("items"), list):
            items = value["items"]
        elif isinstance(value, list):
            items = value
        else:
            raise TopologyValidationError(
                f"Kubernetes fixture key {key!r} must be a list or K8s List object"
            )
        normalized[key] = [item for item in items if isinstance(item, dict)]
    return normalized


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
    cluster_slice = ClusterSlice()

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
            if phase in KNOWN_PHASES:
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
    links = evaluate_slice(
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

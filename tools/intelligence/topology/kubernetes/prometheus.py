"""Kubernetes state over time, read from Prometheus (kube-state-metrics).

- Half-open intervals [from_ms, until_ms): from_ms inclusive, until_ms exclusive.
- Never use future evidence to infer past state: no backward extrapolation
  and no gap bridging.
"""

from __future__ import annotations

import json
import math
import re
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
    MAX_WINDOW_MS,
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
    PodObs,
    evaluate_slice,
    validate_k8s_namespace,
)


# Everything the placement rules read: kube-state-metrics, plus scrape health.
PROM_KUBERNETES_METRICS: tuple[str, ...] = (
    "kube_pod_info",
    "kube_pod_owner",
    "kube_replicaset_owner",
    "kube_pod_status_phase",
    "kube_pod_status_ready",
    "kube_deployment_spec_replicas",
    "kube_deployment_status_replicas_available",
    "kube_daemonset_status_desired_number_scheduled",
    "kube_daemonset_status_number_available",
    "kube_daemonset_status_number_ready",
    "kube_statefulset_replicas",
    "kube_statefulset_status_replicas_ready",
    "kube_statefulset_status_replicas_available",
    "up",
)

MAX_TOTAL_STEPS: int = 10_080  # 7 days at 60s resolution
DEFAULT_STEPS_PER_CHUNK: int = 1000
MAX_PROM_PROJECTION_MS: int = 5 * 60 * 1000  # 5 minutes max per-sample forward projection

_PROM_LABEL_NAME_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*$")


def validate_prom_label_name(name: str) -> str:
    if not isinstance(name, str) or not _PROM_LABEL_NAME_RE.fullmatch(name):
        raise TopologyValidationError(
            f"invalid Prometheus label name {name!r}; must match ^[a-zA-Z_][a-zA-Z0-9_]*$"
        )
    return name


def escape_promql_string(value: str) -> str:
    """Escape a string for safe inclusion inside a double-quoted PromQL matcher."""
    return (
        value.replace("\\", "\\\\")
        .replace('"', '\\"')
        .replace("\n", "\\n")
        .replace("\r", "\\r")
        .replace("\t", "\\t")
    )


def build_promql_query(
    metric_name: str,
    *,
    cluster: str | None = None,
    cluster_label: str | None = None,
    namespaces: Sequence[str] | None = None,
    extra_matchers: Mapping[str, str] | None = None,
) -> str:
    """Construct a safe, read-only PromQL vector selector with explicit scoping."""
    validate_prom_label_name(metric_name)
    matchers: list[str] = []

    if cluster_label is not None:
        validate_prom_label_name(cluster_label)
        if not cluster:
            raise TopologyValidationError("cluster must be provided when cluster_label is set")
        validate_non_empty_text(cluster, "cluster")
        matchers.append(f'{cluster_label}="{escape_promql_string(cluster)}"')

    if namespaces:
        clean_ns = sorted({validate_k8s_namespace(ns) for ns in namespaces})
        if len(clean_ns) == 1:
            matchers.append(f'namespace="{escape_promql_string(clean_ns[0])}"')
        else:
            joined = "|".join(re.escape(ns) for ns in clean_ns)
            matchers.append(f'namespace=~"{escape_promql_string(joined)}"')

    if metric_name == "kube_pod_status_ready":
        matchers.append('condition="true"')

    if extra_matchers:
        for k in sorted(extra_matchers.keys()):
            validate_prom_label_name(k)
            v = validate_non_empty_text(extra_matchers[k], f"matcher {k}")
            matchers.append(f'{k}="{escape_promql_string(v)}"')

    if matchers:
        return f"{metric_name}{{{','.join(matchers)}}}"
    return metric_name


def compute_query_chunks(
    from_ms: int,
    until_ms: int,
    step_ms: int,
    *,
    steps_per_chunk: int = DEFAULT_STEPS_PER_CHUNK,
    max_total_steps: int = MAX_TOTAL_STEPS,
) -> list[tuple[int, int]]:
    """Split [from_ms, until_ms) into bounded (start_ms, end_ms_inclusive) query_range chunks.

    Each returned pair (chunk_start_ms, chunk_end_inclusive_ms) aligns to the step grid
    from `from_ms` and guarantees `chunk_end_inclusive_ms < until_ms` so Prometheus never
    evaluates at or beyond the exclusive upper bound `until_ms`.
    """
    validate_window(from_ms, until_ms)
    if isinstance(step_ms, bool) or not isinstance(step_ms, int) or step_ms < 1000:
        raise TopologyValidationError("step_ms must be an integer >= 1000 (1 second)")
    if steps_per_chunk < 1:
        raise TopologyValidationError("steps_per_chunk must be >= 1")

    last_idx = (until_ms - 1 - from_ms) // step_ms
    total_steps = last_idx + 1
    if total_steps > max_total_steps:
        raise TopologyValidationError(
            f"query requires {total_steps} steps, exceeding maximum {max_total_steps}; "
            "increase --step-seconds or shorten the replay window"
        )

    chunks: list[tuple[int, int]] = []
    idx = 0
    while idx < total_steps:
        end_idx = min(idx + steps_per_chunk - 1, total_steps - 1)
        chunk_start = from_ms + idx * step_ms
        chunk_end_inclusive = from_ms + end_idx * step_ms
        chunks.append((chunk_start, chunk_end_inclusive))
        idx = end_idx + 1
    return chunks


def _format_prom_seconds(ms: int) -> str:
    if ms % 1000 == 0:
        return str(ms // 1000)
    return f"{ms / 1000.0:.3f}".rstrip("0").rstrip(".")


def fetch_prometheus_metrics(
    *,
    base_url: str,
    transport: Transport,
    cluster: str,
    from_ms: int,
    until_ms: int,
    step_ms: int,
    cluster_label: str | None = None,
    namespaces: Sequence[str] | None = None,
    extra_matchers: Mapping[str, str] | None = None,
    bearer_token: str | None = None,
    allow_insecure_http: bool = False,
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
    max_response_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
    steps_per_chunk: int = DEFAULT_STEPS_PER_CHUNK,
    metrics: Sequence[str] = PROM_KUBERNETES_METRICS,
) -> dict[str, list[dict[str, Any]]]:
    """Execute read-only GET /api/v1/query_range queries for kube-state-metrics."""
    clean_base = validate_endpoint_url(base_url, allow_insecure_http=allow_insecure_http)
    validate_non_empty_text(cluster, "cluster")
    chunks = compute_query_chunks(
        from_ms,
        until_ms,
        step_ms,
        steps_per_chunk=steps_per_chunk,
    )

    headers: dict[str, str] = {"Accept": "application/json"}
    if bearer_token:
        headers["Authorization"] = f"Bearer {bearer_token}"

    step_param = _format_prom_seconds(step_ms)
    collected: dict[str, list[dict[str, Any]]] = {}
    remaining_samples = 500_000
    remaining_bytes = 32 * 1024 * 1024

    for metric_name in metrics:
        selector = build_promql_query(
            metric_name,
            cluster=cluster,
            cluster_label=cluster_label,
            namespaces=namespaces,
            extra_matchers=extra_matchers,
        )
        # A matrix timestamp is the evaluation time. Without checking the
        # underlying sample, Prometheus lookback can fill missing intervals.
        freshness = _format_prom_seconds(min(step_ms, 300_000))
        value = f"({selector} == 1)" if metric_name == "kube_pod_status_phase" else selector
        promql = f"{value} and (timestamp({selector}) > time() - {freshness})"
        series_list: list[dict[str, Any]] = []
        for chunk_start_ms, chunk_end_ms in chunks:
            query_params = urllib.parse.urlencode(
                {
                    "query": promql,
                    "start": _format_prom_seconds(chunk_start_ms),
                    "end": _format_prom_seconds(chunk_end_ms),
                    "step": step_param,
                }
            )
            url = f"{clean_base}/api/v1/query_range?{query_params}"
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
                    f"Prometheus query_range for {metric_name} returned HTTP {resp.status}"
                )
            remaining_bytes -= len(resp.body)
            if remaining_bytes < 0:
                raise HttpClientError("Prometheus response budget exceeded; narrow the window or namespaces")
            payload = resp.json()
            if not isinstance(payload, Mapping) or payload.get("status") != "success" or payload.get("warnings"):
                raise HttpClientError(f"Failed or partial Prometheus response for {metric_name}")
            data = payload.get("data")
            if not isinstance(data, Mapping) or data.get("resultType") != "matrix":
                raise HttpClientError(
                    f"Prometheus query_range for {metric_name} did not return a matrix result"
                )
            result = data.get("result")
            if not isinstance(result, list):
                raise HttpClientError(
                    f"Prometheus query_range for {metric_name} returned invalid result array"
                )
            for item in result:
                labels = item.get("metric") if isinstance(item, dict) else None
                if (not isinstance(labels, dict) or not all(isinstance(v, str) for v in labels.values())
                        or not isinstance(item.get("values"), list) or not item["values"]):
                    raise HttpClientError(f"Malformed Prometheus series for {metric_name}")
                if ((cluster_label and labels.get(cluster_label) != cluster)
                        or (not cluster_label and labels.get("cluster", cluster) != cluster)
                        or (namespaces and labels.get("namespace") not in namespaces)):
                    raise HttpClientError(f"Prometheus returned out-of-scope series for {metric_name}")
                remaining_samples -= len(item["values"])
                if remaining_samples < 0:
                    raise HttpClientError("Prometheus sample budget exceeded; narrow the window or namespaces")
                previous = chunk_start_ms - 1
                for pair in item["values"]:
                    if (not isinstance(pair, list) or len(pair) != 2 or type(pair[0]) not in (int, float)
                            or not 0 <= pair[0] <= 253402300800 or not math.isfinite(pair[0])):
                        raise HttpClientError("Invalid Prometheus evaluation timestamp")
                    ts = round(pair[0] * 1000)
                    if not previous < ts <= chunk_end_ms or (ts - chunk_start_ms) % step_ms:
                        raise HttpClientError("Prometheus returned samples outside the requested evaluation grid")
                    previous = ts
                series_list.append(item)
        collected[metric_name] = series_list

    return collected


def load_prom_fixture(path: str | Path) -> dict[str, list[dict[str, Any]]]:
    """Load a local JSON fixture of Prometheus query_range matrix results.

    Accepts either:
      - {"metrics": {"kube_pod_info": [...], ...}}
      - {"kube_pod_info": [...], ...}
    where each metric value may be a list of series or a full Prometheus envelope
    {"status": "success", "data": {"resultType": "matrix", "result": [...]}}.
    """
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(raw, Mapping):
        raise TopologyValidationError("Prometheus fixture must be a JSON object")
    source_map = raw["metrics"] if "metrics" in raw and isinstance(raw["metrics"], Mapping) else raw
    normalized: dict[str, list[dict[str, Any]]] = {}
    for metric_name, value in source_map.items():
        if not isinstance(metric_name, str):
            continue
        if isinstance(value, Mapping) and isinstance(value.get("data"), Mapping):
            series = value["data"].get("result", [])
        else:
            series = value
        if not isinstance(series, list):
            raise TopologyValidationError(
                f"Prometheus fixture metric {metric_name!r} must be a list of series"
            )
        normalized[metric_name] = [s for s in series if isinstance(s, dict)]
    return normalized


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
      - kube_daemonset_status_desired_number_scheduled (optional)
      - kube_daemonset_status_number_available (optional)
      - kube_daemonset_status_number_ready (optional)
      - kube_statefulset_replicas (optional)
      - kube_statefulset_status_replicas_ready (optional)
      - kube_statefulset_status_replicas_available (optional)
      - up (optional)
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
    slices: dict[int, ClusterSlice] = {}

    def get_slice(ts_ms: int) -> ClusterSlice:
        sl = slices.get(ts_ms)
        if sl is None:
            sl = ClusterSlice()
            slices[ts_ms] = sl
        return sl

    def pod_observation(ts_ms: int, labels: Mapping[str, str]) -> PodObs:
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
        if not ns or not pod_name or phase not in KNOWN_PHASES:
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
        ("kube_daemonset_status_desired_number_scheduled", "daemonset", "daemonset", "desired"),
        ("kube_daemonset_status_number_available", "daemonset", "daemonset", "available"),
        ("kube_daemonset_status_number_ready", "daemonset", "daemonset", "ready"),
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

    # 7. Scrape targets. Static jobs without a namespace are not Kubernetes.
    for ts_ms, labels, raw_val in _iter_prom_samples(
        metrics.get("up", ()),
        from_ms=from_ms,
        until_ms=until_ms,
        namespace_filter=ns_filter,
        stats=stats,
    ):
        up = _parse_prom_bool_indicator(raw_val)
        if up is None:
            stats.ignored_invalid_samples += 1
            continue
        ns, job, node, pod_name = (str(labels.get(k, "")).strip() for k in ("namespace", "job", "node", "pod"))
        if ns and job:
            get_slice(ts_ms).targets.setdefault((ns, job), []).append((node, pod_name, up))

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
        links = evaluate_slice(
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

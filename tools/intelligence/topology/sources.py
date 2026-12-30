"""Read-only Prometheus KSM and Kubernetes API clients plus local fixture loaders."""

from __future__ import annotations

import json
import math
import re
import urllib.parse
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence

from .http_client import (
    DEFAULT_MAX_RESPONSE_BYTES,
    DEFAULT_TIMEOUT_SECONDS,
    HttpClientError,
    HttpRequest,
    Transport,
    validate_endpoint_url,
)
from .models import TopologyValidationError, validate_non_empty_text, validate_window

# KSM metrics queried in read-only Prometheus mode.
PROM_KSM_METRICS: tuple[str, ...] = (
    "kube_pod_info",
    "kube_pod_owner",
    "kube_replicaset_owner",
    "kube_pod_status_phase",
    "kube_pod_status_ready",
    "kube_deployment_spec_replicas",
    "kube_deployment_status_replicas_available",
    "kube_deployment_status_replicas_unavailable",
    "kube_daemonset_status_desired_number_scheduled",
    "kube_daemonset_status_number_available",
    "kube_daemonset_status_number_ready",
    "kube_daemonset_status_number_unavailable",
    "kube_statefulset_replicas",
    "kube_statefulset_status_replicas_ready",
    "kube_statefulset_status_replicas_available",
)

MAX_TOTAL_STEPS: int = 10_080  # 7 days at 60s resolution
DEFAULT_STEPS_PER_CHUNK: int = 1000
DEFAULT_K8S_PAGE_LIMIT: int = 500
DEFAULT_K8S_MAX_PAGES: int = 100
DEFAULT_K8S_MAX_OBJECTS: int = 50_000

_PROM_LABEL_NAME_RE = re.compile(r"^[a-zA-Z_][a-zA-Z0-9_]*$")
_K8S_NAMESPACE_RE = re.compile(r"^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$")


def validate_prom_label_name(name: str) -> str:
    if not isinstance(name, str) or not _PROM_LABEL_NAME_RE.fullmatch(name):
        raise TopologyValidationError(
            f"invalid Prometheus label name {name!r}; must match ^[a-zA-Z_][a-zA-Z0-9_]*$"
        )
    return name


def validate_k8s_namespace(namespace: str) -> str:
    if not isinstance(namespace, str) or not _K8S_NAMESPACE_RE.fullmatch(namespace):
        raise TopologyValidationError(
            f"invalid Kubernetes namespace {namespace!r}; must be an RFC 1123 DNS label"
        )
    return namespace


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


def fetch_prometheus_ksm_metrics(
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
    metrics: Sequence[str] = PROM_KSM_METRICS,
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

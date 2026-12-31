"""Standalone Python 3 stdlib CLI for opt-in read-only Triage topology discovery and replay."""

from __future__ import annotations

import argparse
import dataclasses
import datetime
import json
import os
import secrets
import stat
import sys
import time
from pathlib import Path
from typing import Any, Sequence

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from topology.http_client import (
        DEFAULT_MAX_RESPONSE_BYTES,
        DEFAULT_TIMEOUT_SECONDS,
        HttpClientError,
        Transport,
        load_secret_token,
        make_urllib_transport,
    )
    from topology.kubernetes.api import (
        DEFAULT_K8S_MAX_OBJECTS,
        DEFAULT_K8S_MAX_PAGES,
        DEFAULT_K8S_PAGE_LIMIT,
        DEFAULT_SNAPSHOT_TTL_MS,
        fetch_k8s_snapshot,
        infer_from_k8s_snapshot,
        load_k8s_fixture,
    )
    from topology.kubernetes.placement import InferenceStats
    from topology.kubernetes.prometheus import (
        DEFAULT_STEPS_PER_CHUNK,
        fetch_prometheus_ksm_metrics,
        infer_from_prometheus_metrics,
        load_prom_fixture,
    )
    from topology.models import (
        MAX_EDGES,
        MAX_WINDOW_MS,
        TopologyEdge,
        TopologyValidationError,
        apply_edge_limit,
        coalesce_edges,
        format_topology_document,
        parse_topology_document,
        validate_window,
    )
    from topology.replay import (
        build_replay_payload,
        serialize_replay_payload,
        submit_intelligence_replay,
    )
else:
    from .http_client import (
        DEFAULT_MAX_RESPONSE_BYTES,
        DEFAULT_TIMEOUT_SECONDS,
        HttpClientError,
        Transport,
        load_secret_token,
        make_urllib_transport,
    )
    from .kubernetes.api import (
        DEFAULT_K8S_MAX_OBJECTS,
        DEFAULT_K8S_MAX_PAGES,
        DEFAULT_K8S_PAGE_LIMIT,
        DEFAULT_SNAPSHOT_TTL_MS,
        fetch_k8s_snapshot,
        infer_from_k8s_snapshot,
        load_k8s_fixture,
    )
    from .kubernetes.placement import InferenceStats
    from .kubernetes.prometheus import (
        DEFAULT_STEPS_PER_CHUNK,
        fetch_prometheus_ksm_metrics,
        infer_from_prometheus_metrics,
        load_prom_fixture,
    )
    from .models import (
        MAX_EDGES,
        MAX_WINDOW_MS,
        TopologyEdge,
        TopologyValidationError,
        apply_edge_limit,
        coalesce_edges,
        format_topology_document,
        parse_topology_document,
        validate_window,
    )
    from .replay import (
        build_replay_payload,
        serialize_replay_payload,
        submit_intelligence_replay,
    )


def _now_ms() -> int:
    return int(time.time() * 1000)


def parse_timestamp_arg(
    *,
    ms_value: int | None,
    iso_value: str | None,
    name: str,
) -> int | None:
    if ms_value is not None and iso_value is not None:
        raise TopologyValidationError(f"specify either --{name}-ms or --{name}, not both")
    if ms_value is not None:
        return ms_value
    if iso_value is not None:
        raw = iso_value.strip()
        if raw.endswith("Z"):
            raw = raw[:-1] + "+00:00"
        try:
            dt = datetime.datetime.fromisoformat(raw)
        except ValueError as exc:
            raise TopologyValidationError(
                f"invalid ISO-8601 timestamp for --{name}: {iso_value!r}"
            ) from exc
        if dt.tzinfo is None:
            raise TopologyValidationError(
                f"--{name} timestamp must include an explicit timezone offset or 'Z'"
            )
        return int(round(dt.timestamp() * 1000))
    return None


def parse_key_value_matchers(items: Sequence[str] | None) -> dict[str, str]:
    matchers: dict[str, str] = {}
    if not items:
        return matchers
    for item in items:
        if "=" not in item:
            raise TopologyValidationError(
                f"invalid --prom-matcher {item!r}; expected KEY=VALUE"
            )
        key, value = item.split("=", 1)
        key = key.strip()
        if not key or not value:
            raise TopologyValidationError(
                f"invalid --prom-matcher {item!r}; both KEY and VALUE must be non-empty"
            )
        matchers[key] = value
    return matchers


def write_secure_local_file(path: Path, content: str) -> None:
    """Atomically write a local file with owner-only permissions (0600)."""
    parent = path.parent
    parent.mkdir(parents=True, exist_ok=True)
    tmp_name = f".{path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
    tmp_path = parent / tmp_name
    fd = os.open(
        str(tmp_path),
        os.O_WRONLY | os.O_CREAT | os.O_EXCL,
        0o600,
    )
    try:
        os.chmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(content)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(str(tmp_path), str(path))
    except BaseException:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _dump_json(obj: Any, *, compact: bool) -> str:
    if compact:
        return json.dumps(obj, separators=(",", ":")) + "\n"
    return json.dumps(obj, indent=2) + "\n"


def _emit_output(text: str, out_path: str | None) -> None:
    if out_path:
        write_secure_local_file(Path(out_path), text)
    else:
        sys.stdout.write(text)


def _read_json_input(path: str) -> Any:
    try:
        if path == "-":
            raw_text = sys.stdin.read()
        else:
            raw_text = Path(path).read_text(encoding="utf-8")
    except OSError as exc:
        raise TopologyValidationError(f"failed to read {path!r}: {exc.strerror or exc}") from exc
    try:
        return json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise TopologyValidationError(f"invalid JSON in {path!r}: {exc}") from exc


def _add_tls_and_http_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--ca-file",
        default=None,
        help="Path to PEM CA bundle for TLS verification",
    )
    parser.add_argument(
        "--client-cert",
        default=None,
        help="Path to PEM client certificate for mTLS",
    )
    parser.add_argument(
        "--client-key",
        default=None,
        help="Path to PEM client private key for mTLS",
    )
    parser.add_argument(
        "--allow-insecure-http",
        action="store_true",
        help="Explicitly allow plaintext http:// to non-loopback hosts (discouraged)",
    )
    parser.add_argument(
        "--timeout-seconds",
        type=float,
        default=DEFAULT_TIMEOUT_SECONDS,
        help=f"Per-request HTTP timeout in seconds (default: {DEFAULT_TIMEOUT_SECONDS})",
    )
    parser.add_argument(
        "--max-response-bytes",
        type=int,
        default=DEFAULT_MAX_RESPONSE_BYTES,
        help=f"Maximum HTTP response body size in bytes (default: {DEFAULT_MAX_RESPONSE_BYTES})",
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="triage-topology",
        description=(
            "Opt-in read-only Kubernetes topology discovery for Triage intelligence replay. "
            "Produces bounded, time-versioned topology JSON with no direct database writes."
        ),
    )
    sub = parser.add_subparsers(dest="command", required=True)

    # --- discover ---
    p_disc = sub.add_parser(
        "discover",
        help="Discover read-only topology from Prometheus kube-state-metrics or Kubernetes API",
    )
    p_disc.add_argument(
        "--mode",
        choices=("prometheus", "k8s"),
        required=True,
        help="Discovery backend: historical Prometheus KSM ('prometheus') or current Kubernetes API ('k8s')",
    )
    p_disc.add_argument(
        "--source-id",
        required=True,
        help="Explicit Triage source_id to stamp onto emitted topology edges",
    )
    p_disc.add_argument(
        "--cluster",
        required=True,
        help="Explicit cluster identifier to scope discovery and stamp onto emitted edges",
    )
    p_disc.add_argument(
        "--namespace",
        action="append",
        dest="namespaces",
        default=None,
        help="Restrict discovery to namespace (repeatable; recommended for large clusters)",
    )
    p_disc.add_argument(
        "--from-ms",
        type=int,
        default=None,
        help="Inclusive window start timestamp in Unix epoch milliseconds",
    )
    p_disc.add_argument(
        "--from",
        dest="from_iso",
        default=None,
        help="Inclusive window start timestamp as ISO-8601 with timezone (e.g. 2026-01-15T10:00:00Z)",
    )
    p_disc.add_argument(
        "--until-ms",
        type=int,
        default=None,
        help="Exclusive window end timestamp in Unix epoch milliseconds",
    )
    p_disc.add_argument(
        "--until",
        dest="until_iso",
        default=None,
        help="Exclusive window end timestamp as ISO-8601 with timezone (e.g. 2026-01-15T11:00:00Z)",
    )

    # Prometheus options
    p_disc.add_argument(
        "--prom-url",
        default=None,
        help="Prometheus base URL (e.g. https://prometheus.example.com)",
    )
    p_disc.add_argument(
        "--prom-fixture",
        default=None,
        help="Local JSON fixture file of Prometheus query_range results (offline mode, no network)",
    )
    p_disc.add_argument(
        "--prom-cluster-label",
        default=None,
        help="Optional Prometheus label name to match against --cluster (e.g. 'cluster')",
    )
    p_disc.add_argument(
        "--prom-matcher",
        action="append",
        dest="prom_matchers",
        default=None,
        help="Additional exact PromQL matcher KEY=VALUE (repeatable)",
    )
    p_disc.add_argument(
        "--prom-token-env",
        default="TRIAGE_TOPOLOGY_PROM_TOKEN",
        help="Environment variable containing Prometheus bearer token (default: TRIAGE_TOPOLOGY_PROM_TOKEN)",
    )
    p_disc.add_argument(
        "--prom-token-file",
        default=None,
        help="Path to file containing Prometheus bearer token (preferred over env)",
    )
    p_disc.add_argument(
        "--step-seconds",
        type=int,
        default=60,
        help="Prometheus query_range step in seconds (default: 60; per-sample projection capped at 300s)",
    )
    p_disc.add_argument(
        "--steps-per-chunk",
        type=int,
        default=DEFAULT_STEPS_PER_CHUNK,
        help=f"Maximum steps per Prometheus query_range chunk (default: {DEFAULT_STEPS_PER_CHUNK})",
    )

    # Kubernetes options
    p_disc.add_argument(
        "--history-minutes", type=int,
        help="Keep a rolling Kubernetes placement history in --out (1–10080 minutes, including snapshot TTL)",
    )
    p_disc.add_argument(
        "--every", type=int,
        help="Refresh live Kubernetes history every N seconds (minimum 30); default one snapshot",
    )
    p_disc.add_argument(
        "--k8s-url",
        default=None,
        help="Kubernetes API server base URL (e.g. https://k8s-api.example.com:6443)",
    )
    p_disc.add_argument(
        "--k8s-fixture",
        default=None,
        help="Local JSON fixture file of Kubernetes API list objects (offline mode, no network)",
    )
    p_disc.add_argument(
        "--k8s-token-env",
        default="TRIAGE_TOPOLOGY_K8S_TOKEN",
        help="Environment variable containing Kubernetes bearer token (default: TRIAGE_TOPOLOGY_K8S_TOKEN)",
    )
    p_disc.add_argument(
        "--k8s-token-file",
        default=None,
        help="Path to file containing Kubernetes bearer token (e.g. service account token)",
    )
    p_disc.add_argument(
        "--observed-at-ms",
        type=int,
        default=None,
        help="Override observation timestamp in epoch ms (allowed only with --k8s-fixture; forbidden with live --k8s-url)",
    )
    p_disc.add_argument(
        "--snapshot-ttl-ms",
        type=int,
        default=DEFAULT_SNAPSHOT_TTL_MS,
        help=f"Validity horizon for a current K8s snapshot in ms (default: {DEFAULT_SNAPSHOT_TTL_MS})",
    )
    p_disc.add_argument(
        "--k8s-page-limit",
        type=int,
        default=DEFAULT_K8S_PAGE_LIMIT,
        help=f"Kubernetes API pagination page size (default: {DEFAULT_K8S_PAGE_LIMIT})",
    )
    p_disc.add_argument(
        "--k8s-max-pages",
        type=int,
        default=DEFAULT_K8S_MAX_PAGES,
        help=f"Maximum pages per Kubernetes list request (default: {DEFAULT_K8S_MAX_PAGES})",
    )
    p_disc.add_argument(
        "--k8s-max-objects",
        type=int,
        default=DEFAULT_K8S_MAX_OBJECTS,
        help=f"Maximum total Kubernetes objects fetched (default: {DEFAULT_K8S_MAX_OBJECTS})",
    )

    _add_tls_and_http_args(p_disc)

    p_disc.add_argument(
        "--max-edges",
        type=int,
        default=MAX_EDGES,
        help=f"Maximum emitted edges (1..{MAX_EDGES}, default: {MAX_EDGES})",
    )
    p_disc.add_argument(
        "--on-limit",
        choices=("error", "truncate"),
        default="error",
        help="Behavior when coalesced edges exceed --max-edges (default: error)",
    )
    p_disc.add_argument(
        "--format",
        choices=("topology", "replay"),
        default="topology",
        help="Output JSON shape: 'topology' ({\"topology\":[...]}) or 'replay' (intelligence_replay body)",
    )
    p_disc.add_argument(
        "--out",
        default=None,
        help="Write JSON atomically to local file (mode 0600) instead of stdout",
    )
    p_disc.add_argument(
        "--compact",
        action="store_true",
        help="Emit compact single-line JSON",
    )
    p_disc.add_argument(
        "--stats",
        action="store_true",
        help="Write diagnostic inference statistics as JSON to stderr",
    )

    # --- validate ---
    p_val = sub.add_parser(
        "validate",
        help="Validate a topology JSON file against Triage replay schema and bounds",
    )
    p_val.add_argument(
        "path",
        help="Path to topology JSON file (or '-' for stdin)",
    )
    p_val.add_argument("--from-ms", type=int, default=None, help="Optional inclusive window start ms")
    p_val.add_argument("--from", dest="from_iso", default=None, help="Optional inclusive window start ISO-8601")
    p_val.add_argument("--until-ms", type=int, default=None, help="Optional exclusive window end ms")
    p_val.add_argument("--until", dest="until_iso", default=None, help="Optional exclusive window end ISO-8601")
    p_val.add_argument(
        "--max-edges",
        type=int,
        default=MAX_EDGES,
        help=f"Maximum allowed edges (1..{MAX_EDGES}, default: {MAX_EDGES})",
    )

    # --- replay ---
    p_rep = sub.add_parser(
        "replay",
        help="Submit validated topology to POST /api/ops/intelligence_replay (or --dry-run)",
    )
    p_rep.add_argument(
        "--topology",
        required=True,
        help="Path to topology JSON file (or '-' for stdin)",
    )
    p_rep.add_argument("--from-ms", type=int, default=None, help="Inclusive replay start ms")
    p_rep.add_argument("--from", dest="from_iso", default=None, help="Inclusive replay start ISO-8601")
    p_rep.add_argument("--until-ms", type=int, default=None, help="Exclusive replay end ms")
    p_rep.add_argument("--until", dest="until_iso", default=None, help="Exclusive replay end ISO-8601")
    p_rep.add_argument(
        "--triage-url",
        default=None,
        help="Triage API base URL (e.g. https://triage.example.com or http://127.0.0.1:8080)",
    )
    p_rep.add_argument(
        "--triage-token-env",
        default="TRIAGE_API_TOKEN",
        help="Environment variable containing Triage API bearer token (default: TRIAGE_API_TOKEN)",
    )
    p_rep.add_argument(
        "--triage-token-file",
        default=None,
        help="Path to file containing Triage API bearer token",
    )
    p_rep.add_argument(
        "--dry-run",
        action="store_true",
        help="Validate and output the exact POST /api/ops/intelligence_replay body without network calls",
    )
    p_rep.add_argument(
        "--out",
        default=None,
        help="Write response (or --dry-run body) atomically to local file (mode 0600)",
    )
    p_rep.add_argument("--compact", action="store_true", help="Emit compact single-line JSON")
    _add_tls_and_http_args(p_rep)

    return parser


def _make_transport(args: argparse.Namespace, injected_transport: Transport | None) -> Transport:
    if injected_transport is not None:
        return injected_transport
    return make_urllib_transport(
        ca_file=args.ca_file,
        client_cert=args.client_cert,
        client_key=args.client_key,
        allow_insecure_http=args.allow_insecure_http,
    )


def _read_private(path: Path) -> dict[str, Any] | None:
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise TopologyValidationError("Placement history must be a private regular file (0600)")
        try:
            data = json.load(stream)
        except ValueError as exc:
            raise TopologyValidationError("Invalid placement history JSON") from exc
        if not isinstance(data, dict):
            raise TopologyValidationError("Expected a placement history object")
        return data


def _append_snapshot(args: argparse.Namespace, previous: list[TopologyEdge], edges: list[TopologyEdge],
                     observed: int, expires: int) -> list[TopologyEdge]:
    """Replace the previous projection from observation time, including lost evidence."""
    cutoff = max(0, max(observed, expires) - args.history_minutes * 60_000)
    prefix = []
    for edge in previous:
        if (edge.cluster != args.cluster or edge.source_id != args.source_id
                or (args.namespaces and edge.namespace not in args.namespaces)):
            raise TopologyValidationError("Use a separate history file for each discovery scope")
        if edge.from_ms > observed:
            raise TopologyValidationError("Cannot append a snapshot before existing placements")
        start, end = max(cutoff, edge.from_ms), min(observed, edge.until_ms)
        if start < end:
            prefix.append(dataclasses.replace(edge, from_ms=start, until_ms=end))
    # Never discard a conflicting edge to fit the limit.
    bounded, _ = apply_edge_limit(coalesce_edges([*prefix, *edges]), max_edges=args.max_edges)
    return bounded


def _save_snapshot(args: argparse.Namespace, edges: list[TopologyEdge], observed: int, expires: int) -> None:
    # Keep the exported JSON interchangeable with a one-shot topology file.
    # The lock must survive replacement of both the data and its metadata.
    try:
        import fcntl
    except ImportError as exc:
        raise TopologyValidationError("Rolling history requires POSIX file locking") from exc
    path = Path(args.out)
    path.parent.mkdir(parents=True, exist_ok=True)
    state_path = path.with_name(f".{path.name}.state")
    lock_path = path.with_name(f".{path.name}.lock")
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    with os.fdopen(fd, "r+b"):
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise TopologyValidationError("Invalid placement history lock")
        fcntl.flock(fd, fcntl.LOCK_EX)
        scope = [args.source_id, args.cluster, sorted(set(args.namespaces or []))]
        metadata = _read_private(state_path)
        document = _read_private(path)
        if metadata is None:
            if document is not None:
                raise TopologyValidationError("Start a new history file; existing file lacks discovery scope")
        else:
            if metadata.get("scope") != scope or type(metadata.get("observed_ms")) is not int:
                raise TopologyValidationError("Use a separate history file for each discovery scope")
            if observed < metadata["observed_ms"]:
                raise TopologyValidationError("Snapshot predates the last observation")
        previous = parse_topology_document(document) if document is not None else []
        combined = _append_snapshot(args, previous, edges, observed, expires)
        text = _dump_json(format_topology_document(combined), compact=args.compact)
        # A crash between renames may skip an observation, but cannot allow
        # an older snapshot to overwrite a newer successful one.
        write_secure_local_file(state_path, json.dumps({"scope": scope, "observed_ms": observed}))
        write_secure_local_file(path, text)


def _cmd_discover(args: argparse.Namespace, transport: Transport | None) -> int:
    from_ms = parse_timestamp_arg(ms_value=args.from_ms, iso_value=args.from_iso, name="from")
    until_ms = parse_timestamp_arg(ms_value=args.until_ms, iso_value=args.until_iso, name="until")
    if args.history_minutes is not None:
        if (args.mode != "k8s" or not args.out or args.format != "topology" or args.on_limit != "error"
                or from_ms is not None or until_ms is not None):
            raise TopologyValidationError(
                "--history-minutes requires Kubernetes discovery with --out, automatic time bounds and no truncation")
        if not args.snapshot_ttl_ms <= args.history_minutes * 60_000 <= MAX_WINDOW_MS:
            raise TopologyValidationError("History must cover the snapshot TTL and cannot exceed seven days")

    if args.mode == "prometheus":
        if bool(args.prom_url) == bool(args.prom_fixture):
            raise TopologyValidationError(
                "in --mode prometheus, specify exactly one of --prom-url or --prom-fixture"
            )
        if from_ms is None or until_ms is None:
            raise TopologyValidationError(
                "in --mode prometheus, both --from-ms/--from and --until-ms/--until are required"
            )
        validate_window(from_ms, until_ms)
        if args.step_seconds < 1:
            raise TopologyValidationError("--step-seconds must be >= 1")
        step_ms = args.step_seconds * 1000
        extra_matchers = parse_key_value_matchers(args.prom_matchers)

        if args.prom_fixture:
            metrics = load_prom_fixture(args.prom_fixture)
        else:
            token = load_secret_token(
                token_file=args.prom_token_file,
                token_env=args.prom_token_env,
                label="Prometheus token",
            )
            metrics = fetch_prometheus_ksm_metrics(
                base_url=args.prom_url,
                transport=_make_transport(args, transport),
                cluster=args.cluster,
                from_ms=from_ms,
                until_ms=until_ms,
                step_ms=step_ms,
                cluster_label=args.prom_cluster_label,
                namespaces=args.namespaces,
                extra_matchers=extra_matchers,
                bearer_token=token,
                allow_insecure_http=args.allow_insecure_http,
                timeout_seconds=args.timeout_seconds,
                max_response_bytes=args.max_response_bytes,
                steps_per_chunk=args.steps_per_chunk,
            )

        edges, stats = infer_from_prometheus_metrics(
            metrics,
            source_id=args.source_id,
            cluster=args.cluster,
            from_ms=from_ms,
            until_ms=until_ms,
            step_ms=step_ms,
            namespaces=args.namespaces,
            max_edges=args.max_edges,
            on_limit=args.on_limit,
        )
    else:
        if bool(args.k8s_url) == bool(args.k8s_fixture):
            raise TopologyValidationError(
                "in --mode k8s, specify exactly one of --k8s-url or --k8s-fixture"
            )
        if (from_ms is None) != (until_ms is None):
            raise TopologyValidationError(
                "specify both --from-ms/--from and --until-ms/--until, or omit both for a current snapshot window"
            )
        if from_ms is not None and until_ms is not None:
            validate_window(from_ms, until_ms)

        if args.k8s_fixture:
            observed_at_ms = args.observed_at_ms if args.observed_at_ms is not None else _now_ms()
            fetch_started_at_ms = observed_at_ms
            snapshot = load_k8s_fixture(args.k8s_fixture)
        else:
            if args.observed_at_ms is not None:
                raise TopologyValidationError(
                    "--observed-at-ms cannot be used with live --k8s-url "
                    "(prevents backdating live snapshots; only allowed with --k8s-fixture)"
                )
            token = load_secret_token(
                token_file=args.k8s_token_file,
                token_env=args.k8s_token_env,
                label="Kubernetes token",
            )
            fetch_started_at_ms = _now_ms()
            snapshot = fetch_k8s_snapshot(
                base_url=args.k8s_url,
                transport=_make_transport(args, transport),
                namespaces=args.namespaces,
                bearer_token=token,
                allow_insecure_http=args.allow_insecure_http,
                timeout_seconds=args.timeout_seconds,
                max_response_bytes=args.max_response_bytes,
                page_limit=args.k8s_page_limit,
                max_pages=args.k8s_max_pages,
                max_objects=args.k8s_max_objects,
            )
            observed_at_ms = max(fetch_started_at_ms, _now_ms())

        if from_ms is None and until_ms is None:
            expires_at_ms = fetch_started_at_ms + args.snapshot_ttl_ms
            from_ms = observed_at_ms if observed_at_ms < expires_at_ms else fetch_started_at_ms
            until_ms = expires_at_ms
            validate_window(from_ms, until_ms)

        edges, stats = infer_from_k8s_snapshot(
            snapshot,
            source_id=args.source_id,
            cluster=args.cluster,
            from_ms=from_ms,
            until_ms=until_ms,
            observed_at_ms=observed_at_ms,
            fetch_started_at_ms=fetch_started_at_ms,
            snapshot_ttl_ms=args.snapshot_ttl_ms,
            namespaces=args.namespaces,
            max_edges=args.max_edges,
            on_limit=args.on_limit,
        )
    if args.history_minutes is not None:
        _save_snapshot(args, edges, observed_at_ms, until_ms)
    elif args.format == "replay":
        replay_payload = build_replay_payload(
            from_ms=from_ms,
            until_ms=until_ms,
            edges=edges,
        )
        serialize_replay_payload(replay_payload)
        doc: dict[str, Any] = replay_payload.to_dict()
        _emit_output(_dump_json(doc, compact=args.compact), args.out)
    else:
        _emit_output(_dump_json(format_topology_document(edges), compact=args.compact), args.out)

    if args.stats:
        sys.stderr.write(json.dumps(dataclasses.asdict(stats)) + "\n")
    elif stats.temporal_guard_skipped:
        sys.stderr.write(
            "warning: current Kubernetes snapshot skipped because requested window precedes observed_at_ms "
            "(no future evidence for past state)\n"
        )
    elif stats.truncated:
        sys.stderr.write(
            f"warning: truncated topology from {stats.coalesced_edges} to {len(edges)} edges\n"
        )
    return 0


def _cmd_validate(args: argparse.Namespace) -> int:
    from_ms = parse_timestamp_arg(ms_value=args.from_ms, iso_value=args.from_iso, name="from")
    until_ms = parse_timestamp_arg(ms_value=args.until_ms, iso_value=args.until_iso, name="until")
    if (from_ms is None) != (until_ms is None):
        raise TopologyValidationError("specify both --from-ms/--from and --until-ms/--until together")
    raw = _read_json_input(args.path)
    edges = parse_topology_document(
        raw,
        from_ms=from_ms,
        until_ms=until_ms,
        max_edges=args.max_edges,
    )
    summary = {
        "valid": True,
        "edge_count": len(edges),
    }
    sys.stdout.write(json.dumps(summary) + "\n")
    return 0


def _cmd_replay(args: argparse.Namespace, transport: Transport | None) -> int:
    from_ms = parse_timestamp_arg(ms_value=args.from_ms, iso_value=args.from_iso, name="from")
    until_ms = parse_timestamp_arg(ms_value=args.until_ms, iso_value=args.until_iso, name="until")
    if from_ms is None or until_ms is None:
        raise TopologyValidationError(
            "replay requires both --from-ms/--from and --until-ms/--until"
        )
    raw = _read_json_input(args.topology)
    edges = parse_topology_document(raw, from_ms=from_ms, until_ms=until_ms)
    payload = build_replay_payload(from_ms=from_ms, until_ms=until_ms, edges=edges)
    serialize_replay_payload(payload)

    if args.dry_run:
        _emit_output(_dump_json(payload.to_dict(), compact=args.compact), args.out)
        return 0

    if not args.triage_url:
        raise TopologyValidationError("replay requires --triage-url unless --dry-run is set")

    token = load_secret_token(
        token_file=args.triage_token_file,
        token_env=args.triage_token_env,
        label="Triage API token",
    )
    response = submit_intelligence_replay(
        triage_url=args.triage_url,
        payload=payload,
        transport=_make_transport(args, transport),
        bearer_token=token,
        allow_insecure_http=args.allow_insecure_http,
        timeout_seconds=args.timeout_seconds,
        max_response_bytes=args.max_response_bytes,
    )
    _emit_output(_dump_json(response, compact=args.compact), args.out)
    return 0


def main(
    argv: Sequence[str] | None = None,
    *,
    transport: Transport | None = None,
) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "discover":
            if args.every is None:
                return _cmd_discover(args, transport)
            if not args.k8s_url or args.history_minutes is None or args.every < 30:
                raise TopologyValidationError("--every requires live --k8s-url, --history-minutes and at least 30 seconds")
            while True:
                started = time.monotonic()
                try:
                    _cmd_discover(args, transport)
                except HttpClientError as exc:
                    # Preserve the last successful observation with its original expiry.
                    sys.stderr.write(f"skipped Kubernetes snapshot: {exc}\n")
                time.sleep(max(0, args.every - (time.monotonic() - started)))
        if args.command == "validate":
            return _cmd_validate(args)
        if args.command == "replay":
            return _cmd_replay(args, transport)
        raise TopologyValidationError(f"unknown command: {args.command}")
    except (TopologyValidationError, OSError) as exc:
        sys.stderr.write(f"validation error: {exc}\n")
        return 2
    except HttpClientError as exc:
        sys.stderr.write(f"http error: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

"""Domain models, bounds validation, coalescing, and JSON serialization for topology discovery."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Iterable, Sequence

# Hard bounds aligned with POST /api/ops/intelligence_replay.
MAX_WINDOW_MS: int = 7 * 24 * 60 * 60 * 1000  # 7 days in milliseconds
MAX_TIMESTAMP_MS: int = 253_402_300_799_999  # 9999-12-31T23:59:59.999Z
MAX_EDGES: int = 4096

ALLOWED_KINDS: tuple[str, ...] = (
    "pod",
    "daemonset",
    "deployment",
    "statefulset",
    "target",
)
_ALLOWED_KINDS_SET = frozenset(ALLOWED_KINDS)

_EDGE_KEYS = frozenset(
    {
        "source_id",
        "cluster",
        "namespace",
        "kind",
        "name",
        "node",
        "from_ms",
        "until_ms",
    }
)


class TopologyValidationError(ValueError):
    """Raised when topology data or query parameters violate schema or safety bounds."""


def _is_strict_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def validate_non_empty_text(value: Any, field_name: str, *, max_len: int = 256) -> str:
    """Validate a required non-empty single-line string without control characters."""
    if not isinstance(value, str):
        raise TopologyValidationError(f"{field_name} must be a string")
    if not value or value.strip() != value:
        raise TopologyValidationError(
            f"{field_name} must be non-empty without leading or trailing whitespace"
        )
    if len(value) > max_len:
        raise TopologyValidationError(f"{field_name} exceeds maximum length of {max_len}")
    for ch in value:
        if ord(ch) < 0x20 or ord(ch) == 0x7F:
            raise TopologyValidationError(f"{field_name} contains control characters")
    return value


def validate_window(from_ms: Any, until_ms: Any, *, max_window_ms: int = MAX_WINDOW_MS) -> tuple[int, int]:
    """Validate a half-open replay time window [from_ms, until_ms)."""
    if not _is_strict_int(from_ms):
        raise TopologyValidationError("from_ms must be an integer")
    if not _is_strict_int(until_ms):
        raise TopologyValidationError("until_ms must be an integer")
    if from_ms < 0:
        raise TopologyValidationError("from_ms must be non-negative")
    if until_ms > MAX_TIMESTAMP_MS:
        raise TopologyValidationError(f"until_ms exceeds maximum timestamp {MAX_TIMESTAMP_MS}")
    if until_ms <= from_ms:
        raise TopologyValidationError("until_ms must be strictly greater than from_ms")
    if max_window_ms <= 0 or max_window_ms > MAX_WINDOW_MS:
        raise TopologyValidationError(f"max_window_ms must be in 1..{MAX_WINDOW_MS}")
    span = until_ms - from_ms
    if span > max_window_ms:
        raise TopologyValidationError(
            f"window duration {span}ms exceeds maximum {max_window_ms}ms (7 days)"
        )
    return from_ms, until_ms


@dataclass(frozen=True, slots=True)
class TopologyEdge:
    """A single versioned placement edge valid over half-open [from_ms, until_ms)."""

    source_id: str
    cluster: str
    namespace: str
    kind: str
    name: str
    node: str
    from_ms: int
    until_ms: int

    def __post_init__(self) -> None:
        validate_non_empty_text(self.source_id, "source_id")
        validate_non_empty_text(self.cluster, "cluster")
        validate_non_empty_text(self.namespace, "namespace")
        if not isinstance(self.kind, str) or self.kind not in _ALLOWED_KINDS_SET:
            raise TopologyValidationError(
                f"kind must be one of {', '.join(ALLOWED_KINDS)}"
            )
        validate_non_empty_text(self.name, "name")
        validate_non_empty_text(self.node, "node")
        if not _is_strict_int(self.from_ms) or not _is_strict_int(self.until_ms):
            raise TopologyValidationError("from_ms and until_ms must be integers")
        if self.from_ms < 0:
            raise TopologyValidationError("edge from_ms must be non-negative")
        if self.until_ms > MAX_TIMESTAMP_MS:
            raise TopologyValidationError(
                f"edge until_ms exceeds maximum timestamp {MAX_TIMESTAMP_MS}"
            )
        if self.until_ms <= self.from_ms:
            raise TopologyValidationError(
                "edge until_ms must be strictly greater than from_ms"
            )
        if self.until_ms - self.from_ms > MAX_WINDOW_MS:
            raise TopologyValidationError(
                f"edge interval exceeds maximum {MAX_WINDOW_MS}ms (7 days)"
            )

    def identity_key(self) -> tuple[str, str, str, str, str, str]:
        return (
            self.source_id,
            self.cluster,
            self.namespace,
            self.kind,
            self.name,
            self.node,
        )

    def sort_key(self) -> tuple[str, str, str, str, str, int, int, str]:
        return (
            self.source_id,
            self.cluster,
            self.namespace,
            self.kind,
            self.name,
            self.from_ms,
            self.until_ms,
            self.node,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "source_id": self.source_id,
            "cluster": self.cluster,
            "namespace": self.namespace,
            "kind": self.kind,
            "name": self.name,
            "node": self.node,
            "from_ms": self.from_ms,
            "until_ms": self.until_ms,
        }

    @classmethod
    def from_dict(cls, raw: Any) -> "TopologyEdge":
        if not isinstance(raw, dict):
            raise TopologyValidationError("topology edge must be a JSON object")
        keys = set(raw.keys())
        missing = _EDGE_KEYS - keys
        if missing:
            raise TopologyValidationError(
                f"topology edge missing required fields: {', '.join(sorted(missing))}"
            )
        extra = keys - _EDGE_KEYS
        if extra:
            raise TopologyValidationError(
                f"topology edge contains unknown fields: {', '.join(sorted(extra))}"
            )
        return cls(
            source_id=raw["source_id"],
            cluster=raw["cluster"],
            namespace=raw["namespace"],
            kind=raw["kind"],
            name=raw["name"],
            node=raw["node"],
            from_ms=raw["from_ms"],
            until_ms=raw["until_ms"],
        )


@dataclass(frozen=True, slots=True)
class ReplayPayload:
    """Validated request body for POST /api/ops/intelligence_replay.

    Note on boundary semantics:
      - Triage's `history` replay API treats `from_ms` and `until_ms` as inclusive
        event cutoffs (`from_ms <= created_at_ms <= until_ms`).
      - Topology edges use half-open intervals `[edge.from_ms, edge.until_ms)`.
      - Therefore, for a replay covering CLI half-open `[from, until)`, the wire
        `until_ms` is `until - 1`, and edges are permitted up to `edge.until_ms <= until_ms + 1`.
    """

    from_ms: int
    until_ms: int
    topology: tuple[TopologyEdge, ...]
    scenario: str = "history"
    include_delivery_counts: bool = False
    single_cluster: dict[str, str] | None = None
    correlate_pending: bool = False

    def __post_init__(self) -> None:
        if self.scenario != "history":
            raise TopologyValidationError("scenario must be 'history'")
        if type(self.include_delivery_counts) is not bool:
            raise TopologyValidationError("include_delivery_counts must be a boolean")
        if type(self.correlate_pending) is not bool:
            raise TopologyValidationError("correlate_pending must be a boolean")
        if self.single_cluster is not None:
            if not isinstance(self.single_cluster, dict) or set(self.single_cluster) != {"source_id", "cluster", "prometheus"}:
                raise TopologyValidationError("Invalid single-cluster mapping")
            for key, value in self.single_cluster.items():
                validate_non_empty_text(value, key)
        if not _is_strict_int(self.from_ms) or not _is_strict_int(self.until_ms):
            raise TopologyValidationError("from_ms and until_ms must be integers")
        if self.from_ms < 0:
            raise TopologyValidationError("from_ms must be non-negative")
        if self.until_ms > MAX_TIMESTAMP_MS:
            raise TopologyValidationError(
                f"until_ms exceeds maximum timestamp {MAX_TIMESTAMP_MS}"
            )
        if self.until_ms < self.from_ms:
            raise TopologyValidationError("until_ms must be greater than or equal to from_ms")
        if self.until_ms - self.from_ms > MAX_WINDOW_MS:
            raise TopologyValidationError(
                f"window duration {self.until_ms - self.from_ms}ms exceeds maximum {MAX_WINDOW_MS}ms (7 days)"
            )
        if len(self.topology) > MAX_EDGES:
            raise TopologyValidationError(
                f"topology contains {len(self.topology)} edges, exceeding maximum {MAX_EDGES}"
            )
        max_edge_until = min(self.until_ms + 1, MAX_TIMESTAMP_MS)
        for edge in self.topology:
            if not isinstance(edge, TopologyEdge):
                raise TopologyValidationError("topology items must be TopologyEdge instances")
            if edge.from_ms < self.from_ms or edge.until_ms > max_edge_until:
                raise TopologyValidationError(
                    f"edge [{edge.from_ms}, {edge.until_ms}) for {edge.kind}/{edge.namespace}/{edge.name} "
                    f"lies outside replay window [{self.from_ms}, {max_edge_until})"
                )

    def to_dict(self) -> dict[str, Any]:
        return {
            "scenario": self.scenario,
            "from_ms": self.from_ms,
            "until_ms": self.until_ms,
            "topology": [edge.to_dict() for edge in self.topology],
            **({"include_delivery_counts": True} if self.include_delivery_counts else {}),
            **({"single_cluster": self.single_cluster} if self.single_cluster is not None else {}),
            **({"correlate_pending": True} if self.correlate_pending else {}),
        }


def coalesce_edges(edges: Iterable[TopologyEdge]) -> list[TopologyEdge]:
    """Merge contiguous or identical overlapping intervals for the exact same edge identity.

    Only edges with identical (source_id, cluster, namespace, kind, name, node) are
    merged, and only when adjacent (prev.until_ms == curr.from_ms) or overlapping
    (curr.from_ms <= prev.until_ms). Gaps are never bridged.
    """
    by_identity: dict[tuple[str, str, str, str, str, str], list[TopologyEdge]] = {}
    for edge in edges:
        by_identity.setdefault(edge.identity_key(), []).append(edge)

    merged: list[TopologyEdge] = []
    for group in by_identity.values():
        group.sort(key=lambda e: (e.from_ms, e.until_ms))
        cur = group[0]
        for nxt in group[1:]:
            if nxt.from_ms <= cur.until_ms:
                new_until = max(cur.until_ms, nxt.until_ms)
                if new_until != cur.until_ms:
                    cur = TopologyEdge(
                        source_id=cur.source_id,
                        cluster=cur.cluster,
                        namespace=cur.namespace,
                        kind=cur.kind,
                        name=cur.name,
                        node=cur.node,
                        from_ms=cur.from_ms,
                        until_ms=new_until,
                    )
            else:
                merged.append(cur)
                cur = nxt
        merged.append(cur)

    merged.sort(key=lambda e: e.sort_key())
    return merged


def apply_edge_limit(
    edges: Sequence[TopologyEdge],
    *,
    max_edges: int = MAX_EDGES,
    on_limit: str = "error",
) -> tuple[list[TopologyEdge], bool]:
    """Enforce the bounded edge cap deterministically.

    Returns (bounded_edges, truncated).
    """
    if not _is_strict_int(max_edges) or max_edges < 1 or max_edges > MAX_EDGES:
        raise TopologyValidationError(f"max_edges must be an integer in 1..{MAX_EDGES}")
    if on_limit not in ("error", "truncate"):
        raise TopologyValidationError("on_limit must be 'error' or 'truncate'")

    ordered = sorted(edges, key=lambda e: e.sort_key())
    if len(ordered) <= max_edges:
        return ordered, False
    if on_limit == "error":
        raise TopologyValidationError(
            f"discovered {len(ordered)} topology edges, exceeding max_edges={max_edges}; "
            "filter by --namespace, use a shorter window, or pass --on-limit truncate"
        )
    return ordered[:max_edges], True


def format_topology_document(edges: Sequence[TopologyEdge]) -> dict[str, Any]:
    """Serialize edges into the canonical {"topology": [...]} document."""
    if len(edges) > MAX_EDGES:
        raise TopologyValidationError(
            f"topology contains {len(edges)} edges, exceeding maximum {MAX_EDGES}"
        )
    return {"topology": [edge.to_dict() for edge in edges]}


def parse_topology_document(
    data: Any,
    *,
    from_ms: int | None = None,
    until_ms: int | None = None,
    max_edges: int = MAX_EDGES,
) -> list[TopologyEdge]:
    """Parse and strictly validate a {"topology": [...]} JSON document."""
    if not isinstance(data, dict):
        raise TopologyValidationError("topology document must be a JSON object")
    if set(data.keys()) != {"topology"}:
        raise TopologyValidationError(
            "topology document must contain only the 'topology' key"
        )
    raw_edges = data["topology"]
    if not isinstance(raw_edges, list):
        raise TopologyValidationError("'topology' must be a JSON array")
    if not _is_strict_int(max_edges) or max_edges < 1 or max_edges > MAX_EDGES:
        raise TopologyValidationError(f"max_edges must be an integer in 1..{MAX_EDGES}")
    if len(raw_edges) > max_edges:
        raise TopologyValidationError(
            f"topology contains {len(raw_edges)} edges, exceeding maximum {max_edges}"
        )
    if from_ms is not None or until_ms is not None:
        validate_window(from_ms, until_ms)

    edges: list[TopologyEdge] = []
    for idx, item in enumerate(raw_edges):
        try:
            edge = TopologyEdge.from_dict(item)
        except TopologyValidationError as exc:
            raise TopologyValidationError(f"topology[{idx}]: {exc}") from exc
        if from_ms is not None and until_ms is not None:
            if edge.from_ms < from_ms or edge.until_ms > until_ms:
                raise TopologyValidationError(
                    f"topology[{idx}]: interval [{edge.from_ms}, {edge.until_ms}) "
                    f"outside [{from_ms}, {until_ms})"
                )
        edges.append(edge)

    return edges

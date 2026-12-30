"""Tests for domain models, bounds validation, coalescing, and JSON schema compliance."""

from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path

_INTELLIGENCE_DIR = str(Path(__file__).resolve().parent.parent.parent)
if _INTELLIGENCE_DIR not in sys.path:
    sys.path.insert(0, _INTELLIGENCE_DIR)

from topology.models import (
    ALLOWED_KINDS,
    MAX_EDGES,
    MAX_WINDOW_MS,
    ReplayPayload,
    TopologyEdge,
    TopologyValidationError,
    apply_edge_limit,
    coalesce_edges,
    format_topology_document,
    parse_topology_document,
    validate_window,
)
from topology.replay import (
    MAX_REPLAY_REQUEST_BYTES,
    build_replay_payload,
    serialize_replay_payload,
)


class TestModelsAndBounds(unittest.TestCase):
    def _edge(self, **overrides: object) -> TopologyEdge:
        base = {
            "source_id": "prom-prod",
            "cluster": "cluster-a",
            "namespace": "payments",
            "kind": "pod",
            "name": "checkout-0",
            "node": "worker-01",
            "from_ms": 1700000000000,
            "until_ms": 1700000060000,
        }
        base.update(overrides)
        return TopologyEdge(**base)  # type: ignore[arg-type]

    def test_valid_edge_json_serialization_uses_quoted_keys(self) -> None:
        edge = self._edge()
        doc = format_topology_document([edge])
        raw = json.dumps(doc)
        parsed = json.loads(raw)
        self.assertEqual(list(parsed.keys()), ["topology"])
        self.assertEqual(len(parsed["topology"]), 1)
        item = parsed["topology"][0]
        self.assertEqual(
            set(item.keys()),
            {"source_id", "cluster", "namespace", "kind", "name", "node", "from_ms", "until_ms"},
        )
        self.assertIsInstance(item["from_ms"], int)
        self.assertIsInstance(item["until_ms"], int)
        self.assertIn('"source_id"', raw)
        self.assertIn('"from_ms"', raw)
        self.assertIn('"until_ms"', raw)

    def test_all_allowed_kinds_accepted_and_unknown_rejected(self) -> None:
        for kind in ALLOWED_KINDS:
            edge = self._edge(kind=kind)
            self.assertEqual(edge.kind, kind)
        for bad_kind in ("replicaset", "job", "node", "Pod", ""):
            with self.assertRaises(TopologyValidationError):
                self._edge(kind=bad_kind)

    def test_half_open_interval_invariants(self) -> None:
        # Zero-length and inverted intervals are rejected.
        with self.assertRaises(TopologyValidationError):
            self._edge(from_ms=1000, until_ms=1000)
        with self.assertRaises(TopologyValidationError):
            self._edge(from_ms=2000, until_ms=1000)
        # Booleans must not sneak past int checks.
        with self.assertRaises(TopologyValidationError):
            self._edge(from_ms=False, until_ms=True)
        # Negative timestamps rejected.
        with self.assertRaises(TopologyValidationError):
            self._edge(from_ms=-1, until_ms=100)
        # Timestamps beyond year 9999 rejected (aligned with Blood endpoint).
        with self.assertRaises(TopologyValidationError):
            self._edge(from_ms=253_402_300_799_000, until_ms=253_402_300_800_000)

    def test_max_window_7_days_enforced(self) -> None:
        start = 1700000000000
        # Exactly 7 days is valid.
        self.assertEqual(validate_window(start, start + MAX_WINDOW_MS), (start, start + MAX_WINDOW_MS))
        # 7 days + 1ms is rejected.
        with self.assertRaises(TopologyValidationError):
            validate_window(start, start + MAX_WINDOW_MS + 1)

    def test_max_edges_4096_enforced(self) -> None:
        edges = [
            self._edge(name=f"pod-{i:04d}")
            for i in range(MAX_EDGES + 1)
        ]
        with self.assertRaises(TopologyValidationError):
            apply_edge_limit(edges, max_edges=MAX_EDGES, on_limit="error")
        bounded, truncated = apply_edge_limit(edges, max_edges=MAX_EDGES, on_limit="truncate")
        self.assertTrue(truncated)
        self.assertEqual(len(bounded), MAX_EDGES)
        # Cannot request > 4096 cap.
        with self.assertRaises(TopologyValidationError):
            apply_edge_limit(edges[:10], max_edges=MAX_EDGES + 1)

    def test_coalesce_merges_adjacent_never_bridges_gaps(self) -> None:
        e1 = self._edge(from_ms=1000, until_ms=2000)
        e2 = self._edge(from_ms=2000, until_ms=3000)
        # Gap [3000, 4000) must remain unbridged.
        e3 = self._edge(from_ms=4000, until_ms=5000)
        # Different node must not merge.
        e4 = self._edge(node="worker-02", from_ms=3000, until_ms=4000)
        merged = coalesce_edges([e3, e1, e4, e2])
        self.assertEqual(
            [(e.node, e.from_ms, e.until_ms) for e in merged],
            [
                ("worker-01", 1000, 3000),
                ("worker-02", 3000, 4000),
                ("worker-01", 4000, 5000),
            ],
        )

    def test_replay_payload_enforces_window_containment_and_bounds(self) -> None:
        # CLI half-open [1700000000000, 1700000120000) maps to inclusive wire until_ms = until - 1
        # while still allowing edges ending at until.
        edge_ending_at_until = self._edge(from_ms=1700000060000, until_ms=1700000120000)
        payload = build_replay_payload(
            from_ms=1700000000000,
            until_ms=1700000120000,
            edges=[edge_ending_at_until],
        )
        as_dict = payload.to_dict()
        self.assertEqual(as_dict["scenario"], "history")
        self.assertEqual(as_dict["from_ms"], 1700000000000)
        self.assertEqual(as_dict["until_ms"], 1700000119999)
        self.assertEqual(len(as_dict["topology"]), 1)

        # Single-millisecond half-open window [1000, 1001) maps to inclusive [1000, 1000].
        edge_1ms = self._edge(from_ms=1000, until_ms=1001)
        payload_1ms = build_replay_payload(from_ms=1000, until_ms=1001, edges=[edge_1ms])
        self.assertEqual(payload_1ms.from_ms, 1000)
        self.assertEqual(payload_1ms.until_ms, 1000)

        # Edge extending past replay until (until_ms + 1) is rejected.
        with self.assertRaises(TopologyValidationError):
            build_replay_payload(
                from_ms=1700000000000,
                until_ms=1700000119999,
                edges=[edge_ending_at_until],
            )

    def test_serialize_replay_payload_enforces_512kib_request_limit(self) -> None:
        # 3500 edges (< 4096 edge cap) with long names easily exceeds 512 KiB serialized JSON.
        edges = [
            self._edge(
                name=f"workload-pod-with-descriptive-name-{i:04d}-" + ("x" * 90),
                node=f"worker-node-{i % 10:02d}.example.internal",
                from_ms=1700000000000,
                until_ms=1700000060000,
            )
            for i in range(3500)
        ]
        payload = build_replay_payload(
            from_ms=1700000000000,
            until_ms=1700000060000,
            edges=edges,
        )
        with self.assertRaises(TopologyValidationError) as ctx:
            serialize_replay_payload(payload)
        self.assertIn("512 KiB", str(ctx.exception))
        self.assertGreater(len(json.dumps(payload.to_dict(), separators=(",", ":")).encode("utf-8")), MAX_REPLAY_REQUEST_BYTES)

    def test_parse_topology_document_rejects_extra_keys_and_bad_types(self) -> None:
        edge = self._edge()
        valid_doc = format_topology_document([edge])
        parsed = parse_topology_document(valid_doc)
        self.assertEqual(parsed, [edge])

        with self.assertRaises(TopologyValidationError):
            parse_topology_document({"topology": [], "unexpected": 1})

        bad_edge = edge.to_dict()
        bad_edge["extra"] = "nope"
        with self.assertRaises(TopologyValidationError):
            parse_topology_document({"topology": [bad_edge]})

        with self.assertRaises(TopologyValidationError):
            self._edge(node="worker-01\nmalicious")


if __name__ == "__main__":
    unittest.main()

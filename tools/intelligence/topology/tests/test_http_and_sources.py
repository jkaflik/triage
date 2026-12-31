"""Tests for HTTP security policies, PromQL escaping/chunking, and K8s pagination (no network)."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
import urllib.parse
from pathlib import Path

_INTELLIGENCE_DIR = str(Path(__file__).resolve().parent.parent.parent)
if _INTELLIGENCE_DIR not in sys.path:
    sys.path.insert(0, _INTELLIGENCE_DIR)

from topology.http_client import (
    HttpClientError,
    HttpRequest,
    HttpResponse,
    load_secret_token,
    validate_endpoint_url,
)
from topology.kubernetes.api import fetch_k8s_snapshot
from topology.kubernetes.prometheus import (
    build_promql_query,
    compute_query_chunks,
    fetch_prometheus_ksm_metrics,
)
from topology.models import TopologyValidationError


class TestHttpSecurityAndSources(unittest.TestCase):
    def test_url_security_policies(self) -> None:
        self.assertEqual(
            validate_endpoint_url("https://prometheus.example.com/"),
            "https://prometheus.example.com",
        )
        # Loopback http allowed for local port-forward / localhost.
        self.assertEqual(
            validate_endpoint_url("http://127.0.0.1:9090/"),
            "http://127.0.0.1:9090",
        )
        self.assertEqual(
            validate_endpoint_url("http://localhost:8080"),
            "http://localhost:8080",
        )
        # Non-loopback plaintext http blocked by default.
        with self.assertRaises(HttpClientError):
            validate_endpoint_url("http://prometheus.example.com")
        # Explicit opt-in allows it.
        self.assertEqual(
            validate_endpoint_url("http://prometheus.example.com", allow_insecure_http=True),
            "http://prometheus.example.com",
        )
        # Embedded credentials strictly forbidden.
        with self.assertRaises(HttpClientError):
            validate_endpoint_url("https://user:secret@prometheus.example.com")
        # Query params forbidden on base URL.
        with self.assertRaises(HttpClientError):
            validate_endpoint_url("https://prometheus.example.com?token=secret")

    def test_load_secret_token_from_file_and_env_rejects_control_chars(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            tok_file = Path(tmpdir) / "token"
            tok_file.write_text("placeholder-token-123\n", encoding="utf-8")
            self.assertEqual(
                load_secret_token(token_file=tok_file, label="test"),
                "placeholder-token-123",
            )

            bad_file = Path(tmpdir) / "bad_token"
            bad_file.write_text("abc\r\nX-Injected: yes\n", encoding="utf-8")
            with self.assertRaises(HttpClientError):
                load_secret_token(token_file=bad_file, label="test")

        env_key = "TRIAGE_TOPOLOGY_TEST_SECRET_TOKEN"
        os.environ[env_key] = "env-placeholder-token"
        try:
            self.assertEqual(load_secret_token(token_env=env_key), "env-placeholder-token")
        finally:
            os.environ.pop(env_key, None)

    def test_promql_escaping_and_scoping(self) -> None:
        q = build_promql_query(
            "kube_pod_info",
            cluster='prod-"quoted"\\a',
            cluster_label="cluster",
            namespaces=["payments", "billing"],
        )
        self.assertEqual(
            q,
            r'kube_pod_info{cluster="prod-\"quoted\"\\a",namespace=~"billing|payments"}',
        )
        q_ready = build_promql_query("kube_pod_status_ready", namespaces=["payments"])
        self.assertEqual(q_ready, 'kube_pod_status_ready{namespace="payments",condition="true"}')

        with self.assertRaises(TopologyValidationError):
            build_promql_query("kube_pod_info", cluster="c", cluster_label="bad-label!")
        with self.assertRaises(TopologyValidationError):
            build_promql_query("kube_pod_info", namespaces=["BAD_NS"])

    def test_query_chunks_strictly_respect_exclusive_until_ms(self) -> None:
        # [1000s, 1300s) with 60s step = 5 samples (1000, 1060, 1120, 1180, 1240), chunk size 2.
        chunks = compute_query_chunks(
            1_000_000,
            1_300_000,
            60_000,
            steps_per_chunk=2,
        )
        self.assertEqual(
            chunks,
            [
                (1_000_000, 1_060_000),
                (1_120_000, 1_180_000),
                (1_240_000, 1_240_000),
            ],
        )
        for start_ms, end_ms in chunks:
            self.assertLess(end_ms, 1_300_000)
            self.assertGreaterEqual(start_ms, 1_000_000)

        # Exceeding max total steps rejected.
        with self.assertRaises(TopologyValidationError):
            compute_query_chunks(0, 7 * 24 * 3600 * 1000, 1000)

    def test_fetch_prometheus_uses_readonly_get_chunks_and_bearer_auth(self) -> None:
        seen_requests: list[HttpRequest] = []

        def fake_transport(req: HttpRequest) -> HttpResponse:
            seen_requests.append(req)
            body = json.dumps(
                {
                    "status": "success",
                    "data": {
                        "resultType": "matrix",
                        "result": [
                            {
                                "metric": {"cluster": "cluster-a", "namespace": "payments", "pod": "p1", "node": "worker-01"},
                                "values": [[1700000000 + (len(seen_requests) - 1) * 120, "1"]],
                            }
                        ],
                    },
                }
            ).encode("utf-8")
            return HttpResponse(status=200, body=body)

        result = fetch_prometheus_ksm_metrics(
            base_url="https://prometheus.example.com",
            transport=fake_transport,
            cluster="cluster-a",
            cluster_label="cluster",
            namespaces=["payments"],
            from_ms=1700000000000,
            until_ms=1700000180000,
            step_ms=60_000,
            steps_per_chunk=2,
            bearer_token="placeholder-prom-token",
            metrics=("kube_pod_info",),
        )
        # 3 steps chunked by 2 -> 2 GET requests.
        self.assertEqual(len(seen_requests), 2)
        self.assertEqual(len(result["kube_pod_info"]), 2)
        for req in seen_requests:
            self.assertEqual(req.method, "GET")
            self.assertEqual(req.headers.get("Authorization"), "Bearer placeholder-prom-token")
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(req.url).query)
            selector = 'kube_pod_info{cluster="cluster-a",namespace="payments"}'
            self.assertEqual(qs["query"], [f"{selector} and (timestamp({selector}) > time() - 60)"])

    def test_fetch_k8s_snapshot_uses_readonly_get_and_pagination(self) -> None:
        seen_urls: list[str] = []

        def fake_transport(req: HttpRequest) -> HttpResponse:
            self.assertEqual(req.method, "GET")
            self.assertEqual(req.headers.get("Authorization"), "Bearer placeholder-k8s-token")
            seen_urls.append(req.url)
            parsed = urllib.parse.urlsplit(req.url)
            qs = urllib.parse.parse_qs(parsed.query)
            if parsed.path.endswith("/pods") and "continue" not in qs:
                payload = {
                    "metadata": {"continue": "page-2"},
                    "items": [{"metadata": {"namespace": "payments", "name": "pod-1"}}],
                }
            elif parsed.path.endswith("/pods") and qs.get("continue") == ["page-2"]:
                payload = {
                    "metadata": {},
                    "items": [{"metadata": {"namespace": "payments", "name": "pod-2"}}],
                }
            else:
                payload = {"metadata": {}, "items": []}
            return HttpResponse(status=200, body=json.dumps(payload).encode("utf-8"))

        snap = fetch_k8s_snapshot(
            base_url="https://k8s-api.example.com:6443",
            transport=fake_transport,
            namespaces=["payments"],
            bearer_token="placeholder-k8s-token",
            page_limit=1,
        )
        self.assertEqual(len(snap["pods"]), 2)
        self.assertTrue(any("/api/v1/namespaces/payments/pods" in u for u in seen_urls))
        self.assertTrue(any("continue=page-2" in u for u in seen_urls))

    def test_fetch_k8s_enforces_object_limit(self) -> None:
        def fake_transport(req: HttpRequest) -> HttpResponse:
            payload = {
                "metadata": {},
                "items": [{"metadata": {"namespace": "payments", "name": f"p-{i}"}} for i in range(5)],
            }
            return HttpResponse(status=200, body=json.dumps(payload).encode("utf-8"))

        with self.assertRaises(HttpClientError):
            fetch_k8s_snapshot(
                base_url="https://k8s-api.example.com:6443",
                transport=fake_transport,
                max_objects=3,
            )


if __name__ == "__main__":
    unittest.main()

"""Publish current placements to Triage, which uses them to group live alerts."""
from __future__ import annotations

import json

from .http_client import HttpClientError, HttpRequest, validate_endpoint_url

PUBLISH_ENDPOINT_PATH = "/api/ops/intelligence_topology_publish"
MAX_PUBLISH_BYTES = 512 * 1024
MAX_PLACEMENTS = 4096
# Covers the gap to the next publication. Triage drops placements after three minutes anyway.
VALID_AHEAD_MS = 150_000


def current_placements(edges, now_ms, fresh_ms):
    """Keep only what was still true in the last samples, and carry it to the next publication.

    A resource that metrics no longer place anywhere is left out: its alerts then page alone.
    """
    return [edge.to_dict() | {"until_ms": now_ms + VALID_AHEAD_MS}
            for edge in edges if edge.until_ms >= now_ms - fresh_ms and edge.from_ms <= now_ms]


def publish_topology(*, triage_url, token, transport, placements, observed_at_ms, single_cluster=None):
    body = {"observed_at_ms": observed_at_ms, "placements": placements}
    if single_cluster:
        body["single_cluster"] = single_cluster
    data = json.dumps(body, separators=(",", ":")).encode()
    if len(placements) > MAX_PLACEMENTS or len(data) > MAX_PUBLISH_BYTES:
        raise ValueError("Placements exceeding max_edges; narrow the namespaces")
    response = transport(HttpRequest(
        method="POST", url=validate_endpoint_url(triage_url) + PUBLISH_ENDPOINT_PATH, body=data,
        headers={"Content-Type": "application/json", "Accept": "application/json", "Authorization": f"Bearer {token}"}))
    if not 200 <= response.status < 300:
        raise HttpClientError(f"Triage {PUBLISH_ENDPOINT_PATH} returned HTTP {response.status}")
    result = response.json()
    if not isinstance(result, dict) or result.get("placements") != len(placements):
        raise ValueError("Unexpected publication response")
    return {"placements": len(placements), "observed_at_ms": observed_at_ms, "expires_at_ms": result["expires_at_ms"]}

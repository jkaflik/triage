"""Triage POST /api/ops/intelligence_replay payload builder and read-only HTTP client."""

from __future__ import annotations

import json
from typing import Any, Sequence

from .http_client import (
    DEFAULT_MAX_RESPONSE_BYTES,
    DEFAULT_TIMEOUT_SECONDS,
    HttpClientError,
    HttpRequest,
    Transport,
    validate_endpoint_url,
)
from .models import ReplayPayload, TopologyEdge, TopologyValidationError, validate_window

REPLAY_ENDPOINT_PATH: str = "/api/ops/intelligence_replay"
MAX_REPLAY_REQUEST_BYTES: int = 512 * 1024  # 512 KiB live API request body limit


def build_replay_payload(
    *,
    from_ms: int,
    until_ms: int,
    edges: Sequence[TopologyEdge],
) -> ReplayPayload:
    """Construct and validate a history replay payload from half-open [from_ms, until_ms).

    CLI discovery windows are half-open [from_ms, until_ms), whereas Triage's
    POST /api/ops/intelligence_replay history cutoff is inclusive. This maps
    [from_ms, until_ms) to wire `until_ms = until_ms - 1` while permitting
    half-open topology edges ending at `until_ms`.
    """
    validate_window(from_ms, until_ms)
    return ReplayPayload(
        scenario="history",
        from_ms=from_ms,
        until_ms=until_ms - 1,
        topology=tuple(edges),
    )


def serialize_replay_payload(
    payload: ReplayPayload,
    *,
    max_request_bytes: int = MAX_REPLAY_REQUEST_BYTES,
) -> bytes:
    """Serialize a ReplayPayload to compact UTF-8 JSON and enforce the 512 KiB API body cap."""
    if isinstance(max_request_bytes, bool) or not isinstance(max_request_bytes, int) or max_request_bytes < 1:
        raise TopologyValidationError("max_request_bytes must be a positive integer")
    body_bytes = json.dumps(payload.to_dict(), separators=(",", ":")).encode("utf-8")
    if len(body_bytes) > max_request_bytes:
        raise TopologyValidationError(
            f"serialized replay request body is {len(body_bytes)} bytes "
            f"({len(payload.topology)} edges), exceeding Triage API 512 KiB limit "
            f"({max_request_bytes} bytes); filter by --namespace, use a shorter window, "
            "or lower --max-edges"
        )
    return body_bytes


def submit_intelligence_replay(
    *,
    triage_url: str,
    payload: ReplayPayload,
    transport: Transport,
    bearer_token: str | None = None,
    allow_insecure_http: bool = False,
    timeout_seconds: float = DEFAULT_TIMEOUT_SECONDS,
    max_response_bytes: int = DEFAULT_MAX_RESPONSE_BYTES,
    max_request_bytes: int = MAX_REPLAY_REQUEST_BYTES,
) -> Any:
    """POST a validated replay payload to Triage /api/ops/intelligence_replay (no DB writes)."""
    clean_base = validate_endpoint_url(
        triage_url,
        allow_insecure_http=allow_insecure_http,
    )
    body_bytes = serialize_replay_payload(payload, max_request_bytes=max_request_bytes)
    headers: dict[str, str] = {
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    if bearer_token:
        headers["Authorization"] = f"Bearer {bearer_token}"

    resp = transport(
        HttpRequest(
            method="POST",
            url=f"{clean_base}{REPLAY_ENDPOINT_PATH}",
            headers=headers,
            body=body_bytes,
            timeout_seconds=timeout_seconds,
            max_response_bytes=max_response_bytes,
        )
    )
    if resp.status < 200 or resp.status >= 300:
        raise HttpClientError(
            f"Triage {REPLAY_ENDPOINT_PATH} returned HTTP {resp.status}"
        )
    return resp.json()

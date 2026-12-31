"""Strict allowlist sanitization, PII/identifier scrubbing, and anti-leakage checks."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Dict, Iterable, List, Set

from .models import DecisionCase, SanitizedEvidence

# Patterns that must never leave the local machine or leak raw identifiers into model prompts.
_IPV4_RE = re.compile(r"\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b")
_IPV6_RE = re.compile(r"\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b")
_UUID_RE = re.compile(
    r"\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b"
)
_EMAIL_RE = re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")
_PHONE_RE = re.compile(r"(?<!\w)(?:\+?\d[\d\-\s().]{8,}\d)(?!\w)")
_URL_RE = re.compile(r"https?://[^\s\"']+")
_FQDN_RE = re.compile(
    r"\b(?:[a-zA-Z0-9-]+\.){2,}(?:com|net|org|io|local|internal|lan|home|ts|dev|cloud|svc)\b",
    re.IGNORECASE,
)
_LONG_HEX_RE = re.compile(r"\b[0-9a-fA-F]{16,}\b")
_ID_ASSIGN_RE = re.compile(
    r"\b(?:inc|grp|alt|alert|group|incident|req|trace|span|pod|uid|id)[-_:=#][a-zA-Z0-9_-]{3,}\b",
    re.IGNORECASE,
)
_WS_RE = re.compile(r"\s+")

# Keys that indicate ground-truth labels, replay outcomes, or raw payloads.
FORBIDDEN_MODEL_PAYLOAD_KEYS: Set[str] = {
    "id",
    "alert_id",
    "group_id",
    "suggested_group_id",
    "expected_action",
    "expected_page",
    "expected_classification",
    "expected_target_slot",
    "ground_truth",
    "truth",
    "reason",
    "pages",
    "raw",
    "raw_payload",
    "payload",
    "labels",
    "annotations",
    "evidence_refs",
    "correlation_key",
    "source_id",
    "phone",
    "email",
    "ip",
    "hostname",
    "node_name",
    "alert_count",
    "active_count",
    "status",
    "root",
}


class LeakageError(ValueError):
    """Raised when train/eval overlap or forbidden label/identifier leakage is detected."""


class RealDataPolicyError(PermissionError):
    """Raised when a remote provider adapter is asked to process non-synthetic data."""


def scrub_text(text: str, *, max_len: int = 160) -> str:
    """Scrub identifiers, IPs, FQDNs, URLs, emails, phones, and opaque IDs from free text."""
    if not text:
        return ""
    cleaned = str(text)
    cleaned = _URL_RE.sub("<url>", cleaned)
    cleaned = _EMAIL_RE.sub("<email>", cleaned)
    cleaned = _UUID_RE.sub("<uuid>", cleaned)
    cleaned = _IPV4_RE.sub("<ip>", cleaned)
    cleaned = _IPV6_RE.sub("<ip>", cleaned)
    cleaned = _FQDN_RE.sub("<host>", cleaned)
    cleaned = _ID_ASSIGN_RE.sub("<id>", cleaned)
    cleaned = _LONG_HEX_RE.sub("<hex>", cleaned)
    cleaned = _PHONE_RE.sub("<phone>", cleaned)
    cleaned = _WS_RE.sub(" ", cleaned).strip()
    if len(cleaned) > max_len:
        cleaned = cleaned[: max_len - 3].rstrip() + "..."
    return cleaned


def abstract_resource_class(resource: str) -> str:
    """Map a raw resource string to a generic abstract class without keeping instance IDs."""
    r = (resource or "").strip().lower()
    # Triage uses node/<name> and <namespace>/<kind>/<name>. Instance
    # names such as worker-a or db-proxy must not override a known kind.
    parts = r.split("/")
    if len(parts) in (2, 3) and all(parts) and parts[-2] == "node":
        return "compute-node"
    # A Prometheus job can itself contain a slash.
    if len(parts) >= 3 and all(parts) and parts[1] == "target":
        return "kubernetes-target"
    if len(parts) == 3 and all(parts) and parts[1] in {"pod", "daemonset", "deployment", "statefulset"}:
        return f"kubernetes-{parts[1]}"
    if any(k in r for k in ("postgres", "mysql", "db", "sql", "database", "replica", "primary")):
        return "database"
    if any(k in r for k in ("redis", "memcached", "cache")):
        return "cache"
    if any(k in r for k in ("kafka", "queue", "mq", "broker", "worker")):
        return "queue"
    if any(k in r for k in ("dns", "coredns", "resolver")):
        return "dns"
    if any(k in r for k in ("ingress", "gateway", "lb", "proxy", "edge", "nginx")):
        return "ingress"
    if any(k in r for k in ("auth", "oauth", "token", "idp", "sso")):
        return "auth-service"
    if any(k in r for k in ("pay", "billing", "checkout", "ledger")):
        return "payments-service"
    if any(k in r for k in ("storage", "disk", "volume", "nvme", "fs", "s3")):
        return "storage"
    if any(k in r for k in ("net", "nic", "bgp", "vpn", "mesh", "router")):
        return "network"
    if any(k in r for k in ("api", "web", "app", "service", "http")):
        return "application-service"
    if any(k in r for k in ("cpu", "mem", "node", "host", "kubelet", "vm")):
        return "compute-node"
    return "generic-resource"


def abstract_node_role(node: str) -> str:
    """Map a raw node identifier to a coarse generic topology role."""
    n = (node or "").lower()
    if not n:
        return "unspecified-node"
    if any(k in n for k in ("edge", "ingress", "gw", "gateway")):
        return "edge-tier"
    if any(k in n for k in ("db", "sql", "store", "storage", "data")):
        return "data-tier"
    if any(k in n for k in ("ctrl", "control", "master", "cp")):
        return "control-plane"
    if any(k in n for k in ("worker", "app", "compute", "web", "node")):
        # Preserve only coarse same-vs-different bucket via short non-reversible tag when synthetic,
        # or generic role bucket. Use a coarse 2-char bucket so relative locality can be compared
        # without exposing node hostnames.
        digest = hashlib.sha256(n.encode("utf-8")).hexdigest()[:4]
        return f"compute-slot-{digest}"
    digest = hashlib.sha256(n.encode("utf-8")).hexdigest()[:4]
    return f"node-slot-{digest}"


def abstract_symptom_family(title: str) -> str:
    """Extract a coarse symptom category from an alert title without passing raw identifiers."""
    t = (title or "").strip().lower()
    if t in {"kubenodenotready", "kubenodeunreachable", "kubeletinstanceunreachable"}:
        return "node_unavailable"
    if t in {"kubepodnotready", "kubedaemonsetmisscheduled", "kubedaemonsetrolloutstuck",
             "kubedeploymentreplicasmismatch", "kubestatefulsetreplicasmismatch", "targetdown"}:
        return "workload_unavailable"
    if any(k in t for k in ("timeout", "latency", "slow", "p99", "p95", "stall")):
        return "latency_or_timeout"
    if any(k in t for k in ("5xx", "500", "502", "503", "error rate", "failed", "failure", "crash", "panic", "down", "unreachable", "unavailable")):
        return "availability_error"
    if any(k in t for k in ("disk", "storage", "inode", "quota", "space", "full")):
        return "storage_exhaustion"
    if any(k in t for k in ("oom", "memory", "cpu", "throttl", "saturation", "pool exhausted", "connection pool")):
        return "resource_saturation"
    if any(k in t for k in ("cert", "tls", "auth", "token", "login", "unauthorized", "401", "403")):
        return "auth_or_tls"
    if any(k in t for k in ("dns", "resolve", "nxdomain")):
        return "dns_resolution"
    if any(k in t for k in ("lag", "backlog", "queue depth", "replication")):
        return "replication_or_lag"
    if any(k in t for k in ("flap", "intermittent", "unknown", "anomaly", "drift")):
        return "ambiguous_signal"
    return "general_alert"


def normalize_severity(severity: str) -> str:
    s = (severity or "info").strip().lower()
    if s in ("critical", "crit", "p1", "sev1", "fatal", "emergency"):
        return "critical"
    if s in ("high", "error", "p2", "sev2", "major"):
        return "high"
    if s in ("warning", "warn", "medium", "p3", "sev3"):
        return "warning"
    return "info"


def assert_clean_model_payload(payload: Dict[str, Any]) -> None:
    """Recursively verify a serialized model payload contains no forbidden keys or obvious PII."""

    def _walk(obj: Any, path: str) -> None:
        if isinstance(obj, dict):
            for k, v in obj.items():
                kl = str(k).lower()
                if kl in FORBIDDEN_MODEL_PAYLOAD_KEYS:
                    raise LeakageError(
                        f"Forbidden key '{k}' found in model payload at {path}.{k}"
                    )
                _walk(v, f"{path}.{k}")
        elif isinstance(obj, list):
            for idx, item in enumerate(obj):
                _walk(item, f"{path}[{idx}]")
        elif isinstance(obj, str):
            if _IPV4_RE.search(obj) or _EMAIL_RE.search(obj) or _UUID_RE.search(obj):
                raise LeakageError(
                    f"Potential raw identifier/PII detected in model payload at {path}: {obj!r}"
                )

    _walk(payload, "$")


def evidence_fingerprint(evidence: SanitizedEvidence) -> str:
    """Deterministic fingerprint of sanitized evidence used to verify train/eval disjointness."""
    encoded = json.dumps(evidence.to_payload(), sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()[:16]


def assert_no_train_eval_leakage(
    train_cases: Iterable[DecisionCase],
    eval_cases: Iterable[DecisionCase],
) -> None:
    """Guarantee strict separation between training and evaluation sets."""
    train_list: List[DecisionCase] = list(train_cases)
    eval_list: List[DecisionCase] = list(eval_cases)

    train_ids = {c.case_id for c in train_list}
    eval_ids = {c.case_id for c in eval_list}
    overlap_ids = train_ids & eval_ids
    if overlap_ids:
        raise LeakageError(f"Train/eval case_id overlap detected: {sorted(overlap_ids)}")

    train_fps = {c.fingerprint or evidence_fingerprint(c.evidence) for c in train_list}
    eval_fps = {c.fingerprint or evidence_fingerprint(c.evidence) for c in eval_list}
    overlap_fps = train_fps & eval_fps
    if overlap_fps:
        raise LeakageError(f"Train/eval evidence fingerprint overlap detected: {sorted(overlap_fps)}")

    train_titles = {c.evidence.alert.title_abstract.lower() for c in train_list}
    eval_titles = {c.evidence.alert.title_abstract.lower() for c in eval_list}
    overlap_titles = train_titles & eval_titles
    if overlap_titles:
        raise LeakageError(
            f"Train/eval alert title overlap detected (risk of memorization leakage): {sorted(overlap_titles)}"
        )

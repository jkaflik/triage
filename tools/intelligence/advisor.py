"""Opt-in, bounded decision comparisons for new arrivals only."""
from __future__ import annotations

import http.client
import json
import math
import sqlite3
import time

from .bench.context import ContextBudget
from .bench.models import DecisionAction, PageDecision
from .bench.replay import parse_replay_report_with_meta
from .observations import JOURNAL_BUDGET, journal_bytes
from .topology.http_client import HttpClientError, HttpRequest

DAY = 86_400_000
MAX_PER_POLL = 12
SYMPTOMS = frozenset("""
    node_unavailable workload_unavailable latency_or_timeout availability_error
    storage_exhaustion resource_saturation auth_or_tls dns_resolution
    replication_or_lag ambiguous_signal general_alert
""".split())


class WorkerBusy(Exception):
    """The API confirmed that no upstream call was made."""


def _signal(item):
    if item.severity not in {"info", "warning", "high", "critical"} or item.symptom_family not in SYMPTOMS:
        raise ValueError("Unrecognized decision category")
    return {"severity": item.severity, "symptom": item.symptom_family}


def decision_input(evidence):
    """Keep local aliases, identifiers, text, predictions and truth off the wire."""
    alert = evidence.alert
    candidates = []
    for candidate in evidence.candidates:
        if (type(candidate.age_seconds) is not int or not 0 <= candidate.age_seconds <= 3600 or
                type(candidate.already_paged) is not bool):
            raise ValueError("Invalid decision candidate")
        candidates.append({
            **_signal(candidate),
            "same_node": bool(alert.shared_dependency_hint and
                              alert.shared_dependency_hint == candidate.shared_dependency_hint),
            # A missing incoming label never adds a responder or impact.
            "same_team": alert.team == "team-unknown" or alert.team == candidate.team,
            "same_impact": alert.impact_scope == "unknown-scope" or alert.impact_scope == candidate.impact_scope,
            # Generic alerts often have only a source type for their resource.
            "same_resource": (alert.symptom_family in {"node_unavailable", "workload_unavailable"}
                              and alert.service != "unknown" and alert.service == candidate.service),
            "age_s": candidate.age_seconds, "paged": candidate.already_paged,
        })
    if len(candidates) > 16:
        raise ValueError("Too many decision candidates")
    return {"alert": _signal(alert), "candidates": candidates}


def _predict(transport, url, token, model, evidence):
    if not token:
        raise ValueError("Observer authentication required")
    response = transport(HttpRequest(
        "POST", url.rstrip("/") + "/api/ops/intelligence_shadow_decision",
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
        body=json.dumps(decision_input(evidence), separators=(",", ":")).encode(),
        timeout_seconds=40, max_response_bytes=4096, return_statuses=(503,),
    ))
    if response.status == 503:
        detail = response.json()
        if isinstance(detail, dict) and detail.get("error") in ("ai_worker_busy", "oauth_refresh_busy"):
            raise WorkerBusy
    if response.status != 200:
        raise HttpClientError("Decision unavailable")
    data = response.json()
    if not isinstance(data, dict) or data.get("model") != model:
        raise ValueError("Unexpected decision model")
    page, merge, tokens = (data.get(key) for key in ("page_probability", "merge_probability", "input_tokens"))
    if not all(type(p) in (float, int) and 0 <= p <= 1 and math.isfinite(p) for p in (page, merge)):
        raise ValueError("Invalid decision probabilities")
    if tokens is not None and (type(tokens) is not int or not 0 <= tokens <= 1_000_000):
        raise ValueError("Invalid decision usage")
    return page, merge, tokens


def _activate(db, model, now):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS advisor_activation (
            model TEXT PRIMARY KEY, since_ms INTEGER NOT NULL, last_active_ms INTEGER
        );
        CREATE TABLE IF NOT EXISTS shadow_advice (
            model TEXT NOT NULL, alert_id TEXT NOT NULL, started_ms INTEGER NOT NULL,
            requested_ms INTEGER NOT NULL, reference_run INTEGER NOT NULL, outcome TEXT NOT NULL,
            page_probability REAL, merge_probability REAL, input_tokens INTEGER,
            page_agrees INTEGER, merge_agrees INTEGER, critical INTEGER NOT NULL,
            PRIMARY KEY(model, alert_id, started_ms)
        );
        CREATE INDEX IF NOT EXISTS advice_time ON shadow_advice(requested_ms);
    """)
    with db:
        db.execute("UPDATE advisor_activation SET last_active_ms=NULL WHERE model<>?", (model,))
        db.execute("""INSERT INTO advisor_activation VALUES (?,?,?) ON CONFLICT(model) DO UPDATE SET
                      since_ms=CASE WHEN last_active_ms IS NULL OR last_active_ms<? THEN excluded.since_ms
                                    ELSE since_ms END, last_active_ms=excluded.last_active_ms""",
                   (model, now, now, now - 900_000))
        db.execute("DELETE FROM shadow_advice WHERE requested_ms < ?", (now - 31 * DAY,))
    return db.execute("SELECT since_ms FROM advisor_activation WHERE model=?", (model,)).fetchone()[0]


def deactivate(db):
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='advisor_activation'").fetchone():
        with db:
            db.execute("UPDATE advisor_activation SET last_active_ms=NULL WHERE last_active_ms IS NOT NULL")


def _reserve(db, key, now, limit, critical, run):
    # Reserve durably before I/O. An interrupted or timed-out request may
    # already have been billed. No transaction spans a network call.
    with db:
        db.execute("BEGIN IMMEDIATE")
        if db.execute("SELECT 1 FROM shadow_advice WHERE model=? AND alert_id=? AND started_ms=?", key).fetchone():
            return "seen"
        count = db.execute("SELECT count(*) FROM shadow_advice WHERE requested_ms>=?", (now - now % DAY,)).fetchone()[0]
        if count >= limit or journal_bytes(db)[1] + 16384 > JOURNAL_BUDGET:
            return "limited"
        db.execute("""INSERT INTO shadow_advice(model,alert_id,started_ms,requested_ms,outcome,critical,reference_run)
                      VALUES (?,?,?,?,'reserved',?,?)""", (*key, now, critical, run))
    return "new"


def compare_live(db, report, *, run, model, limit, url, token, transport, start, end, through, context_tokens):
    since = _activate(db, model, end)
    stats = {"model": model, "since_ms": since, "requested": 0, "answered": 0, "failed": 0, "limited": False}
    # Never backfill archived incidents on enablement or after downtime.
    earliest = max(since, start, end - 15 * 60_000)
    if not any(earliest <= a["started_at_ms"] <= through for a in report["alerts"]):
        return stats
    budget = ContextBudget(context_tokens) if context_tokens else None
    cases, meta = parse_replay_report_with_meta(report, max_candidates=16, budget=budget, candidates_since_ms=since)
    deadline = time.monotonic() + 30
    for case, index in zip(cases, meta.alert_indices):
        alert = report["alerts"][index]
        if not earliest <= alert["started_at_ms"] <= through:
            continue
        key = (model, alert["id"], alert["started_at_ms"])
        if stats["requested"] >= MAX_PER_POLL or time.monotonic() >= deadline:
            stats["limited"] = True
            break
        state = _reserve(db, key, end, limit, case.evidence.alert.severity == "critical", run)
        if state == "seen":
            continue
        if state == "limited":
            stats["limited"] = True
            break
        stats["requested"] += 1
        try:
            page, merge, tokens = _predict(transport, url, token, model, case.evidence)
        except WorkerBusy:
            with db:
                db.execute("""DELETE FROM shadow_advice WHERE model=? AND alert_id=? AND started_ms=?
                              AND outcome='reserved'""", key)
            stats["deferred"] = 1
            break
        except (ValueError, HttpClientError, OSError, http.client.HTTPException, RecursionError):
            with db:
                db.execute("""UPDATE shadow_advice SET outcome='failed'
                              WHERE model=? AND alert_id=? AND started_ms=?""", key)
            stats["failed"] += 1
            break
        truth = case.truth
        page_agrees = (page >= .5) == (truth.expected_page == PageDecision.PAGE_NOW)
        # A fingerprint-based repeat cannot be proved by the categorical input.
        repeat = str(alert.get("reason", "")).startswith("Same alert, still active")
        merge_agrees = (None if repeat or truth.expected_action == DecisionAction.ABSTAIN else
                        (merge >= .65) == (truth.expected_action == DecisionAction.MERGE_EXISTING))
        with db:
            db.execute("""UPDATE shadow_advice SET outcome='answered',page_probability=?,merge_probability=?,
                          input_tokens=?,page_agrees=?,merge_agrees=? WHERE model=? AND alert_id=? AND started_ms=?""",
                       (page, merge, tokens, page_agrees, merge_agrees, *key))
        stats["answered"] += 1
    return stats


def advice_status(db):
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shadow_advice'").fetchone():
        return {}
    rows = db.execute("""SELECT a.model,a.since_ms,a.last_active_ms,count(s.alert_id) AS requested,
                         count(page_probability) AS answered,count(input_tokens) AS metered,
                         sum(input_tokens) AS input_tokens,total(outcome='failed') AS failed,
                         total(outcome='reserved') AS reserved,total(page_agrees=0) AS page_disagreements,
                         total(merge_agrees=0) AS merge_disagreements,
                         total(critical AND page_probability<0.5) AS critical_below_threshold
                         FROM advisor_activation a LEFT JOIN shadow_advice s USING(model) GROUP BY a.model""")
    return {"advisors": [dict(zip([c[0] for c in rows.description], row)) for row in rows]}

"""Read-only shadow observer. Optional PromQL discovery; no direct cluster access."""
from __future__ import annotations

import argparse
from bisect import bisect_left
import hashlib
import http.client
import json
import os
import re
import signal
import sqlite3
import stat
import sys
import time
from contextlib import closing
from dataclasses import replace
from pathlib import Path

from .advisor import advice_status, compare_live, deactivate
from .bench.adapters import DeterministicBaselineAdapter, StatisticalFeedbackBaselineAdapter
from .bench.context import ContextBudget
from .bench.datasets import load_verified_synthetic_splits
from .bench.replay import parse_replay_report_with_meta
from .bench.runner import run_benchmark
from .observations import delivery_baseline, finish_poll, install_views, poll_status, reserve_space, start_poll
from .topology.http_client import HttpClientError, load_secret_token, make_urllib_transport, validate_endpoint_url
from .topology.kubernetes.placement import validate_k8s_namespace
from .topology.kubernetes.prometheus import (PROM_KUBERNETES_METRICS, compute_query_chunks, fetch_prometheus_metrics,
                                             infer_from_prometheus_metrics, validate_prom_label_name)
from .topology.models import apply_edge_limit, coalesce_edges, parse_topology_document, validate_non_empty_text
from .topology.publish import current_placements, publish_topology
from .topology.replay import build_replay_payload, submit_intelligence_replay

LEAD_IN_MS = 1_800_000
GRACE_MS = 30_000


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def open_journal(path: Path, *, readonly=False):
    # Never initialize a database belonging to another application.
    if not readonly:
        try:
            fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.close(fd)
        except FileExistsError:
            pass
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
        raise ValueError("Use a private regular file (0600) for the shadow journal")
    mode = "ro" if readonly else "rw"
    db = sqlite3.connect(path.absolute().as_uri() + "?mode=" + mode, uri=True)
    try:
        if db.execute("PRAGMA application_id").fetchone()[0] != 0x54524953:
            if readonly or db.execute("SELECT 1 FROM sqlite_master LIMIT 1").fetchone():
                raise ValueError("Not a Triage shadow journal")
            db.executescript("""
                BEGIN IMMEDIATE;
                PRAGMA application_id = 0x54524953;
                CREATE TABLE runs (
                    id INTEGER PRIMARY KEY, version TEXT UNIQUE NOT NULL,
                    scenario TEXT NOT NULL, from_ms INTEGER NOT NULL, until_ms INTEGER NOT NULL,
                    topology_version TEXT NOT NULL, summary TEXT NOT NULL, decisions TEXT NOT NULL
                );
                CREATE TABLE feedback (
                    id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES runs(id),
                    alert_id TEXT NOT NULL, verdict TEXT NOT NULL, recorded_ms INTEGER NOT NULL
                );
                COMMIT;
            """)
        db.execute("PRAGMA foreign_keys = ON")
        if not readonly:
            install_views(db)
        return db
    except Exception:
        db.close()
        raise


def observe(db, report, topology_version="unknown", *, score_from=None, score_until=None, context_tokens=None):
    """Keep local decisions, never raw signal attributes, titles, node names or tokens."""
    if not isinstance(report, dict) or report.get("truncated") is not False:
        raise ValueError("Incomplete history; shorten the observation window")
    if report["scenario"] not in {"history", "node_loss", "missing_topology", "independent_critical", "impact_change"}:
        raise ValueError("Unknown scenario")
    if report["alert_count"] != len(report["alerts"]) or report["incident_count"] != len(report["groups"]):
        raise ValueError("Inconsistent report counts")
    if report.get("overrides"):
        raise ValueError("Use an unmodified replay as the reference")
    if not all(isinstance(report[k], list) and all(isinstance(item, dict) for item in report[k])
               for k in ("alerts", "groups", "pages")):
        raise ValueError("Malformed replay arrays")
    if len(report["alerts"]) > 10_000 or len(report["pages"]) > 20_000:
        raise ValueError("Report exceeds offline replay limits")
    start = score_from if score_from is not None else report["from_ms"]
    end = score_until if score_until is not None else report["until_ms"]
    selected = [start <= a["started_at_ms"] <= end for a in report["alerts"]]
    contents = {k: v for k, v in report.items() if k not in ("from_ms", "until_ms")}
    # A refreshed TTL changes the export hash on every poll. Effective
    # placement, links and suggestions are already in the alert records.
    # Keep the first supporting export's digest as provenance.
    budget = ContextBudget(context_tokens) if context_tokens is not None else None
    counts, baseline = delivery_baseline(report, selected)
    version = digest(["shadow-v4", contents, selected] + ([context_tokens] if budget else []))
    found = db.execute("SELECT id,summary FROM runs WHERE version=?", (version,)).fetchone()
    if found:
        return {"run": found[0], **json.loads(found[1])}
    alerts = [{key: a.get(key) for key in ("id", "group_id", "suggested_group_id", "started_at_ms",
                                           "severity", "initial_severity", "active", "reason")} for a in report["alerts"]]
    pages = [{key: p.get(key) for key in ("group_id", "alert_id", "at_ms", "severity", "repeat", "reason")}
             for p in report["pages"]]
    summary = {k: report[k] for k in ("alert_count", "incident_count", "initial_pages", "repeat_pages")}
    cases, meta = parse_replay_report_with_meta(report, max_candidates=64 if budget else 8, budget=budget)
    if budget:
        summary["context"] = budget.summary()
    evaluated = [(case, i) for case, i in zip(cases, meta.alert_indices) if selected[i]]
    summary["compared"] = len(evaluated)
    summary["skipped"] = len(alerts) - len(evaluated)
    comparisons = {}
    if evaluated:
        train, _ = load_verified_synthetic_splits()
        # A local disagreement is a review candidate, never a delivery instruction.
        result = run_benchmark([case for case, _ in evaluated],
                               [DeterministicBaselineAdapter(), StatisticalFeedbackBaselineAdapter(train)])
        for card in result.scorecards:
            comparisons[card.model_name] = [
                {"alert_id": alerts[i]["id"],
                 "action": o.predicted_action, "target_slot": o.predicted_target_slot,
                 "page": o.predicted_page, "group_agrees": o.action_correct,
                 "page_agrees": o.page_correct, "agrees": o.action_correct and o.page_correct}
                for o, (_, i) in zip(card.outcomes, evaluated)
            ]
        summary["disagreements"] = {k: sum(not x["agrees"] for x in v) for k, v in comparisons.items()}
        summary["group_disagreements"] = {k: sum(not x["group_agrees"] for x in v) for k, v in comparisons.items()}
        summary["page_disagreements"] = {k: sum(not x["page_agrees"] for x in v) for k, v in comparisons.items()}
    decisions = {"alerts": alerts, "pages": pages, "comparisons": comparisons}
    if "timeline" in report:
        decisions["timeline"] = [{k: change[k] for k in ("at_ms", "kind", "group_id", "alert_id", "severity")}
                                 for change in report["timeline"]]
    if counts is not None:
        decisions["delivery_counts"] = counts
        summary["delivery_baseline"] = baseline
    encoded = canonical(summary), canonical(decisions)
    with db:
        db.execute("BEGIN IMMEDIATE")
        reserve_space(db, sum(map(len, encoded)) + 16_384)
        db.execute("""INSERT INTO runs(version,scenario,from_ms,until_ms,topology_version,summary,decisions)
                      VALUES(?,?,?,?,?,?,?) ON CONFLICT(version) DO NOTHING""",
                   (version, report["scenario"], report["from_ms"], report["until_ms"],
                    topology_version, *encoded))
        run = db.execute("SELECT id FROM runs WHERE version=?", (version,)).fetchone()[0]
        # Preserve reviewed decisions for audit; bound unreviewed snapshots.
        db.execute("""DELETE FROM runs WHERE id IN (
            SELECT id FROM runs WHERE id NOT IN (SELECT run_id FROM feedback)
            ORDER BY id DESC LIMIT -1 OFFSET 500)""")
    return {"run": run, **summary}


def inspect_run(db, run, review=None):
    row = db.execute("SELECT version,scenario,from_ms,until_ms,topology_version,summary,decisions FROM runs WHERE id=?",
                     (run,)).fetchone()
    if not row:
        raise ValueError("Unknown run")
    version, scenario, start, end, topology, summary, decisions = row
    data = json.loads(decisions)
    if review:
        alert, verdict = review
        if verdict not in {"agree", "false_merge", "missed_link", "missed_page", "extra_page", "withdraw"}:
            raise ValueError("Invalid review verdict")
        if not any(a["id"] == alert for a in data["alerts"]):
            raise ValueError("Unknown alert in this run")
        with db:
            db.execute("INSERT INTO feedback(run_id,alert_id,verdict,recorded_ms) VALUES(?,?,?,?)",
                       (run, alert, verdict, time.time_ns() // 1_000_000))
    feedback = db.execute("SELECT alert_id,verdict,recorded_ms FROM feedback WHERE run_id=? ORDER BY id", (run,))
    if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shadow_advice'").fetchone():
        rows = db.execute("""SELECT s.* FROM shadow_advice s JOIN shadow_alerts a
                             ON s.alert_id=a.alert_id AND s.started_ms=a.started_at_ms WHERE a.run_id=?""", (run,))
        data["advice"] = [dict(zip([c[0] for c in rows.description], record)) for record in rows]
    return {"run": run, "version": version, "scenario": scenario, "from_ms": start, "until_ms": end,
            "topology_version": topology, "summary": json.loads(summary), **data,
            "reviews": [{"alert_id": a, "verdict": v, "at_ms": t} for a, v, t in feedback]}


def capture(db, url, start, end, topology, transport, *, context_tokens=None, triage_token_file=None,
            include_delivery_counts=False, single_cluster=None, correlate_pending=False,
            decision_model=None, decision_daily_limit=450):
    # Include the largest default grouping horizon in the causal prefix.
    prefix = max(0, start - LEAD_IN_MS)
    edges = parse_topology_document(topology)
    # Clip only at the two boundaries. Gaps remain unknown.
    clipped = [replace(e, from_ms=max(e.from_ms, prefix), until_ms=min(e.until_ms, end + 1))
               for e in edges if e.from_ms <= end and prefix < e.until_ms]
    payload = build_replay_payload(from_ms=prefix, until_ms=end + 1, edges=clipped)
    token = load_secret_token(token_file=triage_token_file, token_env="TRIAGE_API_TOKEN")
    report = submit_intelligence_replay(
        triage_url=url, payload=replace(payload, include_delivery_counts=include_delivery_counts,
                                        single_cluster=single_cluster, correlate_pending=correlate_pending),
        transport=transport, bearer_token=token,
    )
    if not isinstance(report, dict) or report.get("scenario") != "history" or report.get("from_ms") != prefix or report.get("until_ms") != end:
        raise ValueError("Incomplete or unexpected history window")
    if include_delivery_counts and report.get("delivery_counts") is None:
        raise ValueError("Missing requested delivery baseline")
    summary = observe(db, report, digest(topology), score_from=start, score_until=end - GRACE_MS,
                      context_tokens=context_tokens)
    # Always keep a successful local replay, including when a provider or
    # the optional comparison journal is unavailable.
    try:
        if decision_model:
            summary["advisor"] = compare_live(
                db, report, run=summary["run"], model=decision_model, limit=decision_daily_limit, url=url, token=token,
                transport=transport, start=start, end=end, through=end - GRACE_MS, context_tokens=context_tokens)
        else:
            deactivate(db)
    except OBSERVATION_ERRORS as error:
        summary["advisor"] = {"error": failure_code(error)}
    return summary


def discover(args, start, end, transport, lead_in_ms=LEAD_IN_MS):
    """Fetch only configured infrastructure metrics, never incident labels or text."""
    step = args.step_seconds * 1000
    # Anchor successive polls to the same grid even after restarts or retries.
    prefix = max(0, start - lead_in_ms)
    first = prefix - prefix % step
    options = dict(from_ms=first, until_ms=end + 1, cluster=args.cluster, step_ms=step,
                   namespaces=args.namespace)
    metrics = fetch_prometheus_metrics(
        base_url=args.prom_url, transport=transport, **options,
        metrics=("kube_pod_info", "kube_pod_status_phase") if args.pods_only else PROM_KUBERNETES_METRICS,
        cluster_label=None if args.prom_single_cluster else args.prom_cluster_label,
        allow_insecure_http=args.prom_service_http,
        bearer_token=None if args.prom_service_http else load_secret_token(
            token_file=args.prom_token_file, token_env="TRIAGE_TOPOLOGY_PROM_TOKEN"),
    )
    # Live matrices are grid-checked and sorted. Bound the number of per-pod
    # observation objects created together even for a long history.
    series_count = sum(map(len, metrics.values()))
    if series_count > 50_000:
        raise ValueError("Too many Prometheus series; narrow the namespace or window")
    batch = step * max(1, 20_000 // max(series_count, 1))
    edges = []
    conflicts = controller_conflicts = 0
    for lower in range(first, end + 1, batch):
        upper = min(lower + batch, end + 1)
        subset = {}
        for name, series in metrics.items():
            subset[name] = []
            for item in series:
                values = item["values"]
                left = bisect_left(values, [lower / 1000])
                right = bisect_left(values, [upper / 1000], lo=left)
                if left < right:
                    subset[name].append({"metric": item["metric"], "values": values[left:right]})
        part, stats = infer_from_prometheus_metrics(subset, source_id=args.source_id,
            **(options | {"from_ms": lower, "until_ms": upper}))
        if stats.ignored_invalid_samples or stats.ignored_out_of_window_samples or stats.truncated:
            raise ValueError("Incomplete Prometheus evidence")
        conflicts += stats.conflicted_pods
        controller_conflicts += stats.conflicted_controllers
        edges, _ = apply_edge_limit(coalesce_edges(edges + part))
    grid = {round(ts * 1000) for item in metrics["kube_pod_info"] for ts, val in item["values"]
            if float(val) == 1 and item["metric"].get("node")}
    diagnostics = {
        "expected_points": (end - first) // step + 1, "pod_info_points": len(grid),
        "pod_intervals": sum(e.kind == "pod" for e in edges),
        "controller_intervals": sum(e.kind != "pod" for e in edges),
        "conflicted_pods": conflicts, "conflicted_controllers": controller_conflicts,
        "missing_metrics": [name for name, series in metrics.items() if not series],
    }
    return {"topology": [e.to_dict() for e in edges]}, diagnostics


def failure_code(error):
    # Never forward an upstream message or URL to a log or to the journal.
    message = str(error).lower()
    for code, markers in (
        ("auth", ("http 401", "http 403", "token file")),
        ("tls", ("ssl", "certificate")),
        ("scope", ("out-of-scope",)),
        ("partial", ("partial", "incomplete")),
        ("budget", ("budget", "exceeded limit", "too many prometheus")),
        ("topology_limit", ("serialized replay request", "exceeding max_edges")),
    ):
        if any(marker in message for marker in markers):
            return code
    if isinstance(error, sqlite3.Error):
        return "journal"
    return "transport" if isinstance(error, (HttpClientError, OSError, http.client.HTTPException)) else "invalid"


def alert_mapping(args):
    return (dict(source_id=args.source_id, cluster=args.cluster, prometheus=args.alert_prometheus)
            if args.alert_prometheus else None)


def publish(args, now, transport):
    """Send the placements that hold now. Unlike a replay, this affects real grouping."""
    data, diagnostics = discover(args, now - args.window_minutes * 60_000, now, transport, lead_in_ms=0)
    # Samples land on a fixed grid and arrive with scrape delay.
    placements = current_placements(parse_topology_document(data), now, 2 * args.step_seconds * 1000 + 30_000)
    result = publish_topology(triage_url=args.triage_url, transport=transport, placements=placements,
                              observed_at_ms=now, single_cluster=alert_mapping(args),
                              token=load_secret_token(token_file=args.triage_token_file, token_env="TRIAGE_API_TOKEN"))
    return result | {"conflicted_pods": diagnostics["conflicted_pods"], "missing_metrics": diagnostics["missing_metrics"]}


def poll(db, args, end, transport):
    start = end - args.window_minutes * 60_000
    config = digest([args.triage_url, args.prom_url, args.source_id, args.cluster, args.namespace,
                     args.prom_cluster_label, args.prom_single_cluster, args.step_seconds, args.pods_only,
                     args.include_delivery_counts, args.window_minutes, args.context_tokens, str(args.topology),
                     args.alert_prometheus, args.correlate_pending] +
                    ([args.decision_model, args.decision_daily_limit] if args.decision_model else []))
    stage = "topology_error"
    poll_id = start_poll(db, config, end, start, end - GRACE_MS)
    try:
        diagnostics = None
        if args.prom_url:
            data, diagnostics = discover(args, start, end, transport)
        else:
            data = json.loads(args.topology.read_bytes()) if args.topology else {"topology": []}
        stage = "replay_error"
        summary = capture(db, args.triage_url, start, end, data, transport, context_tokens=args.context_tokens,
                          decision_model=args.decision_model, decision_daily_limit=args.decision_daily_limit,
                          single_cluster=alert_mapping(args), correlate_pending=args.correlate_pending,
                          triage_token_file=args.triage_token_file, include_delivery_counts=args.include_delivery_counts)
    except OBSERVATION_ERRORS as error:
        finish_poll(db, poll_id, stage + ":" + failure_code(error), discovery=diagnostics)
        raise
    outcome = "ok"
    if diagnostics is not None:
        summary["prometheus"] = diagnostics
        if not diagnostics["pod_intervals"]:
            outcome = "topology_empty"
        elif (diagnostics["pod_info_points"] < diagnostics["expected_points"]
              or diagnostics["conflicted_pods"] or diagnostics["conflicted_controllers"]):
            outcome = "topology_partial"
    finish_poll(db, poll_id, outcome, summary["run"], diagnostics)
    summary["outcome"] = outcome
    summary["observed_through_ms"] = end
    return summary


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, help="Private journal; required except with --publish-topology.")
    parser.add_argument("--publish-topology", action="store_true",
                        help="Only send current placements to Triage for live grouping. Repeat with --every 30.")
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--report", type=Path)
    source.add_argument("--triage-url")
    source.add_argument("--show", type=int)
    source.add_argument("--list", action="store_true")
    source.add_argument("--advice", action="store_true", help="List the most recent 100 advisor reservations.")
    source.add_argument("--status", action="store_true", help="Show polling window coverage for the latest configuration.")
    parser.add_argument("--review", nargs=2, metavar=("ALERT", "VERDICT"))
    topology = parser.add_mutually_exclusive_group()
    topology.add_argument("--topology", type=Path)
    topology.add_argument("--prom-url", help="Discover time-versioned placement via PromQL on each poll.")
    parser.add_argument("--triage-token-file", type=Path)
    parser.add_argument("--include-delivery-counts", action="store_true")
    parser.add_argument("--prom-token-file", type=Path)
    parser.add_argument("--prom-service-http", action="store_true",
                        help="Allow unauthenticated HTTP only to a cluster-local Prometheus service.")
    parser.add_argument("--alert-prometheus", help="Exact alert prometheus label for missing-cluster mapping.")
    parser.add_argument("--correlate-pending", action="store_true", help="Trial pending correlation in replay only.")
    parser.add_argument("--decision-model", help="Opt in to the server's pinned OpenCode advisor for new alerts.")
    parser.add_argument("--decision-daily-limit", type=int, default=450, help="UTC daily live advisor call limit.")
    parser.add_argument("--source-id")
    parser.add_argument("--cluster")
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument("--prom-cluster-label")
    scope.add_argument("--prom-single-cluster", action="store_true", help="Dedicated Prometheus without cluster labels.")
    parser.add_argument("--namespace", action="append")
    parser.add_argument("--pods-only", action="store_true", help="Query pod placement and phase only.")
    parser.add_argument("--step-seconds", type=int)
    parser.add_argument("--window-minutes", type=int, help="Default 60, or 10 with --publish-topology.")
    parser.add_argument("--context-tokens", type=int, help="Estimated input budget per offline alert (1–32000).")
    parser.add_argument("--every", type=int, help="Repeat every N seconds (minimum 30); default once")
    args = parser.parse_args(argv)
    if args.publish_topology:
        if not (args.triage_url and args.prom_url) or args.db or args.decision_model or args.include_delivery_counts:
            parser.error("--publish-topology requires --triage-url and --prom-url, and keeps no journal")
        args.step_seconds = args.step_seconds or 30
    elif not args.db:
        parser.error("--db is required")
    args.window_minutes = args.window_minutes if args.window_minutes is not None else 10 if args.publish_topology else 60
    if args.decision_model is not None and (
            not args.triage_url or not args.triage_token_file or not args.every or
            not re.fullmatch(r"[a-zA-Z0-9._-]+/[a-zA-Z0-9._~:/-]+", args.decision_model)):
        parser.error("--decision-model requires provider/model, a live URL, token file and --every")
    if not 1 <= args.decision_daily_limit <= 500:
        parser.error("--decision-daily-limit must be between 1 and 500")
    if args.context_tokens is not None and (not 1 <= args.context_tokens <= 32_000 or
                                            not (args.report or args.triage_url)):
        parser.error("--context-tokens requires --report or --triage-url and a value from 1 to 32000")
    if args.review and not args.show:
        parser.error("--review requires --show RUN")
    if not args.triage_url and (args.every is not None or args.topology or args.prom_url is not None
                                or args.triage_token_file or args.include_delivery_counts or args.correlate_pending):
        parser.error("Live options require --triage-url")
    if not 1 <= args.window_minutes <= 10049 or (args.every is not None and args.every < 30):
        parser.error("Use a 1–10049 minute window and at least 30 seconds between runs")
    if args.triage_url is not None:
        validate_endpoint_url(args.triage_url)
    if args.prom_url is not None:
        if args.prom_service_http:
            if (not re.fullmatch(r"http://[a-z0-9-]+\.[a-z0-9-]+\.svc(?:\.cluster\.local)?(?::[0-9]{1,5})?/?", args.prom_url)
                    or args.prom_token_file or os.environ.get("TRIAGE_TOPOLOGY_PROM_TOKEN")):
                parser.error("--prom-service-http requires a cluster-local service and no Prometheus credentials")
        validate_endpoint_url(args.prom_url, allow_insecure_http=args.prom_service_http)
        if args.alert_prometheus is not None:
            validate_non_empty_text(args.alert_prometheus, "alert_prometheus")
            if not args.prom_single_cluster:
                parser.error("--alert-prometheus requires --prom-single-cluster")
        if not args.cluster:
            parser.error("--prom-url requires --cluster matching the Alertmanager cluster label")
        args.source_id = "default" if args.source_id is None else args.source_id
        args.prom_cluster_label = "cluster" if args.prom_cluster_label is None else args.prom_cluster_label
        args.step_seconds = 60 if args.step_seconds is None else args.step_seconds
        validate_non_empty_text(args.source_id, "source_id")
        validate_non_empty_text(args.cluster, "cluster")
        validate_prom_label_name(args.prom_cluster_label)
        for ns in args.namespace or ():
            validate_k8s_namespace(ns)
        if not 1 <= args.step_seconds <= 300:
            parser.error("--step-seconds must be between 1 and 300")
        step = args.step_seconds * 1000
        compute_query_chunks(0, args.window_minutes * 60_000 + LEAD_IN_MS + step, step)
    elif any(x is not None for x in (args.prom_token_file, args.cluster, args.namespace, args.source_id,
                                    args.step_seconds, args.prom_cluster_label, args.alert_prometheus)) or (
                                        args.prom_single_cluster or args.pods_only or args.prom_service_http):
        parser.error("Prometheus options require --prom-url")
    return args


def make_transport(args):
    secure = make_urllib_transport()
    if not args.prom_service_http:
        return secure
    metrics = make_urllib_transport(allow_insecure_http=True)

    def transport(request):
        if request.method == "GET":
            if not request.url.startswith(args.prom_url.rstrip("/") + "/api/v1/query_range?") or "Authorization" in request.headers:
                raise HttpClientError("Unexpected cluster metrics request")
            return metrics(request)
        return secure(request)
    return transport


def repeat(every, action):
    """Run once, or keep going through failures. Logs carry a code, never upstream text."""
    while True:
        started = time.monotonic()
        try:
            print(canonical(action(time.time_ns() // 1_000_000)), flush=True)
        except OBSERVATION_ERRORS as error:
            if not every:
                raise
            print(f"Skipped observation: {failure_code(error)}", file=sys.stderr, flush=True)
        if not every:
            break
        time.sleep(max(1, every - (time.monotonic() - started)))


def main():
    args = parse_args()
    os.umask(0o077)
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    if args.publish_topology:
        transport = make_transport(args)
        repeat(args.every, lambda now: publish(args, now, transport))
        return
    readonly = args.status or args.advice or args.list or (args.show is not None and not args.review)
    with closing(open_journal(args.db, readonly=readonly)) as db:
        if args.triage_url and not args.decision_model:
            deactivate(db)
        if args.show is not None:
            print(canonical(inspect_run(db, args.show, args.review)))
        elif args.status:
            print(canonical({**poll_status(db), **advice_status(db)}))
        elif args.advice:
            if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shadow_advice'").fetchone():
                rows = db.execute("SELECT * FROM shadow_advice ORDER BY requested_ms DESC, started_ms DESC LIMIT 100")
                for row in rows:
                    print(canonical(dict(zip([c[0] for c in rows.description], row))))
        elif args.list:
            for run, scenario, end, summary in db.execute("SELECT id,scenario,until_ms,summary FROM runs ORDER BY id DESC LIMIT 100"):
                print(canonical({"run": run, "scenario": scenario, "until_ms": end, **json.loads(summary)}))
        elif args.report:
            print(canonical(observe(db, json.loads(args.report.read_bytes()), context_tokens=args.context_tokens)))
        else:
            transport = make_transport(args)
            repeat(args.every, lambda now: poll(db, args, now, transport))


OBSERVATION_ERRORS = (ValueError, KeyError, TypeError, AttributeError, OSError,
                      OverflowError, RecursionError, sqlite3.Error, HttpClientError, http.client.HTTPException)


if __name__ == "__main__":
    try:
        main()
    except OBSERVATION_ERRORS as exc:
        sys.exit(f"Shadow observer: {failure_code(exc)}")

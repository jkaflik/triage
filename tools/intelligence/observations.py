"""Private, read-only projections over immutable shadow runs and their polling history."""
from __future__ import annotations

import json
import sqlite3

JOURNAL_BUDGET = 512 * 1024 * 1024


def install_views(db: sqlite3.Connection) -> None:
    # Keep one immutable source of truth. Legacy runs still expose their alerts
    # and simulated pages. Missing lifecycle/attempt data must stay unknown.
    columns = {row[1] for row in db.execute("PRAGMA table_info(polls)")}
    if columns and "discovery" not in columns:
        db.execute("ALTER TABLE polls ADD COLUMN discovery TEXT")
    db.executescript("""
        BEGIN IMMEDIATE;
        CREATE VIEW IF NOT EXISTS shadow_alerts AS
            SELECT r.id AS run_id, json_extract(a.value,'$.id') AS alert_id,
                   json_extract(a.value,'$.group_id') AS incident_id,
                   json_extract(a.value,'$.started_at_ms') AS started_at_ms,
                   json_extract(a.value,'$.severity') AS severity,
                   json_extract(a.value,'$.active') AS active
              FROM runs r, json_each(r.decisions,'$.alerts') a;
        CREATE VIEW IF NOT EXISTS shadow_incidents AS
            SELECT run_id, incident_id, min(started_at_ms) AS opened_at_ms,
                   count(*) AS alert_count, sum(active) AS active_count
              FROM shadow_alerts GROUP BY run_id, incident_id;
        CREATE VIEW IF NOT EXISTS shadow_changes AS
            SELECT r.id AS run_id, c.key AS ordinal,
                   json_extract(c.value,'$.alert_id') AS alert_id,
                   json_extract(c.value,'$.kind') AS kind,
                   json_extract(c.value,'$.at_ms') AS at_ms,
                   json_extract(c.value,'$.severity') AS severity
              FROM runs r, json_each(r.decisions,'$.timeline') c;
        CREATE VIEW IF NOT EXISTS shadow_pages AS
            SELECT r.id AS run_id, p.key AS ordinal,
                   json_extract(p.value,'$.group_id') AS incident_id,
                   json_extract(p.value,'$.alert_id') AS alert_id,
                   json_extract(p.value,'$.at_ms') AS at_ms,
                   json_extract(p.value,'$.repeat') AS repeat
              FROM runs r, json_each(r.decisions,'$.pages') p;
        CREATE VIEW IF NOT EXISTS observed_delivery_counts AS
            SELECT r.id AS run_id, json_extract(d.value,'$.alert_id') AS alert_id,
                   json_extract(d.value,'$.attempts') AS attempts,
                   json_extract(d.value,'$.first_at_ms') AS first_at_ms
              FROM runs r, json_each(r.decisions,'$.delivery_counts') d
             WHERE d.type='object';
        CREATE TABLE IF NOT EXISTS polls (
            id INTEGER PRIMARY KEY, config TEXT NOT NULL, recorded_ms INTEGER NOT NULL,
            from_ms INTEGER NOT NULL, through_ms INTEGER NOT NULL, outcome TEXT NOT NULL,
            run_id INTEGER REFERENCES runs(id) ON DELETE SET NULL, discovery TEXT
        );
        CREATE INDEX IF NOT EXISTS polls_by_run ON polls(run_id);
        CREATE VIEW IF NOT EXISTS latest_delivery_counts AS
            SELECT config, alert_id, attempts, first_at_ms, through_ms, run_id FROM (
                SELECT p.config,d.alert_id,d.attempts,d.first_at_ms,p.recorded_ms AS through_ms,d.run_id,
                       row_number() OVER (PARTITION BY p.config,d.alert_id
                                          ORDER BY p.recorded_ms DESC,p.id DESC) AS priority
                  FROM polls p JOIN observed_delivery_counts d ON d.run_id=p.run_id
            ) WHERE priority=1;
        COMMIT;
    """)


def delivery_baseline(report, selected):
    """Compare the same arrivals without equating a delivery attempt to a page."""
    rows = report.get("delivery_counts")
    if rows is None:
        return None, None
    alerts = report["alerts"]
    if report["scenario"] != "history" or not isinstance(rows, list) or len(rows) != len(alerts):
        raise ValueError("Invalid delivery baseline")
    by_id = {}
    for row in rows:
        if not isinstance(row, dict) or set(row) != {"alert_id", "attempts", "first_at_ms"}:
            raise ValueError("Unexpected delivery fields")
        key, count, first = row["alert_id"], row["attempts"], row["first_at_ms"]
        if (not isinstance(key, str) or not key or key in by_id or type(count) is not int
                or not 0 <= count <= 2**63 - 1 or (count == 0 and first is not None)
                or (count and type(first) is not int)):
            raise ValueError("Invalid delivery attempt count")
        by_id[key] = row
    eligible_ids = {a["id"] for a, include in zip(alerts, selected, strict=True) if include}
    simulated = [p for p in report["pages"] if p.get("alert_id") in eligible_ids]
    eligible_groups = {a["group_id"] for a in alerts if a["id"] in eligible_ids}
    boundary_groups = eligible_groups & {a["group_id"] for a in alerts if a["id"] not in eligible_ids}
    # Timer pages can have no single originating alert. Compare whole groups
    # only when every member belongs to the scored cohort.
    paged = {p["group_id"] for p in report["pages"]} & eligible_groups
    attempted_groups = set()
    attempts = attempted_alerts = eligible = 0
    ordered = []
    for alert, include in zip(alerts, selected, strict=True):
        item = by_id.pop(alert["id"], None)
        if item is None or (item["attempts"] and not
                           alert["started_at_ms"] <= item["first_at_ms"] <= report["until_ms"]):
            raise ValueError("Incomplete or out-of-window delivery baseline")
        ordered.append(item)
        if include:
            eligible += 1
            attempts += item["attempts"]
            if item["attempts"]:
                attempted_alerts += 1
                attempted_groups.add(alert["group_id"])
    return ordered, {
        "eligible_alerts": eligible,
        "attempts": attempts,
        "alerts_with_attempts": attempted_alerts,
        "simulated_groups_with_attempts": len(attempted_groups),
        "simulated_pages": len(simulated),
        "simulated_paged_groups": len(paged),
        "boundary_groups": len(boundary_groups),
        "attempted_groups_without_simulated_page": len(attempted_groups - paged - boundary_groups),
        "simulated_paged_groups_without_attempt": len(paged - attempted_groups - boundary_groups),
        "unattributed_pages_in_full_replay": sum(p.get("alert_id") is None for p in report["pages"]),
    }


def journal_bytes(db):
    page_size = db.execute("PRAGMA page_size").fetchone()[0]
    allocated = db.execute("PRAGMA page_count").fetchone()[0] * page_size
    available = db.execute("PRAGMA freelist_count").fetchone()[0] * page_size
    return allocated, allocated - available


def reserve_space(db, required):
    """Reclaim reusable SQLite pages; never discard reviewed observations."""
    while journal_bytes(db)[1] + required > JOURNAL_BUDGET:
        deleted = db.execute("""DELETE FROM runs WHERE id = (
            SELECT id FROM runs WHERE id NOT IN (SELECT run_id FROM feedback)
            ORDER BY id LIMIT 1)""")
        if not deleted.rowcount:
            raise ValueError("Shadow journal budget exhausted; archive reviewed history")


def start_poll(db, config, now, start, through):
    # Keep polling attempts separate from snapshots, which are content-deduplicated.
    with db:
        poll = db.execute("""INSERT INTO polls(config,recorded_ms,from_ms,through_ms,outcome)
                             VALUES(?,?,?,?,'started')""", (config, now, start, through))
        db.execute("DELETE FROM polls WHERE id <= (SELECT max(id) FROM polls) - 10000")
        return poll.lastrowid


def finish_poll(db, poll_id, outcome, run=None, discovery=None):
    with db:
        db.execute("UPDATE polls SET outcome=?,run_id=?,discovery=? WHERE id=?",
                   (outcome, run, json.dumps(discovery) if discovery is not None else None, poll_id))


def poll_status(db):
    """Union of evaluated windows for the most recently polled configuration."""
    allocated, used = journal_bytes(db)
    size = {"journal_bytes": allocated, "journal_used_bytes": used}
    if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='polls'").fetchone():
        return {"polls": 0, **size}
    rows = db.execute("""SELECT recorded_ms,from_ms,through_ms,outcome,run_id,discovery FROM polls
                         WHERE config=(SELECT config FROM polls ORDER BY id DESC LIMIT 1)
                         ORDER BY id""").fetchall()
    if not rows:
        return {"polls": 0, **size}
    # A pruned run does not erase the fact that its replay succeeded.
    completed = {"ok", "topology_empty", "topology_partial"}
    windows = sorted((start, end) for _, start, end, outcome, _, _ in rows if outcome in completed)
    covered = 0
    high = -1
    for start, end in windows:
        covered += max(0, end - max(high + 1, start) + 1)
        high = max(high, end)
    span = max(r[2] for r in rows) - min(r[1] for r in rows) + 1
    return {
        "polls": len(rows), "failed": len(rows) - len(windows),
        "last_poll_ms": rows[-1][0], "last_outcome": rows[-1][3], "last_run": rows[-1][4],
        "last_prometheus": json.loads(rows[-1][5]) if rows[-1][5] else None,
        "empty_topology_polls": sum(r[3] == "topology_empty" for r in rows),
        "partial_topology_polls": sum(r[3] == "topology_partial" for r in rows),
        **size,
        "covered_ms": covered, "uncovered_ms": span - covered,
    }

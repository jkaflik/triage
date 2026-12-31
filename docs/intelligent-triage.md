# Intelligent triage

Alerts caused by a lost Kubernetes node page once, through one main incident.
This applies to real notifications and is on by default. See
[Live grouping](#live-grouping).

The rest of this page covers the built-in replay, which only simulates
decisions. It answers two questions separately: which alerts share a cause, and
which changes warrant another page? The replay has no delivery adapter. It
cannot acknowledge an incident, change routing, start a Live Activity or notify
anyone.

![Web replay with 41 related alerts and an independently paged critical alert](screenshots/web-intelligence-critical.png)

![iPhone simulator: the cascade, a separate critical alert, placement evidence and timeline](screenshots/ios-intelligence.png)

These are screenshots of the fictional scenarios. See also the
[single-page Web example](screenshots/web-intelligence.png),
[repeat page after acknowledgment](screenshots/web-intelligence-timeline.png)
and [Polish iOS dark mode](screenshots/ios-intelligence-pl.png).

## Live grouping

![Main incident of a lost node with the alerts it covers](screenshots/web-incident-group.png)

Every alert keeps its own incident, timeline and recovery. The first alert
about the lost node becomes the main incident. An alert it covers stays
visible on that page but sends nothing itself. The incident list hides
covered alerts unless you ask for them with `include_grouped=true` or
`group_id=<main incident>`.

An alert is covered only if all of this holds:

- Its placement was read from Prometheus and points to the lost node. The
  source and cluster are the same, and the main incident is at most 30 minutes old.
- It is not Critical, and its severity is not higher than the main incident's.
- Everyone it would notify is also on the main incident's escalation path.
- The main incident really pages.

Otherwise the alert is only linked to the main incident and pages as usual.
**A Critical alert always pages immediately and needs its own acknowledgment.**

- A verified effect that arrives before its cause waits for it: a Warning for
  30 seconds, a High for 10. Then it pages on its own. An alert that has
  already paged can be linked later, but never silenced.
- Acknowledging, resolving or marking the main incident as a false alarm also
  covers the silent alerts, not the linked ones.
- If the node recovers but covered alerts are still active after two minutes,
  the main incident pages again, even if someone had acknowledged it.
- An acknowledgment given after the node recovered covers what is still active.
  The main incident then does not page again.
- Coverage is checked continuously. If the main incident's escalation path no
  longer reaches the same people, or its pages keep failing for about five
  minutes, the covered alerts page by themselves.
- **Separate** (`incidents_ungroup`) takes an alert out of its group. It pages
  at once if it is still active and never joins a group again.

### Placement data

Topology polling is built into `triage-server` (Blood) and runs on the Raft
leader with no Python observer sidecar or separate deployment required. When
`TRIAGE_PROMETHEUS_URL` is set, the leader polls Prometheus for current
placements on the interval defined by `TRIAGE_TOPOLOGY_POLL_SEC` (default `30`)
and keeps them in memory for three minutes. If placements are missing or out of
date, every alert pages on its own. `intelligence_status` and the Intelligent
triage page show whether grouping is on and how fresh the data is. After a
leader change, grouping resumes with the next poll.

| Environment variable | Default | Purpose |
|---|---|---|
| `TRIAGE_GROUPING` | `on` | Enables live grouping (`off` sends one page per alert). |
| `TRIAGE_PROMETHEUS_URL` | `""` | Base URL of the read-only Prometheus endpoint (for example `https://prometheus.example.com`). |
| `TRIAGE_TOPOLOGY_CLUSTER` | `""` | Cluster label value to scope placement queries. |
| `TRIAGE_TOPOLOGY_ALERT_PROMETHEUS` | `""` | Optional exact Alertmanager `prometheus` label for binding alerts that omit a cluster label. |
| `TRIAGE_TOPOLOGY_POLL_SEC` | `30` | Interval in seconds between placement polls on the Raft leader. |

No Kubernetes API access or RBAC is required. `kube_pod_info` with `namespace`,
`pod` and `node` is sufficient for pod placement; workloads use the other
kube-state-metrics series and `TargetDown` uses `up`, all read from the same
Prometheus endpoint.

### AI briefs for grouped incidents

When generating an AI brief for a main incident, the brief receives the grouped
alerts context so responders see the full impact alongside the root cause. The
brief refreshes once when a group grows.

### Runtime settings and precedence

Grouping policy and optional default advisor settings can be updated at runtime
from the Settings UI or via the `intelligence_config_update` and
`intelligence_config_reset` operations (both require scope `config:write`, are
Raft-replicated, and persist in SQLite schema v14 `intelligence_config`).

Stored runtime settings take precedence over environment variables
(`TRIAGE_GROUPING`, `TRIAGE_SHADOW_PROFILE_ID`, and
`TRIAGE_SHADOW_DECISION_MODEL`). Call `intelligence_config_reset` (or reset in
Settings) to remove the stored override and revert to environment defaults.

### Turn it off

To disable grouping immediately without a restart, turn it off in Settings or
call `intelligence_config_update` with `enabled: false`. From then on every new
alert pages on its own again.

If you rely on setting `TRIAGE_GROUPING=off` on every server replica
(`env.TRIAGE_GROUPING` in the chart) and restarting, run
`intelligence_config_reset` first (or disable grouping in Settings): a stored
`intelligence_config` row with `enabled: true` overrides `TRIAGE_GROUPING=off`
(the server logs a startup warning to stderr when this happens).

### Paging stops when the problem is over

This is separate from grouping and always on. When Alertmanager, ClickHouse
or a monitor reports recovery, escalation stops. An incident that requires
acknowledgment stays open until someone closes it. If the problem returns
before that, escalation continues, or starts again from its first step if it
had already ended. Camera alerts keep paging, because a person who leaves the
frame may still be there.

## Try it locally

From `api/`, build the normal server. The `--replay` entry point exits before
opening the configured database or starting any network or escalation worker.

```sh
blood build triage.server.main -o triage-server
./triage-server --replay node_loss
./triage-server --replay independent_critical
./triage-server --replay impact_change
./triage-server --replay missing_topology
```

Default results on the fictional scenarios:

| Scenario | Alerts | Incidents | Initial pages | Repeat pages |
|---|---:|---:|---:|---:|
| `node_loss` | 41 | 1 | 1 at +30 s | 0 |
| `missing_topology` | 41 | 39 | 39 | 0 |
| `independent_critical` | 42 | 2 | 2 at +20 s and +30 s | 0 |
| `impact_change` | 42 | 1 | 1 at +30 s | 1 at +80 s |

In the first case, 30 alerts arrive by the first deadline. Two more node
alerts follow within 21 ms. The responder acknowledges the incident at
+35 s. Later symptoms on that node remain visible without another page.
The last scenario adds a critical checkout failure after acknowledgment.
It stays in the same incident and pages immediately.

To try a split without a running server:

```sh
./triage-server --replay - <<'JSON'
{"scenario":"node_loss","overrides":[{"alert_id":"alert-2","group_id":"alert-2"}]}
JSON
```

This produces two incidents and two initial pages. For offline `history`,
provide `until_ms` and `events` in the same JSON object. Use a prefiltered
export of production `IncidentEvent` records ordered by receipt time, then
commit order. Include the `incident_created` event for each alert. The CLI
cannot check the originating incident's dry-run flag. It accepts up to
10,000 events and 8 MiB of UTF-8 input. Keep exports private.

## Web, iOS, HTTP and MCP

Open **System → Simulator → Intelligent triage** in the Web console
(`#/system/simulator/intelligence`) or
**Triage replay** from the iOS incident list. Both support recent history and
the four scenarios. Web also supports custom periods, importing placements
and trying or undoing grouping changes. A history link opens the original
incident; its ordinary actions still have real effects.

Responders enter the read-only replay directly from **Simulator**. Admins
also have a **Drills** tab (`#/system/simulator/drills`) for test incidents.

Both clients use the same read operation as MCP `tools/call` with
`name: "intelligence_replay"`. Authenticate with `incidents:read`.
Incident-scoped AI MCP credentials cannot run a fleet-wide replay.

```sh
curl -fsS -H "Authorization: Bearer $TRIAGE_API_TOKEN" \
  -H 'Content-Type: application/json' \
  https://triage.example.com/api/ops/intelligence_replay \
  -d '{"scenario":"history","policy":{"mode":"Balanced","warning_ms":30000,"high_ms":10000}}'
```

- History defaults to the last 24 hours. `from_ms` and `until_ms` are
  inclusive Unix milliseconds, at most seven days apart. Only production
  incidents created within the window contribute events within the window.
  Start before the probable cause. Older open incidents are outside this cohort.
- The server reads a consistent prefix of up to 1,024 committed events and
  8 MiB of event data. `truncated: true` means the prefix ended early, including
  on an unreadable signal. `until_ms` then reports the actual cutoff. Shorten
  the interval before drawing conclusions. A request body can be at most 512 KiB.
- The API returns `alerts`, `groups`, `pages`, `timeline`, applied `overrides`
  and counters. `initial_pages` counts groups paged at least once. `repeat_pages`
  counts subsequent decisions. `pages[].alert_id` identifies the triggering
  alert when known. A persistence timer has no single triggering alert.
  `initial_severity` preserves the arrival value even after a later update.
  Positive scope, responder and impact slots represent equality within one
  report only; zero means unknown.
- For live `history` only, `include_delivery_counts: true` reads the event
  prefix and delivery records in one SQLite transaction. `delivery_counts`
  contains one `{alert_id, attempts, first_at_ms}` per alert. Zero attempts
  have a null first timestamp; incomplete history yields a null array.
  Without the flag the field is omitted. Synthetic and offline replays reject
  the flag when true. The same rules apply to HTTP and MCP.
- An attempt here means a **recorded sent or failed outcome**, including
  failures before dispatch (for example a contact with no device). Pending,
  skipped, cancellation, test and dry-run records are excluded. One page can
  generate several outcomes across devices, contacts and escalation steps.
  Neither successful receipt nor a count of avoided notifications follows
  from comparing these numbers.
- Historical `missed_criticals` and `false_merges` are `null`. The synthetic
  cases have known causes and critical deadlines. History alone does not tell
  us whether the on-call engineer should have been paged.

## Decision rules

These rules describe the replay. Live grouping uses the same causes, effects
and placement, but never acts on suggestions or model answers.

Automatic grouping currently covers one domain: Kubernetes alerts delivered
by Prometheus and Alertmanager. The grouping engine itself only compares
causes, effects and a shared dependency. What an alert name or label means
is defined in [`api/pkg/triage/kube_prometheus`](../api/pkg/triage/kube_prometheus/lib.blood).

- **Causes** are `KubeNodeNotReady`, `KubeNodeUnreachable`,
  `KubeletInstanceUnreachable`, and `TargetDown` for the `kubelet` job when
  topology places every unreachable kubelet target on one node. Any other
  alert with a `node` label, such as disk pressure, is not a lost node.
- **Effects** are found by label, so custom alerts work too: `deployment`,
  `daemonset` or `statefulset` first, then `pod`. They count only on metrics
  from kube-state-metrics (`job="kube-state-metrics"`) or without a `job`.
  On an application's own metric they name the exporter, so an expiring
  certificate stays independent. `TargetDown` uses its `job`.
- **Placement** always comes from topology, never from the effect's own
  `node` label.

An active cause can attract effects only in the same source, cluster and
correlation window. Placement must match the alert's receipt time. Missing
placement can suggest a single plausible cause; a suggestion keeps its own
page. Conflicting placements never authorize automatic grouping. A symptom
that paged before its cause arrived stays separate and its reason says so.
A Critical effect always pages immediately, also inside a group.

`policy.mode` controls the suggestion horizon: `Conservative` disables
suggestions, `Balanced` uses up to 60 seconds, and `Aggressive` uses the full
`window_ms` (default 30 minutes). None relaxes automatic placement checks.
`topology` accepts up to 4,096 half-open placements. For live grouping,
`triage-server` polls Prometheus directly from the Raft leader using
`TRIAGE_PROMETHEUS_URL`. A current snapshot cannot establish yesterday's
placement, and controller identity alone is insufficient.

Info never pages. Warning waits 30 seconds, High waits 10 seconds, and a
new or upgraded Critical pages immediately. Repeated observations cannot
extend a pending deadline. A clear before expiry removes that alert's timer;
at an exact tie the deadline wins. Only a root ACK covers the group. Higher
severity, another responder, changed impact, a configured `impact_threshold`
or reactivation can reopen the response. Symptoms persisting after the last
cause clears are reevaluated after `persistence_ms` (default two minutes).
The replay models active symptoms; a quiet source can still require a human
ACK in the live incident workflow.

Each request can contain up to 256 `overrides`. Use `group_id` equal to
`alert_id` to split a member, or the alert's `suggested_group_id` to accept
an earlier candidate. Duplicate, stale or unrelated changes reject the request.
Rerun without the override to undo it. These choices do not train a model.

## Validation and rollout

Use the Web model selector to export an OpenCode model and input budget.
The `ai_profiles_models_list` operation requires `config:read` and supports
`model_type: "decision"` or `"chat"` (default) over HTTP and MCP. Discovery
returns model metadata only. The profile's credentials stay on the server.
Neither path sends historical alerts.

![OpenCode model and context selection for synthetic alerts](screenshots/web-intelligence-model.png)

Live grouping uses fixed rules in Blood (`core/intelligence.blood` and
`pkg/triage/kube_prometheus`). No model is in the production paging path.

SQLite migration 13 adds an ordered index of event IDs, without duplicating
signal payloads. Existing equal-time events are backfilled in SQLite row order;
older snapshots may already have lost the original tie order. New snapshots
preserve the journal's ordering. Allow space and time for the initial backfill.
This migration is forward-only. A v12 server refuses to open a v13 database.
Before rollout, verify a consistent SQLite backup of each replica. In HA,
start with `cluster.rollingUpdatePartition` set to the last ordinal, verify
readiness and Raft catch-up, then lower the partition one replica at a time.
For recovery prefer a corrected v13 build; reverting only the image will not
restore service.

This release projects one alert per existing incident lifetime. Source events
already deduplicated before journaling cannot be recovered. Counts are not
actual delivery savings. Per-route activation and shared feedback approval are
not available yet.

Alert group state stays in incident attributes without separate event tables,
while runtime intelligence settings are persisted in SQLite schema v14
(`intelligence_config`). During a v13→v14 rolling upgrade, do not save runtime
intelligence settings (`intelligence_config_update`) until all Raft replicas are
running v14.

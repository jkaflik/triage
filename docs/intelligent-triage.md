# Intelligent triage

Alerts caused by a lost Kubernetes node page once, through one main incident.
This applies to real notifications and is on by default. See
[Live grouping](#live-grouping).

The rest of this page covers the replay and the shadow observer, which only
simulate decisions. They answer two questions separately: which alerts share
a cause, and which changes warrant another page? The replay has no delivery adapter. It cannot acknowledge an
incident, change routing, start a Live Activity or notify anyone.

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

The [observer](../deploy/shadow-observer.md) sends current placements every
30 seconds with `intelligence_topology_publish`. The leader keeps them in
memory for three minutes. If they are missing or out of date, every alert
pages on its own. `intelligence_status` and the Intelligent triage page show
whether grouping is on and how fresh the data is. After a leader change,
grouping resumes with the next publication.

### Turn it off

Set `TRIAGE_GROUPING=off` on every server replica (`env.TRIAGE_GROUPING` in the
chart) and restart. From then on every new alert pages on its own again.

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
`topology` accepts up to 4,096 half-open placements. The
[discovery CLI](../tools/intelligence/topology/README.md) reads historical
Prometheus data or current Kubernetes objects. A current snapshot cannot
establish yesterday's placement. Controller identity alone is insufficient.
The observer can query Prometheus directly. The optional Kubernetes API
collector (`discover --mode k8s --history-minutes ... --every ... --out ...`)
is useful when historical metrics are unavailable.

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

## Observe over time

From the repository root, with Python 3.10+:

```sh
mkdir -m 700 -p .triage-replay
api/triage-server --replay node_loss > .triage-replay/report.json
python3 -m tools.intelligence.shadow --db .triage-replay/shadow.sqlite --report .triage-replay/report.json
python3 -m tools.intelligence.shadow --db .triage-replay/shadow.sqlite --list
python3 -m tools.intelligence.shadow --db .triage-replay/shadow.sqlite --show 1
python3 -m tools.intelligence.shadow --db .triage-replay/shadow.sqlite --show 1 --review alert-2 agree
```

For ongoing observation with PromQL, use a read-only Triage credential
(`incidents:read`) and a separate read-only Prometheus credential if required:

```sh
python3 -m tools.intelligence.shadow --db .triage-replay/shadow.sqlite \
  --triage-url https://triage.example.com --triage-token-file /path/to/triage-token \
  --prom-url https://prometheus.example.com --prom-token-file /path/to/prom-token \
  --cluster example --source-id default --prom-cluster-label cluster \
  --window-minutes 60 --step-seconds 60 --every 300 --include-delivery-counts
python3 -m tools.intelligence.shadow --db .triage-replay/shadow.sqlite --status
```

No Kubernetes API access, cluster credentials or separate placement file
are required. `kube_pod_info` with `namespace`, `pod` and `node` is sufficient
for pod placement. Workloads need the other kube-state-metrics series, and
`TargetDown` needs `up`; both are read from the same Prometheus. The alert's source and cluster must match the configuration.
Only use `--prom-single-cluster` for a dedicated endpoint without a cluster
label. To bind missing alert labels as well, add `--alert-prometheus monitoring/example`.
The source ID and `prometheus` label must both match. `--correlate-pending`
opts into grouping verified symptoms still awaiting their first page when
the node failure arrives, and matching repeats of an active firing within
the policy window. The observer excludes reassigned symptoms and the cause
that absorbs them from model scores. The final grouping depends on later
evidence and can involve more than one target group.
An empty namespace list queries the whole cluster; repeat `--namespace`
to narrow discovery. `--pods-only` queries pod info and phase, skipping
controller inference. Choose a step at least as long as the scrape interval.
See [discovery bounds](../tools/intelligence/topology/README.md#bounds--security)
and [optional Helm deployment](../deploy/shadow-observer.md).

Token files are reread on each poll and override `TRIAGE_API_TOKEN` and
`TRIAGE_TOPOLOGY_PROM_TOKEN` respectively. Omit `--every` for one run.
Replace the Prometheus options with `--topology placements.json` to reload
a local export each time. Omit both for a replay without discovered placements.
The observer includes 30 minutes of lead-in context and excludes the newest
30 seconds from model comparison so initial timers can expire. Report counters
cover the full replay; `compared` and `skipped` describe the comparison subset.
`group_disagreements` and `page_disagreements` count each decision separately.
One alert can contribute to both, but only once to `disagreements`.
For replay agreement, a page includes a scheduled page attributed to the
arrival, even if it fired later. The metric does not compare timing accuracy.
Partial replays are rejected. By default network requests are limited to replay
and scoped PromQL range queries when enabled. No alert payload goes to Prometheus.
The [optional OpenCode advisor](../deploy/shadow-observer.md#live-decision-advisor)
uses a separate, restricted operation for new arrivals. Offline reports and
historical benchmarks cannot enable it.
Use `--context-tokens 7900` to limit estimated model input per alert. The
observer records the limit as part of the run identity. Different limits
produce separate comparisons of the same history.

The separate local journal stores decision IDs, timings, reasons, a topology
digest and comparisons with two offline baselines. Protect it as incident data.
Identical observations reuse the first run and its timestamps, including
empty windows. The journal retains up to 500 unreviewed runs and reclaims
the oldest unreviewed runs as SQLite approaches a 512 MiB working budget.
Reviewed runs remain for audit; archive them if they exhaust the budget.
Feedback is append-only (`agree`, `false_merge`,
`missed_link`, `missed_page`, `extra_page`, `withdraw`). No verdict is applied
to production or automatically promoted to a learned rule.

### Reading observer results

- `--status` uses the last configuration and up to 10,000 retained polls.
  `covered_ms` is the union of successfully replayed scoring windows.
  `uncovered_ms` measures gaps between the earliest start and latest cutoff.
  Later overlapping polls can fill a gap. Check `last_poll_ms` separately
  for a stopped process. A lingering `started` poll may have been interrupted.
- `topology_empty` and `topology_partial` still count as completed replays.
  They flag missing or conflicting placement evidence. `last_prometheus`
  records missing metric families, conflicts and evaluation points with at
  least one assigned pod versus expected points. Even a full grid cannot
  prove every workload was observed. Failed queries or partial responses
  skip the replay. `--status` and logs use fixed error categories.
- In `delivery_baseline`, outcomes and attributed simulated pages use only
  arrivals in the scoring window. Group comparisons include timer pages and
  exclude `boundary_groups` with members outside that window. All counts
  are as of `observed_through_ms`; later escalations may never appear if
  their alert has left the lookback window.
- `shadow_alerts`, `shadow_incidents`, `shadow_changes`, `shadow_pages` and
  `observed_delivery_counts` describe individual runs. Overlapping runs
  repeat alerts. Use `latest_delivery_counts` for a single latest count per
  configuration and alert among retained polls. Never sum per-run snapshots.

## Validation and rollout

Use the Web model selector to export an OpenCode model and input budget for
the [model benchmark](../tools/intelligence/bench/README.md#choose-a-model-and-an-input-budget).
The `ai_profiles_models_list` operation requires `config:read` and supports
`model_type: "decision"` or `"chat"` (default) over HTTP and MCP. Discovery
returns model metadata only. The profile's credentials stay on the server.
Running the downloaded configuration is a separate, opt-in step.
For [direct TypeSafe checks](../tools/intelligence/bench/README.md#direct-typesafe-access),
provision a secret file separately. Neither path sends historical alerts.

![OpenCode model and context selection for synthetic alerts](screenshots/web-intelligence-model.png)

The Python baselines are separate candidate models. The Blood reducer remains the source
of the simulated decisions, and live grouping uses fixed rules. No model is in
the production paging path.

SQLite migration 13 adds an ordered index of event IDs, without duplicating
signal payloads. Existing equal-time events are backfilled in SQLite row order;
older snapshots may already have lost the original tie order. New snapshots
preserve the journal's ordering. Allow space and time for the initial backfill.
This migration is forward-only. A v12 server refuses to open a v13 database.
Before rollout, verify a consistent SQLite backup of each replica. In HA,
start with `cluster.rollingUpdatePartition` set to the last ordinal, verify
readiness and Raft catch-up, then lower the partition one replica at a time.
Keep the observer off until all replicas have upgraded. For recovery prefer
a corrected v13 build; reverting only the image will not restore service.

This release projects one alert per existing incident lifetime. Source events
already deduplicated before journaling cannot be recovered. Counts are not
actual delivery savings. Per-route activation and shared feedback approval are
not available yet.

Update all server replicas before the observer: an older server refuses to
receive placements. Live grouping needs no schema change of its own.

To check the discovery → replay → observer contract with local fixtures,
run these commands at the repository root after building the binary above:

```sh
TRIAGE_REPLAY_BIN="$PWD/api/triage-server" python3 -B -m unittest \
  tools.intelligence.test_integration tools.intelligence.test_shadow tools.intelligence.test_prom_shadow
python3 -B -m unittest discover -s tools/intelligence/bench/tests
python3 -B -m unittest discover -s tools/intelligence/topology/tests
# Optional: temporary local Prometheus TSDB and Triage server, synthetic webhook.
PROMETHEUS_BIN="$(command -v prometheus)" PROMTOOL_BIN="$(command -v promtool)" \
  TRIAGE_REPLAY_BIN="$PWD/api/triage-server" python3 -B -m unittest tools.intelligence.test_prometheus_live
```

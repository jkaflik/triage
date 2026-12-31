# PromQL Observer Deployment (Opt-In)

The observer does two independent jobs. Its `topology-publisher` container tells
Triage where workloads run, which [live grouping](../docs/intelligent-triage.md#live-grouping)
needs. Its `shadow-observer` container compares simulated decisions with
recorded ones and never affects paging. Without the observer, every alert
pages on its own.

The shadow observer packaging in `deploy/` runs `python3 -B -m tools.intelligence.shadow`
for Intelligent Triage observation using **PromQL alone** for topology discovery:

- Disabled by default (`shadowObserver.enabled: false`); default Helm manifests are unchanged.
- No Kubernetes API access, no RBAC resources, no `ServiceAccount` token (`automountServiceAccountToken: false`), and `enableServiceLinks: false`.
- No `Service`, `Ingress`, `ServiceMonitor`, or `NetworkPolicy` target; pod labels use a distinct `app.kubernetes.io/name: <name>-shadow-observer` and `app.kubernetes.io/component: shadow-observer` so the main Triage `Service` never selects it.
- Singleton `Deployment` (`replicas: 1`, `strategy.type: Recreate`) with its own durable PVC (chart-managed or `existingClaim`) for the private `0600` SQLite journal.
- Non-root (`10001:10001`), read-only root filesystem, `RuntimeDefault` seccomp profile, all Linux capabilities dropped, constrained to `kubernetes.io/os: linux`.
- The shadow comparison is read-only. Published placements do affect real notifications: alerts caused by a lost node page once.

## Topology publisher

`shadowObserver.publishTopology` is `true` by default. Every 30 seconds the
publisher queries Prometheus and calls `intelligence_topology_publish`. It uses
the same Prometheus settings and tokens as the observer, and stores nothing.
The operation accepts only the dedicated token from `TRIAGE_SHADOW_READ_TOKEN`,
not an ordinary or admin token.

When a query or a publication fails, the server drops the last placements after three
minutes and alerts page one by one. Watch `intelligence_status` for that.
Set `publishTopology: false` to stop publishing, or `env.TRIAGE_GROUPING: "off"`
to turn off live grouping on the server.

## Live decision advisor

The observer runs locally by default. To enable advisory calls for new alerts,
connect a decision provider on an enabled OpenCode profile, set the dedicated
`TRIAGE_SHADOW_READ_TOKEN` on every API replica, and add these values to the
observer configuration below. Roll out the server settings first.

```yaml
env:
  TRIAGE_SHADOW_PROFILE_ID: "example-profile"
  TRIAGE_SHADOW_DECISION_MODEL: "example/decision"
shadowObserver:
  decisionModel: "example/decision"
  decisionDailyLimit: 100
  contextTokens: 7900
```

Only the dedicated observer token can use `intelligence_shadow_decision`.
Treat the token as a capability to incur provider charges when enabled. The
observer requires `--triage-token-file`, `--every` and `--decision-model`.
OpenCode holds the provider key. The server selects the profile and model and
asks two fixed predicate questions via `/api/experimental/generate/decisions`.
The profile's default chat model is unchanged. This path creates no agent
session and cannot trigger an incident action.

**Data leaving Triage:** severity and a fixed symptom category for each new
arrival, plus up to 16 prior candidates with categories, age in seconds,
whether already paged, node and resource matches and whether a new team or
impact was specified relative to the candidate. Missing incoming labels do
not signal a change.
The provider can infer timing and relationships. Names, titles, identifiers,
labels, timestamps, media and free text are excluded. The first successful
poll establishes a per-model activation timestamp in the journal. Earlier
arrivals and groups are excluded. Disabling the advisor, switching models or
a polling gap over 15 minutes resets this boundary. Subsequent polls consider arrivals aged
30 seconds through 15 minutes within the current window. `contextTokens`
limits estimated evidence size; actual billed tokens include provider overhead.
The same estimate applies to local comparisons; with a budget they can
consider up to 64 candidates instead of the default eight.

The observer reserves a call per model and alert lifetime before network I/O.
It starts at most 12 calls per poll, stops starting calls after 30 seconds or
the first failure, and enforces a shared UTC daily reservation limit per journal
(`--decision-daily-limit`, default 450, range 1–500). Failed and interrupted
calls consume reservations. An explicit `ai_worker_busy` or `oauth_refresh_busy` rejection before
dispatch can be retried on the next poll. This is a client limit; use provider account limits
for a hard spending cap. No decision or failure changes paging.

Use `--status` for aggregate counts, `--show RUN` for probabilities and
the original comparison run ID, or `--advice` for the latest 100 reservations
even after the source run expires. Advice expires after 31 days of active polling.
Thresholds are 0.50 for paging and 0.65 for merging with any candidate.
Agreement measures consistency with the simulated replay; it gives no
guarantee of correctness. Remove `decisionModel` and both server settings
to disable external decisions while keeping local comparisons.

## Build the Image

Build from the repository root so `tools/intelligence/` is available in the build context:

```sh
docker build -f deploy/Dockerfile.shadow-observer -t ghcr.io/example/triage-shadow-observer:0.1.0 .
```

The Dockerfile uses `python:3.12-slim` in a two-stage build so only runtime Python modules from `tools/intelligence/` enter the final image (stdlib only; no tests, fixtures, bytecode, SQLite files, docs, or dotfiles). BuildKit also honors the companion `deploy/Dockerfile.shadow-observer.dockerignore` to exclude everything else from the build context. Because there is no root `.dockerignore` in this repository, legacy non-BuildKit builders still receive a larger context even though the final image only copies filtered runtime `.py` files.

## Prerequisite Secrets

Credentials are mounted as read-only files from existing Kubernetes Secrets (never passed as CLI arguments or environment variables):

```sh
# Required: Triage API bearer token with incidents:read
kubectl create secret generic triage-shadow-triage-token \
  --from-file=token=/path/to/triage-token

# Optional: Prometheus bearer token (if your Prometheus endpoint requires auth)
kubectl create secret generic triage-shadow-prom-token \
  --from-file=token=/path/to/prometheus-token
```

Secret volumes are mounted with `defaultMode: 0440` and `optional: false` so UID/GID `10001` (via `fsGroup: 10001`) can read them without granting world read access.

## Enable in Helm

When `shadowObserver.enabled: true`, the chart requires:

- `shadowObserver.image.repository` and either `tag` or `sha256:` `digest`
- `shadowObserver.triage.url` (`https://` only; loopback `http://` is CLI-only and rejected by the chart)
- `shadowObserver.triage.tokenSecret.name` and `key`
- `shadowObserver.prometheus.url` (HTTPS by default)
- `shadowObserver.cluster`
- Durable storage: either `shadowObserver.persistence.enabled: true` (creates a dedicated PVC) or a non-empty `shadowObserver.persistence.existingClaim` (must not reuse Triage's main `<fullname>-data` PVC)

For a separate read-only identity, generate a random token (at least 32 characters) and inject it into the server as `TRIAGE_SHADOW_READ_TOKEN` via `envFrom`. Mount only that key into the observer as `triage.tokenSecret`. This grants access to the replay, the shadow decision and the topology publication without general `incidents:read` privileges. Restart the server replicas on rotation. Release builds publish the observer under `triage-server:observer-sha-<short-sha>`; pin the digest on deployment.

Example `values-shadow.yaml`:

```yaml
shadowObserver:
  enabled: true
  image:
    repository: ghcr.io/example/triage-shadow-observer
    tag: "0.1.0"
  cluster: prod-cluster-a
  sourceId: default
  windowMinutes: 60
  everySeconds: 300
  stepSeconds: 60
  namespaces:
    - payments
    - checkout
  includeDeliveryCounts: true
  triage:
    url: https://triage.example.com
    tokenSecret:
      name: triage-shadow-triage-token
      key: token
  prometheus:
    url: https://prometheus.example.com
    clusterLabel: cluster
    tokenSecret:
      name: triage-shadow-prom-token
      key: token
  persistence:
    enabled: true
    size: 1Gi
    # Or mount a pre-provisioned claim instead of creating one:
    # existingClaim: triage-shadow-journal
```

Render and lint locally:

```sh
helm lint deploy/chart/triage
helm lint deploy/chart/triage -f values-shadow.yaml
helm template triage deploy/chart/triage -f values-shadow.yaml
```

With two containers, add `-c shadow-observer` or `-c topology-publisher` to `kubectl logs` and `kubectl exec`.

## CLI Arguments Emitted

These are the arguments of the `shadow-observer` container. The publisher gets
`--publish-topology`, the same connection options and `--every 30`.

The chart keeps the image entrypoint (`python3 -B -m tools.intelligence.shadow`) and passes only the supported flags:

- `--db <mountPath>/shadow.sqlite`
- `--triage-url <https-url>`
- `--triage-token-file /run/secrets/triage-observer/token`
- `--prom-url <url>`
- `--prom-service-http` (`prometheus.serviceHttp: true`) permits unauthenticated HTTP to a Kubernetes service DNS name only. Use only on trusted networks; transport is neither encrypted nor authenticated. Triage requests still require HTTPS in the chart.
- `--alert-prometheus <label>` (`prometheus.alertPrometheus`) requires `singleCluster`. It fills missing cluster labels only for the specified Alertmanager source ID and exact `prometheus` label during replay.
- `--correlate-pending` (`correlatePending: true`) enables experimental pending symptom and repeat correlation in replay.
- `--prom-token-file /run/secrets/prom-observer/token` (only when `prometheus.tokenSecret` is configured)
- `--cluster <name>`
- `--source-id <id>` (default `default`)
- `--prom-cluster-label <label>` (default `cluster`), or `--prom-single-cluster` for a dedicated endpoint (`prometheus.singleCluster: true`)
- `--pods-only` for placement and phase alone (`prometheus.podsOnly: true`)
- `--window-minutes <n>` (default `60`, range `1..10049`)
- `--every <n>` (default `300`, minimum `30`)
- `--step-seconds <n>` (default `60`, `1..300`); the window plus 30 minutes and one step must fit seven days and 10,080 steps
- `--namespace <ns>` (repeated for each entry in `namespaces`)
- `--include-delivery-counts` (only when `includeDeliveryCounts: true`)

## Operational Notes & Caveats

- **Private journal permissions:** `shadowObserver.podSecurityContext` sets `fsGroup: 10001` with `fsGroupChangePolicy: OnRootMismatch` so kubelet does not recursively re-chmod an existing `0600` `shadow.sqlite` file to `0660` on pod restart (which `open_journal` rejects). Verify your storage class / CSI driver supports `fsGroup` and `OnRootMismatch` semantics.
- **No custom CA flag:** The observer CLI contract does not accept `--ca-file`. Endpoints must present certificates trusted by the container's system CA store (`ca-certificates`).
- **No probes or Service:** The observer runs a headless polling loop with no HTTP port, so no `Service`, liveness probe, or readiness probe is configured.
- **Single-writer SQLite:** Keep `replicas: 1` and `Recreate` strategy. Do not share the observer PVC with another pod or with the main Triage server.
- **Monitor the observer:** Run `python3 -B -m tools.intelligence.shadow --db /var/lib/triage-shadow/shadow.sqlite --status` inside the container. Check `last_poll_ms`, `last_outcome`, `last_prometheus`, `uncovered_ms` and `journal_used_bytes`. Alert on stale polls, repeated errors or empty topology. A running pod alone does not establish evidence quality.
- **Scrape cadence:** Set `stepSeconds` at least as long as the scrape interval. Start with a few namespaces on large clusters. Empty `namespaces` queries the entire cluster.
- **Recorded outcomes:** `includeDeliveryCounts` counts sent and failed records, including failures before dispatch. See [the interpretation and retention limits](../docs/intelligent-triage.md#reading-observer-results) before comparing outcomes with simulated pages.

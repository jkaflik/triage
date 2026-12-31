# Triage Topology Discovery CLI

Standalone, opt-in, **read-only** Python 3 standard-library CLI for discovering bounded, time-versioned Kubernetes placement topology for Triage historical replay (`POST /api/ops/intelligence_replay`).

- **Zero external dependencies:** Python 3.10+ standard library only.
- **No direct database writes:** Outputs JSON locally (`stdout` or atomic `0600` file) and optionally submits read-only replay requests to `/api/ops/intelligence_replay`.
- **Real data stays local:** Topology exports remain on the local machine unless you explicitly invoke `replay --triage-url ...`.

## Output Format

Default `discover` output uses the exact replay topology schema:

```json
{
  "topology": [
    {
      "source_id": "prom-prod",
      "cluster": "prod-cluster-a",
      "namespace": "payments",
      "kind": "deployment",
      "name": "checkout-api",
      "node": "worker-02",
      "from_ms": 1700000060000,
      "until_ms": 1700000180000
    }
  ]
}
```

- `kind`: `"pod" | "daemonset" | "deployment" | "statefulset" | "target"`. A `target` is a Prometheus job.
- `[from_ms, until_ms)`: half-open Unix epoch millisecond interval (`from_ms` inclusive, `until_ms` exclusive, strictly `from_ms < until_ms`).
- Adjacent contiguous intervals for the exact same `(source_id, cluster, namespace, kind, name, node)` are coalesced; gaps are never bridged.

## Inference Rules

The inference engine is strictly conservative and rejects ambiguity:

1. **Pod placement (`kind = "pod"`):** Emitted only when a pod has a single unambiguous non-empty `node` (and non-conflicting UID/phase when present) and is not terminally `Succeeded`.
2. **Workload links (`deployment`, `daemonset`, `statefulset`):** one rule for every kind, `common_node` in [`kubernetes/placement.py`](kubernetes/placement.py). All pods are found through verified ownership (`ownerReferences` / `kube_pod_owner` + `kube_replicaset_owner`), then:
   - **Every unhealthy pod is on one node:** the workload is linked to it. Extra pods are expected here. A lost node keeps its old pods while Kubernetes no longer counts them.
   - **No unhealthy pod yet, but all pods are on one node:** the workload still depends on that node.
3. **Scrape targets (`target`, Prometheus only):** when targets of a job stop answering (`up == 0`) and all of them are on one node, the job is linked to it. The node comes from the target's `node` label or its pod.
4. **Never inferred:**
   - Never links a workload with a second unhealthy pod elsewhere, or with a replacement pod that has no node yet.
   - Never guesses through missing pod, owner, readiness or status data. Across several nodes, the controller's count of healthy pods must match the observed pods exactly.
   - Never emits links on conflicted evidence (duplicate series with differing nodes/readiness/counts, or missing/mismatched `observedGeneration` when `metadata.generation` is present).
   - **No future evidence for past state & bounded projection:**
      - Prometheus samples at or beyond `until_ms` are discarded, gaps are never backfilled, and each sample projects forward by at most `min(step_ms, 5 minutes)` (never extrapolating hours or days).
      - Live PromQL applies `timestamp(selector) > time() - min(step_seconds, 300)` at each evaluation. This checks scrape age before projection; the matrix timestamp itself only identifies the evaluation. Choose a step at least as long as the scrape interval. A move between evaluations can remain invisible until the next point.
     - Live Kubernetes API snapshots (`--mode k8s --k8s-url ...`) record `observed_at_ms` strictly **after** all paginated list requests complete (`--observed-at-ms` is forbidden in live mode and allowed only with `--k8s-fixture`), and cap snapshot lifetime relative to `fetch_started_at_ms` (`fetch_started_at_ms + snapshot_ttl_ms`).

## Bounds & Security

- **Replay bounds:** Maximum window `7 days` (`604,800,000 ms`), maximum `4096` edges (`--max-edges`, `--on-limit error|truncate`), and maximum `512 KiB` (`524,288 bytes`) serialized replay request body (matching Triage's live API cap).
- **Half-open CLI vs. inclusive replay cutoff:** CLI commands accept half-open `[from, until)` windows (`--from`/`--until` or `--from-ms`/`--until-ms`). Because `POST /api/ops/intelligence_replay` evaluates `history` events with an inclusive `until_ms` cutoff (`from_ms <= created_at_ms <= until_ms`), `replay` and `discover --format replay` map `[from, until)` to wire `until_ms = until - 1` while permitting half-open topology edges ending at `until`.
- **Explicit scoping:** `--source-id` and `--cluster` are always required; `--namespace` (repeatable) and `--prom-cluster-label` restrict query scope.
  Supply the Triage signal's source ID, not the name of the discovery endpoint.
  The built-in `/webhooks/alertmanager` receiver uses `default`. The cluster
  must match the alert's `cluster` label. The fixture IDs below are illustrative.
- **Credentials:** Bearer tokens are read only from files (`--*-token-file`) or environment variables (`TRIAGE_TOPOLOGY_PROM_TOKEN`, `TRIAGE_TOPOLOGY_K8S_TOKEN`, `TRIAGE_API_TOKEN`) — never as raw CLI arguments or URL userinfo.
- **Transport:** Verified HTTPS by default (`--ca-file`, optional mTLS `--client-cert`/`--client-key`), environment HTTP proxies disabled, automatic HTTP redirects disabled, HTTP error response bodies suppressed to prevent upstream data leaks, and plaintext `http://` restricted to loopback unless `--allow-insecure-http` is explicitly set.
- **Resource caps:** Bounded HTTP timeouts, response body size cap (`16 MiB` default), Prometheus query chunking and step cap (`10,080` max steps), and Kubernetes pagination limits. Prometheus discovery rejects warnings, scope mismatches, unordered or off-grid samples, over 500,000 samples or over 32 MiB total per discovery. The observer also limits discovery to 50,000 series across chunks.
- **Local file privacy:** `--out` writes atomically with `0600` permissions.

## Usage

### 1. Discover historical topology from Prometheus (`kube-state-metrics`)

For ongoing [shadow observation](../../../docs/intelligent-triage.md#reading-observer-results),
use `python3 -m tools.intelligence.shadow --prom-url ...` directly. Direct
Kubernetes access and intermediate exports are optional.

```bash
export TRIAGE_TOPOLOGY_PROM_TOKEN="placeholder-prom-token"

python3 -m tools.intelligence.topology discover \
  --mode prometheus \
  --prom-url https://prometheus.example.com \
  --prom-cluster-label cluster \
  --source-id prom-prod \
  --cluster prod-cluster-a \
  --namespace payments \
  --from 2026-01-15T10:00:00Z \
  --until 2026-01-15T11:00:00Z \
  --step-seconds 60 \
  --out ./topology.json
```

### 2. Discover current snapshot from read-only Kubernetes API

Live Kubernetes snapshots capture `observed_at_ms` after pagination finishes and expire at `fetch_started_at_ms + snapshot_ttl_ms` (never backdated for historical past windows):

```bash
python3 -m tools.intelligence.topology discover \
  --mode k8s \
  --k8s-url https://k8s-api.example.com:6443 \
  --k8s-token-file /var/run/secrets/kubernetes.io/serviceaccount/token \
  --ca-file /var/run/secrets/kubernetes.io/serviceaccount/ca.crt \
  --source-id k8s-prod \
  --cluster prod-cluster-a \
  --namespace payments \
  --snapshot-ttl-ms 60000 \
  --out ./topology-live.json
```

To keep a rolling placement history, run a single collector per file in a
private directory. The source and cluster must match incoming alerts:

```sh
python3 -m tools.intelligence.topology discover --mode k8s \
  --k8s-url https://k8s-api.example.com --source-id default --cluster example \
  --namespace payments --snapshot-ttl-ms 90000 --every 60 \
  --history-minutes 1440 --out placements.json
```

The observer can read `placements.json` while discovery runs. Each complete
snapshot replaces the previous projection from its observation time, even
when a workload disappears. Overlapping identical intervals coalesce;
failed requests leave existing expiry times intact. Gaps remain unknown.
Retention includes the projected TTL. Rolling mode requires POSIX file locking.
Start with an unused path and keep the private `.placements.json.lock` and
`.placements.json.state` files beside the export. Use a new file if changing
the source, cluster or namespace filter. The command stops on invalid configuration or
an edge limit breach and keeps the previous file. Omit `--every` for one
update, for example when running from a scheduler.

### 3. Offline fixture discovery (no network calls)

```bash
python3 -m tools.intelligence.topology discover \
  --mode prometheus \
  --prom-fixture tools/intelligence/topology/tests/fixtures/prom_node_outage.json \
  --source-id prom-prod \
  --cluster prod-cluster-a \
  --namespace payments \
  --from-ms 1700000000000 \
  --until-ms 1700000240000 \
  --step-seconds 60
```

```bash
python3 -m tools.intelligence.topology discover \
  --mode k8s \
  --k8s-fixture tools/intelligence/topology/tests/fixtures/k8s_snapshot.json \
  --source-id k8s-prod \
  --cluster prod-cluster-a \
  --namespace payments \
  --observed-at-ms 1700000000000 \
  --snapshot-ttl-ms 60000
```

### 4. Validate topology JSON

```bash
python3 -m tools.intelligence.topology validate ./topology.json \
  --from 2026-01-15T10:00:00Z \
  --until 2026-01-15T11:00:00Z
```

### 5. Integrate with `POST /api/ops/intelligence_replay`

Inspect the exact replay payload with `--dry-run` (note that half-open `--until 2026-01-15T11:00:00Z` maps to inclusive `until_ms = 2026-01-15T10:59:59.999Z` on the wire while keeping edges ending at `11:00:00Z`):

```bash
python3 -m tools.intelligence.topology replay \
  --topology ./topology.json \
  --from 2026-01-15T10:00:00Z \
  --until 2026-01-15T11:00:00Z \
  --dry-run
```

Submit to Triage (`POST /api/ops/intelligence_replay`, body `{"scenario":"history","from_ms":...,"until_ms":...,"topology":[...]}`):

```bash
export TRIAGE_API_TOKEN="placeholder-triage-token"

python3 -m tools.intelligence.topology replay \
  --topology ./topology.json \
  --from 2026-01-15T10:00:00Z \
  --until 2026-01-15T11:00:00Z \
  --triage-url https://triage.example.com
```

## Running Tests

All tests use local fixtures and injected mock transports with zero real network calls:

```bash
python3 -m unittest discover -s tools/intelligence/topology/tests -v
```

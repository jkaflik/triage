# High-Availability Raft Mode

Triage supports an optional first-class 3-replica high-availability mode built on the native Blood Raft consensus engine. Single-node mode remains the default; HA mode is enabled explicitly in the Helm chart with `cluster.enabled=true`.

## Architecture

### Topology

HA mode runs three replicas as a Kubernetes `StatefulSet` with stable ordinal identities (`<release>-0`, `<release>-1`, `<release>-2`). Each pod receives an ordinal-derived node ID (`1`, `2`, `3`), a local persistent volume (`volumeClaimTemplates`), and peer addresses derived from the headless Service `<release>-headless`. Pods are managed in parallel and kept available through a PodDisruptionBudget (`minAvailable: 2`) and hostname anti-affinity.

### Replicate Decisions, Not Pages

Triage does not replicate SQLite pages or share a database volume across pods. Instead, all state mutations are defined once in the `OperationRegistry` and executed as deterministic `TxnPlan`s that are replicated through Raft:

1. A client request to any replica is translated into a canonical operation and validated with shared schema and authorization rules.
2. The leader (or a forwarded follower) commits a `TxnPlan` through the Raft log.
3. Every replica applies the committed plan locally to its own per-pod `bsqlite` WAL database (`synchronous=FULL`).

Each pod has its own local ReadWriteOnce volume. There is no shared ReadWriteMany filesystem in the data path.

### Consensus, Forwarding, and Fencing

- **PreVote** prevents isolated or partitioned nodes from disrupting an active leader by incrementing terms before they can win an election.
- **Leader Forwarding** lets any replica serve API writes: followers forward proposals to the current leader rather than failing clients or forcing clients to discover the leader.
- **`(term, epoch)` Fencing Ledger** records leadership and write epochs. Stale leaders and stale in-flight work are fenced by monotonically increasing `(term, epoch)` pairs so an old leader cannot overwrite newer committed state or emit duplicate side effects after a partition heals.

### Fail-Operational `DEGRADED-MINORITY` Mode

When a majority is lost (2 of 3 replicas unavailable), remaining nodes cannot commit replicated configuration changes, so the cluster stays consistent (CP) for configuration and administrative writes. To keep an incident platform useful during a real outage, the remaining minority enters `DEGRADED-MINORITY` mode and serves critical non-test alert dispatch in an available (AP) fashion:

- **CP:** configuration changes, routing/escalation edits, and other replicated writes require quorum.
- **AP emergency dispatch:** critical, non-test alerts still trigger outbound paging and notification paths locally, marked as degraded, with duplicate suppression/fencing where possible.
- **Test safety guardrail remains enforced:** test incidents (`is_test = true`) always honor `test_redirect_phone` and never page external contacts, including in degraded mode.
- Once quorum is restored, replicas reconcile to the committed log and normal leader-based operation resumes.

## Configuration

The StatefulSet injects the following environment variables into `triage-server`:

| Variable | Description |
| --- | --- |
| `TRIAGE_CLUSTER_ENABLED` | Set to `true` in HA mode. |
| `TRIAGE_NODE_NAME` | Kubernetes pod name from `fieldRef: metadata.name`. The ordinal suffix is parsed automatically: `<name>-0` → node 1, `<name>-1` → node 2, `<name>-2` → node 3. |
| `TRIAGE_CLUSTER_PEERS` | Comma-separated peer map, e.g. `1=http://triage-0.triage-headless.default.svc.cluster.local:8080,2=http://triage-1...,3=http://triage-2...`. |
| `TRIAGE_CLUSTER_AUTH_TOKEN` | Shared bearer token for Raft peer authentication. Inject from an existing Secret (`cluster.existingAuthSecret`, recommended); `cluster.authToken` is a plaintext testing-only fallback. Required for production HA. |
| `TRIAGE_CLUSTER_ELECTION_TIMEOUT_MS` | Election timeout (default `1500`). |
| `TRIAGE_CLUSTER_HEARTBEAT_MS` | Leader heartbeat interval (default `300`). |
| `TRIAGE_CLUSTER_QUORUM_TIMEOUT_MS` | Quorum-loss timeout before entering `DEGRADED-MINORITY` (default `5000`). |
| `TRIAGE_CLUSTER_SNAPSHOT_THRESHOLD` | Number of log entries before snapshotting (default `500`). |

Chart values under `cluster` also control `replicas`, `existingAuthSecret`, `authSecretKey`, `authToken` (testing only), `allowUnsafeReplicas`, `allowEphemeralPersistence`, `podAntiAffinity` (`soft`, `hard`, or `none`), and `pdb.enabled` / `pdb.minAvailable`.

The chart refuses to render HA manifests unless `cluster.replicas` is an odd number of at least `3` (3 or 5 voting replicas), `persistence.enabled` is `true` (so Raft votes and the log survive restarts), and a peer auth token is configured via `cluster.existingAuthSecret` or `cluster.authToken`. The overrides `cluster.allowUnsafeReplicas=true` and `cluster.allowEphemeralPersistence=true` exist only for ephemeral testing. Peer URLs in `TRIAGE_CLUSTER_PEERS` always target container port `8080`, regardless of `service.port`, because the headless Service DNS records resolve directly to pod IPs.

## Deploying with Helm

Create the peer authentication Secret first (replace the placeholder token):

```sh
kubectl create secret generic triage-cluster-secret \
  --from-literal=TRIAGE_CLUSTER_AUTH_TOKEN='<placeholder-long-random-token>'
```

Render and inspect the HA manifests:

```sh
helm template triage deploy/chart/triage \
  --set cluster.enabled=true \
  --set networkPolicy.enabled=true \
  --set cluster.existingAuthSecret=triage-cluster-secret
```

Install or upgrade:

```sh
helm upgrade --install triage deploy/chart/triage \
  --set cluster.enabled=true \
  --set networkPolicy.enabled=true \
  --set cluster.existingAuthSecret=triage-cluster-secret
```

In HA mode the chart renders a `StatefulSet` (3 replicas), per-pod `volumeClaimTemplates`, a headless `Service` (`triage-headless`), a `PodDisruptionBudget` (`minAvailable: 2`), and no standalone `Deployment` or standalone `PersistentVolumeClaim`. When `networkPolicy.enabled=true`, an additional Ingress rule permits TCP port `8080` between pods matching the chart selector so Raft `/internal/raft/*` traffic works even when `allowedIngressNamespaces` restricts external ingress.

## Verifying the Cluster

```sh
kubectl get pods -l app.kubernetes.io/name=triage
kubectl get svc triage-headless triage
kubectl get pdb triage
```

Check Raft status on any replica with the required `Authorization: Bearer` header. `/internal/raft/status` rejects unauthenticated requests when a cluster token is configured. The runtime image includes `bash` (not `curl`/`wget`), so query it over `/dev/tcp` using the token already injected into the container:

```sh
kubectl exec triage-0 -- bash -c '
  exec 3<>/dev/tcp/127.0.0.1/8080
  printf "GET /internal/raft/status HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer %s\r\nConnection: close\r\n\r\n" "$TRIAGE_CLUSTER_AUTH_TOKEN" >&3
  cat <&3
'
```

Alternatively, forward the pod port locally and call the endpoint with `curl`:

```sh
TOKEN="$(kubectl get secret triage-cluster-secret -o go-template='{{.data.TRIAGE_CLUSTER_AUTH_TOKEN | base64decode}}')"
kubectl port-forward pod/triage-0 8080:8080 &
PF_PID=$!
curl -fsS -H "Authorization: Bearer ${TOKEN}" http://127.0.0.1:8080/internal/raft/status
kill "${PF_PID}"
```

Expected results:

- Exactly one replica reports `leader`; the others report `follower` with the same term.
- `GET /internal/raft/status` shows the current term, commit index, leader ID, and degraded state.
- Prometheus metrics at `GET /metrics` include Raft role/term/commit-index and degraded-mode gauges for alerting.
- Killing the leader pod elects a new leader and the Service continues serving writes through leader forwarding.
- Removing two replicas leaves one pod running; it transitions to `DEGRADED-MINORITY` after `TRIAGE_CLUSTER_QUORUM_TIMEOUT_MS`, rejects configuration writes, and still dispatches critical non-test alerts.

## Cluster Sizing & Membership Changes

Raft voting membership is pinned at bootstrap and should be sized to 3 or 5 odd replicas (`cluster.replicas`, default `3`). The chart rejects even replica counts and counts below 3 unless `cluster.allowUnsafeReplicas=true` (testing only). **Do not change `cluster.replicas` in place with a rolling Helm upgrade on a running cluster.** Persisted membership recorded in each pod's local database will not match the new peer set, and replicas fail startup on membership validation instead of silently forming an unsafe quorum or concealing divergent state. To change the cluster size, perform an offline reconfiguration:

1. **Before stopping the StatefulSet**, pause or block external write producers (webhooks, API automation, ingress write traffic) and query `GET /internal/raft/status` (with the cluster bearer token) on all reachable pods. Record the highest `commit_index`, `last_applied`, `current_term`, and `fence_epoch` observed across the quorum, and confirm convergence (`last_applied == commit_index` on the quorum).
2. Scale the StatefulSet to zero to stop all remaining in-cluster background producers (escalation ticks, MQTT leader ingestion, and reconciliation loops), then identify the single authoritative source PVC before backing it up:
   - Inspect **every** replica PVC offline in a maintenance pod before choosing a source and before computing the reset fencing baseline:

     ```sql
     SELECT current_term, applied_index, snapshot_index, snapshot_term, fence_epoch
       FROM raft_meta
      WHERE id = 1;
     SELECT COALESCE(MAX(idx), 0) AS last_log_index FROM raft_log;
     ```

   - **Authoritative data selection (highest verified committed `applied_index`, NOT highest `current_term`):** A lagging follower that started or observed a higher-term election can have a higher `current_term` with a **lower** `applied_index` than the previous leader. **Select ONLY a replica proven to hold the highest committed applied state (`applied_index >= recorded_commit_index` AND `applied_index == last_log_index` with no missing higher committed entries).**
   - **Fail closed if authoritative state cannot be proven:** If pre-shutdown status was not captured, or if no inspected PVC satisfies `applied_index >= recorded_commit_index` (or `last_log_index > applied_index` on candidate replicas), **do not perform an offline reset**. Restore the existing quorum first so Raft finishes log replication and applies all committed entries, then repeat from step 1.
   - **Never select an arbitrary or lagging follower PVC.** An integrity-valid SQLite database on a lagging follower is not authoritative; resetting Raft metadata on a lagging copy permanently discards newer committed transactions when seeded across the new cluster.
   - **Preserve fencing monotonicity independently across all PVCs:** Record `MAX(current_term)` and `MAX(fence_epoch)` across **all** inspected PVCs (even lagging higher-term replicas) so the new cluster starts strictly above every previously observed term and epoch.
   - Back up the selected authoritative PVC off-cluster. Verify the backup is a single self-contained SQLite checkpoint with `PRAGMA wal_checkpoint(TRUNCATE)` followed by `PRAGMA integrity_check`, and keep a pristine copy of the verified checkpoint off-cluster. Do not independently mutate each pod's database; reconfigure one authoritative checkpoint and then fan the identical result out to every target PVC.
3. On the maintenance copy of that single verified authoritative checkpoint, run the complete offline reconfiguration SQL—substituting `<MAX_OBSERVED_TERM_PLUS_1>` and `<MAX_OBSERVED_FENCE_EPOCH_PLUS_1>` derived from the maximum values observed across **all** inspected PVCs—before copying it anywhere:

   ```sql
   PRAGMA wal_checkpoint(TRUNCATE);
   DELETE FROM raft_log;
   DELETE FROM raft_snapshots;
   DELETE FROM source_states WHERE source_type = 'system' AND source_id = 'raft' AND state_key = 'cluster_members';
   UPDATE raft_meta
      SET voted_for = NULL,
          snapshot_index = 0,
          snapshot_term = 0,
          applied_index = 0,
          state_hash = '',
          current_term = <MAX_OBSERVED_TERM_PLUS_1>,
          fence_epoch = <MAX_OBSERVED_FENCE_EPOCH_PLUS_1>
    WHERE id = 1;
   PRAGMA integrity_check;
   ```

   Why each step is required:
   - `PRAGMA wal_checkpoint(TRUNCATE)` folds all pending WAL frames into the main database file so the resulting `triage.db` is a self-contained checkpoint with no stale `-wal`/`-shm` sidecar files.
   - `DELETE FROM raft_log` clears the old replicated log so the next start bootstraps a fresh log for the new voting membership rather than replaying entries proposed under the old configuration.
   - `DELETE FROM raft_snapshots` removes old snapshot rows; leaving them behind would allow the engine to select a stale snapshot boundary from the previous configuration against the reset log history at index `0`.
   - Deleting the `cluster_members` row from `source_states` clears the pinned persisted membership; otherwise startup membership validation compares it against the new `TRIAGE_CLUSTER_PEERS` / replica count and rejects startup.
   - The `raft_meta` update clears the old vote, snapshot, applied-index, and state-hash bookkeeping and increments `current_term` and `fence_epoch`. Incrementing both preserves monotonic `(term, epoch)` fencing across the reconfiguration, so stale leaders or in-flight side effects from the previous configuration can never pass as current after the new cluster starts.
   - The final `PRAGMA integrity_check` confirms the reconfigured checkpoint is healthy before it is duplicated.

   If the source database was never bootstrapped in HA mode and has no `raft_meta` row (`id = 1`), skip the `UPDATE`; the new cluster initializes fresh. If a `raft_meta` row exists (for example, after prior HA testing), run the full block above.

4. Copy this **single reconfigured checkpoint** to every target PVC (`-0` through `-(N-1)` for the target replica count `N`, including any newly added ordinals), owned by UID/GID `10001`, with no stale `triage.db-wal` or `triage.db-shm` files. Keep the pristine pre-reconfiguration backup off-cluster.
5. Deploy the new `cluster.replicas` count with the derived `TRIAGE_CLUSTER_PEERS` and peer auth Secret, verify identical `term`, `commit_index`, and `last_applied` across all pods plus a single leader, and only then restore traffic.

## Gateway Delivery Semantics

Outbound delivery crosses a boundary where the local Raft commit and the external provider call cannot be one atomic transaction:

- **Pod-local `apns-relay` sidecar:** With `apnsRelay.enabled=true`, each pod runs its own localhost relay configured through `TRIAGE_APNS_RELAY_URL`. That sidecar enforces pod-local `(term, epoch)` fencing via `X-Triage-Fence`, rejecting stale sends with `409 Conflict`, and bounds its in-memory idempotency cache to 4096 entries with a 10-minute TTL. Duplicate in-flight keys return `409 Conflict` (`idempotency_in_flight`), and when every slot is occupied by in-flight requests the relay fails closed with `503 Service Unavailable` (`idempotency_cache_saturated`, retryable) without calling APNs. Because the fence ledger and idempotency cache live in each pod's local process memory, a new leader on another pod cannot see the old pod's fence state.
- **Shared authoritative `apns-relay` for cross-pod fencing:** For cross-pod zombie-leader APNs fencing across pod failovers, deploy a shared authoritative `apns-relay` endpoint and configure all replicas to use it via `TRIAGE_APNS_RELAY_URL` (for example, keep `apnsRelay.enabled=false` and set `TRIAGE_APNS_RELAY_URL` and `TRIAGE_APNS_RELAY_AUTH_TOKEN` under `env`). The shared relay enforces monotonic `(term, epoch)` fencing **per incident**, across all replicas, using a bounded cache of 4096 incident watermarks (oldest entry evicted when full), so stale `(term, epoch)` sends from a partitioned old leader are rejected with `409 Conflict` and retries after leader failover are deduplicated. Its idempotency cache is likewise bounded to 4096 entries with a 10-minute TTL and fails closed with `503 Service Unavailable` at in-flight saturation. The shared relay does **not** maintain an unbounded global cluster-wide authority watermark: fencing is per incident and bounded by the 4096-entry watermark cache, so once an incident's watermark is evicted that incident loses its remembered high-water mark. Committed incident and dispatch metadata replicated through Raft remain the durable source of truth.
- **Hardware SMS / modems:** external SMS modems and gateways without native idempotency keys remain **at-least-once**. If a leader crashes after a modem accepted an SMS but before the `(term, epoch)` dispatch commit is replicated, the new leader can resend that SMS after failover. Prefer a gateway with provider-side idempotency keys where available and reconcile duplicate deliveries from the incident/step metadata in the message.

## Migrating from Standalone to HA

The standalone chart's PVC is annotated with `"helm.sh/resource-policy": keep`, so Helm does not delete it when an existing release is upgraded from standalone mode to `cluster.enabled=true` (or uninstalled). If the release was installed from an older chart revision whose PVC lacks this annotation, add it to the live PVC (or back up the volume) before switching modes. Migrate safely as follows:

1. **Quiesce the standalone pod and create a verified checkpoint backup.** Scale the standalone Deployment to zero so no writes occur, then checkpoint the WAL with `PRAGMA wal_checkpoint(TRUNCATE)`, verify database integrity, and copy `triage.db` from a maintenance pod (or host tool) that mounts the standalone PVC at `/var/lib/triage`:

   ```sh
   kubectl scale deployment triage --replicas=0
   # Run inside a maintenance pod that mounts the standalone PVC:
   sqlite3 /var/lib/triage/triage.db "PRAGMA wal_checkpoint(TRUNCATE);"
   sqlite3 /var/lib/triage/triage.db "PRAGMA integrity_check;"
   sqlite3 /var/lib/triage/triage.db "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('raft_meta','raft_log','raft_snapshots');"
   sqlite3 /var/lib/triage/triage.db "SELECT COUNT(*) FROM raft_log; SELECT COUNT(*) FROM raft_snapshots; SELECT COUNT(*) FROM source_states WHERE source_type='system' AND source_id='raft' AND state_key='cluster_members';"
   cp /var/lib/triage/triage.db /backup/triage.db
   ```

   Confirm the copied database is a single self-contained checkpoint with no live `triage.db-wal` or `triage.db-shm` frames. A standalone database should have no active Raft membership: the `raft_log` and `raft_snapshots` counts must be `0`, and no `source_states` row for `source_type='system'`, `source_id='raft'`, `state_key='cluster_members'` may exist. If the database was previously tested in HA mode it may still contain leftover `raft_log` entries, `raft_snapshots` rows, and/or a pinned `cluster_members` row (as well as a `raft_meta` row with old term/epoch state). Do not seed the HA cluster from it as-is: first clear `raft_log`, `raft_snapshots`, and the `cluster_members` row (and reset `raft_meta` while bumping `current_term`/`fence_epoch`) using the offline reconfiguration procedure in **Cluster Sizing & Membership Changes**, then copy the resulting single checkpoint to all target PVCs.

2. **Create the cluster auth Secret** (replace the placeholder token):

   ```sh
   kubectl create secret generic triage-cluster-secret \
     --from-literal=TRIAGE_CLUSTER_AUTH_TOKEN='<placeholder-long-random-token>'
   ```

3. **Seed ALL three StatefulSet PVCs with the exact same verified checkpoint copy before starting the StatefulSet.** Pre-create every ordinal PVC (`data-<fullname>-0`, `data-<fullname>-1`, and `data-<fullname>-2`; for release `prod` the fullname is `prod-triage` giving `data-prod-triage-0` through `data-prod-triage-2`, while release `triage` yields `data-triage-0` through `data-triage-2`) using the chart's `volumeClaimTemplates` spec. Mount each PVC in a maintenance pod, then copy the same `/backup/triage.db` to `/var/lib/triage/triage.db` on **all three** volumes, owned by UID/GID `10001`, with no stale `triage.db-wal` or `triage.db-shm` files. Installing or upgrading the release in HA mode after seeding:

   ```sh
   helm upgrade --install triage deploy/chart/triage \
     --set cluster.enabled=true \
     --set networkPolicy.enabled=true \
     --set cluster.existingAuthSecret=triage-cluster-secret
   ```

   Seeding only node 1 is unsafe: nodes 2 and 3 would start from empty databases and empty Raft histories (`term=0, index=0`), allowing either of them to win the election and conceal the migrated state. All three pods must therefore begin from the identical verified checkpoint.

4. **Verify state equality across all three pods.** After rollout, confirm `/internal/raft/status` reports exactly one leader and identical `term`, `commit_index`, and `last_applied` values on all three pods, and compare contact, incident, and routing-rule counts via `/api/*` on every pod. Do not send production traffic until all three replicas agree.

5. **Protect peer traffic.** Raft peers authenticate with `TRIAGE_CLUSTER_AUTH_TOKEN`, but peer transport is plain HTTP by default. Restrict Raft port `8080` to the chart's pods with a Kubernetes NetworkPolicy (for example `networkPolicy.enabled=true`) and protect `TRIAGE_CLUSTER_PEERS` traffic with mesh mTLS or native TLS peer URLs when running across untrusted networks.

## Hardware SMS in Multi-Replica HA

Avoid single-node USB modem passthrough for SMS in HA mode: only one pod can own the USB device and pod rescheduling breaks delivery. Attach the SMS gateway over the LAN instead — for example a UPS-backed LTE router or an HTTP SMS gateway reachable from all replicas. This lets any surviving replica send emergency SMS during failover or `DEGRADED-MINORITY` operation. Keep the same test-incident `test_redirect_phone` guardrail on the gateway integration.

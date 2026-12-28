# Kind Kubernetes Chaos Suite (`deploy/chaos/kind`)

End-to-end chaos verification of the HA Raft deployment on a local 4-node
`kind` cluster (1 control-plane + 3 workers). All tokens, hosts and phone
numbers are generic placeholders.

## Files

- `kind-cluster.yaml` — kind cluster topology (1 control-plane + 3 workers) so
  hard `podAntiAffinity` across `kubernetes.io/hostname` spreads `triage-0`,
  `triage-1` and `triage-2` over three distinct nodes.
- `mock-sink-manifest.yaml` — lightweight `python:3.12-alpine` in-cluster sink
  implementing `POST /v1/apns/send`, `POST /sms` (generic HTTP SMS) and
  `POST /v1/heartbeat`, plus `GET /stats` for delivery-count assertions.
- `run_kind_chaos.sh` — executable end-to-end chaos driver.

## Prerequisites

- `kind`, `kubectl`, `helm`, `docker`, `python3` on `PATH`
- Docker daemon able to build `deploy/Dockerfile.api`

## Run

```sh
./deploy/chaos/kind/run_kind_chaos.sh
```

Environment overrides:

| Variable | Default | Purpose |
| --- | --- | --- |
| `KIND_CLUSTER_NAME` | `triage-raft-chaos` | kind cluster name |
| `KEEP_CLUSTER` | `0` | set to `1` to keep the cluster after a run |
| `REPLACE_EXISTING_CLUSTER` | `0` | set to `1` to delete and recreate an existing kind cluster with the same name |
| `KUBE_NAMESPACE` | `default` | namespace for the release |
| `TRIAGE_IMAGE_REPO` | `triage-server` | local image repository |
| `TRIAGE_IMAGE_TAG` | `chaos` | local image tag |

The script only deletes the kind cluster it created itself, and only on exit when
`KEEP_CLUSTER!=1`. If a kind cluster named `${KIND_CLUSTER_NAME}` already exists
and `REPLACE_EXISTING_CLUSTER!=1`, the script exits with an error without
deleting the pre-existing cluster.

## What it verifies

1. Creates the 4-node kind cluster, builds `triage-server:chaos` from
   `deploy/Dockerfile.api` and loads it into kind.
2. Deploys the mock sink and creates `triage-cluster-secret` with
   `TRIAGE_CLUSTER_AUTH_TOKEN`, `TRIAGE_API_TOKENS` and `TRIAGE_WEBHOOK_TOKEN`.
3. Installs `deploy/chart/triage` with `cluster.enabled=true`,
   `cluster.replicas=3`, `cluster.podAntiAffinity=hard`,
   `cluster.existingAuthSecret=triage-cluster-secret` and short Raft timers,
   pointing APNs/SMS/Watchdog URLs at the in-cluster mock sink.
4. Asserts:
   - StatefulSet rolls out 3/3 Ready on 3 distinct Kubernetes nodes.
   - PodDisruptionBudget `triage` has `minAvailable: 2`.
   - Headless Service DNS resolves from inside a pod.
   - Exactly one Raft leader is elected across `triage-0/1/2`.
   - A write sent to a follower (`POST /api/contacts`) is forwarded and
     replicated to all three pods.
5. **Pod kill chaos:** force-deletes the leader pod, verifies the remaining two
   pods elect a new leader, the StatefulSet recreates the pod with its PVC
   bound/reattached, and state stays consistent on all three pods.
6. **Quorum loss (`DEGRADED-MINORITY`) chaos:** before scaling down, seeds a
   complete emergency fixture (contact `k8s-emerg-contact`, iOS device
   `k8s-emerg-dev`, push template `k8s-emerg-tpl`, escalation path
   `k8s-emerg-path`, and catch-all routing rule `k8s-emerg-rule`) and waits
   until the contact and rule are replicated to all three pods. It then scales
   the StatefulSet to 1 (peers env still lists 3), waits for
   `degraded_minority` / `quorum_lost`, verifies `triage_raft_quorum_lost`
   metric is `1`, verifies configuration writes are rejected with `503`,
   verifies a critical non-test Alertmanager webhook returns `202` and is
   dispatched to the in-cluster mock sink, then scales back to 3 and verifies
   normal-mode recovery, leader election and replicated writes.

## Real-binary Go chaos suite

For process-level chaos outside Kubernetes (SIGKILL/SIGSTOP, userspace Raft
RPC fault injection, snapshot compaction), see
[`tests/chaos-raft/README.md`](../../../tests/chaos-raft/README.md).

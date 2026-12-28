# Real-Binary Raft Chaos Suite (`tests/chaos-raft`)

A zero-external-dependency Go test module that runs **three real `triage-server`
OS processes** on loopback ports, each with its own SQLite WAL database, and
injects network faults in userspace while asserting Raft safety, liveness and
fencing behavior.

## How it works

- **`proxy.go`** — Three loopback HTTP listeners sit in front of the real
  `triage-server` Raft ports. Every node's `TRIAGE_CLUSTER_PEERS` points at
  these proxy URLs, so all `/internal/raft/vote`, `/internal/raft/append`,
  `/internal/raft/snapshot` and `/internal/raft/forward` traffic crosses the
  proxy. The proxy reads `X-Triage-Node-Id` to know which directed link
  (`from -> to`) is in use and supports `PartitionIsolate`, `PartitionAll`,
  `BlockLink`, `SetDelay`, `SetDropRate` and `HealAll`.
- **`mock_sink.go`** — Local HTTP sink for the APNs relay (`POST
  /v1/apns/send`), generic HTTP SMS gateway (`POST /sms`) and Watchdog
  heartbeats (`POST /v1/heartbeat`). It records payloads, `X-Triage-Fence` and
  `Idempotency-Key` headers, and can optionally reject stale fences with `409`.
- **`cluster_harness.go`** — Starts/stops the three real binaries, supports
  `SIGKILL` (`KillNode`), `SIGSTOP`/`SIGCONT` (`StopNode`/`ContinueNode`), DB
  wiping, leader/quorum waits, status parsing (tolerant of enum casing and
  nested payloads), transport-level forwarding and seeding of contacts,
  devices, templates, a 2-step escalation path and a catch-all routing rule.

## Running

Set `TRIAGE_SERVER_BIN` to a built `triage-server` binary, or have the `blood`
compiler on `PATH` (the suite builds `triage.server.main` automatically into a
temp directory):

```sh
export TRIAGE_SERVER_BIN=/path/to/triage-server
cd tests/chaos-raft
go test -v ./...
```

If neither `TRIAGE_SERVER_BIN` nor `blood` is available, the tests skip cleanly
with a clear message. Compile-check without running the binaries:

```sh
go vet ./...
go test -c -o /tmp/chaos-raft.test ./...
```

`TRIAGE_SERVER_BIN` may point to any locally built binary; all test tokens,
hosts and phone numbers are generic placeholders.

## Scenarios

1. `TestChaos_LeaderElectionReplicationAndForwarding` — single leader election,
   transparent follower write forwarding, replication to all three nodes and
   Prometheus Raft gauges on `/metrics`.
2. `TestChaos_LeaderSIGKILLDuringActiveEscalation` — kills the leader between
   escalation step 0 (iOS push) and step 1 (Hardware SMS); a new leader
   completes the escalation and the restarted node catches up.
3. `TestChaos_ZombieLeaderSIGSTOPAndAckFencing` — freezes the leader with
   `SIGSTOP`, elects a new leader at a higher term, acknowledges the incident,
   resumes the old leader and verifies it steps down without any stale
   post-ACK notification while all nodes converge to `acked`.
4. `TestChaos_DegradedMinorityCriticalAlertAndRecovery` — isolates all three
   nodes, waits for `degraded_minority`/`quorum_lost`, verifies configuration
   writes return `503` (CP), verifies a critical non-test alert returns `202`
   and is dispatched (fail-operational AP), then heals and verifies recovery.
5. `TestChaos_SnapshotCompactionAndFollowerCatchUp` — kills a follower, writes
   more entries than `TRIAGE_CLUSTER_SNAPSHOT_THRESHOLD`, wipes the follower's
   DB, restarts it and verifies catch-up via snapshot installation with full
   data consistency.

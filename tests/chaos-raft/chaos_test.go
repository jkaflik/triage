package chaosraft

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestMain(m *testing.M) {
	code := m.Run()
	if serverBuildDir != "" {
		_ = os.RemoveAll(serverBuildDir)
	}
	os.Exit(code)
}

// waitFor polls fn until it returns true or the timeout expires.
func waitFor(t *testing.T, timeout time.Duration, desc string, fn func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		if fn() {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out after %s waiting for %s", timeout, desc)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// contactIDs returns the set of contact IDs visible on nodeID.
func (h *ClusterHarness) contactIDs(nodeID int) (map[string]bool, error) {
	resp, err := h.APICall(nodeID, http.MethodGet, "/api/contacts", nil, "")
	if err != nil {
		return nil, err
	}
	if resp.Status != http.StatusOK {
		return nil, fmt.Errorf("GET /api/contacts on node %d returned HTTP %d: %s", nodeID, resp.Status, strings.TrimSpace(string(resp.Body)))
	}
	var items []map[string]any
	if err := json.Unmarshal(resp.Body, &items); err != nil {
		var wrap map[string]any
		if err2 := json.Unmarshal(resp.Body, &wrap); err2 != nil {
			return nil, fmt.Errorf("decode contacts: %w (body=%s)", err, string(resp.Body))
		}
		if rawItems, ok := wrap["items"].([]any); ok {
			for _, raw := range rawItems {
				if m, ok := raw.(map[string]any); ok {
					items = append(items, m)
				}
			}
		}
	}
	out := make(map[string]bool, len(items))
	for _, item := range items {
		if id, ok := item["id"].(string); ok {
			out[id] = true
		}
	}
	return out, nil
}

func (h *ClusterHarness) incidentStatus(nodeID int, incidentID string) (string, error) {
	resp, err := h.APICall(nodeID, http.MethodGet, "/api/incidents/"+url.PathEscape(incidentID), nil, "")
	if err != nil {
		return "", err
	}
	if resp.Status != http.StatusOK {
		return "", fmt.Errorf("GET /api/incidents/%s on node %d returned HTTP %d: %s", incidentID, nodeID, resp.Status, strings.TrimSpace(string(resp.Body)))
	}
	m := resp.JSON()
	target := m
	if nested, ok := m["incident"].(map[string]any); ok {
		target = nested
	}
	raw := strings.ToLower(strings.TrimSpace(mapString(target, "status", "Status")))
	return raw, nil
}

func metricValue(metrics, name string) (float64, bool) {
	for _, line := range strings.Split(metrics, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 2 || fields[0] != name {
			continue
		}
		v, err := strconv.ParseFloat(fields[1], 64)
		if err == nil {
			return v, true
		}
	}
	return 0, false
}

func pickFollower(t *testing.T, h *ClusterHarness, leader int) int {
	t.Helper()
	for _, id := range []int{1, 2, 3} {
		if id == leader {
			continue
		}
		if st, err := h.Status(id); err == nil && st.Role != "leader" {
			return id
		}
	}
	t.Fatalf("could not find a follower among nodes (leader=%d)", leader)
	return 0
}

func incidentIDForAlert(records []APNsRecord, alertName string) (string, bool) {
	for _, r := range records {
		if strings.Contains(r.Title, alertName) || strings.Contains(r.Body, alertName) {
			return r.IncidentID, true
		}
	}
	for _, r := range records {
		if r.IncidentID != "" {
			return r.IncidentID, true
		}
	}
	return "", false
}

// TestChaos_LeaderElectionReplicationAndForwarding starts 3 real binaries,
// waits for a single leader, forwards a write through a follower, and verifies
// replication to every node plus Prometheus Raft metrics.
func TestChaos_LeaderElectionReplicationAndForwarding(t *testing.T) {
	h := NewClusterHarness(t, ClusterOptions{})

	leader, err := h.WaitForLeader(15 * time.Second)
	if err != nil {
		t.Fatalf("wait for leader: %v", err)
	}
	if _, err := h.WaitForQuorumConvergence(15 * time.Second); err != nil {
		t.Fatalf("wait for quorum convergence: %v", err)
	}
	follower := pickFollower(t, h, leader)
	t.Logf("initial leader node=%d, forwarding via follower node=%d", leader, follower)

	contactID := "fwd-contact"
	resp, err := h.APICall(follower, http.MethodPost, "/api/contacts", map[string]any{
		"id":           contactID,
		"name":         "Forwarded Contact",
		"role":         "responder",
		"phone":        "+15550100",
		"push_enabled": true,
		"sms_enabled":  true,
		"is_external":  false,
	}, "chaos-fwd-create-1")
	if err != nil {
		t.Fatalf("POST /api/contacts to follower %d: %v", follower, err)
	}
	if resp.Status != http.StatusOK && resp.Status != http.StatusCreated {
		t.Fatalf("follower forwarding failed: HTTP %d body=%s", resp.Status, strings.TrimSpace(string(resp.Body)))
	}

	for id := 1; id <= 3; id++ {
		nodeID := id
		waitFor(t, 10*time.Second, fmt.Sprintf("contact %s replicated to node %d", contactID, nodeID), func() bool {
			ids, err := h.contactIDs(nodeID)
			return err == nil && ids[contactID]
		})
	}

	requiredMetrics := []string{
		"triage_raft_role",
		"triage_raft_term",
		"triage_raft_commit_index",
		"triage_raft_applied_index",
		"triage_raft_quorum_lost",
	}
	for id := 1; id <= 3; id++ {
		metrics, err := h.Metrics(id)
		if err != nil {
			t.Fatalf("fetch /metrics from node %d: %v", id, err)
		}
		for _, name := range requiredMetrics {
			if !strings.Contains(metrics, name) {
				t.Errorf("node %d /metrics missing metric %q", id, name)
			}
		}
	}
	leaderMetrics, err := h.Metrics(leader)
	if err != nil {
		t.Fatalf("fetch leader /metrics: %v", err)
	}
	if role, ok := metricValue(leaderMetrics, "triage_raft_role"); !ok || role != 3 {
		t.Errorf("leader triage_raft_role = %v (present=%v), want 3", role, ok)
	}
	if term, ok := metricValue(leaderMetrics, "triage_raft_term"); !ok || term < 1 {
		t.Errorf("leader triage_raft_term = %v (present=%v), want >= 1", term, ok)
	}
}

// TestChaos_LeaderSIGKILLDuringActiveEscalation kills the leader with SIGKILL
// between escalation step 0 and step 1 and verifies the surviving majority
// elects a new leader that completes the pending escalation.
func TestChaos_LeaderSIGKILLDuringActiveEscalation(t *testing.T) {
	h := NewClusterHarness(t, ClusterOptions{})

	leader, err := h.WaitForLeader(15 * time.Second)
	if err != nil {
		t.Fatalf("wait for leader: %v", err)
	}
	if _, err := h.WaitForQuorumConvergence(15 * time.Second); err != nil {
		t.Fatalf("wait for quorum convergence: %v", err)
	}
	seed, err := h.SeedRoutingAndEscalation(leader)
	if err != nil {
		t.Fatalf("seed routing and escalation: %v", err)
	}

	alertName := "ChaosLeaderKill"
	resp, err := h.SendAlertmanagerWebhook(leader, alertName, "critical", "firing")
	if err != nil {
		t.Fatalf("send alertmanager webhook: %v", err)
	}
	if resp.Status != http.StatusAccepted {
		t.Fatalf("alertmanager webhook returned HTTP %d: %s", resp.Status, strings.TrimSpace(string(resp.Body)))
	}

	if !h.Sink.WaitForAPNs(8*time.Second, func(recs []APNsRecord) bool {
		_, ok := incidentIDForAlert(recs, alertName)
		return ok
	}) {
		t.Fatalf("step 0 ios_push was not dispatched before leader kill; records=%d", len(h.Sink.APNsRecords()))
	}
	incidentID, _ := incidentIDForAlert(h.Sink.APNsRecords(), alertName)
	t.Logf("step 0 APNs dispatched for incident %s; killing leader node=%d with SIGKILL", incidentID, leader)

	if err := h.KillNode(leader); err != nil {
		t.Fatalf("kill leader %d: %v", leader, err)
	}

	newLeader, err := h.WaitForLeader(15 * time.Second)
	if err != nil {
		t.Fatalf("wait for new leader after killing node %d: %v", leader, err)
	}
	if newLeader == leader {
		t.Fatalf("killed node %d was still reported as leader", leader)
	}
	t.Logf("new leader elected: node=%d", newLeader)
	if _, err := h.WaitForQuorumConvergence(15 * time.Second); err != nil {
		t.Fatalf("new leader %d did not converge after kill: %v", newLeader, err)
	}

	smsReceived := h.Sink.WaitForSMS(12*time.Second, func(recs []SMSRecord) bool {
		for _, r := range recs {
			if strings.Contains(r.Body, incidentID) || strings.Contains(r.Message, incidentID) || strings.Contains(r.Body, alertName) || strings.Contains(r.Message, alertName) {
				return true
			}
		}
		return false
	})
	if !smsReceived {
		t.Fatalf("step 1 hardware_sms was not dispatched by new leader %d after leader kill; sms records=%+v", newLeader, h.Sink.SMSRecords())
	}

	if err := h.StartNode(leader); err != nil {
		t.Fatalf("restart killed node %d: %v", leader, err)
	}
	if err := h.waitHealthy(leader, 15*time.Second); err != nil {
		t.Fatalf("restarted node %d not healthy: %v\nlogs:\n%s", leader, err, h.Logs(leader))
	}
	if _, err := h.WaitForQuorumConvergence(15 * time.Second); err != nil {
		t.Fatalf("cluster did not converge after restarting node %d: %v", leader, err)
	}
	waitFor(t, 10*time.Second, fmt.Sprintf("restarted node %d to catch up seeded contact", leader), func() bool {
		visible, err := h.contactIDs(leader)
		return err == nil && visible[seed.ContactID]
	})
	waitFor(t, 10*time.Second, fmt.Sprintf("restarted node %d to report follower role", leader), func() bool {
		st, err := h.Status(leader)
		return err == nil && st.Role == "follower"
	})
}

// TestChaos_ZombieLeaderSIGSTOPAndAckFencing freezes the leader with SIGSTOP,
// elects a new leader at a higher term, acknowledges the incident, resumes the
// old leader with SIGCONT and verifies fencing prevents any stale notification
// after the ACK while all nodes converge on the acknowledged state.
func TestChaos_ZombieLeaderSIGSTOPAndAckFencing(t *testing.T) {
	h := NewClusterHarness(t, ClusterOptions{})

	leader, err := h.WaitForLeader(15 * time.Second)
	if err != nil {
		t.Fatalf("wait for leader: %v", err)
	}
	if _, err := h.WaitForQuorumConvergence(15 * time.Second); err != nil {
		t.Fatalf("wait for quorum convergence: %v", err)
	}
	if _, err := h.SeedRoutingAndEscalation(leader); err != nil {
		t.Fatalf("seed routing and escalation: %v", err)
	}

	alertName := "ChaosZombieLeader"
	resp, err := h.SendAlertmanagerWebhook(leader, alertName, "critical", "firing")
	if err != nil {
		t.Fatalf("send alertmanager webhook: %v", err)
	}
	if resp.Status != http.StatusAccepted {
		t.Fatalf("alertmanager webhook returned HTTP %d: %s", resp.Status, strings.TrimSpace(string(resp.Body)))
	}
	if !h.Sink.WaitForAPNs(8*time.Second, func(recs []APNsRecord) bool {
		_, ok := incidentIDForAlert(recs, alertName)
		return ok
	}) {
		t.Fatalf("step 0 ios_push was not dispatched; records=%d", len(h.Sink.APNsRecords()))
	}
	incidentID, _ := incidentIDForAlert(h.Sink.APNsRecords(), alertName)

	oldStatus, err := h.Status(leader)
	if err != nil {
		t.Fatalf("status of old leader: %v", err)
	}
	oldTerm := oldStatus.CurrentTerm

	if err := h.StopNode(leader); err != nil {
		t.Fatalf("SIGSTOP leader %d: %v", leader, err)
	}
	t.Logf("froze leader node=%d at term=%d with SIGSTOP", leader, oldTerm)

	newLeader, err := h.WaitForLeader(15 * time.Second)
	if err != nil {
		t.Fatalf("wait for new leader after SIGSTOP: %v", err)
	}
	if newLeader == leader {
		t.Fatalf("frozen node %d still reported as leader", leader)
	}
	newStatus, err := h.Status(newLeader)
	if err != nil {
		t.Fatalf("status of new leader: %v", err)
	}
	if newStatus.CurrentTerm <= oldTerm {
		t.Fatalf("new leader term %d did not advance past old term %d", newStatus.CurrentTerm, oldTerm)
	}
	t.Logf("new leader node=%d elected at term=%d (old term=%d)", newLeader, newStatus.CurrentTerm, oldTerm)
	if _, err := h.WaitForQuorumConvergence(15 * time.Second); err != nil {
		t.Fatalf("new leader %d did not converge after SIGSTOP: %v", newLeader, err)
	}

	ackResp, err := h.APICall(newLeader, http.MethodPost, "/api/incidents/"+url.PathEscape(incidentID)+"/ack", map[string]any{
		"note": "chaos ack from new leader",
	}, "chaos-ack-"+incidentID)
	if err != nil {
		t.Fatalf("ack incident on new leader: %v", err)
	}
	if ackResp.Status != http.StatusOK {
		t.Fatalf("ack incident returned HTTP %d: %s", ackResp.Status, strings.TrimSpace(string(ackResp.Body)))
	}
	ackTime := time.Now()

	if err := h.ContinueNode(leader); err != nil {
		t.Fatalf("SIGCONT old leader %d: %v", leader, err)
	}

	waitFor(t, 15*time.Second, fmt.Sprintf("resumed old leader %d to step down to follower at term >= %d", leader, newStatus.CurrentTerm), func() bool {
		st, err := h.Status(leader)
		return err == nil && st.Role == "follower" && st.CurrentTerm >= newStatus.CurrentTerm
	})

	// Wait past the step-1 delay window so any stale escalation attempt would fire.
	time.Sleep(3500 * time.Millisecond)

	grace := ackTime.Add(150 * time.Millisecond)
	for _, r := range h.Sink.APNsForIncident(incidentID) {
		if r.Time.After(grace) {
			t.Errorf("stale APNs dispatch after ACK: step=%d title=%q at=%s (ack at %s)", r.EscalationStep, r.Title, r.Time, ackTime)
		}
	}
	for _, r := range h.Sink.SMSForIncident(incidentID) {
		if r.Time.After(grace) {
			t.Errorf("stale SMS dispatch after ACK: body=%q at=%s (ack at %s)", r.Body, r.Time, ackTime)
		}
	}
	if stale := h.Sink.StaleFenceDetected(); stale > 0 {
		t.Errorf("sink observed %d stale-fenced dispatch requests after ACK", stale)
	}

	for id := 1; id <= 3; id++ {
		nodeID := id
		waitFor(t, 15*time.Second, fmt.Sprintf("node %d to converge incident %s to acked", nodeID, incidentID), func() bool {
			status, err := h.incidentStatus(nodeID, incidentID)
			return err == nil && status == "acked"
		})
	}
}

// TestChaos_DegradedMinorityCriticalAlertAndRecovery partitions all nodes,
// verifies DEGRADED-MINORITY mode rejects config writes with 503 while still
// accepting (202) and dispatching a critical non-test alert, then heals the
// partition and verifies recovery to normal mode with a leader.
func TestChaos_DegradedMinorityCriticalAlertAndRecovery(t *testing.T) {
	h := NewClusterHarness(t, ClusterOptions{QuorumTimeoutMs: 2000})

	leader, err := h.WaitForLeader(15 * time.Second)
	if err != nil {
		t.Fatalf("wait for leader: %v", err)
	}
	if _, err := h.WaitForQuorumConvergence(15 * time.Second); err != nil {
		t.Fatalf("wait for quorum convergence: %v", err)
	}
	if _, err := h.SeedRoutingAndEscalation(leader); err != nil {
		t.Fatalf("seed routing and escalation: %v", err)
	}

	target := 1
	h.Proxy.PartitionAll()
	t.Logf("partitioned all nodes (1+1+1); observing degraded-minority on node %d", target)

	waitFor(t, 10*time.Second, fmt.Sprintf("node %d to enter degraded-minority mode", target), func() bool {
		st, err := h.Status(target)
		return err == nil && st.IsDegraded() && st.ClusterMode == "degraded_minority"
	})

	metrics, err := h.Metrics(target)
	if err != nil {
		t.Fatalf("fetch /metrics from degraded node %d: %v", target, err)
	}
	if v, ok := metricValue(metrics, "triage_raft_quorum_lost"); !ok || v != 1 {
		t.Errorf("degraded node triage_raft_quorum_lost = %v (present=%v), want 1", v, ok)
	}

	// CP protection: config writes must be rejected while minority.
	writeResp, err := h.APICall(target, http.MethodPost, "/api/contacts", map[string]any{
		"id":           "degraded-write-should-fail",
		"name":         "Degraded Write",
		"role":         "responder",
		"phone":        "+15550100",
		"push_enabled": true,
		"sms_enabled":  true,
		"is_external":  false,
	}, "chaos-degraded-write-1")
	if err != nil {
		t.Fatalf("POST /api/contacts during degraded minority: %v", err)
	}
	if writeResp.Status != http.StatusServiceUnavailable {
		t.Fatalf("config write during degraded minority returned HTTP %d, want 503: %s", writeResp.Status, strings.TrimSpace(string(writeResp.Body)))
	}

	// AP emergency dispatch: critical non-test alert must be accepted & delivered.
	emergencyName := "ChaosEmergencyCritical"
	webhookStart := time.Now()
	whResp, err := h.SendAlertmanagerWebhook(target, emergencyName, "critical", "firing")
	if err != nil {
		t.Fatalf("send critical alertmanager webhook to degraded node: %v", err)
	}
	if whResp.Status != http.StatusAccepted {
		t.Fatalf("degraded critical webhook returned HTTP %d, want 202: %s", whResp.Status, strings.TrimSpace(string(whResp.Body)))
	}

	delivered := h.Sink.WaitForAPNs(5*time.Second, func(recs []APNsRecord) bool {
		for _, r := range recs {
			if r.Time.Before(webhookStart) {
				continue
			}
			if !r.IsTest && (strings.Contains(r.Title, emergencyName) || strings.Contains(r.Body, emergencyName)) {
				return true
			}
		}
		return false
	})
	if !delivered {
		t.Fatalf("degraded minority did not dispatch emergency APNs for %q; records=%+v", emergencyName, h.Sink.APNsRecords())
	}
	waitFor(t, 5*time.Second, "minority emergency dispatch metric to increment", func() bool {
		m, err := h.Metrics(target)
		if err != nil {
			return false
		}
		v, ok := metricValue(m, "triage_minority_emergency_dispatches_total")
		return ok && v >= 1
	})

	h.Proxy.HealAll()
	t.Log("healed all partitions; waiting for recovery to normal mode")

	if _, err := h.WaitForQuorumConvergence(20 * time.Second); err != nil {
		t.Fatalf("cluster did not recover to converged normal mode after heal: %v", err)
	}
	for id := 1; id <= 3; id++ {
		nodeID := id
		waitFor(t, 15*time.Second, fmt.Sprintf("node %d to return to normal mode with no quorum loss", nodeID), func() bool {
			st, err := h.Status(nodeID)
			return err == nil && st.ClusterMode == "normal" && !st.QuorumLost && !st.IsDegraded()
		})
	}
	newLeader, err := h.WaitForLeader(10 * time.Second)
	if err != nil {
		t.Fatalf("no leader after heal: %v", err)
	}
	// H8: Verify the partitioned node's minority emergency record is durably
	// reconciled across the cluster (unreconciled_minority == 0 everywhere + audit).
	for id := 1; id <= 3; id++ {
		nodeID := id
		waitFor(t, 12*time.Second, fmt.Sprintf("node %d unreconciled_minority == 0", nodeID), func() bool {
			st, err := h.Status(nodeID)
			if err != nil {
				return false
			}
			v, _ := st.Raw["unreconciled_minority"].(float64)
			return v == 0
		})
	}
	auditResp, err := h.APICall(newLeader, http.MethodGet, "/api/audit", nil, "")
	if err != nil {
		t.Fatalf("GET /api/audit after heal: %v", err)
	}
	if auditResp.Status != http.StatusOK || !strings.Contains(string(auditResp.Body), "minority_emergency_reconciled") {
		t.Fatalf("expected minority_emergency_reconciled in /api/audit after heal, got HTTP %d: %s", auditResp.Status, string(auditResp.Body))
	}
}

// TestChaos_SnapshotCompactionAndFollowerCatchUp kills a follower, writes more
// than the snapshot threshold on the leader, wipes the follower's DB, restarts
// it and verifies it catches up through snapshot installation with all data.
func TestChaos_SnapshotCompactionAndFollowerCatchUp(t *testing.T) {
	h := NewClusterHarness(t, ClusterOptions{SnapshotThreshold: 10})

	leader, err := h.WaitForLeader(15 * time.Second)
	if err != nil {
		t.Fatalf("wait for leader: %v", err)
	}
	if _, err := h.WaitForQuorumConvergence(15 * time.Second); err != nil {
		t.Fatalf("wait for quorum convergence: %v", err)
	}
	follower := pickFollower(t, h, leader)
	t.Logf("leader=%d, killing follower=%d before snapshot compaction", leader, follower)

	if err := h.KillNode(follower); err != nil {
		t.Fatalf("kill follower %d: %v", follower, err)
	}
	if _, err := h.WaitForLeader(10 * time.Second); err != nil {
		t.Fatalf("leader not stable after killing follower: %v", err)
	}

	const contactCount = 18
	for i := 0; i < contactCount; i++ {
		contactID := fmt.Sprintf("snap-contact-%02d", i)
		resp, err := h.APICall(leader, http.MethodPost, "/api/contacts", map[string]any{
			"id":           contactID,
			"name":         fmt.Sprintf("Snapshot Contact %02d", i),
			"role":         "responder",
			"phone":        "+15550100",
			"push_enabled": true,
			"sms_enabled":  true,
			"is_external":  false,
		}, fmt.Sprintf("chaos-snap-contact-%d", i))
		if err != nil {
			t.Fatalf("create contact %s on leader: %v", contactID, err)
		}
		if resp.Status != http.StatusOK && resp.Status != http.StatusCreated {
			t.Fatalf("create contact %s returned HTTP %d: %s", contactID, resp.Status, strings.TrimSpace(string(resp.Body)))
		}
	}

	var snapshotIndex uint64
	waitFor(t, 12*time.Second, "leader to compact a snapshot", func() bool {
		st, err := h.Status(leader)
		if err != nil {
			return false
		}
		if st.SnapshotIndex > 0 {
			snapshotIndex = st.SnapshotIndex
			return true
		}
		return false
	})
	t.Logf("leader compacted snapshot at index %d", snapshotIndex)

	if err := h.WipeNodeDB(follower); err != nil {
		t.Fatalf("wipe DB of killed follower %d: %v", follower, err)
	}
	if err := h.StartNode(follower); err != nil {
		t.Fatalf("restart follower %d with wiped DB: %v", follower, err)
	}
	if err := h.waitHealthy(follower, 15*time.Second); err != nil {
		t.Fatalf("restarted follower %d not healthy: %v\nlogs:\n%s", follower, err, h.Logs(follower))
	}

	waitFor(t, 20*time.Second, fmt.Sprintf("follower %d to install snapshot and catch up", follower), func() bool {
		st, err := h.Status(follower)
		if err != nil {
			return false
		}
		if st.LastApplied < snapshotIndex {
			return false
		}
		if st.SnapshotIndex < snapshotIndex {
			return false
		}
		// Verify the snapshot data is readable through the API.
		ids, err := h.contactIDs(follower)
		if err != nil {
			return false
		}
		for i := 0; i < contactCount; i++ {
			if !ids[fmt.Sprintf("snap-contact-%02d", i)] {
				return false
			}
		}
		return true
	})

	finalStatus, err := h.Status(follower)
	if err != nil {
		t.Fatalf("status of recovered follower %d: %v", follower, err)
	}
	if finalStatus.LastApplied < snapshotIndex {
		t.Errorf("follower last_applied=%d < leader snapshot_index=%d", finalStatus.LastApplied, snapshotIndex)
	}
	if finalStatus.SnapshotIndex < snapshotIndex {
		t.Errorf("follower snapshot_index=%d < leader snapshot_index=%d", finalStatus.SnapshotIndex, snapshotIndex)
	}
}

// TestChaos_HardeningInvariants_PreQuorumReject_AuthAndForwarding validates
// real-binary enforcement of C1 (commit-before-visibility / isolated-leader 503),
// H5 (cluster member binding, RPC variant check, and anti-spoofing on forward),
// H9 (MCP write forwarding via follower), and L2 (X-Idempotency-Replayed header).
func TestChaos_HardeningInvariants_PreQuorumReject_AuthAndForwarding(t *testing.T) {
	h := NewClusterHarness(t, ClusterOptions{QuorumTimeoutMs: 4000})

	leader, err := h.WaitForLeader(15 * time.Second)
	if err != nil {
		t.Fatalf("wait for leader: %v", err)
	}
	if _, err := h.WaitForQuorumConvergence(15 * time.Second); err != nil {
		t.Fatalf("wait for quorum convergence: %v", err)
	}
	follower := pickFollower(t, h, leader)

	// 1. L2: Forwarded idempotent replay preserves X-Idempotency-Replayed: true.
	idemKey := "chaos-hardening-replay-1"
	payload := map[string]any{
		"id":           "replay-contact-1",
		"name":         "Replay Contact",
		"role":         "responder",
		"phone":        "+15550101",
		"push_enabled": true,
		"sms_enabled":  false,
		"is_external":  false,
	}
	r1, err := h.APICall(follower, http.MethodPost, "/api/contacts", payload, idemKey)
	if err != nil || (r1.Status != http.StatusOK && r1.Status != http.StatusCreated) {
		t.Fatalf("initial forwarded create failed: err=%v status=%d body=%s", err, r1.Status, string(r1.Body))
	}
	r2, err := h.APICall(follower, http.MethodPost, "/api/contacts", payload, idemKey)
	if err != nil || r2.Status != r1.Status {
		t.Fatalf("replayed forwarded create failed: err=%v status=%d body=%s", err, r2.Status, string(r2.Body))
	}
	if got := r2.Headers.Get("X-Idempotency-Replayed"); got != "true" {
		t.Errorf("forwarded replay X-Idempotency-Replayed = %q, want \"true\"", got)
	}

	// 2. H9: MCP tools/call forwarded through follower replicates to all 3 nodes.
	mcpBody := map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "tools/call",
		"params": map[string]any{
			"name": "contacts_create",
			"arguments": map[string]any{
				"id":           "mcp-fwd-contact",
				"name":         "MCP Forwarded Contact",
				"role":         "responder",
				"phone":        "+15550102",
				"push_enabled": true,
				"sms_enabled":  false,
				"is_external":  false,
			},
		},
	}
	mcpResp, err := h.APICall(follower, http.MethodPost, "/mcp", mcpBody, "chaos-mcp-fwd-1")
	if err != nil || mcpResp.Status != http.StatusOK {
		t.Fatalf("forwarded MCP tools/call failed: err=%v status=%d body=%s", err, mcpResp.Status, string(mcpResp.Body))
	}
	for id := 1; id <= 3; id++ {
		nodeID := id
		waitFor(t, 10*time.Second, fmt.Sprintf("mcp-fwd-contact visible on node %d", nodeID), func() bool {
			ids, err := h.contactIDs(nodeID)
			return err == nil && ids["mcp-fwd-contact"]
		})
	}

	// 3. H5: Cluster internal RPC hardening (member binding, variant check, anti-spoofing).
	leaderURL := fmt.Sprintf("http://127.0.0.1:%d", h.Nodes[leader].Port)
	doInternal := func(path string, nodeIDHeader string, body string) (int, string) {
		req, err := http.NewRequest(http.MethodPost, leaderURL+path, strings.NewReader(body))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Authorization", "Bearer "+DefaultClusterToken)
		req.Header.Set("Content-Type", "application/json")
		if nodeIDHeader != "" {
			req.Header.Set("X-Triage-Node-Id", nodeIDHeader)
		}
		resp, err := h.client.Do(req)
		if err != nil {
			t.Fatalf("internal request %s failed: %v", path, err)
		}
		defer resp.Body.Close()
		var buf strings.Builder
		_, _ = io.Copy(&buf, resp.Body)
		return resp.StatusCode, buf.String()
	}

	// Non-member X-Triage-Node-Id -> 403.
	voteFromUnknown := `{"RequestVote":{"0":{"term":1,"candidate_id":99,"last_log_index":0,"last_log_term":0,"pre_vote":true}}}`
	if st, body := doInternal("/internal/raft/vote", "99", voteFromUnknown); st != http.StatusForbidden {
		t.Errorf("vote from unknown member returned HTTP %d (body=%s), want 403", st, body)
	}
	// Mismatched RPC variant (AppendEntries posted to /internal/raft/vote) -> 400 invalid_rpc_variant.
	aeWrongRoute := fmt.Sprintf(`{"AppendEntries":{"0":{"term":1,"leader_id":%d,"prev_log_index":0,"prev_log_term":0,"entries":[],"leader_commit":0,"read_round":0}}}`, follower)
	if st, body := doInternal("/internal/raft/vote", strconv.Itoa(follower), aeWrongRoute); st != http.StatusBadRequest || !strings.Contains(body, "invalid_rpc_variant") {
		t.Errorf("mismatched RPC variant returned HTTP %d (body=%s), want 400 invalid_rpc_variant", st, body)
	}
	// #11: Reply variant (RequestVoteReply) posted to inbound request endpoint -> 400 invalid_rpc_variant.
	replyOnReqRoute := fmt.Sprintf(`{"RequestVoteReply":{"0":{"term":1,"voter_id":%d,"vote_granted":true,"pre_vote":false}}}`, follower)
	if st, body := doInternal("/internal/raft/vote", strconv.Itoa(follower), replyOnReqRoute); st != http.StatusBadRequest || !strings.Contains(body, "invalid_rpc_variant") {
		t.Errorf("reply variant on request endpoint returned HTTP %d (body=%s), want 400 invalid_rpc_variant", st, body)
	}
	// Forged /internal/raft/forward with valid cluster token but invalid client bearer -> 401.
	forgedForward := `{"kind":"operation","op_id":"contacts_create","payload_json":"{\"id\":\"forged\",\"name\":\"Forged\",\"role\":\"owner\",\"phone\":\"+15550199\"}","client_bearer":"bad-client-token","idempotency_key":"forged-1"}`
	if st, body := doInternal("/internal/raft/forward", strconv.Itoa(follower), forgedForward); st != http.StatusUnauthorized {
		t.Errorf("forged /internal/raft/forward returned HTTP %d (body=%s), want 401", st, body)
	}

	// #1: Concurrent identical Idempotency-Key writes to the leader are serialized by ProposalGate:
	// one commits and the second deterministically replays (X-Idempotency-Replayed: true).
	concurrentKey := "chaos-concurrent-idem-1"
	concurrentPayload := map[string]any{
		"id":           "concurrent-contact-1",
		"name":         "Concurrent Contact",
		"role":         "responder",
		"phone":        "+15550109",
		"push_enabled": true,
		"sms_enabled":  false,
		"is_external":  false,
	}
	type callRes struct {
		resp *APIResponse
		err  error
	}
	ch := make(chan callRes, 2)
	for i := 0; i < 2; i++ {
		go func() {
			r, e := h.APICall(leader, http.MethodPost, "/api/contacts", concurrentPayload, concurrentKey)
			ch <- callRes{resp: r, err: e}
		}()
	}
	resA := <-ch
	resB := <-ch
	if resA.err != nil || resB.err != nil {
		t.Fatalf("concurrent idempotent writes failed: errA=%v errB=%v", resA.err, resB.err)
	}
	if (resA.resp.Status != http.StatusOK && resA.resp.Status != http.StatusCreated) || (resB.resp.Status != http.StatusOK && resB.resp.Status != http.StatusCreated) {
		t.Fatalf("concurrent idempotent writes bad status: A=%d B=%d", resA.resp.Status, resB.resp.Status)
	}
	replayedCount := 0
	if resA.resp.Headers.Get("X-Idempotency-Replayed") == "true" {
		replayedCount++
	}
	if resB.resp.Headers.Get("X-Idempotency-Replayed") == "true" {
		replayedCount++
	}
	if replayedCount != 1 {
		t.Errorf("expected exactly 1 replayed response among 2 concurrent identical writes, got %d", replayedCount)
	}

	// #1 (Critical): Follower-forwarded 2-signal Alertmanager batch (firing + resolved
	// with the same alertname/fingerprint) MUST execute sequentially on the leader so
	// the resolved signal observes the committed incident and auto-resolves it (NOT left active!).
	seedIDs, err := h.SeedRoutingAndEscalation(leader)
	if err != nil {
		t.Fatalf("seed routing for forwarded batch test: %v", err)
	}
	autoResolveRuleResp, err := h.APICall(leader, http.MethodPost, "/api/routing-rules", map[string]any{
		"id":                    "rule-chaos-autoresolve-batch",
		"name":                  "Chaos Auto-Resolve Batch Rule",
		"priority":              0,
		"enabled":               true,
		"source_type":           "alertmanager",
		"conditions":            []any{},
		"escalation_path_id":    seedIDs.EscalationPathID,
		"grace_window_sec":      0,
		"requires_ack":          false,
		"auto_resolve_on_clear": true,
	}, "chaos-seed-autoresolve-rule")
	if err != nil || (autoResolveRuleResp.Status != http.StatusOK && autoResolveRuleResp.Status != http.StatusCreated) {
		t.Fatalf("create auto_resolve_on_clear rule failed: err=%v status=%d body=%s", err, autoResolveRuleResp.Status, string(autoResolveRuleResp.Body))
	}
	batchAlertName := "ChaosForwardedFiringThenResolved"
	batchPayload := map[string]any{
		"version": "4",
		"status":  "firing",
		"alerts": []map[string]any{
			{
				"status": "firing",
				"labels": map[string]string{
					"alertname": batchAlertName,
					"severity":  "warning",
					"instance":  "node-batch-1",
				},
				"annotations": map[string]string{
					"summary": "Firing alert in 2-signal follower batch",
				},
				"fingerprint": "fp-fwd-batch-001",
			},
			{
				"status": "resolved",
				"labels": map[string]string{
					"alertname": batchAlertName,
					"severity":  "warning",
					"instance":  "node-batch-1",
				},
				"annotations": map[string]string{
					"summary": "Resolved alert in 2-signal follower batch",
				},
				"fingerprint": "fp-fwd-batch-001",
			},
		},
	}
	fwdBatchResp, err := h.WebhookCall(follower, "/webhooks/alertmanager", batchPayload)
	if err != nil || fwdBatchResp.Status != http.StatusAccepted {
		t.Fatalf("forwarded 2-signal Alertmanager batch failed: err=%v status=%d body=%s", err, fwdBatchResp.Status, string(fwdBatchResp.Body))
	}
	for id := 1; id <= 3; id++ {
		nodeID := id
		waitFor(t, 10*time.Second, fmt.Sprintf("forwarded firing+resolved batch incident resolved on node %d", nodeID), func() bool {
			incResp, err := h.APICall(nodeID, http.MethodGet, "/api/incidents?include_test=true", nil, "")
			if err != nil || incResp.Status != http.StatusOK {
				return false
			}
			var incs []map[string]any
			if err := json.Unmarshal(incResp.Body, &incs); err != nil {
				return false
			}
			matched := 0
			resolved := 0
			for _, inc := range incs {
				title, _ := inc["title"].(string)
				status, _ := inc["status"].(string)
				if strings.Contains(title, batchAlertName) {
					matched++
					if strings.EqualFold(status, "resolved") {
						resolved++
					}
				}
			}
			return matched == 1 && resolved == 1
		})
	}

	// 4. C1: Isolated leader BEFORE quorum timeout cannot commit writes and MUST
	// return 503 with ZERO uncommitted leakage in SQLite (before OR after healing).
	h.Proxy.PartitionIsolate(leader)
	t.Logf("isolated leader node=%d; sending write before quorum timeout to verify C1", leader)
	isoResp, err := h.APICall(leader, http.MethodPost, "/api/contacts", map[string]any{
		"id":           "uncommitted-isolated-contact",
		"name":         "Must Not Leak",
		"role":         "responder",
		"phone":        "+15550198",
		"push_enabled": true,
		"sms_enabled":  false,
		"is_external":  false,
	}, "chaos-c1-isolated-1")
	if err != nil {
		t.Fatalf("write to isolated leader failed with transport err: %v", err)
	}
	if isoResp.Status != http.StatusServiceUnavailable {
		t.Fatalf("write to isolated leader returned HTTP %d, want 503: %s", isoResp.Status, string(isoResp.Body))
	}
	// Verify zero uncommitted visibility on isolated leader immediately.
	if ids, err := h.contactIDs(leader); err == nil && ids["uncommitted-isolated-contact"] {
		t.Fatalf("C1 VIOLATION: uncommitted-isolated-contact leaked into isolated leader SQLite!")
	}

	// Heal partition and verify the rejected write NEVER appears on any node.
	h.Proxy.HealAll()
	if _, err := h.WaitForQuorumConvergence(20 * time.Second); err != nil {
		t.Fatalf("cluster failed to reconverge after C1 isolation test: %v", err)
	}
	for id := 1; id <= 3; id++ {
		ids, err := h.contactIDs(id)
		if err != nil {
			t.Fatalf("list contacts on node %d after heal: %v", id, err)
		}
		if ids["uncommitted-isolated-contact"] {
			t.Fatalf("C1 VIOLATION: rejected isolated-leader write appeared on node %d after heal!", id)
		}
	}
}

// TestChaos_LargeMultiChunkSnapshotTransferAndCatchUp exercises real-binary multi-chunk
// (>512 KiB, >=3 chunks of 256 KiB) NDJSON snapshot compaction and transfer over
// POST /internal/raft/snapshot/chunk after a follower is killed, wiped, and restarted.
func TestChaos_LargeMultiChunkSnapshotTransferAndCatchUp(t *testing.T) {
	h := NewClusterHarness(t, ClusterOptions{SnapshotThreshold: 12})

	leader, err := h.WaitForLeader(15 * time.Second)
	if err != nil {
		t.Fatalf("wait for leader: %v", err)
	}
	if _, err := h.WaitForQuorumConvergence(15 * time.Second); err != nil {
		t.Fatalf("wait for quorum convergence: %v", err)
	}
	follower := pickFollower(t, h, leader)
	t.Logf("leader=%d, killing follower=%d before large multi-chunk snapshot", leader, follower)

	if err := h.KillNode(follower); err != nil {
		t.Fatalf("kill follower %d: %v", follower, err)
	}
	if _, err := h.WaitForLeader(10 * time.Second); err != nil {
		t.Fatalf("leader not stable after killing follower: %v", err)
	}

	// Create 26 templates with ~24 KiB body each (~624 KiB total > 2 * 256 KiB chunks).
	const tplCount = 26
	padding := strings.Repeat("chunk-payload-verification-0123456789abcdef-", 540)
	for i := 0; i < tplCount; i++ {
		tplID := fmt.Sprintf("tpl-chunk-%02d", i)
		body := fmt.Sprintf("tpl-%02d:%s", i, padding)
		resp, err := h.APICall(leader, http.MethodPost, "/api/templates", map[string]any{
			"id":             tplID,
			"name":           fmt.Sprintf("Chunk Template %02d", i),
			"channel":        "IosPush",
			"title_template": fmt.Sprintf("Alert %02d", i),
			"body_template":  body,
		}, fmt.Sprintf("chaos-multichunk-tpl-%d", i))
		if err != nil {
			t.Fatalf("create template %s on leader: %v", tplID, err)
		}
		if resp.Status != http.StatusOK && resp.Status != http.StatusCreated {
			t.Fatalf("create template %s returned HTTP %d: %s", tplID, resp.Status, strings.TrimSpace(string(resp.Body)))
		}
	}

	var snapshotIndex uint64
	var snapFileSize int64
	leaderDir := filepath.Dir(h.Nodes[leader].DBPath)
	waitFor(t, 15*time.Second, "leader to compact multi-chunk NDJSON snapshot > 256 KiB", func() bool {
		st, err := h.Status(leader)
		if err != nil || st.SnapshotIndex == 0 {
			return false
		}
		matches, err := filepath.Glob(filepath.Join(leaderDir, "raft_snapshot_*.ndjson"))
		if err != nil || len(matches) == 0 {
			return false
		}
		for _, m := range matches {
			if fi, err := os.Stat(m); err == nil && fi.Size() > 262144 {
				snapshotIndex = st.SnapshotIndex
				snapFileSize = fi.Size()
				return true
			}
		}
		return false
	})
	t.Logf("leader compacted multi-chunk NDJSON snapshot at index=%d size=%d bytes", snapshotIndex, snapFileSize)

	// Verify old snapshot files were pruned on leader (at most 1 .ndjson retained).
	leaderSnaps, _ := filepath.Glob(filepath.Join(leaderDir, "raft_snapshot_*.ndjson"))
	if len(leaderSnaps) > 1 {
		t.Errorf("expected at most 1 retained snapshot file on leader, got %d: %v", len(leaderSnaps), leaderSnaps)
	}

	if err := h.WipeNodeDB(follower); err != nil {
		t.Fatalf("wipe DB of killed follower %d: %v", follower, err)
	}
	if err := h.StartNode(follower); err != nil {
		t.Fatalf("restart follower %d with wiped DB: %v", follower, err)
	}
	if err := h.waitHealthy(follower, 15*time.Second); err != nil {
		t.Fatalf("restarted follower %d not healthy: %v\nlogs:\n%s", follower, err, h.Logs(follower))
	}

	waitFor(t, 25*time.Second, fmt.Sprintf("follower %d to install multi-chunk snapshot and converge", follower), func() bool {
		st, err := h.Status(follower)
		if err != nil || st.LastApplied < snapshotIndex || st.SnapshotIndex < snapshotIndex {
			return false
		}
		resp, err := h.APICall(follower, http.MethodGet, "/api/templates", nil, "")
		if err != nil || resp.Status != http.StatusOK {
			return false
		}
		var items []map[string]any
		if err := json.Unmarshal(resp.Body, &items); err != nil {
			var wrap map[string]any
			if err2 := json.Unmarshal(resp.Body, &wrap); err2 != nil {
				return false
			}
			if raw, ok := wrap["items"].([]any); ok {
				for _, r := range raw {
					if m, ok := r.(map[string]any); ok {
						items = append(items, m)
					}
				}
			}
		}
		found := 0
		for _, item := range items {
			id, _ := item["id"].(string)
			body, _ := item["body_template"].(string)
			if strings.HasPrefix(id, "tpl-chunk-") && len(body) > 20000 {
				found++
			}
		}
		return found == tplCount
	})

	// Verify no staging .part files were left behind on follower.
	followerDir := filepath.Dir(h.Nodes[follower].DBPath)
	parts, _ := filepath.Glob(filepath.Join(followerDir, "*.part"))
	if len(parts) > 0 {
		t.Errorf("expected zero leftover .part staging files on follower, found: %v", parts)
	}
}

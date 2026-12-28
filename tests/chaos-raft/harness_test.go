package chaosraft

import (
	"bytes"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestMockSinkRecordsAPNsSMSAndHeartbeats(t *testing.T) {
	sink, err := NewMockSink()
	if err != nil {
		t.Fatalf("start mock sink: %v", err)
	}
	defer sink.Close()

	post := func(path, body string, headers map[string]string) int {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, sink.URL()+path, bytes.NewBufferString(body))
		if err != nil {
			t.Fatalf("build request: %v", err)
		}
		req.Header.Set("Content-Type", "application/json")
		for k, v := range headers {
			req.Header.Set(k, v)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("POST %s: %v", path, err)
		}
		defer resp.Body.Close()
		return resp.StatusCode
	}

	apnsBody := `{"device_token":"aabb","device_id":"dev-1","push_type":"alert","title":"[critical] Test","body":"summary","incident_id":"inc-1","severity":"critical","is_test":false,"escalation_step":0}`
	if status := post("/v1/apns/send", apnsBody, map[string]string{
		"X-Triage-Fence":  "alert:inc-1:2:0",
		"Idempotency-Key": "run-1:0:ios_push:dev-1",
	}); status != http.StatusOK {
		t.Fatalf("APNs status = %d, want 200", status)
	}
	// A lower-term fence must be detected as stale.
	post("/v1/apns/send", apnsBody, map[string]string{"X-Triage-Fence": "alert:inc-1:1:0"})

	if status := post("/sms", `{"to":"+15550100","message":"ALERT inc-1"}`, nil); status != http.StatusOK {
		t.Fatalf("SMS status = %d, want 200", status)
	}
	hbBody := `{"instance_id":"triage-0","active_incidents":1,"cluster_mode":"degraded_minority","quorum_lost":true,"raft_role":"leader","raft_term":4}`
	if status := post("/v1/heartbeat", hbBody, nil); status != http.StatusOK {
		t.Fatalf("heartbeat status = %d, want 200", status)
	}

	apns := sink.APNsRecords()
	if len(apns) != 2 {
		t.Fatalf("apns records = %d, want 2", len(apns))
	}
	if apns[0].IncidentID != "inc-1" || apns[0].FenceHeader != "alert:inc-1:2:0" || apns[0].IdemHeader != "run-1:0:ios_push:dev-1" {
		t.Errorf("unexpected first APNs record: %+v", apns[0])
	}
	if sink.StaleFenceDetected() != 1 {
		t.Errorf("stale fence detected = %d, want 1", sink.StaleFenceDetected())
	}
	sms := sink.SMSForIncident("inc-1")
	if len(sms) != 1 || sms[0].To != "+15550100" || sms[0].Message != "ALERT inc-1" {
		t.Errorf("unexpected SMS records: %+v", sink.SMSRecords())
	}
	hbs := sink.HeartbeatRecords()
	if len(hbs) != 1 || hbs[0].ClusterMode != "degraded_minority" || !hbs[0].QuorumLost || hbs[0].RaftRole != "leader" || hbs[0].RaftTerm != 4 {
		t.Errorf("unexpected heartbeat records: %+v", hbs)
	}
}

func TestRaftProxyFaultInjection(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "ok path=%s from=%s", r.URL.Path, r.Header.Get("X-Triage-Node-Id"))
	}))
	defer upstream.Close()
	addr := strings.TrimPrefix(upstream.URL, "http://")
	parts := strings.Split(addr, ":")
	port := 0
	_, err := fmt.Sscanf(parts[len(parts)-1], "%d", &port)
	if err != nil {
		t.Fatalf("parse upstream port: %v", err)
	}

	proxy, err := NewRaftProxy(map[int]int{1: port, 2: port, 3: port})
	if err != nil {
		t.Fatalf("start proxy: %v", err)
	}
	defer proxy.Close()

	client := &http.Client{Timeout: 3 * time.Second}
	call := func(toID, fromID int) (int, string, time.Duration) {
		t.Helper()
		req, err := http.NewRequest(http.MethodPost, proxy.ProxyURL(toID)+"/internal/raft/append", bytes.NewBufferString(`{}`))
		if err != nil {
			t.Fatalf("build proxy request: %v", err)
		}
		req.Header.Set("X-Triage-Node-Id", fmt.Sprintf("%d", fromID))
		start := time.Now()
		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("proxy request: %v", err)
		}
		defer resp.Body.Close()
		var buf bytes.Buffer
		_, _ = buf.ReadFrom(resp.Body)
		return resp.StatusCode, buf.String(), time.Since(start)
	}

	if status, body, _ := call(2, 1); status != http.StatusOK || !strings.Contains(body, "from=1") {
		t.Fatalf("healthy proxy call status=%d body=%q", status, body)
	}

	proxy.PartitionIsolate(2)
	if status, _, _ := call(2, 1); status != http.StatusServiceUnavailable {
		t.Errorf("inbound isolated call status=%d, want 503", status)
	}
	if status, _, _ := call(1, 2); status != http.StatusServiceUnavailable {
		t.Errorf("outbound isolated call status=%d, want 503", status)
	}
	if status, _, _ := call(1, 3); status != http.StatusOK {
		t.Errorf("unaffected link status=%d, want 200", status)
	}
	proxy.HealAll()

	proxy.BlockLink(3, 1)
	if status, _, _ := call(1, 3); status != http.StatusServiceUnavailable {
		t.Errorf("blocked asymmetric link status=%d, want 503", status)
	}
	if status, _, _ := call(1, 2); status != http.StatusOK {
		t.Errorf("non-blocked link status=%d, want 200", status)
	}
	proxy.HealAll()

	proxy.SetDelay(1, 2, 150*time.Millisecond)
	if status, _, elapsed := call(2, 1); status != http.StatusOK || elapsed < 120*time.Millisecond {
		t.Errorf("delayed call status=%d elapsed=%s, want 200 and >=120ms", status, elapsed)
	}
	proxy.HealAll()

	proxy.PartitionAll()
	for _, to := range []int{1, 2, 3} {
		if status, _, _ := call(to, (to%3)+1); status != http.StatusServiceUnavailable {
			t.Errorf("PartitionAll to=%d status=%d, want 503", to, status)
		}
	}
	proxy.HealAll()
	if status, _, _ := call(3, 2); status != http.StatusOK {
		t.Errorf("healed call status=%d, want 200", status)
	}
}

func TestParseRaftStatusDefensiveFormats(t *testing.T) {
	cases := []string{
		`{"node_id":1,"role":"leader","cluster_mode":"normal","current_term":3,"leader_id":1,"commit_index":10,"last_applied":10,"snapshot_index":2,"quorum_lost":false}`,
		`{"status":{"node_id":2,"role":"DegradedMinority","cluster_mode":"DegradedMinority","current_term":4,"leader_id":null,"commit_index":11,"last_applied":11,"snapshot_index":5,"quorum_lost":true}}`,
		`{"nodeId":3,"role":"Follower","clusterMode":"Normal","currentTerm":4,"leaderId":{"Some":2},"commitIndex":11,"lastApplied":11,"snapshotIndex":5,"quorumLost":false}`,
	}
	first, err := parseRaftStatus([]byte(cases[0]))
	if err != nil {
		t.Fatalf("parse case 0: %v", err)
	}
	if first.Role != "leader" || first.ClusterMode != "normal" || first.CurrentTerm != 3 || !first.HasLeader || first.LeaderID != 1 || first.SnapshotIndex != 2 {
		t.Errorf("unexpected parse case 0: %+v", first)
	}

	second, err := parseRaftStatus([]byte(cases[1]))
	if err != nil {
		t.Fatalf("parse case 1: %v", err)
	}
	if second.ClusterMode != "degraded_minority" || !second.QuorumLost || second.LeaderID != 0 || second.NodeID != 2 || !second.IsDegraded() {
		t.Errorf("unexpected parse case 1: %+v", second)
	}

	third, err := parseRaftStatus([]byte(cases[2]))
	if err != nil {
		t.Fatalf("parse case 2: %v", err)
	}
	if third.Role != "follower" || third.ClusterMode != "normal" || !third.HasLeader || third.LeaderID != 2 || third.IsDegraded() {
		t.Errorf("unexpected parse case 2: %+v", third)
	}
}

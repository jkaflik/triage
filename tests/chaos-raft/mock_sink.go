package chaosraft

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

// APNsRecord captures one inbound APNs relay request sent by triage-server.
type APNsRecord struct {
	Time              time.Time
	DeviceToken       string
	DeviceID          string
	PushType          string
	InterruptionLevel string
	Title             string
	Body              string
	IncidentID        string
	SourceType        string
	Severity          string
	IsTest            bool
	EscalationStep    int
	Environment       string
	FenceToken        string
	IdempotencyKey    string
	FenceHeader       string
	IdemHeader        string
	Headers           http.Header
	RawBody           string
	ResponseStatus    int
}

// SMSRecord captures one inbound generic HTTP SMS request sent by triage-server.
type SMSRecord struct {
	Time    time.Time
	Path    string
	To      string
	Message string
	Body    string
	Headers http.Header
	Status  int
}

// HeartbeatRecord captures one inbound Watchdog heartbeat sent by triage-server.
type HeartbeatRecord struct {
	Time             time.Time
	InstanceID       string
	SentAtUnix       int64
	ActiveIncidents  int64
	APNsDeviceTokens []string
	ClusterMode      string
	QuorumLost       bool
	RaftRole         string
	RaftTerm         uint64
	Headers          http.Header
	RawBody          string
}

type fencePair struct {
	term  int64
	epoch int64
}

// MockSink is a local HTTP server acting as the APNs relay, generic HTTP SMS
// gateway and Watchdog receiver. It records every request (including fencing
// and idempotency headers) so chaos tests can verify exactly-once, fenced
// outbound side effects.
type MockSink struct {
	mu            sync.Mutex
	listener      net.Listener
	server        *http.Server
	port          int
	apns          []APNsRecord
	sms           []SMSRecord
	heartbeats    []HeartbeatRecord
	apnsSeq       int64
	strictFence   bool
	maxFences     map[string]fencePair
	staleRejected int
	staleDetected int
}

// NewMockSink starts the recording HTTP sink on a free loopback port.
func NewMockSink() (*MockSink, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, fmt.Errorf("listen mock sink: %w", err)
	}
	s := &MockSink{
		listener:  ln,
		port:      ln.Addr().(*net.TCPAddr).Port,
		maxFences: make(map[string]fencePair),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/v1/apns/send", s.handleAPNs)
	mux.HandleFunc("/v1/heartbeat", s.handleHeartbeat)
	mux.HandleFunc("/sms", s.handleSMS)
	mux.HandleFunc("/message", s.handleSMS)
	mux.HandleFunc("/api/sms/send-sms", s.handleSMS)
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost {
			s.handleSMS(w, r)
			return
		}
		http.NotFound(w, r)
	})
	s.server = &http.Server{Handler: mux, ReadHeaderTimeout: 2 * time.Second}
	go func() { _ = s.server.Serve(ln) }()
	return s, nil
}

// URL returns the base loopback URL of the sink.
func (s *MockSink) URL() string {
	return fmt.Sprintf("http://127.0.0.1:%d", s.port)
}

// SetStrictFence makes the APNs endpoint return 409 for decreasing (term,epoch)
// fences per incident. Disabled by default so tests can assert recorded traffic.
func (s *MockSink) SetStrictFence(enabled bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.strictFence = enabled
}

func decodeAnyMap(raw []byte) map[string]any {
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil {
		return map[string]any{}
	}
	return m
}

func mapString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if sv, ok := v.(string); ok {
				return sv
			}
		}
	}
	return ""
}

func mapBool(m map[string]any, key string) bool {
	if v, ok := m[key]; ok {
		if b, ok := v.(bool); ok {
			return b
		}
	}
	return false
}

func mapInt(m map[string]any, key string) int64 {
	switch v := m[key].(type) {
	case float64:
		return int64(v)
	case int64:
		return v
	case int:
		return int64(v)
	}
	return 0
}

// parseFence parses the `<ns>:<incident>:<term>:<epoch>` fence header format.
func parseFence(header string) (fencePair, bool) {
	parts := strings.Split(strings.TrimSpace(header), ":")
	if len(parts) < 2 {
		return fencePair{}, false
	}
	term, err1 := strconv.ParseInt(parts[len(parts)-2], 10, 64)
	epoch, err2 := strconv.ParseInt(parts[len(parts)-1], 10, 64)
	if err1 != nil || err2 != nil {
		return fencePair{}, false
	}
	return fencePair{term: term, epoch: epoch}, true
}

func (s *MockSink) handleAPNs(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	_ = r.Body.Close()
	m := decodeAnyMap(raw)
	rec := APNsRecord{
		Time:              time.Now(),
		DeviceToken:       mapString(m, "device_token"),
		DeviceID:          mapString(m, "device_id"),
		PushType:          mapString(m, "push_type"),
		InterruptionLevel: mapString(m, "interruption_level"),
		Title:             mapString(m, "title"),
		Body:              mapString(m, "body"),
		IncidentID:        mapString(m, "incident_id"),
		SourceType:        mapString(m, "source_type"),
		Severity:          mapString(m, "severity"),
		IsTest:            mapBool(m, "is_test"),
		EscalationStep:    int(mapInt(m, "escalation_step")),
		Environment:       mapString(m, "environment"),
		FenceToken:        mapString(m, "fence_token"),
		IdempotencyKey:    mapString(m, "idempotency_key"),
		FenceHeader:       r.Header.Get("X-Triage-Fence"),
		IdemHeader:        r.Header.Get("Idempotency-Key"),
		Headers:           r.Header.Clone(),
		RawBody:           string(raw),
	}

	status := http.StatusOK
	fenceSource := rec.FenceHeader
	if fenceSource == "" {
		fenceSource = rec.FenceToken
	}
	s.mu.Lock()
	stale := false
	if rec.IncidentID != "" && fenceSource != "" {
		if fp, ok := parseFence(fenceSource); ok {
			prev, seen := s.maxFences[rec.IncidentID]
			if seen && (fp.term < prev.term || (fp.term == prev.term && fp.epoch < prev.epoch)) {
				stale = true
				s.staleDetected++
				if s.strictFence {
					s.staleRejected++
					status = http.StatusConflict
				}
			} else {
				s.maxFences[rec.IncidentID] = fp
			}
		}
	}
	rec.ResponseStatus = status
	s.apns = append(s.apns, rec)
	s.apnsSeq++
	seq := s.apnsSeq
	s.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	if status == http.StatusConflict {
		w.WriteHeader(http.StatusConflict)
		_, _ = fmt.Fprintf(w, `{"ok":false,"status_code":409,"reason":"stale_fence"}`)
		return
	}
	_ = stale
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprintf(w, `{"ok":true,"status_code":200,"apns_id":"mock-apns-%d"}`, seq)
}

func (s *MockSink) handleSMS(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	_ = r.Body.Close()
	body := string(raw)
	rec := SMSRecord{
		Time:    time.Now(),
		Path:    r.URL.Path,
		Body:    body,
		Headers: r.Header.Clone(),
		Status:  http.StatusOK,
	}
	var parsed map[string]any
	if json.Unmarshal(raw, &parsed) == nil {
		rec.To = mapString(parsed, "to", "phone", "phoneNumber")
		rec.Message = mapString(parsed, "message", "body", "text")
	}
	s.mu.Lock()
	s.sms = append(s.sms, rec)
	s.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"ok":true}`))
}

func (s *MockSink) handleHeartbeat(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	_ = r.Body.Close()
	m := decodeAnyMap(raw)
	rec := HeartbeatRecord{
		Time:            time.Now(),
		InstanceID:      mapString(m, "instance_id"),
		SentAtUnix:      mapInt(m, "sent_at_unix"),
		ActiveIncidents: mapInt(m, "active_incidents"),
		ClusterMode:     mapString(m, "cluster_mode"),
		QuorumLost:      mapBool(m, "quorum_lost"),
		RaftRole:        mapString(m, "raft_role"),
		RaftTerm:        uint64(mapInt(m, "raft_term")),
		Headers:         r.Header.Clone(),
		RawBody:         string(raw),
	}
	if toks, ok := m["apns_device_tokens"].([]any); ok {
		for _, t := range toks {
			if s, ok := t.(string); ok {
				rec.APNsDeviceTokens = append(rec.APNsDeviceTokens, s)
			}
		}
	}
	s.mu.Lock()
	s.heartbeats = append(s.heartbeats, rec)
	s.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte(`{"ok":true}`))
}

// APNsRecords returns a snapshot copy of all recorded APNs requests.
func (s *MockSink) APNsRecords() []APNsRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]APNsRecord, len(s.apns))
	copy(out, s.apns)
	return out
}

// SMSRecords returns a snapshot copy of all recorded SMS requests.
func (s *MockSink) SMSRecords() []SMSRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]SMSRecord, len(s.sms))
	copy(out, s.sms)
	return out
}

// HeartbeatRecords returns a snapshot copy of all recorded Watchdog heartbeats.
func (s *MockSink) HeartbeatRecords() []HeartbeatRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]HeartbeatRecord, len(s.heartbeats))
	copy(out, s.heartbeats)
	return out
}

// APNsForIncident filters APNs records by incident ID.
func (s *MockSink) APNsForIncident(incidentID string) []APNsRecord {
	all := s.APNsRecords()
	out := make([]APNsRecord, 0, len(all))
	for _, r := range all {
		if r.IncidentID == incidentID {
			out = append(out, r)
		}
	}
	return out
}

// SMSForIncident filters SMS records whose body or message mentions incidentID.
func (s *MockSink) SMSForIncident(incidentID string) []SMSRecord {
	all := s.SMSRecords()
	out := make([]SMSRecord, 0, len(all))
	for _, r := range all {
		if strings.Contains(r.Message, incidentID) || strings.Contains(r.Body, incidentID) {
			out = append(out, r)
		}
	}
	return out
}

// Reset clears all recorded traffic and fence state.
func (s *MockSink) Reset() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.apns = nil
	s.sms = nil
	s.heartbeats = nil
	s.apnsSeq = 0
	s.maxFences = make(map[string]fencePair)
	s.staleRejected = 0
	s.staleDetected = 0
}

// StaleFenceRejected returns the number of requests rejected with 409 due to a
// stale fence while strict fencing was enabled.
func (s *MockSink) StaleFenceRejected() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.staleRejected
}

// StaleFenceDetected returns the number of APNs requests whose (term,epoch)
// fence was lower than an earlier fence observed for the same incident.
func (s *MockSink) StaleFenceDetected() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.staleDetected
}

// WaitForAPNs polls until predicate returns true or the timeout elapses.
func (s *MockSink) WaitForAPNs(timeout time.Duration, fn func([]APNsRecord) bool) bool {
	deadline := time.Now().Add(timeout)
	for {
		if fn(s.APNsRecords()) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// WaitForSMS polls until predicate returns true or the timeout elapses.
func (s *MockSink) WaitForSMS(timeout time.Duration, fn func([]SMSRecord) bool) bool {
	deadline := time.Now().Add(timeout)
	for {
		if fn(s.SMSRecords()) {
			return true
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// Close stops the sink HTTP server.
func (s *MockSink) Close() {
	if s.server != nil {
		_ = s.server.Close()
	}
	if s.listener != nil {
		_ = s.listener.Close()
	}
}

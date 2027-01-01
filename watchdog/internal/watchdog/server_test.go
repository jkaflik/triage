package watchdog

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

func heartbeatJSONFor(instanceID string, sentAt time.Time) string {
	return fmt.Sprintf(`{"instance_id":%q,"sent_at_unix":%d,"active_incidents":0}`, instanceID, sentAt.Unix())
}

func heartbeatJSONAt(sentAt time.Time) string {
	return heartbeatJSONFor("primary", sentAt)
}

func doTestRequest(mux http.Handler, method, target, body string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func newTestServer(t *testing.T, cfg Config, authToken string, notifiers ...Notifier) (*Monitor, *FakeClock, *http.ServeMux) {
	t.Helper()
	clock := NewFakeClock(testStart)
	dispatcher := NewDispatcher(notifiers, WithRetry(0, 0))
	monitor := NewMonitor(cfg, clock, dispatcher, discardLogger())
	t.Cleanup(func() {
		shutdownTestMonitor(t, monitor)
	})
	return monitor, clock, NewMux(monitor, authToken, discardLogger())
}

func TestHeartbeatAuthenticationRejections(t *testing.T) {
	_, _, mux := newTestServer(t, testConfig(), "top-secret-token")

	cases := []struct {
		name   string
		header string
	}{
		{"missing", ""},
		{"wrong token", "Bearer wrong-token"},
		{"wrong scheme", "Basic top-secret-token"},
		{"no token", "Bearer"},
		{"extra segment", "Bearer top-secret-token extra"},
		{"token prefix", "Bearer top-secret"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			headers := map[string]string{}
			if tc.header != "" {
				headers["Authorization"] = tc.header
			}
			rec := doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(testStart), headers)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401; body=%s", rec.Code, rec.Body.String())
			}
			if got := rec.Header().Get("WWW-Authenticate"); !strings.HasPrefix(got, "Bearer") {
				t.Fatalf("WWW-Authenticate = %q, want Bearer challenge", got)
			}
			var body map[string]string
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode error body: %v", err)
			}
			if body["error"] != "unauthorized" {
				t.Fatalf("error body = %v", body)
			}
		})
	}

	// A server with no configured token must fail closed.
	_, _, unconfigured := newTestServer(t, testConfig(), "")
	rec := doTestRequest(unconfigured, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(testStart), map[string]string{
		"Authorization": "Bearer ",
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unconfigured token status = %d, want 401", rec.Code)
	}

	// Bearer scheme names are case-insensitive.
	_, _, mux = newTestServer(t, testConfig(), "top-secret-token")
	rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(testStart), map[string]string{
		"Authorization": "bearer top-secret-token",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("lowercase bearer status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
}

func TestHeartbeatEndpointValidAndInvalidPayloads(t *testing.T) {
	monitor, _, mux := newTestServer(t, testConfig(), "secret")
	headers := map[string]string{"Authorization": "Bearer secret"}

	validHeartbeat := heartbeatJSONAt(testStart)
	rec := doTestRequest(mux, http.MethodPost, "/v1/heartbeat", validHeartbeat, headers)
	if rec.Code != http.StatusOK {
		t.Fatalf("valid heartbeat status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("content-type = %q", ct)
	}
	var resp HeartbeatResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.Status != "accepted" || resp.InstanceID != "primary" || resp.MonitorState != "HEALTHY" || resp.LastHeartbeatUnix != testStart.Unix() {
		t.Fatalf("unexpected heartbeat response: %+v", resp)
	}
	if snap := monitor.Snapshot(); snap.State != StateHealthy || snap.HeartbeatsTotal != 1 || !snap.HasHeartbeat {
		t.Fatalf("unexpected monitor snapshot: %+v", snap)
	}

	invalidBodies := []struct {
		name string
		body string
	}{
		{"empty", ""},
		{"malformed", "{"},
		{"null", "null"},
		{"missing instance", `{"sent_at_unix":1735300000,"active_incidents":0}`},
		{"blank instance", `{"instance_id":"   ","sent_at_unix":1735300000}`},
		{"missing sent_at", `{"instance_id":"primary","active_incidents":0}`},
		{"zero sent_at", `{"instance_id":"primary","sent_at_unix":0}`},
		{"negative active", `{"instance_id":"primary","sent_at_unix":1735300000,"active_incidents":-1}`},
		{"trailing json", validHeartbeat + ` {}`},
		{"trailing garbage", validHeartbeat + `!`},
	}
	for _, tc := range invalidBodies {
		t.Run(tc.name, func(t *testing.T) {
			rec := doTestRequest(mux, http.MethodPost, "/v1/heartbeat", tc.body, headers)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body=%s", rec.Code, rec.Body.String())
			}
		})
	}

	oversized := `{"instance_id":"primary","sent_at_unix":` + strconv.FormatInt(testStart.Unix(), 10) + `,"active_incidents":0,"padding":"` + strings.Repeat("a", maxHeartbeatBodySize+100) + `"}`
	rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", oversized, headers)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized status = %d, want 413; body=%s", rec.Code, rec.Body.String())
	}

	// Only authentic heartbeats count; all invalid requests above were rejected.
	if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 1 {
		t.Fatalf("heartbeats total = %d, want 1", snap.HeartbeatsTotal)
	}

	rec = doTestRequest(mux, http.MethodGet, "/v1/heartbeat", "", headers)
	if rec.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET heartbeat status = %d, want 405", rec.Code)
	}
	rec = doTestRequest(mux, http.MethodGet, "/unknown", "", nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown path status = %d, want 404", rec.Code)
	}
}

func TestHealthzAndMetrics(t *testing.T) {
	monitor, clock, mux := newTestServer(t, testConfig(), "secret")

	rec := doTestRequest(mux, http.MethodGet, "/healthz", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("healthz status = %d, want 200", rec.Code)
	}
	var health HealthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode healthz: %v", err)
	}
	if health.Status != "ok" || health.Service != "triage-watchdog" || health.MonitorState != "PENDING_FIRST_HEARTBEAT" || health.LastHeartbeatUnix != 0 || health.SecondsSinceHeartbeat != 0 {
		t.Fatalf("unexpected initial healthz: %+v", health)
	}

	rec = doTestRequest(mux, http.MethodGet, "/metrics", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("metrics status = %d, want 200", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/plain") {
		t.Fatalf("metrics content-type = %q", ct)
	}
	metrics := rec.Body.String()
	for _, want := range []string{
		"triage_watchdog_heartbeats_total 0",
		"triage_watchdog_alerts_sent_total 0",
		"triage_watchdog_recoveries_sent_total 0",
		"triage_watchdog_state 0",
		"triage_watchdog_seconds_since_heartbeat 0",
	} {
		if !strings.Contains(metrics, want) {
			t.Fatalf("initial metrics missing %q:\n%s", want, metrics)
		}
	}

	rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(testStart), map[string]string{"Authorization": "Bearer secret"})
	if rec.Code != http.StatusOK {
		t.Fatalf("heartbeat status = %d, want 200", rec.Code)
	}
	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("second heartbeat: %v", err)
	}
	clock.Advance(42 * time.Second)

	rec = doTestRequest(mux, http.MethodGet, "/healthz", "", nil)
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode healthz: %v", err)
	}
	if health.MonitorState != "HEALTHY" || health.LastHeartbeatUnix != testStart.Unix() || health.SecondsSinceHeartbeat != 42 {
		t.Fatalf("unexpected healthy healthz: %+v", health)
	}

	rec = doTestRequest(mux, http.MethodGet, "/metrics", "", nil)
	metrics = rec.Body.String()
	for _, want := range []string{
		"triage_watchdog_heartbeats_total 2",
		"triage_watchdog_state 1",
		"triage_watchdog_seconds_since_heartbeat 42",
	} {
		if !strings.Contains(metrics, want) {
			t.Fatalf("metrics missing %q:\n%s", want, metrics)
		}
	}
}

func TestMetricsEscapesNotifierLabelsAndReportsStats(t *testing.T) {
	notifier := &recordingNotifier{name: "we\"ird\\name\nline"}
	monitor, clock, mux := newTestServer(t, testConfig(), "secret", notifier)
	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat: %v", err)
	}
	clock.Advance(90 * time.Second)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)

	rec := doTestRequest(mux, http.MethodGet, "/metrics", "", nil)
	body := rec.Body.String()
	if !strings.Contains(body, `triage_watchdog_notifier_attempts_total{notifier="we\"ird\\name\nline"} 1`) {
		t.Fatalf("escaped label not found in metrics:\n%s", body)
	}
	if !strings.Contains(body, "triage_watchdog_alerts_sent_total 1") {
		t.Fatalf("alert counter not updated:\n%s", body)
	}
	if !strings.Contains(body, "triage_watchdog_state 2") {
		t.Fatalf("state gauge not alerting:\n%s", body)
	}
}

func TestStartupGraceEndToEnd(t *testing.T) {
	var (
		mu       sync.Mutex
		webhooks []map[string]any
	)
	webhookServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
			http.Error(w, "bad json", http.StatusBadRequest)
			return
		}
		mu.Lock()
		webhooks = append(webhooks, payload)
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer webhookServer.Close()

	webhook, err := NewWebhookNotifier(WebhookConfig{URL: webhookServer.URL, Timeout: 2 * time.Second})
	if err != nil {
		t.Fatalf("NewWebhookNotifier: %v", err)
	}
	monitor, clock, mux := newTestServer(t, testConfig(), "secret", webhook)

	clock.Advance(119 * time.Second)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)
	if got := monitor.State(); got != StatePendingFirstHeartbeat {
		t.Fatalf("state before grace expiry = %s, want PENDING_FIRST_HEARTBEAT", got)
	}
	rec := doTestRequest(mux, http.MethodGet, "/healthz", "", nil)
	var health HealthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode healthz: %v", err)
	}
	if health.MonitorState != "PENDING_FIRST_HEARTBEAT" {
		t.Fatalf("healthz state before grace = %s", health.MonitorState)
	}

	clock.Advance(1 * time.Second)
	monitor.Check(context.Background())
	if got := monitor.State(); got != StateAlerting {
		t.Fatalf("state after grace = %s, want ALERTING", got)
	}
	waitForIdle(t, monitor)
	rec = doTestRequest(mux, http.MethodGet, "/healthz", "", nil)
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode healthz: %v", err)
	}
	if health.MonitorState != "ALERTING" {
		t.Fatalf("healthz state after grace = %s, want ALERTING", health.MonitorState)
	}

	mu.Lock()
	if len(webhooks) != 1 || webhooks[0]["event"] != "heartbeat_lost" || webhooks[0]["silent_for_seconds"] != float64(120) {
		mu.Unlock()
		t.Fatalf("unexpected startup alert webhook: %+v", webhooks)
	}
	mu.Unlock()

	// A late first heartbeat recovers from the startup alert.
	rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(clock.Now()), map[string]string{"Authorization": "Bearer secret"})
	if rec.Code != http.StatusOK {
		t.Fatalf("heartbeat recovery status = %d, want 200", rec.Code)
	}
	if got := monitor.State(); got != StateHealthy {
		t.Fatalf("state after recovery = %s, want HEALTHY", got)
	}
	waitForIdle(t, monitor)
	mu.Lock()
	if len(webhooks) != 2 || webhooks[1]["event"] != "heartbeat_recovered" || webhooks[1]["silent_for_seconds"] != float64(120) {
		mu.Unlock()
		t.Fatalf("unexpected startup recovery webhook: %+v", webhooks)
	}
	mu.Unlock()

	rec = doTestRequest(mux, http.MethodGet, "/metrics", "", nil)
	metrics := rec.Body.String()
	for _, want := range []string{
		"triage_watchdog_heartbeats_total 1",
		"triage_watchdog_alerts_sent_total 1",
		"triage_watchdog_recoveries_sent_total 1",
		"triage_watchdog_state 1",
	} {
		if !strings.Contains(metrics, want) {
			t.Fatalf("metrics missing %q:\n%s", want, metrics)
		}
	}
}

func TestFullFlowAPNsWebhookMetrics(t *testing.T) {
	type captured struct {
		path string
		auth string
		body []byte
	}
	var (
		mu       sync.Mutex
		apnsReqs []captured
		hookReqs []captured
	)

	apnsServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		apnsReqs = append(apnsReqs, captured{path: r.URL.Path, auth: r.Header.Get("Authorization"), body: body})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"status_code":200,"reason":"","retryable":false,"invalid_token":false}`)
	}))
	defer apnsServer.Close()
	webhookServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		hookReqs = append(hookReqs, captured{path: r.URL.Path, auth: r.Header.Get("Authorization"), body: body})
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer webhookServer.Close()

	apns, err := NewAPNsNotifier(APNsConfig{
		RelayURL:                    apnsServer.URL,
		DeviceTokens:                []string{"device-a", "device-b"},
		RelayToken:                  "relay-token",
		Timeout:                     2 * time.Second,
		AllowInsecureHTTPForTesting: true,
	})
	if err != nil {
		t.Fatalf("NewAPNsNotifier: %v", err)
	}
	webhook, err := NewWebhookNotifier(WebhookConfig{
		URL:     webhookServer.URL + "/events",
		Token:   "webhook-token",
		Timeout: 2 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewWebhookNotifier: %v", err)
	}

	monitor, clock, mux := newTestServer(t, testConfig(), "heartbeat-secret", apns, webhook)
	authHeaders := map[string]string{"Authorization": "Bearer heartbeat-secret"}

	// Unauthorized heartbeats are rejected and do not touch monitor state or notifiers.
	rec := doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(clock.Now()), nil)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthorized heartbeat status = %d, want 401", rec.Code)
	}
	if got := monitor.State(); got != StatePendingFirstHeartbeat {
		t.Fatalf("state after rejected heartbeat = %s", got)
	}

	// Valid heartbeat enters HEALTHY.
	rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(clock.Now()), authHeaders)
	if rec.Code != http.StatusOK {
		t.Fatalf("heartbeat status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	// Timeout transition -> ALERTING with critical APNs + lost webhook.
	clock.Advance(90 * time.Second)
	monitor.Check(context.Background())
	if got := monitor.State(); got != StateAlerting {
		t.Fatalf("state after timeout = %s, want ALERTING", got)
	}
	waitForIdle(t, monitor)
	clock.Advance(15 * time.Minute)
	monitor.Check(context.Background())
	if got := monitor.State(); got != StateAlerting {
		t.Fatalf("state after repeat = %s, want ALERTING", got)
	}
	waitForIdle(t, monitor)

	// Recovery -> HEALTHY with normal APNs + recovered webhook.
	clock.Advance(30 * time.Second)
	rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(clock.Now()), authHeaders)
	if rec.Code != http.StatusOK {
		t.Fatalf("recovery heartbeat status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if got := monitor.State(); got != StateHealthy {
		t.Fatalf("state after recovery = %s, want HEALTHY", got)
	}
	waitForIdle(t, monitor)

	mu.Lock()
	gotAPNs := append([]captured(nil), apnsReqs...)
	gotHooks := append([]captured(nil), hookReqs...)
	mu.Unlock()

	if len(gotAPNs) != 6 {
		t.Fatalf("APNs requests = %d, want 6 (2 tokens x 3 events)", len(gotAPNs))
	}
	if len(gotHooks) != 3 {
		t.Fatalf("webhook requests = %d, want 3", len(gotHooks))
	}
	for i, req := range gotAPNs {
		if req.path != "/v1/apns/send" {
			t.Fatalf("APNs request %d path = %s", i, req.path)
		}
		if req.auth != "Bearer relay-token" {
			t.Fatalf("APNs request %d auth = %q", i, req.auth)
		}
	}
	for i, req := range gotHooks {
		if req.path != "/events" {
			t.Fatalf("webhook request %d path = %s", i, req.path)
		}
		if req.auth != "Bearer webhook-token" {
			t.Fatalf("webhook request %d auth = %q", i, req.auth)
		}
	}

	expectedPushTypes := []string{"critical", "critical", "alert"}
	expectedSilent := []float64{90, 990, 1020}
	expectedEvents := []string{"heartbeat_lost", "heartbeat_lost", "heartbeat_recovered"}
	for i := 0; i < 6; i++ {
		eventIndex := i / 2
		var apnsPayload map[string]any
		if err := json.Unmarshal(gotAPNs[i].body, &apnsPayload); err != nil {
			t.Fatalf("decode APNs payload %d: %v", i, err)
		}
		if apnsPayload["push_type"] != expectedPushTypes[eventIndex] {
			t.Fatalf("APNs %d push_type = %v, want %s", i, apnsPayload["push_type"], expectedPushTypes[eventIndex])
		}
		if _, hasArray := apnsPayload["device_tokens"]; hasArray {
			t.Fatalf("APNs %d must use singular device_token, not device_tokens", i)
		}
		if apnsPayload["device_token"] == "" {
			t.Fatalf("APNs %d missing device_token", i)
		}
	}
	for i := 0; i < 3; i++ {
		var hookPayload map[string]any
		if err := json.Unmarshal(gotHooks[i].body, &hookPayload); err != nil {
			t.Fatalf("decode webhook payload %d: %v", i, err)
		}
		if hookPayload["event"] != expectedEvents[i] {
			t.Fatalf("webhook %d event = %v, want %s", i, hookPayload["event"], expectedEvents[i])
		}
		if hookPayload["silent_for_seconds"] != expectedSilent[i] {
			t.Fatalf("webhook %d silent_for_seconds = %v, want %v", i, hookPayload["silent_for_seconds"], expectedSilent[i])
		}
	}

	// Health reflects the recovered heartbeat.
	rec = doTestRequest(mux, http.MethodGet, "/healthz", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("healthz status = %d", rec.Code)
	}
	var health HealthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode healthz: %v", err)
	}
	wantLastHeartbeat := testStart.Add(90*time.Second + 15*time.Minute + 30*time.Second)
	if health.MonitorState != "HEALTHY" || health.LastHeartbeatUnix != wantLastHeartbeat.Unix() || health.SecondsSinceHeartbeat != 0 {
		t.Fatalf("unexpected healthz: %+v", health)
	}

	// Metrics reflect all deliveries across both notifiers.
	rec = doTestRequest(mux, http.MethodGet, "/metrics", "", nil)
	metrics := rec.Body.String()
	for _, want := range []string{
		"triage_watchdog_heartbeats_total 2",
		"triage_watchdog_alerts_sent_total 4",
		"triage_watchdog_recoveries_sent_total 2",
		"triage_watchdog_state 1",
		"triage_watchdog_seconds_since_heartbeat 0",
		`triage_watchdog_notifier_attempts_total{notifier="apns"} 3`,
		`triage_watchdog_notifier_successes_total{notifier="apns"} 3`,
		`triage_watchdog_notifier_failures_total{notifier="apns"} 0`,
		`triage_watchdog_notifier_attempts_total{notifier="webhook"} 3`,
		`triage_watchdog_notifier_successes_total{notifier="webhook"} 3`,
		`triage_watchdog_notifier_retries_total{notifier="webhook"} 0`,
	} {
		if !strings.Contains(metrics, want) {
			t.Fatalf("metrics missing %q:\n%s", want, metrics)
		}
	}
}

func TestMetricsFloatFormattingAndLabelEscape(t *testing.T) {
	if got := formatPromFloat(12.5); got != "12.5" {
		t.Fatalf("formatPromFloat(12.5) = %q", got)
	}
	if got := formatPromFloat(42); got != "42" {
		t.Fatalf("formatPromFloat(42) = %q", got)
	}
	if got := formatPromFloat(-1); got != "0" {
		t.Fatalf("formatPromFloat(-1) = %q", got)
	}
	if got := escapeLabel("a\\b\"c\nd"); got != `a\\b\"c\nd` {
		t.Fatalf("escapeLabel = %q", got)
	}
}

func TestHeartbeatRejectsMismatchedInstanceAndInvalidTimestamps(t *testing.T) {
	t.Run("configured instance id mismatch rejected", func(t *testing.T) {
		cfg := testConfig()
		cfg.EnforceInstanceID = true
		cfg.InstanceID = "primary"
		monitor, clock, mux := newTestServer(t, cfg, "secret")
		headers := map[string]string{"Authorization": "Bearer secret"}

		rec := doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONFor("other", clock.Now()), headers)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("mismatched instance status = %d, want 400; body=%s", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "instance_id") {
			t.Fatalf("mismatch error body = %s, want instance_id detail", rec.Body.String())
		}
		if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 0 || snap.State != StatePendingFirstHeartbeat {
			t.Fatalf("rejected heartbeat changed state: %+v", snap)
		}

		rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONFor("primary", clock.Now()), headers)
		if rec.Code != http.StatusOK {
			t.Fatalf("matching instance status = %d, want 200; body=%s", rec.Code, rec.Body.String())
		}
		waitForIdle(t, monitor)
	})

	t.Run("stale future and out of order timestamps rejected", func(t *testing.T) {
		monitor, clock, mux := newTestServer(t, testConfig(), "secret")
		headers := map[string]string{"Authorization": "Bearer secret"}

		rec := doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(clock.Now().Add(-5*time.Minute-time.Second)), headers)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("stale heartbeat status = %d, want 400; body=%s", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "stale") {
			t.Fatalf("stale error body = %s", rec.Body.String())
		}

		rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(clock.Now().Add(MaxHeartbeatFutureSkew+time.Second)), headers)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("future heartbeat status = %d, want 400; body=%s", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "future") {
			t.Fatalf("future error body = %s", rec.Body.String())
		}

		firstTimestamp := clock.Now().Add(-10 * time.Second)
		rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(firstTimestamp), headers)
		if rec.Code != http.StatusOK {
			t.Fatalf("first fresh heartbeat status = %d, want 200; body=%s", rec.Code, rec.Body.String())
		}
		rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(clock.Now().Add(-20*time.Second)), headers)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("out-of-order heartbeat status = %d, want 400; body=%s", rec.Code, rec.Body.String())
		}
		if !strings.Contains(rec.Body.String(), "older than the last accepted") {
			t.Fatalf("out-of-order error body = %s", rec.Body.String())
		}
		if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 1 {
			t.Fatalf("rejected heartbeats counted: %+v", snap)
		}

		// Exactly +60s future skew is still accepted.
		rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(clock.Now().Add(MaxHeartbeatFutureSkew)), headers)
		if rec.Code != http.StatusOK {
			t.Fatalf("future boundary heartbeat status = %d, want 200; body=%s", rec.Code, rec.Body.String())
		}
		waitForIdle(t, monitor)
	})
}

func TestRuntimeLoadAndNotifiers(t *testing.T) {
	envMap := map[string]string{
		"WATCHDOG_ADDR":                 "127.0.0.1:9999",
		"WATCHDOG_AUTH_TOKEN":           "auth-token",
		"WATCHDOG_INSTANCE_ID":          "triage-main",
		"WATCHDOG_TIMEOUT":              "45s",
		"WATCHDOG_CHECK_INTERVAL":       "2s",
		"WATCHDOG_STARTUP_GRACE":        "30s",
		"WATCHDOG_REPEAT_INTERVAL":      "5m",
		"WATCHDOG_NOTIFY_TIMEOUT":       "3s",
		"WATCHDOG_NOTIFY_RETRIES":       "2",
		"WATCHDOG_NOTIFY_RETRY_BACKOFF": "10ms",
		"WATCHDOG_APNS_RELAY_URL":       "https://127.0.0.1:8091",
		"WATCHDOG_APNS_DEVICE_TOKENS":   "tok1,tok2 tok1",
		"WATCHDOG_APNS_RELAY_TOKEN":     "relay-token",
		"WATCHDOG_WEBHOOK_URL":          "https://hooks.example.com/triage",
		"WATCHDOG_WEBHOOK_TOKEN":        "webhook-token",
	}
	getenv := func(key string) string { return envMap[key] }

	cfg, err := LoadRuntimeConfig(getenv)
	if err != nil {
		t.Fatalf("LoadRuntimeConfig: %v", err)
	}
	if cfg.Addr != "127.0.0.1:9999" || cfg.AuthToken != "auth-token" || cfg.Monitor.InstanceID != "triage-main" || !cfg.Monitor.EnforceInstanceID {
		t.Fatalf("unexpected runtime config: %+v", cfg)
	}
	if cfg.Monitor.Timeout != 45*time.Second || cfg.Monitor.CheckInterval != 2*time.Second ||
		cfg.Monitor.StartupGrace != 30*time.Second || cfg.Monitor.RepeatInterval != 5*time.Minute ||
		cfg.Monitor.NotifyTimeout != 3*time.Second {
		t.Fatalf("unexpected monitor durations: %+v", cfg.Monitor)
	}
	if cfg.NotifyRetries != 2 || cfg.NotifyRetryBackoff != 10*time.Millisecond {
		t.Fatalf("unexpected retry config: %+v", cfg)
	}
	if len(cfg.APNSDeviceTokens) != 2 || cfg.APNSDeviceTokens[0] != "tok1" || cfg.APNSDeviceTokens[1] != "tok2" {
		t.Fatalf("unexpected APNs tokens: %v", cfg.APNSDeviceTokens)
	}
	if cfg.WebhookURL != "https://hooks.example.com/triage" || cfg.WebhookToken != "webhook-token" {
		t.Fatalf("unexpected webhook config: %+v", cfg)
	}

	notifiers, err := BuildNotifiers(cfg, discardLogger())
	if err != nil {
		t.Fatalf("BuildNotifiers: %v", err)
	}
	if len(notifiers) != 2 || notifiers[0].Name() != "apns" || notifiers[1].Name() != "webhook" {
		t.Fatalf("unexpected notifiers: %#v", notifiers)
	}

	defaults, err := LoadRuntimeConfig(func(string) string { return "" })
	if err != nil {
		t.Fatalf("LoadRuntimeConfig defaults: %v", err)
	}
	if defaults.Addr != DefaultAddr || defaults.Monitor.Timeout != DefaultTimeout ||
		defaults.Monitor.CheckInterval != DefaultCheckInterval || defaults.Monitor.StartupGrace != DefaultStartupGrace ||
		defaults.Monitor.RepeatInterval != DefaultRepeatInterval || defaults.Monitor.InstanceID != DefaultInstanceID ||
		defaults.Monitor.EnforceInstanceID {
		t.Fatalf("unexpected defaults: %+v", defaults)
	}

	badEnvs := []map[string]string{
		{"WATCHDOG_TIMEOUT": "not-a-duration"},
		{"WATCHDOG_TIMEOUT": "0s"},
		{"WATCHDOG_CHECK_INTERVAL": "-1s"},
		{"WATCHDOG_STARTUP_GRACE": "abc"},
		{"WATCHDOG_REPEAT_INTERVAL": "0"},
		{"WATCHDOG_NOTIFY_TIMEOUT": "-5s"},
		{"WATCHDOG_NOTIFY_RETRIES": "-1"},
		{"WATCHDOG_NOTIFY_RETRIES": "many"},
		{"WATCHDOG_NOTIFY_RETRY_BACKOFF": "-1s"},
	}
	for _, env := range badEnvs {
		getenv := func(key string) string { return env[key] }
		if _, err := LoadRuntimeConfig(getenv); err == nil {
			t.Fatalf("LoadRuntimeConfig(%v) expected error", env)
		}
	}
}

func TestMetricsOutputIsValidPrometheusText(t *testing.T) {
	notifier := &recordingNotifier{name: "apns"}
	monitor, clock, mux := newTestServer(t, testConfig(), "secret", notifier)
	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat: %v", err)
	}
	clock.Advance(5 * time.Second)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)

	rec := doTestRequest(mux, http.MethodGet, "/metrics", "", nil)
	lines := strings.Split(strings.TrimSpace(rec.Body.String()), "\n")
	seen := map[string]bool{}
	for _, line := range lines {
		if strings.HasPrefix(line, "#") {
			continue
		}
		if line == "" {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) != 2 {
			t.Fatalf("invalid metric line %q", line)
		}
		if _, err := strconv.ParseFloat(fields[1], 64); err != nil {
			t.Fatalf("metric line %q has non-numeric value: %v", line, err)
		}
		seen[fields[0]] = true
	}
	for _, metric := range []string{
		"triage_watchdog_heartbeats_total",
		"triage_watchdog_alerts_sent_total",
		"triage_watchdog_recoveries_sent_total",
		"triage_watchdog_state",
		"triage_watchdog_seconds_since_heartbeat",
	} {
		if !seen[metric] {
			t.Fatalf("missing metric %q in output:\n%s", metric, rec.Body.String())
		}
	}
}

func TestNewHTTPServerDefaults(t *testing.T) {
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusNoContent)
	})
	srv := NewHTTPServer("127.0.0.1:0", handler)
	if srv.ReadHeaderTimeout != 5*time.Second || srv.ReadTimeout != 10*time.Second ||
		srv.WriteTimeout != 30*time.Second || srv.IdleTimeout != 60*time.Second {
		t.Fatalf("unexpected server timeouts: %+v", srv)
	}

	rec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusNoContent {
		t.Fatalf("handler status = %d, want 204", rec.Code)
	}
}

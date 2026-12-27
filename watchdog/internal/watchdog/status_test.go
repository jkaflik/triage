package watchdog

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"
)

func decodeStatusResponse(t *testing.T, body []byte) (StatusResponse, map[string]any) {
	t.Helper()
	var typed StatusResponse
	if err := json.Unmarshal(body, &typed); err != nil {
		t.Fatalf("decode typed status response: %v", err)
	}
	var raw map[string]any
	if err := json.Unmarshal(body, &raw); err != nil {
		t.Fatalf("decode raw status response: %v", err)
	}
	return typed, raw
}

func assertStatusHeaders(t *testing.T, rec interface {
	Header() http.Header
}) {
	t.Helper()
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
}

func TestStatusEndpointPublicMode(t *testing.T) {
	monitor, clock, mux := newTestServer(t, testConfig(), "heartbeat-secret")

	// Waiting: no heartbeat received yet.
	rec := doTestRequest(mux, http.MethodGet, "/v1/status", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("waiting status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	assertStatusHeaders(t, rec)
	typed, raw := decodeStatusResponse(t, rec.Body.Bytes())
	if typed.Status != "waiting" || typed.MonitorState != "PENDING_FIRST_HEARTBEAT" ||
		typed.InstanceID != "primary" || typed.LastHeartbeatUnix != 0 ||
		typed.SecondsSinceHeartbeat != nil || typed.TimeoutSec != 90 {
		t.Fatalf("unexpected waiting status: %+v", typed)
	}
	if raw["seconds_since_heartbeat"] != nil {
		t.Fatalf("waiting seconds_since_heartbeat = %v, want null", raw["seconds_since_heartbeat"])
	}

	// Healthy: heartbeat received and 14 seconds elapsed.
	rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(clock.Now()), map[string]string{
		"Authorization": "Bearer heartbeat-secret",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("heartbeat status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	clock.Advance(14 * time.Second)

	rec = doTestRequest(mux, http.MethodGet, "/v1/status", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("healthy status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	assertStatusHeaders(t, rec)
	typed, _ = decodeStatusResponse(t, rec.Body.Bytes())
	if typed.Status != "healthy" || typed.MonitorState != "HEALTHY" ||
		typed.InstanceID != "primary" || typed.LastHeartbeatUnix != testStart.Unix() ||
		typed.SecondsSinceHeartbeat == nil || *typed.SecondsSinceHeartbeat != 14 ||
		typed.TimeoutSec != 90 {
		t.Fatalf("unexpected healthy status: %+v", typed)
	}

	// Alerting: heartbeat timeout elapsed.
	clock.Advance(76 * time.Second)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)

	rec = doTestRequest(mux, http.MethodGet, "/v1/status", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("alerting status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	assertStatusHeaders(t, rec)
	typed, raw = decodeStatusResponse(t, rec.Body.Bytes())
	if typed.Status != "alerting" || typed.MonitorState != "ALERTING" ||
		typed.SecondsSinceHeartbeat == nil || *typed.SecondsSinceHeartbeat != 90 {
		t.Fatalf("unexpected alerting status: %+v", typed)
	}
	if raw["seconds_since_heartbeat"] != float64(90) {
		t.Fatalf("alerting seconds_since_heartbeat = %v, want 90", raw["seconds_since_heartbeat"])
	}
	if raw["last_heartbeat_unix"] != float64(testStart.Unix()) {
		t.Fatalf("alerting last_heartbeat_unix = %v", raw["last_heartbeat_unix"])
	}

	if got := statusForMonitorState(StateRecovered); got != "healthy" {
		t.Fatalf("statusForMonitorState(RECOVERED) = %q, want healthy", got)
	}
}

func TestStatusEndpointTokenProtected(t *testing.T) {
	clock := NewFakeClock(testStart)
	monitor := NewMonitor(testConfig(), clock, NewDispatcher(nil, WithRetry(0, 0)), discardLogger())
	t.Cleanup(func() {
		shutdownTestMonitor(t, monitor)
	})
	mux := NewMux(monitor, "heartbeat-secret", discardLogger(), ServerOptions{StatusToken: "status-secret"})

	badHeaders := []struct {
		name   string
		header string
	}{
		{name: "missing", header: ""},
		{name: "wrong token", header: "Bearer wrong-token"},
		{name: "wrong scheme", header: "Basic status-secret"},
		{name: "heartbeat token", header: "Bearer heartbeat-secret"},
		{name: "prefix", header: "Bearer status"},
	}
	for _, tc := range badHeaders {
		t.Run(tc.name, func(t *testing.T) {
			headers := map[string]string{}
			if tc.header != "" {
				headers["Authorization"] = tc.header
			}
			rec := doTestRequest(mux, http.MethodGet, "/v1/status", "", headers)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("status = %d, want 401; body=%s", rec.Code, rec.Body.String())
			}
			if got := rec.Header().Get("WWW-Authenticate"); !strings.HasPrefix(got, "Bearer") {
				t.Fatalf("WWW-Authenticate = %q, want Bearer challenge", got)
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
				t.Fatalf("Content-Type = %q, want application/json", ct)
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

	rec := doTestRequest(mux, http.MethodGet, "/v1/status", "", map[string]string{
		"Authorization": "Bearer status-secret",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("authorized status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	assertStatusHeaders(t, rec)
	typed, _ := decodeStatusResponse(t, rec.Body.Bytes())
	if typed.Status != "waiting" || typed.MonitorState != "PENDING_FIRST_HEARTBEAT" {
		t.Fatalf("unexpected authorized status: %+v", typed)
	}

	// Bearer scheme is case-insensitive for the status token as well.
	rec = doTestRequest(mux, http.MethodGet, "/v1/status", "", map[string]string{
		"Authorization": "bearer status-secret",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("lowercase bearer status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	// The status token must not grant access to the heartbeat endpoint.
	rec = doTestRequest(mux, http.MethodPost, "/v1/heartbeat", heartbeatJSONAt(clock.Now()), map[string]string{
		"Authorization": "Bearer status-secret",
	})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("heartbeat with status token = %d, want 401", rec.Code)
	}
}

func TestHeartbeatAcceptsAPNSDeviceTokens(t *testing.T) {
	monitor, clock, mux := newTestServer(t, testConfig(), "secret")
	body := fmt.Sprintf(
		`{"instance_id":"primary","sent_at_unix":%d,"active_incidents":0,"apns_device_tokens":["device-token-a","device-token-b"]}`,
		clock.Now().Unix(),
	)
	rec := doTestRequest(mux, http.MethodPost, "/v1/heartbeat", body, map[string]string{
		"Authorization": "Bearer secret",
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("heartbeat with apns_device_tokens status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	if snap := monitor.Snapshot(); snap.State != StateHealthy || snap.HeartbeatsTotal != 1 {
		t.Fatalf("unexpected monitor snapshot: %+v", snap)
	}
}

func TestRuntimeLoadStatusToken(t *testing.T) {
	cfg, err := LoadRuntimeConfig(func(key string) string {
		if key == "WATCHDOG_STATUS_TOKEN" {
			return "status-secret"
		}
		return ""
	})
	if err != nil {
		t.Fatalf("LoadRuntimeConfig: %v", err)
	}
	if cfg.StatusToken != "status-secret" {
		t.Fatalf("StatusToken = %q, want status-secret", cfg.StatusToken)
	}

	defaults, err := LoadRuntimeConfig(func(string) string { return "" })
	if err != nil {
		t.Fatalf("LoadRuntimeConfig defaults: %v", err)
	}
	if defaults.StatusToken != "" {
		t.Fatalf("default StatusToken = %q, want empty", defaults.StatusToken)
	}
}

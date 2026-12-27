package main

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/jkaflik/triage/watchdog/internal/watchdog"
)

func registerMonitorCleanup(t *testing.T, monitor *watchdog.Monitor) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := monitor.Shutdown(ctx); err != nil {
			t.Errorf("Shutdown: %v", err)
		}
	})
}

func TestNewMuxHealthzWithDefaultMonitor(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))
	monitor := watchdog.NewMonitor(watchdog.DefaultConfig(), watchdog.NewFakeClock(time.Unix(1_700_000_000, 0)), nil, logger)
	registerMonitorCleanup(t, monitor)
	mux := watchdog.NewMux(monitor, "secret-token", logger)

	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d", rec.Code)
	}
	var body map[string]any
	if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
		t.Fatalf("decode healthz: %v", err)
	}
	if body["status"] != "ok" || body["service"] != "triage-watchdog" {
		t.Fatalf("unexpected health payload: %v", body)
	}
	if body["monitor_state"] != "PENDING_FIRST_HEARTBEAT" {
		t.Fatalf("unexpected monitor_state: %v", body["monitor_state"])
	}
}

func TestNewMuxHeartbeatRequiresAuth(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(&bytes.Buffer{}, nil))
	monitor := watchdog.NewMonitor(watchdog.DefaultConfig(), nil, nil, logger)
	registerMonitorCleanup(t, monitor)
	mux := watchdog.NewMux(monitor, "secret-token", logger)

	req := httptest.NewRequest(http.MethodPost, "/v1/heartbeat", strings.NewReader(`{"instance_id":"primary","sent_at_unix":1700000000,"active_incidents":0}`))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)

	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}
}

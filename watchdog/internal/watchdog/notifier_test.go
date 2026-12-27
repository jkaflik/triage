package watchdog

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type capturedRequest struct {
	Method      string
	Path        string
	RawQuery    string
	ContentType string
	AuthHeader  string
	UserAgent   string
	Body        []byte
}

func immediateSleep(ctx context.Context, _ time.Duration) error {
	return ctx.Err()
}

func TestAPNsNotifierContract(t *testing.T) {
	var (
		mu       sync.Mutex
		captured []capturedRequest
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		captured = append(captured, capturedRequest{
			Method:      r.Method,
			Path:        r.URL.Path,
			RawQuery:    r.URL.RawQuery,
			ContentType: r.Header.Get("Content-Type"),
			AuthHeader:  r.Header.Get("Authorization"),
			UserAgent:   r.Header.Get("User-Agent"),
			Body:        body,
		})
		mu.Unlock()
		if r.URL.Path != "/v1/apns/send" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true,"status_code":200,"apns_id":"apns-id","reason":"","retryable":false,"invalid_token":false}`)
	}))
	defer server.Close()

	notifier, err := NewAPNsNotifier(APNsConfig{
		RelayURL:     server.URL,
		DeviceTokens: []string{" device-token-1 ", "device-token-2", "device-token-1", ""},
		RelayToken:   "relay-secret",
		Timeout:      time.Second,
	})
	if err != nil {
		t.Fatalf("NewAPNsNotifier: %v", err)
	}
	if notifier.Name() != "apns" {
		t.Fatalf("Name() = %q, want apns", notifier.Name())
	}

	lost := Event{
		Type:             EventHeartbeatLost,
		InstanceID:       "primary",
		SilentForSeconds: 90,
		Timestamp:        testStart,
	}
	if err := notifier.Notify(context.Background(), lost); err != nil {
		t.Fatalf("Notify(lost): %v", err)
	}

	recovered := Event{
		Type:             EventHeartbeatRecovered,
		InstanceID:       "primary",
		SilentForSeconds: 150,
		Timestamp:        testStart.Add(150 * time.Second),
	}
	if err := notifier.Notify(context.Background(), recovered); err != nil {
		t.Fatalf("Notify(recovered): %v", err)
	}

	mu.Lock()
	requests := append([]capturedRequest(nil), captured...)
	mu.Unlock()
	if len(requests) != 4 {
		t.Fatalf("captured requests = %d, want 4 (one per token per event)", len(requests))
	}

	tokens := []string{"device-token-1", "device-token-2", "device-token-1", "device-token-2"}
	for i, req := range requests {
		if req.Method != http.MethodPost {
			t.Fatalf("request %d method = %s, want POST", i, req.Method)
		}
		if req.Path != "/v1/apns/send" {
			t.Fatalf("request %d path = %s, want /v1/apns/send", i, req.Path)
		}
		if req.ContentType != "application/json" {
			t.Fatalf("request %d content-type = %q", i, req.ContentType)
		}
		if req.AuthHeader != "Bearer relay-secret" {
			t.Fatalf("request %d auth = %q, want Bearer relay-secret", i, req.AuthHeader)
		}
		if req.UserAgent == "" {
			t.Fatalf("request %d missing user-agent", i)
		}
	}

	checkPayload := func(t *testing.T, body []byte, token, pushType, interruptionLevel, title, bodyContains, severity string, timestamp int64) {
		t.Helper()
		if strings.Contains(string(body), `"device_tokens"`) {
			t.Fatalf("payload must not use device_tokens array: %s", body)
		}
		if strings.Contains(strings.ToLower(string(body)), "http://") || strings.Contains(strings.ToLower(string(body)), "https://") {
			t.Fatalf("APNs payload must be text-only without URLs: %s", body)
		}
		var raw map[string]any
		if err := json.Unmarshal(body, &raw); err != nil {
			t.Fatalf("decode APNs relay request: %v", err)
		}
		if len(raw) != 9 {
			t.Fatalf("payload keys = %v, want exactly 9 contract fields", keysOf(raw))
		}
		for _, key := range []string{
			"device_token", "timestamp", "push_type", "interruption_level",
			"title", "body", "incident_id", "severity", "is_test",
		} {
			if _, ok := raw[key]; !ok {
				t.Fatalf("payload missing contract field %q: %v", key, raw)
			}
		}
		if raw["device_token"] != token {
			t.Fatalf("device_token = %v, want %s", raw["device_token"], token)
		}
		timestampValue, ok := raw["timestamp"].(float64)
		if !ok {
			t.Fatalf("timestamp = %T %v, want integer Unix seconds", raw["timestamp"], raw["timestamp"])
		}
		if timestampValue != float64(timestamp) {
			t.Fatalf("timestamp = %v, want %d", timestampValue, timestamp)
		}
		if raw["push_type"] != pushType {
			t.Fatalf("push_type = %v, want %s", raw["push_type"], pushType)
		}
		if raw["interruption_level"] != interruptionLevel {
			t.Fatalf("interruption_level = %v, want %s", raw["interruption_level"], interruptionLevel)
		}
		if raw["title"] != title {
			t.Fatalf("title = %v, want %s", raw["title"], title)
		}
		bodyText, ok := raw["body"].(string)
		if !ok || !strings.Contains(bodyText, bodyContains) {
			t.Fatalf("body = %v, want to contain %q", raw["body"], bodyContains)
		}
		if raw["incident_id"] != "watchdog-primary" {
			t.Fatalf("incident_id = %v, want watchdog-primary", raw["incident_id"])
		}
		if raw["severity"] != severity {
			t.Fatalf("severity = %v, want %s", raw["severity"], severity)
		}
		if raw["is_test"] != false {
			t.Fatalf("is_test = %v, want false", raw["is_test"])
		}
	}

	for i, token := range tokens[:2] {
		checkPayload(t,
			requests[i].Body,
			token,
			"critical",
			"critical",
			"Triage watchdog: heartbeat lost",
			"90 seconds",
			"critical",
			testStart.Unix(),
		)
	}
	for i, token := range tokens[2:] {
		checkPayload(t,
			requests[2+i].Body,
			token,
			"alert",
			"time-sensitive",
			"Triage watchdog: heartbeat recovered",
			"150 seconds",
			"info",
			testStart.Add(150*time.Second).Unix(),
		)
	}
}

func keysOf(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for key := range m {
		keys = append(keys, key)
	}
	return keys
}

func TestAPNsNotifierResponseHandlingAndRetryPolicy(t *testing.T) {
	event := Event{
		Type:             EventHeartbeatLost,
		InstanceID:       "primary",
		SilentForSeconds: 90,
		Timestamp:        testStart,
	}

	t.Run("ok false invalid_token is permanent and not retried", func(t *testing.T) {
		var requests atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			requests.Add(1)
			_, _ = io.Copy(io.Discard, r.Body)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":false,"status_code":410,"reason":"Unregistered","retryable":false,"invalid_token":true}`)
		}))
		defer server.Close()

		notifier, err := NewAPNsNotifier(APNsConfig{RelayURL: server.URL, DeviceTokens: []string{"dead-token"}})
		if err != nil {
			t.Fatalf("NewAPNsNotifier: %v", err)
		}
		dispatcher := NewDispatcher([]Notifier{notifier}, WithRetry(3, 0), WithSleepFunc(immediateSleep))
		results := dispatcher.NotifyAll(context.Background(), event)
		if got := requests.Load(); got != 1 {
			t.Fatalf("requests = %d, want 1 (permanent invalid_token must not retry)", got)
		}
		if len(results) != 1 || results[0].Success || results[0].Attempts != 1 || results[0].Err == nil {
			t.Fatalf("unexpected result: %+v", results)
		}
		var apnsErr *APNsDeliveryError
		if !errors.As(results[0].Err, &apnsErr) {
			t.Fatalf("error type = %T, want *APNsDeliveryError", results[0].Err)
		}
		if apnsErr.Retryable() {
			t.Fatalf("aggregate error must not be retryable: %+v", apnsErr)
		}
		if len(apnsErr.Outcomes) != 1 {
			t.Fatalf("outcomes = %d, want 1", len(apnsErr.Outcomes))
		}
		outcome := apnsErr.Outcomes[0]
		if outcome.OK || !outcome.InvalidToken || outcome.StatusCode != 410 || outcome.Reason != "Unregistered" {
			t.Fatalf("unexpected outcome: %+v", outcome)
		}
		if !strings.Contains(results[0].Err.Error(), "Unregistered") || !strings.Contains(results[0].Err.Error(), "invalid_token=true") {
			t.Fatalf("error = %q, want Unregistered and invalid_token details", results[0].Err)
		}
		stats := dispatcher.Stats()
		if len(stats) != 1 || stats[0].Attempts != 1 || stats[0].Retries != 0 || stats[0].Failures != 1 {
			t.Fatalf("unexpected stats: %+v", stats)
		}
	})

	t.Run("invalid_token overrides retryable true", func(t *testing.T) {
		var requests atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			requests.Add(1)
			_, _ = io.Copy(io.Discard, r.Body)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":false,"status_code":410,"reason":"Unregistered","retryable":true,"invalid_token":true}`)
		}))
		defer server.Close()

		notifier, err := NewAPNsNotifier(APNsConfig{RelayURL: server.URL, DeviceTokens: []string{"dead-token"}})
		if err != nil {
			t.Fatalf("NewAPNsNotifier: %v", err)
		}
		dispatcher := NewDispatcher([]Notifier{notifier}, WithRetry(2, 0), WithSleepFunc(immediateSleep))
		results := dispatcher.NotifyAll(context.Background(), event)
		if got := requests.Load(); got != 1 {
			t.Fatalf("requests = %d, want 1", got)
		}
		if len(results) != 1 || results[0].Success || results[0].Attempts != 1 {
			t.Fatalf("unexpected result: %+v", results)
		}
	})

	t.Run("ok false retryable true is retried until ok true", func(t *testing.T) {
		var requests atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempt := requests.Add(1)
			_, _ = io.Copy(io.Discard, r.Body)
			w.Header().Set("Content-Type", "application/json")
			if attempt == 1 {
				_, _ = io.WriteString(w, `{"ok":false,"status_code":503,"reason":"ServiceUnavailable","retryable":true,"invalid_token":false}`)
				return
			}
			_, _ = io.WriteString(w, `{"ok":true,"status_code":200,"apns_id":"apns-ok","reason":"","retryable":false,"invalid_token":false}`)
		}))
		defer server.Close()

		notifier, err := NewAPNsNotifier(APNsConfig{RelayURL: server.URL, DeviceTokens: []string{"live-token"}})
		if err != nil {
			t.Fatalf("NewAPNsNotifier: %v", err)
		}
		dispatcher := NewDispatcher([]Notifier{notifier}, WithRetry(2, 0), WithSleepFunc(immediateSleep))
		results := dispatcher.NotifyAll(context.Background(), event)
		if got := requests.Load(); got != 2 {
			t.Fatalf("requests = %d, want 2", got)
		}
		if len(results) != 1 || !results[0].Success || results[0].Attempts != 2 {
			t.Fatalf("unexpected result: %+v", results)
		}
		stats := dispatcher.Stats()
		if len(stats) != 1 || stats[0].Attempts != 2 || stats[0].Retries != 1 || stats[0].Successes != 1 || stats[0].Failures != 0 {
			t.Fatalf("unexpected stats: %+v", stats)
		}
	})

	t.Run("HTTP 5xx is retried", func(t *testing.T) {
		var requests atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			attempt := requests.Add(1)
			_, _ = io.Copy(io.Discard, r.Body)
			if attempt == 1 {
				http.Error(w, "relay overloaded", http.StatusServiceUnavailable)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true,"status_code":200,"reason":"","retryable":false,"invalid_token":false}`)
		}))
		defer server.Close()

		notifier, err := NewAPNsNotifier(APNsConfig{RelayURL: server.URL, DeviceTokens: []string{"live-token"}})
		if err != nil {
			t.Fatalf("NewAPNsNotifier: %v", err)
		}
		dispatcher := NewDispatcher([]Notifier{notifier}, WithRetry(1, 0), WithSleepFunc(immediateSleep))
		results := dispatcher.NotifyAll(context.Background(), event)
		if got := requests.Load(); got != 2 {
			t.Fatalf("requests = %d, want 2", got)
		}
		if len(results) != 1 || !results[0].Success || results[0].Attempts != 2 {
			t.Fatalf("unexpected result: %+v", results)
		}
	})

	t.Run("transport error is retried", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = io.Copy(io.Discard, r.Body)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true,"status_code":200,"reason":"","retryable":false,"invalid_token":false}`)
		}))
		defer server.Close()

		var attempts atomic.Int32
		baseTransport := server.Client().Transport
		client := &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			if attempts.Add(1) == 1 {
				return nil, errors.New("connection refused")
			}
			return baseTransport.RoundTrip(req)
		})}
		notifier, err := NewAPNsNotifier(APNsConfig{
			RelayURL:     server.URL,
			DeviceTokens: []string{"live-token"},
			HTTPClient:   client,
		})
		if err != nil {
			t.Fatalf("NewAPNsNotifier: %v", err)
		}
		dispatcher := NewDispatcher([]Notifier{notifier}, WithRetry(1, 0), WithSleepFunc(immediateSleep))
		results := dispatcher.NotifyAll(context.Background(), event)
		if got := attempts.Load(); got != 2 {
			t.Fatalf("transport attempts = %d, want 2", got)
		}
		if len(results) != 1 || !results[0].Success || results[0].Attempts != 2 {
			t.Fatalf("unexpected result: %+v", results)
		}
	})

	t.Run("HTTP 4xx is permanent", func(t *testing.T) {
		var requests atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			requests.Add(1)
			_, _ = io.Copy(io.Discard, r.Body)
			http.Error(w, "unauthorized", http.StatusUnauthorized)
		}))
		defer server.Close()

		notifier, err := NewAPNsNotifier(APNsConfig{RelayURL: server.URL, DeviceTokens: []string{"live-token"}})
		if err != nil {
			t.Fatalf("NewAPNsNotifier: %v", err)
		}
		dispatcher := NewDispatcher([]Notifier{notifier}, WithRetry(2, 0), WithSleepFunc(immediateSleep))
		results := dispatcher.NotifyAll(context.Background(), event)
		if got := requests.Load(); got != 1 {
			t.Fatalf("requests = %d, want 1", got)
		}
		if len(results) != 1 || results[0].Success || results[0].Attempts != 1 {
			t.Fatalf("unexpected result: %+v", results)
		}
	})

	t.Run("retry skips already delivered devices", func(t *testing.T) {
		var goodRequests, flakyRequests atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req apnsRelayRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, "bad request", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if req.DeviceToken == "good-token" {
				goodRequests.Add(1)
				_, _ = io.WriteString(w, `{"ok":true,"status_code":200,"reason":"","retryable":false,"invalid_token":false}`)
				return
			}
			if flakyRequests.Add(1) == 1 {
				_, _ = io.WriteString(w, `{"ok":false,"status_code":503,"reason":"ServiceUnavailable","retryable":true,"invalid_token":false}`)
				return
			}
			_, _ = io.WriteString(w, `{"ok":true,"status_code":200,"reason":"","retryable":false,"invalid_token":false}`)
		}))
		defer server.Close()

		notifier, err := NewAPNsNotifier(APNsConfig{
			RelayURL:     server.URL,
			DeviceTokens: []string{"good-token", "flaky-token"},
		})
		if err != nil {
			t.Fatalf("NewAPNsNotifier: %v", err)
		}
		dispatcher := NewDispatcher([]Notifier{notifier}, WithRetry(1, 0), WithSleepFunc(immediateSleep))
		results := dispatcher.NotifyAll(context.Background(), event)
		if len(results) != 1 || !results[0].Success || results[0].Attempts != 2 {
			t.Fatalf("unexpected result: %+v", results)
		}
		if got := goodRequests.Load(); got != 1 {
			t.Fatalf("good token requests = %d, want 1 (no duplicate on retry)", got)
		}
		if got := flakyRequests.Load(); got != 2 {
			t.Fatalf("flaky token requests = %d, want 2", got)
		}
	})

	t.Run("mixed per-device outcomes aggregate clearly", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			var req apnsRelayRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, "bad request", http.StatusBadRequest)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if req.DeviceToken == "good-token" {
				_, _ = io.WriteString(w, `{"ok":true,"status_code":200,"reason":"","retryable":false,"invalid_token":false}`)
				return
			}
			_, _ = io.WriteString(w, `{"ok":false,"status_code":410,"reason":"Unregistered","retryable":false,"invalid_token":true}`)
		}))
		defer server.Close()

		notifier, err := NewAPNsNotifier(APNsConfig{
			RelayURL:     server.URL,
			DeviceTokens: []string{"good-token", "bad-token"},
		})
		if err != nil {
			t.Fatalf("NewAPNsNotifier: %v", err)
		}
		err = notifier.Notify(context.Background(), event)
		if err == nil {
			t.Fatal("expected aggregate delivery error")
		}
		var apnsErr *APNsDeliveryError
		if !errors.As(err, &apnsErr) {
			t.Fatalf("error type = %T, want *APNsDeliveryError", err)
		}
		if apnsErr.Succeeded != 1 || apnsErr.Failed != 1 || len(apnsErr.Outcomes) != 2 {
			t.Fatalf("unexpected aggregate: %+v", apnsErr)
		}
		if !apnsErr.Outcomes[0].OK || apnsErr.Outcomes[0].DeviceToken != "good-token" {
			t.Fatalf("unexpected good outcome: %+v", apnsErr.Outcomes[0])
		}
		if apnsErr.Outcomes[1].OK || !apnsErr.Outcomes[1].InvalidToken || apnsErr.Outcomes[1].Reason != "Unregistered" {
			t.Fatalf("unexpected bad outcome: %+v", apnsErr.Outcomes[1])
		}
		if apnsErr.Retryable() {
			t.Fatal("mixed permanent failure aggregate must not be retryable")
		}
		if !strings.Contains(err.Error(), "1 of 2 device deliveries failed") || !strings.Contains(err.Error(), "Unregistered") {
			t.Fatalf("aggregate error = %q", err)
		}
		if strings.Contains(err.Error(), "good-token") || strings.Contains(err.Error(), "bad-token") {
			t.Fatalf("aggregate error must not leak full device tokens: %q", err)
		}
	})
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestAPNsNotifierEndpointNormalizationAndErrors(t *testing.T) {
	var gotPath string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		http.Error(w, "relay unavailable", http.StatusServiceUnavailable)
	}))
	defer server.Close()

	notifier, err := NewAPNsNotifier(APNsConfig{
		RelayURL:     server.URL + "/v1/apns/send/",
		DeviceTokens: []string{"token"},
	})
	if err != nil {
		t.Fatalf("NewAPNsNotifier: %v", err)
	}
	err = notifier.Notify(context.Background(), Event{
		Type:             EventHeartbeatLost,
		InstanceID:       "primary",
		SilentForSeconds: 90,
		Timestamp:        testStart,
	})
	if err == nil {
		t.Fatal("expected error for HTTP 503")
	}
	if !strings.Contains(err.Error(), "503") {
		t.Fatalf("error = %v, want status 503", err)
	}
	var apnsErr *APNsDeliveryError
	if !errors.As(err, &apnsErr) || !apnsErr.Retryable() {
		t.Fatalf("HTTP 503 error should be retryable APNsDeliveryError: %#v", err)
	}
	if gotPath != "/v1/apns/send" {
		t.Fatalf("path = %q, want /v1/apns/send", gotPath)
	}

	for _, cfg := range []APNsConfig{
		{DeviceTokens: []string{"token"}},
		{RelayURL: server.URL},
		{RelayURL: "ftp://example.com", DeviceTokens: []string{"token"}},
	} {
		if _, err := NewAPNsNotifier(cfg); err == nil {
			t.Fatalf("NewAPNsNotifier(%+v) expected error", cfg)
		}
	}
}

func TestWebhookNotifierPayloads(t *testing.T) {
	var (
		mu       sync.Mutex
		captured []capturedRequest
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		captured = append(captured, capturedRequest{
			Method:      r.Method,
			Path:        r.URL.Path,
			RawQuery:    r.URL.RawQuery,
			ContentType: r.Header.Get("Content-Type"),
			AuthHeader:  r.Header.Get("Authorization"),
			Body:        body,
		})
		mu.Unlock()
		w.WriteHeader(http.StatusAccepted)
	}))
	defer server.Close()

	notifier, err := NewWebhookNotifier(WebhookConfig{
		URL:     server.URL + "/hooks/triage?source=watchdog",
		Token:   "hook-secret",
		Timeout: time.Second,
	})
	if err != nil {
		t.Fatalf("NewWebhookNotifier: %v", err)
	}
	if notifier.Name() != "webhook" {
		t.Fatalf("Name() = %q, want webhook", notifier.Name())
	}

	lost := Event{
		Type:             EventHeartbeatLost,
		InstanceID:       "primary",
		SilentForSeconds: 90,
		Timestamp:        testStart,
	}
	if err := notifier.Notify(context.Background(), lost); err != nil {
		t.Fatalf("Notify(lost): %v", err)
	}
	recovered := Event{
		Type:             EventHeartbeatRecovered,
		InstanceID:       "primary",
		SilentForSeconds: 95,
		Timestamp:        testStart.Add(95 * time.Second),
	}
	if err := notifier.Notify(context.Background(), recovered); err != nil {
		t.Fatalf("Notify(recovered): %v", err)
	}

	mu.Lock()
	requests := append([]capturedRequest(nil), captured...)
	mu.Unlock()
	if len(requests) != 2 {
		t.Fatalf("captured requests = %d, want 2", len(requests))
	}
	for i, req := range requests {
		if req.Method != http.MethodPost {
			t.Fatalf("request %d method = %s, want POST", i, req.Method)
		}
		if req.Path != "/hooks/triage" || req.RawQuery != "source=watchdog" {
			t.Fatalf("request %d target = %s?%s", i, req.Path, req.RawQuery)
		}
		if req.ContentType != "application/json" {
			t.Fatalf("request %d content-type = %q", i, req.ContentType)
		}
		if req.AuthHeader != "Bearer hook-secret" {
			t.Fatalf("request %d auth = %q, want Bearer hook-secret", i, req.AuthHeader)
		}
	}

	for i, want := range []struct {
		event     string
		silentFor float64
		timestamp string
	}{
		{"heartbeat_lost", 90, "2026-12-27T12:00:00Z"},
		{"heartbeat_recovered", 95, "2026-12-27T12:01:35Z"},
	} {
		var payload map[string]any
		if err := json.Unmarshal(requests[i].Body, &payload); err != nil {
			t.Fatalf("decode webhook payload %d: %v", i, err)
		}
		if len(payload) != 4 {
			t.Fatalf("webhook payload %d keys = %v, want exactly 4 keys", i, payload)
		}
		if payload["event"] != want.event {
			t.Fatalf("payload %d event = %v, want %s", i, payload["event"], want.event)
		}
		if payload["instance_id"] != "primary" {
			t.Fatalf("payload %d instance_id = %v", i, payload["instance_id"])
		}
		if payload["silent_for_seconds"] != want.silentFor {
			t.Fatalf("payload %d silent_for_seconds = %v, want %v", i, payload["silent_for_seconds"], want.silentFor)
		}
		if payload["timestamp"] != want.timestamp {
			t.Fatalf("payload %d timestamp = %v, want %s", i, payload["timestamp"], want.timestamp)
		}
		if _, err := time.Parse(time.RFC3339, payload["timestamp"].(string)); err != nil {
			t.Fatalf("payload %d timestamp is not RFC3339: %v", i, err)
		}
	}
}

func TestWebhookNotifierOptionalTokenAndErrors(t *testing.T) {
	var authHeader string
	status := http.StatusOK
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader = r.Header.Get("Authorization")
		w.WriteHeader(status)
		if status >= 300 {
			_, _ = w.Write([]byte("nope"))
		}
	}))
	defer server.Close()

	notifier, err := NewWebhookNotifier(WebhookConfig{URL: server.URL})
	if err != nil {
		t.Fatalf("NewWebhookNotifier: %v", err)
	}
	if err := notifier.Notify(context.Background(), Event{
		Type:             EventHeartbeatLost,
		InstanceID:       "primary",
		SilentForSeconds: 90,
		Timestamp:        testStart,
	}); err != nil {
		t.Fatalf("Notify: %v", err)
	}
	if authHeader != "" {
		t.Fatalf("Authorization header = %q, want empty when token unset", authHeader)
	}

	status = http.StatusInternalServerError
	if err := notifier.Notify(context.Background(), Event{
		Type:             EventHeartbeatLost,
		InstanceID:       "primary",
		SilentForSeconds: 90,
		Timestamp:        testStart,
	}); err == nil {
		t.Fatal("expected error for HTTP 500")
	}

	if _, err := NewWebhookNotifier(WebhookConfig{URL: "://bad"}); err == nil {
		t.Fatal("expected error for invalid webhook URL")
	}
	if _, err := NewWebhookNotifier(WebhookConfig{URL: "ftp://example.com/hook"}); err == nil {
		t.Fatal("expected error for non-http webhook URL")
	}
}

func TestParseDeviceTokens(t *testing.T) {
	got := ParseDeviceTokens(" abc123, def456 \n abc123\tghi789,,")
	want := []string{"abc123", "def456", "ghi789"}
	if len(got) != len(want) {
		t.Fatalf("tokens = %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("tokens = %v, want %v", got, want)
		}
	}
}

type funcNotifier struct {
	name string
	fn   func(ctx context.Context, event Event) error
}

func (n funcNotifier) Name() string { return n.name }
func (n funcNotifier) Notify(ctx context.Context, event Event) error {
	return n.fn(ctx, event)
}

func TestDispatcherIsolatesFailuresAndTracksRetries(t *testing.T) {
	var (
		mu      sync.Mutex
		sleeps  []time.Duration
		goodHit bool
	)
	flakyCalls := 0
	badCalls := 0
	dispatcher := NewDispatcher([]Notifier{
		funcNotifier{name: "flaky", fn: func(_ context.Context, _ Event) error {
			flakyCalls++
			if flakyCalls == 1 {
				return errors.New("transient")
			}
			return nil
		}},
		funcNotifier{name: "good", fn: func(_ context.Context, _ Event) error {
			mu.Lock()
			goodHit = true
			mu.Unlock()
			return nil
		}},
		funcNotifier{name: "bad", fn: func(_ context.Context, _ Event) error {
			badCalls++
			return errors.New("still failing")
		}},
	}, WithRetry(2, 10*time.Millisecond), WithSleepFunc(func(ctx context.Context, d time.Duration) error {
		mu.Lock()
		sleeps = append(sleeps, d)
		mu.Unlock()
		return ctx.Err()
	}))

	results := dispatcher.NotifyAll(context.Background(), Event{Type: EventHeartbeatLost, InstanceID: "primary"})
	if len(results) != 3 {
		t.Fatalf("results = %d, want 3", len(results))
	}
	if results[0].Notifier != "flaky" || !results[0].Success || results[0].Attempts != 2 {
		t.Fatalf("unexpected flaky result: %+v", results[0])
	}
	if results[1].Notifier != "good" || !results[1].Success || results[1].Attempts != 1 {
		t.Fatalf("unexpected good result: %+v", results[1])
	}
	if results[2].Notifier != "bad" || results[2].Success || results[2].Attempts != 3 || results[2].Err == nil {
		t.Fatalf("unexpected bad result: %+v", results[2])
	}
	if flakyCalls != 2 || badCalls != 3 {
		t.Fatalf("calls flaky=%d bad=%d, want 2 and 3", flakyCalls, badCalls)
	}
	mu.Lock()
	gotSleeps := len(sleeps)
	gotGoodHit := goodHit
	mu.Unlock()
	if gotSleeps != 3 || !gotGoodHit {
		t.Fatalf("sleeps=%d goodHit=%v, want 3 and true", gotSleeps, gotGoodHit)
	}

	stats := dispatcher.Stats()
	// Sorted by name: bad, flaky, good.
	if stats[0].Name != "bad" || stats[0].Attempts != 3 || stats[0].Retries != 2 || stats[0].Failures != 1 || stats[0].ConsecutiveFailures != 1 {
		t.Fatalf("unexpected bad stats: %+v", stats[0])
	}
	if stats[1].Name != "flaky" || stats[1].Attempts != 2 || stats[1].Retries != 1 || stats[1].Successes != 1 || stats[1].Failures != 0 {
		t.Fatalf("unexpected flaky stats: %+v", stats[1])
	}
	if stats[2].Name != "good" || stats[2].Attempts != 1 || stats[2].Retries != 0 || stats[2].Successes != 1 || stats[2].Failures != 0 {
		t.Fatalf("unexpected good stats: %+v", stats[2])
	}
}

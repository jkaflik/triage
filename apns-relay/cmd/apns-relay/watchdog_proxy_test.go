package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

func marshalWatchdogProxyRequest(t *testing.T, url, authToken string, payload any) string {
	t.Helper()
	body, err := json.Marshal(map[string]any{
		"url":        url,
		"auth_token": authToken,
		"payload":    payload,
	})
	if err != nil {
		t.Fatalf("marshal watchdog proxy request: %v", err)
	}
	return string(body)
}

func decodeWatchdogProxyResponse(t *testing.T, body []byte) watchdogHeartbeatResponse {
	t.Helper()
	var resp watchdogHeartbeatResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatalf("decode watchdog proxy response: %v", err)
	}
	return resp
}

func TestWatchdogHeartbeatProxyRequiresAuth(t *testing.T) {
	handler := newHandler(serverConfig{AuthToken: "relay-secret"})
	body := `{"url":"https://watchdog.example.com/v1/heartbeat","payload":{"instance_id":"primary"}}`

	for _, tc := range []struct {
		name  string
		token string
	}{
		{name: "missing", token: ""},
		{name: "wrong", token: "wrong-secret"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := doRequest(handler, http.MethodPost, "/v1/watchdog/heartbeat", tc.token, body)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("expected 401, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			if strings.Contains(rec.Body.String(), "relay-secret") {
				t.Fatalf("auth error leaked relay token: %s", rec.Body.String())
			}
		})
	}
}

func TestWatchdogHeartbeatProxyForwardsRequest(t *testing.T) {
	type capturedRequest struct {
		method        string
		path          string
		contentType   string
		accept        string
		authorization string
		body          []byte
	}
	var (
		mu       sync.Mutex
		captured []capturedRequest
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		captured = append(captured, capturedRequest{
			method:        r.Method,
			path:          r.URL.Path,
			contentType:   r.Header.Get("Content-Type"),
			accept:        r.Header.Get("Accept"),
			authorization: r.Header.Get("Authorization"),
			body:          body,
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"status":"ok","upstream_detail":"DO_NOT_ECHO"}`)
	}))
	defer upstream.Close()

	handler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		AllowInsecureHTTPForTesting: true,
	})
	payload := map[string]any{
		"instance_id":        "primary",
		"sent_at_unix":       int64(1_767_200_000),
		"active_incidents":   0,
		"apns_device_tokens": []string{"device-token-a", "device-token-b"},
	}

	reqBody := marshalWatchdogProxyRequest(t, upstream.URL+"/v1/heartbeat", "watchdog-secret-token", payload)
	rec := doRequest(handler, http.MethodPost, "/v1/watchdog/heartbeat", "relay-secret", reqBody)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
		t.Fatalf("Content-Type = %q, want application/json", ct)
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	if strings.Contains(rec.Body.String(), "watchdog-secret-token") ||
		strings.Contains(rec.Body.String(), "DO_NOT_ECHO") {
		t.Fatalf("response leaked token or upstream body: %s", rec.Body.String())
	}
	resp := decodeWatchdogProxyResponse(t, rec.Body.Bytes())
	if !resp.OK || resp.StatusCode != http.StatusOK || resp.Reason != "" {
		t.Fatalf("unexpected proxy response: %+v", resp)
	}

	mu.Lock()
	got := append([]capturedRequest(nil), captured...)
	mu.Unlock()
	if len(got) != 1 {
		t.Fatalf("upstream request count = %d, want 1", len(got))
	}
	if got[0].method != http.MethodPost || got[0].path != "/v1/heartbeat" {
		t.Fatalf("unexpected upstream request: %s %s", got[0].method, got[0].path)
	}
	if got[0].contentType != "application/json" {
		t.Fatalf("upstream Content-Type = %q, want application/json", got[0].contentType)
	}
	if got[0].accept != "application/json" {
		t.Fatalf("upstream Accept = %q, want application/json", got[0].accept)
	}
	if got[0].authorization != "Bearer watchdog-secret-token" {
		t.Fatalf("upstream Authorization = %q", got[0].authorization)
	}
	var forwarded map[string]any
	if err := json.Unmarshal(got[0].body, &forwarded); err != nil {
		t.Fatalf("decode forwarded payload: %v", err)
	}
	if forwarded["instance_id"] != "primary" || forwarded["sent_at_unix"] != float64(1_767_200_000) ||
		forwarded["active_incidents"] != float64(0) {
		t.Fatalf("unexpected forwarded payload: %v", forwarded)
	}
	tokens, ok := forwarded["apns_device_tokens"].([]any)
	if !ok || len(tokens) != 2 || tokens[0] != "device-token-a" || tokens[1] != "device-token-b" {
		t.Fatalf("unexpected forwarded device tokens: %v", forwarded["apns_device_tokens"])
	}

	// Without auth_token the upstream request must not include Authorization.
	reqBody = marshalWatchdogProxyRequest(t, upstream.URL+"/v1/heartbeat", "", payload)
	rec = doRequest(handler, http.MethodPost, "/v1/watchdog/heartbeat", "relay-secret", reqBody)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 without auth_token, got %d: %s", rec.Code, rec.Body.String())
	}
	mu.Lock()
	got = append([]capturedRequest(nil), captured...)
	mu.Unlock()
	if len(got) != 2 {
		t.Fatalf("upstream request count = %d, want 2", len(got))
	}
	if got[1].authorization != "" {
		t.Fatalf("expected no Authorization header, got %q", got[1].authorization)
	}
}

func TestWatchdogHeartbeatProxyRejectsInvalidTargets(t *testing.T) {
	var upstreamCalls atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	// Production default: insecure HTTP must be rejected.
	handler := newHandler(serverConfig{AuthToken: "relay-secret"})
	payload := map[string]any{"instance_id": "primary", "sent_at_unix": 1_767_200_000, "active_incidents": 0}

	cases := []struct {
		name string
		url  string
	}{
		{name: "plain http", url: upstream.URL + "/v1/heartbeat"},
		{name: "ftp scheme", url: "ftp://watchdog.example.com/v1/heartbeat"},
		{name: "missing url", url: ""},
		{name: "malformed url", url: "https://%"},
		{name: "userinfo rejected", url: "https://user:pass@watchdog.example.com/v1/heartbeat"},
		{name: "wrong path", url: "https://watchdog.example.com/v1/messages"},
		{name: "path suffix mismatch", url: "https://watchdog.example.com/v1/heartbeat-extra"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reqBody := marshalWatchdogProxyRequest(t, tc.url, "watchdog-secret-token", payload)
			rec := doRequest(handler, http.MethodPost, "/v1/watchdog/heartbeat", "relay-secret", reqBody)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			if strings.Contains(rec.Body.String(), "watchdog-secret-token") {
				t.Fatalf("error response leaked auth_token: %s", rec.Body.String())
			}
			resp := decodeWatchdogProxyResponse(t, rec.Body.Bytes())
			if resp.OK || resp.StatusCode != http.StatusBadRequest || resp.Reason == "" {
				t.Fatalf("unexpected validation response: %+v", resp)
			}
		})
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("rejected targets must not be called, got %d calls", upstreamCalls.Load())
	}
}

func TestWatchdogHeartbeatProxyRefusesRedirects(t *testing.T) {
	var attackerCalls atomic.Int64
	attacker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		attackerCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer attacker.Close()

	var redirectorCalls atomic.Int64
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectorCalls.Add(1)
		http.Redirect(w, r, attacker.URL+"/v1/heartbeat", http.StatusTemporaryRedirect)
	}))
	defer redirector.Close()

	handler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		AllowInsecureHTTPForTesting: true,
	})
	reqBody := marshalWatchdogProxyRequest(t, redirector.URL+"/v1/heartbeat", "watchdog-secret-token", map[string]any{
		"instance_id": "primary",
	})
	rec := doRequest(handler, http.MethodPost, "/v1/watchdog/heartbeat", "relay-secret", reqBody)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 for refused redirect, got %d: %s", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	if attackerCalls.Load() != 0 {
		t.Fatalf("redirect target received %d requests, want 0", attackerCalls.Load())
	}
	if redirectorCalls.Load() != 1 {
		t.Fatalf("original server received %d requests, want 1", redirectorCalls.Load())
	}
	if strings.Contains(rec.Body.String(), "watchdog-secret-token") {
		t.Fatalf("redirect response leaked auth_token: %s", rec.Body.String())
	}
	resp := decodeWatchdogProxyResponse(t, rec.Body.Bytes())
	if resp.OK || resp.StatusCode != http.StatusBadGateway || resp.Reason == "" {
		t.Fatalf("unexpected redirect response: %+v", resp)
	}
}

func TestWatchdogHeartbeatProxyHandlesUpstreamFailures(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
	}{
		{name: "unauthorized", status: http.StatusUnauthorized, body: `{"error":"UPSTREAM_SECRET_DETAIL"}`},
		{name: "server error", status: http.StatusInternalServerError, body: `UPSTREAM_SECRET_DETAIL stack trace`},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer upstream.Close()

			handler := newHandler(serverConfig{
				AuthToken:                   "relay-secret",
				AllowInsecureHTTPForTesting: true,
			})
			reqBody := marshalWatchdogProxyRequest(t, upstream.URL+"/v1/heartbeat", "watchdog-secret-token", map[string]any{
				"instance_id": "primary",
			})
			rec := doRequest(handler, http.MethodPost, "/v1/watchdog/heartbeat", "relay-secret", reqBody)
			if rec.Code != http.StatusBadGateway {
				t.Fatalf("expected 502, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			raw := rec.Body.String()
			for _, secret := range []string{"watchdog-secret-token", "UPSTREAM_SECRET_DETAIL"} {
				if strings.Contains(raw, secret) {
					t.Fatalf("response leaked %q: %s", secret, raw)
				}
			}
			resp := decodeWatchdogProxyResponse(t, rec.Body.Bytes())
			if resp.OK || resp.StatusCode != http.StatusBadGateway || resp.Reason == "" {
				t.Fatalf("unexpected upstream failure response: %+v", resp)
			}
		})
	}

	t.Run("unreachable upstream", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		closedURL := upstream.URL + "/v1/heartbeat"
		upstream.Close()

		handler := newHandler(serverConfig{
			AuthToken:                   "relay-secret",
			AllowInsecureHTTPForTesting: true,
		})
		reqBody := marshalWatchdogProxyRequest(t, closedURL, "watchdog-secret-token", map[string]any{
			"instance_id": "primary",
		})
		rec := doRequest(handler, http.MethodPost, "/v1/watchdog/heartbeat", "relay-secret", reqBody)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("expected 502 for unreachable upstream, got %d: %s", rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("Cache-Control = %q, want no-store", cc)
		}
		if strings.Contains(rec.Body.String(), "watchdog-secret-token") {
			t.Fatalf("unreachable response leaked auth_token: %s", rec.Body.String())
		}
		resp := decodeWatchdogProxyResponse(t, rec.Body.Bytes())
		if resp.OK || resp.StatusCode != http.StatusBadGateway || resp.Reason == "" {
			t.Fatalf("unexpected unreachable response: %+v", resp)
		}
	})
}

func TestWatchdogHeartbeatProxyValidatesPayload(t *testing.T) {
	var upstreamCalls atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	handler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		AllowInsecureHTTPForTesting: true,
	})
	bodyCases := []struct {
		name string
		body string
	}{
		{name: "invalid outer json", body: `{"url":`},
		{name: "missing payload", body: fmt.Sprintf(`{"url":%q}`, upstream.URL+"/v1/heartbeat")},
		{name: "null payload", body: fmt.Sprintf(`{"url":%q,"payload":null}`, upstream.URL+"/v1/heartbeat")},
		{name: "array payload", body: fmt.Sprintf(`{"url":%q,"payload":[1,2]}`, upstream.URL+"/v1/heartbeat")},
		{name: "string payload", body: fmt.Sprintf(`{"url":%q,"payload":"value"}`, upstream.URL+"/v1/heartbeat")},
		{name: "number payload", body: fmt.Sprintf(`{"url":%q,"payload":42}`, upstream.URL+"/v1/heartbeat")},
	}
	for _, tc := range bodyCases {
		t.Run(tc.name, func(t *testing.T) {
			rec := doRequest(handler, http.MethodPost, "/v1/watchdog/heartbeat", "relay-secret", tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			resp := decodeWatchdogProxyResponse(t, rec.Body.Bytes())
			if resp.OK || resp.StatusCode != http.StatusBadRequest || resp.Reason == "" {
				t.Fatalf("unexpected payload validation response: %+v", resp)
			}
		})
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("invalid payloads must not reach upstream, got %d calls", upstreamCalls.Load())
	}

	t.Run("body size limit", func(t *testing.T) {
		oversized := fmt.Sprintf(`{"url":%q,"payload":{"padding":"%s"}}`,
			upstream.URL+"/v1/heartbeat", strings.Repeat("a", maxRequestBodyBytes+1))
		rec := doRequest(handler, http.MethodPost, "/v1/watchdog/heartbeat", "relay-secret", oversized)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413, got %d: %s", rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("Cache-Control = %q, want no-store", cc)
		}
		resp := decodeWatchdogProxyResponse(t, rec.Body.Bytes())
		if resp.OK || resp.StatusCode != http.StatusRequestEntityTooLarge || resp.Reason == "" {
			t.Fatalf("unexpected size limit response: %+v", resp)
		}
		if upstreamCalls.Load() != 0 {
			t.Fatalf("oversized requests must not reach upstream, got %d calls", upstreamCalls.Load())
		}
	})

	t.Run("method not allowed", func(t *testing.T) {
		rec := doRequest(handler, http.MethodGet, "/v1/watchdog/heartbeat", "", "")
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("expected 405, got %d", rec.Code)
		}
	})
}

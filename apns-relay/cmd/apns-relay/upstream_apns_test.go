package main

import (
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jkaflik/triage/apns-relay/internal/apns"
)

const validUpstreamAPNSRequestBody = `{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"Hello from Triage"}`

func newTestUpstreamAPNSHandler(t *testing.T, upstreamURL, upstreamToken string, allowInsecureHTTP bool) http.Handler {
	t.Helper()
	handler, err := buildHandler(appConfig{
		AuthToken: "relay-secret",
		APNS: apnsEnvConfig{
			Enabled:                     true,
			UpstreamURL:                 upstreamURL,
			UpstreamToken:               upstreamToken,
			AllowInsecureHTTPForTesting: allowInsecureHTTP,
		},
	})
	if err != nil {
		t.Fatalf("build handler with upstream APNs relay: %v", err)
	}
	return handler
}

func TestAPNSUpstreamConfigValidation(t *testing.T) {
	t.Run("valid https upstream enables APNs", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("APNS_UPSTREAM_RELAY_URL", "https://push.example.com")
		cfg, err := loadAppConfigFromEnv()
		if err != nil {
			t.Fatalf("load config: %v", err)
		}
		if !cfg.APNS.Enabled || cfg.APNS.UpstreamURL != "https://push.example.com" || cfg.APNS.UpstreamToken != "" {
			t.Fatalf("unexpected upstream APNs config: %+v", cfg.APNS)
		}
		handler, err := buildHandler(cfg)
		if err != nil {
			t.Fatalf("build handler: %v", err)
		}
		rec := doRequest(handler, http.MethodGet, "/healthz", "", "")
		var health healthResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
			t.Fatalf("decode health: %v", err)
		}
		if !health.APNSConfigured {
			t.Fatalf("expected apns_configured true, got %+v", health)
		}
	})

	t.Run("upstream token parsed", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("APNS_UPSTREAM_RELAY_URL", "https://push.example.com")
		t.Setenv("APNS_UPSTREAM_RELAY_TOKEN", "worker-token")
		cfg, err := loadAppConfigFromEnv()
		if err != nil {
			t.Fatalf("load config: %v", err)
		}
		if !cfg.APNS.Enabled || cfg.APNS.UpstreamURL != "https://push.example.com" || cfg.APNS.UpstreamToken != "worker-token" {
			t.Fatalf("unexpected upstream APNs config: %+v", cfg.APNS)
		}
		if _, err := buildHandler(cfg); err != nil {
			t.Fatalf("build handler: %v", err)
		}
	})

	t.Run("normalizes trailing slash and send endpoint suffix", func(t *testing.T) {
		cases := []struct {
			raw  string
			want string
		}{
			{raw: "https://push.example.com/", want: "https://push.example.com"},
			{raw: "https://push.example.com/v1/apns/send", want: "https://push.example.com/v1/apns/send"},
			{raw: "https://push.example.com/v1/apns/send/", want: "https://push.example.com/v1/apns/send"},
			{raw: "https://push.example.com/prefix/", want: "https://push.example.com/prefix"},
			{raw: "https://push.example.com/prefix/v1/apns/send/", want: "https://push.example.com/prefix/v1/apns/send"},
		}
		for _, tc := range cases {
			t.Run(tc.raw, func(t *testing.T) {
				clearRelayEnv(t)
				t.Setenv("APNS_UPSTREAM_RELAY_URL", tc.raw)
				cfg, err := loadAppConfigFromEnv()
				if err != nil {
					t.Fatalf("load config: %v", err)
				}
				if cfg.APNS.UpstreamURL != tc.want {
					t.Fatalf("UpstreamURL = %q, want %q", cfg.APNS.UpstreamURL, tc.want)
				}
			})
		}
	})

	t.Run("conflict with local p8 credentials rejected", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("APNS_KEY_PATH", writeTestAPNSKeyFile(t))
		t.Setenv("APNS_KEY_ID", "TESTKEY")
		t.Setenv("APNS_TEAM_ID", "TESTTEAM")
		t.Setenv("APNS_BUNDLE_ID", "com.example.triage")
		t.Setenv("APNS_UPSTREAM_RELAY_URL", "https://push.example.com")
		_, err := loadAppConfigFromEnv()
		if err == nil {
			t.Fatal("expected conflict error between direct APNs and upstream relay")
		}
		if !strings.Contains(err.Error(), "cannot configure both direct APNs credentials and APNS_UPSTREAM_RELAY_URL") {
			t.Fatalf("unexpected conflict error: %v", err)
		}
	})

	t.Run("token without url rejected", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("APNS_UPSTREAM_RELAY_TOKEN", "synthetic-upstream-token")
		_, err := loadAppConfigFromEnv()
		if err == nil {
			t.Fatal("expected token-without-url error")
		}
		if !strings.Contains(err.Error(), "APNS_UPSTREAM_RELAY_URL") || !strings.Contains(err.Error(), "APNS_UPSTREAM_RELAY_TOKEN") {
			t.Fatalf("unexpected token error: %v", err)
		}
		if strings.Contains(err.Error(), "synthetic-upstream-token") {
			t.Fatalf("config error leaked upstream token: %v", err)
		}
	})

	t.Run("invalid URLs rejected", func(t *testing.T) {
		invalidURLs := []string{
			"http://push.example.com",
			"http://127.0.0.1:8080",
			"https://127.0.0.1",
			"https://[::1]",
			"https://localhost",
			"https://169.254.169.254",
			"https://[fe80::1]",
			"https://0.0.0.0",
			"https://[::]",
			"https://224.0.0.1",
			"https://user:pass@push.example.com",
			"https://push.example.com?foo=bar",
			"https://push.example.com/v1/apns/send#frag",
			"ftp://push.example.com",
		}
		for _, raw := range invalidURLs {
			t.Run(raw, func(t *testing.T) {
				clearRelayEnv(t)
				t.Setenv("APNS_UPSTREAM_RELAY_URL", raw)
				_, err := loadAppConfigFromEnv()
				if err == nil {
					t.Fatalf("expected error for invalid upstream URL %q", raw)
				}
				if strings.Contains(err.Error(), "pass") {
					t.Fatalf("config error leaked userinfo: %v", err)
				}
			})
		}
	})

	t.Run("test-only loopback http allowed by buildHandler", func(t *testing.T) {
		handler, err := buildHandler(appConfig{
			AuthToken: "relay-secret",
			APNS: apnsEnvConfig{
				Enabled:                     true,
				UpstreamURL:                 "http://127.0.0.1:8080",
				AllowInsecureHTTPForTesting: true,
			},
		})
		if err != nil {
			t.Fatalf("build handler with loopback http test override: %v", err)
		}
		rec := doRequest(handler, http.MethodGet, "/healthz", "", "")
		var health healthResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
			t.Fatalf("decode health: %v", err)
		}
		if !health.APNSConfigured {
			t.Fatalf("expected apns_configured true, got %+v", health)
		}
	})

	t.Run("test-only override still rejects non-loopback http and metadata", func(t *testing.T) {
		for _, raw := range []string{"http://example.com", "http://169.254.169.254", "https://169.254.169.254"} {
			t.Run(raw, func(t *testing.T) {
				_, err := buildHandler(appConfig{
					APNS: apnsEnvConfig{
						Enabled:                     true,
						UpstreamURL:                 raw,
						AllowInsecureHTTPForTesting: true,
					},
				})
				if err == nil {
					t.Fatalf("expected error for %q with test override", raw)
				}
			})
		}
	})

	t.Run("production buildHandler rejects loopback http", func(t *testing.T) {
		_, err := buildHandler(appConfig{
			APNS: apnsEnvConfig{
				Enabled:     true,
				UpstreamURL: "http://127.0.0.1:8080",
			},
		})
		if err == nil {
			t.Fatal("expected production loopback http rejection")
		}
	})
}

func TestAPNSUpstreamForwarding(t *testing.T) {
	type capturedUpstreamRequest struct {
		method        string
		path          string
		contentType   string
		authorization string
		body          string
	}

	newCaptureServer := func(t *testing.T, handler http.HandlerFunc) (*httptest.Server, func() []capturedUpstreamRequest) {
		t.Helper()
		var (
			mu       sync.Mutex
			captured []capturedUpstreamRequest
		)
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			body, _ := io.ReadAll(r.Body)
			mu.Lock()
			captured = append(captured, capturedUpstreamRequest{
				method:        r.Method,
				path:          r.URL.Path,
				contentType:   r.Header.Get("Content-Type"),
				authorization: r.Header.Get("Authorization"),
				body:          string(body),
			})
			mu.Unlock()
			handler(w, r)
		}))
		t.Cleanup(server.Close)
		return server, func() []capturedUpstreamRequest {
			mu.Lock()
			defer mu.Unlock()
			return append([]capturedUpstreamRequest(nil), captured...)
		}
	}

	writeResult := func(w http.ResponseWriter, status int, result apns.SendResult) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(result)
	}

	t.Run("happy path with bearer token", func(t *testing.T) {
		upstream, captured := newCaptureServer(t, func(w http.ResponseWriter, _ *http.Request) {
			writeResult(w, http.StatusOK, apns.SendResult{
				OK:         true,
				StatusCode: http.StatusOK,
				ApnsID:     "apns-id-123",
			})
		})
		handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)

		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", validUpstreamAPNSRequestBody)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "upstream-secret-token") {
			t.Fatalf("response leaked upstream token: %s", rec.Body.String())
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode send result: %v", err)
		}
		if !result.OK || result.StatusCode != http.StatusOK || result.ApnsID != "apns-id-123" {
			t.Fatalf("unexpected send result: %+v", result)
		}

		got := captured()
		if len(got) != 1 {
			t.Fatalf("upstream request count = %d, want 1", len(got))
		}
		if got[0].method != http.MethodPost || got[0].path != "/v1/apns/send" {
			t.Fatalf("unexpected upstream request: %s %s", got[0].method, got[0].path)
		}
		if got[0].contentType != "application/json" {
			t.Fatalf("upstream Content-Type = %q, want application/json", got[0].contentType)
		}
		if got[0].authorization != "Bearer upstream-secret-token" {
			t.Fatalf("upstream Authorization = %q", got[0].authorization)
		}
		if got[0].body != validUpstreamAPNSRequestBody {
			t.Fatalf("upstream body = %q, want %q", got[0].body, validUpstreamAPNSRequestBody)
		}
	})

	t.Run("happy path without upstream token", func(t *testing.T) {
		upstream, captured := newCaptureServer(t, func(w http.ResponseWriter, _ *http.Request) {
			writeResult(w, http.StatusOK, apns.SendResult{
				OK:         true,
				StatusCode: http.StatusOK,
				ApnsID:     "apns-id-no-token",
			})
		})
		handler := newTestUpstreamAPNSHandler(t, upstream.URL, "", true)

		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", validUpstreamAPNSRequestBody)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode send result: %v", err)
		}
		if !result.OK || result.ApnsID != "apns-id-no-token" {
			t.Fatalf("unexpected send result: %+v", result)
		}
		got := captured()
		if len(got) != 1 || got[0].authorization != "" {
			t.Fatalf("expected one upstream request without Authorization, got %+v", got)
		}
	})

	t.Run("endpoint path normalization avoids doubling", func(t *testing.T) {
		cases := []struct {
			name     string
			baseURL  func(string) string
			wantPath string
		}{
			{name: "trailing slash", baseURL: func(u string) string { return u + "/" }, wantPath: "/v1/apns/send"},
			{name: "already send endpoint", baseURL: func(u string) string { return u + "/v1/apns/send" }, wantPath: "/v1/apns/send"},
			{name: "already send endpoint trailing slash", baseURL: func(u string) string { return u + "/v1/apns/send/" }, wantPath: "/v1/apns/send"},
			{name: "base path prefix", baseURL: func(u string) string { return u + "/prefix/" }, wantPath: "/prefix/v1/apns/send"},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				upstream, captured := newCaptureServer(t, func(w http.ResponseWriter, _ *http.Request) {
					writeResult(w, http.StatusOK, apns.SendResult{OK: true, StatusCode: http.StatusOK, ApnsID: "ok"})
				})
				handler := newTestUpstreamAPNSHandler(t, tc.baseURL(upstream.URL), "", true)
				rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", validUpstreamAPNSRequestBody)
				if rec.Code != http.StatusOK {
					t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
				}
				got := captured()
				if len(got) != 1 || got[0].path != tc.wantPath {
					t.Fatalf("upstream paths = %+v, want single %q", got, tc.wantPath)
				}
			})
		}
	})

	t.Run("local media firewall blocks image_url before upstream", func(t *testing.T) {
		var upstreamCalls atomic.Int64
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			upstreamCalls.Add(1)
			writeResult(w, http.StatusOK, apns.SendResult{OK: true, StatusCode: http.StatusOK})
		}))
		defer upstream.Close()
		handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)

		mediaBodies := []string{
			`{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"Hello","image_url":"https://example.com/camera.png"}`,
			`{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"https://example.com/camera.png"}`,
			`{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"//192.0.2.10/cam"}`,
			`{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"Check 192.0.2.10:8554/live"}`,
			`{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"Camera at 192.0.2.10"}`,
			`{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"Check [2001:db8::1]/snap"}`,
			`{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"Camera at 2001:db8::1"}`,
			`{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"Hello","https://example.com/x":"1"}`,
			`{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"Hello","content_state":{"snapshot":"data:image/png;base64,AAAA"}}`,
			`{"device_token":"tok-1","push_type":"liveactivity","event":"start","attributes_type":"TriageIncidentAttributes","attributes":{"incident_id":"inc_1","unsupported_extra":"secret"}}`,
		}
		for _, body := range mediaBodies {
			rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400 for media payload, got %d: %s", rec.Code, rec.Body.String())
			}
			var result apns.SendResult
			if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
				t.Fatalf("decode bad request result: %v", err)
			}
			if result.OK || result.StatusCode != http.StatusBadRequest || result.Reason == "" {
				t.Fatalf("unexpected media firewall result: %+v", result)
			}
		}
		if upstreamCalls.Load() != 0 {
			t.Fatalf("forbidden media payloads reached upstream %d times", upstreamCalls.Load())
		}
	})

	t.Run("strips unknown extra fields before forwarding upstream", func(t *testing.T) {
		upstream, captured := newCaptureServer(t, func(w http.ResponseWriter, _ *http.Request) {
			writeResult(w, http.StatusOK, apns.SendResult{OK: true, StatusCode: http.StatusOK, ApnsID: "clean-id"})
		})
		handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)

		bodyWithExtra := `{"device_token":"tok-1","push_type":"alert","title":"Alert","body":"Hello","unmodeled_field":"should-not-leave-lan"}`
		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", bodyWithExtra)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		got := captured()
		if len(got) != 1 {
			t.Fatalf("expected 1 upstream call, got %d", len(got))
		}
		if strings.Contains(string(got[0].body), "unmodeled_field") || strings.Contains(string(got[0].body), "should-not-leave-lan") {
			t.Fatalf("unmodeled extra field leaked upstream: %s", string(got[0].body))
		}
	})

	t.Run("preserves empty liveactivity start attributes map when forwarding", func(t *testing.T) {
		upstream, captured := newCaptureServer(t, func(w http.ResponseWriter, _ *http.Request) {
			writeResult(w, http.StatusOK, apns.SendResult{OK: true, StatusCode: http.StatusOK, ApnsID: "live-start-id"})
		})
		handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)

		liveStartBody := `{"device_token":"tok-1","push_type":"liveactivity","event":"start","attributes_type":"TriageIncidentAttributes","attributes":{},"content_state":{"status":"triggered"}}`
		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", liveStartBody)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		got := captured()
		if len(got) != 1 {
			t.Fatalf("expected 1 upstream call, got %d", len(got))
		}
		var forwarded map[string]any
		if err := json.Unmarshal([]byte(got[0].body), &forwarded); err != nil {
			t.Fatalf("decode forwarded body: %v", err)
		}
		attrs, exists := forwarded["attributes"]
		if !exists || attrs == nil {
			t.Fatalf("expected empty attributes map to be preserved, got %s", string(got[0].body))
		}
	})

	t.Run("relays legitimate status_code 0 transport error from upstream", func(t *testing.T) {
		upstream, _ := newCaptureServer(t, func(w http.ResponseWriter, _ *http.Request) {
			writeResult(w, http.StatusBadGateway, apns.SendResult{
				OK:           false,
				StatusCode:   0,
				ApnsID:       "",
				Reason:       "UpstreamTimeout",
				Retryable:    true,
				InvalidToken: false,
			})
		})
		handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)
		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", validUpstreamAPNSRequestBody)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("expected 502, got %d: %s", rec.Code, rec.Body.String())
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode send result: %v", err)
		}
		if result.OK || result.StatusCode != 0 || result.Reason != "UpstreamTimeout" || !result.Retryable || result.InvalidToken {
			t.Fatalf("unexpected transport error relay result: %+v", result)
		}
	})

	t.Run("rejects incomplete, contradictory, oversized, or unverified invalid_token upstream responses", func(t *testing.T) {
		badCases := []struct {
			name   string
			status int
			body   string
		}{
			{name: "missing status_code", status: http.StatusOK, body: `{"ok":true}`},
			{name: "incomplete SendResult missing required fields", status: http.StatusOK, body: `{"ok":true,"status_code":200}`},
			{name: "contradictory ok with invalid_token", status: http.StatusOK, body: `{"ok":true,"status_code":200,"apns_id":"","reason":"","retryable":false,"invalid_token":true}`},
			{name: "contradictory ok with 500", status: http.StatusInternalServerError, body: `{"ok":true,"status_code":200,"apns_id":"","reason":"","retryable":false,"invalid_token":false}`},
			{name: "contradictory invalid_token with retryable", status: http.StatusGone, body: `{"ok":false,"status_code":410,"apns_id":"","reason":"Unregistered","retryable":true,"invalid_token":true}`},
			{name: "forged invalid_token with unrecognized reason", status: http.StatusGone, body: `{"ok":false,"status_code":410,"apns_id":"","reason":"BogusReason","retryable":false,"invalid_token":true}`},
			{name: "forged invalid_token with empty reason", status: http.StatusGone, body: `{"ok":false,"status_code":410,"apns_id":"","reason":"","retryable":false,"invalid_token":true}`},
			{name: "oversized response", status: http.StatusOK, body: `{"ok":true,"status_code":200,"apns_id":"` + strings.Repeat("a", upstreamAPNSResponseBodyLimit+64) + `","reason":"","retryable":false,"invalid_token":false}`},
		}
		for _, tc := range badCases {
			t.Run(tc.name, func(t *testing.T) {
				upstream, _ := newCaptureServer(t, func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.status)
					_, _ = io.WriteString(w, tc.body)
				})
				handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)
				rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", validUpstreamAPNSRequestBody)
				if rec.Code != http.StatusBadGateway {
					t.Fatalf("expected 502, got %d: %s", rec.Code, rec.Body.String())
				}
				var result apns.SendResult
				if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
					t.Fatalf("decode send result: %v", err)
				}
				if result.OK || result.InvalidToken || result.Reason != "UpstreamRelayError" || !result.Retryable {
					t.Fatalf("expected sanitized 502 UpstreamRelayError with invalid_token=false, got %+v", result)
				}
			})
		}
	})

	t.Run("upstream 429 relayed faithfully", func(t *testing.T) {
		upstream, _ := newCaptureServer(t, func(w http.ResponseWriter, _ *http.Request) {
			writeResult(w, http.StatusTooManyRequests, apns.SendResult{
				OK:           false,
				StatusCode:   http.StatusTooManyRequests,
				Reason:       "TooManyRequests",
				Retryable:    true,
				InvalidToken: false,
			})
		})
		handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)

		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", validUpstreamAPNSRequestBody)
		if rec.Code != http.StatusTooManyRequests {
			t.Fatalf("expected 429, got %d: %s", rec.Code, rec.Body.String())
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode send result: %v", err)
		}
		if result.OK || result.StatusCode != http.StatusTooManyRequests || result.Reason != "TooManyRequests" ||
			!result.Retryable || result.InvalidToken {
			t.Fatalf("unexpected 429 relay result: %+v", result)
		}
	})

	t.Run("upstream 410 relayed faithfully", func(t *testing.T) {
		upstream, _ := newCaptureServer(t, func(w http.ResponseWriter, _ *http.Request) {
			writeResult(w, http.StatusGone, apns.SendResult{
				OK:           false,
				StatusCode:   http.StatusGone,
				Reason:       "Unregistered",
				Retryable:    false,
				InvalidToken: true,
			})
		})
		handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)

		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", validUpstreamAPNSRequestBody)
		if rec.Code != http.StatusGone {
			t.Fatalf("expected 410, got %d: %s", rec.Code, rec.Body.String())
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode send result: %v", err)
		}
		if result.OK || result.StatusCode != http.StatusGone || result.Reason != "Unregistered" ||
			result.Retryable || !result.InvalidToken {
			t.Fatalf("unexpected 410 relay result: %+v", result)
		}
	})

	t.Run("upstream 302 redirect refused", func(t *testing.T) {
		var attackerCalls atomic.Int64
		attacker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			attackerCalls.Add(1)
			writeResult(w, http.StatusOK, apns.SendResult{OK: true, StatusCode: http.StatusOK})
		}))
		defer attacker.Close()

		var redirectorCalls atomic.Int64
		upstream, _ := newCaptureServer(t, func(w http.ResponseWriter, r *http.Request) {
			redirectorCalls.Add(1)
			http.Redirect(w, r, attacker.URL+"/steal", http.StatusFound)
		})
		handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)

		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", validUpstreamAPNSRequestBody)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("expected 502 for refused redirect, got %d: %s", rec.Code, rec.Body.String())
		}
		if attackerCalls.Load() != 0 {
			t.Fatalf("redirect target received %d requests, want 0", attackerCalls.Load())
		}
		if redirectorCalls.Load() != 1 {
			t.Fatalf("original upstream received %d requests, want 1", redirectorCalls.Load())
		}
		if strings.Contains(rec.Body.String(), "upstream-secret-token") {
			t.Fatalf("redirect response leaked upstream token: %s", rec.Body.String())
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode send result: %v", err)
		}
		if result.OK || result.StatusCode != http.StatusBadGateway || result.Reason != "UpstreamRelayError" || !result.Retryable {
			t.Fatalf("unexpected redirect refusal result: %+v", result)
		}
	})

	t.Run("upstream non-JSON response returns sanitized 502", func(t *testing.T) {
		bodies := []string{
			`UPSTREAM_RAW_SECRET_BODY`,
			`{"error":"UPSTREAM_RAW_SECRET_BODY"}`,
		}
		for _, rawBody := range bodies {
			t.Run(rawBody, func(t *testing.T) {
				upstream, _ := newCaptureServer(t, func(w http.ResponseWriter, _ *http.Request) {
					w.WriteHeader(http.StatusOK)
					_, _ = io.WriteString(w, rawBody)
				})
				handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)

				rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", validUpstreamAPNSRequestBody)
				if rec.Code != http.StatusBadGateway {
					t.Fatalf("expected 502, got %d: %s", rec.Code, rec.Body.String())
				}
				if strings.Contains(rec.Body.String(), "UPSTREAM_RAW_SECRET_BODY") ||
					strings.Contains(rec.Body.String(), "upstream-secret-token") {
					t.Fatalf("response leaked raw upstream content: %s", rec.Body.String())
				}
				var result apns.SendResult
				if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
					t.Fatalf("decode send result: %v", err)
				}
				if result.OK || result.StatusCode != http.StatusBadGateway || result.Reason != "UpstreamRelayError" || !result.Retryable {
					t.Fatalf("unexpected non-JSON result: %+v", result)
				}
			})
		}
	})

	t.Run("unreachable upstream returns sanitized 502", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		closedURL := upstream.URL
		upstream.Close()

		handler := newTestUpstreamAPNSHandler(t, closedURL, "upstream-secret-token", true)
		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", validUpstreamAPNSRequestBody)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("expected 502 for unreachable upstream, got %d: %s", rec.Code, rec.Body.String())
		}
		if strings.Contains(rec.Body.String(), "upstream-secret-token") {
			t.Fatalf("unreachable response leaked upstream token: %s", rec.Body.String())
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode send result: %v", err)
		}
		if result.OK || result.StatusCode != http.StatusBadGateway || result.Reason != "UpstreamRelayError" || !result.Retryable {
			t.Fatalf("unexpected unreachable result: %+v", result)
		}
	})
}

func TestAPNSUpstreamHealthzReportsConfigured(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"ok":true,"status_code":200,"apns_id":"","reason":"","retryable":false,"invalid_token":false}`)
	}))
	defer upstream.Close()

	handler := newTestUpstreamAPNSHandler(t, upstream.URL, "upstream-secret-token", true)
	rec := doRequest(handler, http.MethodGet, "/healthz", "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("expected health 200, got %d", rec.Code)
	}
	var health healthResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode health: %v", err)
	}
	if health.Status != "ok" || health.Service != "apns-relay" || !health.APNSConfigured {
		t.Fatalf("unexpected health response: %+v", health)
	}
	if strings.Contains(rec.Body.String(), "upstream-secret-token") {
		t.Fatalf("health response leaked upstream token: %s", rec.Body.String())
	}
}

func TestNewUpstreamAPNSHTTPClientDefaults(t *testing.T) {
	client := newUpstreamAPNSHTTPClient(nil, false)
	if client.Timeout != 10*time.Second {
		t.Fatalf("Timeout = %v, want 10s", client.Timeout)
	}
	transport, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("Transport type = %T, want *http.Transport", client.Transport)
	}
	if transport.Proxy != nil {
		t.Fatal("Proxy is non-nil, want env proxy disabled")
	}
	if transport.DialContext == nil {
		t.Fatal("DialContext is nil, want IP guard dialer")
	}
	if transport.TLSClientConfig == nil || transport.TLSClientConfig.MinVersion != tls.VersionTLS12 {
		t.Fatalf("TLSClientConfig = %+v, want MinVersion TLS 1.2", transport.TLSClientConfig)
	}
	req, err := http.NewRequest(http.MethodPost, "https://push.example.com/v1/apns/send", nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if err := client.CheckRedirect(req, nil); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatalf("CheckRedirect error = %v, want http.ErrUseLastResponse", err)
	}

	// Guard against accidentally changing the shared blocked-IP expectations.
	if !isBlockedSMSIPAddr(netip.MustParseAddr("169.254.169.254"), true) {
		t.Fatal("metadata IP must remain blocked")
	}
}

func TestAPNSUpstreamConfigBlankTokenNormalized(t *testing.T) {
	clearRelayEnv(t)
	t.Setenv("APNS_UPSTREAM_RELAY_URL", "https://push.example.com")
	t.Setenv("APNS_UPSTREAM_RELAY_TOKEN", "   ")
	cfg, err := loadAppConfigFromEnv()
	if err != nil {
		t.Fatalf("load config with blank token: %v", err)
	}
	if cfg.APNS.UpstreamToken != "" {
		t.Fatalf("blank token should normalize to empty, got %q", cfg.APNS.UpstreamToken)
	}
}

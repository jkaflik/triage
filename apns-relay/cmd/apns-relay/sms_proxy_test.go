package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func marshalSMSRelayRequest(t *testing.T, req smsRelayRequest) string {
	t.Helper()
	data, err := json.Marshal(req)
	if err != nil {
		t.Fatalf("marshal sms relay request: %v", err)
	}
	return string(data)
}

func decodeSMSRelayResponse(t *testing.T, body []byte) smsRelayResponse {
	t.Helper()
	var resp smsRelayResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatalf("decode sms relay response: %v", err)
	}
	return resp
}

func decodeSMSRelayError(t *testing.T, body []byte) smsRelayErrorResponse {
	t.Helper()
	var resp smsRelayErrorResponse
	if err := json.Unmarshal(body, &resp); err != nil {
		t.Fatalf("decode sms relay error response: %v", err)
	}
	return resp
}

func TestSMSRelayRequiresAuth(t *testing.T) {
	handler := newHandler(serverConfig{AuthToken: "relay-secret"})
	body := marshalSMSRelayRequest(t, smsRelayRequest{
		URL:         "https://sms.example.com/messages",
		ContentType: "application/json",
		Body:        `{"to":"+15550100","text":"hello"}`,
	})

	for _, tc := range []struct {
		name  string
		token string
	}{
		{name: "missing", token: ""},
		{name: "wrong", token: "wrong-secret"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", tc.token, body)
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

func TestSMSRelayForwardsHTTPSRequest(t *testing.T) {
	type capturedSMSRequest struct {
		method      string
		path        string
		rawQuery    string
		contentType string
		header      http.Header
		body        string
	}
	var (
		mu       sync.Mutex
		captured []capturedSMSRequest
	)
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		captured = append(captured, capturedSMSRequest{
			method:      r.Method,
			path:        r.URL.Path,
			rawQuery:    r.URL.RawQuery,
			contentType: r.Header.Get("Content-Type"),
			header:      r.Header.Clone(),
			body:        string(body),
		})
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, `{"sid":"SM123","detail":"UPSTREAM_SECRET_DETAIL"}`)
	}))
	defer upstream.Close()

	handler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		SMSTransport:                upstream.Client().Transport,
		AllowInsecureHTTPForTesting: true,
	})

	cases := []struct {
		name          string
		req           smsRelayRequest
		wantPath      string
		wantQuery     string
		wantType      string
		wantAuthName  string
		wantAuthValue string
	}{
		{
			name: "json with bearer auth",
			req: smsRelayRequest{
				URL:         upstream.URL + "/v1/messages?source=triage",
				ContentType: "application/json",
				AuthHeader:  "Authorization",
				AuthValue:   "Bearer sms-secret-token",
				Body:        `{"to":"+15550100","text":"Test alert"}`,
			},
			wantPath:      "/v1/messages",
			wantQuery:     "source=triage",
			wantType:      "application/json",
			wantAuthName:  "Authorization",
			wantAuthValue: "Bearer sms-secret-token",
		},
		{
			name: "xml with custom api key",
			req: smsRelayRequest{
				URL:         upstream.URL + "/2010-04-01/Accounts/AC123/Messages.json",
				ContentType: "application/xml; charset=UTF-8",
				AuthHeader:  "X-API-Key",
				AuthValue:   "sms-api-key-123",
				Body:        `<sms><to>+15550100</to><body>Hello &amp; goodbye</body></sms>`,
			},
			wantPath:      "/2010-04-01/Accounts/AC123/Messages.json",
			wantType:      "application/xml; charset=utf-8",
			wantAuthName:  "X-API-Key",
			wantAuthValue: "sms-api-key-123",
		},
		{
			name: "form urlencoded with basic auth",
			req: smsRelayRequest{
				URL:         upstream.URL + "/send",
				ContentType: "application/x-www-form-urlencoded",
				AuthHeader:  "Authorization",
				AuthValue:   "Basic dXNlcjpwYXNz",
				Body:        `To=%2B15550100&Body=Test+alert`,
			},
			wantPath:      "/send",
			wantType:      "application/x-www-form-urlencoded",
			wantAuthName:  "Authorization",
			wantAuthValue: "Basic dXNlcjpwYXNz",
		},
		{
			name: "text xml without auth",
			req: smsRelayRequest{
				URL:         upstream.URL + "/webhook",
				ContentType: "text/xml",
				Body:        `<sms><to>+15550100</to><body>Ping</body></sms>`,
			},
			wantPath: "/webhook",
			wantType: "text/xml",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reqBody := marshalSMSRelayRequest(t, tc.req)
			rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
			if rec.Code != http.StatusOK {
				t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
			}
			if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
				t.Fatalf("Content-Type = %q, want application/json", ct)
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			raw := rec.Body.String()
			for _, secret := range []string{"sms-secret-token", "sms-api-key-123", "Basic dXNlcjpwYXNz", "UPSTREAM_SECRET_DETAIL"} {
				if strings.Contains(raw, secret) {
					t.Fatalf("response leaked %q: %s", secret, raw)
				}
			}
			resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
			if !resp.OK || resp.StatusCode != http.StatusCreated || resp.Reason != "" {
				t.Fatalf("unexpected relay response: %+v", resp)
			}

			mu.Lock()
			got := captured[len(captured)-1]
			mu.Unlock()
			if got.method != http.MethodPost {
				t.Fatalf("upstream method = %q, want POST", got.method)
			}
			if got.path != tc.wantPath {
				t.Fatalf("upstream path = %q, want %q", got.path, tc.wantPath)
			}
			if got.rawQuery != tc.wantQuery {
				t.Fatalf("upstream query = %q, want %q", got.rawQuery, tc.wantQuery)
			}
			if got.contentType != tc.wantType {
				t.Fatalf("upstream Content-Type = %q, want %q", got.contentType, tc.wantType)
			}
			if got.body != tc.req.Body {
				t.Fatalf("upstream body = %q, want %q", got.body, tc.req.Body)
			}
			if tc.wantAuthName == "" {
				if got.header.Get("Authorization") != "" || got.header.Get("X-API-Key") != "" {
					t.Fatalf("unexpected auth headers forwarded: %v", got.header)
				}
			} else if got.header.Get(tc.wantAuthName) != tc.wantAuthValue {
				t.Fatalf("upstream %s = %q, want %q", tc.wantAuthName, got.header.Get(tc.wantAuthName), tc.wantAuthValue)
			}
		})
	}

	mu.Lock()
	gotCount := len(captured)
	mu.Unlock()
	if gotCount != len(cases) {
		t.Fatalf("upstream request count = %d, want %d", gotCount, len(cases))
	}
}

func TestSMSRelayRefusesRedirects(t *testing.T) {
	var attackerCalls atomic.Int64
	attacker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		attackerCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer attacker.Close()

	var redirectorCalls atomic.Int64
	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectorCalls.Add(1)
		http.Redirect(w, r, attacker.URL+"/steal", http.StatusTemporaryRedirect)
	}))
	defer redirector.Close()

	handler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		AllowInsecureHTTPForTesting: true,
	})
	reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
		URL:         redirector.URL + "/send",
		ContentType: "application/json",
		AuthHeader:  "Authorization",
		AuthValue:   "Bearer sms-secret-token",
		Body:        `{"to":"+15550100","text":"hello"}`,
	})
	rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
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
	if strings.Contains(rec.Body.String(), "sms-secret-token") {
		t.Fatalf("redirect response leaked auth_value: %s", rec.Body.String())
	}
	resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
	if resp.OK || resp.StatusCode != http.StatusTemporaryRedirect || resp.Reason != "upstream_redirect" {
		t.Fatalf("unexpected redirect response: %+v", resp)
	}
}

func TestSMSRelayRejectsInvalidTargets(t *testing.T) {
	var upstreamCalls atomic.Int64
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		upstreamCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	productionHandler := newHandler(serverConfig{AuthToken: "relay-secret"})
	insecureTestHandler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		AllowInsecureHTTPForTesting: true,
	})

	cases := []struct {
		name    string
		handler http.Handler
		url     string
	}{
		{name: "plain http", handler: productionHandler, url: upstream.URL + "/send"},
		{name: "ftp scheme", handler: productionHandler, url: "ftp://sms.example.com/send"},
		{name: "missing url", handler: productionHandler, url: ""},
		{name: "malformed url", handler: productionHandler, url: "https://%"},
		{name: "userinfo rejected", handler: productionHandler, url: "https://user:pass@sms.example.com/send"},
		{name: "fragment rejected", handler: productionHandler, url: "https://sms.example.com/send#frag"},
		{name: "whitespace rejected", handler: productionHandler, url: "https://sms.example.com/send with space"},
		{name: "control char rejected", handler: productionHandler, url: "https://sms.example.com/send\nX-Injected: 1"},
		{name: "metadata ipv4", handler: productionHandler, url: "https://169.254.169.254/latest/meta-data/"},
		{name: "metadata ipv6 link local", handler: productionHandler, url: "https://[fe80::1]/send"},
		{name: "unspecified ipv4", handler: productionHandler, url: "https://0.0.0.0/send"},
		{name: "unspecified ipv6", handler: productionHandler, url: "https://[::]/send"},
		{name: "loopback ipv4 production", handler: productionHandler, url: "https://127.0.0.1/send"},
		{name: "loopback ipv6 production", handler: productionHandler, url: "https://[::1]/send"},
		{name: "localhost production", handler: productionHandler, url: "https://localhost/send"},
		{name: "http metadata ipv4", handler: insecureTestHandler, url: "http://169.254.169.254/latest/meta-data/"},
		{name: "http metadata ipv6", handler: insecureTestHandler, url: "http://[fe80::1]/send"},
		{name: "http unspecified ipv4", handler: insecureTestHandler, url: "http://0.0.0.0/send"},
		{name: "http unspecified ipv6", handler: insecureTestHandler, url: "http://[::]/send"},
		{name: "http non-loopback host", handler: insecureTestHandler, url: "http://example.com/send"},
		{name: "http non-loopback ipv4", handler: insecureTestHandler, url: "http://198.51.100.10/send"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
				URL:         tc.url,
				ContentType: "application/json",
				AuthHeader:  "Authorization",
				AuthValue:   "Bearer sms-secret-token",
				Body:        `{"to":"+15550100","text":"hello"}`,
			})
			rec := doRequest(tc.handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			if strings.Contains(rec.Body.String(), "sms-secret-token") {
				t.Fatalf("validation response leaked auth_value: %s", rec.Body.String())
			}
			resp := decodeSMSRelayError(t, rec.Body.Bytes())
			if resp.Error != "invalid_request" || resp.Message == "" {
				t.Fatalf("unexpected validation response: %+v", resp)
			}
		})
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("rejected targets must not be called, got %d calls", upstreamCalls.Load())
	}
}

func TestSMSRelayValidatesContentTypeAndAuthHeaders(t *testing.T) {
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
	base := func() smsRelayRequest {
		return smsRelayRequest{
			URL:         upstream.URL + "/send",
			ContentType: "application/json",
			Body:        `{"to":"+15550100","text":"hello"}`,
		}
	}

	contentTypeCases := []struct {
		name        string
		contentType string
	}{
		{name: "missing", contentType: ""},
		{name: "text plain", contentType: "text/plain"},
		{name: "unsupported charset", contentType: "application/json; charset=iso-8859-1"},
		{name: "extra parameter", contentType: "application/json; foo=bar"},
		{name: "two charsets", contentType: "application/json; charset=utf-8; foo=bar"},
		{name: "header injection", contentType: "application/json\r\nX-Injected: 1"},
	}
	for _, tc := range contentTypeCases {
		t.Run("content type "+tc.name, func(t *testing.T) {
			req := base()
			req.ContentType = tc.contentType
			rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", marshalSMSRelayRequest(t, req))
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			resp := decodeSMSRelayError(t, rec.Body.Bytes())
			if resp.Error != "invalid_request" || resp.Message == "" {
				t.Fatalf("unexpected validation response: %+v", resp)
			}
		})
	}

	authCases := []struct {
		name       string
		authHeader string
		authValue  string
	}{
		{name: "header without value", authHeader: "Authorization", authValue: ""},
		{name: "value without header", authHeader: "", authValue: "Bearer sms-secret-token"},
		{name: "forbidden host", authHeader: "Host", authValue: "evil.example.com"},
		{name: "forbidden host lowercase", authHeader: "host", authValue: "evil.example.com"},
		{name: "forbidden content length", authHeader: "Content-Length", authValue: "10"},
		{name: "forbidden transfer encoding", authHeader: "Transfer-Encoding", authValue: "chunked"},
		{name: "forbidden connection", authHeader: "Connection", authValue: "keep-alive"},
		{name: "forbidden content type", authHeader: "Content-Type", authValue: "text/plain"},
		{name: "invalid underscore name", authHeader: "X_API_KEY", authValue: "secret"},
		{name: "invalid space name", authHeader: "X API Key", authValue: "secret"},
		{name: "invalid colon name", authHeader: "Authorization:", authValue: "Bearer secret"},
		{name: "header injection name", authHeader: "X-Key\r\nX-Injected", authValue: "secret"},
		{name: "value newline", authHeader: "Authorization", authValue: "Bearer secret\r\nX-Injected: yes"},
		{name: "value carriage return", authHeader: "Authorization", authValue: "Bearer secret\rX-Injected: yes"},
	}
	for _, tc := range authCases {
		t.Run("auth "+tc.name, func(t *testing.T) {
			req := base()
			req.AuthHeader = tc.authHeader
			req.AuthValue = tc.authValue
			rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", marshalSMSRelayRequest(t, req))
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			if strings.Contains(rec.Body.String(), "secret") {
				t.Fatalf("validation response leaked auth_value: %s", rec.Body.String())
			}
			resp := decodeSMSRelayError(t, rec.Body.Bytes())
			if resp.Error != "invalid_request" || resp.Message == "" {
				t.Fatalf("unexpected validation response: %+v", resp)
			}
		})
	}

	if upstreamCalls.Load() != 0 {
		t.Fatalf("invalid requests must not reach upstream, got %d calls", upstreamCalls.Load())
	}
}

func TestSMSRelayRejectsMalformedJSON(t *testing.T) {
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
	valid := marshalSMSRelayRequest(t, smsRelayRequest{
		URL:         upstream.URL + "/send",
		ContentType: "application/json",
		Body:        `{"to":"+15550100","text":"hello"}`,
	})
	bodyCases := []struct {
		name string
		body string
	}{
		{name: "invalid json", body: `{"url":`},
		{name: "empty body", body: ""},
		{name: "array body", body: `[]`},
		{name: "unknown field", body: fmt.Sprintf(`{"url":%q,"content_type":"application/json","body":"x","extra":"nope"}`, upstream.URL+"/send")},
		{name: "trailing json", body: valid + ` {"extra":1}`},
	}
	for _, tc := range bodyCases {
		t.Run(tc.name, func(t *testing.T) {
			rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", tc.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			resp := decodeSMSRelayError(t, rec.Body.Bytes())
			if resp.Error != "invalid_request" || resp.Message == "" {
				t.Fatalf("unexpected validation response: %+v", resp)
			}
		})
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("malformed requests must not reach upstream, got %d calls", upstreamCalls.Load())
	}

	t.Run("method not allowed", func(t *testing.T) {
		rec := doRequest(handler, http.MethodGet, "/v1/sms/relay", "", "")
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("expected 405, got %d", rec.Code)
		}
	})
}

func TestSMSRelayHandlesUpstreamFailures(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
	}{
		{name: "unauthorized", status: http.StatusUnauthorized, body: `{"error":"UPSTREAM_SECRET_DETAIL"}`},
		{name: "not found", status: http.StatusNotFound, body: `UPSTREAM_SECRET_DETAIL`},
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
			reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
				URL:         upstream.URL + "/send",
				ContentType: "application/json",
				AuthHeader:  "Authorization",
				AuthValue:   "Bearer sms-secret-token",
				Body:        `{"to":"+15550100","text":"hello"}`,
			})
			rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
			if rec.Code != http.StatusBadGateway {
				t.Fatalf("expected 502, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			raw := rec.Body.String()
			for _, secret := range []string{"sms-secret-token", "UPSTREAM_SECRET_DETAIL"} {
				if strings.Contains(raw, secret) {
					t.Fatalf("response leaked %q: %s", secret, raw)
				}
			}
			resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
			if resp.OK || resp.StatusCode != tc.status || resp.Reason == "" {
				t.Fatalf("unexpected upstream failure response: %+v", resp)
			}
		})
	}

	t.Run("unreachable upstream", func(t *testing.T) {
		upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusOK)
		}))
		closedURL := upstream.URL + "/send"
		upstream.Close()

		handler := newHandler(serverConfig{
			AuthToken:                   "relay-secret",
			AllowInsecureHTTPForTesting: true,
		})
		reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
			URL:         closedURL,
			ContentType: "application/json",
			AuthHeader:  "Authorization",
			AuthValue:   "Bearer sms-secret-token",
			Body:        `{"to":"+15550100","text":"hello"}`,
		})
		rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("expected 502 for unreachable upstream, got %d: %s", rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("Cache-Control = %q, want no-store", cc)
		}
		if strings.Contains(rec.Body.String(), "sms-secret-token") {
			t.Fatalf("unreachable response leaked auth_value: %s", rec.Body.String())
		}
		resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
		if resp.OK || resp.StatusCode != 0 || resp.Reason == "" {
			t.Fatalf("unexpected unreachable response: %+v", resp)
		}
	})
}

func TestSMSRelayBodySizeLimit(t *testing.T) {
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
	oversized := fmt.Sprintf(`{"url":%q,"content_type":"application/json","body":"%s"}`,
		upstream.URL+"/send", strings.Repeat("a", maxRequestBodyBytes+1))
	rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", oversized)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413, got %d: %s", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	resp := decodeSMSRelayError(t, rec.Body.Bytes())
	if resp.Error != "invalid_request" || resp.Message == "" {
		t.Fatalf("unexpected size limit response: %+v", resp)
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("oversized requests must not reach upstream, got %d calls", upstreamCalls.Load())
	}
}

func TestSMSRelayRejectXMLError(t *testing.T) {
	var (
		mu       sync.Mutex
		status   = http.StatusOK
		respBody = `<error><code>100001</code></error>`
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		code, body := status, respBody
		mu.Unlock()
		w.WriteHeader(code)
		_, _ = io.WriteString(w, body)
	}))
	defer upstream.Close()

	handler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		AllowInsecureHTTPForTesting: true,
	})
	reqBody := func(rejectXMLError bool) string {
		return marshalSMSRelayRequest(t, smsRelayRequest{
			URL:            upstream.URL + "/send",
			ContentType:    "application/xml",
			Body:           `<sms><to>+15550100</to><body>hello</body></sms>`,
			RejectXMLError: rejectXMLError,
		})
	}

	t.Run("xml error rejected", func(t *testing.T) {
		rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody(true))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("expected 502, got %d: %s", rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("Cache-Control = %q, want no-store", cc)
		}
		if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "application/json") {
			t.Fatalf("Content-Type = %q, want application/json", ct)
		}
		if strings.Contains(rec.Body.String(), "100001") || strings.Contains(rec.Body.String(), "<error>") {
			t.Fatalf("response echoed upstream XML body: %s", rec.Body.String())
		}
		resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
		if resp.OK || resp.StatusCode != http.StatusOK || resp.Reason != "hilink gateway returned XML error" {
			t.Fatalf("unexpected XML error response: %+v", resp)
		}
	})

	t.Run("case insensitive xml error rejected", func(t *testing.T) {
		mu.Lock()
		respBody = `<ERROR><code>100001</code></ERROR>`
		mu.Unlock()
		defer func() {
			mu.Lock()
			respBody = `<error><code>100001</code></error>`
			mu.Unlock()
		}()

		rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody(true))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("expected 502 for uppercase XML error, got %d: %s", rec.Code, rec.Body.String())
		}
		resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
		if resp.OK || resp.StatusCode != http.StatusOK || resp.Reason != "hilink gateway returned XML error" {
			t.Fatalf("unexpected XML error response: %+v", resp)
		}
	})

	t.Run("xml success accepted", func(t *testing.T) {
		mu.Lock()
		respBody = `<response>OK</response>`
		mu.Unlock()

		rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody(true))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("Cache-Control = %q, want no-store", cc)
		}
		resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
		if !resp.OK || resp.StatusCode != http.StatusOK || resp.Reason != "" {
			t.Fatalf("unexpected XML success response: %+v", resp)
		}
	})

	t.Run("xml error ignored unless opted in", func(t *testing.T) {
		mu.Lock()
		respBody = `<error><code>100001</code></error>`
		mu.Unlock()

		rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody(false))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 without reject_xml_error, got %d: %s", rec.Code, rec.Body.String())
		}
		resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
		if !resp.OK || resp.StatusCode != http.StatusOK || resp.Reason != "" {
			t.Fatalf("unexpected response without reject_xml_error: %+v", resp)
		}
	})
}

func TestNewSMSHTTPClientDefaults(t *testing.T) {
	client := newSMSHTTPClient(nil, false)
	if client.Timeout != 30*time.Second {
		t.Fatalf("Timeout = %v, want 30s", client.Timeout)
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
	req, err := http.NewRequest(http.MethodGet, "https://sms.example.com", nil)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if err := client.CheckRedirect(req, nil); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatalf("CheckRedirect error = %v, want http.ErrUseLastResponse", err)
	}

	clientTestMode := newSMSHTTPClient(nil, true)
	transportTestMode, ok := clientTestMode.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("test mode Transport type = %T, want *http.Transport", clientTestMode.Transport)
	}
	if transportTestMode.Proxy != nil {
		t.Fatal("test mode Proxy is non-nil, want env proxy disabled")
	}

	dial := newSMSDialContext(false)
	for _, addr := range []string{
		"169.254.169.254:443",
		"0.0.0.0:443",
		"[fe80::1]:443",
		"[::]:443",
		"127.0.0.1:443",
		"[::1]:443",
		"localhost:443",
	} {
		if _, err := dial(context.Background(), "tcp", addr); !errors.Is(err, errBlockedSMSHost) {
			t.Fatalf("production dial %s error = %v, want errBlockedSMSHost", addr, err)
		}
	}

	dialTestMode := newSMSDialContext(true)
	for _, addr := range []string{
		"169.254.169.254:443",
		"0.0.0.0:443",
		"[fe80::1]:443",
		"[::]:443",
	} {
		if _, err := dialTestMode(context.Background(), "tcp", addr); !errors.Is(err, errBlockedSMSHost) {
			t.Fatalf("test mode dial %s error = %v, want errBlockedSMSHost", addr, err)
		}
	}
}

func TestIsBlockedSMSIPAddr(t *testing.T) {
	alwaysBlocked := []string{
		"169.254.169.254",
		"169.254.0.1",
		"fe80::1",
		"fe80::",
		"0.0.0.0",
		"::",
		"::ffff:169.254.169.254",
	}
	for _, raw := range alwaysBlocked {
		addr := netip.MustParseAddr(raw)
		if !isBlockedSMSIPAddr(addr, false) {
			t.Fatalf("expected %s to be blocked in production", raw)
		}
		if !isBlockedSMSIPAddr(addr, true) {
			t.Fatalf("expected %s to remain blocked in test mode", raw)
		}
	}
	loopback := []string{"127.0.0.1", "::1", "::ffff:127.0.0.1"}
	for _, raw := range loopback {
		addr := netip.MustParseAddr(raw)
		if !isBlockedSMSIPAddr(addr, false) {
			t.Fatalf("expected %s to be blocked in production", raw)
		}
		if isBlockedSMSIPAddr(addr, true) {
			t.Fatalf("expected %s to be allowed in loopback test mode", raw)
		}
	}
	allowed := []string{
		"93.184.216.34",
		"198.51.100.10",
		"2001:4860:4860::8888",
	}
	for _, raw := range allowed {
		if isBlockedSMSIPAddr(netip.MustParseAddr(raw), false) {
			t.Fatalf("expected %s to be allowed", raw)
		}
	}
}

func TestSMSRelayGETWithReturnBody(t *testing.T) {
	var (
		mu        sync.Mutex
		gotMethod string
		gotPath   string
		gotQuery  string
		gotType   string
		gotAuth   string
		gotBody   string
	)
	const upstreamJSON = `[{"id":"msg-1","message":"hello"}]`
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotMethod = r.Method
		gotPath = r.URL.Path
		gotQuery = r.URL.RawQuery
		gotType = r.Header.Get("Content-Type")
		gotAuth = r.Header.Get("Authorization")
		gotBody = string(body)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, upstreamJSON)
	}))
	defer upstream.Close()

	handler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		SMSTransport:                upstream.Client().Transport,
		AllowInsecureHTTPForTesting: true,
	})
	reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
		Method:     " get ",
		URL:        upstream.URL + "/rest/tool/sms/inbox?unread=yes",
		AuthHeader: "Authorization",
		AuthValue:  "Bearer router-secret",
		ReturnBody: true,
	})
	rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	if strings.Contains(rec.Body.String(), "router-secret") {
		t.Fatalf("response leaked auth_value: %s", rec.Body.String())
	}
	resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
	if !resp.OK || resp.StatusCode != http.StatusOK || resp.Reason != "" || resp.Body != upstreamJSON {
		t.Fatalf("unexpected GET relay response: %+v", resp)
	}

	mu.Lock()
	defer mu.Unlock()
	if gotMethod != http.MethodGet {
		t.Fatalf("upstream method = %q, want GET", gotMethod)
	}
	if gotPath != "/rest/tool/sms/inbox" || gotQuery != "unread=yes" {
		t.Fatalf("upstream target = %q?%q, want /rest/tool/sms/inbox?unread=yes", gotPath, gotQuery)
	}
	if gotType != "" {
		t.Fatalf("upstream Content-Type = %q, want empty", gotType)
	}
	if gotAuth != "Bearer router-secret" {
		t.Fatalf("upstream Authorization = %q, want Bearer router-secret", gotAuth)
	}
	if gotBody != "" {
		t.Fatalf("upstream body = %q, want empty", gotBody)
	}
}

func TestSMSRelayGETWithoutReturnBodyDoesNotEcho(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, `{"error":"UPSTREAM_SECRET_DETAIL"}`)
	}))
	defer upstream.Close()

	handler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		AllowInsecureHTTPForTesting: true,
	})
	reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
		Method: "GET",
		URL:    upstream.URL + "/rest/tool/sms/inbox",
	})
	rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "UPSTREAM_SECRET_DETAIL") {
		t.Fatalf("response echoed upstream body: %s", rec.Body.String())
	}
	resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
	if !resp.OK || resp.StatusCode != http.StatusOK || resp.Reason != "" || resp.Body != "" {
		t.Fatalf("unexpected GET relay response without return_body: %+v", resp)
	}
}

func TestSMSRelayGETDoesNotEchoUpstreamFailure(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusInternalServerError} {
		t.Run(fmt.Sprintf("status %d", status), func(t *testing.T) {
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(status)
				_, _ = io.WriteString(w, `{"error":"UPSTREAM_SECRET_DETAIL"}`)
			}))
			defer upstream.Close()

			handler := newHandler(serverConfig{
				AuthToken:                   "relay-secret",
				AllowInsecureHTTPForTesting: true,
			})
			reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
				Method:     "GET",
				URL:        upstream.URL + "/rest/tool/sms/inbox",
				AuthHeader: "Authorization",
				AuthValue:  "Bearer sms-secret-token",
				ReturnBody: true,
			})
			rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
			if rec.Code != http.StatusBadGateway {
				t.Fatalf("expected 502, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			raw := rec.Body.String()
			for _, secret := range []string{"UPSTREAM_SECRET_DETAIL", "sms-secret-token"} {
				if strings.Contains(raw, secret) {
					t.Fatalf("response leaked %q: %s", secret, raw)
				}
			}
			resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
			if resp.OK || resp.StatusCode != status || resp.Reason != "upstream_error" || resp.Body != "" {
				t.Fatalf("unexpected upstream failure response: %+v", resp)
			}
		})
	}
}

func TestSMSRelayGETResponseBodyLimit(t *testing.T) {
	var (
		mu           sync.Mutex
		responseBody string
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		body := responseBody
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(w, body)
	}))
	defer upstream.Close()

	handler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		AllowInsecureHTTPForTesting: true,
	})
	exact := `{"items":"` + strings.Repeat("a", maxSMSRelayResponseBodyBytes-len(`{"items":""}`)) + `"}`

	t.Run("exact limit accepted", func(t *testing.T) {
		mu.Lock()
		responseBody = exact
		mu.Unlock()

		reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
			Method:     "GET",
			URL:        upstream.URL + "/rest/tool/sms/inbox",
			ReturnBody: true,
		})
		rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
		if !resp.OK || resp.StatusCode != http.StatusOK || resp.Reason != "" {
			t.Fatalf("unexpected exact-limit response: %+v", resp)
		}
		if len(resp.Body) != maxSMSRelayResponseBodyBytes || resp.Body != exact {
			t.Fatalf("response body length = %d, want %d", len(resp.Body), maxSMSRelayResponseBodyBytes)
		}
	})

	t.Run("over limit rejected", func(t *testing.T) {
		mu.Lock()
		responseBody = `{"items":"` + strings.Repeat("a", maxSMSRelayResponseBodyBytes-len(`{"items":""}`)+1) + `"}`
		mu.Unlock()

		reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
			Method:     "GET",
			URL:        upstream.URL + "/rest/tool/sms/inbox",
			ReturnBody: true,
		})
		rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("expected 502, got %d: %s", rec.Code, rec.Body.String())
		}
		if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
			t.Fatalf("Cache-Control = %q, want no-store", cc)
		}
		raw := rec.Body.String()
		if strings.Contains(raw, "items") || strings.Contains(raw, strings.Repeat("a", 64)) {
			t.Fatalf("response echoed oversized upstream body: %s", raw)
		}
		resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
		if resp.OK || resp.StatusCode != http.StatusOK || resp.Reason != "upstream_body_too_large" || resp.Body != "" {
			t.Fatalf("unexpected oversized response: %+v", resp)
		}
	})
}

type smsRelayRoundTripFunc func(*http.Request) (*http.Response, error)

func (f smsRelayRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

type smsRelayFailingBody struct{}

func (smsRelayFailingBody) Read([]byte) (int, error) {
	return 0, errors.New("upstream read failed")
}

func (smsRelayFailingBody) Close() error { return nil }

func TestSMSRelayGETUpstreamReadError(t *testing.T) {
	handler := newHandler(serverConfig{
		AuthToken: "relay-secret",
		SMSTransport: smsRelayRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			return &http.Response{
				StatusCode:    http.StatusOK,
				Status:        "200 OK",
				Header:        make(http.Header),
				Body:          smsRelayFailingBody{},
				ContentLength: -1,
				Request:       req,
			}, nil
		}),
	})
	reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
		Method:     "GET",
		URL:        "https://sms.example.com/rest/tool/sms/inbox",
		ReturnBody: true,
	})
	rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502, got %d: %s", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
	if resp.OK || resp.StatusCode != http.StatusOK || resp.Reason != "upstream_read_error" || resp.Body != "" {
		t.Fatalf("unexpected read-error response: %+v", resp)
	}
}

func TestSMSRelayDELETEDispatch(t *testing.T) {
	var (
		mu        sync.Mutex
		gotMethod string
		gotPath   string
		gotType   string
		gotAuth   string
		gotBody   string
	)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		gotMethod = r.Method
		gotPath = r.URL.Path
		gotType = r.Header.Get("Content-Type")
		gotAuth = r.Header.Get("Authorization")
		gotBody = string(body)
		mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()

	handler := newHandler(serverConfig{
		AuthToken:                   "relay-secret",
		AllowInsecureHTTPForTesting: true,
	})
	reqBody := marshalSMSRelayRequest(t, smsRelayRequest{
		Method:     "delete",
		URL:        upstream.URL + "/rest/tool/sms/inbox/msg-1",
		AuthHeader: "Authorization",
		AuthValue:  "Bearer router-secret",
	})
	rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", reqBody)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("Cache-Control = %q, want no-store", cc)
	}
	if strings.Contains(rec.Body.String(), "router-secret") {
		t.Fatalf("response leaked auth_value: %s", rec.Body.String())
	}
	resp := decodeSMSRelayResponse(t, rec.Body.Bytes())
	if !resp.OK || resp.StatusCode != http.StatusNoContent || resp.Reason != "" || resp.Body != "" {
		t.Fatalf("unexpected DELETE relay response: %+v", resp)
	}

	mu.Lock()
	defer mu.Unlock()
	if gotMethod != http.MethodDelete {
		t.Fatalf("upstream method = %q, want DELETE", gotMethod)
	}
	if gotPath != "/rest/tool/sms/inbox/msg-1" {
		t.Fatalf("upstream path = %q, want /rest/tool/sms/inbox/msg-1", gotPath)
	}
	if gotType != "" {
		t.Fatalf("upstream Content-Type = %q, want empty", gotType)
	}
	if gotAuth != "Bearer router-secret" {
		t.Fatalf("upstream Authorization = %q, want Bearer router-secret", gotAuth)
	}
	if gotBody != "" {
		t.Fatalf("upstream body = %q, want empty", gotBody)
	}
}

func TestSMSRelayMethodValidation(t *testing.T) {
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
	target := upstream.URL + "/rest/tool/sms/inbox"
	cases := []struct {
		name        string
		req         smsRelayRequest
		wantMessage string
	}{
		{
			name: "post return_body rejected",
			req: smsRelayRequest{
				Method:      http.MethodPost,
				URL:         target,
				ContentType: "application/json",
				Body:        `{"to":"+15550100","text":"hello"}`,
				ReturnBody:  true,
			},
			wantMessage: "return_body is only supported for GET requests",
		},
		{
			name: "put rejected",
			req: smsRelayRequest{
				Method:      http.MethodPut,
				URL:         target,
				ContentType: "application/json",
				Body:        `{"to":"+15550100","text":"hello"}`,
			},
			wantMessage: "unsupported method",
		},
		{
			name: "get body rejected",
			req: smsRelayRequest{
				Method: http.MethodGet,
				URL:    target,
				Body:   `{"to":"+15550100"}`,
			},
			wantMessage: "body is not allowed for GET/DELETE requests",
		},
		{
			name: "delete body rejected",
			req: smsRelayRequest{
				Method: http.MethodDelete,
				URL:    target,
				Body:   "payload",
			},
			wantMessage: "body is not allowed for GET/DELETE requests",
		},
		{
			name: "get reject_xml_error rejected",
			req: smsRelayRequest{
				Method:         http.MethodGet,
				URL:            target,
				RejectXMLError: true,
				ReturnBody:     true,
			},
			wantMessage: "reject_xml_error is only supported for POST requests",
		},
		{
			name: "delete return_body rejected",
			req: smsRelayRequest{
				Method:     http.MethodDelete,
				URL:        target,
				ReturnBody: true,
			},
			wantMessage: "return_body is only supported for GET requests",
		},
		{
			name: "get invalid content_type rejected",
			req: smsRelayRequest{
				Method:      http.MethodGet,
				URL:         target,
				ContentType: "text/plain",
				ReturnBody:  true,
			},
			wantMessage: "unsupported content_type",
		},
		{
			name: "delete invalid content_type rejected",
			req: smsRelayRequest{
				Method:      http.MethodDelete,
				URL:         target,
				ContentType: "text/plain",
			},
			wantMessage: "unsupported content_type",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := doRequest(handler, http.MethodPost, "/v1/sms/relay", "relay-secret", marshalSMSRelayRequest(t, tc.req))
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
			}
			if cc := rec.Header().Get("Cache-Control"); cc != "no-store" {
				t.Fatalf("Cache-Control = %q, want no-store", cc)
			}
			resp := decodeSMSRelayError(t, rec.Body.Bytes())
			if resp.Error != "invalid_request" || resp.Message != tc.wantMessage {
				t.Fatalf("unexpected validation response: %+v, want message %q", resp, tc.wantMessage)
			}
		})
	}
	if upstreamCalls.Load() != 0 {
		t.Fatalf("invalid requests must not reach upstream, got %d calls", upstreamCalls.Load())
	}
}

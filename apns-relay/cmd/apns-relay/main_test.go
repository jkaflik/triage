package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jkaflik/triage/apns-relay/internal/apns"
	"github.com/jkaflik/triage/apns-relay/internal/oidc"
)

func TestHealthz(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
	rec := httptest.NewRecorder()

	newHandler(serverConfig{}).ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected status 200, got %d", rec.Code)
	}

	var body healthResponse
	if err := json.NewDecoder(rec.Body).Decode(&body); err != nil {
		t.Fatalf("failed to decode response: %v", err)
	}
	if body.Status != "ok" || body.Service != "apns-relay" {
		t.Fatalf("unexpected health payload: %+v", body)
	}
	if body.APNSConfigured || body.OIDCConfigured {
		t.Fatalf("expected both integrations unconfigured, got %+v", body)
	}
}

func generateTestECKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate P-256 key: %v", err)
	}
	return key
}

func encodeTestPKCS8PEM(t *testing.T, key *ecdsa.PrivateKey) []byte {
	t.Helper()
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal PKCS8 key: %v", err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func writeTestAPNSKeyFile(t *testing.T) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "AuthKey_TEST.p8")
	if err := os.WriteFile(path, encodeTestPKCS8PEM(t, generateTestECKey(t)), 0o600); err != nil {
		t.Fatalf("write test APNs key: %v", err)
	}
	return path
}

type capturedRelayAPNSRequest struct {
	Path    string
	Method  string
	Headers http.Header
	Body    []byte
}

type mockAPNS struct {
	server     *httptest.Server
	mu         sync.Mutex
	requests   []capturedRelayAPNSRequest
	requestCnt atomic.Int64
}

func newMockAPNS(t *testing.T) *mockAPNS {
	t.Helper()
	m := &mockAPNS{}
	m.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		m.requestCnt.Add(1)
		m.mu.Lock()
		m.requests = append(m.requests, capturedRelayAPNSRequest{
			Path:    r.URL.Path,
			Method:  r.Method,
			Headers: r.Header.Clone(),
			Body:    body,
		})
		m.mu.Unlock()

		if strings.HasSuffix(r.URL.Path, "/dead-token") {
			w.WriteHeader(http.StatusGone)
			_, _ = io.WriteString(w, `{"reason":"Unregistered"}`)
			return
		}
		w.Header().Set("apns-id", "mock-apns-id")
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(m.server.Close)
	return m
}

func (m *mockAPNS) lastRequest(t *testing.T) capturedRelayAPNSRequest {
	t.Helper()
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.requests) == 0 {
		t.Fatal("mock APNs received no requests")
	}
	return m.requests[len(m.requests)-1]
}

type testOIDCServer struct {
	*httptest.Server
	key           *ecdsa.PrivateKey
	kid           string
	discoveryHits atomic.Int64
	jwksHits      atomic.Int64
}

func newTestOIDCServer(t *testing.T) *testOIDCServer {
	t.Helper()
	key := generateTestECKey(t)
	s := &testOIDCServer{key: key, kid: "ec-1"}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, _ *http.Request) {
		s.discoveryHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":   s.URL,
			"jwks_uri": s.URL + "/jwks",
		})
	})
	mux.HandleFunc("GET /jwks", func(w http.ResponseWriter, _ *http.Request) {
		s.jwksHits.Add(1)
		x := make([]byte, 32)
		y := make([]byte, 32)
		key.PublicKey.X.FillBytes(x)
		key.PublicKey.Y.FillBytes(y)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]any{{
				"kty": "EC",
				"kid": s.kid,
				"use": "sig",
				"alg": "ES256",
				"crv": "P-256",
				"x":   base64.RawURLEncoding.EncodeToString(x),
				"y":   base64.RawURLEncoding.EncodeToString(y),
			}},
		})
	})
	s.Server = httptest.NewServer(mux)
	t.Cleanup(s.Close)
	return s
}

func signTestES256Token(t *testing.T, key *ecdsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	headerBytes, err := json.Marshal(map[string]any{"alg": "ES256", "typ": "JWT", "kid": kid})
	if err != nil {
		t.Fatalf("marshal header: %v", err)
	}
	payloadBytes, err := json.Marshal(claims)
	if err != nil {
		t.Fatalf("marshal claims: %v", err)
	}
	header := base64.RawURLEncoding.EncodeToString(headerBytes)
	payload := base64.RawURLEncoding.EncodeToString(payloadBytes)
	signingInput := header + "." + payload
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		t.Fatalf("sign token: %v", err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func newTestAPNSClient(t *testing.T, baseURL string) *apns.Client {
	t.Helper()
	signer, err := apns.NewSigner(generateTestECKey(t), "TESTKEY", "TESTTEAM")
	if err != nil {
		t.Fatalf("new signer: %v", err)
	}
	client, err := apns.NewClient(apns.Config{
		Signer:             signer,
		BundleID:           "com.example.triage",
		DefaultEnvironment: apns.EnvironmentProduction,
		BaseURL:            baseURL,
		HTTPClient:         &http.Client{Timeout: 5 * time.Second},
	})
	if err != nil {
		t.Fatalf("new APNs client: %v", err)
	}
	return client
}

func newTestOIDCVerifier(t *testing.T, issuer, audience string) *oidc.Verifier {
	t.Helper()
	verifier, err := oidc.NewVerifier(oidc.Config{
		IssuerURL:                   issuer,
		Audience:                    audience,
		GroupsClaim:                 "groups",
		AllowInsecureHTTPForTesting: true,
	})
	if err != nil {
		t.Fatalf("new OIDC verifier: %v", err)
	}
	return verifier
}

func doRequest(handler http.Handler, method, path, authToken, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if authToken != "" {
		req.Header.Set("Authorization", "Bearer "+authToken)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func TestAPNSSendEndpoint(t *testing.T) {
	mockAPNs := newMockAPNS(t)
	client := newTestAPNSClient(t, mockAPNs.server.URL)
	handler := newHandler(serverConfig{APNS: client, AuthToken: "relay-secret"})

	t.Run("auth required", func(t *testing.T) {
		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "", `{}`)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 without auth, got %d", rec.Code)
		}
		rec = doRequest(handler, http.MethodPost, "/v1/apns/send", "wrong-secret", `{}`)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 with wrong auth, got %d", rec.Code)
		}
	})

	t.Run("valid time-sensitive alert", func(t *testing.T) {
		body := `{
			"device_token":"tok-1",
			"push_type":"alert",
			"interruption_level":"time-sensitive",
			"title":"Camera motion",
			"body":"Motion detected at the front door",
			"incident_id":"inc_1",
			"severity":"high",
			"is_test":false,
			"escalation_step":0
		}`
		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", body)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if !result.OK || result.StatusCode != 200 || result.ApnsID != "mock-apns-id" {
			t.Fatalf("unexpected result: %+v", result)
		}

		captured := mockAPNs.lastRequest(t)
		if captured.Path != "/3/device/tok-1" {
			t.Fatalf("unexpected APNs path: %q", captured.Path)
		}
		if captured.Headers.Get("apns-push-type") != "alert" || captured.Headers.Get("apns-priority") != "10" {
			t.Fatalf("unexpected APNs headers: %v", captured.Headers)
		}
		if captured.Headers.Get("apns-topic") != "com.example.triage" {
			t.Fatalf("unexpected APNs topic: %q", captured.Headers.Get("apns-topic"))
		}
		if !strings.HasPrefix(captured.Headers.Get("Authorization"), "bearer ") {
			t.Fatalf("missing APNs bearer token: %q", captured.Headers.Get("Authorization"))
		}

		var payload map[string]any
		if err := json.Unmarshal(captured.Body, &payload); err != nil {
			t.Fatalf("decode APNs payload: %v", err)
		}
		aps := payload["aps"].(map[string]any)
		if aps["interruption-level"] != "time-sensitive" || aps["category"] != apns.CategoryIncident {
			t.Fatalf("unexpected aps: %v", aps)
		}
		if payload["incident_id"] != "inc_1" || payload["severity"] != "high" || payload["is_test"] != false {
			t.Fatalf("unexpected custom data: %v", payload)
		}
	})

	t.Run("dead token marked invalid_token", func(t *testing.T) {
		body := `{"device_token":"dead-token","push_type":"alert","title":"t","body":"b","incident_id":"inc_2"}`
		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", body)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected relay HTTP 200 with structured APNs failure, got %d", rec.Code)
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if result.OK || result.StatusCode != 410 || result.Reason != "Unregistered" || !result.InvalidToken || result.Retryable {
			t.Fatalf("unexpected dead-token result: %+v", result)
		}
	})

	t.Run("forbidden media field rejected before APNs call", func(t *testing.T) {
		before := mockAPNs.requestCnt.Load()
		body := `{"device_token":"tok-1","push_type":"alert","title":"t","body":"b","incident_id":"inc_3","image_url":"https://example.com/cam.jpg"}`
		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", body)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for media field, got %d", rec.Code)
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if result.OK || result.StatusCode != 400 || !strings.Contains(result.Reason, "forbidden media") {
			t.Fatalf("unexpected media rejection result: %+v", result)
		}
		if mockAPNs.requestCnt.Load() != before {
			t.Fatal("forbidden media request must not reach APNs")
		}
	})

	t.Run("invalid JSON and invalid request", func(t *testing.T) {
		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", `{"device_token":`)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid JSON, got %d", rec.Code)
		}
		rec = doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", `{"device_token":"tok-1","push_type":"alert","body":""}`)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for missing body, got %d", rec.Code)
		}
	})

	t.Run("body size limit", func(t *testing.T) {
		oversized := fmt.Sprintf(`{"device_token":"tok-1","push_type":"alert","body":"%s"}`, strings.Repeat("a", maxRequestBodyBytes+1))
		rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "relay-secret", oversized)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413, got %d", rec.Code)
		}
	})

	t.Run("unconfigured APNs returns 503", func(t *testing.T) {
		unconfigured := newHandler(serverConfig{})
		rec := doRequest(unconfigured, http.MethodPost, "/v1/apns/send", "", `{"device_token":"tok","push_type":"alert","body":"hi"}`)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503, got %d", rec.Code)
		}
		var result apns.SendResult
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if result.OK || result.Reason != "APNSNotConfigured" {
			t.Fatalf("unexpected result: %+v", result)
		}
	})

	t.Run("method not allowed", func(t *testing.T) {
		rec := doRequest(handler, http.MethodGet, "/v1/apns/send", "", "")
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("expected 405, got %d", rec.Code)
		}
	})
}

func TestOIDCVerifyEndpoint(t *testing.T) {
	oidcServer := newTestOIDCServer(t)
	verifier := newTestOIDCVerifier(t, oidcServer.URL, "triage-web")
	handler := newHandler(serverConfig{OIDC: verifier, AuthToken: "relay-secret"})

	baseClaims := func() map[string]any {
		return map[string]any{
			"iss":                oidcServer.URL,
			"aud":                "triage-web",
			"sub":                "user-1",
			"preferred_username": "alice",
			"email":              "alice@example.com",
			"groups":             []string{"triage-responders"},
			"exp":                time.Now().Add(10 * time.Minute).Unix(),
		}
	}

	t.Run("auth required", func(t *testing.T) {
		if rec := doRequest(handler, http.MethodPost, "/v1/oidc/verify", "", `{}`); rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401, got %d", rec.Code)
		}
	})

	t.Run("valid token", func(t *testing.T) {
		token := signTestES256Token(t, oidcServer.key, oidcServer.kid, baseClaims())
		payload, _ := json.Marshal(map[string]string{"token": token})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/verify", "relay-secret", string(payload))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		var result oidc.Result
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if !result.Valid {
			t.Fatalf("expected valid token, got error %q", result.Error)
		}
		if result.Subject != "user-1" || result.Actor != "alice" || result.Email != "alice@example.com" {
			t.Fatalf("unexpected identity: %+v", result)
		}
		if !reflect.DeepEqual(result.Groups, []string{"triage-responders"}) {
			t.Fatalf("unexpected groups: %v", result.Groups)
		}
		if result.ExpiresAt == "" || result.Error != "" {
			t.Fatalf("unexpected expires_at/error: %+v", result)
		}
	})

	t.Run("invalid signature returns valid false", func(t *testing.T) {
		otherKey := generateTestECKey(t)
		token := signTestES256Token(t, otherKey, oidcServer.kid, baseClaims())
		payload, _ := json.Marshal(map[string]string{"token": token})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/verify", "relay-secret", string(payload))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for verification result, got %d", rec.Code)
		}
		var raw map[string]any
		if err := json.Unmarshal(rec.Body.Bytes(), &raw); err != nil {
			t.Fatalf("decode raw result: %v", err)
		}
		if raw["valid"] != false {
			t.Fatalf("expected valid false, got %v", raw)
		}
		if raw["error"] == "" || raw["error"] == nil {
			t.Fatalf("expected non-empty error, got %v", raw)
		}
		groups, ok := raw["groups"].([]any)
		if !ok || len(groups) != 0 {
			t.Fatalf("expected empty groups array, got %#v", raw["groups"])
		}
	})

	t.Run("expired token returns valid false", func(t *testing.T) {
		claims := baseClaims()
		claims["exp"] = time.Now().Add(-5 * time.Minute).Unix()
		token := signTestES256Token(t, oidcServer.key, oidcServer.kid, claims)
		payload, _ := json.Marshal(map[string]string{"token": token})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/verify", "relay-secret", string(payload))
		var result oidc.Result
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if result.Valid || !strings.Contains(result.Error, "expired") {
			t.Fatalf("unexpected expired result: %+v", result)
		}
	})

	t.Run("missing token and invalid JSON", func(t *testing.T) {
		if rec := doRequest(handler, http.MethodPost, "/v1/oidc/verify", "relay-secret", `{}`); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for missing token, got %d", rec.Code)
		}
		if rec := doRequest(handler, http.MethodPost, "/v1/oidc/verify", "relay-secret", `not-json`); rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid JSON, got %d", rec.Code)
		}
	})

	t.Run("body size limit", func(t *testing.T) {
		oversized := fmt.Sprintf(`{"token":"%s"}`, strings.Repeat("a", maxRequestBodyBytes+1))
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/verify", "relay-secret", oversized)
		if rec.Code != http.StatusRequestEntityTooLarge {
			t.Fatalf("expected 413, got %d", rec.Code)
		}
	})

	t.Run("unconfigured OIDC returns 503", func(t *testing.T) {
		unconfigured := newHandler(serverConfig{})
		rec := doRequest(unconfigured, http.MethodPost, "/v1/oidc/verify", "", `{"token":"abc.def.ghi"}`)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("expected 503, got %d", rec.Code)
		}
		var result oidc.Result
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode result: %v", err)
		}
		if result.Valid || result.Error == "" {
			t.Fatalf("unexpected result: %+v", result)
		}
	})
}

func clearRelayEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{
		"APNS_RELAY_ADDR",
		"APNS_RELAY_AUTH_TOKEN",
		"APNS_KEY_PATH",
		"APNS_KEY_PEM",
		"APNS_KEY_ID",
		"APNS_TEAM_ID",
		"APNS_BUNDLE_ID",
		"APNS_ENVIRONMENT",
		"APNS_BASE_URL",
		"APNS_UPSTREAM_RELAY_URL",
		"APNS_UPSTREAM_RELAY_TOKEN",
		"OIDC_ISSUER_URL",
		"OIDC_AUDIENCE",
		"OIDC_CLIENT_ID",
		"OIDC_CLIENT_SECRET",
		"OIDC_REDIRECT_URIS",
		"OIDC_GROUPS_CLAIM",
	} {
		t.Setenv(key, "")
	}
}

func TestLoadConfigDefaultsAndValidation(t *testing.T) {
	t.Run("defaults", func(t *testing.T) {
		clearRelayEnv(t)
		cfg, err := loadAppConfigFromEnv()
		if err != nil {
			t.Fatalf("load config: %v", err)
		}
		if cfg.Addr != "127.0.0.1:8091" {
			t.Fatalf("unexpected default addr: %q", cfg.Addr)
		}
		if cfg.AuthToken != "" || cfg.APNS.Enabled || cfg.OIDC.IssuerURL != "" {
			t.Fatalf("unexpected defaults: %+v", cfg)
		}
		if cfg.OIDC.GroupsClaim != "groups" {
			t.Fatalf("unexpected default groups claim: %q", cfg.OIDC.GroupsClaim)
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
		if health.APNSConfigured || health.OIDCConfigured {
			t.Fatalf("expected unconfigured health, got %+v", health)
		}
	})

	t.Run("incomplete APNs config rejected", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("APNS_TEAM_ID", "TESTTEAM")
		if _, err := loadAppConfigFromEnv(); err == nil {
			t.Fatal("expected incomplete APNs configuration to fail")
		}
	})

	t.Run("OIDC client id fallback", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("OIDC_ISSUER_URL", "https://issuer.example.com")
		t.Setenv("OIDC_CLIENT_ID", "triage-client")
		cfg, err := loadAppConfigFromEnv()
		if err != nil {
			t.Fatalf("load config: %v", err)
		}
		if cfg.OIDC.Audience != "triage-client" {
			t.Fatalf("expected OIDC_CLIENT_ID fallback, got %q", cfg.OIDC.Audience)
		}
	})

	t.Run("OIDC issuer without audience rejected", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("OIDC_ISSUER_URL", "https://issuer.example.com")
		if _, err := loadAppConfigFromEnv(); err == nil {
			t.Fatal("expected OIDC configuration without audience to fail")
		}
	})

	t.Run("loopback binds allowed without auth", func(t *testing.T) {
		for _, addr := range []string{"127.0.0.1:8091", "localhost:8091", "[::1]:8091"} {
			clearRelayEnv(t)
			t.Setenv("APNS_RELAY_ADDR", addr)
			cfg, err := loadAppConfigFromEnv()
			if err != nil {
				t.Fatalf("loopback addr %q should be allowed without auth: %v", addr, err)
			}
			if cfg.Addr != addr || cfg.AuthToken != "" {
				t.Fatalf("unexpected loopback config: %+v", cfg)
			}
		}
	})

	t.Run("non-loopback bind without auth rejected", func(t *testing.T) {
		for _, addr := range []string{"0.0.0.0:8091", ":8091", "192.0.2.10:8091", "example.com:8091"} {
			clearRelayEnv(t)
			t.Setenv("APNS_RELAY_ADDR", addr)
			if _, err := loadAppConfigFromEnv(); err == nil {
				t.Fatalf("non-loopback addr %q should require APNS_RELAY_AUTH_TOKEN", addr)
			}
		}
	})

	t.Run("non-loopback bind with auth allowed", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("APNS_RELAY_ADDR", "0.0.0.0:8091")
		t.Setenv("APNS_RELAY_AUTH_TOKEN", "shared-secret")
		cfg, err := loadAppConfigFromEnv()
		if err != nil {
			t.Fatalf("non-loopback bind with auth should succeed: %v", err)
		}
		if cfg.Addr != "0.0.0.0:8091" || cfg.AuthToken != "shared-secret" {
			t.Fatalf("unexpected config: %+v", cfg)
		}
	})

	t.Run("escaped inline PEM supported", func(t *testing.T) {
		clearRelayEnv(t)
		pemBytes := encodeTestPKCS8PEM(t, generateTestECKey(t))
		escaped := strings.ReplaceAll(string(pemBytes), "\n", `\n`)
		t.Setenv("APNS_KEY_PEM", escaped)
		t.Setenv("APNS_KEY_ID", "TESTKEY")
		t.Setenv("APNS_TEAM_ID", "TESTTEAM")
		t.Setenv("APNS_BUNDLE_ID", "com.example.triage")
		t.Setenv("APNS_ENVIRONMENT", "sandbox")
		cfg, err := loadAppConfigFromEnv()
		if err != nil {
			t.Fatalf("load config: %v", err)
		}
		if !cfg.APNS.Enabled || cfg.APNS.Environment != "sandbox" {
			t.Fatalf("unexpected APNs env config: %+v", cfg.APNS)
		}
		if _, err := buildHandler(cfg); err != nil {
			t.Fatalf("build handler with inline PEM: %v", err)
		}
	})

	t.Run("missing key file rejected", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("APNS_KEY_PATH", filepath.Join(t.TempDir(), "missing.p8"))
		t.Setenv("APNS_KEY_ID", "TESTKEY")
		t.Setenv("APNS_TEAM_ID", "TESTTEAM")
		t.Setenv("APNS_BUNDLE_ID", "com.example.triage")
		cfg, err := loadAppConfigFromEnv()
		if err != nil {
			t.Fatalf("load config: %v", err)
		}
		if _, err := buildHandler(cfg); err == nil {
			t.Fatal("expected missing key file to fail")
		}
	})
}

func TestEndToEndFromEnvironment(t *testing.T) {
	clearRelayEnv(t)
	mockAPNs := newMockAPNS(t)
	oidcServer := newTestOIDCServer(t)
	keyPath := writeTestAPNSKeyFile(t)

	t.Setenv("APNS_RELAY_ADDR", "127.0.0.1:18091")
	t.Setenv("APNS_RELAY_AUTH_TOKEN", "env-secret")
	t.Setenv("APNS_KEY_PATH", keyPath)
	t.Setenv("APNS_KEY_ID", "TESTKEY")
	t.Setenv("APNS_TEAM_ID", "TESTTEAM")
	t.Setenv("APNS_BUNDLE_ID", "com.example.triage")
	t.Setenv("APNS_ENVIRONMENT", "production")
	t.Setenv("APNS_BASE_URL", mockAPNs.server.URL)
	t.Setenv("OIDC_ISSUER_URL", oidcServer.URL)
	t.Setenv("OIDC_AUDIENCE", "triage-web")
	t.Setenv("OIDC_GROUPS_CLAIM", "groups")

	cfg, err := loadAppConfigFromEnv()
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	if cfg.Addr != "127.0.0.1:18091" || cfg.AuthToken != "env-secret" || !cfg.APNS.Enabled || cfg.OIDC.IssuerURL != oidcServer.URL {
		t.Fatalf("unexpected env config: %+v", cfg)
	}
	// The OIDC test server uses plain HTTP; enable the explicit test-only
	// override without touching production defaults.
	cfg.OIDC.AllowInsecureHTTPForTesting = true
	handler, err := buildHandler(cfg)
	if err != nil {
		t.Fatalf("build handler: %v", err)
	}

	healthRec := doRequest(handler, http.MethodGet, "/healthz", "", "")
	if healthRec.Code != http.StatusOK {
		t.Fatalf("expected health 200, got %d", healthRec.Code)
	}
	var health healthResponse
	if err := json.Unmarshal(healthRec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode health: %v", err)
	}
	if health.Status != "ok" || health.Service != "apns-relay" || !health.APNSConfigured || !health.OIDCConfigured {
		t.Fatalf("unexpected health: %+v", health)
	}

	// Auth is enforced on API endpoints but health stays accessible.
	if rec := doRequest(handler, http.MethodPost, "/v1/apns/send", "", `{"device_token":"tok","push_type":"alert","body":"hi"}`); rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 without auth, got %d", rec.Code)
	}

	alertBody := `{"device_token":"tok-env","push_type":"critical","title":"Critical","body":"Outage","incident_id":"inc_env","severity":"critical"}`
	sendRec := doRequest(handler, http.MethodPost, "/v1/apns/send", "env-secret", alertBody)
	if sendRec.Code != http.StatusOK {
		t.Fatalf("expected send 200, got %d: %s", sendRec.Code, sendRec.Body.String())
	}
	var sendResult apns.SendResult
	if err := json.Unmarshal(sendRec.Body.Bytes(), &sendResult); err != nil {
		t.Fatalf("decode send result: %v", err)
	}
	if !sendResult.OK || sendResult.ApnsID != "mock-apns-id" {
		t.Fatalf("unexpected send result: %+v", sendResult)
	}
	captured := mockAPNs.lastRequest(t)
	if captured.Path != "/3/device/tok-env" || captured.Headers.Get("apns-push-type") != "alert" {
		t.Fatalf("unexpected APNs request: %+v", captured)
	}
	var payload map[string]any
	if err := json.Unmarshal(captured.Body, &payload); err != nil {
		t.Fatalf("decode APNs payload: %v", err)
	}
	aps := payload["aps"].(map[string]any)
	if aps["interruption-level"] != "critical" || aps["category"] != apns.CategoryIncidentCritical {
		t.Fatalf("unexpected critical payload: %v", aps)
	}

	claims := map[string]any{
		"iss":                oidcServer.URL,
		"aud":                "triage-web",
		"sub":                "user-env",
		"preferred_username": "env-user",
		"email":              "env-user@example.com",
		"groups":             []string{"triage-admins"},
		"exp":                time.Now().Add(10 * time.Minute).Unix(),
	}
	token := signTestES256Token(t, oidcServer.key, oidcServer.kid, claims)
	tokenPayload, _ := json.Marshal(map[string]string{"token": token})
	verifyRec := doRequest(handler, http.MethodPost, "/v1/oidc/verify", "env-secret", string(tokenPayload))
	if verifyRec.Code != http.StatusOK {
		t.Fatalf("expected verify 200, got %d: %s", verifyRec.Code, verifyRec.Body.String())
	}
	var verifyResult oidc.Result
	if err := json.Unmarshal(verifyRec.Body.Bytes(), &verifyResult); err != nil {
		t.Fatalf("decode verify result: %v", err)
	}
	if !verifyResult.Valid || verifyResult.Subject != "user-env" || verifyResult.Actor != "env-user" {
		t.Fatalf("unexpected verify result: %+v", verifyResult)
	}
	if !reflect.DeepEqual(verifyResult.Groups, []string{"triage-admins"}) {
		t.Fatalf("unexpected groups: %v", verifyResult.Groups)
	}
}

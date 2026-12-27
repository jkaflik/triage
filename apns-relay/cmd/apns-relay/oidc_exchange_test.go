package main

import (
	"crypto/ecdsa"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jkaflik/triage/apns-relay/internal/oidc"
)

const testRelayClientSecret = "relay-client-secret-value"

type relayOIDCProvider struct {
	*httptest.Server
	key *ecdsa.PrivateKey
	kid string

	mu                 sync.Mutex
	tokenStatus        int
	tokenResponse      any
	tokenRaw           string
	tokenCalls         int
	lastTokenForm      url.Values
	lastTokenContentTy string
}

func newRelayOIDCProvider(t *testing.T) *relayOIDCProvider {
	t.Helper()
	p := &relayOIDCProvider{
		key:         generateTestECKey(t),
		kid:         "ec-1",
		tokenStatus: http.StatusOK,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		baseURL := "http://" + r.Host
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":         baseURL,
			"jwks_uri":       baseURL + "/jwks",
			"token_endpoint": baseURL + "/token",
		})
	})
	mux.HandleFunc("GET /jwks", func(w http.ResponseWriter, _ *http.Request) {
		x := make([]byte, 32)
		y := make([]byte, 32)
		p.key.PublicKey.X.FillBytes(x)
		p.key.PublicKey.Y.FillBytes(y)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"keys": []map[string]any{{
				"kty": "EC",
				"kid": p.kid,
				"use": "sig",
				"alg": "ES256",
				"crv": "P-256",
				"x":   base64.RawURLEncoding.EncodeToString(x),
				"y":   base64.RawURLEncoding.EncodeToString(y),
			}},
		})
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		rawBody, _ := io.ReadAll(r.Body)
		form, _ := url.ParseQuery(string(rawBody))
		p.mu.Lock()
		p.tokenCalls++
		p.lastTokenForm = form
		p.lastTokenContentTy = r.Header.Get("Content-Type")
		status := p.tokenStatus
		response := p.tokenResponse
		raw := p.tokenRaw
		p.mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		if raw != "" {
			_, _ = io.WriteString(w, raw)
			return
		}
		if response != nil {
			_ = json.NewEncoder(w).Encode(response)
		}
	})
	p.Server = httptest.NewServer(mux)
	t.Cleanup(p.Close)
	return p
}

func (p *relayOIDCProvider) setTokenResponse(status int, response any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tokenStatus = status
	p.tokenResponse = response
	p.tokenRaw = ""
}

func (p *relayOIDCProvider) setTokenRaw(status int, raw string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tokenStatus = status
	p.tokenRaw = raw
	p.tokenResponse = nil
}

func (p *relayOIDCProvider) tokenRequest() (url.Values, string, int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	form := url.Values{}
	for key, values := range p.lastTokenForm {
		form[key] = append([]string(nil), values...)
	}
	return form, p.lastTokenContentTy, p.tokenCalls
}

func (p *relayOIDCProvider) claimsWithNonce(nonce string) map[string]any {
	claims := map[string]any{
		"iss":                p.URL,
		"aud":                "triage-client",
		"sub":                "user-1",
		"preferred_username": "alice",
		"email":              "alice@example.com",
		"groups":             []string{"triage-responders"},
		"exp":                time.Now().Add(10 * time.Minute).Unix(),
	}
	if nonce != "" {
		claims["nonce"] = nonce
	}
	return claims
}

func newRelayOIDCExchanger(t *testing.T, provider *relayOIDCProvider) *oidc.Exchanger {
	t.Helper()
	exchanger, err := oidc.NewExchanger(oidc.ExchangeConfig{
		ClientID:                    "triage-client",
		ClientSecret:                testRelayClientSecret,
		RedirectURIs:                []string{"https://app.example.com/callback"},
		Verifier:                    newTestOIDCVerifier(t, provider.URL, "triage-client"),
		AllowInsecureHTTPForTesting: true,
	})
	if err != nil {
		t.Fatalf("new OIDC exchanger: %v", err)
	}
	return exchanger
}

func assertNoStoreHeaders(t *testing.T, rec *httptest.ResponseRecorder) {
	t.Helper()
	if got := rec.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("expected Cache-Control no-store, got %q", got)
	}
	if got := rec.Header().Get("Pragma"); got != "no-cache" {
		t.Fatalf("expected Pragma no-cache, got %q", got)
	}
}

func TestOIDCExchangeHTTPHandlers(t *testing.T) {
	provider := newRelayOIDCProvider(t)
	exchanger := newRelayOIDCExchanger(t, provider)
	handler := newHandler(serverConfig{OIDCExchange: exchanger, AuthToken: "relay-secret"})

	t.Run("auth required", func(t *testing.T) {
		for _, path := range []string{"/v1/oidc/exchange", "/v1/oidc/refresh"} {
			if rec := doRequest(handler, http.MethodPost, path, "", `{}`); rec.Code != http.StatusUnauthorized {
				t.Fatalf("%s expected 401 without auth, got %d", path, rec.Code)
			}
			if rec := doRequest(handler, http.MethodPost, path, "wrong-secret", `{}`); rec.Code != http.StatusUnauthorized {
				t.Fatalf("%s expected 401 with wrong auth, got %d", path, rec.Code)
			}
		}
	})

	t.Run("unconfigured returns 503", func(t *testing.T) {
		unconfigured := newHandler(serverConfig{})
		for _, path := range []string{"/v1/oidc/exchange", "/v1/oidc/refresh"} {
			rec := doRequest(unconfigured, http.MethodPost, path, "", `{}`)
			if rec.Code != http.StatusServiceUnavailable {
				t.Fatalf("%s expected 503, got %d", path, rec.Code)
			}
			assertNoStoreHeaders(t, rec)
			var body map[string]any
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode error body: %v", err)
			}
			if body["error"] == "" || body["error"] == nil {
				t.Fatalf("expected error in body, got %v", body)
			}
		}
	})

	t.Run("invalid JSON returns 400", func(t *testing.T) {
		for _, path := range []string{"/v1/oidc/exchange", "/v1/oidc/refresh"} {
			rec := doRequest(handler, http.MethodPost, path, "relay-secret", `{"code":`)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("%s expected 400, got %d", path, rec.Code)
			}
			assertNoStoreHeaders(t, rec)
		}
	})

	t.Run("oversized body returns 413", func(t *testing.T) {
		oversized := fmt.Sprintf(`{"code":"%s"}`, strings.Repeat("a", maxRequestBodyBytes+1))
		for _, path := range []string{"/v1/oidc/exchange", "/v1/oidc/refresh"} {
			rec := doRequest(handler, http.MethodPost, path, "relay-secret", oversized)
			if rec.Code != http.StatusRequestEntityTooLarge {
				t.Fatalf("%s expected 413, got %d", path, rec.Code)
			}
			assertNoStoreHeaders(t, rec)
		}
	})

	t.Run("exchange success", func(t *testing.T) {
		idToken := signTestES256Token(t, provider.key, provider.kid, provider.claimsWithNonce("nonce-http"))
		provider.setTokenResponse(http.StatusOK, oidc.TokenResponse{
			IDToken:      idToken,
			AccessToken:  "access-http",
			RefreshToken: "refresh-http",
			ExpiresIn:    3600,
			TokenType:    "Bearer",
		})
		payload, _ := json.Marshal(map[string]string{
			"code":          "auth-code-http",
			"code_verifier": "pkce-verifier-http",
			"redirect_uri":  "https://app.example.com/callback",
			"nonce":         "nonce-http",
		})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/exchange", "relay-secret", string(payload))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		assertNoStoreHeaders(t, rec)
		if strings.Contains(rec.Body.String(), testRelayClientSecret) {
			t.Fatalf("response leaked client secret: %s", rec.Body.String())
		}
		var resp oidc.TokenResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode token response: %v", err)
		}
		if resp.IDToken != idToken || resp.AccessToken != "access-http" || resp.RefreshToken != "refresh-http" ||
			resp.ExpiresIn != 3600 || resp.TokenType != "Bearer" {
			t.Fatalf("unexpected token response: %+v", resp)
		}
		form, contentType, _ := provider.tokenRequest()
		if !strings.HasPrefix(contentType, "application/x-www-form-urlencoded") {
			t.Fatalf("unexpected token Content-Type: %q", contentType)
		}
		wantForm := map[string]string{
			"grant_type":    "authorization_code",
			"code":          "auth-code-http",
			"code_verifier": "pkce-verifier-http",
			"redirect_uri":  "https://app.example.com/callback",
			"client_id":     "triage-client",
			"client_secret": testRelayClientSecret,
		}
		for key, want := range wantForm {
			if got := form.Get(key); got != want {
				t.Fatalf("expected form %s=%q, got %q", key, want, got)
			}
		}
	})

	t.Run("exchange disallowed redirect returns 400", func(t *testing.T) {
		payload, _ := json.Marshal(map[string]string{
			"code":          "auth-code",
			"code_verifier": "pkce",
			"redirect_uri":  "https://evil.example.com/callback",
			"nonce":         "nonce",
		})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/exchange", "relay-secret", string(payload))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
		}
		assertNoStoreHeaders(t, rec)
		var exchangeErr oidc.ExchangeError
		if err := json.Unmarshal(rec.Body.Bytes(), &exchangeErr); err != nil {
			t.Fatalf("decode exchange error: %v", err)
		}
		if exchangeErr.Code != "invalid_redirect_uri" {
			t.Fatalf("expected invalid_redirect_uri, got %+v", exchangeErr)
		}
	})

	t.Run("exchange wrong nonce fails closed", func(t *testing.T) {
		idToken := signTestES256Token(t, provider.key, provider.kid, provider.claimsWithNonce("other-nonce"))
		provider.setTokenResponse(http.StatusOK, oidc.TokenResponse{IDToken: idToken})
		payload, _ := json.Marshal(map[string]string{
			"code":          "auth-code",
			"code_verifier": "pkce",
			"redirect_uri":  "https://app.example.com/callback",
			"nonce":         "expected-nonce",
		})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/exchange", "relay-secret", string(payload))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401, got %d: %s", rec.Code, rec.Body.String())
		}
		assertNoStoreHeaders(t, rec)
		var exchangeErr oidc.ExchangeError
		if err := json.Unmarshal(rec.Body.Bytes(), &exchangeErr); err != nil {
			t.Fatalf("decode exchange error: %v", err)
		}
		if exchangeErr.Code != "invalid_id_token" || !strings.Contains(exchangeErr.Reason, "nonce mismatch") {
			t.Fatalf("unexpected exchange error: %+v", exchangeErr)
		}
	})

	t.Run("refresh success", func(t *testing.T) {
		idToken := signTestES256Token(t, provider.key, provider.kid, provider.claimsWithNonce(""))
		provider.setTokenResponse(http.StatusOK, oidc.TokenResponse{
			IDToken:      idToken,
			AccessToken:  "refreshed-access",
			RefreshToken: "refreshed-refresh",
			ExpiresIn:    3600,
			TokenType:    "Bearer",
		})
		payload, _ := json.Marshal(map[string]string{"refresh_token": "old-refresh"})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/refresh", "relay-secret", string(payload))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		assertNoStoreHeaders(t, rec)
		var resp oidc.TokenResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode refresh response: %v", err)
		}
		if resp.IDToken != idToken || resp.AccessToken != "refreshed-access" || resp.RefreshToken != "refreshed-refresh" {
			t.Fatalf("unexpected refresh response: %+v", resp)
		}
		form, _, _ := provider.tokenRequest()
		if form.Get("grant_type") != "refresh_token" || form.Get("refresh_token") != "old-refresh" ||
			form.Get("client_id") != "triage-client" || form.Get("client_secret") != testRelayClientSecret {
			t.Fatalf("unexpected refresh form: %v", form)
		}
	})

	t.Run("refresh failure sanitized", func(t *testing.T) {
		provider.setTokenRaw(http.StatusBadRequest, `{"error":"invalid_grant","error_description":"refresh expired for `+testRelayClientSecret+`"}`)
		payload, _ := json.Marshal(map[string]string{"refresh_token": "expired-refresh"})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/refresh", "relay-secret", string(payload))
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400, got %d: %s", rec.Code, rec.Body.String())
		}
		assertNoStoreHeaders(t, rec)
		if strings.Contains(rec.Body.String(), testRelayClientSecret) {
			t.Fatalf("response leaked client secret: %s", rec.Body.String())
		}
		var exchangeErr oidc.ExchangeError
		if err := json.Unmarshal(rec.Body.Bytes(), &exchangeErr); err != nil {
			t.Fatalf("decode refresh error: %v", err)
		}
		if exchangeErr.Code != "invalid_grant" || exchangeErr.Reason != "upstream token endpoint rejected the authorization grant" {
			t.Fatalf("unexpected refresh error: %+v", exchangeErr)
		}
		if strings.Contains(exchangeErr.Reason, "expired") {
			t.Fatalf("upstream error description leaked in reason: %q", exchangeErr.Reason)
		}
	})

	t.Run("health indicates exchange configuration", func(t *testing.T) {
		rec := doRequest(handler, http.MethodGet, "/healthz", "", "")
		if rec.Code != http.StatusOK {
			t.Fatalf("expected health 200, got %d", rec.Code)
		}
		var health healthResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
			t.Fatalf("decode health: %v", err)
		}
		if !health.OIDCExchangeConfigured {
			t.Fatalf("expected oidc_exchange_configured true, got %+v", health)
		}
	})
}

func TestOIDCExchangeConfigValidation(t *testing.T) {
	t.Run("defaults leave exchange unconfigured", func(t *testing.T) {
		clearRelayEnv(t)
		cfg, err := loadAppConfigFromEnv()
		if err != nil {
			t.Fatalf("load config: %v", err)
		}
		if cfg.OIDC.ClientID != "" || cfg.OIDC.ClientSecret != "" || len(cfg.OIDC.RedirectURIs) != 0 {
			t.Fatalf("unexpected OIDC exchange defaults: %+v", cfg.OIDC)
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
		if health.OIDCConfigured || health.OIDCExchangeConfigured {
			t.Fatalf("expected OIDC exchange unconfigured, got %+v", health)
		}
	})

	tests := []struct {
		name       string
		env        map[string]string
		wantErrSub string
	}{
		{
			name: "secret without issuer",
			env: map[string]string{
				"OIDC_CLIENT_ID":     "triage-client",
				"OIDC_CLIENT_SECRET": "synthetic-secret-value",
			},
			wantErrSub: "OIDC_ISSUER_URL",
		},
		{
			name: "secret without client ID",
			env: map[string]string{
				"OIDC_ISSUER_URL":    "https://issuer.example.com",
				"OIDC_CLIENT_SECRET": "synthetic-secret-value",
			},
			wantErrSub: "OIDC_CLIENT_ID",
		},
		{
			name: "secret without issuer and client ID",
			env: map[string]string{
				"OIDC_CLIENT_SECRET": "synthetic-secret-value",
			},
			wantErrSub: "OIDC_ISSUER_URL",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			clearRelayEnv(t)
			for key, value := range tc.env {
				t.Setenv(key, value)
			}
			_, err := loadAppConfigFromEnv()
			if err == nil {
				t.Fatal("expected config validation error")
			}
			if !strings.Contains(err.Error(), tc.wantErrSub) {
				t.Fatalf("expected error containing %q, got %q", tc.wantErrSub, err.Error())
			}
			if strings.Contains(err.Error(), "synthetic-secret-value") {
				t.Fatalf("config error leaked client secret: %q", err.Error())
			}
		})
	}

	t.Run("valid configuration parses exchange fields", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("OIDC_ISSUER_URL", "https://issuer.example.com")
		t.Setenv("OIDC_CLIENT_ID", "triage-client")
		t.Setenv("OIDC_CLIENT_SECRET", "synthetic-secret-value")
		t.Setenv("OIDC_REDIRECT_URIS", " https://app.example.com/callback , https://app.example.com/alt ,, ")
		cfg, err := loadAppConfigFromEnv()
		if err != nil {
			t.Fatalf("load config: %v", err)
		}
		if cfg.OIDC.IssuerURL != "https://issuer.example.com" ||
			cfg.OIDC.ClientID != "triage-client" ||
			cfg.OIDC.ClientSecret != "synthetic-secret-value" ||
			cfg.OIDC.Audience != "triage-client" {
			t.Fatalf("unexpected OIDC config: %+v", cfg.OIDC)
		}
		wantRedirects := []string{"https://app.example.com/callback", "https://app.example.com/alt"}
		if !reflect.DeepEqual(cfg.OIDC.RedirectURIs, wantRedirects) {
			t.Fatalf("expected redirect URIs %v, got %v", wantRedirects, cfg.OIDC.RedirectURIs)
		}
		handler, err := buildHandler(cfg)
		if err != nil {
			t.Fatalf("build handler: %v", err)
		}
		rec := doRequest(handler, http.MethodGet, "/healthz", "", "")
		if rec.Code != http.StatusOK {
			t.Fatalf("expected health 200, got %d", rec.Code)
		}
		if strings.Contains(rec.Body.String(), "synthetic-secret-value") {
			t.Fatalf("health response leaked client secret: %s", rec.Body.String())
		}
		var health healthResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &health); err != nil {
			t.Fatalf("decode health: %v", err)
		}
		if !health.OIDCConfigured || !health.OIDCExchangeConfigured {
			t.Fatalf("expected OIDC and exchange configured, got %+v", health)
		}
	})

	t.Run("audience can differ from client ID", func(t *testing.T) {
		clearRelayEnv(t)
		t.Setenv("OIDC_ISSUER_URL", "https://issuer.example.com")
		t.Setenv("OIDC_CLIENT_ID", "triage-client")
		t.Setenv("OIDC_AUDIENCE", "triage-api")
		t.Setenv("OIDC_CLIENT_SECRET", "synthetic-secret-value")
		cfg, err := loadAppConfigFromEnv()
		if err != nil {
			t.Fatalf("load config: %v", err)
		}
		if cfg.OIDC.Audience != "triage-api" || cfg.OIDC.ClientID != "triage-client" {
			t.Fatalf("unexpected audience/client ID: %+v", cfg.OIDC)
		}
	})
}

func TestOIDCExchangeRequiresClientSecret(t *testing.T) {
	for _, secret := range []string{"", "   "} {
		name := "missing secret"
		if secret != "" {
			name = "blank secret"
		}
		t.Run(name, func(t *testing.T) {
			clearRelayEnv(t)
			t.Setenv("OIDC_ISSUER_URL", "https://issuer.example.com")
			t.Setenv("OIDC_AUDIENCE", "triage-api")
			t.Setenv("OIDC_CLIENT_ID", "triage-client")
			t.Setenv("OIDC_CLIENT_SECRET", secret)
			t.Setenv("OIDC_REDIRECT_URIS", "https://app.example.com/callback")

			cfg, err := loadAppConfigFromEnv()
			if err != nil {
				t.Fatalf("load config: %v", err)
			}
			if cfg.OIDC.IssuerURL == "" || cfg.OIDC.ClientID == "" || cfg.OIDC.ClientSecret != "" {
				t.Fatalf("unexpected OIDC config: %+v", cfg.OIDC)
			}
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
			if !health.OIDCConfigured || health.OIDCExchangeConfigured {
				t.Fatalf("expected verifier configured and exchange unconfigured, got %+v", health)
			}
			for _, path := range []string{"/v1/oidc/exchange", "/v1/oidc/refresh"} {
				rec := doRequest(handler, http.MethodPost, path, "", `{}`)
				if rec.Code != http.StatusServiceUnavailable {
					t.Fatalf("%s expected 503, got %d: %s", path, rec.Code, rec.Body.String())
				}
			}
		})
	}
}

func TestOIDCExchangeValidatesClientIDAudience(t *testing.T) {
	clearRelayEnv(t)
	provider := newRelayOIDCProvider(t)

	t.Setenv("OIDC_ISSUER_URL", provider.URL)
	t.Setenv("OIDC_CLIENT_ID", "triage-client")
	t.Setenv("OIDC_AUDIENCE", "triage-api")
	t.Setenv("OIDC_CLIENT_SECRET", testRelayClientSecret)
	t.Setenv("OIDC_REDIRECT_URIS", "https://app.example.com/callback")

	cfg, err := loadAppConfigFromEnv()
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	cfg.OIDC.AllowInsecureHTTPForTesting = true
	handler, err := buildHandler(cfg)
	if err != nil {
		t.Fatalf("build handler: %v", err)
	}

	exchangePayload, _ := json.Marshal(map[string]string{
		"code":          "auth-code",
		"code_verifier": "pkce-verifier",
		"redirect_uri":  "https://app.example.com/callback",
		"nonce":         "nonce-123",
	})

	t.Run("exchange accepts ID token audience matching client ID", func(t *testing.T) {
		idToken := signTestES256Token(t, provider.key, provider.kid, provider.claimsWithNonce("nonce-123"))
		provider.setTokenResponse(http.StatusOK, oidc.TokenResponse{IDToken: idToken, AccessToken: "access"})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/exchange", "", string(exchangePayload))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected exchange 200, got %d: %s", rec.Code, rec.Body.String())
		}
		var resp oidc.TokenResponse
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode token response: %v", err)
		}
		if resp.IDToken != idToken {
			t.Fatalf("unexpected token response: %+v", resp)
		}
	})

	var apiAudienceToken string
	t.Run("exchange rejects ID token audience matching API audience", func(t *testing.T) {
		claims := provider.claimsWithNonce("nonce-123")
		claims["aud"] = "triage-api"
		apiAudienceToken = signTestES256Token(t, provider.key, provider.kid, claims)
		provider.setTokenResponse(http.StatusOK, oidc.TokenResponse{IDToken: apiAudienceToken, AccessToken: "access"})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/exchange", "", string(exchangePayload))
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected exchange 401, got %d: %s", rec.Code, rec.Body.String())
		}
		var exchangeErr oidc.ExchangeError
		if err := json.Unmarshal(rec.Body.Bytes(), &exchangeErr); err != nil {
			t.Fatalf("decode exchange error: %v", err)
		}
		if exchangeErr.Code != "invalid_id_token" || !strings.Contains(exchangeErr.Reason, "audience mismatch") {
			t.Fatalf("unexpected exchange error: %+v", exchangeErr)
		}
	})

	t.Run("verify still accepts API audience token", func(t *testing.T) {
		if apiAudienceToken == "" {
			t.Fatal("missing API audience token from prior subtest")
		}
		payload, _ := json.Marshal(map[string]string{"token": apiAudienceToken})
		rec := doRequest(handler, http.MethodPost, "/v1/oidc/verify", "", string(payload))
		if rec.Code != http.StatusOK {
			t.Fatalf("expected verify 200, got %d: %s", rec.Code, rec.Body.String())
		}
		var result oidc.Result
		if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
			t.Fatalf("decode verify result: %v", err)
		}
		if !result.Valid {
			t.Fatalf("expected API audience token to verify, got %+v", result)
		}
	})
}

func TestEndToEndOIDCExchangeFromEnvironment(t *testing.T) {
	clearRelayEnv(t)
	provider := newRelayOIDCProvider(t)

	t.Setenv("OIDC_ISSUER_URL", provider.URL)
	t.Setenv("OIDC_CLIENT_ID", "triage-client")
	t.Setenv("OIDC_CLIENT_SECRET", testRelayClientSecret)
	t.Setenv("OIDC_REDIRECT_URIS", "https://app.example.com/callback")

	cfg, err := loadAppConfigFromEnv()
	if err != nil {
		t.Fatalf("load config: %v", err)
	}
	cfg.OIDC.AllowInsecureHTTPForTesting = true
	handler, err := buildHandler(cfg)
	if err != nil {
		t.Fatalf("build handler: %v", err)
	}

	healthRec := doRequest(handler, http.MethodGet, "/healthz", "", "")
	var health healthResponse
	if err := json.Unmarshal(healthRec.Body.Bytes(), &health); err != nil {
		t.Fatalf("decode health: %v", err)
	}
	if !health.OIDCConfigured || !health.OIDCExchangeConfigured {
		t.Fatalf("expected OIDC exchange configured, got %+v", health)
	}

	idToken := signTestES256Token(t, provider.key, provider.kid, provider.claimsWithNonce("nonce-e2e"))
	provider.setTokenResponse(http.StatusOK, oidc.TokenResponse{
		IDToken:      idToken,
		AccessToken:  "e2e-access",
		RefreshToken: "e2e-refresh",
		ExpiresIn:    3600,
		TokenType:    "Bearer",
	})
	payload, _ := json.Marshal(map[string]string{
		"code":          "e2e-code",
		"code_verifier": "e2e-pkce",
		"redirect_uri":  "https://app.example.com/callback",
		"nonce":         "nonce-e2e",
	})
	rec := doRequest(handler, http.MethodPost, "/v1/oidc/exchange", "", string(payload))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected exchange 200, got %d: %s", rec.Code, rec.Body.String())
	}
	assertNoStoreHeaders(t, rec)
	var resp oidc.TokenResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode token response: %v", err)
	}
	if resp.IDToken != idToken || resp.AccessToken != "e2e-access" || resp.RefreshToken != "e2e-refresh" {
		t.Fatalf("unexpected token response: %+v", resp)
	}
	form, _, _ := provider.tokenRequest()
	if form.Get("client_id") != "triage-client" || form.Get("client_secret") != testRelayClientSecret {
		t.Fatalf("unexpected token form: %v", form)
	}
}

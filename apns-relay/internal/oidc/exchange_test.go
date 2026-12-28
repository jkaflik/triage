package oidc

import (
	"context"
	"crypto/ecdsa"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

const testExchangeClientSecret = "super-secret-client-value"

type capturedTokenRequest struct {
	Method      string
	Path        string
	ContentType string
	Form        url.Values
	RawBody     string
}

type exchangeTestProvider struct {
	t      *testing.T
	server *httptest.Server
	key    *ecdsa.PrivateKey
	kid    string

	mu                    sync.Mutex
	tokenStatus           int
	tokenJSON             any
	tokenRaw              string
	tokenLocation         string
	tokenEndpointOverride string
	omitTokenEndpoint     bool
	discoveryHits         int
	jwksHits              int
	tokenCalls            int
	lastToken             capturedTokenRequest
}

func newExchangeTestProvider(t *testing.T) *exchangeTestProvider {
	t.Helper()
	p := &exchangeTestProvider{
		t:           t,
		key:         mustECKey(t),
		kid:         "ec-1",
		tokenStatus: http.StatusOK,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		p.discoveryHits++
		override := p.tokenEndpointOverride
		omit := p.omitTokenEndpoint
		p.mu.Unlock()

		baseURL := "http://" + r.Host
		tokenEndpoint := override
		if tokenEndpoint == "" {
			tokenEndpoint = baseURL + "/token"
		}
		doc := map[string]any{
			"issuer":   baseURL,
			"jwks_uri": baseURL + "/jwks",
		}
		if !omit {
			doc["token_endpoint"] = tokenEndpoint
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(doc)
	})
	mux.HandleFunc("GET /jwks", func(w http.ResponseWriter, _ *http.Request) {
		p.mu.Lock()
		p.jwksHits++
		p.mu.Unlock()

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
				"x":   base64URL(x),
				"y":   base64URL(y),
			}},
		})
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			http.NotFound(w, r)
			return
		}
		rawBody, _ := io.ReadAll(r.Body)
		form, _ := url.ParseQuery(string(rawBody))
		p.mu.Lock()
		p.tokenCalls++
		p.lastToken = capturedTokenRequest{
			Method:      r.Method,
			Path:        r.URL.Path,
			ContentType: r.Header.Get("Content-Type"),
			Form:        form,
			RawBody:     string(rawBody),
		}
		status := p.tokenStatus
		payload := p.tokenJSON
		raw := p.tokenRaw
		location := p.tokenLocation
		p.mu.Unlock()

		if status == 0 {
			status = http.StatusOK
		}
		if location != "" {
			w.Header().Set("Location", location)
		}
		if raw != "" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(status)
			_, _ = io.WriteString(w, raw)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		if payload != nil {
			_ = json.NewEncoder(w).Encode(payload)
		}
	})
	p.server = httptest.NewServer(mux)
	t.Cleanup(p.server.Close)
	return p
}

func base64URL(data []byte) string {
	return base64.RawURLEncoding.EncodeToString(data)
}

func (p *exchangeTestProvider) setTokenResponse(status int, resp any) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tokenStatus = status
	p.tokenJSON = resp
	p.tokenRaw = ""
	p.tokenLocation = ""
}

func (p *exchangeTestProvider) setTokenRaw(status int, raw string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tokenStatus = status
	p.tokenRaw = raw
	p.tokenJSON = nil
	p.tokenLocation = ""
}

func (p *exchangeTestProvider) setTokenLocation(location string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tokenLocation = location
}

func (p *exchangeTestProvider) setTokenEndpointOverride(endpoint string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.tokenEndpointOverride = endpoint
}

func (p *exchangeTestProvider) setOmitTokenEndpoint(omit bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.omitTokenEndpoint = omit
}

func (p *exchangeTestProvider) lastTokenRequest() capturedTokenRequest {
	p.mu.Lock()
	defer p.mu.Unlock()
	form := url.Values{}
	for key, values := range p.lastToken.Form {
		form[key] = append([]string(nil), values...)
	}
	captured := p.lastToken
	captured.Form = form
	return captured
}

func (p *exchangeTestProvider) counts() (discovery, jwks, token int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.discoveryHits, p.jwksHits, p.tokenCalls
}

func (p *exchangeTestProvider) claims(now time.Time, nonce string) map[string]any {
	claims := map[string]any{
		"iss":    p.server.URL,
		"aud":    "triage-client",
		"sub":    "user-1",
		"email":  "alice@example.com",
		"groups": []string{"triage-responders"},
		"exp":    now.Add(10 * time.Minute).Unix(),
	}
	if nonce != "" {
		claims["nonce"] = nonce
	}
	return claims
}

func (p *exchangeTestProvider) signIDToken(t *testing.T, now time.Time, nonce string) string {
	t.Helper()
	return signES256Token(t, p.key, p.kid, p.claims(now, nonce))
}

func newExchangeTestVerifier(t *testing.T, provider *exchangeTestProvider, now time.Time) *Verifier {
	t.Helper()
	verifier, err := NewVerifier(Config{
		IssuerURL:                   provider.server.URL,
		Audience:                    "triage-client",
		AllowInsecureHTTPForTesting: true,
		Now:                         fixedClock(now),
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}
	return verifier
}

func newExchangeTestExchanger(t *testing.T, provider *exchangeTestProvider, now time.Time, mutate func(*ExchangeConfig)) *Exchanger {
	t.Helper()
	cfg := ExchangeConfig{
		ClientID:                    "triage-client",
		ClientSecret:                testExchangeClientSecret,
		RedirectURIs:                []string{"https://app.example.com/callback", "https://app.example.com/alt"},
		Verifier:                    newExchangeTestVerifier(t, provider, now),
		AllowInsecureHTTPForTesting: true,
	}
	if mutate != nil {
		mutate(&cfg)
	}
	exchanger, err := NewExchanger(cfg)
	if err != nil {
		t.Fatalf("new exchanger: %v", err)
	}
	return exchanger
}

func TestExchangerExchangeCodeSuccess(t *testing.T) {
	provider := newExchangeTestProvider(t)
	now := time.Unix(1_800_000_000, 0).UTC()
	exchanger := newExchangeTestExchanger(t, provider, now, nil)

	idToken := provider.signIDToken(t, now, "nonce-123")
	provider.setTokenResponse(http.StatusOK, TokenResponse{
		IDToken:      idToken,
		AccessToken:  "access-token-1",
		RefreshToken: "refresh-token-1",
		ExpiresIn:    3600,
		TokenType:    "Bearer",
	})

	resp, exchangeErr := exchanger.ExchangeCode(
		context.Background(),
		"auth-code-1",
		"pkce-verifier-1",
		"https://app.example.com/callback",
		"nonce-123",
	)
	if exchangeErr != nil {
		t.Fatalf("unexpected exchange error: %+v", exchangeErr)
	}
	if resp.IDToken != idToken || resp.AccessToken != "access-token-1" || resp.RefreshToken != "refresh-token-1" ||
		resp.ExpiresIn != 3600 || resp.TokenType != "Bearer" {
		t.Fatalf("unexpected token response: %+v", resp)
	}

	captured := provider.lastTokenRequest()
	if captured.Method != http.MethodPost {
		t.Fatalf("expected POST to token endpoint, got %q", captured.Method)
	}
	if captured.Path != "/token" {
		t.Fatalf("unexpected token endpoint path: %q", captured.Path)
	}
	if !strings.HasPrefix(captured.ContentType, "application/x-www-form-urlencoded") {
		t.Fatalf("unexpected Content-Type: %q", captured.ContentType)
	}
	wantForm := map[string]string{
		"grant_type":    "authorization_code",
		"code":          "auth-code-1",
		"redirect_uri":  "https://app.example.com/callback",
		"client_id":     "triage-client",
		"client_secret": testExchangeClientSecret,
		"code_verifier": "pkce-verifier-1",
	}
	for key, want := range wantForm {
		if got := captured.Form.Get(key); got != want {
			t.Fatalf("expected form %s=%q, got %q", key, want, got)
		}
	}

	discovery, jwks, token := provider.counts()
	if discovery != 1 || jwks != 1 || token != 1 {
		t.Fatalf("expected 1 discovery, 1 jwks, 1 token call; got %d/%d/%d", discovery, jwks, token)
	}

	// Refresh must reuse the cached discovery document and verify the new ID token.
	refreshIDToken := provider.signIDToken(t, now, "unused-nonce")
	provider.setTokenResponse(http.StatusOK, TokenResponse{
		IDToken:      refreshIDToken,
		AccessToken:  "access-token-2",
		RefreshToken: "refresh-token-2",
		ExpiresIn:    3600,
		TokenType:    "Bearer",
	})
	refreshResp, exchangeErr := exchanger.Refresh(context.Background(), "refresh-token-1")
	if exchangeErr != nil {
		t.Fatalf("unexpected refresh error: %+v", exchangeErr)
	}
	if refreshResp.IDToken != refreshIDToken || refreshResp.AccessToken != "access-token-2" ||
		refreshResp.RefreshToken != "refresh-token-2" {
		t.Fatalf("unexpected refresh response: %+v", refreshResp)
	}
	discovery, jwks, token = provider.counts()
	if discovery != 1 || jwks != 1 || token != 2 {
		t.Fatalf("expected cached metadata after refresh (1/1/2), got %d/%d/%d", discovery, jwks, token)
	}
	refreshCaptured := provider.lastTokenRequest()
	if refreshCaptured.Form.Get("grant_type") != "refresh_token" ||
		refreshCaptured.Form.Get("refresh_token") != "refresh-token-1" ||
		refreshCaptured.Form.Get("client_id") != "triage-client" ||
		refreshCaptured.Form.Get("client_secret") != testExchangeClientSecret {
		t.Fatalf("unexpected refresh form: %v", refreshCaptured.Form)
	}
	if refreshCaptured.Form.Has("code_verifier") || refreshCaptured.Form.Has("code") {
		t.Fatalf("refresh grant must not send authorization code fields: %v", refreshCaptured.Form)
	}
}

func TestExchangerExchangeCodeValidationFailures(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	tests := []struct {
		name        string
		code        string
		verifier    string
		redirectURI string
		nonce       string
		wantCode    string
	}{
		{name: "missing code", code: "", verifier: "v", redirectURI: "https://app.example.com/callback", nonce: "nonce", wantCode: "invalid_request"},
		{name: "blank code", code: "   ", verifier: "v", redirectURI: "https://app.example.com/callback", nonce: "nonce", wantCode: "invalid_request"},
		{name: "missing redirect", code: "code", verifier: "v", redirectURI: "", nonce: "nonce", wantCode: "invalid_request"},
		{name: "blank redirect", code: "code", verifier: "v", redirectURI: "   ", nonce: "nonce", wantCode: "invalid_request"},
		{name: "disallowed redirect", code: "code", verifier: "v", redirectURI: "https://evil.example.com/callback", nonce: "nonce", wantCode: "invalid_redirect_uri"},
		{name: "redirect prefix not allowed", code: "code", verifier: "v", redirectURI: "https://app.example.com/callback/extra", nonce: "nonce", wantCode: "invalid_redirect_uri"},
		{name: "missing code_verifier", code: "code", verifier: "", redirectURI: "https://app.example.com/callback", nonce: "nonce", wantCode: "invalid_request"},
		{name: "blank code_verifier", code: "code", verifier: "   ", redirectURI: "https://app.example.com/callback", nonce: "nonce", wantCode: "invalid_request"},
		{name: "missing nonce", code: "code", verifier: "v", redirectURI: "https://app.example.com/callback", nonce: "", wantCode: "invalid_request"},
		{name: "blank nonce", code: "code", verifier: "v", redirectURI: "https://app.example.com/callback", nonce: "   ", wantCode: "invalid_request"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			provider := newExchangeTestProvider(t)
			exchanger := newExchangeTestExchanger(t, provider, now, nil)
			_, exchangeErr := exchanger.ExchangeCode(context.Background(), tc.code, tc.verifier, tc.redirectURI, tc.nonce)
			if exchangeErr == nil {
				t.Fatal("expected validation error")
			}
			if exchangeErr.StatusCode != http.StatusBadRequest {
				t.Fatalf("expected 400, got %d (%+v)", exchangeErr.StatusCode, exchangeErr)
			}
			if exchangeErr.Code != tc.wantCode {
				t.Fatalf("expected code %q, got %q", tc.wantCode, exchangeErr.Code)
			}
			discovery, jwks, token := provider.counts()
			if discovery != 0 || jwks != 0 || token != 0 {
				t.Fatalf("validation failure must not call provider: discovery=%d jwks=%d token=%d", discovery, jwks, token)
			}
		})
	}
}

func TestExchangerExchangeCodeUpstreamErrors(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	tests := []struct {
		name            string
		setup           func(t *testing.T, provider *exchangeTestProvider)
		wantStatus      int
		wantCode        string
		wantReason      string
		forbidSubs      []string
		forbidSecret    bool
		wantTokenCalled bool
	}{
		{
			name: "upstream 400 JSON error uses static reason",
			setup: func(_ *testing.T, provider *exchangeTestProvider) {
				provider.setTokenRaw(http.StatusBadRequest, `{"error":"invalid_grant","error_description":"code expired for `+testExchangeClientSecret+`"}`)
			},
			wantStatus:      http.StatusBadRequest,
			wantCode:        "invalid_grant",
			wantReason:      "upstream token endpoint rejected the authorization grant",
			forbidSubs:      []string{"code expired", "[redacted]"},
			forbidSecret:    true,
			wantTokenCalled: true,
		},
		{
			name: "upstream error field echoing secret mapped to upstream_error",
			setup: func(_ *testing.T, provider *exchangeTestProvider) {
				provider.setTokenRaw(http.StatusBadRequest, `{"error":"`+testExchangeClientSecret+`","error_description":"echo `+testExchangeClientSecret+`"}`)
			},
			wantStatus:      http.StatusBadRequest,
			wantCode:        "upstream_error",
			wantReason:      "upstream token endpoint returned HTTP 400",
			forbidSecret:    true,
			wantTokenCalled: true,
		},
		{
			name: "unknown upstream error code mapped to upstream_error",
			setup: func(_ *testing.T, provider *exchangeTestProvider) {
				provider.setTokenRaw(http.StatusBadRequest, `{"error":"unexpected_failure","error_description":"secret echo"}`)
			},
			wantStatus:      http.StatusBadRequest,
			wantCode:        "upstream_error",
			wantReason:      "upstream token endpoint returned HTTP 400",
			forbidSubs:      []string{"unexpected_failure", "secret echo"},
			forbidSecret:    true,
			wantTokenCalled: true,
		},
		{
			name: "upstream 401 non-JSON body not echoed",
			setup: func(_ *testing.T, provider *exchangeTestProvider) {
				provider.setTokenRaw(http.StatusUnauthorized, "secret echo "+testExchangeClientSecret)
			},
			wantStatus:      http.StatusBadRequest,
			wantCode:        "upstream_error",
			wantReason:      "upstream token endpoint returned HTTP 401",
			forbidSubs:      []string{"secret echo"},
			forbidSecret:    true,
			wantTokenCalled: true,
		},
		{
			name: "upstream 500 JSON error uses static reason",
			setup: func(_ *testing.T, provider *exchangeTestProvider) {
				provider.setTokenRaw(http.StatusInternalServerError, `{"error":"server_error","error_description":"provider unavailable"}`)
			},
			wantStatus:      http.StatusBadGateway,
			wantCode:        "server_error",
			wantReason:      "upstream token endpoint encountered a server error",
			forbidSubs:      []string{"provider unavailable"},
			forbidSecret:    true,
			wantTokenCalled: true,
		},
		{
			name: "upstream 503 raw body not echoed",
			setup: func(_ *testing.T, provider *exchangeTestProvider) {
				provider.setTokenRaw(http.StatusServiceUnavailable, `unavailable `+testExchangeClientSecret)
			},
			wantStatus:      http.StatusBadGateway,
			wantCode:        "upstream_error",
			wantReason:      "upstream token endpoint returned HTTP 503",
			forbidSecret:    true,
			wantTokenCalled: true,
		},
		{
			name: "upstream redirect not followed",
			setup: func(_ *testing.T, provider *exchangeTestProvider) {
				provider.setTokenResponse(http.StatusFound, map[string]any{"redirect": true})
				provider.setTokenLocation("https://other.example.com/token")
			},
			wantStatus:      http.StatusBadGateway,
			wantCode:        "upstream_error",
			wantReason:      "upstream token endpoint returned HTTP 302",
			forbidSecret:    true,
			wantTokenCalled: true,
		},
		{
			name: "network failure",
			setup: func(t *testing.T, provider *exchangeTestProvider) {
				dead := httptest.NewServer(http.NotFoundHandler())
				deadURL := dead.URL
				dead.Close()
				provider.setTokenEndpointOverride(deadURL + "/token")
			},
			wantStatus:      http.StatusBadGateway,
			wantCode:        "upstream_unavailable",
			wantReason:      "upstream token endpoint unavailable",
			forbidSecret:    true,
			wantTokenCalled: false,
		},
		{
			name: "oversized token response",
			setup: func(_ *testing.T, provider *exchangeTestProvider) {
				provider.setTokenRaw(http.StatusOK, `{"id_token":"`+strings.Repeat("a", maxTokenResponseBytes)+`"}`)
			},
			wantStatus:      http.StatusBadGateway,
			wantCode:        "invalid_token_response",
			wantReason:      "token endpoint response too large",
			forbidSecret:    true,
			wantTokenCalled: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			provider := newExchangeTestProvider(t)
			exchanger := newExchangeTestExchanger(t, provider, now, nil)
			tc.setup(t, provider)

			_, exchangeErr := exchanger.ExchangeCode(
				context.Background(),
				"auth-code",
				"pkce-verifier",
				"https://app.example.com/callback",
				"nonce-123",
			)
			if exchangeErr == nil {
				t.Fatal("expected upstream error")
			}
			if exchangeErr.StatusCode != tc.wantStatus {
				t.Fatalf("expected status %d, got %d (%+v)", tc.wantStatus, exchangeErr.StatusCode, exchangeErr)
			}
			if exchangeErr.Code != tc.wantCode {
				t.Fatalf("expected code %q, got %q", tc.wantCode, exchangeErr.Code)
			}
			if exchangeErr.Reason != tc.wantReason {
				t.Fatalf("expected static reason %q, got %q", tc.wantReason, exchangeErr.Reason)
			}
			for _, sub := range tc.forbidSubs {
				if strings.Contains(exchangeErr.Reason, sub) {
					t.Fatalf("reason leaked upstream text %q: %q", sub, exchangeErr.Reason)
				}
			}
			if tc.forbidSecret {
				if strings.Contains(exchangeErr.Reason, testExchangeClientSecret) || strings.Contains(exchangeErr.Error(), testExchangeClientSecret) {
					t.Fatalf("client secret leaked in error: %+v", exchangeErr)
				}
			}
			_, _, tokenCalls := provider.counts()
			if tc.wantTokenCalled && tokenCalls == 0 {
				t.Fatal("expected token endpoint to be called")
			}
			if !tc.wantTokenCalled && tokenCalls != 0 {
				t.Fatalf("expected token endpoint not to be called, got %d calls", tokenCalls)
			}
		})
	}
}

func TestExchangerDoesNotFollowTokenEndpointRedirect(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	provider := newExchangeTestProvider(t)
	exchanger := newExchangeTestExchanger(t, provider, now, nil)

	var targetHits int
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		targetHits++
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"id_token":"redirected"}`)
	}))
	t.Cleanup(target.Close)

	provider.setTokenResponse(http.StatusTemporaryRedirect, map[string]any{"redirect": true})
	provider.setTokenLocation(target.URL + "/token")

	_, exchangeErr := exchanger.ExchangeCode(
		context.Background(),
		"auth-code",
		"pkce-verifier",
		"https://app.example.com/callback",
		"nonce-123",
	)
	if exchangeErr == nil {
		t.Fatal("expected redirect response to be rejected")
	}
	if exchangeErr.StatusCode != http.StatusBadGateway {
		t.Fatalf("expected 502, got %d (%+v)", exchangeErr.StatusCode, exchangeErr)
	}
	if targetHits != 0 {
		t.Fatalf("token endpoint redirect must not be followed, target hits=%d", targetHits)
	}
}

func TestExchangerExchangeCodeInvalidIDToken(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	tests := []struct {
		name          string
		setup         func(t *testing.T, provider *exchangeTestProvider)
		wantStatus    int
		wantCode      string
		wantReasonSub string
	}{
		{
			name: "invalid signature",
			setup: func(t *testing.T, provider *exchangeTestProvider) {
				wrongKey := mustECKey(t)
				token := signES256Token(t, wrongKey, provider.kid, provider.claims(now, "nonce-123"))
				provider.setTokenResponse(http.StatusOK, TokenResponse{IDToken: token})
			},
			wantStatus:    http.StatusUnauthorized,
			wantCode:      "invalid_id_token",
			wantReasonSub: "signature",
		},
		{
			name: "tampered payload",
			setup: func(t *testing.T, provider *exchangeTestProvider) {
				valid := provider.signIDToken(t, now, "nonce-123")
				parts := strings.Split(valid, ".")
				claims := provider.claims(now, "nonce-123")
				claims["email"] = "mallory@example.com"
				parts[1] = encodeJWTPart(t, claims)
				provider.setTokenResponse(http.StatusOK, TokenResponse{IDToken: strings.Join(parts, ".")})
			},
			wantStatus:    http.StatusUnauthorized,
			wantCode:      "invalid_id_token",
			wantReasonSub: "signature",
		},
		{
			name: "wrong nonce",
			setup: func(t *testing.T, provider *exchangeTestProvider) {
				token := provider.signIDToken(t, now, "different-nonce")
				provider.setTokenResponse(http.StatusOK, TokenResponse{IDToken: token})
			},
			wantStatus:    http.StatusUnauthorized,
			wantCode:      "invalid_id_token",
			wantReasonSub: "nonce mismatch",
		},
		{
			name: "missing nonce claim",
			setup: func(t *testing.T, provider *exchangeTestProvider) {
				token := provider.signIDToken(t, now, "")
				provider.setTokenResponse(http.StatusOK, TokenResponse{IDToken: token})
			},
			wantStatus:    http.StatusUnauthorized,
			wantCode:      "invalid_id_token",
			wantReasonSub: "missing nonce claim",
		},
		{
			name: "expired id token",
			setup: func(t *testing.T, provider *exchangeTestProvider) {
				claims := provider.claims(now, "nonce-123")
				claims["exp"] = now.Add(-5 * time.Minute).Unix()
				token := signES256Token(t, provider.key, provider.kid, claims)
				provider.setTokenResponse(http.StatusOK, TokenResponse{IDToken: token})
			},
			wantStatus:    http.StatusUnauthorized,
			wantCode:      "invalid_id_token",
			wantReasonSub: "expired",
		},
		{
			name: "missing id_token",
			setup: func(_ *testing.T, provider *exchangeTestProvider) {
				provider.setTokenResponse(http.StatusOK, TokenResponse{AccessToken: "access-only"})
			},
			wantStatus:    http.StatusBadGateway,
			wantCode:      "invalid_token_response",
			wantReasonSub: "missing id_token",
		},
		{
			name: "invalid JSON response",
			setup: func(_ *testing.T, provider *exchangeTestProvider) {
				provider.setTokenRaw(http.StatusOK, "not-json")
			},
			wantStatus:    http.StatusBadGateway,
			wantCode:      "invalid_token_response",
			wantReasonSub: "invalid JSON",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			provider := newExchangeTestProvider(t)
			exchanger := newExchangeTestExchanger(t, provider, now, nil)
			tc.setup(t, provider)

			resp, exchangeErr := exchanger.ExchangeCode(
				context.Background(),
				"auth-code",
				"pkce-verifier",
				"https://app.example.com/callback",
				"nonce-123",
			)
			if exchangeErr == nil {
				t.Fatalf("expected failure, got response %+v", resp)
			}
			if exchangeErr.StatusCode != tc.wantStatus {
				t.Fatalf("expected status %d, got %d (%+v)", tc.wantStatus, exchangeErr.StatusCode, exchangeErr)
			}
			if exchangeErr.Code != tc.wantCode {
				t.Fatalf("expected code %q, got %q", tc.wantCode, exchangeErr.Code)
			}
			if !strings.Contains(strings.ToLower(exchangeErr.Reason), strings.ToLower(tc.wantReasonSub)) {
				t.Fatalf("expected reason containing %q, got %q", tc.wantReasonSub, exchangeErr.Reason)
			}
			if resp.IDToken != "" || resp.AccessToken != "" || resp.RefreshToken != "" {
				t.Fatalf("failed exchange must not return tokens: %+v", resp)
			}
		})
	}
}

func TestExchangerTokenEndpointValidation(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()

	t.Run("missing token_endpoint", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		provider.setOmitTokenEndpoint(true)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		_, exchangeErr := exchanger.ExchangeCode(
			context.Background(),
			"auth-code",
			"pkce-verifier",
			"https://app.example.com/callback",
			"nonce",
		)
		if exchangeErr == nil || exchangeErr.StatusCode != http.StatusBadGateway || exchangeErr.Code != "invalid_token_endpoint" {
			t.Fatalf("expected missing token_endpoint error, got %+v", exchangeErr)
		}
		if !strings.Contains(exchangeErr.Reason, "missing token_endpoint") {
			t.Fatalf("unexpected reason: %q", exchangeErr.Reason)
		}
		if _, _, tokenCalls := provider.counts(); tokenCalls != 0 {
			t.Fatalf("expected no token call, got %d", tokenCalls)
		}
	})

	t.Run("http token_endpoint rejected in strict mode", func(t *testing.T) {
		srv := newOIDCMetadataServer(t, true,
			func(baseURL string) (int, any) {
				return http.StatusOK, map[string]any{
					"issuer":         baseURL,
					"jwks_uri":       baseURL + "/jwks",
					"token_endpoint": "http://example.com/token",
				}
			},
			func(string) (int, any) {
				return http.StatusOK, map[string]any{"keys": []jwkJSON{}}
			})
		verifier, err := NewVerifier(Config{
			IssuerURL:  srv.URL,
			Audience:   "triage-client",
			HTTPClient: srv.Client(),
			Now:        fixedClock(now),
		})
		if err != nil {
			t.Fatalf("new verifier: %v", err)
		}
		exchanger, err := NewExchanger(ExchangeConfig{
			ClientID:     "triage-client",
			ClientSecret: testExchangeClientSecret,
			Verifier:     verifier,
		})
		if err != nil {
			t.Fatalf("new exchanger: %v", err)
		}
		_, exchangeErr := exchanger.ExchangeCode(
			context.Background(),
			"auth-code",
			"pkce-verifier",
			"https://app.example.com/callback",
			"nonce",
		)
		if exchangeErr == nil || exchangeErr.StatusCode != http.StatusBadGateway || exchangeErr.Code != "invalid_token_endpoint" {
			t.Fatalf("expected insecure token_endpoint rejection, got %+v", exchangeErr)
		}
		if !strings.Contains(strings.ToLower(exchangeErr.Reason), "https") {
			t.Fatalf("expected reason mentioning https, got %q", exchangeErr.Reason)
		}
	})
}

func TestExchangerRefresh(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()

	t.Run("success rotates refresh token", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		idToken := provider.signIDToken(t, now, "")
		provider.setTokenResponse(http.StatusOK, TokenResponse{
			IDToken:      idToken,
			AccessToken:  "new-access",
			RefreshToken: "new-refresh",
			ExpiresIn:    3600,
			TokenType:    "Bearer",
		})

		resp, exchangeErr := exchanger.Refresh(context.Background(), "old-refresh")
		if exchangeErr != nil {
			t.Fatalf("unexpected refresh error: %+v", exchangeErr)
		}
		if resp.IDToken != idToken || resp.AccessToken != "new-access" || resp.RefreshToken != "new-refresh" {
			t.Fatalf("unexpected refresh response: %+v", resp)
		}
		captured := provider.lastTokenRequest()
		if captured.Method != http.MethodPost || !strings.HasPrefix(captured.ContentType, "application/x-www-form-urlencoded") {
			t.Fatalf("unexpected token request: %+v", captured)
		}
		wantForm := map[string]string{
			"grant_type":    "refresh_token",
			"refresh_token": "old-refresh",
			"client_id":     "triage-client",
			"client_secret": testExchangeClientSecret,
		}
		for key, want := range wantForm {
			if got := captured.Form.Get(key); got != want {
				t.Fatalf("expected form %s=%q, got %q", key, want, got)
			}
		}
	})

	t.Run("provider omits rotated refresh token", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		idToken := provider.signIDToken(t, now, "")
		provider.setTokenResponse(http.StatusOK, TokenResponse{
			IDToken:     idToken,
			AccessToken: "new-access",
			ExpiresIn:   3600,
			TokenType:   "Bearer",
		})

		resp, exchangeErr := exchanger.Refresh(context.Background(), "old-refresh")
		if exchangeErr != nil {
			t.Fatalf("unexpected refresh error: %+v", exchangeErr)
		}
		if resp.RefreshToken != "" {
			t.Fatalf("expected empty refresh_token when provider omits rotation, got %q", resp.RefreshToken)
		}
		if resp.IDToken != idToken || resp.AccessToken != "new-access" {
			t.Fatalf("unexpected refresh response: %+v", resp)
		}
	})

	t.Run("empty refresh token rejected", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		_, exchangeErr := exchanger.Refresh(context.Background(), "   ")
		if exchangeErr == nil || exchangeErr.StatusCode != http.StatusBadRequest || exchangeErr.Code != "invalid_request" {
			t.Fatalf("expected invalid_request, got %+v", exchangeErr)
		}
		if _, _, tokenCalls := provider.counts(); tokenCalls != 0 {
			t.Fatalf("expected no token call, got %d", tokenCalls)
		}
	})

	t.Run("secret echoed in access_token rejected on refresh", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		idToken := provider.signIDToken(t, now, "")
		provider.setTokenResponse(http.StatusOK, TokenResponse{
			IDToken:      idToken,
			AccessToken:  "leaked-" + testExchangeClientSecret,
			RefreshToken: "new-refresh",
			ExpiresIn:    3600,
			TokenType:    "Bearer",
		})
		resp, exchangeErr := exchanger.Refresh(context.Background(), "old-refresh")
		if exchangeErr == nil || exchangeErr.StatusCode != http.StatusBadGateway || exchangeErr.Code != "upstream_error" {
			t.Fatalf("expected upstream_error 502 on access_token secret echo, got resp=%+v err=%+v", resp, exchangeErr)
		}
		if strings.Contains(exchangeErr.Reason, testExchangeClientSecret) || resp.AccessToken != "" {
			t.Fatalf("client secret leaked: resp=%+v err=%+v", resp, exchangeErr)
		}
	})

	t.Run("secret echoed in access_token rejected on exchange", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		idToken := provider.signIDToken(t, now, "nonce-123")
		provider.setTokenResponse(http.StatusOK, TokenResponse{
			IDToken:      idToken,
			AccessToken:  "leaked-" + testExchangeClientSecret,
			RefreshToken: "new-refresh",
			ExpiresIn:    3600,
			TokenType:    "Bearer",
		})
		resp, exchangeErr := exchanger.ExchangeCode(
			context.Background(),
			"auth-code",
			"pkce-verifier",
			"https://app.example.com/callback",
			"nonce-123",
		)
		if exchangeErr == nil || exchangeErr.StatusCode != http.StatusBadGateway || exchangeErr.Code != "upstream_error" {
			t.Fatalf("expected upstream_error 502 on access_token secret echo, got resp=%+v err=%+v", resp, exchangeErr)
		}
		if strings.Contains(exchangeErr.Reason, testExchangeClientSecret) || resp.AccessToken != "" {
			t.Fatalf("client secret leaked: resp=%+v err=%+v", resp, exchangeErr)
		}
	})

	t.Run("invalid refresh token upstream error uses static reason", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		provider.setTokenRaw(http.StatusBadRequest, `{"error":"invalid_grant","error_description":"refresh token expired for `+testExchangeClientSecret+`"}`)

		_, exchangeErr := exchanger.Refresh(context.Background(), "expired-refresh")
		if exchangeErr == nil || exchangeErr.StatusCode != http.StatusBadRequest || exchangeErr.Code != "invalid_grant" {
			t.Fatalf("expected invalid_grant 400, got %+v", exchangeErr)
		}
		if exchangeErr.Reason != "upstream token endpoint rejected the authorization grant" {
			t.Fatalf("unexpected static reason: %q", exchangeErr.Reason)
		}
		if strings.Contains(exchangeErr.Reason, "expired") || strings.Contains(exchangeErr.Reason, testExchangeClientSecret) ||
			strings.Contains(exchangeErr.Error(), testExchangeClientSecret) {
			t.Fatalf("upstream error description or client secret leaked in error: %+v", exchangeErr)
		}
	})

	t.Run("upstream 5xx maps to 502", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		provider.setTokenRaw(http.StatusServiceUnavailable, `{"error":"temporarily_unavailable"}`)

		_, exchangeErr := exchanger.Refresh(context.Background(), "refresh")
		if exchangeErr == nil || exchangeErr.StatusCode != http.StatusBadGateway || exchangeErr.Code != "temporarily_unavailable" {
			t.Fatalf("expected 502 temporarily_unavailable, got %+v", exchangeErr)
		}
	})

	t.Run("invalid id token", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		wrongKey := mustECKey(t)
		token := signES256Token(t, wrongKey, provider.kid, provider.claims(now, ""))
		provider.setTokenResponse(http.StatusOK, TokenResponse{IDToken: token, RefreshToken: "new-refresh"})

		_, exchangeErr := exchanger.Refresh(context.Background(), "refresh")
		if exchangeErr == nil || exchangeErr.StatusCode != http.StatusUnauthorized || exchangeErr.Code != "invalid_id_token" {
			t.Fatalf("expected invalid_id_token 401, got %+v", exchangeErr)
		}
		if !strings.Contains(strings.ToLower(exchangeErr.Reason), "signature") {
			t.Fatalf("unexpected reason: %q", exchangeErr.Reason)
		}
	})

	t.Run("missing id token", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		provider.setTokenResponse(http.StatusOK, TokenResponse{AccessToken: "access-only", RefreshToken: "new-refresh"})

		_, exchangeErr := exchanger.Refresh(context.Background(), "refresh")
		if exchangeErr == nil || exchangeErr.StatusCode != http.StatusBadGateway || exchangeErr.Code != "invalid_token_response" {
			t.Fatalf("expected invalid_token_response 502, got %+v", exchangeErr)
		}
	})

	t.Run("invalid JSON response", func(t *testing.T) {
		provider := newExchangeTestProvider(t)
		exchanger := newExchangeTestExchanger(t, provider, now, nil)
		provider.setTokenRaw(http.StatusOK, "<html>unexpected</html>")

		_, exchangeErr := exchanger.Refresh(context.Background(), "refresh")
		if exchangeErr == nil || exchangeErr.StatusCode != http.StatusBadGateway || exchangeErr.Code != "invalid_token_response" {
			t.Fatalf("expected invalid_token_response 502, got %+v", exchangeErr)
		}
	})
}

func TestNewExchangerValidation(t *testing.T) {
	verifier, err := NewVerifier(Config{
		IssuerURL: "https://issuer.example.com",
		Audience:  "triage-client",
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}

	if _, err := NewExchanger(ExchangeConfig{ClientID: "triage-client"}); err == nil {
		t.Fatal("expected missing verifier error")
	}
	if _, err := NewExchanger(ExchangeConfig{Verifier: verifier}); err == nil {
		t.Fatal("expected missing client ID error")
	}
	if _, err := NewExchanger(ExchangeConfig{ClientID: "   ", Verifier: verifier}); err == nil {
		t.Fatal("expected blank client ID error")
	}
	if _, err := NewExchanger(ExchangeConfig{ClientID: "triage-client", Verifier: verifier}); err == nil {
		t.Fatal("expected missing client secret error")
	}
	if _, err := NewExchanger(ExchangeConfig{ClientID: "triage-client", ClientSecret: "   ", Verifier: verifier}); err == nil {
		t.Fatal("expected blank client secret error")
	}
	exchanger, err := NewExchanger(ExchangeConfig{
		ClientID:     " triage-client ",
		ClientSecret: " test-secret ",
		Verifier:     verifier,
		RedirectURIs: []string{" https://app.example.com/callback ", "", "   "},
	})
	if err != nil {
		t.Fatalf("expected valid exchanger config: %v", err)
	}
	if exchanger.clientID != "triage-client" || exchanger.clientSecret != "test-secret" {
		t.Fatalf("expected trimmed credentials, got client ID %q secret %q", exchanger.clientID, exchanger.clientSecret)
	}
	if len(exchanger.redirectURIs) != 1 || exchanger.redirectURIs[0] != "https://app.example.com/callback" {
		t.Fatalf("unexpected redirect URI normalization: %v", exchanger.redirectURIs)
	}
}

func TestExchangerRejectsSecretEchoInTokenResponse(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()

	cases := []struct {
		name   string
		mutate func(*TokenResponse)
		call   func(*Exchanger) (TokenResponse, *ExchangeError)
	}{
		{
			name: "exchange response echoes secret in refresh_token",
			mutate: func(resp *TokenResponse) {
				resp.RefreshToken = "refresh-" + testExchangeClientSecret
			},
			call: func(e *Exchanger) (TokenResponse, *ExchangeError) {
				return e.ExchangeCode(context.Background(), "auth-code", "pkce-verifier", "https://app.example.com/callback", "nonce-123")
			},
		},
		{
			name: "refresh response echoes secret in refresh_token",
			mutate: func(resp *TokenResponse) {
				resp.RefreshToken = "refresh-" + testExchangeClientSecret
			},
			call: func(e *Exchanger) (TokenResponse, *ExchangeError) {
				return e.Refresh(context.Background(), "old-refresh")
			},
		},
		{
			name: "exchange response echoes secret in id_token",
			mutate: func(resp *TokenResponse) {
				resp.IDToken = "id-" + testExchangeClientSecret
			},
			call: func(e *Exchanger) (TokenResponse, *ExchangeError) {
				return e.ExchangeCode(context.Background(), "auth-code", "pkce-verifier", "https://app.example.com/callback", "nonce-123")
			},
		},
		{
			name: "exchange response echoes secret in token_type",
			mutate: func(resp *TokenResponse) {
				resp.TokenType = "Bearer " + testExchangeClientSecret
			},
			call: func(e *Exchanger) (TokenResponse, *ExchangeError) {
				return e.ExchangeCode(context.Background(), "auth-code", "pkce-verifier", "https://app.example.com/callback", "nonce-123")
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			provider := newExchangeTestProvider(t)
			exchanger := newExchangeTestExchanger(t, provider, now, nil)
			idToken := provider.signIDToken(t, now, "nonce-123")
			respPayload := TokenResponse{IDToken: idToken, AccessToken: "access-token", TokenType: "Bearer"}
			tc.mutate(&respPayload)
			provider.setTokenResponse(http.StatusOK, respPayload)

			resp, exchangeErr := tc.call(exchanger)
			if exchangeErr == nil {
				t.Fatalf("expected secret echo rejection, got response %+v", resp)
			}
			if exchangeErr.StatusCode != http.StatusBadGateway || exchangeErr.Code != "upstream_error" {
				t.Fatalf("expected 502 upstream_error, got %+v", exchangeErr)
			}
			if exchangeErr.Reason != "upstream token response rejected" {
				t.Fatalf("expected static rejection reason, got %q", exchangeErr.Reason)
			}
			if strings.Contains(exchangeErr.Reason, testExchangeClientSecret) ||
				strings.Contains(exchangeErr.Error(), testExchangeClientSecret) ||
				strings.Contains(fmt.Sprintf("%+v", resp), testExchangeClientSecret) {
				t.Fatalf("client secret leaked in response or error: resp=%+v err=%+v", resp, exchangeErr)
			}
			if resp.IDToken != "" || resp.AccessToken != "" || resp.RefreshToken != "" || resp.TokenType != "" {
				t.Fatalf("failed exchange must not return tokens: %+v", resp)
			}
		})
	}
}

func TestExchangerUpstreamTransientStatusMapping(t *testing.T) {
	now := time.Unix(1_800_000_000, 0).UTC()
	cases := []struct {
		name           string
		upstreamStatus int
		upstreamBody   map[string]string
		wantStatus     int
		wantCode       string
	}{
		{
			name:           "408 request timeout maps to transient 502",
			upstreamStatus: http.StatusRequestTimeout,
			upstreamBody:   map[string]string{"error": "temporarily_unavailable"},
			wantStatus:     http.StatusBadGateway,
			wantCode:       "temporarily_unavailable",
		},
		{
			name:           "429 too many requests maps to transient 502",
			upstreamStatus: http.StatusTooManyRequests,
			upstreamBody:   map[string]string{"error": "rate_limited"},
			wantStatus:     http.StatusBadGateway,
			wantCode:       "upstream_error",
		},
		{
			name:           "503 service unavailable maps to transient 502",
			upstreamStatus: http.StatusServiceUnavailable,
			upstreamBody:   map[string]string{"error": "temporarily_unavailable"},
			wantStatus:     http.StatusBadGateway,
			wantCode:       "temporarily_unavailable",
		},
		{
			name:           "400 invalid_grant maps to permanent 400",
			upstreamStatus: http.StatusBadRequest,
			upstreamBody:   map[string]string{"error": "invalid_grant"},
			wantStatus:     http.StatusBadRequest,
			wantCode:       "invalid_grant",
		},
		{
			name:           "401 unauthorized maps to 400",
			upstreamStatus: http.StatusUnauthorized,
			upstreamBody:   map[string]string{"error": "invalid_client"},
			wantStatus:     http.StatusBadRequest,
			wantCode:       "invalid_client",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			provider := newExchangeTestProvider(t)
			exchanger := newExchangeTestExchanger(t, provider, now, nil)
			provider.setTokenResponse(tc.upstreamStatus, tc.upstreamBody)

			_, exchangeErr := exchanger.Refresh(context.Background(), "refresh-token-1")
			if exchangeErr == nil {
				t.Fatalf("expected error for upstream status %d", tc.upstreamStatus)
			}
			if exchangeErr.StatusCode != tc.wantStatus || exchangeErr.Code != tc.wantCode {
				t.Fatalf("upstream %d: expected %d/%s, got %d/%s (%s)",
					tc.upstreamStatus, tc.wantStatus, tc.wantCode, exchangeErr.StatusCode, exchangeErr.Code, exchangeErr.Reason)
			}
		})
	}
}

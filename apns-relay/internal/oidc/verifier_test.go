package oidc

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type jwkJSON struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use,omitempty"`
	Alg string `json:"alg,omitempty"`
	N   string `json:"n,omitempty"`
	E   string `json:"e,omitempty"`
	Crv string `json:"crv,omitempty"`
	X   string `json:"x,omitempty"`
	Y   string `json:"y,omitempty"`
}

type oidcTestServer struct {
	server *httptest.Server

	mu              sync.Mutex
	issuer          string
	jwksURI         string
	keys            []jwkJSON
	discoveryStatus int
	jwksStatus      int

	discoveryHits atomic.Int64
	jwksHits      atomic.Int64
}

func newOIDCTestServer(t *testing.T, keys []jwkJSON) *oidcTestServer {
	t.Helper()
	s := &oidcTestServer{
		keys:            keys,
		discoveryStatus: http.StatusOK,
		jwksStatus:      http.StatusOK,
	}
	s.server = httptest.NewServer(http.HandlerFunc(s.handle))
	s.issuer = s.server.URL
	s.jwksURI = s.server.URL + "/jwks"
	t.Cleanup(s.server.Close)
	return s
}

func (s *oidcTestServer) handle(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	issuer := s.issuer
	jwksURI := s.jwksURI
	keys := append([]jwkJSON(nil), s.keys...)
	discoveryStatus := s.discoveryStatus
	jwksStatus := s.jwksStatus
	s.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	switch r.URL.Path {
	case "/.well-known/openid-configuration":
		s.discoveryHits.Add(1)
		if discoveryStatus != http.StatusOK {
			w.WriteHeader(discoveryStatus)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":   issuer,
			"jwks_uri": jwksURI,
		})
	case "/jwks":
		s.jwksHits.Add(1)
		if jwksStatus != http.StatusOK {
			w.WriteHeader(jwksStatus)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": keys})
	default:
		http.NotFound(w, r)
	}
}

func (s *oidcTestServer) setKeys(keys []jwkJSON) {
	s.mu.Lock()
	s.keys = append([]jwkJSON(nil), keys...)
	s.mu.Unlock()
}

func (s *oidcTestServer) setStatuses(discovery, jwks int) {
	s.mu.Lock()
	s.discoveryStatus = discovery
	s.jwksStatus = jwks
	s.mu.Unlock()
}

func (s *oidcTestServer) issuerURL() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.issuer
}

func mustRSAKey(t *testing.T) *rsa.PrivateKey {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate RSA key: %v", err)
	}
	return key
}

func mustECKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate P-256 key: %v", err)
	}
	return key
}

func rsaJWK(pub *rsa.PublicKey, kid string) jwkJSON {
	return jwkJSON{
		Kty: "RSA",
		Kid: kid,
		Use: "sig",
		Alg: "RS256",
		N:   base64.RawURLEncoding.EncodeToString(pub.N.Bytes()),
		E:   base64.RawURLEncoding.EncodeToString(big.NewInt(int64(pub.E)).Bytes()),
	}
}

func ecJWK(pub *ecdsa.PublicKey, kid string) jwkJSON {
	x := make([]byte, 32)
	y := make([]byte, 32)
	pub.X.FillBytes(x)
	pub.Y.FillBytes(y)
	return jwkJSON{
		Kty: "EC",
		Kid: kid,
		Use: "sig",
		Alg: "ES256",
		Crv: "P-256",
		X:   base64.RawURLEncoding.EncodeToString(x),
		Y:   base64.RawURLEncoding.EncodeToString(y),
	}
}

func encodeJWTPart(t *testing.T, value any) string {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal JWT part: %v", err)
	}
	return base64.RawURLEncoding.EncodeToString(data)
}

func signRS256Token(t *testing.T, key *rsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	header := encodeJWTPart(t, map[string]any{"alg": "RS256", "typ": "JWT", "kid": kid})
	payload := encodeJWTPart(t, claims)
	signingInput := header + "." + payload
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		t.Fatalf("sign RS256 token: %v", err)
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func signES256Token(t *testing.T, key *ecdsa.PrivateKey, kid string, claims map[string]any) string {
	t.Helper()
	header := encodeJWTPart(t, map[string]any{"alg": "ES256", "typ": "JWT", "kid": kid})
	payload := encodeJWTPart(t, claims)
	signingInput := header + "." + payload
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		t.Fatalf("sign ES256 token: %v", err)
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)
}

func fixedClock(now time.Time) func() time.Time {
	return func() time.Time { return now }
}

func TestVerifyValidRS256AndCaching(t *testing.T) {
	rsaKey := mustRSAKey(t)
	server := newOIDCTestServer(t, []jwkJSON{rsaJWK(&rsaKey.PublicKey, "rsa-1")})
	now := time.Unix(1_800_000_000, 0).UTC()
	exp := now.Add(10 * time.Minute).Unix()

	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.issuerURL(),
		Audience:                    "triage-web",
		GroupsClaim:                 "groups",
		AllowInsecureHTTPForTesting: true,
		Now:                         fixedClock(now),
		ClockSkew:                   30 * time.Second,
		CacheTTL:                    time.Hour,
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}

	claims := map[string]any{
		"iss":                server.issuerURL(),
		"aud":                "triage-web",
		"sub":                "user-1",
		"preferred_username": "alice",
		"name":               "Alice Example",
		"email":              "alice@example.com",
		"groups":             []string{"triage-responders", "triage-viewers"},
		"iat":                now.Add(-time.Minute).Unix(),
		"nbf":                now.Add(-time.Minute).Unix(),
		"exp":                exp,
	}
	token := signRS256Token(t, rsaKey, "rsa-1", claims)

	result := verifier.Verify(context.Background(), token)
	if !result.Valid {
		t.Fatalf("expected valid token, got error: %q", result.Error)
	}
	if result.Subject != "user-1" || result.Actor != "alice" || result.Email != "alice@example.com" {
		t.Fatalf("unexpected identity result: %+v", result)
	}
	if !reflect.DeepEqual(result.Groups, []string{"triage-responders", "triage-viewers"}) {
		t.Fatalf("unexpected groups: %v", result.Groups)
	}
	wantExpires := time.Unix(exp, 0).UTC().Format(time.RFC3339)
	if result.ExpiresAt != wantExpires {
		t.Fatalf("expected expires_at %q, got %q", wantExpires, result.ExpiresAt)
	}
	if result.Error != "" {
		t.Fatalf("expected empty error, got %q", result.Error)
	}

	// Second verification must reuse cached discovery and JWKS.
	again := verifier.Verify(context.Background(), token)
	if !again.Valid {
		t.Fatalf("expected cached token to remain valid: %q", again.Error)
	}
	if server.discoveryHits.Load() != 1 || server.jwksHits.Load() != 1 {
		t.Fatalf("expected cached metadata (1/1 fetches), got discovery=%d jwks=%d",
			server.discoveryHits.Load(), server.jwksHits.Load())
	}
}

func TestVerifyValidES256AndNameFallback(t *testing.T) {
	ecKey := mustECKey(t)
	server := newOIDCTestServer(t, []jwkJSON{ecJWK(&ecKey.PublicKey, "ec-1")})
	now := time.Unix(1_800_000_000, 0).UTC()

	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.issuerURL(),
		Audience:                    "triage-web",
		AllowInsecureHTTPForTesting: true,
		Now:                         fixedClock(now),
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}

	claims := map[string]any{
		"iss":    server.issuerURL(),
		"aud":    "triage-web",
		"sub":    "user-2",
		"name":   "Bob Example",
		"email":  "bob@example.com",
		"groups": "triage-admins, responders",
		"exp":    now.Add(time.Hour).Unix(),
	}
	token := signES256Token(t, ecKey, "ec-1", claims)

	result := verifier.Verify(context.Background(), token)
	if !result.Valid {
		t.Fatalf("expected valid ES256 token, got error: %q", result.Error)
	}
	if result.Subject != "user-2" || result.Actor != "Bob Example" || result.Email != "bob@example.com" {
		t.Fatalf("unexpected identity result: %+v", result)
	}
	if !reflect.DeepEqual(result.Groups, []string{"triage-admins", "responders"}) {
		t.Fatalf("unexpected split groups: %v", result.Groups)
	}
}

func TestVerifyRejectsInvalidTokens(t *testing.T) {
	rsaKey := mustRSAKey(t)
	wrongRSAKey := mustRSAKey(t)
	ecKey := mustECKey(t)
	server := newOIDCTestServer(t, []jwkJSON{
		rsaJWK(&rsaKey.PublicKey, "rsa-1"),
		ecJWK(&ecKey.PublicKey, "ec-1"),
	})
	now := time.Unix(1_800_000_000, 0).UTC()

	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.issuerURL(),
		Audience:                    "triage-web",
		AllowInsecureHTTPForTesting: true,
		Now:                         fixedClock(now),
		ClockSkew:                   30 * time.Second,
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}

	baseClaims := func() map[string]any {
		return map[string]any{
			"iss":    server.issuerURL(),
			"aud":    "triage-web",
			"sub":    "user-1",
			"email":  "alice@example.com",
			"groups": []string{"triage-responders"},
			"nbf":    now.Add(-time.Minute).Unix(),
			"exp":    now.Add(time.Hour).Unix(),
		}
	}

	tests := []struct {
		name        string
		token       func(t *testing.T) string
		wantValid   bool
		errContains string
	}{
		{
			name: "expired",
			token: func(t *testing.T) string {
				claims := baseClaims()
				claims["exp"] = now.Add(-2 * time.Minute).Unix()
				return signRS256Token(t, rsaKey, "rsa-1", claims)
			},
			errContains: "expired",
		},
		{
			name: "not yet valid",
			token: func(t *testing.T) string {
				claims := baseClaims()
				claims["nbf"] = now.Add(2 * time.Minute).Unix()
				return signRS256Token(t, rsaKey, "rsa-1", claims)
			},
			errContains: "not yet valid",
		},
		{
			name: "wrong issuer",
			token: func(t *testing.T) string {
				claims := baseClaims()
				claims["iss"] = "https://issuer.example.com"
				return signRS256Token(t, rsaKey, "rsa-1", claims)
			},
			errContains: "issuer",
		},
		{
			name: "wrong audience",
			token: func(t *testing.T) string {
				claims := baseClaims()
				claims["aud"] = "other-client"
				return signRS256Token(t, rsaKey, "rsa-1", claims)
			},
			errContains: "audience",
		},
		{
			name: "missing audience",
			token: func(t *testing.T) string {
				claims := baseClaims()
				delete(claims, "aud")
				return signRS256Token(t, rsaKey, "rsa-1", claims)
			},
			errContains: "audience",
		},
		{
			name: "wrong signature",
			token: func(t *testing.T) string {
				return signRS256Token(t, wrongRSAKey, "rsa-1", baseClaims())
			},
			errContains: "signature",
		},
		{
			name: "tampered payload",
			token: func(t *testing.T) string {
				valid := signRS256Token(t, rsaKey, "rsa-1", baseClaims())
				parts := strings.Split(valid, ".")
				claims := baseClaims()
				claims["email"] = "mallory@example.com"
				parts[1] = encodeJWTPart(t, claims)
				return strings.Join(parts, ".")
			},
			errContains: "signature",
		},
		{
			name: "alg none",
			token: func(t *testing.T) string {
				header := encodeJWTPart(t, map[string]any{"alg": "none", "typ": "JWT"})
				payload := encodeJWTPart(t, baseClaims())
				return header + "." + payload + ".eA"
			},
			errContains: "unsupported",
		},
		{
			name: "missing exp",
			token: func(t *testing.T) string {
				claims := baseClaims()
				delete(claims, "exp")
				return signRS256Token(t, rsaKey, "rsa-1", claims)
			},
			errContains: "exp",
		},
		{
			name: "missing sub",
			token: func(t *testing.T) string {
				claims := baseClaims()
				delete(claims, "sub")
				return signRS256Token(t, rsaKey, "rsa-1", claims)
			},
			errContains: "sub",
		},
		{
			name: "unknown kid",
			token: func(t *testing.T) string {
				return signRS256Token(t, rsaKey, "unknown-kid", baseClaims())
			},
			errContains: "signing key",
		},
		{
			name:        "malformed token",
			token:       func(t *testing.T) string { return "not-a-jwt" },
			errContains: "malformed",
		},
		{
			name: "clock skew accepted",
			token: func(t *testing.T) string {
				claims := baseClaims()
				claims["exp"] = now.Add(-10 * time.Second).Unix()
				claims["nbf"] = now.Add(10 * time.Second).Unix()
				return signRS256Token(t, rsaKey, "rsa-1", claims)
			},
			wantValid: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			result := verifier.Verify(context.Background(), tc.token(t))
			if result.Valid != tc.wantValid {
				t.Fatalf("expected valid=%t, got %+v", tc.wantValid, result)
			}
			if tc.wantValid {
				if result.Error != "" {
					t.Fatalf("expected empty error, got %q", result.Error)
				}
				return
			}
			if result.Groups == nil {
				t.Fatal("invalid result groups must be an empty slice, not nil")
			}
			if !strings.Contains(strings.ToLower(result.Error), tc.errContains) {
				t.Fatalf("expected error containing %q, got %q", tc.errContains, result.Error)
			}
		})
	}
}

func TestVerifyKeyRotationRefreshesJWKS(t *testing.T) {
	rsaKey1 := mustRSAKey(t)
	rsaKey2 := mustRSAKey(t)
	server := newOIDCTestServer(t, []jwkJSON{rsaJWK(&rsaKey1.PublicKey, "rsa-1")})
	now := time.Unix(1_800_000_000, 0).UTC()
	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.issuerURL(),
		Audience:                    "triage-web",
		AllowInsecureHTTPForTesting: true,
		Now:                         fixedClock(now),
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}
	claims := map[string]any{
		"iss": server.issuerURL(),
		"aud": "triage-web",
		"sub": "user-1",
		"exp": now.Add(time.Hour).Unix(),
	}

	token1 := signRS256Token(t, rsaKey1, "rsa-1", claims)
	if res := verifier.Verify(context.Background(), token1); !res.Valid {
		t.Fatalf("expected initial token valid: %q", res.Error)
	}
	if server.discoveryHits.Load() != 1 || server.jwksHits.Load() != 1 {
		t.Fatalf("expected 1 discovery and 1 jwks fetch, got %d/%d", server.discoveryHits.Load(), server.jwksHits.Load())
	}

	server.setKeys([]jwkJSON{
		rsaJWK(&rsaKey1.PublicKey, "rsa-1"),
		rsaJWK(&rsaKey2.PublicKey, "rsa-2"),
	})
	token2 := signRS256Token(t, rsaKey2, "rsa-2", claims)
	if res := verifier.Verify(context.Background(), token2); !res.Valid {
		t.Fatalf("expected rotated token valid: %q", res.Error)
	}
	if server.discoveryHits.Load() != 1 {
		t.Fatalf("discovery should remain cached, got %d hits", server.discoveryHits.Load())
	}
	if server.jwksHits.Load() != 2 {
		t.Fatalf("expected JWKS refresh for unknown kid (2 hits), got %d", server.jwksHits.Load())
	}
}

func TestVerifyCachesUntilTTL(t *testing.T) {
	rsaKey := mustRSAKey(t)
	server := newOIDCTestServer(t, []jwkJSON{rsaJWK(&rsaKey.PublicKey, "rsa-1")})
	baseUnix := int64(1_800_000_000)
	var nowUnix atomic.Int64
	nowUnix.Store(baseUnix)

	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.issuerURL(),
		Audience:                    "triage-web",
		AllowInsecureHTTPForTesting: true,
		Now:                         func() time.Time { return time.Unix(nowUnix.Load(), 0).UTC() },
		CacheTTL:                    time.Hour,
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}
	claims := map[string]any{
		"iss": server.issuerURL(),
		"aud": "triage-web",
		"sub": "user-1",
		"exp": baseUnix + int64((24 * time.Hour).Seconds()),
	}
	token := signRS256Token(t, rsaKey, "rsa-1", claims)

	if res := verifier.Verify(context.Background(), token); !res.Valid {
		t.Fatalf("initial verify failed: %q", res.Error)
	}
	nowUnix.Store(baseUnix + int64((30 * time.Minute).Seconds()))
	if res := verifier.Verify(context.Background(), token); !res.Valid {
		t.Fatalf("cached verify failed: %q", res.Error)
	}
	if server.discoveryHits.Load() != 1 || server.jwksHits.Load() != 1 {
		t.Fatalf("expected metadata cached within TTL, got %d/%d", server.discoveryHits.Load(), server.jwksHits.Load())
	}

	nowUnix.Store(baseUnix + int64((61 * time.Minute).Seconds()))
	if res := verifier.Verify(context.Background(), token); !res.Valid {
		t.Fatalf("verify after TTL failed: %q", res.Error)
	}
	if server.discoveryHits.Load() != 2 || server.jwksHits.Load() != 2 {
		t.Fatalf("expected metadata refresh after TTL, got %d/%d", server.discoveryHits.Load(), server.jwksHits.Load())
	}
}

func TestVerifyCustomGroupsClaim(t *testing.T) {
	ecKey := mustECKey(t)
	server := newOIDCTestServer(t, []jwkJSON{ecJWK(&ecKey.PublicKey, "ec-1")})
	now := time.Unix(1_800_000_000, 0).UTC()
	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.issuerURL(),
		Audience:                    "triage-web",
		GroupsClaim:                 "roles",
		AllowInsecureHTTPForTesting: true,
		Now:                         fixedClock(now),
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}

	claims := map[string]any{
		"iss":    server.issuerURL(),
		"aud":    "triage-web",
		"sub":    "user-3",
		"roles":  []string{"triage-admins"},
		"groups": []string{"ignored"},
		"exp":    now.Add(time.Hour).Unix(),
	}
	result := verifier.Verify(context.Background(), signES256Token(t, ecKey, "ec-1", claims))
	if !result.Valid {
		t.Fatalf("expected valid token: %q", result.Error)
	}
	if !reflect.DeepEqual(result.Groups, []string{"triage-admins"}) {
		t.Fatalf("expected custom roles claim groups, got %v", result.Groups)
	}

	claimsWithoutRoles := map[string]any{
		"iss": server.issuerURL(),
		"aud": "triage-web",
		"sub": "user-4",
		"exp": now.Add(time.Hour).Unix(),
	}
	empty := verifier.Verify(context.Background(), signES256Token(t, ecKey, "ec-1", claimsWithoutRoles))
	if !empty.Valid {
		t.Fatalf("expected valid token without groups: %q", empty.Error)
	}
	if empty.Groups == nil || len(empty.Groups) != 0 {
		t.Fatalf("expected empty non-nil groups, got %#v", empty.Groups)
	}
}

func TestVerifyMetadataFetchFailures(t *testing.T) {
	rsaKey := mustRSAKey(t)
	server := newOIDCTestServer(t, []jwkJSON{rsaJWK(&rsaKey.PublicKey, "rsa-1")})
	now := time.Unix(1_800_000_000, 0).UTC()
	claims := map[string]any{
		"iss": server.issuerURL(),
		"aud": "triage-web",
		"sub": "user-1",
		"exp": now.Add(time.Hour).Unix(),
	}
	token := signRS256Token(t, rsaKey, "rsa-1", claims)

	t.Run("discovery error", func(t *testing.T) {
		server.setStatuses(http.StatusInternalServerError, http.StatusOK)
		verifier, err := NewVerifier(Config{
			IssuerURL:                   server.issuerURL(),
			Audience:                    "triage-web",
			AllowInsecureHTTPForTesting: true,
			Now:                         fixedClock(now),
		})
		if err != nil {
			t.Fatalf("new verifier: %v", err)
		}
		result := verifier.Verify(context.Background(), token)
		if result.Valid || result.Error == "" {
			t.Fatalf("expected invalid result on discovery failure, got %+v", result)
		}
	})

	t.Run("jwks error", func(t *testing.T) {
		server.setStatuses(http.StatusOK, http.StatusServiceUnavailable)
		verifier, err := NewVerifier(Config{
			IssuerURL:                   server.issuerURL(),
			Audience:                    "triage-web",
			AllowInsecureHTTPForTesting: true,
			Now:                         fixedClock(now),
		})
		if err != nil {
			t.Fatalf("new verifier: %v", err)
		}
		result := verifier.Verify(context.Background(), token)
		if result.Valid || result.Error == "" {
			t.Fatalf("expected invalid result on jwks failure, got %+v", result)
		}
	})

	t.Run("unreachable issuer", func(t *testing.T) {
		deadServer := httptest.NewServer(http.NotFoundHandler())
		issuer := deadServer.URL
		deadServer.Close()
		verifier, err := NewVerifier(Config{
			IssuerURL:                   issuer,
			Audience:                    "triage-web",
			AllowInsecureHTTPForTesting: true,
			Now:                         fixedClock(now),
		})
		if err != nil {
			t.Fatalf("new verifier: %v", err)
		}
		claims["iss"] = issuer
		deadToken := signRS256Token(t, rsaKey, "rsa-1", claims)
		result := verifier.Verify(context.Background(), deadToken)
		if result.Valid || result.Error == "" {
			t.Fatalf("expected invalid result on unreachable issuer, got %+v", result)
		}
	})
}

func TestVerifyConcurrent(t *testing.T) {
	rsaKey := mustRSAKey(t)
	server := newOIDCTestServer(t, []jwkJSON{rsaJWK(&rsaKey.PublicKey, "rsa-1")})
	now := time.Unix(1_800_000_000, 0).UTC()
	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.issuerURL(),
		Audience:                    "triage-web",
		AllowInsecureHTTPForTesting: true,
		Now:                         fixedClock(now),
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}
	token := signRS256Token(t, rsaKey, "rsa-1", map[string]any{
		"iss": server.issuerURL(),
		"aud": "triage-web",
		"sub": "user-1",
		"exp": now.Add(time.Hour).Unix(),
	})

	const goroutines = 16
	var wg sync.WaitGroup
	results := make([]Result, goroutines)
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			results[idx] = verifier.Verify(context.Background(), token)
		}(i)
	}
	wg.Wait()

	for i, res := range results {
		if !res.Valid {
			t.Fatalf("goroutine %d invalid: %+v", i, res)
		}
	}
	if server.discoveryHits.Load() != 1 || server.jwksHits.Load() != 1 {
		t.Fatalf("expected single metadata fetch under concurrency, got %d/%d",
			server.discoveryHits.Load(), server.jwksHits.Load())
	}
}

func TestNewVerifierValidation(t *testing.T) {
	if _, err := NewVerifier(Config{}); err == nil {
		t.Fatal("expected missing issuer error")
	}
	if _, err := NewVerifier(Config{IssuerURL: "/relative", Audience: "triage-web"}); err == nil {
		t.Fatal("expected relative issuer error")
	}
	if _, err := NewVerifier(Config{IssuerURL: "ftp://example.com", Audience: "triage-web"}); err == nil {
		t.Fatal("expected unsupported scheme error")
	}
	if _, err := NewVerifier(Config{IssuerURL: "http://issuer.example.com", Audience: "triage-web"}); err == nil {
		t.Fatal("expected http issuer to be rejected without testing override")
	}
	if _, err := NewVerifier(Config{IssuerURL: "https://issuer.example.com"}); err == nil {
		t.Fatal("expected missing audience error")
	}
	if _, err := NewVerifier(Config{IssuerURL: "https://issuer.example.com", Audience: "   "}); err == nil {
		t.Fatal("expected blank audience error")
	}
	if _, err := NewVerifier(Config{
		IssuerURL:                   "http://issuer.example.com",
		Audience:                    "triage-web",
		AllowInsecureHTTPForTesting: true,
	}); err != nil {
		t.Fatalf("expected explicit testing override to accept http issuer: %v", err)
	}

	verifier, err := NewVerifier(Config{IssuerURL: "https://issuer.example.com", Audience: "triage-web"})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}
	if verifier.groupsClaim != DefaultGroupsClaim || verifier.cacheTTL != DefaultCacheTTL ||
		verifier.clockSkew != DefaultClockSkew || verifier.forcedRefreshCooldown != DefaultForcedRefreshCooldown {
		t.Fatalf("unexpected defaults: groups=%q ttl=%s skew=%s cooldown=%s",
			verifier.groupsClaim, verifier.cacheTTL, verifier.clockSkew, verifier.forcedRefreshCooldown)
	}
	if verifier.allowInsecureHTTP {
		t.Fatal("expected secure HTTP enforcement by default")
	}
}

func newOIDCMetadataServer(t *testing.T, useTLS bool, discovery func(baseURL string) (int, any), jwks func(baseURL string) (int, any)) *httptest.Server {
	t.Helper()
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		scheme := "http"
		if r.TLS != nil {
			scheme = "https"
		}
		baseURL := scheme + "://" + r.Host
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			status, body := discovery(baseURL)
			w.WriteHeader(status)
			if body != nil {
				_ = json.NewEncoder(w).Encode(body)
			}
		case "/jwks":
			status, body := jwks(baseURL)
			w.WriteHeader(status)
			if body != nil {
				_ = json.NewEncoder(w).Encode(body)
			}
		default:
			http.NotFound(w, r)
		}
	})
	var srv *httptest.Server
	if useTLS {
		srv = httptest.NewTLSServer(handler)
	} else {
		srv = httptest.NewServer(handler)
	}
	t.Cleanup(srv.Close)
	return srv
}

func TestVerifyStrictDiscoveryIssuerAndHTTPS(t *testing.T) {
	ecKey := mustECKey(t)
	now := time.Unix(1_800_000_000, 0).UTC()
	validJWKS := []jwkJSON{ecJWK(&ecKey.PublicKey, "ec-1")}

	tokenForIssuer := func(issuer string) string {
		return signES256Token(t, ecKey, "ec-1", map[string]any{
			"iss": issuer,
			"aud": "triage-web",
			"sub": "user-1",
			"exp": now.Add(time.Hour).Unix(),
		})
	}

	t.Run("missing discovery issuer rejected", func(t *testing.T) {
		srv := newOIDCMetadataServer(t, false,
			func(baseURL string) (int, any) {
				return http.StatusOK, map[string]any{"jwks_uri": baseURL + "/jwks"}
			},
			func(string) (int, any) {
				return http.StatusOK, map[string]any{"keys": validJWKS}
			})
		verifier, err := NewVerifier(Config{
			IssuerURL:                   srv.URL,
			Audience:                    "triage-web",
			AllowInsecureHTTPForTesting: true,
			Now:                         fixedClock(now),
		})
		if err != nil {
			t.Fatalf("new verifier: %v", err)
		}
		result := verifier.Verify(context.Background(), tokenForIssuer(srv.URL))
		if result.Valid || !strings.Contains(strings.ToLower(result.Error), "issuer") {
			t.Fatalf("expected missing discovery issuer rejection, got %+v", result)
		}
	})

	t.Run("mismatched discovery issuer rejected", func(t *testing.T) {
		srv := newOIDCMetadataServer(t, false,
			func(baseURL string) (int, any) {
				return http.StatusOK, map[string]any{
					"issuer":   "https://other.example.com",
					"jwks_uri": baseURL + "/jwks",
				}
			},
			func(string) (int, any) {
				return http.StatusOK, map[string]any{"keys": validJWKS}
			})
		verifier, err := NewVerifier(Config{
			IssuerURL:                   srv.URL,
			Audience:                    "triage-web",
			AllowInsecureHTTPForTesting: true,
			Now:                         fixedClock(now),
		})
		if err != nil {
			t.Fatalf("new verifier: %v", err)
		}
		result := verifier.Verify(context.Background(), tokenForIssuer(srv.URL))
		if result.Valid || !strings.Contains(strings.ToLower(result.Error), "issuer") {
			t.Fatalf("expected discovery issuer mismatch rejection, got %+v", result)
		}
	})

	t.Run("trailing slash in discovery issuer is not normalized", func(t *testing.T) {
		srv := newOIDCMetadataServer(t, false,
			func(baseURL string) (int, any) {
				return http.StatusOK, map[string]any{
					"issuer":   baseURL + "/",
					"jwks_uri": baseURL + "/jwks",
				}
			},
			func(string) (int, any) {
				return http.StatusOK, map[string]any{"keys": validJWKS}
			})
		verifier, err := NewVerifier(Config{
			IssuerURL:                   srv.URL,
			Audience:                    "triage-web",
			AllowInsecureHTTPForTesting: true,
			Now:                         fixedClock(now),
		})
		if err != nil {
			t.Fatalf("new verifier: %v", err)
		}
		result := verifier.Verify(context.Background(), tokenForIssuer(srv.URL))
		if result.Valid || !strings.Contains(strings.ToLower(result.Error), "issuer") {
			t.Fatalf("expected exact issuer comparison, got %+v", result)
		}
	})

	t.Run("http jwks_uri rejected in strict mode", func(t *testing.T) {
		srv := newOIDCMetadataServer(t, true,
			func(baseURL string) (int, any) {
				return http.StatusOK, map[string]any{
					"issuer":   baseURL,
					"jwks_uri": "http://example.com/jwks",
				}
			},
			func(string) (int, any) {
				return http.StatusOK, map[string]any{"keys": validJWKS}
			})
		verifier, err := NewVerifier(Config{
			IssuerURL:  srv.URL,
			Audience:   "triage-web",
			HTTPClient: srv.Client(),
			Now:        fixedClock(now),
		})
		if err != nil {
			t.Fatalf("new verifier: %v", err)
		}
		result := verifier.Verify(context.Background(), tokenForIssuer(srv.URL))
		if result.Valid || !strings.Contains(strings.ToLower(result.Error), "https") {
			t.Fatalf("expected http jwks_uri rejection, got %+v", result)
		}
	})

	t.Run("https issuer and jwks verify in strict mode", func(t *testing.T) {
		srv := newOIDCMetadataServer(t, true,
			func(baseURL string) (int, any) {
				return http.StatusOK, map[string]any{
					"issuer":   baseURL,
					"jwks_uri": baseURL + "/jwks",
				}
			},
			func(string) (int, any) {
				return http.StatusOK, map[string]any{"keys": validJWKS}
			})
		verifier, err := NewVerifier(Config{
			IssuerURL:  srv.URL,
			Audience:   "triage-web",
			HTTPClient: srv.Client(),
			Now:        fixedClock(now),
		})
		if err != nil {
			t.Fatalf("new verifier: %v", err)
		}
		result := verifier.Verify(context.Background(), tokenForIssuer(srv.URL))
		if !result.Valid {
			t.Fatalf("expected strict https verification to succeed, got %+v", result)
		}
	})

	t.Run("insecure redirect rejected in strict mode", func(t *testing.T) {
		srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			http.Redirect(w, r, "http://example.com/.well-known/openid-configuration", http.StatusFound)
		}))
		t.Cleanup(srv.Close)
		verifier, err := NewVerifier(Config{
			IssuerURL:  srv.URL,
			Audience:   "triage-web",
			HTTPClient: srv.Client(),
			Now:        fixedClock(now),
		})
		if err != nil {
			t.Fatalf("new verifier: %v", err)
		}
		result := verifier.Verify(context.Background(), tokenForIssuer(srv.URL))
		if result.Valid || !strings.Contains(strings.ToLower(result.Error), "redirect") {
			t.Fatalf("expected insecure redirect rejection, got %+v", result)
		}
	})
}

func TestVerifyMultiAudienceAZP(t *testing.T) {
	ecKey := mustECKey(t)
	server := newOIDCTestServer(t, []jwkJSON{ecJWK(&ecKey.PublicKey, "ec-1")})
	now := time.Unix(1_800_000_000, 0).UTC()
	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.issuerURL(),
		Audience:                    "triage-web",
		AllowInsecureHTTPForTesting: true,
		Now:                         fixedClock(now),
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}

	baseClaims := func() map[string]any {
		return map[string]any{
			"iss":    server.issuerURL(),
			"aud":    []string{"triage-web", "triage-api"},
			"sub":    "user-1",
			"email":  "alice@example.com",
			"groups": []string{"triage-responders"},
			"exp":    now.Add(time.Hour).Unix(),
		}
	}

	t.Run("matching azp succeeds", func(t *testing.T) {
		claims := baseClaims()
		claims["azp"] = "triage-web"
		result := verifier.Verify(context.Background(), signES256Token(t, ecKey, "ec-1", claims))
		if !result.Valid {
			t.Fatalf("expected multi-audience token with matching azp to verify: %q", result.Error)
		}
	})

	t.Run("missing azp rejected", func(t *testing.T) {
		claims := baseClaims()
		result := verifier.Verify(context.Background(), signES256Token(t, ecKey, "ec-1", claims))
		if result.Valid {
			t.Fatal("expected multi-audience token without azp to be rejected")
		}
		if !strings.Contains(strings.ToLower(result.Error), "azp") {
			t.Fatalf("expected azp error, got %q", result.Error)
		}
	})

	t.Run("mismatched azp rejected", func(t *testing.T) {
		claims := baseClaims()
		claims["azp"] = "triage-api"
		result := verifier.Verify(context.Background(), signES256Token(t, ecKey, "ec-1", claims))
		if result.Valid {
			t.Fatal("expected multi-audience token with mismatched azp to be rejected")
		}
		if !strings.Contains(strings.ToLower(result.Error), "azp") {
			t.Fatalf("expected azp error, got %q", result.Error)
		}
	})

	t.Run("single audience array without azp succeeds", func(t *testing.T) {
		claims := baseClaims()
		claims["aud"] = []string{"triage-web"}
		result := verifier.Verify(context.Background(), signES256Token(t, ecKey, "ec-1", claims))
		if !result.Valid {
			t.Fatalf("expected single-audience array without azp to verify: %q", result.Error)
		}
	})
}

func TestVerifyScalarGroupsWhitespacePreserved(t *testing.T) {
	ecKey := mustECKey(t)
	server := newOIDCTestServer(t, []jwkJSON{ecJWK(&ecKey.PublicKey, "ec-1")})
	now := time.Unix(1_800_000_000, 0).UTC()
	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.issuerURL(),
		Audience:                    "triage-web",
		AllowInsecureHTTPForTesting: true,
		Now:                         fixedClock(now),
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}

	claims := map[string]any{
		"iss":    server.issuerURL(),
		"aud":    "triage-web",
		"sub":    "user-1",
		"groups": "Triage Responders, Ops On Call",
		"exp":    now.Add(time.Hour).Unix(),
	}
	result := verifier.Verify(context.Background(), signES256Token(t, ecKey, "ec-1", claims))
	if !result.Valid {
		t.Fatalf("expected valid token: %q", result.Error)
	}
	want := []string{"Triage Responders", "Ops On Call"}
	if !reflect.DeepEqual(result.Groups, want) {
		t.Fatalf("expected comma-split groups with whitespace preserved, got %v", result.Groups)
	}

	claims["groups"] = "Single Multi Word Group"
	result = verifier.Verify(context.Background(), signES256Token(t, ecKey, "ec-1", claims))
	if !result.Valid {
		t.Fatalf("expected valid token: %q", result.Error)
	}
	if !reflect.DeepEqual(result.Groups, []string{"Single Multi Word Group"}) {
		t.Fatalf("expected scalar group to stay intact, got %v", result.Groups)
	}
}

func TestVerifyForcedRefreshCooldown(t *testing.T) {
	ecKey1 := mustECKey(t)
	ecKey2 := mustECKey(t)
	ecKey3 := mustECKey(t)
	server := newOIDCTestServer(t, []jwkJSON{ecJWK(&ecKey1.PublicKey, "ec-1")})
	baseUnix := int64(1_800_000_000)
	var nowUnix atomic.Int64
	nowUnix.Store(baseUnix)
	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.issuerURL(),
		Audience:                    "triage-web",
		AllowInsecureHTTPForTesting: true,
		Now:                         func() time.Time { return time.Unix(nowUnix.Load(), 0).UTC() },
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}
	tokenClaims := map[string]any{
		"iss": server.issuerURL(),
		"aud": "triage-web",
		"sub": "user-1",
		"exp": baseUnix + int64((24 * time.Hour).Seconds()),
	}
	token1 := signES256Token(t, ecKey1, "ec-1", tokenClaims)
	if res := verifier.Verify(context.Background(), token1); !res.Valid {
		t.Fatalf("initial verify failed: %q", res.Error)
	}
	if server.jwksHits.Load() != 1 {
		t.Fatalf("expected 1 JWKS fetch after initial verify, got %d", server.jwksHits.Load())
	}

	// New unknown kid triggers one forced JWKS refresh.
	server.setKeys([]jwkJSON{
		ecJWK(&ecKey1.PublicKey, "ec-1"),
		ecJWK(&ecKey2.PublicKey, "ec-2"),
	})
	token2 := signES256Token(t, ecKey2, "ec-2", tokenClaims)
	if res := verifier.Verify(context.Background(), token2); !res.Valid {
		t.Fatalf("rotated token verify failed: %q", res.Error)
	}
	if server.jwksHits.Load() != 2 {
		t.Fatalf("expected forced JWKS refresh (2 hits), got %d", server.jwksHits.Load())
	}

	// Another unknown kid within the cooldown must not trigger another refresh.
	server.setKeys([]jwkJSON{
		ecJWK(&ecKey1.PublicKey, "ec-1"),
		ecJWK(&ecKey2.PublicKey, "ec-2"),
		ecJWK(&ecKey3.PublicKey, "ec-3"),
	})
	token3 := signES256Token(t, ecKey3, "ec-3", tokenClaims)
	if res := verifier.Verify(context.Background(), token3); res.Valid {
		t.Fatalf("expected unknown kid within cooldown to be rejected: %+v", res)
	}
	if server.jwksHits.Load() != 2 {
		t.Fatalf("forced refresh cooldown violated: jwks hits %d", server.jwksHits.Load())
	}

	// After cooldown expiry another unknown kid may refresh once.
	nowUnix.Store(baseUnix + int64((31 * time.Second).Seconds()))
	if res := verifier.Verify(context.Background(), token3); !res.Valid {
		t.Fatalf("expected refresh after cooldown to succeed: %q", res.Error)
	}
	if server.jwksHits.Load() != 3 {
		t.Fatalf("expected JWKS refresh after cooldown (3 hits), got %d", server.jwksHits.Load())
	}
}

func TestVerifyCoalescesRefreshAndDoesNotBlockCacheHits(t *testing.T) {
	ecKey1 := mustECKey(t)
	ecKey2 := mustECKey(t)
	now := time.Unix(1_800_000_000, 0).UTC()

	var (
		mu            sync.Mutex
		keys          = []jwkJSON{ecJWK(&ecKey1.PublicKey, "ec-1")}
		blockNextJWKS bool
		discoveryHits atomic.Int64
		jwksHits      atomic.Int64
	)
	enteredCh := make(chan struct{})
	releaseCh := make(chan struct{})

	mux := http.NewServeMux()
	mux.HandleFunc("GET /.well-known/openid-configuration", func(w http.ResponseWriter, r *http.Request) {
		discoveryHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"issuer":   "http://" + r.Host,
			"jwks_uri": "http://" + r.Host + "/jwks",
		})
	})
	mux.HandleFunc("GET /jwks", func(w http.ResponseWriter, _ *http.Request) {
		jwksHits.Add(1)
		mu.Lock()
		block := blockNextJWKS
		if block {
			blockNextJWKS = false
		}
		mu.Unlock()
		if block {
			close(enteredCh)
			<-releaseCh
		}
		mu.Lock()
		snapshot := append([]jwkJSON(nil), keys...)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": snapshot})
	})
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	verifier, err := NewVerifier(Config{
		IssuerURL:                   server.URL,
		Audience:                    "triage-web",
		AllowInsecureHTTPForTesting: true,
		Now:                         fixedClock(now),
	})
	if err != nil {
		t.Fatalf("new verifier: %v", err)
	}
	tokenClaims := map[string]any{
		"iss": server.URL,
		"aud": "triage-web",
		"sub": "user-1",
		"exp": now.Add(time.Hour).Unix(),
	}
	token1 := signES256Token(t, ecKey1, "ec-1", tokenClaims)
	if res := verifier.Verify(context.Background(), token1); !res.Valid {
		t.Fatalf("initial verify failed: %q", res.Error)
	}

	// Prepare a second key and block the next JWKS refresh inside the handler.
	mu.Lock()
	keys = []jwkJSON{
		ecJWK(&ecKey1.PublicKey, "ec-1"),
		ecJWK(&ecKey2.PublicKey, "ec-2"),
	}
	blockNextJWKS = true
	mu.Unlock()

	token2 := signES256Token(t, ecKey2, "ec-2", tokenClaims)
	refreshDone := make(chan Result, 1)
	go func() {
		refreshDone <- verifier.Verify(context.Background(), token2)
	}()
	select {
	case <-enteredCh:
	case <-time.After(2 * time.Second):
		close(releaseCh)
		t.Fatal("timed out waiting for forced JWKS refresh to start")
	}

	// A cached-token verification must complete immediately while the refresh
	// is still blocked in network I/O (proves no mutex held across I/O).
	cacheHitDone := make(chan Result, 1)
	start := time.Now()
	go func() {
		cacheHitDone <- verifier.Verify(context.Background(), token1)
	}()
	select {
	case res := <-cacheHitDone:
		if !res.Valid {
			close(releaseCh)
			t.Fatalf("cache-hit verify failed: %q", res.Error)
		}
		if elapsed := time.Since(start); elapsed > 1*time.Second {
			close(releaseCh)
			t.Fatalf("cache-hit verify took too long while refresh in progress: %s", elapsed)
		}
	case <-time.After(1 * time.Second):
		close(releaseCh)
		t.Fatal("cache-hit verification blocked while refresh in progress")
	}

	// Concurrent unknown-kid verifications wait for the same refresh and then
	// all succeed without triggering additional fetches.
	const waiters = 5
	results := make(chan Result, waiters)
	for i := 0; i < waiters; i++ {
		go func() {
			results <- verifier.Verify(context.Background(), token2)
		}()
	}
	time.Sleep(20 * time.Millisecond)
	close(releaseCh)

	first := <-refreshDone
	if !first.Valid {
		t.Fatalf("initial forced refresh verify failed: %q", first.Error)
	}
	for i := 0; i < waiters; i++ {
		res := <-results
		if !res.Valid {
			t.Fatalf("waiter verify failed: %q", res.Error)
		}
	}
	if discoveryHits.Load() != 1 {
		t.Fatalf("expected single discovery fetch, got %d", discoveryHits.Load())
	}
	if jwksHits.Load() != 2 {
		t.Fatalf("expected coalesced single JWKS refresh (2 total hits), got %d", jwksHits.Load())
	}
}

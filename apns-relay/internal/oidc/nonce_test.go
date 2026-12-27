package oidc

import (
	"context"
	"strings"
	"testing"
	"time"
)

func TestVerifyWithNonce(t *testing.T) {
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
			"aud":    "triage-web",
			"sub":    "user-1",
			"groups": []string{"triage-responders"},
			"exp":    now.Add(time.Hour).Unix(),
		}
	}

	t.Run("matching nonce", func(t *testing.T) {
		claims := baseClaims()
		claims["nonce"] = "nonce-abc-123"
		token := signES256Token(t, ecKey, "ec-1", claims)
		result := verifier.VerifyWithNonce(context.Background(), token, "nonce-abc-123")
		if !result.Valid {
			t.Fatalf("expected valid token with matching nonce, got error: %q", result.Error)
		}
		if result.Subject != "user-1" {
			t.Fatalf("unexpected subject: %q", result.Subject)
		}
	})

	t.Run("mismatched nonce", func(t *testing.T) {
		claims := baseClaims()
		claims["nonce"] = "nonce-abc-123"
		token := signES256Token(t, ecKey, "ec-1", claims)
		result := verifier.VerifyWithNonce(context.Background(), token, "nonce-other-456")
		if result.Valid {
			t.Fatal("expected nonce mismatch to reject token")
		}
		if !strings.Contains(strings.ToLower(result.Error), "nonce mismatch") {
			t.Fatalf("expected nonce mismatch error, got %q", result.Error)
		}
		if result.Groups == nil {
			t.Fatal("invalid result groups must be an empty slice, not nil")
		}
	})

	t.Run("missing nonce claim", func(t *testing.T) {
		token := signES256Token(t, ecKey, "ec-1", baseClaims())
		result := verifier.VerifyWithNonce(context.Background(), token, "nonce-abc-123")
		if result.Valid {
			t.Fatal("expected missing nonce claim to reject token")
		}
		if !strings.Contains(strings.ToLower(result.Error), "missing nonce claim") {
			t.Fatalf("expected missing nonce claim error, got %q", result.Error)
		}
	})

	t.Run("non-string nonce claim rejected", func(t *testing.T) {
		claims := baseClaims()
		claims["nonce"] = 12345
		token := signES256Token(t, ecKey, "ec-1", claims)
		result := verifier.VerifyWithNonce(context.Background(), token, "12345")
		if result.Valid {
			t.Fatal("expected non-string nonce claim to reject token")
		}
		if !strings.Contains(strings.ToLower(result.Error), "missing nonce claim") {
			t.Fatalf("expected missing nonce claim error, got %q", result.Error)
		}
	})

	t.Run("null nonce claim rejected", func(t *testing.T) {
		claims := baseClaims()
		claims["nonce"] = nil
		token := signES256Token(t, ecKey, "ec-1", claims)
		result := verifier.VerifyWithNonce(context.Background(), token, "nonce-abc-123")
		if result.Valid {
			t.Fatal("expected null nonce claim to reject token")
		}
		if !strings.Contains(strings.ToLower(result.Error), "missing nonce claim") {
			t.Fatalf("expected missing nonce claim error, got %q", result.Error)
		}
	})

	t.Run("empty expected nonce ignores missing claim", func(t *testing.T) {
		token := signES256Token(t, ecKey, "ec-1", baseClaims())
		result := verifier.VerifyWithNonce(context.Background(), token, "")
		if !result.Valid {
			t.Fatalf("expected token without nonce claim to verify when expectedNonce is empty: %q", result.Error)
		}
	})

	t.Run("empty expected nonce ignores present claim", func(t *testing.T) {
		claims := baseClaims()
		claims["nonce"] = "some-nonce"
		token := signES256Token(t, ecKey, "ec-1", claims)
		result := verifier.VerifyWithNonce(context.Background(), token, "")
		if !result.Valid {
			t.Fatalf("expected token with arbitrary nonce to verify when expectedNonce is empty: %q", result.Error)
		}
		if plain := verifier.Verify(context.Background(), token); !plain.Valid {
			t.Fatalf("expected Verify to delegate without nonce requirement: %q", plain.Error)
		}
	})
}

package apns

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func decodeTokenParts(t *testing.T, token string) (header map[string]any, claims map[string]any, signingInput string, signature []byte) {
	t.Helper()
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("expected 3 JWT parts, got %d (%q)", len(parts), token)
	}
	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		t.Fatalf("decode header: %v", err)
	}
	claimsBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		t.Fatalf("decode claims: %v", err)
	}
	signature, err = base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		t.Fatalf("decode signature: %v", err)
	}
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		t.Fatalf("unmarshal header: %v", err)
	}
	if err := json.Unmarshal(claimsBytes, &claims); err != nil {
		t.Fatalf("unmarshal claims: %v", err)
	}
	return header, claims, parts[0] + "." + parts[1], signature
}

func verifyES256(t *testing.T, pub *ecdsa.PublicKey, signingInput string, signature []byte) bool {
	t.Helper()
	if len(signature) != 64 {
		t.Fatalf("expected 64-byte P1363 signature, got %d", len(signature))
	}
	digest := sha256.Sum256([]byte(signingInput))
	r := new(big.Int).SetBytes(signature[:32])
	s := new(big.Int).SetBytes(signature[32:])
	return ecdsa.Verify(pub, digest[:], r, s)
}

func TestParsePrivateKeyPEM(t *testing.T) {
	key := generateTestKey(t)

	t.Run("SEC1", func(t *testing.T) {
		parsed, err := ParsePrivateKeyPEM(encodeSEC1PEM(t, key))
		if err != nil {
			t.Fatalf("parse SEC1 key: %v", err)
		}
		if parsed.D.Cmp(key.D) != 0 {
			t.Fatal("parsed key does not match original")
		}
	})

	t.Run("PKCS8", func(t *testing.T) {
		parsed, err := ParsePrivateKeyPEM(encodePKCS8PEM(t, key))
		if err != nil {
			t.Fatalf("parse PKCS8 key: %v", err)
		}
		if parsed.D.Cmp(key.D) != 0 {
			t.Fatal("parsed key does not match original")
		}
	})

	t.Run("non-P256 rejected", func(t *testing.T) {
		other, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
		if err != nil {
			t.Fatalf("generate P-384 key: %v", err)
		}
		if _, err := ParsePrivateKeyPEM(encodePKCS8PEM(t, other)); err == nil {
			t.Fatal("expected P-384 key to be rejected")
		}
	})

	t.Run("missing PEM block", func(t *testing.T) {
		if _, err := ParsePrivateKeyPEM([]byte("not a key")); err == nil {
			t.Fatal("expected error for non-PEM input")
		}
	})
}

func TestNewSignerValidation(t *testing.T) {
	key := generateTestKey(t)
	if _, err := NewSigner(nil, "KID", "TEAM"); err == nil {
		t.Fatal("expected nil key error")
	}
	if _, err := NewSigner(key, "", "TEAM"); err == nil {
		t.Fatal("expected empty key ID error")
	}
	if _, err := NewSigner(key, "KID", ""); err == nil {
		t.Fatal("expected empty team ID error")
	}
}

func TestSignerTokenHeaderClaimsAndSignature(t *testing.T) {
	signer, key := newTestSigner(t)
	token, err := signer.Token()
	if err != nil {
		t.Fatalf("token: %v", err)
	}

	header, claims, signingInput, signature := decodeTokenParts(t, token)
	if header["alg"] != "ES256" {
		t.Fatalf("expected alg ES256, got %v", header["alg"])
	}
	if header["kid"] != "TESTKEYID" {
		t.Fatalf("expected kid TESTKEYID, got %v", header["kid"])
	}
	if claims["iss"] != "TESTTEAMID" {
		t.Fatalf("expected iss TESTTEAMID, got %v", claims["iss"])
	}
	iat, ok := claims["iat"].(float64)
	if !ok || int64(iat) != 1_700_000_000 {
		t.Fatalf("unexpected iat claim: %v", claims["iat"])
	}
	if !verifyES256(t, &key.PublicKey, signingInput, signature) {
		t.Fatal("signature did not verify")
	}
	if strings.Contains(token, "=") {
		t.Fatal("JWT must use unpadded base64url encoding")
	}
}

func TestSignerCachesAndRotates(t *testing.T) {
	signer, _ := newTestSigner(t)
	var nowUnix atomic.Int64
	nowUnix.Store(1_700_000_000)
	signer.now = func() time.Time { return time.Unix(nowUnix.Load(), 0).UTC() }

	first, err := signer.Token()
	if err != nil {
		t.Fatalf("first token: %v", err)
	}
	second, err := signer.Token()
	if err != nil {
		t.Fatalf("second token: %v", err)
	}
	if first != second {
		t.Fatal("expected cached token to be reused")
	}

	// Still cached at 30 minutes.
	nowUnix.Store(1_700_000_000 + int64((30*time.Minute)/time.Second))
	third, err := signer.Token()
	if err != nil {
		t.Fatalf("third token: %v", err)
	}
	if third != first {
		t.Fatal("expected token to remain cached after 30 minutes")
	}

	// Rotated after 45 minutes (Apple requires rotation before 60 minutes).
	nowUnix.Store(1_700_000_000 + int64((45*time.Minute)/time.Second) + 1)
	rotated, err := signer.Token()
	if err != nil {
		t.Fatalf("rotated token: %v", err)
	}
	if rotated == first {
		t.Fatal("expected token to rotate after 45 minutes")
	}
	_, claims, _, _ := decodeTokenParts(t, rotated)
	iat, ok := claims["iat"].(float64)
	if !ok || int64(iat) != nowUnix.Load() {
		t.Fatalf("expected rotated iat %d, got %v", nowUnix.Load(), claims["iat"])
	}
}

func TestSignerConcurrentAccess(t *testing.T) {
	signer, key := newTestSigner(t)
	const goroutines = 24
	const iterations = 10

	var wg sync.WaitGroup
	tokens := make([]string, goroutines)
	errs := make([]error, goroutines)
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			for j := 0; j < iterations; j++ {
				token, err := signer.Token()
				if err != nil {
					errs[idx] = err
					return
				}
				tokens[idx] = token
			}
		}(i)
	}
	wg.Wait()

	baseline := ""
	for i := 0; i < goroutines; i++ {
		if errs[i] != nil {
			t.Fatalf("goroutine %d failed: %v", i, errs[i])
		}
		if baseline == "" {
			baseline = tokens[i]
		} else if tokens[i] != baseline {
			t.Fatalf("concurrent callers received different cached tokens")
		}
	}
	_, _, signingInput, signature := decodeTokenParts(t, baseline)
	if !verifyES256(t, &key.PublicKey, signingInput, signature) {
		t.Fatal("concurrently generated signature did not verify")
	}
}

func TestSignerInvalidateToken(t *testing.T) {
	signer, _ := newTestSigner(t)
	var nowUnix atomic.Int64
	nowUnix.Store(1_700_000_000)
	signer.now = func() time.Time { return time.Unix(nowUnix.Load(), 0).UTC() }

	first, err := signer.Token()
	if err != nil {
		t.Fatalf("first token: %v", err)
	}

	// Empty or non-matching stale token must not evict the cached token.
	signer.InvalidateToken("")
	signer.InvalidateToken("some-other-token")
	nowUnix.Store(1_700_000_005)
	stillCached, err := signer.Token()
	if err != nil {
		t.Fatalf("stillCached token: %v", err)
	}
	if stillCached != first {
		t.Fatal("expected non-matching InvalidateToken to preserve cached token")
	}

	// Matching stale token clears the cache so the next call signs a fresh token.
	signer.InvalidateToken(first)
	fresh, err := signer.Token()
	if err != nil {
		t.Fatalf("fresh token: %v", err)
	}
	if fresh == first {
		t.Fatal("expected matching InvalidateToken to force a fresh token")
	}
	_, claims, _, _ := decodeTokenParts(t, fresh)
	if iat, ok := claims["iat"].(float64); !ok || int64(iat) != 1_700_000_005 {
		t.Fatalf("expected fresh iat 1700000005, got %v", claims["iat"])
	}

	// Late invalidation of the old token must not evict the freshly rotated token.
	signer.InvalidateToken(first)
	nowUnix.Store(1_700_000_010)
	afterLateInvalidate, err := signer.Token()
	if err != nil {
		t.Fatalf("afterLateInvalidate token: %v", err)
	}
	if afterLateInvalidate != fresh {
		t.Fatal("expected late InvalidateToken with stale token to preserve fresh token")
	}
}

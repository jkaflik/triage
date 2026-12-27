package apns

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"encoding/pem"
	"net/http"
	"testing"
	"time"
)

func generateTestKey(t *testing.T) *ecdsa.PrivateKey {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate P-256 key: %v", err)
	}
	return key
}

func encodeSEC1PEM(t *testing.T, key *ecdsa.PrivateKey) []byte {
	t.Helper()
	der, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatalf("marshal EC private key: %v", err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: der})
}

func encodePKCS8PEM(t *testing.T, key any) []byte {
	t.Helper()
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal PKCS8 private key: %v", err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func newTestSigner(t *testing.T) (*Signer, *ecdsa.PrivateKey) {
	t.Helper()
	key := generateTestKey(t)
	signer, err := NewSigner(key, "TESTKEYID", "TESTTEAMID")
	if err != nil {
		t.Fatalf("new signer: %v", err)
	}
	signer.now = func() time.Time { return time.Unix(1_700_000_000, 0).UTC() }
	return signer, key
}

func newTestClient(t *testing.T, baseURL string, httpClient *http.Client) (*Client, *Signer) {
	t.Helper()
	signer, _ := newTestSigner(t)
	client, err := NewClient(Config{
		Signer:             signer,
		BundleID:           "com.example.triage",
		DefaultEnvironment: EnvironmentProduction,
		BaseURL:            baseURL,
		HTTPClient:         httpClient,
		Now:                func() time.Time { return time.Unix(1_700_000_000, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	return client, signer
}

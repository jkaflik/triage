package apns

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

const (
	es256KeySize    = 32
	defaultTokenTTL = 45 * time.Minute
)

// Signer creates and caches Apple APNs provider authentication tokens (ES256 JWT).
// Apple requires provider tokens to be refreshed at least every 60 minutes; we
// rotate every 45 minutes by default.
type Signer struct {
	key    *ecdsa.PrivateKey
	keyID  string
	teamID string
	ttl    time.Duration
	now    func() time.Time

	mu          sync.Mutex
	cachedToken string
	cachedAt    time.Time
}

// ParsePrivateKeyPEM parses an ECDSA P-256 private key from a PEM block. Both
// SEC 1 ("EC PRIVATE KEY") and PKCS #8 ("PRIVATE KEY") encodings are accepted.
func ParsePrivateKeyPEM(pemBytes []byte) (*ecdsa.PrivateKey, error) {
	rest := pemBytes
	for {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		switch block.Type {
		case "EC PRIVATE KEY":
			key, err := x509.ParseECPrivateKey(block.Bytes)
			if err != nil {
				return nil, fmt.Errorf("parse EC private key: %w", err)
			}
			if err := validateSigningKey(key); err != nil {
				return nil, err
			}
			return key, nil
		case "PRIVATE KEY":
			parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
			if err != nil {
				return nil, fmt.Errorf("parse PKCS8 private key: %w", err)
			}
			key, ok := parsed.(*ecdsa.PrivateKey)
			if !ok {
				return nil, errors.New("APNs signing key must be an ECDSA P-256 private key")
			}
			if err := validateSigningKey(key); err != nil {
				return nil, err
			}
			return key, nil
		default:
			// Skip auxiliary PEM blocks such as EC PARAMETERS.
			continue
		}
	}
	return nil, errors.New("no ECDSA private key PEM block found in APNs signing key")
}

func validateSigningKey(key *ecdsa.PrivateKey) error {
	if key == nil {
		return errors.New("APNs signing key is nil")
	}
	if key.Curve != elliptic.P256() {
		return errors.New("APNs signing key must use the P-256 curve")
	}
	if key.D == nil || key.X == nil || key.Y == nil {
		return errors.New("APNs signing key is incomplete")
	}
	if key.D.Sign() <= 0 || !key.Curve.IsOnCurve(key.X, key.Y) {
		return errors.New("APNs signing key is invalid")
	}
	return nil
}

// NewSigner constructs an ES256 APNs token signer. The key, key ID, and team ID
// are immutable after construction.
func NewSigner(key *ecdsa.PrivateKey, keyID, teamID string) (*Signer, error) {
	if err := validateSigningKey(key); err != nil {
		return nil, err
	}
	keyID = strings.TrimSpace(keyID)
	teamID = strings.TrimSpace(teamID)
	if keyID == "" {
		return nil, errors.New("APNs key ID is required")
	}
	if teamID == "" {
		return nil, errors.New("APNs team ID is required")
	}
	return &Signer{
		key:    key,
		keyID:  keyID,
		teamID: teamID,
		ttl:    defaultTokenTTL,
		now:    time.Now,
	}, nil
}

// Token returns a valid ES256 APNs provider token, reusing the cached token
// until it is 45 minutes old. It is safe for concurrent callers.
func (s *Signer) Token() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	now := s.now()
	if s.cachedToken != "" {
		age := now.Sub(s.cachedAt)
		if age >= 0 && age < s.ttl {
			return s.cachedToken, nil
		}
	}

	token, err := s.sign(now)
	if err != nil {
		return "", err
	}
	s.cachedToken = token
	s.cachedAt = now
	return token, nil
}

// InvalidateToken clears the cached provider token only when it still matches
// staleToken, preventing concurrent callers from evicting a freshly rotated token.
func (s *Signer) InvalidateToken(staleToken string) {
	if staleToken == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cachedToken == staleToken {
		s.cachedToken = ""
		s.cachedAt = time.Time{}
	}
}

func (s *Signer) sign(now time.Time) (string, error) {
	header := struct {
		Alg string `json:"alg"`
		Kid string `json:"kid"`
	}{
		Alg: "ES256",
		Kid: s.keyID,
	}
	claims := struct {
		Iss string `json:"iss"`
		Iat int64  `json:"iat"`
	}{
		Iss: s.teamID,
		Iat: now.Unix(),
	}

	headerJSON, err := json.Marshal(header)
	if err != nil {
		return "", fmt.Errorf("encode APNs token header: %w", err)
	}
	claimsJSON, err := json.Marshal(claims)
	if err != nil {
		return "", fmt.Errorf("encode APNs token claims: %w", err)
	}

	signingInput := base64.RawURLEncoding.EncodeToString(headerJSON) + "." + base64.RawURLEncoding.EncodeToString(claimsJSON)
	digest := sha256.Sum256([]byte(signingInput))

	r, sigS, err := ecdsa.Sign(rand.Reader, s.key, digest[:])
	if err != nil {
		return "", fmt.Errorf("sign APNs token: %w", err)
	}

	rBytes := r.Bytes()
	sBytes := sigS.Bytes()
	if len(rBytes) > es256KeySize || len(sBytes) > es256KeySize {
		return "", errors.New("ECDSA signature component exceeds P-256 size")
	}
	sig := make([]byte, es256KeySize*2)
	copy(sig[es256KeySize-len(rBytes):es256KeySize], rBytes)
	copy(sig[len(sig)-len(sBytes):], sBytes)

	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

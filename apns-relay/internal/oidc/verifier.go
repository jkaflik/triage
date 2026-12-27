package oidc

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultGroupsClaim is the default JWT claim containing group memberships.
	DefaultGroupsClaim = "groups"
	// DefaultCacheTTL is how long OIDC discovery and JWKS responses are cached.
	DefaultCacheTTL = time.Hour
	// DefaultClockSkew tolerates small clock differences for exp/nbf validation.
	DefaultClockSkew = 30 * time.Second
	// DefaultHTTPTimeout bounds discovery/JWKS fetches.
	DefaultHTTPTimeout = 10 * time.Second
	// DefaultForcedRefreshCooldown prevents unknown-kid refresh amplification.
	DefaultForcedRefreshCooldown = 30 * time.Second

	maxMetadataResponseBytes = 1 << 20 // 1 MiB
)

// Config configures the OIDC JWT verifier.
type Config struct {
	IssuerURL   string
	Audience    string
	GroupsClaim string
	// AllowInsecureHTTPForTesting permits http:// issuer/discovery/JWKS URLs
	// and redirects for unit tests only. Production must leave this false.
	AllowInsecureHTTPForTesting bool
	HTTPClient                  *http.Client
	Now                         func() time.Time
	ClockSkew                   time.Duration
	CacheTTL                    time.Duration
	ForcedRefreshCooldown       time.Duration
}

// Result is the JSON response shape for POST /v1/oidc/verify.
type Result struct {
	Valid     bool     `json:"valid"`
	Subject   string   `json:"subject"`
	Actor     string   `json:"actor"`
	Email     string   `json:"email"`
	Groups    []string `json:"groups"`
	ExpiresAt string   `json:"expires_at"`
	Error     string   `json:"error"`
}

// Verifier validates OIDC JWTs against a cached discovery document and JWKS.
// All internet-facing TLS, JWKS parsing, and signature verification happens here
// in audited Go code (RS256 and ES256).
type Verifier struct {
	issuer                string
	audience              string
	groupsClaim           string
	client                *http.Client
	now                   func() time.Time
	clockSkew             time.Duration
	cacheTTL              time.Duration
	forcedRefreshCooldown time.Duration
	allowInsecureHTTP     bool

	mu                sync.Mutex
	discovery         *discoveryDocument
	discoveryFetched  time.Time
	keys              []verificationKey
	jwksLoaded        bool
	jwksFetched       time.Time
	refreshing        chan struct{}
	lastForcedRefresh time.Time
}

type discoveryDocument struct {
	Issuer        string `json:"issuer"`
	JWKSURI       string `json:"jwks_uri"`
	TokenEndpoint string `json:"token_endpoint"`
}

type jwksDocument struct {
	Keys []jwk `json:"keys"`
}

type jwk struct {
	Kty string `json:"kty"`
	Kid string `json:"kid"`
	Use string `json:"use"`
	Alg string `json:"alg"`
	N   string `json:"n"`
	E   string `json:"e"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
}

type verificationKey struct {
	kid string
	alg string
	rsa *rsa.PublicKey
	ec  *ecdsa.PublicKey
}

func (k verificationKey) supports(alg string) bool {
	switch alg {
	case "RS256":
		return k.rsa != nil && (k.alg == "" || k.alg == "RS256")
	case "ES256":
		return k.ec != nil && (k.alg == "" || k.alg == "ES256")
	default:
		return false
	}
}

type jwtHeader struct {
	Alg string `json:"alg"`
	Kid string `json:"kid"`
	Typ string `json:"typ"`
}

// NewVerifier validates configuration and creates a lazily fetching verifier.
func NewVerifier(cfg Config) (*Verifier, error) {
	issuer := strings.TrimSpace(cfg.IssuerURL)
	if issuer == "" {
		return nil, errors.New("OIDC issuer URL is required")
	}
	parsed, err := url.Parse(issuer)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return nil, errors.New("OIDC issuer URL must be an absolute URL")
	}
	allowInsecure := cfg.AllowInsecureHTTPForTesting
	if parsed.Scheme != "https" && !(allowInsecure && parsed.Scheme == "http") {
		return nil, errors.New("OIDC issuer URL must use https")
	}

	audience := strings.TrimSpace(cfg.Audience)
	if audience == "" {
		return nil, errors.New("OIDC audience (OIDC_AUDIENCE or OIDC_CLIENT_ID) is required")
	}

	groupsClaim := strings.TrimSpace(cfg.GroupsClaim)
	if groupsClaim == "" {
		groupsClaim = DefaultGroupsClaim
	}

	baseClient := cfg.HTTPClient
	if baseClient == nil {
		baseClient = &http.Client{Timeout: DefaultHTTPTimeout}
	}
	clientCopy := *baseClient
	previousRedirect := clientCopy.CheckRedirect
	clientCopy.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		scheme := ""
		if req != nil && req.URL != nil {
			scheme = req.URL.Scheme
		}
		if scheme != "https" && !(allowInsecure && scheme == "http") {
			return fmt.Errorf("insecure OIDC redirect to %q rejected", scheme)
		}
		if previousRedirect != nil {
			return previousRedirect(req, via)
		}
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		return nil
	}

	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	clockSkew := cfg.ClockSkew
	if clockSkew == 0 {
		clockSkew = DefaultClockSkew
	}
	cacheTTL := cfg.CacheTTL
	if cacheTTL == 0 {
		cacheTTL = DefaultCacheTTL
	}
	forcedRefreshCooldown := cfg.ForcedRefreshCooldown
	if forcedRefreshCooldown == 0 {
		forcedRefreshCooldown = DefaultForcedRefreshCooldown
	}

	return &Verifier{
		issuer:                issuer,
		audience:              audience,
		groupsClaim:           groupsClaim,
		client:                &clientCopy,
		now:                   now,
		clockSkew:             clockSkew,
		cacheTTL:              cacheTTL,
		forcedRefreshCooldown: forcedRefreshCooldown,
		allowInsecureHTTP:     allowInsecure,
	}, nil
}

func invalidResult(format string, args ...any) Result {
	return Result{
		Valid:  false,
		Groups: []string{},
		Error:  fmt.Sprintf(format, args...),
	}
}

// Verify validates a compact JWS/JWT and returns structured identity claims.
func (v *Verifier) Verify(ctx context.Context, token string) Result {
	return v.VerifyWithNonce(ctx, token, "")
}

// VerifyWithNonce validates a compact JWS/JWT and, when expectedNonce is
// non-empty, requires the token's nonce claim to be a string matching it.
func (v *Verifier) VerifyWithNonce(ctx context.Context, token, expectedNonce string) Result {
	token = strings.TrimSpace(token)
	if token == "" {
		return invalidResult("token is required")
	}

	parts := strings.Split(token, ".")
	if len(parts) != 3 || parts[0] == "" || parts[1] == "" || parts[2] == "" {
		return invalidResult("malformed JWT")
	}

	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return invalidResult("invalid JWT header encoding")
	}
	var header jwtHeader
	if err := json.Unmarshal(headerBytes, &header); err != nil {
		return invalidResult("invalid JWT header")
	}
	if header.Alg != "RS256" && header.Alg != "ES256" {
		return invalidResult("unsupported JWT algorithm %q", header.Alg)
	}

	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return invalidResult("invalid JWT payload encoding")
	}
	var claims map[string]json.RawMessage
	if err := json.Unmarshal(payloadBytes, &claims); err != nil || claims == nil {
		return invalidResult("invalid JWT claims")
	}

	issuer, err := requiredStringClaim(claims, "iss")
	if err != nil {
		return invalidResult("%v", err)
	}
	if issuer != v.issuer {
		return invalidResult("issuer mismatch")
	}

	now := v.now()
	nowSec := float64(now.Unix()) + float64(now.Nanosecond())/1e9
	skewSec := v.clockSkew.Seconds()

	expRaw, ok := claims["exp"]
	if !ok {
		return invalidResult("missing exp claim")
	}
	exp, err := numericClaim(expRaw)
	if err != nil || exp < 0 || exp > math.MaxInt64 {
		return invalidResult("invalid exp claim")
	}
	if nowSec > exp+skewSec {
		return invalidResult("token expired")
	}

	if nbfRaw, ok := claims["nbf"]; ok {
		nbf, err := numericClaim(nbfRaw)
		if err != nil {
			return invalidResult("invalid nbf claim")
		}
		if nowSec+skewSec < nbf {
			return invalidResult("token not yet valid")
		}
	}

	if v.audience != "" {
		audRaw, ok := claims["aud"]
		if !ok {
			return invalidResult("audience mismatch")
		}
		audiences, err := parseAudienceClaim(audRaw)
		if err != nil || !containsString(audiences, v.audience) {
			return invalidResult("audience mismatch")
		}
		if len(audiences) > 1 {
			azp, err := requiredStringClaim(claims, "azp")
			if err != nil {
				return invalidResult("missing azp claim for multi-audience token")
			}
			if azp != v.audience {
				return invalidResult("azp mismatch")
			}
		}
	}

	subject, err := requiredStringClaim(claims, "sub")
	if err != nil {
		return invalidResult("%v", err)
	}

	if expectedNonce != "" {
		rawNonce, ok := claims["nonce"]
		if !ok || len(rawNonce) == 0 || string(rawNonce) == "null" {
			return invalidResult("missing nonce claim")
		}
		var nonce string
		if err := json.Unmarshal(rawNonce, &nonce); err != nil {
			return invalidResult("missing nonce claim")
		}
		if subtle.ConstantTimeCompare([]byte(nonce), []byte(expectedNonce)) != 1 {
			return invalidResult("nonce mismatch")
		}
	}

	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return invalidResult("invalid JWT signature encoding")
	}
	signingInput := []byte(parts[0] + "." + parts[1])

	keys, err := v.getKeys(ctx, false)
	if err != nil {
		return invalidResult("failed to load OIDC signing keys: %v", err)
	}
	matchedKeys := selectKeys(keys, header.Alg, header.Kid)
	refreshed := false
	if len(matchedKeys) == 0 {
		refreshed = true
		refreshedKeys, refreshErr := v.getKeys(ctx, true)
		if refreshErr == nil {
			matchedKeys = selectKeys(refreshedKeys, header.Alg, header.Kid)
		}
	}
	if len(matchedKeys) == 0 {
		return invalidResult("no matching signing key for token")
	}
	verified := verifyAnyKey(matchedKeys, header.Alg, signingInput, signature)
	if !verified && !refreshed {
		// Retry once with refreshed JWKS in case key material rotated under the same kid.
		refreshedKeys, refreshErr := v.getKeys(ctx, true)
		if refreshErr == nil {
			matchedKeys = selectKeys(refreshedKeys, header.Alg, header.Kid)
			verified = len(matchedKeys) > 0 && verifyAnyKey(matchedKeys, header.Alg, signingInput, signature)
		}
	}
	if !verified {
		return invalidResult("signature verification failed")
	}

	groups, err := v.extractGroups(claims)
	if err != nil {
		return invalidResult("%v", err)
	}

	email := optionalStringClaim(claims, "email")
	actor := optionalStringClaim(claims, "preferred_username")
	if actor == "" {
		actor = optionalStringClaim(claims, "name")
	}
	if actor == "" {
		actor = email
	}
	if actor == "" {
		actor = subject
	}

	expiresAt := time.Unix(int64(exp), 0).UTC().Format(time.RFC3339)
	return Result{
		Valid:     true,
		Subject:   subject,
		Actor:     actor,
		Email:     email,
		Groups:    groups,
		ExpiresAt: expiresAt,
		Error:     "",
	}
}

func (v *Verifier) extractGroups(claims map[string]json.RawMessage) ([]string, error) {
	raw, ok := claims[v.groupsClaim]
	if !ok || len(raw) == 0 || string(raw) == "null" {
		return []string{}, nil
	}
	var list []string
	if err := json.Unmarshal(raw, &list); err == nil {
		if list == nil {
			return []string{}, nil
		}
		return list, nil
	}
	var single string
	if err := json.Unmarshal(raw, &single); err == nil {
		trimmed := strings.TrimSpace(single)
		if trimmed == "" {
			return []string{}, nil
		}
		// Only split comma-separated group lists; never split whitespace, so
		// multi-word group names remain intact.
		parts := strings.Split(trimmed, ",")
		groups := make([]string, 0, len(parts))
		for _, part := range parts {
			if group := strings.TrimSpace(part); group != "" {
				groups = append(groups, group)
			}
		}
		return groups, nil
	}
	return nil, fmt.Errorf("invalid %s claim", v.groupsClaim)
}

func requiredStringClaim(claims map[string]json.RawMessage, name string) (string, error) {
	raw, ok := claims[name]
	if !ok {
		return "", fmt.Errorf("missing %s claim", name)
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return "", fmt.Errorf("invalid %s claim", name)
	}
	if value == "" {
		return "", fmt.Errorf("missing %s claim", name)
	}
	return value, nil
}

func optionalStringClaim(claims map[string]json.RawMessage, name string) string {
	raw, ok := claims[name]
	if !ok {
		return ""
	}
	var value string
	if err := json.Unmarshal(raw, &value); err != nil {
		return ""
	}
	return value
}

func numericClaim(raw json.RawMessage) (float64, error) {
	var value float64
	if err := json.Unmarshal(raw, &value); err != nil {
		return 0, errors.New("not a number")
	}
	if math.IsNaN(value) || math.IsInf(value, 0) {
		return 0, errors.New("not a finite number")
	}
	return value, nil
}

func parseAudienceClaim(raw json.RawMessage) ([]string, error) {
	var single string
	if err := json.Unmarshal(raw, &single); err == nil {
		if single == "" {
			return nil, errors.New("empty audience")
		}
		return []string{single}, nil
	}
	var list []string
	if err := json.Unmarshal(raw, &list); err == nil {
		return list, nil
	}
	return nil, errors.New("invalid aud claim")
}

func containsString(list []string, target string) bool {
	for _, item := range list {
		if item == target {
			return true
		}
	}
	return false
}

func copyVerificationKeys(keys []verificationKey) []verificationKey {
	result := make([]verificationKey, len(keys))
	copy(result, keys)
	return result
}

func (v *Verifier) metadataExpired(fetched, now time.Time) bool {
	return now.Before(fetched) || now.Sub(fetched) >= v.cacheTTL
}

func (v *Verifier) getKeys(ctx context.Context, forceRefresh bool) ([]verificationKey, error) {
	for {
		v.mu.Lock()
		now := v.now()
		hasCache := v.discovery != nil && v.jwksLoaded
		discoveryFresh := v.discovery != nil && !v.metadataExpired(v.discoveryFetched, now)
		jwksFresh := v.jwksLoaded && !v.metadataExpired(v.jwksFetched, now)

		if !forceRefresh && hasCache && discoveryFresh && jwksFresh {
			keys := copyVerificationKeys(v.keys)
			v.mu.Unlock()
			return keys, nil
		}

		// Coalesce concurrent refreshes. The mutex is never held across
		// network I/O; waiters sleep on the in-flight refresh channel.
		if v.refreshing != nil {
			wait := v.refreshing
			v.mu.Unlock()
			select {
			case <-wait:
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}

		if forceRefresh && hasCache && !v.lastForcedRefresh.IsZero() {
			age := now.Sub(v.lastForcedRefresh)
			if age >= 0 && age < v.forcedRefreshCooldown {
				keys := copyVerificationKeys(v.keys)
				v.mu.Unlock()
				return keys, nil
			}
		}

		refreshCh := make(chan struct{})
		v.refreshing = refreshCh
		if forceRefresh {
			v.lastForcedRefresh = now
		}
		needDiscovery := v.discovery == nil || !discoveryFresh
		needJWKS := forceRefresh || needDiscovery || !jwksFresh || !v.jwksLoaded
		var currentJWKSURI string
		if !needDiscovery {
			currentJWKSURI = v.discovery.JWKSURI
		}
		v.mu.Unlock()

		var (
			newDiscovery *discoveryDocument
			newKeys      []verificationKey
			fetchErr     error
		)
		if needDiscovery {
			newDiscovery, fetchErr = v.fetchDiscovery(ctx)
		}
		if fetchErr == nil && needJWKS {
			uri := currentJWKSURI
			if newDiscovery != nil {
				uri = newDiscovery.JWKSURI
			}
			newKeys, fetchErr = v.fetchKeys(ctx, uri)
		}

		v.mu.Lock()
		if fetchErr == nil {
			fetchedAt := v.now()
			if newDiscovery != nil {
				v.discovery = newDiscovery
				v.discoveryFetched = fetchedAt
			}
			if needJWKS {
				v.keys = newKeys
				v.jwksLoaded = true
				v.jwksFetched = fetchedAt
			}
		}
		v.refreshing = nil
		close(refreshCh)
		keys := copyVerificationKeys(v.keys)
		loaded := v.jwksLoaded
		v.mu.Unlock()

		if fetchErr != nil {
			return nil, fetchErr
		}
		if loaded {
			return keys, nil
		}
	}
}

// getDiscovery returns the cached discovery document, fetching it when absent
// or expired. It shares the refresh coordination lock with getKeys so only one
// metadata fetch is in flight at a time.
func (v *Verifier) getDiscovery(ctx context.Context) (*discoveryDocument, error) {
	for {
		v.mu.Lock()
		now := v.now()
		if v.discovery != nil && !v.metadataExpired(v.discoveryFetched, now) {
			doc := *v.discovery
			v.mu.Unlock()
			return &doc, nil
		}
		if v.refreshing != nil {
			wait := v.refreshing
			v.mu.Unlock()
			select {
			case <-wait:
				continue
			case <-ctx.Done():
				return nil, ctx.Err()
			}
		}

		refreshCh := make(chan struct{})
		v.refreshing = refreshCh
		v.mu.Unlock()

		newDiscovery, fetchErr := v.fetchDiscovery(ctx)

		v.mu.Lock()
		if fetchErr == nil && newDiscovery != nil {
			v.discovery = newDiscovery
			v.discoveryFetched = v.now()
		}
		v.refreshing = nil
		close(refreshCh)
		doc := v.discovery
		v.mu.Unlock()

		if fetchErr != nil {
			return nil, fetchErr
		}
		if doc != nil {
			copyDoc := *doc
			return &copyDoc, nil
		}
	}
}

func (v *Verifier) requireSecureEndpoint(rawURL, label string) error {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return fmt.Errorf("%s must be an absolute URL", label)
	}
	if parsed.Scheme != "https" && !(v.allowInsecureHTTP && parsed.Scheme == "http") {
		return fmt.Errorf("%s must use https", label)
	}
	return nil
}

func (v *Verifier) fetchDiscovery(ctx context.Context) (*discoveryDocument, error) {
	discoveryURL := strings.TrimRight(v.issuer, "/") + "/.well-known/openid-configuration"
	var doc discoveryDocument
	if err := v.fetchJSON(ctx, discoveryURL, &doc); err != nil {
		return nil, err
	}
	if doc.Issuer == "" {
		return nil, errors.New("OIDC discovery document is missing issuer")
	}
	if doc.Issuer != v.issuer {
		return nil, errors.New("OIDC discovery issuer mismatch")
	}
	if strings.TrimSpace(doc.JWKSURI) == "" {
		return nil, errors.New("OIDC discovery document is missing jwks_uri")
	}
	if err := v.requireSecureEndpoint(doc.JWKSURI, "OIDC discovery jwks_uri"); err != nil {
		return nil, err
	}
	return &doc, nil
}

func (v *Verifier) fetchKeys(ctx context.Context, jwksURI string) ([]verificationKey, error) {
	var doc jwksDocument
	if err := v.fetchJSON(ctx, jwksURI, &doc); err != nil {
		return nil, err
	}
	keys := make([]verificationKey, 0, len(doc.Keys))
	for _, j := range doc.Keys {
		if j.Use != "" && j.Use != "sig" {
			continue
		}
		if key, ok := parseJWK(j); ok {
			keys = append(keys, key)
		}
	}
	return keys, nil
}

func (v *Verifier) fetchJSON(ctx context.Context, endpoint string, dst any) error {
	if err := v.requireSecureEndpoint(endpoint, "OIDC metadata endpoint"); err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Accept", "application/json")

	resp, err := v.client.Do(req)
	if err != nil {
		return fmt.Errorf("request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("unexpected HTTP status %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxMetadataResponseBytes+1))
	if err != nil {
		return fmt.Errorf("read response: %w", err)
	}
	if len(data) > maxMetadataResponseBytes {
		return errors.New("metadata response too large")
	}
	if err := json.Unmarshal(data, dst); err != nil {
		return fmt.Errorf("decode JSON: %w", err)
	}
	return nil
}

func decodeBase64URL(value string) ([]byte, error) {
	value = strings.TrimRight(value, "=")
	return base64.RawURLEncoding.DecodeString(value)
}

func parseJWK(j jwk) (verificationKey, bool) {
	if j.Alg != "" && j.Alg != "RS256" && j.Alg != "ES256" {
		return verificationKey{}, false
	}
	switch j.Kty {
	case "RSA":
		nBytes, err := decodeBase64URL(j.N)
		if err != nil || len(nBytes) == 0 {
			return verificationKey{}, false
		}
		eBytes, err := decodeBase64URL(j.E)
		if err != nil || len(eBytes) == 0 || len(eBytes) > 4 {
			return verificationKey{}, false
		}
		e := 0
		for _, b := range eBytes {
			e = e<<8 | int(b)
		}
		if e < 2 {
			return verificationKey{}, false
		}
		return verificationKey{
			kid: j.Kid,
			alg: j.Alg,
			rsa: &rsa.PublicKey{N: new(big.Int).SetBytes(nBytes), E: e},
		}, true
	case "EC":
		if j.Crv != "P-256" {
			return verificationKey{}, false
		}
		xBytes, err := decodeBase64URL(j.X)
		if err != nil || len(xBytes) == 0 {
			return verificationKey{}, false
		}
		yBytes, err := decodeBase64URL(j.Y)
		if err != nil || len(yBytes) == 0 {
			return verificationKey{}, false
		}
		curve := elliptic.P256()
		x := new(big.Int).SetBytes(xBytes)
		y := new(big.Int).SetBytes(yBytes)
		if !curve.IsOnCurve(x, y) {
			return verificationKey{}, false
		}
		return verificationKey{
			kid: j.Kid,
			alg: j.Alg,
			ec:  &ecdsa.PublicKey{Curve: curve, X: x, Y: y},
		}, true
	default:
		return verificationKey{}, false
	}
}

func selectKeys(keys []verificationKey, alg, kid string) []verificationKey {
	var matched []verificationKey
	for _, key := range keys {
		if !key.supports(alg) {
			continue
		}
		if kid != "" && key.kid != kid {
			continue
		}
		matched = append(matched, key)
	}
	return matched
}

func verifyAnyKey(keys []verificationKey, alg string, signingInput, signature []byte) bool {
	for _, key := range keys {
		if verifyKeySignature(key, alg, signingInput, signature) {
			return true
		}
	}
	return false
}

func verifyKeySignature(key verificationKey, alg string, signingInput, signature []byte) bool {
	digest := sha256.Sum256(signingInput)
	switch alg {
	case "RS256":
		if key.rsa == nil {
			return false
		}
		return rsa.VerifyPKCS1v15(key.rsa, crypto.SHA256, digest[:], signature) == nil
	case "ES256":
		if key.ec == nil || len(signature) != 64 {
			return false
		}
		r := new(big.Int).SetBytes(signature[:32])
		s := new(big.Int).SetBytes(signature[32:])
		return ecdsa.Verify(key.ec, digest[:], r, s)
	default:
		return false
	}
}

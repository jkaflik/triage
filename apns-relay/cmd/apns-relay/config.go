package main

import (
	"fmt"
	"net"
	"net/http"
	"os"
	"strings"

	"github.com/jkaflik/triage/apns-relay/internal/apns"
	"github.com/jkaflik/triage/apns-relay/internal/oidc"
)

type appConfig struct {
	Addr      string
	AuthToken string
	APNS      apnsEnvConfig
	OIDC      oidcEnvConfig
}

type apnsEnvConfig struct {
	Enabled       bool
	KeyPath       string
	KeyPEM        string
	KeyID         string
	TeamID        string
	BundleID      string
	Environment   string
	BaseURL       string
	UpstreamURL   string
	UpstreamToken string
	// AllowInsecureHTTPForTesting is never populated from environment variables;
	// unit tests may set it explicitly to use HTTP loopback httptest servers.
	AllowInsecureHTTPForTesting bool
}

type oidcEnvConfig struct {
	IssuerURL    string
	Audience     string
	ClientID     string
	ClientSecret string
	RedirectURIs []string
	GroupsClaim  string
	// AllowInsecureHTTPForTesting is never populated from environment variables;
	// unit tests may set it explicitly to use HTTP httptest servers.
	AllowInsecureHTTPForTesting bool
}

func loadAppConfigFromEnv() (appConfig, error) {
	cfg := appConfig{
		Addr:      envOrDefault("APNS_RELAY_ADDR", "127.0.0.1:8091"),
		AuthToken: strings.TrimSpace(os.Getenv("APNS_RELAY_AUTH_TOKEN")),
	}
	if err := validateBindAuth(cfg.Addr, cfg.AuthToken); err != nil {
		return appConfig{}, err
	}

	keyPath := strings.TrimSpace(os.Getenv("APNS_KEY_PATH"))
	keyPEM := strings.TrimSpace(os.Getenv("APNS_KEY_PEM"))
	keyID := strings.TrimSpace(os.Getenv("APNS_KEY_ID"))
	teamID := strings.TrimSpace(os.Getenv("APNS_TEAM_ID"))
	bundleID := strings.TrimSpace(os.Getenv("APNS_BUNDLE_ID"))
	environment := strings.TrimSpace(os.Getenv("APNS_ENVIRONMENT"))
	baseURL := strings.TrimSpace(os.Getenv("APNS_BASE_URL"))

	upstreamURL := strings.TrimSpace(os.Getenv("APNS_UPSTREAM_RELAY_URL"))
	upstreamToken := strings.TrimSpace(os.Getenv("APNS_UPSTREAM_RELAY_TOKEN"))

	apnsConfigured := keyPath != "" || keyPEM != "" || keyID != "" || teamID != "" || bundleID != ""
	if upstreamToken != "" && upstreamURL == "" {
		return appConfig{}, fmt.Errorf("APNS_UPSTREAM_RELAY_TOKEN requires APNS_UPSTREAM_RELAY_URL")
	}
	if apnsConfigured && upstreamURL != "" {
		return appConfig{}, fmt.Errorf("cannot configure both direct APNs credentials and APNS_UPSTREAM_RELAY_URL")
	}
	if upstreamURL != "" {
		if hasControlChars(upstreamToken) {
			return appConfig{}, fmt.Errorf("APNS_UPSTREAM_RELAY_TOKEN contains invalid control characters")
		}
		normalizedUpstreamURL, err := validateAPNSUpstreamURL(upstreamURL, false)
		if err != nil {
			return appConfig{}, err
		}
		cfg.APNS = apnsEnvConfig{
			Enabled:       true,
			UpstreamURL:   normalizedUpstreamURL,
			UpstreamToken: upstreamToken,
		}
	} else if apnsConfigured {
		if (keyPath == "" && keyPEM == "") || keyID == "" || teamID == "" || bundleID == "" {
			return appConfig{}, fmt.Errorf("incomplete APNs configuration: APNS_KEY_PATH or APNS_KEY_PEM, APNS_KEY_ID, APNS_TEAM_ID, and APNS_BUNDLE_ID are required")
		}
		if environment == "" {
			environment = apns.EnvironmentProduction
		}
		cfg.APNS = apnsEnvConfig{
			Enabled:     true,
			KeyPath:     keyPath,
			KeyPEM:      keyPEM,
			KeyID:       keyID,
			TeamID:      teamID,
			BundleID:    bundleID,
			Environment: strings.ToLower(environment),
			BaseURL:     baseURL,
		}
	}

	issuer := strings.TrimSpace(os.Getenv("OIDC_ISSUER_URL"))
	clientID := strings.TrimSpace(os.Getenv("OIDC_CLIENT_ID"))
	clientSecret := strings.TrimSpace(os.Getenv("OIDC_CLIENT_SECRET"))
	audience := strings.TrimSpace(os.Getenv("OIDC_AUDIENCE"))
	if audience == "" {
		audience = clientID
	}
	if clientSecret != "" {
		if issuer == "" && clientID == "" {
			return appConfig{}, fmt.Errorf("OIDC_CLIENT_SECRET requires OIDC_ISSUER_URL and OIDC_CLIENT_ID")
		}
		if issuer == "" {
			return appConfig{}, fmt.Errorf("OIDC_CLIENT_SECRET requires OIDC_ISSUER_URL")
		}
		if clientID == "" {
			return appConfig{}, fmt.Errorf("OIDC_CLIENT_SECRET requires OIDC_CLIENT_ID")
		}
	}
	if issuer != "" && audience == "" {
		return appConfig{}, fmt.Errorf("OIDC_AUDIENCE (or OIDC_CLIENT_ID) is required when OIDC_ISSUER_URL is configured")
	}
	groupsClaim := strings.TrimSpace(os.Getenv("OIDC_GROUPS_CLAIM"))
	if groupsClaim == "" {
		groupsClaim = oidc.DefaultGroupsClaim
	}
	cfg.OIDC = oidcEnvConfig{
		IssuerURL:    issuer,
		Audience:     audience,
		ClientID:     clientID,
		ClientSecret: clientSecret,
		RedirectURIs: parseCSVList(os.Getenv("OIDC_REDIRECT_URIS")),
		GroupsClaim:  groupsClaim,
	}
	return cfg, nil
}

func parseCSVList(raw string) []string {
	var result []string
	for _, part := range strings.Split(raw, ",") {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			result = append(result, trimmed)
		}
	}
	return result
}

func envOrDefault(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

// validateBindAuth requires a shared-secret Bearer token when binding beyond
// loopback interfaces.
func validateBindAuth(addr, authToken string) error {
	if authToken != "" {
		return nil
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		if isLoopbackHost(addr) {
			return nil
		}
		return fmt.Errorf("APNS_RELAY_AUTH_TOKEN is required when APNS_RELAY_ADDR (%q) is not a loopback address", addr)
	}
	if !isLoopbackHost(host) {
		return fmt.Errorf("APNS_RELAY_AUTH_TOKEN is required when APNS_RELAY_ADDR (%q) is not a loopback address", addr)
	}
	return nil
}

func isLoopbackHost(host string) bool {
	host = strings.Trim(strings.TrimSpace(host), "[]")
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func loadAPNSKeyBytes(cfg apnsEnvConfig) ([]byte, error) {
	if cfg.KeyPath != "" {
		data, err := os.ReadFile(cfg.KeyPath)
		if err != nil {
			return nil, fmt.Errorf("read APNS_KEY_PATH: %w", err)
		}
		return data, nil
	}
	if cfg.KeyPEM == "" {
		return nil, fmt.Errorf("APNs key is not configured")
	}
	pemData := cfg.KeyPEM
	if !strings.Contains(pemData, "\n") && strings.Contains(pemData, `\n`) {
		pemData = strings.ReplaceAll(pemData, `\n`, "\n")
	}
	return []byte(pemData), nil
}

func buildHandler(cfg appConfig) (http.Handler, error) {
	var (
		apnsClient   *apns.Client
		apnsUpstream *upstreamAPNSForwarder
	)
	upstreamURL := strings.TrimSpace(cfg.APNS.UpstreamURL)
	upstreamToken := strings.TrimSpace(cfg.APNS.UpstreamToken)
	directAPNSConfigured := strings.TrimSpace(cfg.APNS.KeyPath) != "" ||
		strings.TrimSpace(cfg.APNS.KeyPEM) != "" ||
		strings.TrimSpace(cfg.APNS.KeyID) != "" ||
		strings.TrimSpace(cfg.APNS.TeamID) != "" ||
		strings.TrimSpace(cfg.APNS.BundleID) != ""
	if upstreamToken != "" && upstreamURL == "" {
		return nil, fmt.Errorf("APNS_UPSTREAM_RELAY_TOKEN requires APNS_UPSTREAM_RELAY_URL")
	}
	if directAPNSConfigured && upstreamURL != "" {
		return nil, fmt.Errorf("cannot configure both direct APNs credentials and APNS_UPSTREAM_RELAY_URL")
	}
	if upstreamURL != "" {
		if hasControlChars(upstreamToken) {
			return nil, fmt.Errorf("APNS_UPSTREAM_RELAY_TOKEN contains invalid control characters")
		}
		normalizedUpstreamURL, err := validateAPNSUpstreamURL(upstreamURL, cfg.APNS.AllowInsecureHTTPForTesting)
		if err != nil {
			return nil, err
		}
		apnsUpstream = newUpstreamAPNSForwarder(normalizedUpstreamURL, upstreamToken, cfg.APNS.AllowInsecureHTTPForTesting, nil)
	} else if cfg.APNS.Enabled {
		keyBytes, err := loadAPNSKeyBytes(cfg.APNS)
		if err != nil {
			return nil, err
		}
		key, err := apns.ParsePrivateKeyPEM(keyBytes)
		if err != nil {
			return nil, fmt.Errorf("parse APNs key: %w", err)
		}
		signer, err := apns.NewSigner(key, cfg.APNS.KeyID, cfg.APNS.TeamID)
		if err != nil {
			return nil, err
		}
		apnsClient, err = apns.NewClient(apns.Config{
			Signer:             signer,
			BundleID:           cfg.APNS.BundleID,
			DefaultEnvironment: cfg.APNS.Environment,
			BaseURL:            cfg.APNS.BaseURL,
		})
		if err != nil {
			return nil, err
		}
	}

	var oidcVerifier *oidc.Verifier
	if cfg.OIDC.IssuerURL != "" {
		var err error
		oidcVerifier, err = oidc.NewVerifier(oidc.Config{
			IssuerURL:                   cfg.OIDC.IssuerURL,
			Audience:                    cfg.OIDC.Audience,
			GroupsClaim:                 cfg.OIDC.GroupsClaim,
			AllowInsecureHTTPForTesting: cfg.OIDC.AllowInsecureHTTPForTesting,
		})
		if err != nil {
			return nil, err
		}
	}

	var oidcExchanger *oidc.Exchanger
	if oidcVerifier != nil && strings.TrimSpace(cfg.OIDC.ClientID) != "" && strings.TrimSpace(cfg.OIDC.ClientSecret) != "" {
		exchangeVerifier := oidcVerifier
		if cfg.OIDC.Audience != cfg.OIDC.ClientID {
			var err error
			exchangeVerifier, err = oidc.NewVerifier(oidc.Config{
				IssuerURL:                   cfg.OIDC.IssuerURL,
				Audience:                    cfg.OIDC.ClientID,
				GroupsClaim:                 cfg.OIDC.GroupsClaim,
				AllowInsecureHTTPForTesting: cfg.OIDC.AllowInsecureHTTPForTesting,
			})
			if err != nil {
				return nil, err
			}
		}
		var err error
		oidcExchanger, err = oidc.NewExchanger(oidc.ExchangeConfig{
			ClientID:                    cfg.OIDC.ClientID,
			ClientSecret:                cfg.OIDC.ClientSecret,
			RedirectURIs:                cfg.OIDC.RedirectURIs,
			Verifier:                    exchangeVerifier,
			AllowInsecureHTTPForTesting: cfg.OIDC.AllowInsecureHTTPForTesting,
		})
		if err != nil {
			return nil, err
		}
	}

	return newHandler(serverConfig{
		APNS:         apnsClient,
		APNSUpstream: apnsUpstream,
		OIDC:         oidcVerifier,
		OIDCExchange: oidcExchanger,
		AuthToken:    cfg.AuthToken,
	}), nil
}

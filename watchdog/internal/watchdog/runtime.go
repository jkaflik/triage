package watchdog

import (
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/jkaflik/triage/watchdog/internal/apns"
)

const (
	DefaultAddr = ":8092"
)

// RuntimeConfig is the complete process configuration derived from
// environment variables.
type RuntimeConfig struct {
	Addr        string
	AuthToken   string
	StatusToken string
	Monitor     Config

	NotifyRetries      int
	NotifyRetryBackoff time.Duration

	APNSKeyPath     string
	APNSKeyPEM      string
	APNSKeyID       string
	APNSTeamID      string
	APNSBundleID    string
	APNSEnvironment string
	APNSBaseURL     string

	APNSRelayURL     string
	APNSDeviceTokens []string
	APNSRelayToken   string
	WebhookURL       string
	WebhookToken     string

	AllowInsecureHTTPForTesting bool
}

// LoadRuntimeConfig reads and validates WATCHDOG_* environment variables via
// getenv. A nil getenv uses os.Getenv.
func LoadRuntimeConfig(getenv func(string) string) (RuntimeConfig, error) {
	if getenv == nil {
		getenv = os.Getenv
	}
	env := func(key string) string {
		return strings.TrimSpace(getenv(key))
	}

	instanceID := env("WATCHDOG_INSTANCE_ID")
	cfg := RuntimeConfig{
		Addr:               defaultString(env("WATCHDOG_ADDR"), DefaultAddr),
		AuthToken:          getenv("WATCHDOG_AUTH_TOKEN"),
		StatusToken:        getenv("WATCHDOG_STATUS_TOKEN"),
		NotifyRetryBackoff: DefaultNotifyRetryBackoff,
		Monitor: Config{
			InstanceID:        defaultString(instanceID, DefaultInstanceID),
			EnforceInstanceID: instanceID != "",
			Timeout:           DefaultTimeout,
			CheckInterval:     DefaultCheckInterval,
			StartupGrace:      DefaultStartupGrace,
			RepeatInterval:    DefaultRepeatInterval,
			NotifyTimeout:     DefaultNotifyTimeout,
		},
		APNSKeyPath:     envWithFallback(env, "WATCHDOG_APNS_KEY_PATH", "APNS_KEY_PATH"),
		APNSKeyPEM:      envWithFallback(env, "WATCHDOG_APNS_KEY_PEM", "APNS_KEY_PEM"),
		APNSKeyID:       envWithFallback(env, "WATCHDOG_APNS_KEY_ID", "APNS_KEY_ID"),
		APNSTeamID:      envWithFallback(env, "WATCHDOG_APNS_TEAM_ID", "APNS_TEAM_ID"),
		APNSBundleID:    envWithFallback(env, "WATCHDOG_APNS_BUNDLE_ID", "APNS_BUNDLE_ID"),
		APNSEnvironment: strings.ToLower(defaultString(envWithFallback(env, "WATCHDOG_APNS_ENVIRONMENT", "APNS_ENVIRONMENT"), apns.EnvironmentProduction)),
		APNSBaseURL:     envWithFallback(env, "WATCHDOG_APNS_BASE_URL", "APNS_BASE_URL"),
		APNSRelayURL:    env("WATCHDOG_APNS_RELAY_URL"),
		APNSRelayToken:  getenv("WATCHDOG_APNS_RELAY_TOKEN"),
		WebhookURL:      env("WATCHDOG_WEBHOOK_URL"),
		WebhookToken:    getenv("WATCHDOG_WEBHOOK_TOKEN"),
	}

	allowInsecureRaw := env("WATCHDOG_ALLOW_INSECURE_HTTP_FOR_TESTING")
	if allowInsecureRaw != "" {
		allowInsecure, convErr := strconv.ParseBool(allowInsecureRaw)
		if convErr != nil {
			return RuntimeConfig{}, fmt.Errorf("WATCHDOG_ALLOW_INSECURE_HTTP_FOR_TESTING must be a boolean")
		}
		cfg.AllowInsecureHTTPForTesting = allowInsecure
	}

	if cfg.AuthToken != "" && cfg.StatusToken != "" && cfg.AuthToken == cfg.StatusToken {
		return RuntimeConfig{}, fmt.Errorf("WATCHDOG_STATUS_TOKEN must not equal WATCHDOG_AUTH_TOKEN")
	}

	if containsControlChars(getenv("WATCHDOG_APNS_BASE_URL")) {
		return RuntimeConfig{}, errors.New("WATCHDOG_APNS_BASE_URL must not contain control characters")
	}
	if containsControlChars(getenv("APNS_BASE_URL")) {
		return RuntimeConfig{}, errors.New("APNS_BASE_URL must not contain control characters")
	}
	if containsControlChars(getenv("WATCHDOG_APNS_RELAY_URL")) {
		return RuntimeConfig{}, errors.New("WATCHDOG_APNS_RELAY_URL must not contain control characters")
	}

	if err := validateAPNSConfig(cfg); err != nil {
		return RuntimeConfig{}, err
	}

	var err error
	if cfg.Monitor.Timeout, err = parsePositiveDuration("WATCHDOG_TIMEOUT", env("WATCHDOG_TIMEOUT"), DefaultTimeout); err != nil {
		return RuntimeConfig{}, err
	}
	if cfg.Monitor.CheckInterval, err = parsePositiveDuration("WATCHDOG_CHECK_INTERVAL", env("WATCHDOG_CHECK_INTERVAL"), DefaultCheckInterval); err != nil {
		return RuntimeConfig{}, err
	}
	if cfg.Monitor.StartupGrace, err = parsePositiveDuration("WATCHDOG_STARTUP_GRACE", env("WATCHDOG_STARTUP_GRACE"), DefaultStartupGrace); err != nil {
		return RuntimeConfig{}, err
	}
	if cfg.Monitor.RepeatInterval, err = parsePositiveDuration("WATCHDOG_REPEAT_INTERVAL", env("WATCHDOG_REPEAT_INTERVAL"), DefaultRepeatInterval); err != nil {
		return RuntimeConfig{}, err
	}
	if cfg.Monitor.NotifyTimeout, err = parsePositiveDuration("WATCHDOG_NOTIFY_TIMEOUT", env("WATCHDOG_NOTIFY_TIMEOUT"), DefaultNotifyTimeout); err != nil {
		return RuntimeConfig{}, err
	}

	retriesRaw := env("WATCHDOG_NOTIFY_RETRIES")
	if retriesRaw == "" {
		cfg.NotifyRetries = DefaultNotifyRetries
	} else {
		retries, convErr := strconv.Atoi(retriesRaw)
		if convErr != nil || retries < 0 {
			return RuntimeConfig{}, fmt.Errorf("WATCHDOG_NOTIFY_RETRIES must be a non-negative integer")
		}
		cfg.NotifyRetries = retries
	}

	backoffRaw := env("WATCHDOG_NOTIFY_RETRY_BACKOFF")
	if backoffRaw != "" {
		backoff, parseErr := time.ParseDuration(backoffRaw)
		if parseErr != nil || backoff < 0 {
			return RuntimeConfig{}, fmt.Errorf("WATCHDOG_NOTIFY_RETRY_BACKOFF must be a non-negative duration")
		}
		cfg.NotifyRetryBackoff = backoff
	}

	cfg.APNSDeviceTokens = ParseDeviceTokens(getenv("WATCHDOG_APNS_DEVICE_TOKENS"))
	return cfg, nil
}

func envWithFallback(env func(string) string, primary, fallback string) string {
	if value := env(primary); value != "" {
		return value
	}
	return env(fallback)
}

func hasDirectAPNSConfig(cfg RuntimeConfig) bool {
	return strings.TrimSpace(cfg.APNSKeyPath) != "" ||
		strings.TrimSpace(cfg.APNSKeyPEM) != "" ||
		strings.TrimSpace(cfg.APNSKeyID) != "" ||
		strings.TrimSpace(cfg.APNSTeamID) != "" ||
		strings.TrimSpace(cfg.APNSBundleID) != ""
}

func validateAPNSConfig(cfg RuntimeConfig) error {
	hasDirect := hasDirectAPNSConfig(cfg)
	hasRelay := strings.TrimSpace(cfg.APNSRelayURL) != ""
	if hasDirect && hasRelay {
		return errors.New("cannot configure both direct APNs credentials and WATCHDOG_APNS_RELAY_URL")
	}
	if containsControlChars(cfg.APNSRelayToken) {
		return errors.New("WATCHDOG_APNS_RELAY_TOKEN must not contain control characters")
	}
	if hasRelay {
		if _, err := relaySendEndpoint(cfg.APNSRelayURL, cfg.AllowInsecureHTTPForTesting); err != nil {
			return err
		}
	}
	if strings.TrimSpace(cfg.APNSBaseURL) != "" {
		if err := validateAPNSBaseURL(cfg.APNSBaseURL, cfg.AllowInsecureHTTPForTesting); err != nil {
			return err
		}
	}
	if hasDirect {
		if (strings.TrimSpace(cfg.APNSKeyPath) == "" && strings.TrimSpace(cfg.APNSKeyPEM) == "") ||
			strings.TrimSpace(cfg.APNSKeyID) == "" ||
			strings.TrimSpace(cfg.APNSTeamID) == "" ||
			strings.TrimSpace(cfg.APNSBundleID) == "" {
			return errors.New("incomplete direct APNs configuration: WATCHDOG_APNS_KEY_PATH or WATCHDOG_APNS_KEY_PEM, WATCHDOG_APNS_KEY_ID, WATCHDOG_APNS_TEAM_ID, and WATCHDOG_APNS_BUNDLE_ID are required")
		}
	}
	return nil
}

func validateAPNSBaseURL(rawURL string, allowInsecureHTTP bool) error {
	if containsControlChars(rawURL) {
		return errors.New("WATCHDOG_APNS_BASE_URL must not contain control characters")
	}
	trimmed := strings.TrimSpace(rawURL)
	parsed, err := url.Parse(trimmed)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" || parsed.Hostname() == "" {
		return errors.New("WATCHDOG_APNS_BASE_URL must be an absolute https URL")
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "https" && !(allowInsecureHTTP && scheme == "http") {
		return errors.New("WATCHDOG_APNS_BASE_URL must use https")
	}
	if parsed.User != nil {
		return errors.New("WATCHDOG_APNS_BASE_URL must not contain userinfo")
	}
	if parsed.RawQuery != "" || parsed.ForceQuery {
		return errors.New("WATCHDOG_APNS_BASE_URL must not contain a query string")
	}
	if parsed.Fragment != "" {
		return errors.New("WATCHDOG_APNS_BASE_URL must not contain a fragment")
	}
	return nil
}

func loadAPNSKeyBytes(cfg RuntimeConfig) ([]byte, error) {
	if keyPath := strings.TrimSpace(cfg.APNSKeyPath); keyPath != "" {
		data, err := os.ReadFile(keyPath)
		if err != nil {
			return nil, fmt.Errorf("read APNs key path: %w", err)
		}
		return data, nil
	}
	keyPEM := strings.TrimSpace(cfg.APNSKeyPEM)
	if keyPEM == "" {
		return nil, errors.New("APNs key is not configured")
	}
	if !strings.Contains(keyPEM, "\n") && strings.Contains(keyPEM, `\n`) {
		keyPEM = strings.ReplaceAll(keyPEM, `\n`, "\n")
	}
	return []byte(keyPEM), nil
}

func buildDirectAPNSClient(cfg RuntimeConfig, timeout time.Duration) (*apns.Client, error) {
	keyBytes, err := loadAPNSKeyBytes(cfg)
	if err != nil {
		return nil, err
	}
	key, err := apns.ParsePrivateKeyPEM(keyBytes)
	if err != nil {
		return nil, fmt.Errorf("parse APNs key: %w", err)
	}
	signer, err := apns.NewSigner(key, cfg.APNSKeyID, cfg.APNSTeamID)
	if err != nil {
		return nil, err
	}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.ForceAttemptHTTP2 = true
	transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
	httpClient := &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	environment := strings.TrimSpace(cfg.APNSEnvironment)
	if environment == "" {
		environment = apns.EnvironmentProduction
	}
	return apns.NewClient(apns.Config{
		Signer:                      signer,
		BundleID:                    cfg.APNSBundleID,
		DefaultEnvironment:          environment,
		BaseURL:                     cfg.APNSBaseURL,
		AllowInsecureHTTPForTesting: cfg.AllowInsecureHTTPForTesting,
		HTTPClient:                  httpClient,
	})
}

func defaultString(value, fallback string) string {
	if value == "" {
		return fallback
	}
	return value
}

func parsePositiveDuration(name, raw string, fallback time.Duration) (time.Duration, error) {
	if raw == "" {
		return fallback, nil
	}
	d, err := time.ParseDuration(raw)
	if err != nil {
		return 0, fmt.Errorf("%s must be a valid duration: %w", name, err)
	}
	if d <= 0 {
		return 0, fmt.Errorf("%s must be greater than zero", name)
	}
	return d, nil
}

// BuildNotifiers constructs the configured outbound notifiers. Partial or
// unconfigured channels are skipped with a warning; invalid or conflicting
// configurations return an error.
func BuildNotifiers(cfg RuntimeConfig, logger *slog.Logger) ([]Notifier, error) {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	if err := validateAPNSConfig(cfg); err != nil {
		return nil, fmt.Errorf("configure APNs notifier: %w", err)
	}
	notifyTimeout := cfg.Monitor.NotifyTimeout
	if notifyTimeout <= 0 {
		notifyTimeout = DefaultNotifyTimeout
	}

	var notifiers []Notifier
	hasDirectAPNS := hasDirectAPNSConfig(cfg)
	hasAPNSURL := strings.TrimSpace(cfg.APNSRelayURL) != ""
	hasAPNSTokens := len(cfg.APNSDeviceTokens) > 0
	if hasDirectAPNS || hasAPNSURL || hasAPNSTokens {
		switch {
		case hasDirectAPNS && !hasAPNSTokens:
			logger.Warn("direct APNs credentials configured without WATCHDOG_APNS_DEVICE_TOKENS; APNs notifier disabled")
		case hasDirectAPNS:
			client, err := buildDirectAPNSClient(cfg, notifyTimeout)
			if err != nil {
				return nil, fmt.Errorf("configure APNs notifier: %w", err)
			}
			notifier, err := NewDirectAPNsNotifier(client, cfg.APNSDeviceTokens)
			if err != nil {
				return nil, fmt.Errorf("configure APNs notifier: %w", err)
			}
			notifiers = append(notifiers, notifier)
		case !hasAPNSURL:
			logger.Warn("APNs device tokens configured without direct APNs credentials or WATCHDOG_APNS_RELAY_URL; APNs notifier disabled")
		case !hasAPNSTokens:
			logger.Warn("WATCHDOG_APNS_RELAY_URL configured without WATCHDOG_APNS_DEVICE_TOKENS; APNs notifier disabled")
		default:
			notifier, err := NewAPNsNotifier(APNsConfig{
				RelayURL:                    cfg.APNSRelayURL,
				DeviceTokens:                cfg.APNSDeviceTokens,
				RelayToken:                  cfg.APNSRelayToken,
				Timeout:                     notifyTimeout,
				AllowInsecureHTTPForTesting: cfg.AllowInsecureHTTPForTesting,
			})
			if err != nil {
				return nil, fmt.Errorf("configure APNs notifier: %w", err)
			}
			notifiers = append(notifiers, notifier)
		}
	}

	if cfg.WebhookURL != "" {
		notifier, err := NewWebhookNotifier(WebhookConfig{
			URL:     cfg.WebhookURL,
			Token:   cfg.WebhookToken,
			Timeout: notifyTimeout,
		})
		if err != nil {
			return nil, fmt.Errorf("configure webhook notifier: %w", err)
		}
		notifiers = append(notifiers, notifier)
	} else if cfg.WebhookToken != "" {
		logger.Warn("WATCHDOG_WEBHOOK_TOKEN configured without WATCHDOG_WEBHOOK_URL; webhook notifier disabled")
	}

	return notifiers, nil
}

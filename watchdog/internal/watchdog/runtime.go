package watchdog

import (
	"fmt"
	"io"
	"log/slog"
	"os"
	"strconv"
	"strings"
	"time"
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

	APNSRelayURL     string
	APNSDeviceTokens []string
	APNSRelayToken   string
	WebhookURL       string
	WebhookToken     string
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
		APNSRelayURL:   env("WATCHDOG_APNS_RELAY_URL"),
		APNSRelayToken: getenv("WATCHDOG_APNS_RELAY_TOKEN"),
		WebhookURL:     env("WATCHDOG_WEBHOOK_URL"),
		WebhookToken:   getenv("WATCHDOG_WEBHOOK_TOKEN"),
	}

	if cfg.AuthToken != "" && cfg.StatusToken != "" && cfg.AuthToken == cfg.StatusToken {
		return RuntimeConfig{}, fmt.Errorf("WATCHDOG_STATUS_TOKEN must not equal WATCHDOG_AUTH_TOKEN")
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
// unconfigured channels are skipped with a warning; invalid configured URLs
// return an error.
func BuildNotifiers(cfg RuntimeConfig, logger *slog.Logger) ([]Notifier, error) {
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	notifyTimeout := cfg.Monitor.NotifyTimeout
	if notifyTimeout <= 0 {
		notifyTimeout = DefaultNotifyTimeout
	}

	var notifiers []Notifier
	hasAPNSURL := cfg.APNSRelayURL != ""
	hasAPNSTokens := len(cfg.APNSDeviceTokens) > 0
	if hasAPNSURL || hasAPNSTokens {
		switch {
		case !hasAPNSURL:
			logger.Warn("APNs device tokens configured without WATCHDOG_APNS_RELAY_URL; APNs notifier disabled")
		case !hasAPNSTokens:
			logger.Warn("WATCHDOG_APNS_RELAY_URL configured without WATCHDOG_APNS_DEVICE_TOKENS; APNs notifier disabled")
		default:
			notifier, err := NewAPNsNotifier(APNsConfig{
				RelayURL:     cfg.APNSRelayURL,
				DeviceTokens: cfg.APNSDeviceTokens,
				RelayToken:   cfg.APNSRelayToken,
				Timeout:      notifyTimeout,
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

package apns

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	defaultHTTPTimeout  = 15 * time.Second
	maxAPNSResponseBody = 64 << 10
)

// Config configures the APNs client.
type Config struct {
	Signer             *Signer
	BundleID           string
	DefaultEnvironment string
	// BaseURL overrides the production/sandbox APNs endpoint (useful for tests).
	BaseURL    string
	HTTPClient *http.Client
	Now        func() time.Time
}

// Client sends HTTP/2 requests to Apple APNs using an ES256 provider token.
type Client struct {
	signer     *Signer
	bundleID   string
	defaultEnv string
	baseURL    string
	httpClient *http.Client
	now        func() time.Time
}

// NewClient validates the configuration and constructs an APNs client.
func NewClient(cfg Config) (*Client, error) {
	if cfg.Signer == nil {
		return nil, errors.New("APNs signer is required")
	}
	bundleID := strings.TrimSpace(cfg.BundleID)
	if bundleID == "" {
		return nil, errors.New("APNs bundle ID is required")
	}
	defaultEnv, err := normalizeEnvironment(cfg.DefaultEnvironment, EnvironmentProduction)
	if err != nil {
		return nil, fmt.Errorf("invalid default APNs environment: %w", err)
	}

	baseURL := strings.TrimSpace(cfg.BaseURL)
	if baseURL != "" {
		parsed, err := url.Parse(baseURL)
		if err != nil || parsed.Scheme == "" || parsed.Host == "" {
			return nil, errors.New("APNS_BASE_URL must be an absolute http(s) URL")
		}
		if parsed.Scheme != "http" && parsed.Scheme != "https" {
			return nil, errors.New("APNS_BASE_URL must use http or https")
		}
		baseURL = strings.TrimRight(baseURL, "/")
	}

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.ForceAttemptHTTP2 = true
		transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
		httpClient = &http.Client{
			Timeout:   defaultHTTPTimeout,
			Transport: transport,
		}
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}

	return &Client{
		signer:     cfg.Signer,
		bundleID:   bundleID,
		defaultEnv: defaultEnv,
		baseURL:    baseURL,
		httpClient: httpClient,
		now:        now,
	}, nil
}

// Prepare validates a send request and builds the APNs payload and headers.
func (c *Client) Prepare(req SendRequest) (*PreparedRequest, error) {
	return buildPreparedRequest(req, c.bundleID, c.defaultEnv, c.baseURL, c.now())
}

// Send prepares and dispatches a request, returning a structured result even
// for validation or transport errors.
func (c *Client) Send(ctx context.Context, req SendRequest) SendResult {
	prepared, err := c.Prepare(req)
	if err != nil {
		return BadRequestResult(err.Error())
	}
	return c.SendPrepared(ctx, prepared)
}

// SendPrepared signs and sends an already prepared APNs request.
func (c *Client) SendPrepared(ctx context.Context, prepared *PreparedRequest) SendResult {
	if prepared == nil {
		return BadRequestResult("prepared request is nil")
	}
	token, err := c.signer.Token()
	if err != nil {
		return SendResult{
			OK:           false,
			StatusCode:   0,
			Reason:       "SigningError",
			Retryable:    true,
			InvalidToken: false,
		}
	}

	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, prepared.URL, bytes.NewReader(prepared.Body))
	if err != nil {
		return SendResult{
			OK:           false,
			StatusCode:   0,
			Reason:       "RequestBuildError",
			Retryable:    false,
			InvalidToken: false,
		}
	}
	httpReq.Header.Set("Authorization", "bearer "+token)
	httpReq.Header.Set("apns-topic", prepared.Topic)
	httpReq.Header.Set("apns-push-type", prepared.PushType)
	httpReq.Header.Set("apns-priority", prepared.Priority)
	httpReq.Header.Set("Content-Type", "application/json")

	resp, err := c.httpClient.Do(httpReq)
	if err != nil {
		return SendResult{
			OK:           false,
			StatusCode:   0,
			Reason:       "NetworkError",
			Retryable:    true,
			InvalidToken: false,
		}
	}
	defer resp.Body.Close()

	body, _ := io.ReadAll(io.LimitReader(resp.Body, maxAPNSResponseBody))
	apnsID := resp.Header.Get("apns-id")

	if resp.StatusCode == http.StatusOK {
		return SendResult{
			OK:           true,
			StatusCode:   resp.StatusCode,
			ApnsID:       apnsID,
			Reason:       "",
			Retryable:    false,
			InvalidToken: false,
		}
	}

	reason := "Unknown"
	if len(body) > 0 {
		var errResp struct {
			Reason string `json:"reason"`
		}
		if err := json.Unmarshal(body, &errResp); err == nil && errResp.Reason != "" {
			reason = errResp.Reason
		}
	}

	return SendResult{
		OK:           false,
		StatusCode:   resp.StatusCode,
		ApnsID:       apnsID,
		Reason:       reason,
		Retryable:    isRetryableResponse(resp.StatusCode, reason),
		InvalidToken: isInvalidTokenReason(reason),
	}
}

// IsInvalidTokenReason reports whether an Apple APNs error reason guarantees
// that the registered device token is permanently invalid and safe to prune.
func IsInvalidTokenReason(reason string) bool {
	return isInvalidTokenReason(reason)
}

func isInvalidTokenReason(reason string) bool {
	switch reason {
	case "BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic":
		return true
	default:
		return false
	}
}

func isRetryableResponse(statusCode int, reason string) bool {
	switch reason {
	case "ExpiredProviderToken", "TooManyProviderTokenUpdates", "TooManyRequests",
		"InternalServerError", "ServiceUnavailable", "Shutdown":
		return true
	}
	if statusCode == http.StatusTooManyRequests || statusCode >= 500 {
		return true
	}
	return false
}

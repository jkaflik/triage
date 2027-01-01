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
	BaseURL string
	// AllowInsecureHTTPForTesting permits http:// BaseURL overrides in tests only.
	AllowInsecureHTTPForTesting bool
	HTTPClient                  *http.Client
	Now                         func() time.Time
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

	if containsControlChars(cfg.BaseURL) {
		return nil, errors.New("APNS_BASE_URL must not contain control characters")
	}
	baseURL := strings.TrimSpace(cfg.BaseURL)
	if baseURL != "" {
		parsed, err := url.Parse(baseURL)
		if err != nil || parsed.Scheme == "" || parsed.Host == "" || parsed.Hostname() == "" {
			return nil, errors.New("APNS_BASE_URL must be an absolute https URL")
		}
		scheme := strings.ToLower(parsed.Scheme)
		if scheme != "https" && !(cfg.AllowInsecureHTTPForTesting && scheme == "http") {
			return nil, errors.New("APNS_BASE_URL must use https")
		}
		if parsed.User != nil {
			return nil, errors.New("APNS_BASE_URL must not contain userinfo")
		}
		if parsed.RawQuery != "" || parsed.ForceQuery {
			return nil, errors.New("APNS_BASE_URL must not contain a query string")
		}
		if parsed.Fragment != "" {
			return nil, errors.New("APNS_BASE_URL must not contain a fragment")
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
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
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

// SendPrepared signs and sends an already prepared APNs request. If Apple
// rejects the request with ExpiredProviderToken, the cached token is
// conditionally invalidated and the request is retried once with a fresh token.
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

	res := c.sendPreparedOnce(ctx, prepared, token)
	if !res.OK && res.Reason == "ExpiredProviderToken" {
		c.signer.InvalidateToken(token)
		retryToken, err := c.signer.Token()
		if err != nil {
			return res
		}
		return c.sendPreparedOnce(ctx, prepared, retryToken)
	}
	return res
}

func (c *Client) sendPreparedOnce(ctx context.Context, prepared *PreparedRequest, token string) SendResult {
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

func containsControlChars(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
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

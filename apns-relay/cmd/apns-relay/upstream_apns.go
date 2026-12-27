package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"

	"github.com/jkaflik/triage/apns-relay/internal/apns"
)

const (
	upstreamAPNSTimeout            = 10 * time.Second
	upstreamAPNSResponseBodyLimit  = 16 << 10
	apnsUpstreamSendEndpointSuffix = "/v1/apns/send"
	upstreamRelayErrorReason       = "UpstreamRelayError"
	upstreamRelayErrorStatusCode   = http.StatusBadGateway
)

// upstreamAPNSForwarder relays validated SendRequest JSON to an external
// HTTPS APNs relay (for example a Cloudflare Worker) using a dedicated,
// SSRF-hardened HTTP client.
type upstreamAPNSForwarder struct {
	endpoint   string
	token      string
	httpClient *http.Client
}

func newUpstreamAPNSForwarder(normalizedBaseURL, token string, allowInsecureHTTPForTesting bool, transport http.RoundTripper) *upstreamAPNSForwarder {
	return &upstreamAPNSForwarder{
		endpoint:   apnsUpstreamSendEndpoint(normalizedBaseURL),
		token:      strings.TrimSpace(token),
		httpClient: newUpstreamAPNSHTTPClient(transport, allowInsecureHTTPForTesting),
	}
}

func apnsUpstreamSendEndpoint(baseURL string) string {
	trimmed := strings.TrimRight(baseURL, "/")
	if strings.HasSuffix(trimmed, apnsUpstreamSendEndpointSuffix) {
		return trimmed
	}
	return trimmed + apnsUpstreamSendEndpointSuffix
}

func newUpstreamAPNSHTTPClient(transport http.RoundTripper, allowLoopbackForTesting bool) *http.Client {
	if transport == nil {
		baseTransport, ok := http.DefaultTransport.(*http.Transport)
		var upstreamTransport *http.Transport
		if ok {
			upstreamTransport = baseTransport.Clone()
		} else {
			upstreamTransport = &http.Transport{}
		}
		// Never inherit HTTP_PROXY/HTTPS_PROXY: a proxy would resolve the
		// target itself and bypass the DialContext IP checks below.
		upstreamTransport.Proxy = nil
		upstreamTransport.DialContext = newSMSDialContext(allowLoopbackForTesting)
		upstreamTransport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
		transport = upstreamTransport
	}
	return &http.Client{
		Timeout:   upstreamAPNSTimeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			// Never follow redirects: doing so could leak the upstream Bearer
			// token or validated payload to another host.
			return http.ErrUseLastResponse
		},
	}
}

func (u *upstreamAPNSForwarder) Send(ctx context.Context, body []byte) (apns.SendResult, int) {
	if u == nil || u.endpoint == "" || u.httpClient == nil {
		return upstreamRelayErrorResult(), upstreamRelayErrorStatusCode
	}
	upstreamReq, err := http.NewRequestWithContext(ctx, http.MethodPost, u.endpoint, bytes.NewReader(body))
	if err != nil {
		return upstreamRelayErrorResult(), upstreamRelayErrorStatusCode
	}
	upstreamReq.Header.Set("Content-Type", "application/json")
	upstreamReq.Header.Set("Accept", "application/json")
	if u.token != "" {
		upstreamReq.Header.Set("Authorization", "Bearer "+u.token)
	}

	resp, err := u.httpClient.Do(upstreamReq)
	if err != nil {
		return upstreamRelayErrorResult(), upstreamRelayErrorStatusCode
	}
	defer resp.Body.Close()

	respBody, readErr := io.ReadAll(io.LimitReader(resp.Body, upstreamAPNSResponseBodyLimit+1))
	// Drain a bounded remainder so the connection can be reused. The raw
	// upstream response body is never logged or echoed on decode failures.
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if readErr != nil || len(respBody) > upstreamAPNSResponseBodyLimit {
		return upstreamRelayErrorResult(), upstreamRelayErrorStatusCode
	}

	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return upstreamRelayErrorResult(), upstreamRelayErrorStatusCode
	}
	result, ok := decodeUpstreamSendResult(respBody, resp.StatusCode)
	if !ok {
		return upstreamRelayErrorResult(), upstreamRelayErrorStatusCode
	}
	return result, resp.StatusCode
}

func decodeUpstreamSendResult(data []byte, httpStatus int) (apns.SendResult, bool) {
	if httpStatus < 100 || httpStatus > 599 {
		return apns.SendResult{}, false
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil || fields == nil {
		return apns.SendResult{}, false
	}
	rawOK, hasOK := fields["ok"]
	rawStatusCode, hasStatusCode := fields["status_code"]
	rawApnsID, hasApnsID := fields["apns_id"]
	rawReason, hasReason := fields["reason"]
	rawRetryable, hasRetryable := fields["retryable"]
	rawInvalidToken, hasInvalidToken := fields["invalid_token"]
	if !hasOK || !hasStatusCode || !hasApnsID || !hasReason || !hasRetryable || !hasInvalidToken {
		return apns.SendResult{}, false
	}

	var (
		okVal        bool
		statusCode   int
		apnsID       string
		reason       string
		retryable    bool
		invalidToken bool
	)
	if err := json.Unmarshal(rawOK, &okVal); err != nil {
		return apns.SendResult{}, false
	}
	if err := json.Unmarshal(rawStatusCode, &statusCode); err != nil {
		return apns.SendResult{}, false
	}
	if err := json.Unmarshal(rawApnsID, &apnsID); err != nil {
		return apns.SendResult{}, false
	}
	if err := json.Unmarshal(rawReason, &reason); err != nil {
		return apns.SendResult{}, false
	}
	if err := json.Unmarshal(rawRetryable, &retryable); err != nil {
		return apns.SendResult{}, false
	}
	if err := json.Unmarshal(rawInvalidToken, &invalidToken); err != nil {
		return apns.SendResult{}, false
	}

	if okVal {
		if httpStatus < 200 || httpStatus >= 300 || statusCode < 200 || statusCode >= 300 || invalidToken || retryable {
			return apns.SendResult{}, false
		}
	} else {
		// Allow status_code == 0 for upstream transport/signing errors; reject
		// other non-HTTP status codes or contradictory 2xx success statuses.
		if statusCode < 0 || (statusCode > 0 && statusCode < 100) || statusCode > 599 {
			return apns.SendResult{}, false
		}
		if httpStatus >= 200 && httpStatus < 300 && statusCode >= 200 && statusCode < 300 {
			return apns.SendResult{}, false
		}
		if invalidToken && retryable {
			return apns.SendResult{}, false
		}
		// Never propagate destructive invalid_token deletion unless the
		// upstream reason matches an official permanent Apple token error.
		if invalidToken && !apns.IsInvalidTokenReason(reason) {
			return apns.SendResult{}, false
		}
	}

	return apns.SendResult{
		OK:           okVal,
		StatusCode:   statusCode,
		ApnsID:       apnsID,
		Reason:       reason,
		Retryable:    retryable,
		InvalidToken: invalidToken,
	}, true
}

func upstreamRelayErrorResult() apns.SendResult {
	return apns.SendResult{
		OK:           false,
		StatusCode:   upstreamRelayErrorStatusCode,
		Reason:       upstreamRelayErrorReason,
		Retryable:    true,
		InvalidToken: false,
	}
}

// validateAPNSUpstreamURL enforces the same hardened URL/IP rules as the SMS
// relay proxy and normalizes the configured upstream base URL so the send
// endpoint can be appended without doubling "/v1/apns/send".
func validateAPNSUpstreamURL(raw string, allowInsecureHTTP bool) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", fmt.Errorf("APNS_UPSTREAM_RELAY_URL is required")
	}
	if hasWhitespaceOrControl(raw) {
		return "", fmt.Errorf("APNS_UPSTREAM_RELAY_URL contains invalid characters")
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Opaque != "" || parsed.Host == "" || parsed.Hostname() == "" ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.ForceQuery || parsed.Fragment != "" ||
		strings.Contains(raw, "#") || strings.Contains(raw, "?") {
		return "", fmt.Errorf("APNS_UPSTREAM_RELAY_URL must be an absolute URL without userinfo, query, or fragment")
	}
	scheme := strings.ToLower(parsed.Scheme)
	host := parsed.Hostname()
	explicitLoopback := isExplicitLoopbackSMSHost(host)
	switch scheme {
	case "https":
	case "http":
		if !allowInsecureHTTP || !explicitLoopback {
			return "", fmt.Errorf("APNS_UPSTREAM_RELAY_URL must use https://")
		}
	default:
		return "", fmt.Errorf("APNS_UPSTREAM_RELAY_URL must use https://")
	}
	parsed.Scheme = scheme
	loopbackAllowed := allowInsecureHTTP && explicitLoopback
	if addr, err := netip.ParseAddr(host); err == nil {
		if isBlockedSMSIPAddr(addr, loopbackAllowed) {
			return "", fmt.Errorf("APNS_UPSTREAM_RELAY_URL host is not allowed")
		}
	} else if explicitLoopback && !loopbackAllowed {
		return "", fmt.Errorf("APNS_UPSTREAM_RELAY_URL host is not allowed")
	}

	escapedPath := parsed.EscapedPath()
	lowerEscaped := strings.ToLower(escapedPath)
	if strings.Contains(lowerEscaped, "%2f") || strings.Contains(lowerEscaped, "%5c") || strings.Contains(raw, "\\") {
		return "", fmt.Errorf("APNS_UPSTREAM_RELAY_URL contains an invalid path")
	}
	path := strings.TrimRight(parsed.Path, "/")
	if path == "/" {
		path = ""
	}
	parsed.Path = path
	parsed.RawPath = ""
	return parsed.String(), nil
}

package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// watchdogHeartbeatTimeout bounds one outbound watchdog heartbeat request.
const watchdogHeartbeatTimeout = 8 * time.Second

// watchdogHeartbeatRequest is the JSON contract for
// POST /v1/watchdog/heartbeat. The relay forwards payload verbatim to the
// configured HTTPS watchdog heartbeat endpoint.
type watchdogHeartbeatRequest struct {
	URL       string          `json:"url"`
	AuthToken string          `json:"auth_token,omitempty"`
	Payload   json.RawMessage `json:"payload"`
}

// watchdogHeartbeatResponse is returned by POST /v1/watchdog/heartbeat.
// Reasons are static identifiers and never contain credentials or upstream
// response bodies.
type watchdogHeartbeatResponse struct {
	OK         bool   `json:"ok"`
	StatusCode int    `json:"status_code"`
	Reason     string `json:"reason"`
}

func newWatchdogHTTPClient(transport http.RoundTripper) *http.Client {
	return &http.Client{
		Timeout:   watchdogHeartbeatTimeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			// Never follow redirects: doing so could leak the Bearer token to
			// another host or endpoint.
			return http.ErrUseLastResponse
		},
	}
}

func (s *apiServer) handleWatchdogHeartbeat(w http.ResponseWriter, r *http.Request) {
	body, err := readRequestBody(w, r)
	if err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeNoStoreJSON(w, http.StatusRequestEntityTooLarge, watchdogHeartbeatResponse{
				OK:         false,
				StatusCode: http.StatusRequestEntityTooLarge,
				Reason:     "request_too_large",
			})
			return
		}
		writeNoStoreJSON(w, http.StatusBadRequest, watchdogHeartbeatResponse{
			OK:         false,
			StatusCode: http.StatusBadRequest,
			Reason:     "invalid_request",
		})
		return
	}

	var req watchdogHeartbeatRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeNoStoreJSON(w, http.StatusBadRequest, watchdogHeartbeatResponse{
			OK:         false,
			StatusCode: http.StatusBadRequest,
			Reason:     "invalid_request",
		})
		return
	}

	targetURL, reason := validateWatchdogHeartbeatURL(req.URL, s.cfg.AllowInsecureHTTPForTesting)
	if reason != "" {
		writeNoStoreJSON(w, http.StatusBadRequest, watchdogHeartbeatResponse{
			OK:         false,
			StatusCode: http.StatusBadRequest,
			Reason:     reason,
		})
		return
	}

	payload, ok := normalizeWatchdogPayload(req.Payload)
	if !ok {
		writeNoStoreJSON(w, http.StatusBadRequest, watchdogHeartbeatResponse{
			OK:         false,
			StatusCode: http.StatusBadRequest,
			Reason:     "invalid_payload",
		})
		return
	}

	authToken := strings.TrimSpace(req.AuthToken)
	if hasControlChars(authToken) {
		writeNoStoreJSON(w, http.StatusBadRequest, watchdogHeartbeatResponse{
			OK:         false,
			StatusCode: http.StatusBadRequest,
			Reason:     "invalid_auth_token",
		})
		return
	}

	upstreamReq, err := http.NewRequestWithContext(r.Context(), http.MethodPost, targetURL.String(), bytes.NewReader(payload))
	if err != nil {
		writeNoStoreJSON(w, http.StatusBadRequest, watchdogHeartbeatResponse{
			OK:         false,
			StatusCode: http.StatusBadRequest,
			Reason:     "invalid_url",
		})
		return
	}
	upstreamReq.Header.Set("Content-Type", "application/json")
	upstreamReq.Header.Set("Accept", "application/json")
	if authToken != "" {
		upstreamReq.Header.Set("Authorization", "Bearer "+authToken)
	}

	resp, err := s.watchdogClient.Do(upstreamReq)
	if err != nil {
		writeNoStoreJSON(w, http.StatusBadGateway, watchdogHeartbeatResponse{
			OK:         false,
			StatusCode: http.StatusBadGateway,
			Reason:     "upstream_unreachable",
		})
		return
	}
	defer resp.Body.Close()
	// Drain a bounded amount so the connection can be reused. The upstream body
	// is never echoed back to the caller.
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		writeNoStoreJSON(w, http.StatusBadGateway, watchdogHeartbeatResponse{
			OK:         false,
			StatusCode: http.StatusBadGateway,
			Reason:     "upstream_error",
		})
		return
	}

	writeNoStoreJSON(w, http.StatusOK, watchdogHeartbeatResponse{
		OK:         true,
		StatusCode: http.StatusOK,
		Reason:     "",
	})
}

// validateWatchdogHeartbeatURL restricts the proxy target to an HTTPS
// watchdog heartbeat endpoint. Plain HTTP is only accepted when the caller
// explicitly enables the test-only switch.
func validateWatchdogHeartbeatURL(raw string, allowInsecureHTTP bool) (*url.URL, string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, "invalid_url"
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Opaque != "" || parsed.Host == "" || parsed.Hostname() == "" || parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return nil, "invalid_url"
	}
	scheme := strings.ToLower(parsed.Scheme)
	switch scheme {
	case "https":
	case "http":
		if !allowInsecureHTTP {
			return nil, "https_required"
		}
	default:
		return nil, "https_required"
	}
	parsed.Scheme = scheme
	escapedPath := parsed.EscapedPath()
	lowerEscaped := strings.ToLower(escapedPath)
	if strings.Contains(lowerEscaped, "%2f") || strings.Contains(lowerEscaped, "%5c") {
		return nil, "invalid_path"
	}
	if !strings.HasSuffix(escapedPath, "/v1/heartbeat") {
		return nil, "invalid_path"
	}
	return parsed, ""
}

func normalizeWatchdogPayload(raw json.RawMessage) ([]byte, bool) {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return nil, false
	}
	var object map[string]json.RawMessage
	if err := json.Unmarshal(trimmed, &object); err != nil || object == nil {
		return nil, false
	}
	return trimmed, true
}

func hasControlChars(value string) bool {
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

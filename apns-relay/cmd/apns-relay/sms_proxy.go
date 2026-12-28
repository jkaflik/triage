package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"time"
	"unicode"
)

// smsRelayTimeout bounds one outbound SMS gateway request. RouterOS
// /rest/tool/sms/send blocks until the LTE/GSM modem completes SMSC
// submission, which can exceed 10s on weak signal or during cell handover;
// 30s avoids false timeout failures while still bounding slow calls.
const smsRelayTimeout = 30 * time.Second

// maxSMSRelayResponseBodyBytes caps the upstream response body returned for an
// opted-in GET request. Larger bodies fail closed instead of returning
// truncated JSON.
const maxSMSRelayResponseBodyBytes = 256 << 10

// smsRelayRequest is the JSON contract for POST /v1/sms/relay. The relay
// forwards Body verbatim to the configured HTTPS SMS gateway or webhook, and
// supports GET/DELETE for gateway REST APIs such as SMS inbox polling.
type smsRelayRequest struct {
	Method         string `json:"method,omitempty"`
	URL            string `json:"url"`
	ContentType    string `json:"content_type,omitempty"`
	AuthHeader     string `json:"auth_header,omitempty"`
	AuthValue      string `json:"auth_value,omitempty"`
	Body           string `json:"body,omitempty"`
	RejectXMLError bool   `json:"reject_xml_error,omitempty"`
	ReturnBody     bool   `json:"return_body,omitempty"`
}

// smsRelayResponse is returned by POST /v1/sms/relay after dispatch. Reasons
// are static identifiers and never contain credentials or upstream response
// bodies. Body is only populated for opted-in successful GET requests.
type smsRelayResponse struct {
	OK         bool   `json:"ok"`
	StatusCode int    `json:"status_code"`
	Reason     string `json:"reason"`
	Body       string `json:"body,omitempty"`
}

// smsRelayErrorResponse is returned for request validation failures.
type smsRelayErrorResponse struct {
	Error   string `json:"error"`
	Message string `json:"message"`
}

var errBlockedSMSHost = errors.New("SMS relay target host is not allowed")

var allowedSMSContentTypes = map[string]struct{}{
	"application/json":                  {},
	"application/xml":                   {},
	"text/xml":                          {},
	"application/x-www-form-urlencoded": {},
}

var forbiddenSMSAuthHeaders = map[string]struct{}{
	"host":              {},
	"content-length":    {},
	"transfer-encoding": {},
	"connection":        {},
	"content-type":      {},
}

func newSMSHTTPClient(transport http.RoundTripper, allowLoopbackForTesting bool) *http.Client {
	if transport == nil {
		baseTransport, ok := http.DefaultTransport.(*http.Transport)
		var smsTransport *http.Transport
		if ok {
			smsTransport = baseTransport.Clone()
		} else {
			smsTransport = &http.Transport{}
		}
		// Never inherit HTTP_PROXY/HTTPS_PROXY: a proxy would resolve the
		// target itself and bypass the DialContext IP checks below.
		smsTransport.Proxy = nil
		smsTransport.DialContext = newSMSDialContext(allowLoopbackForTesting)
		smsTransport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12}
		transport = smsTransport
	}
	return &http.Client{
		Timeout:   smsRelayTimeout,
		Transport: transport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			// Never follow redirects: doing so could leak credentials to
			// another host or endpoint.
			return http.ErrUseLastResponse
		},
	}
}

func newSMSDialContext(allowLoopbackForTesting bool) func(ctx context.Context, network, addr string) (net.Conn, error) {
	dialer := &net.Dialer{Timeout: 5 * time.Second, KeepAlive: 30 * time.Second}
	return func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		if addrIP, err := netip.ParseAddr(host); err == nil {
			if isBlockedSMSIPAddr(addrIP, allowLoopbackForTesting) {
				return nil, errBlockedSMSHost
			}
			return dialer.DialContext(ctx, network, addr)
		}
		ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
		if err != nil {
			return nil, err
		}
		if len(ips) == 0 {
			return nil, &net.AddrError{Err: "no such host", Addr: host}
		}
		for _, ipAddr := range ips {
			addrIP, ok := netip.AddrFromSlice(ipAddr.IP)
			if !ok || isBlockedSMSIPAddr(addrIP, allowLoopbackForTesting) {
				return nil, errBlockedSMSHost
			}
		}
		var lastErr error
		for _, ipAddr := range ips {
			conn, dialErr := dialer.DialContext(ctx, network, net.JoinHostPort(ipAddr.IP.String(), port))
			if dialErr == nil {
				return conn, nil
			}
			lastErr = dialErr
		}
		return nil, lastErr
	}
}

func isBlockedSMSIPAddr(addr netip.Addr, allowLoopbackForTesting bool) bool {
	addr = addr.Unmap()
	if addr.IsLinkLocalUnicast() ||
		addr.IsLinkLocalMulticast() ||
		addr.IsUnspecified() ||
		addr.IsMulticast() {
		return true
	}
	return addr.IsLoopback() && !allowLoopbackForTesting
}

func (s *apiServer) handleSMSRelay(w http.ResponseWriter, r *http.Request) {
	body, err := readRequestBody(w, r)
	if err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeNoStoreJSON(w, http.StatusRequestEntityTooLarge, smsRelayErrorResponse{
				Error:   "invalid_request",
				Message: "request body too large",
			})
			return
		}
		writeSMSInvalidRequest(w, "failed to read request body")
		return
	}

	var req smsRelayRequest
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&req); err != nil {
		writeSMSInvalidRequest(w, "invalid JSON request")
		return
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		writeSMSInvalidRequest(w, "invalid JSON request")
		return
	}

	method := strings.ToUpper(strings.TrimSpace(req.Method))
	if method == "" {
		method = http.MethodPost
	}
	switch method {
	case http.MethodPost, http.MethodGet, http.MethodDelete:
	default:
		writeSMSInvalidRequest(w, "unsupported method")
		return
	}

	if method != http.MethodGet && req.ReturnBody {
		writeSMSInvalidRequest(w, "return_body is only supported for GET requests")
		return
	}
	if method != http.MethodPost {
		if req.Body != "" {
			writeSMSInvalidRequest(w, "body is not allowed for GET/DELETE requests")
			return
		}
		if req.RejectXMLError {
			writeSMSInvalidRequest(w, "reject_xml_error is only supported for POST requests")
			return
		}
	}

	targetURL, message := validateSMSRelayURL(req.URL, s.cfg.AllowInsecureHTTPForTesting)
	if message != "" {
		writeSMSInvalidRequest(w, message)
		return
	}

	var contentType string
	if method == http.MethodPost || req.ContentType != "" {
		contentType, message = normalizeSMSContentType(req.ContentType)
		if message != "" {
			writeSMSInvalidRequest(w, message)
			return
		}
	}

	authHeader, authValue, message := normalizeSMSAuth(req.AuthHeader, req.AuthValue)
	if message != "" {
		writeSMSInvalidRequest(w, message)
		return
	}

	var upstreamBody io.Reader
	if method == http.MethodPost {
		upstreamBody = strings.NewReader(req.Body)
	}
	upstreamReq, err := http.NewRequestWithContext(r.Context(), method, targetURL.String(), upstreamBody)
	if err != nil {
		writeSMSInvalidRequest(w, "invalid url")
		return
	}
	if contentType != "" {
		upstreamReq.Header.Set("Content-Type", contentType)
	}
	if authHeader != "" {
		upstreamReq.Header.Set(authHeader, authValue)
	}

	resp, err := s.smsClient.Do(upstreamReq)
	if err != nil {
		writeNoStoreJSON(w, http.StatusBadGateway, smsRelayResponse{
			OK:         false,
			StatusCode: 0,
			Reason:     "upstream_unreachable",
		})
		return
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 200 && resp.StatusCode < 300 && req.RejectXMLError {
		// Some gateways return HTTP 200 with an XML <error> document. Inspect a
		// bounded prefix and fail closed without echoing the upstream body.
		preview, _ := io.ReadAll(io.LimitReader(resp.Body, 16<<10))
		if strings.Contains(strings.ToLower(string(preview)), "<error>") {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
			writeNoStoreJSON(w, http.StatusBadGateway, smsRelayResponse{
				OK:         false,
				StatusCode: resp.StatusCode,
				Reason:     "hilink gateway returned XML error",
			})
			return
		}
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 && req.ReturnBody {
		data, err := io.ReadAll(io.LimitReader(resp.Body, maxSMSRelayResponseBodyBytes+1))
		if err != nil {
			writeNoStoreJSON(w, http.StatusBadGateway, smsRelayResponse{
				OK:         false,
				StatusCode: resp.StatusCode,
				Reason:     "upstream_read_error",
			})
			return
		}
		if len(data) > maxSMSRelayResponseBodyBytes {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
			writeNoStoreJSON(w, http.StatusBadGateway, smsRelayResponse{
				OK:         false,
				StatusCode: resp.StatusCode,
				Reason:     "upstream_body_too_large",
			})
			return
		}
		writeNoStoreJSON(w, http.StatusOK, smsRelayResponse{
			OK:         true,
			StatusCode: resp.StatusCode,
			Reason:     "",
			Body:       string(data),
		})
		return
	}
	// Drain a bounded amount so the connection can be reused. The upstream body
	// is never echoed back to the caller.
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		writeNoStoreJSON(w, http.StatusOK, smsRelayResponse{
			OK:         true,
			StatusCode: resp.StatusCode,
			Reason:     "",
		})
		return
	}

	reason := "upstream_error"
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		reason = "upstream_redirect"
	}
	writeNoStoreJSON(w, http.StatusBadGateway, smsRelayResponse{
		OK:         false,
		StatusCode: resp.StatusCode,
		Reason:     reason,
	})
}

func writeSMSInvalidRequest(w http.ResponseWriter, message string) {
	writeNoStoreJSON(w, http.StatusBadRequest, smsRelayErrorResponse{
		Error:   "invalid_request",
		Message: message,
	})
}

// validateSMSRelayURL restricts the proxy target to an HTTPS SMS gateway or
// webhook endpoint. Plain HTTP is only accepted when the caller explicitly
// enables the test-only switch.
func validateSMSRelayURL(raw string, allowInsecureHTTP bool) (*url.URL, string) {
	if raw == "" {
		return nil, "url is required"
	}
	if hasWhitespaceOrControl(raw) {
		return nil, "invalid url"
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Opaque != "" || parsed.Host == "" || parsed.Hostname() == "" ||
		parsed.User != nil || parsed.Fragment != "" || strings.Contains(raw, "#") {
		return nil, "invalid url"
	}
	scheme := strings.ToLower(parsed.Scheme)
	host := parsed.Hostname()
	explicitLoopback := isExplicitLoopbackSMSHost(host)
	switch scheme {
	case "https":
	case "http":
		if !allowInsecureHTTP || !explicitLoopback {
			return nil, "url must use https"
		}
	default:
		return nil, "url must use https"
	}
	parsed.Scheme = scheme
	loopbackAllowed := allowInsecureHTTP && explicitLoopback
	if addr, err := netip.ParseAddr(host); err == nil {
		if isBlockedSMSIPAddr(addr, loopbackAllowed) {
			return nil, "url host is not allowed"
		}
	} else if explicitLoopback && !loopbackAllowed {
		return nil, "url host is not allowed"
	}
	return parsed, ""
}

var (
	smsLoopbackIPv4 = netip.MustParseAddr("127.0.0.1")
	smsLoopbackIPv6 = netip.MustParseAddr("::1")
)

func isExplicitLoopbackSMSHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	return addr == smsLoopbackIPv4 || addr == smsLoopbackIPv6
}

func normalizeSMSContentType(raw string) (string, string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", "content_type is required"
	}
	if hasControlChars(raw) {
		return "", "invalid content_type"
	}
	mediaType, params, err := mime.ParseMediaType(raw)
	if err != nil {
		return "", "invalid content_type"
	}
	mediaType = strings.ToLower(mediaType)
	if _, ok := allowedSMSContentTypes[mediaType]; !ok {
		return "", "unsupported content_type"
	}
	if len(params) == 0 {
		return mediaType, ""
	}
	if len(params) != 1 {
		return "", "unsupported content_type"
	}
	charset, ok := params["charset"]
	if !ok || !strings.EqualFold(charset, "utf-8") {
		return "", "unsupported content_type"
	}
	return mediaType + "; charset=utf-8", ""
}

func normalizeSMSAuth(header, value string) (string, string, string) {
	if header == "" {
		if value != "" {
			return "", "", "auth_header is required when auth_value is set"
		}
		return "", "", ""
	}
	if value == "" {
		return "", "", "auth_value is required when auth_header is set"
	}
	if !isValidSMSAuthHeaderName(header) {
		return "", "", "invalid auth_header"
	}
	if _, forbidden := forbiddenSMSAuthHeaders[strings.ToLower(header)]; forbidden {
		return "", "", "forbidden auth_header"
	}
	if hasControlChars(value) {
		return "", "", "invalid auth_value"
	}
	return header, value, ""
}

func isValidSMSAuthHeaderName(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		c := name[i]
		valid := (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '-'
		if !valid {
			return false
		}
	}
	return true
}

func hasWhitespaceOrControl(value string) bool {
	for _, r := range value {
		if r <= 0x20 || r == 0x7f || unicode.IsSpace(r) {
			return true
		}
	}
	return false
}

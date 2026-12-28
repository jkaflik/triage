package oidc

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

const (
	maxTokenResponseBytes = 1 << 20 // 1 MiB
	maxExchangeErrorLen   = 512
)

// allowedUpstreamErrorCodes maps OAuth 2.0 token endpoint error codes to
// static, client-safe reason messages. Any other upstream error code is
// collapsed to upstream_error.
var allowedUpstreamErrorCodes = map[string]string{
	"invalid_request":         "upstream token endpoint rejected the request",
	"invalid_client":          "upstream token endpoint rejected the client",
	"invalid_grant":           "upstream token endpoint rejected the authorization grant",
	"unauthorized_client":     "upstream token endpoint rejected the client authorization",
	"unsupported_grant_type":  "upstream token endpoint does not support the grant type",
	"invalid_scope":           "upstream token endpoint rejected the requested scope",
	"access_denied":           "upstream token endpoint denied access",
	"server_error":            "upstream token endpoint encountered a server error",
	"temporarily_unavailable": "upstream token endpoint is temporarily unavailable",
}

// ExchangeConfig configures the confidential OIDC client used for
// authorization code exchange and refresh token grants.
type ExchangeConfig struct {
	ClientID                    string
	ClientSecret                string
	RedirectURIs                []string
	Verifier                    *Verifier
	HTTPClient                  *http.Client
	AllowInsecureHTTPForTesting bool
}

// TokenResponse is the token endpoint response returned by the relay.
type TokenResponse struct {
	IDToken      string `json:"id_token"`
	AccessToken  string `json:"access_token,omitempty"`
	RefreshToken string `json:"refresh_token,omitempty"`
	ExpiresIn    int64  `json:"expires_in,omitempty"`
	TokenType    string `json:"token_type,omitempty"`
}

// ExchangeError is a structured, client-safe error from the OIDC exchange
// helper. StatusCode is the HTTP status the relay should return. Reason never
// contains the configured client secret.
type ExchangeError struct {
	StatusCode int    `json:"-"`
	Code       string `json:"error"`
	Reason     string `json:"error_description,omitempty"`
}

func (e *ExchangeError) Error() string {
	if e == nil {
		return ""
	}
	if e.Reason != "" {
		return e.Code + ": " + e.Reason
	}
	return e.Code
}

// Exchanger performs confidential OIDC authorization code exchanges and
// refresh token grants against a provider's token endpoint.
type Exchanger struct {
	clientID          string
	clientSecret      string
	redirectURIs      []string
	verifier          *Verifier
	httpClient        *http.Client
	allowInsecureHTTP bool
}

// NewExchanger validates configuration and builds an OIDC token exchanger.
func NewExchanger(cfg ExchangeConfig) (*Exchanger, error) {
	if cfg.Verifier == nil {
		return nil, errors.New("OIDC verifier is required")
	}
	clientID := strings.TrimSpace(cfg.ClientID)
	if clientID == "" {
		return nil, errors.New("OIDC client ID is required")
	}
	clientSecret := strings.TrimSpace(cfg.ClientSecret)
	if clientSecret == "" {
		return nil, errors.New("OIDC client secret is required")
	}

	redirects := make([]string, 0, len(cfg.RedirectURIs))
	for _, uri := range cfg.RedirectURIs {
		if trimmed := strings.TrimSpace(uri); trimmed != "" {
			redirects = append(redirects, trimmed)
		}
	}

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{Timeout: DefaultHTTPTimeout}
	}
	clientCopy := *httpClient
	if clientCopy.Timeout == 0 {
		clientCopy.Timeout = DefaultHTTPTimeout
	}
	// Never follow redirects for token endpoint POSTs: the request body
	// carries the client secret and authorization code.
	clientCopy.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}

	allowInsecure := cfg.AllowInsecureHTTPForTesting || cfg.Verifier.allowInsecureHTTP

	return &Exchanger{
		clientID:          clientID,
		clientSecret:      clientSecret,
		redirectURIs:      redirects,
		verifier:          cfg.Verifier,
		httpClient:        &clientCopy,
		allowInsecureHTTP: allowInsecure,
	}, nil
}

// ExchangeCode exchanges an authorization code plus PKCE verifier for tokens
// and verifies the returned ID token and required nonce before returning it.
func (e *Exchanger) ExchangeCode(ctx context.Context, code, codeVerifier, redirectURI, nonce string) (TokenResponse, *ExchangeError) {
	if strings.TrimSpace(code) == "" {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Reason:     "code is required",
		}
	}
	if strings.TrimSpace(redirectURI) == "" {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Reason:     "redirect_uri is required",
		}
	}
	if strings.TrimSpace(codeVerifier) == "" {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Reason:     "code_verifier is required",
		}
	}
	if strings.TrimSpace(nonce) == "" {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Reason:     "nonce is required",
		}
	}
	if len(e.redirectURIs) > 0 && !containsString(e.redirectURIs, redirectURI) {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_redirect_uri",
			Reason:     "redirect_uri is not allowed",
		}
	}

	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", code)
	form.Set("redirect_uri", redirectURI)
	form.Set("client_id", e.clientID)
	form.Set("client_secret", e.clientSecret)
	form.Set("code_verifier", codeVerifier)

	return e.postTokenForm(ctx, form, nonce)
}

// Refresh redeems a refresh token for fresh tokens and verifies the returned
// ID token before returning it. If the provider does not rotate the refresh
// token, the returned RefreshToken is empty and callers keep their existing one.
func (e *Exchanger) Refresh(ctx context.Context, refreshToken string) (TokenResponse, *ExchangeError) {
	if strings.TrimSpace(refreshToken) == "" {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Reason:     "refresh_token is required",
		}
	}

	form := url.Values{}
	form.Set("grant_type", "refresh_token")
	form.Set("refresh_token", refreshToken)
	form.Set("client_id", e.clientID)
	form.Set("client_secret", e.clientSecret)

	return e.postTokenForm(ctx, form, "")
}

func (e *Exchanger) postTokenForm(ctx context.Context, form url.Values, expectedNonce string) (TokenResponse, *ExchangeError) {
	endpoint, exchangeErr := e.resolveTokenEndpoint(ctx)
	if exchangeErr != nil {
		return TokenResponse{}, exchangeErr
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "upstream_unavailable",
			Reason:     "failed to build token endpoint request",
		}
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")

	resp, err := e.httpClient.Do(req)
	if err != nil {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "upstream_unavailable",
			Reason:     "upstream token endpoint unavailable",
		}
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxTokenResponseBytes+1))
	if err != nil {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "upstream_unavailable",
			Reason:     "failed to read token endpoint response",
		}
	}
	if len(body) > maxTokenResponseBytes {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "invalid_token_response",
			Reason:     "token endpoint response too large",
		}
	}

	if resp.StatusCode != http.StatusOK {
		return TokenResponse{}, e.upstreamError(resp.StatusCode, body)
	}

	var tokenResp TokenResponse
	if err := json.Unmarshal(body, &tokenResp); err != nil {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "invalid_token_response",
			Reason:     "invalid JSON from token endpoint",
		}
	}
	if e.clientSecret != "" &&
		(strings.Contains(tokenResp.IDToken, e.clientSecret) ||
			strings.Contains(tokenResp.AccessToken, e.clientSecret) ||
			strings.Contains(tokenResp.RefreshToken, e.clientSecret) ||
			strings.Contains(tokenResp.TokenType, e.clientSecret)) {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "upstream_error",
			Reason:     "upstream token response rejected",
		}
	}
	if strings.TrimSpace(tokenResp.IDToken) == "" {
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "invalid_token_response",
			Reason:     "token endpoint response missing id_token",
		}
	}

	result := e.verifier.VerifyWithNonce(ctx, tokenResp.IDToken, expectedNonce)
	if !result.Valid {
		if strings.Contains(result.Error, "failed to load OIDC signing keys") {
			return TokenResponse{}, &ExchangeError{
				StatusCode: http.StatusBadGateway,
				Code:       "invalid_id_token",
				Reason:     "failed to load OIDC signing keys",
			}
		}
		return TokenResponse{}, &ExchangeError{
			StatusCode: http.StatusUnauthorized,
			Code:       "invalid_id_token",
			Reason:     e.sanitize(result.Error, maxExchangeErrorLen),
		}
	}

	return tokenResp, nil
}

func (e *Exchanger) resolveTokenEndpoint(ctx context.Context) (string, *ExchangeError) {
	doc, err := e.verifier.getDiscovery(ctx)
	if err != nil {
		return "", &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "upstream_unavailable",
			Reason:     "failed to load OIDC discovery",
		}
	}
	endpoint := strings.TrimSpace(doc.TokenEndpoint)
	if endpoint == "" {
		return "", &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "invalid_token_endpoint",
			Reason:     "OIDC discovery document is missing token_endpoint",
		}
	}
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Scheme == "" || parsed.Host == "" {
		return "", &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "invalid_token_endpoint",
			Reason:     "OIDC token_endpoint must be an absolute URL",
		}
	}
	if parsed.Scheme != "https" && !(e.allowInsecureHTTP && parsed.Scheme == "http") {
		return "", &ExchangeError{
			StatusCode: http.StatusBadGateway,
			Code:       "invalid_token_endpoint",
			Reason:     "OIDC token_endpoint must use https",
		}
	}
	return endpoint, nil
}

type upstreamTokenError struct {
	Error string `json:"error"`
}

func (e *Exchanger) upstreamError(statusCode int, body []byte) *ExchangeError {
	var parsed upstreamTokenError
	if err := json.Unmarshal(body, &parsed); err != nil {
		parsed = upstreamTokenError{}
	}

	code := "upstream_error"
	reason := fmt.Sprintf("upstream token endpoint returned HTTP %d", statusCode)
	if upstreamCode := strings.TrimSpace(parsed.Error); upstreamCode != "" {
		if staticReason, ok := allowedUpstreamErrorCodes[upstreamCode]; ok {
			code = upstreamCode
			reason = staticReason
		}
	}

	relayStatus := http.StatusBadGateway
	if statusCode >= 400 && statusCode < 500 && statusCode != http.StatusRequestTimeout && statusCode != http.StatusTooManyRequests {
		relayStatus = http.StatusBadRequest
	}
	return &ExchangeError{
		StatusCode: relayStatus,
		Code:       code,
		Reason:     reason,
	}
}

func (e *Exchanger) sanitize(value string, maxLen int) string {
	value = strings.TrimSpace(value)
	if e.clientSecret != "" {
		redactions := []string{
			e.clientSecret,
			url.QueryEscape(e.clientSecret),
			url.PathEscape(e.clientSecret),
		}
		for _, secret := range redactions {
			if secret != "" {
				value = strings.ReplaceAll(value, secret, "[redacted]")
			}
		}
	}
	value = strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, value)
	value = strings.TrimSpace(value)
	runes := []rune(value)
	if len(runes) > maxLen {
		value = string(runes[:maxLen]) + "..."
	}
	return value
}

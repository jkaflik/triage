package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/jkaflik/triage/apns-relay/internal/apns"
	"github.com/jkaflik/triage/apns-relay/internal/oidc"
)

// maxRequestBodyBytes caps JSON request bodies on relay API endpoints.
const maxRequestBodyBytes = 64 << 10 // 64 KiB

type healthResponse struct {
	Status                 string `json:"status"`
	Service                string `json:"service"`
	APNSConfigured         bool   `json:"apns_configured"`
	OIDCConfigured         bool   `json:"oidc_configured"`
	OIDCExchangeConfigured bool   `json:"oidc_exchange_configured"`
}

type serverConfig struct {
	APNS         *apns.Client
	APNSUpstream *upstreamAPNSForwarder
	OIDC         *oidc.Verifier
	OIDCExchange *oidc.Exchanger
	AuthToken    string
	// WatchdogTransport optionally overrides the outbound watchdog heartbeat
	// transport (tests only). The 8s timeout and redirect refusal are always
	// enforced by the dedicated HTTP client.
	WatchdogTransport http.RoundTripper
	// SMSTransport optionally overrides the outbound SMS relay transport (tests
	// only). The 10s timeout and redirect refusal are always enforced by the
	// dedicated HTTP client.
	SMSTransport http.RoundTripper
	// AllowInsecureHTTPForTesting permits http:// watchdog and SMS URLs in unit
	// tests. It is never populated from environment variables.
	AllowInsecureHTTPForTesting bool
}

type apiServer struct {
	cfg            serverConfig
	watchdogClient *http.Client
	smsClient      *http.Client
}

func newHandler(cfg serverConfig) http.Handler {
	s := &apiServer{
		cfg:            cfg,
		watchdogClient: newWatchdogHTTPClient(cfg.WatchdogTransport),
		smsClient:      newSMSHTTPClient(cfg.SMSTransport, cfg.AllowInsecureHTTPForTesting),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.handleHealthz)
	mux.HandleFunc("POST /v1/apns/send", s.requireAuth(s.handleAPNSSend))
	mux.HandleFunc("POST /v1/oidc/verify", s.requireAuth(s.handleOIDCVerify))
	mux.HandleFunc("POST /v1/oidc/exchange", s.requireAuth(s.handleOIDCExchange))
	mux.HandleFunc("POST /v1/oidc/refresh", s.requireAuth(s.handleOIDCRefresh))
	mux.HandleFunc("POST /v1/watchdog/heartbeat", s.requireAuth(s.handleWatchdogHeartbeat))
	mux.HandleFunc("POST /v1/sms/relay", s.requireAuth(s.handleSMSRelay))
	return mux
}

func (s *apiServer) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, healthResponse{
		Status:                 "ok",
		Service:                "apns-relay",
		APNSConfigured:         s.cfg.APNS != nil || s.cfg.APNSUpstream != nil,
		OIDCConfigured:         s.cfg.OIDC != nil,
		OIDCExchangeConfigured: s.cfg.OIDCExchange != nil,
	})
}

func (s *apiServer) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.cfg.AuthToken != "" && !hasValidBearer(r.Header.Get("Authorization"), s.cfg.AuthToken) {
			writeNoStoreJSON(w, http.StatusUnauthorized, map[string]string{"error": "unauthorized"})
			return
		}
		next(w, r)
	}
}

func hasValidBearer(header, expected string) bool {
	parts := strings.SplitN(strings.TrimSpace(header), " ", 2)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return false
	}
	got := strings.TrimSpace(parts[1])
	return subtle.ConstantTimeCompare([]byte(got), []byte(expected)) == 1
}

func (s *apiServer) handleAPNSSend(w http.ResponseWriter, r *http.Request) {
	if s.cfg.APNS == nil && s.cfg.APNSUpstream == nil {
		writeJSON(w, http.StatusServiceUnavailable, apns.SendResult{
			OK:           false,
			StatusCode:   http.StatusServiceUnavailable,
			Reason:       "APNSNotConfigured",
			Retryable:    false,
			InvalidToken: false,
		})
		return
	}

	body, err := readRequestBody(w, r)
	if err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeJSON(w, http.StatusRequestEntityTooLarge, apns.SendResult{
				OK:           false,
				StatusCode:   http.StatusRequestEntityTooLarge,
				Reason:       "RequestEntityTooLarge",
				Retryable:    false,
				InvalidToken: false,
			})
			return
		}
		writeJSON(w, http.StatusBadRequest, apns.BadRequestResult("failed to read request body"))
		return
	}

	if s.cfg.APNS == nil && s.cfg.APNSUpstream != nil {
		// Defense-in-depth: validate JSON, enforce the full local text-only
		// privacy firewall, and forward only reconstructed validated fields.
		req, err := apns.DecodeSendRequest(body)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, apns.BadRequestResult(err.Error()))
			return
		}
		sanitizedBody, err := apns.SanitizeForForward(req, time.Now())
		if err != nil {
			writeJSON(w, http.StatusBadRequest, apns.BadRequestResult(err.Error()))
			return
		}
		result, status := s.cfg.APNSUpstream.Send(r.Context(), sanitizedBody)
		writeJSON(w, status, result)
		return
	}

	req, err := apns.DecodeSendRequest(body)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, apns.BadRequestResult(err.Error()))
		return
	}
	prepared, err := s.cfg.APNS.Prepare(req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, apns.BadRequestResult(err.Error()))
		return
	}
	result := s.cfg.APNS.SendPrepared(r.Context(), prepared)
	writeJSON(w, http.StatusOK, result)
}

type oidcVerifyRequest struct {
	Token string `json:"token"`
}

func (s *apiServer) handleOIDCVerify(w http.ResponseWriter, r *http.Request) {
	if s.cfg.OIDC == nil {
		writeJSON(w, http.StatusServiceUnavailable, oidc.Result{
			Valid:  false,
			Groups: []string{},
			Error:  "oidc verifier not configured",
		})
		return
	}

	body, err := readRequestBody(w, r)
	if err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeJSON(w, http.StatusRequestEntityTooLarge, oidc.Result{
				Valid:  false,
				Groups: []string{},
				Error:  "request body too large",
			})
			return
		}
		writeJSON(w, http.StatusBadRequest, oidc.Result{
			Valid:  false,
			Groups: []string{},
			Error:  "failed to read request body",
		})
		return
	}

	var req oidcVerifyRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, oidc.Result{
			Valid:  false,
			Groups: []string{},
			Error:  "invalid JSON request",
		})
		return
	}
	token := strings.TrimSpace(req.Token)
	if token == "" {
		writeJSON(w, http.StatusBadRequest, oidc.Result{
			Valid:  false,
			Groups: []string{},
			Error:  "token is required",
		})
		return
	}

	result := s.cfg.OIDC.Verify(r.Context(), token)
	writeJSON(w, http.StatusOK, result)
}

type oidcExchangeRequest struct {
	Code         string `json:"code"`
	CodeVerifier string `json:"code_verifier"`
	RedirectURI  string `json:"redirect_uri"`
	Nonce        string `json:"nonce"`
}

type oidcRefreshRequest struct {
	RefreshToken string `json:"refresh_token"`
}

func (s *apiServer) handleOIDCExchange(w http.ResponseWriter, r *http.Request) {
	if s.cfg.OIDCExchange == nil {
		writeNoStoreJSON(w, http.StatusServiceUnavailable, &oidc.ExchangeError{
			StatusCode: http.StatusServiceUnavailable,
			Code:       "oidc_exchange_not_configured",
			Reason:     "OIDC token exchange is not configured",
		})
		return
	}

	body, err := readRequestBody(w, r)
	if err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeNoStoreJSON(w, http.StatusRequestEntityTooLarge, &oidc.ExchangeError{
				StatusCode: http.StatusRequestEntityTooLarge,
				Code:       "request_too_large",
				Reason:     "request body too large",
			})
			return
		}
		writeNoStoreJSON(w, http.StatusBadRequest, &oidc.ExchangeError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Reason:     "failed to read request body",
		})
		return
	}

	var req oidcExchangeRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeNoStoreJSON(w, http.StatusBadRequest, &oidc.ExchangeError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Reason:     "invalid JSON request",
		})
		return
	}

	resp, exchangeErr := s.cfg.OIDCExchange.ExchangeCode(r.Context(), req.Code, req.CodeVerifier, req.RedirectURI, req.Nonce)
	if exchangeErr != nil {
		writeNoStoreJSON(w, exchangeErrorStatus(exchangeErr), exchangeErr)
		return
	}
	writeNoStoreJSON(w, http.StatusOK, resp)
}

func (s *apiServer) handleOIDCRefresh(w http.ResponseWriter, r *http.Request) {
	if s.cfg.OIDCExchange == nil {
		writeNoStoreJSON(w, http.StatusServiceUnavailable, &oidc.ExchangeError{
			StatusCode: http.StatusServiceUnavailable,
			Code:       "oidc_exchange_not_configured",
			Reason:     "OIDC token exchange is not configured",
		})
		return
	}

	body, err := readRequestBody(w, r)
	if err != nil {
		if errors.Is(err, errBodyTooLarge) {
			writeNoStoreJSON(w, http.StatusRequestEntityTooLarge, &oidc.ExchangeError{
				StatusCode: http.StatusRequestEntityTooLarge,
				Code:       "request_too_large",
				Reason:     "request body too large",
			})
			return
		}
		writeNoStoreJSON(w, http.StatusBadRequest, &oidc.ExchangeError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Reason:     "failed to read request body",
		})
		return
	}

	var req oidcRefreshRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeNoStoreJSON(w, http.StatusBadRequest, &oidc.ExchangeError{
			StatusCode: http.StatusBadRequest,
			Code:       "invalid_request",
			Reason:     "invalid JSON request",
		})
		return
	}

	resp, exchangeErr := s.cfg.OIDCExchange.Refresh(r.Context(), req.RefreshToken)
	if exchangeErr != nil {
		writeNoStoreJSON(w, exchangeErrorStatus(exchangeErr), exchangeErr)
		return
	}
	writeNoStoreJSON(w, http.StatusOK, resp)
}

func exchangeErrorStatus(exchangeErr *oidc.ExchangeError) int {
	if exchangeErr != nil && exchangeErr.StatusCode >= 400 && exchangeErr.StatusCode <= 599 {
		return exchangeErr.StatusCode
	}
	return http.StatusBadGateway
}

func writeNoStoreJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	writeJSON(w, status, payload)
}

var errBodyTooLarge = errors.New("request body too large")

func readRequestBody(w http.ResponseWriter, r *http.Request) ([]byte, error) {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBodyBytes)
	data, err := io.ReadAll(r.Body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return nil, errBodyTooLarge
		}
		return nil, err
	}
	return data, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(payload)
}

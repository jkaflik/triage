package main

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jkaflik/triage/apns-relay/internal/apns"
	"github.com/jkaflik/triage/apns-relay/internal/oidc"
)

// maxRequestBodyBytes caps JSON request bodies on relay API endpoints.
const maxRequestBodyBytes = 64 << 10 // 64 KiB

const (
	maxTrackedFences        = 4096
	maxIdempotencyEntries   = 4096
	idempotencyCacheTTL     = 10 * time.Minute
	maxIdempotencyKeyBytes  = 512
	globalFenceScope        = "__global__"
	idempotencyReplayedHead = "X-Idempotency-Replayed"
)

const (
	headerTriageFence    = "X-Triage-Fence"
	headerIdempotencyKey = "Idempotency-Key"
)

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
	deliveryGuard  *deliveryGuard
}

func newHandler(cfg serverConfig) http.Handler {
	return newHandlerWithGuard(cfg, newDeliveryGuard(nil))
}

func newHandlerWithGuard(cfg serverConfig, guard *deliveryGuard) http.Handler {
	s := &apiServer{
		cfg:            cfg,
		watchdogClient: newWatchdogHTTPClient(cfg.WatchdogTransport),
		smsClient:      newSMSHTTPClient(cfg.SMSTransport, cfg.AllowInsecureHTTPForTesting),
		deliveryGuard:  guard,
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

type fenceToken struct {
	term  uint64
	epoch uint64
}

type fenceRecord struct {
	token fenceToken
	seq   uint64
}

type fenceVerdict int

const (
	fenceNone fenceVerdict = iota
	fenceAccepted
	fenceStale
	fenceMalformed
)

type idemEntry struct {
	inFlight  bool
	status    int
	result    apns.SendResult
	expiresAt time.Time
	seq       uint64
}

type idempotencyState int

const (
	idempotencyAcquired idempotencyState = iota
	idempotencyReplayed
	idempotencyInFlight
	idempotencySaturated
)

type idempotencyOutcome struct {
	state       idempotencyState
	status      int
	result      apns.SendResult
	reservation *idempotencyReservation
}

type idempotencyReservation struct {
	guard *deliveryGuard
	key   string
	entry *idemEntry
	done  bool
}

// deliveryGuard enforces terminal delivery boundary fencing and bounded
// idempotent delivery across concurrent relay requests.
type deliveryGuard struct {
	mu         sync.Mutex
	now        func() time.Time
	maxEntries int
	fences     map[string]fenceRecord
	fenceSeq   uint64
	idem       map[string]*idemEntry
	idemSeq    uint64
}

func newDeliveryGuard(now func() time.Time) *deliveryGuard {
	if now == nil {
		now = time.Now
	}
	return &deliveryGuard{
		now:        now,
		maxEntries: maxIdempotencyEntries,
		fences:     make(map[string]fenceRecord),
		idem:       make(map[string]*idemEntry),
	}
}

func parseFenceToken(raw string) (fenceToken, bool, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return fenceToken{}, false, nil
	}
	if len(trimmed) > 128 {
		return fenceToken{}, true, errors.New("invalid fence token")
	}
	parts := strings.Split(trimmed, ":")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return fenceToken{}, true, errors.New("invalid fence token")
	}
	term, err := strconv.ParseUint(parts[0], 10, 64)
	if err != nil {
		return fenceToken{}, true, errors.New("invalid fence token")
	}
	epoch, err := strconv.ParseUint(parts[1], 10, 64)
	if err != nil {
		return fenceToken{}, true, errors.New("invalid fence token")
	}
	return fenceToken{term: term, epoch: epoch}, true, nil
}

func (g *deliveryGuard) admitFence(scopeKey, raw string) fenceVerdict {
	token, present, err := parseFenceToken(raw)
	if err != nil {
		return fenceMalformed
	}
	if !present {
		return fenceNone
	}

	g.mu.Lock()
	defer g.mu.Unlock()

	if existing, ok := g.fences[scopeKey]; ok {
		if token.term < existing.token.term ||
			(token.term == existing.token.term && token.epoch < existing.token.epoch) {
			return fenceStale
		}
		g.fenceSeq++
		g.fences[scopeKey] = fenceRecord{token: token, seq: g.fenceSeq}
		return fenceAccepted
	}
	if len(g.fences) >= maxTrackedFences {
		g.evictOldestFenceLocked()
	}
	g.fenceSeq++
	g.fences[scopeKey] = fenceRecord{token: token, seq: g.fenceSeq}
	return fenceAccepted
}

func (g *deliveryGuard) evictOldestFenceLocked() {
	var (
		oldestKey string
		oldestSeq uint64
		found     bool
	)
	for key, record := range g.fences {
		if !found || record.seq < oldestSeq {
			oldestKey, oldestSeq, found = key, record.seq, true
		}
	}
	if found {
		delete(g.fences, oldestKey)
	}
}

func (g *deliveryGuard) startIdempotency(key string) idempotencyOutcome {
	g.mu.Lock()
	defer g.mu.Unlock()

	now := g.now()
	g.purgeExpiredIdempotencyLocked(now)

	if entry, ok := g.idem[key]; ok {
		if entry.inFlight {
			return idempotencyOutcome{state: idempotencyInFlight}
		}
		return idempotencyOutcome{
			state:  idempotencyReplayed,
			status: entry.status,
			result: entry.result,
		}
	}

	if len(g.idem) >= g.maxEntries {
		if !g.evictOldestIdempotencyLocked() {
			// Every tracked slot is still in flight. Fail closed rather than
			// dispatching without a reservation, so the cache bound remains
			// strict and idempotency is never silently bypassed.
			return idempotencyOutcome{state: idempotencySaturated}
		}
	}

	g.idemSeq++
	entry := &idemEntry{inFlight: true, seq: g.idemSeq}
	g.idem[key] = entry
	return idempotencyOutcome{
		state:       idempotencyAcquired,
		reservation: &idempotencyReservation{guard: g, key: key, entry: entry},
	}
}

func (g *deliveryGuard) purgeExpiredIdempotencyLocked(now time.Time) {
	for key, entry := range g.idem {
		if !entry.inFlight && !now.Before(entry.expiresAt) {
			delete(g.idem, key)
		}
	}
}

func (g *deliveryGuard) evictOldestIdempotencyLocked() bool {
	var (
		oldestKey string
		oldestSeq uint64
		found     bool
	)
	for key, entry := range g.idem {
		if entry.inFlight {
			continue
		}
		if !found || entry.seq < oldestSeq {
			oldestKey, oldestSeq, found = key, entry.seq, true
		}
	}
	if found {
		delete(g.idem, oldestKey)
	}
	return found
}

func (r *idempotencyReservation) finish(status int, result apns.SendResult, cacheable bool) {
	if r == nil || r.done {
		return
	}
	r.done = true
	g := r.guard
	g.mu.Lock()
	defer g.mu.Unlock()

	existing, ok := g.idem[r.key]
	if !ok || existing != r.entry {
		return
	}
	if !cacheable {
		delete(g.idem, r.key)
		return
	}
	entry := r.entry
	entry.inFlight = false
	entry.status = status
	entry.result = result
	entry.expiresAt = g.now().Add(idempotencyCacheTTL)
	g.idemSeq++
	entry.seq = g.idemSeq
}

func isCacheableAPNSResult(result apns.SendResult) bool {
	return result.OK || !result.Retryable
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

	req, err := apns.DecodeSendRequest(body)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, apns.BadRequestResult(err.Error()))
		return
	}

	// Delivery-boundary fence: reject stale leader deliveries before they can
	// reach Apple APNs or an upstream APNs relay.
	fenceScope := strings.TrimSpace(req.IncidentID)
	if fenceScope == "" {
		fenceScope = globalFenceScope
	}
	fenceRaw := r.Header.Get(headerTriageFence)
	if strings.TrimSpace(fenceRaw) == "" {
		fenceRaw = req.FenceToken
	}
	switch s.deliveryGuard.admitFence(fenceScope, fenceRaw) {
	case fenceMalformed:
		writeJSON(w, http.StatusBadRequest, apns.BadRequestResult("invalid fence token"))
		return
	case fenceStale:
		writeJSON(w, http.StatusConflict, apns.SendResult{
			OK:           false,
			StatusCode:   http.StatusConflict,
			Reason:       "stale_fence",
			Retryable:    false,
			InvalidToken: false,
		})
		return
	}

	idemKey := strings.TrimSpace(r.Header.Get(headerIdempotencyKey))
	if idemKey == "" {
		idemKey = strings.TrimSpace(req.IdempotencyKey)
	}
	if len(idemKey) > maxIdempotencyKeyBytes {
		writeJSON(w, http.StatusBadRequest, apns.BadRequestResult("idempotency key is too long"))
		return
	}

	var reservation *idempotencyReservation
	if idemKey != "" {
		outcome := s.deliveryGuard.startIdempotency(idemKey)
		switch outcome.state {
		case idempotencyReplayed:
			w.Header().Set(idempotencyReplayedHead, "true")
			writeJSON(w, outcome.status, outcome.result)
			return
		case idempotencyInFlight:
			writeJSON(w, http.StatusConflict, apns.SendResult{
				OK:           false,
				StatusCode:   http.StatusConflict,
				Reason:       "idempotency_in_flight",
				Retryable:    true,
				InvalidToken: false,
			})
			return
		case idempotencySaturated:
			writeJSON(w, http.StatusServiceUnavailable, apns.SendResult{
				OK:           false,
				StatusCode:   http.StatusServiceUnavailable,
				Reason:       "idempotency_cache_saturated",
				Retryable:    true,
				InvalidToken: false,
			})
			return
		case idempotencyAcquired:
			reservation = outcome.reservation
		}
	}
	if reservation != nil {
		// Release any reserved in-flight key if validation fails before the
		// APNs dispatch completes. finish is idempotent once completed.
		defer reservation.finish(0, apns.SendResult{}, false)
	}

	if s.cfg.APNS == nil && s.cfg.APNSUpstream != nil {
		// Defense-in-depth: validate JSON, enforce the full local text-only
		// privacy firewall, and forward only reconstructed validated fields.
		sanitizedBody, err := apns.SanitizeForForward(req, time.Now())
		if err != nil {
			writeJSON(w, http.StatusBadRequest, apns.BadRequestResult(err.Error()))
			return
		}
		result, status := s.cfg.APNSUpstream.Send(r.Context(), sanitizedBody)
		reservation.finish(status, result, isCacheableAPNSResult(result))
		writeJSON(w, status, result)
		return
	}

	prepared, err := s.cfg.APNS.Prepare(req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, apns.BadRequestResult(err.Error()))
		return
	}
	result := s.cfg.APNS.SendPrepared(r.Context(), prepared)
	reservation.finish(http.StatusOK, result, isCacheableAPNSResult(result))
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

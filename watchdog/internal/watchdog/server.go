package watchdog

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	serviceName          = "triage-watchdog"
	maxHeartbeatBodySize = 64 << 10
)

// ServerOptions configures optional watchdog HTTP server behaviour.
type ServerOptions struct {
	// StatusToken protects GET /v1/status when non-empty. An empty token
	// leaves GET /v1/status publicly readable.
	StatusToken string
}

// NewMux builds the watchdog HTTP handler with health, metrics, the
// authenticated heartbeat receiver, and status. Optional ServerOptions may be
// supplied without changing existing callers.
func NewMux(monitor *Monitor, authToken string, logger *slog.Logger, opts ...ServerOptions) *http.ServeMux {
	if monitor == nil {
		panic("watchdog: nil monitor")
	}
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	var options ServerOptions
	if len(opts) > 0 {
		options = opts[0]
	}

	s := &serverState{
		monitor:        monitor,
		hasAuthToken:   authToken != "",
		hasStatusToken: options.StatusToken != "",
		logger:         logger,
	}
	if s.hasAuthToken {
		s.expectedAuthHash = sha256.Sum256([]byte(authToken))
	}
	if s.hasStatusToken {
		s.expectedStatusHash = sha256.Sum256([]byte(options.StatusToken))
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", s.handleHealthz)
	mux.HandleFunc("GET /metrics", s.handleMetrics)
	mux.HandleFunc("POST /v1/heartbeat", s.requireBearerAuth(s.handleHeartbeat))
	mux.HandleFunc("GET /v1/status", s.requireStatusAuth(s.handleStatus))
	return mux
}

type serverState struct {
	monitor            *Monitor
	hasAuthToken       bool
	expectedAuthHash   [32]byte
	hasStatusToken     bool
	expectedStatusHash [32]byte
	logger             *slog.Logger
}

func (s *serverState) requireBearerAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.hasAuthToken || !bearerTokenMatches(r.Header.Get("Authorization"), s.expectedAuthHash) {
			w.Header().Set("WWW-Authenticate", `Bearer realm="triage-watchdog"`)
			writeJSONError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next(w, r)
	}
}

func (s *serverState) requireStatusAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if s.hasStatusToken && !bearerTokenMatches(r.Header.Get("Authorization"), s.expectedStatusHash) {
			w.Header().Set("WWW-Authenticate", `Bearer realm="triage-watchdog"`)
			w.Header().Set("Cache-Control", "no-store")
			writeJSONError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next(w, r)
	}
}

func bearerTokenMatches(header string, expectedHash [32]byte) bool {
	parts := strings.Fields(header)
	if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
		return false
	}
	providedHash := sha256.Sum256([]byte(parts[1]))
	return subtle.ConstantTimeCompare(providedHash[:], expectedHash[:]) == 1
}

func (s *serverState) handleHeartbeat(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxHeartbeatBodySize)
	decoder := json.NewDecoder(r.Body)
	var hb Heartbeat
	if err := decoder.Decode(&hb); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "heartbeat payload too large")
			return
		}
		writeJSONError(w, http.StatusBadRequest, "invalid heartbeat payload")
		return
	}
	if err := ensureJSONEOF(decoder); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid heartbeat payload")
		return
	}
	if err := s.monitor.RecordHeartbeat(r.Context(), hb); err != nil {
		if errors.Is(err, ErrInvalidHeartbeat) {
			writeJSONError(w, http.StatusBadRequest, err.Error())
			return
		}
		s.logger.Error("failed to record heartbeat", "error", err)
		writeJSONError(w, http.StatusInternalServerError, "failed to record heartbeat")
		return
	}

	snap := s.monitor.Snapshot()
	resp := HeartbeatResponse{
		Status:            "accepted",
		InstanceID:        snap.InstanceID,
		MonitorState:      snap.State.String(),
		LastHeartbeatUnix: unixOrZero(snap),
	}
	writeJSON(w, http.StatusOK, resp)
}

func ensureJSONEOF(decoder *json.Decoder) error {
	var extra any
	err := decoder.Decode(&extra)
	if errors.Is(err, io.EOF) {
		return nil
	}
	if err != nil {
		return err
	}
	return errors.New("unexpected trailing JSON value")
}

func (s *serverState) handleStatus(w http.ResponseWriter, _ *http.Request) {
	snap := s.monitor.Snapshot()
	var secondsSince *int64
	if snap.HasHeartbeat {
		seconds := int64(snap.SecondsSinceHeartbeat)
		if seconds < 0 {
			seconds = 0
		}
		secondsSince = &seconds
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, StatusResponse{
		Status:                statusForMonitorState(snap.State),
		MonitorState:          snap.State.String(),
		InstanceID:            snap.InstanceID,
		LastHeartbeatUnix:     unixOrZero(snap),
		SecondsSinceHeartbeat: secondsSince,
		TimeoutSec:            int64(s.monitor.Timeout() / time.Second),
	})
}

func statusForMonitorState(state State) string {
	switch state {
	case StateHealthy, StateRecovered:
		return "healthy"
	case StateAlerting:
		return "alerting"
	case StatePendingFirstHeartbeat:
		return "waiting"
	default:
		return "waiting"
	}
}

func (s *serverState) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	snap := s.monitor.Snapshot()
	writeJSON(w, http.StatusOK, HealthResponse{
		Status:                "ok",
		Service:               serviceName,
		MonitorState:          snap.State.String(),
		LastHeartbeatUnix:     unixOrZero(snap),
		SecondsSinceHeartbeat: snap.SecondsSinceHeartbeat,
	})
}

func (s *serverState) handleMetrics(w http.ResponseWriter, _ *http.Request) {
	snap := s.monitor.Snapshot()
	stats := s.monitor.Stats()

	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
	w.WriteHeader(http.StatusOK)

	var b strings.Builder
	b.WriteString("# HELP triage_watchdog_heartbeats_total Total number of authenticated heartbeats received.\n")
	b.WriteString("# TYPE triage_watchdog_heartbeats_total counter\n")
	fmt.Fprintf(&b, "triage_watchdog_heartbeats_total %d\n", snap.HeartbeatsTotal)

	b.WriteString("# HELP triage_watchdog_alerts_sent_total Total number of successful alert deliveries across notifiers.\n")
	b.WriteString("# TYPE triage_watchdog_alerts_sent_total counter\n")
	fmt.Fprintf(&b, "triage_watchdog_alerts_sent_total %d\n", snap.AlertsSentTotal)

	b.WriteString("# HELP triage_watchdog_recoveries_sent_total Total number of successful recovery notices across notifiers.\n")
	b.WriteString("# TYPE triage_watchdog_recoveries_sent_total counter\n")
	fmt.Fprintf(&b, "triage_watchdog_recoveries_sent_total %d\n", snap.RecoveriesSentTotal)

	b.WriteString("# HELP triage_watchdog_state Current monitor state (0=pending, 1=healthy, 2=alerting).\n")
	b.WriteString("# TYPE triage_watchdog_state gauge\n")
	fmt.Fprintf(&b, "triage_watchdog_state %d\n", snap.State.MetricValue())

	b.WriteString("# HELP triage_watchdog_seconds_since_heartbeat Seconds elapsed since the last received heartbeat.\n")
	b.WriteString("# TYPE triage_watchdog_seconds_since_heartbeat gauge\n")
	fmt.Fprintf(&b, "triage_watchdog_seconds_since_heartbeat %s\n", formatPromFloat(snap.SecondsSinceHeartbeat))

	if len(stats) > 0 {
		b.WriteString("# HELP triage_watchdog_notifier_attempts_total Total delivery attempts per notifier.\n")
		b.WriteString("# TYPE triage_watchdog_notifier_attempts_total counter\n")
		for _, stat := range stats {
			fmt.Fprintf(&b, "triage_watchdog_notifier_attempts_total{notifier=\"%s\"} %d\n", escapeLabel(stat.Name), stat.Attempts)
		}

		b.WriteString("# HELP triage_watchdog_notifier_successes_total Total successful deliveries per notifier.\n")
		b.WriteString("# TYPE triage_watchdog_notifier_successes_total counter\n")
		for _, stat := range stats {
			fmt.Fprintf(&b, "triage_watchdog_notifier_successes_total{notifier=\"%s\"} %d\n", escapeLabel(stat.Name), stat.Successes)
		}

		b.WriteString("# HELP triage_watchdog_notifier_retries_total Total retry attempts per notifier.\n")
		b.WriteString("# TYPE triage_watchdog_notifier_retries_total counter\n")
		for _, stat := range stats {
			fmt.Fprintf(&b, "triage_watchdog_notifier_retries_total{notifier=\"%s\"} %d\n", escapeLabel(stat.Name), stat.Retries)
		}

		b.WriteString("# HELP triage_watchdog_notifier_failures_total Total deliveries that failed after all retries per notifier.\n")
		b.WriteString("# TYPE triage_watchdog_notifier_failures_total counter\n")
		for _, stat := range stats {
			fmt.Fprintf(&b, "triage_watchdog_notifier_failures_total{notifier=\"%s\"} %d\n", escapeLabel(stat.Name), stat.Failures)
		}

		b.WriteString("# HELP triage_watchdog_notifier_consecutive_failures Current consecutive delivery failures per notifier.\n")
		b.WriteString("# TYPE triage_watchdog_notifier_consecutive_failures gauge\n")
		for _, stat := range stats {
			fmt.Fprintf(&b, "triage_watchdog_notifier_consecutive_failures{notifier=\"%s\"} %d\n", escapeLabel(stat.Name), stat.ConsecutiveFailures)
		}
	}

	_, _ = io.WriteString(w, b.String())
}

func unixOrZero(snap Snapshot) int64 {
	if !snap.HasHeartbeat {
		return 0
	}
	return snap.LastHeartbeatAt.Unix()
}

func formatPromFloat(v float64) string {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return "0"
	}
	if v < 0 {
		v = 0
	}
	if v == math.Trunc(v) && math.Abs(v) < 1e15 {
		return strconv.FormatInt(int64(v), 10)
	}
	return strconv.FormatFloat(v, 'g', -1, 64)
}

func escapeLabel(value string) string {
	value = strings.ReplaceAll(value, `\`, `\\`)
	value = strings.ReplaceAll(value, "\n", `\n`)
	value = strings.ReplaceAll(value, `"`, `\"`)
	return value
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	writeJSON(w, status, map[string]string{"error": message})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// Handler returns a configured HTTP server using the watchdog handler.
func NewHTTPServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       60 * time.Second,
	}
}

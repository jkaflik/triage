package watchdog

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"sync"
	"time"
)

// ErrInvalidHeartbeat is returned when a heartbeat fails validation.
var ErrInvalidHeartbeat = errors.New("invalid heartbeat")

const defaultNotifyQueueSize = 128

// Monitor is the deterministic Dead Man's Switch state machine:
//
//	PENDING_FIRST_HEARTBEAT -> HEALTHY -> ALERTING -> RECOVERED -> HEALTHY
//
// State transitions are serialized, but outbound notifications are handed to
// a bounded worker queue outside the state lock. Slow or failing notifiers
// therefore never block heartbeats, and recovery notices use a service-owned
// timeout context instead of the incoming HTTP request context.
type Monitor struct {
	cfg        Config
	clock      Clock
	dispatcher *Dispatcher
	logger     *slog.Logger

	eventMu sync.Mutex

	mu                     sync.RWMutex
	state                  State
	startedAt              time.Time
	lastHeartbeatAt        time.Time
	hasHeartbeat           bool
	lastAcceptedSentAtUnix int64
	lastAlertAt            time.Time
	instanceID             string
	heartbeatsTotal        uint64
	alertsSentTotal        uint64
	recoveriesSentTotal    uint64

	notifyQueue chan Event
	notifyDone  chan struct{}
	queueMu     sync.Mutex
	queueClosed bool

	idleMu  sync.Mutex
	pending int
	idleCh  chan struct{}
}

// NewMonitor constructs a monitor and starts its bounded notification worker.
// Nil clock, dispatcher, or logger values are replaced with safe defaults.
// Call Shutdown on service termination to drain queued notifications.
func NewMonitor(cfg Config, clock Clock, dispatcher *Dispatcher, logger *slog.Logger) *Monitor {
	cfg = cfg.normalized()
	if clock == nil {
		clock = RealClock{}
	}
	if dispatcher == nil {
		dispatcher = NewDispatcher(nil)
	}
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}
	m := &Monitor{
		cfg:         cfg,
		clock:       clock,
		dispatcher:  dispatcher,
		logger:      logger,
		state:       StatePendingFirstHeartbeat,
		startedAt:   clock.Now(),
		instanceID:  cfg.InstanceID,
		notifyQueue: make(chan Event, defaultNotifyQueueSize),
		notifyDone:  make(chan struct{}),
		idleCh:      make(chan struct{}),
	}
	go m.notifyWorker()
	return m
}

// Run evaluates the monitor on every CheckInterval tick until ctx is done.
// Notification workers are drained separately with Shutdown.
func (m *Monitor) Run(ctx context.Context) {
	ticker := time.NewTicker(m.cfg.CheckInterval)
	defer ticker.Stop()
	m.Check(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			m.Check(ctx)
		}
	}
}

// RecordHeartbeat validates and records an authenticated heartbeat. If the
// monitor was ALERTING it clears the alert and enqueues a recovery notice.
//
// The supplied context is intentionally not used for outbound notifications:
// recovery delivery uses the monitor's service-owned timeout context, so a
// disconnected client can never cancel it. The call returns as soon as the
// state transition and non-blocking queue handoff complete.
func (m *Monitor) RecordHeartbeat(_ context.Context, hb Heartbeat) error {
	if err := hb.Validate(); err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidHeartbeat, err)
	}

	m.eventMu.Lock()
	now := m.clock.Now()

	m.mu.Lock()
	if err := m.validateHeartbeatLocked(hb, now); err != nil {
		m.mu.Unlock()
		m.eventMu.Unlock()
		return err
	}

	previousState := m.state
	reference := m.startedAt
	if m.hasHeartbeat {
		reference = m.lastHeartbeatAt
	}
	silentFor := now.Sub(reference)
	if silentFor < 0 {
		silentFor = 0
	}

	m.lastAcceptedSentAtUnix = hb.SentAtUnix
	m.lastHeartbeatAt = now
	m.hasHeartbeat = true
	m.heartbeatsTotal++
	m.lastAlertAt = time.Time{}
	if hb.InstanceID != "" {
		m.instanceID = hb.InstanceID
	}
	instanceID := m.instanceID
	// ALERTING -> RECOVERED -> HEALTHY: the recovery transition is enqueued
	// below while the monitor rests in HEALTHY immediately.
	m.state = StateHealthy
	m.mu.Unlock()

	if previousState == StateAlerting {
		m.logger.Info("heartbeat recovered", "instance_id", instanceID, "silent_for_seconds", int64(silentFor/time.Second))
		event := Event{
			Type:             EventHeartbeatRecovered,
			InstanceID:       instanceID,
			SilentForSeconds: int64(silentFor / time.Second),
			Timestamp:        now.UTC(),
		}
		// Enqueue while eventMu is still held so event ordering matches state
		// transition ordering; enqueue is non-blocking and never invokes a
		// notifier on this path.
		m.enqueueNotification(event)
	}
	m.eventMu.Unlock()
	return nil
}

// validateHeartbeatLocked checks instance identity, timestamp freshness, and
// ordering. The caller must hold m.mu.
func (m *Monitor) validateHeartbeatLocked(hb Heartbeat, now time.Time) error {
	if m.cfg.EnforceInstanceID && hb.InstanceID != m.cfg.InstanceID {
		return fmt.Errorf("%w: instance_id does not match configured WATCHDOG_INSTANCE_ID", ErrInvalidHeartbeat)
	}

	nowUnix := now.Unix()
	maxAge := m.cfg.Timeout
	if maxAge < MinHeartbeatStaleWindow {
		maxAge = MinHeartbeatStaleWindow
	}
	if nowUnix-hb.SentAtUnix > int64(maxAge/time.Second) {
		return fmt.Errorf("%w: sent_at_unix is too old (stale)", ErrInvalidHeartbeat)
	}
	if hb.SentAtUnix-nowUnix > int64(MaxHeartbeatFutureSkew/time.Second) {
		return fmt.Errorf("%w: sent_at_unix is too far in the future", ErrInvalidHeartbeat)
	}
	if m.lastAcceptedSentAtUnix > 0 && hb.SentAtUnix < m.lastAcceptedSentAtUnix {
		return fmt.Errorf("%w: sent_at_unix is older than the last accepted heartbeat", ErrInvalidHeartbeat)
	}
	return nil
}

// Check advances the state machine to the current clock time and enqueues any
// due alert (startup grace expiry, heartbeat timeout, or repeat).
func (m *Monitor) Check(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	m.eventMu.Lock()

	now := m.clock.Now()

	m.mu.Lock()
	var (
		event      Event
		shouldSend bool
		reason     string
	)
	switch m.state {
	case StatePendingFirstHeartbeat:
		if now.Sub(m.startedAt) >= m.cfg.StartupGrace {
			m.state = StateAlerting
			m.lastAlertAt = now
			event = Event{
				Type:             EventHeartbeatLost,
				InstanceID:       m.instanceID,
				SilentForSeconds: positiveSeconds(now.Sub(m.startedAt)),
				Timestamp:        now.UTC(),
			}
			shouldSend = true
			reason = "startup grace expired without first heartbeat"
		}
	case StateHealthy:
		if now.Sub(m.lastHeartbeatAt) >= m.cfg.Timeout {
			m.state = StateAlerting
			m.lastAlertAt = now
			event = Event{
				Type:             EventHeartbeatLost,
				InstanceID:       m.instanceID,
				SilentForSeconds: positiveSeconds(now.Sub(m.lastHeartbeatAt)),
				Timestamp:        now.UTC(),
			}
			shouldSend = true
			reason = "heartbeat timeout"
		}
	case StateAlerting:
		if now.Sub(m.lastAlertAt) >= m.cfg.RepeatInterval {
			m.lastAlertAt = now
			reference := m.startedAt
			if m.hasHeartbeat {
				reference = m.lastHeartbeatAt
			}
			event = Event{
				Type:             EventHeartbeatLost,
				InstanceID:       m.instanceID,
				SilentForSeconds: positiveSeconds(now.Sub(reference)),
				Timestamp:        now.UTC(),
				Repeat:           true,
			}
			shouldSend = true
			reason = "repeat alert interval elapsed"
		}
	}
	m.mu.Unlock()

	if shouldSend {
		if event.Repeat {
			m.logger.Warn("heartbeat still missing", "instance_id", event.InstanceID, "silent_for_seconds", event.SilentForSeconds)
		} else {
			m.logger.Warn("heartbeat lost", "instance_id", event.InstanceID, "reason", reason, "silent_for_seconds", event.SilentForSeconds)
		}
		m.enqueueNotification(event)
	}
	m.eventMu.Unlock()
}

// enqueueNotification performs a non-blocking handoff to the bounded worker
// queue. It is called while eventMu is held to preserve enqueue ordering, but
// it never waits for outbound delivery.
func (m *Monitor) enqueueNotification(event Event) {
	m.queueMu.Lock()
	defer m.queueMu.Unlock()
	if m.queueClosed {
		m.logger.Warn("notification dropped: monitor is shutting down",
			"event", string(event.Type),
			"instance_id", event.InstanceID,
		)
		return
	}

	m.idleMu.Lock()
	defer m.idleMu.Unlock()
	select {
	case m.notifyQueue <- event:
		m.pending++
	default:
		m.logger.Error("notification queue full; dropping event",
			"event", string(event.Type),
			"instance_id", event.InstanceID,
		)
	}
}

func (m *Monitor) notifyWorker() {
	defer close(m.notifyDone)
	for event := range m.notifyQueue {
		m.processNotification(event)
		m.finishPending()
	}
}

func (m *Monitor) finishPending() {
	m.idleMu.Lock()
	m.pending--
	if m.pending == 0 {
		close(m.idleCh)
		m.idleCh = make(chan struct{})
	}
	m.idleMu.Unlock()
}

func (m *Monitor) processNotification(event Event) {
	// Service-owned timeout context: never derived from a heartbeat request.
	notifyCtx, cancel := context.WithTimeout(context.Background(), m.cfg.NotifyTimeout)
	defer cancel()

	results := m.dispatcher.NotifyAll(notifyCtx, event)
	var sent uint64
	for _, result := range results {
		if result.Success {
			sent++
			continue
		}
		m.logger.Error("notification delivery failed",
			"notifier", result.Notifier,
			"event", string(result.Event),
			"attempts", result.Attempts,
			"error", result.Err,
		)
	}
	if sent == 0 {
		return
	}
	m.mu.Lock()
	switch event.Type {
	case EventHeartbeatLost:
		m.alertsSentTotal += sent
	case EventHeartbeatRecovered:
		m.recoveriesSentTotal += sent
	}
	m.mu.Unlock()
}

// WaitForIdle blocks until all queued and in-flight notifications have been
// processed, or ctx is done. It is primarily useful for deterministic tests
// and graceful shutdown checks.
func (m *Monitor) WaitForIdle(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	for {
		m.idleMu.Lock()
		if m.pending == 0 {
			m.idleMu.Unlock()
			return nil
		}
		waitCh := m.idleCh
		m.idleMu.Unlock()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-waitCh:
		}
	}
}

// Shutdown stops accepting new notifications, drains all already queued and
// in-flight notifications, and waits for the worker to exit. It is idempotent.
// If ctx expires first, Shutdown returns ctx.Err() while the worker continues
// draining in the background.
func (m *Monitor) Shutdown(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	m.queueMu.Lock()
	if !m.queueClosed {
		m.queueClosed = true
		close(m.notifyQueue)
	}
	m.queueMu.Unlock()

	select {
	case <-m.notifyDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// State returns the current monitor state.
func (m *Monitor) State() State {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.state
}

// Timeout returns the configured heartbeat timeout.
func (m *Monitor) Timeout() time.Duration {
	return m.cfg.Timeout
}

// Snapshot returns a consistent point-in-time view of the monitor.
func (m *Monitor) Snapshot() Snapshot {
	now := m.clock.Now()
	m.mu.RLock()
	defer m.mu.RUnlock()

	snap := Snapshot{
		State:               m.state,
		InstanceID:          m.instanceID,
		StartedAt:           m.startedAt,
		LastHeartbeatAt:     m.lastHeartbeatAt,
		HasHeartbeat:        m.hasHeartbeat,
		LastAlertAt:         m.lastAlertAt,
		HeartbeatsTotal:     m.heartbeatsTotal,
		AlertsSentTotal:     m.alertsSentTotal,
		RecoveriesSentTotal: m.recoveriesSentTotal,
	}
	if m.hasHeartbeat {
		seconds := now.Sub(m.lastHeartbeatAt).Seconds()
		if seconds < 0 {
			seconds = 0
		}
		snap.SecondsSinceHeartbeat = seconds
	}
	return snap
}

func positiveSeconds(d time.Duration) int64 {
	seconds := int64(d / time.Second)
	if seconds < 0 {
		return 0
	}
	return seconds
}

package watchdog

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"
)

var testStart = time.Date(2026, 12, 27, 12, 0, 0, 0, time.UTC)

func testConfig() Config {
	return Config{
		InstanceID:     "primary",
		Timeout:        90 * time.Second,
		CheckInterval:  5 * time.Second,
		StartupGrace:   120 * time.Second,
		RepeatInterval: 15 * time.Minute,
		NotifyTimeout:  2 * time.Second,
	}
}

func discardLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(io.Discard, nil))
}

func shutdownTestMonitor(t *testing.T, monitor *Monitor) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := monitor.Shutdown(ctx); err != nil {
		t.Errorf("Shutdown: %v", err)
	}
}

func newTestMonitor(t *testing.T, cfg Config, notifiers ...Notifier) (*Monitor, *FakeClock) {
	t.Helper()
	clock := NewFakeClock(testStart)
	dispatcher := NewDispatcher(notifiers, WithRetry(0, 0))
	monitor := NewMonitor(cfg, clock, dispatcher, discardLogger())
	t.Cleanup(func() {
		shutdownTestMonitor(t, monitor)
	})
	return monitor, clock
}

func waitForIdle(t *testing.T, monitor *Monitor) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := monitor.WaitForIdle(ctx); err != nil {
		t.Fatalf("WaitForIdle: %v", err)
	}
}

func testHeartbeat(instanceID string, sentAt time.Time) Heartbeat {
	return Heartbeat{
		InstanceID:      instanceID,
		SentAtUnix:      sentAt.Unix(),
		ActiveIncidents: 0,
	}
}

type recordingNotifier struct {
	name string

	mu     sync.Mutex
	calls  int
	events []Event
	fail   func(call int, event Event) error
}

func (n *recordingNotifier) Name() string { return n.name }

func (n *recordingNotifier) Notify(_ context.Context, event Event) error {
	n.mu.Lock()
	n.calls++
	call := n.calls
	fail := n.fail
	n.mu.Unlock()

	if fail != nil {
		if err := fail(call, event); err != nil {
			return err
		}
	}

	n.mu.Lock()
	n.events = append(n.events, event)
	n.mu.Unlock()
	return nil
}

func (n *recordingNotifier) Events() []Event {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]Event(nil), n.events...)
}

func (n *recordingNotifier) Calls() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.calls
}

func TestStartupGraceWindow(t *testing.T) {
	notifier := &recordingNotifier{name: "test"}
	monitor, clock := newTestMonitor(t, testConfig(), notifier)

	if got := monitor.State(); got != StatePendingFirstHeartbeat {
		t.Fatalf("initial state = %s, want PENDING_FIRST_HEARTBEAT", got)
	}
	if got := monitor.State().MetricValue(); got != 0 {
		t.Fatalf("pending metric value = %d, want 0", got)
	}

	clock.Advance(119 * time.Second)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)
	if got := monitor.State(); got != StatePendingFirstHeartbeat {
		t.Fatalf("state inside grace = %s, want PENDING_FIRST_HEARTBEAT", got)
	}
	if calls := notifier.Calls(); calls != 0 {
		t.Fatalf("notifier calls inside grace = %d, want 0", calls)
	}

	clock.Advance(1 * time.Second)
	monitor.Check(context.Background())
	if got := monitor.State(); got != StateAlerting {
		t.Fatalf("state at grace expiry = %s, want ALERTING", got)
	}
	if got := monitor.State().MetricValue(); got != 2 {
		t.Fatalf("alerting metric value = %d, want 2", got)
	}
	waitForIdle(t, monitor)

	events := notifier.Events()
	if len(events) != 1 {
		t.Fatalf("events = %d, want 1", len(events))
	}
	if events[0].Type != EventHeartbeatLost || events[0].InstanceID != "primary" {
		t.Fatalf("unexpected event: %+v", events[0])
	}
	if events[0].SilentForSeconds != 120 {
		t.Fatalf("silent_for_seconds = %d, want 120", events[0].SilentForSeconds)
	}
	if !events[0].Timestamp.Equal(testStart.Add(120 * time.Second)) {
		t.Fatalf("timestamp = %s, want %s", events[0].Timestamp, testStart.Add(120*time.Second))
	}
	if snap := monitor.Snapshot(); snap.AlertsSentTotal != 1 {
		t.Fatalf("alerts sent = %d, want 1", snap.AlertsSentTotal)
	}
}

func TestHeartbeatBeforeStartupGracePreventsAlert(t *testing.T) {
	notifier := &recordingNotifier{name: "test"}
	monitor, clock := newTestMonitor(t, testConfig(), notifier)

	clock.Advance(30 * time.Second)
	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat: %v", err)
	}
	if got := monitor.State(); got != StateHealthy {
		t.Fatalf("state = %s, want HEALTHY", got)
	}

	clock.Advance(89 * time.Second) // 89s after heartbeat, before timeout
	monitor.Check(context.Background())
	waitForIdle(t, monitor)
	if got := monitor.State(); got != StateHealthy {
		t.Fatalf("state before timeout = %s, want HEALTHY", got)
	}
	if calls := notifier.Calls(); calls != 0 {
		t.Fatalf("notifier calls = %d, want 0", calls)
	}

	clock.Advance(1 * time.Second) // exactly 90s after heartbeat; still past startup grace
	monitor.Check(context.Background())
	if got := monitor.State(); got != StateAlerting {
		t.Fatalf("state after timeout = %s, want ALERTING", got)
	}
	waitForIdle(t, monitor)
	if events := notifier.Events(); len(events) != 1 || events[0].SilentForSeconds != 90 {
		t.Fatalf("unexpected alert events: %+v", events)
	}
}

func TestHeartbeatTimeoutTransition(t *testing.T) {
	notifier := &recordingNotifier{name: "test"}
	monitor, clock := newTestMonitor(t, testConfig(), notifier)

	hb := testHeartbeat("primary", clock.Now())
	if err := monitor.RecordHeartbeat(context.Background(), hb); err != nil {
		t.Fatalf("RecordHeartbeat: %v", err)
	}

	clock.Advance(89 * time.Second)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)
	if got := monitor.State(); got != StateHealthy {
		t.Fatalf("state before timeout = %s, want HEALTHY", got)
	}
	if calls := notifier.Calls(); calls != 0 {
		t.Fatalf("notifier calls before timeout = %d, want 0", calls)
	}

	clock.Advance(1 * time.Second)
	monitor.Check(context.Background())
	if got := monitor.State(); got != StateAlerting {
		t.Fatalf("state at timeout = %s, want ALERTING", got)
	}
	waitForIdle(t, monitor)
	events := notifier.Events()
	if len(events) != 1 {
		t.Fatalf("events = %d, want 1", len(events))
	}
	if events[0].Type != EventHeartbeatLost || events[0].SilentForSeconds != 90 || events[0].Repeat {
		t.Fatalf("unexpected timeout event: %+v", events[0])
	}
	if want := testStart.Add(90 * time.Second); !events[0].Timestamp.Equal(want) {
		t.Fatalf("timestamp = %s, want %s", events[0].Timestamp, want)
	}

	snap := monitor.Snapshot()
	if snap.State != StateAlerting || snap.HeartbeatsTotal != 1 || snap.AlertsSentTotal != 1 {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
	if snap.SecondsSinceHeartbeat != 90 {
		t.Fatalf("seconds since heartbeat = %v, want 90", snap.SecondsSinceHeartbeat)
	}
}

func TestRepeatAlertInterval(t *testing.T) {
	notifier := &recordingNotifier{name: "test"}
	monitor, clock := newTestMonitor(t, testConfig(), notifier)

	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat: %v", err)
	}
	clock.Advance(90 * time.Second)
	monitor.Check(context.Background())
	if got := monitor.State(); got != StateAlerting {
		t.Fatalf("state = %s, want ALERTING", got)
	}
	waitForIdle(t, monitor)

	clock.Advance(15*time.Minute - time.Second)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)
	if calls := notifier.Calls(); calls != 1 {
		t.Fatalf("calls before repeat interval = %d, want 1", calls)
	}

	clock.Advance(1 * time.Second)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)
	events := notifier.Events()
	if len(events) != 2 {
		t.Fatalf("events = %d, want 2", len(events))
	}
	if !events[1].Repeat || events[1].Type != EventHeartbeatLost {
		t.Fatalf("second event should be a repeat alert: %+v", events[1])
	}
	if events[1].SilentForSeconds != 90+15*60 {
		t.Fatalf("repeat silent_for_seconds = %d, want %d", events[1].SilentForSeconds, 90+15*60)
	}

	clock.Advance(15 * time.Minute)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)
	if calls := notifier.Calls(); calls != 3 {
		t.Fatalf("calls after second repeat = %d, want 3", calls)
	}
	if snap := monitor.Snapshot(); snap.AlertsSentTotal != 3 {
		t.Fatalf("alerts sent = %d, want 3", snap.AlertsSentTotal)
	}
}

func TestRecoveryTransitionSendsNoticeOnce(t *testing.T) {
	notifier := &recordingNotifier{name: "test"}
	monitor, clock := newTestMonitor(t, testConfig(), notifier)

	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat: %v", err)
	}
	clock.Advance(90 * time.Second)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)
	if got := monitor.State(); got != StateAlerting {
		t.Fatalf("state = %s, want ALERTING", got)
	}

	clock.Advance(60 * time.Second)
	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat recovery: %v", err)
	}
	if got := monitor.State(); got != StateHealthy {
		t.Fatalf("state after recovery = %s, want HEALTHY", got)
	}
	if got := monitor.State().MetricValue(); got != 1 {
		t.Fatalf("healthy metric value = %d, want 1", got)
	}
	waitForIdle(t, monitor)

	events := notifier.Events()
	if len(events) != 2 {
		t.Fatalf("events = %d, want 2", len(events))
	}
	recovery := events[1]
	if recovery.Type != EventHeartbeatRecovered || recovery.InstanceID != "primary" {
		t.Fatalf("unexpected recovery event: %+v", recovery)
	}
	if recovery.SilentForSeconds != 150 {
		t.Fatalf("recovery silent_for_seconds = %d, want 150", recovery.SilentForSeconds)
	}
	if recovery.Repeat {
		t.Fatalf("recovery event must not be marked repeat")
	}

	// Heartbeats while healthy never re-send recovery notices.
	clock.Advance(10 * time.Second)
	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat while healthy: %v", err)
	}
	monitor.Check(context.Background())
	waitForIdle(t, monitor)
	if calls := notifier.Calls(); calls != 2 {
		t.Fatalf("calls after subsequent heartbeat = %d, want 2", calls)
	}

	snap := monitor.Snapshot()
	if snap.HeartbeatsTotal != 3 || snap.AlertsSentTotal != 1 || snap.RecoveriesSentTotal != 1 {
		t.Fatalf("unexpected totals: %+v", snap)
	}
	if snap.SecondsSinceHeartbeat != 0 {
		t.Fatalf("seconds since heartbeat = %v, want 0", snap.SecondsSinceHeartbeat)
	}
}

type blockingFirstNotifier struct {
	mu      sync.Mutex
	calls   int
	events  []Event
	entered chan struct{}
	release chan struct{}
}

func (n *blockingFirstNotifier) Name() string { return "blocking" }

func (n *blockingFirstNotifier) Notify(_ context.Context, event Event) error {
	n.mu.Lock()
	n.calls++
	call := n.calls
	n.mu.Unlock()
	if call == 1 {
		close(n.entered)
		<-n.release
	}
	n.mu.Lock()
	n.events = append(n.events, event)
	n.mu.Unlock()
	return nil
}

func (n *blockingFirstNotifier) Events() []Event {
	n.mu.Lock()
	defer n.mu.Unlock()
	return append([]Event(nil), n.events...)
}

func TestHeartbeatAndRecoveryAreNotBlockedBySlowNotifications(t *testing.T) {
	notifier := &blockingFirstNotifier{
		entered: make(chan struct{}),
		release: make(chan struct{}),
	}
	monitor, clock := newTestMonitor(t, testConfig(), notifier)

	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat: %v", err)
	}
	clock.Advance(90 * time.Second)

	// Check must enqueue and return without waiting for the blocked notifier.
	checkDone := make(chan struct{})
	go func() {
		monitor.Check(context.Background())
		close(checkDone)
	}()
	select {
	case <-checkDone:
	case <-time.After(time.Second):
		t.Fatal("Check blocked on slow notification delivery")
	}
	select {
	case <-notifier.entered:
	case <-time.After(time.Second):
		t.Fatal("notification worker did not start alert delivery")
	}

	// A heartbeat with an already-canceled request context must still be
	// accepted immediately and enqueue a recovery notice while the alert
	// delivery is still blocked.
	clock.Advance(30 * time.Second)
	requestCtx, cancelRequest := context.WithCancel(context.Background())
	cancelRequest()
	hbDone := make(chan error, 1)
	go func() {
		hbDone <- monitor.RecordHeartbeat(requestCtx, testHeartbeat("primary", clock.Now()))
	}()
	select {
	case err := <-hbDone:
		if err != nil {
			t.Fatalf("RecordHeartbeat with canceled request context: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("RecordHeartbeat blocked on slow notification delivery")
	}
	if got := monitor.State(); got != StateHealthy {
		t.Fatalf("state while alert delivery is blocked = %s, want HEALTHY", got)
	}
	if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 2 || snap.AlertsSentTotal != 0 {
		t.Fatalf("snapshot while delivery blocked = %+v", snap)
	}

	close(notifier.release)
	waitForIdle(t, monitor)

	events := notifier.Events()
	if len(events) != 2 {
		t.Fatalf("events = %d, want 2", len(events))
	}
	if events[0].Type != EventHeartbeatLost || events[0].Repeat {
		t.Fatalf("first event = %+v, want initial lost alert", events[0])
	}
	if events[1].Type != EventHeartbeatRecovered || events[1].SilentForSeconds != 120 {
		t.Fatalf("second event = %+v, want recovery after 120s", events[1])
	}
	snap := monitor.Snapshot()
	if snap.AlertsSentTotal != 1 || snap.RecoveriesSentTotal != 1 {
		t.Fatalf("snapshot after drain = %+v", snap)
	}
}

func TestStartupAlertRecoversWithFirstHeartbeat(t *testing.T) {
	notifier := &recordingNotifier{name: "test"}
	monitor, clock := newTestMonitor(t, testConfig(), notifier)

	clock.Advance(120 * time.Second)
	monitor.Check(context.Background())
	if got := monitor.State(); got != StateAlerting {
		t.Fatalf("state = %s, want ALERTING", got)
	}
	waitForIdle(t, monitor)

	clock.Advance(30 * time.Second)
	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("custom-instance", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat: %v", err)
	}
	waitForIdle(t, monitor)
	events := notifier.Events()
	if len(events) != 2 {
		t.Fatalf("events = %d, want 2", len(events))
	}
	if events[0].Type != EventHeartbeatLost || events[0].SilentForSeconds != 120 {
		t.Fatalf("unexpected startup alert: %+v", events[0])
	}
	if events[1].Type != EventHeartbeatRecovered || events[1].InstanceID != "custom-instance" || events[1].SilentForSeconds != 150 {
		t.Fatalf("unexpected startup recovery: %+v", events[1])
	}
	if snap := monitor.Snapshot(); snap.InstanceID != "custom-instance" || snap.State != StateHealthy {
		t.Fatalf("unexpected snapshot: %+v", snap)
	}
}

func TestMultipleNotifiersIndependentDeliveryAndRetryTracking(t *testing.T) {
	good := &recordingNotifier{name: "good"}
	flaky := &recordingNotifier{name: "flaky", fail: func(call int, _ Event) error {
		if call == 1 {
			return errors.New("temporary failure")
		}
		return nil
	}}
	broken := &recordingNotifier{name: "broken", fail: func(_ int, _ Event) error {
		return errors.New("permanent failure")
	}}

	clock := NewFakeClock(testStart)
	dispatcher := NewDispatcher(
		[]Notifier{good, flaky, broken},
		WithRetry(1, 0),
		WithSleepFunc(func(ctx context.Context, _ time.Duration) error { return ctx.Err() }),
	)
	monitor := NewMonitor(testConfig(), clock, dispatcher, discardLogger())
	t.Cleanup(func() { shutdownTestMonitor(t, monitor) })

	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat: %v", err)
	}
	clock.Advance(90 * time.Second)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)

	if got := len(good.Events()); got != 1 {
		t.Fatalf("good events = %d, want 1", got)
	}
	if got := flaky.Calls(); got != 2 {
		t.Fatalf("flaky calls = %d, want 2 (one retry)", got)
	}
	if got := len(flaky.Events()); got != 1 {
		t.Fatalf("flaky events = %d, want 1", got)
	}
	if got := broken.Calls(); got != 2 {
		t.Fatalf("broken calls = %d, want 2 (one retry)", got)
	}

	stats := monitor.Stats()
	if len(stats) != 3 {
		t.Fatalf("stats entries = %d, want 3", len(stats))
	}
	byName := make(map[string]NotifierStats, len(stats))
	for _, stat := range stats {
		byName[stat.Name] = stat
	}
	if stat := byName["good"]; stat.Attempts != 1 || stat.Successes != 1 || stat.Retries != 0 || stat.Failures != 0 {
		t.Fatalf("unexpected good stats: %+v", stat)
	}
	if stat := byName["flaky"]; stat.Attempts != 2 || stat.Successes != 1 || stat.Retries != 1 || stat.Failures != 0 || stat.ConsecutiveFailures != 0 {
		t.Fatalf("unexpected flaky stats: %+v", stat)
	}
	if stat := byName["broken"]; stat.Attempts != 2 || stat.Successes != 0 || stat.Retries != 1 || stat.Failures != 1 || stat.ConsecutiveFailures != 1 || stat.LastError == "" {
		t.Fatalf("unexpected broken stats: %+v", stat)
	}

	// Two of three notifiers succeeded, so two alert deliveries were sent.
	if snap := monitor.Snapshot(); snap.AlertsSentTotal != 2 {
		t.Fatalf("alerts sent = %d, want 2", snap.AlertsSentTotal)
	}

	// A repeat alert keeps failing independently and increments consecutive failures.
	clock.Advance(15 * time.Minute)
	monitor.Check(context.Background())
	waitForIdle(t, monitor)
	for _, stat := range monitor.Stats() {
		if stat.Name == "broken" {
			if stat.Failures != 2 || stat.ConsecutiveFailures != 2 || stat.Attempts != 4 || stat.Retries != 2 {
				t.Fatalf("unexpected broken repeat stats: %+v", stat)
			}
		}
		if stat.Name == "good" && (stat.Successes != 2 || stat.Attempts != 2) {
			t.Fatalf("unexpected good repeat stats: %+v", stat)
		}
	}
}

func TestShutdownDrainsQueuedNotifications(t *testing.T) {
	notifier := &recordingNotifier{name: "test"}
	monitor, clock := newTestMonitor(t, testConfig(), notifier)

	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat: %v", err)
	}
	clock.Advance(90 * time.Second)
	monitor.Check(context.Background())
	clock.Advance(30 * time.Second)
	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("RecordHeartbeat recovery: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := monitor.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown: %v", err)
	}
	if events := notifier.Events(); len(events) != 2 {
		t.Fatalf("events after Shutdown drain = %d, want 2", len(events))
	}
	if snap := monitor.Snapshot(); snap.AlertsSentTotal != 1 || snap.RecoveriesSentTotal != 1 {
		t.Fatalf("counters after Shutdown drain = %+v", snap)
	}
	// Shutdown is idempotent.
	if err := monitor.Shutdown(context.Background()); err != nil {
		t.Fatalf("second Shutdown: %v", err)
	}
}

func TestRecordHeartbeatRejectsInvalidPayload(t *testing.T) {
	monitor, _ := newTestMonitor(t, testConfig())
	cases := []Heartbeat{
		{InstanceID: "", SentAtUnix: testStart.Unix()},
		{InstanceID: "primary", SentAtUnix: 0},
		{InstanceID: "primary", SentAtUnix: testStart.Unix(), ActiveIncidents: -1},
	}
	for _, hb := range cases {
		if err := monitor.RecordHeartbeat(context.Background(), hb); !errors.Is(err, ErrInvalidHeartbeat) {
			t.Fatalf("RecordHeartbeat(%+v) error = %v, want ErrInvalidHeartbeat", hb, err)
		}
	}
	if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 0 || snap.State != StatePendingFirstHeartbeat {
		t.Fatalf("invalid heartbeats changed state: %+v", snap)
	}
}

func TestHeartbeatInstanceIdentityEnforcement(t *testing.T) {
	cfg := testConfig()
	cfg.EnforceInstanceID = true
	cfg.InstanceID = "primary"
	monitor, clock := newTestMonitor(t, cfg)

	err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("other-instance", clock.Now()))
	if !errors.Is(err, ErrInvalidHeartbeat) {
		t.Fatalf("mismatched instance error = %v, want ErrInvalidHeartbeat", err)
	}
	if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 0 || snap.State != StatePendingFirstHeartbeat {
		t.Fatalf("mismatched heartbeat changed state: %+v", snap)
	}
	if err := monitor.RecordHeartbeat(context.Background(), testHeartbeat("primary", clock.Now())); err != nil {
		t.Fatalf("matching heartbeat rejected: %v", err)
	}
	if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 1 || snap.InstanceID != "primary" {
		t.Fatalf("matching heartbeat snapshot: %+v", snap)
	}
}

func TestHeartbeatTimestampFreshnessAndOrdering(t *testing.T) {
	t.Run("stale beyond five minutes rejected", func(t *testing.T) {
		monitor, _ := newTestMonitor(t, testConfig())
		hb := testHeartbeat("primary", testStart.Add(-5*time.Minute-time.Second))
		if err := monitor.RecordHeartbeat(context.Background(), hb); !errors.Is(err, ErrInvalidHeartbeat) {
			t.Fatalf("stale heartbeat error = %v, want ErrInvalidHeartbeat", err)
		}
		if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 0 {
			t.Fatalf("stale heartbeat counted: %+v", snap)
		}
	})

	t.Run("five minute old boundary accepted", func(t *testing.T) {
		monitor, _ := newTestMonitor(t, testConfig())
		hb := testHeartbeat("primary", testStart.Add(-5*time.Minute))
		if err := monitor.RecordHeartbeat(context.Background(), hb); err != nil {
			t.Fatalf("boundary heartbeat rejected: %v", err)
		}
	})

	t.Run("future skew over sixty seconds rejected", func(t *testing.T) {
		monitor, _ := newTestMonitor(t, testConfig())
		hb := testHeartbeat("primary", testStart.Add(MaxHeartbeatFutureSkew+time.Second))
		if err := monitor.RecordHeartbeat(context.Background(), hb); !errors.Is(err, ErrInvalidHeartbeat) {
			t.Fatalf("future heartbeat error = %v, want ErrInvalidHeartbeat", err)
		}
		if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 0 {
			t.Fatalf("future heartbeat counted: %+v", snap)
		}
	})

	t.Run("future skew boundary accepted", func(t *testing.T) {
		monitor, _ := newTestMonitor(t, testConfig())
		hb := testHeartbeat("primary", testStart.Add(MaxHeartbeatFutureSkew))
		if err := monitor.RecordHeartbeat(context.Background(), hb); err != nil {
			t.Fatalf("future boundary heartbeat rejected: %v", err)
		}
	})

	t.Run("out of order and replayed timestamps rejected", func(t *testing.T) {
		monitor, _ := newTestMonitor(t, testConfig())
		first := testHeartbeat("primary", testStart.Add(-10*time.Second))
		if err := monitor.RecordHeartbeat(context.Background(), first); err != nil {
			t.Fatalf("first heartbeat: %v", err)
		}
		older := testHeartbeat("primary", testStart.Add(-20*time.Second))
		if err := monitor.RecordHeartbeat(context.Background(), older); !errors.Is(err, ErrInvalidHeartbeat) {
			t.Fatalf("out-of-order heartbeat error = %v, want ErrInvalidHeartbeat", err)
		}
		if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 1 {
			t.Fatalf("out-of-order heartbeat counted: %+v", snap)
		}
		// Equal timestamps (retransmission) are not older and remain accepted.
		if err := monitor.RecordHeartbeat(context.Background(), first); err != nil {
			t.Fatalf("equal timestamp heartbeat: %v", err)
		}
		newer := testHeartbeat("primary", testStart.Add(-5*time.Second))
		if err := monitor.RecordHeartbeat(context.Background(), newer); err != nil {
			t.Fatalf("newer heartbeat: %v", err)
		}
		if snap := monitor.Snapshot(); snap.HeartbeatsTotal != 3 {
			t.Fatalf("heartbeat total = %d, want 3", snap.HeartbeatsTotal)
		}
	})

	t.Run("stale window grows with timeout above five minutes", func(t *testing.T) {
		cfg := testConfig()
		cfg.Timeout = 10 * time.Minute
		monitor, _ := newTestMonitor(t, cfg)
		eightMinutesOld := testHeartbeat("primary", testStart.Add(-8*time.Minute))
		if err := monitor.RecordHeartbeat(context.Background(), eightMinutesOld); err != nil {
			t.Fatalf("heartbeat within extended timeout rejected: %v", err)
		}

		other, _ := newTestMonitor(t, cfg)
		tooOld := testHeartbeat("primary", testStart.Add(-10*time.Minute-time.Second))
		if err := other.RecordHeartbeat(context.Background(), tooOld); !errors.Is(err, ErrInvalidHeartbeat) {
			t.Fatalf("heartbeat older than timeout error = %v, want ErrInvalidHeartbeat", err)
		}
	})
}

func TestNormalizedDefaults(t *testing.T) {
	cfg := Config{}.normalized()
	if cfg.InstanceID != DefaultInstanceID ||
		cfg.Timeout != DefaultTimeout ||
		cfg.CheckInterval != DefaultCheckInterval ||
		cfg.StartupGrace != DefaultStartupGrace ||
		cfg.RepeatInterval != DefaultRepeatInterval ||
		cfg.NotifyTimeout != DefaultNotifyTimeout ||
		cfg.EnforceInstanceID {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}
}

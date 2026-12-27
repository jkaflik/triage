package watchdog

import (
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	// DefaultTimeout is how long the watchdog waits without a heartbeat
	// before declaring the watched instance unavailable.
	DefaultTimeout = 90 * time.Second
	// DefaultCheckInterval is how often the monitor evaluates its state.
	DefaultCheckInterval = 5 * time.Second
	// DefaultStartupGrace gives a freshly started watchdog time to receive
	// its first heartbeat before raising an alert.
	DefaultStartupGrace = 120 * time.Second
	// DefaultRepeatInterval is how often an alert is re-sent while the
	// watched instance remains silent.
	DefaultRepeatInterval = 15 * time.Minute
	// DefaultNotifyTimeout bounds a single outbound notification request.
	DefaultNotifyTimeout = 10 * time.Second
	// DefaultNotifyRetries is the number of additional delivery attempts.
	DefaultNotifyRetries = 1
	// DefaultNotifyRetryBackoff is the delay between delivery attempts.
	DefaultNotifyRetryBackoff = 250 * time.Millisecond
	// DefaultInstanceID is used when no instance identifier is configured.
	DefaultInstanceID = "primary"
	// MaxHeartbeatFutureSkew is the maximum accepted clock skew into the future
	// for a heartbeat sent_at_unix timestamp.
	MaxHeartbeatFutureSkew = 60 * time.Second
	// MinHeartbeatStaleWindow is the minimum accepted heartbeat age; the
	// effective limit is max(Timeout, MinHeartbeatStaleWindow).
	MinHeartbeatStaleWindow = 5 * time.Minute
)

// State is the deterministic state of the dead man's switch monitor.
type State int

const (
	// StatePendingFirstHeartbeat means the monitor has not yet seen a
	// heartbeat and is still inside its startup grace window or waiting for
	// the first successful check after it.
	StatePendingFirstHeartbeat State = iota
	// StateHealthy means a valid heartbeat was received recently.
	StateHealthy
	// StateAlerting means the heartbeat has disappeared and alerts are being
	// sent, including periodic repeats until recovery.
	StateAlerting
	// StateRecovered is a transient state entered when a heartbeat arrives
	// while ALERTING. The recovery notification is dispatched during this
	// state, after which the monitor rests in HEALTHY.
	StateRecovered
)

// String returns the stable, human-readable state name used by /healthz.
func (s State) String() string {
	switch s {
	case StatePendingFirstHeartbeat:
		return "PENDING_FIRST_HEARTBEAT"
	case StateHealthy:
		return "HEALTHY"
	case StateAlerting:
		return "ALERTING"
	case StateRecovered:
		return "RECOVERED"
	default:
		return "UNKNOWN"
	}
}

// MetricValue returns the Prometheus gauge value for the state.
// 0=pending, 1=healthy, 2=alerting. The transient RECOVERED state is reported
// as healthy (1).
func (s State) MetricValue() int {
	switch s {
	case StatePendingFirstHeartbeat:
		return 0
	case StateHealthy, StateRecovered:
		return 1
	case StateAlerting:
		return 2
	default:
		return 0
	}
}

// Config controls the monitor's timing behaviour.
type Config struct {
	// InstanceID identifies the watched instance in alerts.
	InstanceID string
	// EnforceInstanceID rejects heartbeats whose instance_id does not match
	// InstanceID. It is enabled when WATCHDOG_INSTANCE_ID is explicitly set.
	EnforceInstanceID bool
	// Timeout is the maximum silence after a heartbeat before alerting.
	Timeout time.Duration
	// CheckInterval is the monitor loop period.
	CheckInterval time.Duration
	// StartupGrace is the maximum time to wait for the first heartbeat.
	StartupGrace time.Duration
	// RepeatInterval is how often alerts repeat while still silent.
	RepeatInterval time.Duration
	// NotifyTimeout bounds one outbound notification request.
	NotifyTimeout time.Duration
}

// DefaultConfig returns the production defaults.
func DefaultConfig() Config {
	return Config{
		InstanceID:     DefaultInstanceID,
		Timeout:        DefaultTimeout,
		CheckInterval:  DefaultCheckInterval,
		StartupGrace:   DefaultStartupGrace,
		RepeatInterval: DefaultRepeatInterval,
		NotifyTimeout:  DefaultNotifyTimeout,
	}
}

func (c Config) normalized() Config {
	if strings.TrimSpace(c.InstanceID) == "" {
		c.InstanceID = DefaultInstanceID
	}
	if c.Timeout <= 0 {
		c.Timeout = DefaultTimeout
	}
	if c.CheckInterval <= 0 {
		c.CheckInterval = DefaultCheckInterval
	}
	if c.StartupGrace <= 0 {
		c.StartupGrace = DefaultStartupGrace
	}
	if c.RepeatInterval <= 0 {
		c.RepeatInterval = DefaultRepeatInterval
	}
	if c.NotifyTimeout <= 0 {
		c.NotifyTimeout = DefaultNotifyTimeout
	}
	return c
}

// Heartbeat is the minimal, non-sensitive payload accepted by
// POST /v1/heartbeat. APNSDeviceTokens is an optional device-token inventory
// sent by triage-server; the watchdog accepts it but does not store or expose
// it.
type Heartbeat struct {
	InstanceID       string   `json:"instance_id"`
	SentAtUnix       int64    `json:"sent_at_unix"`
	ActiveIncidents  int      `json:"active_incidents"`
	APNSDeviceTokens []string `json:"apns_device_tokens,omitempty"`
}

// Validate checks the minimal heartbeat contract.
func (h Heartbeat) Validate() error {
	if strings.TrimSpace(h.InstanceID) == "" {
		return errors.New("instance_id is required")
	}
	if len(h.InstanceID) > 128 {
		return errors.New("instance_id is too long")
	}
	if h.SentAtUnix <= 0 {
		return errors.New("sent_at_unix must be a positive Unix timestamp")
	}
	if h.ActiveIncidents < 0 {
		return errors.New("active_incidents must be non-negative")
	}
	return nil
}

// EventType identifies an outbound watchdog notification.
type EventType string

const (
	// EventHeartbeatLost is sent when the heartbeat disappears and on every
	// repeat while it remains missing.
	EventHeartbeatLost EventType = "heartbeat_lost"
	// EventHeartbeatRecovered is sent once when a heartbeat arrives after an
	// alerting period.
	EventHeartbeatRecovered EventType = "heartbeat_recovered"
)

// Event is the normalized, text-only notification passed to Notifiers.
type Event struct {
	Type             EventType
	InstanceID       string
	SilentForSeconds int64
	Timestamp        time.Time
	Repeat           bool
}

// Snapshot is a consistent point-in-time view of monitor state.
type Snapshot struct {
	State                 State
	InstanceID            string
	StartedAt             time.Time
	LastHeartbeatAt       time.Time
	HasHeartbeat          bool
	LastAlertAt           time.Time
	SecondsSinceHeartbeat float64
	HeartbeatsTotal       uint64
	AlertsSentTotal       uint64
	RecoveriesSentTotal   uint64
	NotifierStats         []NotifierStats
}

// HeartbeatResponse is returned by a successful POST /v1/heartbeat.
type HeartbeatResponse struct {
	Status            string `json:"status"`
	InstanceID        string `json:"instance_id"`
	MonitorState      string `json:"monitor_state"`
	LastHeartbeatUnix int64  `json:"last_heartbeat_unix"`
}

// HealthResponse is returned by GET /healthz.
type HealthResponse struct {
	Status                string  `json:"status"`
	Service               string  `json:"service"`
	MonitorState          string  `json:"monitor_state"`
	LastHeartbeatUnix     int64   `json:"last_heartbeat_unix"`
	SecondsSinceHeartbeat float64 `json:"seconds_since_heartbeat"`
}

// StatusResponse is returned by GET /v1/status.
type StatusResponse struct {
	Status                string `json:"status"`
	MonitorState          string `json:"monitor_state"`
	InstanceID            string `json:"instance_id"`
	LastHeartbeatUnix     int64  `json:"last_heartbeat_unix"`
	SecondsSinceHeartbeat *int64 `json:"seconds_since_heartbeat"`
	TimeoutSec            int64  `json:"timeout_sec"`
}

func validateDuration(name string, value time.Duration) error {
	if value <= 0 {
		return fmt.Errorf("%s must be greater than zero", name)
	}
	return nil
}

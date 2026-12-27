package watchdog

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
)

// Notifier delivers one watchdog event to an external channel.
// Implementations must be safe for concurrent use.
type Notifier interface {
	Name() string
	Notify(ctx context.Context, event Event) error
}

// DeliveryResult is the outcome of delivering an event to one notifier.
type DeliveryResult struct {
	Notifier string
	Event    EventType
	Attempts int
	Success  bool
	Err      error
}

// NotifierStats tracks independent delivery health for one notifier.
type NotifierStats struct {
	Name                string
	Attempts            uint64
	Successes           uint64
	Retries             uint64
	Failures            uint64
	ConsecutiveFailures uint64
	LastError           string
	LastAttemptAt       time.Time
	LastSuccessAt       time.Time
}

// Dispatcher fans an event out to all configured notifiers in parallel.
// Each notifier is retried independently, and failure of one notifier never
// prevents delivery through the others.
type Dispatcher struct {
	notifiers    []Notifier
	names        []string
	maxRetries   int
	retryBackoff time.Duration
	sleep        func(context.Context, time.Duration) error

	mu    sync.Mutex
	stats map[string]*NotifierStats
}

// DispatcherOption customizes a Dispatcher.
type DispatcherOption func(*Dispatcher)

// WithRetry sets the number of additional attempts per notifier and the delay
// between attempts. Values below zero are clamped to zero.
func WithRetry(maxRetries int, backoff time.Duration) DispatcherOption {
	return func(d *Dispatcher) {
		if maxRetries < 0 {
			maxRetries = 0
		}
		if backoff < 0 {
			backoff = 0
		}
		d.maxRetries = maxRetries
		d.retryBackoff = backoff
	}
}

// WithSleepFunc overrides the retry backoff sleeper, primarily for tests.
func WithSleepFunc(fn func(context.Context, time.Duration) error) DispatcherOption {
	return func(d *Dispatcher) {
		if fn != nil {
			d.sleep = fn
		}
	}
}

// NewDispatcher creates a dispatcher with default one-retry policy.
func NewDispatcher(notifiers []Notifier, opts ...DispatcherOption) *Dispatcher {
	d := &Dispatcher{
		notifiers:    append([]Notifier(nil), notifiers...),
		maxRetries:   DefaultNotifyRetries,
		retryBackoff: DefaultNotifyRetryBackoff,
		sleep:        sleepWithContext,
		stats:        make(map[string]*NotifierStats, len(notifiers)),
	}
	for _, opt := range opts {
		if opt != nil {
			opt(d)
		}
	}

	// Ensure each notifier has a stable, unique label.
	used := make(map[string]int, len(d.notifiers))
	d.names = make([]string, len(d.notifiers))
	for i, n := range d.notifiers {
		name := ""
		if n != nil {
			name = strings.TrimSpace(n.Name())
		}
		if name == "" {
			name = fmt.Sprintf("notifier-%d", i+1)
		}
		if count := used[name]; count > 0 {
			used[name] = count + 1
			name = fmt.Sprintf("%s-%d", name, count+1)
		} else {
			used[name] = 1
		}
		d.names[i] = name
		d.stats[name] = &NotifierStats{Name: name}
	}
	return d
}

// Notifiers returns the configured notifier names in order.
func (d *Dispatcher) Notifiers() []string {
	return append([]string(nil), d.names...)
}

// NotifyAll delivers event to every notifier. Returned results are in the
// same order as the configured notifiers.
func (d *Dispatcher) NotifyAll(ctx context.Context, event Event) []DeliveryResult {
	results := make([]DeliveryResult, len(d.notifiers))
	var wg sync.WaitGroup
	for i, n := range d.notifiers {
		if n == nil {
			err := errors.New("nil notifier")
			d.recordFailure(d.names[i], err)
			results[i] = DeliveryResult{Notifier: d.names[i], Event: event.Type, Err: err}
			continue
		}
		wg.Add(1)
		go func(idx int, name string, notifier Notifier) {
			defer wg.Done()
			results[idx] = d.deliver(ctx, name, notifier, event)
		}(i, d.names[i], n)
	}
	wg.Wait()
	return results
}

type deliveryRetryStateKey struct{}

type deliveryRetryState struct {
	apnsTokenOutcomes map[string]APNsDeviceOutcome
}

func withDeliveryRetryState(ctx context.Context, state *deliveryRetryState) context.Context {
	return context.WithValue(ctx, deliveryRetryStateKey{}, state)
}

func deliveryRetryStateFromContext(ctx context.Context) *deliveryRetryState {
	state, _ := ctx.Value(deliveryRetryStateKey{}).(*deliveryRetryState)
	return state
}

func (d *Dispatcher) deliver(ctx context.Context, name string, n Notifier, event Event) DeliveryResult {
	result := DeliveryResult{Notifier: name, Event: event.Type}
	retryState := &deliveryRetryState{apnsTokenOutcomes: make(map[string]APNsDeviceOutcome)}
	var lastErr error
	for attempt := 0; attempt <= d.maxRetries; attempt++ {
		if attempt > 0 {
			if err := d.sleep(ctx, d.retryBackoff); err != nil {
				lastErr = err
				break
			}
		}
		if err := ctx.Err(); err != nil {
			lastErr = err
			break
		}

		result.Attempts++
		d.recordAttempt(name, attempt > 0)
		attemptCtx := withDeliveryRetryState(ctx, retryState)
		err := n.Notify(attemptCtx, event)
		if err == nil {
			d.recordSuccess(name)
			result.Success = true
			return result
		}
		lastErr = err
		// Errors that explicitly report themselves as non-retryable
		// (APNs invalid_token, permanent relay 4xx, etc.) are never retried.
		if !isRetryableError(err) {
			break
		}
	}
	if lastErr == nil {
		lastErr = errors.New("delivery failed")
	}
	d.recordFailure(name, lastErr)
	result.Err = lastErr
	return result
}

func (d *Dispatcher) recordAttempt(name string, retry bool) {
	d.mu.Lock()
	defer d.mu.Unlock()
	stats := d.stats[name]
	if stats == nil {
		stats = &NotifierStats{Name: name}
		d.stats[name] = stats
	}
	stats.Attempts++
	if retry {
		stats.Retries++
	}
	stats.LastAttemptAt = time.Now().UTC()
}

func (d *Dispatcher) recordSuccess(name string) {
	d.mu.Lock()
	defer d.mu.Unlock()
	stats := d.stats[name]
	if stats == nil {
		stats = &NotifierStats{Name: name}
		d.stats[name] = stats
	}
	stats.Successes++
	stats.ConsecutiveFailures = 0
	stats.LastError = ""
	stats.LastSuccessAt = time.Now().UTC()
}

func (d *Dispatcher) recordFailure(name string, err error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	stats := d.stats[name]
	if stats == nil {
		stats = &NotifierStats{Name: name}
		d.stats[name] = stats
	}
	stats.Failures++
	stats.ConsecutiveFailures++
	if err != nil {
		stats.LastError = err.Error()
	}
}

// Stats returns a stable, name-sorted copy of per-notifier statistics.
func (d *Dispatcher) Stats() []NotifierStats {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]NotifierStats, 0, len(d.stats))
	for _, stat := range d.stats {
		out = append(out, *stat)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// Stats returns the current per-notifier delivery statistics.
func (m *Monitor) Stats() []NotifierStats {
	return m.dispatcher.Stats()
}

type retryClassifier interface {
	Retryable() bool
}

func isRetryableError(err error) bool {
	var classified retryClassifier
	if errors.As(err, &classified) {
		return classified.Retryable()
	}
	// Generic notifier errors keep the historical retry behaviour.
	return true
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
			return nil
		}
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

// APNsConfig configures the APNs relay notifier.
type APNsConfig struct {
	// RelayURL is the apns-relay base URL. /v1/apns/send is appended unless
	// the URL already ends with that path.
	RelayURL string
	// DeviceTokens are the iOS device tokens that should receive alerts.
	DeviceTokens []string
	// RelayToken is an optional Bearer token for apns-relay.
	RelayToken string
	// Timeout bounds one HTTP request.
	Timeout time.Duration
	// HTTPClient optionally overrides the default client (used by tests).
	HTTPClient *http.Client
}

// APNsNotifier sends text-only critical alerts and recovery notices through
// apns-relay.
type APNsNotifier struct {
	endpoint     string
	deviceTokens []string
	relayToken   string
	client       *http.Client
}

// apnsRelayRequest is the exact JSON contract for apns-relay
// POST /v1/apns/send: one device token per request, Unix seconds timestamp,
// and text-only alert fields.
type apnsRelayRequest struct {
	DeviceToken       string `json:"device_token"`
	Timestamp         int64  `json:"timestamp"`
	PushType          string `json:"push_type"`
	InterruptionLevel string `json:"interruption_level"`
	Title             string `json:"title"`
	Body              string `json:"body"`
	IncidentID        string `json:"incident_id"`
	Severity          string `json:"severity"`
	IsTest            bool   `json:"is_test"`
}

type apnsRelayResponse struct {
	OK           bool   `json:"ok"`
	StatusCode   int    `json:"status_code"`
	ApnsID       string `json:"apns_id"`
	Reason       string `json:"reason"`
	Retryable    bool   `json:"retryable"`
	InvalidToken bool   `json:"invalid_token"`
}

// APNsDeviceOutcome describes one per-device delivery attempt.
type APNsDeviceOutcome struct {
	DeviceToken  string
	OK           bool
	StatusCode   int
	Reason       string
	Retryable    bool
	InvalidToken bool
	Err          error
}

// APNsDeliveryError aggregates per-device outcomes when one or more device
// tokens failed. Retryable reports whether any failed device had a retryable
// error; invalid tokens and other permanent failures are never retried.
type APNsDeliveryError struct {
	Outcomes  []APNsDeviceOutcome
	Succeeded int
	Failed    int
}

// Error returns a concise aggregate failure summary without leaking full
// device tokens.
func (e *APNsDeliveryError) Error() string {
	parts := make([]string, 0, len(e.Outcomes))
	for i, outcome := range e.Outcomes {
		if outcome.OK {
			continue
		}
		detail := "delivery failed"
		if outcome.Err != nil {
			detail = outcome.Err.Error()
		}
		parts = append(parts, fmt.Sprintf("device %d: %s", i+1, detail))
	}
	return fmt.Sprintf("apns relay: %d of %d device deliveries failed: %s",
		e.Failed, len(e.Outcomes), strings.Join(parts, "; "))
}

// Retryable implements retry classification for the dispatcher.
func (e *APNsDeliveryError) Retryable() bool {
	for _, outcome := range e.Outcomes {
		if !outcome.OK && outcome.Retryable && !outcome.InvalidToken {
			return true
		}
	}
	return false
}

// Unwrap exposes each failed per-device error for errors.Is/As inspection.
func (e *APNsDeliveryError) Unwrap() []error {
	errs := make([]error, 0, e.Failed)
	for _, outcome := range e.Outcomes {
		if !outcome.OK && outcome.Err != nil {
			errs = append(errs, outcome.Err)
		}
	}
	return errs
}

// NewAPNsNotifier validates cfg and builds an APNs relay notifier.
func NewAPNsNotifier(cfg APNsConfig) (*APNsNotifier, error) {
	if strings.TrimSpace(cfg.RelayURL) == "" {
		return nil, errors.New("APNs relay URL is required")
	}
	tokens := cleanTokens(cfg.DeviceTokens)
	if len(tokens) == 0 {
		return nil, errors.New("at least one APNs device token is required")
	}
	endpoint, err := relaySendEndpoint(cfg.RelayURL)
	if err != nil {
		return nil, err
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultNotifyTimeout
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: timeout}
	}
	return &APNsNotifier{
		endpoint:     endpoint,
		deviceTokens: tokens,
		relayToken:   strings.TrimSpace(cfg.RelayToken),
		client:       client,
	}, nil
}

// Name implements Notifier.
func (n *APNsNotifier) Name() string { return "apns" }

// Notify implements Notifier. It sends one apns-relay request per configured
// device token and returns an aggregated APNsDeliveryError if any token fails.
func (n *APNsNotifier) Notify(ctx context.Context, event Event) error {
	timestamp := event.Timestamp.Unix()
	if event.Timestamp.IsZero() {
		timestamp = time.Now().Unix()
	}
	base := apnsRelayRequest{
		Timestamp:  timestamp,
		IncidentID: apnsIncidentID(event.InstanceID),
		IsTest:     false,
	}

	switch event.Type {
	case EventHeartbeatLost:
		base.PushType = "critical"
		base.InterruptionLevel = "critical"
		base.Title = "Triage watchdog: heartbeat lost"
		base.Body = fmt.Sprintf("No heartbeat from instance %s for %d seconds.", event.InstanceID, event.SilentForSeconds)
		base.Severity = "critical"
	case EventHeartbeatRecovered:
		base.PushType = "alert"
		base.InterruptionLevel = "time-sensitive"
		base.Title = "Triage watchdog: heartbeat recovered"
		base.Body = fmt.Sprintf("Instance %s is sending heartbeats again after %d seconds.", event.InstanceID, event.SilentForSeconds)
		base.Severity = "info"
	default:
		return fmt.Errorf("apns: unsupported event type %q", event.Type)
	}

	retryState := deliveryRetryStateFromContext(ctx)
	outcomes := make([]APNsDeviceOutcome, 0, len(n.deviceTokens))
	succeeded, failed := 0, 0
	for _, token := range n.deviceTokens {
		if retryState != nil {
			if previous, ok := retryState.apnsTokenOutcomes[token]; ok &&
				(previous.OK || !previous.Retryable || previous.InvalidToken) {
				// Already delivered or permanently failed on an earlier
				// dispatcher attempt: do not send a duplicate request.
				outcomes = append(outcomes, previous)
				if previous.OK {
					succeeded++
				} else {
					failed++
				}
				continue
			}
		}

		outcome := n.sendOne(ctx, token, base)
		outcomes = append(outcomes, outcome)
		if retryState != nil {
			retryState.apnsTokenOutcomes[token] = outcome
		}
		if outcome.OK {
			succeeded++
		} else {
			failed++
		}
	}
	if failed == 0 {
		return nil
	}
	return &APNsDeliveryError{
		Outcomes:  outcomes,
		Succeeded: succeeded,
		Failed:    failed,
	}
}

func (n *APNsNotifier) sendOne(ctx context.Context, token string, base apnsRelayRequest) APNsDeviceOutcome {
	outcome := APNsDeviceOutcome{DeviceToken: token}
	payload := base
	payload.DeviceToken = token

	body, err := json.Marshal(payload)
	if err != nil {
		outcome.Err = fmt.Errorf("encode payload: %w", err)
		return outcome
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, n.endpoint, bytes.NewReader(body))
	if err != nil {
		outcome.Err = fmt.Errorf("create request: %w", err)
		return outcome
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "triage-watchdog/0.1")
	if n.relayToken != "" {
		req.Header.Set("Authorization", "Bearer "+n.relayToken)
	}

	resp, err := n.client.Do(req)
	if err != nil {
		// A transport failure is always safe to retry.
		outcome.Err = fmt.Errorf("request failed: %w", redactURLError(err))
		outcome.Retryable = true
		return outcome
	}
	defer resp.Body.Close()

	responseBody, readErr := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	outcome.StatusCode = resp.StatusCode

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := strings.TrimSpace(string(responseBody))
		if len(snippet) > 256 {
			snippet = snippet[:256]
		}
		outcome.Reason = snippet
		if snippet != "" {
			outcome.Err = fmt.Errorf("relay returned HTTP %d: %s", resp.StatusCode, snippet)
		} else {
			outcome.Err = fmt.Errorf("relay returned HTTP %d", resp.StatusCode)
		}
		outcome.Retryable = resp.StatusCode >= 500
		return outcome
	}
	if readErr != nil {
		outcome.Err = fmt.Errorf("read relay response: %w", readErr)
		outcome.Retryable = true
		return outcome
	}

	var relayResp apnsRelayResponse
	if err := json.Unmarshal(responseBody, &relayResp); err != nil {
		outcome.Err = fmt.Errorf("decode relay response: %w", err)
		outcome.Retryable = false
		return outcome
	}
	if relayResp.StatusCode != 0 {
		outcome.StatusCode = relayResp.StatusCode
	}
	outcome.Reason = relayResp.Reason
	outcome.InvalidToken = relayResp.InvalidToken

	if relayResp.OK {
		outcome.OK = true
		outcome.Retryable = false
		return outcome
	}

	// ok=false is a delivery error. Retry only when the relay marks it
	// retryable and it is not a permanent invalid-token failure.
	outcome.Retryable = relayResp.Retryable && !relayResp.InvalidToken
	details := make([]string, 0, 5)
	if outcome.StatusCode != 0 {
		details = append(details, fmt.Sprintf("status_code=%d", outcome.StatusCode))
	}
	if relayResp.Reason != "" {
		details = append(details, "reason="+relayResp.Reason)
	}
	if relayResp.InvalidToken {
		details = append(details, "invalid_token=true")
	}
	details = append(details, fmt.Sprintf("retryable=%t", outcome.Retryable))
	outcome.Err = errors.New("relay rejected push: " + strings.Join(details, ", "))
	return outcome
}

func apnsIncidentID(instanceID string) string {
	instanceID = strings.TrimSpace(instanceID)
	if instanceID == "" {
		return "watchdog-" + DefaultInstanceID
	}
	return "watchdog-" + instanceID
}

// WebhookConfig configures the generic webhook notifier.
type WebhookConfig struct {
	URL        string
	Token      string
	Timeout    time.Duration
	HTTPClient *http.Client
}

// WebhookNotifier POSTs structured JSON events to an arbitrary HTTP endpoint.
type WebhookNotifier struct {
	endpoint string
	token    string
	client   *http.Client
}

type webhookPayload struct {
	Event            string `json:"event"`
	InstanceID       string `json:"instance_id"`
	SilentForSeconds int64  `json:"silent_for_seconds"`
	Timestamp        string `json:"timestamp"`
}

// NewWebhookNotifier validates cfg and builds a webhook notifier.
func NewWebhookNotifier(cfg WebhookConfig) (*WebhookNotifier, error) {
	raw := strings.TrimSpace(cfg.URL)
	if raw == "" {
		return nil, errors.New("webhook URL is required")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, errors.New("invalid webhook URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("webhook URL must use http or https")
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultNotifyTimeout
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: timeout}
	}
	return &WebhookNotifier{
		endpoint: u.String(),
		token:    strings.TrimSpace(cfg.Token),
		client:   client,
	}, nil
}

// Name implements Notifier.
func (n *WebhookNotifier) Name() string { return "webhook" }

// Notify implements Notifier.
func (n *WebhookNotifier) Notify(ctx context.Context, event Event) error {
	eventName := string(event.Type)
	if eventName == "" {
		return errors.New("webhook: missing event type")
	}
	payload := webhookPayload{
		Event:            eventName,
		InstanceID:       event.InstanceID,
		SilentForSeconds: maxInt64(event.SilentForSeconds, 0),
		Timestamp:        event.Timestamp.UTC().Format(time.RFC3339),
	}
	if err := postJSON(ctx, n.client, n.endpoint, n.token, payload); err != nil {
		return fmt.Errorf("webhook: %w", err)
	}
	return nil
}

func postJSON(ctx context.Context, client *http.Client, endpoint, bearerToken string, payload any) error {
	body, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("encode payload: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("create request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "triage-watchdog/0.1")
	if bearerToken != "" {
		req.Header.Set("Authorization", "Bearer "+bearerToken)
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("request failed: %w", redactURLError(err))
	}
	defer resp.Body.Close()
	responseBody, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := strings.TrimSpace(string(responseBody))
		if snippet != "" {
			return fmt.Errorf("unexpected HTTP status %d: %s", resp.StatusCode, snippet)
		}
		return fmt.Errorf("unexpected HTTP status %d", resp.StatusCode)
	}
	return nil
}

func redactURLError(err error) error {
	// Avoid putting potentially secret-bearing URLs into logs.
	var urlErr *url.Error
	if errors.As(err, &urlErr) && urlErr.Err != nil {
		return urlErr.Err
	}
	return err
}

func relaySendEndpoint(rawURL string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return "", errors.New("invalid APNs relay URL")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", errors.New("APNs relay URL must use http or https")
	}
	path := strings.TrimRight(u.Path, "/")
	if !strings.HasSuffix(path, "/v1/apns/send") {
		path += "/v1/apns/send"
	}
	u.Path = path
	return u.String(), nil
}

// ParseDeviceTokens parses a comma- or whitespace-separated token list,
// trimming entries and removing duplicates while preserving order.
func ParseDeviceTokens(raw string) []string {
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == ',' || unicode.IsSpace(r)
	})
	return cleanTokens(parts)
}

func cleanTokens(tokens []string) []string {
	seen := make(map[string]struct{}, len(tokens))
	out := make([]string, 0, len(tokens))
	for _, token := range tokens {
		token = strings.TrimSpace(token)
		if token == "" {
			continue
		}
		if _, ok := seen[token]; ok {
			continue
		}
		seen[token] = struct{}{}
		out = append(out, token)
	}
	return out
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

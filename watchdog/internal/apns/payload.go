package apns

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"
)

const (
	PushTypeAlert        = "alert"
	PushTypeCritical     = "critical"
	PushTypeLiveActivity = "liveactivity"

	CategoryIncident             = "TRIAGE_INCIDENT"
	CategoryIncidentAlertmanager = "TRIAGE_INCIDENT_ALERTMANAGER"
	CategoryIncidentCritical     = "TRIAGE_INCIDENT_CRITICAL"

	EnvironmentProduction = "production"
	EnvironmentSandbox    = "sandbox"

	liveActivityTopicSuffix = ".push-type.liveactivity"

	productionBaseURL = "https://api.push.apple.com"
	sandboxBaseURL    = "https://api.sandbox.push.apple.com"
)

// SendRequest is the JSON contract for POST /v1/apns/send.
type SendRequest struct {
	DeviceToken string `json:"device_token,omitempty"`
	// APNSToken and Token are accepted as aliases for device_token.
	APNSToken   string `json:"apns_token,omitempty"`
	Token       string `json:"token,omitempty"`
	Environment string `json:"environment,omitempty"`
	PushType    string `json:"push_type,omitempty"`
	Title       string `json:"title,omitempty"`
	Subtitle    string `json:"subtitle,omitempty"`
	Body        string `json:"body,omitempty"`
	IncidentID  string `json:"incident_id,omitempty"`
	// FenceToken carries the optional delivery fence "<term>:<epoch>" when not
	// provided via the X-Triage-Fence header.
	FenceToken string `json:"fence_token,omitempty"`
	// IdempotencyKey carries the optional delivery idempotency key when not
	// provided via the Idempotency-Key header.
	IdempotencyKey    string `json:"idempotency_key,omitempty"`
	DeviceID          string `json:"device_id,omitempty"`
	SourceType        string `json:"source_type,omitempty"`
	Severity          string `json:"severity,omitempty"`
	IsTest            bool   `json:"is_test,omitempty"`
	EscalationStep    any    `json:"escalation_step,omitempty"`
	InterruptionLevel string `json:"interruption_level,omitempty"`
	Event             string `json:"event,omitempty"`
	// AttributesType and Attributes are required for liveactivity start events
	// and map to ActivityKit's aps.attributes-type / aps.attributes fields.
	AttributesType       string         `json:"attributes_type,omitempty"`
	AttributesTypeHyphen string         `json:"attributes-type,omitempty"`
	Attributes           map[string]any `json:"attributes,omitempty"`
	ContentState         map[string]any `json:"content_state,omitempty"`
	Timestamp            int64          `json:"timestamp,omitempty"`
}

// PreparedRequest is a validated APNs request ready to be signed and sent.
type PreparedRequest struct {
	DeviceToken string
	Environment string
	URL         string
	Topic       string
	PushType    string
	Priority    string
	Body        []byte
	Payload     map[string]any
}

// SendResult is the structured response for POST /v1/apns/send and internal
// dispatch attempts. HTTP transport errors use status_code 0.
type SendResult struct {
	OK           bool   `json:"ok"`
	StatusCode   int    `json:"status_code"`
	ApnsID       string `json:"apns_id"`
	Reason       string `json:"reason"`
	Retryable    bool   `json:"retryable"`
	InvalidToken bool   `json:"invalid_token"`
}

// BadRequestResult builds a structured result for relay-side validation errors.
func BadRequestResult(reason string) SendResult {
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "invalid request"
	}
	return SendResult{
		OK:           false,
		StatusCode:   400,
		Reason:       "BadRequest: " + reason,
		Retryable:    false,
		InvalidToken: false,
	}
}

// DecodeSendRequest strictly decodes a relay send request and rejects any
// payload carrying media/binary/image fields or data URIs.
func DecodeSendRequest(data []byte) (SendRequest, error) {
	var req SendRequest
	if err := json.Unmarshal(data, &req); err != nil {
		return SendRequest{}, fmt.Errorf("invalid JSON: %w", err)
	}
	if err := validateRawRequestJSON(data); err != nil {
		return SendRequest{}, err
	}
	return req, nil
}

func validateRawRequestJSON(data []byte) error {
	var root any
	dec := json.NewDecoder(bytes.NewReader(data))
	if err := dec.Decode(&root); err != nil {
		return fmt.Errorf("invalid JSON: %w", err)
	}
	return validateNoMedia(root)
}

func validateNoMedia(value any) error {
	switch v := value.(type) {
	case map[string]any:
		for key, nested := range v {
			if isForbiddenMediaKey(key) || isForbiddenMediaValue(key) {
				return fmt.Errorf("forbidden media field or URL key %q in APNs request", key)
			}
			if err := validateNoMedia(nested); err != nil {
				return err
			}
		}
	case []any:
		for _, item := range v {
			if err := validateNoMedia(item); err != nil {
				return err
			}
		}
	case string:
		if isForbiddenMediaValue(v) {
			return errors.New("image/media URLs and binary data URIs are not allowed in APNs payloads")
		}
	}
	return nil
}

func validateRequestStrings(req SendRequest) error {
	for _, s := range []string{
		req.Title,
		req.Subtitle,
		req.Body,
		req.IncidentID,
		req.DeviceID,
		req.SourceType,
		req.Severity,
		req.InterruptionLevel,
		req.Event,
	} {
		if isForbiddenMediaValue(s) {
			return errors.New("image/media URLs and binary data URIs are not allowed in APNs payloads")
		}
	}
	if len(req.ContentState) > 0 {
		if err := validateNoMedia(map[string]any(req.ContentState)); err != nil {
			return err
		}
	}
	return nil
}

var forbiddenMediaTokens = map[string]bool{
	"image": true, "images": true, "img": true, "imgs": true,
	"photo": true, "photos": true, "picture": true, "pictures": true,
	"video": true, "videos": true, "vid": true, "vids": true,
	"thumbnail": true, "thumbnails": true, "thumb": true, "thumbs": true,
	"snapshot": true, "snapshots": true, "snap": true,
	"attachment": true, "attachments": true,
	"media": true, "binary": true, "base64": true, "blob": true,
	"jpeg": true, "jpg": true, "png": true, "gif": true, "webp": true,
	"heic": true, "heif": true, "bmp": true, "tiff": true,
	"mp4": true, "mov": true, "m4v": true, "webm": true, "mkv": true, "avi": true,
	"hls": true, "m3u8": true, "rtsp": true,
	"recording": true, "recordings": true, "file": true, "files": true,
}

// Media-adjacent words are only rejected alone or when paired with a
// URL/data-ish word, so metadata such as "camera_name" stays allowed.
var mediaContextTokens = map[string]bool{
	"camera": true, "stream": true, "clip": true, "frame": true,
}

var mediaLocationTokens = map[string]bool{
	"url": true, "uri": true, "link": true, "endpoint": true,
	"src": true, "data": true, "bytes": true, "path": true, "blob": true,
}

func isForbiddenMediaKey(key string) bool {
	tokens := splitKeyTokens(key)
	if len(tokens) == 0 {
		return false
	}
	hasContext := false
	hasLocation := false
	for _, token := range tokens {
		if forbiddenMediaTokens[token] {
			return true
		}
		if mediaContextTokens[token] {
			hasContext = true
		}
		if mediaLocationTokens[token] {
			hasLocation = true
		}
	}
	if len(tokens) == 1 && hasContext {
		return true
	}
	return hasContext && hasLocation
}

func splitKeyTokens(key string) []string {
	var tokens []string
	var current []rune
	flush := func() {
		if len(current) > 0 {
			tokens = append(tokens, strings.ToLower(string(current)))
			current = current[:0]
		}
	}

	runes := []rune(key)
	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			flush()
			continue
		}
		if unicode.IsUpper(r) && len(current) > 0 {
			prev := runes[i-1]
			if unicode.IsLower(prev) || unicode.IsDigit(prev) {
				flush()
			} else if unicode.IsUpper(prev) && i+1 < len(runes) && unicode.IsLower(runes[i+1]) {
				flush()
			}
		}
		current = append(current, r)
	}
	flush()
	return tokens
}

var forbiddenMediaExtensions = []string{
	".png", ".jpg", ".jpeg", ".gif", ".webp", ".heic", ".heif", ".bmp", ".tiff", ".tif", ".svg",
	".mp4", ".mov", ".m4v", ".webm", ".mkv", ".avi", ".m3u8",
}

var (
	embeddedURLPattern           = regexp.MustCompile(`(?i)\b[a-z][a-z0-9-]*\.(?:com|net|org|io|app|dev|local|internal|example|info|biz|co|me|tv|xyz|top|site|online|tech|cloud|link|ly|arpa|lan|corp|home|test|invalid)\b(?:[/:?#][^\s]*)?`)
	schemeRelativeURLPattern     = regexp.MustCompile(`(?i)(?:^|[^a-z0-9:])//[^\s/]+`)
	bareIPv4Pattern              = regexp.MustCompile(`(?:^|[^0-9.])(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:$|[^0-9.])`)
	bracketedIPv6Pattern         = regexp.MustCompile(`(?i)\[[0-9a-f:.]*:[0-9a-f:.]*\]`)
	bareIPv6CompressedPattern    = regexp.MustCompile(`(?i)(?:^|[^0-9a-z:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4})*::[0-9a-f]{0,4}(?::[0-9a-f]{0,4})*(?:$|[^0-9a-z:])`)
	bareIPv6FullPattern          = regexp.MustCompile(`(?i)(?:^|[^0-9a-z:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?:$|[^0-9a-z:])`)
	genericDomainEndpointPattern = regexp.MustCompile(`(?i)(?:^|[^a-z0-9.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?::\d{1,5}|[/?#])`)
	dataURIPattern               = regexp.MustCompile(`(?i)(^|[^a-z0-9])data:`)
)

// containsForbiddenContent rejects URL schemes, scheme-relative URLs, bare IP
// literals/endpoints, data URIs, and embedded domain-like URLs anywhere in text.
func containsForbiddenContent(value string) bool {
	if value == "" {
		return false
	}
	lower := strings.ToLower(value)
	if strings.Contains(lower, "://") ||
		strings.Contains(lower, "http://") ||
		strings.Contains(lower, "https://") ||
		strings.Contains(lower, "www.") ||
		strings.Contains(lower, "blob:") ||
		dataURIPattern.MatchString(value) ||
		schemeRelativeURLPattern.MatchString(lower) ||
		bareIPv4Pattern.MatchString(lower) ||
		bracketedIPv6Pattern.MatchString(lower) ||
		bareIPv6CompressedPattern.MatchString(lower) ||
		bareIPv6FullPattern.MatchString(lower) ||
		genericDomainEndpointPattern.MatchString(lower) {
		return true
	}
	return embeddedURLPattern.MatchString(lower)
}

func isForbiddenMediaValue(value string) bool {
	lower := strings.ToLower(strings.TrimSpace(value))
	if lower == "" {
		return false
	}
	if containsForbiddenContent(value) {
		return true
	}
	if strings.HasPrefix(lower, "data:image/") || strings.HasPrefix(lower, "data:video/") || strings.HasPrefix(lower, "data:application/octet-stream") {
		return true
	}
	candidate := lower
	if idx := strings.IndexAny(candidate, "?#"); idx >= 0 {
		candidate = candidate[:idx]
	}
	candidate = strings.TrimRight(candidate, "/")
	for _, ext := range forbiddenMediaExtensions {
		if strings.HasSuffix(candidate, ext) {
			return true
		}
	}
	return false
}

func resolveDeviceToken(req SendRequest) string {
	for _, candidate := range []string{req.DeviceToken, req.APNSToken, req.Token} {
		if trimmed := strings.TrimSpace(candidate); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func validateDeviceToken(token string) error {
	if token == "" {
		return errors.New("device_token is required")
	}
	if len(token) > 512 {
		return errors.New("device_token is too long")
	}
	for _, r := range token {
		if unicode.IsSpace(r) || unicode.IsControl(r) || r == '/' || r == '?' || r == '#' {
			return errors.New("device_token contains invalid characters")
		}
	}
	return nil
}

func normalizeEnvironment(env, defaultEnv string) (string, error) {
	normalized := strings.ToLower(strings.TrimSpace(env))
	if normalized == "" {
		normalized = strings.ToLower(strings.TrimSpace(defaultEnv))
	}
	if normalized == "" {
		normalized = EnvironmentProduction
	}
	switch normalized {
	case EnvironmentProduction:
		return EnvironmentProduction, nil
	case EnvironmentSandbox, "development":
		return EnvironmentSandbox, nil
	default:
		return "", fmt.Errorf("environment must be %q, %q, or %q", EnvironmentProduction, EnvironmentSandbox, "development")
	}
}

func normalizeEscalationStep(step any) (any, error) {
	switch v := step.(type) {
	case nil:
		return 0, nil
	case string:
		return v, nil
	case int:
		if v < 0 {
			return nil, errors.New("escalation_step must be non-negative")
		}
		return v, nil
	case int8:
		if v < 0 {
			return nil, errors.New("escalation_step must be non-negative")
		}
		return int64(v), nil
	case int16:
		if v < 0 {
			return nil, errors.New("escalation_step must be non-negative")
		}
		return int64(v), nil
	case int32:
		if v < 0 {
			return nil, errors.New("escalation_step must be non-negative")
		}
		return int64(v), nil
	case int64:
		if v < 0 {
			return nil, errors.New("escalation_step must be non-negative")
		}
		return v, nil
	case uint:
		return int64(v), nil
	case uint8:
		return int64(v), nil
	case uint16:
		return int64(v), nil
	case uint32:
		return int64(v), nil
	case uint64:
		if v > math.MaxInt64 {
			return nil, errors.New("escalation_step is too large")
		}
		return int64(v), nil
	case float32:
		return normalizeFloatStep(float64(v))
	case float64:
		return normalizeFloatStep(v)
	case json.Number:
		if i, err := v.Int64(); err == nil {
			if i < 0 {
				return nil, errors.New("escalation_step must be non-negative")
			}
			return i, nil
		}
		f, err := v.Float64()
		if err != nil {
			return nil, errors.New("escalation_step must be a non-negative integer or string")
		}
		return normalizeFloatStep(f)
	default:
		return nil, errors.New("escalation_step must be a non-negative integer or string")
	}
}

func normalizeFloatStep(f float64) (any, error) {
	if math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f {
		return nil, errors.New("escalation_step must be a non-negative integer or string")
	}
	if f < 0 {
		return nil, errors.New("escalation_step must be non-negative")
	}
	if f > math.MaxInt64 {
		return nil, errors.New("escalation_step is too large")
	}
	return int64(f), nil
}

func buildPreparedRequest(req SendRequest, bundleID, defaultEnv, baseURLOverride string, now time.Time) (*PreparedRequest, error) {
	if strings.TrimSpace(bundleID) == "" {
		return nil, errors.New("APNs bundle ID is not configured")
	}
	token := resolveDeviceToken(req)
	if err := validateDeviceToken(token); err != nil {
		return nil, err
	}
	if err := validateRequestStrings(req); err != nil {
		return nil, err
	}
	env, err := normalizeEnvironment(req.Environment, defaultEnv)
	if err != nil {
		return nil, err
	}

	pushType := strings.ToLower(strings.TrimSpace(req.PushType))
	var (
		payload    map[string]any
		topic      string
		headerPush string
	)
	switch pushType {
	case PushTypeAlert, PushTypeCritical:
		aps, custom, err := buildAlertPayload(req, pushType == PushTypeCritical)
		if err != nil {
			return nil, err
		}
		payload = custom
		payload["aps"] = aps
		topic = bundleID
		headerPush = "alert"
	case PushTypeLiveActivity:
		aps, err := buildLiveActivityPayload(req, now)
		if err != nil {
			return nil, err
		}
		payload = map[string]any{"aps": aps}
		topic = bundleID + liveActivityTopicSuffix
		headerPush = "liveactivity"
	case "":
		return nil, errors.New("push_type is required")
	default:
		return nil, fmt.Errorf("unsupported push_type %q", req.PushType)
	}

	if deviceID := strings.TrimSpace(req.DeviceID); deviceID != "" {
		payload["device_id"] = deviceID
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return nil, fmt.Errorf("encode APNs payload: %w", err)
	}
	if err := validateSerializedPayload(body); err != nil {
		return nil, err
	}

	baseURL := baseURLForEnvironment(env, baseURLOverride)
	fullURL := strings.TrimRight(baseURL, "/") + "/3/device/" + url.PathEscape(token)
	return &PreparedRequest{
		DeviceToken: token,
		Environment: env,
		URL:         fullURL,
		Topic:       topic,
		PushType:    headerPush,
		Priority:    "10",
		Body:        body,
		Payload:     payload,
	}, nil
}

func buildAlertPayload(req SendRequest, critical bool) (map[string]any, map[string]any, error) {
	if strings.TrimSpace(req.Body) == "" {
		return nil, nil, errors.New("body is required for alert pushes")
	}

	alert := map[string]any{
		"title": req.Title,
		"body":  req.Body,
	}
	if req.Subtitle != "" {
		alert["subtitle"] = req.Subtitle
	}

	aps := map[string]any{
		"alert": alert,
	}
	if critical {
		aps["sound"] = map[string]any{
			"critical": 1,
			"name":     "default",
			"volume":   1.0,
		}
		aps["interruption-level"] = "critical"
		aps["category"] = CategoryIncidentCritical
	} else {
		level := strings.ToLower(strings.TrimSpace(req.InterruptionLevel))
		if level == "" {
			level = "active"
		}
		if level != "active" && level != "time-sensitive" {
			return nil, nil, errors.New("interruption_level must be active or time-sensitive for alert pushes")
		}
		aps["sound"] = "default"
		aps["interruption-level"] = level
		sourceType := strings.ToLower(strings.TrimSpace(req.SourceType))
		if sourceType == "alertmanager" {
			aps["category"] = CategoryIncidentAlertmanager
		} else {
			aps["category"] = CategoryIncident
		}
	}
	if req.IncidentID != "" {
		aps["thread-id"] = req.IncidentID
		// Allow an opt-in on-device Notification Service Extension to fetch Frigate
		// camera snapshots directly from the local Triage server without ever sending
		// media or URLs through APNs.
		if strings.ToLower(strings.TrimSpace(req.SourceType)) == "frigate" {
			aps["mutable-content"] = 1
		}
	}

	step, err := normalizeEscalationStep(req.EscalationStep)
	if err != nil {
		return nil, nil, err
	}
	custom := map[string]any{
		"incident_id":     req.IncidentID,
		"severity":        req.Severity,
		"is_test":         req.IsTest,
		"escalation_step": step,
	}
	if sourceType := strings.ToLower(strings.TrimSpace(req.SourceType)); sourceType != "" {
		custom["source_type"] = sourceType
	}
	if deviceID := strings.TrimSpace(req.DeviceID); deviceID != "" {
		custom["device_id"] = deviceID
	}
	return aps, custom, nil
}

// validateSerializedPayload re-validates the exact JSON bytes that will be
// handed to APNs, catching any media fields or URLs regardless of how they
// were constructed.
func validateSerializedPayload(body []byte) error {
	var root any
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	if err := dec.Decode(&root); err != nil {
		return fmt.Errorf("invalid serialized APNs payload: %w", err)
	}
	if _, ok := root.(map[string]any); !ok {
		return errors.New("APNs payload must be a JSON object")
	}
	if err := validateNoMedia(root); err != nil {
		return err
	}
	return nil
}

var allowedLiveActivityContentKeys = map[string]struct{}{
	"incident_id":          {},
	"status":               {},
	"activity_state":       {},
	"severity":             {},
	"current_step":         {},
	"escalation_step":      {},
	"next_escalation_unix": {},
	"updated_at":           {},
	"started_at":           {},
	"acknowledged_at":      {},
	"acknowledged_by":      {},
	"is_test":              {},
	"title":                {},
	"subtitle":             {},
	"summary":              {},
	"source":               {},
	"source_type":          {},
	"alert_count":          {},
	"resolved_at":          {},
}

var allowedLiveActivityAttributeKeys = map[string]struct{}{
	"incident_id":          {},
	"title":                {},
	"subtitle":             {},
	"source_type":          {},
	"source":               {},
	"severity":             {},
	"status":               {},
	"summary":              {},
	"device_id":            {},
	"is_test":              {},
	"activity_state":       {},
	"current_step":         {},
	"escalation_step":      {},
	"next_escalation_unix": {},
	"updated_at":           {},
	"started_at":           {},
	"acknowledged_by":      {},
	"alert_count":          {},
}

func validateLiveActivityScalarMap(state map[string]any, allowed map[string]struct{}, fieldName string) error {
	for key, value := range state {
		if isForbiddenMediaKey(key) || isForbiddenMediaValue(key) {
			return fmt.Errorf("forbidden media field or URL key %q in liveactivity %s", key, fieldName)
		}
		if _, ok := allowed[key]; !ok {
			return fmt.Errorf("unsupported liveactivity %s key %q", fieldName, key)
		}
		switch v := value.(type) {
		case string:
			if isForbiddenMediaValue(v) {
				return fmt.Errorf("liveactivity %s %q must not contain URLs or media data", fieldName, key)
			}
		case bool:
		case float64:
			if math.IsNaN(v) || math.IsInf(v, 0) {
				return fmt.Errorf("liveactivity %s %q must be a finite number", fieldName, key)
			}
		case float32:
			if math.IsNaN(float64(v)) || math.IsInf(float64(v), 0) {
				return fmt.Errorf("liveactivity %s %q must be a finite number", fieldName, key)
			}
		case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, json.Number:
		default:
			return fmt.Errorf("liveactivity %s %q must be a string, number, or boolean", fieldName, key)
		}
	}
	return nil
}

func validateLiveActivityContentState(state map[string]any) error {
	return validateLiveActivityScalarMap(state, allowedLiveActivityContentKeys, "content_state")
}

func validateLiveActivityAttributes(attrs map[string]any) error {
	return validateLiveActivityScalarMap(attrs, allowedLiveActivityAttributeKeys, "attributes")
}

func resolveAttributesType(req SendRequest) string {
	if trimmed := strings.TrimSpace(req.AttributesType); trimmed != "" {
		return trimmed
	}
	return strings.TrimSpace(req.AttributesTypeHyphen)
}

func buildLiveActivityPayload(req SendRequest, now time.Time) (map[string]any, error) {
	event := strings.ToLower(strings.TrimSpace(req.Event))
	switch event {
	case "start", "update", "end":
	case "":
		return nil, errors.New("event is required for liveactivity pushes")
	default:
		return nil, fmt.Errorf("unsupported liveactivity event %q (expected start, update, or end)", req.Event)
	}

	contentState := req.ContentState
	if contentState == nil {
		contentState = map[string]any{}
	}
	if err := validateLiveActivityContentState(contentState); err != nil {
		return nil, err
	}

	aps := map[string]any{
		"event":         event,
		"content-state": contentState,
	}

	if event == "start" {
		attributesType := resolveAttributesType(req)
		if attributesType == "" {
			return nil, errors.New("attributes_type is required for liveactivity start events")
		}
		if isForbiddenMediaValue(attributesType) {
			return nil, errors.New("attributes_type must not contain URLs or media data")
		}
		if req.Attributes == nil {
			return nil, errors.New("attributes is required for liveactivity start events")
		}
		if err := validateLiveActivityAttributes(req.Attributes); err != nil {
			return nil, err
		}
		aps["attributes-type"] = attributesType
		aps["attributes"] = req.Attributes
	}

	timestamp := req.Timestamp
	if timestamp == 0 {
		timestamp = now.Unix()
	} else if timestamp < 0 {
		return nil, errors.New("timestamp must be non-negative")
	}
	aps["timestamp"] = timestamp

	return aps, nil
}

type forwardSendRequest struct {
	DeviceToken       string          `json:"device_token,omitempty"`
	Environment       string          `json:"environment,omitempty"`
	PushType          string          `json:"push_type,omitempty"`
	Title             string          `json:"title,omitempty"`
	Subtitle          string          `json:"subtitle,omitempty"`
	Body              string          `json:"body,omitempty"`
	IncidentID        string          `json:"incident_id,omitempty"`
	DeviceID          string          `json:"device_id,omitempty"`
	SourceType        string          `json:"source_type,omitempty"`
	Severity          string          `json:"severity,omitempty"`
	IsTest            bool            `json:"is_test,omitempty"`
	EscalationStep    any             `json:"escalation_step,omitempty"`
	InterruptionLevel string          `json:"interruption_level,omitempty"`
	Event             string          `json:"event,omitempty"`
	AttributesType    string          `json:"attributes_type,omitempty"`
	Attributes        *map[string]any `json:"attributes,omitempty"`
	ContentState      *map[string]any `json:"content_state,omitempty"`
	Timestamp         int64           `json:"timestamp,omitempty"`
}

// SanitizeForForward validates req through the full local APNs privacy and
// schema pipeline and re-encodes only canonical, validated fields so arbitrary
// unmodeled JSON properties can never leave the local network.
func SanitizeForForward(req SendRequest, now time.Time) ([]byte, error) {
	prepared, err := buildPreparedRequest(req, "com.example.forward", EnvironmentProduction, "", now)
	if err != nil {
		return nil, err
	}
	pushType := strings.ToLower(strings.TrimSpace(req.PushType))
	clean := forwardSendRequest{
		DeviceToken: prepared.DeviceToken,
		PushType:    pushType,
		DeviceID:    strings.TrimSpace(req.DeviceID),
	}
	if strings.TrimSpace(req.Environment) != "" {
		clean.Environment = prepared.Environment
	}
	switch pushType {
	case PushTypeAlert, PushTypeCritical:
		clean.Title = req.Title
		clean.Subtitle = req.Subtitle
		clean.Body = req.Body
		clean.IncidentID = req.IncidentID
		clean.SourceType = strings.ToLower(strings.TrimSpace(req.SourceType))
		clean.Severity = req.Severity
		clean.IsTest = req.IsTest
		if req.EscalationStep != nil {
			step, err := normalizeEscalationStep(req.EscalationStep)
			if err != nil {
				return nil, err
			}
			clean.EscalationStep = step
		}
		if pushType == PushTypeAlert {
			clean.InterruptionLevel = strings.ToLower(strings.TrimSpace(req.InterruptionLevel))
		}
	case PushTypeLiveActivity:
		event := strings.ToLower(strings.TrimSpace(req.Event))
		clean.Event = event
		clean.IncidentID = req.IncidentID
		if req.ContentState != nil {
			cs := req.ContentState
			clean.ContentState = &cs
		}
		clean.Timestamp = req.Timestamp
		if event == "start" {
			clean.AttributesType = resolveAttributesType(req)
			attrs := req.Attributes
			if attrs == nil {
				attrs = map[string]any{}
			}
			clean.Attributes = &attrs
		}
	}
	encoded, err := json.Marshal(clean)
	if err != nil {
		return nil, fmt.Errorf("encode sanitized APNs request: %w", err)
	}
	if err := validateSerializedPayload(encoded); err != nil {
		return nil, err
	}
	return encoded, nil
}

func baseURLForEnvironment(env, override string) string {
	if strings.TrimSpace(override) != "" {
		return strings.TrimRight(strings.TrimSpace(override), "/")
	}
	if env == EnvironmentSandbox {
		return sandboxBaseURL
	}
	return productionBaseURL
}

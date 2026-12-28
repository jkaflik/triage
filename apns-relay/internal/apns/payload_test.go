package apns

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func decodePayload(t *testing.T, data []byte) map[string]any {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal(data, &payload); err != nil {
		t.Fatalf("decode payload: %v", err)
	}
	return payload
}

func TestPrepareAlertPayloadAndHeaders(t *testing.T) {
	client, _ := newTestClient(t, "", nil)
	prepared, err := client.Prepare(SendRequest{
		DeviceToken:       "abc123",
		PushType:          "alert",
		Title:             "Camera motion",
		Subtitle:          "Front door",
		Body:              "Motion detected at the front door",
		IncidentID:        "inc_123",
		Severity:          "high",
		IsTest:            true,
		EscalationStep:    1,
		InterruptionLevel: "time-sensitive",
	})
	if err != nil {
		t.Fatalf("prepare alert: %v", err)
	}

	if prepared.PushType != "alert" {
		t.Fatalf("expected push type alert, got %q", prepared.PushType)
	}
	if prepared.Topic != "com.example.triage" {
		t.Fatalf("unexpected topic %q", prepared.Topic)
	}
	if prepared.Priority != "10" {
		t.Fatalf("expected priority 10, got %q", prepared.Priority)
	}
	if prepared.URL != "https://api.push.apple.com/3/device/abc123" {
		t.Fatalf("unexpected URL %q", prepared.URL)
	}
	if prepared.Environment != EnvironmentProduction {
		t.Fatalf("unexpected environment %q", prepared.Environment)
	}

	payload := decodePayload(t, prepared.Body)
	aps, ok := payload["aps"].(map[string]any)
	if !ok {
		t.Fatalf("missing aps dictionary: %v", payload)
	}
	if aps["interruption-level"] != "time-sensitive" {
		t.Fatalf("unexpected interruption-level: %v", aps["interruption-level"])
	}
	if aps["category"] != CategoryIncident {
		t.Fatalf("unexpected category: %v", aps["category"])
	}
	if aps["thread-id"] != "inc_123" {
		t.Fatalf("unexpected thread-id: %v", aps["thread-id"])
	}
	if aps["sound"] != "default" {
		t.Fatalf("unexpected sound: %v", aps["sound"])
	}
	alert, ok := aps["alert"].(map[string]any)
	if !ok {
		t.Fatalf("missing alert dictionary: %v", aps)
	}
	if alert["title"] != "Camera motion" || alert["subtitle"] != "Front door" || alert["body"] != "Motion detected at the front door" {
		t.Fatalf("unexpected alert content: %v", alert)
	}

	if payload["incident_id"] != "inc_123" {
		t.Fatalf("unexpected incident_id: %v", payload["incident_id"])
	}
	if payload["severity"] != "high" {
		t.Fatalf("unexpected severity: %v", payload["severity"])
	}
	if payload["is_test"] != true {
		t.Fatalf("unexpected is_test: %v", payload["is_test"])
	}
	if payload["escalation_step"] != float64(1) {
		t.Fatalf("unexpected escalation_step: %v", payload["escalation_step"])
	}
}

func TestPrepareAlertDeviceID(t *testing.T) {
	client, _ := newTestClient(t, "", nil)

	t.Run("included trimmed when set", func(t *testing.T) {
		prepared, err := client.Prepare(SendRequest{
			DeviceToken: "device-token",
			PushType:    "alert",
			Body:        "Motion detected",
			IncidentID:  "inc_device",
			DeviceID:    "  device-123  ",
		})
		if err != nil {
			t.Fatalf("prepare alert with device_id: %v", err)
		}
		payload := decodePayload(t, prepared.Body)
		if payload["device_id"] != "device-123" {
			t.Fatalf("expected trimmed device_id device-123, got %v", payload["device_id"])
		}
	})

	t.Run("omitted when empty or whitespace", func(t *testing.T) {
		for _, deviceID := range []string{"", "   "} {
			prepared, err := client.Prepare(SendRequest{
				DeviceToken: "device-token",
				PushType:    "alert",
				Body:        "Motion detected",
				IncidentID:  "inc_device",
				DeviceID:    deviceID,
			})
			if err != nil {
				t.Fatalf("prepare alert with device_id %q: %v", deviceID, err)
			}
			payload := decodePayload(t, prepared.Body)
			if _, exists := payload["device_id"]; exists {
				t.Fatalf("device_id should be omitted for %q: %v", deviceID, payload)
			}
		}
	})

	t.Run("rejects URL or media content", func(t *testing.T) {
		if _, err := client.Prepare(SendRequest{
			DeviceToken: "device-token",
			PushType:    "alert",
			Body:        "Motion detected",
			DeviceID:    "https://example.com/device",
		}); err == nil {
			t.Fatal("expected device_id containing a URL to be rejected")
		}
	})
}

func TestPrepareAlertAlertmanagerCategory(t *testing.T) {
	client, _ := newTestClient(t, "", nil)
	prepared, err := client.Prepare(SendRequest{
		DeviceToken:       "am-token",
		PushType:          "alert",
		Title:             "UPS on battery",
		Body:              "Power loss detected",
		IncidentID:        "inc_am_1",
		SourceType:        "alertmanager",
		Severity:          "high",
		InterruptionLevel: "time-sensitive",
	})
	if err != nil {
		t.Fatalf("prepare alertmanager alert: %v", err)
	}
	payload := decodePayload(t, prepared.Body)
	aps := payload["aps"].(map[string]any)
	if aps["category"] != CategoryIncidentAlertmanager {
		t.Fatalf("expected %q category, got %v", CategoryIncidentAlertmanager, aps["category"])
	}
	if payload["source_type"] != "alertmanager" {
		t.Fatalf("expected source_type alertmanager, got %v", payload["source_type"])
	}

	// Non-alertmanager alerts keep generic category without SILENCE_2H.
	frigatePrepared, err := client.Prepare(SendRequest{
		DeviceToken: "frigate-token",
		PushType:    "alert",
		Body:        "Person detected",
		IncidentID:  "inc_fr_1",
		SourceType:  "frigate",
	})
	if err != nil {
		t.Fatalf("prepare frigate alert: %v", err)
	}
	frigatePayload := decodePayload(t, frigatePrepared.Body)
	frigateAPS := frigatePayload["aps"].(map[string]any)
	if frigateAPS["category"] != CategoryIncident {
		t.Fatalf("expected %q category for frigate, got %v", CategoryIncident, frigateAPS["category"])
	}
}

func TestPrepareAlertDefaultsAndEnvironment(t *testing.T) {
	client, _ := newTestClient(t, "", nil)
	prepared, err := client.Prepare(SendRequest{
		APNSToken:   "token-alias",
		PushType:    "alert",
		Body:        "Body only",
		Environment: "sandbox",
	})
	if err != nil {
		t.Fatalf("prepare alert: %v", err)
	}
	if prepared.Environment != EnvironmentSandbox || !strings.HasPrefix(prepared.URL, "https://api.sandbox.push.apple.com/3/device/") {
		t.Fatalf("expected sandbox URL, got %q", prepared.URL)
	}
	payload := decodePayload(t, prepared.Body)
	aps := payload["aps"].(map[string]any)
	if aps["interruption-level"] != "active" {
		t.Fatalf("expected default active interruption level, got %v", aps["interruption-level"])
	}
	alert := aps["alert"].(map[string]any)
	if alert["title"] != "" || alert["body"] != "Body only" {
		t.Fatalf("unexpected alert content: %v", alert)
	}
	if _, exists := alert["subtitle"]; exists {
		t.Fatalf("subtitle should be omitted when empty: %v", alert)
	}

	devPrepared, err := client.Prepare(SendRequest{
		APNSToken:   "token-dev",
		PushType:    "alert",
		Body:        "Dev build alert",
		Environment: "development",
	})
	if err != nil {
		t.Fatalf("prepare development alert: %v", err)
	}
	if devPrepared.Environment != EnvironmentSandbox || !strings.HasPrefix(devPrepared.URL, "https://api.sandbox.push.apple.com/3/device/") {
		t.Fatalf("expected development to map to sandbox URL, got env=%q url=%q", devPrepared.Environment, devPrepared.URL)
	}
}

func TestPrepareCriticalPayload(t *testing.T) {
	client, _ := newTestClient(t, "", nil)
	prepared, err := client.Prepare(SendRequest{
		DeviceToken:    "critical-token",
		PushType:       "critical",
		Title:          "Critical incident",
		Body:           "P1 outage detected",
		IncidentID:     "inc_crit",
		Severity:       "critical",
		EscalationStep: "1",
	})
	if err != nil {
		t.Fatalf("prepare critical: %v", err)
	}
	if prepared.PushType != "alert" {
		t.Fatalf("critical push must use apns-push-type alert, got %q", prepared.PushType)
	}
	if prepared.Topic != "com.example.triage" || prepared.Priority != "10" {
		t.Fatalf("unexpected headers: topic=%q priority=%q", prepared.Topic, prepared.Priority)
	}

	payload := decodePayload(t, prepared.Body)
	aps := payload["aps"].(map[string]any)
	if aps["interruption-level"] != "critical" {
		t.Fatalf("expected critical interruption-level, got %v", aps["interruption-level"])
	}
	if aps["category"] != CategoryIncidentCritical {
		t.Fatalf("expected critical category, got %v", aps["category"])
	}
	sound, ok := aps["sound"].(map[string]any)
	if !ok {
		t.Fatalf("expected critical sound dictionary, got %T", aps["sound"])
	}
	if sound["critical"] != float64(1) || sound["name"] != "default" || sound["volume"] != float64(1.0) {
		t.Fatalf("unexpected critical sound: %v", sound)
	}
	if payload["escalation_step"] != "1" {
		t.Fatalf("expected string escalation step preserved, got %v", payload["escalation_step"])
	}
}

func TestPrepareLiveActivityPayload(t *testing.T) {
	client, _ := newTestClient(t, "", nil)

	for _, event := range []string{"start", "update", "end"} {
		t.Run(event, func(t *testing.T) {
			req := SendRequest{
				DeviceToken: "live-token",
				PushType:    "liveactivity",
				Event:       event,
				IncidentID:  "inc_live",
				ContentState: map[string]any{
					"status":       "acknowledged",
					"current_step": float64(2),
				},
				Timestamp: 1_700_000_123,
			}
			if event == "start" {
				req.AttributesType = "TriageIncidentAttributes"
				req.Attributes = map[string]any{
					"incident_id": "inc_live",
					"title":       "Camera motion",
				}
			}
			prepared, err := client.Prepare(req)
			if err != nil {
				t.Fatalf("prepare liveactivity: %v", err)
			}
			if prepared.Topic != "com.example.triage.push-type.liveactivity" {
				t.Fatalf("unexpected topic %q", prepared.Topic)
			}
			if prepared.PushType != "liveactivity" {
				t.Fatalf("unexpected push type %q", prepared.PushType)
			}
			if prepared.Priority != "10" {
				t.Fatalf("unexpected priority %q", prepared.Priority)
			}
			payload := decodePayload(t, prepared.Body)
			aps := payload["aps"].(map[string]any)
			if aps["event"] != event {
				t.Fatalf("unexpected event: %v", aps["event"])
			}
			if aps["timestamp"] != float64(1_700_000_123) {
				t.Fatalf("expected Unix seconds timestamp, got %v", aps["timestamp"])
			}
			contentState, ok := aps["content-state"].(map[string]any)
			if !ok {
				t.Fatalf("missing content-state: %v", aps)
			}
			if contentState["status"] != "acknowledged" || contentState["current_step"] != float64(2) {
				t.Fatalf("unexpected content-state: %v", contentState)
			}
			if event == "start" {
				if aps["attributes-type"] != "TriageIncidentAttributes" {
					t.Fatalf("missing attributes-type: %v", aps)
				}
				attributes, ok := aps["attributes"].(map[string]any)
				if !ok || attributes["incident_id"] != "inc_live" || attributes["title"] != "Camera motion" {
					t.Fatalf("unexpected attributes: %v", aps["attributes"])
				}
			} else {
				if _, exists := aps["attributes-type"]; exists {
					t.Fatalf("attributes-type should only be sent on start events: %v", aps)
				}
				if _, exists := aps["attributes"]; exists {
					t.Fatalf("attributes should only be sent on start events: %v", aps)
				}
			}
		})
	}

	// Timestamp defaults to current Unix time in seconds.
	prepared, err := client.Prepare(SendRequest{
		DeviceToken: "live-token",
		PushType:    "liveactivity",
		Event:       "update",
	})
	if err != nil {
		t.Fatalf("prepare liveactivity default timestamp: %v", err)
	}
	payload := decodePayload(t, prepared.Body)
	aps := payload["aps"].(map[string]any)
	if aps["timestamp"] != float64(time.Unix(1_700_000_000, 0).Unix()) {
		t.Fatalf("unexpected default timestamp: %v", aps["timestamp"])
	}
	contentState, ok := aps["content-state"].(map[string]any)
	if !ok || len(contentState) != 0 {
		t.Fatalf("expected empty content-state map, got %v", aps["content-state"])
	}
}

func TestPrepareValidationErrors(t *testing.T) {
	client, _ := newTestClient(t, "", nil)

	valid := SendRequest{
		DeviceToken: "tok",
		PushType:    "alert",
		Body:        "hello",
	}

	tests := []struct {
		name string
		req  SendRequest
	}{
		{name: "missing token", req: SendRequest{PushType: "alert", Body: "hello"}},
		{name: "invalid token slash", req: SendRequest{DeviceToken: "bad/token", PushType: "alert", Body: "hello"}},
		{name: "missing push type", req: SendRequest{DeviceToken: "tok", Body: "hello"}},
		{name: "unknown push type", req: SendRequest{DeviceToken: "tok", PushType: "silent", Body: "hello"}},
		{name: "missing body", req: SendRequest{DeviceToken: "tok", PushType: "alert", Title: "Only title"}},
		{name: "invalid interruption level", req: SendRequest{DeviceToken: "tok", PushType: "alert", Body: "hello", InterruptionLevel: "critical"}},
		{name: "invalid environment", req: SendRequest{DeviceToken: "tok", PushType: "alert", Body: "hello", Environment: "staging"}},
		{name: "missing liveactivity event", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity"}},
		{name: "invalid liveactivity event", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "pause"}},
		{name: "start missing attributes type", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "start", Attributes: map[string]any{"incident_id": "i"}}},
		{name: "start missing attributes", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "start", AttributesType: "TriageAttributes"}},
		{name: "start empty attributes type", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "start", AttributesType: "  ", Attributes: map[string]any{"incident_id": "i"}}},
		{name: "unknown content_state key", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "update", ContentState: map[string]any{"camera_name": "Front door"}}},
		{name: "nested content_state value", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "update", ContentState: map[string]any{"status": map[string]any{"value": "ok"}}}},
		{name: "array content_state value", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "update", ContentState: map[string]any{"status": []string{"ok"}}}},
		{name: "null content_state value", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "update", ContentState: map[string]any{"status": nil}}},
		{name: "url in content_state string", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "update", ContentState: map[string]any{"summary": "See https://example.com/live"}}},
		{name: "url in content_state domain", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "update", ContentState: map[string]any{"summary": "Visit example.com for details"}}},
		{name: "url in alert title", req: SendRequest{DeviceToken: "tok", PushType: "alert", Title: "Check https://example.com/cam.jpg", Body: "hello"}},
		{name: "url in alert subtitle", req: SendRequest{DeviceToken: "tok", PushType: "alert", Title: "Alert", Subtitle: "See http://example.com", Body: "hello"}},
		{name: "url in alert body", req: SendRequest{DeviceToken: "tok", PushType: "alert", Title: "Alert", Body: "Open www.example.com now"}},
		{name: "domain embedded in alert body", req: SendRequest{DeviceToken: "tok", PushType: "alert", Title: "Alert", Body: "Visit example.com for details"}},
		{name: "data uri embedded in alert body", req: SendRequest{DeviceToken: "tok", PushType: "alert", Title: "Alert", Body: "embedded data:image/png;base64,AAAA"}},
		{name: "negative liveactivity timestamp", req: SendRequest{DeviceToken: "tok", PushType: "liveactivity", Event: "update", Timestamp: -1}},
		{name: "invalid escalation step bool", req: SendRequest{DeviceToken: "tok", PushType: "alert", Body: "hello", EscalationStep: true}},
		{name: "negative escalation step", req: SendRequest{DeviceToken: "tok", PushType: "alert", Body: "hello", EscalationStep: -1}},
		{name: "fractional escalation step", req: SendRequest{DeviceToken: "tok", PushType: "alert", Body: "hello", EscalationStep: 1.5}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := client.Prepare(tc.req); err == nil {
				t.Fatalf("expected validation error for %s", tc.name)
			}
		})
	}

	// Sanity check that the baseline request is valid.
	if _, err := client.Prepare(valid); err != nil {
		t.Fatalf("baseline request should be valid: %v", err)
	}
}

func TestPrivacyRejectsMediaFieldsAndURLs(t *testing.T) {
	client, _ := newTestClient(t, "", nil)

	rawTests := []struct {
		name string
		body string
	}{
		{
			name: "top-level image_url",
			body: `{"device_token":"tok","push_type":"alert","title":"t","body":"b","incident_id":"i","image_url":"https://example.com/cam.jpg"}`,
		},
		{
			name: "top-level media_url",
			body: `{"device_token":"tok","push_type":"alert","title":"t","body":"b","incident_id":"i","media_url":"https://example.com/clip.mp4"}`,
		},
		{
			name: "data URI in body",
			body: `{"device_token":"tok","push_type":"alert","title":"t","body":"data:image/png;base64,AAAA","incident_id":"i"}`,
		},
		{
			name: "image URL in body",
			body: `{"device_token":"tok","push_type":"alert","title":"t","body":"https://example.com/front-door.jpg?token=1","incident_id":"i"}`,
		},
		{
			name: "live activity content_state image_url",
			body: `{"device_token":"tok","push_type":"liveactivity","event":"update","content_state":{"image_url":"https://example.com/a.png"}}`,
		},
		{
			name: "live activity nested camera snapshot",
			body: `{"device_token":"tok","push_type":"liveactivity","event":"update","content_state":{"camera":{"snapshot":"abc"}}}`,
		},
		{
			name: "camelCase frameUrl image extension",
			body: `{"device_token":"tok","push_type":"liveactivity","event":"update","content_state":{"frameUrl":"https://example.com/live.webp"}}`,
		},
		{
			name: "base64 field",
			body: `{"device_token":"tok","push_type":"alert","title":"t","body":"b","incident_id":"i","content_state":{"payload_base64":"AAAA"}}`,
		},
		{
			name: "url in title",
			body: `{"device_token":"tok","push_type":"alert","title":"See https://example.com/x","body":"b","incident_id":"i"}`,
		},
		{
			name: "url in subtitle",
			body: `{"device_token":"tok","push_type":"alert","title":"t","subtitle":"http://example.com","body":"b","incident_id":"i"}`,
		},
		{
			name: "embedded domain in body",
			body: `{"device_token":"tok","push_type":"alert","title":"t","body":"Visit example.com now","incident_id":"i"}`,
		},
		{
			name: "data uri embedded in body",
			body: `{"device_token":"tok","push_type":"alert","title":"t","body":"foo data:text/plain;base64,AAAA","incident_id":"i"}`,
		},
	}
	for _, tc := range rawTests {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := DecodeSendRequest([]byte(tc.body)); err == nil {
				t.Fatalf("expected DecodeSendRequest to reject %s", tc.name)
			}
		})
	}

	t.Run("Prepare rejects content_state media", func(t *testing.T) {
		_, err := client.Prepare(SendRequest{
			DeviceToken:  "tok",
			PushType:     "liveactivity",
			Event:        "update",
			ContentState: map[string]any{"thumbnail_url": "https://example.com/t.png"},
		})
		if err == nil {
			t.Fatal("expected Prepare to reject thumbnail_url in content_state")
		}
	})

	t.Run("Prepare rejects data URI in body", func(t *testing.T) {
		_, err := client.Prepare(SendRequest{
			DeviceToken: "tok",
			PushType:    "alert",
			Body:        "data:video/mp4;base64,AAAA",
		})
		if err == nil {
			t.Fatal("expected Prepare to reject data URI body")
		}
	})

	t.Run("safe content_state accepted and unknown non-media fields dropped", func(t *testing.T) {
		req, err := DecodeSendRequest([]byte(`{
			"device_token":"tok",
			"push_type":"liveactivity",
			"event":"update",
			"incident_id":"inc_1",
			"content_state":{"status":"acknowledged","summary":"Front door","current_step":1,"is_test":false},
			"unexpected_extra":"ignored"
		}`))
		if err != nil {
			t.Fatalf("expected safe request to decode: %v", err)
		}
		prepared, err := client.Prepare(req)
		if err != nil {
			t.Fatalf("prepare safe liveactivity: %v", err)
		}
		payload := decodePayload(t, prepared.Body)
		if _, exists := payload["unexpected_extra"]; exists {
			t.Fatal("unknown request fields must not be forwarded to APNs")
		}
		aps := payload["aps"].(map[string]any)
		contentState := aps["content-state"].(map[string]any)
		if contentState["status"] != "acknowledged" || contentState["summary"] != "Front door" {
			t.Fatalf("unexpected content-state: %v", contentState)
		}
	})

	t.Run("all allowlisted content_state scalar keys accepted", func(t *testing.T) {
		state := map[string]any{
			"incident_id":          "inc_1",
			"status":               "acknowledged",
			"activity_state":       "active",
			"severity":             "high",
			"current_step":         float64(1),
			"escalation_step":      float64(2),
			"next_escalation_unix": float64(1_700_000_600),
			"updated_at":           float64(1_700_000_000),
			"is_test":              true,
			"title":                "Camera motion",
			"subtitle":             "Front door",
			"summary":              "Motion detected",
		}
		if _, err := client.Prepare(SendRequest{
			DeviceToken:  "tok",
			PushType:     "liveactivity",
			Event:        "update",
			ContentState: state,
		}); err != nil {
			t.Fatalf("expected allowlisted content_state to be accepted: %v", err)
		}
	})

	t.Run("final serialized payload validation rejects URL or media key", func(t *testing.T) {
		if err := validateSerializedPayload([]byte(`{"aps":{"alert":{"title":"See https://example.com/x"}}}`)); err == nil {
			t.Fatal("expected URL in serialized payload to be rejected")
		}
		if err := validateSerializedPayload([]byte(`{"aps":{"image_url":"https://example.com/x.png"}}`)); err == nil {
			t.Fatal("expected media key in serialized payload to be rejected")
		}
		if err := validateSerializedPayload([]byte(`{"aps":{"event":"update","timestamp":1700000000}}`)); err != nil {
			t.Fatalf("expected clean serialized payload to pass: %v", err)
		}
	})

	t.Run("start event requires attributes-type and attributes", func(t *testing.T) {
		if _, err := client.Prepare(SendRequest{
			DeviceToken: "tok",
			PushType:    "liveactivity",
			Event:       "start",
			Attributes:  map[string]any{"incident_id": "inc_1"},
		}); err == nil {
			t.Fatal("expected start without attributes_type to fail")
		}
		if _, err := client.Prepare(SendRequest{
			DeviceToken:    "tok",
			PushType:       "liveactivity",
			Event:          "start",
			AttributesType: "TriageIncidentAttributes",
		}); err == nil {
			t.Fatal("expected start without attributes to fail")
		}
		if _, err := client.Prepare(SendRequest{
			DeviceToken:    "tok",
			PushType:       "liveactivity",
			Event:          "start",
			AttributesType: "TriageIncidentAttributes",
			Attributes:     map[string]any{"incident_id": "inc_1", "image_url": "https://example.com/x.png"},
		}); err == nil {
			t.Fatal("expected start with media attributes to fail")
		}
		prepared, err := client.Prepare(SendRequest{
			DeviceToken:          "tok",
			PushType:             "liveactivity",
			Event:                "start",
			AttributesTypeHyphen: "TriageIncidentAttributes",
			Attributes:           map[string]any{"incident_id": "inc_1", "title": "Camera motion"},
		})
		if err != nil {
			t.Fatalf("expected valid start with hyphen attributes-type: %v", err)
		}
		payload := decodePayload(t, prepared.Body)
		aps := payload["aps"].(map[string]any)
		if aps["attributes-type"] != "TriageIncidentAttributes" {
			t.Fatalf("expected attributes-type in start payload: %v", aps)
		}
		if attributes, ok := aps["attributes"].(map[string]any); !ok || attributes["incident_id"] != "inc_1" {
			t.Fatalf("expected attributes in start payload: %v", aps["attributes"])
		}
	})

	t.Run("frigate alerts set mutable-content without leaking media fields", func(t *testing.T) {
		for _, pushType := range []string{PushTypeAlert, PushTypeCritical} {
			prepared, err := client.Prepare(SendRequest{
				DeviceToken: "tok",
				PushType:    pushType,
				Title:       "Person at front entrance",
				Body:        "Detected near porch",
				IncidentID:  "inc_fr_1",
				SourceType:  "frigate",
				Severity:    "critical",
			})
			if err != nil {
				t.Fatalf("prepare frigate %s: %v", pushType, err)
			}
			payload := decodePayload(t, prepared.Body)
			aps := payload["aps"].(map[string]any)
			if got, ok := aps["mutable-content"].(float64); !ok || got != 1 {
				t.Fatalf("expected mutable-content=1 for frigate %s, got %#v", pushType, aps["mutable-content"])
			}
			if payload["source_type"] != "frigate" {
				t.Fatalf("expected source_type=frigate, got %#v", payload["source_type"])
			}
		}

		amPrepared, err := client.Prepare(SendRequest{
			DeviceToken: "tok",
			PushType:    PushTypeAlert,
			Title:       "Disk pressure",
			Body:        "93% full",
			IncidentID:  "inc_am_1",
			SourceType:  "alertmanager",
			Severity:    "high",
		})
		if err != nil {
			t.Fatalf("prepare alertmanager alert: %v", err)
		}
		amPayload := decodePayload(t, amPrepared.Body)
		amAps := amPayload["aps"].(map[string]any)
		if _, exists := amAps["mutable-content"]; exists {
			t.Fatalf("did not expect mutable-content on alertmanager push: %v", amAps)
		}

		// Frigate push without incident_id (e.g. generic test push) must NOT set mutable-content
		noIDPrepared, err := client.Prepare(SendRequest{
			DeviceToken: "tok",
			PushType:    PushTypeAlert,
			Title:       "Test push",
			Body:        "Checking notification delivery",
			SourceType:  "frigate",
			Severity:    "info",
		})
		if err != nil {
			t.Fatalf("prepare frigate without incident_id: %v", err)
		}
		noIDPayload := decodePayload(t, noIDPrepared.Body)
		noIDAps := noIDPayload["aps"].(map[string]any)
		if _, exists := noIDAps["mutable-content"]; exists {
			t.Fatalf("did not expect mutable-content when incident_id is empty: %v", noIDAps)
		}
	})

	t.Run("strict alert construction never forwards extra fields", func(t *testing.T) {
		req, err := DecodeSendRequest([]byte(`{
			"device_token":"tok",
			"push_type":"alert",
			"title":"Motion",
			"body":"Detected at front door",
			"incident_id":"inc_2",
			"severity":"high",
			"is_test":false,
			"aps":{"alert":{"title":"injected"}},
			"extra":"value"
		}`))
		if err != nil {
			t.Fatalf("decode request: %v", err)
		}
		prepared, err := client.Prepare(req)
		if err != nil {
			t.Fatalf("prepare alert: %v", err)
		}
		payload := decodePayload(t, prepared.Body)
		if _, exists := payload["extra"]; exists {
			t.Fatal("extra top-level field leaked into payload")
		}
		aps := payload["aps"].(map[string]any)
		alert := aps["alert"].(map[string]any)
		if alert["title"] != "Motion" || alert["body"] != "Detected at front door" {
			t.Fatalf("injected aps content was used: %v", alert)
		}
	})
}

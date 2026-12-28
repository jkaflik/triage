package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jkaflik/triage/apns-relay/internal/apns"
)

func doAPNSSendWithHeaders(handler http.Handler, authToken, body string, headers map[string]string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(http.MethodPost, "/v1/apns/send", strings.NewReader(body))
	if authToken != "" {
		req.Header.Set("Authorization", "Bearer "+authToken)
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	return rec
}

func decodeSendResult(t *testing.T, rec *httptest.ResponseRecorder) apns.SendResult {
	t.Helper()
	var result apns.SendResult
	if err := json.Unmarshal(rec.Body.Bytes(), &result); err != nil {
		t.Fatalf("decode send result: %v (body=%q)", err, rec.Body.String())
	}
	return result
}

func newScriptedAPNSServer(t *testing.T, statuses ...int) (*httptest.Server, *atomic.Int64) {
	t.Helper()
	var calls atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		call := calls.Add(1)
		status := http.StatusOK
		if int(call) <= len(statuses) {
			status = statuses[int(call)-1]
		}
		if status != http.StatusOK {
			w.WriteHeader(status)
			_, _ = io.WriteString(w, `{"reason":"ServiceUnavailable"}`)
			return
		}
		w.Header().Set("apns-id", fmt.Sprintf("apns-%d", call))
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)
	return server, &calls
}

func TestAPNSSendFenceEnforcement(t *testing.T) {
	mockAPNs := newMockAPNS(t)
	handler := newHandler(serverConfig{APNS: newTestAPNSClient(t, mockAPNs.server.URL), AuthToken: "relay-secret"})

	bodyForIncident := func(incidentID, extra string) string {
		return fmt.Sprintf(`{"device_token":"tok-1","push_type":"alert","title":"T","body":"B","incident_id":%q%s}`, incidentID, extra)
	}

	t.Run("malformed fence tokens rejected before APNs", func(t *testing.T) {
		badTokens := []string{"bad", "1", "1:2:3", "-1:2", "1:-2", "1.5:2", ":2", "1:"}
		for _, token := range badTokens {
			rec := doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident("inc_bad_fence", ""), map[string]string{
				headerTriageFence: token,
			})
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("fence token %q: expected 400, got %d: %s", token, rec.Code, rec.Body.String())
			}
			result := decodeSendResult(t, rec)
			if result.OK || result.StatusCode != http.StatusBadRequest || result.Retryable {
				t.Fatalf("fence token %q: unexpected result %+v", token, result)
			}
		}
		if got := mockAPNs.requestCnt.Load(); got != 0 {
			t.Fatalf("malformed fence requests reached APNs %d times, want 0", got)
		}
	})

	scope := "inc_fence"
	t.Run("accepts initial fence via header", func(t *testing.T) {
		rec := doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident(scope, ""), map[string]string{
			headerTriageFence: "2:5",
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		if result := decodeSendResult(t, rec); !result.OK {
			t.Fatalf("unexpected result: %+v", result)
		}
		if got := mockAPNs.requestCnt.Load(); got != 1 {
			t.Fatalf("APNs calls = %d, want 1", got)
		}
	})

	t.Run("stale term rejected with 409 before APNs", func(t *testing.T) {
		rec := doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident(scope, ""), map[string]string{
			headerTriageFence: "1:99",
		})
		if rec.Code != http.StatusConflict {
			t.Fatalf("expected 409, got %d: %s", rec.Code, rec.Body.String())
		}
		result := decodeSendResult(t, rec)
		if result.OK || result.StatusCode != http.StatusConflict || result.Reason != "stale_fence" || result.Retryable {
			t.Fatalf("unexpected stale fence result: %+v", result)
		}
		if got := mockAPNs.requestCnt.Load(); got != 1 {
			t.Fatalf("stale term reached APNs; calls = %d, want 1", got)
		}
	})

	t.Run("same term stale epoch rejected with 409 before APNs", func(t *testing.T) {
		rec := doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident(scope, ""), map[string]string{
			headerTriageFence: "2:4",
		})
		if rec.Code != http.StatusConflict {
			t.Fatalf("expected 409, got %d: %s", rec.Code, rec.Body.String())
		}
		if result := decodeSendResult(t, rec); result.Reason != "stale_fence" || result.Retryable {
			t.Fatalf("unexpected stale epoch result: %+v", result)
		}
		if got := mockAPNs.requestCnt.Load(); got != 1 {
			t.Fatalf("stale epoch reached APNs; calls = %d, want 1", got)
		}
	})

	t.Run("higher term accepted and advances high-water mark", func(t *testing.T) {
		rec := doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident(scope, ""), map[string]string{
			headerTriageFence: "3:0",
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		if got := mockAPNs.requestCnt.Load(); got != 2 {
			t.Fatalf("APNs calls = %d, want 2", got)
		}

		// Any token below the new high-water mark (even a large epoch from an
		// older term) must now be rejected.
		rec = doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident(scope, ""), map[string]string{
			headerTriageFence: "2:999",
		})
		if rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 after high-water advance, got %d: %s", rec.Code, rec.Body.String())
		}
		if got := mockAPNs.requestCnt.Load(); got != 2 {
			t.Fatalf("older term after high-water reached APNs; calls = %d, want 2", got)
		}
	})

	t.Run("same term higher epoch accepted", func(t *testing.T) {
		rec := doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident(scope, ""), map[string]string{
			headerTriageFence: "3:1",
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		if got := mockAPNs.requestCnt.Load(); got != 3 {
			t.Fatalf("APNs calls = %d, want 3", got)
		}
	})

	t.Run("payload fence_token fallback and header precedence", func(t *testing.T) {
		bodyScope := "inc_fence_body"
		rec := doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident(bodyScope, `,"fence_token":"5:1"`), nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
		}
		count := mockAPNs.requestCnt.Load()

		rec = doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident(bodyScope, `,"fence_token":"4:9"`), nil)
		if rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 for stale payload fence, got %d: %s", rec.Code, rec.Body.String())
		}
		if mockAPNs.requestCnt.Load() != count {
			t.Fatal("stale payload fence reached APNs")
		}

		// Header wins over payload token: stale header rejects, newer header
		// accepts even when the payload carries a stale token.
		rec = doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident(bodyScope, `,"fence_token":"7:0"`), map[string]string{
			headerTriageFence: "5:0",
		})
		if rec.Code != http.StatusConflict {
			t.Fatalf("expected 409 for stale header override, got %d: %s", rec.Code, rec.Body.String())
		}
		rec = doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident(bodyScope, `,"fence_token":"1:0"`), map[string]string{
			headerTriageFence: "6:0",
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for fresh header override, got %d: %s", rec.Code, rec.Body.String())
		}
	})

	t.Run("fence is scoped per incident", func(t *testing.T) {
		rec := doAPNSSendWithHeaders(handler, "relay-secret", bodyForIncident("inc_other", ""), map[string]string{
			headerTriageFence: "1:0",
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200 for independent incident scope, got %d: %s", rec.Code, rec.Body.String())
		}
	})
}

func TestAPNSSendIdempotencyReplay(t *testing.T) {
	mockAPNs := newMockAPNS(t)
	handler := newHandler(serverConfig{APNS: newTestAPNSClient(t, mockAPNs.server.URL), AuthToken: "relay-secret"})
	body := `{"device_token":"tok-1","push_type":"alert","title":"T","body":"B","incident_id":"inc_idem"}`

	t.Run("duplicate header key replays cached success once", func(t *testing.T) {
		headers := map[string]string{headerIdempotencyKey: "idem-header-1"}
		first := doAPNSSendWithHeaders(handler, "relay-secret", body, headers)
		if first.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", first.Code, first.Body.String())
		}
		if first.Header().Get(idempotencyReplayedHead) != "" {
			t.Fatalf("first response should not be marked replayed")
		}
		firstResult := decodeSendResult(t, first)
		if !firstResult.OK || firstResult.ApnsID != "mock-apns-id" {
			t.Fatalf("unexpected first result: %+v", firstResult)
		}
		if got := mockAPNs.requestCnt.Load(); got != 1 {
			t.Fatalf("APNs calls = %d, want 1", got)
		}

		second := doAPNSSendWithHeaders(handler, "relay-secret", body, headers)
		if second.Code != http.StatusOK {
			t.Fatalf("expected 200 replay, got %d: %s", second.Code, second.Body.String())
		}
		if second.Header().Get(idempotencyReplayedHead) != "true" {
			t.Fatalf("expected %s=true header, got %q", idempotencyReplayedHead, second.Header().Get(idempotencyReplayedHead))
		}
		secondResult := decodeSendResult(t, second)
		if secondResult != firstResult {
			t.Fatalf("replayed result = %+v, want %+v", secondResult, firstResult)
		}
		if got := mockAPNs.requestCnt.Load(); got != 1 {
			t.Fatalf("duplicate idempotency key reached APNs; calls = %d, want 1", got)
		}
	})

	t.Run("payload idempotency_key fallback", func(t *testing.T) {
		bodyWithKey := `{"device_token":"tok-1","push_type":"alert","title":"T","body":"B","incident_id":"inc_idem_body","idempotency_key":"idem-body-1"}`
		before := mockAPNs.requestCnt.Load()
		first := doAPNSSendWithHeaders(handler, "relay-secret", bodyWithKey, nil)
		if first.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d: %s", first.Code, first.Body.String())
		}
		if got := mockAPNs.requestCnt.Load(); got != before+1 {
			t.Fatalf("APNs calls = %d, want %d", got, before+1)
		}
		second := doAPNSSendWithHeaders(handler, "relay-secret", bodyWithKey, nil)
		if second.Code != http.StatusOK || second.Header().Get(idempotencyReplayedHead) != "true" {
			t.Fatalf("expected replayed 200, got %d header=%q", second.Code, second.Header().Get(idempotencyReplayedHead))
		}
		if got := mockAPNs.requestCnt.Load(); got != before+1 {
			t.Fatalf("duplicate payload key reached APNs; calls = %d, want %d", got, before+1)
		}
	})

	t.Run("non-retryable terminal APNs failure is cached and replayed", func(t *testing.T) {
		deadBody := `{"device_token":"dead-token","push_type":"alert","title":"T","body":"B","incident_id":"inc_dead_idem"}`
		headers := map[string]string{headerIdempotencyKey: "idem-dead-1"}
		before := mockAPNs.requestCnt.Load()
		first := doAPNSSendWithHeaders(handler, "relay-secret", deadBody, headers)
		if first.Code != http.StatusOK {
			t.Fatalf("expected relay 200, got %d: %s", first.Code, first.Body.String())
		}
		firstResult := decodeSendResult(t, first)
		if firstResult.OK || firstResult.StatusCode != http.StatusGone || !firstResult.InvalidToken || firstResult.Retryable {
			t.Fatalf("unexpected terminal failure result: %+v", firstResult)
		}
		if got := mockAPNs.requestCnt.Load(); got != before+1 {
			t.Fatalf("APNs calls = %d, want %d", got, before+1)
		}

		second := doAPNSSendWithHeaders(handler, "relay-secret", deadBody, headers)
		if second.Header().Get(idempotencyReplayedHead) != "true" {
			t.Fatalf("expected terminal failure replay header, got %q", second.Header().Get(idempotencyReplayedHead))
		}
		if secondResult := decodeSendResult(t, second); secondResult != firstResult {
			t.Fatalf("replayed terminal result = %+v, want %+v", secondResult, firstResult)
		}
		if got := mockAPNs.requestCnt.Load(); got != before+1 {
			t.Fatalf("terminal failure duplicate reached APNs; calls = %d, want %d", got, before+1)
		}
	})

	t.Run("requests without fence or idempotency continue working", func(t *testing.T) {
		before := mockAPNs.requestCnt.Load()
		for i := 0; i < 2; i++ {
			rec := doAPNSSendWithHeaders(handler, "relay-secret", body, nil)
			if rec.Code != http.StatusOK {
				t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
			}
			if rec.Header().Get(idempotencyReplayedHead) != "" {
				t.Fatal("unexpected replay header without idempotency key")
			}
			if result := decodeSendResult(t, rec); !result.OK {
				t.Fatalf("unexpected result: %+v", result)
			}
		}
		if got := mockAPNs.requestCnt.Load(); got != before+2 {
			t.Fatalf("unkeyed requests calls = %d, want %d", got, before+2)
		}
	})
}

func TestAPNSSendRetryableFailureNotCached(t *testing.T) {
	server, calls := newScriptedAPNSServer(t, http.StatusServiceUnavailable, http.StatusOK)
	handler := newHandler(serverConfig{APNS: newTestAPNSClient(t, server.URL), AuthToken: "relay-secret"})
	body := `{"device_token":"tok-1","push_type":"alert","title":"T","body":"B","incident_id":"inc_retry"}`
	headers := map[string]string{headerIdempotencyKey: "retry-key-1"}

	first := doAPNSSendWithHeaders(handler, "relay-secret", body, headers)
	if first.Code != http.StatusOK {
		t.Fatalf("expected relay 200 with structured APNs failure, got %d: %s", first.Code, first.Body.String())
	}
	firstResult := decodeSendResult(t, first)
	if firstResult.OK || firstResult.StatusCode != http.StatusServiceUnavailable || !firstResult.Retryable {
		t.Fatalf("unexpected first failure result: %+v", firstResult)
	}
	if first.Header().Get(idempotencyReplayedHead) != "" {
		t.Fatal("failed attempt must not be marked replayed")
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("APNs calls = %d, want 1", got)
	}

	retry := doAPNSSendWithHeaders(handler, "relay-secret", body, headers)
	if retry.Code != http.StatusOK {
		t.Fatalf("expected 200 on retry, got %d: %s", retry.Code, retry.Body.String())
	}
	retryResult := decodeSendResult(t, retry)
	if !retryResult.OK || retryResult.StatusCode != http.StatusOK {
		t.Fatalf("unexpected retry result: %+v", retryResult)
	}
	if retry.Header().Get(idempotencyReplayedHead) != "" {
		t.Fatal("retry success should not be a replayed cached failure")
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("retry did not reach APNs; calls = %d, want 2", got)
	}

	// Now the successful response is cached for subsequent duplicates.
	replay := doAPNSSendWithHeaders(handler, "relay-secret", body, headers)
	if replay.Header().Get(idempotencyReplayedHead) != "true" {
		t.Fatalf("expected replayed success, header=%q", replay.Header().Get(idempotencyReplayedHead))
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("replay reached APNs; calls = %d, want 2", got)
	}
}

func TestAPNSSendConcurrentDuplicateInFlightRejected(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	var (
		calls     atomic.Int64
		startOnce sync.Once
	)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		startOnce.Do(func() { close(started) })
		<-release
		w.Header().Set("apns-id", "concurrent-apns-id")
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(server.Close)

	handler := newHandler(serverConfig{APNS: newTestAPNSClient(t, server.URL), AuthToken: "relay-secret"})
	body := `{"device_token":"tok-1","push_type":"alert","title":"T","body":"B","incident_id":"inc_concurrent"}`
	headers := map[string]string{headerIdempotencyKey: "concurrent-key-1"}

	firstDone := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		firstDone <- doAPNSSendWithHeaders(handler, "relay-secret", body, headers)
	}()
	<-started

	duplicate := doAPNSSendWithHeaders(handler, "relay-secret", body, headers)
	if duplicate.Code != http.StatusConflict {
		t.Fatalf("expected 409 for concurrent duplicate, got %d: %s", duplicate.Code, duplicate.Body.String())
	}
	dupResult := decodeSendResult(t, duplicate)
	if dupResult.OK || dupResult.StatusCode != http.StatusConflict || dupResult.Reason != "idempotency_in_flight" || !dupResult.Retryable {
		t.Fatalf("unexpected in-flight duplicate result: %+v", dupResult)
	}

	close(release)
	first := <-firstDone
	if first.Code != http.StatusOK {
		t.Fatalf("expected leader request 200, got %d: %s", first.Code, first.Body.String())
	}
	if result := decodeSendResult(t, first); !result.OK {
		t.Fatalf("unexpected leader result: %+v", result)
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("concurrent duplicate reached APNs; calls = %d, want 1", got)
	}

	replay := doAPNSSendWithHeaders(handler, "relay-secret", body, headers)
	if replay.Header().Get(idempotencyReplayedHead) != "true" {
		t.Fatalf("expected post-completion replay, header=%q", replay.Header().Get(idempotencyReplayedHead))
	}
	if got := calls.Load(); got != 1 {
		t.Fatalf("post-completion replay reached APNs; calls = %d, want 1", got)
	}
}

func TestAPNSSendIdempotencyCacheSaturationFailsClosed(t *testing.T) {
	mockAPNs := newMockAPNS(t)
	guard := newDeliveryGuard(nil)
	guard.maxEntries = 1
	handler := newHandlerWithGuard(serverConfig{APNS: newTestAPNSClient(t, mockAPNs.server.URL), AuthToken: "relay-secret"}, guard)

	held := guard.startIdempotency("held-in-flight")
	if held.state != idempotencyAcquired || held.reservation == nil {
		t.Fatalf("failed to reserve in-flight slot: state=%v", held.state)
	}
	t.Cleanup(func() {
		held.reservation.finish(0, apns.SendResult{}, false)
	})

	body := `{"device_token":"tok-1","push_type":"alert","title":"T","body":"B","incident_id":"inc_saturated"}`
	rec := doAPNSSendWithHeaders(handler, "relay-secret", body, map[string]string{headerIdempotencyKey: "saturated-key"})
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when idempotency cache is saturated, got %d: %s", rec.Code, rec.Body.String())
	}
	result := decodeSendResult(t, rec)
	if result.OK || result.StatusCode != http.StatusServiceUnavailable || result.Reason != "idempotency_cache_saturated" || !result.Retryable {
		t.Fatalf("unexpected saturation result: %+v", result)
	}
	if got := mockAPNs.requestCnt.Load(); got != 0 {
		t.Fatalf("saturated request reached APNs %d times, want 0", got)
	}
}

func TestDeliveryGuardBoundsAndExpiry(t *testing.T) {
	current := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	guard := newDeliveryGuard(func() time.Time { return current })

	for i := 0; i < maxIdempotencyEntries+25; i++ {
		key := fmt.Sprintf("key-%d", i)
		outcome := guard.startIdempotency(key)
		if outcome.state != idempotencyAcquired || outcome.reservation == nil {
			t.Fatalf("key %s: unexpected outcome state=%v", key, outcome.state)
		}
		outcome.reservation.finish(http.StatusOK, apns.SendResult{OK: true, StatusCode: http.StatusOK}, true)
	}
	guard.mu.Lock()
	idemLen := len(guard.idem)
	guard.mu.Unlock()
	if idemLen > maxIdempotencyEntries {
		t.Fatalf("idempotency cache size = %d, want <= %d", idemLen, maxIdempotencyEntries)
	}

	// Expired entries are treated as new deliveries after TTL.
	current = current.Add(idempotencyCacheTTL + time.Second)
	outcome := guard.startIdempotency("key-final")
	if outcome.state != idempotencyAcquired {
		t.Fatalf("expired key was replayed, state=%v", outcome.state)
	}
	outcome.reservation.finish(http.StatusOK, apns.SendResult{OK: true, StatusCode: http.StatusOK}, true)

	for i := 0; i < maxTrackedFences+25; i++ {
		if verdict := guard.admitFence(fmt.Sprintf("scope-%d", i), "2:5"); verdict != fenceAccepted {
			t.Fatalf("scope %d: unexpected fence verdict %v", i, verdict)
		}
	}
	guard.mu.Lock()
	fenceLen := len(guard.fences)
	guard.mu.Unlock()
	if fenceLen > maxTrackedFences {
		t.Fatalf("fence map size = %d, want <= %d", fenceLen, maxTrackedFences)
	}
	latestScope := fmt.Sprintf("scope-%d", maxTrackedFences+24)
	if verdict := guard.admitFence(latestScope, "1:99"); verdict != fenceStale {
		t.Fatalf("latest fence scope was evicted, verdict=%v", verdict)
	}
	oldestScope := "scope-0"
	if verdict := guard.admitFence(oldestScope, "1:0"); verdict != fenceAccepted {
		t.Fatalf("oldest fence scope should have been evicted, verdict=%v", verdict)
	}
}

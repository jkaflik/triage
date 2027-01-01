package apns

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func newInsecureTestClient(t *testing.T, baseURL string, httpClient *http.Client) (*Client, *Signer) {
	t.Helper()
	signer, _ := newTestSigner(t)
	client, err := NewClient(Config{
		Signer:                      signer,
		BundleID:                    "com.example.triage",
		DefaultEnvironment:          EnvironmentProduction,
		BaseURL:                     baseURL,
		AllowInsecureHTTPForTesting: true,
		HTTPClient:                  httpClient,
		Now:                         func() time.Time { return time.Unix(1_700_000_000, 0).UTC() },
	})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	return client, signer
}

type capturedAPNSRequest struct {
	Method     string
	Path       string
	ProtoMajor int
	Header     http.Header
	Body       []byte
}

func decodeJSONBody(t *testing.T, data []byte) map[string]any {
	t.Helper()
	var payload map[string]any
	if err := json.Unmarshal(data, &payload); err != nil {
		t.Fatalf("decode JSON body: %v", err)
	}
	return payload
}

func TestSendOverHTTP2TLS(t *testing.T) {
	captured := make(chan capturedAPNSRequest, 1)
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		captured <- capturedAPNSRequest{
			Method:     r.Method,
			Path:       r.URL.Path,
			ProtoMajor: r.ProtoMajor,
			Header:     r.Header.Clone(),
			Body:       body,
		}
		w.Header().Set("apns-id", "00000000-1111-2222-3333-444444444444")
		w.WriteHeader(http.StatusOK)
	}))
	srv.EnableHTTP2 = true
	srv.StartTLS()
	defer srv.Close()

	baseTransport := srv.Client().Transport.(*http.Transport)
	httpClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig:   baseTransport.TLSClientConfig.Clone(),
			ForceAttemptHTTP2: true,
		},
		Timeout: 5 * time.Second,
	}

	client, signer := newTestClient(t, srv.URL, httpClient)
	result := client.Send(context.Background(), SendRequest{
		DeviceToken:       "device-token-1",
		PushType:          "alert",
		Title:             "Camera motion",
		Body:              "Motion detected",
		IncidentID:        "inc_42",
		Severity:          "high",
		InterruptionLevel: "time-sensitive",
	})
	if !result.OK || result.StatusCode != 200 || result.ApnsID != "00000000-1111-2222-3333-444444444444" {
		t.Fatalf("unexpected result: %+v", result)
	}
	if result.Retryable || result.InvalidToken {
		t.Fatalf("unexpected flags: %+v", result)
	}

	got := <-captured
	if got.ProtoMajor != 2 {
		t.Fatalf("expected HTTP/2 request, got HTTP/%d", got.ProtoMajor)
	}
	if got.Method != http.MethodPost || got.Path != "/3/device/device-token-1" {
		t.Fatalf("unexpected request line: %s %s", got.Method, got.Path)
	}
	if got.Header.Get("apns-topic") != "com.example.triage" {
		t.Fatalf("unexpected apns-topic: %q", got.Header.Get("apns-topic"))
	}
	if got.Header.Get("apns-push-type") != "alert" {
		t.Fatalf("unexpected apns-push-type: %q", got.Header.Get("apns-push-type"))
	}
	if got.Header.Get("apns-priority") != "10" {
		t.Fatalf("unexpected apns-priority: %q", got.Header.Get("apns-priority"))
	}
	if got.Header.Get("Content-Type") != "application/json" {
		t.Fatalf("unexpected content-type: %q", got.Header.Get("Content-Type"))
	}
	auth := got.Header.Get("Authorization")
	if !strings.HasPrefix(auth, "bearer ") {
		t.Fatalf("unexpected Authorization header: %q", auth)
	}
	jwtToken := strings.TrimPrefix(auth, "bearer ")
	header, claims, signingInput, signature := decodeTokenParts(t, jwtToken)
	if header["alg"] != "ES256" || header["kid"] != "TESTKEYID" || claims["iss"] != "TESTTEAMID" {
		t.Fatalf("unexpected JWT header/claims: %v %v", header, claims)
	}
	if !verifyES256(t, &signer.key.PublicKey, signingInput, signature) {
		t.Fatal("APNs bearer token signature invalid")
	}

	payload := decodeJSONBody(t, got.Body)
	aps := payload["aps"].(map[string]any)
	if aps["interruption-level"] != "time-sensitive" || aps["category"] != CategoryIncident {
		t.Fatalf("unexpected aps: %v", aps)
	}
	if payload["incident_id"] != "inc_42" || payload["severity"] != "high" {
		t.Fatalf("unexpected custom data: %v", payload)
	}
}

func TestSendCriticalAndAPNSResponses(t *testing.T) {
	var mu sync.Mutex
	captured := map[string]capturedAPNSRequest{}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		token := strings.TrimPrefix(r.URL.Path, "/3/device/")
		mu.Lock()
		captured[token] = capturedAPNSRequest{
			Method:     r.Method,
			Path:       r.URL.Path,
			ProtoMajor: r.ProtoMajor,
			Header:     r.Header.Clone(),
			Body:       body,
		}
		mu.Unlock()

		switch token {
		case "ok":
			w.Header().Set("apns-id", "ok-id")
			w.WriteHeader(http.StatusOK)
		case "unregistered":
			w.WriteHeader(http.StatusGone)
			_, _ = io.WriteString(w, `{"reason":"Unregistered"}`)
		case "bad-token":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"reason":"BadDeviceToken"}`)
		case "rate-limited":
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = io.WriteString(w, `{"reason":"TooManyRequests"}`)
		case "server-error":
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = io.WriteString(w, `{"reason":"InternalServerError"}`)
		case "expired-token":
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"reason":"ExpiredProviderToken"}`)
		case "invalid-provider":
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"reason":"InvalidProviderToken"}`)
		case "payload-too-large":
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			_, _ = io.WriteString(w, `{"reason":"PayloadTooLarge"}`)
		case "empty-error":
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"reason":"BadTopic"}`)
		}
	}))
	defer srv.Close()

	client, _ := newInsecureTestClient(t, srv.URL, srv.Client())
	ctx := context.Background()

	critical := client.Send(ctx, SendRequest{
		DeviceToken: "ok",
		PushType:    "critical",
		Title:       "Critical",
		Body:        "Database down",
		IncidentID:  "inc_crit",
		Severity:    "critical",
	})
	if !critical.OK || critical.StatusCode != 200 || critical.ApnsID != "ok-id" {
		t.Fatalf("unexpected critical success result: %+v", critical)
	}

	mu.Lock()
	critReq := captured["ok"]
	mu.Unlock()
	criticalPayload := decodeJSONBody(t, critReq.Body)
	critAPS := criticalPayload["aps"].(map[string]any)
	if critAPS["interruption-level"] != "critical" || critAPS["category"] != CategoryIncidentCritical {
		t.Fatalf("unexpected critical aps: %v", critAPS)
	}
	sound, ok := critAPS["sound"].(map[string]any)
	if !ok || sound["critical"] != float64(1) || sound["name"] != "default" || sound["volume"] != float64(1.0) {
		t.Fatalf("unexpected critical sound payload: %v", critAPS["sound"])
	}
	if critReq.Header.Get("apns-priority") != "10" || critReq.Header.Get("apns-push-type") != "alert" {
		t.Fatalf("unexpected critical headers: %v", critReq.Header)
	}

	tests := []struct {
		token       string
		wantStatus  int
		wantReason  string
		wantRetry   bool
		wantInvalid bool
	}{
		{token: "unregistered", wantStatus: 410, wantReason: "Unregistered", wantRetry: false, wantInvalid: true},
		{token: "bad-token", wantStatus: 400, wantReason: "BadDeviceToken", wantRetry: false, wantInvalid: true},
		{token: "rate-limited", wantStatus: 429, wantReason: "TooManyRequests", wantRetry: true, wantInvalid: false},
		{token: "server-error", wantStatus: 500, wantReason: "InternalServerError", wantRetry: true, wantInvalid: false},
		{token: "expired-token", wantStatus: 403, wantReason: "ExpiredProviderToken", wantRetry: true, wantInvalid: false},
		{token: "invalid-provider", wantStatus: 403, wantReason: "InvalidProviderToken", wantRetry: false, wantInvalid: false},
		{token: "payload-too-large", wantStatus: 413, wantReason: "PayloadTooLarge", wantRetry: false, wantInvalid: false},
		{token: "empty-error", wantStatus: 503, wantReason: "Unknown", wantRetry: true, wantInvalid: false},
	}
	for _, tc := range tests {
		t.Run(tc.token, func(t *testing.T) {
			result := client.Send(ctx, SendRequest{
				DeviceToken: tc.token,
				PushType:    "alert",
				Body:        "hello",
				IncidentID:  "inc_1",
			})
			if result.OK {
				t.Fatalf("expected failure result for %s", tc.token)
			}
			if result.StatusCode != tc.wantStatus || result.Reason != tc.wantReason {
				t.Fatalf("expected status=%d reason=%q, got %+v", tc.wantStatus, tc.wantReason, result)
			}
			if result.Retryable != tc.wantRetry || result.InvalidToken != tc.wantInvalid {
				t.Fatalf("unexpected flags for %s: %+v", tc.token, result)
			}
		})
	}
}

func TestSendLiveActivityHeaders(t *testing.T) {
	captured := make(chan capturedAPNSRequest, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		captured <- capturedAPNSRequest{
			Method:     r.Method,
			Path:       r.URL.Path,
			ProtoMajor: r.ProtoMajor,
			Header:     r.Header.Clone(),
			Body:       body,
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	client, _ := newInsecureTestClient(t, srv.URL, srv.Client())
	result := client.Send(context.Background(), SendRequest{
		DeviceToken:    "live-token",
		PushType:       "liveactivity",
		Event:          "start",
		AttributesType: "TriageIncidentAttributes",
		Attributes:     map[string]any{"incident_id": "inc_1", "title": "Camera motion"},
		ContentState:   map[string]any{"status": "dispatched"},
		Timestamp:      1_700_000_555,
	})
	if !result.OK {
		t.Fatalf("unexpected liveactivity result: %+v", result)
	}
	got := <-captured
	if got.Header.Get("apns-topic") != "com.example.triage.push-type.liveactivity" {
		t.Fatalf("unexpected liveactivity topic: %q", got.Header.Get("apns-topic"))
	}
	if got.Header.Get("apns-push-type") != "liveactivity" {
		t.Fatalf("unexpected liveactivity push type: %q", got.Header.Get("apns-push-type"))
	}
	payload := decodeJSONBody(t, got.Body)
	aps := payload["aps"].(map[string]any)
	if aps["event"] != "start" || aps["timestamp"] != float64(1_700_000_555) {
		t.Fatalf("unexpected liveactivity payload: %v", aps)
	}
	if aps["attributes-type"] != "TriageIncidentAttributes" {
		t.Fatalf("unexpected attributes-type: %v", aps)
	}
	if aps["content-state"].(map[string]any)["status"] != "dispatched" {
		t.Fatalf("unexpected content-state: %v", aps["content-state"])
	}
}

func TestSendReusesCachedProviderToken(t *testing.T) {
	var mu sync.Mutex
	var authHeaders []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		authHeaders = append(authHeaders, r.Header.Get("Authorization"))
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	client, _ := newInsecureTestClient(t, srv.URL, srv.Client())
	for i := 0; i < 2; i++ {
		if res := client.Send(context.Background(), SendRequest{DeviceToken: "tok", PushType: "alert", Body: "hi"}); !res.OK {
			t.Fatalf("send %d failed: %+v", i, res)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(authHeaders) != 2 {
		t.Fatalf("expected 2 captured requests, got %d", len(authHeaders))
	}
	if authHeaders[0] != authHeaders[1] {
		t.Fatal("expected cached APNs provider token to be reused")
	}
}

func TestSendNetworkError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	client, _ := newInsecureTestClient(t, srv.URL, srv.Client())
	srv.Close()

	result := client.Send(context.Background(), SendRequest{
		DeviceToken: "tok",
		PushType:    "alert",
		Body:        "hello",
	})
	if result.OK {
		t.Fatalf("expected network error, got %+v", result)
	}
	if result.StatusCode != 0 || result.Reason != "NetworkError" || !result.Retryable || result.InvalidToken {
		t.Fatalf("unexpected network error result: %+v", result)
	}
}

func TestSendMalformedRequestResult(t *testing.T) {
	client, _ := newInsecureTestClient(t, "http://127.0.0.1:1", nil)
	result := client.Send(context.Background(), SendRequest{PushType: "alert", Body: "hello"})
	if result.OK || result.StatusCode != 400 || result.Retryable || result.InvalidToken {
		t.Fatalf("unexpected validation result: %+v", result)
	}
	if !strings.HasPrefix(result.Reason, "BadRequest: ") {
		t.Fatalf("unexpected reason: %q", result.Reason)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

func TestSendEnvironmentURLSelection(t *testing.T) {
	var mu sync.Mutex
	var urls []string
	signer, _ := newTestSigner(t)
	transport := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		mu.Lock()
		urls = append(urls, r.URL.String())
		mu.Unlock()
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     make(http.Header),
			Body:       io.NopCloser(strings.NewReader("")),
			Request:    r,
		}, nil
	})

	newEnvClient := func(defaultEnv string) *Client {
		client, err := NewClient(Config{
			Signer:             signer,
			BundleID:           "com.example.triage",
			DefaultEnvironment: defaultEnv,
			HTTPClient:         &http.Client{Transport: transport},
			Now:                func() time.Time { return time.Unix(1_700_000_000, 0).UTC() },
		})
		if err != nil {
			t.Fatalf("new client: %v", err)
		}
		return client
	}

	prodClient := newEnvClient(EnvironmentProduction)
	if res := prodClient.Send(context.Background(), SendRequest{DeviceToken: "tok", PushType: "alert", Body: "hi"}); !res.OK {
		t.Fatalf("production send failed: %+v", res)
	}
	if res := prodClient.Send(context.Background(), SendRequest{DeviceToken: "tok", PushType: "alert", Body: "hi", Environment: "sandbox"}); !res.OK {
		t.Fatalf("sandbox override send failed: %+v", res)
	}
	sandboxClient := newEnvClient(EnvironmentSandbox)
	if res := sandboxClient.Send(context.Background(), SendRequest{DeviceToken: "tok", PushType: "alert", Body: "hi"}); !res.OK {
		t.Fatalf("sandbox default send failed: %+v", res)
	}

	mu.Lock()
	defer mu.Unlock()
	want := []string{
		"https://api.push.apple.com/3/device/tok",
		"https://api.sandbox.push.apple.com/3/device/tok",
		"https://api.sandbox.push.apple.com/3/device/tok",
	}
	if len(urls) != len(want) {
		t.Fatalf("expected %d URLs, got %v", len(want), urls)
	}
	for i := range want {
		if urls[i] != want[i] {
			t.Fatalf("URL %d: expected %q, got %q", i, want[i], urls[i])
		}
	}
}

func TestClientConfigValidation(t *testing.T) {
	signer, _ := newTestSigner(t)
	if _, err := NewClient(Config{BundleID: "b"}); err == nil {
		t.Fatal("expected missing signer error")
	}
	if _, err := NewClient(Config{Signer: signer}); err == nil {
		t.Fatal("expected missing bundle ID error")
	}
	if _, err := NewClient(Config{Signer: signer, BundleID: "b", DefaultEnvironment: "staging"}); err == nil {
		t.Fatal("expected invalid environment error")
	}
	for _, badBaseURL := range []string{
		"ftp://example.com",
		"not-a-url",
		"http://example.com",
		"https://user:pass@example.com",
		"https://example.com?debug=1",
		"https://example.com?",
		"https://example.com#frag",
		"https://example.com/\r\n",
		"https://:8443",
	} {
		if _, err := NewClient(Config{Signer: signer, BundleID: "b", BaseURL: badBaseURL}); err == nil {
			t.Fatalf("expected BaseURL %q to be rejected", badBaseURL)
		}
	}
	if _, err := NewClient(Config{
		Signer:                      signer,
		BundleID:                    "b",
		BaseURL:                     "http://127.0.0.1:8080",
		AllowInsecureHTTPForTesting: true,
	}); err != nil {
		t.Fatalf("expected http BaseURL to be allowed with AllowInsecureHTTPForTesting: %v", err)
	}
}

func TestSendExpiredProviderTokenInvalidatesAndRetriesOnce(t *testing.T) {
	t.Run("retries once with fresh token and succeeds", func(t *testing.T) {
		var (
			mu          sync.Mutex
			nowUnix     atomic.Int64
			authHeaders []string
		)
		nowUnix.Store(1_700_000_000)

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			authHeaders = append(authHeaders, r.Header.Get("Authorization"))
			attempt := len(authHeaders)
			mu.Unlock()
			if attempt == 1 {
				nowUnix.Store(1_700_000_005)
				w.WriteHeader(http.StatusForbidden)
				_, _ = io.WriteString(w, `{"reason":"ExpiredProviderToken"}`)
				return
			}
			w.Header().Set("apns-id", "retried-ok")
			w.WriteHeader(http.StatusOK)
		}))
		defer srv.Close()

		client, signer := newInsecureTestClient(t, srv.URL, srv.Client())
		signer.now = func() time.Time { return time.Unix(nowUnix.Load(), 0).UTC() }

		res := client.Send(context.Background(), SendRequest{
			DeviceToken: "tok",
			PushType:    "alert",
			Body:        "hello",
		})
		if !res.OK || res.StatusCode != http.StatusOK || res.ApnsID != "retried-ok" {
			t.Fatalf("expected retry success, got %+v", res)
		}
		mu.Lock()
		defer mu.Unlock()
		if len(authHeaders) != 2 {
			t.Fatalf("expected 2 requests, got %d", len(authHeaders))
		}
		if authHeaders[0] == authHeaders[1] {
			t.Fatal("expected retry to use a freshly signed provider token")
		}
	})

	t.Run("retries at most once when token stays expired", func(t *testing.T) {
		var calls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			calls.Add(1)
			w.WriteHeader(http.StatusForbidden)
			_, _ = io.WriteString(w, `{"reason":"ExpiredProviderToken"}`)
		}))
		defer srv.Close()

		client, _ := newInsecureTestClient(t, srv.URL, srv.Client())
		res := client.Send(context.Background(), SendRequest{
			DeviceToken: "tok",
			PushType:    "alert",
			Body:        "hello",
		})
		if calls.Load() != 2 {
			t.Fatalf("calls = %d, want 2 (initial + single retry)", calls.Load())
		}
		if res.OK || res.StatusCode != http.StatusForbidden || res.Reason != "ExpiredProviderToken" || !res.Retryable {
			t.Fatalf("unexpected result: %+v", res)
		}
	})
}

func TestClientDefaultHTTPClientDoesNotFollowRedirects(t *testing.T) {
	var targetHits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		targetHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer target.Close()

	redirector := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+r.URL.Path, http.StatusTemporaryRedirect)
	}))
	defer redirector.Close()

	client, _ := newInsecureTestClient(t, redirector.URL, nil)
	res := client.Send(context.Background(), SendRequest{
		DeviceToken: "tok",
		PushType:    "alert",
		Body:        "hello",
	})
	if res.OK || res.StatusCode != http.StatusTemporaryRedirect {
		t.Fatalf("expected redirect response without following, got %+v", res)
	}
	if targetHits.Load() != 0 {
		t.Fatalf("redirect target hits = %d, want 0", targetHits.Load())
	}
}

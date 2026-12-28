package chaosraft

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// Generic placeholder tokens and identifiers used by the chaos harness.
const (
	DefaultAdminToken        = "chaos-admin-token"
	DefaultResponderToken    = "chaos-responder-token"
	DefaultWebhookToken      = "chaos-webhook-secret-token"
	DefaultClusterToken      = "chaos-cluster-secret-token"
	DefaultAPNsAuthToken     = "chaos-relay-token"
	DefaultWatchdogToken     = "chaos-watchdog-token"
	DefaultTestRedirectPhone = "+15550100"
)

// ErrNoServerBinary is returned when TRIAGE_SERVER_BIN is unset and the blood
// compiler is not available on PATH to build the server.
var ErrNoServerBinary = errors.New("triage-server binary unavailable: set TRIAGE_SERVER_BIN or install `blood` on PATH")

var (
	serverBinaryOnce sync.Once
	serverBinaryPath string
	serverBinaryErr  error
	serverBuildDir   string
)

// ClusterOptions tunes timing and compaction knobs for a chaos cluster.
type ClusterOptions struct {
	SnapshotThreshold int
	ElectionTimeoutMs int
	HeartbeatMs       int
	QuorumTimeoutMs   int
	SMSSGatewayMode   string
	ExtraEnv          map[string]string
}

func defaultClusterOptions() ClusterOptions {
	return ClusterOptions{
		SnapshotThreshold: 20,
		ElectionTimeoutMs: 600,
		HeartbeatMs:       150,
		QuorumTimeoutMs:   2000,
		SMSSGatewayMode:   "http_json",
	}
}

type safeBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *safeBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *safeBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// NodeProcess tracks one real triage-server OS process.
type NodeProcess struct {
	ID      int
	Name    string
	Port    int
	Dir     string
	DBPath  string
	cmd     *exec.Cmd
	done    chan struct{}
	stopped bool
	running bool
	logs    *safeBuffer
}

// RaftStatus is the defensive, normalized projection of GET /internal/raft/status.
type RaftStatus struct {
	NodeID        uint64
	Role          string // leader | follower | candidate | pre_candidate | unknown
	ClusterMode   string // normal | degraded_minority
	CurrentTerm   uint64
	LeaderID      uint64
	HasLeader     bool
	CommitIndex   uint64
	LastApplied   uint64
	LastLogIndex  uint64
	SnapshotIndex uint64
	QuorumLost    bool
	FenceEpoch    uint64
	Enabled       bool
	Raw           map[string]any
}

// IsDegraded reports whether the node is in fail-operational minority mode.
func (s *RaftStatus) IsDegraded() bool {
	return s.ClusterMode == "degraded_minority" || s.QuorumLost
}

// APIResponse is a raw HTTP response from a triage-server node.
type APIResponse struct {
	Status  int
	Body    []byte
	Headers http.Header
}

// JSON decodes the response body into a generic map.
func (r *APIResponse) JSON() map[string]any {
	var m map[string]any
	if err := json.Unmarshal(r.Body, &m); err != nil {
		return map[string]any{}
	}
	return m
}

// ClusterHarness runs 3 real triage-server processes routed through the fault
// injecting RaftProxy and wired to MockSink for outbound side effects.
type ClusterHarness struct {
	T       testing.TB
	Opts    ClusterOptions
	Binary  string
	WorkDir string
	Sink    *MockSink
	Proxy   *RaftProxy
	Nodes   map[int]*NodeProcess

	mu       sync.Mutex
	client   *http.Client
	statusCl *http.Client
	closed   bool
}

func findRepoRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "api", "workspace.blood")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", fmt.Errorf("could not locate repository root containing api/workspace.blood")
		}
		dir = parent
	}
}

// ResolveServerBinary returns TRIAGE_SERVER_BIN or builds the server with the
// blood compiler into a temp directory. Returns ErrNoServerBinary when neither
// is available.
func ResolveServerBinary() (string, error) {
	serverBinaryOnce.Do(func() {
		if envBin := strings.TrimSpace(os.Getenv("TRIAGE_SERVER_BIN")); envBin != "" {
			abs, err := filepath.Abs(envBin)
			if err != nil {
				serverBinaryErr = fmt.Errorf("resolve TRIAGE_SERVER_BIN: %w", err)
				return
			}
			st, err := os.Stat(abs)
			if err != nil || st.IsDir() {
				serverBinaryErr = fmt.Errorf("TRIAGE_SERVER_BIN is not an executable file: %s", abs)
				return
			}
			serverBinaryPath = abs
			return
		}
		bloodPath, err := exec.LookPath("blood")
		if err != nil {
			serverBinaryErr = ErrNoServerBinary
			return
		}
		root, err := findRepoRoot()
		if err != nil {
			serverBinaryErr = err
			return
		}
		buildDir, err := os.MkdirTemp("", "triage-chaos-build-*")
		if err != nil {
			serverBinaryErr = fmt.Errorf("create build dir: %w", err)
			return
		}
		out := filepath.Join(buildDir, "triage-server")
		cmd := exec.Command(bloodPath, "build", "triage.server.main", "-o", out)
		cmd.Dir = filepath.Join(root, "api")
		combined, err := cmd.CombinedOutput()
		if err != nil {
			serverBinaryErr = fmt.Errorf("blood build triage.server.main failed: %w\n%s", err, string(combined))
			return
		}
		serverBuildDir = buildDir
		serverBinaryPath = out
	})
	return serverBinaryPath, serverBinaryErr
}

// RequireServerBinary skips the calling test when no server binary can be
// resolved, and fails when resolution hit an unexpected error.
func RequireServerBinary(t testing.TB) string {
	t.Helper()
	bin, err := ResolveServerBinary()
	if err != nil {
		if errors.Is(err, ErrNoServerBinary) {
			t.Skipf("skipping real-binary chaos test: %v", err)
		}
		t.Fatalf("resolve triage-server binary: %v", err)
	}
	return bin
}

func freeLoopbackPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	return port, nil
}

func mergeEnv(base []string, overrides map[string]string) []string {
	out := make([]string, 0, len(base)+len(overrides))
	for _, entry := range base {
		key := entry
		if idx := strings.IndexByte(entry, '='); idx >= 0 {
			key = entry[:idx]
		}
		if _, override := overrides[key]; override {
			continue
		}
		if strings.HasPrefix(key, "TRIAGE_") {
			continue
		}
		out = append(out, entry)
	}
	for k, v := range overrides {
		out = append(out, k+"="+v)
	}
	return out
}

// NewClusterHarness starts the mock sink, Raft proxy and three real
// triage-server processes on free loopback ports with separate SQLite DBs.
func NewClusterHarness(t testing.TB, opts ClusterOptions) *ClusterHarness {
	t.Helper()
	bin := RequireServerBinary(t)

	opts = mergeOptions(opts)
	workDir, err := os.MkdirTemp("", "triage-chaos-run-*")
	if err != nil {
		t.Fatalf("create chaos workdir: %v", err)
	}
	sink, err := NewMockSink()
	if err != nil {
		_ = os.RemoveAll(workDir)
		t.Fatalf("start mock sink: %v", err)
	}
	nodePorts := make(map[int]int, 3)
	for id := 1; id <= 3; id++ {
		port, err := freeLoopbackPort()
		if err != nil {
			sink.Close()
			_ = os.RemoveAll(workDir)
			t.Fatalf("allocate port for node %d: %v", id, err)
		}
		nodePorts[id] = port
	}
	proxy, err := NewRaftProxy(nodePorts)
	if err != nil {
		sink.Close()
		_ = os.RemoveAll(workDir)
		t.Fatalf("start raft proxy: %v", err)
	}

	h := &ClusterHarness{
		T:       t,
		Opts:    opts,
		Binary:  bin,
		WorkDir: workDir,
		Sink:    sink,
		Proxy:   proxy,
		Nodes:   make(map[int]*NodeProcess, 3),
		client: &http.Client{
			Timeout: 10 * time.Second,
		},
		statusCl: &http.Client{
			Timeout: 700 * time.Millisecond,
		},
	}
	for id := 1; id <= 3; id++ {
		dir := filepath.Join(workDir, fmt.Sprintf("node-%d", id))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			h.Cleanup()
			t.Fatalf("create node %d dir: %v", id, err)
		}
		h.Nodes[id] = &NodeProcess{
			ID:     id,
			Name:   fmt.Sprintf("triage-%d", id-1),
			Port:   nodePorts[id],
			Dir:    dir,
			DBPath: filepath.Join(dir, "triage.db"),
			logs:   &safeBuffer{},
		}
	}
	t.Cleanup(h.Cleanup)

	for id := 1; id <= 3; id++ {
		if err := h.StartNode(id); err != nil {
			h.Cleanup()
			t.Fatalf("start node %d: %v\nlogs:\n%s", id, err, h.Logs(id))
		}
	}
	for id := 1; id <= 3; id++ {
		if err := h.waitHealthy(id, 15*time.Second); err != nil {
			h.Cleanup()
			t.Fatalf("node %d not healthy: %v\nlogs:\n%s", id, err, h.Logs(id))
		}
	}
	return h
}

func mergeOptions(opts ClusterOptions) ClusterOptions {
	def := defaultClusterOptions()
	if opts.SnapshotThreshold <= 0 {
		opts.SnapshotThreshold = def.SnapshotThreshold
	}
	if opts.ElectionTimeoutMs <= 0 {
		opts.ElectionTimeoutMs = def.ElectionTimeoutMs
	}
	if opts.HeartbeatMs <= 0 {
		opts.HeartbeatMs = def.HeartbeatMs
	}
	if opts.QuorumTimeoutMs <= 0 {
		opts.QuorumTimeoutMs = def.QuorumTimeoutMs
	}
	if opts.SMSSGatewayMode == "" {
		opts.SMSSGatewayMode = def.SMSSGatewayMode
	}
	return opts
}

func (h *ClusterHarness) nodeEnv(n *NodeProcess) map[string]string {
	peers := []string{
		fmt.Sprintf("1=%s", h.Proxy.ProxyURL(1)),
		fmt.Sprintf("2=%s", h.Proxy.ProxyURL(2)),
		fmt.Sprintf("3=%s", h.Proxy.ProxyURL(3)),
	}
	env := map[string]string{
		"TRIAGE_PORT":                        strconv.Itoa(n.Port),
		"TRIAGE_DB_PATH":                     n.DBPath,
		"TRIAGE_PUBLIC_BASE_URL":             fmt.Sprintf("http://127.0.0.1:%d", n.Port),
		"TRIAGE_API_TOKENS":                  DefaultAdminToken + "=chaos-admin=admin;" + DefaultResponderToken + "=chaos-responder=incidents:read,incidents:write,devices:write",
		"TRIAGE_WEBHOOK_TOKEN":               DefaultWebhookToken,
		"TRIAGE_ALLOW_ANON_DEV":              "false",
		"TRIAGE_APNS_RELAY_URL":              h.Sink.URL(),
		"TRIAGE_APNS_RELAY_AUTH_TOKEN":       DefaultAPNsAuthToken,
		"TRIAGE_SMS_GATEWAY_URL":             h.Sink.URL() + "/sms",
		"TRIAGE_SMS_GATEWAY_MODE":            h.Opts.SMSSGatewayMode,
		"TRIAGE_TEST_REDIRECT_PHONE":         DefaultTestRedirectPhone,
		"TRIAGE_WATCHDOG_URL":                h.Sink.URL(),
		"TRIAGE_WATCHDOG_TOKEN":              DefaultWatchdogToken,
		"TRIAGE_INSTANCE_ID":                 n.Name,
		"TRIAGE_CLUSTER_ENABLED":             "true",
		"TRIAGE_NODE_ID":                     strconv.Itoa(n.ID),
		"TRIAGE_NODE_NAME":                   n.Name,
		"TRIAGE_CLUSTER_PEERS":               strings.Join(peers, ","),
		"TRIAGE_CLUSTER_AUTH_TOKEN":          DefaultClusterToken,
		"TRIAGE_CLUSTER_ELECTION_TIMEOUT_MS": strconv.Itoa(h.Opts.ElectionTimeoutMs),
		"TRIAGE_CLUSTER_HEARTBEAT_MS":        strconv.Itoa(h.Opts.HeartbeatMs),
		"TRIAGE_CLUSTER_QUORUM_TIMEOUT_MS":   strconv.Itoa(h.Opts.QuorumTimeoutMs),
		"TRIAGE_CLUSTER_SNAPSHOT_THRESHOLD":  strconv.Itoa(h.Opts.SnapshotThreshold),
	}
	for k, v := range h.Opts.ExtraEnv {
		env[k] = v
	}
	return env
}

// StartNode launches (or relaunches) one real triage-server process.
func (h *ClusterHarness) StartNode(id int) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.startNodeLocked(id)
}

func (h *ClusterHarness) startNodeLocked(id int) error {
	n, ok := h.Nodes[id]
	if !ok {
		return fmt.Errorf("unknown node id %d", id)
	}
	if n.running {
		return nil
	}
	cmd := exec.Command(h.Binary)
	cmd.Env = mergeEnv(os.Environ(), h.nodeEnv(n))
	cmd.Stdout = n.logs
	cmd.Stderr = n.logs
	if err := cmd.Start(); err != nil {
		return fmt.Errorf("start process: %w", err)
	}
	done := make(chan struct{})
	n.cmd = cmd
	n.done = done
	n.running = true
	n.stopped = false
	go func(proc *NodeProcess, c *exec.Cmd, d chan struct{}) {
		_ = c.Wait()
		close(d)
		h.mu.Lock()
		if proc.done == d {
			proc.running = false
			proc.stopped = false
			proc.cmd = nil
		}
		h.mu.Unlock()
	}(n, cmd, done)
	return nil
}

func (h *ClusterHarness) waitHealthy(id int, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for {
		h.mu.Lock()
		n := h.Nodes[id]
		running := n.running
		done := n.done
		h.mu.Unlock()
		if !running {
			select {
			case <-time.After(50 * time.Millisecond):
			default:
			}
			return fmt.Errorf("process exited before becoming healthy")
		}
		select {
		case <-done:
			return fmt.Errorf("process exited before becoming healthy")
		default:
		}
		resp, err := h.client.Get(fmt.Sprintf("http://127.0.0.1:%d/healthz", h.Nodes[id].Port))
		if err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				return nil
			}
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("healthz timeout after %s", timeout)
		}
		time.Sleep(75 * time.Millisecond)
	}
}

// KillNode sends SIGKILL to the node process and waits for it to exit.
func (h *ClusterHarness) KillNode(id int) error {
	h.mu.Lock()
	n, ok := h.Nodes[id]
	if !ok {
		h.mu.Unlock()
		return fmt.Errorf("unknown node id %d", id)
	}
	cmd := n.cmd
	done := n.done
	n.stopped = false
	h.mu.Unlock()
	if cmd == nil || cmd.Process == nil || done == nil {
		return nil
	}
	_ = cmd.Process.Signal(syscall.SIGKILL)
	select {
	case <-done:
		return nil
	case <-time.After(5 * time.Second):
		return fmt.Errorf("node %d did not exit after SIGKILL", id)
	}
}

// StopNode sends SIGSTOP to freeze the process (simulates a zombie leader).
func (h *ClusterHarness) StopNode(id int) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	n, ok := h.Nodes[id]
	if !ok {
		return fmt.Errorf("unknown node id %d", id)
	}
	if !n.running || n.cmd == nil || n.cmd.Process == nil {
		return fmt.Errorf("node %d is not running", id)
	}
	if err := n.cmd.Process.Signal(syscall.SIGSTOP); err != nil {
		return fmt.Errorf("SIGSTOP node %d: %w", id, err)
	}
	n.stopped = true
	return nil
}

// ContinueNode sends SIGCONT to resume a previously frozen process.
func (h *ClusterHarness) ContinueNode(id int) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	n, ok := h.Nodes[id]
	if !ok {
		return fmt.Errorf("unknown node id %d", id)
	}
	if !n.running || n.cmd == nil || n.cmd.Process == nil {
		return fmt.Errorf("node %d is not running", id)
	}
	if err := n.cmd.Process.Signal(syscall.SIGCONT); err != nil {
		return fmt.Errorf("SIGCONT node %d: %w", id, err)
	}
	n.stopped = false
	return nil
}

// WipeNodeDB deletes the node's entire local SQLite database directory while
// the process is stopped/killed.
func (h *ClusterHarness) WipeNodeDB(id int) error {
	h.mu.Lock()
	n, ok := h.Nodes[id]
	if !ok {
		h.mu.Unlock()
		return fmt.Errorf("unknown node id %d", id)
	}
	running := n.running
	dir := n.Dir
	h.mu.Unlock()
	if running {
		return fmt.Errorf("refusing to wipe DB of running node %d", id)
	}
	if err := os.RemoveAll(dir); err != nil {
		return err
	}
	return os.MkdirAll(dir, 0o755)
}

// Logs returns captured stdout/stderr for one node.
func (h *ClusterHarness) Logs(id int) string {
	h.mu.Lock()
	n := h.Nodes[id]
	h.mu.Unlock()
	if n == nil || n.logs == nil {
		return ""
	}
	return n.logs.String()
}

func (h *ClusterHarness) nodeState(id int) (running, stopped bool, port int) {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := h.Nodes[id]
	if n == nil {
		return false, false, 0
	}
	return n.running, n.stopped, n.Port
}

func (h *ClusterHarness) nodePort(id int) int {
	_, _, port := h.nodeState(id)
	return port
}

func toUint(v any) (uint64, bool) {
	switch t := v.(type) {
	case float64:
		if t < 0 {
			return 0, false
		}
		return uint64(t), true
	case int:
		if t < 0 {
			return 0, false
		}
		return uint64(t), true
	case int64:
		if t < 0 {
			return 0, false
		}
		return uint64(t), true
	case uint64:
		return t, true
	case json.Number:
		n, err := strconv.ParseUint(t.String(), 10, 64)
		return n, err == nil
	case string:
		n, err := strconv.ParseUint(strings.TrimSpace(t), 10, 64)
		return n, err == nil
	case map[string]any:
		for _, k := range []string{"Some", "some", "value", "Value"} {
			if inner, ok := t[k]; ok {
				return toUint(inner)
			}
		}
	}
	return 0, false
}

func toBool(v any) bool {
	switch t := v.(type) {
	case bool:
		return t
	case string:
		l := strings.ToLower(strings.TrimSpace(t))
		return l == "true" || l == "1" || l == "yes"
	case float64:
		return t != 0
	}
	return false
}

func lookupField(m map[string]any, names ...string) (any, bool) {
	for _, n := range names {
		if v, ok := m[n]; ok {
			return v, true
		}
	}
	lower := make(map[string]any, len(m)*2)
	for k, v := range m {
		lk := strings.ToLower(k)
		lower[lk] = v
		lower[strings.ReplaceAll(lk, "_", "")] = v
	}
	for _, n := range names {
		ln := strings.ToLower(n)
		if v, ok := lower[ln]; ok {
			return v, true
		}
		if v, ok := lower[strings.ReplaceAll(ln, "_", "")]; ok {
			return v, true
		}
	}
	return nil, false
}

func normalizeRole(raw string) string {
	l := strings.ToLower(strings.TrimSpace(raw))
	compact := strings.ReplaceAll(l, "_", "")
	switch {
	case strings.Contains(compact, "precandidate"):
		return "pre_candidate"
	case strings.Contains(compact, "leader"):
		return "leader"
	case strings.Contains(compact, "candidate"):
		return "candidate"
	case strings.Contains(compact, "follower"):
		return "follower"
	case l == "":
		return "unknown"
	default:
		return l
	}
}

func normalizeClusterMode(raw string) string {
	l := strings.ToLower(strings.TrimSpace(raw))
	compact := strings.NewReplacer("_", "", "-", "").Replace(l)
	switch {
	case strings.Contains(compact, "degraded") || strings.Contains(compact, "minority"):
		return "degraded_minority"
	case compact == "" || strings.Contains(compact, "normal"):
		return "normal"
	default:
		return l
	}
}

func parseRaftStatus(raw []byte) (*RaftStatus, error) {
	var root map[string]any
	if err := json.Unmarshal(raw, &root); err != nil {
		return nil, fmt.Errorf("decode raft status JSON: %w (body=%s)", err, string(raw))
	}
	body := root
	for _, nestedKey := range []string{"status", "raft_status", "raftStatus", "data"} {
		if v, ok := body[nestedKey]; ok {
			if nested, ok := v.(map[string]any); ok {
				body = nested
				break
			}
		}
	}
	st := &RaftStatus{Raw: body}
	if v, ok := lookupField(body, "node_id", "nodeId", "id"); ok {
		st.NodeID, _ = toUint(v)
	}
	if v, ok := lookupField(body, "role", "raft_role"); ok {
		if s, ok := v.(string); ok {
			st.Role = normalizeRole(s)
		}
	}
	if st.Role == "" {
		st.Role = "unknown"
	}
	if v, ok := lookupField(body, "cluster_mode", "clusterMode", "mode"); ok {
		if s, ok := v.(string); ok {
			st.ClusterMode = normalizeClusterMode(s)
		}
	}
	if st.ClusterMode == "" {
		st.ClusterMode = "normal"
	}
	if v, ok := lookupField(body, "current_term", "currentTerm", "term"); ok {
		st.CurrentTerm, _ = toUint(v)
	}
	if v, ok := lookupField(body, "leader_id", "leaderId", "leader"); ok && v != nil {
		if lid, ok := toUint(v); ok && lid > 0 {
			st.LeaderID = lid
			st.HasLeader = true
		}
	}
	if v, ok := lookupField(body, "commit_index", "commitIndex"); ok {
		st.CommitIndex, _ = toUint(v)
	}
	if v, ok := lookupField(body, "last_applied", "lastApplied", "applied_index", "appliedIndex"); ok {
		st.LastApplied, _ = toUint(v)
	}
	if v, ok := lookupField(body, "last_log_index", "lastLogIndex"); ok {
		st.LastLogIndex, _ = toUint(v)
	}
	if v, ok := lookupField(body, "snapshot_index", "snapshotIndex"); ok {
		st.SnapshotIndex, _ = toUint(v)
	}
	if v, ok := lookupField(body, "quorum_lost", "quorumLost"); ok {
		st.QuorumLost = toBool(v)
	}
	if v, ok := lookupField(body, "fence_epoch", "fenceEpoch", "epoch"); ok {
		st.FenceEpoch, _ = toUint(v)
	}
	if v, ok := lookupField(body, "enabled"); ok {
		st.Enabled = toBool(v)
	}
	return st, nil
}

// Status fetches and parses GET /internal/raft/status from node id.
func (h *ClusterHarness) Status(id int) (*RaftStatus, error) {
	port := h.nodePort(id)
	if port == 0 {
		return nil, fmt.Errorf("unknown node id %d", id)
	}
	url := fmt.Sprintf("http://127.0.0.1:%d/internal/raft/status", port)
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+DefaultClusterToken)
	resp, err := h.statusCl.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("GET /internal/raft/status on node %d returned HTTP %d: %s", id, resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return parseRaftStatus(body)
}

// ActiveNodeIDs returns node IDs that are running and not SIGSTOPped.
func (h *ClusterHarness) ActiveNodeIDs() []int {
	h.mu.Lock()
	defer h.mu.Unlock()
	ids := make([]int, 0, 3)
	for id := 1; id <= 3; id++ {
		n := h.Nodes[id]
		if n != nil && n.running && !n.stopped {
			ids = append(ids, id)
		}
	}
	return ids
}

func (h *ClusterHarness) snapshotStatuses() (map[int]*RaftStatus, map[int]error, []int) {
	ids := h.ActiveNodeIDs()
	statuses := make(map[int]*RaftStatus, len(ids))
	errs := make(map[int]error)
	for _, id := range ids {
		st, err := h.Status(id)
		if err != nil {
			errs[id] = err
			continue
		}
		statuses[id] = st
	}
	return statuses, errs, ids
}

func formatStatuses(statuses map[int]*RaftStatus, errs map[int]error) string {
	var b strings.Builder
	for id := 1; id <= 3; id++ {
		if st, ok := statuses[id]; ok {
			fmt.Fprintf(&b, "node%d={role=%s mode=%s term=%d leader=%d(%v) commit=%d applied=%d snap=%d quorum_lost=%v}; ",
				id, st.Role, st.ClusterMode, st.CurrentTerm, st.LeaderID, st.HasLeader, st.CommitIndex, st.LastApplied, st.SnapshotIndex, st.QuorumLost)
		} else if err, ok := errs[id]; ok {
			fmt.Fprintf(&b, "node%d={err=%v}; ", id, err)
		}
	}
	return b.String()
}

// WaitForLeader waits until exactly one active node reports the leader role and
// the remaining reachable active nodes agree on its ID and term.
func (h *ClusterHarness) WaitForLeader(timeout time.Duration) (int, error) {
	deadline := time.Now().Add(timeout)
	var last string
	for {
		statuses, errs, ids := h.snapshotStatuses()
		last = formatStatuses(statuses, errs)
		var leader *RaftStatus
		leaderID := 0
		leaderCount := 0
		for id, st := range statuses {
			if st.Role == "leader" {
				leaderCount++
				leader = st
				leaderID = id
			}
		}
		if leaderCount == 1 && leader != nil && len(statuses) == len(ids) && len(ids) > 0 {
			agreed := true
			for id, st := range statuses {
				if id == leaderID {
					continue
				}
				if st.Role == "leader" {
					agreed = false
					break
				}
				if st.CurrentTerm > leader.CurrentTerm {
					agreed = false
					break
				}
				if st.HasLeader && st.LeaderID != uint64(leaderID) {
					agreed = false
					break
				}
			}
			if agreed {
				return leaderID, nil
			}
		}
		if time.Now().After(deadline) {
			return 0, fmt.Errorf("no stable leader within %s; last statuses: %s", timeout, last)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// WaitForQuorumConvergence waits until a single leader exists, all active
// nodes agree on term/leader, are in normal mode, and have applied up to the
// leader commit index.
func (h *ClusterHarness) WaitForQuorumConvergence(timeout time.Duration) (int, error) {
	deadline := time.Now().Add(timeout)
	var last string
	for {
		statuses, errs, ids := h.snapshotStatuses()
		last = formatStatuses(statuses, errs)
		if len(statuses) == len(ids) && len(ids) > 0 {
			var leader *RaftStatus
			leaderID := 0
			leaderCount := 0
			for id, st := range statuses {
				if st.Role == "leader" {
					leaderCount++
					leader = st
					leaderID = id
				}
			}
			if leaderCount == 1 && leader != nil && leader.ClusterMode == "normal" && !leader.QuorumLost {
				ok := true
				for id, st := range statuses {
					if st.ClusterMode != "normal" || st.QuorumLost {
						ok = false
						break
					}
					if st.CurrentTerm != leader.CurrentTerm {
						ok = false
						break
					}
					if id != leaderID {
						if st.Role == "leader" || (st.HasLeader && st.LeaderID != uint64(leaderID)) {
							ok = false
							break
						}
					}
					if st.LastApplied < leader.CommitIndex {
						ok = false
						break
					}
				}
				if ok {
					return leaderID, nil
				}
			}
		}
		if time.Now().After(deadline) {
			return 0, fmt.Errorf("cluster did not converge within %s; last statuses: %s", timeout, last)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// APICall performs an authenticated HTTP request against node id.
func (h *ClusterHarness) APICall(nodeID int, method, path string, body any, idemKey string) (*APIResponse, error) {
	var reader io.Reader
	switch b := body.(type) {
	case nil:
		reader = nil
	case []byte:
		reader = bytes.NewReader(b)
	case string:
		reader = strings.NewReader(b)
	default:
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		reader = bytes.NewReader(raw)
	}
	port := h.nodePort(nodeID)
	if port == 0 {
		return nil, fmt.Errorf("unknown node id %d", nodeID)
	}
	url := fmt.Sprintf("http://127.0.0.1:%d%s", port, path)
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+DefaultAdminToken)
	if reader != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if idemKey != "" {
		req.Header.Set("Idempotency-Key", idemKey)
	}
	resp, err := h.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	return &APIResponse{Status: resp.StatusCode, Body: raw, Headers: resp.Header.Clone()}, nil
}

// Metrics fetches the raw Prometheus /metrics body from node id.
func (h *ClusterHarness) Metrics(nodeID int) (string, error) {
	resp, err := h.APICall(nodeID, http.MethodGet, "/metrics", nil, "")
	if err != nil {
		return "", err
	}
	if resp.Status != http.StatusOK {
		return "", fmt.Errorf("GET /metrics on node %d returned HTTP %d", nodeID, resp.Status)
	}
	return string(resp.Body), nil
}

// SendAlertmanagerWebhook posts a generic Alertmanager v4 firing webhook to
// nodeID using the configured webhook bearer token.
func (h *ClusterHarness) SendAlertmanagerWebhook(nodeID int, alertName, severity, status string) (*APIResponse, error) {
	if status == "" {
		status = "firing"
	}
	if severity == "" {
		severity = "critical"
	}
	fingerprint := "chaos-" + alertName
	payload := map[string]any{
		"version":           "4",
		"groupKey":          "chaos:" + alertName,
		"status":            status,
		"receiver":          "triage",
		"groupLabels":       map[string]any{"alertname": alertName},
		"commonLabels":      map[string]any{"alertname": alertName, "severity": severity},
		"commonAnnotations": map[string]any{"summary": "Chaos test alert " + alertName},
		"externalURL":       "http://alertmanager.example.com",
		"alerts": []map[string]any{
			{
				"status":       status,
				"labels":       map[string]any{"alertname": alertName, "severity": severity},
				"annotations":  map[string]any{"summary": "Chaos test alert " + alertName},
				"startsAt":     time.Now().UTC().Format(time.RFC3339),
				"endsAt":       "",
				"generatorURL": "http://prometheus.example.com/graph",
				"fingerprint":  fingerprint,
			},
		},
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	port := h.nodePort(nodeID)
	if port == 0 {
		return nil, fmt.Errorf("unknown node id %d", nodeID)
	}
	url := fmt.Sprintf("http://127.0.0.1:%d/webhooks/alertmanager", port)
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+DefaultWebhookToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := h.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	return &APIResponse{Status: resp.StatusCode, Body: body, Headers: resp.Header.Clone()}, nil
}

// WebhookCall posts an arbitrary JSON payload to a webhook endpoint on nodeID
// using the configured webhook bearer token.
func (h *ClusterHarness) WebhookCall(nodeID int, path string, payload any) (*APIResponse, error) {
	raw, err := json.Marshal(payload)
	if err != nil {
		return nil, err
	}
	port := h.nodePort(nodeID)
	if port == 0 {
		return nil, fmt.Errorf("unknown node id %d", nodeID)
	}
	url := fmt.Sprintf("http://127.0.0.1:%d%s", port, path)
	req, err := http.NewRequest(http.MethodPost, url, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+DefaultWebhookToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := h.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, err
	}
	return &APIResponse{Status: resp.StatusCode, Body: body, Headers: resp.Header.Clone()}, nil
}

// SeedIDs holds the IDs created by SeedRoutingAndEscalation.
type SeedIDs struct {
	ContactID        string
	DeviceID         string
	PushTemplateID   string
	SMSTemplateID    string
	EscalationPathID string
	RoutingRuleID    string
}

// SeedRoutingAndEscalation creates a responder contact, an iOS device, push
// and SMS message templates, a 2-step escalation path (step 0: ios_push delay
// 0s, step 1: hardware_sms delay 2s) and a catch-all routing rule via the real
// HTTP API against leaderID.
func (h *ClusterHarness) SeedRoutingAndEscalation(leaderID int) (SeedIDs, error) {
	return h.seedRoutingAndEscalationWithDelay(leaderID, 2)
}

func (h *ClusterHarness) seedRoutingAndEscalationWithDelay(leaderID int, smsDelaySec int) (SeedIDs, error) {
	ids := SeedIDs{
		ContactID:        "chaos-oncall",
		DeviceID:         "chaos-iphone",
		PushTemplateID:   "tpl-chaos-push",
		SMSTemplateID:    "tpl-chaos-sms",
		EscalationPathID: "path-chaos",
		RoutingRuleID:    "rule-chaos",
	}
	steps := []struct {
		method string
		path   string
		body   map[string]any
		key    string
	}{
		{
			method: http.MethodPost,
			path:   "/api/contacts",
			key:    "chaos-seed-contact",
			body: map[string]any{
				"id":           ids.ContactID,
				"name":         "Chaos On-Call",
				"role":         "responder",
				"phone":        DefaultTestRedirectPhone,
				"push_enabled": true,
				"sms_enabled":  true,
				"is_external":  false,
			},
		},
		{
			method: http.MethodPost,
			path:   "/api/devices",
			key:    "chaos-seed-device",
			body: map[string]any{
				"id":                      ids.DeviceID,
				"contact_id":              ids.ContactID,
				"name":                    "Chaos iPhone",
				"platform":                "ios",
				"apns_token":              "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90",
				"environment":             "production",
				"critical_alerts_enabled": true,
				"live_activities_enabled": false,
			},
		},
		{
			method: http.MethodPost,
			path:   "/api/templates",
			key:    "chaos-seed-tpl-push",
			body: map[string]any{
				"id":             ids.PushTemplateID,
				"name":           "Chaos Push Alert",
				"channel":        "IosPush",
				"title_template": "[{{severity}}] {{title}}",
				"body_template":  "{{summary}}",
				"max_length":     240,
			},
		},
		{
			method: http.MethodPost,
			path:   "/api/templates",
			key:    "chaos-seed-tpl-sms",
			body: map[string]any{
				"id":             ids.SMSTemplateID,
				"name":           "Chaos SMS Alert",
				"channel":        "HardwareSms",
				"title_template": "",
				"body_template":  "ALERT {{incident_id}}: {{title}}",
				"max_length":     160,
			},
		},
		{
			method: http.MethodPost,
			path:   "/api/escalation-paths",
			key:    "chaos-seed-path",
			body: map[string]any{
				"id":          ids.EscalationPathID,
				"name":        "Chaos 2-Step Path",
				"description": "ios_push then hardware_sms",
				"steps": []map[string]any{
					{
						"step_index":         0,
						"delay_sec":          0,
						"channel":            "IosPush",
						"target_contact_ids": []string{ids.ContactID},
						"target_group_ids":   []string{},
						"template_id":        ids.PushTemplateID,
						"on_delivery_error":  "AdvanceImmediately",
					},
					{
						"step_index":         1,
						"delay_sec":          smsDelaySec,
						"channel":            "HardwareSms",
						"target_contact_ids": []string{ids.ContactID},
						"target_group_ids":   []string{},
						"template_id":        ids.SMSTemplateID,
						"on_delivery_error":  "AdvanceImmediately",
					},
				},
			},
		},
		{
			method: http.MethodPost,
			path:   "/api/routing-rules",
			key:    "chaos-seed-rule",
			body: map[string]any{
				"id":                    ids.RoutingRuleID,
				"name":                  "Chaos Catch-All Rule",
				"priority":              1,
				"enabled":               true,
				"source_type":           "",
				"conditions":            []any{},
				"escalation_path_id":    ids.EscalationPathID,
				"grace_window_sec":      0,
				"requires_ack":          true,
				"auto_resolve_on_clear": false,
			},
		},
	}
	for _, step := range steps {
		resp, err := h.APICall(leaderID, step.method, step.path, step.body, step.key)
		if err != nil {
			return ids, fmt.Errorf("seed %s %s: %w", step.method, step.path, err)
		}
		if resp.Status != http.StatusOK && resp.Status != http.StatusCreated {
			return ids, fmt.Errorf("seed %s %s returned HTTP %d: %s", step.method, step.path, resp.Status, strings.TrimSpace(string(resp.Body)))
		}
	}
	return ids, nil
}

// Cleanup terminates all node processes and stops the proxy and mock sink.
func (h *ClusterHarness) Cleanup() {
	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		return
	}
	h.closed = true
	procs := make([]*NodeProcess, 0, len(h.Nodes))
	for _, n := range h.Nodes {
		procs = append(procs, n)
	}
	h.mu.Unlock()

	for _, n := range procs {
		h.mu.Lock()
		cmd := n.cmd
		done := n.done
		h.mu.Unlock()
		if cmd != nil && cmd.Process != nil {
			_ = cmd.Process.Signal(syscall.SIGKILL)
			if done != nil {
				select {
				case <-done:
				case <-time.After(3 * time.Second):
				}
			}
		}
	}
	if h.Proxy != nil {
		h.Proxy.Close()
	}
	if h.Sink != nil {
		h.Sink.Close()
	}
	if h.WorkDir != "" {
		_ = os.RemoveAll(h.WorkDir)
	}
}

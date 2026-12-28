package chaosraft

import (
	"bytes"
	"fmt"
	"io"
	"math/rand"
	"net"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"
)

// edgeKey identifies a directed link between two Raft nodes. A zero value for
// From or To acts as a wildcard.
type edgeKey struct {
	From int
	To   int
}

type faultRule struct {
	blocked  bool
	delay    time.Duration
	dropRate float64
}

// RaftProxy is a userspace fault-injecting reverse proxy placed in front of
// each triage-server Raft listener. Every triage-server is configured with
// TRIAGE_CLUSTER_PEERS pointing at these proxy URLs, so every RequestVote,
// AppendEntries, InstallSnapshot and leader-forwarding RPC crosses the real OS
// TCP stack plus this controllable fault injector.
//
// The sender node ID is read from the X-Triage-Node-Id header attached by
// triage-server when it dials a peer.
type RaftProxy struct {
	mu           sync.Mutex
	targetPorts  map[int]int
	listeners    [4]net.Listener
	servers      [4]*http.Server
	ports        map[int]int
	blockedNodes map[int]bool
	rules        map[edgeKey]faultRule
	rng          *rand.Rand
	client       *http.Client

	Forwarded atomic.Int64
	Blocked   atomic.Int64
}

// NewRaftProxy binds one loopback proxy listener per Raft node ID (1..3) and
// forwards to the corresponding real triage-server target port.
func NewRaftProxy(targetPorts map[int]int) (*RaftProxy, error) {
	p := &RaftProxy{
		targetPorts:  targetPorts,
		ports:        make(map[int]int, 3),
		blockedNodes: make(map[int]bool),
		rules:        make(map[edgeKey]faultRule),
		rng:          rand.New(rand.NewSource(20261228)),
		client: &http.Client{
			Timeout: 1200 * time.Millisecond,
			Transport: &http.Transport{
				DisableKeepAlives:     true,
				ResponseHeaderTimeout: 1000 * time.Millisecond,
				DialContext: (&net.Dialer{
					Timeout:   500 * time.Millisecond,
					KeepAlive: 5 * time.Second,
				}).DialContext,
			},
		},
	}
	for _, id := range []int{1, 2, 3} {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			p.Close()
			return nil, fmt.Errorf("listen proxy for node %d: %w", id, err)
		}
		p.listeners[id] = ln
		p.ports[id] = ln.Addr().(*net.TCPAddr).Port
		toID := id
		srv := &http.Server{
			Handler:           p.handlerFor(toID),
			ReadHeaderTimeout: 2 * time.Second,
		}
		p.servers[id] = srv
		go func(id int, ln net.Listener, srv *http.Server) {
			_ = srv.Serve(ln)
		}(id, ln, srv)
	}
	return p, nil
}

// ProxyURL returns the loopback URL triage-server peers should target for id.
func (p *RaftProxy) ProxyURL(id int) string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return fmt.Sprintf("http://127.0.0.1:%d", p.ports[id])
}

// PartitionIsolate drops all proxy traffic to and from nodeID.
func (p *RaftProxy) PartitionIsolate(nodeID int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.blockedNodes[nodeID] = true
}

// PartitionAll isolates every node from every other node (1+1+1 split).
func (p *RaftProxy) PartitionAll() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for id := 1; id <= 3; id++ {
		p.blockedNodes[id] = true
	}
}

// BlockLink drops the directed link from -> to. Pass 0 for either side to
// wildcard that endpoint.
func (p *RaftProxy) BlockLink(from, to int) {
	p.mu.Lock()
	defer p.mu.Unlock()
	k := edgeKey{From: from, To: to}
	r := p.rules[k]
	r.blocked = true
	p.rules[k] = r
}

// SetDelay adds an artificial delay (taken as the maximum across matching
// rules) before forwarding RPCs on from -> to. Pass 0 for wildcard endpoints.
func (p *RaftProxy) SetDelay(from, to int, d time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	k := edgeKey{From: from, To: to}
	r := p.rules[k]
	r.delay = d
	p.rules[k] = r
}

// SetDropRate drops the given fraction [0,1] of RPCs on from -> to.
func (p *RaftProxy) SetDropRate(from, to int, rate float64) {
	if rate < 0 {
		rate = 0
	}
	if rate > 1 {
		rate = 1
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	k := edgeKey{From: from, To: to}
	r := p.rules[k]
	r.dropRate = rate
	p.rules[k] = r
}

// HealAll clears every partition, block, delay and drop rule.
func (p *RaftProxy) HealAll() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.blockedNodes = make(map[int]bool)
	p.rules = make(map[edgeKey]faultRule)
}

type effectiveRule struct {
	blocked  bool
	delay    time.Duration
	dropRate float64
}

func (p *RaftProxy) effectiveRuleLocked(from, to int) effectiveRule {
	var eff effectiveRule
	if p.blockedNodes[from] || p.blockedNodes[to] {
		eff.blocked = true
	}
	keys := []edgeKey{
		{From: from, To: to},
		{From: from, To: 0},
		{From: 0, To: to},
		{From: 0, To: 0},
	}
	for _, k := range keys {
		r, ok := p.rules[k]
		if !ok {
			continue
		}
		if r.blocked {
			eff.blocked = true
		}
		if r.delay > eff.delay {
			eff.delay = r.delay
		}
		if r.dropRate > eff.dropRate {
			eff.dropRate = r.dropRate
		}
	}
	return eff
}

func (p *RaftProxy) evaluate(from, to int) (block bool, delay time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	eff := p.effectiveRuleLocked(from, to)
	if eff.blocked {
		return true, 0
	}
	if eff.dropRate > 0 && p.rng.Float64() < eff.dropRate {
		return true, 0
	}
	return false, eff.delay
}

func (p *RaftProxy) handlerFor(toID int) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		fromID := 0
		if raw := r.Header.Get("X-Triage-Node-Id"); raw != "" {
			if parsed, err := strconv.Atoi(raw); err == nil {
				fromID = parsed
			}
		}
		block, delay := p.evaluate(fromID, toID)
		if block {
			p.Blocked.Add(1)
			http.Error(w, "raft link partitioned", http.StatusServiceUnavailable)
			return
		}
		if delay > 0 {
			select {
			case <-time.After(delay):
			case <-r.Context().Done():
				return
			}
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, "failed to read request body", http.StatusBadRequest)
			return
		}
		_ = r.Body.Close()

		targetPort := p.targetPorts[toID]
		targetURL := fmt.Sprintf("http://127.0.0.1:%d%s", targetPort, r.URL.RequestURI())
		upReq, err := http.NewRequestWithContext(r.Context(), r.Method, targetURL, bytes.NewReader(body))
		if err != nil {
			http.Error(w, "failed to build upstream request", http.StatusBadGateway)
			return
		}
		for k, vals := range r.Header {
			for _, v := range vals {
				upReq.Header.Add(k, v)
			}
		}
		upReq.ContentLength = int64(len(body))

		upResp, err := p.client.Do(upReq)
		if err != nil {
			http.Error(w, "raft peer unavailable: "+err.Error(), http.StatusServiceUnavailable)
			return
		}
		defer upResp.Body.Close()
		for k, vals := range upResp.Header {
			for _, v := range vals {
				w.Header().Add(k, v)
			}
		}
		w.WriteHeader(upResp.StatusCode)
		_, _ = io.Copy(w, upResp.Body)
		p.Forwarded.Add(1)
	}
}

// Close shuts down all proxy listeners.
func (p *RaftProxy) Close() {
	p.mu.Lock()
	servers := p.servers
	listeners := p.listeners
	p.mu.Unlock()
	for id := 1; id <= 3; id++ {
		if servers[id] != nil {
			_ = servers[id].Close()
		}
		if listeners[id] != nil {
			_ = listeners[id].Close()
		}
	}
}

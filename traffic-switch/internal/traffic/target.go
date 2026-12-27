package traffic

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httputil"
	"sync"
	"sync/atomic"
	"time"

	"trafficswitch/internal/wire"
)

// errDrained is the cause given to a request still running when its target's drain deadline passed.
var errDrained = errors.New("target drained")

// unwindGrace bounds how long a forced request may take to return after it was ended.
const unwindGrace = 2 * time.Second

// flight is one request a target is serving. A WebSocket flight carries its pair so a drain can
// close it with a close frame instead of cutting the socket.
type flight struct {
	cancel context.CancelCauseFunc
	ws     *wsPair
	// wsReady is set for a WebSocket upgrade and closed once its pair is attached or the upgrade
	// failed, so a close that comes between the 101 and the attach is not lost.
	wsReady chan struct{}
	wsOnce  sync.Once
	// body is the target's answer once its headers arrived; nil before.
	body atomic.Pointer[endableBody]
}

// flightKey carries a request's flight in its context, so the proxy can attach the answer to it.
type flightKey struct{}

// Target is one upstream address with its own connection pool and its own count of requests.
type Target struct {
	address   string
	maxConns  int
	transport *http.Transport
	proxy     *httputil.ReverseProxy
	options   *Options

	mu           sync.Mutex
	closed       bool
	draining     bool
	drainStarted time.Time
	drainEnded   time.Time
	drainInitial int
	inflight     map[*flight]struct{}
	idle         chan struct{}
}

func newTarget(address string, maxConns int, options *Options, counters *counters) *Target {
	dialer := &net.Dialer{Timeout: options.ConnectTimeout, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		Proxy:       nil,
		DialContext: dialer.DialContext,

		MaxIdleConnsPerHost:   min(maxConns, 256),
		IdleConnTimeout:       60 * time.Second,
		ResponseHeaderTimeout: options.ResponseHeaderTimeout,
		MaxConnsPerHost:       maxConns,
		ExpectContinueTimeout: time.Second,
		DisableCompression:    true,
	}
	t := &Target{
		address:   address,
		maxConns:  maxConns,
		transport: transport,
		options:   options,
		inflight:  map[*flight]struct{}{},
	}
	t.proxy = newReverseProxy(address, transport, counters)
	return t
}

// enter registers a request unless the target stopped taking new ones.
func (t *Target) enter(parent context.Context) (*flight, context.Context, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.closed {
		return nil, nil, false
	}
	ctx, cancel := context.WithCancelCause(parent)
	f := &flight{cancel: cancel}
	t.inflight[f] = struct{}{}
	return f, context.WithValue(ctx, flightKey{}, f), true
}

func (t *Target) leave(f *flight) {
	t.mu.Lock()
	defer t.mu.Unlock()
	f.cancel(nil)
	delete(t.inflight, f)
	if len(t.inflight) == 0 {
		if t.draining && t.drainEnded.IsZero() {
			t.drainEnded = time.Now()
		}
		if t.idle != nil {
			close(t.idle)
			t.idle = nil
		}
	}
}

// beginDrain stops the target from admitting new requests and snapshots how many in-flight
// requests were active when traffic switched away, so requests finishing before settle begins
// are still counted as completed by the drain.
func (t *Target) beginDrain() {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.draining {
		return
	}
	t.closed = true
	t.draining = true
	t.drainStarted = time.Now()
	t.drainInitial = len(t.inflight)
	if t.drainInitial == 0 {
		t.drainEnded = t.drainStarted
	}
}

// expectWebSocket marks a flight as an upgrade before anything is relayed.
func (t *Target) expectWebSocket(f *flight) {
	t.mu.Lock()
	defer t.mu.Unlock()
	f.wsReady = make(chan struct{})
}

func (t *Target) attach(f *flight, ws *wsPair) {
	t.mu.Lock()
	f.ws = ws
	t.mu.Unlock()
	f.settled()
}

// settled says the upgrade has its pair, or never will.
func (f *flight) settled() {
	if f.wsReady != nil {
		f.wsOnce.Do(func() { close(f.wsReady) })
	}
}

// webSocket waits, at most grace, for an upgrade to settle and returns its pair; nil for a plain
// request or an upgrade that failed.
func (t *Target) webSocket(f *flight, grace time.Duration) (*wsPair, bool) {
	t.mu.Lock()
	ready, ws := f.wsReady, f.ws
	t.mu.Unlock()
	if ready == nil {
		return nil, false
	}
	if ws == nil {
		timer := time.NewTimer(grace)
		defer timer.Stop()
		select {
		case <-ready:
		case <-timer.C:
		}
		t.mu.Lock()
		ws = f.ws
		t.mu.Unlock()
	}
	return ws, true
}

// idleSignal returns a channel closed once no request is in flight, or nil when none is now.
func (t *Target) idleSignal() (chan struct{}, int) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.inflight) == 0 {
		return nil, 0
	}
	if t.idle == nil {
		t.idle = make(chan struct{})
	}
	return t.idle, len(t.inflight)
}

func (t *Target) flights() []*flight {
	t.mu.Lock()
	defer t.mu.Unlock()
	out := make([]*flight, 0, len(t.inflight))
	for f := range t.inflight {
		out = append(out, f)
	}
	return out
}

// settle waits up to timeout for the requests in flight to finish, then ends the rest: an HTTP
// request is ended (the client gets 503 drain-deadline before its answer began, the end of the
// stream after) and a WebSocket gets a close frame 1001 on both sides. With close, the target stops
// taking new requests first and its idle connections are closed at the end.
func (t *Target) settle(timeout time.Duration, close bool) wire.DrainOutcome {
	if close {
		t.beginDrain()
	}
	t.mu.Lock()
	started := t.drainStarted
	initial := t.drainInitial
	var idle chan struct{}
	if !t.draining {
		started = time.Now()
		initial = len(t.inflight)
	}
	if len(t.inflight) > 0 {
		if t.idle == nil {
			t.idle = make(chan struct{})
		}
		idle = t.idle
	}
	t.mu.Unlock()
	forced := 0
	if idle != nil {
		timer := time.NewTimer(timeout)
		select {
		case <-idle:
		case <-timer.C:
			remaining := t.flights()
			forced = len(remaining)
			for _, f := range remaining {
				t.end(f)
			}
			t.awaitUnwind()
		}
		timer.Stop()
	}
	if close {
		t.transport.CloseIdleConnections()
	}
	t.mu.Lock()
	ended := t.drainEnded
	t.mu.Unlock()
	if ended.IsZero() {
		ended = time.Now()
	}
	return wire.DrainOutcome{
		Target:     t.address,
		Completed:  max(initial-forced, 0),
		Forced:     forced,
		DurationMs: max(ended.Sub(started).Milliseconds(), 0),
	}
}

func (t *Target) end(f *flight) {
	t.mu.Lock()
	upgrade := f.wsReady != nil
	t.mu.Unlock()
	if upgrade {
		go func() {
			if ws, _ := t.webSocket(f, t.options.WebSocketCloseGrace); ws != nil {
				ws.goingAway(t.options.WebSocketCloseGrace)
				return
			}
			f.cancel(errDrained)
		}()
		return
	}
	if body := f.body.Load(); body != nil {
		body.ended.Store(true)
	}
	f.cancel(errDrained)
}

// endRequests ends every HTTP request this target holds, as a drain deadline does; WebSockets
// are left to closeWebSockets, which waits for them.
func (t *Target) endRequests() {
	for _, f := range t.flights() {
		t.mu.Lock()
		upgrade := f.wsReady != nil
		t.mu.Unlock()
		if !upgrade {
			t.end(f)
		}
	}
}

func (t *Target) awaitUnwind() {
	idle, _ := t.idleSignal()
	if idle == nil {
		return
	}
	timer := time.NewTimer(unwindGrace + t.options.WebSocketCloseGrace)
	defer timer.Stop()
	select {
	case <-idle:
	case <-timer.C:
	}
}

// closeWebSockets sends every open WebSocket of this target a close frame 1001.
func (t *Target) closeWebSockets(grace time.Duration, wg *sync.WaitGroup) {
	for _, f := range t.flights() {
		t.mu.Lock()
		upgrade := f.wsReady != nil
		t.mu.Unlock()
		if !upgrade {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			if ws, _ := t.webSocket(f, grace); ws != nil {
				ws.goingAway(grace)
			}
		}()
	}
}

func (t *Target) status() wire.TargetStatus {
	t.mu.Lock()
	defer t.mu.Unlock()
	sockets := 0
	for f := range t.inflight {
		if f.wsReady != nil {
			sockets++
		}
	}
	return wire.TargetStatus{Address: t.address, Inflight: len(t.inflight), WebSockets: sockets}
}

// resetConnections drops idle pooled connections, so a restarted process on the same address is
// not reached through sockets of the process that is gone.
func (t *Target) resetConnections() { t.transport.CloseIdleConnections() }

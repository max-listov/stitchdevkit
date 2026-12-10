package traffic

import (
	"context"
	"sync"
	"time"
)

type gateOutcome int

const (
	gateProceed gateOutcome = iota
	gateQueueFull
	gateWaitExceeded
	gateClientGone
)

// pauseGate holds a service's new requests while it is paused. A held request waits for the
// resume, at most the declared wait; the number held at once is bounded; past either ceiling
// the request is answered 503 with Retry-After at once rather than left hanging.
type pauseGate struct {
	mu        sync.Mutex
	paused    bool
	since     time.Time
	options   PauseOptions
	queued    int
	admitted  int
	idle      chan struct{}
	release   chan struct{}
	expiry    *time.Timer
	onExpired func()
}

func (g *pauseGate) wait(ctx context.Context) gateOutcome {
	g.mu.Lock()
	if !g.paused {
		g.admitted++
		g.mu.Unlock()
		return gateProceed
	}
	if g.queued >= g.options.MaxQueued {
		g.mu.Unlock()
		return gateQueueFull
	}
	g.queued++
	release := g.release
	timer := time.NewTimer(g.options.Wait)
	g.mu.Unlock()
	defer timer.Stop()

	outcome := gateProceed
	select {
	case <-release:
	case <-timer.C:
		outcome = gateWaitExceeded
	case <-ctx.Done():
		outcome = gateClientGone
	}
	g.mu.Lock()
	g.queued--
	if outcome == gateProceed {
		g.admitted++
	}
	g.mu.Unlock()
	return outcome
}

// done ends a request the gate admitted.
func (g *pauseGate) done() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.admitted--
	if g.admitted == 0 && g.idle != nil {
		close(g.idle)
		g.idle = nil
	}
}

// idleSignal returns a channel closed once no admitted request is running, or nil when none is.
func (g *pauseGate) idleSignal() (chan struct{}, int) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.admitted == 0 {
		return nil, 0
	}
	if g.idle == nil {
		g.idle = make(chan struct{})
	}
	return g.idle, g.admitted
}

// pause starts holding requests, or updates the ceilings of a pause already in force. since is
// when the pause began; a restored pause keeps its original start and so its original expiry.
func (g *pauseGate) pause(options PauseOptions, since time.Time) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.paused {
		g.paused = true
		g.since = since
		g.release = make(chan struct{})
	}
	g.options = options
	if g.expiry != nil {
		g.expiry.Stop()
	}
	remaining := time.Until(g.since.Add(options.MaxPause))
	g.expiry = time.AfterFunc(max(remaining, 0), g.onExpired)
}

// resume releases every held request. It returns how many were held and how long the pause lasted.
func (g *pauseGate) resume() (int, time.Duration, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if !g.paused {
		return 0, 0, false
	}
	g.paused = false
	close(g.release)
	g.release = nil
	if g.expiry != nil {
		g.expiry.Stop()
		g.expiry = nil
	}
	return g.queued, time.Since(g.since), true
}

type pauseState struct {
	paused  bool
	since   time.Time
	options PauseOptions
	queued  int
}

func (g *pauseGate) state() pauseState {
	g.mu.Lock()
	defer g.mu.Unlock()
	return pauseState{paused: g.paused, since: g.since, options: g.options, queued: g.queued}
}

package traffic

import (
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"trafficswitch/internal/wire"
)

// route is what a request is matched against; it is replaced whole, never edited.
type route struct {
	hosts  []string
	prefix string
}

func (r *route) matches(host, path string) bool {
	if len(r.hosts) > 0 && !slices.Contains(r.hosts, host) {
		return false
	}
	return prefixMatches(r.prefix, path)
}

// prefixMatches holds a prefix to whole path segments: /api matches /api and /api/x, not /apix.
func prefixMatches(prefix, path string) bool {
	if prefix == "/" {
		return true
	}
	return path == prefix || strings.HasPrefix(path, prefix+"/")
}

func (r *route) overlaps(hosts []string, prefix string) bool {
	if r.prefix != prefix {
		return false
	}
	if len(r.hosts) == 0 || len(hosts) == 0 {
		return len(r.hosts) == 0 && len(hosts) == 0
	}
	for _, h := range hosts {
		if slices.Contains(r.hosts, h) {
			return true
		}
	}
	return false
}

// Service is one routed name: its route, its active target, the targets still draining, its
// pause gate and its counters.
type Service struct {
	name     atomic.Pointer[string]
	route    atomic.Pointer[route]
	counters counters
	gate     pauseGate

	mu         sync.Mutex
	active     *Target
	health     Health
	owner      *wire.ServiceOwner
	draining   map[*Target]struct{}
	lastSwitch time.Time
}

func newService(name string) *Service {
	s := &Service{draining: map[*Target]struct{}{}}
	nameCopy := name
	s.name.Store(&nameCopy)
	s.route.Store(&route{prefix: "/"})
	return s
}

func (s *Service) currentName() string {
	if ptr := s.name.Load(); ptr != nil {
		return *ptr
	}
	return ""
}

func (s *Service) currentOwner() *wire.ServiceOwner {
	s.mu.Lock()
	defer s.mu.Unlock()
	return cloneOwner(s.owner)
}

func (s *Service) setOwner(owner *wire.ServiceOwner) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.owner = cloneOwner(owner)
}

func (s *Service) current() *Target {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.active
}

// install makes d the service's route and, when the address differs, its new active target. It
// returns the target it replaced, which the caller drains.
func (s *Service) install(d Deploy, options *Options, now time.Time) *Target {
	s.route.Store(&route{hosts: d.Hosts, prefix: d.Prefix})
	s.mu.Lock()
	defer s.mu.Unlock()
	s.health = d.Health
	if d.Owner != nil {
		s.owner = cloneOwner(d.Owner)
	}
	if s.active != nil && s.active.address == d.Target && s.active.maxConns == d.MaxConns {
		return nil
	}
	previous := s.active
	s.active = newTarget(d.Target, d.MaxConns, options, &s.counters)
	s.lastSwitch = now
	if previous != nil {
		previous.beginDrain()
		s.draining[previous] = struct{}{}
	}
	return previous
}

func (s *Service) drained(t *Target) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.draining, t)
}

// detach takes the active target away, so nothing new reaches it, and returns it for draining.
func (s *Service) detach() *Target {
	s.mu.Lock()
	defer s.mu.Unlock()
	t := s.active
	s.active = nil
	if t != nil {
		t.beginDrain()
		s.draining[t] = struct{}{}
	}
	return t
}

// serve passes one request through the pause gate to the active target.
func (s *Service) serve(w http.ResponseWriter, r *http.Request) {
	s.counters.requests.Add(1)
	switch s.gate.wait(r.Context()) {
	case gateQueueFull:
		s.counters.rejected.Add(1)
		answer(w, http.StatusServiceUnavailable, ReasonQueueFull, retryAfterSeconds(s.gate.state().options.Wait))
		return
	case gateWaitExceeded:
		s.counters.rejected.Add(1)
		answer(w, http.StatusServiceUnavailable, ReasonWaitExceeded, 1)
		return
	case gateClientGone:
		// Nobody reads an answer; end the connection rather than let the server write a 200.
		panic(http.ErrAbortHandler)
	}
	defer s.gate.done()
	// A target found closed was replaced between the read and the entry; the next read sees
	// its successor. The bound only guards against a service being redeployed in a tight loop.
	for range 16 {
		t := s.current()
		if t == nil {
			answer(w, http.StatusNotFound, ReasonNoRoute, 0)
			return
		}
		f, ctx, ok := t.enter(r.Context())
		if !ok {
			continue
		}
		r = r.WithContext(ctx)
		// Deferred: the proxy ends a broken or abandoned answer by panicking with ErrAbortHandler.
		defer t.leave(f)
		if isWebSocket(r) {
			t.expectWebSocket(f)
			t.serveWebSocket(w, r, f, &s.counters)
		} else {
			t.proxy.ServeHTTP(w, r)
		}
		return
	}
	s.counters.failures.Add(1)
	answer(w, http.StatusServiceUnavailable, ReasonNoRoute, 1)
}

func retryAfterSeconds(d time.Duration) int {
	return max(int((d+time.Second-1)/time.Second), 1)
}

// quiesce waits up to timeout for the requests admitted before a pause to finish, then ends
// the rest at the active target.
func (s *Service) quiesce(timeout time.Duration) wire.DrainOutcome {
	started := time.Now()
	t := s.current()
	address := ""
	if t != nil {
		address = t.address
	}
	idle, initial := s.gate.idleSignal()
	forced := 0
	if idle != nil {
		timer := time.NewTimer(timeout)
		select {
		case <-idle:
		case <-timer.C:
			if t != nil {
				remaining := t.flights()
				forced = len(remaining)
				for _, f := range remaining {
					t.end(f)
				}
				t.awaitUnwind()
			}
		}
		timer.Stop()
	}
	if t != nil {
		t.resetConnections()
	}
	return wire.DrainOutcome{
		Target:     address,
		Completed:  max(initial-forced, 0),
		Forced:     forced,
		DurationMs: time.Since(started).Milliseconds(),
	}
}

func (s *Service) status(includeOwner bool) wire.ServiceStatus {
	rt := s.route.Load()
	pause := s.gate.state()
	s.mu.Lock()
	active := s.active
	owner := cloneOwner(s.owner)
	draining := make([]*Target, 0, len(s.draining))
	for t := range s.draining {
		draining = append(draining, t)
	}
	lastSwitch := s.lastSwitch
	s.mu.Unlock()

	out := wire.ServiceStatus{
		Name:       s.currentName(),
		Hosts:      append([]string{}, rt.hosts...),
		PathPrefix: rt.prefix,
		State:      wire.StateRunning,
		MaxConnections: func() int {
			if active != nil {
				return active.maxConns
			}
			return 0
		}(),
		Queued:   pause.queued,
		Draining: []wire.TargetStatus{},
		Counters: wire.Counters{
			Requests:     s.counters.requests.Load(),
			Failures:     s.counters.failures.Load(),
			Rejected:     s.counters.rejected.Load(),
			TargetErrors: s.counters.targetErrors.Load(),
		},
	}
	if includeOwner && owner != nil {
		out.Owner = owner
	}
	if pause.paused {
		out.State = wire.StatePaused
		out.PausedAt = stamp(pause.since)
	}
	if active != nil {
		out.Target = active.status()
	}
	for _, t := range draining {
		out.Draining = append(out.Draining, t.status())
	}
	slices.SortFunc(out.Draining, func(a, b wire.TargetStatus) int { return strings.Compare(a.Address, b.Address) })
	if !lastSwitch.IsZero() {
		out.LastSwitchAt = stamp(lastSwitch)
	}
	return out
}

func stamp(t time.Time) *string {
	value := t.UTC().Format(time.RFC3339Nano)
	return &value
}

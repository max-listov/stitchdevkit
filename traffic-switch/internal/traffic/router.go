// Package traffic is the data plane of the switch: services matched by host and path prefix,
// each with one active target, the targets still draining, a pause gate and counters.
package traffic

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"trafficswitch/internal/observe"
	"trafficswitch/internal/state"
	"trafficswitch/internal/wire"
)

// Options are the process-wide bounds of the data plane.
type Options struct {
	ConnectTimeout        time.Duration
	ResponseHeaderTimeout time.Duration
	WebSocketCloseGrace   time.Duration
	Logger                *slog.Logger
	// Save persists the state after every change; nil keeps it in memory only.
	Save func(state.File) error
	// SaveOwners persists deployment ownership metadata beside state.json; nil keeps it in memory only.
	SaveOwners func(map[string]wire.ServiceOwner) error
}

type deployTicket struct{ cancel context.CancelFunc }

// Router owns every service and answers both the data plane and the control operations.
type Router struct {
	options *Options
	log     *slog.Logger
	obs     *observe.Recorder

	mu       sync.RWMutex
	services map[string]*Service
	deploys  map[string]*deployTicket

	saveMu sync.Mutex

	// unreadable is set while the switch started on a state it could not trust: every request is
	// answered 503 and only a replace is accepted, until one gives it the whole state.
	unreadable atomic.Pointer[wire.StateProblem]
	// handingOver refuses every change while the sockets pass to a successor; retired stops this
	// router writing the state once the successor owns it.
	handingOver bool
	retired     atomic.Bool
}

// NewRouter makes an empty router.
func NewRouter(options *Options) *Router {
	return &Router{
		options:  options,
		log:      options.Logger,
		obs:      observe.NewRecorder(observe.DefaultRingCapacity),
		services: map[string]*Service{},
		deploys:  map[string]*deployTicket{},
	}
}

// Requests returns a bounded cursor slice of observed HTTP requests from the in-memory ring.
func (rt *Router) Requests(q observe.RequestQuery) wire.RequestsResponse {
	return rt.obs.QueryRequests(q)
}

// Metrics returns the sliding 1-minute L7 metrics snapshot across windowMinutes (1..60).
func (rt *Router) Metrics(now time.Time, windowMinutes int) wire.MetricsResponse {
	return rt.obs.SnapshotMetrics(now, windowMinutes)
}

func hostOnly(host string) string {
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	return strings.TrimSuffix(strings.ToLower(host), ".")
}

// match picks the service for a request: a service that names the host beats one that takes any
// host, and among equals the longest path prefix wins.
func (rt *Router) match(r *http.Request) *Service {
	host := hostOnly(r.Host)
	rt.mu.RLock()
	defer rt.mu.RUnlock()
	var best *Service
	bestSpecific, bestLength := false, -1
	for _, s := range rt.services {
		candidate := s.route.Load()
		if !candidate.matches(host, r.URL.Path) {
			continue
		}
		specific := len(candidate.hosts) > 0
		if (specific && !bestSpecific) || (specific == bestSpecific && len(candidate.prefix) > bestLength) {
			best, bestSpecific, bestLength = s, specific, len(candidate.prefix)
		}
	}
	return best
}

// ServeHTTP routes one request and records sanitized L7 metadata in the in-memory observer.
func (rt *Router) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ow := &observeWriter{
		ResponseWriter: w,
		recorder:       rt.obs,
		started:        time.Now(),
		host:           r.Host,
		method:         r.Method,
		path:           r.URL.Path,
		reqID:          requestIDFromHeader(r.Header),
		status:         http.StatusOK,
	}
	defer func() {
		if p := recover(); p != nil {
			if p == http.ErrAbortHandler {
				ow.recordOnce(499)
			}
			panic(p)
		}
		ow.recordOnce(ow.status)
	}()

	if rt.unreadable.Load() != nil {
		answer(ow, http.StatusServiceUnavailable, ReasonStateUnreadable, 1)
		return
	}
	s := rt.match(r)
	if s == nil {
		answer(ow, http.StatusNotFound, ReasonNoRoute, 0)
		return
	}
	ow.service = s.currentName()
	s.serve(ow, r)
}

// SetUnreadable starts the router without routes on a state it could not trust.
func (rt *Router) SetUnreadable(problem wire.StateProblem) { rt.unreadable.Store(&problem) }

// Unreadable is the problem of the state the router started on, or nil when it serves its routes.
func (rt *Router) Unreadable() *wire.StateProblem { return rt.unreadable.Load() }

// guardLocked refuses a change while the state is unreadable or the process hands over. The
// caller holds rt.mu.
func (rt *Router) guardLocked() error {
	if problem := rt.unreadable.Load(); problem != nil {
		return stateUnreadable(problem.File)
	}
	if rt.handingOver {
		return handingOver()
	}
	return nil
}

func (rt *Router) lookup(name string) (*Service, error) {
	rt.mu.RLock()
	defer rt.mu.RUnlock()
	s := rt.services[name]
	if s == nil {
		return nil, notFound(name)
	}
	return s, nil
}

func (rt *Router) conflictLocked(name string, hosts []string, prefix string) error {
	for other, s := range rt.services {
		if other != name && s.route.Load().overlaps(hosts, prefix) {
			return conflict(name, other, prefix, s.currentOwner())
		}
	}
	return nil
}

// Deploy health-checks the candidate, switches new requests to it after the first success, and
// returns once the previous target has finished what it had or its drain deadline passed.
func (rt *Router) Deploy(ctx context.Context, name string, req wire.DeployRequest) (wire.DeployResult, error) {
	d, err := NormalizeDeploy(name, req)
	if err != nil {
		return wire.DeployResult{}, err
	}
	ctx, cancel := context.WithCancel(ctx)
	ticket := &deployTicket{cancel: cancel}
	rt.mu.Lock()
	if err := rt.guardLocked(); err != nil {
		rt.mu.Unlock()
		cancel()
		return wire.DeployResult{}, err
	}
	if rt.deploys[name] != nil {
		rt.mu.Unlock()
		cancel()
		return wire.DeployResult{}, busy(name)
	}
	if err := rt.checkOwnerConflictLocked(name, d); err != nil {
		rt.mu.Unlock()
		cancel()
		return wire.DeployResult{}, err
	}
	if err := rt.conflictLocked(name, d.Hosts, d.Prefix); err != nil {
		rt.mu.Unlock()
		cancel()
		return wire.DeployResult{}, err
	}
	rt.deploys[name] = ticket
	rt.mu.Unlock()
	defer func() {
		cancel()
		rt.mu.Lock()
		if rt.deploys[name] == ticket {
			delete(rt.deploys, name)
		}
		rt.mu.Unlock()
	}()

	healthyAfter, err := awaitHealthy(ctx, d.Target, d.Health)
	if err != nil {
		if ctx.Err() != nil {
			return wire.DeployResult{}, cancelled(name)
		}
		rt.log.Warn("health check failed", "event", "health-failed", "service", name,
			"target", d.Target, "budgetMs", d.Health.Timeout.Milliseconds(), "error", err.Error())
		return wire.DeployResult{}, unhealthy(name, d.Target, d.Health.Timeout.Milliseconds(), err.Error())
	}

	now := time.Now()
	var s *Service
	var previous *Target
	err = rt.commit(func() error {
		rt.mu.RLock()
		defer rt.mu.RUnlock()
		if rt.deploys[name] != ticket {
			return cancelled(name)
		}
		if err := rt.checkOwnerConflictLocked(name, d); err != nil {
			return err
		}
		return rt.conflictLocked(name, d.Hosts, d.Prefix)
	}, func() (state.File, map[string]wire.ServiceOwner) {
		var ownerOverride map[string]*wire.ServiceOwner
		if d.Owner != nil {
			ownerOverride = map[string]*wire.ServiceOwner{name: d.Owner}
		}
		return rt.stateFile(map[string]*state.Service{name: rt.recordFor(name, d, now, true)}), rt.ownersMap(ownerOverride)
	}, func() {
		rt.mu.Lock()
		defer rt.mu.Unlock()
		s = rt.services[name]
		if s == nil {
			s = rt.newService(name)
			rt.services[name] = s
		}
		previous = s.install(d, rt.options, now)
	})
	if err != nil {
		return wire.DeployResult{}, err
	}

	result := wire.DeployResult{
		Schema: wire.ResultSchema, Operation: "deploy", Service: name, Target: d.Target,
		Switched: previous != nil, HealthyAfterMs: healthyAfter.Milliseconds(),
	}
	if previous == nil {
		rt.log.Info("service routed", "event", "route", "service", name, "target", d.Target,
			"hosts", d.Hosts, "pathPrefix", d.Prefix)
		return result, nil
	}
	result.Previous = &previous.address
	rt.log.Info("traffic switched", "event", "switch", "service", name, "from", previous.address,
		"to", d.Target, "healthyAfterMs", result.HealthyAfterMs)
	outcome := previous.settle(d.Drain, true)
	s.drained(previous)
	rt.logDrain(name, outcome)
	result.Drain = &outcome
	return result, nil
}

func (rt *Router) logDrain(name string, outcome wire.DrainOutcome) {
	rt.log.Info("target drained", "event", "drain", "service", name, "target", outcome.Target,
		"completed", outcome.Completed, "forced", outcome.Forced, "durationMs", outcome.DurationMs)
}

func (rt *Router) newService(name string) *Service {
	s := newService(name)
	s.gate.onExpired = func() {
		if _, paused, ok := s.gate.resume(); ok {
			rt.log.Warn("pause expired", "event", "pause-expired", "service", s.currentName(), "pausedMs", paused.Milliseconds())
			rt.save()
		}
	}
	return s
}

// Pause holds new requests of a service and returns once the requests it had already admitted
// have finished, or were ended at the drain deadline.
func (rt *Router) Pause(name string, req wire.PauseRequest) (wire.PauseResult, error) {
	options, err := NormalizePause(req)
	if err != nil {
		return wire.PauseResult{}, err
	}
	rt.mu.RLock()
	if err := rt.guardLocked(); err != nil {
		rt.mu.RUnlock()
		return wire.PauseResult{}, err
	}
	s := rt.services[name]
	if s == nil {
		rt.mu.RUnlock()
		return wire.PauseResult{}, notFound(name)
	}
	s.gate.pause(options, time.Now())
	rt.mu.RUnlock()
	rt.save()
	rt.log.Info("service paused", "event", "pause", "service", name,
		"waitTimeoutMs", options.Wait.Milliseconds(), "maxQueued", options.MaxQueued,
		"maxPauseMs", options.MaxPause.Milliseconds())
	outcome := s.quiesce(options.Drain)
	rt.logDrain(name, outcome)
	return wire.PauseResult{Schema: wire.ResultSchema, Operation: "pause", Service: name, Drain: outcome}, nil
}

// Resume releases the held requests, after the target answers healthy when a check is given.
func (rt *Router) Resume(ctx context.Context, name string, req wire.ResumeRequest) (wire.ResumeResult, error) {
	if err := rt.guard(); err != nil {
		return wire.ResumeResult{}, err
	}
	s, err := rt.lookup(name)
	if err != nil {
		return wire.ResumeResult{}, err
	}
	if !s.gate.state().paused {
		return wire.ResumeResult{}, notPaused(name)
	}
	t := s.current()
	if req.Health != nil && t != nil {
		health, err := NormalizeHealth(*req.Health)
		if err != nil {
			return wire.ResumeResult{}, err
		}
		if _, err := awaitHealthy(ctx, t.address, health); err != nil {
			rt.log.Warn("health check failed", "event", "health-failed", "service", name,
				"target", t.address, "budgetMs", health.Timeout.Milliseconds(), "error", err.Error())
			refusal := unhealthy(name, t.address, health.Timeout.Milliseconds(), err.Error())
			refusal.Message += "; the service stays paused"
			return wire.ResumeResult{}, refusal
		}
	}
	if t != nil {
		t.resetConnections()
	}
	released, paused, ok := s.gate.resume()
	if !ok {
		return wire.ResumeResult{}, notPaused(name)
	}
	rt.save()
	rt.log.Info("service resumed", "event", "resume", "service", name, "released", released,
		"pausedMs", paused.Milliseconds())
	return wire.ResumeResult{
		Schema: wire.ResultSchema, Operation: "resume", Service: name,
		Released: released, PausedMs: paused.Milliseconds(),
	}, nil
}

// Remove stops routing a service and returns once its target has finished or was ended.
func (rt *Router) Remove(name string, req wire.RemoveRequest) (wire.RemoveResult, error) {
	drain, err := NormalizeDrain(req.DrainTimeoutMs)
	if err != nil {
		return wire.RemoveResult{}, err
	}
	if err := checkName(name); err != nil {
		return wire.RemoveResult{}, err
	}
	var ticket *deployTicket
	var s *Service
	err = rt.commit(rt.guard, func() (state.File, map[string]wire.ServiceOwner) {
		return rt.stateFile(map[string]*state.Service{name: nil}), rt.ownersMap(map[string]*wire.ServiceOwner{name: nil})
	}, func() {
		rt.mu.Lock()
		defer rt.mu.Unlock()
		ticket = rt.deploys[name]
		if ticket != nil {
			ticket.cancel()
			delete(rt.deploys, name)
		}
		s = rt.services[name]
		delete(rt.services, name)
	})
	if err != nil {
		return wire.RemoveResult{}, err
	}
	result := wire.RemoveResult{Schema: wire.ResultSchema, Operation: "remove", Service: name}
	if s == nil {
		if ticket != nil {
			return result, nil
		}
		return wire.RemoveResult{}, notFound(name)
	}
	t := s.detach()
	s.gate.resume()
	rt.log.Info("service removed", "event", "remove", "service", name)
	if t != nil {
		outcome := t.settle(drain, true)
		s.drained(t)
		rt.logDrain(name, outcome)
		result.Drain = &outcome
	}
	return result, nil
}

func (rt *Router) guard() error {
	rt.mu.RLock()
	defer rt.mu.RUnlock()
	return rt.guardLocked()
}

// recordFor is the state record a service will have once d is installed at now. With keepPause a
// pause in force stays recorded; the switch time stays when the target stays.
func (rt *Router) recordFor(name string, d Deploy, now time.Time, keepPause bool) *state.Service {
	record := state.Service{
		Name: name, Hosts: append([]string{}, d.Hosts...), PathPrefix: d.Prefix, Target: d.Target,
		Health: d.Health.Wire(), MaxConns: d.MaxConns,
		LastSwitchAt: now.UTC().Format(time.RFC3339Nano),
	}
	rt.mu.RLock()
	existing := rt.services[name]
	rt.mu.RUnlock()
	if existing == nil {
		return &record
	}
	if old, ok := existing.record(); ok {
		if old.Target == d.Target && old.MaxConns == d.MaxConns {
			record.LastSwitchAt = old.LastSwitchAt
		}
		if keepPause {
			record.Pause = old.Pause
		}
	}
	return &record
}

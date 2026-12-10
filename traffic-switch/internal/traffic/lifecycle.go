package traffic

import (
	"fmt"
	"sync"
	"time"
)

// targets is every target the switch still carries: each service's active one and those draining.
func (rt *Router) targets() []*Target {
	rt.mu.RLock()
	services := make([]*Service, 0, len(rt.services))
	for _, s := range rt.services {
		services = append(services, s)
	}
	rt.mu.RUnlock()
	targets := []*Target{}
	for _, s := range services {
		s.mu.Lock()
		if s.active != nil {
			targets = append(targets, s.active)
		}
		for t := range s.draining {
			targets = append(targets, t)
		}
		s.mu.Unlock()
	}
	return targets
}

// CloseWebSockets sends every open WebSocket a close frame 1001 and waits for them to end.
func (rt *Router) CloseWebSockets(grace time.Duration) {
	var wg sync.WaitGroup
	for _, t := range rt.targets() {
		t.closeWebSockets(grace, &wg)
	}
	wg.Wait()
}

// BeginHandover refuses every change from now on, unless a deploy is running or a service is
// paused: a deploy would return to a process that no longer routes, and requests held by a pause
// would wait in a process that no longer takes the resume.
func (rt *Router) BeginHandover() error {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if rt.handingOver {
		return handingOver()
	}
	for name := range rt.deploys {
		return handoverBusy(fmt.Sprintf("a deploy of %q is in progress", name))
	}
	for name, s := range rt.services {
		if s.gate.state().paused {
			return handoverBusy(fmt.Sprintf("service %q is paused", name))
		}
	}
	rt.handingOver = true
	return nil
}

// EndHandover takes changes again after a handover that failed, or retires the router after one
// that succeeded: the successor owns the state file from then on.
func (rt *Router) EndHandover(succeeded bool) {
	if succeeded {
		rt.retired.Store(true)
		return
	}
	rt.mu.Lock()
	defer rt.mu.Unlock()
	rt.handingOver = false
}

// EndRequests ends every HTTP request the switch still carries, as a drain deadline does: 503
// before an answer began, the end of the stream after it. WebSockets are closed by CloseWebSockets.
func (rt *Router) EndRequests() {
	for _, t := range rt.targets() {
		t.endRequests()
	}
}

// OpenWebSockets counts the WebSockets the switch carries.
func (rt *Router) OpenWebSockets() int {
	open := 0
	for _, s := range rt.Status() {
		open += s.Target.WebSockets
		for _, t := range s.Draining {
			open += t.WebSockets
		}
	}
	return open
}

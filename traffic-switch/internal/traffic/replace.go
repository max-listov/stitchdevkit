package traffic

import (
	"slices"
	"strings"
	"sync"
	"time"

	"trafficswitch/internal/state"
	"trafficswitch/internal/wire"
)

// Replace makes the routing exactly the services listed, at once and written before it is in
// force: listed services are routed as listed, every other one is removed, every pause ends and
// held requests go on. It is the one change an unreadable state accepts, and it ends that state.
// It returns once the targets it stopped routing have finished or were ended.
func (rt *Router) Replace(req wire.ReplaceRequest) (wire.ReplaceResult, error) {
	drain, err := NormalizeDrain(req.DrainTimeoutMs)
	if err != nil {
		return wire.ReplaceResult{}, err
	}
	desired := map[string]Deploy{}
	names := []string{}
	for _, r := range req.Services {
		d, err := NormalizeDeploy(r.Name, wire.DeployRequest{
			Target: r.Target, Hosts: r.Hosts, PathPrefix: r.PathPrefix, Health: r.Health,
			MaxConnections: r.MaxConnections, Owner: r.Owner,
		})
		if err != nil {
			return wire.ReplaceResult{}, err
		}
		if _, twice := desired[r.Name]; twice {
			return wire.ReplaceResult{}, invalid("service %q is listed twice", r.Name)
		}
		for other, o := range desired {
			if (&route{hosts: o.Hosts, prefix: o.Prefix}).overlaps(d.Hosts, d.Prefix) {
				return wire.ReplaceResult{}, conflict(r.Name, other, d.Prefix, o.Owner)
			}
		}
		desired[r.Name] = d
		names = append(names, r.Name)
	}
	slices.Sort(names)
	now := time.Now()
	type draining struct {
		service *Service
		target  *Target
	}
	var drains []draining
	err = rt.commit(func() error {
		rt.mu.RLock()
		defer rt.mu.RUnlock()
		if rt.handingOver {
			return handingOver()
		}
		for name := range rt.deploys {
			return busy(name)
		}
		return nil
	}, func() (state.File, map[string]wire.ServiceOwner) {
		file := state.File{Schema: state.Schema, Services: []state.Service{}}
		owners := map[string]wire.ServiceOwner{}
		rt.mu.RLock()
		for _, name := range names {
			d := desired[name]
			if d.Owner != nil {
				owners[name] = *d.Owner
			} else if existing := rt.services[name]; existing != nil {
				if prev := existing.currentOwner(); prev != nil {
					owners[name] = *prev
				}
			}
		}
		rt.mu.RUnlock()
		for _, name := range names {
			file.Services = append(file.Services, *rt.recordFor(name, desired[name], now, false))
		}
		return file, owners
	}, func() {
		rt.mu.Lock()
		defer rt.mu.Unlock()
		for name, s := range rt.services {
			if _, keep := desired[name]; keep {
				continue
			}
			if t := s.detach(); t != nil {
				drains = append(drains, draining{s, t})
			}
			s.gate.resume()
			delete(rt.services, name)
		}
		for _, name := range names {
			s := rt.services[name]
			if s == nil {
				s = rt.newService(name)
				rt.services[name] = s
			}
			if previous := s.install(desired[name], rt.options, now); previous != nil {
				drains = append(drains, draining{s, previous})
			}
			s.gate.resume()
		}
		rt.unreadable.Store(nil)
	})
	if err != nil {
		return wire.ReplaceResult{}, err
	}
	rt.log.Info("state replaced", "event", "replace", "services", names)
	outcomes := make([]wire.DrainOutcome, len(drains))
	var wg sync.WaitGroup
	for i, d := range drains {
		wg.Go(func() {
			outcomes[i] = d.target.settle(drain, true)
			d.service.drained(d.target)
		})
	}
	wg.Wait()
	slices.SortFunc(outcomes, func(a, b wire.DrainOutcome) int { return strings.Compare(a.Target, b.Target) })
	return wire.ReplaceResult{
		Schema: wire.ResultSchema, Operation: "replace", Services: names, Drains: outcomes,
	}, nil
}

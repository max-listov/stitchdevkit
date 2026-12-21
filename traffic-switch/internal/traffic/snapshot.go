package traffic

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"trafficswitch/internal/state"
	"trafficswitch/internal/wire"
)

// Status is the observable snapshot of every service, sorted by name, without owner metadata
// for strict v1 readers.
func (rt *Router) Status() []wire.ServiceStatus {
	return rt.StatusWithOptions(false)
}

// StatusWithOptions is the observable snapshot of every service, optionally carrying deployment
// owner metadata when the caller opts in (`?includeOwner=1`).
func (rt *Router) StatusWithOptions(includeOwner bool) []wire.ServiceStatus {
	rt.mu.RLock()
	services := make([]*Service, 0, len(rt.services))
	for _, s := range rt.services {
		services = append(services, s)
	}
	rt.mu.RUnlock()
	out := make([]wire.ServiceStatus, 0, len(services))
	for _, s := range services {
		out = append(out, s.status(includeOwner))
	}
	slices.SortFunc(out, func(a, b wire.ServiceStatus) int { return strings.Compare(a.Name, b.Name) })
	return out
}

// record is what a service persists: its route, its active target and a pause in force.
func (s *Service) record() (state.Service, bool) {
	rt := s.route.Load()
	pause := s.gate.state()
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.active == nil {
		return state.Service{}, false
	}
	out := state.Service{
		Name:       s.currentName(),
		Hosts:      append([]string{}, rt.hosts...),
		PathPrefix: rt.prefix,
		Target:     s.active.address,
		Health:     s.health.Wire(),
		MaxConns:   s.active.maxConns,
	}
	if !s.lastSwitch.IsZero() {
		out.LastSwitchAt = s.lastSwitch.UTC().Format(time.RFC3339Nano)
	}
	if pause.paused {
		out.Pause = &state.Pause{
			Since:         pause.since.UTC().Format(time.RFC3339Nano),
			DrainMs:       pause.options.Drain.Milliseconds(),
			WaitTimeoutMs: pause.options.Wait.Milliseconds(),
			MaxQueued:     pause.options.MaxQueued,
			MaxPauseMs:    pause.options.MaxPause.Milliseconds(),
		}
	}
	return out, true
}

// stateFile is the state as it is now, with the records of override in place of the services
// they name (a nil record leaves the service out). The caller holds saveMu, so no other change
// is written between this read and the write that follows it.
func (rt *Router) stateFile(override map[string]*state.Service) state.File {
	rt.mu.RLock()
	services := make([]*Service, 0, len(rt.services))
	for _, s := range rt.services {
		services = append(services, s)
	}
	rt.mu.RUnlock()
	file := state.File{Schema: state.Schema, Services: []state.Service{}}
	for _, s := range services {
		name := s.currentName()
		if _, replaced := override[name]; replaced {
			continue
		}
		if record, ok := s.record(); ok {
			file.Services = append(file.Services, record)
		}
	}
	for _, record := range override {
		if record != nil {
			file.Services = append(file.Services, *record)
		}
	}
	slices.SortFunc(file.Services, func(a, b state.Service) int { return strings.Compare(a.Name, b.Name) })
	return file
}

// ownersMap is the service ownership table as it is now, with override applied (nil removes).
func (rt *Router) ownersMap(override map[string]*wire.ServiceOwner) map[string]wire.ServiceOwner {
	rt.mu.RLock()
	services := make([]*Service, 0, len(rt.services))
	for _, s := range rt.services {
		services = append(services, s)
	}
	rt.mu.RUnlock()
	out := map[string]wire.ServiceOwner{}
	for _, s := range services {
		name := s.currentName()
		if _, replaced := override[name]; replaced {
			continue
		}
		if owner := s.currentOwner(); owner != nil {
			out[name] = *owner
		}
	}
	for name, owner := range override {
		if owner != nil {
			out[name] = *owner
		}
	}
	return out
}

// write persists both owner metadata and the state file. A router whose process handed over writes
// nothing: the files belong to its successor.
func (rt *Router) write(file state.File, owners map[string]wire.ServiceOwner) error {
	if rt.retired.Load() {
		return nil
	}
	if rt.options.SaveOwners != nil {
		if err := rt.options.SaveOwners(owners); err != nil {
			return err
		}
	}
	if rt.options.Save == nil {
		return nil
	}
	return rt.options.Save(file)
}

// save writes the current state after a change already in force (a pause, a resume, a pause
// that expired). Saves are serialized and each writes the state as it is when it runs, so the
// last save holds the last change. A failure is logged and kept for the status snapshot.
func (rt *Router) save() {
	rt.saveMu.Lock()
	defer rt.saveMu.Unlock()
	if err := rt.write(rt.stateFile(nil), rt.ownersMap(nil)); err != nil {
		rt.log.Error("state not written", "event", "state-write-failed", "error", err.Error())
	}
}

// commit writes the state as it will be once a change is applied, and applies it only when the
// write succeeded: a deploy, a remove, a rename or a replace that could not be persisted changes
// nothing. check runs first under the same lock, so what it found still holds when apply runs.
func (rt *Router) commit(check func() error, build func() (state.File, map[string]wire.ServiceOwner), apply func()) error {
	rt.saveMu.Lock()
	defer rt.saveMu.Unlock()
	if err := check(); err != nil {
		return err
	}
	file, owners := build()
	if err := rt.write(file, owners); err != nil {
		rt.log.Error("state not written; the change was refused", "event", "state-write-failed", "error", err.Error())
		return stateNotPersisted(err)
	}
	apply()
	return nil
}

// Flush writes the current state and says whether it was written; a handover takes it after
// BeginHandover, so the successor reads every change. It takes saveMu whatever the state, the one
// lock every write of the state and of its untrustworthy mark is under: a replace that passed its
// check before the handover began is still writing, and the successor must start on what that
// replace wrote, not on the mark the replace is about to remove.
func (rt *Router) Flush() error {
	rt.saveMu.Lock()
	defer rt.saveMu.Unlock()
	if rt.unreadable.Load() != nil {
		// Nothing to write: the mark stands, and the file is to be given whole.
		return nil
	}
	if err := rt.write(rt.stateFile(nil), rt.ownersMap(nil)); err != nil {
		return stateNotPersisted(err)
	}
	return nil
}

// Restore routes the services of a state file. Targets are taken as they were: their health was
// proved when they were deployed, and the switch restarting does not restart them.
func (rt *Router) Restore(file state.File) error {
	return rt.RestoreWithOwners(file, nil)
}

// RestoreWithOwners routes the services of a state file and attaches persisted deployment owners.
func (rt *Router) RestoreWithOwners(file state.File, owners map[string]wire.ServiceOwner) error {
	rt.mu.Lock()
	defer rt.mu.Unlock()
	for _, record := range file.Services {
		var owner *wire.ServiceOwner
		if raw, ok := owners[record.Name]; ok {
			normalized, err := NormalizeOwner(&raw)
			if err != nil {
				return fmt.Errorf("service %q owner in the owners file: %w", record.Name, err)
			}
			owner = normalized
		}
		d, err := NormalizeDeploy(record.Name, wire.DeployRequest{
			Target: record.Target, Hosts: record.Hosts, PathPrefix: record.PathPrefix,
			Health: record.Health, MaxConnections: record.MaxConns, Owner: owner,
		})
		if err != nil {
			return fmt.Errorf("service %q in the state file: %w", record.Name, err)
		}
		if rt.services[record.Name] != nil {
			return fmt.Errorf("service %q appears twice in the state file", record.Name)
		}
		if err := rt.conflictLocked(record.Name, d.Hosts, d.Prefix); err != nil {
			return err
		}
		switched := time.Time{}
		if record.LastSwitchAt != "" {
			if switched, err = time.Parse(time.RFC3339Nano, record.LastSwitchAt); err != nil {
				return fmt.Errorf("service %q in the state file: lastSwitchAt: %w", record.Name, err)
			}
		}
		s := rt.newService(record.Name)
		s.install(d, rt.options, switched)
		if record.Pause != nil {
			if err := restorePause(s, record.Pause); err != nil {
				return fmt.Errorf("service %q in the state file: %w", record.Name, err)
			}
		}
		rt.services[record.Name] = s
	}
	return nil
}

func restorePause(s *Service, p *state.Pause) error {
	since, err := time.Parse(time.RFC3339Nano, p.Since)
	if err != nil {
		return fmt.Errorf("pause.since: %w", err)
	}
	options, err := NormalizePause(wire.PauseRequest{
		DrainTimeoutMs: p.DrainMs, WaitTimeoutMs: p.WaitTimeoutMs,
		MaxQueued: p.MaxQueued, MaxPauseMs: p.MaxPauseMs,
	})
	if err != nil {
		return err
	}
	s.gate.pause(options, since)
	return nil
}

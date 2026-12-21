package traffic

import (
	"fmt"
	"slices"

	"trafficswitch/internal/state"
	"trafficswitch/internal/wire"
)

func cloneOwner(owner *wire.ServiceOwner) *wire.ServiceOwner {
	if owner == nil {
		return nil
	}
	copied := *owner
	return &copied
}

func sameOwner(a, b *wire.ServiceOwner) bool {
	if a == nil || b == nil {
		return false
	}
	return a.ProjectID == b.ProjectID &&
		a.DeploymentID == b.DeploymentID &&
		a.Environment == b.Environment
}

func ownerLabel(owner *wire.ServiceOwner) string {
	if owner == nil {
		return "unowned"
	}
	return fmt.Sprintf("%s/%s/%s", owner.ProjectID, owner.DeploymentID, owner.Environment)
}

func hostsDisjoint(existing, incoming []string) bool {
	if len(existing) == 0 || len(incoming) == 0 {
		return false
	}
	for _, h := range incoming {
		if slices.Contains(existing, h) {
			return false
		}
	}
	return true
}

// checkOwnerConflictLocked refuses a deploy that would overwrite a service owned by another
// deployment, or hijack an unowned legacy service whose hosts and target belong to another route.
// Caller holds rt.mu (read or write).
func (rt *Router) checkOwnerConflictLocked(name string, d Deploy) error {
	existing := rt.services[name]
	if existing == nil {
		return nil
	}
	existingOwner := existing.currentOwner()
	existingRoute := existing.route.Load()
	existingTarget := existing.current()
	if existingOwner != nil && d.Owner != nil && !sameOwner(existingOwner, d.Owner) {
		return ownerConflict(
			"service %q is owned by %s; refusing deploy by %s",
			name, ownerLabel(existingOwner), ownerLabel(d.Owner),
		)
	}
	if existingOwner != nil && d.Owner == nil {
		if existingTarget != nil && existingTarget.address != d.Target &&
			(hostsDisjoint(existingRoute.hosts, d.Hosts) || existingRoute.prefix != d.Prefix) {
			return ownerConflict(
				"service %q is owned by %s; refusing unowned deploy for target %s (hosts %v, prefix %q)",
				name, ownerLabel(existingOwner), d.Target, d.Hosts, d.Prefix,
			)
		}
	}
	if existingOwner == nil && d.Owner != nil {
		if existingTarget != nil && existingTarget.address != d.Target &&
			hostsDisjoint(existingRoute.hosts, d.Hosts) {
			return ownerConflict(
				"service %q currently routes %v (%s) to %s; refusing deploy by %s for %v on %s",
				name, existingRoute.hosts, existingRoute.prefix, existingTarget.address,
				ownerLabel(d.Owner), d.Hosts, d.Target,
			)
		}
	}
	return nil
}

// Rename atomically moves an existing service from `from` to `req.To` without detaching its
// active target, closing WebSockets, or dropping in-flight requests. Optional `req.ExpectedOwner`
// verifies ownership and attaches it to unowned legacy services during migration.
func (rt *Router) Rename(from string, req wire.RenameRequest) (wire.RenameResult, error) {
	if err := checkName(from); err != nil {
		return wire.RenameResult{}, err
	}
	if err := checkName(req.To); err != nil {
		return wire.RenameResult{}, err
	}
	expectedOwner, err := NormalizeOwner(req.ExpectedOwner)
	if err != nil {
		return wire.RenameResult{}, err
	}
	var finalOwner *wire.ServiceOwner
	err = rt.commit(func() error {
		rt.mu.RLock()
		defer rt.mu.RUnlock()
		if err := rt.guardLocked(); err != nil {
			return err
		}
		if rt.deploys[from] != nil {
			return busy(from)
		}
		if rt.deploys[req.To] != nil {
			return busy(req.To)
		}
		s := rt.services[from]
		if s == nil {
			return notFound(from)
		}
		existingOwner := s.currentOwner()
		if expectedOwner != nil && existingOwner != nil && !sameOwner(existingOwner, expectedOwner) {
			return ownerConflict(
				"service %q is owned by %s; refusing rename requested by %s",
				from, ownerLabel(existingOwner), ownerLabel(expectedOwner),
			)
		}
		if from != req.To && rt.services[req.To] != nil {
			targetOwner := rt.services[req.To].currentOwner()
			return ownerConflict(
				"cannot rename %q to %q: target service already exists (%s)",
				from, req.To, ownerLabel(targetOwner),
			)
		}
		return nil
	}, func() (state.File, map[string]wire.ServiceOwner) {
		rt.mu.RLock()
		s := rt.services[from]
		rt.mu.RUnlock()
		var recordCopy *state.Service
		if rec, ok := s.record(); ok {
			rec.Name = req.To
			recordCopy = &rec
		}
		owner := s.currentOwner()
		if expectedOwner != nil {
			owner = cloneOwner(expectedOwner)
		}
		overrideState := map[string]*state.Service{from: nil}
		if recordCopy != nil {
			overrideState[req.To] = recordCopy
		}
		overrideOwners := map[string]*wire.ServiceOwner{from: nil}
		if owner != nil {
			overrideOwners[req.To] = owner
		}
		return rt.stateFile(overrideState), rt.ownersMap(overrideOwners)
	}, func() {
		rt.mu.Lock()
		defer rt.mu.Unlock()
		s := rt.services[from]
		if s == nil {
			return
		}
		if expectedOwner != nil {
			s.setOwner(expectedOwner)
		}
		finalOwner = s.currentOwner()
		if from != req.To {
			toCopy := req.To
			s.name.Store(&toCopy)
			delete(rt.services, from)
			rt.services[req.To] = s
		}
	})
	if err != nil {
		return wire.RenameResult{}, err
	}
	rt.log.Info("service renamed", "event", "rename", "from", from, "to", req.To)
	return wire.RenameResult{
		Schema:    wire.ResultSchema,
		Operation: "rename",
		From:      from,
		To:        req.To,
		Owner:     finalOwner,
	}, nil
}

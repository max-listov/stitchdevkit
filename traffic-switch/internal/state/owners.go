package state

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"trafficswitch/internal/wire"
)

// OwnersSchema names the companion owner metadata file beside state.json.
// Keeping owners in a companion file leaves traffic-switch-state/v1 byte-compatible with the
// previous binary on rollback while still persisting deployment ownership across restarts and
// handovers.
const OwnersSchema = "traffic-switch-owners/v1"

// OwnersFile maps switch service names to their owning deployment identities.
type OwnersFile struct {
	Schema string                       `json:"schema"`
	Owners map[string]wire.ServiceOwner `json:"owners"`
}

// OwnersPath is the companion file that stores deployment ownership beside state.json.
func (s Store) OwnersPath() string { return s.Path + ".owners" }

// LoadOwners reads the companion owner metadata file. Absence returns an empty map so upgrades
// from binaries that wrote only state.json remain seamless; a damaged file fails closed with
// ErrUnreadable.
func (s Store) LoadOwners() (map[string]wire.ServiceOwner, error) {
	raw, err := os.ReadFile(s.OwnersPath())
	if errors.Is(err, fs.ErrNotExist) {
		return map[string]wire.ServiceOwner{}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("%w: %s cannot be read: %v", ErrUnreadable, s.OwnersPath(), err)
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	var file OwnersFile
	if err := decoder.Decode(&file); err != nil {
		return nil, fmt.Errorf("%w: %s is not a valid owners file: %v", ErrUnreadable, s.OwnersPath(), err)
	}
	if decoder.More() {
		return nil, fmt.Errorf("%w: %s holds data after its JSON document", ErrUnreadable, s.OwnersPath())
	}
	if file.Schema != OwnersSchema {
		return nil, fmt.Errorf("%w: %s has schema %q, expected %q", ErrUnreadable, s.OwnersPath(), file.Schema, OwnersSchema)
	}
	if file.Owners == nil {
		return nil, fmt.Errorf("%w: %s has no owners map", ErrUnreadable, s.OwnersPath())
	}
	return file.Owners, nil
}

// SaveOwners replaces the companion owners file atomically, or removes it when no service carries
// owner metadata.
func (s Store) SaveOwners(owners map[string]wire.ServiceOwner) error {
	if len(owners) == 0 {
		if err := os.Remove(s.OwnersPath()); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return err
		}
		return syncDir(filepath.Dir(s.Path))
	}
	return s.writeAtomic(s.OwnersPath(), OwnersFile{Schema: OwnersSchema, Owners: owners})
}

// distrustOwners moves an existing owners sidecar aside beside a distrusted state file so stale
// ownership metadata never survives into a fresh replace.
func (s Store) distrustOwners(stamp string) {
	if _, err := os.Stat(s.OwnersPath()); err != nil {
		return
	}
	aside := fmt.Sprintf("%s.unreadable-%s", s.OwnersPath(), stamp)
	_ = os.Rename(s.OwnersPath(), aside)
}

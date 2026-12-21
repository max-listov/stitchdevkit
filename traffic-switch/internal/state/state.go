// Package state keeps the switch's routing across restarts: one JSON file with a schema version,
// written whole to a temporary file, flushed, and renamed over the old one, so a reader sees
// either the previous file or the new one and never a part of either.
package state

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"time"

	"trafficswitch/internal/wire"
)

// Schema names the file format the switch writes.
const Schema = "traffic-switch-state/v1"

// ReadableSchemas are the formats this switch reads: the one it writes and the one before it, so
// a binary rolled back by one release reads the state the newer one wrote. v1 has no predecessor.
var ReadableSchemas = []string{Schema}

// File is the whole persisted state.
type File struct {
	Schema   string    `json:"schema"`
	Services []Service `json:"services"`
}

// Service is one routed service as it is restored.
type Service struct {
	Name         string           `json:"name"`
	Hosts        []string         `json:"hosts"`
	PathPrefix   string           `json:"pathPrefix"`
	Target       string           `json:"target"`
	Health       wire.HealthCheck `json:"health"`
	MaxConns     int              `json:"maxConnections"`
	LastSwitchAt string           `json:"lastSwitchAt"`
	Pause        *Pause           `json:"pause"`
}

// Pause is a pause in force when the file was written.
type Pause struct {
	Since         string `json:"since"`
	DrainMs       int64  `json:"drainMs"`
	WaitTimeoutMs int64  `json:"waitTimeoutMs"`
	MaxQueued     int    `json:"maxQueued"`
	MaxPauseMs    int64  `json:"maxPauseMs"`
}

// Store reads and writes the state file at one path.
type Store struct {
	Path string
}

// ErrUnreadable marks a state file that exists but cannot be trusted. The switch starts without
// routes on it and answers every request 503 until the whole state is given to it again.
var ErrUnreadable = errors.New("state-unreadable")

// Load reads the state. A file that does not exist is a first start (found is false); a file
// that cannot be read or parsed, or that names a schema this switch does not read, is
// ErrUnreadable with the path.
func (s Store) Load() (File, bool, error) {
	raw, err := os.ReadFile(s.Path)
	if errors.Is(err, fs.ErrNotExist) {
		return File{Schema: Schema, Services: []Service{}}, false, nil
	}
	if err != nil {
		return File{}, false, fmt.Errorf("%w: %s cannot be read: %v", ErrUnreadable, s.Path, err)
	}
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	var file File
	if err := decoder.Decode(&file); err != nil {
		return File{}, false, fmt.Errorf("%w: %s is not a valid state file: %v", ErrUnreadable, s.Path, err)
	}
	if decoder.More() {
		return File{}, false, fmt.Errorf("%w: %s holds data after its JSON document", ErrUnreadable, s.Path)
	}
	if !slices.Contains(ReadableSchemas, file.Schema) {
		return File{}, false, fmt.Errorf("%w: %s has schema %q, this switch reads %q", ErrUnreadable, s.Path, file.Schema, ReadableSchemas)
	}
	if file.Services == nil {
		return File{}, false, fmt.Errorf("%w: %s has no services list", ErrUnreadable, s.Path)
	}
	return file, true, nil
}

// ProblemPath is the record that the state could not be trusted, beside the state file. It is
// state, not memory: it outlives the process, a restart and a handover, and only a state written
// whole again removes it.
func (s Store) ProblemPath() string { return s.Path + ".unreadable" }

// Distrust records why the state file cannot be trusted and then moves the file aside, beside
// itself and named for the moment, so it can be inspected and the next state written does not
// overwrite it. The record comes first: a crash between the two leaves the file in place, and the
// next start judges it again. It returns the problem as recorded, and an error when the record
// could not be written, in which case the problem lives only as long as this process.
func (s Store) Distrust(problem wire.StateProblem, now time.Time) (wire.StateProblem, error) {
	ts := now.UTC().Format("20060102T150405.000000000Z")
	aside := fmt.Sprintf("%s.unreadable-%s", s.Path, ts)
	problem.PreservedAs = &aside
	if err := s.writeAtomic(s.ProblemPath(), problem); err != nil {
		problem.PreservedAs = nil
		return problem, err
	}
	if err := os.Rename(s.Path, aside); err != nil {
		problem.PreservedAs = nil
		return problem, s.writeAtomic(s.ProblemPath(), problem)
	}
	s.distrustOwners(ts)
	return problem, syncDir(filepath.Dir(s.Path))
}

// Problem reads the record of an untrustworthy state: nil when there is none. A record that
// cannot be read is answered as a problem of its own, never as a first start.
func (s Store) Problem() *wire.StateProblem {
	raw, err := os.ReadFile(s.ProblemPath())
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	var problem wire.StateProblem
	if err == nil {
		err = json.Unmarshal(raw, &problem)
	}
	if err == nil && problem.File == "" {
		err = errors.New("it names no state file")
	}
	if err != nil {
		return &wire.StateProblem{
			File:   s.Path,
			Detail: fmt.Sprintf("the record %s that the state was untrustworthy cannot be read: %v", s.ProblemPath(), err),
		}
	}
	return &problem
}

// Trust removes the record of an untrustworthy state, once a readable state file is in place.
func (s Store) Trust() error {
	if err := os.Remove(s.ProblemPath()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return syncDir(filepath.Dir(s.Path))
}

// Save replaces the state file atomically and then ends a recorded problem: the state is whole
// again. A crash between the two leaves a readable file and a stale record, and the readable file
// wins at the next start.
func (s Store) Save(file File) error {
	file.Schema = Schema
	if err := s.writeAtomic(s.Path, file); err != nil {
		return err
	}
	return s.Trust()
}

// unfinishedPattern names the temporary file of a write in progress, beside the state.
const unfinishedPattern = ".state-*.json"

// SweepUnfinished removes the temporary files of writes that never reached their rename: a
// process killed between creating one and renaming it leaves it, and nothing else ever reads it.
// Only a process starting on the directory calls it, before it writes anything. A restart starts
// after the old process ended. A successor of a handover starts after its predecessor's Flush,
// which waits under the router's one write lock for a write already running (a replace that
// passed its check before the handover began) and after which the predecessor refuses every
// change and holds no pause that could expire into a write. Returns the files it removed.
func (s Store) SweepUnfinished() ([]string, error) {
	dir := filepath.Dir(s.Path)
	found, err := filepath.Glob(filepath.Join(dir, unfinishedPattern))
	if err != nil || len(found) == 0 {
		return nil, err
	}
	for _, file := range found {
		if err := os.Remove(file); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
	}
	return found, syncDir(dir)
}

// writeAtomic writes value as JSON to path: temporary file in the same directory, fsync, rename,
// fsync of the directory.
func (s Store) writeAtomic(path string, value any) error {
	raw, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	raw = append(raw, '\n')
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return err
	}
	temp, err := os.CreateTemp(dir, unfinishedPattern)
	if err != nil {
		return err
	}
	name := temp.Name()
	defer os.Remove(name)
	if _, err := temp.Write(raw); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Chmod(0o640); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Sync(); err != nil {
		temp.Close()
		return err
	}
	if err := temp.Close(); err != nil {
		return err
	}
	if err := os.Rename(name, path); err != nil {
		return err
	}
	return syncDir(dir)
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}

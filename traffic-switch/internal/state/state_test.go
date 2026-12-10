package state

import (
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
	"trafficswitch/internal/testkit"
)

func TestMissingFileIsAFirstStart(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	file, found, err := Store{Path: filepath.Join(t.TempDir(), "state.json")}.Load()
	if err != nil || found || len(file.Services) != 0 {
		t.Fatalf("missing file: %+v %v %v", file, found, err)
	}
}

func TestSaveThenLoadAndTheFileIsReplacedWhole(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	dir := t.TempDir()
	store := Store{Path: filepath.Join(dir, "state.json")}
	want := File{Services: []Service{{Name: "shop", Hosts: []string{}, PathPrefix: "/", Target: "127.0.0.1:1"}}}
	if err := store.Save(want); err != nil {
		t.Fatal(err)
	}
	got, found, err := store.Load()
	if err != nil || !found || got.Schema != Schema || got.Services[0].Target != "127.0.0.1:1" {
		t.Fatalf("load: %+v %v %v", got, found, err)
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("the directory holds %d entries; a temporary file was left", len(entries))
	}
	info, _ := os.Stat(store.Path)
	if info.Mode().Perm() != 0o640 {
		t.Fatalf("state file mode %v", info.Mode().Perm())
	}
}

func TestAnUntrustworthyFileRefusesByName(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	cases := map[string]string{
		"truncated":     `{"schema":"traffic-switch-state/v1","services":[{"name":"sh`,
		"other schema":  `{"schema":"traffic-switch-state/v9","services":[]}`,
		"unknown field": `{"schema":"traffic-switch-state/v1","services":[],"extra":1}`,
		"no services":   `{"schema":"traffic-switch-state/v1"}`,
		"trailing data": `{"schema":"traffic-switch-state/v1","services":[]} {}`,
		"empty":         ``,
	}
	for name, content := range cases {
		path := filepath.Join(t.TempDir(), "state.json")
		os.WriteFile(path, []byte(content), 0o600)
		_, _, err := Store{Path: path}.Load()
		if !errors.Is(err, ErrUnreadable) || !strings.Contains(err.Error(), path) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestAWriteThatNeverReachedItsRenameIsSweptAndNothingElse(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	dir := t.TempDir()
	store := Store{Path: filepath.Join(dir, "state.json")}
	if err := store.Save(File{Services: []Service{}}); err != nil {
		t.Fatal(err)
	}
	kept := []string{"state.json", "state.json.unreadable", "state.json.unreadable-20261208T120000Z", "other.json"}
	for _, name := range append([]string{".state-123.json", ".state-abc.json"}, kept[1:]...) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("{"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	swept, err := store.SweepUnfinished()
	if err != nil || len(swept) != 2 {
		t.Fatalf("swept %v %v", swept, err)
	}
	entries, _ := os.ReadDir(dir)
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	slices.Sort(names)
	slices.Sort(kept)
	if !slices.Equal(names, kept) {
		t.Fatalf("after the sweep the directory holds %v, not %v", names, kept)
	}
	if again, err := store.SweepUnfinished(); err != nil || again != nil {
		t.Fatalf("a second sweep found %v %v", again, err)
	}
}

// A record of the problem that cannot be read is a problem of its own, and it says why in words:
// an empty record names no state file, a broken one its parse error, never a bare <nil>.
func TestARecordThatCannotBeReadSaysWhy(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	store := Store{Path: filepath.Join(t.TempDir(), "state.json")}
	for record, want := range map[string]string{"{}": "it names no state file", "{": "unexpected end of JSON input"} {
		if err := os.WriteFile(store.ProblemPath(), []byte(record), 0o600); err != nil {
			t.Fatal(err)
		}
		problem := store.Problem()
		if problem == nil || !strings.Contains(problem.Detail, want) || strings.Contains(problem.Detail, "<nil>") {
			t.Fatalf("the record %q reads as %+v, want a detail naming %q", record, problem, want)
		}
	}
}

package traffic

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"trafficswitch/internal/state"
	"trafficswitch/internal/testkit"
	"trafficswitch/internal/wire"
)

func TestStateSurvivesARestartIncludingAPause(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	store := state.Store{Path: filepath.Join(t.TempDir(), "state.json")}
	first, _ := newSwitch(t)
	first.options.Save = store.Save
	a := testkit.NewTarget(t, "A")
	api := testkit.NewTarget(t, "api")
	deploy(t, first, "shop", wire.DeployRequest{Target: a.Address(), Hosts: []string{"shop.example.com"}})
	deploy(t, first, "api", wire.DeployRequest{Target: api.Address(), PathPrefix: "/api"})
	if _, err := first.Pause("api", wire.PauseRequest{WaitTimeoutMs: 3000, MaxQueued: 7}); err != nil {
		t.Fatal(err)
	}

	file, found, err := store.Load()
	if err != nil || !found {
		t.Fatalf("load: %v found=%v", err, found)
	}
	second, server := newSwitch(t)
	if err := second.Restore(file); err != nil {
		t.Fatal(err)
	}
	if _, _, body := get(t, server.URL+"/", "shop.example.com"); body != "A" {
		t.Fatalf("restored route answered %q", body)
	}
	status := second.Status()
	if len(status) != 2 || status[0].Name != "api" || status[0].State != wire.StatePaused ||
		status[1].LastSwitchAt == nil || *status[1].LastSwitchAt != *first.Status()[1].LastSwitchAt {
		t.Fatalf("restored status %+v", status)
	}
	answered := make(chan string, 1)
	go func() {
		_, _, body := get(t, server.URL+"/api/x", "")
		answered <- body
	}()
	waitFor(t, func() bool { return second.Status()[0].Queued == 1 })
	if _, err := second.Resume(context.Background(), "api", wire.ResumeRequest{}); err != nil {
		t.Fatal(err)
	}
	select {
	case body := <-answered:
		if body != "api" {
			t.Fatalf("held request answered %q", body)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the restored pause did not release its request")
	}
}

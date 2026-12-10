package daemon

import (
	"context"
	"os"
	"os/signal"
	"syscall"
	"testing"
	"time"

	"trafficswitch/internal/testkit"
	"trafficswitch/internal/wire"
)

// testDirEnv tells a successor started from this test binary where its sockets and state live.
const testDirEnv = "DEVKIT_SWITCH_TEST_DIR"

// TestMain runs the binary as a successor when a handover started it, the way the real binary
// starts itself again.
func TestMain(m *testing.M) {
	if os.Getenv(HandoverEnv) == "1" {
		cfg := baseConfig(os.Getenv(testDirEnv))
		cfg.Version = "successor"
		cfg.Activation = os.Getenv
		ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM)
		defer stop()
		if err := Run(ctx, cfg); err != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func handover(t *testing.T, path string) (int, wire.HandoverResult) {
	t.Helper()
	var result wire.HandoverResult
	status := call(t, controlClient(path), "POST", "/v1/handover", wire.HandoverRequest{}, &result)
	return status, result
}

// Each handover starts the successor on the same sockets before the predecessor stops taking
// connections, so no request under load fails, and the successor reads the state written first.
func TestHandoverPassesTheSocketsUnderLoadWithoutAFailure(t *testing.T) {
	testkit.Limit(t, 60*time.Second)
	dir := t.TempDir()
	t.Setenv(testDirEnv, dir)
	cfg := config(t, dir)
	socket := held(t)
	cfg.Listener = duplicate(t, socket)
	cfg.Successor = []string{os.Args[0], "-test.run=^$"}
	first := start(t, cfg)
	client := controlClient(cfg.Control.Path)
	target := testkit.NewTarget(t, "A")
	call(t, client, "POST", "/v1/services/shop/deploy",
		wire.DeployRequest{Target: target.Address(), Health: wire.HealthCheck{Path: "/health"}}, nil)
	load := testkit.StartLoad(t, "http://"+socket.Addr().String()+"/", 8)

	pid := os.Getpid()
	t.Cleanup(func() {
		if pid != os.Getpid() {
			_ = syscall.Kill(pid, syscall.SIGTERM)
		}
	})
	for round := range 5 {
		before := load.OK.Load()
		status, result := handover(t, cfg.Control.Path)
		if status != 200 || result.PreviousPID != pid || result.PID == pid || result.Version != "successor" {
			t.Fatalf("handover %d answered %d %+v", round, status, result)
		}
		pid = result.PID
		if round == 0 {
			if err := testkit.Receive(t, first.done, "the first process leaving"); err != nil {
				t.Fatalf("the first process left with %v", err)
			}
		}
		var snapshot wire.Snapshot
		call(t, client, "GET", "/v1/status", nil, &snapshot)
		if snapshot.PID != pid || len(snapshot.Services) != 1 || snapshot.Services[0].Target.Address != target.Address() {
			t.Fatalf("after handover %d the status is %+v", round, snapshot)
		}
		waitFor(t, func() bool { return load.OK.Load() > before+200 })
	}
	load.Stop()
	if load.Bad.Load() != 0 {
		t.Fatalf("requests failed across five handovers: %s", load.Summary())
	}
}

// A successor that does not come up fails the handover, and the process asked keeps serving and
// takes changes again; a paused service refuses the handover before anything starts.
func TestAFailedHandoverLeavesThePredecessorServing(t *testing.T) {
	testkit.Limit(t, 40*time.Second)
	dir := t.TempDir()
	cfg := config(t, dir)
	socket := held(t)
	cfg.Listener = duplicate(t, socket)
	cfg.Successor = []string{"/bin/false"}
	current := start(t, cfg)
	defer current.shutdown(t)
	client := controlClient(cfg.Control.Path)
	target := testkit.NewTarget(t, "A")
	call(t, client, "POST", "/v1/services/shop/deploy",
		wire.DeployRequest{Target: target.Address(), Health: wire.HealthCheck{Path: "/health"}}, nil)
	load := testkit.StartLoad(t, "http://"+socket.Addr().String()+"/", 4)

	var refusal wire.Error
	if status := call(t, client, "POST", "/v1/handover", wire.HandoverRequest{}, &refusal); status != 500 || refusal.Code != "handover-failed" {
		t.Fatalf("a handover to a successor that exits: %d %+v", status, refusal)
	}
	var snapshot wire.Snapshot
	call(t, client, "GET", "/v1/status", nil, &snapshot)
	if snapshot.PID != os.Getpid() {
		t.Fatalf("the status is answered by %d", snapshot.PID)
	}
	if status := call(t, client, "POST", "/v1/services/shop/pause", wire.PauseRequest{}, &wire.PauseResult{}); status != 200 {
		t.Fatalf("a pause after the failed handover answered %d", status)
	}
	refusal = wire.Error{}
	if status := call(t, client, "POST", "/v1/handover", wire.HandoverRequest{}, &refusal); status != 409 || refusal.Code != "handover-busy" {
		t.Fatalf("a handover while paused: %d %+v", status, refusal)
	}
	call(t, client, "POST", "/v1/services/shop/resume", wire.ResumeRequest{}, &wire.ResumeResult{})
	load.Stop()
	if load.Bad.Load() != 0 {
		t.Fatalf("requests failed across a failed handover: %s", load.Summary())
	}
}

// The mark that the state could not be trusted is state, not memory: a restart and a handover
// both keep answering 503 and naming the same problem, until a replace gives the whole state.
func TestTheUnreadableMarkSurvivesARestartAndAHandoverUntilReplaced(t *testing.T) {
	testkit.Limit(t, 60*time.Second)
	dir := t.TempDir()
	t.Setenv(testDirEnv, dir)
	socket := held(t)
	cfg := config(t, dir)
	cfg.Successor = []string{os.Args[0], "-test.run=^$"}
	if err := os.WriteFile(cfg.StatePath, []byte(`{"schema":"traffic-switch-state/v1","services":[{"na`), 0o600); err != nil {
		t.Fatal(err)
	}
	url := "http://" + socket.Addr().String() + "/"
	client := controlClient(cfg.Control.Path)
	unreadable := func(when string) *wire.StateProblem {
		t.Helper()
		if status, reason, _, err := testkit.Get(testClient, url); err != nil || status != 503 || reason != "switch-state-unreadable" {
			t.Fatalf("%s a request answered %d %q %v", when, status, reason, err)
		}
		var snapshot wire.Snapshot
		call(t, client, "GET", "/v1/status", nil, &snapshot)
		if snapshot.StateUnreadable == nil || snapshot.StateUnreadable.PreservedAs == nil {
			t.Fatalf("%s the status names no problem: %+v", when, snapshot.StateUnreadable)
		}
		return snapshot.StateUnreadable
	}

	cfg.Listener = duplicate(t, socket)
	first := start(t, cfg)
	found := unreadable("on the first start")
	first.shutdown(t)

	cfg.Listener = duplicate(t, socket)
	second := start(t, cfg)
	if again := unreadable("after a restart"); *again.PreservedAs != *found.PreservedAs || again.Detail != found.Detail {
		t.Fatalf("after a restart the problem is %+v, not %+v", again, found)
	}
	pid := os.Getpid()
	t.Cleanup(func() {
		if pid != os.Getpid() {
			_ = syscall.Kill(pid, syscall.SIGTERM)
		}
	})
	status, result := handover(t, cfg.Control.Path)
	if status != 200 || result.PID == pid {
		t.Fatalf("a handover on an unreadable state answered %d %+v", status, result)
	}
	pid = result.PID
	if err := testkit.Receive(t, second.done, "the restarted process leaving"); err != nil {
		t.Fatalf("the restarted process left with %v", err)
	}
	if again := unreadable("after a handover"); *again.PreservedAs != *found.PreservedAs {
		t.Fatalf("after a handover the problem is %+v, not %+v", again, found)
	}

	target := testkit.NewTarget(t, "A")
	if status := call(t, client, "PUT", "/v1/state", wire.ReplaceRequest{Services: []wire.RouteRecord{{Name: "shop", Target: target.Address()}}}, &wire.ReplaceResult{}); status != 200 {
		t.Fatalf("replace answered %d", status)
	}
	if _, err := os.Stat(cfg.StatePath + ".unreadable"); !os.IsNotExist(err) {
		t.Fatalf("the record outlived the replace: %v", err)
	}
	status, result = handover(t, cfg.Control.Path)
	if status != 200 {
		t.Fatalf("a handover after the replace answered %d", status)
	}
	pid = result.PID
	if status, _, body, err := testkit.Get(testClient, url); err != nil || status != 200 || body != "A" {
		t.Fatalf("after the replace and a handover a request answered %d %q %v", status, body, err)
	}
}

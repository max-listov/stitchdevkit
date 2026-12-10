package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"trafficswitch/internal/control"
	"trafficswitch/internal/state"
	"trafficswitch/internal/testkit"
	"trafficswitch/internal/wire"
)

func config(t *testing.T, dir string) Config {
	t.Helper()
	return baseConfig(dir)
}

func baseConfig(dir string) Config {
	return Config{
		Version:               "test",
		Control:               control.Socket{Path: filepath.Join(dir, "control.sock"), Mode: 0o660},
		StatePath:             filepath.Join(dir, "state.json"),
		ReadHeaderTimeout:     5 * time.Second,
		IdleTimeout:           30 * time.Second,
		ConnectTimeout:        time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		ShutdownTimeout:       5 * time.Second,
		IdleGrace:             300 * time.Millisecond,
		WebSocketCloseGrace:   500 * time.Millisecond,
		Logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		Activation:            func(string) string { return "" },
	}
}

// held is a listening socket the test keeps open the way systemd keeps the socket of a
// socket-activated service; each process gets its own duplicate.
func held(t *testing.T) *net.TCPListener {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return l.(*net.TCPListener)
}

func duplicate(t *testing.T, l *net.TCPListener) net.Listener {
	t.Helper()
	f, err := l.File()
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	dup, err := net.FileListener(f)
	if err != nil {
		t.Fatal(err)
	}
	return dup
}

type instance struct {
	stop context.CancelFunc
	done chan error
}

func start(t *testing.T, cfg Config) *instance {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- Run(ctx, cfg) }()
	waitFor(t, func() bool {
		_, err := os.Stat(cfg.Control.Path)
		return err == nil
	})
	return &instance{stop: cancel, done: done}
}

func (i *instance) shutdown(t *testing.T) {
	t.Helper()
	i.stop()
	if err := testkit.Receive(t, i.done, "the switch stopping"); err != nil {
		t.Fatalf("the switch left with %v", err)
	}
}

var testClient = &http.Client{Timeout: testkit.Bound}

// controlClient opens a connection per call: after a handover a kept-alive one would still reach
// the predecessor, which no longer takes anything.
func controlClient(path string) *http.Client {
	return &http.Client{Timeout: testkit.Bound, Transport: &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		},
	}}
}

func call(t *testing.T, client *http.Client, method, path string, body any, into any) int {
	t.Helper()
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequest(method, "http://switch"+path, bytes.NewReader(raw))
	res, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	if into != nil {
		if err := json.NewDecoder(res.Body).Decode(into); err != nil {
			t.Fatal(err)
		}
	}
	return res.StatusCode
}

func TestRestartUnderLoadLosesNoRequest(t *testing.T) {
	testkit.Limit(t, 60*time.Second)
	dir := t.TempDir()
	socket := held(t)
	target := testkit.NewTarget(t, "A")
	cfg := config(t, dir)
	cfg.Listener = duplicate(t, socket)
	current := start(t, cfg)
	client := controlClient(cfg.Control.Path)
	var deployed wire.DeployResult
	if status := call(t, client, "POST", "/v1/services/shop/deploy", wire.DeployRequest{
		Target: target.Address(), Health: wire.HealthCheck{Path: "/health"},
	}, &deployed); status != 200 {
		t.Fatalf("deploy answered %d", status)
	}

	load := testkit.StartLoad(t, "http://"+socket.Addr().String()+"/", 32)
	waitFor(t, func() bool { return load.OK.Load() > 500 })
	for range 3 {
		before := load.OK.Load()
		current.shutdown(t)
		cfg.Listener = duplicate(t, socket)
		current = start(t, cfg)
		waitFor(t, func() bool { return load.OK.Load() > before+500 })
	}
	load.Stop()
	current.shutdown(t)
	if load.Bad.Load() != 0 {
		t.Fatalf("requests failed across three restarts: %s", load.Summary())
	}
}

func TestWebSocketGetsGoingAwayWhenTheSwitchStops(t *testing.T) {
	testkit.Limit(t, 40*time.Second)
	dir := t.TempDir()
	socket := held(t)
	target := testkit.NewTarget(t, "A")
	cfg := config(t, dir)
	cfg.Listener = duplicate(t, socket)
	current := start(t, cfg)
	call(t, controlClient(cfg.Control.Path), "POST", "/v1/services/shop/deploy",
		wire.DeployRequest{Target: target.Address(), Health: wire.HealthCheck{Path: "/health"}}, nil)
	ws, err := testkit.DialWebSocket(context.Background(), socket.Addr().String(), "/ws")
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Conn.Close()
	stopped := make(chan struct{})
	go func() {
		current.shutdown(t)
		close(stopped)
	}()
	if _, code, err := ws.Next(3 * time.Second); err != nil || code != 1001 {
		t.Fatalf("the client got code %d, err %v", code, err)
	}
	if code := testkit.Receive(t, target.BackendCloseCodes, "the target's close code"); code != 1001 {
		t.Fatalf("the target got code %d", code)
	}
	testkit.Receive(t, stopped, "the switch stopping")
}

// A state the switch cannot trust leaves the port open: every request is answered 503 with the
// reason, the file is kept aside, and one replace with the whole state brings the routes back.
func TestAnUntrustworthyStateFileKeepsThePortAndAnswers503UntilReplaced(t *testing.T) {
	testkit.Limit(t, 40*time.Second)
	cases := map[string]string{
		"truncated":    `{"schema":"traffic-switch-state/v1","services":[{"na`,
		"foreign":      `{"schema":"another-switch-state/v1","services":[]}`,
		"newer schema": `{"schema":"traffic-switch-state/v2","services":[]}`,
	}
	for name, content := range cases {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			cfg := config(t, dir)
			socket := held(t)
			cfg.Listener = duplicate(t, socket)
			if err := os.WriteFile(cfg.StatePath, []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			current := start(t, cfg)
			defer current.shutdown(t)
			url := "http://" + socket.Addr().String() + "/"
			if status, reason, _, err := testkit.Get(testClient, url); err != nil || status != 503 || reason != "switch-state-unreadable" {
				t.Fatalf("a request on an unreadable state: %d %q %v", status, reason, err)
			}
			client := controlClient(cfg.Control.Path)
			var snapshot wire.Snapshot
			call(t, client, "GET", "/v1/status", nil, &snapshot)
			problem := snapshot.StateUnreadable
			if problem == nil || problem.File != cfg.StatePath || problem.PreservedAs == nil || !strings.Contains(problem.Detail, cfg.StatePath) {
				t.Fatalf("status names the problem as %+v", problem)
			}
			if kept, err := os.ReadFile(*problem.PreservedAs); err != nil || string(kept) != content {
				t.Fatalf("the unreadable file was not kept aside: %q %v", kept, err)
			}
			target := testkit.NewTarget(t, "A")
			var refusal wire.Error
			if status := call(t, client, "POST", "/v1/services/shop/deploy", wire.DeployRequest{Target: target.Address()}, &refusal); status != 409 || refusal.Code != "switch-state-unreadable" {
				t.Fatalf("a deploy on an unreadable state: %d %+v", status, refusal)
			}
			var replaced wire.ReplaceResult
			if status := call(t, client, "PUT", "/v1/state", wire.ReplaceRequest{Services: []wire.RouteRecord{{Name: "shop", Target: target.Address()}}}, &replaced); status != 200 || len(replaced.Services) != 1 {
				t.Fatalf("replace: %d %+v", status, replaced)
			}
			if status, _, body, err := testkit.Get(testClient, url); err != nil || status != 200 || body != "A" {
				t.Fatalf("after the replace a request answered %d %q %v", status, body, err)
			}
			snapshot = wire.Snapshot{}
			call(t, client, "GET", "/v1/status", nil, &snapshot)
			if snapshot.StateUnreadable != nil {
				t.Fatalf("the problem outlived the replace: %+v", snapshot.StateUnreadable)
			}
			if file, found, err := (state.Store{Path: cfg.StatePath}).Load(); err != nil || !found || len(file.Services) != 1 {
				t.Fatalf("the replaced state was not written: %+v %v %v", file, found, err)
			}
		})
	}
}

func TestControlContractOverTheSocket(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	dir := t.TempDir()
	cfg := config(t, dir)
	socket := held(t)
	cfg.Listener = duplicate(t, socket)
	current := start(t, cfg)
	defer current.shutdown(t)
	info, _ := os.Stat(cfg.Control.Path)
	if info.Mode().Perm() != 0o660 || info.Mode().Type() != os.ModeSocket {
		t.Fatalf("control socket mode %v", info.Mode())
	}
	client := controlClient(cfg.Control.Path)
	target := testkit.NewTarget(t, "A")

	var refusal wire.Error
	if status := call(t, client, "POST", "/v1/services/shop/deploy", map[string]any{"target": target.Address(), "surprise": 1}, &refusal); status != 400 || refusal.Code != "invalid-request" || refusal.Schema != wire.ErrorSchema || refusal.Action == "" {
		t.Fatalf("unknown field: %d %+v", status, refusal)
	}
	if status := call(t, client, "POST", "/v1/services/shop/pause", wire.PauseRequest{}, &refusal); status != 404 || refusal.Code != "service-not-found" {
		t.Fatalf("pause of nothing: %d %+v", status, refusal)
	}
	if status := call(t, client, "GET", "/v2/status", nil, &refusal); status != 404 || refusal.Code != "unknown-operation" {
		t.Fatalf("unknown version: %d %+v", status, refusal)
	}
	var deployed wire.DeployResult
	call(t, client, "POST", "/v1/services/shop/deploy", wire.DeployRequest{Target: target.Address(), Health: wire.HealthCheck{Path: "/health"}}, &deployed)
	var paused wire.PauseResult
	if status := call(t, client, "POST", "/v1/services/shop/pause", wire.PauseRequest{}, &paused); status != 200 || paused.Operation != "pause" {
		t.Fatalf("pause: %d %+v", status, paused)
	}
	var snapshot wire.Snapshot
	call(t, client, "GET", "/v1/status", nil, &snapshot)
	if snapshot.Schema != wire.StatusSchema || snapshot.Version != "test" || snapshot.PID != os.Getpid() ||
		len(snapshot.Services) != 1 || snapshot.Services[0].State != wire.StatePaused {
		t.Fatalf("status %+v", snapshot)
	}
	var resumed wire.ResumeResult
	call(t, client, "POST", "/v1/services/shop/resume", wire.ResumeRequest{}, &resumed)
	var removed wire.RemoveResult
	if status := call(t, client, "POST", "/v1/services/shop/remove", wire.RemoveRequest{}, &removed); status != 200 || removed.Drain == nil {
		t.Fatalf("remove: %d %+v", status, removed)
	}
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatal("condition not reached within 10s")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestAStartRemovesTheTemporaryFileOfAWriteAKilledProcessNeverFinished(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	dir := t.TempDir()
	cfg := config(t, dir)
	if err := (state.Store{Path: cfg.StatePath}).Save(state.File{Services: []state.Service{}}); err != nil {
		t.Fatal(err)
	}
	abandoned := filepath.Join(dir, ".state-4242.json")
	if err := os.WriteFile(abandoned, []byte(`{"schema":"traffic-switch-state/v1","serv`), 0o640); err != nil {
		t.Fatal(err)
	}
	cfg.Listener = duplicate(t, held(t))
	running := start(t, cfg)
	defer running.shutdown(t)
	if _, err := os.Stat(abandoned); !os.IsNotExist(err) {
		t.Fatalf("the abandoned write is still there after a start: %v", err)
	}
	if _, err := os.Stat(cfg.StatePath); err != nil {
		t.Fatalf("the state itself went: %v", err)
	}
}

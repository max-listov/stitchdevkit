package traffic

import (
	"bufio"
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"trafficswitch/internal/state"
	"trafficswitch/internal/testkit"
	"trafficswitch/internal/wire"
)

// newSwitchSaving is a switch whose state writes go to save.
func newSwitchSaving(t *testing.T, save func(state.File) error) (*Router, *httptest.Server) {
	t.Helper()
	router := NewRouter(&Options{
		ConnectTimeout:        time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		WebSocketCloseGrace:   500 * time.Millisecond,
		Logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
		Save:                  save,
	})
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	return router, server
}

// A deploy is written before it is in force: when the write fails, the deploy is refused and
// traffic stays where it was, so a restart can never route to a target DevKit already stopped.
func TestADeployThatCannotBeWrittenIsRefusedAndTrafficStays(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	var failing atomic.Bool
	var written atomic.Pointer[state.File]
	router, server := newSwitchSaving(t, func(file state.File) error {
		if failing.Load() {
			return errors.New("read-only file system")
		}
		written.Store(&file)
		return nil
	})
	a := testkit.NewTarget(t, "A")
	b := testkit.NewTarget(t, "B")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	failing.Store(true)
	_, err := router.Deploy(context.Background(), "shop", wire.DeployRequest{Target: b.Address(), Health: health()})
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != "state-not-persisted" {
		t.Fatalf("a deploy whose state could not be written: %v", err)
	}
	if _, _, body := get(t, server.URL+"/", ""); body != "A" {
		t.Fatalf("traffic moved to %q although the deploy was refused", body)
	}
	if _, err := router.Remove("shop", wire.RemoveRequest{}); !errors.As(err, &refusal) || refusal.Code != "state-not-persisted" {
		t.Fatalf("a remove whose state could not be written: %v", err)
	}
	if _, _, body := get(t, server.URL+"/", ""); body != "A" {
		t.Fatalf("the service went away although the remove was refused: %q", body)
	}
	if file := written.Load(); file == nil || len(file.Services) != 1 || file.Services[0].Target != a.Address() {
		t.Fatalf("the last state written: %+v", file)
	}
	failing.Store(false)
	deploy(t, router, "shop", wire.DeployRequest{Target: b.Address()})
	if file := written.Load(); file.Services[0].Target != b.Address() {
		t.Fatalf("the state after the deploy names %s", file.Services[0].Target)
	}
}

// A client that half-closes its connection after the request is read by the server as gone: the
// switch ends the connection without an answer instead of an empty 200 the target never wrote.
func TestAHalfClosedClientGetsNoFalseAnswer(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	conn, err := net.Dial("tcp", strings.TrimPrefix(server.URL, "http://"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(testkit.Bound))
	if _, err := io.WriteString(conn, "GET /slow?ms=300 HTTP/1.1\r\nHost: shop\r\nConnection: close\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	conn.(*net.TCPConn).CloseWrite()
	answer, _ := io.ReadAll(conn)
	if strings.HasPrefix(string(answer), "HTTP/1.1 200") {
		t.Fatalf("a half-closed client was answered %q", answer)
	}
	if failures := router.Status()[0].Counters.Failures; failures != 0 {
		t.Fatalf("a client leaving was counted as %d failures", failures)
	}
}

// Requests released at once reach the target no wider than the service's connection ceiling.
func TestTheTargetIsReachedNoWiderThanTheConnectionCeiling(t *testing.T) {
	testkit.Limit(t, 40*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address(), MaxConnections: 3})
	if router.Status()[0].MaxConnections != 3 {
		t.Fatalf("status names the ceiling as %d", router.Status()[0].MaxConnections)
	}
	if _, err := router.Pause("shop", wire.PauseRequest{}); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var bad atomic.Int64
	for range 30 {
		wg.Go(func() {
			if status, _, _, err := testkit.Get(testClient, server.URL+"/slow?ms=50"); err != nil || status != 200 {
				bad.Add(1)
			}
		})
	}
	waitFor(t, func() bool { return router.Status()[0].Queued == 30 })
	if _, err := router.Resume(context.Background(), "shop", wire.ResumeRequest{}); err != nil {
		t.Fatal(err)
	}
	wg.Wait()
	if bad.Load() != 0 || a.Peak.Load() > 3 || a.Peak.Load() < 1 {
		t.Fatalf("bad=%d peak=%d, want no failures and at most 3 at once", bad.Load(), a.Peak.Load())
	}
}

// A stream still running at its target's drain deadline gets its end, not a cut connection.
func TestAStreamAtTheDrainDeadlineEndsCleanly(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	b := testkit.NewTarget(t, "B")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	res, err := testClient.Get(server.URL + "/sse?n=1000&ms=50")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	reader := bufio.NewReader(res.Body)
	if line, err := reader.ReadString('\n'); err != nil || line != "data: A-0\n" {
		t.Fatalf("first event %q %v", line, err)
	}
	result := deploy(t, router, "shop", wire.DeployRequest{Target: b.Address(), DrainTimeoutMs: 300})
	rest, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("the stream was cut instead of ended: %v after %d bytes", err, len(rest))
	}
	if result.Drain.Forced != 1 || !strings.Contains(string(rest), "data: A-1") {
		t.Fatalf("drain %+v, rest %q", result.Drain, rest)
	}
}

// A replace routes exactly what it lists, removes the rest and ends every pause.
func TestReplaceRoutesExactlyTheListedServices(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	var written atomic.Pointer[state.File]
	router, server := newSwitchSaving(t, func(file state.File) error { written.Store(&file); return nil })
	a := testkit.NewTarget(t, "A")
	b := testkit.NewTarget(t, "B")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address(), Hosts: []string{"shop"}})
	deploy(t, router, "old", wire.DeployRequest{Target: a.Address(), Hosts: []string{"old"}})
	if _, err := router.Pause("shop", wire.PauseRequest{}); err != nil {
		t.Fatal(err)
	}
	result, err := router.Replace(wire.ReplaceRequest{Services: []wire.RouteRecord{
		{Name: "shop", Target: b.Address(), Hosts: []string{"shop"}},
		{Name: "api", Target: a.Address(), Hosts: []string{"api"}},
	}, DrainTimeoutMs: 1000})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(result.Services, ",") != "api,shop" || len(result.Drains) != 2 {
		t.Fatalf("replace result %+v", result)
	}
	for host, want := range map[string]string{"shop": "B", "api": "A"} {
		if status, _, body := get(t, server.URL+"/", host); status != 200 || body != want {
			t.Fatalf("host %s answered %d %q, want %s", host, status, body, want)
		}
	}
	if status, reason, _ := get(t, server.URL+"/", "old"); status != 404 || reason != ReasonNoRoute {
		t.Fatalf("the service left out is still routed: %d %s", status, reason)
	}
	file := written.Load()
	if len(file.Services) != 2 || file.Services[1].Name != "shop" || file.Services[1].Pause != nil {
		t.Fatalf("the written state %+v", file)
	}
	_, err = router.Replace(wire.ReplaceRequest{Services: []wire.RouteRecord{
		{Name: "x", Target: a.Address()}, {Name: "y", Target: b.Address()},
	}})
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != "route-conflict" {
		t.Fatalf("two services on one route: %v", err)
	}
}

// A replace in an unreadable state that is still writing when a handover begins: the handover
// waits for the write, so the successor starts on the replaced state, never on the mark the
// replace removes. The write is held the way a slow fsync holds it.
func TestAHandoverWaitsForAReplaceStillWritingInAnUnreadableState(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	writing := make(chan struct{})
	release := make(chan struct{})
	var written atomic.Pointer[state.File]
	var holding atomic.Bool
	router, _ := newSwitchSaving(t, func(file state.File) error {
		if holding.CompareAndSwap(true, false) {
			close(writing)
			<-release
		}
		written.Store(&file)
		return nil
	})
	router.SetUnreadable(wire.StateProblem{File: "state.json", Detail: "truncated"})
	a := testkit.NewTarget(t, "A")
	holding.Store(true)
	replaced := make(chan error, 1)
	go func() {
		_, err := router.Replace(wire.ReplaceRequest{Services: []wire.RouteRecord{{Name: "shop", Target: a.Address()}}})
		replaced <- err
	}()
	<-writing
	if err := router.BeginHandover(); err != nil {
		t.Fatalf("the handover began with %v", err)
	}
	flushed := make(chan error, 1)
	go func() { flushed <- router.Flush() }()
	select {
	case err := <-flushed:
		t.Fatalf("the handover flushed (%v) while the replace was still writing: the successor would start on the mark", err)
	case <-time.After(200 * time.Millisecond):
	}
	close(release)
	if err := testkit.Receive(t, replaced, "the replace"); err != nil {
		t.Fatalf("the replace: %v", err)
	}
	if err := testkit.Receive(t, flushed, "the flush"); err != nil {
		t.Fatalf("the flush: %v", err)
	}
	if router.Unreadable() != nil {
		t.Fatal("the switch still names the problem the replace ended")
	}
	if file := written.Load(); file == nil || len(file.Services) != 1 || file.Services[0].Name != "shop" {
		t.Fatalf("the successor would read %+v", file)
	}
}

package traffic

import (
	"context"
	"strings"
	"testing"
	"time"

	"trafficswitch/internal/testkit"
	"trafficswitch/internal/wire"
)

func TestWebSocketWorksOnTheOldTargetUntilTheDrainDeadlineThenGets1001(t *testing.T) {
	testkit.Limit(t, 40*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	b := testkit.NewTarget(t, "B")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	address := strings.TrimPrefix(server.URL, "http://")
	ws, err := testkit.DialWebSocket(context.Background(), address, "/ws")
	if err != nil {
		t.Fatal(err)
	}
	defer ws.Conn.Close()
	ws.Send("one")
	if text, _, err := ws.Next(time.Second); err != nil || text != "A:one" {
		t.Fatalf("before the switch: %q %v", text, err)
	}

	deployed := make(chan wire.DeployResult, 1)
	go func() {
		deployed <- deploy(t, router, "shop", wire.DeployRequest{Target: b.Address(), DrainTimeoutMs: 700})
	}()
	waitFor(t, func() bool { return len(router.Status()[0].Draining) == 1 })
	if _, _, body := get(t, server.URL+"/", ""); body != "B" {
		t.Fatalf("a new request during the drain went to %q", body)
	}
	ws.Send("two")
	if text, _, err := ws.Next(time.Second); err != nil || text != "A:two" {
		t.Fatalf("during the drain the socket answered %q %v", text, err)
	}
	status := router.Status()[0].Draining[0]
	if status.WebSockets != 1 {
		t.Fatalf("draining target status %+v", status)
	}
	_, code, err := ws.Next(3 * time.Second)
	if err != nil || code != CloseGoingAway {
		t.Fatalf("at the drain deadline the client got code %d, err %v", code, err)
	}
	select {
	case backend := <-a.BackendCloseCodes:
		if backend != CloseGoingAway {
			t.Fatalf("the target got close code %d", backend)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the target never got a close frame")
	}
	result := testkit.Receive(t, deployed, "the deploy returning")
	if result.Drain.Forced != 1 {
		t.Fatalf("drain outcome %+v", result.Drain)
	}
}

func TestWebSocketClosedByItsClientEndsTheDrainEarly(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	b := testkit.NewTarget(t, "B")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	ws, err := testkit.DialWebSocket(context.Background(), strings.TrimPrefix(server.URL, "http://"), "/ws")
	if err != nil {
		t.Fatal(err)
	}
	deployed := make(chan wire.DeployResult, 1)
	go func() {
		deployed <- deploy(t, router, "shop", wire.DeployRequest{Target: b.Address(), DrainTimeoutMs: 10000})
	}()
	waitFor(t, func() bool { return len(router.Status()[0].Draining) == 1 })
	testkit.WriteFrame(ws.Conn, 0x8, []byte{0x03, 0xe8}, true)
	ws.Next(time.Second)
	ws.Conn.Close()
	select {
	case result := <-deployed:
		if result.Drain.Forced != 0 || result.Drain.Completed != 1 {
			t.Fatalf("drain outcome %+v", result.Drain)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the deploy waited for the drain deadline although the socket had closed")
	}
}

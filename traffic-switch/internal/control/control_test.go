package control

import (
	"context"
	"encoding/json"
	"net"
	"net/http"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

// A handler that cancels Serve's context (as POST /v1/handover does before writing its result)
// must finish writing and flushing its HTTP response before Serve returns, so the caller never
// sees EOF when the daemon exits immediately afterwards.
func TestServeDrainsActiveHandlerThatCancelsContext(t *testing.T) {
	socketPath := filepath.Join(t.TempDir(), "control.sock")
	listener, err := Listen(Socket{Path: socketPath, Mode: 0o600})
	if err != nil {
		t.Fatalf("listen: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	var finished atomic.Bool
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		cancel()
		time.Sleep(40 * time.Millisecond)
		reply(w, http.StatusOK, map[string]bool{"ok": true})
		finished.Store(true)
	})

	serveDone := make(chan error, 1)
	go func() {
		serveDone <- Serve(ctx, listener, handler)
	}()

	client := &http.Client{
		Timeout: 5 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var dialer net.Dialer
				return dialer.DialContext(ctx, "unix", socketPath)
			},
		},
	}

	resp, err := client.Post("http://switch/v1/handover", "application/json", nil)
	if err != nil {
		t.Fatalf("post returned error instead of drained response: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	var body map[string]bool
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatalf("decode response body: %v", err)
	}
	if !body["ok"] {
		t.Fatalf("body = %+v, want ok=true", body)
	}

	select {
	case err := <-serveDone:
		if err != nil {
			t.Fatalf("Serve returned error: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Serve did not return after draining active request")
	}
	if !finished.Load() {
		t.Fatal("Serve returned before the active handler finished writing its response")
	}
}

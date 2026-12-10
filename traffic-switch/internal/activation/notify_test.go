package activation

import (
	"net"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
	"trafficswitch/internal/testkit"
)

// manager is a stand-in for systemd's notification socket: it reads each datagram and the
// descriptors that came with it, and closes them when keep is false, as systemd does once it has
// processed a message.
func manager(t *testing.T, keep bool) <-chan string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "notify")
	conn, err := net.ListenUnixgram("unixgram", &net.UnixAddr{Name: path, Net: "unixgram"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.Close() })
	t.Setenv("NOTIFY_SOCKET", path)
	messages := make(chan string, 8)
	go func() {
		for {
			buf, oob := make([]byte, 4096), make([]byte, 1024)
			n, oobn, _, _, err := conn.ReadMsgUnix(buf, oob)
			if err != nil {
				return
			}
			fds := []int{}
			if controls, err := syscall.ParseSocketControlMessage(oob[:oobn]); err == nil {
				for _, c := range controls {
					if rights, err := syscall.ParseUnixRights(&c); err == nil {
						fds = append(fds, rights...)
					}
				}
			}
			messages <- strings.TrimSpace(string(buf[:n])) + " fds=" + strings.Repeat("x", len(fds))
			if !keep {
				for _, fd := range fds {
					syscall.Close(fd)
				}
			} else {
				t.Cleanup(func() {
					for _, fd := range fds {
						syscall.Close(fd)
					}
				})
			}
		}
	}()
	return messages
}

// The barrier returns once the manager has read every message sent before it: here, the new main
// PID and the barrier itself, in order.
func TestBarrierReturnsOnceTheManagerProcessedTheMessagesBeforeIt(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	messages := manager(t, false)
	if err := Notify("MAINPID=4242\nREADY=1"); err != nil {
		t.Fatal(err)
	}
	if err := Barrier(5 * time.Second); err != nil {
		t.Fatalf("the barrier: %v", err)
	}
	for _, want := range []string{"MAINPID=4242\nREADY=1 fds=", "BARRIER=1 fds=x"} {
		select {
		case got := <-messages:
			if got != want {
				t.Fatalf("the manager read %q, want %q", got, want)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("the manager never read %q", want)
		}
	}
}

// A manager that has not processed the barrier keeps the descriptor open, and the wait ends at its
// timeout with an error instead of returning as if it had.
func TestBarrierThatIsNotProcessedEndsAtItsTimeout(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	manager(t, true)
	started := time.Now()
	err := Barrier(200 * time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "did not process") {
		t.Fatalf("an unprocessed barrier returned %v", err)
	}
	if took := time.Since(started); took < 200*time.Millisecond || took > 5*time.Second {
		t.Fatalf("the barrier waited %v for a 200ms timeout", took)
	}
}

// Outside systemd there is nobody to tell and nothing to wait for.
func TestWithoutANotificationSocketNothingIsSent(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	t.Setenv("NOTIFY_SOCKET", "")
	if err := Notify("READY=1"); err != nil {
		t.Fatal(err)
	}
	if err := Barrier(time.Millisecond); err != nil {
		t.Fatal(err)
	}
}

func listener(t *testing.T, name string) Listener {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	return Listener{Name: name, Listener: l}
}

// The control socket is split off by its name, and two public sockets of one name are refused
// rather than one of them silently left unserved.
func TestTheControlSocketIsTakenByNameAndOnePublicSocketIsServed(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	http, control := listener(t, "http"), listener(t, "control")
	taken, rest := Take([]Listener{http, control}, "control")
	if taken != control.Listener || len(rest) != 1 || rest[0].Listener != http.Listener {
		t.Fatalf("take split %v and %v", taken, rest)
	}
	if picked, err := Pick(rest, "http"); err != nil || picked != http.Listener {
		t.Fatalf("pick answered %v %v", picked, err)
	}
	if none, rest := Take([]Listener{http}, "control"); none != nil || len(rest) != 1 {
		t.Fatalf("take without a control socket answered %v %v", none, rest)
	}
	if _, err := Pick([]Listener{http, listener(t, "http")}, "http"); err == nil || !strings.Contains(err.Error(), "more than one") {
		t.Fatalf("two public sockets were accepted: %v", err)
	}
}

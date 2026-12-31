package daemon

import (
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"trafficswitch/internal/traffic"
)

// slowListener hands over a connection it took a moment later, as a loaded machine does when it stops the
// accepting goroutine between the system call and the server that is to know of the connection.
type slowListener struct {
	net.Listener
	taken chan struct{}
	delay time.Duration
}

func (l *slowListener) Accept() (net.Conn, error) {
	c, err := l.Listener.Accept()
	if err == nil {
		close(l.taken)
		time.Sleep(l.delay)
	}
	return c, err
}

// A connection the process took just before it began to leave is one it owes an answer: after stop the
// process exits, and a connection nobody waited for is reset under the request already sent into it.
func TestLeavingWaitsForAConnectionTakenAMomentBefore(t *testing.T) {
	cfg := baseConfig(t.TempDir())
	plane := newDataPlane(cfg, traffic.NewRouter(&traffic.Options{}))
	answered := make(chan struct{})
	plane.server.Handler = plane.closeWhenLeaving(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, "A")
		close(answered)
	}))
	public := &slowListener{Listener: held(t), taken: make(chan struct{}), delay: 100 * time.Millisecond}
	served := make(chan error, 1)
	go func() { served <- plane.serve(public) }()

	client, err := net.Dial("tcp", public.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	if _, err := io.WriteString(client, "GET / HTTP/1.1\r\nHost: shop\r\n\r\n"); err != nil {
		t.Fatal(err)
	}
	<-public.taken
	plane.stop(public, true)
	select {
	case <-answered:
	default:
		t.Fatal("the process was free to exit before it answered a request it had taken")
	}
	if err := <-served; err != nil {
		t.Fatal(err)
	}
}

// Package testkit is what the switch's tests share: a target that answers the shapes a switch
// must carry (plain, slow, streamed, held, WebSocket) and a minimal WebSocket client. Only tests
// import it.
package testkit

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime/pprof"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const websocketGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// Target is a test upstream. Its body names it, so a test sees which target served a request.
type Target struct {
	Name      string
	Server    *httptest.Server
	Healthy   atomic.Bool
	Cancelled chan struct{}
	// BackendCloseCodes receives the close code of every WebSocket the target saw closed.
	BackendCloseCodes chan int
	// Arrived receives the path of every /slow and /hold request once it reached the target, so a
	// test waits for its own request rather than for any request in flight.
	Arrived chan string
	// Concurrent counts the /slow requests the target is answering now; Peak is the most at once.
	Concurrent atomic.Int64
	Peak       atomic.Int64
	once       sync.Once
}

// Bound is how long a test waits for a fact before it fails instead of hanging.
const Bound = 30 * time.Second

// Limit is a test's own bound on its whole run. A test still running at it ends the test binary
// with the test's name and every goroutine's stack, so a hang is a red test that says where it
// hung, not a package that waits for the global -timeout.
func Limit(tb testing.TB, limit time.Duration) {
	tb.Helper()
	name := tb.Name()
	timer := time.AfterFunc(limit, func() {
		fmt.Fprintf(os.Stderr, "\n%s is still running after its limit of %v; every goroutine:\n", name, limit)
		_ = pprof.Lookup("goroutine").WriteTo(os.Stderr, 2)
		panic(fmt.Sprintf("%s exceeded its limit of %v", name, limit))
	})
	tb.Cleanup(func() { timer.Stop() })
}

// Receive waits for one value from ch, and fails the test when none came within Bound.
func Receive[T any](tb testing.TB, ch <-chan T, what string) T {
	tb.Helper()
	timer := time.NewTimer(Bound)
	defer timer.Stop()
	select {
	case v := <-ch:
		return v
	case <-timer.C:
		tb.Fatalf("%s did not happen within %v", what, Bound)
		var zero T
		return zero
	}
}

func (t *Target) arrived(path string) {
	select {
	case t.Arrived <- path:
	default:
	}
}

// NewTargetAt starts a target on a given address, as a process restarted on its old port would.
func NewTargetAt(tb testing.TB, name, address string) *Target {
	tb.Helper()
	listener, err := net.Listen("tcp", address)
	if err != nil {
		tb.Fatalf("listen %s: %v", address, err)
	}
	t := &Target{Name: name, Cancelled: make(chan struct{}), BackendCloseCodes: make(chan int, 16), Arrived: make(chan string, 1024)}
	t.Healthy.Store(true)
	t.Server = httptest.NewUnstartedServer(http.HandlerFunc(t.serve))
	t.Server.Listener.Close()
	t.Server.Listener = listener
	t.Server.Start()
	tb.Cleanup(t.Server.Close)
	return t
}

// Address is the target's host:port.
func (t *Target) Address() string { return t.Server.Listener.Addr().String() }

// NewTarget starts a target on a free loopback port.
func NewTarget(tb testing.TB, name string) *Target {
	tb.Helper()
	t := &Target{Name: name, Cancelled: make(chan struct{}), BackendCloseCodes: make(chan int, 16), Arrived: make(chan string, 1024)}
	t.Healthy.Store(true)
	t.Server = httptest.NewServer(http.HandlerFunc(t.serve))
	tb.Cleanup(t.Server.Close)
	return t
}

func (t *Target) serve(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/health":
		if !t.Healthy.Load() {
			http.Error(w, "not ready", http.StatusServiceUnavailable)
			return
		}
		io.WriteString(w, "ok")
	case "/slow":
		ms, _ := strconv.Atoi(r.URL.Query().Get("ms"))
		now := t.Concurrent.Add(1)
		defer t.Concurrent.Add(-1)
		for peak := t.Peak.Load(); now > peak && !t.Peak.CompareAndSwap(peak, now); peak = t.Peak.Load() {
		}
		t.arrived(r.URL.Path)
		select {
		case <-time.After(time.Duration(ms) * time.Millisecond):
			io.WriteString(w, t.Name)
		case <-r.Context().Done():
		}
	case "/hold":
		t.arrived(r.URL.Path)
		<-r.Context().Done()
		t.once.Do(func() { close(t.Cancelled) })
	case "/sse":
		t.stream(w, r)
	case "/headers":
		json.NewEncoder(w).Encode(map[string]string{
			"for": r.Header.Get("X-Forwarded-For"), "proto": r.Header.Get("X-Forwarded-Proto"),
			"host": r.Header.Get("X-Forwarded-Host"), "hostHeader": r.Host,
			"connection": r.Header.Get("Connection"), "keepAlive": r.Header.Get("Keep-Alive"),
		})
	case "/ws":
		t.echoWebSocket(w, r)
	default:
		io.WriteString(w, t.Name)
	}
}

func (t *Target) stream(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "text/event-stream")
	n, _ := strconv.Atoi(r.URL.Query().Get("n"))
	gap, _ := strconv.Atoi(r.URL.Query().Get("ms"))
	for i := range n {
		fmt.Fprintf(w, "data: %s-%d\n\n", t.Name, i)
		http.NewResponseController(w).Flush()
		select {
		case <-time.After(time.Duration(gap) * time.Millisecond):
		case <-r.Context().Done():
			return
		}
	}
}

func acceptKey(key string) string {
	sum := sha1.Sum([]byte(key + websocketGUID))
	return base64.StdEncoding.EncodeToString(sum[:])
}

// echoWebSocket answers every text frame with "<name>:<text>" and a close frame with the same code.
func (t *Target) echoWebSocket(w http.ResponseWriter, r *http.Request) {
	conn, rw, err := http.NewResponseController(w).Hijack()
	if err != nil {
		return
	}
	defer conn.Close()
	fmt.Fprintf(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
		acceptKey(r.Header.Get("Sec-WebSocket-Key")))
	for {
		opcode, payload, err := ReadFrame(rw.Reader)
		if err != nil {
			return
		}
		switch opcode {
		case 0x1:
			WriteFrame(conn, 0x1, []byte(t.Name+":"+string(payload)), false)
		case 0x8:
			code := 1005
			if len(payload) >= 2 {
				code = int(binary.BigEndian.Uint16(payload))
			}
			t.BackendCloseCodes <- code
			WriteFrame(conn, 0x8, payload, false)
			return
		}
	}
}

// ReadFrame reads one whole, unfragmented frame and unmasks it.
func ReadFrame(r *bufio.Reader) (byte, []byte, error) {
	head := make([]byte, 2)
	if _, err := io.ReadFull(r, head); err != nil {
		return 0, nil, err
	}
	length := uint64(head[1] & 0x7f)
	switch length {
	case 126:
		ext := make([]byte, 2)
		if _, err := io.ReadFull(r, ext); err != nil {
			return 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext))
	case 127:
		ext := make([]byte, 8)
		if _, err := io.ReadFull(r, ext); err != nil {
			return 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext)
	}
	var key []byte
	if head[1]&0x80 != 0 {
		key = make([]byte, 4)
		if _, err := io.ReadFull(r, key); err != nil {
			return 0, nil, err
		}
	}
	payload := make([]byte, length)
	if _, err := io.ReadFull(r, payload); err != nil {
		return 0, nil, err
	}
	for i := range payload {
		if key != nil {
			payload[i] ^= key[i%4]
		}
	}
	return head[0] & 0x0f, payload, nil
}

// WriteFrame writes one final frame, masked when the writer is a client.
func WriteFrame(w io.Writer, opcode byte, payload []byte, masked bool) error {
	frame := []byte{0x80 | opcode}
	maskBit := byte(0)
	if masked {
		maskBit = 0x80
	}
	switch {
	case len(payload) < 126:
		frame = append(frame, maskBit|byte(len(payload)))
	case len(payload) <= 0xffff:
		frame = append(frame, maskBit|126, byte(len(payload)>>8), byte(len(payload)))
	default:
		frame = append(frame, maskBit|127)
		frame = binary.BigEndian.AppendUint64(frame, uint64(len(payload)))
	}
	body := append([]byte{}, payload...)
	if masked {
		key := make([]byte, 4)
		rand.Read(key)
		frame = append(frame, key...)
		for i := range body {
			body[i] ^= key[i%4]
		}
	}
	_, err := w.Write(append(frame, body...))
	return err
}

// WSClient is a minimal WebSocket client.
type WSClient struct {
	Conn   net.Conn
	Reader *bufio.Reader
}

// DialWebSocket opens a WebSocket to http://address/path.
func DialWebSocket(ctx context.Context, address, path string) (*WSClient, error) {
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", address)
	if err != nil {
		return nil, err
	}
	raw := make([]byte, 16)
	rand.Read(raw)
	key := base64.StdEncoding.EncodeToString(raw)
	fmt.Fprintf(conn, "GET %s HTTP/1.1\r\nHost: %s\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: %s\r\nSec-WebSocket-Version: 13\r\n\r\n",
		path, address, key)
	reader := bufio.NewReader(conn)
	res, err := http.ReadResponse(reader, nil)
	if err != nil {
		conn.Close()
		return nil, err
	}
	if res.StatusCode != http.StatusSwitchingProtocols || res.Header.Get("Sec-WebSocket-Accept") != acceptKey(key) {
		conn.Close()
		return nil, fmt.Errorf("upgrade refused: %s", res.Status)
	}
	return &WSClient{Conn: conn, Reader: reader}, nil
}

// Send sends one text message.
func (c *WSClient) Send(text string) error { return WriteFrame(c.Conn, 0x1, []byte(text), true) }

// Next reads the next text message, or the close code when the server closed.
func (c *WSClient) Next(timeout time.Duration) (string, int, error) {
	c.Conn.SetReadDeadline(time.Now().Add(timeout))
	opcode, payload, err := ReadFrame(c.Reader)
	if err != nil {
		return "", 0, err
	}
	if opcode == 0x8 {
		code := 1005
		if len(payload) >= 2 {
			code = int(binary.BigEndian.Uint16(payload))
		}
		WriteFrame(c.Conn, 0x8, payload, true)
		return "", code, nil
	}
	return string(payload), 0, nil
}

// Get asks address for path with a client of its own and returns the status, the reason header
// and the body.
func Get(client *http.Client, url string) (int, string, string, error) {
	return Do(client, http.MethodGet, url)
}

// Do sends one request without a body. A POST is not retried by the Go client when a kept-alive
// connection breaks, so a load of POSTs sees every failure the switch causes.
func Do(client *http.Client, method, url string) (int, string, string, error) {
	req, err := http.NewRequest(method, url, nil)
	if err != nil {
		return 0, "", "", err
	}
	res, err := client.Do(req)
	if err != nil {
		return 0, "", "", err
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	return res.StatusCode, res.Header.Get("X-Switch-Reason"), strings.TrimSpace(string(body)), err
}

// ErrStop ends a Load loop.
var ErrStop = errors.New("stop")

// Load runs workers clients that POST to url in a loop until stop is closed, and counts outcomes.
type Load struct {
	OK      atomic.Int64
	Bad     atomic.Int64
	mu      sync.Mutex
	Errors  map[string]int
	Served  map[string]int
	stop    chan struct{}
	once    sync.Once
	stopped sync.WaitGroup
}

// StartLoad starts the clients; they are stopped when the test ends, whether it passed or not.
func StartLoad(tb testing.TB, url string, workers int) *Load {
	l := &Load{Errors: map[string]int{}, Served: map[string]int{}, stop: make(chan struct{})}
	tb.Cleanup(l.Stop)
	transport := &http.Transport{MaxIdleConnsPerHost: workers, Proxy: nil}
	client := &http.Client{Transport: transport, Timeout: 30 * time.Second}
	for range workers {
		l.stopped.Add(1)
		go func() {
			defer l.stopped.Done()
			for {
				select {
				case <-l.stop:
					return
				default:
				}
				status, reason, body, err := Do(client, http.MethodPost, url)
				l.mu.Lock()
				switch {
				case err != nil:
					l.Bad.Add(1)
					l.Errors[err.Error()]++
				case status != http.StatusOK:
					l.Bad.Add(1)
					l.Errors[fmt.Sprintf("%d %s", status, reason)]++
				default:
					l.OK.Add(1)
					l.Served[body]++
				}
				l.mu.Unlock()
			}
		}()
	}
	return l
}

// ServedBy is how many answers name served.
func (l *Load) ServedBy(name string) int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.Served[name]
}

// Stop ends the clients and waits for them.
func (l *Load) Stop() {
	l.once.Do(func() { close(l.stop) })
	l.stopped.Wait()
}

// Summary is the counts as text.
func (l *Load) Summary() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return fmt.Sprintf("ok=%d bad=%d errors=%v served=%v", l.OK.Load(), l.Bad.Load(), l.Errors, l.Served)
}

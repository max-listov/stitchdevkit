package traffic

import (
	"bufio"
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/textproto"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// CloseGoingAway is the WebSocket close code a drain sends: the endpoint is going away.
const CloseGoingAway = 1001

const (
	opClose      = 0x8
	maxFrameHead = 14
)

// isWebSocket reports whether r asks to upgrade to a WebSocket.
func isWebSocket(r *http.Request) bool {
	return headerHasToken(r.Header, "Connection", "upgrade") &&
		strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
}

func headerHasToken(h http.Header, name, token string) bool {
	for _, value := range h.Values(name) {
		for part := range strings.SplitSeq(value, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}

var hopHeaders = []string{
	"Connection", "Keep-Alive", "Proxy-Connection", "Proxy-Authenticate",
	"Proxy-Authorization", "Te", "Trailer", "Transfer-Encoding", "Upgrade",
}

func dropHopHeaders(h http.Header) {
	for _, value := range h.Values("Connection") {
		for part := range strings.SplitSeq(value, ",") {
			if name := textproto.TrimString(part); name != "" {
				h.Del(name)
			}
		}
	}
	for _, name := range hopHeaders {
		h.Del(name)
	}
}

// serveWebSocket carries a WebSocket upgrade to the target and then relays it frame by frame,
// so a drain can end it with a close frame between frames instead of cutting the socket.
func (t *Target) serveWebSocket(w http.ResponseWriter, r *http.Request, f *flight, c *counters) {
	defer f.settled()
	backend, err := (&net.Dialer{Timeout: t.options.ConnectTimeout}).DialContext(r.Context(), "tcp", t.address)
	if err != nil {
		c.failures.Add(1)
		answerUpstream(w, err)
		return
	}
	out := r.Clone(context.WithoutCancel(r.Context()))
	out.URL = &url.URL{Path: r.URL.Path, RawPath: r.URL.RawPath, RawQuery: r.URL.RawQuery}
	out.RequestURI = ""
	out.Host = r.Host
	dropHopHeaders(out.Header)
	setForwarded(r, out.Header)
	out.Header.Set("Connection", "Upgrade")
	out.Header.Set("Upgrade", "websocket")

	if t.options.ResponseHeaderTimeout > 0 {
		_ = backend.SetDeadline(time.Now().Add(t.options.ResponseHeaderTimeout))
	}
	backendReader := bufio.NewReader(backend)
	res, err := writeAndRead(backend, backendReader, out)
	if err != nil {
		backend.Close()
		c.failures.Add(1)
		answerUpstream(w, err)
		return
	}
	_ = backend.SetDeadline(time.Time{})
	if res.StatusCode != http.StatusSwitchingProtocols {
		defer backend.Close()
		relayRefusedUpgrade(w, res, c)
		return
	}
	client, clientBuffer, err := http.NewResponseController(w).Hijack()
	if err != nil {
		backend.Close()
		c.failures.Add(1)
		answer(w, http.StatusInternalServerError, ReasonFailed, 0)
		return
	}
	_ = client.SetDeadline(time.Time{})
	// The pair is attached before the 101 is written and holds the client's write lock while it
	// is, so a close frame sent from then on follows the 101 instead of being lost or preceding it.
	pair := newWSPair(client, clientBuffer.Reader, backend, backendReader)
	pair.toClient.Lock()
	t.attach(f, pair)
	err = writeSwitching(client, res)
	pair.toClient.Unlock()
	if err != nil {
		recordObservedStatus(w, 499)
		pair.shut()
		return
	}
	recordObservedStatus(w, http.StatusSwitchingProtocols)
	pair.run()
}

func writeAndRead(conn net.Conn, reader *bufio.Reader, out *http.Request) (*http.Response, error) {
	if err := out.Write(conn); err != nil {
		return nil, err
	}
	return http.ReadResponse(reader, out)
}

func relayRefusedUpgrade(w http.ResponseWriter, res *http.Response, c *counters) {
	defer res.Body.Close()
	dropHopHeaders(res.Header)
	for name, values := range res.Header {
		w.Header()[name] = values
	}
	if res.StatusCode >= 500 {
		c.targetErrors.Add(1)
	}
	w.WriteHeader(res.StatusCode)
	_, _ = io.Copy(w, res.Body)
}

func writeSwitching(client net.Conn, res *http.Response) error {
	var head strings.Builder
	fmt.Fprintf(&head, "HTTP/1.1 101 %s\r\n", http.StatusText(http.StatusSwitchingProtocols))
	if err := res.Header.Write(&head); err != nil {
		return err
	}
	head.WriteString("\r\n")
	_, err := io.WriteString(client, head.String())
	return err
}

// wsPair relays one WebSocket between the client and the target. Each direction is copied
// whole frame by whole frame under its writer's lock, so a close frame can be placed between
// two frames without corrupting either stream.
type wsPair struct {
	client        net.Conn
	clientReader  *bufio.Reader
	backend       net.Conn
	backendReader *bufio.Reader

	toClient  sync.Mutex
	toBackend sync.Mutex
	closing   atomic.Bool
	replies   sync.WaitGroup
	done      chan struct{}
	finish    sync.Once
}

func newWSPair(client net.Conn, clientReader *bufio.Reader, backend net.Conn, backendReader *bufio.Reader) *wsPair {
	p := &wsPair{
		client: client, clientReader: clientReader,
		backend: backend, backendReader: backendReader,
		done: make(chan struct{}),
	}
	p.replies.Add(2)
	return p
}

func (p *wsPair) run() {
	var both sync.WaitGroup
	both.Add(2)
	go func() {
		defer both.Done()
		p.relay(p.clientReader, p.backend, &p.toBackend)
	}()
	go func() {
		defer both.Done()
		p.relay(p.backendReader, p.client, &p.toClient)
	}()
	both.Wait()
}

func (p *wsPair) shut() {
	p.finish.Do(func() {
		close(p.done)
		p.client.Close()
		p.backend.Close()
	})
}

// relay copies frames from src to dst until either side ends. Once closing, frames are no
// longer passed on: the relay only waits for the peer's own close frame.
func (p *wsPair) relay(src *bufio.Reader, dst net.Conn, lock *sync.Mutex) {
	defer p.shut()
	replied := false
	defer func() {
		if !replied {
			p.replies.Done()
		}
	}()
	head := make([]byte, maxFrameHead)
	for {
		n, payload, opcode, err := readFrameHead(src, head)
		if err != nil {
			return
		}
		if p.closing.Load() {
			if _, err := io.CopyN(io.Discard, src, payload); err != nil {
				return
			}
			if opcode == opClose && !replied {
				replied = true
				p.replies.Done()
			}
			continue
		}
		lock.Lock()
		_, err = dst.Write(head[:n])
		if err == nil {
			_, err = io.CopyN(dst, src, payload)
		}
		lock.Unlock()
		if err != nil {
			return
		}
	}
}

// readFrameHead reads one frame header into head and returns its length, the payload length and
// the opcode (RFC 6455 section 5.2).
func readFrameHead(src *bufio.Reader, head []byte) (int, int64, byte, error) {
	if _, err := io.ReadFull(src, head[:2]); err != nil {
		return 0, 0, 0, err
	}
	opcode := head[0] & 0x0f
	masked := head[1]&0x80 != 0
	length := int64(head[1] & 0x7f)
	n := 2
	switch length {
	case 126:
		if _, err := io.ReadFull(src, head[2:4]); err != nil {
			return 0, 0, 0, err
		}
		length = int64(binary.BigEndian.Uint16(head[2:4]))
		n = 4
	case 127:
		if _, err := io.ReadFull(src, head[2:10]); err != nil {
			return 0, 0, 0, err
		}
		raw := binary.BigEndian.Uint64(head[2:10])
		if raw>>63 != 0 {
			return 0, 0, 0, errors.New("websocket frame length out of range")
		}
		length = int64(raw)
		n = 10
	}
	if masked {
		if _, err := io.ReadFull(src, head[n:n+4]); err != nil {
			return 0, 0, 0, err
		}
		n += 4
	}
	return n, length, opcode, nil
}

// goingAway ends the WebSocket the way a server that is leaving should: a close frame 1001 to
// the client and, masked as a client must, to the target; then each side gets grace to answer
// with its own close frame before both sockets are closed.
func (p *wsPair) goingAway(grace time.Duration) {
	if !p.closing.CompareAndSwap(false, true) {
		<-p.done
		return
	}
	deadline := time.Now().Add(grace)
	_ = p.client.SetWriteDeadline(deadline)
	_ = p.backend.SetWriteDeadline(deadline)
	p.toClient.Lock()
	_, _ = p.client.Write(closeFrame(false))
	p.toClient.Unlock()
	p.toBackend.Lock()
	_, _ = p.backend.Write(closeFrame(true))
	p.toBackend.Unlock()

	answered := make(chan struct{})
	go func() {
		p.replies.Wait()
		close(answered)
	}()
	timer := time.NewTimer(grace)
	defer timer.Stop()
	select {
	case <-answered:
	case <-timer.C:
	case <-p.done:
	}
	p.shut()
}

// closeFrame is a close frame carrying code 1001, masked when it is sent toward the target.
func closeFrame(masked bool) []byte {
	payload := []byte{byte(CloseGoingAway >> 8), byte(CloseGoingAway & 0xff)}
	if !masked {
		return append([]byte{0x80 | opClose, byte(len(payload))}, payload...)
	}
	var key [4]byte
	_, _ = rand.Read(key[:])
	frame := []byte{0x80 | opClose, 0x80 | byte(len(payload)), key[0], key[1], key[2], key[3]}
	for i, b := range payload {
		frame = append(frame, b^key[i%4])
	}
	return frame
}

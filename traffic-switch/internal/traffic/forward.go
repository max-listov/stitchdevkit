package traffic

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

// ReasonHeader carries the machine reason of every answer the switch makes itself. Its body never
// names a target address.
const ReasonHeader = "X-Switch-Reason"

// Reasons the switch answers with.
const (
	ReasonNoRoute       = "no-route"
	ReasonUnreachable   = "upstream-unreachable"
	ReasonTimeout       = "upstream-timeout"
	ReasonFailed        = "upstream-failed"
	ReasonDrainDeadline = "drain-deadline"
	ReasonQueueFull     = "paused-queue-full"
	ReasonWaitExceeded  = "paused-wait-exceeded"
	ReasonShuttingDown  = "switch-shutting-down"
	// ReasonStateUnreadable answers every request while the switch has no state it can trust.
	ReasonStateUnreadable = "switch-state-unreadable"
)

// counters are a service's request counters.
type counters struct {
	requests     atomic.Uint64
	failures     atomic.Uint64
	rejected     atomic.Uint64
	targetErrors atomic.Uint64
}

func newReverseProxy(address string, transport http.RoundTripper, c *counters) *httputil.ReverseProxy {
	upstream := &url.URL{Scheme: "http", Host: address}
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(upstream)
			pr.Out.Host = pr.In.Host
			setForwarded(pr.In, pr.Out.Header)
		},
		Transport: transport,
		ModifyResponse: func(res *http.Response) error {
			if res.StatusCode >= 500 {
				c.targetErrors.Add(1)
			}
			if f, ok := res.Request.Context().Value(flightKey{}).(*flight); ok {
				body := &endableBody{ReadCloser: res.Body}
				f.body.Store(body)
				res.Body = body
			}
			return nil
		},
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			answerProxyError(w, r, err, c)
		},
		ErrorLog:   log.New(io.Discard, "", 0),
		BufferPool: copyBuffers,
	}
}

// copyBuffers lends the 32 KiB buffers ReverseProxy copies bodies through, instead of one
// allocation per request.
var copyBuffers = &bufferPool{pool: sync.Pool{New: func() any { return make([]byte, 32<<10) }}}

type bufferPool struct{ pool sync.Pool }

func (b *bufferPool) Get() []byte  { return b.pool.Get().([]byte) }
func (b *bufferPool) Put(v []byte) { b.pool.Put(v) }

// setForwarded extends the X-Forwarded headers a proxy in front already set rather than
// replacing them: the client chain grows by this hop, and the original protocol and host survive.
func setForwarded(in *http.Request, out http.Header) {
	client, _, err := net.SplitHostPort(in.RemoteAddr)
	if err != nil {
		client = in.RemoteAddr
	}
	if prior := strings.Join(in.Header.Values("X-Forwarded-For"), ", "); prior != "" {
		out.Set("X-Forwarded-For", prior+", "+client)
	} else {
		out.Set("X-Forwarded-For", client)
	}
	proto := in.Header.Get("X-Forwarded-Proto")
	if proto == "" {
		proto = "http"
		if in.TLS != nil {
			proto = "https"
		}
	}
	out.Set("X-Forwarded-Proto", proto)
	host := in.Header.Get("X-Forwarded-Host")
	if host == "" {
		host = in.Host
	}
	out.Set("X-Forwarded-Host", host)
	if forwarded := in.Header.Values("Forwarded"); len(forwarded) > 0 {
		out["Forwarded"] = forwarded
	}
}

func answerProxyError(w http.ResponseWriter, r *http.Request, err error, c *counters) {
	if errors.Is(context.Cause(r.Context()), errDrained) {
		c.failures.Add(1)
		answer(w, http.StatusServiceUnavailable, ReasonDrainDeadline, 1)
		return
	}
	if r.Context().Err() != nil && errors.Is(err, context.Canceled) {
		// The client left, or half-closed its connection, which the server reads as leaving: the
		// target's answer was abandoned, so the connection is ended without an answer rather than
		// with an empty 200 the server would otherwise write for a handler that wrote nothing.
		panic(http.ErrAbortHandler)
	}
	c.failures.Add(1)
	answerUpstream(w, err)
}

// endableBody is a target's answer that a drain can end between reads: once ended, the read the
// cancellation interrupts reports the end of the body, so a stream (SSE, chunked) gets its
// regular terminator instead of a cut connection. An answer with a declared length ended early
// still closes the connection, because its length can no longer be kept.
type endableBody struct {
	io.ReadCloser
	ended atomic.Bool
}

func (b *endableBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if err != nil && b.ended.Load() {
		return n, io.EOF
	}
	return n, err
}

// answerUpstream answers a failure to reach or hear the target: 502 when it could not be reached
// or broke off, 504 when it did not answer in time.
func answerUpstream(w http.ResponseWriter, err error) {
	var op *net.OpError
	if errors.As(err, &op) && op.Op == "dial" {
		answer(w, http.StatusBadGateway, ReasonUnreachable, 0)
		return
	}
	var timeout interface{ Timeout() bool }
	if errors.As(err, &timeout) && timeout.Timeout() {
		answer(w, http.StatusGatewayTimeout, ReasonTimeout, 0)
		return
	}
	answer(w, http.StatusBadGateway, ReasonFailed, 0)
}

// answer writes an answer of the switch itself: a status, its reason header, an optional
// Retry-After and a body that names nothing internal.
func answer(w http.ResponseWriter, status int, reason string, retryAfter int) {
	h := w.Header()
	h.Set(ReasonHeader, reason)
	h.Set("Content-Type", "text/plain; charset=utf-8")
	h.Set("Cache-Control", "no-store")
	if retryAfter > 0 {
		h.Set("Retry-After", strconv.Itoa(retryAfter))
	}
	w.WriteHeader(status)
	_, _ = io.WriteString(w, strconv.Itoa(status)+" "+http.StatusText(status)+"\n")
}

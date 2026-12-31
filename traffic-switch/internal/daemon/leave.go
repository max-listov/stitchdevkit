package daemon

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"time"
)

// closeWhenLeaving marks every answer written after the leave began with Connection: close, so a
// client on a kept-alive connection learns to open a new one (which waits in the socket's queue
// for the next process) instead of sending into a connection that is about to close.
func (p *dataPlane) closeWhenLeaving(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(&leavingWriter{ResponseWriter: w, plane: p}, r)
	})
}

type leavingWriter struct {
	http.ResponseWriter
	plane   *dataPlane
	written bool
}

func (w *leavingWriter) WriteHeader(status int) {
	if !w.written {
		w.written = true
		if w.plane.leaving.Load() {
			w.Header().Set("Connection", "close")
		}
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *leavingWriter) Write(b []byte) (int, error) {
	if !w.written {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(b)
}

// Unwrap lets http.ResponseController reach Flush and Hijack of the server's writer.
func (w *leavingWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// stop leaves without losing a request. The listener is closed first: the socket stays with
// systemd and, after a handover, with the successor, so new connections are served without a
// gap by the successor or wait in the socket's queue for the next process. Connections still
// open get the idle grace to send one more request, answered with Connection: close; then the
// idle ones are closed and the active ones get the rest of the shutdown timeout. At the deadline
// what is still running is ended in order: 503 before an answer began, the end of the stream
// after, a close frame 1001 for a WebSocket.
//
// A stop without a successor sends WebSockets their close frame at once, because a restart
// waits for this process to exit. After a handover nothing waits for it, so WebSockets and
// streams keep going until the deadline.
func (p *dataPlane) stop(public net.Listener, handedOver bool) {
	started := time.Now()
	p.leaving.Store(true)
	_ = public.Close()
	// A connection taken from the queue a moment before is not in conns until serve recorded it. Counted
	// now, it would be missed, and the process would exit and reset it under the request it carries.
	<-p.accepted
	sockets := make(chan struct{})
	if handedOver {
		close(sockets)
	} else {
		go func() {
			p.router.CloseWebSockets(p.cfg.WebSocketCloseGrace)
			close(sockets)
		}()
	}
	ticker := time.NewTicker(10 * time.Millisecond)
	for p.openConns() > 0 && time.Since(started) < p.cfg.IdleGrace {
		<-ticker.C
	}
	ticker.Stop()
	ctx, cancel := context.WithDeadline(context.Background(), started.Add(p.cfg.ShutdownTimeout))
	defer cancel()
	err := p.server.Shutdown(ctx)
	if handedOver {
		// WebSockets are not counted by Shutdown: they run to the deadline or end by themselves.
		for p.router.OpenWebSockets() > 0 && ctx.Err() == nil {
			time.Sleep(50 * time.Millisecond)
		}
		p.router.CloseWebSockets(p.cfg.WebSocketCloseGrace)
	}
	if err != nil {
		p.router.EndRequests()
		unwind, stop := context.WithTimeout(context.Background(), p.cfg.WebSocketCloseGrace+endGrace)
		defer stop()
		if err := p.server.Shutdown(unwind); err != nil {
			p.cfg.Logger.Warn("connections cut after the shutdown timeout", "event", "shutdown", "phase", "forced",
				"open", p.openConns(), "error", err.Error())
			_ = p.server.Close()
		} else {
			p.cfg.Logger.Info("requests ended at the shutdown timeout", "event", "shutdown", "phase", "ended")
		}
	}
	select {
	case <-sockets:
	case <-ctx.Done():
	}
}

// endGrace bounds how long an ended request takes to write its 503 or the end of its stream.
const endGrace = 2 * time.Second

func logRequests(log *slog.Logger, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		started := time.Now()
		recorder := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(recorder, r)
		log.Info("request", "event", "request", "method", r.Method, "host", r.Host, "path", r.URL.Path,
			"status", recorder.status, "durationMs", time.Since(started).Milliseconds())
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(status int) {
	r.status = status
	r.ResponseWriter.WriteHeader(status)
}

func (r *statusRecorder) Unwrap() http.ResponseWriter { return r.ResponseWriter }

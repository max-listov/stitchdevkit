package traffic

import (
	"net/http"
	"time"

	"trafficswitch/internal/observe"
)

// observeWriter captures HTTP status code and WebSocket 101 handshakes while preserving
// http.ResponseController.Hijack and Flush via Unwrap().
type observeWriter struct {
	http.ResponseWriter
	recorder *observe.Recorder
	started  time.Time
	service  string
	host     string
	method   string
	path     string
	reqID    string

	status   int
	written  bool
	recorded bool
}

func (w *observeWriter) WriteHeader(status int) {
	if !w.written && (status >= 200 || status == http.StatusSwitchingProtocols) {
		w.status = status
		w.written = true
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *observeWriter) Write(b []byte) (int, error) {
	if !w.written {
		w.status = http.StatusOK
		w.written = true
	}
	return w.ResponseWriter.Write(b)
}

// Unwrap lets http.ResponseController reach Flush and Hijack on the underlying writer.
func (w *observeWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w *observeWriter) recordOnce(status int) {
	if w.recorded || w.recorder == nil {
		return
	}
	w.recorded = true
	w.recorder.Record(observe.RecordInput{
		At:         time.Now(),
		Service:    w.service,
		Host:       w.host,
		Method:     w.method,
		Path:       w.path,
		Status:     status,
		DurationMs: float64(time.Since(w.started).Microseconds()) / 1000.0,
		RequestID:  w.reqID,
	})
}

func recordObservedStatus(w http.ResponseWriter, status int) {
	type statusObserver interface {
		recordOnce(status int)
	}
	type unwrapper interface {
		Unwrap() http.ResponseWriter
	}
	cur := w
	for cur != nil {
		if obs, ok := cur.(statusObserver); ok {
			obs.recordOnce(status)
			return
		}
		u, ok := cur.(unwrapper)
		if !ok {
			return
		}
		cur = u.Unwrap()
	}
}

func requestIDFromHeader(h http.Header) string {
	if id := h.Get("X-Request-Id"); id != "" {
		return id
	}
	return h.Get("X-Correlation-Id")
}

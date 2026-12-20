package observe

import (
	"crypto/rand"
	"encoding/hex"
	"strings"
	"sync"
	"time"

	"trafficswitch/internal/wire"
)

const (
	// DefaultRingCapacity bounds in-memory request events retained by one switch process.
	DefaultRingCapacity = 4096
	// DefaultQueryLimit is returned when a caller omits limit.
	DefaultQueryLimit = 100
	// MaxQueryLimit caps any single /v1/requests response.
	MaxQueryLimit = 500
)

// RecordInput carries one completed HTTP request (or WebSocket 101 handshake) to record.
type RecordInput struct {
	At         time.Time
	Service    string
	Host       string
	Method     string
	Path       string
	Status     int
	DurationMs float64
	RequestID  string
}

// RequestQuery selects a bounded slice of events from the in-memory ring.
type RequestQuery struct {
	Epoch       string
	AfterSeq    uint64
	HasAfterSeq bool
	Service     string
	Host        string
	Method      string
	StatusClass string
	PathPrefix  string
	Since       time.Time
	Limit       int
}

// Recorder holds both the bounded request ring and the 60-minute sliding L7 metrics window.
type Recorder struct {
	epoch string
	cap   int

	mu      sync.RWMutex
	entries []wire.RequestEvent
	times   []int64 // UnixNano parallel to entries for fast Since filtering without re-parsing
	nextSeq uint64
	count   int

	metrics *metricsWindow
}

// NewRecorder builds a Recorder with a fresh cryptographic epoch and preallocated ring storage.
func NewRecorder(capacity int) *Recorder {
	if capacity <= 0 {
		capacity = DefaultRingCapacity
	}
	var raw [8]byte
	_, _ = rand.Read(raw[:])
	epoch := hex.EncodeToString(raw[:])
	return &Recorder{
		epoch:   epoch,
		cap:     capacity,
		entries: make([]wire.RequestEvent, capacity),
		times:   make([]int64, capacity),
		metrics: newMetricsWindow(),
	}
}

// Epoch returns the process-unique identifier for this recorder's sequence space.
func (r *Recorder) Epoch() string { return r.epoch }

// Record appends one sanitized request event to the ring and updates the sliding L7 metrics.
func (r *Recorder) Record(in RecordInput) {
	at := in.At.UTC()
	if at.IsZero() {
		at = time.Now().UTC()
	}
	dur := roundMs(in.DurationMs)
	ev := wire.RequestEvent{
		Time:       at.Format(time.RFC3339Nano),
		Service:    in.Service,
		Host:       SanitizeHost(in.Host),
		Method:     SanitizeMethod(in.Method),
		Path:       SanitizePath(in.Path),
		Status:     in.Status,
		DurationMs: dur,
		RequestID:  SanitizeRequestID(in.RequestID),
	}

	r.mu.Lock()
	r.nextSeq++
	ev.Seq = r.nextSeq
	slot := int((ev.Seq - 1) % uint64(r.cap))
	r.entries[slot] = ev
	r.times[slot] = at.UnixNano()
	if r.count < r.cap {
		r.count++
	}
	r.metrics.addLocked(at, ev.Service, ev.Status, dur)
	r.mu.Unlock()
}

// QueryRequests returns matching events in ascending sequence order bounded by q.Limit.
func (r *Recorder) QueryRequests(q RequestQuery) wire.RequestsResponse {
	limit := q.Limit
	if limit <= 0 {
		limit = DefaultQueryLimit
	}
	if limit > MaxQueryLimit {
		limit = MaxQueryLimit
	}
	hostFilter := strings.ToLower(strings.TrimSpace(q.Host))
	methodFilter := strings.ToUpper(strings.TrimSpace(q.Method))
	sinceNano := int64(0)
	if !q.Since.IsZero() {
		sinceNano = q.Since.UTC().UnixNano()
	}

	r.mu.RLock()
	defer r.mu.RUnlock()

	latest := r.nextSeq
	earliest := uint64(0)
	if r.count > 0 {
		earliest = latest - uint64(r.count) + 1
	}

	resp := wire.RequestsResponse{
		Schema:      wire.RequestsSchema,
		Epoch:       r.epoch,
		EarliestSeq: earliest,
		LatestSeq:   latest,
		Events:      []wire.RequestEvent{},
	}

	if q.Epoch != "" && q.Epoch != r.epoch {
		resp.Gap = true
		return resp
	}
	incremental := q.HasAfterSeq || q.AfterSeq > 0
	if incremental && q.AfterSeq > latest {
		resp.Gap = true
		return resp
	}
	if r.count == 0 {
		return resp
	}

	matches := func(ev wire.RequestEvent, tsNano int64) bool {
		if q.Service != "" && ev.Service != q.Service {
			return false
		}
		if hostFilter != "" && ev.Host != hostFilter {
			return false
		}
		if methodFilter != "" && ev.Method != methodFilter {
			return false
		}
		if q.StatusClass != "" && !matchesStatusClass(ev.Status, q.StatusClass) {
			return false
		}
		if q.PathPrefix != "" && !strings.HasPrefix(ev.Path, q.PathPrefix) {
			return false
		}
		if sinceNano > 0 && tsNano < sinceNano {
			return false
		}
		return true
	}

	if incremental {
		if q.AfterSeq+1 < earliest {
			resp.Gap = true
		}
		start := q.AfterSeq + 1
		if start < earliest {
			start = earliest
		}
		for seq := start; seq <= latest; seq++ {
			slot := int((seq - 1) % uint64(r.cap))
			ev := r.entries[slot]
			if !matches(ev, r.times[slot]) {
				continue
			}
			if len(resp.Events) >= limit {
				resp.Truncated = true
				break
			}
			resp.Events = append(resp.Events, ev)
		}
		return resp
	}

	// Tail read: scan newest-to-oldest up to limit, then reverse to chronological ascending order.
	collected := make([]wire.RequestEvent, 0, min(limit, r.count))
	for seq := latest; seq >= earliest; seq-- {
		slot := int((seq - 1) % uint64(r.cap))
		ev := r.entries[slot]
		if sinceNano > 0 && r.times[slot] < sinceNano {
			break
		}
		if !matches(ev, r.times[slot]) {
			if seq == earliest {
				break
			}
			continue
		}
		if len(collected) >= limit {
			resp.Truncated = true
			break
		}
		collected = append(collected, ev)
		if seq == earliest {
			break
		}
	}
	for i, j := 0, len(collected)-1; i < j; i, j = i+1, j-1 {
		collected[i], collected[j] = collected[j], collected[i]
	}
	resp.Events = collected
	return resp
}

// SnapshotMetrics returns the sliding L7 aggregate across the trailing windowMinutes (1..60).
func (r *Recorder) SnapshotMetrics(now time.Time, windowMinutes int) wire.MetricsResponse {
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}
	if windowMinutes <= 0 {
		windowMinutes = metricsBucketCount
	}
	if windowMinutes > metricsBucketCount {
		windowMinutes = metricsBucketCount
	}

	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.metrics.snapshotLocked(r.epoch, now, windowMinutes)
}

func matchesStatusClass(status int, class string) bool {
	switch class {
	case "2xx":
		return status >= 200 && status < 300
	case "3xx":
		return status >= 300 && status < 400
	case "4xx":
		return status >= 400 && status < 500
	case "5xx":
		return status >= 500 && status < 600
	default:
		return false
	}
}

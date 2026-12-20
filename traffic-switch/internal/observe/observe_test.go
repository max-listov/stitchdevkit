package observe

import (
	"fmt"
	"sync"
	"testing"
	"time"
)

func TestSanitizeStripsSecretsAndControlBytes(t *testing.T) {
	if got := SanitizePath("/api/callback?token=secret-123&code=abc#frag"); got != "/api/callback" {
		t.Fatalf("SanitizePath leaked query/fragment: %q", got)
	}
	if got := SanitizePath("/ok\r\nX-Injected: bad"); got != "/okX-Injected: bad" {
		t.Fatalf("SanitizePath kept control bytes: %q", got)
	}
	if got := SanitizeHost("Example.COM:443."); got != "example.com" {
		t.Fatalf("SanitizeHost = %q", got)
	}
	if got := SanitizeRequestID("req-123_abc:4.5"); got != "req-123_abc:4.5" {
		t.Fatalf("SanitizeRequestID valid = %q", got)
	}
	if got := SanitizeRequestID("bad value with space"); got != "" {
		t.Fatalf("SanitizeRequestID accepted space: %q", got)
	}
	if got := SanitizeRequestID("Bearer secret-jwt-token"); got != "" {
		t.Fatalf("SanitizeRequestID accepted bearer header: %q", got)
	}
}

func TestRingCursorWrapGapAndFilters(t *testing.T) {
	rec := NewRecorder(8)
	base := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)

	for i := 1; i <= 12; i++ {
		svc := "api"
		status := 200
		if i%3 == 0 {
			svc = "web"
			status = 502
		}
		rec.Record(RecordInput{
			At:         base.Add(time.Duration(i) * time.Second),
			Service:    svc,
			Host:       svc + ".example.com:443",
			Method:     "get",
			Path:       fmt.Sprintf("/items/%d?token=topsecret", i),
			Status:     status,
			DurationMs: float64(i) * 1.5,
			RequestID:  fmt.Sprintf("req-%d", i),
		})
	}

	// Ring capacity 8 retains seq 5..12
	tail := rec.QueryRequests(RequestQuery{Limit: 10})
	if tail.EarliestSeq != 5 || tail.LatestSeq != 12 || len(tail.Events) != 8 {
		t.Fatalf("unexpected ring bounds: earliest=%d latest=%d len=%d", tail.EarliestSeq, tail.LatestSeq, len(tail.Events))
	}
	for _, ev := range tail.Events {
		if ev.Path == "" || ev.Path[len(ev.Path)-1] == 't' {
			t.Fatalf("query string leaked into path: %q", ev.Path)
		}
	}

	// Cursor from before ring eviction reports gap=true
	evicted := rec.QueryRequests(RequestQuery{Epoch: rec.Epoch(), AfterSeq: 2, Limit: 10})
	if !evicted.Gap || len(evicted.Events) != 8 {
		t.Fatalf("expected gap=true and 8 events after eviction, got gap=%v len=%d", evicted.Gap, len(evicted.Events))
	}

	// Mismatched epoch (handover/restart) reports gap=true and empty events
	wrongEpoch := rec.QueryRequests(RequestQuery{Epoch: "deadbeef00000000", AfterSeq: 10, Limit: 10})
	if !wrongEpoch.Gap || len(wrongEpoch.Events) != 0 {
		t.Fatalf("expected gap=true and 0 events on epoch mismatch, got gap=%v len=%d", wrongEpoch.Gap, len(wrongEpoch.Events))
	}

	// Incremental cursor read + statusClass filter
	inc := rec.QueryRequests(RequestQuery{Epoch: rec.Epoch(), AfterSeq: 6, HasAfterSeq: true, StatusClass: "5xx", Limit: 10})
	if inc.Gap || len(inc.Events) != 2 || inc.Events[0].Seq != 9 || inc.Events[1].Seq != 12 {
		t.Fatalf("unexpected 5xx incremental slice: %+v", inc)
	}

	// Incremental cursor from afterSeq=0 reads forward (not tail) and sets gap when earliest > 1
	fromZero := rec.QueryRequests(RequestQuery{Epoch: rec.Epoch(), AfterSeq: 0, HasAfterSeq: true, Limit: 3})
	if !fromZero.Gap || !fromZero.Truncated || len(fromZero.Events) != 3 || fromZero.Events[0].Seq != 5 || fromZero.Events[2].Seq != 7 {
		t.Fatalf("expected forward gap+truncated from seq 5..7 on wrapped ring, got %+v", fromZero)
	}

	// Non-wrapped ring: afterSeq=0 reads forward from seq 1..3 with gap=false, truncated=true
	fresh := NewRecorder(32)
	for i := 1; i <= 10; i++ {
		fresh.Record(RecordInput{
			At:         base.Add(time.Duration(i) * time.Second),
			Service:    fmt.Sprintf("svc-%d", i%2),
			Host:       fmt.Sprintf("h%d.example.com", i%2),
			Method:     []string{"GET", "POST"}[i%2],
			Path:       fmt.Sprintf("/api/%d", i),
			Status:     200,
			DurationMs: 2,
		})
	}
	page1 := fresh.QueryRequests(RequestQuery{Epoch: fresh.Epoch(), AfterSeq: 0, HasAfterSeq: true, Limit: 3})
	if page1.Gap || !page1.Truncated || len(page1.Events) != 3 || page1.Events[0].Seq != 1 || page1.Events[2].Seq != 3 {
		t.Fatalf("afterSeq=0 must paginate forward 1..3, got %+v", page1)
	}
	// Filters: Service, Host, Method, PathPrefix, Since
	filtered := fresh.QueryRequests(RequestQuery{
		Service:    "svc-1",
		Host:       "h1.example.com",
		Method:     "POST",
		PathPrefix: "/api/9",
		Since:      base.Add(8 * time.Second),
		Limit:      10,
	})
	if len(filtered.Events) != 1 || filtered.Events[0].Seq != 9 {
		t.Fatalf("expected only seq 9 matching combined filters, got %+v", filtered)
	}
	// Empty ring with future afterSeq reports gap=true
	emptyRec := NewRecorder(8)
	future := emptyRec.QueryRequests(RequestQuery{AfterSeq: 5, HasAfterSeq: true, Limit: 5})
	if !future.Gap || len(future.Events) != 0 {
		t.Fatalf("expected gap=true on empty ring with future afterSeq, got %+v", future)
	}
}

func TestMetricsSlidingWindowQuantilesAndCardinalityCap(t *testing.T) {
	rec := NewRecorder(128)
	base := time.Date(2026, 12, 19, 12, 0, 10, 0, time.UTC)

	// Record 100 samples in minute 0 and 100 samples in minute 1
	for i := 1; i <= 100; i++ {
		status := 200
		if i > 90 {
			status = 500
		} else if i > 80 {
			status = 404
		}
		rec.Record(RecordInput{
			At:         base,
			Service:    "shop-api",
			Host:       "api.example.com",
			Method:     "GET",
			Path:       "/v1/items",
			Status:     status,
			DurationMs: float64(i),
		})
	}
	for i := 0; i < maxServicesPerBucket+20; i++ {
		rec.Record(RecordInput{
			At:         base.Add(time.Minute),
			Service:    fmt.Sprintf("svc-%03d", i),
			Host:       "x.example.com",
			Method:     "GET",
			Path:       "/",
			Status:     200,
			DurationMs: 5,
		})
	}

	snap := rec.SnapshotMetrics(base.Add(time.Minute), 5)
	if snap.WindowSec != 300 {
		t.Fatalf("WindowSec = %d, want 300", snap.WindowSec)
	}
	if snap.Summary.Counts.Total != uint64(100+maxServicesPerBucket+20) {
		t.Fatalf("total count mismatch: %+v", snap.Summary.Counts)
	}
	if len(snap.Buckets) != 2 {
		t.Fatalf("expected 2 non-empty minute buckets, got %d", len(snap.Buckets))
	}
	b0 := snap.Buckets[0]
	if b0.Counts.S2xx != 80 || b0.Counts.S4xx != 10 || b0.Counts.S5xx != 10 {
		t.Fatalf("unexpected status breakdown: %+v", b0.Counts)
	}
	if b0.LatencyMs.P50 == nil || *b0.LatencyMs.P50 != 50 || *b0.LatencyMs.P75 != 75 || *b0.LatencyMs.P95 != 95 {
		t.Fatalf("unexpected quantiles for 1..100: p50=%v p75=%v p95=%v", b0.LatencyMs.P50, b0.LatencyMs.P75, b0.LatencyMs.P95)
	}
	// Bucket 1 service map capped at maxServicesPerBucket (+ 1 from bucket 0 = maxServicesPerBucket+1)
	if len(snap.Services) > maxServicesPerBucket+1 {
		t.Fatalf("service cardinality cap violated: %d", len(snap.Services))
	}

	// Empty window returns nil quantiles (never fabricated 0)
	empty := rec.SnapshotMetrics(base.Add(2*time.Hour), 5)
	if empty.Summary.Counts.Total != 0 || empty.Summary.LatencyMs.P50 != nil {
		t.Fatalf("expected empty summary with nil quantiles, got %+v", empty.Summary)
	}
}

func TestRecorderConcurrentRace(t *testing.T) {
	rec := NewRecorder(256)
	var wg sync.WaitGroup
	for g := range 8 {
		wg.Add(1)
		go func(worker int) {
			defer wg.Done()
			for i := range 200 {
				rec.Record(RecordInput{
					At:         time.Now(),
					Service:    fmt.Sprintf("svc-%d", worker),
					Host:       "race.example.com",
					Method:     "GET",
					Path:       fmt.Sprintf("/p/%d?secret=1", i),
					Status:     200 + (i%4)*100,
					DurationMs: float64(i % 50),
					RequestID:  fmt.Sprintf("r-%d-%d", worker, i),
				})
				if i%25 == 0 {
					_ = rec.QueryRequests(RequestQuery{Limit: 20})
					_ = rec.SnapshotMetrics(time.Now(), 5)
				}
			}
		}(g)
	}
	wg.Wait()
}

func BenchmarkRecord(b *testing.B) {
	rec := NewRecorder(DefaultRingCapacity)
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	in := RecordInput{
		At:         now,
		Service:    "shop-api",
		Host:       "api.example.com:443",
		Method:     "GET",
		Path:       "/v1/orders/123?token=secret",
		Status:     200,
		DurationMs: 4.25,
		RequestID:  "req-abc-123",
	}
	b.ReportAllocs()
	for b.Loop() {
		rec.Record(in)
	}
}

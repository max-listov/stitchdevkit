package observe

import (
	"math"
	"slices"
	"strings"
	"time"

	"trafficswitch/internal/wire"
)

const (
	metricsBucketCount          = 60
	nodeReservoirCap            = 256
	serviceReservoirCap         = 128
	maxServicesPerBucket        = 256
	initialPrngSeed      uint64 = 0x9e3779b97f4a7c15
)

type latencyReservoir struct {
	samples []float64
	cap     int
	seen    uint64
	rng     uint64
}

func newLatencyReservoir(cap int, seed uint64) latencyReservoir {
	if seed == 0 {
		seed = initialPrngSeed
	}
	return latencyReservoir{
		samples: make([]float64, 0, cap),
		cap:     cap,
		rng:     seed,
	}
}

func (l *latencyReservoir) reset(seed uint64) {
	l.samples = l.samples[:0]
	l.seen = 0
	if seed != 0 {
		l.rng = seed
	}
}

// add implements Vitter's Algorithm R uniform reservoir sampling without allocations.
func (l *latencyReservoir) add(ms float64) {
	l.seen++
	if len(l.samples) < l.cap {
		l.samples = append(l.samples, ms)
		return
	}
	// xorshift64*
	x := l.rng
	x ^= x >> 12
	x ^= x << 25
	x ^= x >> 27
	l.rng = x
	idx := (x * 0x2545F4914F6CDD1D) % l.seen
	if idx < uint64(l.cap) {
		l.samples[idx] = ms
	}
}

type serviceBucket struct {
	counts    wire.StatusCounts
	reservoir latencyReservoir
}

type minuteBucket struct {
	minuteEpoch int64
	counts      wire.StatusCounts
	reservoir   latencyReservoir
	services    map[string]*serviceBucket
}

type metricsWindow struct {
	buckets [metricsBucketCount]minuteBucket
}

func newMetricsWindow() *metricsWindow {
	w := &metricsWindow{}
	for i := range w.buckets {
		w.buckets[i] = minuteBucket{
			minuteEpoch: -1,
			reservoir:   newLatencyReservoir(nodeReservoirCap, initialPrngSeed+uint64(i)*131),
			services:    make(map[string]*serviceBucket),
		}
	}
	return w
}

func addStatus(c *wire.StatusCounts, status int) {
	c.Total++
	switch {
	case status >= 200 && status < 300:
		c.S2xx++
	case status >= 300 && status < 400:
		c.S3xx++
	case status >= 400 && status < 500:
		c.S4xx++
	case status >= 500 && status < 600:
		c.S5xx++
	default:
		c.Other++
	}
}

func mergeCounts(dst *wire.StatusCounts, src wire.StatusCounts) {
	dst.Total += src.Total
	dst.S2xx += src.S2xx
	dst.S3xx += src.S3xx
	dst.S4xx += src.S4xx
	dst.S5xx += src.S5xx
	dst.Other += src.Other
}

func (w *metricsWindow) addLocked(at time.Time, service string, status int, durationMs float64) {
	minute := at.Unix() / 60
	slot := int(minute % metricsBucketCount)
	if slot < 0 {
		slot += metricsBucketCount
	}
	b := &w.buckets[slot]
	if b.minuteEpoch != minute {
		b.minuteEpoch = minute
		b.counts = wire.StatusCounts{}
		b.reservoir.reset(initialPrngSeed ^ uint64(minute))
		clear(b.services)
	}
	addStatus(&b.counts, status)
	b.reservoir.add(durationMs)

	if service == "" {
		return
	}
	sb := b.services[service]
	if sb == nil {
		if len(b.services) >= maxServicesPerBucket {
			return
		}
		sb = &serviceBucket{
			reservoir: newLatencyReservoir(serviceReservoirCap, initialPrngSeed^uint64(minute)^uint64(len(b.services)+1)),
		}
		b.services[service] = sb
	}
	addStatus(&sb.counts, status)
	sb.reservoir.add(durationMs)
}

type serviceAccum struct {
	counts  wire.StatusCounts
	samples []float64
}

func (w *metricsWindow) snapshotLocked(epoch string, now time.Time, windowMinutes int) wire.MetricsResponse {
	nowMinute := now.Unix() / 60
	startMinute := nowMinute - int64(windowMinutes) + 1
	windowSec := windowMinutes * 60

	var totalCounts wire.StatusCounts
	totalSamples := make([]float64, 0, nodeReservoirCap*4)
	bucketsOut := make([]wire.MetricsBucket, 0, windowMinutes)
	perService := make(map[string]*serviceAccum)

	for m := startMinute; m <= nowMinute; m++ {
		slot := int(m % metricsBucketCount)
		if slot < 0 {
			slot += metricsBucketCount
		}
		b := &w.buckets[slot]
		if b.minuteEpoch != m || b.counts.Total == 0 {
			continue
		}
		mergeCounts(&totalCounts, b.counts)
		totalSamples = append(totalSamples, b.reservoir.samples...)
		bucketsOut = append(bucketsOut, wire.MetricsBucket{
			Start:     time.Unix(m*60, 0).UTC().Format(time.RFC3339),
			Counts:    b.counts,
			RPS:       roundRate(float64(b.counts.Total) / 60.0),
			LatencyMs: computeQuantiles(b.reservoir.samples),
		})
		for name, sb := range b.services {
			acc := perService[name]
			if acc == nil {
				acc = &serviceAccum{samples: make([]float64, 0, serviceReservoirCap*2)}
				perService[name] = acc
			}
			mergeCounts(&acc.counts, sb.counts)
			acc.samples = append(acc.samples, sb.reservoir.samples...)
		}
	}

	servicesOut := make([]wire.ServiceMetrics, 0, len(perService))
	for name, acc := range perService {
		servicesOut = append(servicesOut, wire.ServiceMetrics{
			Service:   name,
			Counts:    acc.counts,
			RPS:       roundRate(float64(acc.counts.Total) / float64(windowSec)),
			ErrorRate: errorRateOf(acc.counts),
			LatencyMs: computeQuantiles(acc.samples),
		})
	}
	slices.SortFunc(servicesOut, func(a, b wire.ServiceMetrics) int {
		return strings.Compare(a.Service, b.Service)
	})

	return wire.MetricsResponse{
		Schema:     wire.MetricsSchema,
		Epoch:      epoch,
		CapturedAt: now.Format(time.RFC3339Nano),
		WindowSec:  windowSec,
		Summary: wire.MetricsSummary{
			Counts:    totalCounts,
			RPS:       roundRate(float64(totalCounts.Total) / float64(windowSec)),
			ErrorRate: errorRateOf(totalCounts),
			LatencyMs: computeQuantiles(totalSamples),
		},
		Buckets:  bucketsOut,
		Services: servicesOut,
	}
}

func computeQuantiles(samples []float64) wire.LatencyQuantiles {
	if len(samples) == 0 {
		return wire.LatencyQuantiles{}
	}
	sorted := make([]float64, len(samples))
	copy(sorted, samples)
	slices.Sort(sorted)
	p50 := percentile(sorted, 0.50)
	p75 := percentile(sorted, 0.75)
	p95 := percentile(sorted, 0.95)
	return wire.LatencyQuantiles{P50: &p50, P75: &p75, P95: &p95}
}

func percentile(sorted []float64, p float64) float64 {
	idx := int(math.Ceil(p*float64(len(sorted)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(sorted) {
		idx = len(sorted) - 1
	}
	return roundMs(sorted[idx])
}

func roundRate(v float64) float64 {
	if v <= 0 || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return math.Round(v*10000) / 10000
}

func errorRateOf(c wire.StatusCounts) float64 {
	if c.Total == 0 {
		return 0
	}
	return roundRate(float64(c.S5xx) / float64(c.Total))
}

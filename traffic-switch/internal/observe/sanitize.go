// Package observe records bounded, secret-free L7 HTTP request events and sliding 1-minute
// throughput, status-class, and latency-quantile aggregates inside the switch process.
package observe

import (
	"math"
	"net"
	"strings"
)

const (
	maxHostLen      = 253
	maxPathLen      = 256
	maxMethodLen    = 16
	maxRequestIDLen = 128
)

// SanitizeHost extracts a lowercase hostname without port or control characters.
func SanitizeHost(raw string) string {
	host := strings.TrimSpace(raw)
	if h, _, err := net.SplitHostPort(host); err == nil {
		host = h
	}
	host = strings.TrimSuffix(strings.ToLower(host), ".")
	return stripControlAndClamp(host, maxHostLen)
}

// SanitizePath strips any query string or fragment defensively, removes control bytes, and bounds length.
func SanitizePath(raw string) string {
	if idx := strings.IndexAny(raw, "?#"); idx >= 0 {
		raw = raw[:idx]
	}
	clean := stripControlAndClamp(raw, maxPathLen)
	if clean == "" {
		return "/"
	}
	return clean
}

// SanitizeMethod keeps uppercase ASCII method tokens up to maxMethodLen bytes.
func SanitizeMethod(raw string) string {
	var b strings.Builder
	b.Grow(min(len(raw), maxMethodLen))
	for i := 0; i < len(raw) && b.Len() < maxMethodLen; i++ {
		c := raw[i]
		if c >= 'a' && c <= 'z' {
			c -= 'a' - 'A'
		}
		if (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			b.WriteByte(c)
		}
	}
	if b.Len() == 0 {
		return "UNKNOWN"
	}
	return b.String()
}

// SanitizeRequestID returns raw only if it strictly matches ^[A-Za-z0-9._:-]{1,128}$, else "".
func SanitizeRequestID(raw string) string {
	s := strings.TrimSpace(raw)
	if len(s) == 0 || len(s) > maxRequestIDLen {
		return ""
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		ok := (c >= 'A' && c <= 'Z') ||
			(c >= 'a' && c <= 'z') ||
			(c >= '0' && c <= '9') ||
			c == '.' || c == '_' || c == ':' || c == '-'
		if !ok {
			return ""
		}
	}
	return s
}

func stripControlAndClamp(s string, maxLen int) string {
	var b strings.Builder
	limit := min(len(s), maxLen)
	b.Grow(limit)
	for i := 0; i < len(s) && b.Len() < maxLen; i++ {
		c := s[i]
		if c < 0x20 || c == 0x7f {
			continue
		}
		b.WriteByte(c)
	}
	return b.String()
}

func roundMs(ms float64) float64 {
	if ms < 0 || math.IsNaN(ms) || math.IsInf(ms, 0) {
		return 0
	}
	return math.Round(ms*1000) / 1000
}

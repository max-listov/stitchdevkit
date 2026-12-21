package traffic

import (
	"net"
	"regexp"
	"strconv"
	"strings"
	"time"

	"trafficswitch/internal/wire"
)

// Defaults for a field the caller left at zero.
const (
	DefaultHealthPath           = "/"
	DefaultHealthTimeout        = 30 * time.Second
	DefaultHealthInterval       = 250 * time.Millisecond
	DefaultHealthRequestTimeout = 2 * time.Second
	DefaultDrainTimeout         = 30 * time.Second
	DefaultPauseWait            = 30 * time.Second
	DefaultPauseMaxQueued       = 1024
	DefaultMaxPause             = 2 * time.Minute
	DefaultMaxConnections       = 256
	maxMaxConnections           = 65535
)

var (
	serviceName = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}$`)
	ownerPart   = regexp.MustCompile(`^[a-z0-9-]+$`)
)

// Health is a normalized health check.
type Health struct {
	Path           string
	Timeout        time.Duration
	Interval       time.Duration
	RequestTimeout time.Duration
}

// Wire is the health check as the contract states it.
func (h Health) Wire() wire.HealthCheck {
	return wire.HealthCheck{
		Path:             h.Path,
		TimeoutMs:        h.Timeout.Milliseconds(),
		IntervalMs:       h.Interval.Milliseconds(),
		RequestTimeoutMs: h.RequestTimeout.Milliseconds(),
	}
}

// Deploy is a normalized deploy request.
type Deploy struct {
	Target string
	Hosts  []string
	Prefix string
	Health Health
	Drain  time.Duration
	// MaxConns bounds the connections to the target at once.
	MaxConns int
	Owner    *wire.ServiceOwner
}

// PauseOptions is a normalized pause request.
type PauseOptions struct {
	Drain     time.Duration
	Wait      time.Duration
	MaxQueued int
	MaxPause  time.Duration
}

func checkName(name string) error {
	if !serviceName.MatchString(name) {
		return invalid("service name %q must match %s", name, serviceName.String())
	}
	return nil
}

// NormalizeOwner validates optional deployment ownership metadata.
func NormalizeOwner(owner *wire.ServiceOwner) (*wire.ServiceOwner, error) {
	if owner == nil {
		return nil, nil
	}
	if !ownerPart.MatchString(owner.ProjectID) {
		return nil, invalid("owner.projectId %q must match %s", owner.ProjectID, ownerPart.String())
	}
	if !ownerPart.MatchString(owner.DeploymentID) {
		return nil, invalid("owner.deploymentId %q must match %s", owner.DeploymentID, ownerPart.String())
	}
	if !ownerPart.MatchString(owner.Environment) {
		return nil, invalid("owner.environment %q must match %s", owner.Environment, ownerPart.String())
	}
	return &wire.ServiceOwner{
		ProjectID:    owner.ProjectID,
		DeploymentID: owner.DeploymentID,
		Environment:  owner.Environment,
	}, nil
}

func millis(field string, value int64, fallback time.Duration) (time.Duration, error) {
	if value < 0 {
		return 0, invalid("%s must not be negative, got %d", field, value)
	}
	if value == 0 {
		return fallback, nil
	}
	return time.Duration(value) * time.Millisecond, nil
}

// NormalizeHealth fills defaults and refuses a malformed health check.
func NormalizeHealth(h wire.HealthCheck) (Health, error) {
	path := h.Path
	if path == "" {
		path = DefaultHealthPath
	}
	if !strings.HasPrefix(path, "/") {
		return Health{}, invalid("health.path must start with /, got %q", h.Path)
	}
	timeout, err := millis("health.timeoutMs", h.TimeoutMs, DefaultHealthTimeout)
	if err != nil {
		return Health{}, err
	}
	interval, err := millis("health.intervalMs", h.IntervalMs, DefaultHealthInterval)
	if err != nil {
		return Health{}, err
	}
	request, err := millis("health.requestTimeoutMs", h.RequestTimeoutMs, DefaultHealthRequestTimeout)
	if err != nil {
		return Health{}, err
	}
	return Health{Path: path, Timeout: timeout, Interval: interval, RequestTimeout: request}, nil
}

func normalizeTarget(target string) (string, error) {
	host, port, err := net.SplitHostPort(target)
	if err != nil || host == "" {
		return "", invalid("target must be host:port, got %q", target)
	}
	number, err := strconv.Atoi(port)
	if err != nil || number < 1 || number > 65535 {
		return "", invalid("target port must be 1-65535, got %q", port)
	}
	return net.JoinHostPort(strings.ToLower(host), port), nil
}

func normalizeHosts(hosts []string) ([]string, error) {
	seen := map[string]bool{}
	out := []string{}
	for _, raw := range hosts {
		host := strings.ToLower(strings.TrimSpace(raw))
		if host == "" || strings.ContainsAny(host, "/ :") {
			return nil, invalid("host %q must be a bare host name without port or path", raw)
		}
		if !seen[host] {
			seen[host] = true
			out = append(out, host)
		}
	}
	return out, nil
}

func normalizePrefix(prefix string) (string, error) {
	if prefix == "" {
		return "/", nil
	}
	if !strings.HasPrefix(prefix, "/") || strings.ContainsAny(prefix, "?#") {
		return "", invalid("pathPrefix must start with / and hold no query, got %q", prefix)
	}
	if len(prefix) > 1 {
		prefix = strings.TrimSuffix(prefix, "/")
	}
	return prefix, nil
}

// NormalizeDeploy fills defaults and refuses a malformed deploy.
func NormalizeDeploy(name string, req wire.DeployRequest) (Deploy, error) {
	if err := checkName(name); err != nil {
		return Deploy{}, err
	}
	target, err := normalizeTarget(req.Target)
	if err != nil {
		return Deploy{}, err
	}
	hosts, err := normalizeHosts(req.Hosts)
	if err != nil {
		return Deploy{}, err
	}
	prefix, err := normalizePrefix(req.PathPrefix)
	if err != nil {
		return Deploy{}, err
	}
	health, err := NormalizeHealth(req.Health)
	if err != nil {
		return Deploy{}, err
	}
	drain, err := millis("drainTimeoutMs", req.DrainTimeoutMs, DefaultDrainTimeout)
	if err != nil {
		return Deploy{}, err
	}
	conns, err := normalizeMaxConnections(req.MaxConnections)
	if err != nil {
		return Deploy{}, err
	}
	owner, err := NormalizeOwner(req.Owner)
	if err != nil {
		return Deploy{}, err
	}
	return Deploy{Target: target, Hosts: hosts, Prefix: prefix, Health: health, Drain: drain, MaxConns: conns, Owner: owner}, nil
}

func normalizeMaxConnections(n int) (int, error) {
	if n < 0 || n > maxMaxConnections {
		return 0, invalid("maxConnections must be between 1 and %d, or 0 for %d; got %d", maxMaxConnections, DefaultMaxConnections, n)
	}
	if n == 0 {
		return DefaultMaxConnections, nil
	}
	return n, nil
}

// NormalizePause fills defaults and refuses a malformed pause.
func NormalizePause(req wire.PauseRequest) (PauseOptions, error) {
	drain, err := millis("drainTimeoutMs", req.DrainTimeoutMs, DefaultDrainTimeout)
	if err != nil {
		return PauseOptions{}, err
	}
	wait, err := millis("waitTimeoutMs", req.WaitTimeoutMs, DefaultPauseWait)
	if err != nil {
		return PauseOptions{}, err
	}
	maxPause, err := millis("maxPauseMs", req.MaxPauseMs, DefaultMaxPause)
	if err != nil {
		return PauseOptions{}, err
	}
	if req.MaxQueued < 0 {
		return PauseOptions{}, invalid("maxQueued must not be negative, got %d", req.MaxQueued)
	}
	queued := req.MaxQueued
	if queued == 0 {
		queued = DefaultPauseMaxQueued
	}
	return PauseOptions{Drain: drain, Wait: wait, MaxQueued: queued, MaxPause: maxPause}, nil
}

// NormalizeDrain reads a drain budget with its default.
func NormalizeDrain(ms int64) (time.Duration, error) {
	return millis("drainTimeoutMs", ms, DefaultDrainTimeout)
}

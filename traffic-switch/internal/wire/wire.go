// Package wire holds the typed, versioned control contract of the traffic switch: the request
// bodies its control socket accepts, the results it returns, the status snapshot and the error
// body. Every response names its schema, so a reader can refuse a shape it does not know.
package wire

// The schema names. A change to a shape is a new version, never a silent edit of an old one.
const (
	StatusSchema   = "traffic-switch-status/v1"
	ResultSchema   = "traffic-switch-result/v1"
	ErrorSchema    = "traffic-switch-error/v1"
	RequestsSchema = "traffic-switch-requests/v1"
	MetricsSchema  = "traffic-switch-metrics/v1"
)

// ServiceOwner identifies the deployment that owns a switch service.
type ServiceOwner struct {
	ProjectID    string `json:"projectId"`
	DeploymentID string `json:"deploymentId"`
	Environment  string `json:"environment"`
}

// HealthCheck says how a candidate proves it is ready: a GET on Path that answers 2xx.
// TimeoutMs is the whole budget, IntervalMs the pause between attempts and RequestTimeoutMs
// the bound of one attempt. Zero takes the default.
type HealthCheck struct {
	Path             string `json:"path"`
	TimeoutMs        int64  `json:"timeoutMs"`
	IntervalMs       int64  `json:"intervalMs"`
	RequestTimeoutMs int64  `json:"requestTimeoutMs"`
}

// DeployRequest routes a service to Target once the target is healthy. Hosts empty means any
// host; PathPrefix empty means "/". The previous target keeps the requests it already has for
// at most DrainTimeoutMs. MaxConnections bounds the connections the switch opens to the target
// at once; requests beyond it wait for a connection, so a released pause queue reaches the target
// at that width. Zero takes the default.
type DeployRequest struct {
	Target         string        `json:"target"`
	Hosts          []string      `json:"hosts"`
	PathPrefix     string        `json:"pathPrefix"`
	Health         HealthCheck   `json:"health"`
	DrainTimeoutMs int64         `json:"drainTimeoutMs"`
	MaxConnections int           `json:"maxConnections"`
	Owner          *ServiceOwner `json:"owner,omitempty"`
}

// RouteRecord is one service of a whole desired state: what a deploy declares, without a health
// check, because the caller asserts its targets are the ones serving.
type RouteRecord struct {
	Name           string        `json:"name"`
	Target         string        `json:"target"`
	Hosts          []string      `json:"hosts"`
	PathPrefix     string        `json:"pathPrefix"`
	Health         HealthCheck   `json:"health"`
	MaxConnections int           `json:"maxConnections"`
	Owner          *ServiceOwner `json:"owner,omitempty"`
}

// RenameRequest atomically moves a routed service to a new name without detaching its target.
type RenameRequest struct {
	To            string        `json:"to"`
	ExpectedOwner *ServiceOwner `json:"expectedOwner,omitempty"`
}

// RenameResult answers an atomic rename.
type RenameResult struct {
	Schema    string        `json:"schema"`
	Operation string        `json:"operation"`
	From      string        `json:"from"`
	To        string        `json:"to"`
	Owner     *ServiceOwner `json:"owner,omitempty"`
}

// ReplaceRequest replaces the whole routing at once: the services listed are routed as listed,
// every other service is removed, every pause ends. Targets that stop being routed keep their
// requests for at most DrainTimeoutMs.
type ReplaceRequest struct {
	Services       []RouteRecord `json:"services"`
	DrainTimeoutMs int64         `json:"drainTimeoutMs"`
}

// HandoverRequest asks the running process to start its successor on the same sockets.
type HandoverRequest struct{}

// PauseRequest holds new requests of a service. A held request waits at most WaitTimeoutMs, at
// most MaxQueued requests wait at once, and the pause ends by itself after MaxPauseMs. The
// requests already at the target get DrainTimeoutMs to finish before the call returns.
type PauseRequest struct {
	DrainTimeoutMs int64 `json:"drainTimeoutMs"`
	WaitTimeoutMs  int64 `json:"waitTimeoutMs"`
	MaxQueued      int   `json:"maxQueued"`
	MaxPauseMs     int64 `json:"maxPauseMs"`
}

// ResumeRequest releases held requests. With Health, the target must answer healthy first.
type ResumeRequest struct {
	Health *HealthCheck `json:"health,omitempty"`
}

// RemoveRequest drops a service; its target keeps its requests for at most DrainTimeoutMs.
type RemoveRequest struct {
	DrainTimeoutMs int64 `json:"drainTimeoutMs"`
}

// DrainOutcome is what happened to the requests a target held when it stopped taking new ones.
// Completed finished by themselves; Forced were still running at the deadline and were ended:
// an HTTP request with 503, a WebSocket with a close frame 1001.
type DrainOutcome struct {
	Target     string `json:"target"`
	Completed  int    `json:"completed"`
	Forced     int    `json:"forced"`
	DurationMs int64  `json:"durationMs"`
}

// DeployResult answers a deploy once the previous target may be stopped.
type DeployResult struct {
	Schema         string        `json:"schema"`
	Operation      string        `json:"operation"`
	Service        string        `json:"service"`
	Target         string        `json:"target"`
	Previous       *string       `json:"previous"`
	Switched       bool          `json:"switched"`
	HealthyAfterMs int64         `json:"healthyAfterMs"`
	Drain          *DrainOutcome `json:"drain"`
}

// PauseResult answers a pause once the requests already at the target have finished or were ended.
type PauseResult struct {
	Schema    string       `json:"schema"`
	Operation string       `json:"operation"`
	Service   string       `json:"service"`
	Drain     DrainOutcome `json:"drain"`
}

// ResumeResult answers a resume: how many held requests went on and how long the pause lasted.
type ResumeResult struct {
	Schema    string `json:"schema"`
	Operation string `json:"operation"`
	Service   string `json:"service"`
	Released  int    `json:"released"`
	PausedMs  int64  `json:"pausedMs"`
}

// RemoveResult answers a remove once the target's requests have finished or were ended.
type RemoveResult struct {
	Schema    string        `json:"schema"`
	Operation string        `json:"operation"`
	Service   string        `json:"service"`
	Drain     *DrainOutcome `json:"drain"`
}

// ReplaceResult answers a replace once the targets it stopped routing have finished or were ended.
type ReplaceResult struct {
	Schema    string         `json:"schema"`
	Operation string         `json:"operation"`
	Services  []string       `json:"services"`
	Drains    []DrainOutcome `json:"drains"`
}

// CheckSchema names the self-check a binary prints before an installer gives it the port.
const CheckSchema = "traffic-switch-check/v1"

// CheckResult is what `devkit-switch check` prints: its version, and whether the state the node
// keeps is readable by it (`readable`), absent (`absent`) or recorded as untrustworthy
// (`recorded-unreadable`), with the services it would route.
type CheckResult struct {
	Schema   string `json:"schema"`
	Version  string `json:"version"`
	State    string `json:"state"`
	Services int    `json:"services"`
}

// HandoverResult answers a handover once the successor serves and systemd knows it as the main
// process; the answering process then stops taking new connections and finishes what it has.
type HandoverResult struct {
	Schema          string `json:"schema"`
	Operation       string `json:"operation"`
	PreviousPID     int    `json:"previousPid"`
	PID             int    `json:"pid"`
	Version         string `json:"version"`
	PreviousVersion string `json:"previousVersion"`
}

// StateProblem says why the switch serves no routes: the state file it started with could not be
// trusted. File is where it was read; PreservedAs is where it was moved for inspection, or null
// when it could not be moved.
type StateProblem struct {
	File        string  `json:"file"`
	PreservedAs *string `json:"preservedAs"`
	Detail      string  `json:"detail"`
}

// Snapshot is the observable state of the switch. Listen is the address the process serves, as
// its socket names it. StateUnreadable is set while the switch answers every request 503
// switch-state-unreadable, until a replace gives it the whole state again.
type Snapshot struct {
	Schema          string          `json:"schema"`
	Version         string          `json:"version"`
	PID             int             `json:"pid"`
	StartedAt       string          `json:"startedAt"`
	Listen          string          `json:"listen"`
	StateUnreadable *StateProblem   `json:"stateUnreadable"`
	Services        []ServiceStatus `json:"services"`
}

// ServiceStatus is one service: its route, its target, the targets still draining and counters.
type ServiceStatus struct {
	Name           string         `json:"name"`
	Hosts          []string       `json:"hosts"`
	PathPrefix     string         `json:"pathPrefix"`
	MaxConnections int            `json:"maxConnections"`
	State          string         `json:"state"`
	PausedAt       *string        `json:"pausedAt"`
	Queued         int            `json:"queued"`
	Target         TargetStatus   `json:"target"`
	Draining       []TargetStatus `json:"draining"`
	Counters       Counters       `json:"counters"`
	LastSwitchAt   *string        `json:"lastSwitchAt"`
	Owner          *ServiceOwner  `json:"owner,omitempty"`
}

// TargetStatus is one target and what it is serving now.
type TargetStatus struct {
	Address    string `json:"address"`
	Inflight   int    `json:"inflight"`
	WebSockets int    `json:"webSockets"`
}

// Counters count since the process started. Failures are answers the switch made itself
// (unreachable, timeout, drain deadline); Rejected are requests a pause refused; TargetErrors
// are 5xx answers from the target.
type Counters struct {
	Requests     uint64 `json:"requests"`
	Failures     uint64 `json:"failures"`
	Rejected     uint64 `json:"rejected"`
	TargetErrors uint64 `json:"targetErrors"`
}

// Error is every refusal of the control socket: a machine code, what happened and what to do.
type Error struct {
	Schema  string `json:"schema"`
	Code    string `json:"code"`
	Message string `json:"message"`
	Action  string `json:"action"`
}

// Service states.
const (
	StateRunning = "running"
	StatePaused  = "paused"
)

// RequestEvent is one bounded, sanitized HTTP request observed by the switch data plane.
// Query strings, headers, cookies, and bodies are never recorded.
type RequestEvent struct {
	Seq        uint64  `json:"seq"`
	Time       string  `json:"time"`
	Service    string  `json:"service,omitempty"`
	Host       string  `json:"host"`
	Method     string  `json:"method"`
	Path       string  `json:"path"`
	Status     int     `json:"status"`
	DurationMs float64 `json:"durationMs"`
	RequestID  string  `json:"requestId,omitempty"`
}

// RequestsResponse is the bounded cursor slice returned by GET /v1/requests.
type RequestsResponse struct {
	Schema      string         `json:"schema"`
	Epoch       string         `json:"epoch"`
	EarliestSeq uint64         `json:"earliestSeq"`
	LatestSeq   uint64         `json:"latestSeq"`
	Gap         bool           `json:"gap"`
	Truncated   bool           `json:"truncated"`
	Events      []RequestEvent `json:"events"`
}

// StatusCounts groups HTTP response counts by status class.
type StatusCounts struct {
	Total uint64 `json:"total"`
	S2xx  uint64 `json:"s2xx"`
	S3xx  uint64 `json:"s3xx"`
	S4xx  uint64 `json:"s4xx"`
	S5xx  uint64 `json:"s5xx"`
	Other uint64 `json:"other"`
}

// LatencyQuantiles holds millisecond latency percentiles, or nil when no samples exist.
type LatencyQuantiles struct {
	P50 *float64 `json:"p50"`
	P75 *float64 `json:"p75"`
	P95 *float64 `json:"p95"`
}

// MetricsSummary summarizes counts, request rate, and latency quantiles across a time span.
type MetricsSummary struct {
	Counts    StatusCounts     `json:"counts"`
	RPS       float64          `json:"rps"`
	ErrorRate float64          `json:"errorRate"`
	LatencyMs LatencyQuantiles `json:"latencyMs"`
}

// MetricsBucket is one 1-minute UTC bucket in the sliding L7 window.
type MetricsBucket struct {
	Start     string           `json:"start"`
	Counts    StatusCounts     `json:"counts"`
	RPS       float64          `json:"rps"`
	LatencyMs LatencyQuantiles `json:"latencyMs"`
}

// ServiceMetrics rolls up counts, request rate, and latency quantiles for one switch service.
type ServiceMetrics struct {
	Service   string           `json:"service"`
	Counts    StatusCounts     `json:"counts"`
	RPS       float64          `json:"rps"`
	ErrorRate float64          `json:"errorRate"`
	LatencyMs LatencyQuantiles `json:"latencyMs"`
}

// MetricsResponse is the sliding L7 snapshot returned by GET /v1/metrics.
type MetricsResponse struct {
	Schema     string           `json:"schema"`
	Epoch      string           `json:"epoch"`
	CapturedAt string           `json:"capturedAt"`
	WindowSec  int              `json:"windowSec"`
	Summary    MetricsSummary   `json:"summary"`
	Buckets    []MetricsBucket  `json:"buckets"`
	Services   []ServiceMetrics `json:"services"`
}

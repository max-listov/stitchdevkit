package traffic

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"trafficswitch/internal/testkit"
	"trafficswitch/internal/wire"
)

// testClient bounds every request a test makes, so a lost answer fails the test instead of hanging it.
var testClient = &http.Client{Timeout: testkit.Bound}

func newSwitch(t *testing.T) (*Router, *httptest.Server) {
	t.Helper()
	router := NewRouter(&Options{
		ConnectTimeout:        time.Second,
		ResponseHeaderTimeout: 10 * time.Second,
		WebSocketCloseGrace:   500 * time.Millisecond,
		Logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	server := httptest.NewServer(router)
	t.Cleanup(server.Close)
	return router, server
}

func health() wire.HealthCheck {
	return wire.HealthCheck{Path: "/health", TimeoutMs: 2000, IntervalMs: 20, RequestTimeoutMs: 500}
}

func deploy(t *testing.T, router *Router, name string, req wire.DeployRequest) wire.DeployResult {
	t.Helper()
	if req.Health.Path == "" {
		req.Health = health()
	}
	result, err := router.Deploy(context.Background(), name, req)
	if err != nil {
		t.Fatalf("deploy %s: %v", name, err)
	}
	return result
}

func get(t *testing.T, url string, host string) (int, string, string) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, url, nil)
	if host != "" {
		req.Host = host
	}
	res, err := testClient.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	return res.StatusCode, res.Header.Get(ReasonHeader), strings.TrimSpace(string(body))
}

func TestRoutesByHostThenLongestPrefix(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	any := testkit.NewTarget(t, "any")
	api := testkit.NewTarget(t, "api")
	shop := testkit.NewTarget(t, "shop")
	deploy(t, router, "any", wire.DeployRequest{Target: any.Address()})
	deploy(t, router, "api", wire.DeployRequest{Target: api.Address(), PathPrefix: "/api"})
	deploy(t, router, "shop", wire.DeployRequest{Target: shop.Address(), Hosts: []string{"Shop.Example.com"}})

	cases := []struct{ host, path, want string }{
		{"other.example.com", "/", "any"},
		{"other.example.com", "/api", "api"},
		{"other.example.com", "/api/x", "api"},
		{"other.example.com", "/apix", "any"},
		{"shop.example.com:443", "/api/x", "shop"},
		{"SHOP.example.com.", "/", "shop"},
	}
	for _, c := range cases {
		if _, _, body := get(t, server.URL+c.path, c.host); body != c.want {
			t.Errorf("%s%s served by %q, want %q", c.host, c.path, body, c.want)
		}
	}

	_, err := router.Deploy(context.Background(), "api2", wire.DeployRequest{Target: api.Address(), PathPrefix: "/api/", Health: health()})
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != "route-conflict" {
		t.Fatalf("a second service on the same route was not refused: %v", err)
	}
	router.Remove("any", wire.RemoveRequest{DrainTimeoutMs: 100})
	if status, reason, _ := get(t, server.URL+"/", "other.example.com"); status != 404 || reason != ReasonNoRoute {
		t.Fatalf("an unrouted request answered %d %q", status, reason)
	}
}

func TestForwardedHeadersAreExtendedNotReplaced(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	target := testkit.NewTarget(t, "a")
	deploy(t, router, "shop", wire.DeployRequest{Target: target.Address()})
	req, _ := http.NewRequest(http.MethodGet, server.URL+"/headers", nil)
	req.Host = "shop.example.com"
	req.Header.Set("X-Forwarded-For", "203.0.113.7")
	req.Header.Set("X-Forwarded-Proto", "https")
	req.Header.Set("Keep-Alive", "timeout=5")
	res, err := testClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var seen map[string]string
	json.NewDecoder(res.Body).Decode(&seen)
	if seen["for"] != "203.0.113.7, 127.0.0.1" || seen["proto"] != "https" ||
		seen["host"] != "shop.example.com" || seen["hostHeader"] != "shop.example.com" || seen["keepAlive"] != "" {
		t.Fatalf("headers at the target: %v", seen)
	}
}

func TestSwitchLetsTheLongRequestFinishOnTheOldTarget(t *testing.T) {
	testkit.Limit(t, 40*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	b := testkit.NewTarget(t, "B")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	load := testkit.StartLoad(t, server.URL+"/", 8)

	long := make(chan string, 1)
	go func() {
		_, _, body := get(t, server.URL+"/slow?ms=800", "")
		long <- body
	}()
	testkit.Receive(t, a.Arrived, "the long request reaching A")
	started := time.Now()
	result := deploy(t, router, "shop", wire.DeployRequest{Target: b.Address(), DrainTimeoutMs: 5000})
	took := time.Since(started)
	if body := testkit.Receive(t, long, "the long request's answer"); body != "A" {
		t.Fatalf("the long request was answered %q, want A", body)
	}
	load.Stop()
	if load.Bad.Load() != 0 {
		t.Fatalf("requests failed across the switch: %s", load.Summary())
	}
	if !result.Switched || result.Drain == nil || result.Drain.Forced != 0 || result.Drain.Completed < 1 {
		t.Fatalf("deploy result %+v drain %+v", result, result.Drain)
	}
	if took < 500*time.Millisecond {
		t.Fatalf("deploy returned after %v, before the long request on the old target finished", took)
	}
	if _, _, body := get(t, server.URL+"/", ""); body != "B" {
		t.Fatalf("after the switch a request was served by %q", body)
	}
}

func TestDrainDeadlineEndsTheRequestWith503(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	b := testkit.NewTarget(t, "B")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	type outcome struct {
		status int
		reason string
	}
	held := make(chan outcome, 1)
	go func() {
		status, reason, _ := get(t, server.URL+"/hold", "")
		held <- outcome{status, reason}
	}()
	testkit.Receive(t, a.Arrived, "the held request reaching A")
	result := deploy(t, router, "shop", wire.DeployRequest{Target: b.Address(), DrainTimeoutMs: 200})
	got := testkit.Receive(t, held, "the held request's answer")
	if got.status != 503 || got.reason != ReasonDrainDeadline {
		t.Fatalf("a request past the drain deadline answered %+v", got)
	}
	if result.Drain.Forced != 1 {
		t.Fatalf("drain outcome %+v", result.Drain)
	}
	testkit.Receive(t, a.Cancelled, "the cancellation reaching the target")
}

func TestUnhealthyCandidateIsRefusedAndTrafficStays(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	b := testkit.NewTarget(t, "B")
	b.Healthy.Store(false)
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	load := testkit.StartLoad(t, server.URL+"/", 8)
	_, err := router.Deploy(context.Background(), "shop", wire.DeployRequest{
		Target: b.Address(), Health: wire.HealthCheck{Path: "/health", TimeoutMs: 300, IntervalMs: 20},
	})
	load.Stop()
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != "candidate-unhealthy" || !strings.Contains(refusal.Message, "503") {
		t.Fatalf("unhealthy candidate: %v", err)
	}
	if load.Bad.Load() != 0 || load.ServedBy("B") != 0 {
		t.Fatalf("traffic moved or failed: %s", load.Summary())
	}
	if router.Status()[0].Target.Address != a.Address() {
		t.Fatalf("status names %s as target", router.Status()[0].Target.Address)
	}
}

func TestClientCancellationReachesTheTarget(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	ctx, cancel := context.WithCancel(context.Background())
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, server.URL+"/hold", nil)
	done := make(chan error, 1)
	go func() {
		_, err := testClient.Do(req)
		done <- err
	}()
	testkit.Receive(t, a.Arrived, "the request reaching A")
	cancel()
	testkit.Receive(t, done, "the client returning")
	testkit.Receive(t, a.Cancelled, "the cancellation reaching the target")
	waitFor(t, func() bool { return router.Status()[0].Target.Inflight == 0 })
	if failures := router.Status()[0].Counters.Failures; failures != 0 {
		t.Fatalf("a client leaving was counted as %d failures", failures)
	}
}

func TestStreamedAnswerIsNotBuffered(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	started := time.Now()
	res, err := http.Get(server.URL + "/sse?n=3&ms=600")
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	first := make([]byte, len("data: A-0\n\n"))
	if _, err := io.ReadFull(res.Body, first); err != nil {
		t.Fatal(err)
	}
	if string(first) != "data: A-0\n\n" || time.Since(started) > 400*time.Millisecond {
		t.Fatalf("first event %q after %v: the stream was held back", first, time.Since(started))
	}
}

func TestUnreachableTargetAnswers502WithoutItsAddress(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	a.Server.Close()
	status, reason, body := get(t, server.URL+"/", "")
	if status != 502 || reason != ReasonUnreachable || strings.Contains(body, "127.0.0.1") {
		t.Fatalf("unreachable target answered %d %q %q", status, reason, body)
	}
	if router.Status()[0].Counters.Failures != 1 {
		t.Fatalf("counters %+v", router.Status()[0].Counters)
	}
}

func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(testkit.Bound)
	for !condition() {
		if time.Now().After(deadline) {
			t.Fatalf("condition not reached within %v", testkit.Bound)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

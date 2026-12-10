package traffic

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"testing"
	"time"

	"trafficswitch/internal/testkit"
	"trafficswitch/internal/wire"
)

func TestPauseHoldsRequestsAcrossARestartOnTheSameAddress(t *testing.T) {
	testkit.Limit(t, 40*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	load := testkit.StartLoad(t, server.URL+"/", 8)
	waitFor(t, func() bool { return load.OK.Load() > 50 })

	if _, err := router.Pause("shop", wire.PauseRequest{DrainTimeoutMs: 2000, WaitTimeoutMs: 5000}); err != nil {
		t.Fatal(err)
	}
	address := a.Address()
	a.Server.Close()
	waitFor(t, func() bool { return router.Status()[0].Queued > 0 })
	restarted := testkit.NewTargetAt(t, "A2", address)
	result, err := router.Resume(context.Background(), "shop", wire.ResumeRequest{Health: &wire.HealthCheck{Path: "/health", TimeoutMs: 2000, IntervalMs: 20}})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return load.ServedBy("A2") > 50 })
	load.Stop()
	if load.Bad.Load() != 0 {
		t.Fatalf("requests failed across the paused restart: %s", load.Summary())
	}
	if result.Released < 1 || result.PausedMs <= 0 {
		t.Fatalf("resume result %+v", result)
	}
	_ = restarted
}

func TestPauseCeilingsAnswer503WithRetryAfter(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	if _, err := router.Pause("shop", wire.PauseRequest{WaitTimeoutMs: 300, MaxQueued: 2}); err != nil {
		t.Fatal(err)
	}
	type outcome struct {
		status     int
		reason     string
		retryAfter string
		after      time.Duration
	}
	results := make(chan outcome, 3)
	var wg sync.WaitGroup
	ask := func() {
		defer wg.Done()
		started := time.Now()
		res, err := http.Get(server.URL + "/")
		if err != nil {
			t.Error(err)
			return
		}
		res.Body.Close()
		results <- outcome{res.StatusCode, res.Header.Get(ReasonHeader), res.Header.Get("Retry-After"), time.Since(started)}
	}
	wg.Add(2)
	go ask()
	go ask()
	waitFor(t, func() bool { return router.Status()[0].Queued == 2 })
	wg.Add(1)
	go ask()
	full := testkit.Receive(t, results, "the refused request")
	if full.status != 503 || full.reason != ReasonQueueFull || full.retryAfter == "" || full.after > 200*time.Millisecond {
		t.Fatalf("the request past the queue ceiling: %+v", full)
	}
	for range 2 {
		waited := testkit.Receive(t, results, "a held request")
		if waited.status != 503 || waited.reason != ReasonWaitExceeded || waited.retryAfter != "1" || waited.after < 250*time.Millisecond {
			t.Fatalf("a request past the wait ceiling: %+v", waited)
		}
	}
	wg.Wait()
	if c := router.Status()[0].Counters; c.Rejected != 3 {
		t.Fatalf("counters %+v", c)
	}
}

func TestPauseEndsByItselfAtItsCeiling(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	if _, err := router.Pause("shop", wire.PauseRequest{WaitTimeoutMs: 5000, MaxPauseMs: 200}); err != nil {
		t.Fatal(err)
	}
	if status, _, body := get(t, server.URL+"/", ""); status != 200 || body != "A" {
		t.Fatalf("a request held past the pause ceiling answered %d %q", status, body)
	}
	if router.Status()[0].State != wire.StateRunning {
		t.Fatal("the pause did not end at its ceiling")
	}
	_, err := router.Resume(context.Background(), "shop", wire.ResumeRequest{})
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != "service-not-paused" {
		t.Fatalf("resume of a running service: %v", err)
	}
}

func TestResumeRefusesAnUnhealthyTargetAndStaysPaused(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, _ := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	router.Pause("shop", wire.PauseRequest{})
	a.Healthy.Store(false)
	_, err := router.Resume(context.Background(), "shop", wire.ResumeRequest{Health: &wire.HealthCheck{Path: "/health", TimeoutMs: 200, IntervalMs: 20}})
	var refusal *Refusal
	if !errors.As(err, &refusal) || refusal.Code != "candidate-unhealthy" {
		t.Fatalf("resume onto an unhealthy target: %v", err)
	}
	if router.Status()[0].State != wire.StatePaused {
		t.Fatal("a refused resume released the pause")
	}
}

func TestPauseReturnsOnceTheAdmittedRequestsFinished(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	router, server := newSwitch(t)
	a := testkit.NewTarget(t, "A")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	long := make(chan string, 1)
	go func() {
		_, _, body := get(t, server.URL+"/slow?ms=600", "")
		long <- body
	}()
	waitFor(t, func() bool { return router.Status()[0].Target.Inflight == 1 })
	started := time.Now()
	result, err := router.Pause("shop", wire.PauseRequest{DrainTimeoutMs: 5000})
	if err != nil {
		t.Fatal(err)
	}
	if took := time.Since(started); took < 400*time.Millisecond || result.Drain.Completed != 1 || result.Drain.Forced != 0 {
		t.Fatalf("pause returned after %v with %+v", took, result.Drain)
	}
	if body := testkit.Receive(t, long, "the long request's answer"); body != "A" {
		t.Fatalf("the admitted request answered %q", body)
	}
}

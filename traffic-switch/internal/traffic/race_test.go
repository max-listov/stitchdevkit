package traffic

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"trafficswitch/internal/state"
	"trafficswitch/internal/testkit"
	"trafficswitch/internal/wire"
)

// Every operation at once, under traffic: deploys between two targets, pauses and resumes, a
// remove and a redeploy. The race detector judges the locking; the test judges that every
// refusal is one the contract names and that the state written last is the state in memory.
func TestConcurrentOperationsUnderTraffic(t *testing.T) {
	testkit.Limit(t, 60*time.Second)
	router, server := newSwitch(t)
	var saved []state.File
	var savedMu sync.Mutex
	router.options.Save = func(f state.File) error {
		savedMu.Lock()
		defer savedMu.Unlock()
		saved = append(saved, f)
		return nil
	}
	a := testkit.NewTarget(t, "A")
	b := testkit.NewTarget(t, "B")
	deploy(t, router, "shop", wire.DeployRequest{Target: a.Address()})
	load := testkit.StartLoad(t, server.URL+"/", 16)

	allowed := map[string]bool{
		"deploy-in-progress": true, "service-not-found": true, "service-not-paused": true,
		"deploy-cancelled": true,
	}
	var wg sync.WaitGroup
	check := func(err error) {
		if err == nil {
			return
		}
		var refusal *Refusal
		if !errors.As(err, &refusal) || !allowed[refusal.Code] {
			t.Errorf("unexpected failure: %v", err)
		}
	}
	for i := range 4 {
		wg.Add(3)
		go func() {
			defer wg.Done()
			for j := range 10 {
				target := a.Address()
				if (i+j)%2 == 0 {
					target = b.Address()
				}
				_, err := router.Deploy(context.Background(), "shop", wire.DeployRequest{Target: target, Health: health(), DrainTimeoutMs: 50})
				check(err)
			}
		}()
		go func() {
			defer wg.Done()
			for range 10 {
				_, err := router.Pause("shop", wire.PauseRequest{DrainTimeoutMs: 20, WaitTimeoutMs: 2000})
				check(err)
				_, err = router.Resume(context.Background(), "shop", wire.ResumeRequest{})
				check(err)
			}
		}()
		go func() {
			defer wg.Done()
			for range 5 {
				router.Status()
				_, err := router.Remove("shop", wire.RemoveRequest{DrainTimeoutMs: 20})
				check(err)
				_, err = router.Deploy(context.Background(), "shop", wire.DeployRequest{Target: a.Address(), Health: health(), DrainTimeoutMs: 20})
				check(err)
				time.Sleep(5 * time.Millisecond)
			}
		}()
	}
	wg.Wait()
	load.Stop()
	if load.OK.Load() == 0 {
		t.Fatalf("no request succeeded: %s", load.Summary())
	}
	deploy(t, router, "shop", wire.DeployRequest{Target: b.Address(), DrainTimeoutMs: 50})
	router.Resume(context.Background(), "shop", wire.ResumeRequest{})
	savedMu.Lock()
	last := saved[len(saved)-1]
	savedMu.Unlock()
	if len(last.Services) != 1 || last.Services[0].Target != b.Address() || last.Services[0].Pause != nil {
		t.Fatalf("the last state written %+v is not the state in memory %+v", last, router.Status())
	}
}

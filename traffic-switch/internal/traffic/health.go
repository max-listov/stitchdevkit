package traffic

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"
)

// awaitHealthy asks address for health.Path until it answers 2xx or the budget is spent. It
// returns how long the first success took, or the last failure it saw.
func awaitHealthy(ctx context.Context, address string, health Health) (time.Duration, error) {
	started := time.Now()
	ctx, cancel := context.WithTimeout(ctx, health.Timeout)
	defer cancel()
	client := &http.Client{
		Transport: &http.Transport{
			Proxy:             nil,
			DialContext:       (&net.Dialer{Timeout: health.RequestTimeout}).DialContext,
			DisableKeepAlives: true,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	url := "http://" + address + health.Path
	last := "no attempt finished"
	for {
		err := probeOnce(ctx, client, url, health.RequestTimeout)
		if err == nil {
			return time.Since(started), nil
		}
		if ctx.Err() == nil {
			last = err.Error()
		}
		timer := time.NewTimer(health.Interval)
		select {
		case <-ctx.Done():
			timer.Stop()
			if parent := context.Cause(ctx); parent != nil && parent != context.DeadlineExceeded {
				return 0, parent
			}
			return 0, fmt.Errorf("%s", last)
		case <-timer.C:
		}
	}
}

func probeOnce(ctx context.Context, client *http.Client, url string, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "devkit-switch-health")
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 64<<10))
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fmt.Errorf("health answered %d", res.StatusCode)
	}
	return nil
}

package control_test

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"trafficswitch/internal/control"
	"trafficswitch/internal/observe"
	"trafficswitch/internal/traffic"
	"trafficswitch/internal/wire"
)

func TestControlRequestsAndMetricsAndWebSocket101(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			w.WriteHeader(http.StatusOK)
			return
		}
		if strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
			conn, buf, err := http.NewResponseController(w).Hijack()
			if err != nil {
				return
			}
			defer conn.Close()
			_, _ = io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: test\r\n\r\n")
			_ = buf.Flush()
			// Hold connection open briefly to prove 101 was recorded BEFORE pair.run() ends.
			time.Sleep(150 * time.Millisecond)
			return
		}
		if r.URL.Path == "/boom" {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		if r.URL.Path == "/early" {
			w.Header().Add("Link", "</style.css>; rel=preload; as=style")
			w.WriteHeader(http.StatusEarlyHints)
			w.WriteHeader(http.StatusOK)
			_, _ = io.WriteString(w, "hinted")
			return
		}
		if r.URL.Path == "/abort" {
			// Stream partial body then hang/close so client abort triggers http.ErrAbortHandler in proxy
			w.Header().Set("Content-Length", "1048576")
			w.WriteHeader(http.StatusOK)
			if f, ok := w.(http.Flusher); ok {
				_, _ = io.WriteString(w, "partial")
				f.Flush()
			}
			// Wait until upstream request context cancels
			<-r.Context().Done()
			return
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, "ok")
	}))
	defer backend.Close()

	router := traffic.NewRouter(&traffic.Options{
		ConnectTimeout:        time.Second,
		ResponseHeaderTimeout: time.Second,
		WebSocketCloseGrace:   200 * time.Millisecond,
		Logger:                slog.New(slog.NewTextHandler(io.Discard, nil)),
	})
	_, err := router.Deploy(context.Background(), "demo-api", wire.DeployRequest{
		Target:     backend.Listener.Addr().String(),
		Hosts:      []string{"demo.example.com"},
		PathPrefix: "/",
		Health:     wire.HealthCheck{Path: "/health", TimeoutMs: 2000, IntervalMs: 50, RequestTimeoutMs: 500},
	})
	if err != nil {
		t.Fatalf("deploy failed: %v", err)
	}

	dataServer := httptest.NewServer(router)
	defer dataServer.Close()

	ctlHandler := control.Handler(router, control.Identity{
		Version: "test", PID: 1, StartedAt: time.Now(), Listen: dataServer.Listener.Addr().String(),
	}, nil)
	ctlServer := httptest.NewServer(ctlHandler)
	defer ctlServer.Close()

	// 1. Regular 201 + 500 requests carrying query secrets and Authorization headers
	for index, target := range []string{"/orders?token=secret-query-val", "/boom?apiKey=secret2"} {
		req, _ := http.NewRequest("POST", dataServer.URL+target, nil)
		req.Host = "demo.example.com"
		req.Header.Set("Authorization", "Bearer super-secret-jwt")
		req.Header.Set("Cookie", "session=secret-cookie")
		req.Header.Set("X-Request-Id", "req-live-42")
		res, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("data request failed: %v", err)
		}
		res.Body.Close()
		waitRecorded(t, router, uint64(index+1))
	}

	// 2. WebSocket upgrade: verify 101 is observed while socket is still open
	wsConn, err := net.DialTimeout("tcp", dataServer.Listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatalf("ws dial: %v", err)
	}
	defer wsConn.Close()
	_, _ = io.WriteString(wsConn, "GET /ws?secret=ws-tok HTTP/1.1\r\nHost: demo.example.com\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nX-Request-Id: ws-req-1\r\n\r\n")
	wsRes, err := http.ReadResponse(bufio.NewReader(wsConn), nil)
	if err != nil || wsRes.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("expected 101 upgrade, got res=%+v err=%v", wsRes, err)
	}

	// Read /v1/requests BEFORE closing wsConn
	waitRecorded(t, router, 3)
	res, err := http.Get(ctlServer.URL + "/v1/requests?limit=20")
	if err != nil {
		t.Fatalf("GET /v1/requests failed: %v", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/requests status=%d", res.StatusCode)
	}
	rawBody, _ := io.ReadAll(res.Body)
	if strings.Contains(string(rawBody), "secret") || strings.Contains(string(rawBody), "Bearer") {
		t.Fatalf("secret leaked into /v1/requests response: %s", rawBody)
	}
	var reqResp wire.RequestsResponse
	if err := json.Unmarshal(rawBody, &reqResp); err != nil {
		t.Fatalf("decode /v1/requests: %v", err)
	}
	if reqResp.Schema != wire.RequestsSchema || len(reqResp.Events) != 3 {
		t.Fatalf("expected 3 events (201, 500, 101), got %+v", reqResp)
	}
	if reqResp.Events[0].Path != "/orders" || reqResp.Events[0].Status != 201 || reqResp.Events[0].RequestID != "req-live-42" {
		t.Fatalf("unexpected event 0: %+v", reqResp.Events[0])
	}
	if reqResp.Events[1].Path != "/boom" || reqResp.Events[1].Status != 500 {
		t.Fatalf("unexpected event 1: %+v", reqResp.Events[1])
	}
	if reqResp.Events[2].Path != "/ws" || reqResp.Events[2].Status != 101 || reqResp.Events[2].RequestID != "ws-req-1" {
		t.Fatalf("expected websocket 101 event, got %+v", reqResp.Events[2])
	}

	// 3. Default /v1/metrics windowMinutes is 15 (900s), and explicit ?windowMinutes=5 works
	defRes, err := http.Get(ctlServer.URL + "/v1/metrics")
	if err != nil {
		t.Fatalf("GET /v1/metrics default failed: %v", err)
	}
	defer defRes.Body.Close()
	var defMetrics wire.MetricsResponse
	if err := json.NewDecoder(defRes.Body).Decode(&defMetrics); err != nil {
		t.Fatalf("decode default /v1/metrics: %v", err)
	}
	if defMetrics.WindowSec != 900 {
		t.Fatalf("default /v1/metrics WindowSec = %d, want 900", defMetrics.WindowSec)
	}

	// Verify /v1/requests?epoch=<e>&afterSeq=0&limit=2 paginates forward (seq 1..2, truncated=true)
	fwdRes, err := http.Get(ctlServer.URL + "/v1/requests?epoch=" + reqResp.Epoch + "&afterSeq=0&limit=2")
	if err != nil {
		t.Fatalf("GET /v1/requests afterSeq=0 failed: %v", err)
	}
	defer fwdRes.Body.Close()
	var fwd wire.RequestsResponse
	if err := json.NewDecoder(fwdRes.Body).Decode(&fwd); err != nil {
		t.Fatalf("decode forward /v1/requests: %v", err)
	}
	if fwd.Gap || !fwd.Truncated || len(fwd.Events) != 2 || fwd.Events[0].Seq != 1 || fwd.Events[1].Seq != 2 {
		t.Fatalf("expected forward seq 1..2 with truncated=true, got %+v", fwd)
	}

	// Verify informational 103 Early Hints does not mask final 200 status
	earlyReq, _ := http.NewRequest("GET", dataServer.URL+"/early", nil)
	earlyReq.Host = "demo.example.com"
	earlyRes, err := http.DefaultClient.Do(earlyReq)
	if err != nil {
		t.Fatalf("early hints request failed: %v", err)
	}
	earlyRes.Body.Close()
	waitRecorded(t, router, 4)
	earlyCheck, err := http.Get(ctlServer.URL + "/v1/requests?pathPrefix=/early&limit=5")
	if err != nil {
		t.Fatalf("GET /v1/requests /early failed: %v", err)
	}
	defer earlyCheck.Body.Close()
	var earlyEvents wire.RequestsResponse
	if err := json.NewDecoder(earlyCheck.Body).Decode(&earlyEvents); err != nil {
		t.Fatalf("decode early events: %v", err)
	}
	if len(earlyEvents.Events) != 1 || earlyEvents.Events[0].Status != http.StatusOK {
		t.Fatalf("expected final status 200 after 103 Early Hints, got %+v", earlyEvents.Events)
	}

	// Verify http.ErrAbortHandler records 499 and re-panics via router.ServeHTTP
	abortRec := httptest.NewRecorder()
	abortReq := httptest.NewRequest("GET", "http://demo.example.com/abort-panic", nil)
	abortReq.Host = "demo.example.com"
	panickedWithAbort := false
	func() {
		defer func() {
			if p := recover(); p == http.ErrAbortHandler {
				panickedWithAbort = true
			}
		}()
		router.ServeHTTP(panicOnWriteResponseWriter{ResponseWriter: abortRec}, abortReq)
	}()
	if !panickedWithAbort {
		t.Fatalf("expected ServeHTTP to re-panic http.ErrAbortHandler")
	}
	abortCheck, err := http.Get(ctlServer.URL + "/v1/requests?pathPrefix=/abort-panic&limit=5")
	if err != nil {
		t.Fatalf("GET /v1/requests /abort-panic failed: %v", err)
	}
	defer abortCheck.Body.Close()
	var abortEvents wire.RequestsResponse
	if err := json.NewDecoder(abortCheck.Body).Decode(&abortEvents); err != nil {
		t.Fatalf("decode abort events: %v", err)
	}
	if len(abortEvents.Events) != 1 || abortEvents.Events[0].Status != 499 {
		t.Fatalf("expected status 499 on http.ErrAbortHandler, got %+v", abortEvents.Events)
	}

	// 4. Read /v1/metrics and verify counts & quantiles
	mRes, err := http.Get(ctlServer.URL + "/v1/metrics?windowMinutes=5")
	if err != nil {
		t.Fatalf("GET /v1/metrics failed: %v", err)
	}
	defer mRes.Body.Close()
	var mResp wire.MetricsResponse
	if err := json.NewDecoder(mRes.Body).Decode(&mResp); err != nil {
		t.Fatalf("decode /v1/metrics: %v", err)
	}
	if mResp.Schema != wire.MetricsSchema || mResp.Summary.Counts.Total != 5 || mResp.Summary.Counts.S2xx != 2 || mResp.Summary.Counts.S4xx != 1 || mResp.Summary.Counts.S5xx != 1 || mResp.Summary.Counts.Other != 1 {
		t.Fatalf("unexpected metrics summary: %+v", mResp.Summary)
	}
	if len(mResp.Services) != 1 || mResp.Services[0].Service != "demo-api" || mResp.Services[0].LatencyMs.P50 == nil {
		t.Fatalf("unexpected per-service metrics: %+v", mResp.Services)
	}

	// 5. Negative controls: bad query params return 400 invalid-request
	for _, bad := range []string{
		"/v1/requests?limit=9999",
		"/v1/requests?limit=0",
		"/v1/requests?afterSeq=abc",
		"/v1/requests?afterSeq=-1",
		"/v1/requests?statusClass=9xx",
		"/v1/requests?since=not-a-time",
		"/v1/metrics?windowMinutes=99",
		"/v1/metrics?windowMinutes=0",
	} {
		badRes, err := http.Get(ctlServer.URL + bad)
		if err != nil {
			t.Fatalf("bad query %s err: %v", bad, err)
		}
		badRes.Body.Close()
		if badRes.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 for %s, got %d", bad, badRes.StatusCode)
		}
	}
}

// waitRecorded waits until the observer holds the request numbered seq. A request is recorded once
// its response is written, so a client may read the answer before the record is there.
func waitRecorded(t *testing.T, router *traffic.Router, seq uint64) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for router.Requests(observe.RequestQuery{Limit: 1}).LatestSeq < seq {
		if time.Now().After(deadline) {
			t.Fatalf("request %d was not recorded in 5 s", seq)
		}
		time.Sleep(time.Millisecond)
	}
}

type panicOnWriteResponseWriter struct {
	http.ResponseWriter
}

func (p panicOnWriteResponseWriter) WriteHeader(int) {
	panic(http.ErrAbortHandler)
}

func (p panicOnWriteResponseWriter) Write([]byte) (int, error) {
	panic(http.ErrAbortHandler)
}

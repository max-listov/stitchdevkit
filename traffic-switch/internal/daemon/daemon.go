// Package daemon assembles the switch: it restores the state, takes the public listener from
// systemd, a predecessor or its own --listen, serves the data plane and the control socket, hands
// its sockets to a successor on request, and leaves gracefully on a signal or after a handover.
package daemon

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"trafficswitch/internal/activation"
	"trafficswitch/internal/control"
	"trafficswitch/internal/state"
	"trafficswitch/internal/traffic"
	"trafficswitch/internal/wire"
)

// Config is everything the process is told on its command line.
type Config struct {
	Version               string
	Listen                string
	Control               control.Socket
	StatePath             string
	ReadHeaderTimeout     time.Duration
	IdleTimeout           time.Duration
	ConnectTimeout        time.Duration
	ResponseHeaderTimeout time.Duration
	ShutdownTimeout       time.Duration
	IdleGrace             time.Duration
	WebSocketCloseGrace   time.Duration
	HandoverTimeout       time.Duration
	LogRequests           bool
	Logger                *slog.Logger
	// Activation reads the environment for passed sockets and a predecessor's handover; nil
	// reads the process environment.
	Activation activation.Environment
	// Listener is a public listener the caller already holds, used before any other source.
	Listener net.Listener
	// Successor is the command line of a successor; empty starts this binary's path again with
	// this process's arguments.
	Successor []string
}

// Run serves until ctx ends or a successor took over, then leaves gracefully.
//
// A state file that cannot be trusted does not stop the switch: it is moved aside, the switch
// serves every request 503 switch-state-unreadable and takes the whole state with a replace. A
// successor started by a handover is stricter: it refuses, so its predecessor keeps serving.
func Run(ctx context.Context, cfg Config) error {
	log := cfg.Logger
	env := cfg.Activation
	if env == nil {
		env = os.Getenv
	}
	inherit, err := inherited(env)
	if err != nil {
		return err
	}
	options := &traffic.Options{
		ConnectTimeout:        cfg.ConnectTimeout,
		ResponseHeaderTimeout: cfg.ResponseHeaderTimeout,
		WebSocketCloseGrace:   cfg.WebSocketCloseGrace,
		Logger:                log,
	}
	store := state.Store{Path: cfg.StatePath}
	if swept, err := store.SweepUnfinished(); err != nil {
		log.Warn("the temporary files of unfinished state writes could not be removed", "event", "state-write-abandoned", "error", err.Error())
	} else if len(swept) > 0 {
		log.Info("removed the temporary files of state writes a killed process never finished", "event", "state-write-abandoned", "files", swept)
	}
	router, found, services, err := restore(store, options)
	if err != nil {
		if inherit != nil {
			inherit.refuse(err)
			return err
		}
		if !errors.Is(err, state.ErrUnreadable) {
			return err
		}
		options.Save = store.Save
		options.SaveOwners = store.SaveOwners
		router = traffic.NewRouter(options)
		problem, recordErr := store.Distrust(wire.StateProblem{File: cfg.StatePath, Detail: err.Error()}, time.Now())
		if recordErr != nil {
			log.Error("the problem could not be recorded; a restart will not know it", "event", "state-problem-unrecorded", "error", recordErr.Error())
		}
		router.SetUnreadable(problem)
		log.Error("state unreadable: every request is answered 503 until the whole state is replaced",
			"event", "state-unreadable", "file", problem.File, "preservedAs", problem.PreservedAs, "error", err.Error())
	} else if problem := store.Problem(); problem != nil && !found {
		/* An earlier process found the state untrustworthy and nothing has replaced it since. */
		router.SetUnreadable(*problem)
		log.Error("state unreadable since an earlier start: every request is answered 503 until the whole state is replaced",
			"event", "state-unreadable", "file", problem.File, "preservedAs", problem.PreservedAs, "recorded", store.ProblemPath())
	} else if problem != nil {
		/* A replace wrote the state and ended before it removed the record: the state wins. */
		if err := store.Trust(); err != nil {
			log.Warn("a stale problem record could not be removed", "event", "state-problem-stale", "error", err.Error())
		}
	}

	var public, controlListener net.Listener
	activated := false
	if inherit != nil {
		public, controlListener = inherit.public, inherit.control
	} else if public, controlListener, activated, err = sockets(cfg, env); err != nil {
		return err
	}
	log.Info("switch started", "event", "start", "version", cfg.Version, "listen", public.Addr().String(),
		"socketActivated", activated, "handedOver", inherit != nil, "control", cfg.Control.Path,
		"stateFound", found, "servicesRestored", services)

	unixControl, ok := controlListener.(*net.UnixListener)
	if !ok {
		public.Close()
		controlListener.Close()
		return fmt.Errorf("the control listener is not a unix socket")
	}
	gate := control.NewPausable(unixControl)
	controlListener = gate
	handedOver := make(chan struct{})
	identity := control.Identity{Version: cfg.Version, PID: os.Getpid(), StartedAt: time.Now(), Listen: public.Addr().String()}
	handover := func() (wire.HandoverResult, error) {
		return handOver(cfg, router, public, gate, handedOver)
	}
	controlCtx, stopControl := context.WithCancel(context.Background())
	controlDone := make(chan error, 1)
	go func() {
		controlDone <- control.Serve(controlCtx, controlListener, control.Handler(router, identity, handover))
	}()

	plane := newDataPlane(cfg, router)
	servingDone := make(chan error, 1)
	go func() { servingDone <- plane.serve(public) }()

	if inherit != nil {
		_, _ = inherit.ready.WriteString(readyLine(cfg.Version))
		_ = inherit.ready.Close()
	} else if err := activation.Notify("READY=1"); err != nil {
		log.Warn("the service manager was not told the switch is ready", "event", "notify-failed", "error", err.Error())
	}

	successorServes := false
	select {
	case <-ctx.Done():
	case <-handedOver:
		successorServes = true
	case err := <-servingDone:
		stopControl()
		<-controlDone
		return err
	}
	log.Info("switch stopping", "event", "shutdown", "phase", "begin", "handedOver", successorServes)
	stopControl()
	<-controlDone
	plane.stop(public, successorServes)
	<-servingDone
	log.Info("switch stopped", "event", "shutdown", "phase", "end")
	return nil
}

// restore reads the state file into a new router; an error is ErrUnreadable when the file is
// there and cannot be trusted.
func restore(store state.Store, options *traffic.Options) (*traffic.Router, bool, int, error) {
	file, found, err := store.Load()
	if err != nil {
		return nil, false, 0, err
	}
	owners, err := store.LoadOwners()
	if err != nil {
		return nil, false, 0, err
	}
	router := traffic.NewRouter(options)
	if err := router.RestoreWithOwners(file, owners); err != nil {
		return nil, false, 0, fmt.Errorf("%w: %s: %v", state.ErrUnreadable, store.Path, err)
	}
	options.Save = store.Save
	options.SaveOwners = store.SaveOwners
	return router, found, len(file.Services), nil
}

// handOver passes the sockets to a successor started from the binary now at the switch's path.
// Every change is refused meanwhile and the state is written first, so the successor reads all
// of it; once it serves, systemd is told it is the main process and this one leaves.
//
// The control socket is paused first: from then on control connections wait in its queue for the
// successor, and only if the successor does not come up does this process accept them again.
func handOver(cfg Config, router *traffic.Router, public net.Listener, gate *control.Pausable, done chan struct{}) (wire.HandoverResult, error) {
	if err := router.BeginHandover(); err != nil {
		return wire.HandoverResult{}, err
	}
	if err := router.Flush(); err != nil {
		router.EndHandover(false)
		return wire.HandoverResult{}, err
	}
	gate.Pause()
	next, err := startSuccessor(cfg, public, gate.UnixListener)
	if err != nil {
		gate.Resume()
		router.EndHandover(false)
		cfg.Logger.Error("handover failed; this process keeps serving", "event", "handover-failed", "error", err.Error())
		return wire.HandoverResult{}, traffic.HandoverFailed(err.Error())
	}
	if err := activation.Notify(fmt.Sprintf("MAINPID=%d\nREADY=1", next.pid)); err != nil {
		// systemd would take this process's exit for the service's: the successor leaves instead.
		_ = next.process.Signal(syscall.SIGTERM)
		gate.Resume()
		router.EndHandover(false)
		return wire.HandoverResult{}, traffic.HandoverFailed("the service manager was not told the new main process: " + err.Error())
	}
	// The message is on its way; this process leaves only once systemd has read it, so its exit is
	// never taken for the exit of the main process. A barrier that does not return is said: the
	// successor serves either way, and the leave that follows takes at least the idle grace.
	if err := activation.Barrier(notifyBarrierTimeout); err != nil {
		cfg.Logger.Warn("systemd did not confirm the new main process", "event", "notify-unconfirmed", "error", err.Error())
	}
	router.EndHandover(true)
	cfg.Logger.Info("handed over", "event", "handover", "pid", next.pid, "version", next.version)
	close(done)
	return wire.HandoverResult{
		Schema: wire.ResultSchema, Operation: "handover", PreviousPID: os.Getpid(), PID: next.pid,
		Version: next.version, PreviousVersion: cfg.Version,
	}, nil
}

// sockets takes the public and the control listener. systemd passes them on a node: the public
// one named http (or the only other one), the control one named control, which it created with
// its owner, group and mode and keeps through restarts. What it did not pass is opened here: the
// public one on --listen, the control one at --control.
func sockets(cfg Config, env activation.Environment) (public, ctl net.Listener, activated bool, err error) {
	var passed []activation.Listener
	if cfg.Listener == nil {
		if passed, err = activation.Listeners(env, os.Getpid()); err != nil {
			return nil, nil, false, err
		}
	}
	ctl, data := activation.Take(passed, "control")
	switch {
	case cfg.Listener != nil:
		public = cfg.Listener
	case len(data) > 0:
		public, err = activation.Pick(data, "http")
		activated = true
	case cfg.Listen == "":
		err = errors.New("no socket was passed by systemd and no --listen address was given")
	default:
		public, err = net.Listen("tcp", cfg.Listen)
	}
	if err == nil && ctl == nil {
		if ctl, err = control.Listen(cfg.Control); err != nil {
			public.Close()
		}
	}
	if err != nil {
		for _, l := range passed {
			l.Listener.Close()
		}
		return nil, nil, false, err
	}
	return public, ctl, activated, nil
}

// dataPlane is the public HTTP server with a graceful leave that loses no request.
type dataPlane struct {
	cfg     Config
	router  *traffic.Router
	server  *http.Server
	leaving atomic.Bool
	// accepted is closed when serve took its last connection: from then on conns holds them all.
	accepted chan struct{}
	connsMu  sync.Mutex
	conns    map[net.Conn]http.ConnState
}

func newDataPlane(cfg Config, router *traffic.Router) *dataPlane {
	p := &dataPlane{cfg: cfg, router: router, accepted: make(chan struct{}), conns: map[net.Conn]http.ConnState{}}
	var handler http.Handler = router
	if cfg.LogRequests {
		handler = logRequests(cfg.Logger, handler)
	}
	p.server = &http.Server{
		Handler:           p.closeWhenLeaving(handler),
		ReadHeaderTimeout: cfg.ReadHeaderTimeout,
		IdleTimeout:       cfg.IdleTimeout,
		ConnState:         p.track,
		ErrorLog:          slog.NewLogLogger(cfg.Logger.Handler(), slog.LevelDebug),
	}
	return p
}

func (p *dataPlane) serve(l net.Listener) error {
	err := p.server.Serve(l)
	close(p.accepted)
	if p.leaving.Load() {
		return nil
	}
	return err
}

func (p *dataPlane) track(c net.Conn, s http.ConnState) {
	p.connsMu.Lock()
	defer p.connsMu.Unlock()
	switch s {
	case http.StateClosed, http.StateHijacked:
		delete(p.conns, c)
	default:
		p.conns[c] = s
	}
}

func (p *dataPlane) openConns() int {
	p.connsMu.Lock()
	defer p.connsMu.Unlock()
	return len(p.conns)
}

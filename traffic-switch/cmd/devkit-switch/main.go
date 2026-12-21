// Command devkit-switch is the node's traffic switch: a reverse proxy between the node's front
// proxy and the roles behind it, steered by DevKit over a unix socket.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"trafficswitch/internal/daemon"
	"trafficswitch/internal/state"
	"trafficswitch/internal/traffic"
	"trafficswitch/internal/wire"
)

// version is set at build time with -ldflags "-X main.version=<version>".
var version = "dev"

func main() {
	if len(os.Args) > 1 && os.Args[1] == "handover" {
		os.Exit(handover(os.Args[2:]))
	}
	if len(os.Args) > 1 && os.Args[1] == "check" {
		os.Exit(check(os.Args[2:]))
	}
	os.Exit(run(os.Args[1:]))
}

// handover asks the running switch to start its successor and returns once the successor serves
// or was refused: the ExecReload= of the unit, so `systemctl reload` reports what happened.
func handover(args []string) int {
	flags := flag.NewFlagSet("devkit-switch handover", flag.ContinueOnError)
	socket := flags.String("control", "/run/devkit-switch/control.sock", "control socket path")
	timeout := flags.Duration("timeout", time.Minute, "bound for the whole handover")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	client := &http.Client{
		Timeout: *timeout,
		Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", *socket)
		}},
	}
	res, err := client.Post("http://switch/v1/handover", "application/json", strings.NewReader("{}"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "handover-unreachable: %v\n", err)
		return 1
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)
	if res.StatusCode != http.StatusOK {
		// The refusal goes to the journal as the switch answered it, one traffic-switch-error/v1
		// line: an installer reads its code from the contract, never from its words.
		var refusal wire.Error
		if json.Unmarshal(body, &refusal) == nil && refusal.Code != "" {
			line, _ := json.Marshal(refusal)
			fmt.Fprintf(os.Stderr, "%s\n", line)
		} else {
			fmt.Fprintf(os.Stderr, "handover answered %d: %s\n", res.StatusCode, body)
		}
		return 1
	}
	os.Stdout.Write(body)
	return 0
}

// check is the binary judging itself against the node before it is given the port: it reads the
// state the running switch keeps, routes it into a router that serves nothing, and says its own
// version. An installer runs it on a new binary first, so a binary that does not start, or that
// cannot read the state, is refused while the running switch serves on untouched. A state recorded
// as untrustworthy is not this binary's failure: it starts on it and answers 503 like any other.
func check(args []string) int {
	flags := flag.NewFlagSet("devkit-switch check", flag.ContinueOnError)
	path := flags.String("state", "/var/lib/devkit-switch/state.json", "state file")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	out := wire.CheckResult{Schema: wire.CheckSchema, Version: version, State: "absent", Services: 0}
	store := state.Store{Path: *path}
	file, found, err := store.Load()
	if err == nil && found {
		var owners map[string]wire.ServiceOwner
		owners, err = store.LoadOwners()
		if err == nil {
			err = traffic.NewRouter(&traffic.Options{Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}).RestoreWithOwners(file, owners)
		}
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "state-unreadable-by-this-binary: %v\n", err)
		return 1
	}
	if found {
		out.State, out.Services = "readable", len(file.Services)
	} else if store.Problem() != nil {
		out.State = "recorded-unreadable"
	}
	raw, _ := json.Marshal(out)
	fmt.Println(string(raw))
	return 0
}

func run(args []string) int {
	flags := flag.NewFlagSet("devkit-switch", flag.ContinueOnError)
	cfg := daemon.Config{Version: version}
	mode := "0660"
	showVersion := false
	flags.StringVar(&cfg.Listen, "listen", "", "address to listen on when systemd passes no socket, e.g. 127.0.0.1:8080")
	flags.StringVar(&cfg.Control.Path, "control", "/run/devkit-switch/control.sock", "control socket path")
	flags.StringVar(&cfg.Control.Group, "control-group", "", "group that may use the control socket (root always may)")
	flags.StringVar(&mode, "control-mode", mode, "octal mode of the control socket")
	flags.StringVar(&cfg.StatePath, "state", "/var/lib/devkit-switch/state.json", "state file")
	flags.DurationVar(&cfg.ReadHeaderTimeout, "read-header-timeout", 10*time.Second, "bound for reading a request's headers")
	flags.DurationVar(&cfg.IdleTimeout, "idle-timeout", 75*time.Second, "how long a kept-alive client connection may idle")
	flags.DurationVar(&cfg.ConnectTimeout, "connect-timeout", 5*time.Second, "bound for connecting to a target")
	flags.DurationVar(&cfg.ResponseHeaderTimeout, "response-header-timeout", 60*time.Second, "bound for a target to start its answer")
	flags.DurationVar(&cfg.ShutdownTimeout, "shutdown-timeout", 30*time.Second, "how long requests in flight may finish when the switch stops")
	flags.DurationVar(&cfg.IdleGrace, "idle-grace", time.Second, "how long kept-alive connections may send one more request when the switch stops")
	flags.DurationVar(&cfg.WebSocketCloseGrace, "websocket-close-grace", time.Second, "how long each side of a WebSocket may answer a close frame")
	flags.DurationVar(&cfg.HandoverTimeout, "handover-timeout", daemon.DefaultHandoverTimeout, "how long a successor may take to serve before the handover fails")
	flags.BoolVar(&cfg.LogRequests, "log-requests", false, "log one line per request")
	flags.BoolVar(&showVersion, "version", false, "print the version and exit")
	if err := flags.Parse(args); err != nil {
		return 2
	}
	if showVersion {
		fmt.Println(version)
		return 0
	}
	parsed, err := strconv.ParseUint(mode, 8, 32)
	if err != nil {
		fmt.Fprintf(os.Stderr, "--control-mode %q is not an octal mode\n", mode)
		return 2
	}
	cfg.Control.Mode = os.FileMode(parsed)
	cfg.Logger = slog.New(slog.NewJSONHandler(os.Stdout, nil))

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := daemon.Run(ctx, cfg); err != nil {
		code := "start-failed"
		if errors.Is(err, state.ErrUnreadable) {
			code = "state-unreadable"
		}
		cfg.Logger.Error("switch refused to run", "event", "refused", "code", code, "error", err.Error())
		return 1
	}
	return 0
}

package activation

import (
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"testing"
	"time"
	"trafficswitch/internal/testkit"
)

const helperVariable = "DEVKIT_SWITCH_ACTIVATION_HELPER"

// TestHelperProcess is the activated process: it takes the passed socket and answers one request
// with the name systemd gave it. It does nothing in an ordinary run.
func TestHelperProcess(t *testing.T) {
	if os.Getenv(helperVariable) != "1" {
		return
	}
	listeners, err := Listeners(os.Getenv, os.Getpid())
	if err != nil || len(listeners) == 0 {
		os.Stdout.WriteString("not activated\n")
		os.Exit(3)
	}
	l, err := Pick(listeners, "http")
	if err != nil {
		os.Exit(4)
	}
	name := listeners[0].Name
	if os.Getenv("LISTEN_FDS") != "" {
		os.Exit(5)
	}
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		io.WriteString(w, "activated "+name)
		go os.Exit(0)
	})}
	server.Serve(l)
}

// activate starts the helper as systemd would: the socket at descriptor 3 and LISTEN_PID naming
// the process itself (the shell's $$ survives its exec).
func activate(t *testing.T, pid string) (*net.TCPListener, *exec.Cmd) {
	t.Helper()
	l, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	file, err := l.(*net.TCPListener).File()
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	cmd := exec.Command("/bin/sh", "-c", `LISTEN_PID=${PID:-$$} exec "$0" -test.run=TestHelperProcess`, os.Args[0])
	cmd.Env = append(os.Environ(), helperVariable+"=1", "LISTEN_FDS=1", "LISTEN_FDNAMES=http", "PID="+pid)
	cmd.ExtraFiles = []*os.File{file}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	return l.(*net.TCPListener), cmd
}

func TestTheSocketSystemdPassesIsServed(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	l, cmd := activate(t, "")
	client := &http.Client{Timeout: 5 * time.Second}
	res, err := client.Get("http://" + l.Addr().String() + "/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	res.Body.Close()
	if string(body) != "activated http" {
		t.Fatalf("the activated process answered %q", body)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("helper: %v", err)
	}
}

func TestSocketsMeantForAnotherProcessAreNotTaken(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	_, cmd := activate(t, "1")
	err := cmd.Wait()
	var exit *exec.ExitError
	if err == nil || !errors.As(err, &exit) || exit.ExitCode() != 3 {
		t.Fatalf("a process named by another LISTEN_PID took the socket: %v", err)
	}
}

func TestMalformedVariablesAreRefused(t *testing.T) {
	testkit.Limit(t, 20*time.Second)
	env := func(values map[string]string) Environment {
		return func(name string) string { return values[name] }
	}
	if _, err := Listeners(env(map[string]string{"LISTEN_PID": "x"}), 1); err == nil {
		t.Fatal("a non-numeric LISTEN_PID was accepted")
	}
	if _, err := Listeners(env(map[string]string{"LISTEN_PID": "7", "LISTEN_FDS": "0"}), 7); err == nil {
		t.Fatal("LISTEN_FDS=0 was accepted")
	}
	if got, err := Listeners(env(map[string]string{}), 7); err != nil || got != nil {
		t.Fatalf("a process without activation: %v %v", got, err)
	}
}

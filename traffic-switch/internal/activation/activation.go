// Package activation takes the listening sockets systemd passes to a socket-activated service
// (LISTEN_PID, LISTEN_FDS, LISTEN_FDNAMES; the descriptors start at 3). systemd keeps its own
// copy of each socket, so a restart of the service leaves the socket listening and new
// connections wait in its queue for the next process.
package activation

import (
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"syscall"
)

// firstDescriptor is SD_LISTEN_FDS_START.
const firstDescriptor = 3

// Listener is one passed socket and the name its unit gave it (FileDescriptorName=).
type Listener struct {
	Name     string
	Listener net.Listener
}

// Environment reads a variable; os.Getenv in production.
type Environment func(string) string

// Listeners returns the sockets passed to this process, or none when it was not socket activated
// (LISTEN_PID absent or naming another process). The variables are removed afterwards so a
// child does not take the sockets for its own.
func Listeners(env Environment, pid int) ([]Listener, error) {
	pidText := env("LISTEN_PID")
	if pidText == "" {
		return nil, nil
	}
	defer unset()
	owner, err := strconv.Atoi(pidText)
	if err != nil {
		return nil, fmt.Errorf("LISTEN_PID %q is not a number", pidText)
	}
	if owner != pid {
		return nil, nil
	}
	count, err := strconv.Atoi(env("LISTEN_FDS"))
	if err != nil || count < 1 {
		return nil, fmt.Errorf("LISTEN_FDS %q must be a positive number", env("LISTEN_FDS"))
	}
	names := strings.Split(env("LISTEN_FDNAMES"), ":")
	out := make([]Listener, 0, count)
	for i := range count {
		fd := firstDescriptor + i
		syscall.CloseOnExec(fd)
		name := "unknown"
		if i < len(names) && names[i] != "" {
			name = names[i]
		}
		file := os.NewFile(uintptr(fd), name)
		listener, err := net.FileListener(file)
		file.Close()
		if err != nil {
			return nil, fmt.Errorf("descriptor %d (%s) is not a listening socket: %w", fd, name, err)
		}
		out = append(out, Listener{Name: name, Listener: listener})
	}
	return out, nil
}

func unset() {
	for _, name := range []string{"LISTEN_PID", "LISTEN_FDS", "LISTEN_FDNAMES"} {
		_ = os.Unsetenv(name)
	}
}

// Pick returns the one listener named name, or the only one when there is exactly one. Two of
// the name are refused: the switch serves one public socket, and a second would be held by
// systemd and never answered.
func Pick(listeners []Listener, name string) (net.Listener, error) {
	var found net.Listener
	for _, l := range listeners {
		if l.Name != name {
			continue
		}
		if found != nil {
			return nil, fmt.Errorf("systemd passed more than one socket named %q; the switch serves one", name)
		}
		found = l.Listener
	}
	if found != nil {
		return found, nil
	}
	if len(listeners) == 1 {
		return listeners[0].Listener, nil
	}
	return nil, fmt.Errorf("systemd passed %d sockets and none is named %q (FileDescriptorName=)", len(listeners), name)
}

// Take splits off the listener named name: it returns that one, or nil, and the others.
func Take(listeners []Listener, name string) (net.Listener, []Listener) {
	var taken net.Listener
	rest := make([]Listener, 0, len(listeners))
	for _, l := range listeners {
		if taken == nil && l.Name == name {
			taken = l.Listener
			continue
		}
		rest = append(rest, l)
	}
	return taken, rest
}

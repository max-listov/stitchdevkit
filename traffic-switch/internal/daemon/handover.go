package daemon

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// HandoverEnv tells a successor that the public listener, the control listener and the readiness
// pipe are its descriptors 3, 4 and 5. An unreadable state the predecessor serves on is not passed:
// it is recorded beside the state file, and the successor reads it there like any start.
const HandoverEnv = "DEVKIT_SWITCH_HANDOVER"

// DefaultHandoverTimeout bounds how long a successor may take to say it serves.
const DefaultHandoverTimeout = 15 * time.Second

// notifyBarrierTimeout bounds how long a process that handed over waits for systemd to read the
// new main PID before it leaves.
const notifyBarrierTimeout = 5 * time.Second

// inheritance is what a successor receives from its predecessor.
type inheritance struct {
	public  net.Listener
	control net.Listener
	ready   *os.File
}

// inherited reads the sockets a predecessor passed, or nil when this process was started by
// systemd or by hand. The variables are removed, so this process's own successor gets fresh ones.
func inherited(env func(string) string) (*inheritance, error) {
	if env(HandoverEnv) != "1" {
		return nil, nil
	}
	_ = os.Unsetenv(HandoverEnv)
	out := &inheritance{}
	for i, into := range []*net.Listener{&out.public, &out.control} {
		fd := 3 + i
		syscall.CloseOnExec(fd)
		file := os.NewFile(uintptr(fd), fmt.Sprintf("inherited-%d", fd))
		listener, err := net.FileListener(file)
		file.Close()
		if err != nil {
			return nil, fmt.Errorf("descriptor %d from the predecessor is not a listening socket: %w", fd, err)
		}
		*into = listener
	}
	if unix, ok := out.control.(*net.UnixListener); ok {
		unix.SetUnlinkOnClose(false)
	}
	syscall.CloseOnExec(5)
	out.ready = os.NewFile(5, "handover-ready")
	return out, nil
}

// readyLine is what a successor writes to its predecessor once it serves.
func readyLine(version string) string {
	return fmt.Sprintf("ready %d %s\n", os.Getpid(), version)
}

// refuse tells the predecessor why this successor will not serve.
func (in *inheritance) refuse(err error) {
	_, _ = in.ready.WriteString("refused " + strings.ReplaceAll(err.Error(), "\n", " ") + "\n")
	_ = in.ready.Close()
}

type successor struct {
	pid     int
	version string
	process *os.Process
}

// rawDescriptor is a listener's descriptor as it is, without the blocking mode that File()
// followed by Fd() would put on the socket every process shares.
func rawDescriptor(l net.Listener) (uintptr, error) {
	conn, ok := l.(syscall.Conn)
	if !ok {
		return 0, fmt.Errorf("listener %s cannot be passed on", l.Addr())
	}
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0, err
	}
	var fd uintptr
	if err := raw.Control(func(d uintptr) { fd = d }); err != nil {
		return 0, err
	}
	return fd, nil
}

// startSuccessor starts the binary at the switch's own path on the same sockets and waits until
// it says it serves. A successor that refuses, exits or stays silent past the timeout is ended,
// and this process keeps serving.
//
// The sockets go to the child as they are: os/exec would hand them through File().Fd(), which
// switches the one open socket all processes share to blocking mode, and this process's own
// accept would then never return to be closed.
func startSuccessor(cfg Config, public, control net.Listener) (successor, error) {
	publicFD, err := rawDescriptor(public)
	if err != nil {
		return successor{}, err
	}
	controlFD, err := rawDescriptor(control)
	if err != nil {
		return successor{}, err
	}
	reader, writer, err := os.Pipe()
	if err != nil {
		return successor{}, err
	}
	defer reader.Close()

	argv := cfg.Successor
	if len(argv) == 0 {
		argv = append([]string{executable()}, os.Args[1:]...)
	}
	env := append(withoutHandover(os.Environ()), HandoverEnv+"=1")
	pid, err := syscall.ForkExec(argv[0], argv, &syscall.ProcAttr{
		Env:   env,
		Files: []uintptr{0, 1, 2, publicFD, controlFD, writer.Fd()},
	})
	writer.Close()
	if err != nil {
		return successor{}, fmt.Errorf("start %s: %w", argv[0], err)
	}
	process, err := os.FindProcess(pid)
	if err != nil {
		return successor{}, err
	}

	exited := make(chan error, 1)
	go func() {
		state, err := process.Wait()
		if err == nil && !state.Success() {
			err = errors.New(state.String())
		}
		exited <- err
	}()
	lines := make(chan string, 1)
	go func() {
		line, _ := bufio.NewReader(reader).ReadString('\n')
		lines <- strings.TrimSpace(line)
	}()
	timeout := cfg.HandoverTimeout
	if timeout <= 0 {
		timeout = DefaultHandoverTimeout
	}
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	end := func(reason error) (successor, error) {
		_ = process.Kill()
		<-exited
		return successor{}, reason
	}
	select {
	case line := <-lines:
		fields := strings.SplitN(line, " ", 3)
		if len(fields) == 3 && fields[0] == "ready" {
			if got, err := strconv.Atoi(fields[1]); err == nil && got == pid {
				return successor{pid: pid, version: fields[2], process: process}, nil
			}
		}
		if strings.HasPrefix(line, "refused ") {
			return end(errors.New(strings.TrimPrefix(line, "refused ")))
		}
		// Silence then the end of the pipe: the successor exited, and its exit says why.
		select {
		case err := <-exited:
			return successor{}, fmt.Errorf("the successor exited before it served: %v", err)
		case <-time.After(time.Second):
			return end(fmt.Errorf("the successor answered %q instead of ready", line))
		}
	case err := <-exited:
		return successor{}, fmt.Errorf("the successor exited before it served: %v", err)
	case <-timer.C:
		return end(fmt.Errorf("the successor did not serve within %v", timeout))
	}
}

func withoutHandover(env []string) []string {
	out := make([]string, 0, len(env))
	for _, kv := range env {
		if strings.HasPrefix(kv, HandoverEnv+"=") {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// executable is the path the process was started at, which names the binary now installed
// there: systemd starts it by its absolute path, and an update replaces the file at that path.
func executable() string {
	if filepath.IsAbs(os.Args[0]) {
		return os.Args[0]
	}
	if path, err := os.Executable(); err == nil {
		return path
	}
	return os.Args[0]
}

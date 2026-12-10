package activation

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"syscall"
	"time"
)

// Notify sends a state to the service manager over $NOTIFY_SOCKET (READY=1, MAINPID=<pid>), the
// sd_notify protocol of a Type=notify service. Without the variable, as outside systemd, it does
// nothing. The variable stays set, so the process that takes over can notify too.
func Notify(state string) error {
	return send(state, nil)
}

// Barrier returns once the service manager has processed every notification this process sent
// before it, or with an error at the timeout: the message BARRIER=1 carries the write end of a
// pipe, the manager handles messages in order and closes the descriptor once it reached this one,
// and the end of the pipe says so. A process that hands the main PID to its successor waits this
// way before it leaves, so its exit is never read as the exit of the service's main process.
func Barrier(timeout time.Duration) error {
	if os.Getenv("NOTIFY_SOCKET") == "" {
		return nil
	}
	var ends [2]int
	if err := syscall.Pipe2(ends[:], syscall.O_CLOEXEC|syscall.O_NONBLOCK); err != nil {
		return err
	}
	reader := os.NewFile(uintptr(ends[0]), "notify-barrier")
	defer reader.Close()
	err := send("BARRIER=1", syscall.UnixRights(ends[1]))
	syscall.Close(ends[1])
	if err != nil {
		return err
	}
	if err := reader.SetReadDeadline(time.Now().Add(timeout)); err != nil {
		return err
	}
	var buf [1]byte
	if _, err := reader.Read(buf[:]); errors.Is(err, os.ErrDeadlineExceeded) {
		return fmt.Errorf("the service manager did not process the notification within %v", timeout)
	}
	return nil
}

func send(state string, rights []byte) error {
	path := os.Getenv("NOTIFY_SOCKET")
	if path == "" {
		return nil
	}
	if strings.HasPrefix(path, "@") {
		path = "\x00" + path[1:]
	}
	// A raw datagram socket: the standard library refuses to send descriptors on a connected
	// datagram socket, and an unconnected one names its destination per message.
	fd, err := syscall.Socket(syscall.AF_UNIX, syscall.SOCK_DGRAM|syscall.SOCK_CLOEXEC, 0)
	if err != nil {
		return err
	}
	defer syscall.Close(fd)
	return syscall.Sendmsg(fd, []byte(state), rights, &syscall.SockaddrUnix{Name: path}, 0)
}

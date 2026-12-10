package control

import (
	"errors"
	"net"
	"sync"
	"time"
)

// Pausable is the control listener of a process that may hand it over. While paused it accepts
// nothing, so connections wait in the socket's queue for whichever process accepts next: the
// successor once it serves, or this process again when the handover failed.
type Pausable struct {
	*net.UnixListener
	mu      sync.Mutex
	paused  bool
	closed  bool
	changed chan struct{}
}

// NewPausable wraps a unix listener.
func NewPausable(l *net.UnixListener) *Pausable {
	return &Pausable{UnixListener: l, changed: make(chan struct{})}
}

func (p *Pausable) set(paused bool) {
	p.mu.Lock()
	p.paused = paused
	close(p.changed)
	p.changed = make(chan struct{})
	p.mu.Unlock()
	if paused {
		// Wakes an Accept already waiting, which then sees the pause.
		_ = p.UnixListener.SetDeadline(time.Now())
	} else {
		_ = p.UnixListener.SetDeadline(time.Time{})
	}
}

// Pause stops accepting; Resume accepts again.
func (p *Pausable) Pause()  { p.set(true) }
func (p *Pausable) Resume() { p.set(false) }

// Accept waits while paused and otherwise accepts as the listener does.
func (p *Pausable) Accept() (net.Conn, error) {
	for {
		p.mu.Lock()
		paused, closed, changed := p.paused, p.closed, p.changed
		p.mu.Unlock()
		if closed {
			return nil, net.ErrClosed
		}
		if paused {
			<-changed
			continue
		}
		conn, err := p.UnixListener.Accept()
		var timeout net.Error
		if err != nil && errors.As(err, &timeout) && timeout.Timeout() {
			continue
		}
		return conn, err
	}
}

// Close stops accepting for good and closes this process's descriptor of the socket.
func (p *Pausable) Close() error {
	p.mu.Lock()
	if !p.closed {
		p.closed = true
		close(p.changed)
		p.changed = make(chan struct{})
	}
	p.mu.Unlock()
	return p.UnixListener.Close()
}

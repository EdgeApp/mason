package wire

import (
	"errors"
	"io"
	"net"
	"sync/atomic"
	"time"

	"github.com/hashicorp/yamux"
)

// halfOpenIdle is how long a connection may carry nothing once one of its
// directions has ended.
var halfOpenIdle = 5 * time.Minute

// Pipe carries one connection between its two ends, a TCP connection and
// its inner stream, and closes both. A direction that ends is passed on as
// a half-close, and the other goes on for as long as it carries bytes: one
// that moves none for halfOpenIdle ends, so a peer that never closes its
// half holds nothing for good. A failure on either end, or of the session
// that carries the stream, ends both at once, and resets a TCP end whose
// incoming bytes it cut short, so that no reader takes part of an answer
// for all of it. That does not reach past the stream: when one Pipe's TCP
// end fails, its stream only ends (Reset), so the Pipe at the stream's
// other end passes on a plain end, and a reader there takes a cut answer
// for a whole one.
func Pipe(a, b net.Conn) {
	var half atomic.Bool
	type result struct {
		dst net.Conn
		err error
	}
	ended := make(chan result, 2)
	go func() { ended <- result{a, carry(a, b, &half)} }()
	go func() { ended <- result{b, carry(b, a, &half)} }()
	end := time.Now()
	first := <-ended
	if first.err == nil {
		half.Store(true)
		end = time.Now().Add(halfOpenIdle)
	} else {
		Reset(a)
		Reset(b)
	}
	// A yamux stream's Close is a half-close, which stops no Read: only
	// the deadline does.
	_ = a.SetDeadline(end)
	_ = b.SetDeadline(end)
	if second := <-ended; second.err != nil {
		// The first direction, when it ended well, stays whole.
		Reset(second.dst)
	}
	_ = a.Close()
	_ = b.Close()
}

// Reset closes c, a TCP connection with a reset rather than an end. A
// yamux stream has no reset to give: it is only half-closed, which the
// other side reads as an end.
func Reset(c net.Conn) {
	if t, ok := c.(interface{ SetLinger(sec int) error }); ok {
		_ = t.SetLinger(0)
	}
	_ = c.Close()
}

// carry copies src to dst until src ends, then ends dst's side. half is
// set once the other direction has ended.
func carry(dst, src net.Conn, half *atomic.Bool) error {
	buf := make([]byte, 32<<10)
	for {
		n, err := src.Read(buf)
		if n > 0 {
			if half.Load() {
				t := time.Now().Add(halfOpenIdle)
				_ = src.SetReadDeadline(t)
				_ = dst.SetWriteDeadline(t)
			}
			if _, werr := dst.Write(buf[:n]); werr != nil {
				return werr
			}
		}
		if errors.Is(err, io.EOF) {
			// yamux ends every stream this way when its session closes.
			if s, ok := src.(interface{ Session() *yamux.Session }); ok && s.Session().IsClosed() {
				return yamux.ErrSessionShutdown
			}
			if cw, ok := dst.(interface{ CloseWrite() error }); ok {
				_ = cw.CloseWrite()
			} else {
				_ = dst.Close()
			}
			return nil
		}
		if err != nil {
			return err
		}
	}
}

package wire

import (
	"bytes"
	"errors"
	"io"
	"net"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/hashicorp/yamux"
)

// tcpPair is one TCP connection, both ends.
func tcpPair(t *testing.T) (near, far *net.TCPConn) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	got := make(chan net.Conn, 1)
	go func() { c, _ := ln.Accept(); got <- c }()
	c, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	peer := <-got
	t.Cleanup(func() { _ = c.Close(); _ = peer.Close() })
	return c.(*net.TCPConn), peer.(*net.TCPConn)
}

// piped is a device's connection carried to a local service's, as the two
// engines do it: the device's end, the service's, and a channel closed
// when each Pipe returned.
func piped(t *testing.T) (device, service *net.TCPConn, done chan struct{}) {
	t.Helper()
	eng, brk := innerPair(t)
	device, node := tcpPair(t)
	service, done = pipedOver(t, eng, brk, node)
	return device, service, done
}

// pipedOver is piped over eng and brk, from node, the engine's end of the
// device's connection.
func pipedOver(t *testing.T, eng, brk *yamux.Session, node net.Conn) (service *net.TCPConn, done chan struct{}) {
	t.Helper()
	local, service := tcpPair(t)
	done = make(chan struct{}, 2)
	st, err := OpenConn(eng)
	if err != nil {
		t.Fatal(err)
	}
	go func() { Pipe(node, st); done <- struct{}{} }()
	in, _, err := AcceptStream(brk)
	if err != nil {
		t.Fatal(err)
	}
	if err := Accept(in); err != nil {
		t.Fatal(err)
	}
	go func() { Pipe(local, in); done <- struct{}{} }()
	return service, done
}

func shortIdle(t *testing.T, d time.Duration) {
	t.Helper()
	prev := halfOpenIdle
	halfOpenIdle = d
	t.Cleanup(func() { halfOpenIdle = prev })
}

func returned(t *testing.T, done chan struct{}) {
	t.Helper()
	for range 2 {
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Fatal("a Pipe did not return")
		}
	}
}

// A device that has sent its request and closed its half still gets an
// answer that takes longer than the idle bound to arrive, whole.
func TestPipe_LongAnswerAfterAHalfClose(t *testing.T) {
	shortIdle(t, 200*time.Millisecond)
	device, service, done := piped(t)
	if _, err := device.Write([]byte("ask")); err != nil {
		t.Fatal(err)
	}
	_ = device.CloseWrite()
	if got, err := io.ReadAll(service); string(got) != "ask" || err != nil {
		t.Fatalf("the service got %q, %v", got, err)
	}
	go func() {
		for range 10 {
			_, _ = service.Write([]byte("x"))
			time.Sleep(50 * time.Millisecond)
		}
		_ = service.Close()
	}()
	got, err := io.ReadAll(device)
	if err != nil || !bytes.Equal(got, bytes.Repeat([]byte("x"), 10)) {
		t.Fatalf("the device got %q, %v", got, err)
	}
	returned(t, done)
}

// endedConn is a TCP connection that tells when its write side has ended.
type endedConn struct {
	*net.TCPConn
	ended chan struct{}
}

func (c endedConn) CloseWrite() error { defer close(c.ended); return c.TCPConn.CloseWrite() }

// A link that breaks half way through an answer resets the device's
// connection, and the service's, whose request may be cut too: neither can
// take what it has for the whole. An answer that had ended stays whole.
func TestPipe_BrokenLink(t *testing.T) {
	for _, whole := range []bool{false, true} {
		eng, brk := innerPair(t)
		device, tcp := tcpPair(t)
		node := endedConn{tcp, make(chan struct{})}
		service, done := pipedOver(t, eng, brk, node)
		if _, err := service.Write([]byte("answer")); err != nil {
			t.Fatal(err)
		}
		if whole {
			_ = service.CloseWrite()
			<-node.ended
		} else if _, err := io.ReadFull(device, make([]byte, 3)); err != nil {
			t.Fatal(err)
		}
		_ = brk.Close()
		_ = device.SetReadDeadline(time.Now().Add(5 * time.Second))
		_ = service.SetReadDeadline(time.Now().Add(5 * time.Second))
		got, err := io.ReadAll(device)
		if whole && (err != nil || string(got) != "answer") {
			t.Errorf("an answer that had ended: %q, %v", got, err)
		} else if !whole && !errors.Is(err, syscall.ECONNRESET) {
			t.Errorf("the device read %q as the end of its answer: %v", got, err)
		}
		if _, err := io.ReadAll(service); !errors.Is(err, syscall.ECONNRESET) {
			t.Errorf("the service's request ended with %v", err)
		}
		_ = device.Close()
		returned(t, done)
	}
}

// The answer's stream outlives yamux's own close timeout, which knows
// nothing of the bytes still arriving.
func TestInnerConfig_NoCloseTimeout(t *testing.T) {
	if d := innerConfig().StreamCloseTimeout; d != 0 {
		t.Fatalf("a half-closed connection is reset after %v", d)
	}
}

// One left half open and idle ends.
func TestPipe_IdleHalfOpenEnds(t *testing.T) {
	shortIdle(t, 100*time.Millisecond)
	device, service, done := piped(t)
	_ = device.CloseWrite()
	returned(t, done)
	_ = service.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.ReadAll(service); err != nil && errors.Is(err, yamux.ErrTimeout) {
		t.Fatal(err)
	}
}

// A broker that cannot reach its local port refuses the connection: the
// device's end is closed both ways, so a client that only sends learns it.
func TestRefuse_EndsTheDeviceBothWays(t *testing.T) {
	eng, brk := innerPair(t)
	device, node := tcpPair(t)
	st, err := OpenConn(eng)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	go func() { Pipe(node, st); close(done) }()
	in, _, err := AcceptStream(brk)
	if err != nil {
		t.Fatal(err)
	}
	Refuse(in, Refusal{Code: "DAEMON_UNAVAILABLE", Message: "nothing listens"})
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the connection outlived its refusal")
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := device.Write([]byte("line")); err != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the device still writes to a refused connection")
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, s := range []*yamux.Session{eng, brk} {
		for s.NumStreams() > 0 {
			if time.Now().After(deadline) {
				t.Fatalf("%d streams left", s.NumStreams())
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
}

// Conn's first read: the refusal itself, and an answer that is no line.
func TestConn_Answers(t *testing.T) {
	eng, brk := innerPair(t)
	for _, c := range []struct {
		answer string
		check  func(error) bool
	}{
		{`{"refused":{"code":"X","message":"no"}}` + "\n", func(err error) bool { r := new(Refusal); return errors.As(err, &r) && r.Error() == "no (X)" }},
		{"nope\n", func(err error) bool { return err != nil && !errors.Is(err, io.EOF) }},
		{"", func(err error) bool { return errors.Is(err, io.EOF) }},
	} {
		st, err := OpenConn(eng)
		if err != nil {
			t.Fatal(err)
		}
		in, _, err := AcceptStream(brk)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = in.Write([]byte(c.answer))
		_ = in.Close()
		if _, err := st.Read(make([]byte, 8)); !c.check(err) {
			t.Errorf("%q: %v", c.answer, err)
		}
		_ = st.Close()
	}
}

// A stream takes far more than yamux's default window before its sender
// waits, so a bundle does not wait a round trip for every 256 KiB.
func TestConfig_Window(t *testing.T) {
	eng, brk := innerPair(t)
	st, err := OpenConn(eng)
	if err != nil {
		t.Fatal(err)
	}
	in, _, err := AcceptStream(brk)
	if err != nil {
		t.Fatal(err)
	}
	// Reading a byte sends the window; nothing is read after it.
	_, _ = st.Write([]byte("x"))
	if _, err := io.ReadFull(in, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	_ = st.SetWriteDeadline(time.Now().Add(3 * time.Second))
	if n, err := st.Write(make([]byte, 3<<20)); err != nil {
		t.Fatalf("the sender stopped after %d bytes: %v", n, err)
	}
}

// slowLink is one direction of a link that carries rate bytes a second and
// takes held bytes before its writer waits, as a socket's send buffer does.
type slowLink struct {
	net.Conn
	rate, held int

	mu     sync.Mutex
	room   *sync.Cond
	queued []byte
	closed bool
}

func newSlowLink(c net.Conn, rate, held int) *slowLink {
	l := &slowLink{Conn: c, rate: rate, held: held}
	l.room = sync.NewCond(&l.mu)
	go l.run()
	return l
}

func (l *slowLink) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for len(l.queued) >= l.held && !l.closed {
		l.room.Wait()
	}
	if l.closed {
		return 0, io.ErrClosedPipe
	}
	l.queued = append(l.queued, p...)
	return len(p), nil
}

func (l *slowLink) Close() error {
	l.mu.Lock()
	l.closed = true
	l.room.Broadcast()
	l.mu.Unlock()
	return l.Conn.Close()
}

func (l *slowLink) run() {
	last := time.Now()
	for {
		time.Sleep(time.Millisecond)
		now := time.Now()
		l.mu.Lock()
		n := min(len(l.queued), int(now.Sub(last).Seconds()*float64(l.rate)))
		out := append([]byte(nil), l.queued[:n]...)
		l.queued = l.queued[n:]
		l.room.Broadcast()
		closed := l.closed
		l.mu.Unlock()
		last = now
		if _, err := l.Conn.Write(out); closed || err != nil {
			return
		}
	}
}

// A bundle on a slow uplink (1 Mbit/s, 4 MiB of it in the socket) keeps the
// broker's session: the keepalive's ping, and another forward's stream,
// wait behind what was sent before them. Everything runs 50 times as fast.
func TestConfig_SlowUplink(t *testing.T) {
	const speed = 50
	cfg := func() *yamux.Config {
		c := Config()
		c.KeepAliveInterval /= speed
		c.ConnectionWriteTimeout /= speed
		c.StreamOpenTimeout /= speed
		return c
	}
	a, b := net.Pipe()
	brk, err := yamux.Client(newSlowLink(a, speed*1e6/8, 4<<20), cfg())
	if err != nil {
		t.Fatal(err)
	}
	defer brk.Close()
	eng, err := yamux.Server(b, cfg())
	if err != nil {
		t.Fatal(err)
	}
	defer eng.Close()
	const size = 8 << 20
	got := make(chan int64, 2)
	go func() {
		for {
			st, err := eng.AcceptStream()
			if err != nil {
				return
			}
			go func() { n, _ := io.Copy(io.Discard, st); got <- n }()
		}
	}()
	// Two forwards fill the link, and a third opens behind them.
	for range 2 {
		go func() {
			st, err := brk.OpenStream()
			for n := 0; n < size && err == nil; n += 32 << 10 {
				_, err = st.Write(make([]byte, 32<<10))
			}
			if err != nil {
				t.Errorf("a bundle: %v (session closed: %v)", err, brk.IsClosed())
				return
			}
			_ = st.Close()
		}()
	}
	time.Sleep(time.Second)
	if _, err := brk.OpenStream(); err != nil {
		t.Fatalf("another forward's stream: %v", err)
	}
	for range 2 {
		select {
		case n := <-got:
			if n != size || brk.IsClosed() {
				t.Fatalf("%d bytes of %d arrived (session closed: %v)", n, size, brk.IsClosed())
			}
		case <-time.After(20 * time.Second):
			t.Fatal("a bundle never arrived")
		}
	}
}

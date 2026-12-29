package forward

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/hashicorp/yamux"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
)

// Defaults of the broker's timings.
const (
	// DefaultIdle is how long the broker runs holding no forward.
	DefaultIdle = 60 * time.Second
	// OwnerEvery is how often the broker checks each forward's owner.
	OwnerEvery = 10 * time.Second
	// BackoffMin and BackoffMax bound the wait between reconnects: 1 s,
	// doubling, at most 30 s.
	BackoffMin = time.Second
	BackoffMax = 30 * time.Second
	// AttachWait is how long add waits for the node to see the forward's
	// stream.
	AttachWait = 15 * time.Second
	// RemoveFor is how long the broker goes on asking a node to delete a
	// forward: after that it forgets it, and the node drops it when its
	// lease ends.
	RemoveFor = 10 * time.Minute
	// dialLocal bounds the dial of a forward's local port.
	dialLocal = 5 * time.Second
	// exitWait bounds the deletion of the forwards a stopped broker still
	// holds: shorter than StartWait, so a caller starting the next broker
	// outwaits it.
	exitWait = 3 * time.Second
	// answerWait bounds how long an exiting broker still accepts the
	// callers already connected to its socket.
	answerWait = 50 * time.Millisecond
)

// ErrLocked is a broker that cannot start because another holds the lock.
var ErrLocked = errors.New("another forward broker holds the lock")

// Options configure a Broker. Zero timings take the defaults.
type Options struct {
	Paths  Paths
	Remote Remote
	// Master names the master in status and the log.
	Master string
	Idle   time.Duration
	// OwnerEvery, BackoffMin, BackoffMax, AttachWait and RemoveFor
	// replace the defaults (tests).
	OwnerEvery time.Duration
	BackoffMin time.Duration
	BackoffMax time.Duration
	AttachWait time.Duration
	RemoveFor  time.Duration
	// Sleep waits between reconnects (tests record it).
	Sleep func(ctx context.Context, d time.Duration) error
	// Alive reports whether a process runs; nil is daemon.PIDAlive.
	Alive func(pid int) bool
	// Lock is the broker's lock, already held (handed over by the
	// caller that started it); nil takes it.
	Lock *os.File
	// Log receives the broker's log lines; nil writes Paths.Log, rotated
	// at LogLimit.
	Log io.Writer
}

// entry is one forward the broker carries. Its fields past addedAt are
// under Broker.mu.
type entry struct {
	info    Info
	addedAt time.Time
	// ln is where the broker listens for a forward toward the device, for
	// as long as it has the forward; nil for one toward the agent.
	ln net.Listener
	// link is the forward's stream while it is open, and opening is set
	// while one is being opened.
	link    *link
	opening bool
	// lastErr is why the forward has no stream, when the node or the
	// session said so.
	lastErr error
	// endErr is why its node ended the forward for good, when it said so.
	endErr error
	// removing is why the forward is to go, once it is, and since when:
	// it is kept, without a stream, until its node has deleted it.
	removing string
	since    time.Time
}

func (e *entry) key() leaseKey { return leaseKey{lease: e.info.Lease, device: e.info.Device} }

// unlisten closes the local listener of a forward toward the device, which
// frees its port.
func (e *entry) unlisten() {
	if e.ln != nil {
		_ = e.ln.Close()
	}
}

// link is a forward's stream on the session, and the inner session over
// it whose streams are the forward's connections: the node opens them for a
// forward toward the agent, the broker for one toward the device.
type link struct {
	st     *yamux.Stream
	inner  *yamux.Session
	opened time.Time
}

// close ends l without waiting, so it may be called under Broker.mu: a
// yamux session's Close waits for its reader, which over a stream (whose
// own Close is only a half-close) ends when the far end closes too, or at
// a read deadline, and the close itself is a write to the master.
func (l *link) close() {
	go func() {
		_ = l.st.SetReadDeadline(time.Now())
		_ = l.inner.Close()
	}()
}

// leaseKey names a lease on a device: its forwards are listed, and so
// retried, together.
type leaseKey struct{ lease, device string }

// leaseRetry is the wait before a lease's streams are next reopened after
// one closed on a live session, and whether that wait is under way.
type leaseRetry struct {
	wait    time.Duration
	pending bool
}

// Broker carries its callers' forwards over one session to the master.
type Broker struct {
	o       Options
	log     *logger
	started time.Time

	mu        sync.Mutex
	forwards  map[string]*entry
	retries   map[leaseKey]*leaseRetry
	pending   int  // adds under way: the broker is not idle
	exiting   bool // it takes no more calls
	idleSince time.Time
	sess      *yamux.Session
	conn      string // connecting, connected, reconnecting
	lastErr   string
	// sessUp is closed when a session is up, and replaced when it drops.
	sessUp chan struct{}
	// reading holds the control connections whose request has not come.
	reading map[net.Conn]struct{}
	calls   sync.WaitGroup

	// ctx is the broker's life; requests outlives it, so that an exiting
	// broker still deletes the forwards it holds.
	ctx      context.Context
	cancel   context.CancelFunc
	requests context.Context
}

// NewBroker is a broker with o's settings; Run runs it.
func NewBroker(o Options) *Broker {
	if o.Idle <= 0 {
		o.Idle = DefaultIdle
	}
	if o.OwnerEvery <= 0 {
		o.OwnerEvery = OwnerEvery
	}
	if o.BackoffMin <= 0 {
		o.BackoffMin = BackoffMin
	}
	if o.BackoffMax <= 0 {
		o.BackoffMax = BackoffMax
	}
	if o.AttachWait <= 0 {
		o.AttachWait = AttachWait
	}
	if o.Sleep == nil {
		o.Sleep = sleepCtx
	}
	if o.RemoveFor <= 0 {
		o.RemoveFor = RemoveFor
	}
	if o.Alive == nil {
		o.Alive = daemon.PIDAlive
	}
	return &Broker{o: o, forwards: map[string]*entry{}, retries: map[leaseKey]*leaseRetry{}, reading: map[net.Conn]struct{}{},
		conn: "connecting", sessUp: make(chan struct{})}
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}

// Run takes the lock (ErrLocked when another broker holds it), listens on
// the socket, and carries forwards until it has held none for the idle
// time or ctx ends. It then deletes the forwards it still holds, closes the
// session, removes the socket, releases the lock and returns nil.
func (b *Broker) Run(ctx context.Context) error {
	p := b.o.Paths
	if err := p.ensureDir(); err != nil {
		return err
	}
	lock := b.o.Lock
	if lock == nil {
		var err error
		if lock, err = fsage.TryLockFile(p.Lock); err != nil {
			if errors.Is(err, fsage.ErrLocked) {
				return fmt.Errorf("%w (%s)", ErrLocked, p.Lock)
			}
			return err
		}
	} else if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = lock.Close()
		return fmt.Errorf("%w (%s): %v", ErrLocked, p.Lock, err)
	}
	defer fsage.UnlockFile(lock)

	out := b.o.Log
	if out == nil {
		rl, err := openLog(p.Log, LogLimit)
		if err != nil {
			return err
		}
		defer rl.Close()
		out = rl
	}
	b.log = &logger{out: out, now: time.Now}

	// A socket file left by a broker that died is stale: this broker
	// holds the lock, so nobody else serves it.
	_ = os.Remove(p.Sock)
	ln, err := net.Listen("unix", p.Sock)
	if err != nil {
		return err
	}
	if err := os.Chmod(p.Sock, 0o600); err != nil {
		_ = ln.Close()
		return err
	}
	defer os.Remove(p.Sock)

	b.ctx, b.cancel = context.WithCancel(ctx)
	defer b.cancel()
	var stop context.CancelFunc
	b.requests, stop = context.WithCancel(context.WithoutCancel(ctx))
	defer stop()
	b.started = time.Now()
	b.mu.Lock()
	b.idleSince = b.started
	b.mu.Unlock()
	b.log.printf("broker %d started for %s (idle exit %s)", os.Getpid(), b.o.Master, b.o.Idle)

	var wg sync.WaitGroup
	served := make(chan struct{})
	wg.Add(2)
	go func() { defer close(served); b.serve(ln) }()
	go func() { defer wg.Done(); b.connectLoop() }()
	go func() { defer wg.Done(); b.ownerLoop() }()

	b.idleLoop()
	b.mu.Lock()
	b.exiting = true
	for c := range b.reading {
		_ = c.SetReadDeadline(time.Now())
	}
	b.mu.Unlock()
	b.cancel()
	// No caller reaches the socket from here on, and one that already has
	// is told that this broker is exiting (serve, handle).
	_ = os.Remove(p.Sock)
	_ = ln.(*net.UnixListener).SetDeadline(time.Now().Add(answerWait))
	<-served
	b.deleteAll()
	stop()
	wg.Wait()
	b.calls.Wait()
	b.mu.Lock()
	for _, e := range b.forwards {
		if e.link != nil {
			e.link.close()
		}
	}
	b.mu.Unlock()
	b.log.printf("broker %d exits", os.Getpid())
	return nil
}

// idleLoop returns when ctx ends, or when the broker has held no forward
// and run no add for the idle time.
func (b *Broker) idleLoop() {
	tick := b.o.Idle / 10
	if tick > time.Second {
		tick = time.Second
	}
	if tick < 10*time.Millisecond {
		tick = 10 * time.Millisecond
	}
	t := time.NewTicker(tick)
	defer t.Stop()
	for {
		select {
		case <-b.ctx.Done():
			return
		case <-t.C:
		}
		b.mu.Lock()
		idle := len(b.forwards) == 0 && b.pending == 0 && time.Since(b.idleSince) >= b.o.Idle
		if idle {
			// Under the lock an add checks it with: none starts now.
			b.exiting = true
		}
		b.mu.Unlock()
		if idle {
			b.log.printf("no forward for %s: exiting", b.o.Idle)
			return
		}
	}
}

// ---------------------------------------------------------------------
// The session

// connectLoop keeps one session to the master: it dials, reopens every
// forward's stream, waits for the session to close, and dials again after
// a backoff of BackoffMin doubling to BackoffMax, which starts over once a
// session has lasted longer than BackoffMax.
func (b *Broker) connectLoop() {
	backoff := time.Duration(0)
	for b.ctx.Err() == nil {
		if backoff > 0 {
			if b.o.Sleep(b.ctx, backoff) != nil {
				return
			}
		}
		conn, err := b.o.Remote.Session(b.ctx)
		if err != nil {
			b.mu.Lock()
			b.lastErr = err.Error()
			b.mu.Unlock()
			b.log.printf("session: %v", err)
			backoff = nextBackoff(backoff, b.o.BackoffMin, b.o.BackoffMax)
			continue
		}
		sess, err := wire.Client(conn)
		if err != nil {
			_ = conn.Close()
			backoff = nextBackoff(backoff, b.o.BackoffMin, b.o.BackoffMax)
			continue
		}
		up := time.Now()
		b.mu.Lock()
		b.sess, b.conn, b.lastErr = sess, "connected", ""
		close(b.sessUp)
		n, leases := len(b.forwards), map[leaseKey]bool{}
		for _, e := range b.forwards {
			leases[e.key()] = true
		}
		b.mu.Unlock()
		b.log.printf("session connected; reopening %d forward(s)", n)
		for k := range leases {
			go b.reconcile(k)
		}
		select {
		case <-sess.CloseChan():
		case <-b.ctx.Done():
			closeWithin(sess, time.Second)
		}
		b.mu.Lock()
		b.sess, b.conn = nil, "reconnecting"
		b.sessUp = make(chan struct{})
		for _, e := range b.forwards {
			e.link = nil
		}
		b.mu.Unlock()
		if b.ctx.Err() == nil {
			b.log.printf("session closed; reconnecting")
			if time.Since(up) > b.o.BackoffMax {
				backoff = 0
			}
			backoff = nextBackoff(backoff, b.o.BackoffMin, b.o.BackoffMax)
		}
	}
}

// closeWithin closes sess, waiting at most d: a master that is away never
// answers the WebSocket's closing handshake.
func closeWithin(sess *yamux.Session, d time.Duration) {
	done := make(chan struct{})
	go func() { defer close(done); _ = sess.Close() }()
	select {
	case <-done:
	case <-time.After(d):
	}
}

func nextBackoff(cur, lo, hi time.Duration) time.Duration {
	if cur < lo {
		return lo
	}
	if cur*2 > hi {
		return hi
	}
	return cur * 2
}

func (b *Broker) entriesLocked() []*entry {
	out := make([]*entry, 0, len(b.forwards))
	for _, e := range b.forwards {
		out = append(out, e)
	}
	return out
}

// waitSession is the session, waiting up to d for one.
func (b *Broker) waitSession(d time.Duration) (*yamux.Session, error) {
	t := time.NewTimer(d)
	defer t.Stop()
	for {
		b.mu.Lock()
		sess, up := b.sess, b.sessUp
		b.mu.Unlock()
		if sess != nil && !sess.IsClosed() {
			return sess, nil
		}
		select {
		case <-up:
		case <-t.C:
			b.mu.Lock()
			last := b.lastErr
			b.mu.Unlock()
			if last == "" {
				last = "not connected"
			}
			return nil, daemon.Errorf(daemon.CodeDaemonUnavailable, "the master's forward session is down: %s", last)
		case <-b.ctx.Done():
			return nil, daemon.Errorf(daemon.CodeInterrupted, "the forward broker is exiting")
		}
	}
}

// openStream opens e's stream on sess unless it has one, or one is being
// opened: the header, then the inner session whose streams are the
// forward's connections. A failure is e's lastErr, and is retried.
func (b *Broker) openStream(sess *yamux.Session, e *entry) {
	b.mu.Lock()
	if b.forwards[e.info.Forward] != e || e.removing != "" || e.link != nil || e.opening {
		b.mu.Unlock()
		return
	}
	e.opening = true
	b.mu.Unlock()
	l, err := dialLink(sess, wire.Header{Forward: e.info.Forward, Device: e.info.Device, Lease: e.info.Lease})
	b.mu.Lock()
	e.opening = false
	wanted := b.forwards[e.info.Forward] == e && e.removing == ""
	if err == nil && wanted && b.sess == sess {
		e.link = l
		b.mu.Unlock()
		go b.serveInner(e, l)
		return
	}
	if err != nil {
		e.lastErr = err
	}
	b.mu.Unlock()
	if err != nil {
		b.log.printf("forward %s: opening its stream: %v", e.info.Forward, err)
	} else {
		l.close()
	}
	if wanted {
		b.retry(e.key())
	}
}

// dialLink opens the stream h names on sess.
func dialLink(sess *yamux.Session, h wire.Header) (*link, error) {
	st, err := sess.OpenStream()
	if err != nil {
		return nil, err
	}
	if err := wire.WriteLine(st, h); err != nil {
		_ = st.Close()
		return nil, err
	}
	inner, err := wire.InnerServer(st)
	if err != nil {
		_ = st.Close()
		return nil, err
	}
	return &link{st: st, inner: inner, opened: time.Now()}, nil
}

// serveInner carries l's connections to e's local port until the forward
// ends (dropped) or the stream closes or is refused (reconciled). The node
// opens none for a forward toward the device: there it only waits for the
// end.
func (b *Broker) serveInner(e *entry, l *link) {
	var refused *wire.Refusal
	for {
		st, ended, err := wire.AcceptStream(l.inner)
		switch {
		case ended != "":
			why := "ended: " + ended
			if errors.As(err, &refused) {
				why += ": " + refused.Error()
				b.mu.Lock()
				e.endErr = daemon.Errorf(daemon.Code(refused.Code), "%s", refused.Message)
				b.mu.Unlock()
			}
			b.drop(e, why)
			return
		case err == nil && e.ln != nil:
			wire.Refuse(st, wire.Refusal{Code: string(daemon.CodeUsage), Message: "the forward is toward the device"})
			continue
		case err == nil:
			go bridge(st, e.info.Local)
			continue
		case errors.As(err, &refused):
			b.log.printf("forward %s: refused: %v", e.info.Forward, refused)
		case !l.inner.IsClosed():
			// One connection's stream failed: the others go on.
			continue
		}
		break
	}
	l.close()
	b.mu.Lock()
	current := b.forwards[e.info.Forward] == e && e.link == l
	if current {
		e.link = nil
		if refused != nil {
			e.lastErr = daemon.Errorf(daemon.Code(refused.Code), "%s", refused.Message)
		}
		// A stream that lasted was no failed attempt: the wait starts over.
		if r := b.retries[e.key()]; r != nil && time.Since(l.opened) > b.o.BackoffMax {
			r.wait = 0
		}
	}
	b.mu.Unlock()
	// Its stream closed with the session still up: ask the node what
	// became of it.
	if current {
		b.retry(e.key())
	}
}

// retry reconciles lease k after its backoff, unless that is already to
// come, or the session is down: the next one reconciles every lease.
func (b *Broker) retry(k leaseKey) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.sess == nil || b.sess.IsClosed() {
		return
	}
	r := b.retries[k]
	if r == nil {
		r = &leaseRetry{}
		b.retries[k] = r
	}
	if r.pending {
		return
	}
	r.pending = true
	r.wait = nextBackoff(r.wait, b.o.BackoffMin, b.o.BackoffMax)
	go func(wait time.Duration) {
		if b.o.Sleep(b.ctx, wait) != nil {
			return
		}
		b.mu.Lock()
		r.pending = false
		b.mu.Unlock()
		b.reconcile(k)
	}(r.wait)
}

// reconcile asks the node, in one request, for lease k's forwards, when
// any of them is without a stream: each that is gone (its lease ended, or
// the node no longer knows it) is dropped; each other's stream is opened
// again on the current session. With no session it does nothing: the next
// one reconciles every lease.
func (b *Broker) reconcile(k leaseKey) {
	b.mu.Lock()
	sess := b.sess
	var down []*entry
	for _, e := range b.forwards {
		if e.key() == k && e.link == nil && !e.opening && e.removing == "" {
			down = append(down, e)
		}
	}
	b.mu.Unlock()
	if len(down) == 0 || sess == nil || sess.IsClosed() {
		return
	}
	ctx, cancel := context.WithTimeout(b.ctx, requestTimeout)
	defer cancel()
	list, err := b.o.Remote.List(ctx, k.device, k.lease)
	if err != nil {
		if gone(err) {
			for _, e := range down {
				b.drop(e, "the node no longer has it: "+err.Error())
			}
			return
		}
		b.log.printf("lease %s on %s: listing its forwards: %v; retrying", k.lease, k.device, err)
		b.retry(k)
		return
	}
	held := map[string]bool{}
	for _, f := range list {
		held[f.ID] = true
	}
	for _, e := range down {
		if held[e.info.Forward] {
			b.openStream(sess, e)
		} else {
			b.drop(e, "the node no longer lists it")
		}
	}
}

// bridge carries a device connection's stream to the local port, or ends
// the device's connection when nothing answers there.
func bridge(st *yamux.Stream, local string) {
	c, err := net.DialTimeout("tcp", local, dialLocal)
	if err != nil {
		wire.Refuse(st, wire.Refusal{Code: string(daemon.CodeDaemonUnavailable), Message: err.Error()})
		return
	}
	if err := wire.Accept(st); err != nil {
		_ = c.Close()
		_ = st.Close()
		return
	}
	wire.Pipe(c, st)
}

// acceptRetry is the wait after a listener failed to accept a connection:
// the machine is out of descriptors, say.
const acceptRetry = 50 * time.Millisecond

// acceptLocal carries each connection made to e's listener to the device,
// until the listener closes. One made while the forward has no stream is
// closed at once: the listener stays through a reconnect.
func (b *Broker) acceptLocal(e *entry) {
	for {
		c, err := e.ln.Accept()
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			b.log.printf("forward %s: accepting on %s: %v", e.info.Forward, e.info.Local, err)
			time.Sleep(acceptRetry)
			continue
		}
		b.mu.Lock()
		l := e.link
		b.mu.Unlock()
		if l == nil {
			_ = c.Close()
			continue
		}
		go b.carryToDevice(e, l, c)
	}
}

// carryToDevice carries c, made to e's listener, over a stream of its own on
// l. The node refuses the stream when it cannot reach the target, or carries
// as many connections as one forward may: that ends c alone.
func (b *Broker) carryToDevice(e *entry, l *link, c net.Conn) {
	st, err := wire.OpenConn(l.inner)
	if err != nil {
		wire.Reset(c)
		return
	}
	wire.Pipe(c, &toDeviceConn{Conn: st, refused: func(r *wire.Refusal) {
		b.log.printf("forward %s: a connection to %s was refused: %v", e.info.Forward, e.info.Target, r)
	}})
}

// toDeviceConn is a wire.Conn that tells refused when the node refused it.
type toDeviceConn struct {
	*wire.Conn
	refused func(*wire.Refusal)
}

func (c *toDeviceConn) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	var r *wire.Refusal
	if errors.As(err, &r) {
		c.refused(r)
	}
	return n, err
}

// drop forgets e, closing its stream and its listener.
func (b *Broker) drop(e *entry, why string) {
	b.mu.Lock()
	if b.forwards[e.info.Forward] != e {
		b.mu.Unlock()
		return
	}
	delete(b.forwards, e.info.Forward)
	l := e.link
	e.link, e.removing = nil, ""
	last := true
	for _, o := range b.forwards {
		last = last && o.key() != e.key()
	}
	if last {
		delete(b.retries, e.key())
	}
	if len(b.forwards) == 0 {
		b.idleSince = time.Now()
	}
	b.mu.Unlock()
	e.unlisten()
	if l != nil {
		l.close()
	}
	b.log.printf("forward %s (%s, lease %s) dropped: %s", e.info.Forward, e.info.Device, e.info.Lease, why)
}

// ---------------------------------------------------------------------
// Owners

// ownerLoop removes, every OwnerEvery, each forward whose owner exited,
// and tries again to remove those a node has not deleted.
func (b *Broker) ownerLoop() {
	t := time.NewTicker(b.o.OwnerEvery)
	defer t.Stop()
	for {
		select {
		case <-b.ctx.Done():
			return
		case <-t.C:
		}
		b.checkOwners()
	}
}

func (b *Broker) checkOwners() {
	why := map[*entry]string{}
	b.mu.Lock()
	for _, e := range b.forwards {
		if e.removing != "" {
			why[e] = e.removing
		} else if e.info.OwnerPid > 0 && !b.o.Alive(e.info.OwnerPid) {
			why[e] = fmt.Sprintf("its owner %d exited", e.info.OwnerPid)
		}
	}
	b.mu.Unlock()
	b.removeAll(why)
}

// removeAll removes each forward for its reason, at once.
func (b *Broker) removeAll(why map[*entry]string) {
	var wg sync.WaitGroup
	for e, w := range why {
		wg.Add(1)
		go func() { defer wg.Done(); _ = b.remove(e, w) }()
	}
	wg.Wait()
}

// deleteAll removes every forward the exiting broker holds, those of the
// adds still under way included, within exitWait: nobody could remove them
// after it, and each would keep one of its lease's slots.
func (b *Broker) deleteAll() {
	done := make(chan struct{})
	go func() {
		defer close(done)
		why := map[*entry]string{}
		b.mu.Lock()
		for _, e := range b.forwards {
			why[e] = "the broker is exiting"
		}
		b.mu.Unlock()
		b.removeAll(why)
		// An add meets b.ctx's end, and removes its own.
		b.calls.Wait()
	}()
	select {
	case <-done:
	case <-time.After(exitWait):
	}
}

// remove closes e's stream and listener and deletes it on its node, then
// drops it. A
// deletion that fails is returned, and tried again by the owner loop, and
// by the next rm, until the node confirms it or RemoveFor has passed: until
// then the forward holds a port of the node and a slot of its lease.
func (b *Broker) remove(e *entry, why string) error {
	b.mu.Lock()
	if b.forwards[e.info.Forward] != e {
		b.mu.Unlock()
		return nil
	}
	if e.removing == "" {
		e.removing, e.since = why, time.Now()
	}
	why, since := e.removing, e.since
	l := e.link
	e.link = nil
	b.mu.Unlock()
	e.unlisten()
	if l != nil {
		l.close()
	}
	ctx, cancel := context.WithTimeout(b.requests, requestTimeout)
	defer cancel()
	err := b.o.Remote.Delete(ctx, e.info.Device, e.info.Lease, e.info.Forward)
	if err != nil && !gone(err) {
		b.log.printf("forward %s: deleting it on its node: %v", e.info.Forward, err)
		if time.Since(since) > b.o.RemoveFor {
			b.drop(e, why+"; its node never deleted it")
		}
		return err
	}
	b.drop(e, why)
	return nil
}

// ---------------------------------------------------------------------
// The control socket

// serve answers callers until the listener's deadline, which Run sets as
// the broker exits.
func (b *Broker) serve(ln net.Listener) {
	for {
		c, err := ln.Accept()
		if err != nil {
			_ = ln.Close()
			return
		}
		b.calls.Add(1)
		go func() { defer b.calls.Done(); b.handle(c) }()
	}
}

func (b *Broker) handle(c net.Conn) {
	defer c.Close()
	wait := 10 * time.Second
	b.mu.Lock()
	if b.exiting {
		wait = answerWait
	}
	_ = c.SetReadDeadline(time.Now().Add(wait))
	b.reading[c] = struct{}{}
	b.mu.Unlock()
	line, err := bufio.NewReaderSize(c, 64<<10).ReadBytes('\n')
	b.mu.Lock()
	delete(b.reading, c)
	exiting := b.exiting
	b.mu.Unlock()
	var req Request
	var res *Response
	switch {
	case exiting:
		res = exitingResponse()
	case err != nil:
		return
	default:
		if err := json.Unmarshal(line, &req); err != nil {
			res = failed(daemon.Errorf(daemon.CodeUsage, "forward broker: %v", err))
		} else {
			res = b.answer(req)
		}
	}
	data, _ := json.Marshal(res)
	_ = c.SetWriteDeadline(time.Now().Add(10 * time.Second))
	_, _ = c.Write(append(data, '\n'))
}

// exitingResponse is an exiting broker's answer to any call: nothing was
// done, and the caller starts the next broker (Add).
func exitingResponse() *Response {
	r := failed(daemon.Errorf(daemon.CodeInterrupted, "the forward broker is exiting"))
	r.Exiting = true
	return r
}

func failed(err error) *Response {
	var de *daemon.Error
	if !errors.As(err, &de) {
		de = daemon.WrapErr(daemon.CodeCommandFailed, err)
	}
	return &Response{Error: &de.ErrorBody}
}

func (b *Broker) answer(req Request) *Response {
	switch req.Op {
	case OpStatus:
		return &Response{OK: true, Status: b.status()}
	case OpList:
		return &Response{OK: true, Forwards: b.list(req.Lease)}
	case OpAdd, OpAddToDevice:
		info, err := b.add(req)
		if errors.Is(err, errExiting) {
			return exitingResponse()
		}
		if err != nil {
			return failed(err)
		}
		return &Response{OK: true, Forward: info}
	case OpRemove:
		b.mu.Lock()
		e := b.forwards[req.Forward]
		b.mu.Unlock()
		if e == nil {
			return failed(daemon.Errorf(daemon.CodeDeviceNotFound, "this broker has no forward %s", req.Forward))
		}
		if err := b.remove(e, "removed"); err != nil {
			return failed(err)
		}
		return &Response{OK: true, Forward: b.infoOf(e)}
	}
	return failed(unknownOp(req.Op))
}

func (b *Broker) status() *Status {
	b.mu.Lock()
	defer b.mu.Unlock()
	return &Status{Running: true, Pid: os.Getpid(), UptimeSec: int(time.Since(b.started).Seconds()),
		Forwards: len(b.forwards), Master: b.o.Master, Connection: b.conn, LastError: b.lastErr}
}

func (b *Broker) infoOf(e *entry) *Info {
	b.mu.Lock()
	info := e.info
	info.Attached = e.link != nil && !e.link.inner.IsClosed()
	info.Removing = e.removing != ""
	b.mu.Unlock()
	info.OwnerAlive = info.OwnerPid <= 0 || b.o.Alive(info.OwnerPid)
	return &info
}

// list is the forwards, oldest first, only lease's when it is not empty.
func (b *Broker) list(lease string) []Info {
	b.mu.Lock()
	es := b.entriesLocked()
	b.mu.Unlock()
	sort.Slice(es, func(i, j int) bool {
		if !es[i].addedAt.Equal(es[j].addedAt) {
			return es[i].addedAt.Before(es[j].addedAt)
		}
		return es[i].info.Forward < es[j].info.Forward
	})
	out := []Info{}
	for _, e := range es {
		if lease == "" || e.info.Lease == lease {
			out = append(out, *b.infoOf(e))
		}
	}
	return out
}

// errExiting is an add that came as the broker decided to exit.
var errExiting = errors.New("the forward broker is exiting")

// DefaultListen is where a forward toward the device listens when no
// address is given: a port the system picks.
const DefaultListen = "127.0.0.1:0"

// CheckToDevice is USAGE unless target is one a forward toward the device
// takes, and listen, when given, a port of 127.0.0.1 (0 for one the system
// picks).
func CheckToDevice(target, listen string) *daemon.Error {
	if _, e := daemon.ParseForwardTarget(target); e != nil {
		return e
	}
	if listen == "" {
		return nil
	}
	host, port, err := net.SplitHostPort(listen)
	if err != nil || host != "127.0.0.1" {
		return daemon.Errorf(daemon.CodeUsage, "--local %q: a forward toward the device listens on 127.0.0.1:<port> only", listen)
	}
	if n, err := strconv.Atoi(port); err != nil || n < 0 || n > 65535 {
		return daemon.Errorf(daemon.CodeUsage, "--local %q: the port is not 0-65535", listen)
	}
	return nil
}

// listenLocal opens the listener req's forward toward the device takes its
// connections on. A given port that already answers is in use: macOS would
// let this listener bind beside a service on every address (Go sets
// SO_REUSEADDR) and take its local clients.
func listenLocal(req Request) (net.Listener, error) {
	if e := CheckToDevice(req.Target, req.Local); e != nil {
		return nil, e
	}
	listen := req.Local
	if listen == "" {
		listen = DefaultListen
	}
	if _, port, _ := net.SplitHostPort(listen); strings.Trim(port, "0") != "" && answers(listen) {
		return nil, daemon.Errorf(daemon.CodeCommandFailed, "listen tcp4 %s: address already in use", listen)
	}
	ln, err := net.Listen("tcp4", listen)
	if err != nil {
		return nil, daemon.WrapErr(daemon.CodeCommandFailed, err)
	}
	return ln, nil
}

// answers reports whether something accepts a connection to addr, on this
// machine.
func answers(addr string) bool {
	c, err := net.DialTimeout("tcp4", addr, dialLocal)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

// add creates the forward on its node, opens its stream and waits until
// the node sees it attached. On a failure after the creation the forward
// is deleted again. For a forward toward the device it listens first, so a
// port in use fails with nothing to undo.
func (b *Broker) add(req Request) (*Info, error) {
	toDevice := req.Op == OpAddToDevice
	if req.Device == "" || req.Lease == "" || req.Local == "" && !toDevice {
		return nil, daemon.Errorf(daemon.CodeUsage, "forward add needs a device, a lease and a local address")
	}
	b.mu.Lock()
	if b.exiting {
		b.mu.Unlock()
		return nil, errExiting
	}
	b.pending++
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		b.pending--
		if len(b.forwards) == 0 {
			b.idleSince = time.Now()
		}
		b.mu.Unlock()
	}()
	ask := daemon.ForwardRequest{Label: req.Label}
	direction, local := daemon.ForwardToAgent, req.Local
	var ln net.Listener
	if toDevice {
		var err error
		if ln, err = listenLocal(req); err != nil {
			return nil, err
		}
		direction, local = daemon.ForwardToDevice, ln.Addr().String()
		ask.Direction, ask.Target = direction, req.Target
	}
	// Past the broker's own life: a creation cut short may have been done,
	// and nobody would know its id.
	ctx, cancel := context.WithTimeout(b.requests, requestTimeout)
	f, err := b.o.Remote.Create(ctx, req.Device, req.Lease, ask)
	cancel()
	if err != nil {
		if ln != nil {
			_ = ln.Close()
		}
		return nil, err
	}
	// The whole id its node answered with: a mesh that has just started
	// answers for a bare one itself, as if the forward were gone.
	device := req.Device
	if strings.Contains(f.Device, "@") {
		device = f.Device
	}
	now := time.Now()
	e := &entry{addedAt: now, ln: ln, info: Info{Forward: f.ID, Device: device, Lease: req.Lease, Label: f.Label,
		Direction: direction, DeviceHost: f.DeviceHost, DevicePort: f.DevicePort, Target: ask.Target, Local: local, OwnerPid: req.OwnerPid,
		AddedAt: now.UTC().Format(time.RFC3339)}}
	if e.info.Label == "" {
		e.info.Label = req.Label
	}
	b.mu.Lock()
	b.forwards[f.ID] = e
	b.mu.Unlock()
	if toDevice {
		if f.Direction != ask.Direction || f.Target != ask.Target {
			// An engine that does not know the direction ignored it, and made
			// a forward toward the agent.
			_ = b.remove(e, "its node made no forward toward the device")
			return nil, daemon.Errorf(daemon.CodeCapabilityUnavailable, "%s's node runs a Mason without forwarding toward the device", device)
		}
		b.log.printf("forward %s added: %s to %s on %s (lease %s), owner %d", f.ID, local, req.Target, device, req.Lease, req.OwnerPid)
		go b.acceptLocal(e)
	} else {
		b.log.printf("forward %s added: %s:%d on %s (lease %s) to %s, owner %d", f.ID, f.DeviceHost, f.DevicePort, device, req.Lease, req.Local, req.OwnerPid)
	}
	if err := b.attach(e); err != nil {
		_ = b.remove(e, "its stream did not attach: "+err.Error())
		return nil, err
	}
	return b.infoOf(e), nil
}

// attach opens e's stream and waits for its node to list it attached. The
// failure of one that never is names the last reason the node, or the
// listing, gave.
func (b *Broker) attach(e *entry) error {
	deadline := time.Now().Add(b.o.AttachWait)
	sess, err := b.waitSession(b.o.AttachWait)
	if err != nil {
		return err
	}
	// On a session that has stalled the open lasts until yamux gives it up,
	// long after the deadline; it then finds e removed.
	opened := make(chan struct{})
	go func() { defer close(opened); b.openStream(sess, e) }()
	select {
	case <-opened:
	case <-time.After(time.Until(deadline)):
	case <-b.ctx.Done():
	}
	wait := 20 * time.Millisecond
	for {
		ctx, cancel := context.WithTimeout(b.ctx, requestTimeout)
		list, err := b.o.Remote.List(ctx, e.info.Device, e.info.Lease)
		cancel()
		if err != nil && gone(err) {
			return err
		}
		for _, f := range list {
			if f.ID == e.info.Forward && f.Attached {
				return nil
			}
		}
		b.mu.Lock()
		dropped := b.forwards[e.info.Forward] != e || e.removing != ""
		last, ended := e.lastErr, e.endErr
		b.mu.Unlock()
		if last == nil {
			last = err
		}
		if dropped {
			var de *daemon.Error
			if errors.As(ended, &de) {
				return daemon.Errorf(de.Code, "forward %s ended before its stream attached: %s", e.info.Forward, de.Message)
			}
			return daemon.Errorf(daemon.CodeDeviceNotFound, "forward %s ended before its stream attached", e.info.Forward)
		}
		if time.Now().After(deadline) {
			return notAttached(e.info.Forward, b.o.AttachWait, last)
		}
		if sleepCtx(b.ctx, wait) != nil {
			return daemon.Errorf(daemon.CodeInterrupted, "the forward broker is exiting")
		}
		if wait < 250*time.Millisecond {
			wait *= 2
		}
	}
}

// notAttached is the failure of an add whose stream never attached, with
// the code and the message of why when that is known.
func notAttached(fid string, wait time.Duration, why error) *daemon.Error {
	code, reason := daemon.CodeDaemonUnavailable, ""
	if why != nil {
		reason = ": " + why.Error()
	}
	var de *daemon.Error
	if errors.As(why, &de) {
		code, reason = de.Code, ": "+de.Message
	}
	return daemon.Errorf(code, "the node did not see forward %s's stream within %s%s", fid, wait, reason)
}

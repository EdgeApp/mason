package hubd

// forward_dial.go (Mason's engine): forwards toward the device. The
// holder's broker listens on its own machine and opens one inner stream of
// the forward's session per connection made there; this node connects each
// to the forward's target on the leased device and copies between the two.
//
// How the node reaches a target depends on the device: an Android phone or
// emulator through the node's adb server (pkg/adbsock); an iPhone through
// usbmux or a tunnel (wda.PortDialer); a simulator at the node's own
// loopback, where its apps listen beside everything else on the node, so
// only when the simulator's own processes listen there and take the
// connection (simulatorPort); a browser through the DevTools endpoint its
// driver serves (forward_devtools.go).

import (
	"context"
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/hashicorp/yamux"

	"github.com/devicelab-dev/maestro-runner/pkg/adbsock"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// forwardDialTimeout bounds the connecting of one connection to its target.
var forwardDialTimeout = 10 * time.Second

// heldSilence is how long the device may send nothing on a heldConn whose
// client has ended its sending side. A client that closed looks the same, and
// a debug server that takes one client at a time is busy until its side ends.
var heldSilence = 10 * time.Second

// The waits between simulatorPort.dial's looks for the accepted end of its
// connection: an app mostly accepts within a millisecond, so the first is
// short, and each is twice the one before, up to the longest.
const (
	acceptedFirst = time.Millisecond
	acceptedMost  = 50 * time.Millisecond
)

// toDevice is what a forward toward the device connects to.
type toDevice struct {
	target string // as the request wrote it
	kind   string // daemon.ForwardTarget…
	// dial connects to the target; nil for a devtools one, which this node
	// serves.
	dial func(ctx context.Context) (net.Conn, error)
	// live ends (end) when the forward closes: connections being dialled
	// give up, those made are reset, and no stream ends on its own any more
	// (towardStream).
	live context.Context
	end  context.CancelFunc
}

// forwardTargets are the kinds of target d's node can connect a forward
// toward d to, by d's kind alone, or why there are none.
func forwardTargets(d daemon.DeviceInfo) ([]string, string) {
	if why := neverForwards(d); why != "" {
		return nil, why
	}
	switch {
	case forwardKindOf(d) == fwdBrowser:
		return []string{daemon.ForwardTargetDevTools}, ""
	case strings.EqualFold(d.Platform, "android"):
		return []string{daemon.ForwardTargetTCP, daemon.ForwardTargetAbstract}, ""
	case strings.EqualFold(d.Platform, "ios"):
		return []string{daemon.ForwardTargetTCP}, ""
	}
	return nil, d.Platform + " device"
}

// deviceNoun is what a refusal calls d.
func deviceNoun(d daemon.DeviceInfo) string {
	kind := forwardKindOf(d)
	switch {
	case kind == fwdBrowser:
		return "browser"
	case kind == fwdSimulator:
		return "iOS simulator"
	case strings.EqualFold(d.Platform, "ios"):
		return "iOS device"
	case kind == fwdEmulator:
		return "Android emulator"
	case strings.EqualFold(d.Platform, "android"):
		return "Android device"
	}
	return d.Platform + " device"
}

// targetRefusal is CAPABILITY_UNAVAILABLE when d does not list targets of
// kind.
func targetRefusal(d daemon.DeviceInfo, kind string) *daemon.Error {
	targets, _ := forwardTargets(d)
	if slices.Contains(targets, kind) {
		return nil
	}
	return daemon.Errorf(daemon.CodeCapabilityUnavailable, "%s cannot forward to %s: %s", d.ID, kind, deviceNoun(d)).
		WithDetails("device", d.ID, "target", kind, "reason", deviceNoun(d))
}

// openToDevice makes a new forward toward d under lease e, to target,
// which the request wrote as spec. It opens no listener and connects to
// nothing: a target nothing serves yet refuses each connection instead,
// but for a simulator's port, which must be the simulator's own.
func (s *Server) openToDevice(ctx context.Context, d daemon.DeviceInfo, target daemon.ForwardTarget, spec string, e *leaseEntry, label string) (*forward, *daemon.Error) {
	kind := forwardKindOf(d)
	to := &toDevice{target: spec, kind: target.Kind}
	switch {
	case target.Kind == daemon.ForwardTargetDevTools:
	case kind == fwdSimulator:
		t, te := s.peerTargetOf(d, kind, e.id)
		if te != nil {
			return nil, te
		}
		sim := &simulatorPort{name: d.ID, port: target.Port, peers: newPeerSet(s.fwd.reads, t)}
		if _, _, err := sim.listener(ctx); err != nil {
			return nil, daemon.Errorf(daemon.CodeCapabilityUnavailable, "%v", err).WithDetails("device", d.ID, "target", spec)
		}
		to.dial = sim.dial
	case strings.EqualFold(d.Platform, "ios"):
		dial := s.fwd.iosDialer(d.ID, uint16(target.Port))
		to.dial = func(ctx context.Context) (net.Conn, error) {
			c, err := dial(ctx)
			if mux, ok := c.(wda.USBMuxConn); ok {
				return &heldConn{Conn: mux.Conn}, err
			}
			return c, err
		}
	default:
		server, serial := s.fwd.adbServer, d.ID
		to.dial = func(ctx context.Context) (net.Conn, error) {
			c, err := adbsock.Dial(ctx, server(), serial, spec)
			if err != nil {
				return nil, err
			}
			return &heldConn{Conn: c}, nil
		}
	}
	to.live, to.end = context.WithCancel(context.Background())
	return &forward{s: s, id: uuid.New().String(), device: d.ID, lease: e.id, label: label, created: s.leases.now(), kind: kind, to: to}, nil
}

// iosPortDialer dials port on the iPhone udid, keeping the path it finds
// for the forward's life.
func iosPortDialer(udid string, port uint16) func(context.Context) (net.Conn, error) {
	return wda.NewPortDialer(udid, port).Dial
}

// acceptStreams serves the connections the broker opens on l until l's
// session closes.
func (f *forward) acceptStreams(l *forwardLink) {
	ctx, cancel := context.WithCancel(f.to.live)
	defer cancel()
	for {
		st, ended, err := wire.AcceptStream(l.session)
		switch {
		case err == nil && ended == "":
			go f.serveStream(ctx, st)
		case l.session.IsClosed():
			return
		}
	}
}

// heldConn is a connection to the device through a server on the node, adb's
// or usbmuxd, that closes the whole of it, with what the device has yet to
// answer, once its client ends the sending side. So CloseWrite sends nothing:
// the connection stays until the device ends its side or has been silent for
// heldSilence, or the forward needs its place for another (forward.track),
// since a client that closed looks the same as one that only ended its sending.
type heldConn struct {
	net.Conn
	over atomic.Bool // the client has ended its sending side
	// ended is called once the client has ended its sending side. It is set
	// before the connection is used.
	ended func()
	heard atomic.Int64 // when the device last sent, or the client ended, in Unix ns
}

// Read, once the client has ended, waits heldSilence for the device. Only a
// Read waits so: a client slow to take an answer is not the device's silence.
func (c *heldConn) Read(p []byte) (int, error) {
	if c.over.Load() {
		_ = c.Conn.SetReadDeadline(time.Now().Add(heldSilence))
	}
	n, err := c.Conn.Read(p)
	if n > 0 {
		c.heard.Store(time.Now().UnixNano())
	}
	return n, err
}

func (c *heldConn) CloseWrite() error {
	c.heard.Store(time.Now().UnixNano())
	c.over.Store(true)
	_ = c.Conn.SetReadDeadline(time.Now().Add(heldSilence)) // of a Read under way
	c.ended()
	return nil
}

// SetReadDeadline keeps wire.Pipe's longer limit from replacing heldSilence.
func (c *heldConn) SetReadDeadline(t time.Time) error {
	if most := time.Now().Add(heldSilence); c.over.Load() && t.After(most) {
		t = most
	}
	return c.Conn.SetReadDeadline(t)
}

func (c *heldConn) SetDeadline(t time.Time) error {
	return errors.Join(c.SetReadDeadline(t), c.SetWriteDeadline(t))
}

// SetLinger is what wire.Reset resets the connection by. usbmuxd's is a unix
// socket, which has no reset.
func (c *heldConn) SetLinger(sec int) error {
	if t, ok := c.Conn.(*net.TCPConn); ok {
		return t.SetLinger(sec)
	}
	return nil
}

// towardStream is an inner stream of a forward toward the device. Closing a
// yamux stream only half-closes it, which the broker passes on to the
// lessee's client as a plain end, so an answer the forward's end cut would
// pass for a whole one. Once the forward has closed, Close therefore does
// nothing: the session's close, which follows, ends the stream, and the
// broker then resets the connection.
type towardStream struct {
	*yamux.Stream
	live context.Context // toDevice.live
}

func (s towardStream) Close() error {
	if s.live.Err() != nil {
		return nil
	}
	return s.Stream.Close()
}

// serveStream connects one stream of the broker's to the target and copies
// between them. One that cannot be connected is refused with the reason:
// the broker closes the connection it carries, and the forward stays. ctx
// ends with the link or the forward.
func (f *forward) serveStream(ctx context.Context, st *yamux.Stream) {
	if err := f.track(st); err != nil {
		wire.Refuse(st, wire.Refusal{Code: string(daemon.CodeForwardLimit), Message: err.Error()}) // logged by track
		return
	}
	defer f.untrack(st)
	held := towardStream{st, f.to.live}
	refuse := func(err error) {
		if f.to.live.Err() != nil {
			return // the session's close ends it
		}
		logger.Info("lease %s: forward %s on %s refused a connection to %s: %v", f.lease, f.id, f.device, f.to.target, err)
		wire.Refuse(st, wire.Refusal{Code: string(daemon.CodeDeviceError), Message: err.Error()})
	}
	if f.to.kind == daemon.ForwardTargetDevTools {
		if _, err := f.s.devToolsOf(f.device); err != nil {
			refuse(err)
			return
		}
		if wire.Accept(st) == nil {
			serveDevTools(held, f.s.openDevTools(f.device))
		}
		return
	}
	dctx, cancel := context.WithTimeout(ctx, forwardDialTimeout)
	c, err := f.to.dial(dctx)
	cancel()
	if err != nil {
		refuse(err)
		return
	}
	if h, ok := c.(*heldConn); ok {
		h.ended = func() { f.clientEnded(st, h) }
	}
	// The forward's end resets the device's side, which ends the copying.
	stop := context.AfterFunc(f.to.live, func() { wire.Reset(c) })
	defer stop()
	if err := wire.Accept(st); err != nil {
		wire.Reset(c)
		_ = held.Close()
		return
	}
	wire.Pipe(c, held)
}

// simulatorPort is a TCP port of a simulator, which is a port of the node's
// loopback: anything on the node may hold it. It is the simulator's only
// when one of the simulator's processes listens on it.
type simulatorPort struct {
	name  string
	port  int
	peers *peerSet
}

// listener is the loopback address the simulator's own process listens at
// on the port, and the processes that hold that listener, found within
// forwardCheckDeadline.
func (p *simulatorPort) listener(ctx context.Context) (string, []int, error) {
	ctx, cancel := context.WithTimeout(ctx, forwardCheckDeadline)
	defer cancel()
	type answer struct {
		addr string
		pids []int
		err  error
	}
	// The platform's reads take no context: one still running at the
	// deadline is left to finish on its own.
	ch := make(chan answer, 1)
	go func() {
		addr, pids, err := p.peers.listener(ctx, p.port)
		ch <- answer{addr.String(), pids, err}
	}()
	var a answer
	select {
	case a = <-ch:
	case <-ctx.Done():
		a.err = ctx.Err()
	}
	switch {
	case errors.Is(a.err, context.DeadlineExceeded):
		return "", nil, fmt.Errorf("what listens on port %d of %s was not found within %v", p.port, p.name, forwardCheckDeadline)
	case a.err != nil:
		return "", nil, fmt.Errorf("what listens on port %d of %s: %w", p.port, p.name, a.err)
	case len(a.pids) == 0:
		return "", nil, fmt.Errorf("nothing in %s listens on port %d", p.name, p.port)
	}
	return a.addr, a.pids, nil
}

// dial connects to the port and returns the connection once a process that
// holds the simulator's listener has accepted it. The listener alone proves
// nothing: macOS lets another process listen on 127.0.0.1 beside an app
// that listens on every address, and gives that process the connection.
// Until the accepted end is found no byte is sent; when it is not found
// before ctx ends, the connection is closed.
func (p *simulatorPort) dial(ctx context.Context) (net.Conn, error) {
	addr, pids, err := p.listener(ctx)
	if err != nil {
		return nil, err
	}
	var d net.Dialer
	c, err := d.DialContext(ctx, "tcp", addr)
	if err != nil {
		return nil, err
	}
	near, far := addrPort(c.LocalAddr()), addrPort(c.RemoteAddr())
	owner := p.peers.reads.owner()
	for wait := acceptedFirst; ; wait = min(2*wait, acceptedMost) {
		// The accepted end's local address is the one dialled.
		if ok, _ := owner.owns(ctx, pids, far, near); ok {
			return c, nil
		}
		select {
		case <-time.After(wait):
		case <-ctx.Done():
			wire.Reset(c)
			return nil, fmt.Errorf("no process of %s accepted the connection on port %d", p.name, p.port)
		}
	}
}

package hubd

// forward.go (Mason's engine): lease-scoped TCP port forwards. A lease
// granted with require portForward may hold up to maxForwardsPerLease
// forwards, in either direction. One toward the agent is a listener this
// node opens where the leased device reaches it (deviceHost:devicePort):
// every connection the device makes there is carried, as one inner stream
// of the forward's yamux session (pkg/forward/wire), to the holder's
// broker, which dials its own loopback port. One toward the device has no
// listener here: the broker listens, and opens an inner stream for each
// connection made to it, which this node connects to the forward's target
// on the device (forward_dial.go). The node neither parses nor logs the
// bytes, but for a browser's devtools target, whose endpoint it serves
// itself (forward_devtools.go).
//
// A forward lives inside its lease: every end of the lease, and a hub stop
// that suspends it, closes the lease's forwards (closeForwards) before
// anything else of its teardown, outside the lease locks, one goroutine per
// forward, each ended frame under its 1 s write deadline.
//
// Who may connect to a listener here: a physical phone's binds the node's
// address on the phone's route and accepts only the phone's own address; a
// simulator's, emulator's or browser's binds loopback and accepts only a
// connection from the device's own processes (forward_peer.go) or, for a
// browser, one its lease's network guard made and recorded
// (netguard.TakeForwardDial), checked off the accept loop under
// forwardCheckDeadline. A browser forward also lets that lease's browser,
// and no other, past the network guard to exactly 127.0.0.1:<devicePort>
// (netguard.AllowForward).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/hashicorp/yamux"

	"github.com/devicelab-dev/maestro-runner/pkg/adbsock"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/netguard"
)

// maxForwardsPerLease is how many forwards one lease holds at once. Not
// configuration: at 6 per lease the default range serves over 160
// forwarding leases on one node.
const maxForwardsPerLease = 6

// maxForwardConns is how many connections one forward carries at once.
const maxForwardConns = 64

// forwardCheckDeadline bounds the check of one accepted connection's
// owner; a check past it closes the connection.
var forwardCheckDeadline = 250 * time.Millisecond

// emulatorHostAlias is the address an Android emulator reaches its host's
// loopback at.
const emulatorHostAlias = "10.0.2.2"

// forwardKind is how a forward binds and whom it accepts.
type forwardKind int

const (
	fwdPhysical forwardKind = iota
	fwdSimulator
	fwdEmulator
	fwdBrowser
)

// forwardState is the hub's forwarding: its port pool, the platform's
// peer-process reads, and the seams tests replace.
type forwardState struct {
	ports *portPool
	reads peerReads
	// routeAddr is the node's address on the route to a physical device's
	// address.
	routeAddr func(dev net.IP) (net.IP, error)
	// adbServer is the adb server's address, and iosDialer a dialer for a
	// port of an iPhone (forward_dial.go).
	adbServer func() string
	iosDialer func(udid string, port uint16) func(ctx context.Context) (net.Conn, error)
	// sessions are the brokers' forward sessions this engine carries
	// (forward_session.go).
	sessions forwardSessions
}

// initForwards sets the port pool from --forward-ports, else
// MASON_FORWARD_PORTS, else the default. A malformed range was refused at
// the engine's start; here it falls back to the default.
func (s *Server) initForwards() {
	spec := s.cfg.ForwardPorts
	if spec == "" {
		spec = os.Getenv(daemon.EnvForwardPorts)
	}
	lo, hi, e := daemon.ParsePortRange(spec)
	if e != nil {
		if spec != "" {
			logger.Warn("hub: %s; forwards use %s", e.Message, daemon.DefaultForwardPorts)
		}
		lo, hi, _ = daemon.ParsePortRange(daemon.DefaultForwardPorts)
	}
	s.fwd = forwardState{ports: newPortPool(lo, hi), reads: platformPeerReads(), routeAddr: routeAddr,
		adbServer: adbsock.Server, iosDialer: iosPortDialer}
}

// routeAddr is this node's address on its route to dev: the source a UDP
// socket connected to it would use (connecting sends nothing).
func routeAddr(dev net.IP) (net.IP, error) {
	c, err := net.Dial("udp4", net.JoinHostPort(dev.String(), "9"))
	if err != nil {
		return nil, err
	}
	defer c.Close()
	return c.LocalAddr().(*net.UDPAddr).IP, nil
}

// portPool hands out the forward ports of one node: each port at most
// once, a port something else holds skipped.
type portPool struct {
	mu     sync.Mutex
	lo, hi int
	next   int
	used   map[int]bool
	// listen binds a candidate, and answers reports whether something
	// already serves it; tests replace them.
	listen  func(addr string) (net.Listener, error)
	answers func(addr string) bool
}

func newPortPool(lo, hi int) *portPool {
	return &portPool{lo: lo, hi: hi, next: lo, used: map[int]bool{},
		listen: func(addr string) (net.Listener, error) { return net.Listen("tcp", addr) }, answers: portAnswers}
}

// portAnswers reports whether a connection to addr, an address of this
// node, is accepted.
func portAnswers(addr string) bool {
	c, err := net.DialTimeout("tcp", addr, 100*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

// take binds host at the next free port of the range, round robin, and
// marks it used until free. NO_FORWARD_PORT when none is free.
func (p *portPool) take(host string) (net.Listener, int, *daemon.Error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	n := p.hi - p.lo + 1
	for i := 0; i < n; i++ {
		port := p.next
		p.next++
		if p.next > p.hi {
			p.next = p.lo
		}
		if p.used[port] {
			continue
		}
		addr := net.JoinHostPort(host, strconv.Itoa(port))
		if p.answers(addr) {
			// A service on every address: macOS would let this listener
			// bind beside it (Go sets SO_REUSEADDR) and take its local
			// clients.
			continue
		}
		ln, err := p.listen(addr)
		if err != nil {
			// Something else holds it (the range sits in the ephemeral
			// range): the next one.
			continue
		}
		p.used[port] = true
		return ln, port, nil
	}
	return nil, 0, daemon.Errorf(daemon.CodeNoForwardPort, "this node has no free forward port in %d-%d", p.lo, p.hi).
		WithDetails("range", fmt.Sprintf("%d-%d", p.lo, p.hi))
}

func (p *portPool) free(port int) {
	p.mu.Lock()
	delete(p.used, port)
	p.mu.Unlock()
}

// leaseForwards is a lease's forwards, under leaseTable.mu: the live ones,
// the creations under way (they hold a slot), and whether they were taken
// off at the lease's end or suspension, after which none is added.
type leaseForwards struct {
	byID     map[string]*forward
	creating int
	taken    bool
}

// takeForwardsLocked takes e's forwards off it, under leaseTable.mu: the
// caller closes them once it has unlocked (closeForwards).
func (e *leaseEntry) takeForwardsLocked() []*forward {
	e.fwd.taken = true
	out := make([]*forward, 0, len(e.fwd.byID))
	for _, f := range e.fwd.byID {
		out = append(out, f)
	}
	e.fwd.byID = nil
	return out
}

// closeForwards closes fs concurrently, each with an ended frame for
// reason, and returns once all are closed: within about
// wire.EndedWriteDeadline, whatever their number or their brokers.
func closeForwards(fs []*forward, reason string) {
	var wg sync.WaitGroup
	for _, f := range fs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			f.close(reason)
		}()
	}
	wg.Wait()
}

// forward is one port forward: its listener or its dialer, its
// connections, and its link to the holder's broker, when attached.
type forward struct {
	s                        *Server
	id, device, lease, label string
	// to is what a forward toward the device connects to; nil for one
	// toward the agent, which alone has the fields up to ln.
	to      *toDevice
	host    string // deviceHost
	port    int
	created time.Time
	kind    forwardKind
	// source is a physical device's address when the forward was made:
	// the only source accepted, until the node holds another for it.
	source net.IP
	// peers is a loopback forward's pid set.
	peers *peerSet
	// scope is the netguard scope of a browser forward's allow ("" none).
	scope string
	ln    net.Listener

	mu     sync.Mutex
	closed bool
	// conns are the connections it carries, each with its heldConn once its
	// client has ended the sending side (clientEnded), else nil.
	conns map[net.Conn]*heldConn
	link  *forwardLink
}

// forwardLink is a forward's link to the broker: the forward's stream and
// the inner yamux session over it, this node the client.
type forwardLink struct {
	stream  io.ReadWriteCloser
	session *yamux.Session
}

// deadlineWriter is a stream whose writes take a deadline (a yamux
// stream, an http.ResponseController's connection).
type deadlineWriter interface {
	SetWriteDeadline(t time.Time) error
}

func (f *forward) view() daemon.Forward {
	f.mu.Lock()
	attached := f.link != nil
	f.mu.Unlock()
	v := daemon.Forward{ID: f.id, Device: f.device, Direction: daemon.ForwardToAgent, DeviceHost: f.host, DevicePort: f.port, Label: f.label,
		CreatedAt: f.created.UTC().Format(time.RFC3339), Attached: attached}
	if f.to != nil {
		v.Direction, v.Target = daemon.ForwardToDevice, f.to.target
	}
	return v
}

// where is what the log calls the forward's end on the device.
func (f *forward) where() string {
	if f.to != nil {
		return "to " + f.to.target
	}
	return "at " + net.JoinHostPort(f.host, strconv.Itoa(f.port))
}

// attach makes stream the forward's link, replacing (and closing) the one
// it had: a broker that reconnected reopens its forwards. The link lasts
// until its session closes or the forward does.
func (f *forward) attach(stream io.ReadWriteCloser) (*forwardLink, error) {
	sess, err := wire.InnerClient(stream)
	if err != nil {
		return nil, err
	}
	l := &forwardLink{stream: stream, session: sess}
	f.mu.Lock()
	if f.closed {
		f.mu.Unlock()
		_ = sess.Close()
		return nil, errors.New("forward " + f.id + " is closed")
	}
	old := f.link
	f.link = l
	f.mu.Unlock()
	if old != nil {
		go old.drop()
	}
	go func() {
		<-sess.CloseChan()
		f.detach(l)
	}()
	if f.to != nil {
		go f.acceptStreams(l)
	}
	return l, nil
}

// detach drops l if it is still the forward's link.
func (f *forward) detach(l *forwardLink) {
	f.mu.Lock()
	if f.link == l {
		f.link = nil
	}
	f.mu.Unlock()
}

// drop closes l without an ended frame.
func (l *forwardLink) drop() {
	_ = l.session.Close()
	_ = l.stream.Close()
}

// end sends the ended frame for reason on l's stream, as one last inner
// stream, under wire.EndedWriteDeadline, then closes l whether or not it
// went out. The sends that might block run beside the deadline, never
// past it: a broker or link that stopped reading cannot hold the close.
func (l *forwardLink) end(reason string) {
	sent := make(chan struct{})
	go func() {
		defer close(sent)
		_ = wire.SendEnded(l.session, reason, time.Now().Add(wire.EndedWriteDeadline))
	}()
	t := time.NewTimer(wire.EndedWriteDeadline)
	defer t.Stop()
	select {
	case <-sent:
	case <-t.C:
	}
	if dw, ok := l.stream.(deadlineWriter); ok {
		_ = dw.SetWriteDeadline(time.Now())
	}
	go l.drop()
}

// close closes the forward for reason (wire.EndedLease, EndedRemoved):
// its listener at once, its connections, its link with an ended frame, its
// guard allow and its port. One toward the device has neither listener,
// allow nor port, and its streams stop but stay open until the link closes
// (towardStream). It returns within about wire.EndedWriteDeadline; a second
// call does nothing.
func (f *forward) close(reason string) {
	f.mu.Lock()
	if f.closed {
		f.mu.Unlock()
		return
	}
	f.closed = true
	link := f.link
	f.link = nil
	conns := f.conns
	f.conns = nil
	f.mu.Unlock()
	if f.to != nil {
		f.to.end()
	} else {
		_ = f.ln.Close()
	}
	for c := range conns {
		if f.to != nil {
			_ = c.SetDeadline(time.Now())
		} else {
			wire.Reset(c)
		}
	}
	if link != nil {
		link.end(reason)
	}
	if f.scope != "" {
		netguard.RemoveForward(f.scope, f.port)
	}
	if f.to == nil {
		f.s.fwd.ports.free(f.port)
	}
	logger.Info("lease %s: forward %s on %s %s closed (%s)", f.lease, f.id, f.device, f.where(), reason)
}

// errForwardClosed is a connection that arrived as its forward closed.
var errForwardClosed = errors.New("the forward is closed")

// track records c until untrack. It refuses c once the forward is closed
// (errForwardClosed), and past maxForwardConns, which it logs, unless one
// whose client may have gone gives up its place (dropEndedLocked).
func (f *forward) track(c net.Conn) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.closed {
		return errForwardClosed
	}
	if len(f.conns) >= maxForwardConns && !f.dropEndedLocked() {
		logger.Info("lease %s: forward %s on %s closed a connection on arrival: it carries %d already", f.lease, f.id, f.device, maxForwardConns)
		return fmt.Errorf("the forward already carries %d connections", maxForwardConns)
	}
	if f.conns == nil {
		f.conns = map[net.Conn]*heldConn{}
	}
	f.conns[c] = nil
	return nil
}

// clientEnded notes that the client of c, which h carries, has ended its
// sending side, or closed: the device is not told, and nothing here can tell
// which.
func (f *forward) clientEnded(c net.Conn, h *heldConn) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if _, ok := f.conns[c]; ok {
		f.conns[c] = h
	}
}

// dropEndedLocked resets, of the connections whose client has ended its
// sending side, the one the device has been silent on for longest; false
// when there is none. f.mu is held.
func (f *forward) dropEndedLocked() bool {
	var oldest net.Conn
	for c, h := range f.conns {
		if h != nil && (oldest == nil || h.heard.Load() < f.conns[oldest].heard.Load()) {
			oldest = c
		}
	}
	if oldest == nil {
		return false
	}
	wire.Reset(f.conns[oldest])
	delete(f.conns, oldest)
	return true
}

func (f *forward) untrack(c net.Conn) {
	f.mu.Lock()
	delete(f.conns, c)
	f.mu.Unlock()
}

// acceptLoop accepts until the listener closes, handing each connection
// to its own goroutine at once: a slow owner check never delays the next
// accept.
func (f *forward) acceptLoop() {
	for {
		c, err := f.ln.Accept()
		if err != nil {
			return
		}
		if err := f.track(c); err != nil {
			_ = c.Close()
			if errors.Is(err, errForwardClosed) {
				return
			}
			continue
		}
		go f.serve(c)
	}
}

// serve checks c's owner under forwardCheckDeadline, then carries it to
// the broker as one inner stream; with no broker attached, or one whose
// local port does not answer, it closes c, so the device sees a refused
// service rather than a hang.
func (f *forward) serve(c net.Conn) {
	defer f.untrack(c)
	defer c.Close()
	ctx, cancel := context.WithTimeout(context.Background(), forwardCheckDeadline)
	ok := f.admit(ctx, c)
	cancel()
	if !ok {
		return
	}
	f.mu.Lock()
	l := f.link
	f.mu.Unlock()
	if l == nil {
		return
	}
	st, err := wire.OpenConn(l.session)
	if err != nil {
		return
	}
	wire.Pipe(c, st)
}

// admitsLoopback reports whether the loopback connection from peer is the
// leased device's: one of its processes holds it, or, for a browser, its
// guard made it (a remote caller's browser connects only through its guard,
// in this process: netguard.TakeForwardDial).
func (f *forward) admitsLoopback(ctx context.Context, peer, local netip.AddrPort) (bool, error) {
	if f.scope == "" {
		return f.peers.admits(ctx, peer, local)
	}
	guarded := make(chan bool, 1)
	wait, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() { guarded <- netguard.TakeForwardDial(wait, f.scope, f.port, int(peer.Port())) }()
	type answer struct {
		ok  bool
		err error
	}
	own := make(chan answer, 1)
	go func() {
		ok, err := f.peers.admits(wait, peer, local)
		own <- answer{ok, err}
	}()
	select {
	case ok := <-guarded:
		return ok, ctx.Err()
	case a := <-own:
		if a.ok {
			return true, nil
		}
		return <-guarded, a.err
	}
}

// admit reports whether c may use the forward: from the address the node
// holds for the physical device now, or from one of the device's processes
// on loopback, found within ctx's deadline. A check still running then is
// left to finish on its own, and c is refused.
func (f *forward) admit(ctx context.Context, c net.Conn) bool {
	peer, local := addrPort(c.RemoteAddr()), addrPort(c.LocalAddr())
	if f.kind == fwdPhysical {
		want := netipAddr(f.source)
		if _, addr, _ := f.s.prepFor(f.device); addr != nil {
			if now, err := netip.ParseAddr(addr.IPv4); err == nil {
				want = now
			}
		}
		if from := peer.Addr().Unmap(); from != want {
			logger.Info("lease %s: forward %s closed a connection from %s: %s's address is %s", f.lease, f.id, from, f.device, want)
			return false
		}
		return true
	}
	if f.peers == nil || !peer.Addr().Unmap().IsLoopback() {
		return false
	}
	type answer struct {
		ok  bool
		err error
	}
	ch := make(chan answer, 1)
	go func() {
		ok, err := f.admitsLoopback(ctx, peer, local)
		ch <- answer{ok, err}
	}()
	select {
	case a := <-ch:
		if !a.ok {
			logger.Info("lease %s: forward %s closed a connection from %s that is not %s's (%v)", f.lease, f.id, peer, f.device, a.err)
		}
		return a.ok
	case <-ctx.Done():
		logger.Info("lease %s: forward %s closed a connection from %s: its owner was not found within %v", f.lease, f.id, peer, forwardCheckDeadline)
		return false
	}
}

func addrPort(a net.Addr) netip.AddrPort {
	if t, ok := a.(*net.TCPAddr); ok {
		return t.AddrPort()
	}
	ap, _ := netip.ParseAddrPort(a.String())
	return ap
}

func netipAddr(ip net.IP) netip.Addr {
	a, _ := netip.AddrFromSlice(ip)
	return a.Unmap()
}

// forwardKindOf is how a forward on d binds and whom it accepts.
func forwardKindOf(d daemon.DeviceInfo) forwardKind {
	switch {
	case daemon.IsBrowser(d) || strings.EqualFold(d.Platform, "web"):
		return fwdBrowser
	case strings.EqualFold(d.Kind, "simulator"):
		return fwdSimulator
	case strings.EqualFold(d.Kind, "emulator"):
		return fwdEmulator
	}
	return fwdPhysical
}

// neverForwards is why no address could make d forward ports: it is a
// cloud device, a TV or the computer device. "" for any other.
func neverForwards(d daemon.DeviceInfo) string {
	switch {
	case d.Provider != "":
		return "cloud device"
	case strings.EqualFold(d.Kind, "tv"):
		return "TV"
	case daemon.IsComputer(d):
		return "computer device"
	}
	return ""
}

// forwardable reports whether this node can open a listener device d
// reaches, and why not: neverForwards, or a physical device whose address
// is unknown (an iPhone has one only with engine.wda configured on its
// node).
func (s *Server) forwardable(d daemon.DeviceInfo) (bool, string) {
	if why := neverForwards(d); why != "" {
		return false, why
	}
	if forwardKindOf(d) != fwdPhysical {
		return true, ""
	}
	addr := d.Address
	if addr == nil {
		_, addr, _ = s.prepFor(d.ID)
	}
	if addr == nil || net.ParseIP(addr.IPv4).To4() == nil {
		return false, "no known address"
	}
	return true, ""
}

// toAgentRefusal is why device d cannot carry forwards toward the agent;
// nil when it can. A phone that has no address while its preparation keeps
// it from any lease is refused for that, DEVICE_IN_USE: it may forward once
// prepared.
func (s *Server) toAgentRefusal(d daemon.DeviceInfo) *daemon.Error {
	// Asked first: a preparation that ends in between leaves an address.
	preparing := s.prepOrHolderRefusal(d)
	ok, why := s.forwardable(d)
	switch {
	case ok:
		return nil
	case preparing != nil && neverForwards(d) == "":
		return preparing
	}
	return forwardIncapable(d.ID, why)
}

// forwardRefusal refuses a lease by id of d that requires portForward when
// d cannot forward in either direction, or is being prepared. A phone with
// no known address is leased: forwards toward the device need none.
func (s *Server) forwardRefusal(d daemon.DeviceInfo) *daemon.Error {
	e := s.toAgentRefusal(d)
	if e == nil || e.Code == daemon.CodeDeviceInUse {
		return e
	}
	if targets, _ := forwardTargets(d); len(targets) > 0 {
		return nil
	}
	return e
}

// forwardableOnly is matches without the devices that cannot carry
// forwards toward the agent, so that a selector's caller never gets one
// that lacks either direction; one that is only being prepared stays, not
// available.
func (s *Server) forwardableOnly(matches []daemon.DeviceInfo) []daemon.DeviceInfo {
	return slices.DeleteFunc(matches, func(d daemon.DeviceInfo) bool {
		e := s.toAgentRefusal(d)
		return e != nil && e.Code != daemon.CodeDeviceInUse
	})
}

// annotateForward sets d's portForward and forwardTargets and their
// reasons.
func (s *Server) annotateForward(d *daemon.DeviceInfo) {
	ok, why := s.forwardable(*d)
	d.PortForward, d.PortForwardReason = ok, why
	d.ForwardTargets, d.ForwardTargetsReason = forwardTargets(*d)
}

// forwardIncapable is CAPABILITY_UNAVAILABLE for device, which cannot
// forward ports for why.
func forwardIncapable(device, why string) *daemon.Error {
	return daemon.Errorf(daemon.CodeCapabilityUnavailable, "%s cannot forward ports: %s", device, why).
		WithDetails("device", device, "reason", why)
}

// forwardAddress is physical device d's address for a forward. An
// Android phone's is read again now (readNow): a read that finds one
// stores it and it is used; a read that finds none clears the stored one
// (readNow's rule) and the forward is refused; when a read or preparation
// already runs on the phone the stored address is used, and that read's
// outcome is left to it. Any other device's is the stored one.
func (s *Server) forwardAddress(ctx context.Context, d daemon.DeviceInfo) (net.IP, *daemon.Error) {
	if s.prep != nil && strings.EqualFold(d.Platform, "android") && d.Ready && s.preparable(d) && s.sharedInfo(d) {
		if !s.prep.readNow(ctx, d) {
			logger.Info("forward on %s: a read of its address is already running; using the stored one", d.ID)
		}
	}
	_, addr, _ := s.prepFor(d.ID)
	if addr == nil {
		return nil, forwardIncapable(d.ID, "no known address")
	}
	ip := net.ParseIP(addr.IPv4).To4()
	if ip == nil {
		return nil, forwardIncapable(d.ID, "no known address")
	}
	return ip, nil
}

// peerTargetOf names d's processes for a loopback forward under lease; it
// fails for a browser whose profile the pool cannot give, since nothing
// else names its processes.
func (s *Server) peerTargetOf(d daemon.DeviceInfo, kind forwardKind, lease string) (peerTarget, *daemon.Error) {
	t := peerTarget{kind: kind}
	switch kind {
	case fwdSimulator:
		t.udid = d.ID
	case fwdEmulator:
		t.avd = d.Name
		if port, ok := strings.CutPrefix(d.ID, "emulator-"); ok {
			t.console, _ = strconv.Atoi(port)
		}
	case fwdBrowser:
		if s.browsers != nil {
			a, err := s.browsers.Attach(d.ID, lease)
			if err != nil {
				return t, err
			}
			t.profile = a.UserDataDir
		}
	}
	return t, nil
}

// forwardLease is the lease a forward route runs under: the request's
// lease on device id, held by the caller and granted with require
// portForward. Forward routes are not lease work (startWork): a forward's
// stream lasts as long as the lease, and only its end closes it.
func (s *Server) forwardLease(w http.ResponseWriter, r *http.Request) (*leaseEntry, bool) {
	id := r.PathValue("id")
	s.startDue()
	key, _, be := s.restoredKey(id, r.Header.Get(daemon.HeaderLease))
	if be != nil {
		daemon.WriteError(w, be)
		return nil, false
	}
	if !s.sharedWith(r, id) && !s.heldBy(r, key) {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found", id))
		return nil, false
	}
	e, le := s.leases.use(key, r.Header.Get(daemon.HeaderLease), true)
	if le != nil {
		s.refuse(w, r, id, le)
		return nil, false
	}
	if fe := foreignLease(r, e, e.id); fe != nil {
		s.LogForbidden(r, fe)
		s.refuse(w, r, id, fe)
		return nil, false
	}
	s.leases.mu.Lock()
	ok := daemon.Requires(e.require, daemon.RequirePortForward)
	s.leases.mu.Unlock()
	if !ok {
		s.refuse(w, r, id, daemon.Errorf(daemon.CodeCapabilityUnavailable, "lease %s on %s was granted without port forwarding; "+
			"take one that requires it (mason lease --forward, require portForward)", e.id, id).WithDetails("lease", e.id))
		return nil, false
	}
	return e, true
}

// forwardRoute runs h under the request's forwarding lease.
func (s *Server) forwardRoute(h func(w http.ResponseWriter, r *http.Request, e *leaseEntry)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if e, ok := s.forwardLease(w, r); ok {
			h(w, r, e)
		}
	}
}

// forwardRoutes registers the forward routes.
func (s *Server) forwardRoutes(mux *http.ServeMux) {
	mux.HandleFunc("POST /v1/devices/{id}/forwards", s.forwardRoute(s.handleCreateForward))
	mux.HandleFunc("GET /v1/devices/{id}/forwards", s.forwardRoute(s.handleListForwards))
	mux.HandleFunc("DELETE /v1/devices/{id}/forwards/{fid}", s.forwardRoute(s.handleDeleteForward))
	mux.HandleFunc("POST /v1/devices/{id}/forwards/{fid}/connect", s.forwardRoute(s.handleConnectForward))
	mux.HandleFunc("GET /v1/forwards/session", s.handleForwardSession)
}

func (s *Server) handleCreateForward(w http.ResponseWriter, r *http.Request, e *leaseEntry) {
	var req daemon.ForwardRequest
	if de := daemon.DecodeBody(r, &req); de != nil {
		daemon.WriteError(w, de)
		return
	}
	toDevice, target, de := req.Check()
	if de != nil {
		daemon.WriteError(w, de)
		return
	}
	// The request's id, not e.device: a restored emulator lease names the
	// serial from before the restart.
	id := r.PathValue("id")
	if e := s.restartRefusal(id); e != nil {
		s.refuse(w, r, id, e)
		return
	}
	d, listed := s.Registry().Lookup(id)
	if !listed {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s is not listed on hub %s", id, s.HubName()))
		return
	}
	// Not forwardable: a phone listed with no address goes on, since
	// openForward reads its address again.
	if why := neverForwards(d); why != "" {
		daemon.WriteError(w, forwardIncapable(d.ID, why))
		return
	}
	if toDevice {
		if te := targetRefusal(d, target.Kind); te != nil {
			daemon.WriteError(w, te)
			return
		}
		if fe := devToolsForbidden(r, target.Kind); fe != nil {
			s.LogForbidden(r, fe)
			s.refuse(w, r, id, fe)
			return
		}
	}
	// A slot first: six creations racing on one lease get six.
	s.leases.mu.Lock()
	switch {
	case e.fwd.taken:
		s.leases.mu.Unlock()
		daemon.WriteError(w, leaseExpiredErr(e))
		return
	case len(e.fwd.byID)+e.fwd.creating >= maxForwardsPerLease:
		s.leases.mu.Unlock()
		daemon.WriteError(w, daemon.Errorf(daemon.CodeForwardLimit, "%s already has %d forwards on this lease", d.ID, maxForwardsPerLease).
			WithDetails("lease", e.id, "max", maxForwardsPerLease))
		return
	}
	e.fwd.creating++
	s.leases.mu.Unlock()
	var f *forward
	var fe *daemon.Error
	if toDevice {
		f, fe = s.openToDevice(r.Context(), d, target, req.Target, e, daemon.LeaseLabel(req.Label))
	} else {
		f, fe = s.openForward(r.Context(), d, forwardKindOf(d), e, daemon.LeaseLabel(req.Label))
	}
	s.leases.mu.Lock()
	e.fwd.creating--
	if fe == nil && e.fwd.taken {
		// The lease ended while the listener opened.
		fe = leaseExpiredErr(e)
	} else if fe == nil && r.Context().Err() != nil {
		// Its caller left meanwhile: nobody would know the forward's id.
		fe = daemon.Errorf(daemon.CodeInterrupted, "the caller left before the forward was made")
	} else if fe == nil {
		if e.fwd.byID == nil {
			e.fwd.byID = map[string]*forward{}
		}
		e.fwd.byID[f.id] = f
	}
	s.leases.mu.Unlock()
	if fe != nil {
		if f != nil {
			f.close(wire.EndedLease)
		}
		daemon.WriteError(w, fe)
		return
	}
	if f.to != nil {
		logger.Info("lease %s: forward %s on %s %s", e.id, f.id, f.device, f.where())
	} else {
		go f.acceptLoop()
		logger.Info("lease %s: forward %s on %s %s (bound %s)", e.id, f.id, f.device, f.where(), f.ln.Addr())
	}
	daemon.WriteJSON(w, http.StatusOK, daemon.ForwardResult{Envelope: daemon.Envelope{OK: true}, Forward: f.view()})
}

// openForward binds the listener of a new forward toward the agent on d
// under lease e.
func (s *Server) openForward(ctx context.Context, d daemon.DeviceInfo, kind forwardKind, e *leaseEntry, label string) (*forward, *daemon.Error) {
	f := &forward{s: s, id: uuid.New().String(), device: d.ID, lease: e.id, label: label, created: s.leases.now(), kind: kind}
	bind := "127.0.0.1"
	f.host = bind
	switch kind {
	case fwdPhysical:
		ip, ae := s.forwardAddress(ctx, d)
		if ae != nil {
			return nil, ae
		}
		local, err := s.fwd.routeAddr(ip)
		if err != nil {
			return nil, daemon.Errorf(daemon.CodeCapabilityUnavailable, "%s cannot forward ports: this node has no route to its address %s: %v", d.ID, ip, err).
				WithDetails("device", d.ID, "reason", "no route")
		}
		f.source, bind, f.host = ip, local.String(), local.String()
	case fwdEmulator:
		f.host = emulatorHostAlias
	}
	var target peerTarget
	if kind != fwdPhysical {
		var te *daemon.Error
		if target, te = s.peerTargetOf(d, kind, e.id); te != nil {
			return nil, te
		}
	}
	ln, port, pe := s.fwd.ports.take(bind)
	if pe != nil {
		return nil, pe
	}
	f.ln, f.port = ln, port
	if kind != fwdPhysical {
		f.peers = newPeerSet(s.fwd.reads, target)
	}
	if kind == fwdBrowser {
		f.scope = e.id
		netguard.AllowForward(f.scope, f.port)
	}
	return f, nil
}

func (s *Server) handleListForwards(w http.ResponseWriter, r *http.Request, e *leaseEntry) {
	s.leases.mu.Lock()
	fs := make([]*forward, 0, len(e.fwd.byID))
	for _, f := range e.fwd.byID {
		fs = append(fs, f)
	}
	s.leases.mu.Unlock()
	out := make([]daemon.Forward, 0, len(fs))
	for _, f := range fs {
		out = append(out, f.view())
	}
	slices.SortFunc(out, func(a, b daemon.Forward) int {
		if c := strings.Compare(a.CreatedAt, b.CreatedAt); c != 0 {
			return c
		}
		// Forwards toward the device have no port.
		if c := a.DevicePort - b.DevicePort; c != 0 {
			return c
		}
		return strings.Compare(a.ID, b.ID)
	})
	daemon.WriteJSON(w, http.StatusOK, daemon.ForwardsResult{Envelope: daemon.Envelope{OK: true}, Forwards: out})
}

// noForward is DEVICE_NOT_FOUND for forward fid, which lease e has not.
func noForward(e *leaseEntry, fid string) *daemon.Error {
	return daemon.Errorf(daemon.CodeDeviceNotFound, "lease %s on %s has no forward %s", e.id, e.device, fid).
		WithDetails("forward", fid)
}

// leaseForward is the forward r names of lease e, or DEVICE_NOT_FOUND.
func (s *Server) leaseForward(w http.ResponseWriter, r *http.Request, e *leaseEntry) (*forward, bool) {
	fid := r.PathValue("fid")
	s.leases.mu.Lock()
	f := e.fwd.byID[fid]
	s.leases.mu.Unlock()
	if f == nil {
		daemon.WriteError(w, noForward(e, fid))
		return nil, false
	}
	return f, true
}

// takeForward takes forward fid off lease e, for the caller to close; nil
// when e has none by that id.
func (s *Server) takeForward(e *leaseEntry, fid string) *forward {
	s.leases.mu.Lock()
	defer s.leases.mu.Unlock()
	f := e.fwd.byID[fid]
	delete(e.fwd.byID, fid)
	return f
}

func (s *Server) handleDeleteForward(w http.ResponseWriter, r *http.Request, e *leaseEntry) {
	fid := r.PathValue("fid")
	f := s.takeForward(e, fid)
	if f == nil {
		daemon.WriteError(w, noForward(e, fid))
		return
	}
	f.close(wire.EndedRemoved)
	daemon.WriteJSON(w, http.StatusOK, daemon.ForwardDeleted{Envelope: daemon.Envelope{OK: true}, ID: fid})
}

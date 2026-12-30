package hubd

// forward_session.go (Mason's engine): the transport of port forwards.
//
// A broker on the lessee's machine opens one WebSocket to the master, GET
// /api/v2/test-devices/forwards/session. masond checks its key and its
// permission and passes the bytes unchanged to this engine's GET
// /v1/forwards/session (handleForwardSession), with the caller signed as
// the principal. Over the WebSocket runs the outer yamux session, the
// broker its client: one stream per forward, each opening with a
// wire.Header line. This engine bridges each stream to the forward's
// connect route, POST /v1/devices/{id}/forwards/{fid}/connect, served
// through its own front handler as the session's caller
// (daemon.ServeAsPrincipal): the mesh routes it to the device's node like
// any device route, as a long-lived bulk exchange (pkg/hub).
//
// On the device's node handleConnectForward checks that the caller holds
// the lease (forwardRoute) and makes the exchange, request body in and
// answer out, full duplex, the forward's link: its inner yamux session,
// this node the client (forward.attach), one stream per connection: this
// node opens it for one the device makes, the broker for one made to a
// forward toward the device. Nothing here parses or logs the bytes a
// forward carries.

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// forwardHeaderWait bounds how long a forward's stream may take to send
// its header line.
var forwardHeaderWait = 30 * time.Second

// forwardSessions are the brokers' sessions this engine carries, closed
// when the hub stops (closeAll), after its leases' forwards have sent
// their ended frames over them.
type forwardSessions struct {
	mu     sync.Mutex
	closed bool
	open   map[*yamux.Session]struct{}
}

// add registers sess; false once the hub is stopping.
func (fs *forwardSessions) add(sess *yamux.Session) bool {
	fs.mu.Lock()
	defer fs.mu.Unlock()
	if fs.closed {
		return false
	}
	if fs.open == nil {
		fs.open = map[*yamux.Session]struct{}{}
	}
	fs.open[sess] = struct{}{}
	return true
}

func (fs *forwardSessions) remove(sess *yamux.Session) {
	fs.mu.Lock()
	delete(fs.open, sess)
	fs.mu.Unlock()
}

// closeAll closes every session and refuses new ones.
func (fs *forwardSessions) closeAll() {
	fs.mu.Lock()
	fs.closed = true
	open := fs.open
	fs.open = nil
	fs.mu.Unlock()
	for sess := range open {
		_ = sess.Close()
	}
}

// handleForwardSession is a broker's session: the WebSocket masond passes
// through, for a principal holding testDevices.lease. It carries every
// forward of the broker until the broker or this engine closes it.
func (s *Server) handleForwardSession(w http.ResponseWriter, r *http.Request) {
	p := daemon.RequestPrincipal(r.Context())
	if p == nil {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeUsage,
			"a forward session is opened through Mason's master (GET /api/v2/test-devices/forwards/session), which names its caller"))
		return
	}
	if !p.Has(daemon.PermTestDevicesLease) {
		daemon.WriteError(w, daemon.Forbidden("a forward session needs the %s permission", daemon.PermTestDevicesLease))
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{CompressionMode: websocket.CompressionDisabled})
	if err != nil {
		// Accept answered the request (426 for one that is no upgrade).
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sess, err := wire.Server(websocket.NetConn(ctx, conn, websocket.MessageBinary))
	if err != nil {
		_ = conn.Close(websocket.StatusInternalError, "forward session")
		return
	}
	defer sess.Close()
	if !s.fwd.sessions.add(sess) {
		return
	}
	defer s.fwd.sessions.remove(sess)
	logger.Info("forward session of %s from %s opened", p.Sub, r.RemoteAddr)
	for {
		st, err := sess.AcceptStream()
		if err != nil {
			break
		}
		go s.bridgeForward(ctx, st, p, r.RemoteAddr)
	}
	logger.Info("forward session of %s from %s closed", p.Sub, r.RemoteAddr)
}

// bridgeForward carries one forward's stream: it reads the header and
// serves the forward's connect route with the rest of the stream as the
// request body and the stream as the answer, until either side ends. A
// refused connect closes this stream only, after a last frame with the
// refusal, which the broker tells its caller: beside ended when it is final
// (no such forward, one its caller may not use, or a lease the caller does
// not hold), so the broker drops the forward; else alone, and the broker
// tries again.
func (s *Server) bridgeForward(ctx context.Context, st *yamux.Stream, p *daemon.Principal, remote string) {
	defer func() {
		// The stream ends both ways: a read still pending stops.
		_ = st.SetReadDeadline(time.Now())
		_ = st.Close()
	}()
	_ = st.SetReadDeadline(time.Now().Add(forwardHeaderWait))
	h, err := wire.ReadHeader(st)
	if err != nil {
		logger.Info("forward session of %s: a stream without a header: %v", p.Sub, err)
		return
	}
	_ = st.SetReadDeadline(time.Time{})
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://mason-engine"+daemon.ForwardConnectPath(h.Device, h.Forward), st)
	if err != nil {
		return
	}
	req.ContentLength = -1
	req.Header.Set(daemon.HeaderLease, h.Lease)
	req.Header.Set("Content-Type", "application/octet-stream")
	req.RemoteAddr = remote
	sw := &streamWriter{st: st, header: http.Header{}}
	s.ServeAsPrincipal(sw, req, p)
	if sw.status == http.StatusOK {
		return
	}
	e := sw.refusal()
	logger.Info("forward session of %s: forward %s on %s refused: %s %s", p.Sub, h.Forward, h.Device, e.Code, e.Message)
	// The exchange may have ended its read of the stream with a deadline
	// (the mesh's upload.stop); the last frame's session reads it again.
	_ = st.SetReadDeadline(time.Time{})
	inner, err := wire.InnerClient(st)
	if err != nil {
		return
	}
	deadline := time.Now().Add(wire.EndedWriteDeadline)
	why := wire.Refusal{Code: string(e.Code), Message: e.Message}
	if reason := endedFor(e); reason != "" {
		_ = wire.SendEndedBy(inner, reason, why, deadline)
	} else {
		_ = wire.SendRefused(inner, why, deadline)
	}
	// Closing the session waits for its reader, which only a deadline ends
	// when the broker keeps its side open.
	_ = st.SetReadDeadline(time.Now())
	_ = inner.Close()
}

// endedFor is the ended reason a refused connect sends the broker, ""
// when the refusal may pass (a node not linked, or not known to the mesh
// yet; a hub stopping): the forward is gone, or went because its caller
// lacks a permission (removed), or its lease is not the caller's or not live
// (lease-ended).
func endedFor(e *daemon.Error) string {
	switch e.Code {
	case daemon.CodeDeviceNotFound:
		if daemon.HubUnknown(e) {
			return ""
		}
		return wire.EndedRemoved
	case daemon.CodeForbidden:
		if e.Details["permission"] != nil { // devToolsForbidden
			return wire.EndedRemoved
		}
		return wire.EndedLease
	case daemon.CodeLeaseRequired, daemon.CodeLeaseExpired, daemon.CodeCapabilityUnavailable:
		return wire.EndedLease
	}
	return ""
}

// streamWriter is the answer of a connect bridgeForward serves: once it is
// 200 every byte goes to the forward's stream at once; any other answer
// is kept (up to maxRefusal bytes) and read back by refusal: its code
// decides whether the broker is told to drop the forward or to try again
// (endedFor), its message is what the broker is told, and both are logged.
// It takes full duplex and deadlines, which reach the stream.
type streamWriter struct {
	st     *yamux.Stream
	header http.Header
	status int
	body   bytes.Buffer
}

const maxRefusal = 4096

func (w *streamWriter) Header() http.Header { return w.header }

func (w *streamWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
}

func (w *streamWriter) Write(p []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	if w.status != http.StatusOK {
		if room := maxRefusal - w.body.Len(); room > 0 {
			w.body.Write(p[:min(len(p), room)])
		}
		return len(p), nil
	}
	return w.st.Write(p)
}

// Flush has nothing to do: each Write is on the stream already.
func (w *streamWriter) Flush() {}

func (w *streamWriter) EnableFullDuplex() error { return nil }

func (w *streamWriter) SetWriteDeadline(t time.Time) error { return w.st.SetWriteDeadline(t) }

func (w *streamWriter) SetReadDeadline(t time.Time) error { return w.st.SetReadDeadline(t) }

// refusal is the error a refused connect answered.
func (w *streamWriter) refusal() *daemon.Error {
	var env daemon.Envelope
	if json.Unmarshal(w.body.Bytes(), &env) == nil && env.Error != nil {
		return &daemon.Error{ErrorBody: *env.Error}
	}
	return daemon.Errorf(daemon.Code(w.header.Get(daemon.HeaderErrorCode)), "HTTP %d", w.status)
}

// handleConnectForward is a forward's stream on the device's node, under
// the caller's lease: the exchange becomes the forward's link, replacing
// one it had, until the link's session closes, the forward closes or the
// exchange ends.
func (s *Server) handleConnectForward(w http.ResponseWriter, r *http.Request, e *leaseEntry) {
	f, ok := s.leaseForward(w, r, e)
	if !ok {
		return
	}
	if f.to != nil {
		// Asked at each attach: the key that opened the forward may have
		// lost the permission since, and its broker reconnects with the
		// lease permission alone. The forward goes, and its slot with it.
		if fe := devToolsForbidden(r, f.to.kind); fe != nil {
			if taken := s.takeForward(e, f.id); taken != nil {
				taken.close(wire.EndedRemoved)
			}
			s.LogForbidden(r, fe)
			s.refuse(w, r, r.PathValue("id"), fe)
			return
		}
	}
	rc := http.NewResponseController(w)
	// Over a mesh link the body already streams beside the answer.
	if err := rc.EnableFullDuplex(); err != nil && !errors.Is(err, http.ErrNotSupported) {
		daemon.WriteError(w, daemon.WrapErr(daemon.CodeInternal, err))
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.WriteHeader(http.StatusOK)
	if err := rc.Flush(); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return
	}
	conn := &exchangeConn{body: r.Body, w: w, rc: rc, done: make(chan struct{})}
	l, err := f.attach(conn)
	if err != nil {
		// The forward closed since the lookup.
		conn.finish()
		return
	}
	logger.Info("lease %s: forward %s on %s attached", f.lease, f.id, f.device)
	select {
	case <-conn.done:
	case <-r.Context().Done():
		// Not waited for: it ends with the body's read, which may end only
		// once this handler has returned.
		go l.drop()
	}
	conn.finish()
}

// exchangeConn is a connect exchange as the inner session's connection:
// reads from the request body, writes to the answer, each flushed at
// once. Close ends the exchange (the handler returns); finish, as it
// does, waits for a write in progress and refuses any after it, so
// nothing touches the answer once the handler is gone.
type exchangeConn struct {
	body io.Reader
	w    http.ResponseWriter
	rc   *http.ResponseController

	mu       sync.Mutex
	finished bool
	once     sync.Once
	done     chan struct{}
}

func (c *exchangeConn) Read(p []byte) (int, error) { return c.body.Read(p) }

func (c *exchangeConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.finished {
		return 0, io.ErrClosedPipe
	}
	n, err := c.w.Write(p)
	if err == nil {
		err = c.rc.Flush()
		if errors.Is(err, http.ErrNotSupported) {
			err = nil
		}
	}
	return n, err
}

// SetWriteDeadline bounds the answer's writes, where the exchange's
// writer takes one: the ended frame's deadline (forwardLink.end).
func (c *exchangeConn) SetWriteDeadline(t time.Time) error { return c.rc.SetWriteDeadline(t) }

// Close ends the exchange: a write blocked on a peer that stopped reading
// fails at once where the writer takes a deadline.
func (c *exchangeConn) Close() error {
	c.once.Do(func() {
		_ = c.rc.SetWriteDeadline(time.Now())
		close(c.done)
	})
	return nil
}

func (c *exchangeConn) finish() {
	_ = c.Close()
	c.mu.Lock()
	c.finished = true
	c.mu.Unlock()
}

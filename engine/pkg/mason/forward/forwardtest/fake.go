// Package forwardtest is an in-process fake of what a forward broker
// talks to: a master's forward routes and its forward session, speaking
// pkg/forward/wire as a node's engine does. Tests of the broker and of
// `mason forward` run against it.
package forwardtest

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
)

// Limit is the forwards a lease holds at once, as the node's.
const Limit = 6

// Key is the API key the fake accepts.
const Key = "forward-test-key"

// Forward is one forward the fake node holds.
type Forward struct {
	daemon.Forward
	Lease string
	inner *yamux.Session
	// mute is a stream the node holds and neither serves nor closes.
	mute bool
}

// Node is the fake master and node.
type Node struct {
	*httptest.Server

	mu       sync.Mutex
	leases   map[string]string // lease id -> device
	vanished map[string]bool   // devices the node no longer lists
	forwards map[string]*Forward
	next     int
	port     int
	outer    []*yamux.Session
	conns    []net.Conn
	// refuse is how many session upgrades to refuse (503) next.
	refuse int
	// sessions counts the session upgrades accepted.
	sessions int
	// failDeletes is how many deletions to fail (502) next.
	failDeletes int
	// refusal, when set, is how every forward's stream is refused; mute
	// holds the streams, unserved.
	refusal *wire.Refusal
	// forbidden, when set, ends every forward's stream for good.
	forbidden *wire.Refusal
	mute      bool
	// alter, when set, changes every creation's forward before it is kept
	// and answered.
	alter func(*daemon.Forward)
	// gate, when set, holds the creations done until it is closed.
	gate chan struct{}
	// Deleted lists the forwards deleted through the route.
	Deleted []string
	// Headers lists the header lines the session received.
	Headers []wire.Header
	// Upgrades counts the session upgrades asked for, refused or not.
	Upgrades int
}

// New starts a fake node, over HTTP.
func New() *Node { return start(httptest.NewServer) }

// NewTLS starts a fake node over HTTPS, with a certificate no root signed.
func NewTLS() *Node { return start(httptest.NewTLSServer) }

func start(serve func(http.Handler) *httptest.Server) *Node {
	n := &Node{leases: map[string]string{}, vanished: map[string]bool{}, forwards: map[string]*Forward{}, port: 41000}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /api/v2/test-devices/devices/{id}/forwards", n.create)
	mux.HandleFunc("GET /api/v2/test-devices/devices/{id}/forwards", n.list)
	mux.HandleFunc("DELETE /api/v2/test-devices/devices/{id}/forwards/{fid}", n.delete)
	mux.HandleFunc("GET /api/v2/test-devices/forwards/session", n.session)
	n.Server = serve(mux)
	return n
}

// Close stops the fake and every session.
func (n *Node) Close() {
	n.DropSessions()
	n.Server.Close()
}

// Lease grants lease id on device.
func (n *Node) Lease(id, device string) {
	n.mu.Lock()
	n.leases[id] = device
	n.mu.Unlock()
}

// Sessions counts the session upgrades accepted.
func (n *Node) Sessions() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.sessions
}

// RefuseSessions makes the next k session upgrades fail with 503.
func (n *Node) RefuseSessions(k int) {
	n.mu.Lock()
	n.refuse = k
	n.mu.Unlock()
}

// FailDeletes makes the next k deletions of a forward fail with 502, as a
// master whose engine is away answers.
func (n *Node) FailDeletes(k int) {
	n.mu.Lock()
	n.failDeletes = k
	n.mu.Unlock()
}

// ForbidStreams makes the fake delete each forward whose stream comes, and
// end the stream with r, as a node does one its caller may not use.
func (n *Node) ForbidStreams(r *wire.Refusal) {
	n.mu.Lock()
	n.forbidden = r
	n.mu.Unlock()
}

// RefuseStreams makes every forward's stream end with r's frame, nil to
// take them again.
func (n *Node) RefuseStreams(r *wire.Refusal) {
	n.mu.Lock()
	n.refusal = r
	n.mu.Unlock()
}

// MuteStreams makes the node hold every new stream without serving or
// closing it, as a node that stalled, though it lists the forward attached.
func (n *Node) MuteStreams() {
	n.mu.Lock()
	n.mute = true
	n.mu.Unlock()
}

// AlterCreates makes the node change the forward of every creation with
// alter, as one that reads the request another way; nil stops it.
func (n *Node) AlterCreates(alter func(*daemon.Forward)) {
	n.mu.Lock()
	n.alter = alter
	n.mu.Unlock()
}

// PredatesToDevice is an AlterCreates for a node that does not know
// forwards toward the device: it makes one toward the agent.
func PredatesToDevice(f *daemon.Forward) {
	f.Direction, f.Target, f.DeviceHost, f.DevicePort = "", "", "127.0.0.1", 42000
}

// HoldCreates makes each creation's answer wait, the forward made, until
// the returned function runs.
func (n *Node) HoldCreates() (release func()) {
	gate := make(chan struct{})
	n.mu.Lock()
	n.gate = gate
	n.mu.Unlock()
	return func() {
		n.mu.Lock()
		n.gate = nil
		n.mu.Unlock()
		close(gate)
	}
}

// authorized checks the key and the lease on device; it answers the
// refusal itself.
func (n *Node) authorized(w http.ResponseWriter, r *http.Request) (lease string, ok bool) {
	if r.Header.Get("Authorization") != "Bearer "+Key {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":"Unauthorized"}`)
		return "", false
	}
	id := r.PathValue("id")
	lease = r.Header.Get(daemon.HeaderLease)
	n.mu.Lock()
	device, held := n.leases[lease]
	if held && names(id, device) {
		// A bare id: the mesh finds its node, and answers with the whole one.
		id = device
		r.SetPathValue("id", id)
	}
	vanished := n.vanished[id]
	n.mu.Unlock()
	if vanished {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s not found", id))
		return "", false
	}
	if !held || device != id {
		daemon.WriteError(w, daemon.Errorf(daemon.CodeLeaseExpired, "lease %s on %s has ended", lease, id))
		return "", false
	}
	return lease, true
}

// names reports whether id is device, whole or without its node.
func names(id, device string) bool {
	bare, _, _ := strings.Cut(device, "@")
	return id == device || id == bare
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

func (n *Node) create(w http.ResponseWriter, r *http.Request) {
	lease, ok := n.authorized(w, r)
	if !ok {
		return
	}
	var req daemon.ForwardRequest
	_ = json.NewDecoder(r.Body).Decode(&req)
	toDevice, _, de := req.Check()
	if de != nil {
		daemon.WriteError(w, de)
		return
	}
	id := r.PathValue("id")
	n.mu.Lock()
	held := 0
	for _, f := range n.forwards {
		if f.Lease == lease {
			held++
		}
	}
	if held >= Limit {
		n.mu.Unlock()
		daemon.WriteError(w, daemon.Errorf(daemon.CodeForwardLimit, "%s already has %d forwards on this lease", id, Limit))
		return
	}
	n.next++
	f := &Forward{Lease: lease, Forward: daemon.Forward{ID: fmt.Sprintf("fwd-%d", n.next), Device: id, Direction: daemon.ForwardToAgent,
		Label: req.Label, CreatedAt: time.Now().UTC().Format(time.RFC3339)}}
	if toDevice {
		f.Direction, f.Target = daemon.ForwardToDevice, req.Target
	} else {
		n.port++
		f.DeviceHost, f.DevicePort = "127.0.0.1", n.port
	}
	if n.alter != nil {
		n.alter(&f.Forward)
	}
	n.forwards[f.ID] = f
	gate := n.gate
	n.mu.Unlock()
	if gate != nil {
		<-gate
	}
	writeJSON(w, daemon.ForwardResult{Envelope: daemon.Envelope{OK: true}, Forward: f.Forward})
}

func (n *Node) list(w http.ResponseWriter, r *http.Request) {
	lease, ok := n.authorized(w, r)
	if !ok {
		return
	}
	n.mu.Lock()
	out := []daemon.Forward{}
	for _, f := range n.forwards {
		if f.Lease == lease {
			v := f.Forward
			v.Attached = f.mute || f.inner != nil && !f.inner.IsClosed()
			out = append(out, v)
		}
	}
	n.mu.Unlock()
	writeJSON(w, daemon.ForwardsResult{Envelope: daemon.Envelope{OK: true}, Forwards: out})
}

func (n *Node) delete(w http.ResponseWriter, r *http.Request) {
	lease, ok := n.authorized(w, r)
	if !ok {
		return
	}
	fid := r.PathValue("fid")
	n.mu.Lock()
	if n.failDeletes > 0 {
		n.failDeletes--
		n.mu.Unlock()
		w.WriteHeader(http.StatusBadGateway)
		_, _ = io.WriteString(w, `{"error":"The device engine did not answer"}`)
		return
	}
	f := n.forwards[fid]
	if f == nil || f.Lease != lease {
		n.mu.Unlock()
		daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotFound, "lease %s has no forward %s", lease, fid))
		return
	}
	delete(n.forwards, fid)
	n.Deleted = append(n.Deleted, fid)
	n.mu.Unlock()
	end(f, wire.EndedRemoved)
	writeJSON(w, daemon.ForwardDeleted{Envelope: daemon.Envelope{OK: true}, ID: fid})
}

// end sends f's ended frame and closes its session.
func end(f *Forward, reason string) {
	if f.inner == nil {
		return
	}
	_ = wire.SendEnded(f.inner, reason, time.Now().Add(wire.EndedWriteDeadline))
	go f.inner.Close()
}

func (n *Node) session(w http.ResponseWriter, r *http.Request) {
	n.mu.Lock()
	n.Upgrades++
	refuse := n.refuse > 0
	if refuse {
		n.refuse--
	}
	n.mu.Unlock()
	if r.Header.Get("Authorization") != "Bearer "+Key {
		w.WriteHeader(http.StatusUnauthorized)
		return
	}
	if refuse {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = io.WriteString(w, `{"error":"the engine is away"}`)
		return
	}
	ws, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	conn := websocket.NetConn(r.Context(), ws, websocket.MessageBinary)
	outer, err := wire.Server(conn)
	if err != nil {
		_ = conn.Close()
		return
	}
	n.mu.Lock()
	n.sessions++
	n.outer = append(n.outer, outer)
	n.conns = append(n.conns, conn)
	n.mu.Unlock()
	for {
		st, err := outer.AcceptStream()
		if err != nil {
			<-outer.CloseChan()
			return
		}
		go n.stream(st)
	}
}

// stream takes one forward's outer stream: its header, then the inner
// session the node opens a stream on per connection. A header naming a
// forward the node does not hold closes the stream.
func (n *Node) stream(st *yamux.Stream) {
	h, err := wire.ReadHeader(st)
	if err != nil {
		_ = st.Close()
		return
	}
	n.mu.Lock()
	n.Headers = append(n.Headers, h)
	f, refusal, forbidden, mute := n.forwards[h.Forward], n.refusal, n.forbidden, n.mute
	if forbidden != nil {
		delete(n.forwards, h.Forward)
	}
	if f != nil && mute {
		f.mute = true
	}
	n.mu.Unlock()
	if f == nil || f.Lease != h.Lease || !names(h.Device, f.Device) {
		_ = st.Close()
		return
	}
	if mute {
		return
	}
	inner, err := wire.InnerClient(st)
	if err != nil {
		_ = st.Close()
		return
	}
	if forbidden != nil {
		_ = wire.SendEndedBy(inner, wire.EndedRemoved, *forbidden, time.Now().Add(wire.EndedWriteDeadline))
		_ = inner.Close()
		return
	}
	if refusal != nil {
		_ = wire.SendRefused(inner, *refusal, time.Now().Add(wire.EndedWriteDeadline))
		_ = inner.Close()
		return
	}
	n.mu.Lock()
	if f.inner != nil {
		_ = f.inner.Close()
	}
	f.inner = inner
	toDevice := f.Direction == daemon.ForwardToDevice
	n.mu.Unlock()
	if toDevice {
		n.acceptStreams(inner)
	}
}

// RefusedMessage makes the fake refuse a connection toward the device that
// sends it first.
const RefusedMessage = "refuse me"

// acceptStreams answers each connection toward the device with "device:" and
// what it sent, once its sender closed its side, and refuses one that sent
// RefusedMessage, as a node does one whose target it cannot reach.
func (n *Node) acceptStreams(inner *yamux.Session) {
	for {
		st, _, err := wire.AcceptStream(inner)
		if err != nil {
			if inner.IsClosed() {
				return
			}
			continue
		}
		go func() {
			defer st.Close()
			got, _ := io.ReadAll(st)
			if string(got) == RefusedMessage {
				wire.Refuse(st, wire.Refusal{Code: string(daemon.CodeDeviceError), Message: "connection refused"})
				return
			}
			if wire.Accept(st) == nil {
				_, _ = st.Write(append([]byte("device:"), got...))
			}
		}()
	}
}

// Has reports whether the node holds forward fid.
func (n *Node) Has(fid string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.forwards[fid] != nil
}

// Count is how many forwards the node holds.
func (n *Node) Count() int {
	n.mu.Lock()
	defer n.mu.Unlock()
	return len(n.forwards)
}

// StreamsOf is how many streams have named forward fid.
func (n *Node) StreamsOf(fid string) int {
	n.mu.Lock()
	defer n.mu.Unlock()
	k := 0
	for _, h := range n.Headers {
		if h.Forward == fid {
			k++
		}
	}
	return k
}

// Attached reports whether fid's stream is open.
func (n *Node) Attached(fid string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	f := n.forwards[fid]
	return f != nil && f.inner != nil && !f.inner.IsClosed()
}

// inner is fid's inner session, when it is attached.
func (n *Node) inner(fid string) (*yamux.Session, error) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if f := n.forwards[fid]; f != nil && f.inner != nil {
		return f.inner, nil
	}
	return nil, errors.New("forward " + fid + " is not attached")
}

// Open is the device opening a connection to fid's port.
func (n *Node) Open(fid string) (*wire.Conn, error) {
	inner, err := n.inner(fid)
	if err != nil {
		return nil, err
	}
	return wire.OpenConn(inner)
}

// Finish sends msg on an open connection, closes its side, and returns
// what came back.
func Finish(st *wire.Conn, msg string) (string, error) {
	defer st.Close()
	_ = st.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := st.Write([]byte(msg)); err != nil {
		return "", err
	}
	_ = st.Close() // half-close: the answer still arrives
	got, err := io.ReadAll(st)
	return string(got), err
}

// Connect is the device connecting to fid's port: Open, then Finish.
func (n *Node) Connect(fid, msg string) (string, error) {
	st, err := n.Open(fid)
	if err != nil {
		return "", err
	}
	return Finish(st, msg)
}

// BadStream opens a connection's stream on fid that closes before its open
// line, as one whose write timed out.
func (n *Node) BadStream(fid string) error {
	inner, err := n.inner(fid)
	if err != nil {
		return err
	}
	st, err := inner.OpenStream()
	if err != nil {
		return err
	}
	return st.Close()
}

// EndLease ends lease id: its forwards get the lease-ended frame and are
// gone.
func (n *Node) EndLease(id string) {
	n.mu.Lock()
	delete(n.leases, id)
	var ended []*Forward
	for fid, f := range n.forwards {
		if f.Lease == id {
			ended = append(ended, f)
			delete(n.forwards, fid)
		}
	}
	n.mu.Unlock()
	for _, f := range ended {
		end(f, wire.EndedLease)
	}
}

// Vanish makes the node stop listing device: every route on it answers
// DEVICE_NOT_FOUND, and its forwards' streams close without a word.
func (n *Node) Vanish(device string) {
	n.mu.Lock()
	n.vanished[device] = true
	var closing []*yamux.Session
	for _, f := range n.forwards {
		if f.Device == device && f.inner != nil {
			closing = append(closing, f.inner)
			f.inner = nil
		}
	}
	n.mu.Unlock()
	for _, s := range closing {
		_ = s.Close()
	}
}

// Restart is the node restarting: it forgets every forward without a
// word, so its leases, which stay, list none, and the sessions drop.
func (n *Node) Restart() {
	n.mu.Lock()
	n.forwards = map[string]*Forward{}
	n.mu.Unlock()
	n.DropSessions()
}

// Forget forgets forward fid without a word, and closes its stream.
func (n *Node) Forget(fid string) {
	n.mu.Lock()
	f := n.forwards[fid]
	delete(n.forwards, fid)
	n.mu.Unlock()
	if f != nil && f.inner != nil {
		_ = f.inner.Close()
	}
}

// CloseStream closes fid's stream, without an ended frame; the node
// still holds the forward.
func (n *Node) CloseStream(fid string) {
	n.mu.Lock()
	f := n.forwards[fid]
	var inner *yamux.Session
	if f != nil {
		inner, f.inner = f.inner, nil
	}
	n.mu.Unlock()
	if inner != nil {
		_ = inner.Close()
	}
}

// DropSessions closes every WebSocket, as a dropped connection would.
func (n *Node) DropSessions() {
	n.mu.Lock()
	outer, conns := n.outer, n.conns
	n.outer, n.conns = nil, nil
	for _, f := range n.forwards {
		f.inner = nil
	}
	n.mu.Unlock()
	for _, s := range outer {
		_ = s.Close()
	}
	for _, c := range conns {
		_ = c.Close()
	}
}

// Echo listens on 127.0.0.1 and answers each connection with prefix and
// what it read, until the reader closes.
func Echo(prefix string) (addr string, stop func(), err error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return "", nil, err
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				got, _ := io.ReadAll(c)
				_, _ = c.Write([]byte(prefix + strings.TrimSpace(string(got))))
			}()
		}
	}()
	return ln.Addr().String(), func() { _ = ln.Close() }, nil
}

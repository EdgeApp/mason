package hub

// transport.go: the byte streams cluster links run on. A cluster peer is
// dialed through the transport its pushed list names (via): TLS, the
// WebSocket upgrade and the framed link protocol run on whatever conn the
// transport opens, so a transport that reaches a peer some other way
// changes nothing above it.
//
// Direct dials the peer's address over TCP. Relay reaches a peer this
// node cannot dial (both behind NAT) through the master: it connects to
// masond's relay socket and names the peer and the kind of link in one
// line; masond opens mesh.relay on its own link to the master, which
// bridges it to the peer's masond and on to that engine's mesh listener.
// The bytes it carries are the TLS of the two engines, end to end.

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"strings"
	"time"
)

// Transport opens the byte stream a mesh link runs on. TLS, the HTTP
// upgrade and the framed link protocol run on top of it, whatever it is.
type Transport interface {
	DialContext(ctx context.Context, peer ClusterPeer) (net.Conn, error)
}

// ViaDirect names the Direct transport in a peer list.
const ViaDirect = "direct"

// Direct dials a peer's address over TCP.
type Direct struct {
	// Timeout bounds the TCP connect (default the context's deadline, else
	// 10 s).
	Timeout time.Duration
}

// DialContext connects to peer.Addr's host and port.
func (d Direct) DialContext(ctx context.Context, peer ClusterPeer) (net.Conn, error) {
	hostPort, err := addrHostPort(peer.Addr)
	if err != nil {
		return nil, err
	}
	timeout := d.Timeout
	if timeout <= 0 {
		timeout = 10 * time.Second
	}
	nd := net.Dialer{Timeout: timeout}
	return nd.DialContext(ctx, "tcp", hostPort)
}

// ViaRelay names the Relay transport in a peer list.
const ViaRelay = "relay"

// Relay reaches a peer through masond's relay socket: it ignores the
// peer's address, which for a relayed peer is a placeholder
// (https://relay.invalid:<port>).
type Relay struct {
	// Socket is the path of masond's relay socket.
	Socket string
}

// relayHello is the line Relay writes first on the socket: the peer to
// reach and the kind of link, "control" or "bulk".
type relayHello struct {
	Peer string `json:"peer"`
	Kind string `json:"kind"`
}

// DialContext connects to the relay socket and names peer and the kind of
// link the dial is for (bulkDial). A missing socket is a dial error, which
// the dialer retries with backoff.
func (r Relay) DialContext(ctx context.Context, peer ClusterPeer) (net.Conn, error) {
	conn, err := (&net.Dialer{}).DialContext(ctx, "unix", r.Socket)
	if err != nil {
		return nil, err
	}
	kind := "control"
	if bulkDial(ctx) {
		kind = "bulk"
	}
	line, _ := json.Marshal(relayHello{Peer: peer.Name, Kind: kind})
	if _, err := conn.Write(append(line, '\n')); err != nil {
		_ = conn.Close()
		return nil, err
	}
	return conn, nil
}

// bulkDialKey is the context key of withBulkDial.
type bulkDialKey struct{}

// withBulkDial marks ctx as the dial of a bulk link (bulk) or of a
// control link, for a transport that names the kind (Relay).
func withBulkDial(ctx context.Context, bulk bool) context.Context {
	return context.WithValue(ctx, bulkDialKey{}, bulk)
}

// bulkDial reports whether ctx is the dial of a bulk link.
func bulkDial(ctx context.Context) bool {
	bulk, _ := ctx.Value(bulkDialKey{}).(bool)
	return bulk
}

// addrHostPort is the host:port of a cluster peer's address,
// https://host:port.
func addrHostPort(addr string) (string, error) {
	if addr == "" {
		return "", errors.New("the peer has no address")
	}
	if !strings.Contains(addr, "://") {
		addr = "https://" + addr
	}
	u, err := url.Parse(addr)
	if err != nil {
		return "", err
	}
	if u.Scheme != "https" || u.Host == "" || u.Port() == "" {
		return "", errors.New("want https://host:port, got " + addr)
	}
	return u.Host, nil
}

// RegisterTransport makes t the transport for peers listed with via. A
// peer whose via this node has no transport for is not dialed.
func (m *Mesh) RegisterTransport(via string, t Transport) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.transports[via] = t
}

// transport is the transport for via, or nil.
func (m *Mesh) transport(via string) Transport {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.transports[via]
}

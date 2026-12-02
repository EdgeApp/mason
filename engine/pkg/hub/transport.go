package hub

// transport.go: the byte streams cluster links run on. A cluster peer is
// dialed through the transport its pushed list names (via): TLS, the
// WebSocket upgrade and the framed link protocol run on whatever conn the
// transport opens, so a transport that reaches a peer some other way (a
// relay through the master) changes nothing above it.

import (
	"context"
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

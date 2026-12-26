package cdp

// webguard.go (maestro-d): a web-only browser reaches no service on its
// own host, its link-local network or a cloud metadata address. Those
// services act with the host's authority and trust a caller on the host:
// a simulator's or phone's WebDriverAgent, a UIAutomator port, a plain
// daemon's tokenless loopback listener, any Chrome's DevTools port, a
// cloud instance's credentials. A page loaded from one of them is that
// service's own origin and could drive it. Every connection a web-only
// browser makes (pages, workers, WebSockets, downloads) goes through this
// SOCKS5 proxy, which resolves the name itself and connects only to an
// address netguard.ReasonAtScope allows: not loopback or unspecified, none of
// the host's own interface addresses (its LAN, VPN or container-bridge
// address reaches the same services without leaving the host), not
// link-local (169.254.0.0/16, fe80::/10) and not a cloud metadata address
// netguard lists. A name that resolves to one of them
// (DNS rebinding included) is refused as the literal address is. Two
// things exempt a port: a port forward of the browser's own lease, on
// 127.0.0.1 and only for that browser (netguard.AllowForward), and the hub's
// own test switch netguard.EnvAllowHostPorts.

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"log"
	"net"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/netguard"
)

// webGuard is the host-refusing SOCKS5 proxy of one web-only browser.
type webGuard struct {
	// scope is the browser's lease (its profile directory's name): the
	// ports of that lease's port forwards are allowed on 127.0.0.1
	// (netguard.AllowForward). "" allows none.
	scope string
	ln    net.Listener
	mu    sync.Mutex
	conns map[net.Conn]struct{}
	done  bool
	wg    sync.WaitGroup
}

// webGuardDial dials an address the guard allows, an IP literal the guard
// checked (dial), so nothing is resolved again; tests replace it.
var webGuardDial = func(ctx context.Context, addr string) (net.Conn, error) {
	var d net.Dialer
	return d.DialContext(ctx, "tcp", addr)
}

// webGuardLookup resolves a name the browser asks for; tests replace it.
var webGuardLookup = net.DefaultResolver.LookupIPAddr

// webGuardBlocked reports whether a web-only browser may not connect to
// ip: netguard.Blocked, which a remote caller's session JavaScript shares.
func webGuardBlocked(ip net.IP) bool { return netguard.Blocked(ip) }

// webGuardHandshakeWait bounds a client's SOCKS handshake, and
// webGuardDialWait its connection to the destination.
const (
	webGuardHandshakeWait = 10 * time.Second
	webGuardDialWait      = 30 * time.Second
)

// startWebGuard listens on a loopback port for the connections of the
// browser guarded under scope (guardScope).
func startWebGuard(scope string) (*webGuard, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	g := &webGuard{scope: scope, ln: ln, conns: map[net.Conn]struct{}{}}
	g.wg.Add(1)
	go g.accept()
	return g, nil
}

// guardScope is the guard scope of a browser with profile userDataDir:
// the profile's name, which a hub's browser device names after its lease
// (browsers.Pool.Attach), so the lease's port forwards are allowed to it.
// A browser with no profile of its own has none.
func guardScope(userDataDir string) string {
	if userDataDir == "" {
		return ""
	}
	return filepath.Base(filepath.Clean(userDataDir))
}

// proxyServer is the --proxy-server value that routes the browser here.
func (g *webGuard) proxyServer() string {
	return "socks5://" + g.ln.Addr().String()
}

// Close stops the guard and ends every connection through it.
func (g *webGuard) Close() {
	g.mu.Lock()
	g.done = true
	for c := range g.conns {
		_ = c.Close()
	}
	g.mu.Unlock()
	_ = g.ln.Close()
	g.wg.Wait()
}

// track records c until untrack; false when the guard is closed.
func (g *webGuard) track(c net.Conn) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.done {
		return false
	}
	g.conns[c] = struct{}{}
	return true
}

func (g *webGuard) untrack(c net.Conn) {
	g.mu.Lock()
	delete(g.conns, c)
	g.mu.Unlock()
}

func (g *webGuard) accept() {
	defer g.wg.Done()
	for {
		c, err := g.ln.Accept()
		if err != nil {
			return
		}
		if !g.track(c) {
			_ = c.Close()
			return
		}
		g.wg.Add(1)
		go func() {
			defer g.wg.Done()
			defer g.untrack(c)
			defer c.Close()
			g.serve(c)
		}()
	}
}

// SOCKS5 reply codes (RFC 1928).
const (
	socksSucceeded       = 0x00
	socksNotAllowed      = 0x02
	socksHostUnreachable = 0x04
	socksCmdUnsupported  = 0x07
	socksAddrUnsupported = 0x08
)

// serve answers one CONNECT: no authentication, a destination by IPv4,
// IPv6 or name, and a tunnel once the destination is allowed.
func (g *webGuard) serve(c net.Conn) {
	_ = c.SetDeadline(time.Now().Add(webGuardHandshakeWait))
	var head [2]byte
	if _, err := io.ReadFull(c, head[:]); err != nil || head[0] != 5 {
		return
	}
	methods := make([]byte, head[1])
	if _, err := io.ReadFull(c, methods); err != nil {
		return
	}
	if _, err := c.Write([]byte{5, 0}); err != nil {
		return
	}
	var req [4]byte
	if _, err := io.ReadFull(c, req[:]); err != nil || req[0] != 5 {
		return
	}
	if req[1] != 1 { // CONNECT only
		socksReply(c, socksCmdUnsupported)
		return
	}
	var host string
	switch req[3] {
	case 1:
		ip := make(net.IP, 4)
		if _, err := io.ReadFull(c, ip); err != nil {
			return
		}
		host = ip.String()
	case 4:
		ip := make(net.IP, 16)
		if _, err := io.ReadFull(c, ip); err != nil {
			return
		}
		host = ip.String()
	case 3:
		var n [1]byte
		if _, err := io.ReadFull(c, n[:]); err != nil {
			return
		}
		name := make([]byte, n[0])
		if _, err := io.ReadFull(c, name); err != nil {
			return
		}
		host = string(name)
	default:
		socksReply(c, socksAddrUnsupported)
		return
	}
	var portBuf [2]byte
	if _, err := io.ReadFull(c, portBuf[:]); err != nil {
		return
	}
	port := strconv.Itoa(int(binary.BigEndian.Uint16(portBuf[:])))

	ctx, cancel := context.WithTimeout(context.Background(), webGuardDialWait)
	defer cancel()
	dst, code := g.dial(ctx, host, port)
	if dst == nil {
		socksReply(c, code)
		return
	}
	defer dst.Close()
	if !g.track(dst) {
		return
	}
	defer g.untrack(dst)
	if !socksReply(c, socksSucceeded) {
		return
	}
	_ = c.SetDeadline(time.Time{})
	done := make(chan struct{}, 2)
	pipe := func(to, from net.Conn) {
		_, _ = io.Copy(to, from)
		if tc, ok := to.(interface{ CloseWrite() error }); ok {
			_ = tc.CloseWrite()
		} else {
			_ = to.Close()
		}
		done <- struct{}{}
	}
	go pipe(dst, c)
	go pipe(c, dst)
	<-done
	<-done
}

// dial resolves host and connects to the first allowed address that
// answers. A host with no allowed address is refused: socksNotAllowed.
func (g *webGuard) dial(ctx context.Context, host, port string) (net.Conn, byte) {
	var ips []net.IP
	if ip := net.ParseIP(host); ip != nil {
		ips = []net.IP{ip}
	} else {
		addrs, err := webGuardLookup(ctx, host)
		if err != nil {
			return nil, socksHostUnreachable
		}
		for _, a := range addrs {
			ips = append(ips, a.IP)
		}
	}
	code := byte(socksNotAllowed)
	reason := "no address"
	portNum, err := strconv.Atoi(port)
	if err != nil {
		ips, reason = nil, "no port"
	}
	for _, ip := range ips {
		if r := netguard.ReasonAtScope(g.scope, ip, portNum); r != "" {
			reason = r
			continue
		}
		conn, err := webGuardDial(ctx, net.JoinHostPort(ip.String(), port))
		if err == nil {
			// A connection to a port forward of this lease: its listener
			// takes it by this record (netguard.TakeForwardDial).
			if a, ok := conn.LocalAddr().(*net.TCPAddr); ok && ip.Equal(net.IPv4(127, 0, 0, 1)) {
				netguard.ForwardDialed(g.scope, portNum, a.Port)
			}
			return conn, socksSucceeded
		}
		code = socksHostUnreachable
		if errors.Is(err, context.DeadlineExceeded) {
			break
		}
	}
	if code == socksNotAllowed {
		log.Printf("[browser] refused a web-only browser's connection to %s: %s", net.JoinHostPort(host, port), reason)
	}
	return nil, code
}

// socksReply writes a reply with code and a zero bound address.
func socksReply(c net.Conn, code byte) bool {
	_, err := c.Write([]byte{5, code, 0, 1, 0, 0, 0, 0, 0, 0})
	return err == nil
}

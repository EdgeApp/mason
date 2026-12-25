// Package netguard (maestro-d) names the addresses that a caller who must
// not reach a hub's host may not connect to: the host's loopback and
// unspecified addresses, every address of the host's own interfaces, the
// host-local service addresses no interface holds (Tailscale's), the
// link-local ranges, the cloud metadata addresses, and every address a
// device listing carries (SetDeviceAddrs). The services there trust their
// own host or its network position: a simulator's WebDriverAgent, a
// phone's UIAutomator port, a phone's WebDriverAgent on its Wi-Fi
// address, a browser's DevTools port, a cloud instance's credentials. A remote caller's browser device
// (pkg/driver/browser/cdp's web guard) and a remote caller's session
// JavaScript http (pkg/jsengine) both refuse them: the browser through
// ReasonAtScope, which also lets it reach its own lease's port forwards,
// 127.0.0.1 at the ports AllowForward names; the JavaScript through Blocked
// and Control, which know no such exception.
//
// The check is on the IP actually dialed: a name that resolves to one of
// these addresses (DNS rebinding included), or a redirect to one, is
// refused as the literal address is.
//
// EnvAllowHostPorts, in the hub process's own environment, is a test
// switch that exempts listed ports of the host's own addresses and
// loopback (ReasonAt, Control); nothing a caller sends sets it. The engine
// calls AllowForward, for a forward of the lease that holds the browser.
package netguard

import (
	"context"
	"errors"
	"fmt"
	"log"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// ErrRefused is the error Control returns, wrapped with the address and
// the reason.
var ErrRefused = errors.New("refused: a remote caller reaches nothing on this host, its link-local network or a cloud metadata address")

// metadataAddrs are the cloud metadata services that are not link-local:
// AWS's IPv6 one, Google Compute Engine's, Oracle Cloud's IPv6 one and
// Alibaba Cloud's. 169.254.169.254 is link-local.
var metadataAddrs = []net.IP{
	net.ParseIP("fd00:ec2::254"),
	net.ParseIP("fd20:ce::254"),
	net.ParseIP("fd00:c1::a9fe:a9fe"),
	net.ParseIP("100.100.100.200"),
}

// hostServiceAddrs are addresses no interface holds that a service on the
// host itself answers: Tailscale's quad-100 service address (tailscaled's
// DNS and local node view), IPv4 and IPv6.
var hostServiceAddrs = []net.IP{
	net.ParseIP("100.100.100.100"),
	net.ParseIP("fd7a:115c:a1e0::53"),
}

// ownRefresh is how long the host's interface addresses are cached: an
// address the host gains is refused from at most this long after.
const ownRefresh = time.Second

// interfaceAddrs reads the host's interface addresses; tests replace it.
var interfaceAddrs = net.InterfaceAddrs

var own struct {
	mu    sync.Mutex
	addrs []net.IP
	at    time.Time
}

// ownAddrs returns the host's interface addresses, read again once the
// cached reading is older than ownRefresh. A failed read keeps the last.
func ownAddrs() []net.IP {
	own.mu.Lock()
	defer own.mu.Unlock()
	if own.at.IsZero() || time.Since(own.at) >= ownRefresh {
		if addrs, err := interfaceAddrs(); err == nil {
			ips := make([]net.IP, 0, len(addrs))
			for _, a := range addrs {
				switch v := a.(type) {
				case *net.IPNet:
					ips = append(ips, v.IP)
				case *net.IPAddr:
					ips = append(ips, v.IP)
				}
			}
			own.addrs = ips
		}
		own.at = time.Now()
	}
	return own.addrs
}

// deviceRefresh is how long the device addresses are cached: an address a
// listing gains is refused, and one it drops allowed again, at most this
// long after.
const deviceRefresh = time.Second

var devices struct {
	mu      sync.Mutex
	sources map[string]func() []net.IP
	addrs   []net.IP
	at      time.Time
}

// SetDeviceAddrs registers fn, under name, as a source of device
// addresses: every address a device listing carries, such as a shared
// phone's Wi-Fi address, which the phone's own unauthenticated services
// (WebDriverAgent, a runner) listen on. A hub registers its own phones'
// and its peers' listings. They are refused like the host's own
// addresses, so a remote caller's browser or session JavaScript never
// drives a phone it does not hold the lease of. The sources are read
// again once the last reading is older than deviceRefresh; fn must not
// call into this package. A nil fn removes the source.
func SetDeviceAddrs(name string, fn func() []net.IP) {
	devices.mu.Lock()
	defer devices.mu.Unlock()
	if fn == nil {
		delete(devices.sources, name)
	} else {
		if devices.sources == nil {
			devices.sources = map[string]func() []net.IP{}
		}
		devices.sources[name] = fn
	}
	devices.at = time.Time{}
}

// deviceAddrs returns every registered source's device addresses, read
// again once the cached reading is older than deviceRefresh.
func deviceAddrs() []net.IP {
	devices.mu.Lock()
	defer devices.mu.Unlock()
	if devices.at.IsZero() || time.Since(devices.at) >= deviceRefresh {
		var ips []net.IP
		for _, fn := range devices.sources {
			ips = append(ips, fn()...)
		}
		devices.addrs, devices.at = ips, time.Now()
	}
	return devices.addrs
}

// The reasons Reason gives.
const (
	reasonLoopback = "a loopback address"
	reasonOwn      = "an address of this host"
	reasonDevice   = "a listed device's address"
)

// EnvAllowHostPorts is a test switch read once from the process's own
// environment, never from a caller (attach env, --pass-env or config.json
// do not reach it): a comma-separated list of "host:port" or ":port"
// entries, host an address literal. A connection to loopback or to one of
// the host's own interface addresses at a listed port (and, for a
// "host:port" entry, that address) is not refused by ReasonAt and
// Control, so an end-to-end test can serve its page from the hub's own
// machine. It never exempts an unspecified, link-local, cloud metadata or
// host service address, nor a listed device's address, whatever it lists.
// Operators do not set it in production.
const EnvAllowHostPorts = "MAESTRO_D_BROWSER_ALLOW_HOST_PORTS"

// hostPort is one EnvAllowHostPorts entry; ip nil for ":port".
type hostPort struct {
	ip   net.IP
	port int
}

// getenv reads the process's environment; tests replace it.
var getenv = os.Getenv

var allow struct {
	once    sync.Once
	entries []hostPort
}

// allowed is EnvAllowHostPorts parsed, once.
func allowed() []hostPort {
	allow.once.Do(func() {
		allow.entries = parseAllow(getenv(EnvAllowHostPorts))
		if len(allow.entries) > 0 {
			log.Printf("[netguard] %s is set: a remote caller reaches this host's own addresses and loopback at %d listed port(s); a test switch, not for production", EnvAllowHostPorts, len(allow.entries))
		}
	})
	return allow.entries
}

// parseAllow parses an EnvAllowHostPorts value; an entry that is not
// "host:port" or ":port", with host an address literal and port 1 to
// 65535, is logged and left out.
func parseAllow(v string) []hostPort {
	var out []hostPort
	for _, e := range strings.Split(v, ",") {
		e = strings.TrimSpace(e)
		if e == "" {
			continue
		}
		host, port, err := net.SplitHostPort(e)
		n, perr := strconv.Atoi(port)
		var ip net.IP
		if host != "" {
			ip = ParseHost(host)
		}
		if err != nil || perr != nil || n < 1 || n > 65535 || (host != "" && ip == nil) {
			log.Printf("[netguard] %s: ignored entry %q: want host:port or :port, host an address", EnvAllowHostPorts, e)
			continue
		}
		out = append(out, hostPort{ip: ip, port: n})
	}
	return out
}

// Reason says why ip is refused, or "" when it is not: loopback (127/8,
// ::1, their IPv4-mapped forms), unspecified (0.0.0.0/8, ::), link-local
// (169.254.0.0/16, fe80::/10), a cloud metadata address, a service
// address the host itself answers (Tailscale's 100.100.100.100), one of
// the host's own interface addresses, or a listed device's address
// (SetDeviceAddrs).
func Reason(ip net.IP) string {
	switch {
	case ip == nil:
		return "not an address"
	case ip.IsLoopback():
		return reasonLoopback
	case ip.IsUnspecified():
		return "an unspecified address"
	}
	if ip4 := ip.To4(); ip4 != nil && ip4[0] == 0 {
		return "an unspecified address"
	}
	if ip.IsLinkLocalUnicast() {
		return "a link-local address"
	}
	for _, m := range metadataAddrs {
		if ip.Equal(m) {
			return "a cloud metadata address"
		}
	}
	for _, a := range hostServiceAddrs {
		if ip.Equal(a) {
			return "a service address of this host"
		}
	}
	for _, a := range ownAddrs() {
		if ip.Equal(a) {
			return reasonOwn
		}
	}
	for _, a := range deviceAddrs() {
		if ip.Equal(a) {
			return reasonDevice
		}
	}
	return ""
}

// Blocked reports whether a remote caller may not connect to ip.
func Blocked(ip net.IP) bool { return Reason(ip) != "" }

// ReasonAt says why a connection to ip at port is refused, or "" when it
// is not: Reason, except that loopback and the host's own addresses are
// allowed at a port EnvAllowHostPorts lists (a listed device's address
// never is).
func ReasonAt(ip net.IP, port int) string {
	r := Reason(ip)
	if r != reasonLoopback && r != reasonOwn {
		return r
	}
	for _, e := range allowed() {
		if e.port != port || (e.ip != nil && !e.ip.Equal(ip)) {
			continue
		}
		for _, a := range deviceAddrs() {
			if ip.Equal(a) {
				return reasonDevice
			}
		}
		return ""
	}
	return r
}

// forwards are the port forwards' allows (AllowForward): by scope, the
// ports of 127.0.0.1 that scope's guarded browser may reach.
var forwards struct {
	mu    sync.Mutex
	ports map[string]map[int]int
	// dialed holds, by scope and forward port, the local ports of the
	// connections that scope's guard made to it and its listener has not
	// taken yet (ForwardDialed, TakeForwardDial).
	dialed map[forwardDial]struct{}
	// news is closed, and replaced, when dialed gains an entry.
	news chan struct{}
}

// forwardDial is one connection a guard made to a forward's listener.
type forwardDial struct {
	scope      string
	port, from int
}

// AllowForward lets the browser guarded under scope (its lease, whose
// profile directory the hub names after it) reach 127.0.0.1:port: the
// node's listener of one of that lease's port forwards (Mason's engine,
// hubd/forward.go). Nothing else on loopback, and no other browser,
// gains anything. Each call is undone by one RemoveForward.
func AllowForward(scope string, port int) {
	if scope == "" {
		return
	}
	forwards.mu.Lock()
	defer forwards.mu.Unlock()
	if forwards.ports == nil {
		forwards.ports = map[string]map[int]int{}
	}
	if forwards.ports[scope] == nil {
		forwards.ports[scope] = map[int]int{}
	}
	forwards.ports[scope][port]++
}

// RemoveForward undoes one AllowForward.
func RemoveForward(scope string, port int) {
	forwards.mu.Lock()
	defer forwards.mu.Unlock()
	ports := forwards.ports[scope]
	if ports == nil {
		return
	}
	if ports[port]--; ports[port] <= 0 {
		delete(ports, port)
		for d := range forwards.dialed {
			if d.scope == scope && d.port == port {
				delete(forwards.dialed, d)
			}
		}
	}
	if len(ports) == 0 {
		delete(forwards.ports, scope)
	}
}

// forwardAllowed reports whether scope may reach ip:port through a port
// forward: ip exactly 127.0.0.1 and port one of scope's forwards.
func forwardAllowed(scope string, ip net.IP, port int) bool {
	if scope == "" || ip == nil || !ip.Equal(net.IPv4(127, 0, 0, 1)) {
		return false
	}
	forwards.mu.Lock()
	defer forwards.mu.Unlock()
	return forwards.ports[scope][port] > 0
}

// ForwardDialed records that scope's guard connected to 127.0.0.1:port
// from local port from, when port is one of scope's forwards. A guarded
// browser's connections are made by its guard, in this process, so the
// forward's listener cannot know them by the browser's own processes: it
// takes the ones recorded here (TakeForwardDial).
func ForwardDialed(scope string, port, from int) {
	forwards.mu.Lock()
	defer forwards.mu.Unlock()
	if scope == "" || forwards.ports[scope][port] <= 0 {
		return
	}
	if forwards.dialed == nil {
		forwards.dialed = map[forwardDial]struct{}{}
	}
	forwards.dialed[forwardDial{scope, port, from}] = struct{}{}
	if forwards.news != nil {
		close(forwards.news)
		forwards.news = nil
	}
}

// TakeForwardDial reports whether scope's guard made the connection to
// 127.0.0.1:port from local port from, once: a record is used up. The
// listener may accept a connection before its guard has recorded it, so
// it waits for the record until ctx ends.
func TakeForwardDial(ctx context.Context, scope string, port, from int) bool {
	d := forwardDial{scope, port, from}
	for {
		forwards.mu.Lock()
		if _, ok := forwards.dialed[d]; ok {
			delete(forwards.dialed, d)
			forwards.mu.Unlock()
			return true
		}
		if forwards.news == nil {
			forwards.news = make(chan struct{})
		}
		news := forwards.news
		forwards.mu.Unlock()
		select {
		case <-news:
		case <-ctx.Done():
			return false
		}
	}
}

// ReasonAtScope is ReasonAt for the browser guarded under scope: it also
// reaches 127.0.0.1 at the ports of its own lease's port forwards
// (AllowForward).
func ReasonAtScope(scope string, ip net.IP, port int) string {
	r := ReasonAt(ip, port)
	if r == reasonLoopback && forwardAllowed(scope, ip, port) {
		return ""
	}
	return r
}

// ParseHost is host as an IP when it is an address literal, with any
// "%zone" and IPv6 brackets dropped; nil for a name.
func ParseHost(host string) net.IP {
	host = strings.TrimSuffix(strings.TrimPrefix(host, "["), "]")
	if i := strings.IndexByte(host, '%'); i >= 0 {
		host = host[:i]
	}
	return net.ParseIP(host)
}

// Control is a net.Dialer Control hook that refuses a connection to an
// address ReasonAt refuses. It runs on the address the dialer connects to, after
// name resolution, so every name and every redirect is covered.
func Control(_, address string, _ syscall.RawConn) error {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return fmt.Errorf("%w: %s: %v", ErrRefused, address, err)
	}
	n, err := strconv.Atoi(port)
	if err != nil {
		return fmt.Errorf("%w: %s: %v", ErrRefused, address, err)
	}
	if r := ReasonAt(ParseHost(host), n); r != "" {
		return fmt.Errorf("%w: %s is %s", ErrRefused, address, r)
	}
	return nil
}

// Dialer is a net.Dialer that refuses Blocked addresses (Control).
func Dialer(timeout time.Duration) *net.Dialer {
	return &net.Dialer{Timeout: timeout, KeepAlive: 30 * time.Second, Control: Control}
}

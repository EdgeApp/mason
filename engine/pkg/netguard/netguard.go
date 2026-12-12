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
// JavaScript http (pkg/jsengine) both refuse them, through Blocked and
// Control.
//
// The check is on the IP actually dialed: a name that resolves to one of
// these addresses (DNS rebinding included), or a redirect to one, is
// refused as the literal address is.
//
// EnvAllowHostPorts, in the hub process's own environment, is a test
// switch that exempts listed ports of the host's own addresses and
// loopback (ReasonAt, Control); nothing a caller sends sets it.
package netguard

import (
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

// BlockedAt reports whether a remote caller may not connect to ip at
// port (ReasonAt).
func BlockedAt(ip net.IP, port int) bool { return ReasonAt(ip, port) != "" }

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
// address BlockedAt refuses. It runs on the address the dialer connects to, after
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

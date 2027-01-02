package coredevice

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// displayService is the device service that streams its displays.
const displayService = "com.apple.coredevice.displayservice"

// defaultRSDPort is the service directory's port on a tunnel the host did
// not make itself (pymobiledevice3's and go-ios's tunnels). macOS's own
// CoreDevice tunnel puts it on a port of its own, which remoted holds a
// connection to.
const defaultRSDPort = 58783

// dialTimeout bounds each TCP connection through the tunnel, and
// handshakeTimeout the wait for the service directory's handshake.
// Tests shorten them.
var (
	dialTimeout      = 5 * time.Second
	handshakeTimeout = 5 * time.Second
)

// dialer opens TCP connections through the CoreDevice tunnel. Tests use
// an in-memory device.
type dialer interface {
	DialContext(ctx context.Context, network, address string) (net.Conn, error)
}

// errNoTunnel is dialService's error when no candidate is the device's
// service directory.
var errNoTunnel = errors.New("no CoreDevice tunnel")

// endpointFinder returns the addresses where a device's service
// directory may listen, best first. Each connected device has its own. An
// error means that it could not look, which is not the same as none.
type endpointFinder func(ctx context.Context) ([]netip.AddrPort, error)

// directory is what the service directory's handshake says.
type directory struct {
	UDID     string
	Services map[string]int
}

// service is a verified connection to the device's display service, and
// what opens the device's other services.
type service struct {
	ctrl *xpcConn
	// Local is the Mac's tunnel-side address; Remote the device's.
	Local, Remote net.IP

	d   dialer
	dir knownDirectory
}

// open connects to another of the device's services by name.
func (s *service) open(ctx context.Context, name string) (*xpcConn, error) {
	conn, err := tunnelsOf(s.d).dial(ctx, s.dir, name)
	if err != nil {
		return nil, err
	}
	c, err := newXPCConn(conn)
	if err != nil {
		return nil, fmt.Errorf("%s at %s: %w", name, conn.RemoteAddr(), err)
	}
	return c, nil
}

// Close closes the display service connection.
func (s *service) Close() {
	if s != nil && s.ctrl != nil {
		_ = s.ctrl.Close()
	}
}

// dialService connects to udid's display service. When a directory it
// already knew leads nowhere, it reads the directory again.
func dialService(ctx context.Context, d dialer, find endpointFinder, udid string) (*service, error) {
	var svc *service
	err := tunnelsOf(d).through(ctx, find, udid, displayService, true, func(dir knownDirectory) (err error) {
		svc, err = connectDisplay(ctx, d, dir)
		return err
	})
	if errors.As(err, new(notOffered)) {
		return nil, fmt.Errorf("%s does not offer %s (it needs iOS 27 or later and its developer disk image)", udid, displayService)
	}
	return svc, err
}

// connectDisplay opens the display service through a known directory.
func connectDisplay(ctx context.Context, d dialer, known knownDirectory) (*service, error) {
	svc := &service{Remote: net.IP(known.at.Addr().AsSlice()), d: d, dir: known}
	ctrl, err := svc.open(ctx, displayService)
	if err != nil {
		return nil, err
	}
	svc.ctrl, svc.Local = ctrl, addrIP(ctrl.conn.LocalAddr())
	return svc, nil
}

func dialConn(ctx context.Context, d dialer, addr string) (net.Conn, error) {
	dctx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	conn, err := d.DialContext(dctx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("dial %s: %w", addr, err)
	}
	return conn, nil
}

// readDirectory connects to the service directory at addr and reads its
// handshake.
func readDirectory(ctx context.Context, d dialer, addr string) (*xpcConn, directory, error) {
	conn, err := dialConn(ctx, d, addr)
	if err != nil {
		return nil, directory{}, err
	}
	x, err := newXPCConn(conn)
	if err != nil {
		return nil, directory{}, fmt.Errorf("service directory at %s: %w", addr, err)
	}
	deadline := time.Now().Add(handshakeTimeout)
	for {
		m, err := x.readMessage(time.Until(deadline))
		if err != nil {
			_ = x.Close()
			return nil, directory{}, fmt.Errorf("service directory at %s: %w", addr, err)
		}
		if m.Body["MessageType"] == nil {
			continue // the opening sequence's empty dictionary
		}
		dir, err := parseDirectory(m.Body)
		if err != nil {
			_ = x.Close()
			return nil, directory{}, fmt.Errorf("service directory at %s: %w", addr, err)
		}
		return x, dir, nil
	}
}

// parseDirectory reads the handshake's device identity and service ports.
func parseDirectory(body map[string]any) (directory, error) {
	if t, _ := body["MessageType"].(string); t != "Handshake" {
		return directory{}, fmt.Errorf("expected a Handshake, got %v", body["MessageType"])
	}
	props, _ := body["Properties"].(map[string]any)
	udid, _ := props["UniqueDeviceID"].(string)
	if udid == "" {
		return directory{}, errors.New("the handshake names no UniqueDeviceID")
	}
	dir := directory{UDID: udid, Services: map[string]int{}}
	services, _ := body["Services"].(map[string]any)
	for name, v := range services {
		entry, _ := v.(map[string]any)
		ps, _ := entry["Port"].(string)
		if p, err := strconv.Atoi(ps); err == nil && p > 0 && p < 65536 {
			dir.Services[name] = p
		}
	}
	return dir, nil
}

func addrIP(a net.Addr) net.IP {
	switch a := a.(type) {
	case *net.TCPAddr:
		return a.IP
	case *net.UDPAddr:
		return a.IP
	}
	host, _, err := net.SplitHostPort(a.String())
	if err != nil {
		return nil
	}
	return net.ParseIP(host)
}

// remotedEndpoints asks nettop for remoted's established connections.
// macOS's CoreDevice tunnel gives each device a private address, and
// remoted keeps a connection to that device's service directory, on a
// port that changes with every tunnel.
func remotedEndpoints(ctx context.Context) ([]netip.AddrPort, error) {
	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, err := exec.CommandContext(cctx, "nettop", "-L", "1", "-m", "tcp", "-n", "-x", "-p", "remoted", "-J", "state").Output()
	if err != nil {
		return nil, fmt.Errorf("nettop: %w", err)
	}
	return parseNettop(string(out)), nil
}

var nettopRow = regexp.MustCompile(`<->([0-9A-Fa-f:]+)\.(\d+),Established`)

// parseNettop returns the foreign endpoints of the Established rows on a
// tunnel address (not link-local USB ones), in order and without repeats,
// then defaultRSDPort on each of those addresses as a last resort.
func parseNettop(out string) []netip.AddrPort {
	var eps []netip.AddrPort
	var ips []netip.Addr
	seen := map[netip.AddrPort]bool{}
	for _, line := range strings.Split(out, "\n") {
		m := nettopRow.FindStringSubmatch(line)
		if m == nil {
			continue
		}
		ip, err := netip.ParseAddr(m[1])
		if err != nil || ip.IsLinkLocalUnicast() || ip.IsLoopback() {
			continue
		}
		p, err := strconv.ParseUint(m[2], 10, 16)
		if err != nil || p == 0 {
			continue
		}
		ep := netip.AddrPortFrom(ip, uint16(p))
		if seen[ep] {
			continue
		}
		seen[ep] = true
		eps = append(eps, ep)
		if !slices.Contains(ips, ip) {
			ips = append(ips, ip)
		}
	}
	for _, ip := range ips {
		if ep := netip.AddrPortFrom(ip, defaultRSDPort); !seen[ep] {
			eps = append(eps, ep)
		}
	}
	return eps
}

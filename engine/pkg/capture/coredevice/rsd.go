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
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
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
// directory may listen, best first. Each connected device has its own.
type endpointFinder func(ctx context.Context) []netip.AddrPort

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

	d        dialer
	host     string         // the device's tunnel address
	services map[string]int // the directory's services and ports
}

// open connects to another of the device's services by name.
func (s *service) open(ctx context.Context, name string) (*xpcConn, error) {
	port, ok := s.services[name]
	if !ok {
		return nil, fmt.Errorf("the device does not offer %s", name)
	}
	addr := net.JoinHostPort(s.host, strconv.Itoa(port))
	conn, err := dialConn(ctx, s.d, addr)
	if err != nil {
		return nil, err
	}
	c, err := newXPCConn(conn)
	if err != nil {
		return nil, fmt.Errorf("%s at %s: %w", name, addr, err)
	}
	return c, nil
}

// Close closes the display service connection.
func (s *service) Close() {
	if s != nil && s.ctrl != nil {
		_ = s.ctrl.Close()
	}
}

// directories holds each device's service directory, as its handshake gave
// it, for the connections a process makes through one dialer. A process
// does the handshake once per device and tunnel: a handshake while one of
// its service connections to the device is open makes CoreDeviceService
// lose the device until it restarts (every devicectl call then takes 20 s
// and fails with "Failed to allocate RSD device"). Opening more service
// connections through a known directory is harmless.
var directories = struct {
	sync.Mutex
	m map[directoryKey]knownDirectory
}{m: map[directoryKey]knownDirectory{}}

type directoryKey struct {
	d    dialer
	udid string
}

type knownDirectory struct {
	at       netip.AddrPort // where the directory answered: the tunnel
	services map[string]int
}

// dialService connects to udid's display service. It reuses the directory
// it knows while the tunnel it came through is still among the endpoints
// find returns; otherwise it reads the directories there, skipping the
// other devices', and closes the directory's connection once it has read
// it. Dials are serialized, so no handshake overlaps another dial.
func dialService(ctx context.Context, d dialer, find endpointFinder, udid string) (*service, error) {
	directories.Lock()
	defer directories.Unlock()
	key := directoryKey{d, strings.ToUpper(udid)}
	eps := find(ctx)
	if known, ok := directories.m[key]; ok {
		if slices.Contains(eps, known.at) {
			svc, err := connectDisplay(ctx, d, known)
			if err == nil {
				return svc, nil
			}
			logger.Info("capture %s: the known service directory failed (%v); reading it again", udid, err)
		}
		delete(directories.m, key)
	}
	var errs []error
	for _, ep := range eps {
		addr := ep.String()
		rsd, dir, err := readDirectory(ctx, d, addr)
		if err != nil {
			errs = append(errs, err)
			continue
		}
		_ = rsd.Close()
		if !strings.EqualFold(dir.UDID, udid) {
			errs = append(errs, fmt.Errorf("the service directory at %s is device %s, not %s", addr, dir.UDID, udid))
			continue // another device's tunnel
		}
		if _, ok := dir.Services[displayService]; !ok {
			return nil, fmt.Errorf("%s does not offer %s (it needs iOS 27 or later and its developer disk image)", udid, displayService)
		}
		known := knownDirectory{at: ep, services: dir.Services}
		svc, err := connectDisplay(ctx, d, known)
		if err != nil {
			return nil, err
		}
		directories.m[key] = known
		return svc, nil
	}
	if len(errs) == 0 {
		return nil, fmt.Errorf("%w to %s: remoted holds no tunnel connection", errNoTunnel, udid)
	}
	return nil, fmt.Errorf("%w to %s: %w", errNoTunnel, udid, errors.Join(errs...))
}

// connectDisplay opens the display service through a known directory.
func connectDisplay(ctx context.Context, d dialer, known knownDirectory) (*service, error) {
	svc := &service{Remote: net.IP(known.at.Addr().AsSlice()), d: d, host: known.at.Addr().String(), services: known.services}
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
func remotedEndpoints(ctx context.Context) []netip.AddrPort {
	cctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	out, _ := exec.CommandContext(cctx, "nettop", "-L", "1", "-m", "tcp", "-n", "-x", "-p", "remoted", "-J", "state").Output()
	return parseNettop(string(out))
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

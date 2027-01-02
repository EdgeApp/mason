package coredevice

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// tunnels is what a process knows of the devices it reaches through one
// dialer: each device's service directory, as its handshake gave it, and
// the service connections open to each tunnel address.
//
// A handshake with a device while one of this process's service
// connections to it is open makes CoreDeviceService lose the device until
// it restarts (every devicectl call then takes 20 s and fails with "Failed
// to allocate RSD device"). Opening more service connections through a
// known directory is harmless. So a directory is read once per device and
// tunnel, never at an address known to be another device's, and never at
// one with an open service connection.
type tunnels struct {
	d dialer
	// reading is held while directories are read, so a device that is not
	// known yet is read by one dial at a time and nobody connects to it
	// meanwhile. Dials to a known device do not take it.
	reading chan struct{}

	// mu guards the maps only: it is not held across a dial.
	mu    sync.Mutex
	known map[string]knownDirectory // by upper-case UDID
	open  map[netip.Addr]int        // service connections open or opening
	reads int
}

type knownDirectory struct {
	at       netip.AddrPort // where the directory answered: the tunnel
	services map[string]int
	read     int // which reading gave it
}

var allTunnels = struct {
	sync.Mutex
	m map[dialer]*tunnels
}{m: map[dialer]*tunnels{}}

func tunnelsOf(d dialer) *tunnels {
	allTunnels.Lock()
	defer allTunnels.Unlock()
	t := allTunnels.m[d]
	if t == nil {
		t = &tunnels{d: d, reading: make(chan struct{}, 1), known: map[string]knownDirectory{}, open: map[netip.Addr]int{}}
		allTunnels.m[d] = t
	}
	return t
}

// notOffered is the service that a device's directory does not list.
type notOffered string

func (n notOffered) Error() string { return "the device does not offer " + string(n) }

// through runs connect with udid's directory. When a directory known from
// before does not list the service, as before its developer disk image was
// mounted, it reads the directory again; with again, also when connect
// fails.
func (t *tunnels) through(ctx context.Context, find endpointFinder, udid, service string, again bool, connect func(knownDirectory) error) error {
	stale := 0
	for {
		dir, fresh, done, err := t.directoryOf(ctx, find, udid, stale)
		if err != nil {
			return err
		}
		_, offered := dir.services[service]
		if offered {
			err = connect(dir)
		} else {
			err = notOffered(service)
		}
		done()
		if err == nil || fresh || stale != 0 || (offered && !again) {
			return err
		}
		logger.Info("coredevice %s: the known service directory failed (%v); reading it again", udid, err)
		stale = dir.read
	}
}

// directoryOf returns udid's directory: the known one while its tunnel is
// among the endpoints find returns and it is not the reading stale, else
// one it reads there (fresh). The device counts as connected until done.
func (t *tunnels) directoryOf(ctx context.Context, find endpointFinder, udid string, stale int) (dir knownDirectory, fresh bool, done func(), err error) {
	udid = strings.ToUpper(udid)
	eps, unlisted := find(ctx)
	claim := func() (knownDirectory, func(), bool) { return t.claim(udid, eps, unlisted == nil, stale) }
	if dir, done, ok := claim(); ok {
		return dir, false, done, nil
	}
	if unlisted != nil {
		return dir, false, nil, fmt.Errorf("%w to %s: %w", errNoTunnel, udid, unlisted)
	}
	select {
	case t.reading <- struct{}{}:
		defer func() { <-t.reading }()
	case <-ctx.Done():
		return dir, false, nil, ctx.Err()
	}
	// The dial before this one may have read it.
	if dir, done, ok := claim(); ok {
		return dir, false, done, nil
	}
	var errs []error
	for _, ep := range eps {
		if err := t.mayRead(ep, udid); err != nil {
			errs = append(errs, err)
			continue
		}
		rsd, read, err := readDirectory(ctx, t.d, ep.String())
		if err != nil {
			errs = append(errs, err)
			continue
		}
		_ = rsd.Close()
		t.learn(ep, read)
		if dir, done, ok := claim(); ok {
			return dir, true, done, nil
		}
		errs = append(errs, otherDevice(ep, read.UDID, udid))
	}
	if len(errs) == 0 {
		return dir, false, nil, fmt.Errorf("%w to %s: remoted holds no tunnel connection", errNoTunnel, udid)
	}
	return dir, false, nil, fmt.Errorf("%w to %s: %w", errNoTunnel, udid, errors.Join(errs...))
}

func otherDevice(ep netip.AddrPort, is, want string) error {
	return fmt.Errorf("the service directory at %s is device %s, not %s", ep, is, want)
}

// claim returns udid's known directory and counts a connection to it, in
// one step, so no directory reading starts there before done. When the
// endpoints were listed it forgets the devices whose tunnel is gone; when
// they could not be, what is known still holds.
func (t *tunnels) claim(udid string, eps []netip.AddrPort, listed bool, stale int) (knownDirectory, func(), bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for id, k := range t.known {
		if listed && !slices.Contains(eps, k.at) && t.open[k.at.Addr()] == 0 {
			delete(t.known, id)
		}
	}
	k, ok := t.known[udid]
	if !ok || (stale != 0 && k.read == stale) || (listed && !slices.Contains(eps, k.at)) {
		return knownDirectory{}, nil, false
	}
	return k, t.connected(k.at.Addr()), true
}

// connected counts a connection to addr until the function it returns is
// called. Callers hold mu.
func (t *tunnels) connected(addr netip.Addr) func() {
	t.open[addr]++
	return sync.OnceFunc(func() {
		t.mu.Lock()
		defer t.mu.Unlock()
		if t.open[addr]--; t.open[addr] == 0 {
			delete(t.open, addr)
		}
	})
}

// mayRead refuses a directory at another device's address or at one with
// a connection open, and forgets what was known of udid there, so that
// nobody connects to it while it is read.
func (t *tunnels) mayRead(ep netip.AddrPort, udid string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	for id, k := range t.known {
		if id != udid && k.at.Addr() == ep.Addr() {
			return otherDevice(ep, id, udid)
		}
	}
	if t.open[ep.Addr()] > 0 {
		return fmt.Errorf("the service directory at %s is not read while a connection to it is open", ep)
	}
	if t.known[udid].at.Addr() == ep.Addr() {
		delete(t.known, udid)
	}
	return nil
}

func (t *tunnels) learn(ep netip.AddrPort, dir directory) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.reads++
	t.known[strings.ToUpper(dir.UDID)] = knownDirectory{at: ep, services: dir.Services, read: t.reads}
}

// dial connects to a service of the device dir is of. The connection
// counts as open until it is closed.
func (t *tunnels) dial(ctx context.Context, dir knownDirectory, name string) (net.Conn, error) {
	port, ok := dir.services[name]
	if !ok {
		return nil, notOffered(name)
	}
	t.mu.Lock()
	done := t.connected(dir.at.Addr())
	t.mu.Unlock()
	conn, err := dialConn(ctx, t.d, net.JoinHostPort(dir.at.Addr().String(), strconv.Itoa(port)))
	if err != nil {
		done()
		return nil, err
	}
	return &countedConn{Conn: conn, done: done}, nil
}

type countedConn struct {
	net.Conn
	done func()
}

func (c *countedConn) Close() error {
	defer c.done()
	return c.Conn.Close()
}

// DialDeviceService connects to one of a device's services through its
// CoreDevice tunnel (iOS and tvOS 17 or later). With bringUp, when there
// is no tunnel, it asks devicectl to bring one up and looks once more, and
// a known directory whose port refuses is read again. The
// bytes on the connection are the service's own.
func DialDeviceService(ctx context.Context, udid, name string, bringUp bool) (net.Conn, error) {
	return dialNamed(ctx, tunnelDialer, udid, name, bringUp)
}

func dialNamed(ctx context.Context, d dialer, udid, name string, bringUp bool) (net.Conn, error) {
	t := tunnelsOf(d)
	var conn net.Conn
	dial := func() error {
		return t.through(ctx, listEndpoints, udid, name, bringUp, func(dir knownDirectory) (err error) {
			conn, err = t.dial(ctx, dir, name)
			return err
		})
	}
	err := dial()
	if bringUp && errors.Is(err, errNoTunnel) {
		if uerr := bringUpTunnel(ctx, udid); uerr != nil {
			return nil, fmt.Errorf("%w (%v)", err, uerr)
		}
		err = dial()
	}
	if errors.As(err, new(notOffered)) {
		return nil, fmt.Errorf("%w (it needs Developer Mode and the developer disk image)", err)
	}
	return conn, err
}

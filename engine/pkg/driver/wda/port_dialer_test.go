package wda

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	goios "github.com/danielpaulus/go-ios/ios"
)

// dialPaths is a PortDialer's paths, each failing until a test sets it,
// and the operations it asked for in order.
type dialPaths struct {
	mu                sync.Mutex
	asked             []string
	mux, tunnel, core func(ctx context.Context) (net.Conn, error)
	listed            bool // usbmuxd lists the device
	hasTunnel         bool
	userspace         bool // the go-ios tunnel is
	devicectl         func(ctx context.Context) (DevicectlDevice, error)
	devicectls        atomic.Int32
}

func (p *dialPaths) note(what string) {
	p.mu.Lock()
	p.asked = append(p.asked, what)
	p.mu.Unlock()
}

func (p *dialPaths) took() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	s := strings.Join(p.asked, " ")
	p.asked = nil
	return s
}

func (p *dialPaths) dialer() *PortDialer {
	d := NewPortDialer(testUDID, 9000)
	d.deps = dialDeps{
		usbmuxDevice: func(string) (int, error) {
			p.note("list")
			if !p.listed {
				return 0, errors.New("not listed")
			}
			return 7, nil
		},
		usbmuxConnect: func(ctx context.Context, id int, port uint16) (net.Conn, error) { p.note("usbmux"); return p.mux(ctx) },
		agentTunnel: func(string) (goIOSTunnel, error) {
			p.note("agent")
			if !p.hasTunnel {
				return goIOSTunnel{}, errors.New("no tunnel")
			}
			return goIOSTunnel{Address: "fd00::1", UserspaceTUN: p.userspace}, nil
		},
		tunnelConnect: func(ctx context.Context, tn goIOSTunnel, port uint16) (net.Conn, error) {
			p.note("tunnel")
			return p.tunnel(ctx)
		},
		devicectlInfo: func(ctx context.Context, _ string) (DevicectlDevice, error) {
			p.devicectls.Add(1)
			p.note("devicectl")
			if p.devicectl != nil {
				return p.devicectl(ctx)
			}
			return DevicectlDevice{TunnelIP: "fd7d::1"}, nil
		},
		addrConnect: func(ctx context.Context, ip string, port uint16) (net.Conn, error) {
			p.note("coredevice")
			return p.core(ctx)
		},
	}
	return d
}

func piped(context.Context) (net.Conn, error) { a, _ := net.Pipe(); return a, nil }

func mustDial(t *testing.T, d *PortDialer) {
	t.Helper()
	c, err := d.Dial(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
}

// U6: usbmux, the go-ios tunnel, the CoreDevice address, in that order;
// the path that connects is kept, and later connections ask nothing else, but
// for usbmuxd's id of the device.
func TestPortDialer_Order(t *testing.T) {
	broken := func(context.Context) (net.Conn, error) { return nil, errors.New("broken") }
	for want, p := range map[string]*dialPaths{
		"list usbmux":                                   {listed: true, mux: piped},
		"list agent tunnel":                             {hasTunnel: true, tunnel: piped},
		"list agent devicectl coredevice":               {core: piped},
		"list usbmux agent tunnel devicectl coredevice": {listed: true, mux: broken, hasTunnel: true, tunnel: broken, core: piped},
	} {
		d := p.dialer()
		c, err := d.Dial(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		_ = c.Close()
		if got := p.took(); got != want {
			t.Errorf("the first connection asked %q, want %q", got, want)
		}
		if _, mux := c.(USBMuxConn); mux != strings.HasSuffix(want, " usbmux") {
			t.Errorf("%q gave a %T", want, c)
		}
		mustDial(t, d)
		last := want[strings.LastIndex(want, " ")+1:]
		if last == "usbmux" {
			last = want
		}
		if got := p.took(); got != last {
			t.Errorf("the second asked %q, want %q", got, last)
		}
	}
	p := &dialPaths{devicectl: func(context.Context) (DevicectlDevice, error) { return DevicectlDevice{}, nil }}
	_, err := p.dialer().Dial(t.Context())
	for _, part := range []string{"not reachable", "not listed", "no tunnel", "no connected tunnel"} {
		if err == nil || !strings.Contains(err.Error(), part) {
			t.Errorf("no path: %v lacks %q", err, part)
		}
	}
}

// usbmuxd restarts and gives the device's id to another phone: the kept path
// connects to the device's new one, and is forgotten once the device is gone.
func TestPortDialer_UsbmuxIDsAnew(t *testing.T) {
	ids := map[string]int{testUDID: 3, "other": 4}
	var connected []int
	p := &dialPaths{}
	d := p.dialer()
	d.deps.usbmuxDevice = func(udid string) (int, error) {
		if id, ok := ids[udid]; ok {
			return id, nil
		}
		return 0, errors.New("not listed")
	}
	d.deps.usbmuxConnect = func(ctx context.Context, id int, _ uint16) (net.Conn, error) {
		connected = append(connected, id)
		return piped(ctx)
	}
	mustDial(t, d)
	ids = map[string]int{testUDID: 4, "other": 3}
	mustDial(t, d)
	if !slices.Equal(connected, []int{3, 4}) {
		t.Fatalf("connected to %v", connected)
	}
	ids = map[string]int{"other": 3}
	p.hasTunnel, p.tunnel = true, piped
	mustDial(t, d)
	if got := p.took(); len(connected) != 2 || got != "agent tunnel" {
		t.Fatalf("without the device: connected to %v, asked %q", connected, got)
	}
}

// A go-ios userspace tunnel connects whether or not it reaches the device, so
// it is used and not kept: the next connection is usbmux's again as soon as
// usbmuxd lists the device, and connections that share a search each get one.
func TestPortDialer_UserspaceTunnelNotKept(t *testing.T) {
	p := &dialPaths{mux: piped, hasTunnel: true, userspace: true, tunnel: piped}
	d := p.dialer()
	for range 2 {
		mustDial(t, d)
		if got := p.took(); got != "list agent tunnel" {
			t.Fatalf("without usbmux: asked %q", got)
		}
	}
	p.listed = true
	mustDial(t, d)
	mustDial(t, d)
	if got := p.took(); got != "list usbmux list usbmux" {
		t.Fatalf("with usbmux again: asked %q", got)
	}

	const n = 8
	p = &dialPaths{hasTunnel: true, userspace: true, tunnel: piped}
	d = p.dialer()
	agent := d.deps.agentTunnel
	d.deps.agentTunnel = func(udid string) (goIOSTunnel, error) {
		for waiting := 0; waiting < n; time.Sleep(time.Millisecond) {
			d.mu.Lock()
			waiting = d.running.waiting
			d.mu.Unlock()
		}
		return agent(udid)
	}
	conns := make(chan net.Conn, n)
	for range n {
		go func() {
			c, err := d.Dial(t.Context())
			if err != nil {
				t.Error(err)
			}
			conns <- c
		}()
	}
	seen := map[net.Conn]bool{}
	for range n {
		c := <-conns
		if c == nil || seen[c] {
			t.Fatal("two connections got one between them")
		}
		seen[c] = true
	}
	if got := strings.Count(p.took(), "agent"); got != 1 {
		t.Errorf("the agent was asked %d times", got)
	}
}

// Many connections at once, then one after another, over CoreDevice make
// one devicectl call in all.
func TestPortDialer_OneDevicectl(t *testing.T) {
	const n = 64
	p := &dialPaths{core: piped}
	d := p.dialer()
	p.devicectl = func(ctx context.Context) (DevicectlDevice, error) {
		// Until every connection waits for this one.
		for {
			d.mu.Lock()
			waiting := d.running.waiting
			d.mu.Unlock()
			if waiting == n {
				return DevicectlDevice{TunnelIP: "fd7d::1"}, nil
			}
			select {
			case <-ctx.Done():
				return DevicectlDevice{}, ctx.Err()
			case <-time.After(time.Millisecond):
			}
		}
	}
	var wg sync.WaitGroup
	conns := make(chan net.Conn, n)
	for range n {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c, err := d.Dial(t.Context())
			if err != nil {
				t.Error(err)
			}
			conns <- c
		}()
	}
	wg.Wait()
	close(conns)
	seen := map[net.Conn]bool{}
	for c := range conns {
		if c == nil || seen[c] {
			t.Fatal("two connections got one between them")
		}
		seen[c] = true
	}
	for range n {
		mustDial(t, d)
	}
	if got := p.devicectls.Load(); got != 1 {
		t.Fatalf("%d devicectl calls", got)
	}
}

// The device's own refusal keeps the path; any other failure forgets it
// and looks once more, once for everybody waiting, who share a failure too.
func TestPortDialer_Failures(t *testing.T) {
	var core func(ctx context.Context) (net.Conn, error)
	var mu sync.Mutex
	set := func(f func(ctx context.Context) (net.Conn, error)) { mu.Lock(); core = f; mu.Unlock() }
	p := &dialPaths{core: func(ctx context.Context) (net.Conn, error) {
		mu.Lock()
		f := core
		mu.Unlock()
		return f(ctx)
	}}
	d := p.dialer()
	refused := func(context.Context) (net.Conn, error) { return nil, ErrPortRefused }
	set(refused)
	// Refused while the path is looked for: found, and kept.
	if _, err := d.Dial(t.Context()); !errors.Is(err, ErrPortRefused) {
		t.Fatal(err)
	}
	set(piped)
	mustDial(t, d)
	set(refused)
	if _, err := d.Dial(t.Context()); !errors.Is(err, ErrPortRefused) {
		t.Fatal(err)
	}
	if n := p.devicectls.Load(); n != 1 {
		t.Fatalf("%d devicectl calls after refusals", n)
	}
	// The tunnel went: one connection fails, the search finds it again.
	var calls atomic.Int32
	set(func(ctx context.Context) (net.Conn, error) {
		if calls.Add(1) == 1 {
			return nil, errors.New("no route to host")
		}
		return piped(ctx)
	})
	mustDial(t, d)
	if n := p.devicectls.Load(); n != 2 {
		t.Fatalf("%d devicectl calls after the path failed", n)
	}
	// It fails for all of them, and stays gone: one search, one failure.
	const n = 16
	gate := make(chan struct{})
	set(func(context.Context) (net.Conn, error) { return nil, errors.New("gone") })
	p.devicectl = func(context.Context) (DevicectlDevice, error) {
		<-gate
		return DevicectlDevice{}, errors.New("no device")
	}
	errs := make(chan error, n)
	for range n {
		go func() { _, err := d.Dial(t.Context()); errs <- err }()
	}
	for {
		d.mu.Lock()
		all := d.running != nil && d.running.waiting == n
		d.mu.Unlock()
		if all {
			break
		}
		time.Sleep(time.Millisecond)
	}
	close(gate)
	for range n {
		if err := <-errs; err == nil || !strings.Contains(err.Error(), "no device") {
			t.Fatalf("a waiter got %v", err)
		}
	}
	if got := p.devicectls.Load(); got != 3 {
		t.Fatalf("%d devicectl calls, want 3", got)
	}
}

// Once every waiting connection has given up the devicectl call's context
// ends, one of them leaving does not end it, and a connection that comes
// while the search is ending starts the next.
func TestPortDialer_AllGiveUp(t *testing.T) {
	began, ended, release := make(chan struct{}, 2), make(chan struct{}), make(chan struct{})
	var first atomic.Bool
	p := &dialPaths{core: piped}
	p.devicectl = func(ctx context.Context) (DevicectlDevice, error) {
		if !first.CompareAndSwap(false, true) {
			return DevicectlDevice{TunnelIP: "fd7d::1"}, nil
		}
		began <- struct{}{}
		<-ctx.Done()
		close(ended)
		<-release
		return DevicectlDevice{}, ctx.Err()
	}
	d := p.dialer()
	ctx1, cancel1 := context.WithCancel(t.Context())
	ctx2, cancel2 := context.WithCancel(t.Context())
	errs := make(chan error, 2)
	go func() { _, err := d.Dial(ctx1); errs <- err }()
	<-began
	go func() { _, err := d.Dial(ctx2); errs <- err }()
	for {
		d.mu.Lock()
		both := d.running.waiting == 2
		d.mu.Unlock()
		if both {
			break
		}
		time.Sleep(time.Millisecond)
	}
	cancel1()
	if err := <-errs; !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	select {
	case <-ended:
		t.Fatal("the search ended with one connection still waiting")
	case <-time.After(50 * time.Millisecond):
	}
	cancel2()
	<-errs
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("devicectl outlived every connection")
	}
	// Still ending: one that gives up meanwhile, and one that waits it out.
	gone, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if _, err := d.Dial(gone); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	next := make(chan error, 1)
	go func() { _, err := d.Dial(t.Context()); next <- err }()
	time.Sleep(20 * time.Millisecond)
	close(release)
	if err := <-next; err != nil {
		t.Fatalf("the next search: %v", err)
	}
	if n := p.devicectls.Load(); n != 2 {
		t.Fatalf("%d devicectl calls", n)
	}
}

// A path that hangs is given up in time for the next: usbmuxd may list a
// phone it cannot connect to.
func TestPortDialer_HungPath(t *testing.T) {
	prev := pathTryTimeout
	pathTryTimeout = 50 * time.Millisecond
	t.Cleanup(func() { pathTryTimeout = prev })
	hang := func(ctx context.Context) (net.Conn, error) { <-ctx.Done(); return nil, ctx.Err() }
	for want, p := range map[string]*dialPaths{
		"list usbmux agent tunnel":                      {listed: true, mux: hang, hasTunnel: true, tunnel: piped},
		"list usbmux agent tunnel devicectl coredevice": {listed: true, mux: hang, hasTunnel: true, tunnel: hang, core: piped},
	} {
		d := p.dialer()
		mustDial(t, d)
		if got := p.took(); got != want {
			t.Errorf("asked %q, want %q", got, want)
		}
	}
	// The last path has all the time left.
	p := &dialPaths{core: piped, devicectl: func(ctx context.Context) (DevicectlDevice, error) {
		select {
		case <-time.After(4 * pathTryTimeout):
			return DevicectlDevice{TunnelIP: "fd7d::1"}, nil
		case <-ctx.Done():
			return DevicectlDevice{}, ctx.Err()
		}
	}}
	mustDial(t, p.dialer())
}

// A kept path that hangs is given up in time for the connection to go over
// another, which is then the one kept.
func TestPortDialer_HungKeptPath(t *testing.T) {
	prev := pathTryTimeout
	pathTryTimeout = 50 * time.Millisecond
	t.Cleanup(func() { pathTryTimeout = prev })
	p := &dialPaths{core: piped}
	d := p.dialer()
	mustDial(t, d)
	p.took()
	p.core = func(ctx context.Context) (net.Conn, error) { <-ctx.Done(); return nil, ctx.Err() }
	p.listed, p.mux = true, piped
	for _, want := range []string{"coredevice list usbmux", "list usbmux"} {
		mustDial(t, d)
		if got := p.took(); got != want {
			t.Errorf("asked %q, want %q", got, want)
		}
	}
}

// A search ends at its own limit, even in a call that takes no context.
func TestPortDialer_SearchLimit(t *testing.T) {
	prev := pathSearchTimeout
	pathSearchTimeout = 50 * time.Millisecond
	t.Cleanup(func() { pathSearchTimeout = prev })
	block := make(chan struct{})
	defer close(block)
	d := (&dialPaths{}).dialer()
	d.deps.usbmuxDevice = func(string) (int, error) { <-block; return 0, nil }
	if _, err := d.Dial(t.Context()); err == nil || !strings.Contains(err.Error(), "deadline exceeded") {
		t.Fatal(err)
	}
}

// fakeUsbmuxd answers one message on each connection with result number,
// or, for a negative one, with nothing; after a 0 it echoes.
func fakeUsbmuxd(t *testing.T, number int) {
	t.Helper()
	// A unix socket's path has a short limit, which t.TempDir may pass.
	dir, err := os.MkdirTemp("/tmp", "mux")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	t.Setenv("USBMUXD_SOCKET_ADDRESS", sock)
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				mux := goios.NewUsbMuxConnection(goios.NewDeviceConnectionWithConn(c))
				if _, err := mux.ReadMessage(); err != nil {
					return
				}
				if number >= 0 {
					_ = mux.Send(goios.MuxResponse{MessageType: "Result", Number: uint32(number)})
				}
				_, _ = io.Copy(c, c)
			}()
		}
	}()
}

func echoes(t *testing.T, c net.Conn, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = c.Write([]byte("ping"))
	buf := make([]byte, 4)
	if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "ping" {
		t.Fatalf("%q %v", buf, err)
	}
}

// The real connects: usbmuxd's results, the tunnels, and which refusals
// are the device's.
func TestPortDialer_Connects(t *testing.T) {
	ctx := t.Context()
	fakeUsbmuxd(t, 0)
	c, err := usbmuxConnect(ctx, 7, 9000)
	echoes(t, c, err)
	fakeUsbmuxd(t, 3)
	if _, err := usbmuxConnect(ctx, 7, 9000); !errors.Is(err, ErrPortRefused) {
		t.Errorf("usbmuxd's result 3: %v", err)
	}
	fakeUsbmuxd(t, 2)
	if _, err := usbmuxConnect(ctx, 7, 9000); err == nil || errors.Is(err, ErrPortRefused) {
		t.Errorf("usbmuxd's result 2: %v", err)
	}
	fakeUsbmuxd(t, -1)
	short, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancel()
	if _, err := usbmuxConnect(short, 7, 9000); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("a silent usbmuxd: %v", err)
	}
	t.Setenv("USBMUXD_SOCKET_ADDRESS", filepath.Join(t.TempDir(), "none"))
	if _, err := usbmuxConnect(ctx, 7, 9000); err == nil {
		t.Error("connected without usbmuxd")
	}
	if _, err := defaultDialDeps().usbmuxDevice(testUDID); err == nil {
		t.Error("a device listed without usbmuxd")
	}

	echo, _ := echoServer(t, 0)
	c, err = tunnelConnect(ctx, goIOSTunnel{Address: "127.0.0.1"}, uint16(echo))
	echoes(t, c, err)
	tun, _ := echoServer(t, 20)
	c, err = tunnelConnect(ctx, goIOSTunnel{Address: "fd00::1", UserspaceTUN: true, UserspaceTUNPort: tun}, 9000)
	echoes(t, c, err)
	closed := closedPort(t)
	if _, err := addrConnect(ctx, "127.0.0.1", uint16(closed)); !errors.Is(err, ErrPortRefused) {
		t.Errorf("a closed port: %v", err)
	}
	// The agent's own port, not the device's.
	_, err = tunnelConnect(ctx, goIOSTunnel{Address: "fd00::1", UserspaceTUN: true, UserspaceTUNPort: closed}, 9000)
	if !errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, ErrPortRefused) {
		t.Errorf("no agent at %s: %v", strconv.Itoa(closed), err)
	}
	if _, err := addrConnect(short, "127.0.0.1", uint16(echo)); err == nil || errors.Is(err, ErrPortRefused) {
		t.Errorf("an ended context: %v", err)
	}
}

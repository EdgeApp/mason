package coredevice

import (
	"context"
	"net"
	"net/netip"
	"runtime"
	"strings"
	"testing"
	"time"
)

const (
	tunnelA = "fd5b:8668:d90e::1"
	tunnelB = "fde1:aa23:2dbd::1"
)

func endpoints(eps ...string) endpointFinder {
	return func(context.Context) ([]netip.AddrPort, error) {
		var out []netip.AddrPort
		for _, e := range eps {
			out = append(out, netip.MustParseAddrPort(e))
		}
		return out, nil
	}
}

// handshakeFor is the recorded handshake with its UDID and display
// service port replaced.
func handshakeFor(t *testing.T, udid string, displayPort string) xpcMessage {
	t.Helper()
	m := fixture(t, "rsd-handshake.xpc")
	props := m.Body["Properties"].(map[string]any)
	props["UniqueDeviceID"] = udid
	services := m.Body["Services"].(map[string]any)
	if displayPort == "" {
		delete(services, displayService)
	} else {
		services[displayService].(map[string]any)["Port"] = displayPort
	}
	return m
}

// serveDirectory makes addr a service directory that greets with hs.
func serveDirectory(t *testing.T, d *fakeDialer, addr string, hs xpcMessage) {
	d.on(addr, func(c net.Conn) {
		serveFake(t, c, []xpcMessage{{Flags: flagAlwaysSet, Body: map[string]any{}}, hs}, nil)
	})
}

func TestParseDirectoryFixture(t *testing.T) {
	dir, err := parseDirectory(fixture(t, "rsd-handshake.xpc").Body)
	if err != nil {
		t.Fatal(err)
	}
	if dir.UDID != fakeUDID {
		t.Fatalf("UDID %q", dir.UDID)
	}
	if p := dir.Services[displayService]; p <= 0 || p > 65535 {
		t.Fatalf("display service port %d", p)
	}
	if len(dir.Services) < 10 {
		t.Fatalf("only %d services", len(dir.Services))
	}
}

func TestParseDirectoryRefusals(t *testing.T) {
	for name, body := range map[string]map[string]any{
		"not a handshake": {"MessageType": "Heartbeat"},
		"no UDID":         {"MessageType": "Handshake", "Properties": map[string]any{}},
	} {
		if _, err := parseDirectory(body); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	dir, err := parseDirectory(map[string]any{
		"MessageType": "Handshake",
		"Properties":  map[string]any{"UniqueDeviceID": "X"},
		"Services": map[string]any{
			"good":  map[string]any{"Port": "123"},
			"bad":   map[string]any{"Port": "x"},
			"range": map[string]any{"Port": "70000"},
			"none":  "nope",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(dir.Services) != 1 || dir.Services["good"] != 123 {
		t.Fatalf("services %v", dir.Services)
	}
}

func TestDialServiceFindsTheDevice(t *testing.T) {
	d := &fakeDialer{t: t}
	// Another device's tunnel comes first and is skipped.
	serveDirectory(t, d, "["+tunnelB+"]:61279", handshakeFor(t, "00008120-0000000000000002", "50000"))
	serveDirectory(t, d, "["+tunnelA+"]:54527", handshakeFor(t, fakeUDID, "49282"))
	var ctrl *fakeDevice
	d.on("["+tunnelA+"]:49282", func(c net.Conn) {
		ctrl = serveFake(t, c, nil, answerWith(fixture(t, "support-info.xpc").Body))
	})
	svc, err := dialService(context.Background(), d, endpoints("["+tunnelB+"]:61279", "["+tunnelA+"]:54527"), strings.ToLower(fakeUDID))
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	if !svc.Remote.Equal(net.ParseIP(tunnelA)) {
		t.Errorf("remote %v", svc.Remote)
	}
	// The local address is the connection's own: loopback here, the Mac's
	// tunnel address on a device.
	if !svc.Local.Equal(net.ParseIP("127.0.0.1")) {
		t.Errorf("local %v", svc.Local)
	}
	info, err := (&controller{c: svc.ctrl}).supportInfo()
	if err != nil || !info.Mirrored() {
		t.Fatalf("support info %+v %v", info, err)
	}
	if ctrl == nil || len(ctrl.requests()) != 1 {
		t.Fatal("the request did not reach the display service")
	}
}

func TestDialServiceOtherDeviceOnly(t *testing.T) {
	d := &fakeDialer{t: t}
	serveDirectory(t, d, "["+tunnelB+"]:61279", handshakeFor(t, "00008120-0000000000000002", "50000"))
	_, err := dialService(context.Background(), d, endpoints("["+tunnelB+"]:61279"), fakeUDID)
	if err == nil {
		t.Fatal("no error")
	}
	for _, want := range []string{fakeUDID, "00008120-0000000000000002", "is device"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q does not name %q", err, want)
		}
	}
}

func TestDialServiceNoDisplayService(t *testing.T) {
	d := &fakeDialer{t: t}
	serveDirectory(t, d, "["+tunnelA+"]:54527", handshakeFor(t, fakeUDID, ""))
	_, err := dialService(context.Background(), d, endpoints("["+tunnelA+"]:54527"), fakeUDID)
	if err == nil || !strings.Contains(err.Error(), "does not offer "+displayService) {
		t.Fatalf("error %v", err)
	}
}

func TestDialServiceNoTunnel(t *testing.T) {
	_, err := dialService(context.Background(), &fakeDialer{t: t}, endpoints(), fakeUDID)
	if err == nil || !strings.Contains(err.Error(), "remoted holds no tunnel connection") {
		t.Fatalf("error %v", err)
	}
}

func TestDialServiceDialErrorNamesAddress(t *testing.T) {
	_, err := dialService(context.Background(), &fakeDialer{t: t}, endpoints("["+tunnelA+"]:54527"), fakeUDID)
	if err == nil || !strings.Contains(err.Error(), "["+tunnelA+"]:54527") || !strings.Contains(err.Error(), "refused") {
		t.Fatalf("error %v", err)
	}
}

func TestDialServiceDisplayPortRefused(t *testing.T) {
	d := &fakeDialer{t: t}
	serveDirectory(t, d, "["+tunnelA+"]:54527", handshakeFor(t, fakeUDID, "49282"))
	_, err := dialService(context.Background(), d, endpoints("["+tunnelA+"]:54527"), fakeUDID)
	if err == nil || !strings.Contains(err.Error(), "["+tunnelA+"]:49282") {
		t.Fatalf("error %v", err)
	}
}

func TestDialServiceDisplayServiceClosesAtOnce(t *testing.T) {
	d := &fakeDialer{t: t}
	serveDirectory(t, d, "["+tunnelA+"]:54527", handshakeFor(t, fakeUDID, "49282"))
	d.on("["+tunnelA+"]:49282", func(c net.Conn) { _ = c.Close() })
	_, err := dialService(context.Background(), d, endpoints("["+tunnelA+"]:54527"), fakeUDID)
	// The opening sequence may still fit in the socket buffer; then the
	// connection succeeds and fails on first use instead.
	if err != nil && !strings.Contains(err.Error(), displayService) {
		t.Fatalf("error %v", err)
	}
}

func TestDialServiceHandshakeTimeout(t *testing.T) {
	old := handshakeTimeout
	handshakeTimeout = 50 * time.Millisecond
	defer func() { handshakeTimeout = old }()
	d := &fakeDialer{t: t}
	d.on("["+tunnelA+"]:54527", func(c net.Conn) { serveFake(t, c, nil, nil) })
	_, err := dialService(context.Background(), d, endpoints("["+tunnelA+"]:54527"), fakeUDID)
	if err == nil || !strings.Contains(err.Error(), "["+tunnelA+"]:54527") || !strings.Contains(err.Error(), "no RemoteXPC message within") {
		t.Fatalf("error %v", err)
	}
}

func TestDialServiceBadHandshake(t *testing.T) {
	d := &fakeDialer{t: t}
	serveDirectory(t, d, "["+tunnelA+"]:54527", xpcMessage{Flags: flagAlwaysSet, Body: map[string]any{"MessageType": "Other"}})
	_, err := dialService(context.Background(), d, endpoints("["+tunnelA+"]:54527"), fakeUDID)
	if err == nil || !strings.Contains(err.Error(), "expected a Handshake") {
		t.Fatalf("error %v", err)
	}
}

func TestDialServiceDirectoryClosed(t *testing.T) {
	d := &fakeDialer{t: t}
	d.on("["+tunnelA+"]:54527", func(c net.Conn) {
		f := serveFake(t, c, nil, nil)
		go func() { time.Sleep(20 * time.Millisecond); f.goAway() }()
	})
	_, err := dialService(context.Background(), d, endpoints("["+tunnelA+"]:54527"), fakeUDID)
	if err == nil || !strings.Contains(err.Error(), "GOAWAY") {
		t.Fatalf("error %v", err)
	}
}

func TestServiceCloseNil(t *testing.T) {
	var s *service
	s.Close()
	(&service{}).Close()
}

func TestAddrIP(t *testing.T) {
	ip := net.ParseIP(tunnelA)
	for _, a := range []net.Addr{
		&net.TCPAddr{IP: ip, Port: 1},
		&net.UDPAddr{IP: ip, Port: 1},
		&net.IPAddr{IP: ip}, // String has no port
	} {
		got := addrIP(a)
		if _, ok := a.(*net.IPAddr); ok {
			if got != nil {
				t.Errorf("%v: %v", a, got)
			}
			continue
		}
		if !got.Equal(ip) {
			t.Errorf("%v: %v", a, got)
		}
	}
	if got := addrIP(strAddr("[" + tunnelA + "]:9")); !got.Equal(ip) {
		t.Errorf("string addr: %v", got)
	}
}

type strAddr string

func (s strAddr) Network() string { return "x" }
func (s strAddr) String() string  { return string(s) }

const nettopSample = `,state,
remoted.117,,
tcp6 fe80::4003:efff:feb8:c665%en9.53622<->fe80::4003:efff:feb8:c69a%en9.58783,Established,
tcp6 fe80::4003:efff:feb8:c665%en9.53625<->*.*,Listen,
tcp6 fd5b:8668:d90e::2.53651<->*.*,Listen,
tcp6 fd5b:8668:d90e::2.57696<->fd5b:8668:d90e::1.54527,Established,
tcp6 fd5b:8668:d90e::2.57697<->fd5b:8668:d90e::1.54527,Established,
tcp6 fde1:aa23:2dbd::2.50837<->fde1:aa23:2dbd::1.58783,Established,
tcp4 127.0.0.1.5000<->127.0.0.1.6000,Established,
tcp6 fd5b:8668:d90e::2.1<->fd5b:8668:d90e::1.99999,Established,
`

func TestParseNettop(t *testing.T) {
	got := parseNettop(nettopSample)
	want := []string{"[" + tunnelA + "]:54527", "[" + tunnelB + "]:58783", "[" + tunnelA + "]:58783"}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for i := range want {
		if got[i].String() != want[i] {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
	if eps := parseNettop(""); len(eps) != 0 {
		t.Fatalf("empty: %v", eps)
	}
}

func TestRemotedEndpointsRuns(t *testing.T) {
	// nettop exists only on macOS; elsewhere the route finds nothing.
	eps, _ := remotedEndpoints(context.Background())
	if runtime.GOOS != "darwin" && len(eps) != 0 {
		t.Fatalf("endpoints off macOS: %v", eps)
	}
	for _, ep := range eps {
		if ep.Addr().IsLinkLocalUnicast() {
			t.Fatalf("link-local endpoint %v", ep)
		}
	}
}

// dialsTo counts the dials to addr.
func (f *fakeDialer) dialsTo(addr string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, a := range f.dials {
		if a == addr {
			n++
		}
	}
	return n
}

// A second connection reuses the directory: no handshake while the first
// is open, which would make CoreDeviceService lose the device.
func TestDialServiceReusesDirectory(t *testing.T) {
	d := &fakeDialer{t: t}
	dir := "[" + tunnelA + "]:54527"
	serveDirectory(t, d, dir, handshakeFor(t, fakeUDID, "49282"))
	d.on("["+tunnelA+"]:49282", func(c net.Conn) { serveFake(t, c, nil, nil) })
	first, err := dialService(context.Background(), d, endpoints(dir), fakeUDID)
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	second, err := dialService(context.Background(), d, endpoints(dir), strings.ToLower(fakeUDID))
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	if n := d.dialsTo(dir); n != 1 {
		t.Fatalf("%d handshakes", n)
	}
	if n := d.dialsTo("[" + tunnelA + "]:49282"); n != 2 {
		t.Fatalf("%d display connections", n)
	}
	// Another dialer knows nothing yet.
	other := &fakeDialer{t: t}
	serveDirectory(t, other, dir, handshakeFor(t, fakeUDID, "49282"))
	other.on("["+tunnelA+"]:49282", func(c net.Conn) { serveFake(t, c, nil, nil) })
	if svc, err := dialService(context.Background(), other, endpoints(dir), fakeUDID); err != nil || other.dialsTo(dir) != 1 {
		t.Fatalf("other dialer: %v", err)
	} else {
		svc.Close()
	}
}

// A new tunnel, or a known port that no longer answers, means reading the
// directory again.
func TestDialServiceReadsAgain(t *testing.T) {
	d := &fakeDialer{t: t}
	dirA, dirB := "["+tunnelA+"]:54527", "["+tunnelB+"]:54600"
	serveDirectory(t, d, dirA, handshakeFor(t, fakeUDID, "49282"))
	serveDirectory(t, d, dirB, handshakeFor(t, fakeUDID, "49300"))
	d.on("["+tunnelA+"]:49282", func(c net.Conn) { serveFake(t, c, nil, nil) })
	d.on("["+tunnelB+"]:49300", func(c net.Conn) { serveFake(t, c, nil, nil) })
	svc, err := dialService(context.Background(), d, endpoints(dirA), fakeUDID)
	if err != nil {
		t.Fatal(err)
	}
	svc.Close()
	// The tunnel moved (CoreDeviceService restarted).
	svc, err = dialService(context.Background(), d, endpoints(dirB), fakeUDID)
	if err != nil || !svc.Remote.Equal(net.ParseIP(tunnelB)) || d.dialsTo(dirB) != 1 {
		t.Fatalf("new tunnel: %v", err)
	}
	svc.Close()
	// The display service moved to another port on the same tunnel.
	serveDirectory(t, d, dirB, handshakeFor(t, fakeUDID, "49301"))
	d.on("["+tunnelB+"]:49300", nil)
	d.on("["+tunnelB+"]:49301", func(c net.Conn) { serveFake(t, c, nil, nil) })
	svc, err = dialService(context.Background(), d, endpoints(dirB), fakeUDID)
	if err != nil || d.dialsTo(dirB) != 2 {
		t.Fatalf("moved port: %v, %d handshakes", err, d.dialsTo(dirB))
	}
	svc.Close()
}

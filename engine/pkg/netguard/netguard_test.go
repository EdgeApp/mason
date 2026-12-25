package netguard

import (
	"context"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

// lanAddr is one of the host's own non-loopback interface addresses, or
// nil when it has none.
func lanAddr(t *testing.T) net.IP {
	t.Helper()
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && !n.IP.IsLoopback() && !n.IP.IsLinkLocalUnicast() {
			return n.IP
		}
	}
	return nil
}

func TestBlocked(t *testing.T) {
	for _, s := range []string{
		"127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1", "0.0.0.0", "0.1.2.3", "::",
		"169.254.169.254", "169.254.0.1", "::ffff:169.254.169.254", "fe80::1",
		"fd00:ec2::254", "100.100.100.200", "::ffff:100.100.100.200",
	} {
		if !Blocked(net.ParseIP(s)) {
			t.Errorf("%s allowed", s)
		}
	}
	// The IPv6 metadata addresses of Google Compute Engine and Oracle Cloud.
	for _, s := range []string{"fd20:ce::254", "fd00:c1::a9fe:a9fe"} {
		if r := Reason(net.ParseIP(s)); r != "a cloud metadata address" {
			t.Errorf("%s: %q", s, r)
		}
	}
	// Tailscale's quad-100 service address, which the host's own tailscaled
	// answers.
	for _, s := range []string{"100.100.100.100", "fd7a:115c:a1e0::53", "::ffff:100.100.100.100"} {
		if r := Reason(net.ParseIP(s)); r != "a service address of this host" {
			t.Errorf("%s: %q", s, r)
		}
	}
	for _, s := range []string{"100.100.100.101", "fd7a:115c:a1e0::54", "fd20:ce::253", "fd00:c1::a9fe:a9ff", "192.0.2.10", "198.51.100.7", "2001:db8::1", "100.100.100.201", "fd00:ec2::253", "8.8.8.8"} {
		if r := Reason(net.ParseIP(s)); r != "" {
			t.Errorf("%s refused: %s", s, r)
		}
	}
	if !Blocked(nil) {
		t.Error("a nil address allowed")
	}
}

// Every address of the host's own interfaces is refused, its LAN address
// included.
func TestBlockedOwnAddresses(t *testing.T) {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range addrs {
		if n, ok := a.(*net.IPNet); ok && !Blocked(n.IP) {
			t.Errorf("the host's own %s allowed", n.IP)
		}
	}
	if ip := lanAddr(t); ip == nil {
		t.Log("this host has no LAN address; only the stubbed one is checked")
	} else if Reason(ip) != "an address of this host" {
		t.Errorf("the host's LAN address %s: %q", ip, Reason(ip))
	}
}

// An address the host gains is refused once the cached reading is older
// than ownRefresh.
func TestOwnAddressesRefresh(t *testing.T) {
	gained := net.ParseIP("192.0.2.77")
	read := interfaceAddrs
	t.Cleanup(func() {
		interfaceAddrs = read
		own.mu.Lock()
		own.at = time.Time{}
		own.mu.Unlock()
	})
	var list []net.Addr
	interfaceAddrs = func() ([]net.Addr, error) { return list, nil }
	own.mu.Lock()
	own.at = time.Time{}
	own.mu.Unlock()
	if Blocked(gained) {
		t.Fatal("refused before the host had it")
	}
	list = []net.Addr{&net.IPNet{IP: gained, Mask: net.CIDRMask(24, 32)}}
	own.mu.Lock()
	own.at = time.Now().Add(-ownRefresh)
	own.mu.Unlock()
	if Reason(gained) != "an address of this host" {
		t.Fatalf("a gained address: %q", Reason(gained))
	}
	// A failed read keeps the last one.
	interfaceAddrs = func() ([]net.Addr, error) { return nil, errors.New("no") }
	own.mu.Lock()
	own.at = time.Now().Add(-ownRefresh)
	own.mu.Unlock()
	if !Blocked(gained) {
		t.Fatal("a failed read forgot the host's address")
	}
}

func TestParseHost(t *testing.T) {
	for in, want := range map[string]string{"[::1]": "::1", "fe80::1%en0": "fe80::1", "192.0.2.1": "192.0.2.1"} {
		if got := ParseHost(in); got == nil || got.String() != want {
			t.Errorf("%q: %v", in, got)
		}
	}
	if ParseHost("example.test") != nil {
		t.Error("a name parsed")
	}
}

// A dialer with Control refuses a loopback server, by address and by
// name, and the error is ErrRefused.
func TestControlRefusesLoopback(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {}))
	defer srv.Close()
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	d := Dialer(5 * time.Second)
	for _, host := range []string{"127.0.0.1", "localhost"} {
		_, err := d.DialContext(context.Background(), "tcp", net.JoinHostPort(host, port))
		if !errors.Is(err, ErrRefused) {
			t.Errorf("%s: %v", host, err)
		}
	}
	if err := Control("tcp", "192.0.2.10:80", nil); err != nil {
		t.Errorf("a web address refused: %v", err)
	}
	if err := Control("tcp", "[fe80::1%en0]:80", nil); !errors.Is(err, ErrRefused) {
		t.Errorf("a zoned link-local address: %v", err)
	}
}

// A listed device's address is refused while a source lists it, and
// allowed again once a refresh no longer finds it.
func TestDeviceAddrs(t *testing.T) {
	phone := net.ParseIP("192.0.2.60")
	var listed []net.IP
	SetDeviceAddrs("test", func() []net.IP { return listed })
	t.Cleanup(func() { SetDeviceAddrs("test", nil) })
	if Blocked(phone) {
		t.Fatal("refused before any listing carried it")
	}
	listed = []net.IP{phone}
	devices.mu.Lock()
	devices.at = time.Now().Add(-deviceRefresh)
	devices.mu.Unlock()
	if r := Reason(phone); r != "a listed device's address" {
		t.Fatalf("a listed phone's address: %q", r)
	}
	if err := Control("tcp", net.JoinHostPort(phone.String(), "8100"), nil); !errors.Is(err, ErrRefused) {
		t.Errorf("Control dialed a listed phone: %v", err)
	}
	// Within deviceRefresh the cached reading holds.
	listed = nil
	if !Blocked(phone) {
		t.Fatal("the cached reading dropped the phone before deviceRefresh")
	}
	devices.mu.Lock()
	devices.at = time.Now().Add(-deviceRefresh)
	devices.mu.Unlock()
	if r := Reason(phone); r != "" {
		t.Fatalf("a refresh kept a phone no listing carries: %q", r)
	}
	// A source registered later is read at once; a removed one is not.
	SetDeviceAddrs("test", func() []net.IP { return []net.IP{phone} })
	if !Blocked(phone) {
		t.Fatal("a new source was not read")
	}
	SetDeviceAddrs("test", nil)
	if Blocked(phone) {
		t.Fatal("a removed source still refused")
	}
}

// setAllow sets EnvAllowHostPorts, as the process's environment would hold
// it, for one test, and parses it again.
func setAllow(t *testing.T, v string) {
	t.Helper()
	read := getenv
	reset := func() {
		allow.once = sync.Once{}
		allow.entries = nil
	}
	t.Cleanup(func() { getenv = read; reset() })
	getenv = func(k string) string {
		if k == EnvAllowHostPorts {
			return v
		}
		return read(k)
	}
	reset()
}

// The test switch exempts the host's own addresses and loopback at a
// listed port only; another port on the same host, the metadata, link-local
// and service addresses, and a listed device's address stay refused, even
// when an entry names them.
func TestAllowHostPorts(t *testing.T) {
	lan := net.ParseIP("192.0.2.88")
	read := interfaceAddrs
	t.Cleanup(func() {
		interfaceAddrs = read
		own.mu.Lock()
		own.at = time.Time{}
		own.mu.Unlock()
	})
	interfaceAddrs = func() ([]net.Addr, error) {
		return []net.Addr{&net.IPNet{IP: lan, Mask: net.CIDRMask(24, 32)}}, nil
	}
	own.mu.Lock()
	own.at = time.Time{}
	own.mu.Unlock()

	// Unset, every port is refused.
	setAllow(t, "")
	if r := ReasonAt(lan, 8080); r != "an address of this host" {
		t.Fatalf("unset: %q", r)
	}

	setAllow(t, ":8080, 192.0.2.88:9090, 169.254.169.254:80, 100.100.100.200:80, 100.100.100.100:53, [fe80::1]:80, 0.0.0.0:80, nonsense, example.test:80, :0, :99999")
	for _, c := range []struct {
		ip   string
		port int
		want string
	}{
		{"192.0.2.88", 8080, ""},
		{"127.0.0.1", 8080, ""},
		{"::1", 8080, ""},
		{"192.0.2.88", 9090, ""},
		{"127.0.0.1", 9090, "a loopback address"},
		{"192.0.2.88", 8081, "an address of this host"},
		{"127.0.0.1", 7520, "a loopback address"},
		{"169.254.169.254", 80, "a link-local address"},
		{"100.100.100.200", 80, "a cloud metadata address"},
		{"100.100.100.100", 53, "a service address of this host"},
		{"fe80::1", 80, "a link-local address"},
		{"0.0.0.0", 80, "an unspecified address"},
		{"192.0.2.10", 80, ""},
	} {
		if r := ReasonAt(net.ParseIP(c.ip), c.port); r != c.want {
			t.Errorf("%s port %d: %q, want %q", c.ip, c.port, r, c.want)
		}
	}
	if got := len(allowed()); got != 7 {
		t.Errorf("%d entries parsed, want 7 (the malformed ones left out)", got)
	}
	// Reason and Blocked take no port: they stay strict.
	if !Blocked(lan) {
		t.Error("Blocked allowed the host's address")
	}
	// Control honours the switch for the port it dials.
	if err := Control("tcp", "192.0.2.88:8080", nil); err != nil {
		t.Errorf("Control refused an allowed port: %v", err)
	}
	if err := Control("tcp", "192.0.2.88:8081", nil); !errors.Is(err, ErrRefused) {
		t.Errorf("Control allowed another port: %v", err)
	}
	// A listed device's address is never exempt, even when it is also the
	// host's own.
	SetDeviceAddrs("test", func() []net.IP { return []net.IP{lan} })
	t.Cleanup(func() { SetDeviceAddrs("test", nil) })
	if r := ReasonAt(lan, 8080); r != "a listed device's address" {
		t.Errorf("a listed device at an allowed port: %q", r)
	}
}

// The switch is read once: a change of the environment after the first
// check changes nothing.
func TestAllowHostPortsReadOnce(t *testing.T) {
	setAllow(t, ":8080")
	if r := ReasonAt(net.ParseIP("127.0.0.1"), 8080); r != "" {
		t.Fatalf("allowed port: %q", r)
	}
	getenv = func(string) string { return "" }
	if r := ReasonAt(net.ParseIP("127.0.0.1"), 8080); r != "" {
		t.Fatalf("read again: %q", r)
	}
}

// U15: a port forward allows exactly 127.0.0.1:<port> to its own lease's
// browser, until it is removed; every other loopback and host address,
// and every other lease, stays refused.
func TestAllowForward(t *testing.T) {
	lo := net.IPv4(127, 0, 0, 1)
	if ReasonAtScope("lease-a", lo, 41000) == "" {
		t.Fatal("loopback allowed before any forward")
	}
	AllowForward("lease-a", 41000)
	AllowForward("", 41000) // no scope allows nothing
	if r := ReasonAtScope("lease-a", lo, 41000); r != "" {
		t.Fatalf("the forward's port: %s", r)
	}
	for _, c := range []struct {
		scope string
		ip    net.IP
		port  int
	}{
		{"lease-a", lo, 41001},
		{"lease-a", net.IPv4(127, 0, 0, 2), 41000},
		{"lease-a", net.ParseIP("::1"), 41000},
		{"lease-a", net.IPv4(0, 0, 0, 0), 41000},
		{"lease-a", net.IPv4(169, 254, 169, 254), 41000},
		{"lease-b", lo, 41000},
		{"", lo, 41000},
	} {
		if ReasonAtScope(c.scope, c.ip, c.port) == "" {
			t.Errorf("%s %s:%d allowed", c.scope, c.ip, c.port)
		}
	}
	// ReasonAt, which session JavaScript uses, never sees a forward.
	if ReasonAt(lo, 41000) == "" {
		t.Error("ReasonAt allowed a forward's port")
	}
	// Two forwards on one port (a port reused after a close raced its
	// removal) need two removals.
	AllowForward("lease-a", 41000)
	RemoveForward("lease-a", 41000)
	if ReasonAtScope("lease-a", lo, 41000) != "" {
		t.Error("one of two allows removed both")
	}
	RemoveForward("lease-a", 41000)
	if ReasonAtScope("lease-a", lo, 41000) == "" {
		t.Error("the allow outlived its forward")
	}
	RemoveForward("lease-a", 41000) // a removal too many is a no-op
	RemoveForward("lease-z", 1)
	if forwards.ports["lease-a"] != nil {
		t.Errorf("the scope stayed: %v", forwards.ports)
	}
}

// U15: a forward's listener takes a connection its own lease's guard made,
// once, even when the record comes after the connection; never another
// scope's, port's or caller's, nor one recorded before the forward ended.
func TestTakeForwardDial(t *testing.T) {
	now, cancel := context.WithCancel(t.Context())
	cancel()
	ForwardDialed("lease-d", 41300, 50000) // no such forward yet
	AllowForward("lease-d", 41300)
	if TakeForwardDial(now, "lease-d", 41300, 50000) {
		t.Fatal("took a connection recorded before the forward")
	}
	ForwardDialed("lease-d", 41300, 50001)
	ForwardDialed("", 41300, 50002)
	ForwardDialed("lease-e", 41300, 50003)
	for _, c := range []struct {
		scope      string
		port, from int
	}{{"lease-e", 41300, 50001}, {"lease-d", 41301, 50001}, {"lease-d", 41300, 50009}, {"", 41300, 50002}, {"lease-e", 41300, 50003}} {
		if TakeForwardDial(now, c.scope, c.port, c.from) {
			t.Errorf("took %+v", c)
		}
	}
	if !TakeForwardDial(now, "lease-d", 41300, 50001) {
		t.Fatal("refused the guard's own connection")
	}
	if TakeForwardDial(now, "lease-d", 41300, 50001) {
		t.Fatal("one record took two connections")
	}
	// The listener asks first; other records do not end its wait.
	ctx, stop := context.WithTimeout(t.Context(), 10*time.Second)
	defer stop()
	got := make(chan bool, 1)
	go func() { got <- TakeForwardDial(ctx, "lease-d", 41300, 50005) }()
	time.Sleep(20 * time.Millisecond)
	ForwardDialed("lease-d", 41300, 50004)
	time.Sleep(20 * time.Millisecond)
	ForwardDialed("lease-d", 41300, 50005)
	if !<-got {
		t.Fatal("a record made after the question was missed")
	}
	RemoveForward("lease-d", 41300)
	AllowForward("lease-d", 41300)
	defer RemoveForward("lease-d", 41300)
	if TakeForwardDial(now, "lease-d", 41300, 50004) {
		t.Fatal("a record outlived its forward")
	}
}

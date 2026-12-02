package mdns

import (
	"context"
	"io"
	"net"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub"
)

// Zeroconf is a hub.Discoverer.
var _ hub.Discoverer = Zeroconf{}

func TestDiscover_Helpers(t *testing.T) {
	f, ok := foundFromEntry("inst", []net.IP{net.ParseIP("10.0.0.2")}, 7433, []string{"name=hub-b", "api=1", "tls=1", "junk"})
	if !ok || f.Name != "hub-b" || f.Addr != "https://10.0.0.2:7433" || f.APIVersion != "1" {
		t.Fatalf("found: %+v", f)
	}
	if f, ok := foundFromEntry("inst", []net.IP{net.ParseIP("10.0.0.2")}, 7433, nil); !ok || f.Name != "inst" || f.Addr != "10.0.0.2:7433" {
		t.Fatalf("instance name: %+v", f)
	}
	// Of several addresses, the first that accepts a connection.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	probeTimeout = 200 * time.Millisecond
	if f, _ := foundFromEntry("i", []net.IP{net.ParseIP("192.0.2.1"), net.ParseIP("127.0.0.1")}, port, nil); !strings.HasPrefix(f.Addr, "127.0.0.1:") {
		t.Fatalf("reachable: %+v", f)
	}
	if f, _ := foundFromEntry("i", []net.IP{net.ParseIP("192.0.2.1"), net.ParseIP("192.0.2.2")}, port, nil); !strings.HasPrefix(f.Addr, "192.0.2.1:") {
		t.Fatalf("none reachable: %+v", f)
	}
	if _, ok := foundFromEntry("inst", nil, 7433, nil); ok {
		t.Fatal("no address")
	}
}

func TestDiscover_Zeroconf(t *testing.T) {
	if testing.Short() {
		t.Skip("mDNS")
	}
	name := "hubtest-" + strings.ReplaceAll(time.Now().Format("150405.000"), ".", "")
	stop, err := Zeroconf{}.Advertise(name, 17999, []string{"name=" + name, "api=" + daemon.APIVersion, "tls=0"})
	if err != nil {
		t.Skipf("no multicast here: %v", err)
	}
	defer stop()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	found, err := Zeroconf{}.Browse(ctx, 2*time.Second)
	if err != nil {
		t.Skipf("browse: %v", err)
	}
	for _, f := range found {
		if f.Name == name {
			if !strings.HasSuffix(f.Addr, ":17999") {
				t.Fatalf("addr: %+v", f)
			}
			return
		}
	}
	t.Skipf("mDNS did not loop back here (found %v)", found)
}

func TestDiscover_DNSSD(t *testing.T) {
	old := dnssd
	defer func() { dnssd = old }()
	answers := map[string][]string{
		"-B": {"Browsing for _maestro-d._tcp.local.", "Timestamp     A/R    Flags  if Domain               Service Type         Instance Name",
			"21:43:37.891  Add        3  14 local.               _maestro-d._tcp.     hub-a",
			"21:43:37.891  Add        3  23 local.               _maestro-d._tcp.     hub-a",
			"21:43:38.003  Add        2  14 local.               _maestro-d._tcp.     hub-b",
			"21:43:38.003  Add        2  14 local.               _maestro-d._tcp.     hub-gone"},
		"-L hub-a":    {"21:43:41.027  hub-a._maestro-d._tcp.local. can be reached at hub-a.local.:7433 (interface 14)", " name=hub-a api=1 tls=1"},
		"-L hub-b":    {"21:43:41.027  hub-b._maestro-d._tcp.local. can be reached at hub-b.local.:7444 (interface 14)", " name=hub-b api=1 tls=0"},
		"-L hub-gone": {"21:43:41.027  ...STARTING..."},
		"-G hub-a.local.": {"Timestamp     A/R  Flags         IF  Hostname          Address        TTL",
			"21:43:44.250  Add  40000002      14  hub-a.local.      10.0.0.2       120"},
		"-G hub-b.local.": {"21:43:44.250  Add  40000002      14  hub-b.local.      10.0.0.3       120"},
	}
	dnssd = func(ctx context.Context, stop func(string) bool, args ...string) error {
		key := args[0]
		switch args[0] {
		case "-L":
			key += " " + args[1]
		case "-G":
			key += " " + args[2]
		}
		for _, line := range answers[key] {
			if stop(line) {
				return nil
			}
		}
		<-ctx.Done()
		return nil
	}
	found, err := browseDNSSD(context.Background(), 50*time.Millisecond)
	if err != nil || len(found) != 2 || found[0].Addr != "https://10.0.0.2:7433" || found[1].Addr != "10.0.0.3:7444" || found[1].Name != "hub-b" {
		t.Fatalf("found: %+v %v", found, err)
	}
	dnssd = func(context.Context, func(string) bool, ...string) error { return io.EOF }
	if _, err := browseDNSSD(context.Background(), time.Millisecond); err == nil {
		t.Fatal("dns-sd failure")
	}
	// Through the real dns-sd: the stop function or the deadline ends the
	// run. dns-sd prints nothing into a pipe until it has an answer, so with
	// no hub on the LAN only the deadline ends it.
	dnssd = old
	if browseGOOS == "darwin" {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		n := 0
		start := time.Now()
		if err := dnssd(ctx, func(string) bool { n++; return true }, "-B", hub.ServiceType, "local."); err != nil {
			t.Fatalf("dns-sd: %v", err)
		}
		if n > 1 || time.Since(start) > 10*time.Second {
			t.Fatalf("lines %d after %v", n, time.Since(start))
		}
	}
}

// Off macOS the browse runs zeroconf's own resolver; here it is forced, and
// whatever it finds within the window is returned.
func TestDiscover_ZeroconfResolver(t *testing.T) {
	if testing.Short() {
		t.Skip("mDNS")
	}
	old := browseGOOS
	browseGOOS = "linux"
	defer func() { browseGOOS = old }()
	found, err := Zeroconf{}.Browse(context.Background(), 300*time.Millisecond)
	if err != nil {
		t.Skipf("no multicast here: %v", err)
	}
	for _, f := range found {
		if f.Name == "" || f.Addr == "" {
			t.Fatalf("found %+v", f)
		}
	}
}

// Advertising refuses a registration without an instance name or a port,
// before it touches the network.
func TestDiscover_AdvertiseRefusesIncompleteService(t *testing.T) {
	for _, c := range []struct {
		name string
		port int
	}{{"", 7433}, {"hub-a", 0}} {
		if stop, err := (Zeroconf{}).Advertise(c.name, c.port, []string{"name=" + c.name}); err == nil || stop != nil {
			t.Errorf("Advertise(%q, %d) accepted", c.name, c.port)
		}
	}
}

// On macOS Browse goes through the system's dns-sd, whatever zeroconf
// could do, and a dns-sd failure is the browse's error.
func TestDiscover_BrowseOnMacOSUsesDNSSD(t *testing.T) {
	oldGOOS, oldDNSSD := browseGOOS, dnssd
	defer func() { browseGOOS, dnssd = oldGOOS, oldDNSSD }()
	browseGOOS = "darwin"
	var calls []string
	dnssd = func(_ context.Context, _ func(string) bool, args ...string) error {
		calls = append(calls, strings.Join(args, " "))
		return io.ErrUnexpectedEOF
	}
	found, err := Zeroconf{}.Browse(context.Background(), 50*time.Millisecond)
	if err == nil || len(found) != 0 {
		t.Fatalf("dns-sd failure: %v %v", found, err)
	}
	if len(calls) != 1 || calls[0] != "-B "+hub.ServiceType+" local." {
		t.Fatalf("dns-sd calls: %q", calls)
	}
}

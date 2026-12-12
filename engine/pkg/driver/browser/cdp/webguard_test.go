package cdp

import (
	"context"
	"fmt"
	"net"
	"testing"
)

// hostLANAddr is one of the host's own non-loopback, non-link-local
// interface addresses (its LAN, VPN or bridge address), or nil.
func hostLANAddr(t *testing.T) net.IP {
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

// The guard refuses the host's own addresses, link-local and metadata
// addresses, by literal and by a name that resolves to one, without
// dialling them; a web address it dials.
func TestWebGuardDialRefusesTheHost(t *testing.T) {
	refused := []string{"127.0.0.1", "::1", "169.254.169.254", "169.254.1.1", "fe80::1", "fd00:ec2::254", "100.100.100.200", "::ffff:169.254.169.254"}
	if ip := hostLANAddr(t); ip != nil {
		refused = append(refused, ip.String())
	} else {
		t.Log("this host has no LAN address to check")
	}
	lookup, dial := webGuardLookup, webGuardDial
	t.Cleanup(func() { webGuardLookup, webGuardDial = lookup, dial })
	var dialled []string
	webGuardDial = func(_ context.Context, addr string) (net.Conn, error) {
		dialled = append(dialled, addr)
		return nil, fmt.Errorf("unreachable %s", addr)
	}
	names := map[string]string{}
	webGuardLookup = func(_ context.Context, host string) ([]net.IPAddr, error) {
		if ip, ok := names[host]; ok {
			return []net.IPAddr{{IP: net.ParseIP(ip)}}, nil
		}
		return nil, fmt.Errorf("no such host %s", host)
	}
	g := &webGuard{}
	for i, ip := range refused {
		name := fmt.Sprintf("host%d.example.test", i)
		names[name] = ip
		for _, host := range []string{ip, name} {
			if conn, code := g.dial(context.Background(), host, "80"); conn != nil || code != socksNotAllowed {
				t.Errorf("%s (%s): code %d", host, ip, code)
			}
		}
	}
	if len(dialled) != 0 {
		t.Fatalf("the guard dialled refused addresses: %v", dialled)
	}
	if _, code := g.dial(context.Background(), "192.0.2.10", "80"); code != socksHostUnreachable || len(dialled) != 1 {
		t.Fatalf("a web address: code %d, dialled %v", code, dialled)
	}
}

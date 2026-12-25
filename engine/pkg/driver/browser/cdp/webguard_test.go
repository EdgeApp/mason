package cdp

import (
	"context"
	"fmt"
	"net"
	"strconv"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/netguard"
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

// U15: a guard under a lease's scope dials 127.0.0.1 at that lease's
// forward port and nothing else on loopback; another lease's guard
// refuses it.
func TestWebGuardForwardAllow(t *testing.T) {
	prevDial := webGuardDial
	t.Cleanup(func() { webGuardDial = prevDial })
	var dialled []string
	webGuardDial = func(_ context.Context, addr string) (net.Conn, error) {
		dialled = append(dialled, addr)
		return nil, fmt.Errorf("unreachable %s", addr)
	}
	if guardScope("") != "" || guardScope("/p/rod/browsers/lease-1/") != "lease-1" {
		t.Fatalf("guardScope: %q", guardScope("/p/rod/browsers/lease-1/"))
	}
	netguard.AllowForward("lease-1", 41234)
	t.Cleanup(func() { netguard.RemoveForward("lease-1", 41234) })
	own := &webGuard{scope: "lease-1"}
	other := &webGuard{scope: "lease-2"}
	if _, code := own.dial(context.Background(), "127.0.0.1", "41234"); code != socksHostUnreachable || len(dialled) != 1 {
		t.Fatalf("the lease's forward: code %d dialled %v", code, dialled)
	}
	for _, c := range []struct {
		g    *webGuard
		host string
		port string
	}{{own, "127.0.0.1", "41235"}, {own, "::1", "41234"}, {other, "127.0.0.1", "41234"}} {
		if _, code := c.g.dial(context.Background(), c.host, c.port); code != socksNotAllowed {
			t.Errorf("%s %s:%s: code %d", c.g.scope, c.host, c.port, code)
		}
	}
	if len(dialled) != 1 {
		t.Fatalf("refused addresses were dialled: %v", dialled)
	}
}

// U15: the guard records the connection it makes to its lease's forward,
// so the forward's listener takes it, and records no other.
func TestWebGuardForwardDialed(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	netguard.AllowForward("lease-dialed", port)
	defer netguard.RemoveForward("lease-dialed", port)
	c, code := (&webGuard{scope: "lease-dialed"}).dial(t.Context(), "127.0.0.1", strconv.Itoa(port))
	if code != socksSucceeded {
		t.Fatalf("code %d", code)
	}
	defer c.Close()
	from := c.LocalAddr().(*net.TCPAddr).Port
	now, cancel := context.WithCancel(t.Context())
	cancel()
	if netguard.TakeForwardDial(now, "lease-other", port, from) || !netguard.TakeForwardDial(now, "lease-dialed", port, from) {
		t.Fatal("the guard's connection is not its lease's")
	}
}

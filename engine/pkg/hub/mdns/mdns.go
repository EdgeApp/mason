// Package mdns is LAN discovery for maestro-d-hub: Zeroconf advertises
// _maestro-d._tcp with grandcat/zeroconf and browses for other hubs (on
// macOS through the system's mDNS, see dnssd.go). Only maestro-d-hub links
// it; Mason's engine gets its peers from its master and never imports it.
package mdns

import (
	"context"
	"net"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/grandcat/zeroconf"

	"github.com/devicelab-dev/maestro-runner/pkg/hub"
)

// Zeroconf is the mDNS hub.Discoverer.
type Zeroconf struct{}

// Advertise registers the service on every multicast interface.
func (Zeroconf) Advertise(name string, port int, txt []string) (func(), error) {
	srv, err := zeroconf.Register(name, hub.ServiceType, "local.", port, txt, nil)
	if err != nil {
		return nil, err
	}
	return srv.Shutdown, nil
}

// browseGOOS selects the browser: macOS browses through the system's mDNS
// (dnssd.go), anything else with zeroconf.
var browseGOOS = runtime.GOOS

// Browse collects the hubs that answer within d.
func (Zeroconf) Browse(ctx context.Context, d time.Duration) ([]hub.Found, error) {
	if browseGOOS == "darwin" {
		return browseDNSSD(ctx, d)
	}
	r, err := zeroconf.NewResolver(nil)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, d)
	defer cancel()
	entries := make(chan *zeroconf.ServiceEntry, 32)
	if err := r.Browse(ctx, hub.ServiceType, "local.", entries); err != nil {
		return nil, err
	}
	var out []hub.Found
	seen := map[string]bool{}
	for {
		select {
		case <-ctx.Done():
			return out, nil
		case e, ok := <-entries:
			if !ok {
				return out, nil
			}
			if f, ok := foundFromEntry(e.Instance, e.AddrIPv4, e.Port, e.Text); ok && !seen[f.Name] {
				seen[f.Name] = true
				out = append(out, f)
			}
		}
	}
}

// probeTimeout bounds the TCP probe that picks a found hub's address.
var probeTimeout = time.Second

// reachable picks, of a hub's advertised addresses, the first that accepts
// a TCP connection (a hub on several interfaces answers with all of them,
// and not every one is reachable from here); the first when none does.
func reachable(ips []net.IP, port int) net.IP {
	if len(ips) == 1 {
		return ips[0]
	}
	for _, ip := range ips {
		c, err := net.DialTimeout("tcp", net.JoinHostPort(ip.String(), strconv.Itoa(port)), probeTimeout)
		if err == nil {
			_ = c.Close()
			return ip
		}
	}
	return ips[0]
}

// foundFromEntry turns a browse answer into a hub.Found: the TXT name
// (else the instance), the first reachable IPv4 address, and https://
// when tls=1.
func foundFromEntry(instance string, ips []net.IP, port int, txt []string) (hub.Found, bool) {
	f := hub.Found{Name: instance}
	useTLS := false
	for _, kv := range txt {
		k, v, _ := strings.Cut(kv, "=")
		switch k {
		case "name":
			f.Name = v
		case "api":
			f.APIVersion = v
		case "tls":
			useTLS = v == "1"
		}
	}
	if len(ips) == 0 || port == 0 || f.Name == "" {
		return hub.Found{}, false
	}
	f.Addr = net.JoinHostPort(reachable(ips, port).String(), strconv.Itoa(port))
	if useTLS {
		f.Addr = "https://" + f.Addr
	}
	return f, true
}

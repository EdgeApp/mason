package hub

// discover.go: the seam for LAN discovery. maestro-d-hub advertises
// _maestro-d._tcp and browses for other hubs once, at launch, through a
// Discoverer (pkg/hub/mdns's Zeroconf). After that it never searches the
// network again: the mesh stays full through join propagation, and a hub's
// restart is its next discovery. A mesh with no Discoverer (Mason's engine,
// whose peers its master pushes) neither advertises nor browses.

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// ServiceType is the mDNS service hubs advertise.
const ServiceType = "_maestro-d._tcp"

// Found is a hub a browse found.
type Found struct {
	Name string
	// Addr is host:port, or https://host:port for a hub that serves TLS.
	Addr       string
	APIVersion string
}

// Discoverer advertises this hub and browses for others. Tests replace it.
type Discoverer interface {
	// Advertise announces the hub until stop is called.
	Advertise(name string, port int, txt []string) (stop func(), err error)
	// Browse lists the hubs that answer within d.
	Browse(ctx context.Context, d time.Duration) ([]Found, error)
}

// txtRecord is what a hub advertises: its name, API version and TLS.
func txtRecord(name, apiVersion string, useTLS bool) []string {
	tls := "0"
	if useTLS {
		tls = "1"
	}
	return []string{"name=" + name, "api=" + apiVersion, "tls=" + tls}
}

// describeFound renders a browse result for the log.
func describeFound(found []Found) string {
	if len(found) == 0 {
		return "no other hub"
	}
	parts := make([]string, len(found))
	for i, f := range found {
		parts[i] = fmt.Sprintf("%s at %s", f.Name, f.Addr)
	}
	return strings.Join(parts, ", ")
}

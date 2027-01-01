package daemon

// mesh.go: the seam between the daemon and a hub's peer mesh (pkg/hub,
// which imports this package, never the other way round), and the hub
// status types of GET /v1/hub.

import (
	"context"
	"errors"
	"net"
	"net/http"
	"slices"
	"strings"
)

// Mesh is a hub's peer mesh. The daemon puts its router in front of both
// listeners' handlers, starts it once the listeners are up, and closes it
// first when it shuts down.
type Mesh interface {
	// Handler returns the handler a listener serves: the mesh's router in
	// front of local, the daemon's own handler for that listener.
	Handler(local http.Handler, tcp bool) http.Handler
	// Start runs discovery and dials the peers. It returns when the hub
	// may report READY; an error stops the hub (a peer refused it).
	Start(ctx context.Context, self Info) error
	// Close ends every peer link.
	Close()
}

// ForwardingMesh is a Mesh that serves the requests its peers forward with
// a handler of the daemon's own (Config.MeshForwarding): the cluster mesh
// of Mason's engine, whose links carry each request's caller.
type ForwardingMesh interface {
	Mesh
	// ForwardedHandler puts the mesh's forwarded router in front of local,
	// the daemon's handler for forwarded requests. The daemon calls it once,
	// before Start.
	ForwardedHandler(local http.Handler) http.Handler
}

// HubClusterAdminOnly answers PUT /v1/hub/cluster anywhere but the unix
// socket.
const HubClusterAdminOnly = "the mesh is configured only over the admin socket"

// HubStatusResult answers GET /v1/hub.
type HubStatusResult struct {
	Envelope
	Hub HubStatus `json:"hub"`
}

// HubStatus describes a hub and its peers.
type HubStatus struct {
	Name       string `json:"name"`
	Version    string `json:"version"`
	APIVersion string `json:"apiVersion"`
	// Addr is the --advertise address ("" when peers use the link's).
	Addr string `json:"addr,omitempty"`
	// Listen is the bound client and peer listener.
	Listen string `json:"listen,omitempty"`
	TLS    bool   `json:"tls,omitempty"`
	// MDNS is false with --no-mdns.
	MDNS  bool      `json:"mdns"`
	Peers []HubPeer `json:"peers"`
	// Cloud lists the cloud providers this hub launches devices on.
	Cloud []CloudStatus `json:"cloud,omitempty"`
	// ReservationLeadSec is how far ahead this hub's reservations may
	// start (--reservation-lead).
	ReservationLeadSec int `json:"reservationLeadSec,omitempty"`
	// Cluster is the cluster mesh (Mason's engine): nil outside cluster
	// mode.
	Cluster *HubCluster `json:"cluster,omitempty"`
}

// HubCluster is GET /v1/hub's view of a cluster mesh's credentials.
type HubCluster struct {
	// Listen is the bound mesh listener ("" before the first push).
	Listen string `json:"listen"`
	// CAFingerprint is sha256:<hex> of the cluster CA's DER ("" with no
	// cluster).
	CAFingerprint string `json:"caFingerprint,omitempty"`
	// Certificate is this node's mesh certificate.
	Certificate *HubClusterCertificate `json:"certificate,omitempty"`
	// Revoked are the revoked serials, as canonical text.
	Revoked []string `json:"revoked"`
	// Error says why the cluster does not run: a refused push (the mesh
	// listener could not be bound), or this node's expired certificate.
	Error string `json:"error,omitempty"`
}

// HubClusterCertificate names a mesh certificate.
type HubClusterCertificate struct {
	// Serial is the canonical serial text: lowercase hex, no leading zeros.
	Serial   string `json:"serial"`
	NotAfter string `json:"notAfter"`
}

// HubPeer is one peer in GET /v1/hub.
type HubPeer struct {
	Name string `json:"name,omitempty"`
	Addr string `json:"addr,omitempty"`
	// State: linked, down, stopped (it shut down cleanly), connecting (a
	// dial that has not linked yet) or refused (it refused this hub).
	State string `json:"state"`
	// Direction: outbound (this hub dialed) or inbound.
	Direction string `json:"direction,omitempty"`
	// RTTMs is the last ping round trip.
	RTTMs float64 `json:"rttMs,omitempty"`
	// Devices is how many devices the peer shares (linked peers only).
	Devices *int   `json:"devices,omitempty"`
	Since   string `json:"since,omitempty"`
	Error   string `json:"error,omitempty"`
	// Cloud lists the cloud providers the peer launches devices on, from
	// its hello (linked peers only).
	Cloud []string `json:"cloud,omitempty"`
	// Via, Version and CertificateNotAfter are a cluster peer's: the
	// transport it is dialed through, its Mason version from the pushed
	// list, and when its certificate on the live link expires.
	Via                 string `json:"via,omitempty"`
	Version             string `json:"version,omitempty"`
	CertificateNotAfter string `json:"certificateNotAfter,omitempty"`
}

// UnreachablePeer is a hub a mesh-wide listing could not ask.
type UnreachablePeer struct {
	Hub   string `json:"hub"`
	Error string `json:"error,omitempty"`
}

// StalePeer is a linked hub that did not answer a mesh-wide device listing
// and is listed from its last good answer.
type StalePeer struct {
	Hub string `json:"hub"`
	// Error is why the hub's own answer is missing.
	Error string `json:"error"`
	// ListedAt is when the hub gave the listing shown (RFC 3339, UTC).
	ListedAt string `json:"listedAt"`
}

// Hub returns GET /v1/hub.
func (c *Client) Hub(ctx context.Context) (*HubStatusResult, error) {
	var out HubStatusResult
	if e := c.call(ctx, http.MethodGet, "/v1/hub", nil, &out); e != nil {
		return nil, e
	}
	return &out, nil
}

// DeviceList is Devices with the whole answer: on a hub it names the
// peers that did not answer.
func (c *Client) DeviceList(ctx context.Context, platform string) (*DevicesResult, error) {
	return c.DeviceListQuery(ctx, DeviceQuery{Platform: platform})
}

// DeviceListQuery is DeviceList filtered by q.
func (c *Client) DeviceListQuery(ctx context.Context, q DeviceQuery) (*DevicesResult, error) {
	if c.node == "" {
		return c.deviceListQuery(ctx, q)
	}
	// Confined to one node: the entry must know it (a listing filtered to a
	// node it does not know would be empty, not refused), and only that
	// node's devices are kept.
	hub, err := c.Hub(ctx)
	if err != nil {
		return nil, err
	}
	if hub.Hub.Name != c.node && !slices.ContainsFunc(hub.Hub.Peers, func(p HubPeer) bool { return p.Name == c.node }) {
		return nil, Errorf(CodeDeviceNotFound, "no hub named %s in the mesh", c.node).WithDetails("hub", c.node)
	}
	res, err := c.deviceListQuery(ctx, q)
	if err != nil {
		return nil, err
	}
	kept := []DeviceInfo{}
	for _, d := range res.Devices {
		if strings.HasSuffix(d.ID, "@"+c.node) {
			kept = append(kept, d)
		}
	}
	res.Devices = kept
	// Only the node's own silence matters to its listing.
	res.Unreachable = slices.DeleteFunc(res.Unreachable, func(p UnreachablePeer) bool { return p.Hub != c.node })
	res.Stale = slices.DeleteFunc(res.Stale, func(p StalePeer) bool { return p.Hub != c.node })
	return res, nil
}

func (c *Client) deviceListQuery(ctx context.Context, q DeviceQuery) (*DevicesResult, error) {
	var leases []string
	c.leaseMu.Lock()
	for _, lease := range c.leases {
		leases = append(leases, lease)
	}
	c.leaseMu.Unlock()
	if c.StoredLeases != nil {
		leases = append(leases, c.StoredLeases()...)
	}
	slices.Sort(leases)
	leases = slices.Compact(leases)
	leases = slices.DeleteFunc(leases, func(s string) bool { return s == "" })
	if len(leases) == 0 {
		leases = []string{""}
	}
	path := withQuery("/v1/devices", q.Values())
	var pages []DevicesResult
	for _, lease := range leases {
		var page DevicesResult
		if e := c.callWithLease(ctx, http.MethodGet, path, nil, &page, lease); e != nil {
			return nil, e
		}
		if len(leases) == 1 {
			return &page, nil
		}
		pages = append(pages, page)
	}
	return mergeDevicePages(pages), nil
}

// mergeDevicePages merges the listings one client asked for with each of
// its leases. Per hub: one that answered for any page is not stale, and only
// its fresh entries are kept; one stale on a page is listed once, under
// stale, from the page with its newest listedAt alone, and not under
// unreachable; any other unreachable hub stays.
func mergeDevicePages(pages []DevicesResult) *DevicesResult {
	merged := &DevicesResult{Devices: []DeviceInfo{}}
	// A page names each hub that did not answer for it. One that did may
	// have had nothing to list.
	fresh := map[string]bool{}
	for _, page := range pages {
		merged.Envelope = page.Envelope
		for _, p := range page.Stale {
			fresh[p.Hub] = fresh[p.Hub] || slices.ContainsFunc(pages, func(page DevicesResult) bool {
				return !slices.ContainsFunc(page.Stale, func(q StalePeer) bool { return q.Hub == p.Hub }) &&
					!slices.ContainsFunc(page.Unreachable, func(q UnreachablePeer) bool { return q.Hub == p.Hub })
			})
		}
	}
	newest := map[string]int{} // the page each stale hub is listed from
	for n, page := range pages {
		for _, p := range page.Stale {
			if last, seen := newest[p.Hub]; !seen || p.ListedAt > listedAt(pages[last], p.Hub) {
				newest[p.Hub] = n
			}
		}
	}
	devices := map[string]bool{}
	stale := map[string]bool{}
	for n, page := range pages {
		for _, d := range page.Devices {
			if devices[d.ID] || (d.Stale && (fresh[deviceHub(d)] || newest[deviceHub(d)] != n)) {
				continue
			}
			devices[d.ID] = true
			merged.Devices = append(merged.Devices, d)
		}
		for _, p := range page.Stale {
			if fresh[p.Hub] || newest[p.Hub] != n {
				continue
			}
			stale[p.Hub] = true
			merged.Stale = append(merged.Stale, p)
		}
	}
	unreachable := map[string]bool{}
	for _, page := range pages {
		for _, p := range page.Unreachable {
			if stale[p.Hub] || unreachable[p.Hub] {
				continue
			}
			unreachable[p.Hub] = true
			merged.Unreachable = append(merged.Unreachable, p)
		}
	}
	return merged
}

// listedAt is when page's stale listing of hub was given.
func listedAt(page DevicesResult, hub string) string {
	for _, p := range page.Stale {
		if p.Hub == hub {
			return p.ListedAt
		}
	}
	return ""
}

// deviceHub is the hub in a qualified device id ("" when it has none).
func deviceHub(d DeviceInfo) string {
	if i := strings.LastIndexByte(d.ID, '@'); i >= 0 {
		return d.ID[i+1:]
	}
	return ""
}

// asError is err as an *Error (DAEMON_UNAVAILABLE when it is not one).
func asError(err error) *Error {
	var e *Error
	if errors.As(err, &e) {
		return e
	}
	return WrapErr(CodeDaemonUnavailable, err)
}

// HostIdentity is what a hub's device entries carry to name the machine
// they are attached to: the machine name (MachineName), and the hub's
// --advertise address followed by the host's non-loopback IPs.
func (s *Server) HostIdentity() (machine string, addrs []string) {
	machine = MachineName()
	if s.cfg.Advertise != "" {
		addrs = append(addrs, s.cfg.Advertise)
	}
	return machine, append(addrs, hostIPs(net.InterfaceAddrs)...)
}

// hostIPs lists the host's non-loopback, non-link-local unicast IPs.
func hostIPs(list func() ([]net.Addr, error)) []string {
	all, err := list()
	if err != nil {
		return nil
	}
	var out []string
	for _, a := range all {
		var ip net.IP
		switch v := a.(type) {
		case *net.IPNet:
			ip = v.IP
		case *net.IPAddr:
			ip = v.IP
		}
		if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() || ip.IsUnspecified() || ip.IsMulticast() {
			continue
		}
		if s := ip.String(); !slices.Contains(out, s) {
			out = append(out, s)
		}
	}
	return out
}

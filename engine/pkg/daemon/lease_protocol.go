package daemon

// Wire types and conventions shared by hub clients, the mesh and the hub.
import (
	"net/url"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
)

// HeaderLease carries the lease id on every request that drives a leased
// device.
const HeaderLease = "X-Maestro-Lease"

const (
	// DefaultLeaseTTL is a lease's window when the request names none (or
	// the device's maximum, when that is shorter).
	DefaultLeaseTTL = 8 * time.Hour
	// DefaultLeaseMax is the longest window a hub grants unless
	// --lease-max says otherwise.
	DefaultLeaseMax = 8 * time.Hour
)

// Lease is one lease, as the lease routes return it.
type Lease struct {
	// ID is what X-Maestro-Lease sends.
	ID     string `json:"id"`
	Device string `json:"device"`
	// Holder is who holds the lease: on Mason's front socket the
	// principal (account:<id> or key:<id>), elsewhere the request's holder
	// text or its caller.
	Holder string `json:"holder,omitempty"`
	// HolderID is the holder session the lease was taken under, "" for
	// none: only a request of the same principal under the same session
	// uses, renews or releases it. A reservation, and the lease it starts,
	// has none.
	HolderID string `json:"holderId,omitempty"`
	// Label is a front-socket caller's own holder text (LeaseLabel); empty
	// for every other caller.
	Label       string `json:"label,omitempty"`
	Description string `json:"description,omitempty"`
	// StartsAt is RFC 3339: the start of the window (the grant, for a
	// lease taken at once). A renew leaves it as it is.
	StartsAt string `json:"startsAt"`
	// ExpiresAt is RFC 3339: the end of the window. Only an explicit
	// renew moves it.
	ExpiresAt string `json:"expiresAt"`
	// State is LeaseScheduled until the window starts, then LeaseActive.
	State string `json:"state"`
	// TTLSec is the window's length; MaxSec the device's maximum window.
	TTLSec int `json:"ttlSec"`
	MaxSec int `json:"maxSec"`
	// Booted is true when the hub booted the device for this lease; it
	// shuts it down again when the lease ends.
	Booted         bool `json:"booted,omitempty"`
	AwaitingAttach bool `json:"awaitingAttach,omitempty"`
}

// The states of a lease.
const (
	LeaseScheduled = "scheduled"
	LeaseActive    = "active"
)

// DeviceLease is the lease state a hub's device listings carry: the
// active lease, and each reservation, which carries StartsAt.
type DeviceLease struct {
	Holder      string `json:"holder,omitempty"`
	HolderID    string `json:"holderId,omitempty"`
	Label       string `json:"label,omitempty"`
	Description string `json:"description,omitempty"`
	StartsAt    string `json:"startsAt,omitempty"`
	ExpiresAt   string `json:"expiresAt"`
}

// LeaseSelector picks a device by its properties. Every field set must
// match: platform and kind exactly, name as the device's name or id,
// osVersion as the version or a prefix of it ("26" matches "26.5"), hub as
// the hub's name. A TV (kind tv) is picked only by a selector that asks
// for kind tv or names the TV: a client asking for an iOS device wants a
// phone or tablet.
type LeaseSelector struct {
	Platform  string `json:"platform,omitempty"`
	Kind      string `json:"kind,omitempty"`
	Name      string `json:"name,omitempty"`
	OSVersion string `json:"osVersion,omitempty"`
	Hub       string `json:"hub,omitempty"`
	// Location "cloud" launches a cloud device for the lease (remote.go):
	// Provider (default devicefarm), Platform, Name (the model), OSVersion
	// and the OSVersionMin/Max range pick it. In a mesh it goes to the
	// hub the launch routing rule names (cloudroute.go).
	Location     string `json:"location,omitempty"`
	Provider     string `json:"provider,omitempty"`
	OSVersionMin string `json:"osVersionMin,omitempty"`
	OSVersionMax string `json:"osVersionMax,omitempty"`
	// Boot makes shut-down simulators and AVDs candidates too: the hub
	// boots the one it picks, and shuts it down when the lease ends.
	Boot bool `json:"boot,omitempty"`
	// Features picks a browser device that offers every one of them (gpu,
	// videoDecode, hevc; browser.go). Only browsers carry features, so a
	// selector naming any picks a browser, the least capable that matches.
	Features []string `json:"features,omitempty"`
	// WaitSec is how long a browser lease waits on a Mason master for a
	// browser pool machine to offer a matching browser: 0 to 1800 seconds,
	// default 600 there. It is lease-only and read only by a Mason
	// master's entry, which removes it before the lease reaches its
	// engine; a hub ignores it, and so does a reservation, whose request
	// shares this type. A pointer, so that 0 is sent and an unset wait is
	// not.
	WaitSec *int `json:"waitSec,omitempty"`
}

// IsZero reports whether the selector names a device. WaitSec is not
// part of the choice and is ignored.
func (sel LeaseSelector) IsZero() bool {
	return sel.Platform == "" && sel.Kind == "" && sel.Name == "" && sel.OSVersion == "" && sel.Hub == "" &&
		sel.Location == "" && sel.Provider == "" && sel.OSVersionMin == "" && sel.OSVersionMax == "" && !sel.Boot &&
		len(sel.Features) == 0
}

// WithoutPlatform is the selector with Platform cleared.
func (sel LeaseSelector) WithoutPlatform() LeaseSelector {
	sel.Platform = ""
	return sel
}

// LeaseRequest is the body of POST /v1/leases.
type LeaseRequest struct {
	// Device or Select names the device; exactly one is given.
	Device string         `json:"device,omitempty"`
	Select *LeaseSelector `json:"select,omitempty"`
	// TTLSec is the window in seconds: default 8 hours (or the device's
	// maximum, when that is shorter); over the maximum is USAGE.
	TTLSec      int    `json:"ttlSec,omitempty"`
	Holder      string `json:"holder,omitempty"`
	Description string `json:"description,omitempty"`
	// Attach, when given, attaches the device in the same call.
	Attach *AttachConfig `json:"attach,omitempty"`
	// Cloud tunes a cloud launch (Select.Location "cloud"): idle release,
	// Appium version, capabilities, app id. Apps are installed after the
	// lease, through the install route.
	Cloud *cloudprov.CloudSpec `json:"cloud,omitempty"`
	// Require names capabilities the device must have: RequirePortForward
	// is the one there is. A selector skips devices without them; a
	// device named by id without them is refused CAPABILITY_UNAVAILABLE.
	Require []string `json:"require,omitempty"`
}

// RequirePortForward is the lease requirement that lets the lease carry
// port forwards (DeviceInfo.PortForward; `mason lease --forward`).
const RequirePortForward = "portForward"

// CheckRequire refuses a requirement this engine does not know, USAGE.
func CheckRequire(req []string) *Error {
	for _, r := range req {
		if r != RequirePortForward {
			return Errorf(CodeUsage, "leases: require %q is not a capability; the one there is is %q", r, RequirePortForward).
				WithDetails("field", "require")
		}
	}
	return nil
}

// Requires reports whether req names capability c.
func Requires(req []string, c string) bool { return slices.Contains(req, c) }

// CloudCannotForward refuses a lease that asks for a cloud device and
// requires portForward, before anything is launched for it.
func CloudCannotForward() *Error {
	return Errorf(CodeCapabilityUnavailable, "lease: a cloud device cannot forward ports; "+
		"leave out require portForward (mason lease --forward) or select.location cloud").WithDetails("field", "require")
}

// DefaultForwardPorts is the range a hub's port forwards listen in
// unless --forward-ports or EnvForwardPorts says otherwise: inside Linux's
// ephemeral range (allocation skips a port in use), clear of
// WebDriverAgent's (8100-9099) and UIAutomator2's (6001-7001).
const DefaultForwardPorts = "41000-41999"

// EnvForwardPorts names the forward port range in the engine's
// environment, below --forward-ports.
const EnvForwardPorts = "MASON_FORWARD_PORTS"

// ParsePortRange reads "<lo>-<hi>": 1024 <= lo <= hi <= 65535.
func ParsePortRange(v string) (lo, hi int, err *Error) {
	a, b, ok := strings.Cut(strings.TrimSpace(v), "-")
	l, e1 := strconv.Atoi(strings.TrimSpace(a))
	h, e2 := strconv.Atoi(strings.TrimSpace(b))
	if !ok || e1 != nil || e2 != nil || l < 1024 || h > 65535 || l > h {
		return 0, 0, Errorf(CodeUsage, "forward ports %q: want <lo>-<hi>, 1024 <= lo <= hi <= 65535", v)
	}
	return l, h, nil
}

// ForwardRequest is the body of POST /v1/devices/{id}/forwards.
type ForwardRequest struct {
	// Label names the forward for its holder (64 characters at most).
	Label string `json:"label,omitempty"`
	// Direction is ForwardToAgent (the default) or ForwardToDevice.
	Direction string `json:"direction,omitempty"`
	// Target is what a ForwardToDevice forward connects to on the device
	// (ParseForwardTarget); a ForwardToAgent one takes none.
	Target string `json:"target,omitempty"`
}

// The directions of a port forward: connections the device makes are
// carried to the holder's machine, or the holder's to the device.
const (
	ForwardToAgent  = "toAgent"
	ForwardToDevice = "toDevice"
)

// The kinds of target of a forward toward the device
// (DeviceInfo.ForwardTargets).
const (
	// ForwardTargetTCP is a TCP port on a phone or simulator.
	ForwardTargetTCP = "tcp"
	// ForwardTargetAbstract is an abstract Unix socket on an Android
	// device, such as Chrome's DevTools socket.
	ForwardTargetAbstract = "localabstract"
	// ForwardTargetDevTools is a browser's DevTools endpoint, which its
	// node serves.
	ForwardTargetDevTools = "devtools"
)

// maxAbstractName is the longest abstract socket name: sun_path's 108
// bytes less the leading NUL.
const maxAbstractName = 107

// ForwardTarget is a parsed target: its kind, and the port of a tcp one or
// the socket name of a localabstract one.
type ForwardTarget struct {
	Kind string
	Port int
	Name string
}

// ParseForwardTarget reads "tcp:<1-65535>", "localabstract:<name>" (1 to
// 107 bytes, no NUL) or "devtools"; anything else is USAGE.
func ParseForwardTarget(v string) (ForwardTarget, *Error) {
	kind, arg, hasArg := strings.Cut(v, ":")
	switch {
	case v == ForwardTargetDevTools:
		return ForwardTarget{Kind: ForwardTargetDevTools}, nil
	case hasArg && kind == ForwardTargetTCP:
		if n, err := strconv.Atoi(arg); err == nil && n >= 1 && n <= 65535 && strconv.Itoa(n) == arg {
			return ForwardTarget{Kind: ForwardTargetTCP, Port: n}, nil
		}
	case hasArg && kind == ForwardTargetAbstract:
		if arg != "" && len(arg) <= maxAbstractName && !strings.Contains(arg, "\x00") {
			return ForwardTarget{Kind: ForwardTargetAbstract, Name: arg}, nil
		}
	}
	return ForwardTarget{}, Errorf(CodeUsage, "forward target %q: want tcp:<1-65535>, localabstract:<name> (1 to %d bytes) or devtools", v, maxAbstractName).
		WithDetails("field", "target")
}

// Check reads the request's direction and target: whether it asks for a
// forward toward the device, and to what. An unknown direction, a target
// missing or malformed on a forward toward the device, and one given for a
// forward toward the agent are USAGE.
func (q ForwardRequest) Check() (toDevice bool, target ForwardTarget, e *Error) {
	switch q.Direction {
	case "", ForwardToAgent:
		if q.Target != "" {
			return false, ForwardTarget{}, Errorf(CodeUsage, "forwards: target applies only with direction %s", ForwardToDevice).WithDetails("field", "target")
		}
		return false, ForwardTarget{}, nil
	case ForwardToDevice:
		if q.Target == "" {
			return true, ForwardTarget{}, Errorf(CodeUsage, "forwards: direction %s needs a target", ForwardToDevice).WithDetails("field", "target")
		}
		target, e = ParseForwardTarget(q.Target)
		return true, target, e
	}
	return false, ForwardTarget{}, Errorf(CodeUsage, "forwards: direction %q: want %s or %s", q.Direction, ForwardToAgent, ForwardToDevice).
		WithDetails("field", "direction")
}

// Forward is one port forward of a lease. Toward the agent, the node
// listens on DeviceHost:DevicePort, where the leased device reaches it,
// and carries each connection to the holder's broker. Toward the device,
// the broker listens, and the node connects each connection to Target on
// the device; it has no DeviceHost or DevicePort. Attached is true while
// the broker's stream for it is open.
type Forward struct {
	ID         string `json:"id"`
	Device     string `json:"device"`
	Direction  string `json:"direction,omitempty"`
	Target     string `json:"target,omitempty"`
	DeviceHost string `json:"deviceHost,omitempty"`
	DevicePort int    `json:"devicePort,omitempty"`
	Label      string `json:"label,omitempty"`
	CreatedAt  string `json:"createdAt"`
	Attached   bool   `json:"attached"`
}

// ForwardResult answers POST /v1/devices/{id}/forwards: the forward's
// fields beside ok.
type ForwardResult struct {
	Envelope
	Forward
}

// ForwardsResult answers GET /v1/devices/{id}/forwards: the lease's
// forwards.
type ForwardsResult struct {
	Envelope
	Forwards []Forward `json:"forwards"`
}

// ForwardDeleted answers DELETE /v1/devices/{id}/forwards/{fid}.
type ForwardDeleted struct {
	Envelope
	ID string `json:"id"`
}

// RenewRequest is the body of POST /v1/leases/{lid}/renew.
type RenewRequest struct {
	// TTLSec is the new window from now (default the lease's own).
	TTLSec int `json:"ttlSec,omitempty"`
}

// LeaseMax is one --lease-max DEVICE=DURATION: the longest window a lease
// on that device (by id or name) may have.
type LeaseMax struct {
	Device string
	Max    time.Duration
}

// LeaseResult answers POST /v1/leases, GET /v1/leases/{lid}, renew and
// release.
type LeaseResult struct {
	Envelope
	Lease  Lease       `json:"lease"`
	Device *DeviceInfo `json:"device,omitempty"`
	// DeviceMinutes, on a release, is the time the lease's cloud device
	// used (absent when its release was still pending or failed).
	DeviceMinutes *cloudprov.DeviceMinutes `json:"deviceMinutes,omitempty"`
}

// LeaseWait is a Mason master's browser lease wait, as GET
// /v1/leases/waits/{request id} answers it (its LeaseWait type).
type LeaseWait struct {
	// Reason is what the lease waits on now: "Starting 1 <pool> machine",
	// "Waiting for a <pool> machine to start", ….
	Reason string `json:"reason"`
	// Pool is the browser pool it waits on, when one serves it.
	Pool string `json:"pool,omitempty"`
	// WaitedSec is how long it has waited; Deadline (RFC 3339) when it
	// stops waiting.
	WaitedSec int    `json:"waitedSec"`
	Deadline  string `json:"deadline,omitempty"`
}

// LeaseWaitResult answers GET /v1/leases/waits/{request id}.
type LeaseWaitResult struct {
	Envelope
	Wait LeaseWait `json:"wait"`
}

// LeasesResult answers GET /v1/leases.
type LeasesResult struct {
	Envelope
	Leases []Lease `json:"leases"`
	// Mine is true when Leases holds only the caller's own (?mine=1). A
	// hub that predates the filter ignores it and leaves this out, so a
	// client never takes a whole listing for its own leases.
	Mine bool `json:"mine,omitempty"`
	// Unreachable, on a hub, names the peers whose leases are missing.
	Unreachable []UnreachablePeer `json:"unreachable,omitempty"`
}

// LeaseQuery is the query of GET /v1/leases.
type LeaseQuery struct {
	// Mine (?mine=1) keeps the caller's own leases. Without it the listing
	// is whole, and Device and Holder do nothing.
	Mine bool
	// Device keeps the lease of one device, its id with or without @<hub>.
	Device string
	// Holder names the holder a caller that is no principal asks for.
	Holder string
}

// ParseLeaseQuery reads the query of GET /v1/leases.
func ParseLeaseQuery(q url.Values) LeaseQuery {
	return LeaseQuery{Mine: q.Get("mine") == "1", Device: q.Get("device"), Holder: strings.TrimSpace(q.Get("holder"))}
}

// Keeps reports whether a mine=1 listing asked by principal p has lease l,
// which is on hub's device: for a principal, one it holds under exactly
// its own holder session (none for none); for any other caller (nil), one
// whose holder is q.Holder.
func (q LeaseQuery) Keeps(l Lease, p *Principal, hub string) bool {
	if p != nil && (l.Holder != p.Sub || l.HolderID != p.HolderID) || p == nil && l.Holder != q.Holder {
		return false
	}
	if q.Device == "" || q.Device == l.Device {
		return true
	}
	suffix := "@" + hub
	id := strings.TrimSuffix(l.Device, suffix)
	return q.Device == id || strings.EqualFold(q.Device, id+suffix)
}

// DefaultReservationLead is how far ahead a reservation may start unless
// --reservation-lead says otherwise.
const DefaultReservationLead = 24 * time.Hour

// ReservationRequest is the body of POST /v1/reservations. Unknown fields
// are refused.
type ReservationRequest struct {
	// Device or Select names the device; exactly one is given.
	Device string         `json:"device,omitempty"`
	Select *LeaseSelector `json:"select,omitempty"`
	// StartAt is the window's start, RFC 3339.
	StartAt string `json:"startAt"`
	// ClientTime is the caller's clock when it sent the request, RFC 3339.
	ClientTime string `json:"clientTime"`
	// TTLSec is the window's length, as for POST /v1/leases.
	TTLSec      int    `json:"ttlSec,omitempty"`
	Holder      string `json:"holder,omitempty"`
	Description string `json:"description,omitempty"`
}

// String renders the selector for messages: {platform=ios kind=simulator}.
// WaitSec is not part of the choice and is left out.
func (sel LeaseSelector) String() string {
	var parts []string
	for _, kv := range [][2]string{{"platform", sel.Platform}, {"kind", sel.Kind}, {"name", sel.Name}, {"osVersion", sel.OSVersion},
		{"osVersionMin", sel.OSVersionMin}, {"osVersionMax", sel.OSVersionMax}, {"hub", sel.Hub}} {
		if kv[1] != "" {
			parts = append(parts, kv[0]+"="+kv[1])
		}
	}
	if len(sel.Features) > 0 {
		parts = append(parts, "features="+strings.Join(sel.Features, ","))
	}
	if sel.Boot {
		parts = append(parts, "boot=true")
	}
	return "{" + strings.Join(parts, " ") + "}"
}

// LeaseDescription removes control characters and surrounding space and limits
// the public description to 200 Unicode characters.
func LeaseDescription(value string) string { return cleanText(value, 200) }

// LeaseLabel is LeaseDescription's rule cut to 64 Unicode characters: the
// label a front-socket caller's holder text becomes.
func LeaseLabel(value string) string { return cleanText(value, 64) }

func cleanText(value string, limit int) string {
	value = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, value)
	value = strings.TrimSpace(value)
	n := 0
	for i := range value {
		if n == limit {
			return value[:i]
		}
		n++
	}
	return value
}

// HolderName is how a lease's holder reads in messages and listings:
// the holder, or "another client" when it gave none.
func HolderName(h string) string {
	if h == "" {
		return "another client"
	}
	return h
}

// DefaultHubName is the short host name, lowercased, as a hub name:
// [a-z0-9-]{1,32}.
func DefaultHubName() string {
	h, _ := os.Hostname()
	return HubNameOf(h)
}

// HubNameOf is host's hub name: its first label, lowercased, with every
// other character but a-z, 0-9 and - as -, trimmed of leading -, cut to at
// most 32 bytes and then trimmed of trailing - (a cut may leave one, and a
// name never ends in -); "hub" when nothing is left. masond's nodeName
// derives the same name, and both check testdata/nodenames.json.
func HubNameOf(host string) string {
	h, _, _ := strings.Cut(strings.ToLower(host), ".")
	var b strings.Builder
	for _, c := range h {
		switch {
		case c >= 'a' && c <= 'z', c >= '0' && c <= '9', c == '-':
			b.WriteRune(c)
		default:
			b.WriteRune('-')
		}
	}
	name := strings.TrimLeft(b.String(), "-")
	if len(name) > 32 {
		name = name[:32]
	}
	name = strings.TrimRight(name, "-")
	if name == "" {
		return "hub"
	}
	return name
}

// NoRouteMessage starts a daemon's answer to a route it does not have; a
// Mason node's goes on with its version (missingCall).
func NoRouteMessage(method, path string) string {
	return noRoutePrefix + method + " " + path
}

// ReservationsUnsupported is USAGE for hub, which predates reservations
// and answered POST /v1/reservations "no route".
func ReservationsUnsupported(hub string) *Error {
	return Errorf(CodeUsage, "hub %s does not take reservations; it needs a maestro-d release that has them", hub).
		WithDetails("hub", hub, "reason", "reservations-unsupported")
}

package hub

// router.go: the hub's router, in front of the daemon's own handler on
// both listeners.
//
//   - A route with {id} or {lid} is split at its @hub suffix: this hub's
//     own (or an unqualified id of a local device) is served by the
//     daemon's handler with the suffix stripped; any other goes to the
//     owner as one tunnelled request.
//   - GET /v1/devices and GET /v1/leases fan out to every linked peer
//     (scope=local) and merge; a peer that does not answer within 3 s is
//     listed under unreachable. Peers' answers are cached for 2 s. A linked
//     peer whose device listing fails is listed under stale instead, with
//     the devices of its last good listing, for up to 10 minutes.
//   - POST /v1/leases routes by its body's device; a selector is tried on
//     this hub first, then on the peers by RTT.
//   - GET /v1/events?device=<id> routes by the id; without device the
//     peers' streams are merged into one.
//   - POST /v1/devices and GET /v1/catalog take hub in the body or query.
//
// A request a peer forwarded is never forwarded again: the owner serves
// only its own devices.
//
// In cluster mode every request this hub sends a peer carries its caller's
// principal (Request.Caller), and the requests peers forward are served by
// the forwarded router (ForwardedHandler): a remote router like the TCP
// one, which keeps every refusal it makes of a forwarded request and drops
// only the bearer check, since the link is mutually authenticated.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"path"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

type fwdKey struct{}

// forwardedFrom names the peer that forwarded the request ("" for a
// client's own request).
func forwardedFrom(ctx context.Context) string {
	s, _ := ctx.Value(fwdKey{}).(string)
	return s
}

// Handler puts the router in front of a listener's handler. The daemon
// calls it once for the unix socket and once for the TCP listener.
func (m *Mesh) Handler(local http.Handler, tcp bool) http.Handler {
	rt := &router{m: m, local: local, tcp: tcp, localSeen: map[string]time.Time{}}
	if tcp {
		m.tcpRouter.Store(rt)
	} else {
		m.unixRouter.Store(rt)
	}
	return rt
}

// ForwardedHandler puts the forwarded router in front of local, the
// daemon's handler for the requests cluster peers forward (its mesh kind).
// It implements daemon.ForwardingMesh; the daemon calls it once.
func (m *Mesh) ForwardedHandler(local http.Handler) http.Handler {
	rt := &router{m: m, local: local, forwarded: true, localSeen: map[string]time.Time{}}
	m.fwdRouter.Store(rt)
	return rt
}

// serveForwarded serves a request a peer sent over a link, as a remote
// caller on the TCP listener, or in cluster mode through the forwarded
// router.
func (m *Mesh) serveForwarded(w http.ResponseWriter, req *http.Request, peer string) {
	rt := m.tcpRouter.Load()
	if m.cfg.Cluster {
		rt = m.fwdRouter.Load()
	}
	if rt == nil {
		writeError(w, 0, daemon.Errorf(daemon.CodeDaemonUnavailable, "hub %s has no TCP listener", m.cfg.Name))
		return
	}
	if !(req.Method == http.MethodGet && req.URL.Query().Get("scope") == "local") {
		m.logf("forwarded by %s: %s %s for %s", peer, req.Method, req.URL.Path, req.RemoteAddr)
	}
	rt.ServeHTTP(w, req.WithContext(context.WithValue(req.Context(), fwdKey{}, peer)))
}

type router struct {
	m     *Mesh
	local http.Handler
	tcp   bool
	// forwarded: the router of the requests cluster peers forward. It is
	// remote, as tcp is, without the bearer check.
	forwarded bool

	// localSeen remembers, for LocalCacheFor, the ids the daemon's own
	// handler listed, so a client naming a device without its hub does not
	// pay live discovery on every step.
	seenMu    sync.Mutex
	localSeen map[string]time.Time
}

func writeError(w http.ResponseWriter, status int, e *daemon.Error) {
	if status == 0 {
		status = e.HTTPStatus()
	}
	w.Header().Set(daemon.HeaderErrorCode, string(e.Code))
	writeJSON(w, status, daemon.FailureEnvelope(e))
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(v)
}

// clientAuthorized checks a client's bearer token as the daemon's own
// listener does.
func (m *Mesh) clientAuthorized(r *http.Request) bool {
	return daemon.BearerAuthorized(r.Header.Get("Authorization"), m.cfg.Token)
}

// remote reports whether this router's callers are remote: the TCP
// listener's and the forwarded router's.
func (rt *router) remote() bool { return rt.tcp || rt.forwarded }

// callerlessRead reports whether a forwarded request with no caller is
// served: a cluster node's own polls of its peers, GET /v1/hub and the
// scope=local reads of devices, leases and events.
func callerlessRead(r *http.Request) bool {
	if r.Method != http.MethodGet {
		return false
	}
	switch r.URL.Path {
	case "/v1/hub":
		return true
	case "/v1/devices", "/v1/leases", "/v1/events":
		return r.URL.Query().Get("scope") == "local"
	}
	return false
}

// callerOf is the caller a request this hub sends a peer carries: in
// cluster mode the principal the request's listener verified, with this
// node as the entry; nil otherwise.
func (m *Mesh) callerOf(ctx context.Context) *daemon.ForwardedPrincipal {
	if !m.cfg.Cluster {
		return nil
	}
	return daemon.RequestPrincipal(ctx).Forward(m.cfg.Name)
}

func (rt *router) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	m := rt.m
	fwd := forwardedFrom(r.Context())
	path := r.URL.Path
	// Configuration belongs to this machine. Refuse remote and forwarded
	// requests before authentication or any mesh device-ID routing.
	if path == "/v1/config" || strings.HasPrefix(path, "/v1/config/") {
		if rt.remote() {
			writeError(w, http.StatusForbidden, daemon.Forbidden(daemon.ConfigLocalOnlyMessage))
		} else {
			rt.local.ServeHTTP(w, r)
		}
		return
	}
	if path == "/v1/hub/link" {
		if !rt.tcp || fwd != "" {
			writeError(w, 0, daemon.Errorf(daemon.CodeUsage, "peer links are made to a hub's TCP listener"))
			return
		}
		m.acceptLink(w, r)
		return
	}
	// The cluster mesh is configured over the admin socket alone.
	if path == "/v1/hub/cluster" {
		if rt.remote() || fwd != "" {
			writeError(w, http.StatusForbidden, daemon.Forbidden("%s", daemon.HubClusterAdminOnly))
			return
		}
		rt.local.ServeHTTP(w, r)
		return
	}
	// So is Device Farm, on Mason's engine.
	if path == "/v1/cloud" || strings.HasPrefix(path, "/v1/cloud/") {
		if rt.remote() || fwd != "" {
			writeError(w, http.StatusForbidden, daemon.Forbidden("%s", daemon.CloudAdminOnly))
			return
		}
		rt.local.ServeHTTP(w, r)
		return
	}
	// The viewer page carries no device data and takes its token from its
	// URL fragment: served here without one, path-exactly.
	if daemon.IsViewerRequest(r) && fwd == "" {
		rt.serveLocal(w, r)
		return
	}
	if rt.forwarded && daemon.ForwardedPrincipalFrom(r.Context()) == nil && !callerlessRead(r) {
		writeError(w, http.StatusUnauthorized, daemon.Errorf(daemon.CodeUsage, "a forwarded request needs a principal"))
		return
	}
	if rt.tcp && !m.clientAuthorized(r) {
		w.Header().Set("WWW-Authenticate", "Bearer")
		writeError(w, http.StatusUnauthorized, daemon.Errorf(daemon.CodeUsage, "missing or invalid bearer token"))
		return
	}
	seg := strings.Split(strings.TrimPrefix(path, "/"), "/")
	wide := fwd == "" && r.URL.Query().Get("scope") != "local"
	switch {
	case path == "/v1/hub" && r.Method == http.MethodGet:
		st := m.Status(r.Context())
		st.Cloud = rt.localCloud(r)
		writeJSON(w, http.StatusOK, daemon.HubStatusResult{Envelope: daemon.Envelope{OK: true}, Hub: st})
	case len(seg) >= 3 && seg[0] == "v1" && seg[1] == "devices" && seg[2] != "":
		rt.device(w, r, seg[2], fwd)
	case len(seg) >= 3 && seg[0] == "v1" && seg[1] == "leases" && seg[2] != "":
		rt.leaseByID(w, r, seg[2], fwd)
	case (path == "/v1/leases" || path == "/v1/reservations") && r.Method == http.MethodPost:
		rt.acquire(w, r, fwd)
	case path == "/v1/devices" && r.Method == http.MethodGet && wide:
		rt.listDevices(w, r)
	case path == "/v1/devices" && r.Method == http.MethodGet:
		lr := r.Clone(r.Context())
		rt.stripLease(lr)
		rt.serveLocal(w, lr)
	case path == "/v1/leases" && r.Method == http.MethodGet && wide:
		rt.listLeases(w, r)
	case path == "/v1/events" && r.Method == http.MethodGet:
		rt.events(w, r, fwd, wide)
	case path == "/v1/devices" && r.Method == http.MethodPost:
		m.forgetPeerIDs()
		rt.boot(w, r, fwd)
	case len(seg) >= 3 && seg[0] == "v1" && seg[1] == "providers" && fwd == "":
		// A provider's utilities need its credentials: the hub named with
		// ?hub=, else the launch routing rule's. A principal needs
		// testDevices.cloud before either.
		if !cloudAllowed(w, r) {
			return
		}
		h := hubName(r.URL.Query().Get("hub"))
		if h == "" {
			target, e := m.routeCloud("", strings.ToLower(seg[2]))
			if e != nil {
				writeError(w, 0, e)
				return
			}
			h = target
		}
		if h != m.cfg.Name {
			rt.forward(w, r, h)
			return
		}
		rt.serveLocal(w, r)
	case path == "/v1/catalog" && r.Method == http.MethodGet && fwd == "":
		if wantsCloud(r) && !cloudAllowed(w, r) {
			return
		}
		h := hubName(r.URL.Query().Get("hub"))
		if h == "" && wantsCloud(r) {
			// The cloud catalog is not fanned out: it is answered by the
			// hub that would launch (the launch routing rule).
			target, e := m.routeCloud("", strings.ToLower(r.URL.Query().Get("provider")))
			if e != nil {
				writeError(w, 0, e)
				return
			}
			h = target
		}
		if h != "" && h != m.cfg.Name {
			if others := otherLocations(r); len(others) > 0 && r.URL.Query().Get("hub") == "" {
				// A mixed request: this hub's own catalog for the other
				// locations, the cloud section from the hub that launches.
				rt.mixedCatalog(w, r, h, others)
				return
			}
			rt.forward(w, r, h)
			return
		}
		rt.serveLocal(w, r)
	default:
		rt.serveLocal(w, r)
	}
}

// cloudAllowed answers 403 and reports false for a request whose principal
// (a front-socket caller's) lacks testDevices.cloud: the entry node refuses
// a cloud request before it routes it. A request with no principal passes;
// the serving daemon checks a forwarded one again.
func cloudAllowed(w http.ResponseWriter, r *http.Request) bool {
	if e := daemon.RequireCloudPerm(r); e != nil {
		writeError(w, http.StatusForbidden, e)
		return false
	}
	return true
}

// serveLocal runs the daemon's own handler, qualifying its answer's ids.
func (rt *router) serveLocal(w http.ResponseWriter, r *http.Request) {
	qw := &qualifyWriter{w: w, hub: rt.m.cfg.Name, userData: userDataRoute(r)}
	rt.local.ServeHTTP(qw, r)
	qw.finish()
}

// withSeg returns r with path segment i (after /) replaced.
func withSeg(r *http.Request, i int, v string) *http.Request {
	seg := strings.Split(strings.TrimPrefix(r.URL.Path, "/"), "/")
	seg[i] = v
	r2 := r.Clone(r.Context())
	r2.URL.Path = "/" + strings.Join(seg, "/")
	r2.URL.RawPath = ""
	return r2
}

// stripLease drops this hub's suffix from the request's lease header.
func (rt *router) stripLease(r *http.Request) {
	if v := r.Header.Get(daemon.HeaderLease); v != "" {
		if local, hub := splitID(v); hub == rt.m.cfg.Name {
			r.Header.Set(daemon.HeaderLease, local)
		}
	}
}

// device routes /v1/devices/{id}/….
func (rt *router) device(w http.ResponseWriter, r *http.Request, id, fwd string) {
	self := rt.m.cfg.Name
	local, hub := splitID(id)
	if hub == "" && fwd == "" {
		target, e := rt.resolve(r, local)
		if e != nil {
			writeError(w, 0, e)
			return
		}
		hub = target
		if hub != self {
			r = withResolvedID(withSeg(r, 2, qualify(local, hub)), local)
		}
	}
	switch {
	case hub == "" || hub == self:
		r = withSeg(r, 2, local)
		rt.stripLease(r)
		rt.serveLocal(w, r)
	case fwd != "":
		writeError(w, 0, daemon.Errorf(daemon.CodeDeviceNotFound, "device %s belongs to hub %s, not %s", id, hub, self))
	default:
		rt.forward(w, r, hub)
	}
}

// resolve finds an unqualified id's hub: this one when it lists the
// device, else the one peer that does; several is USAGE. An id nobody
// lists stays local, where the daemon answers it (a lease on it is
// DEVICE_NOT_FOUND: a hub leases only devices it lists) — but only when
// every known peer answered: if a linked peer did not answer in time,
// or a peer's link is down without its having stopped, the id may be its
// device, so the request fails PEER_UNAVAILABLE (retryable) naming those
// hubs rather than DEVICE_NOT_FOUND.
//
// An id that resolves to one peer is remembered for PeerIDCacheFor, so a
// run of steps on a peer's device by bare id does not run this hub's live
// discovery and the fan-out for every step. The memory is dropped when
// that peer's link is down and when a device is booted or created here.
func (rt *router) resolve(r *http.Request, id string) (string, *daemon.Error) {
	self := rt.m.cfg.Name
	if hub, ok := rt.m.peerIDFor(id); ok {
		return hub, nil
	}
	if rt.localHas(r, id) {
		return self, nil
	}
	hits, silent := rt.peersWith(r, id, rt.m.cfg.CacheFor)
	if len(hits) == 0 && len(silent) == 0 || len(hits) > 1 {
		// A busy peer answers from its last discovery. Only a new one says
		// that none has the device, or that two have it, rather than that it
		// has moved; a peer too busy for one is silent.
		before := hits
		hits, silent = rt.peersWith(r, id, discovered)
		if slices.ContainsFunc(before, func(hit string) bool { _, h := splitID(hit); return slices.Contains(silent, h) }) {
			// One that listed it may have it still: the others' hits do not
			// settle it.
			hits = nil
		}
	}
	sort.Strings(hits)
	switch len(hits) {
	case 0:
		if len(silent) > 0 {
			sort.Strings(silent)
			return "", daemon.Errorf(daemon.CodePeerUnavailable, "device %s is not on this hub, and hub %s did not answer; retry, or name the hub (%s@<hub>)",
				id, strings.Join(silent, ", "), id).WithDetails("hubs", silent)
		}
		return self, nil
	case 1:
		_, hub := splitID(hits[0])
		rt.m.rememberPeerID(id, hub)
		return hub, nil
	}
	return "", daemon.Errorf(daemon.CodeUsage, "device %s is on more than one hub; name one: %s", id, strings.Join(hits, ", ")).
		WithDetails("candidates", hits)
}

// peersWith are the qualified ids of device id on the peers, and the peers
// that did not answer, those whose link is down included.
func (rt *router) peersWith(r *http.Request, id string, maxAge time.Duration) (hits, silent []string) {
	silent = rt.m.downPeers()
	for _, res := range rt.m.fanoutWithLease(r.Context(), "/v1/devices", unfiltered, "", "", maxAge) {
		var devs daemon.DevicesResult
		if res.err != nil || json.Unmarshal(res.body, &devs) != nil {
			silent = append(silent, res.hub)
			continue
		}
		for _, d := range devs.Devices {
			l, _ := splitID(d.ID)
			if d.LocalID == id || l == id {
				hits = append(hits, d.ID)
			}
		}
	}
	return hits, silent
}

type peerID struct {
	hub string
	at  time.Time
}

// peerIDFor returns the peer an unqualified id resolved to within
// PeerIDCacheFor, while that peer is linked.
func (m *Mesh) peerIDFor(id string) (string, bool) {
	m.peerIDsMu.Lock()
	p, ok := m.peerIDs[id]
	if ok && time.Since(p.at) >= m.cfg.PeerIDCacheFor {
		delete(m.peerIDs, id)
		ok = false
	}
	m.peerIDsMu.Unlock()
	if !ok {
		return "", false
	}
	if _, e := m.link(p.hub); e != nil {
		m.peerIDsMu.Lock()
		delete(m.peerIDs, id)
		m.peerIDsMu.Unlock()
		return "", false
	}
	return p.hub, true
}

func (m *Mesh) rememberPeerID(id, hub string) {
	m.peerIDsMu.Lock()
	m.peerIDs[id] = peerID{hub: hub, at: time.Now()}
	m.peerIDsMu.Unlock()
}

// resolvedID is the context key of the bare id a forwarded request's hub was
// resolved from.
type resolvedID struct{}

func withResolvedID(r *http.Request, id string) *http.Request {
	return r.WithContext(context.WithValue(r.Context(), resolvedID{}, id))
}

// forgetResolved drops what the request of ctx was resolved to when hub says
// that it has not the device: it may have listed it from an earlier
// discovery.
func (m *Mesh) forgetResolved(ctx context.Context, hub string) {
	id, ok := ctx.Value(resolvedID{}).(string)
	if !ok {
		return
	}
	m.peerIDsMu.Lock()
	defer m.peerIDsMu.Unlock()
	if m.peerIDs[id].hub == hub {
		delete(m.peerIDs, id)
	}
}

// forgetPeerIDs drops every remembered resolution: a device booted or
// created here may now answer to one of those ids, and a local device
// wins.
func (m *Mesh) forgetPeerIDs() {
	m.peerIDsMu.Lock()
	clear(m.peerIDs)
	m.peerIDsMu.Unlock()
}

// localHas reports whether this hub has device id, cheapest answer first:
// one it found within LocalCacheFor (a map lookup), then a device the
// daemon holds (attached or booted, from its records: GET /v1/status), and
// only then the daemon's own lookup, which runs live discovery (adb,
// simctl, emulator). Either of the last two remembers the id.
func (rt *router) localHas(r *http.Request, id string) bool {
	rt.seenMu.Lock()
	seen, ok := rt.localSeen[id]
	rt.seenMu.Unlock()
	if ok && time.Since(seen) < rt.m.cfg.LocalCacheFor {
		return true
	}
	ask := func(path string) *recorder {
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, "http://maestro-d"+path, nil)
		if err != nil {
			return nil
		}
		req.Header.Set("Authorization", r.Header.Get("Authorization"))
		req.RemoteAddr = r.RemoteAddr
		rec := newRecorder()
		rt.local.ServeHTTP(rec, req)
		return rec
	}
	found := false
	if rec := ask("/v1/status"); rec != nil && rec.status == http.StatusOK {
		var st daemon.StatusResult
		if json.Unmarshal(rec.buf.Bytes(), &st) == nil {
			for _, d := range st.Devices {
				found = found || d.ID == id
			}
		}
	}
	if !found {
		rec := ask("/v1/devices/" + url.PathEscape(id))
		found = rec != nil && rec.status == http.StatusOK
	}
	if found {
		rt.seenMu.Lock()
		rt.localSeen[id] = time.Now()
		rt.seenMu.Unlock()
	}
	return found
}

// leaseByID routes /v1/leases/{lid}/….
func (rt *router) leaseByID(w http.ResponseWriter, r *http.Request, lid, fwd string) {
	self := rt.m.cfg.Name
	local, hub := splitID(lid)
	switch {
	case hub == "" || hub == self:
		rt.serveLocal(w, withSeg(r, 2, local))
	case fwd != "":
		writeError(w, 0, daemon.Errorf(daemon.CodeLeaseExpired, "lease %s belongs to hub %s, not %s", lid, hub, self).WithDetails("lease", lid))
	default:
		rt.forward(w, r, hub)
	}
}

// withBody returns r with a new JSON body.
func withBody(r *http.Request, body []byte) *http.Request {
	r2 := r.Clone(r.Context())
	r2.Body = io.NopCloser(bytes.NewReader(body))
	r2.ContentLength = int64(len(body))
	r2.Header.Del("Content-Length")
	return r2
}

// maxBody is the largest JSON body the router reads to route a request.
const maxBody = 32 << 20

// readBody reads a JSON body the router routes by. One over maxBody is
// USAGE, never cut short: a truncated body would be routed, or decoded, as
// something else.
func readBody(r *http.Request) ([]byte, *daemon.Error) {
	return readBodyMax(r, maxBody)
}

func readBodyMax(r *http.Request, limit int64) ([]byte, *daemon.Error) {
	if r.Body == nil {
		return nil, nil
	}
	data, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		return nil, daemon.WrapErr(daemon.CodeUsage, err)
	}
	if int64(len(data)) > limit {
		return nil, daemon.Errorf(daemon.CodeUsage, "request body too large (over %d bytes)", limit)
	}
	return data, nil
}

// acquire routes POST /v1/leases and POST /v1/reservations: by the body's
// device, or a selector across the mesh. The body is never re-encoded
// through a Go struct: only device and select.hub (and, for a lease,
// select.boot per pass) are rewritten, so every other key reaches the
// owner as the client sent it, and a reservation's strict decode judges
// the client's own body.
func (rt *router) acquire(w http.ResponseWriter, r *http.Request, fwd string) {
	body, e := readBody(r)
	if e != nil {
		writeError(w, 0, e)
		return
	}
	if e := checkLeaseScripts(body); e != nil { // maestro-d
		writeError(w, 0, e)
		return
	}
	if fwd == "" && r.Header.Get(daemon.HeaderRequestID) != "" && rt.m.cfg.SelectorJournal != nil {
		rt.keyedAcquisition(w, r, body)
		return
	}
	rt.routeAcquisition(w, r, fwd, body, false)
}

// maxLeaseScripts is the most init script text a lease request holds. The
// lease file keeps the request's body twice, and is rewritten at every
// lease, renewal and release.
const maxLeaseScripts = 64 << 10

// checkLeaseScripts refuses a lease request whose attach holds more init
// script text than maxLeaseScripts. It judges nothing else of the body.
func checkLeaseScripts(body []byte) *daemon.Error {
	if len(body) <= maxLeaseScripts {
		return nil
	}
	var req struct {
		Attach struct {
			Extra map[string]json.RawMessage `json:"extra"`
		} `json:"attach"`
	}
	var scripts []json.RawMessage
	if json.Unmarshal(body, &req) != nil || json.Unmarshal(req.Attach.Extra[daemon.ExtraInitScripts], &scripts) != nil {
		return nil
	}
	total := 0
	for _, raw := range scripts {
		var script map[string]json.RawMessage
		if json.Unmarshal(raw, &script) == nil {
			total += len(rawString(script["source"]))
		}
	}
	if total <= maxLeaseScripts {
		return nil
	}
	field := "attach.extra." + daemon.ExtraInitScripts
	return daemon.Errorf(daemon.CodeUsage, "%s has %d bytes of source; a lease request holds at most %d: lease without the scripts, then attach with them (POST /v1/devices/{id}/attach), as source or as uploaded files", field, total, maxLeaseScripts).
		WithDetails("field", field)
}

func (rt *router) routeAcquisition(w http.ResponseWriter, r *http.Request, fwd string, body []byte, keyed bool) {
	self := rt.m.cfg.Name
	reserve := r.URL.Path == "/v1/reservations"
	var obj map[string]json.RawMessage
	if len(bytes.TrimSpace(body)) == 0 || json.Unmarshal(body, &obj) != nil || obj == nil {
		rt.serveLocal(w, withBody(r, body))
		return
	}
	device := rawString(obj["device"])
	var sel map[string]json.RawMessage
	if raw, ok := obj["select"]; ok && json.Unmarshal(raw, &sel) != nil {
		sel = nil
	}
	switch {
	case device != "":
		local, hub := splitID(device)
		bare := hub == "" && fwd == ""
		if bare {
			var re *daemon.Error
			if hub, re = rt.resolve(r, local); re != nil {
				writeError(w, 0, re)
				return
			}
			r = withResolvedID(r, local)
		}
		if hub == "" || hub == self || fwd != "" {
			obj["device"] = mustJSON(local)
			if hub != "" && hub != self {
				obj["device"] = mustJSON(qualify(local, hub))
			}
			rt.serveLocal(w, withBody(r, mustJSON(obj)))
			return
		}
		obj["device"] = mustJSON(qualify(local, hub))
		if !reserve && requiresForward(obj) {
			// maestro-d: the owner's engine predates port forwarding, and
			// would grant the lease without it, or no forward's stream could
			// reach the owner.
			if rt.m.lacksForward(hub) {
				writeError(w, 0, forwardUnsupported(qualify(local, hub)))
				return
			}
			if e := rt.m.forwardUndialable(hub); e != nil {
				writeError(w, 0, e)
				return
			}
		}
		if bare && keyed {
			// The bare name can resolve elsewhere after a restart. Pin this
			// dispatch before the peer can grant the lease or reservation.
			rid := r.Header.Get(daemon.HeaderRequestID)
			attempt := daemon.SelectorAttempt{RequestID: rid, Owner: hub, Pass: "device", AttemptID: rid,
				Path: r.URL.Path, OriginalBody: body, ForwardedBody: mustJSON(obj), StartedAt: time.Now().UTC()}
			rec, _ := rt.dispatchSelector(r, attempt, true)
			rec.copyTo(w)
			return
		}
		if !reserve {
			rt.forward(w, withBody(r, mustJSON(obj)), hub)
			return
		}
		rec := rt.capture(withBody(r, mustJSON(obj)), hub)
		if noRouteBody(rec.buf.Bytes(), r.URL.Path) {
			writeError(w, 0, daemon.ReservationsUnsupported(hub))
			return
		}
		rec.copyTo(w)
	case sel != nil && fwd == "":
		rt.selectLease(w, r, obj, sel, reserve, keyed, body)
	default:
		rt.serveLocal(w, withBody(r, body))
	}
}

// requiresForward reports whether a lease body requires portForward.
func requiresForward(obj map[string]json.RawMessage) bool {
	var req []string
	if raw := obj["require"]; raw == nil || json.Unmarshal(raw, &req) != nil {
		return false
	}
	return daemon.Requires(req, daemon.RequirePortForward)
}

// lacksForward reports whether peer is linked and its hello did not say
// it carries port forwards: an engine that predates them. A peer that is
// not linked is left to the request, which answers PEER_UNAVAILABLE.
func (m *Mesh) lacksForward(peer string) bool {
	l, e := m.link(peer)
	return e == nil && !l.forward
}

// forwardUndialable is the refusal of a lease that requires portForward on
// peer when it is linked and this hub cannot open a forward's stream to it.
func (m *Mesh) forwardUndialable(peer string) *daemon.Error {
	l, e := m.link(peer)
	if e != nil {
		return nil
	}
	if why := l.undialable(); why != "" {
		return notDialableForForwards(l, why)
	}
	return nil
}

// forwardUnsupported is the entry's refusal of a lease that requires
// portForward on device, whose node runs an engine without it.
func forwardUnsupported(device string) *daemon.Error {
	return daemon.Errorf(daemon.CodeCapabilityUnavailable, "%s's node runs a Mason without port forwarding", device).
		WithDetails("device", device, "reason", "node-predates-forwarding")
}

// isForwardCreate reports whether r creates a port forward,
// POST /v1/devices/{id}/forwards.
func isForwardCreate(r *http.Request) bool {
	if r.Method != http.MethodPost {
		return false
	}
	seg := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	return len(seg) == 4 && seg[0] == "v1" && seg[1] == "devices" && seg[3] == "forwards"
}

// refuseToDevice is the entry's refusal of the forward create r, with
// body, on hub's device, when hub's engine has no forwards toward the
// device: of one that asks for that, of one whose direction or target that
// engine would ignore, and of one too large to read here. nil for any
// other, which is routed as ever.
func refuseToDevice(r *http.Request, hub string, body []byte) *daemon.Error {
	if len(body) > maxInlineBody {
		return daemon.Errorf(daemon.CodeUsage, "forwards: the body is larger than %d bytes", maxInlineBody)
	}
	var req daemon.ForwardRequest
	if err := json.Unmarshal(body, &req); err != nil {
		var object map[string]json.RawMessage
		if json.Unmarshal(body, &object) != nil {
			return nil // the owner refuses it
		}
		// The owner would ignore a direction or target of the wrong type.
		return daemon.Errorf(daemon.CodeUsage, "forwards: %v", err)
	}
	toDevice, _, e := req.Check()
	if e != nil || !toDevice {
		return e
	}
	local, _ := splitID(strings.Split(strings.Trim(r.URL.Path, "/"), "/")[2])
	device := qualify(local, hub)
	return daemon.Errorf(daemon.CodeCapabilityUnavailable, "%s's node runs a Mason without forwarding toward the device", device).
		WithDetails("device", device, "reason", "node-predates-forwarding-to-device")
}

func mustJSON(v any) []byte {
	data, _ := json.Marshal(v)
	return data
}

// rawString is a JSON string value, or "" for anything else.
func rawString(raw json.RawMessage) string {
	var s string
	if raw == nil || json.Unmarshal(raw, &s) != nil {
		return ""
	}
	return s
}

// rawBool is a JSON boolean value, or false for anything else.
func rawBool(raw json.RawMessage) bool {
	var b bool
	return raw != nil && json.Unmarshal(raw, &b) == nil && b
}

// noRouteBody reports whether an answer is a daemon's "no route" for
// path: an owner that predates the route.
func noRouteBody(body []byte, path string) bool {
	var env daemon.Envelope
	if json.Unmarshal(body, &env) != nil || env.Error == nil || env.Error.Code != daemon.CodeUsage {
		return false
	}
	return strings.HasPrefix(env.Error.Message, daemon.NoRouteMessage(http.MethodPost, path))
}

// selectLease runs a selector on the mesh: this hub first, then the
// peers by RTT (a browser selector, by rank: rank.go), the first owner
// that grants it wins. For a lease, ready
// devices are tried on every hub before any shut-down one is booted; a
// reservation boots nothing and launches no cloud device (its owner
// refuses select.boot and select.location naming the field).
func (rt *router) selectLease(w http.ResponseWriter, r *http.Request, obj, sel map[string]json.RawMessage, reserve, durable bool, originalBody []byte) {
	m := rt.m
	var desc daemon.LeaseSelector
	if raw, err := json.Marshal(sel); err == nil {
		_ = json.Unmarshal(raw, &desc)
	}
	selHub := hubName(rawString(sel["hub"]))
	desc.Hub = selHub
	if e := daemon.CheckFeatures("select.features", desc.Features); e != nil {
		writeError(w, 0, e)
		return
	}
	bodyFor := func(h string, boot *bool) []byte {
		sel["hub"] = mustJSON(h)
		if boot != nil {
			sel["boot"] = mustJSON(*boot)
		}
		obj["select"] = mustJSON(sel)
		return mustJSON(obj)
	}
	forward := !reserve && requiresForward(obj)
	if forward && strings.EqualFold(rawString(sel["location"]), daemon.LocationCloud) {
		// maestro-d: a cloud device cannot forward ports, so a lease that
		// requires it launches none.
		writeError(w, 0, daemon.CloudCannotForward())
		return
	}
	if !reserve && strings.EqualFold(rawString(sel["location"]), daemon.LocationCloud) {
		// maestro-d: a cloud launch has no features; refused here too, so
		// an owner on an older engine never launches one without them.
		if len(desc.Features) > 0 {
			writeError(w, 0, daemon.Errorf(daemon.CodeUsage, "lease: select.features applies only to a hub's browser devices, not with select.location cloud").
				WithDetails("field", "features"))
			return
		}
		// A cloud lease launches a device, once: it goes to the one hub
		// the launch routing rule names, and that hub's answer, whatever
		// it is, is the client's. A principal needs testDevices.cloud
		// first: the entry refuses it without forwarding.
		if !cloudAllowed(w, r) {
			return
		}
		target, e := m.routeCloud(selHub, strings.ToLower(rawString(sel["provider"])))
		if e != nil {
			writeError(w, 0, e)
			return
		}
		rt.capture(withBody(r, bodyFor(target, nil)), target).copyTo(w)
		return
	}
	hubs := []string{m.cfg.Name}
	// passedOver names the hubs left out because no forward's stream could
	// reach them: the answer when nothing matches names them too.
	var passedOver []string
	for _, l := range m.linked() {
		if forward && !l.forward {
			// maestro-d: its engine predates port forwarding; its devices
			// are not candidates for a lease that requires it.
			continue
		}
		if why := l.undialable(); forward && why != "" {
			// maestro-d: no forward's stream could reach it.
			if selHub == l.peer {
				writeError(w, 0, notDialableForForwards(l, why))
				return
			}
			passedOver = append(passedOver, l.peer)
			continue
		}
		hubs = append(hubs, l.peer)
	}
	if selHub != "" && selHub != m.cfg.Name && forward && m.lacksForward(selHub) {
		writeError(w, 0, daemon.Errorf(daemon.CodeCapabilityUnavailable, "hub %s runs a Mason without port forwarding", selHub).
			WithDetails("hub", selHub, "reason", "node-predates-forwarding"))
		return
	}
	if selHub != "" {
		var only []string
		for _, h := range hubs {
			if h == selHub {
				only = append(only, h)
			}
		}
		if len(only) == 0 {
			if _, e := m.link(selHub); e != nil && e.Code == daemon.CodePeerUnavailable {
				writeError(w, 0, e)
				return
			}
		}
		hubs = only
	}
	if ranksBrowsers(desc) {
		// maestro-d: the least capable matching browser in the mesh.
		hubs = rt.rankFor(r, hubs, desc, reserve)
	}
	if len(desc.Features) > 0 && rawString(sel["platform"]) == "" {
		// maestro-d: only browsers carry features, so a features selector
		// is a web one. Saying so keeps an older owner, which ignores
		// features, from taking it as "any device": it answers not found.
		sel["platform"] = mustJSON("web")
	}
	passes := []bool{false}
	if !reserve && rawBool(sel["boot"]) {
		passes = append(passes, true)
	}
	// Each try is its own request to its owner: a client's request id is
	// suffixed per hub and pass, so the owner's outcome cache neither
	// answers the boot pass with the ready pass's DEVICE_IN_USE nor runs a
	// retried selector's tries twice.
	rid := r.Header.Get(daemon.HeaderRequestID)
	// tooLong is an owner's USAGE for a window over its candidates'
	// maximum: another hub's devices may take it, so the search goes on,
	// and it is the answer when none does.
	var inUse, tooLong *recorder
	// unavailable names the hubs passed over because they were stopping or
	// unreachable: when no hub granted or refused, that is the answer, a
	// retryable PEER_UNAVAILABLE rather than "matches nothing". noRoute
	// names the hubs that predate reservations, passed over the same way.
	var unavailable, noRoute []string
	for _, boot := range passes {
		for _, h := range hubs {
			var bootFlag *bool
			if !reserve {
				bootFlag = &boot
			}
			body := bodyFor(h, bootFlag)
			pass := "ready"
			if boot {
				pass = "boot"
			}
			var rec *recorder
			if durable {
				attempt := daemon.SelectorAttempt{RequestID: rid, Owner: h, Pass: pass, AttemptID: rid + "/" + h + "/" + pass,
					Path: r.URL.Path, OriginalBody: originalBody, ForwardedBody: body, StartedAt: time.Now().UTC()}
				var finished bool
				rec, finished = rt.dispatchSelector(r, attempt, true)
				if finished {
					rec.copyTo(w)
					return
				}
			} else {
				tr := withBody(r, body)
				if rid != "" {
					tr.Header.Set(daemon.HeaderRequestID, rid+"/"+h+"/"+pass)
				}
				rec = rt.capture(tr, h)
			}
			if rec.status == http.StatusOK {
				rec.copyTo(w)
				return
			}
			switch envelopeCode(rec.buf.Bytes()) {
			case daemon.CodeDeviceInUse:
				// An answer that names the reservation a shorter window would
				// end by (the earliest) is the more useful one to return.
				if next := nextStartsAtOf(rec.buf.Bytes()); inUse == nil ||
					(next != "" && (nextStartsAtOf(inUse.buf.Bytes()) == "" || next < nextStartsAtOf(inUse.buf.Bytes()))) {
					inUse = rec
				}
			case daemon.CodeDeviceNotFound:
			case daemon.CodePeerUnavailable, daemon.CodeDaemonUnavailable:
				// A hub that is stopping (still linked while it ends its
				// leases) answers DAEMON_UNAVAILABLE: try the next hub.
				if !slices.Contains(unavailable, h) {
					unavailable = append(unavailable, h)
				}
			case daemon.CodeUsage:
				if reserve && noRouteBody(rec.buf.Bytes(), r.URL.Path) {
					if !slices.Contains(noRoute, h) {
						noRoute = append(noRoute, h)
					}
					continue
				}
				if !overMaxBody(rec.buf.Bytes()) {
					rec.copyTo(w)
					return
				}
				if tooLong == nil {
					tooLong = rec
				}
			default:
				rec.copyTo(w)
				return
			}
		}
	}
	if tooLong != nil {
		tooLong.copyTo(w)
		return
	}
	if inUse != nil {
		inUse.copyTo(w)
		return
	}
	if len(unavailable) > 0 {
		msg := fmt.Sprintf("no hub granted the selector %s; hub %s did not answer or is stopping; retry",
			desc.String(), strings.Join(unavailable, ", "))
		if len(noRoute) > 0 {
			msg += fmt.Sprintf(" (hub %s does not take reservations)", strings.Join(noRoute, ", "))
		}
		writeError(w, 0, daemon.Errorf(daemon.CodePeerUnavailable, "%s", msg).WithDetails("hubs", unavailable))
		return
	}
	if len(noRoute) > 0 {
		writeError(w, 0, daemon.ReservationsUnsupported(strings.Join(noRoute, ", ")).WithDetails("hubs", noRoute))
		return
	}
	msg := "no device in the mesh matches the selector " + desc.String()
	if selHub == "" && len(passedOver) > 0 {
		msg += fmt.Sprintf("; hub %s was passed over, since this hub cannot dial it for port forwards (--advertise)", strings.Join(passedOver, ", "))
	}
	writeError(w, 0, daemon.Errorf(daemon.CodeDeviceNotFound, "%s", msg).WithDetails("select", desc))
}

// overMaxBody reports whether an owner's USAGE answer refused a limit of
// that hub's own: a lease window over its device's maximum (details name
// maxSec), or a reservation's start past its --reservation-lead (details
// name maxLeadSec). Another hub's devices may take it.
func overMaxBody(body []byte) bool {
	var env daemon.Envelope
	if json.Unmarshal(body, &env) != nil || env.Error == nil {
		return false
	}
	_, ok := env.Error.Details["maxSec"]
	_, lead := env.Error.Details["maxLeadSec"]
	return ok || lead
}

// nextStartsAtOf is a DEVICE_IN_USE answer's details.nextStartsAt, or "".
func nextStartsAtOf(body []byte) string {
	var env daemon.Envelope
	if json.Unmarshal(body, &env) != nil || env.Error == nil {
		return ""
	}
	next, _ := env.Error.Details["nextStartsAt"].(string)
	return next
}

func envelopeCode(body []byte) daemon.Code {
	var env daemon.Envelope
	if json.Unmarshal(body, &env) == nil && env.Error != nil {
		return env.Error.Code
	}
	return ""
}

func (rec *recorder) copyTo(w http.ResponseWriter) {
	for k, v := range rec.header {
		if k == "Content-Length" {
			continue
		}
		w.Header()[k] = v
	}
	w.WriteHeader(rec.status)
	_, _ = w.Write(rec.buf.Bytes())
}

// capture serves r on hub h (this one, or a peer) and returns the answer.
func (rt *router) capture(r *http.Request, h string) *recorder {
	rec := newRecorder()
	if h == rt.m.cfg.Name {
		rt.serveLocal(rec, r)
		return rec
	}
	rt.forward(rec, r, h)
	return rec
}

// boot routes POST /v1/devices by its body's hub, else its name's suffix.
func (rt *router) boot(w http.ResponseWriter, r *http.Request, fwd string) {
	self := rt.m.cfg.Name
	body, e := readBody(r)
	if e != nil {
		writeError(w, 0, e)
		return
	}
	var req daemon.BootRequest
	if len(bytes.TrimSpace(body)) == 0 || json.Unmarshal(body, &req) != nil {
		rt.serveLocal(w, withBody(r, body))
		return
	}
	local, sfx := splitID(req.Name)
	hub := hubName(req.Hub)
	if hub == "" {
		hub = sfx
	}
	if sfx != "" && sfx == hub {
		req.Name = local
	}
	if hub == "" || hub == self || fwd != "" {
		req.Hub = ""
		rt.serveLocal(w, withBody(r, mustJSON(req)))
		return
	}
	rt.forward(w, withBody(r, mustJSON(req)), hub)
}

// ---------------------------------------------------------------------------
// Fan-out

type fanoutResult struct {
	hub  string
	body []byte
	err  error
	// keys are what a last good listing that may stand in for a failure of
	// the request was kept under (goodKeys). refused says that the peer
	// answered, and refused it: then none does.
	keys    [][]string
	refused bool
	// forced: the answer is of a discovery that began with the request.
	forced bool
}

type fanoutEntry struct {
	at  time.Time
	res fanoutResult
	// addrs are the device addresses a device listing's answer carries
	// (listedAddrs).
	addrs []net.IP
	// listing: res is a device listing that can be read.
	listing bool
}

type fanoutCache struct {
	mu      sync.Mutex
	entries map[string]fanoutEntry
	// good keeps each device listing's last good answer for staleFor, past
	// a drop, to stand in for a linked peer that stops answering.
	good     map[string]fanoutEntry
	staleFor time.Duration
	// guarded is what a refusal leaves of the listings it forgets: their
	// addresses alone, for deviceAddrs.
	guarded map[string]fanoutEntry
	// pruned is when good's old entries were last deleted.
	pruned time.Time
	// now is the clock; nil means time.Now.
	now func() time.Time
}

func newFanoutCache(staleFor time.Duration) fanoutCache {
	return fanoutCache{entries: map[string]fanoutEntry{}, good: map[string]fanoutEntry{}, guarded: map[string]fanoutEntry{}, staleFor: staleFor}
}

func (c *fanoutCache) clock() time.Time {
	if c.now != nil {
		return c.now()
	}
	return time.Now()
}

func (c *fanoutCache) get(key string, ttl time.Duration) (fanoutResult, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok || c.clock().Sub(e.at) > ttl {
		return fanoutResult{}, false
	}
	return e.res, true
}

// getForced is get for an answer of a discovery that began with its request.
func (c *fanoutCache) getForced(key string, ttl time.Duration) (fanoutResult, bool) {
	res, ok := c.get(key, ttl)
	return res, ok && res.forced
}

// refuse forgets what is kept of a peer for the caller it refused, whom
// prefix names: neither that nor what a lease showed is the caller's to see.
// The addresses of its phones stay refused to that caller's browsers.
func (c *fanoutCache) refuse(prefix string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := c.clock()
	for key, e := range c.guarded {
		if now.Sub(e.at) > c.staleFor {
			delete(c.guarded, key)
		}
	}
	for i, kept := range []map[string]fanoutEntry{c.entries, c.good} {
		for key := range kept {
			if !strings.HasPrefix(key, prefix) {
				continue
			}
			// What deviceAddrs counted until now: entries of any age, and good
			// ones while they may stand in.
			if e := kept[key]; len(e.addrs) > 0 && c.guarded != nil && (i == 0 || now.Sub(e.at) <= c.staleFor) {
				held := fanoutEntry{at: now, addrs: slices.Clone(c.guarded[key].addrs)}
				for _, ip := range e.addrs {
					if !slices.ContainsFunc(held.addrs, ip.Equal) {
						held.addrs = append(held.addrs, ip)
					}
				}
				c.guarded[key] = held
			}
			delete(kept, key)
		}
	}
}

// lastGood is the newest good device listing kept for one of keys, at most
// maxAge old, and when it was answered.
func (c *fanoutCache) lastGood(keys []string, maxAge time.Duration) (res fanoutResult, at time.Time, ok bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, key := range keys {
		if e, kept := c.good[key]; kept && c.clock().Sub(e.at) <= maxAge && (!ok || e.at.After(at)) {
			res, at, ok = e.res, e.at, true
		}
	}
	return res, at, ok
}

func (c *fanoutCache) put(key string, res fanoutResult) {
	addrs, listing := listedAddrs(key, res.body)
	c.mu.Lock()
	defer c.mu.Unlock()
	e := fanoutEntry{at: c.clock(), res: res, addrs: addrs, listing: listing}
	c.entries[key] = e
	c.keepLocked(key, e)
}

// keep holds res, the answer to a request asked with a lease the peer owns,
// only to stand in for a later failure of the same: it shows what no other
// caller may see, and is asked for again each time.
func (c *fanoutCache) keep(key string, res fanoutResult) {
	addrs, listing := listedAddrs(key, res.body)
	c.mu.Lock()
	defer c.mu.Unlock()
	c.keepLocked(key, fanoutEntry{at: c.clock(), res: res, addrs: addrs, listing: listing})
}

func (c *fanoutCache) keepLocked(key string, e fanoutEntry) {
	if !e.listing || c.staleFor <= 0 {
		return
	}
	c.good[key] = e
	delete(c.guarded, key)
	if e.at.Sub(c.pruned) < pruneEvery {
		return
	}
	c.pruned = e.at
	for k, g := range c.good {
		if e.at.Sub(g.at) > c.staleFor {
			delete(c.good, k)
		}
	}
}

// pruneEvery is how often a put walks every kept listing for the old ones.
const pruneEvery = time.Minute

// goodKeys are what a last good listing that may stand in for a failed
// request is kept under: those asked with the same lease, before those of
// the same caller without one. The newest of a group is the one: the same
// request's or, since the hub filters again after it merges, the unfiltered
// one's.
func goodKeys(prefix, lease, path, query string) [][]string {
	if path != "/v1/devices" {
		return nil
	}
	prefixes := []string{prefix}
	if lease != "" {
		prefixes = []string{leaseKey(prefix, lease), prefix}
	}
	out := make([][]string, 0, len(prefixes))
	for _, p := range prefixes {
		group := []string{p + path + "?" + query}
		if query != unfiltered {
			group = append(group, p+path+"?"+unfiltered)
		}
		out = append(out, group)
	}
	return out
}

// unfiltered is the query of a peer's whole listing.
const unfiltered = "scope=local"

// leaseKey is the prefix of the keys of what caller prefix asked with lease.
func leaseKey(prefix, lease string) string { return prefix + "lease=" + url.QueryEscape(lease) + " " }

// keyPath is the request path of a cache key ("<peer> <caller>
// <path>?<query>").
func keyPath(key string) string {
	path, _, _ := strings.Cut(key[strings.LastIndexByte(key, ' ')+1:], "?")
	return path
}

// deviceAddrs are the device addresses of every cached peer listing: a
// peer's shared phones' Wi-Fi addresses, which netguard refuses to a
// remote caller's browser and session JavaScript on this hub (Mesh.Start).
// An answer stays until a newer one or a drop replaces it; a device
// listing a drop removed still counts while it may be listed as stale.
func (c *fanoutCache) deviceAddrs() []net.IP {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []net.IP
	for _, e := range c.entries {
		out = append(out, e.addrs...)
	}
	now := c.clock()
	for k, e := range c.good {
		if live, ok := c.entries[k]; (!ok || !live.listing) && now.Sub(e.at) <= c.staleFor {
			out = append(out, e.addrs...)
		}
	}
	for _, e := range c.guarded {
		if now.Sub(e.at) <= c.staleFor {
			out = append(out, e.addrs...)
		}
	}
	return out
}

// listedAddrs is every DeviceInfo.Address.IPv4 in body when key asks a
// peer for its device listing (GET /v1/devices) or one device's entry
// (GET /v1/devices/{id}); nil otherwise. listing reports whether body is a
// device listing that can be read.
func listedAddrs(key string, body []byte) (addrs []net.IP, listing bool) {
	rest, ok := strings.CutPrefix(keyPath(key), "/v1/devices")
	if !ok || (rest != "" && (rest[0] != '/' || strings.Contains(rest[1:], "/"))) {
		return nil, false
	}
	var answer struct {
		daemon.DevicesResult
		Device *daemon.DeviceInfo `json:"device"`
	}
	if json.Unmarshal(body, &answer) != nil {
		return nil, false
	}
	if answer.Device != nil {
		answer.Devices = append(answer.Devices, *answer.Device)
	}
	for _, d := range answer.Devices {
		if d.Address == nil {
			continue
		}
		if ip := net.ParseIP(d.Address.IPv4); ip != nil {
			addrs = append(addrs, ip)
		}
	}
	return addrs, rest == ""
}

// dropAll forgets every cached answer.
func (c *fanoutCache) dropAll() {
	c.mu.Lock()
	defer c.mu.Unlock()
	clear(c.entries)
	clear(c.good)
	clear(c.guarded)
}

// drop forgets a hub's cached answers (after a request that changed it),
// so the next listing asks it again. Its last good listing stays.
func (c *fanoutCache) drop(hub string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	dropHub(c.entries, hub)
}

// forget is drop for a hub that is no longer linked: its last good listing
// goes too.
func (c *fanoutCache) forget(hub string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	dropHub(c.entries, hub)
	dropHub(c.good, hub)
	dropHub(c.guarded, hub)
}

func dropHub(entries map[string]fanoutEntry, hub string) {
	for k := range entries {
		if strings.HasPrefix(k, hub+" ") {
			delete(entries, k)
		}
	}
}

// fanout asks every linked peer for path (scope=local) in parallel, each
// within FanoutTimeout; answers are cached for CacheFor.
func (m *Mesh) fanout(ctx context.Context, path, query string) []fanoutResult {
	return m.fanoutWithLease(ctx, path, query, "", "", m.cfg.CacheFor)
}

// fanoutTo is fanout to the linked peers named in peers only.
func (m *Mesh) fanoutTo(ctx context.Context, path, query string, peers map[string]bool) []fanoutResult {
	var links []*Link
	for _, l := range m.linked() {
		if peers[l.peer] {
			links = append(links, l)
		}
	}
	return m.fanoutLinks(ctx, links, path, query, "", "", m.cfg.CacheFor)
}

// uncached is the maxAge of an answer that is neither read from the
// fan-out cache nor kept in it.
const uncached = time.Duration(-1)

// discovered is the maxAge of an answer from a discovery that starts with
// the request (Cache-Control: no-cache), where a busy peer otherwise
// answers from its last one. One from less than CacheFor ago will do, so an
// id nobody has, asked for again and again, does not keep every peer
// discovering.
const discovered = time.Duration(-2)

// An answer younger than maxAge is taken from the cache.
func (m *Mesh) fanoutWithLease(ctx context.Context, path, query, lease, owner string, maxAge time.Duration) []fanoutResult {
	return m.fanoutLinks(ctx, m.linked(), path, query, lease, owner, maxAge)
}

// fanoutLinks is fanoutWithLease over links.
func (m *Mesh) fanoutLinks(ctx context.Context, links []*Link, path, query, lease, owner string, maxAge time.Duration) []fanoutResult {
	out := make([]fanoutResult, len(links))
	caller := m.callerOf(ctx)
	sub := ""
	if caller != nil {
		sub = caller.Sub
	}
	var wg sync.WaitGroup
	for i, l := range links {
		// A cluster peer answers each principal for itself.
		prefix := l.peer + " " + sub + " "
		key := prefix + path + "?" + query
		private := lease != "" && owner == l.peer
		keys := goodKeys(prefix, "", path, query)
		if private {
			keys = goodKeys(prefix, lease, path, query)
		}
		if !private && maxAge > 0 {
			if res, ok := m.cache.get(key, maxAge); ok {
				out[i] = res
				continue
			}
		}
		if maxAge == discovered {
			if res, ok := m.cache.getForced(key, m.cfg.CacheFor); ok {
				out[i] = res
				continue
			}
		}
		wg.Add(1)
		go func(i int, l *Link, key string) {
			defer wg.Done()
			res := fanoutResult{hub: l.peer, keys: keys, forced: maxAge == discovered}
			cctx, cancel := context.WithTimeout(ctx, m.cfg.FanoutTimeout)
			defer cancel()
			headers := m.peerHeaders(nil)
			if private {
				headers.Set(daemon.HeaderLease, lease)
			}
			if maxAge == discovered {
				headers.Set("Cache-Control", "no-cache")
			}
			resp, err := l.RoundTrip(cctx, Request{Method: http.MethodGet, Path: path, Query: query, Header: headers,
				Principal: "hub " + m.cfg.Name, Caller: caller})
			if err != nil {
				if errors.Is(err, context.DeadlineExceeded) {
					err = fmt.Errorf("no answer within %v", m.cfg.FanoutTimeout)
				}
				res.err = err
				out[i] = res
				return
			}
			res.body, err = io.ReadAll(resp.Body)
			resp.Body.Close()
			if err == nil && resp.Status != http.StatusOK {
				err = fmt.Errorf("HTTP %d", resp.Status)
				res.refused = resp.Status >= 400 && resp.Status < 500
			}
			res.err = err
			out[i] = res
			if res.refused && path == "/v1/devices" {
				m.cache.refuse(prefix)
			}
			if err == nil && maxAge != uncached {
				if private {
					m.cache.keep(leaseKey(prefix, lease)+path+"?"+query, res)
				} else {
					m.cache.put(key, res)
				}
				// The link may have ended, and the peer been forgotten,
				// while this answer was read.
				if _, e := m.link(l.peer); e != nil {
					m.cache.forget(l.peer)
				}
			}
		}(i, l, key)
	}
	wg.Wait()
	return out
}

// peerHeaders are the headers of a request this hub sends a peer: the
// client's, less hop-by-hop ones, with the mesh's client token. A cluster
// node sends no credential and no API version: the link is mutually
// authenticated, the frame names the caller, and a peer of another release
// may speak a different API version.
func (m *Mesh) peerHeaders(h http.Header) http.Header {
	out := http.Header{}
	for k, v := range h {
		switch http.CanonicalHeaderKey(k) {
		case "Connection", "Keep-Alive", "Proxy-Connection", "Transfer-Encoding", "Upgrade", "Te", "Trailer", "Content-Length":
			continue
		}
		out[k] = append([]string(nil), v...)
	}
	if m.cfg.Cluster {
		out.Del("Authorization")
		out.Del(daemon.HeaderPrincipal)
		out.Del("X-Maestro-Api-Version")
		return out
	}
	out.Set("Authorization", "Bearer "+m.cfg.Token)
	out.Set("X-Maestro-Api-Version", daemon.APIVersion)
	return out
}

// deviceCounts counts each linked peer's shared devices.
func (m *Mesh) deviceCounts(ctx context.Context) map[string]int {
	out := map[string]int{}
	for _, res := range m.fanout(ctx, "/v1/devices", "scope=local") {
		var devs daemon.DevicesResult
		if res.err == nil && json.Unmarshal(res.body, &devs) == nil {
			out[res.hub] = len(devs.Devices)
		}
	}
	return out
}

func (rt *router) localCapture(r *http.Request) *recorder {
	rec := newRecorder()
	rt.serveLocal(rec, r)
	return rec
}

// wantsCloud reports whether a catalog request asks for the cloud section.
func wantsCloud(r *http.Request) bool {
	for _, w := range strings.Split(r.URL.Query().Get("location"), ",") {
		if strings.EqualFold(strings.TrimSpace(w), daemon.LocationCloud) {
			return true
		}
	}
	return false
}

// otherLocations returns the locations a catalog request asks for besides
// cloud.
func otherLocations(r *http.Request) []string {
	var out []string
	for _, w := range strings.Split(r.URL.Query().Get("location"), ",") {
		if w = strings.TrimSpace(w); w != "" && !strings.EqualFold(w, daemon.LocationCloud) {
			out = append(out, w)
		}
	}
	return out
}

// mixedCatalog answers a catalog request for cloud and other locations on
// a hub whose cloud catalog comes from hub h: the local sections from this
// hub, the cloud section from h, merged. Either side's failure is the answer.
func (rt *router) mixedCatalog(w http.ResponseWriter, r *http.Request, h string, others []string) {
	with := func(loc string) *http.Request {
		c := r.Clone(r.Context())
		q := c.URL.Query()
		q.Set("location", loc)
		c.URL.RawQuery = q.Encode()
		return c
	}
	local := rt.localCapture(with(strings.Join(others, ",")))
	cloud := rt.capture(with(daemon.LocationCloud), h)
	for _, rec := range []*recorder{local, cloud} {
		if rec.status != http.StatusOK {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(rec.status)
			_, _ = w.Write(rec.buf.Bytes())
			return
		}
	}
	var merged, fromCloud daemon.CatalogResult
	if err := json.Unmarshal(local.buf.Bytes(), &merged); err != nil {
		writeError(w, 0, daemon.Errorf(daemon.CodeInternal, "catalog: %v", err))
		return
	}
	if err := json.Unmarshal(cloud.buf.Bytes(), &fromCloud); err != nil {
		writeError(w, 0, daemon.Errorf(daemon.CodeInternal, "catalog from %s: %v", h, err))
		return
	}
	merged.Cloud = fromCloud.Cloud
	writeJSON(w, http.StatusOK, merged)
}

// localCloud is this hub's own cloud status, from its daemon's GET
// /v1/status.
func (rt *router) localCloud(r *http.Request) []daemon.CloudStatus {
	sr := r.Clone(r.Context())
	sr.URL.Path, sr.URL.RawPath, sr.URL.RawQuery = "/v1/status", "", ""
	rec := rt.localCapture(sr)
	var st daemon.StatusResult
	if rec.status != http.StatusOK || json.Unmarshal(rec.buf.Bytes(), &st) != nil {
		return nil
	}
	return st.Cloud
}

// listDevices merges this hub's devices with every peer's. Peers and the
// local daemon get every filter but location; this hub computes each
// entry's location for the caller after the merge, overwriting the peers'
// values, and then applies the location filter.
func (rt *router) listDevices(w http.ResponseWriter, r *http.Request) {
	dq, e := daemon.ParseDeviceQuery(r.URL.Query())
	if e != nil {
		writeError(w, 0, e)
		return
	}
	q := r.URL.Query()
	q.Del("location")
	lr := r.Clone(r.Context())
	lr.URL.RawQuery = q.Encode()
	lease, owner := splitID(r.Header.Get(daemon.HeaderLease))
	if owner != "" && owner != rt.m.cfg.Name {
		lr.Header.Del(daemon.HeaderLease)
	} else {
		rt.stripLease(lr)
	}
	rec := rt.localCapture(lr)
	var out daemon.DevicesResult
	if rec.status != http.StatusOK || json.Unmarshal(rec.buf.Bytes(), &out) != nil {
		rec.copyTo(w)
		return
	}
	q.Set("scope", "local")
	rt.m.mergePeerDevices(&out, rt.m.fanoutWithLease(r.Context(), "/v1/devices", q.Encode(), lease, owner, rt.m.cfg.CacheFor))
	daemon.SetLocations(out.Devices, daemon.CallerMachine(r, !rt.remote(), daemon.MachineName()))
	out.Devices = dq.Filter(out.Devices)
	writeJSON(w, http.StatusOK, out)
}

// mergePeerDevices adds the peers' listings to out. A linked peer whose
// listing failed is listed from its last good one, marked stale; any other
// failure, and every peer whose link is down, is unreachable.
func (m *Mesh) mergePeerDevices(out *daemon.DevicesResult, results []fanoutResult) {
	down := m.down()
	for _, res := range results {
		var devs daemon.DevicesResult
		if res.err == nil {
			if err := json.Unmarshal(res.body, &devs); err != nil {
				res.err = err
			}
		}
		if res.err != nil {
			isDown := slices.ContainsFunc(down, func(p daemon.UnreachablePeer) bool { return p.Hub == res.hub })
			if stale, at, ok := m.staleDevices(res); ok && !isDown {
				out.Devices = append(out.Devices, stale...)
				out.Stale = append(out.Stale, daemon.StalePeer{Hub: res.hub, Error: res.err.Error(), ListedAt: at.UTC().Format(time.RFC3339)})
				continue
			}
			out.Unreachable = append(out.Unreachable, daemon.UnreachablePeer{Hub: res.hub, Error: res.err.Error()})
			continue
		}
		out.Devices = append(out.Devices, devs.Devices...)
	}
	out.Unreachable = append(out.Unreachable, down...)
}

// staleDevices is the last good listing that stands in for the failed res,
// each device marked stale, and when it was answered: none for a request
// the peer refused, a peer that is no longer linked, or a listing older than
// StaleFor. It may hold more than res asked for: the caller filters.
func (m *Mesh) staleDevices(res fanoutResult) ([]daemon.DeviceInfo, time.Time, bool) {
	if res.refused {
		return nil, time.Time{}, false
	}
	var good fanoutResult
	var at time.Time
	ok := false
	for _, group := range res.keys {
		if good, at, ok = m.cache.lastGood(group, m.cfg.StaleFor); ok {
			break
		}
	}
	if !ok {
		return nil, time.Time{}, false
	}
	if _, e := m.link(res.hub); e != nil {
		return nil, time.Time{}, false
	}
	var devs daemon.DevicesResult
	if json.Unmarshal(good.body, &devs) != nil {
		return nil, time.Time{}, false
	}
	for i := range devs.Devices {
		devs.Devices[i].Stale = true
	}
	return devs.Devices, at, true
}

// listLeases merges this hub's leases with every peer's. A request with
// Cache-Control: no-cache asks every peer now: a lease released through
// another hub is otherwise still listed for up to CacheFor.
//
// A mine=1 listing holds the caller's own leases alone. Each peer filters
// its own, and what it answers is filtered again here: a peer one release
// older ignores mine and answers with everyone's. It is never cached: the
// cache's key does not tell one holder session from another, and a client
// asks to see a lease it has just taken. With a device of another hub, only
// that hub is asked.
func (rt *router) listLeases(w http.ResponseWriter, r *http.Request) {
	q := daemon.ParseLeaseQuery(r.URL.Query())
	if q.Mine {
		if _, h := splitID(q.Device); h != "" && h != rt.m.cfg.Name {
			l, e := rt.m.link(h)
			if e != nil {
				writeError(w, 0, e)
				return
			}
			out := daemon.LeasesResult{Envelope: daemon.Envelope{OK: true}, Leases: []daemon.Lease{}, Mine: true}
			rt.addPeerLeases(r, &out, q, []*Link{l})
			writeJSON(w, http.StatusOK, out)
			return
		}
	}
	rec := rt.localCapture(r)
	var out daemon.LeasesResult
	if rec.status != http.StatusOK || json.Unmarshal(rec.buf.Bytes(), &out) != nil {
		rec.copyTo(w)
		return
	}
	if q.Mine {
		if _, h := splitID(q.Device); h == "" {
			rt.addPeerLeases(r, &out, q, rt.m.linked())
			out.Unreachable = append(out.Unreachable, rt.m.down()...)
		}
		writeJSON(w, http.StatusOK, out)
		return
	}
	maxAge := rt.m.cfg.CacheFor
	if daemon.NoCache(r) {
		maxAge = 0
	}
	for _, res := range rt.m.fanoutWithLease(r.Context(), "/v1/leases", "scope=local", "", "", maxAge) {
		var ls daemon.LeasesResult
		if res.err == nil {
			if err := json.Unmarshal(res.body, &ls); err != nil {
				res.err = err
			}
		}
		if res.err != nil {
			out.Unreachable = append(out.Unreachable, daemon.UnreachablePeer{Hub: res.hub, Error: res.err.Error()})
			continue
		}
		out.Leases = append(out.Leases, ls.Leases...)
	}
	out.Unreachable = append(out.Unreachable, rt.m.down()...)
	writeJSON(w, http.StatusOK, out)
}

// addPeerLeases adds to out the caller's own leases on the hubs of links.
func (rt *router) addPeerLeases(r *http.Request, out *daemon.LeasesResult, q daemon.LeaseQuery, links []*Link) {
	p := daemon.RequestPrincipal(r.Context())
	if q.Holder == "" {
		// How a peer describes this caller, on the leases it took through
		// this hub without a holder text.
		q.Holder = "remote " + principal(r, rt.m.cfg.Name) + " via hub " + rt.m.cfg.Name
	}
	query := url.Values{"scope": {"local"}, "mine": {"1"}, "holder": {q.Holder}}
	if q.Device != "" {
		query.Set("device", q.Device)
	}
	for _, res := range rt.m.fanoutLinks(r.Context(), links, "/v1/leases", query.Encode(), "", "", uncached) {
		var ls daemon.LeasesResult
		if res.err == nil {
			res.err = json.Unmarshal(res.body, &ls)
		}
		if res.err != nil {
			out.Unreachable = append(out.Unreachable, daemon.UnreachablePeer{Hub: res.hub, Error: res.err.Error()})
			continue
		}
		for _, l := range ls.Leases {
			if q.Keeps(l, p, res.hub) {
				out.Leases = append(out.Leases, l)
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Events

// events routes GET /v1/events: by its device's hub, or merged.
func (rt *router) events(w http.ResponseWriter, r *http.Request, fwd string, wide bool) {
	self := rt.m.cfg.Name
	q := r.URL.Query()
	if dev := q.Get("device"); dev != "" {
		local, hub := splitID(dev)
		if hub == "" && fwd == "" {
			// A bare id is the one mesh device that has it, as on the
			// device routes.
			target, e := rt.resolve(r, local)
			if e != nil {
				writeError(w, 0, e)
				return
			}
			hub = target
			if hub != self {
				q.Set("device", qualify(local, hub))
				r = withResolvedID(r.Clone(r.Context()), local)
				r.URL.RawQuery = q.Encode()
			}
		}
		if hub == "" || hub == self || fwd != "" {
			q.Set("device", local)
			r2 := r.Clone(r.Context())
			r2.URL.RawQuery = q.Encode()
			rt.serveLocal(w, r2)
			return
		}
		rt.forward(w, r, hub)
		return
	}
	if !wide {
		rt.serveLocal(w, r)
		return
	}
	rt.mergedEvents(w, r)
}

// pipeWriter is a ResponseWriter that streams into a pipe.
type pipeWriter struct {
	h http.Header
	w *io.PipeWriter
}

func (p *pipeWriter) Header() http.Header         { return p.h }
func (p *pipeWriter) WriteHeader(int)             {}
func (p *pipeWriter) Write(b []byte) (int, error) { return p.w.Write(b) }
func (p *pipeWriter) Flush()                      {}

// mergedEvents streams this hub's events and every linked peer's as one
// stream; each event names its device by qualified id. A peer is
// subscribed as soon as it is linked, and again when its stream ends while
// it is still linked (it restarted, or its link dropped and came back), so
// the stream follows the mesh for as long as the client holds it.
//
// Each hub numbers its own events, so the merged stream cannot be resumed:
// it carries no id: lines, and ?after= or Last-Event-ID is USAGE. A client
// that must not miss an event follows one device (?device=), or one hub
// (?scope=local), which resume as usual.
func (rt *router) mergedEvents(w http.ResponseWriter, r *http.Request) {
	if r.URL.Query().Get("after") != "" || r.Header.Get("Last-Event-ID") != "" {
		writeError(w, 0, daemon.Errorf(daemon.CodeUsage, "the merged event stream of a hub cannot be resumed (each hub numbers its own events); "+
			"resume one device's stream (?device=) or one hub's (?scope=local) instead"))
		return
	}
	flusher, ok := w.(http.Flusher)
	if !ok {
		http.Error(w, "streaming unsupported", http.StatusInternalServerError)
		return
	}
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	blocks := make(chan string, 64)
	pr, pw := io.Pipe()
	go func() {
		rt.serveLocal(&pipeWriter{h: http.Header{}, w: pw}, r.WithContext(ctx))
		_ = pw.Close()
	}()
	go func() {
		<-ctx.Done()
		_ = pr.Close()
	}()
	go sseBlocks(bufio.NewReader(pr), blocks, ctx.Done())
	go rt.followPeers(ctx, r, blocks)
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.WriteHeader(http.StatusOK)
	_, _ = fmt.Fprint(w, ": connected\n\n")
	flusher.Flush()
	keepalive := time.NewTicker(15 * time.Second)
	defer keepalive.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case b := <-blocks:
			if _, err := io.WriteString(w, withoutID(b)); err != nil {
				return
			}
			flusher.Flush()
		case <-keepalive.C:
			if _, err := fmt.Fprint(w, ": keepalive\n\n"); err != nil {
				return
			}
			flusher.Flush()
		}
	}
}

// followPeers keeps one event subscription open to every linked peer until
// ctx ends: a peer that links later is added, and one whose stream ends
// while it is linked is subscribed again (after BackoffMin, doubling up to
// BackoffMax while its streams end without an event).
func (rt *router) followPeers(ctx context.Context, r *http.Request, blocks chan<- string) {
	m := rt.m
	type ended struct {
		l   *Link
		got bool
	}
	subs := map[string]*Link{}
	backoff := map[string]time.Duration{}
	retryAt := map[string]time.Time{}
	done := make(chan ended)
	subscribe := func(l *Link) {
		subs[l.peer] = l
		go func() {
			got := rt.peerEvents(ctx, r, l, blocks)
			select {
			case done <- ended{l, got}:
			case <-ctx.Done():
			}
		}()
	}
	retry := time.NewTimer(time.Hour)
	defer retry.Stop()
	for {
		// Take the change channel before reading the links: a peer that
		// links after linked() closes this channel, so the loop wakes for it
		// (taken afterwards, that close would go to a channel never read).
		changed := m.changed()
		now := time.Now()
		next := time.Time{}
		for _, l := range m.linked() {
			if subs[l.peer] == l {
				continue
			}
			if at := retryAt[l.peer]; now.Before(at) {
				if next.IsZero() || at.Before(next) {
					next = at
				}
				continue
			}
			subscribe(l)
		}
		if f := m.afterLinked.Load(); f != nil {
			(*f)()
		}
		if !next.IsZero() {
			retry.Reset(next.Sub(now))
		}
		select {
		case <-ctx.Done():
			return
		case <-changed:
		case <-retry.C:
		case e := <-done:
			if subs[e.l.peer] == e.l {
				delete(subs, e.l.peer)
			}
			d := backoff[e.l.peer]
			switch {
			case e.got || d == 0:
				d = m.cfg.BackoffMin
			default:
				d = min(d*2, m.cfg.BackoffMax)
			}
			backoff[e.l.peer] = d
			retryAt[e.l.peer] = time.Now().Add(d)
		}
	}
}

// peerEvents copies one peer's event stream into blocks until it ends;
// it reports whether any event came through.
func (rt *router) peerEvents(ctx context.Context, r *http.Request, l *Link, blocks chan<- string) bool {
	q := r.URL.Query()
	q.Set("scope", "local")
	res, err := rt.m.exchange(ctx, l, Request{Method: http.MethodGet, Path: "/v1/events", Query: q.Encode(),
		Header: rt.m.peerHeaders(r.Header), Principal: principal(r, rt.m.cfg.Name), Caller: rt.m.callerOf(r.Context())}, true)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	if res.Status != http.StatusOK {
		return false
	}
	got := make(chan string)
	fin := make(chan struct{})
	go func() {
		sseBlocks(bufio.NewReader(res.Body), got, ctx.Done())
		close(fin)
	}()
	seen := false
	for {
		select {
		case b := <-got:
			if !strings.HasPrefix(strings.TrimSpace(b), ":") {
				seen = true
			}
			select {
			case blocks <- b:
			case <-ctx.Done():
				return seen
			}
		case <-fin:
			return seen
		case <-ctx.Done():
			return seen
		}
	}
}

// withoutID drops an SSE block's id: line: the merged stream interleaves
// hubs whose sequence numbers are unrelated, so it offers none to resume.
func withoutID(block string) string {
	if !strings.Contains(block, "id:") {
		return block
	}
	lines := strings.SplitAfter(block, "\n")
	out := lines[:0]
	for _, ln := range lines {
		if !strings.HasPrefix(ln, "id:") {
			out = append(out, ln)
		}
	}
	return strings.Join(out, "")
}

// ---------------------------------------------------------------------------
// Forwarding

// principal names the client this hub authenticated.
func principal(r *http.Request, self string) string {
	if r.RemoteAddr == "" || r.RemoteAddr == "@" {
		return "unix socket on hub " + self
	}
	return r.RemoteAddr
}

// relayWriteTimeout bounds each write of a relayed screen stream to its
// client: daemon.StreamWriteTimeout, shortened by tests.
var relayWriteTimeout = daemon.StreamWriteTimeout

// forward sends r to hub h and copies the answer back.
func (rt *router) forward(w http.ResponseWriter, r *http.Request, h string) {
	m := rt.m
	l, e := m.link(h)
	if e != nil {
		writeError(w, 0, e)
		return
	}
	rt.forwardOn(w, r, h, l)
}

// forwardOn uses the selected peer link for this dispatch.
func (rt *router) forwardOn(w http.ResponseWriter, r *http.Request, h string, l *Link) {
	m := rt.m
	req := Request{Method: r.Method, Path: r.URL.EscapedPath(), Query: r.URL.RawQuery, Header: m.peerHeaders(r.Header),
		Principal: principal(r, m.cfg.Name), Caller: m.callerOf(r.Context())}
	bulk := needsBulk(r)
	if isForwardConnect(req) {
		// A forward's stream: its body goes to the owner at once, with no
		// read-ahead (a device's first few hundred bytes must not wait for
		// more), beside the answer, on a bulk link; the answer starts at
		// once and is flushed after every read below. The read still
		// pending is ended before this handler returns.
		rc := http.NewResponseController(w)
		_ = rc.EnableFullDuplex()
		up := &upload{r: r.Body}
		defer up.stop(rc)
		req.Stream = up
		bulk = true
	} else if r.Body != nil && r.Body != http.NoBody && r.Method != http.MethodGet && r.Method != http.MethodHead {
		limit := int64(maxInlineBody + 1)
		attach := carriesAttach(r)
		if attach {
			limit = maxBody + 1
		}
		head, err := io.ReadAll(io.LimitReader(r.Body, limit))
		switch {
		case err != nil:
			writeError(w, 0, daemon.WrapErr(daemon.CodeUsage, err))
			return
		case isForwardCreate(r) && !l.forwardToDevice:
			// maestro-d: the owner's engine predates forwards toward the
			// device, and would make one toward the agent instead.
			if e := refuseToDevice(r, h, head); e != nil {
				writeError(w, 0, e)
				return
			}
			req.Body = head
		case attach:
			// The keys are taken out of a body of any size, so it is read
			// whole, never streamed on unread.
			if len(head) > maxBody {
				writeError(w, 0, daemon.Errorf(daemon.CodeUsage, "request body too large (over %d bytes): upload large init scripts, and name them as files", maxBody))
				return
			}
			body, e := dropAIKeys(head, path.Clean(r.URL.Path) == "/v1/reservations")
			if e != nil {
				writeError(w, 0, e)
				return
			}
			// The body as it goes on decides the link, not the client's.
			if bulk = len(body) > maxInlineBody; !bulk {
				req.Body = body
				break
			}
			// A MultiReader lets the body go once it is sent, not when the
			// attach has answered.
			req.Stream = io.MultiReader(bytes.NewReader(body))
		case len(head) <= maxInlineBody:
			req.Body = head
		default:
			// The owner may answer while the body still streams (a lease
			// that ended under a stalled upload): in full duplex that
			// answer does not wait for the client's body, and the read
			// still pending is ended before this handler returns.
			rc := http.NewResponseController(w)
			_ = rc.EnableFullDuplex()
			up := &upload{r: r.Body}
			defer up.stop(rc)
			req.Stream = io.MultiReader(bytes.NewReader(head), up)
			bulk = true
		}
	}
	res, err := m.exchange(r.Context(), l, req, bulk)
	if err != nil {
		if r.Context().Err() != nil {
			return
		}
		var refused *daemon.Error
		if errors.As(err, &refused) {
			writeError(w, 0, refused)
			return
		}
		writeError(w, 0, daemon.Errorf(daemon.CodePeerUnavailable, "hub %s: %v", h, err).WithDetails("hub", h))
		return
	}
	defer res.Body.Close()
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		m.cache.drop(h)
	}
	if daemon.CodeFromHeader(res.Header) == daemon.CodeDeviceNotFound {
		m.forgetResolved(r.Context(), h)
	}
	for k, v := range res.Header {
		if k == "Content-Length" && r.Method != http.MethodHead {
			continue
		}
		w.Header()[k] = v
	}
	answer := io.Reader(res.Body)
	if m.cfg.Cluster && r.Method != http.MethodHead && (res.Status == http.StatusBadRequest || res.Status == http.StatusNotFound) {
		answer = m.nameOwner(r, l, answer)
	}
	w.WriteHeader(res.Status)
	flusher, _ := w.(http.Flusher)
	if isForwardConnect(req) && flusher != nil {
		// A forward's stream may stay silent until its caller sends: the
		// answer starts now.
		flusher.Flush()
	}
	// A screen stream's writes each get the deadline the owner's stream
	// route gives its own (the owner's writes go to a link, which has
	// none). A client that stops reading then fails a write here instead
	// of holding it, and closing res.Body closes the bulk link, so the
	// owner's handler, waiting on the link's flow window, returns and
	// frees its lease. The deadline is cleared for the connection's next
	// request.
	stream := isScreenStream(req)
	rc := http.NewResponseController(w)
	if stream {
		defer func() { _ = rc.SetWriteDeadline(time.Time{}) }()
	}
	buf := make([]byte, 32<<10)
	for {
		n, err := answer.Read(buf)
		if n > 0 {
			if stream {
				if derr := rc.SetWriteDeadline(time.Now().Add(relayWriteTimeout)); derr != nil && !errors.Is(derr, http.ErrNotSupported) {
					return
				}
			}
			if _, werr := w.Write(buf[:n]); werr != nil {
				if stream {
					m.logf("relayed stream %s from %s ended: %v", req.Path, h, werr)
				}
				return
			}
			if flusher != nil {
				flusher.Flush()
			}
		}
		if err != nil {
			return
		}
	}
}

// nameOwner is a peer's 400 or 404 body as this hub relays it. A node on
// Mason 2.17 or earlier refuses a call it does not have without its version,
// so this hub adds it, with the node's name; every other body is unchanged.
// The version is the one the peer's hello gave, else the peer list's.
func (m *Mesh) nameOwner(r *http.Request, l *Link, body io.Reader) io.Reader {
	data, rest, whole := daemon.PeekRefusal(body)
	if !whole {
		return rest
	}
	return bytes.NewReader(daemon.RewriteRefusal(data, func(msg string) string {
		if named, _ := daemon.MissingCallNames(msg); named || !daemon.IsMissingCall(msg) {
			return msg
		}
		version := l.masonVersion
		if version == "" {
			m.mu.Lock()
			if p := m.peers[l.peer]; p != nil {
				version = p.version
			}
			m.mu.Unlock()
		}
		if version == "" {
			return msg
		}
		return msg + daemon.MissingCallNote("node "+l.peer, version, r.Header)
	}))
}

// upload is a client's request body that a relaying hub streams to the
// owner beside the answer. stop ends it as forward returns: net/http
// forbids reading the body after that, and a read the client stalled
// would hold the connection until it sends or goes.
type upload struct {
	r       io.Reader
	mu      sync.Mutex
	stopped bool
	reading chan struct{}
}

func (u *upload) Read(p []byte) (int, error) {
	u.mu.Lock()
	if u.stopped {
		u.mu.Unlock()
		return 0, errUploadStopped
	}
	done := make(chan struct{})
	u.reading = done
	u.mu.Unlock()
	defer close(done)
	return u.r.Read(p)
}

// errUploadStopped is a read of an upload after its exchange answered.
var errUploadStopped = errors.New("the upload's exchange has answered")

// uploadStopWait bounds how long stop waits for the pending read.
var uploadStopWait = time.Second

// stop refuses further reads and ends one still pending, with a read
// deadline on the client's connection.
func (u *upload) stop(rc *http.ResponseController) {
	u.mu.Lock()
	u.stopped = true
	done := u.reading
	u.mu.Unlock()
	if done == nil {
		return
	}
	select {
	case <-done:
		return
	default:
	}
	if err := rc.SetReadDeadline(time.Now()); err != nil {
		return
	}
	t := time.NewTimer(uploadStopWait)
	defer t.Stop()
	select {
	case <-done:
	case <-t.C:
	}
}

// carriesAttach reports whether r's body is an attach, or a lease or
// reservation, which can hold one: a body whose AI keys never leave this hub.
// A path the owner has no route for (a slash at its end) counts too, because
// the owner would have the body all the same.
func carriesAttach(r *http.Request) bool {
	if r.Method != http.MethodPost {
		return false
	}
	p := path.Clean(r.URL.Path)
	return path.Base(p) == "attach" || p == "/v1/leases" || p == "/v1/reservations"
}

// dropAIKeys removes a client's AI keys from an attach (the body's ai) or a
// lease that attaches (attach.ai) before the hub forwards it: the hub that
// owns the device answers AI checks with its own keys, and a client's keys
// never travel past the hub they were sent to. Every other value stays as the
// client wrote it, byte for byte. A body that is no JSON object, or whose
// attach is none, cannot be checked: it is USAGE, as at the owner. With
// reserve a top-level ai becomes null instead, for the owner to refuse:
// reservations take no field they do not know.
func dropAIKeys(body []byte, reserve bool) ([]byte, *daemon.Error) {
	if len(bytes.TrimSpace(body)) == 0 {
		return body, nil
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal(body, &top); err != nil {
		return nil, daemon.Errorf(daemon.CodeUsage, "invalid JSON body: %v", err)
	}
	for k, raw := range top {
		switch {
		case strings.EqualFold(k, "ai"):
			if reserve {
				top[k] = json.RawMessage("null")
			} else {
				delete(top, k)
			}
		case strings.EqualFold(k, "attach"):
			var attach map[string]json.RawMessage
			if err := json.Unmarshal(raw, &attach); err != nil {
				return nil, daemon.Errorf(daemon.CodeUsage, "invalid JSON body: attach: %v", err)
			}
			maps.DeleteFunc(attach, func(k string, _ json.RawMessage) bool { return strings.EqualFold(k, "ai") })
			if attach != nil {
				top[k] = joinObject(attach)
			}
		}
	}
	if top == nil {
		return body, nil // null
	}
	return joinObject(top), nil
}

// joinObject is obj as JSON, its keys sorted and its values as they are:
// json.Marshal would escape each <, > and & of an init script, and could take
// a body that fits the owner's limit past it.
func joinObject(obj map[string]json.RawMessage) []byte {
	size := 2
	for k, v := range obj {
		size += len(k) + len(v) + 4
	}
	out := append(make([]byte, 0, size), '{')
	for i, k := range slices.Sorted(maps.Keys(obj)) {
		if i > 0 {
			out = append(out, ',')
		}
		out = append(append(append(out, mustJSON(k)...), ':'), obj[k]...)
	}
	return append(out, '}')
}

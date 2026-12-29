package hub

// cluster.go: the cluster mode of Mason's engine. Its mesh starts with no
// listener and no peer: everything comes from SetCluster, which masond
// calls (PUT /v1/hub/cluster on the admin socket) with what the cluster's
// master pushed it: the cluster CA, this node's mesh certificate and key,
// the other members (name, address, Mason version, transport) and the
// revoked serials.
//
//   - Links run over mutual TLS 1.3 against the CA, on a listener of their
//     own (Config.MeshListen) that serves GET /v1/hub/link and nothing else.
//     A peer is named by its certificate's URI SAN mason-mesh:<name>, must
//     be in the current list and must not be revoked; the dialer also
//     requires the name it dialed.
//   - Each listed peer with an address is dialed through the transport its
//     via names (transport.go), and either side may dial: a dialer waits
//     while a live link to its peer exists in either direction, so a node
//     that can only dial out links once.
//   - A peer that leaves the list is forgotten at once; a revoked serial
//     closes its link at once; every link closes at the earlier of its two
//     certificates' notAfter.
//   - Versions: a peer of another Mason major version, or more than one
//     minor version away, is refused (MasonCompatible); the Maestro API
//     version, which may change in a minor release, is not compared.
//   - Every request a peer forwards carries its caller (Frame.Caller): the
//     principal the entry node verified. The forwarded router serves it
//     (ForwardedHandler), and the daemon's mesh kind makes it the request's
//     caller, so holders, ownership and shell rights hold across the mesh.

import (
	"context"
	"crypto"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// headerMasonVersion carries the dialing node's Mason version.
const headerMasonVersion = "X-Mason-Version"

// meshURIScheme is the scheme of a mesh certificate's URI SAN:
// mason-mesh:<name>.
const meshURIScheme = "mason-mesh"

// meshCurves are the key exchanges a mesh link offers: post-quantum hybrid
// first.
var meshCurves = []tls.CurveID{tls.X25519MLKEM768, tls.X25519}

// ClusterPeer is one member of the peer list masond pushes.
type ClusterPeer struct {
	// Name is the member's mesh name.
	Name string `json:"name"`
	// Addr is where the member's mesh listener is dialed,
	// https://host:port; empty when no member can dial it (it dials out).
	Addr string `json:"addr"`
	// Version is the member's Mason version.
	Version string `json:"version"`
	// Via names the transport it is dialed through (default direct).
	Via string `json:"via"`
}

// ClusterConfig is what SetCluster applies. The zero value clears the
// cluster.
type ClusterConfig struct {
	// CA is the cluster CA every mesh certificate chains to.
	CA *x509.Certificate
	// Certificate is this node's mesh certificate (Leaf set) and its key.
	Certificate tls.Certificate
	// Peers are the other members.
	Peers []ClusterPeer
	// Revoked are the revoked serials, as canonical text (SerialText).
	Revoked []string
}

// SerialText is a certificate serial's canonical text: the positive
// integer as lowercase hex with no leading zeros (big.Int.Text(16)).
func SerialText(c *x509.Certificate) string { return c.SerialNumber.Text(16) }

// MeshName is the node a mesh certificate names: its URI SAN
// mason-mesh:<name>, or "" when it has none.
func MeshName(c *x509.Certificate) string {
	for _, u := range c.URIs {
		if u.Scheme == meshURIScheme && u.Opaque != "" {
			return u.Opaque
		}
	}
	return ""
}

// CAFingerprint is sha256:<hex> of a CA certificate's DER.
func CAFingerprint(c *x509.Certificate) string {
	sum := sha256.Sum256(c.Raw)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// MasonCompatible reports whether a node running Mason local links with a
// peer running peer: both read as major.minor.patch (a pre-release or
// build suffix is ignored), the majors are equal and the minors differ by
// at most one. Otherwise reason says why.
func MasonCompatible(local, peer string) (ok bool, reason string) {
	lmaj, lmin, lok := masonVersion(local)
	if !lok {
		return false, "unreadable version " + strconv.Quote(local)
	}
	pmaj, pmin, pok := masonVersion(peer)
	if !pok {
		return false, "unreadable version " + strconv.Quote(peer)
	}
	if lmaj != pmaj {
		return false, "another major version"
	}
	if d := lmin - pmin; d > 1 || d < -1 {
		return false, "more than one minor version apart"
	}
	return true, ""
}

func masonVersion(v string) (major, minor int, ok bool) {
	if i := strings.IndexAny(v, "-+"); i >= 0 {
		v = v[:i]
	}
	parts := strings.Split(v, ".")
	if len(parts) != 3 {
		return 0, 0, false
	}
	var n [3]int
	for i, p := range parts {
		x, err := strconv.Atoi(p)
		if err != nil || x < 0 || p == "" {
			return 0, 0, false
		}
		n[i] = x
	}
	return n[0], n[1], true
}

// versionRefusal is the HUB_VERSION a node answers a peer it does not link
// with.
func versionRefusal(peer, peerVersion, localVersion, reason string) *daemon.Error {
	return daemon.Errorf(daemon.CodeHubVersion, "node %s runs Mason %s; this node runs %s (%s)", peer, peerVersion, localVersion, reason).
		WithDetails("hub", peer)
}

// clusterState is the applied cluster: immutable once made.
type clusterState struct {
	ca          *x509.Certificate
	pool        *x509.CertPool
	fingerprint string
	cert        *tls.Certificate
	peers       map[string]ClusterPeer
	revoked     map[string]bool
	revokedList []string
}

// clusterDialer keeps one listed peer linked.
type clusterDialer struct {
	name string
	wake chan struct{}
	stop chan struct{}
	once sync.Once
	// Guarded by Mesh.mu.
	peer    ClusterPeer
	refused *daemon.Error
	lastErr string
}

func (d *clusterDialer) halt() { d.once.Do(func() { close(d.stop) }) }

// poke wakes the dialer and resets its backoff.
func (d *clusterDialer) poke() {
	select {
	case d.wake <- struct{}{}:
	default:
	}
}

// clusterNow is the applied cluster, or nil.
func (m *Mesh) clusterNow() *clusterState {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.cl
}

// ownExpiry says when this node's certificate expired ("" while it holds).
func (st *clusterState) ownExpiry(now time.Time) string {
	if st == nil || st.cert == nil || st.cert.Leaf == nil {
		return ""
	}
	if na := st.cert.Leaf.NotAfter; now.After(na) {
		return "mesh certificate expired at " + na.UTC().Format(time.RFC3339)
	}
	return ""
}

// checkCluster refuses a config that cannot be applied, naming why.
func (m *Mesh) checkCluster(c ClusterConfig, now time.Time) *daemon.Error {
	usage := func(format string, args ...any) *daemon.Error {
		return daemon.Errorf(daemon.CodeUsage, format, args...)
	}
	if m.cfg.MasonVersion == "" {
		return usage("this engine was started without --mason-version: it cannot join a cluster mesh")
	}
	if m.cfg.MeshListen == "" {
		return usage("this engine was started without --mesh-listen: it cannot join a cluster mesh")
	}
	if len(c.Certificate.Certificate) == 0 || c.Certificate.PrivateKey == nil {
		return usage("the cluster has no certificate and key")
	}
	leaf := c.Certificate.Leaf
	if leaf == nil {
		var err error
		if leaf, err = x509.ParseCertificate(c.Certificate.Certificate[0]); err != nil {
			return usage("the mesh certificate: %v", err)
		}
	}
	signer, ok := c.Certificate.PrivateKey.(crypto.Signer)
	pub, pubOK := leaf.PublicKey.(interface{ Equal(crypto.PublicKey) bool })
	if !ok || !pubOK || !pub.Equal(signer.Public()) {
		return usage("the key does not match the mesh certificate")
	}
	if name := MeshName(leaf); name != m.cfg.Name {
		return usage("the mesh certificate names node %q; this engine is %q", name, m.cfg.Name)
	}
	if now.After(leaf.NotAfter) {
		return usage("the mesh certificate expired at %s", leaf.NotAfter.UTC().Format(time.RFC3339))
	}
	pool := x509.NewCertPool()
	pool.AddCert(c.CA)
	for _, usage := range []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth} {
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: pool, CurrentTime: now, KeyUsages: []x509.ExtKeyUsage{usage}}); err != nil {
			return daemon.Errorf(daemon.CodeUsage, "the mesh certificate does not chain to the cluster CA for both usages: %v", err)
		}
	}
	seen := map[string]bool{}
	for _, p := range c.Peers {
		switch {
		case !ValidName(p.Name):
			return usage("peer name %q: a mesh name is 1-32 of a-z, 0-9 and -", p.Name)
		case p.Name == m.cfg.Name:
			return usage("peer %q is this node itself", p.Name)
		case seen[p.Name]:
			return usage("peer %q is listed twice", p.Name)
		}
		seen[p.Name] = true
		// A peer whose address does not parse is listed but not dialed
		// (notDialed): refusing the whole list over it would leave every
		// other peer, renewal and revocation unapplied.
	}
	return nil
}

// SetCluster applies the cluster masond pushed: it binds the mesh listener
// (once), then sets the CA, this node's certificate, the peer list and the
// revoked serials, dials the listed peers it can reach, forgets the peers
// that left, and closes every link whose peer left or whose serial is
// revoked. A config it refuses changes nothing. The zero config clears the
// cluster: every link closes and the listener stops.
func (m *Mesh) SetCluster(c ClusterConfig) *daemon.Error {
	if !m.cfg.Cluster {
		return daemon.Errorf(daemon.CodeUsage, "hub %s is not in cluster mode", m.cfg.Name)
	}
	if c.CA == nil {
		m.clearCluster()
		return nil
	}
	if c.Certificate.Leaf == nil && len(c.Certificate.Certificate) > 0 {
		if leaf, err := x509.ParseCertificate(c.Certificate.Certificate[0]); err == nil {
			c.Certificate.Leaf = leaf
		}
	}
	if e := m.checkCluster(c, time.Now()); e != nil {
		return e
	}
	if e := m.bindMesh(); e != nil {
		m.mu.Lock()
		m.clusterErr = e.Message
		m.mu.Unlock()
		m.logf("cluster refused: %s", e.Message)
		return e
	}
	m.applyCluster(c)
	return nil
}

// bindMesh binds the mesh listener unless it is bound.
func (m *Mesh) bindMesh() *daemon.Error {
	m.lnMu.Lock()
	defer m.lnMu.Unlock()
	if m.meshSrv != nil {
		return nil
	}
	ln, err := net.Listen("tcp", m.cfg.MeshListen)
	if err != nil {
		return daemon.Errorf(daemon.CodeHubRunning, "mesh listener %s: %s", m.cfg.MeshListen, systemError(err))
	}
	srv := &http.Server{Handler: m.meshHandler(), ReadHeaderTimeout: m.cfg.DialTimeout,
		ErrorLog: log.New(logWriter{m}, "mesh listener: ", 0)}
	m.meshSrv, m.meshAddr = srv, ln.Addr().String()
	tl := tls.NewListener(ln, m.serverTLS())
	go func() { _ = srv.Serve(tl) }()
	m.logf("mesh listener on %s", m.meshAddr)
	return nil
}

// systemError is the system's part of a listen error ("address already in
// use"), without the operation and address Go prefixes.
func systemError(err error) string {
	var op *net.OpError
	if errors.As(err, &op) && op.Err != nil {
		return op.Err.Error()
	}
	return err.Error()
}

// logWriter sends the mesh listener's server log lines (TLS handshake
// refusals, with the peer's address and the reason) to the mesh log.
type logWriter struct{ m *Mesh }

func (w logWriter) Write(p []byte) (int, error) {
	w.m.logf("%s", strings.TrimRight(string(p), "\n"))
	return len(p), nil
}

// unbindMesh stops the mesh listener.
func (m *Mesh) unbindMesh() {
	m.lnMu.Lock()
	srv := m.meshSrv
	m.meshSrv, m.meshAddr = nil, ""
	m.lnMu.Unlock()
	if srv != nil {
		_ = srv.Close()
	}
}

// meshListenAddr is the bound mesh listener ("" when none).
func (m *Mesh) meshListenAddr() string {
	m.lnMu.Lock()
	defer m.lnMu.Unlock()
	return m.meshAddr
}

// applyCluster makes c the cluster. c has passed checkCluster.
func (m *Mesh) applyCluster(c ClusterConfig) {
	cert := c.Certificate
	st := &clusterState{ca: c.CA, pool: x509.NewCertPool(), fingerprint: CAFingerprint(c.CA), cert: &cert,
		peers: map[string]ClusterPeer{}, revoked: map[string]bool{}, revokedList: []string{}}
	st.pool.AddCert(c.CA)
	for _, p := range c.Peers {
		if p.Via == "" {
			p.Via = ViaDirect
		}
		st.peers[p.Name] = p
	}
	for _, s := range c.Revoked {
		s = canonicalSerial(s)
		if s != "" && !st.revoked[s] {
			st.revoked[s] = true
			st.revokedList = append(st.revokedList, s)
		}
	}
	sort.Strings(st.revokedList)

	type ending struct {
		l      *Link
		reason string
	}
	var ends []ending
	var dropped []string
	var moved []*Link
	var rearm []*Link
	m.mu.Lock()
	old := m.cl
	m.cl, m.clusterErr = st, ""
	newCA := old != nil && old.fingerprint != st.fingerprint
	renewed := old != nil && !newCA && !old.cert.Leaf.NotAfter.Equal(cert.Leaf.NotAfter)
	for name, p := range m.peers {
		if _, listed := st.peers[name]; listed {
			continue
		}
		if p.link != nil && p.link.alive() {
			ends = append(ends, ending{p.link, "node " + name + " left the mesh"})
		}
		delete(m.peers, name)
		dropped = append(dropped, name)
	}
	for name, d := range m.cdialers {
		if _, listed := st.peers[name]; !listed {
			d.halt()
			delete(m.cdialers, name)
		}
	}
	for name, cp := range st.peers {
		p := m.peers[name]
		if p == nil {
			p = &peerState{name: name}
			m.peers[name] = p
		}
		changed := p.addr != cp.Addr || p.via != cp.Via
		p.addr, p.via, p.version = cp.Addr, cp.Via, cp.Version
		if l := p.link; l != nil && l.alive() {
			switch {
			case newCA:
				ends = append(ends, ending{l, "the cluster CA changed"})
			case l.peerCert != nil && st.revoked[SerialText(l.peerCert)]:
				ends = append(ends, ending{l, "certificate revoked"})
			case changed:
				moved = append(moved, l)
				if renewed {
					rearm = append(rearm, l)
				}
			case renewed:
				rearm = append(rearm, l)
			}
		}
		m.syncDialerLocked(cp)
	}
	m.signalLocked()
	m.mu.Unlock()
	for _, e := range ends {
		e.l.close(websocket.StatusPolicyViolation, e.reason)
	}
	for _, l := range rearm {
		m.armExpiry(l)
	}
	for _, name := range dropped {
		m.cache.drop(name)
		m.logf("node %s left the peer list", name)
	}
	if len(dropped) > 0 {
		m.forgetPeerIDs()
	}
	for _, l := range moved {
		m.mu.Lock()
		addr := ""
		if p := m.peers[l.peer]; p != nil {
			addr = p.addr
		}
		m.mu.Unlock()
		l.setAddress(addr)
		l.dialable.Store(false)
		if addr != "" {
			go m.probeBulk(l)
		}
	}
	m.logf("cluster: %d peers, %d revoked serials, certificate %s until %s", len(st.peers), len(st.revokedList),
		SerialText(cert.Leaf), cert.Leaf.NotAfter.UTC().Format(time.RFC3339))
}

// canonicalSerial is a serial's canonical text from any hex spelling.
func canonicalSerial(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	s = strings.TrimLeft(s, "0")
	if s == "" {
		return ""
	}
	return s
}

// notDialed reports why this node does not dial a listed peer ("" when it
// does). An incompatible version is named first: such a peer never links,
// whichever side dials.
func (m *Mesh) notDialed(cp ClusterPeer) string {
	if ok, reason := MasonCompatible(m.cfg.MasonVersion, cp.Version); !ok {
		return "refused: " + reason
	}
	if cp.Addr == "" {
		return "no address: it links by dialing this node"
	}
	if _, err := addrHostPort(cp.Addr); err != nil {
		return "bad address: " + err.Error() + "; it links by dialing this node"
	}
	if m.transports[cp.Via] == nil {
		return "no transport " + cp.Via + " on this node"
	}
	return ""
}

// downReasonLocked is why a known peer is not linked, for a merged
// listing's unreachable entry: a cluster peer's version refusal, by this
// node or by the peer, else the link's last reason. m.mu is held.
func (m *Mesh) downReasonLocked(p *peerState) string {
	if m.cfg.Cluster {
		why := m.notDialed(ClusterPeer{Name: p.name, Addr: p.addr, Version: p.version, Via: p.via})
		if strings.HasPrefix(why, "refused: ") {
			return why
		}
		if d := m.cdialers[p.name]; d != nil && d.refused != nil {
			return "refused: " + d.refused.Message
		}
	}
	return "link down: " + orUnknown(p.reason)
}

// syncDialerLocked keeps one dialer for cp when this node dials it, and
// none otherwise; a kept dialer gets the new entry and is woken with its
// backoff reset. A new version lifts a HUB_VERSION refusal. m.mu is held.
func (m *Mesh) syncDialerLocked(cp ClusterPeer) {
	d := m.cdialers[cp.Name]
	if m.notDialed(cp) != "" {
		if d != nil {
			d.halt()
			delete(m.cdialers, cp.Name)
		}
		return
	}
	if d == nil {
		d = &clusterDialer{name: cp.Name, wake: make(chan struct{}, 1), stop: make(chan struct{}), peer: cp}
		m.cdialers[cp.Name] = d
		go m.runClusterDialer(d)
		return
	}
	if d.peer.Version != cp.Version {
		d.refused = nil
	}
	d.peer = cp
	d.poke()
}

// clearCluster ends the cluster: every link closes, every peer and dialer
// goes, and the listener stops.
func (m *Mesh) clearCluster() {
	m.mu.Lock()
	var links []*Link
	for name, p := range m.peers {
		if p.link != nil {
			links = append(links, p.link)
		}
		delete(m.peers, name)
	}
	for name, d := range m.cdialers {
		d.halt()
		delete(m.cdialers, name)
	}
	m.cl, m.clusterErr = nil, ""
	m.signalLocked()
	m.mu.Unlock()
	for _, l := range links {
		l.close(websocket.StatusPolicyViolation, "the cluster was cleared")
	}
	m.cache.dropAll()
	m.forgetPeerIDs()
	m.unbindMesh()
	m.logf("cluster cleared")
}

// currentCert is this node's mesh certificate, read at each handshake so a
// renewal needs no restart.
func (m *Mesh) currentCert() (*tls.Certificate, error) {
	st := m.clusterNow()
	if st == nil {
		return nil, errors.New("this node has no cluster")
	}
	return st.cert, nil
}

// serverTLS is the mesh listener's TLS: 1.3 only, a client certificate
// required and verified against the current CA, then checked by
// verifyPeer.
func (m *Mesh) serverTLS() *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS13, MaxVersion: tls.VersionTLS13, CurvePreferences: meshCurves,
		GetConfigForClient: func(*tls.ClientHelloInfo) (*tls.Config, error) {
			st := m.clusterNow()
			if st == nil {
				return nil, errors.New("this node has no cluster")
			}
			return &tls.Config{
				MinVersion: tls.VersionTLS13, MaxVersion: tls.VersionTLS13, CurvePreferences: meshCurves,
				ClientAuth: tls.RequireAndVerifyClientCert, ClientCAs: st.pool,
				GetCertificate: func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return m.currentCert() },
				VerifyConnection: func(cs tls.ConnectionState) error {
					_, err := m.verifyPeer(cs, "", true)
					return err
				},
			}, nil
		},
	}
}

// clientTLS is a dial's TLS to the node named expect: 1.3 only, this
// node's certificate, the server's checked by verifyPeer. The peer's
// verified certificate is stored in *peer.
func (m *Mesh) clientTLS(expect string, peer **x509.Certificate) *tls.Config {
	return &tls.Config{
		MinVersion: tls.VersionTLS13, MaxVersion: tls.VersionTLS13, CurvePreferences: meshCurves,
		// The name is checked by verifyPeer against the URI SAN; there is
		// no DNS name to check.
		InsecureSkipVerify:   true, //nolint:gosec // verifyPeer verifies the chain, the name and the serial.
		GetClientCertificate: func(*tls.CertificateRequestInfo) (*tls.Certificate, error) { return m.currentCert() },
		VerifyConnection: func(cs tls.ConnectionState) error {
			leaf, err := m.verifyPeer(cs, expect, false)
			if err == nil {
				*peer = leaf
			}
			return err
		},
	}
}

// verifyPeer checks the other side of a mesh handshake: its chain against
// the CA with the right extended key usage (the server's own check did that
// for a client certificate), its name, its serial, and its place in the
// peer list; a dialer also requires the node it dialed. This node's own
// expired certificate refuses every handshake.
func (m *Mesh) verifyPeer(cs tls.ConnectionState, expect string, server bool) (*x509.Certificate, error) {
	st := m.clusterNow()
	if st == nil {
		return nil, errors.New("this node has no cluster")
	}
	now := time.Now()
	if exp := st.ownExpiry(now); exp != "" {
		return nil, errors.New("this node's " + exp)
	}
	if len(cs.PeerCertificates) == 0 {
		return nil, errors.New("no certificate")
	}
	leaf := cs.PeerCertificates[0]
	if !server {
		inter := x509.NewCertPool()
		for _, c := range cs.PeerCertificates[1:] {
			inter.AddCert(c)
		}
		if _, err := leaf.Verify(x509.VerifyOptions{Roots: st.pool, Intermediates: inter, CurrentTime: now,
			KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}); err != nil {
			return nil, fmt.Errorf("the peer's certificate: %w", err)
		}
	}
	name := MeshName(leaf)
	switch {
	case name == "":
		return nil, errors.New("the certificate names no mesh node")
	case st.revoked[SerialText(leaf)]:
		return nil, fmt.Errorf("certificate revoked: serial %s of node %s", SerialText(leaf), name)
	case expect != "" && name != expect:
		return nil, fmt.Errorf("node %s answered where node %s was dialed", name, expect)
	}
	if _, listed := st.peers[name]; !listed {
		return nil, fmt.Errorf("node %s is not in the peer list", name)
	}
	return leaf, nil
}

// meshHandler is what the mesh listener serves: peer links only.
func (m *Mesh) meshHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/hub/link" || r.Method != http.MethodGet {
			writeError(w, http.StatusNotFound, daemon.Errorf(daemon.CodeUsage, "the mesh listener serves only GET /v1/hub/link"))
			return
		}
		m.acceptClusterLink(w, r)
	})
}

// acceptClusterLink serves a cluster peer's control or bulk link on the
// mesh listener, after the handshake verified its certificate.
func (m *Mesh) acceptClusterLink(w http.ResponseWriter, r *http.Request) {
	if r.TLS == nil || len(r.TLS.PeerCertificates) == 0 {
		writeError(w, http.StatusUnauthorized, daemon.Errorf(daemon.CodeUsage, "a mesh link needs a client certificate"))
		return
	}
	leaf := r.TLS.PeerCertificates[0]
	name := MeshName(leaf)
	refuse := func(e *daemon.Error) {
		m.logf("refused a mesh link from %s (%s): %s", name, r.RemoteAddr, e.Message)
		writeError(w, 0, e)
	}
	if h := r.Header.Get(headerHub); h != name {
		refuse(daemon.Errorf(daemon.CodeUsage, "%s %q is not the certificate's node %q", headerHub, h, name))
		return
	}
	m.mu.Lock()
	var cp ClusterPeer
	listed := false
	if m.cl != nil {
		cp, listed = m.cl.peers[name]
	}
	m.mu.Unlock()
	if !listed {
		refuse(daemon.Errorf(daemon.CodeUsage, "node %s is not in the peer list", name))
		return
	}
	v := r.Header.Get(headerMasonVersion)
	if ok, reason := MasonCompatible(m.cfg.MasonVersion, v); !ok {
		refuse(versionRefusal(name, v, m.cfg.MasonVersion, reason))
		return
	}
	if m.ctx.Err() != nil {
		writeError(w, http.StatusServiceUnavailable, daemon.Errorf(daemon.CodePeerUnavailable, "hub %s is stopping", m.cfg.Name).
			WithDetails("hub", m.cfg.Name))
		return
	}
	bulk := r.URL.Query().Get("bulk") == "1"
	var ctl <-chan struct{}
	if bulk {
		// A bulk link is never registered: only its control link's closing
		// closes it (startBulk). One with no live control link to close
		// with is refused, or a node about to be removed could keep it
		// serving after its serial is revoked. An honest node opens one
		// only beside its control link (bulk.go).
		if ctl = m.awaitControl(r.Context(), name); ctl == nil {
			refuse(daemon.Errorf(daemon.CodePeerUnavailable, "node %s has no control link to this node, which a bulk link needs", name).
				WithDetails("hub", name))
			return
		}
	} else if e := m.checkName(name, r.Header.Get(headerHubInstance), cp.Addr); e != nil {
		refuse(e)
		return
	}
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		m.logf("accept %s: %v", name, err)
		return
	}
	l := newLink(m, conn, false, bulk)
	l.peer, l.addr, l.peerCert = name, cp.Addr, leaf
	if bulk {
		startBulk(l, ctl)
		<-l.closed
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), m.cfg.DialTimeout)
	defer cancel()
	if err := m.writeHello(l); err != nil {
		l.close(websocket.StatusInternalError, "hello failed")
		return
	}
	f, err := readHello(ctx, conn)
	if err != nil || f.Name != name {
		l.close(websocket.StatusProtocolError, "bad hello")
		return
	}
	l.instance, l.cloud, l.machine = f.Instance, f.Cloud, f.Machine
	l.forward, l.forwardToDevice = f.Forward, f.ForwardToDevice
	// The link is registered before any of its frames is read: a peer
	// that left the list, or whose serial was revoked, while its hello was
	// pending is refused and closed, and nothing it sent is served.
	ok, e := m.registerLink(l)
	if e != nil {
		m.logf("refused a mesh link from %s (%s): %s", name, r.RemoteAddr, e.Message)
		l.close(websocket.StatusPolicyViolation, e.Message)
		return
	}
	if !ok {
		// A duplicate, or this node is stopping: registerLink closed it.
		return
	}
	startControl(l)
	<-l.closed
}

// startControl starts a registered control link's read and ping loops. A
// cluster link's start waits for its registration, so a link refused there
// never serves a frame.
func startControl(l *Link) {
	go l.readLoop()
	go l.pingLoop(l.m.cfg.PingEvery, l.m.cfg.PingTimeout, l.m.cfg.MissedPongs)
}

// listedPeer is the current list's entry for name.
func (m *Mesh) listedPeer(name string) (ClusterPeer, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.cl == nil {
		return ClusterPeer{}, false
	}
	cp, ok := m.cl.peers[name]
	return cp, ok
}

// dialCluster opens a link to a listed peer through its transport: a
// control link (with hello; the caller starts its loops once it is
// registered, startControl) or a bulk one.
func (m *Mesh) dialCluster(cp ClusterPeer, bulk bool) (*Link, error) {
	t := m.transport(cp.Via)
	if t == nil {
		return nil, fmt.Errorf("no transport %s on this node", cp.Via)
	}
	var leaf *x509.Certificate
	tlsCfg := m.clientTLS(cp.Name, &leaf)
	host := cp.Name
	if hp, err := addrHostPort(cp.Addr); err == nil {
		host = hp
	}
	hc := &http.Client{Transport: &http.Transport{
		DialTLSContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			conn, err := t.DialContext(ctx, cp)
			if err != nil {
				return nil, err
			}
			tc := tls.Client(conn, tlsCfg)
			if err := tc.HandshakeContext(ctx); err != nil {
				_ = conn.Close()
				return nil, err
			}
			return tc, nil
		},
	}}
	defer hc.CloseIdleConnections()
	ctx, cancel := context.WithTimeout(m.ctx, m.cfg.DialTimeout)
	defer cancel()
	// http.Transport hands the request's context to DialTLSContext: a
	// transport that names the kind of link (Relay) reads it there.
	ctx = withBulkDial(ctx, bulk)
	h := http.Header{}
	h.Set(headerHub, m.cfg.Name)
	h.Set(headerHubInstance, m.instance)
	h.Set(headerMasonVersion, m.cfg.MasonVersion)
	h.Set("X-Maestro-Api-Version", m.apiVersion)
	// url.URL spells an IPv6 zone in the host as %25 (RFC 6874).
	u := url.URL{Scheme: "wss", Host: host, Path: "/v1/hub/link"}
	if bulk {
		u.RawQuery = "bulk=1"
	}
	conn, resp, err := websocket.Dial(ctx, u.String(), &websocket.DialOptions{HTTPHeader: h, HTTPClient: hc})
	if err != nil {
		if resp != nil && resp.StatusCode != http.StatusSwitchingProtocols {
			return nil, refusalFrom(resp)
		}
		return nil, err
	}
	l := newLink(m, conn, true, bulk)
	l.addr, l.peer, l.peerCert = cp.Addr, cp.Name, leaf
	if bulk {
		// Its read loop starts once it is tied to its control link
		// (startBulk).
		return l, nil
	}
	if err := m.writeHello(l); err != nil {
		l.close(websocket.StatusInternalError, "hello failed")
		return nil, err
	}
	helloCtx, helloCancel := context.WithTimeout(context.Background(), m.cfg.DialTimeout)
	defer helloCancel()
	f, err := readHello(helloCtx, conn)
	if err != nil {
		l.close(websocket.StatusProtocolError, "no hello")
		return nil, err
	}
	if f.Name != cp.Name {
		l.close(websocket.StatusPolicyViolation, "not the node expected")
		return nil, fmt.Errorf("node %s answered where node %s was dialed", f.Name, cp.Name)
	}
	if ok, reason := MasonCompatible(m.cfg.MasonVersion, f.MasonVersion); !ok {
		l.close(websocket.StatusPolicyViolation, "Mason version")
		return nil, versionRefusal(f.Name, f.MasonVersion, m.cfg.MasonVersion, reason)
	}
	l.instance, l.cloud, l.machine = f.Instance, f.Cloud, f.Machine
	l.forward, l.forwardToDevice = f.Forward, f.ForwardToDevice
	l.dialable.Store(true)
	// Its loops start once it is registered (startControl).
	return l, nil
}

// runClusterDialer keeps one listed peer linked until it leaves the list:
// it waits while a live link to the peer exists (either direction), and
// otherwise dials with backoff (BackoffMin doubling to BackoffMax). Every
// failed dial is retried, a refused handshake included: from the dialing
// side a refusal can be transient (the peer has not got this node in its
// list yet, or holds an expired certificate it has since renewed). Only a
// HUB_VERSION answer stops it, until SetCluster lists the peer with
// another version. A repeated failure is logged once, until it changes.
//
// Both sides of a pair dial when a push lists them, and of two links the
// one the lower name dialed is kept: the other closes, with any exchange
// already on it. So the higher name waits BackoffMin before its first
// dial, and then dials only when the lower name's link has not come (it
// cannot reach this node).
func (m *Mesh) runClusterDialer(d *clusterDialer) {
	backoff := m.cfg.BackoffMin
	logged := ""
	deferFirst := m.cfg.Name > d.name
	wait := func(dur time.Duration) bool {
		t := time.NewTimer(dur)
		defer t.Stop()
		select {
		case <-t.C:
			return true
		case <-d.wake:
			backoff = m.cfg.BackoffMin
			return true
		case <-d.stop:
			return false
		case <-m.ctx.Done():
			return false
		}
	}
	for {
		select {
		case <-d.stop:
			return
		case <-m.ctx.Done():
			return
		default:
		}
		if ch := m.linkedWait(d.name); ch != nil {
			select {
			case <-ch:
			case <-d.stop:
				return
			case <-m.ctx.Done():
				return
			}
			if !wait(m.cfg.BackoffMin) {
				return
			}
			continue
		}
		m.mu.Lock()
		cp, refused := d.peer, d.refused
		st := m.cl
		m.mu.Unlock()
		if refused != nil {
			select {
			case <-d.wake:
			case <-d.stop:
				return
			case <-m.ctx.Done():
				return
			}
			continue
		}
		if exp := st.ownExpiry(time.Now()); exp != "" {
			m.setDialErr(d, exp)
			if !wait(m.cfg.BackoffMax) {
				return
			}
			continue
		}
		if deferFirst {
			deferFirst = false
			if !wait(m.cfg.BackoffMin) {
				return
			}
			continue
		}
		l, err := m.dialCluster(cp, false)
		if err == nil {
			ok, e := m.registerLink(l)
			if e == nil {
				backoff, logged = m.cfg.BackoffMin, ""
				m.setDialErr(d, "")
				if ok {
					startControl(l)
					select {
					case <-l.closed:
					case <-d.stop:
						return
					case <-m.ctx.Done():
						return
					}
					if !wait(m.cfg.BackoffMin) {
						return
					}
				}
				continue
			}
			l.close(websocket.StatusPolicyViolation, e.Message)
			err = e
		}
		var de *daemon.Error
		if errors.As(err, &de) && de.Code == daemon.CodeHubVersion {
			m.mu.Lock()
			d.refused, d.lastErr = de, ""
			m.mu.Unlock()
			m.logf("node %s at %s refused this node: %s; not dialing it again until its version changes", cp.Name, cp.Addr, de.Message)
			continue
		}
		msg := err.Error()
		m.setDialErr(d, msg)
		if msg != logged {
			m.logf("dial %s at %s: %s (retrying with backoff)", cp.Name, cp.Addr, msg)
			logged = msg
		}
		if !wait(backoff) {
			return
		}
		backoff = min(backoff*2, m.cfg.BackoffMax)
	}
}

func (m *Mesh) setDialErr(d *clusterDialer, msg string) {
	m.mu.Lock()
	d.lastErr = msg
	m.mu.Unlock()
}

// armExpiry (re)arms a cluster link's close at this node's own mesh
// certificate's notAfter. The peer arms the same for its own certificate,
// so a link still closes when either side's certificate lapses; a renewal
// pushed before then re-arms the timer (applyCluster) and the link stays
// up. Once closed, the dialer redials, and links again only once both sides
// hold a current certificate.
func (m *Mesh) armExpiry(l *Link) {
	st := m.clusterNow()
	if st == nil || st.cert == nil || st.cert.Leaf == nil {
		return
	}
	at := st.cert.Leaf.NotAfter
	l.mu.Lock()
	first := l.expiry == nil
	if !first {
		l.expiry.Stop()
	}
	l.expiry = time.AfterFunc(time.Until(at), func() {
		if !l.alive() {
			return
		}
		m.logf("link %s: a mesh certificate expired at %s", l.peer, at.UTC().Format(time.RFC3339))
		l.close(websocket.StatusPolicyViolation, "mesh certificate expired")
	})
	l.mu.Unlock()
	if first {
		go func() {
			<-l.closed
			l.mu.Lock()
			l.expiry.Stop()
			l.mu.Unlock()
		}()
	}
}

// clusterLinkAllowed refuses to register a cluster link whose peer left the
// list or whose serial was revoked while its handshake ran. m.mu is held.
func (m *Mesh) clusterLinkAllowedLocked(l *Link) *daemon.Error {
	if m.cl == nil {
		return daemon.Errorf(daemon.CodeUsage, "this node has no cluster")
	}
	if _, listed := m.cl.peers[l.peer]; !listed {
		return daemon.Errorf(daemon.CodeUsage, "node %s is not in the peer list", l.peer)
	}
	if l.peerCert != nil && m.cl.revoked[SerialText(l.peerCert)] {
		return daemon.Errorf(daemon.CodeUsage, "certificate revoked: serial %s of node %s", SerialText(l.peerCert), l.peer)
	}
	return nil
}

// clusterStatus is GET /v1/hub's cluster.
func (m *Mesh) clusterStatus() *daemon.HubCluster {
	out := &daemon.HubCluster{Listen: m.meshListenAddr(), Revoked: []string{}}
	m.mu.Lock()
	st, errText := m.cl, m.clusterErr
	m.mu.Unlock()
	if st != nil {
		out.CAFingerprint = st.fingerprint
		out.Certificate = &daemon.HubClusterCertificate{Serial: SerialText(st.cert.Leaf), NotAfter: st.cert.Leaf.NotAfter.UTC().Format(time.RFC3339)}
		out.Revoked = append(out.Revoked, st.revokedList...)
		if exp := st.ownExpiry(time.Now()); exp != "" && errText == "" {
			errText = exp
		}
	}
	out.Error = errText
	return out
}

// clusterPeerStatus fills a cluster peer's status: its listed version and
// transport, its certificate's notAfter on a live link, and why it is not
// linked. m.mu is held.
func (m *Mesh) clusterPeerStatusLocked(p *peerState, hp *daemon.HubPeer) {
	hp.Via, hp.Version = p.via, p.version
	if p.link != nil && p.link.alive() {
		if p.link.peerCert != nil {
			hp.CertificateNotAfter = p.link.peerCert.NotAfter.UTC().Format(time.RFC3339)
		}
		return
	}
	if hp.State == "down" && p.since.IsZero() {
		hp.State = "connecting"
	}
	cp := ClusterPeer{Name: p.name, Addr: p.addr, Version: p.version, Via: p.via}
	if why := m.notDialed(cp); why != "" {
		if strings.HasPrefix(why, "refused: ") {
			hp.State = "refused"
		}
		if hp.Error == "" || hp.State == "refused" || strings.HasPrefix(why, "no transport") || strings.HasPrefix(why, "bad address") {
			hp.Error = why
		}
		return
	}
	if d := m.cdialers[p.name]; d != nil {
		switch {
		case d.refused != nil:
			hp.State, hp.Error = "refused", d.refused.Message
		case d.lastErr != "":
			hp.Error = d.lastErr
		}
	}
}

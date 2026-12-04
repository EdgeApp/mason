package hub

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

// rawMeshDial opens a TLS connection to a mesh listener with cfg and sends
// one request: a handshake the server refuses fails at the latest on the
// read (TLS 1.3 verifies the client after the client's Finished).
func rawMeshDial(addr string, cfg *tls.Config) error {
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 2 * time.Second}, "tcp", addr, cfg)
	if err != nil {
		return err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
	if _, err := conn.Write([]byte("GET /v1/hub/link HTTP/1.1\r\nHost: mesh\r\n\r\n")); err != nil {
		return err
	}
	buf := make([]byte, 1)
	_, err = conn.Read(buf)
	return err
}

func clientCfg(cert *tls.Certificate) *tls.Config {
	cfg := &tls.Config{InsecureSkipVerify: true, MinVersion: tls.VersionTLS12} //nolint:gosec // a test dial
	if cert != nil {
		cfg.Certificates = []tls.Certificate{*cert}
	}
	return cfg
}

func TestCluster_Handshake(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	linkAll(t, a, b)
	if c := peerCertOf(t, a, "b"); c == nil || MeshName(c) != "b" || SerialText(c) != b.leaf.Serial {
		t.Fatalf("a's link to b holds %v", c)
	}

	// TLS 1.3 with the post-quantum hybrid: a client that offers only
	// X25519MLKEM768 completes the handshake.
	cfg := clientCfg(&b.leaf.TLS)
	cfg.CurvePreferences = []tls.CurveID{tls.X25519MLKEM768}
	conn, err := tls.Dial("tcp", a.mesh.meshListenAddr(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if st := conn.ConnectionState(); st.Version != tls.VersionTLS13 {
		t.Fatalf("TLS version %x", st.Version)
	}
	_ = conn.Close()

	// The status: cluster, the peer's transport, version and certificate.
	st := a.status(t)
	if st.MDNS || st.Cluster == nil || st.Cluster.Listen != a.mesh.meshListenAddr() || st.Cluster.CAFingerprint != CAFingerprint(ca.Cert) ||
		st.Cluster.Certificate == nil || st.Cluster.Certificate.Serial != a.leaf.Serial || st.Cluster.Error != "" {
		t.Fatalf("status: %+v %+v", st, st.Cluster)
	}
	p, _ := a.peerStatus(t, "b")
	if p.State != "linked" || p.Via != ViaDirect || p.Version != testMasonVersion ||
		p.CertificateNotAfter != b.leaf.TLS.Leaf.NotAfter.UTC().Format(time.RFC3339) {
		t.Fatalf("peer b: %+v", p)
	}
}

func TestCluster_RefusedHandshakes(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	a.mustSet([]ClusterPeer{{Name: "b", Version: testMasonVersion}})
	addr := a.mesh.meshListenAddr()
	other := hubtest.NewClusterCA(t)
	b := ca.Issue(t, "b", hubtest.LeafOptions{})
	cases := []struct {
		name string
		cert *tls.Certificate
		max  uint16
		want string
	}{
		{"no client certificate", nil, 0, "didn't provide a certificate"},
		{"another CA", ptr(other.Issue(t, "b", hubtest.LeafOptions{}).TLS), 0, "unknown authority"},
		{"expired", ptr(ca.Issue(t, "b", hubtest.LeafOptions{NotBefore: time.Now().Add(-2 * time.Hour), NotAfter: time.Now().Add(-time.Hour)}).TLS), 0, "expired"},
		{"serverAuth only", ptr(ca.Issue(t, "b", hubtest.LeafOptions{Usages: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}).TLS), 0, "incompatible key usage"},
		{"another node", ptr(ca.Issue(t, "zed", hubtest.LeafOptions{}).TLS), 0, "node zed is not in the peer list"},
		{"no mesh name", ptr(ca.Issue(t, "b", hubtest.LeafOptions{URI: &url.URL{}}).TLS), 0, "names no mesh node"},
		{"TLS 1.2", &b.TLS, tls.VersionTLS12, "unsupported versions"},
	}
	for _, c := range cases {
		cfg := clientCfg(c.cert)
		if c.max != 0 {
			cfg.MaxVersion = c.max
		}
		if err := rawMeshDial(addr, cfg); err == nil {
			t.Errorf("%s: linked", c.name)
			continue
		}
		waitLogged(t, a.testHub, c.want)
	}
	// The listed node with a good certificate gets through to HTTP.
	if err := rawMeshDial(addr, clientCfg(&b.TLS)); err != nil {
		t.Fatalf("a good certificate: %v", err)
	}
}

func ptr[T any](v T) *T { return &v }

// meshGet sends one plain HTTPS request to a mesh listener with cert.
func meshGet(t *testing.T, addr, path string, cert *tls.Certificate, hdr ...string) (int, []byte) {
	t.Helper()
	c := &http.Client{Transport: &http.Transport{TLSClientConfig: clientCfg(cert)}, Timeout: 5 * time.Second}
	defer c.CloseIdleConnections()
	req, _ := http.NewRequest("GET", "https://"+addr+path, nil)
	for i := 0; i+1 < len(hdr); i += 2 {
		req.Header.Set(hdr[i], hdr[i+1])
	}
	resp, err := c.Do(req)
	if err != nil {
		t.Fatalf("GET %s: %v", path, err)
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, data
}

func TestCluster_ListenerChecks(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	a.mustSet([]ClusterPeer{{Name: "b", Version: testMasonVersion}})
	b := ca.Issue(t, "b", hubtest.LeafOptions{})
	addr := a.mesh.meshListenAddr()
	// Only /v1/hub/link: GET /v1/devices is 404 with a valid certificate.
	if code, body := meshGet(t, addr, "/v1/devices", &b.TLS); code != 404 || strings.Contains(string(body), "a-1") {
		t.Fatalf("devices on the mesh listener: %d %s", code, body)
	}
	// X-Maestro-Hub must be the certificate's name.
	code, body := meshGet(t, addr, "/v1/hub/link", &b.TLS, headerHub, "c", headerMasonVersion, testMasonVersion)
	if code != 400 || codeIn(body) != daemon.CodeUsage || !strings.Contains(string(body), `is not the certificate's node \"b\"`) {
		t.Fatalf("hub header mismatch: %d %s", code, body)
	}
	// Another major version.
	code, body = meshGet(t, addr, "/v1/hub/link", &b.TLS, headerHub, "b", headerMasonVersion, "2.0.0")
	if codeIn(body) != daemon.CodeHubVersion || !strings.Contains(string(body), "node b runs Mason 2.0.0; this node runs 1.4.2 (another major version)") {
		t.Fatalf("other major: %d %s", code, body)
	}
}

func TestCluster_StartBindsNothing(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	if a.mesh.meshListenAddr() != "" || a.status(t).Cluster.Listen != "" {
		t.Fatal("a listener before the first SetCluster")
	}
	// A refused config binds nothing.
	if e := a.set([]ClusterPeer{{Name: "Bad Name"}}); e == nil || e.Code != daemon.CodeUsage || a.mesh.meshListenAddr() != "" {
		t.Fatalf("bad peer: %v %q", e, a.mesh.meshListenAddr())
	}
	a.bind()
	if a.mesh.meshListenAddr() == "" || a.status(t).Cluster.Listen == "" {
		t.Fatal("no listener after SetCluster")
	}
	// In cluster mode the peer lists of hello and peers frames dial no one.
	a.mesh.learn([]PeerRef{{Name: "zed", Addr: "127.0.0.1:1"}})
	a.mesh.mu.Lock()
	n, cn := len(a.mesh.dialers), len(a.mesh.cdialers)
	a.mesh.mu.Unlock()
	if n != 0 || cn != 0 {
		t.Fatalf("dialers %d %d", n, cn)
	}
	if h := a.mesh.hello(); h.Addr != "" || h.Port != 0 || h.TLS || h.Peers != nil || h.MasonVersion != testMasonVersion {
		t.Fatalf("cluster hello: %+v", h)
	}
	// {} clears it: the listener stops.
	if e := a.mesh.SetCluster(ClusterConfig{}); e != nil || a.mesh.meshListenAddr() != "" {
		t.Fatalf("clear: %v", e)
	}
}

func TestCluster_SetClusterRefusals(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	other := hubtest.NewClusterCA(t)
	good := a.leaf
	wrongKey := ca.Issue(t, "a", hubtest.LeafOptions{})
	mismatched := good.TLS
	mismatched.PrivateKey = wrongKey.Key
	cases := []struct {
		name string
		cfg  ClusterConfig
		want string
	}{
		{"another CA", ClusterConfig{CA: ca.Cert, Certificate: other.Issue(t, "a", hubtest.LeafOptions{}).TLS}, "does not chain to the cluster CA"},
		{"key mismatch", ClusterConfig{CA: ca.Cert, Certificate: mismatched}, "the key does not match"},
		{"wrong name", ClusterConfig{CA: ca.Cert, Certificate: ca.Issue(t, "b", hubtest.LeafOptions{}).TLS}, `names node "b"; this engine is "a"`},
		{"expired", ClusterConfig{CA: ca.Cert, Certificate: ca.Issue(t, "a", hubtest.LeafOptions{NotBefore: time.Now().Add(-2 * time.Hour), NotAfter: time.Now().Add(-time.Hour)}).TLS}, "expired at"},
		{"bad peer name", ClusterConfig{CA: ca.Cert, Certificate: good.TLS, Peers: []ClusterPeer{{Name: "B!"}}}, "a mesh name is 1-32"},
		{"self", ClusterConfig{CA: ca.Cert, Certificate: good.TLS, Peers: []ClusterPeer{{Name: "a"}}}, "this node itself"},
		{"twice", ClusterConfig{CA: ca.Cert, Certificate: good.TLS, Peers: []ClusterPeer{{Name: "b"}, {Name: "b"}}}, "listed twice"},
		{"no certificate", ClusterConfig{CA: ca.Cert}, "no certificate and key"},
	}
	for _, c := range cases {
		if e := a.mesh.SetCluster(c.cfg); e == nil || e.Code != daemon.CodeUsage || !strings.Contains(e.Message, c.want) {
			t.Errorf("%s: %v", c.name, e)
		}
	}
	if a.mesh.meshListenAddr() != "" {
		t.Fatal("a refused config bound the listener")
	}
	// Outside cluster mode SetCluster refuses.
	if e := New(Config{Name: "plain"}).SetCluster(ClusterConfig{CA: ca.Cert}); e == nil {
		t.Fatal("SetCluster outside cluster mode")
	}
	// Without the flags a cluster cannot be joined.
	for _, c := range []struct {
		cfg  Config
		want string
	}{
		{Config{Cluster: true, Name: "a", MeshListen: "127.0.0.1:0"}, "--mason-version"},
		{Config{Cluster: true, Name: "a", MasonVersion: "1.0.0"}, "--mesh-listen"},
	} {
		if e := New(c.cfg).SetCluster(ClusterConfig{CA: ca.Cert, Certificate: good.TLS}); e == nil || !strings.Contains(e.Message, c.want) {
			t.Errorf("%s: %v", c.want, e)
		}
	}
}

func TestCluster_NewPanicsOnPeerSettings(t *testing.T) {
	for _, c := range []Config{
		{Token: "t"}, {PeerToken: "p"}, {Peers: []string{"x"}}, {Advertise: "x:1"}, {PeerCA: x509.NewCertPool()}, {Discoverer: &fakeDisco{}},
	} {
		c.Cluster, c.Name = true, "a"
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("no panic for %+v", c)
				}
			}()
			New(c)
		}()
	}
}

// TestCluster_DialBeforeListed: a new member dials a node that does not
// list it yet. The refused dial is retried with backoff, and links once
// the node lists it, with no new push to the dialer.
func TestCluster_DialBeforeListed(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	c := startClusterHub(t, ca, "c", nil)
	a.bind()
	c.mustSet([]ClusterPeer{a.peer()})
	waitLogged(t, a.testHub, "node c is not in the peer list")
	waitFor(t, "c's dialer error", func() bool {
		p, _ := c.peerStatus(t, "a")
		return p.State == "connecting" && p.Error != ""
	})
	if p, _ := c.peerStatus(t, "a"); p.State == "refused" {
		t.Fatalf("the dialer stopped: %+v", p)
	}
	start := time.Now()
	a.mustSet([]ClusterPeer{{Name: "c", Version: testMasonVersion}})
	waitLinked(t, c.testHub, "a")
	if d := time.Since(start); d > c.mesh.cfg.BackoffMax+time.Second {
		t.Fatalf("linked after %v", d)
	}
}

// TestCluster_RedialAfterPeerRenewal: a node that a does not dial refuses
// a's expired certificate and keeps retrying; a's renewal by its own push
// is enough for the next dial to link.
func TestCluster_RedialAfterPeerRenewal(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	c := startClusterHub(t, ca, "c", nil)
	a.leaf = ca.Issue(t, "a", hubtest.LeafOptions{NotAfter: time.Now().Add(2 * time.Second)})
	a.bind()
	c.bind()
	a.mustSet([]ClusterPeer{{Name: "c", Version: testMasonVersion}})
	c.mustSet([]ClusterPeer{a.peer()})
	waitLinked(t, c.testHub, "a")
	waitDown(t, c.testHub, "a")
	waitFor(t, "c's refusal of the expired certificate", func() bool {
		p, _ := c.peerStatus(t, "a")
		return strings.Contains(p.Error, "expired")
	})
	a.leaf = ca.Issue(t, "a", hubtest.LeafOptions{})
	a.mustSet([]ClusterPeer{{Name: "c", Version: testMasonVersion}})
	waitLinked(t, c.testHub, "a")
}

func TestCluster_PeersComeAndGo(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	c := startClusterHub(t, ca, "c", testDevices("c-"))
	linkAll(t, a, b, c)
	a.mesh.mu.Lock()
	dialers := len(a.mesh.cdialers)
	a.mesh.mu.Unlock()
	if dialers != 2 {
		t.Fatalf("a has %d dialers", dialers)
	}
	// One link per pair, kept by the lower name's dial.
	time.Sleep(300 * time.Millisecond)
	for _, h := range []*clusterHub{a, b, c} {
		if n := linkCount(h.mesh); n != 2 {
			t.Fatalf("%s has %d links", h.name, n)
		}
	}
	if l := waitLinked(t, a.testHub, "b"); !l.outbound {
		t.Fatal("a's link to b was not a's own dial")
	}
	// Merged listing at a's front socket.
	dev := principalHeader("key:1", "testDevices.read")
	code, body := a.front(t, "GET", "/v1/devices", dev, nil)
	if code != 200 || !strings.Contains(string(body), "c-1@c") || !strings.Contains(string(body), "b-1@b") {
		t.Fatalf("listing: %d %s", code, body)
	}

	// c leaves a's list: its link closes, and a forgets it.
	start := time.Now()
	a.mustSet([]ClusterPeer{b.peer()})
	waitDown(t, a.testHub, "c")
	if d := time.Since(start); d > time.Second {
		t.Fatalf("c's link closed after %v", d)
	}
	if _, ok := a.peerStatus(t, "c"); ok {
		t.Fatal("a's status lists c")
	}
	for _, p := range a.mesh.downPeers() {
		if p == "c" {
			t.Fatal("downPeers names c")
		}
	}
	for _, p := range a.mesh.down() {
		if p.Hub == "c" {
			t.Fatal("down names c")
		}
	}
	code, body = a.front(t, "GET", "/v1/devices", dev, nil)
	if code != 200 || strings.Contains(string(body), "c-1") || strings.Contains(string(body), `"hub": "c"`) {
		t.Fatalf("listing after c left: %d %s", code, body)
	}
	code, body = a.front(t, "GET", "/v1/devices/c-1@c", dev, nil)
	if codeIn(body) != daemon.CodeDeviceNotFound || !strings.Contains(string(body), "no hub named c in the mesh") {
		t.Fatalf("c-1@c: %d %s", code, body)
	}
	a.mesh.mu.Lock()
	_, kept := a.mesh.cdialers["c"]
	a.mesh.mu.Unlock()
	if kept {
		t.Fatal("c's dialer kept")
	}
	// c still lists a: its redial is refused at a.
	waitLogged(t, a.testHub, "node c is not in the peer list")

	// b's serial revoked: the link closes at once, b stays listed, down.
	a.mustSet([]ClusterPeer{b.peer()}, b.leaf.Serial)
	waitDown(t, a.testHub, "b")
	waitFor(t, "b down, revoked", func() bool {
		p, ok := a.peerStatus(t, "b")
		return ok && p.State == "down" && strings.Contains(p.Error, "certificate revoked")
	})
	if st := a.status(t); len(st.Cluster.Revoked) != 1 || st.Cluster.Revoked[0] != b.leaf.Serial {
		t.Fatalf("revoked: %v", st.Cluster.Revoked)
	}
	// b's redial is refused at a.
	waitLogged(t, a.testHub, "certificate revoked: serial "+b.leaf.Serial)
	// Lifting it relinks.
	a.mustSet([]ClusterPeer{b.peer()})
	waitLinked(t, a.testHub, "b")
}

// countingTransport dials directly and counts its dials; fail makes them
// fail.
type countingTransport struct {
	dials atomic.Int32
	fail  atomic.Bool
}

func (c *countingTransport) DialContext(ctx context.Context, peer ClusterPeer) (net.Conn, error) {
	c.dials.Add(1)
	if c.fail.Load() {
		return nil, fmt.Errorf("fake transport down")
	}
	return Direct{}.DialContext(ctx, peer)
}

func TestCluster_OneWayDial(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	ta, tb := &countingTransport{}, &countingTransport{}
	a := startClusterHub(t, ca, "a", testDevices("a-"), withTransport(ViaDirect, ta))
	b := startClusterHub(t, ca, "b", testDevices("b-"), withTransport(ViaDirect, tb))
	a.bind()
	b.bind()
	// a cannot reach b: b has no address at a. b dials a.
	a.mustSet([]ClusterPeer{{Name: "b", Version: testMasonVersion}})
	b.mustSet([]ClusterPeer{a.peer()})
	waitLinked(t, a.testHub, "b")
	waitLinked(t, b.testHub, "a")
	time.Sleep(500 * time.Millisecond)
	if ta.dials.Load() != 0 {
		t.Fatalf("a dialed b %d times", ta.dials.Load())
	}
	if n := tb.dials.Load(); n == 0 || n > 3 {
		// one control dial, and a's bulk probe goes nowhere (no address)
		t.Fatalf("b dialed %d times while linked", n)
	}
	p, _ := a.peerStatus(t, "b")
	if p.State != "linked" || p.Direction != "inbound" {
		t.Fatalf("a's view of b: %+v", p)
	}
	code, body := a.front(t, "GET", "/v1/devices", principalHeader("key:1", "testDevices.read"), nil)
	if code != 200 || !strings.Contains(string(body), "b-1@b") {
		t.Fatalf("listing at a: %d %s", code, body)
	}
}

// A listed peer with no address, with one that does not parse (an
// unescaped IPv6 zone included: the list is applied all the same), with a
// via this node has no transport for, or at an incompatible version is not
// dialed, and its status and its
// merged listing's unreachable entry say why; an incompatible version is
// named even when the peer has no address.
func TestTransport_PeersNotDialed(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	a.bind()
	a.mustSet([]ClusterPeer{
		{Name: "noaddr", Version: testMasonVersion},
		{Name: "relayed", Addr: "https://127.0.0.1:1", Version: testMasonVersion, Via: "relay"},
		{Name: "major", Addr: "https://127.0.0.1:1", Version: "2.0.0"},
		{Name: "minor", Addr: "https://127.0.0.1:1", Version: "1.6.0"},
		{Name: "minornoaddr", Version: "1.6.0"},
		{Name: "badaddr", Addr: "http://x:1", Version: testMasonVersion},
		{Name: "zoned", Addr: "https://[fe80::1%en0]:9330", Version: testMasonVersion},
	})
	want := map[string][3]string{
		"badaddr":     {"connecting", "bad address: want https://host:port", "link down: "},
		"zoned":       {"connecting", "bad address: ", "link down: "},
		"noaddr":      {"connecting", "no address", "link down: "},
		"relayed":     {"connecting", "no transport relay on this node", "link down: "},
		"major":       {"refused", "refused: another major version", "refused: another major version"},
		"minor":       {"refused", "refused: more than one minor version apart", "refused: more than one minor version apart"},
		"minornoaddr": {"refused", "refused: more than one minor version apart", "refused: more than one minor version apart"},
	}
	down := map[string]string{}
	for _, u := range a.mesh.down() {
		down[u.Hub] = u.Error
	}
	for name, w := range want {
		p, ok := a.peerStatus(t, name)
		if !ok || p.State != w[0] || !strings.Contains(p.Error, w[1]) {
			t.Errorf("%s: %+v", name, p)
		}
		if !strings.HasPrefix(down[name], w[2]) {
			t.Errorf("%s unreachable: %q", name, down[name])
		}
		t.Logf("peer %s (via %s): %s, %q; unreachable %q", name, p.Via, p.State, p.Error, down[name])
	}
	a.mesh.mu.Lock()
	n := len(a.mesh.cdialers)
	a.mesh.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d dialers", n)
	}
}

func TestMasonCompatible(t *testing.T) {
	for _, c := range []struct {
		a, b   string
		ok     bool
		reason string
	}{
		{"1.4.2", "1.4.0", true, ""},
		{"1.4.2", "1.5.0", true, ""},
		{"1.4.2", "1.3.9", true, ""},
		{"1.4.2", "1.6.0", false, "more than one minor version apart"},
		{"1.4.2", "1.2.0", false, "more than one minor version apart"},
		{"1.4.2", "2.4.2", false, "another major version"},
		{"1.4.2", "1.4", false, `unreadable version "1.4"`},
		{"x", "1.4.0", false, `unreadable version "x"`},
		{"1.4.2-beta.1", "1.5.0+build", true, ""},
		{"1.4.2", "", false, `unreadable version ""`},
	} {
		ok, reason := MasonCompatible(c.a, c.b)
		if ok != c.ok || reason != c.reason {
			t.Errorf("%s vs %s: %t %q", c.a, c.b, ok, reason)
		}
	}
}

// Minor versions one apart link in both dial directions, also when their
// Maestro API versions differ.
func TestCluster_MinorSkewLinks(t *testing.T) {
	for _, dir := range []string{"older dials", "newer dials"} {
		t.Run(dir, func(t *testing.T) {
			ca := hubtest.NewClusterCA(t)
			a := startClusterHub(t, ca, "a", testDevices("a-"))
			b := startClusterHub(t, ca, "b", testDevices("b-"), withMasonVersion("1.5.0"))
			b.mesh.apiVersion = "2"
			a.bind()
			b.bind()
			if dir == "older dials" {
				a.mustSet([]ClusterPeer{b.peer()})
				b.mustSet([]ClusterPeer{{Name: "a", Version: testMasonVersion}})
			} else {
				b.mustSet([]ClusterPeer{a.peer()})
				a.mustSet([]ClusterPeer{{Name: "b", Version: "1.5.0"}})
			}
			waitLinked(t, a.testHub, "b")
			code, body := a.front(t, "GET", "/v1/devices/b-1@b", principalHeader("key:1", "testDevices.read"), nil)
			if code != 200 {
				t.Fatalf("b-1@b across the skew: %d %s", code, body)
			}
		})
	}
}

// Outside cluster mode a different API version is still refused, in
// either dial direction.
func TestMesh_APIVersionRefusedOutsideCluster(t *testing.T) {
	a := startHub(t, "hub-a", testDevices("a"))
	b := startHub(t, "hub-b", testDevices("b"))
	b.mesh.apiVersion = "2"
	for _, c := range []struct {
		from, to *testHub
	}{{b, a}, {a, b}} {
		_, err := c.from.mesh.dial(c.to.addr, "", false)
		var de *daemon.Error
		if !asDaemonError(err, &de) || de.Code != daemon.CodeHubVersion {
			t.Fatalf("%s dials %s: %v", c.from.name, c.to.name, err)
		}
	}
}

func asDaemonError(err error, de **daemon.Error) bool {
	e, ok := err.(*daemon.Error)
	if ok {
		*de = e
	}
	return ok
}

// The acceptor runs another major (then minor +2) while the dialer's list
// still carries it at a compatible version: HUB_VERSION, recorded and not
// redialed, until a push lists the new version.
func TestCluster_VersionRefusal(t *testing.T) {
	for _, c := range []struct{ version, reason string }{
		{"2.0.0", "another major version"},
		{"1.6.0", "more than one minor version apart"},
	} {
		t.Run(c.version, func(t *testing.T) {
			ca := hubtest.NewClusterCA(t)
			a := startClusterHub(t, ca, "a", nil)
			b := startClusterHub(t, ca, "b", nil, withMasonVersion(c.version))
			a.bind()
			b.bind()
			b.mustSet([]ClusterPeer{a.peer()})
			p, _ := b.peerStatus(t, "a")
			if p.State != "refused" || p.Error != "refused: "+c.reason {
				t.Fatalf("b's view of a: %+v", p)
			}
			stale := b.peer()
			stale.Version = testMasonVersion
			a.mustSet([]ClusterPeer{stale})
			want := "node a runs Mason " + testMasonVersion + "; this node runs " + c.version + " (" + c.reason + ")"
			waitFor(t, "a's refusal record", func() bool {
				p, _ := a.peerStatus(t, "b")
				return p.State == "refused" && p.Error == want
			})
			if u := a.mesh.down(); len(u) != 1 || u[0].Error != "refused: "+want {
				t.Fatalf("a's unreachable: %+v", u)
			}
			n := b.logged("refused a mesh link from a")
			time.Sleep(500 * time.Millisecond)
			if m := b.logged("refused a mesh link from a"); m != n {
				t.Fatalf("a redialed: %d then %d refusals", n, m)
			}
			a.mustSet([]ClusterPeer{b.peer()})
			p, _ = a.peerStatus(t, "b")
			if p.State != "refused" || p.Error != "refused: "+c.reason {
				t.Fatalf("a's view of b at its version: %+v", p)
			}
		})
	}
}

// fakeAcceptor is a TLS server with a mesh certificate that answers every
// link with answer, counting them.
func fakeAcceptor(t *testing.T, leaf hubtest.MeshLeaf, answer *atomic.Pointer[daemon.Error]) (addr string, hits *atomic.Int32) {
	t.Helper()
	hits = &atomic.Int32{}
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{leaf.TLS}, MinVersion: tls.VersionTLS13,
		ClientAuth: tls.RequireAnyClientCert})
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		writeError(w, 0, answer.Load())
	}), ErrorLog: log.New(io.Discard, "", 0)}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return ln.Addr().String(), hits
}

// In cluster mode only HUB_VERSION stops a dialer: a USAGE answer (the
// acceptor's X-Maestro-Hub or peer-list check) is retried with backoff.
func TestCluster_UsageIsRetried(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	var answer atomic.Pointer[daemon.Error]
	answer.Store(daemon.Errorf(daemon.CodeUsage, "node a is not in the peer list"))
	addr, hits := fakeAcceptor(t, ca.Issue(t, "b", hubtest.LeafOptions{}), &answer)
	a.mustSet([]ClusterPeer{{Name: "b", Addr: "https://" + addr, Version: testMasonVersion}})
	waitFor(t, "retries", func() bool { return hits.Load() >= 3 })
	if p, _ := a.peerStatus(t, "b"); p.State == "refused" || !strings.Contains(p.Error, "not in the peer list") {
		t.Fatalf("after USAGE: %+v", p)
	}
	if n := a.logged("dial b at"); n != 1 {
		t.Fatalf("the repeated failure logged %d times", n)
	}
	answer.Store(daemon.Errorf(daemon.CodeHubVersion, "node a runs Mason 1.4.2; this node runs 2.0.0 (another major version)"))
	waitFor(t, "the refusal", func() bool {
		p, _ := a.peerStatus(t, "b")
		return p.State == "refused"
	})
	n := hits.Load()
	time.Sleep(500 * time.Millisecond)
	if hits.Load() != n {
		t.Fatal("the dialer went on after HUB_VERSION")
	}
	// The same version again does not restart it; a new one does.
	a.mustSet([]ClusterPeer{{Name: "b", Addr: "https://" + addr, Version: testMasonVersion}})
	time.Sleep(300 * time.Millisecond)
	if hits.Load() != n {
		t.Fatal("restarted by the same version")
	}
	answer.Store(daemon.Errorf(daemon.CodeUsage, "still not listed"))
	a.mustSet([]ClusterPeer{{Name: "b", Addr: "https://" + addr, Version: "1.5.0"}})
	waitFor(t, "a new dial", func() bool { return hits.Load() > n })
}

func TestCluster_CertificateExpiry(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	b := startClusterHub(t, ca, "b", nil)
	b.leaf = ca.Issue(t, "b", hubtest.LeafOptions{NotAfter: time.Now().Add(2 * time.Second)})
	linkAll(t, a, b)
	start := time.Now()
	waitDown(t, a.testHub, "b")
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("closed after %v", d)
	}
	// Either side's timer may close it first; the other logs the reason.
	waitLogged(t, a.testHub, "mesh certificate expired")
	// b's own certificate expired: it links to no one and says so.
	waitFor(t, "b's status", func() bool {
		st := b.status(t)
		return strings.HasPrefix(st.Cluster.Error, "mesh certificate expired at ")
	})
	if _, e := b.mesh.link("a"); e == nil {
		t.Fatal("b linked with an expired certificate")
	}
	// A renewed certificate relinks.
	b.leaf = ca.Issue(t, "b", hubtest.LeafOptions{})
	b.mustSet([]ClusterPeer{a.peer()})
	waitLinked(t, a.testHub, "b")
	if st := b.status(t); st.Cluster.Error != "" {
		t.Fatalf("error after renewal: %q", st.Cluster.Error)
	}
}

// TestCluster_RenewalKeepsLink: certificates renewed by a push before their
// notAfter re-arm each live link's expiry, so the link outlives the
// certificates it was made with.
func TestCluster_RenewalKeepsLink(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	b := startClusterHub(t, ca, "b", nil)
	short := time.Now().Add(2 * time.Second)
	a.leaf = ca.Issue(t, "a", hubtest.LeafOptions{NotAfter: short})
	b.leaf = ca.Issue(t, "b", hubtest.LeafOptions{NotAfter: short})
	linkAll(t, a, b)
	la, lb := waitLinked(t, a.testHub, "b"), waitLinked(t, b.testHub, "a")
	a.leaf = ca.Issue(t, "a", hubtest.LeafOptions{})
	b.leaf = ca.Issue(t, "b", hubtest.LeafOptions{})
	a.mustSet([]ClusterPeer{b.peer()})
	b.mustSet([]ClusterPeer{a.peer()})
	time.Sleep(time.Until(short) + time.Second)
	if !la.alive() || !lb.alive() {
		t.Fatalf("a link closed after renewal: %q / %q", la.Reason(), lb.Reason())
	}
	if l, e := a.mesh.link("b"); e != nil || l != la {
		t.Fatal("a's link to b was replaced")
	}
}

func TestCluster_UnknownFramesIgnored(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	linkAll(t, a, b)
	if _, err := decodeFrame([]byte(`{"t":"req","id":"x","futureField":{"a":1}}`)); err != nil {
		t.Fatalf("unknown field: %v", err)
	}
	l := waitLinked(t, a.testHub, "b")
	if err := l.conn.Write(context.Background(), websocket.MessageText, []byte(`{"t":"futureFrame","x":1}`)); err != nil {
		t.Fatal(err)
	}
	code, body := a.front(t, "GET", "/v1/devices/b-1@b", principalHeader("key:1", "testDevices.read"), nil)
	if code != 200 {
		t.Fatalf("after an unknown frame: %d %s", code, body)
	}
	if _, e := a.mesh.link("b"); e != nil {
		t.Fatal("the link closed")
	}
}

func TestCluster_ClearClosesLinks(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	b := startClusterHub(t, ca, "b", nil)
	linkAll(t, a, b)
	addr := a.mesh.meshListenAddr()
	if e := a.mesh.SetCluster(ClusterConfig{}); e != nil {
		t.Fatal(e)
	}
	waitDown(t, b.testHub, "a")
	if _, ok := a.peerStatus(t, "b"); ok {
		t.Fatal("a still lists b")
	}
	if c, err := net.DialTimeout("tcp", addr, time.Second); err == nil {
		_ = c.Close()
		t.Fatal("the listener still answers")
	}
	if st := a.status(t); st.Cluster.Listen != "" || st.Cluster.Certificate != nil {
		t.Fatalf("status after clear: %+v", st.Cluster)
	}
}

// decodeJSON reads a JSON answer into v.
func decodeJSON(t *testing.T, body []byte, v any) {
	t.Helper()
	if err := json.Unmarshal(body, v); err != nil {
		t.Fatalf("%v: %s", err, body)
	}
}

// With no Discoverer a hub neither browses nor advertises, --no-mdns or
// not.
func TestMesh_NoDiscovererBrowsesNothing(t *testing.T) {
	h := startHub(t, "hub-a", testDevices("a"), func(c *Config, _ *daemon.Config) { c.NoMDNS, c.Discoverer = false, nil })
	if h.mesh.Browses() != 0 || h.mesh.Status(context.Background()).MDNS {
		t.Fatalf("browses %d", h.mesh.Browses())
	}
}

// A node revoked, or dropped from the list, while its hello is pending is
// refused when its link registers: the link closes, and a request frame it
// sends after its hello is never served.
func TestCluster_RefusedAtRegistrationIsClosedUnserved(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	b := ca.Issue(t, "b", hubtest.LeafOptions{})
	// b's listed address answers nothing: a's dialer to it only fails.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	bPeer := ClusterPeer{Name: "b", Addr: "https://" + ln.Addr().String(), Version: testMasonVersion, Via: ViaDirect}
	_ = ln.Close()
	for _, c := range []struct {
		name, want string
		push       func()
	}{
		{"revoked", "certificate revoked: serial " + b.Serial, func() { a.mustSet([]ClusterPeer{bPeer}, b.Serial) }},
		{"unlisted", "node b is not in the peer list", func() { a.mustSet(nil) }},
	} {
		t.Run(c.name, func(t *testing.T) {
			a.mustSet([]ClusterPeer{bPeer})
			hc := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
				MinVersion: tls.VersionTLS13, CurvePreferences: meshCurves, Certificates: []tls.Certificate{b.TLS},
				InsecureSkipVerify: true, //nolint:gosec // the test plays node b; a's certificate is not what it checks.
			}}}
			defer hc.CloseIdleConnections()
			h := http.Header{}
			h.Set(headerHub, "b")
			h.Set(headerHubInstance, "b-"+c.name)
			h.Set(headerMasonVersion, testMasonVersion)
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			conn, _, err := websocket.Dial(ctx, "wss://"+a.mesh.meshListenAddr()+"/v1/hub/link",
				&websocket.DialOptions{HTTPHeader: h, HTTPClient: hc})
			if err != nil {
				t.Fatal(err)
			}
			defer conn.CloseNow()
			if f, err := readHello(ctx, conn); err != nil || f.Name != "a" {
				t.Fatalf("a's hello: %+v %v", f, err)
			}
			// The handshake passed; b is refused before its hello.
			c.push()
			for _, f := range []Frame{
				{T: frameHello, Name: "b", MasonVersion: testMasonVersion, Instance: "b-" + c.name},
				{T: frameReq, ID: "r1", Method: http.MethodGet, Path: "/v1/devices",
					Caller: &daemon.ForwardedPrincipal{Sub: "b", Role: "admin", Perms: []string{"testDevices.shell"}}},
			} {
				data, _ := encodeFrame(f)
				if err := conn.Write(ctx, websocket.MessageText, data); err != nil {
					break // a closed it already
				}
			}
			for {
				_, data, err := conn.Read(ctx)
				if err != nil {
					if s := websocket.CloseStatus(err); s != websocket.StatusPolicyViolation {
						t.Fatalf("the link ended with %v (%v), not a policy close", s, err)
					}
					break
				}
				if f, _ := decodeFrame(data); f.T == frameRes {
					t.Fatalf("a served b's request: %+v", f)
				}
			}
			waitLogged(t, a.testHub, "refused a mesh link from b")
			waitLogged(t, a.testHub, c.want)
			if p, ok := a.peerStatus(t, "b"); ok && p.State == "linked" {
				t.Fatalf("b linked: %+v", p)
			}
		})
	}
}

// bulkDialAs opens a raw bulk link to h's mesh listener as node "as",
// with as's certificate.
func bulkDialAs(ctx context.Context, h *clusterHub, as string, cert tls.Certificate) (*websocket.Conn, *http.Response, error) {
	hc := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{
		MinVersion: tls.VersionTLS13, CurvePreferences: meshCurves, Certificates: []tls.Certificate{cert},
		InsecureSkipVerify: true, //nolint:gosec // the test plays the peer; h's certificate is not what it checks.
	}}}
	defer hc.CloseIdleConnections()
	hdr := http.Header{}
	hdr.Set(headerHub, as)
	hdr.Set(headerHubInstance, as+"-bulk")
	hdr.Set(headerMasonVersion, testMasonVersion)
	return websocket.Dial(ctx, "wss://"+h.mesh.meshListenAddr()+"/v1/hub/link?bulk=1",
		&websocket.DialOptions{HTTPHeader: hdr, HTTPClient: hc})
}

// A listed node with no control link to this node is refused a bulk link:
// one would never be tied to a link a revocation closes.
func TestCluster_BulkLinkWithNoControlLinkIsRefused(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	b := ca.Issue(t, "b", hubtest.LeafOptions{})
	// b's listed address answers nothing: a's dialer to it only fails.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_ = ln.Close()
	a.mustSet([]ClusterPeer{{Name: "b", Addr: "https://" + ln.Addr().String(), Version: testMasonVersion, Via: ViaDirect}})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, resp, err := bulkDialAs(ctx, a, "b", b.TLS)
	if err == nil {
		conn.CloseNow()
		t.Fatal("a accepted a bulk link from b, which has no control link")
	}
	if resp == nil || resp.StatusCode == http.StatusSwitchingProtocols {
		t.Fatalf("not an HTTP refusal: %v", err)
	}
	var e *daemon.Error
	if refused := refusalFrom(resp); !errors.As(refused, &e) || e.Code != daemon.CodePeerUnavailable {
		t.Fatalf("refusal: %v", refused)
	}
	waitLogged(t, a.testHub, "node b has no control link to this node")
}

// A bulk link is tied to its node's control link: it serves requests while
// that link lives, and revoking the node's serial closes both.
func TestCluster_RevokingANodeClosesItsBulkLink(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	linkAll(t, a, b)
	waitLinked(t, a.testHub, "b")
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, _, err := bulkDialAs(ctx, a, "b", b.leaf.TLS)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	req, _ := encodeFrame(Frame{T: frameReq, ID: "r1", Method: http.MethodGet, Path: "/v1/devices",
		Caller: &daemon.ForwardedPrincipal{Sub: "b", Role: "admin", Perms: []string{"testDevices.shell"}}})
	if err := conn.Write(ctx, websocket.MessageText, req); err != nil {
		t.Fatal(err)
	}
	for served := false; !served; {
		_, data, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("the bulk link ended before serving: %v", err)
		}
		f, _ := decodeFrame(data)
		served = f.T == frameRes && f.ID == "r1"
	}
	a.mustSet([]ClusterPeer{b.peer()}, b.leaf.Serial)
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			var ce websocket.CloseError
			if !errors.As(err, &ce) || !strings.Contains(ce.Reason, "control link to b closed") {
				t.Fatalf("the bulk link ended with %v, not with its control link", err)
			}
			break
		}
		if f, _ := decodeFrame(data); f.T == frameRes {
			t.Fatalf("a answered after the revocation: %+v", f)
		}
	}
}

// G4.2: cluster links through the relay. A node that reaches its peer only
// through the relay links over TLS 1.3, one link, and forwards its
// principals; then two nodes that both reach each other only through
// relays link once, and screenshots and screen streams between them take
// bulk links through the relays.
func TestCluster_RelayedLinks(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	ra, rb := startTestRelay(t), startTestRelay(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"), withTransport(ViaRelay, Relay{Socket: ra.sock}))
	b := startClusterHub(t, ca, "b", testDevices("b-"), withTransport(ViaRelay, Relay{Socket: rb.sock}))
	a.bind()
	b.bind()
	ra.route(b)
	rb.route(a)

	// a reaches b through its relay; b has no address for a.
	b.mustSet([]ClusterPeer{{Name: "a", Version: testMasonVersion}})
	a.mustSet([]ClusterPeer{relayedPeer(b)})
	l := waitLinked(t, a.testHub, "b")
	waitLinked(t, b.testHub, "a")
	if !l.outbound || MeshName(l.peerCert) != "b" || SerialText(l.peerCert) != b.leaf.Serial {
		t.Fatalf("a's link to b: outbound %t, certificate %v", l.outbound, l.peerCert)
	}
	if ra.dials("b", "control") != 1 || ra.tls13Replies() == 0 {
		t.Fatalf("relay: %d control dials, %d TLS 1.3 answers", ra.dials("b", "control"), ra.tls13Replies())
	}
	if p, _ := a.peerStatus(t, "b"); p.State != "linked" || p.Via != ViaRelay || p.Direction != "outbound" {
		t.Fatalf("a's view of b: %+v", p)
	}
	if p, _ := b.peerStatus(t, "a"); p.State != "linked" || p.Direction != "inbound" {
		t.Fatalf("b's view of a: %+v", p)
	}
	t.Logf("a links b through the relay: one control dial, TLS 1.3, b's certificate %s", SerialText(l.peerCert))
	read := principalHeader("key:1", "testDevices.read")
	for _, c := range []struct {
		h    *clusterHub
		want string
	}{{a, "b-1@b"}, {b, "a-1@a"}} {
		if code, body := c.h.front(t, "GET", "/v1/devices", read, nil); code != 200 || !strings.Contains(string(body), c.want) {
			t.Fatalf("listing at %s: %d %s", c.h.name, code, body)
		}
	}
	seven := principalHeader("key:7", "testDevices.read", "testDevices.lease")
	code, body := a.front(t, "POST", "/v1/leases", seven, map[string]any{"device": "b-1@b", "holder": "relayed",
		"attach": map[string]any{"platform": "mock"}})
	var la leaseAnswer
	decodeJSON(t, body, &la)
	if code != 200 || la.Lease.Holder != "key:7" || !strings.HasSuffix(la.Lease.ID, "@b") {
		t.Fatalf("lease across the relay: %d %s", code, body)
	}
	if code, body := b.front(t, "GET", "/v1/leases", read, nil); code != 200 || !strings.Contains(string(body), `"holder": "key:7"`) {
		t.Fatalf("b's leases: %d %s", code, body)
	}
	t.Logf("each lists the other's devices; a lease on b-1@b from a is held by the forwarded principal key:7")

	// Both relayed: each lists the other via relay at the placeholder.
	b.mustSet([]ClusterPeer{relayedPeer(a)})
	a.mustSet([]ClusterPeer{relayedPeer(b)})
	waitFor(t, "one link for the pair, a's", func() bool {
		x, e := a.mesh.link("b")
		y, f := b.mesh.link("a")
		return e == nil && f == nil && x.outbound && !y.outbound
	})
	var lb *Link
	waitFor(t, "b's probe of a through its relay", func() bool {
		x, e := b.mesh.link("a")
		lb = x
		return e == nil && x.dialable.Load()
	})
	if lb.address() != relayedPeer(a).Addr || rb.dials("a", "bulk") == 0 {
		t.Fatalf("b's link to a at %q, relayed bulk dials %d", lb.address(), rb.dials("a", "bulk"))
	}
	t.Logf("both relayed: one link (a dialed), b probed a through its relay at %s", lb.address())

	// A screenshot from a of b's device, and a screen stream from b of
	// a's device, each on a bulk link through the relays.
	before := ra.dials("b", "bulk")
	code, body = a.front(t, "GET", "/v1/devices/b-1@b/screenshot", seven, nil, daemon.HeaderLease, la.Lease.ID)
	if code != 200 || len(body) == 0 {
		t.Fatalf("screenshot through the relay: %d %s", code, body)
	}
	waitLogged(t, a.testHub, "bulk link to b for GET /v1/devices/b-1@b/screenshot")
	if ra.dials("b", "bulk") <= before {
		t.Fatal("the screenshot dialed no bulk link through a's relay")
	}
	t.Logf("a screenshot of b-1@b from a: %d, %d bytes, on a bulk link through a's relay", code, len(body))
	before = rb.dials("a", "bulk")
	code, body = b.front(t, "GET", "/v1/devices/a-1@a/stream", seven, nil)
	if codeIn(body) == daemon.CodePeerUnavailable {
		t.Fatalf("stream refused: %d %s", code, body)
	}
	waitLogged(t, b.testHub, "bulk link to a for GET /v1/devices/a-1@a/stream")
	if rb.dials("a", "bulk") <= before {
		t.Fatal("the stream dialed no bulk link through b's relay")
	}
	code, body = a.front(t, "GET", "/v1/devices/b-1@b/stream", seven, nil)
	if codeIn(body) == daemon.CodePeerUnavailable {
		t.Fatalf("stream from a refused: %d %s", code, body)
	}
	waitLogged(t, a.testHub, "bulk link to b for GET /v1/devices/b-1@b/stream")
	t.Logf("screen streams both ways run on bulk links through the relays (bulk dials: a's relay %d, b's %d)",
		ra.dials("b", "bulk"), rb.dials("a", "bulk"))
}

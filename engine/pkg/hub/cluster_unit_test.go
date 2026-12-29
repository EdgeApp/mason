package hub

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

// clusterMesh is a cluster-mode mesh with no daemon, for unit tests.
func clusterMesh(t *testing.T, name string) *Mesh {
	t.Helper()
	cfg := clusterConfig(name)
	cfg.Logf = func(string, ...any) {}
	m := New(cfg)
	m.RegisterTransport(ViaDirect, Direct{})
	t.Cleanup(m.Close)
	return m
}

func TestCluster_Helpers(t *testing.T) {
	if (*clusterState)(nil).ownExpiry(time.Now()) != "" {
		t.Fatal("nil state")
	}
	if systemError(errors.New("plain")) != "plain" {
		t.Fatal("systemError")
	}
	for in, want := range map[string]string{"00AB": "ab", " 0f ": "f", "000": "", "": ""} {
		if got := canonicalSerial(in); got != want {
			t.Errorf("canonicalSerial(%q) = %q", in, got)
		}
	}
	m := clusterMesh(t, "a")
	if _, ok := m.listedPeer("x"); ok {
		t.Fatal("listed with no cluster")
	}
	if _, err := m.dial("https://127.0.0.1:1", "x", true); err == nil || !strings.Contains(err.Error(), "no hub named x") {
		t.Fatalf("dial an unlisted peer: %v", err)
	}
	if _, err := m.currentCert(); err == nil {
		t.Fatal("a certificate with no cluster")
	}
	if _, err := m.dialCluster(ClusterPeer{Name: "x", Via: "nope"}, false); err == nil || err.Error() != "no transport nope on this node" {
		t.Fatalf("no transport: %v", err)
	}
	if e := m.clusterLinkAllowedLocked(&Link{peer: "x"}); e == nil {
		t.Fatal("a link with no cluster")
	}
	if _, err := m.verifyPeer(tls.ConnectionState{}, "", true); err == nil {
		t.Fatal("verify with no cluster")
	}
	m.armExpiry(&Link{peer: "x"}) // no cluster: nothing armed
	if st := m.clusterStatus(); st.Certificate != nil || st.Listen != "" || st.Revoked == nil {
		t.Fatalf("empty cluster status: %+v", st)
	}
}

// verifyPeer's checks, on a crafted connection state.
func TestCluster_VerifyPeer(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	m := clusterMesh(t, "a")
	own := ca.Issue(t, "a", hubtest.LeafOptions{})
	b := ca.Issue(t, "b", hubtest.LeafOptions{})
	if e := m.SetCluster(ClusterConfig{CA: ca.Cert, Certificate: own.TLS, Peers: []ClusterPeer{{Name: "b", Version: testMasonVersion}}}); e != nil {
		t.Fatal(e)
	}
	state := func(certs ...*x509.Certificate) tls.ConnectionState {
		return tls.ConnectionState{PeerCertificates: certs}
	}
	if leaf, err := m.verifyPeer(state(b.TLS.Leaf, ca.Cert), "b", false); err != nil || leaf != b.TLS.Leaf {
		t.Fatalf("b with an intermediate: %v", err)
	}
	other := hubtest.NewClusterCA(t)
	for _, c := range []struct {
		st     tls.ConnectionState
		expect string
		want   string
	}{
		{state(), "", "no certificate"},
		{state(other.Issue(t, "b", hubtest.LeafOptions{}).TLS.Leaf), "b", "the peer's certificate"},
		{state(ca.Issue(t, "b", hubtest.LeafOptions{Usages: []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}}).TLS.Leaf), "b", "the peer's certificate"},
		{state(b.TLS.Leaf), "c", "node b answered where node c was dialed"},
	} {
		if _, err := m.verifyPeer(c.st, c.expect, false); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", c.want, err)
		}
	}
	// A link registered after its peer left or was revoked is refused.
	m.mu.Lock()
	e1 := m.clusterLinkAllowedLocked(&Link{peer: "zed"})
	m.mu.Unlock()
	if e1 == nil || !strings.Contains(e1.Message, "not in the peer list") {
		t.Fatalf("unlisted: %v", e1)
	}
	if e := m.SetCluster(ClusterConfig{CA: ca.Cert, Certificate: own.TLS, Peers: []ClusterPeer{{Name: "b", Version: testMasonVersion}}, Revoked: []string{"0" + b.Serial}}); e != nil {
		t.Fatal(e)
	}
	m.mu.Lock()
	e2 := m.clusterLinkAllowedLocked(&Link{peer: "b", peerCert: b.TLS.Leaf})
	m.mu.Unlock()
	if e2 == nil || !strings.Contains(e2.Message, "certificate revoked") {
		t.Fatalf("revoked: %v", e2)
	}

	// This node's own certificate expired: every handshake is refused.
	// x509 times are whole seconds.
	short := ca.Issue(t, "a", hubtest.LeafOptions{NotAfter: time.Now().Add(2 * time.Second)})
	if e := m.SetCluster(ClusterConfig{CA: ca.Cert, Certificate: short.TLS, Peers: []ClusterPeer{{Name: "b", Version: testMasonVersion}}}); e != nil {
		t.Fatal(e)
	}
	time.Sleep(time.Until(short.TLS.Leaf.NotAfter) + 100*time.Millisecond)
	if _, err := m.verifyPeer(state(b.TLS.Leaf), "b", false); err == nil || !strings.Contains(err.Error(), "this node's mesh certificate expired at") {
		t.Fatalf("own expired: %v", err)
	}
	if st := m.clusterStatus(); !strings.HasPrefix(st.Error, "mesh certificate expired at") {
		t.Fatalf("status: %+v", st)
	}
}

// SetCluster parses a certificate whose Leaf is unset, and refuses bytes
// that do not parse.
func TestCluster_SetClusterParsesTheLeaf(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	m := clusterMesh(t, "a")
	own := ca.Issue(t, "a", hubtest.LeafOptions{})
	bare := own.TLS
	bare.Leaf = nil
	if e := m.SetCluster(ClusterConfig{CA: ca.Cert, Certificate: bare}); e != nil {
		t.Fatal(e)
	}
	junk := tls.Certificate{Certificate: [][]byte{[]byte("junk")}, PrivateKey: own.Key}
	if e := m.checkCluster(ClusterConfig{CA: ca.Cert, Certificate: junk}, time.Now()); e == nil || !strings.Contains(e.Message, "the mesh certificate:") {
		t.Fatalf("junk: %v", e)
	}
}

// A new CA closes every link; both sides on the new CA relink.
func TestCluster_NewCAClosesLinks(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	b := startClusterHub(t, ca, "b", nil)
	linkAll(t, a, b)
	ca2 := hubtest.NewClusterCA(t)
	a.ca, b.ca = ca2, ca2
	a.leaf, b.leaf = ca2.Issue(t, "a", hubtest.LeafOptions{}), ca2.Issue(t, "b", hubtest.LeafOptions{})
	a.mustSet([]ClusterPeer{b.peer()})
	waitDown(t, a.testHub, "b")
	if p, _ := a.peerStatus(t, "b"); !strings.Contains(p.Error, "the cluster CA changed") && p.State != "connecting" && p.State != "down" {
		t.Fatalf("after the new CA: %+v", p)
	}
	b.mustSet([]ClusterPeer{a.peer()})
	waitLinked(t, a.testHub, "b")
}

// The mesh listener's link handler, called directly: every refusal before
// the WebSocket upgrade.
func TestCluster_AcceptRefusals(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	m := clusterMesh(t, "a")
	own := ca.Issue(t, "a", hubtest.LeafOptions{})
	b := ca.Issue(t, "b", hubtest.LeafOptions{})
	if e := m.SetCluster(ClusterConfig{CA: ca.Cert, Certificate: own.TLS, Peers: []ClusterPeer{{Name: "b", Version: testMasonVersion}}}); e != nil {
		t.Fatal(e)
	}
	call := func(cert *x509.Certificate, hdr ...string) (int, string) {
		req := httptest.NewRequest(http.MethodGet, "/v1/hub/link", nil)
		if cert != nil {
			req.TLS = &tls.ConnectionState{PeerCertificates: []*x509.Certificate{cert}}
		}
		for i := 0; i+1 < len(hdr); i += 2 {
			req.Header.Set(hdr[i], hdr[i+1])
		}
		rec := httptest.NewRecorder()
		m.meshHandler().ServeHTTP(rec, req)
		return rec.Code, rec.Body.String()
	}
	if code, _ := call(nil); code != 401 {
		t.Fatalf("no certificate: %d", code)
	}
	zed := ca.Issue(t, "zed", hubtest.LeafOptions{})
	if code, body := call(zed.TLS.Leaf, headerHub, "zed", headerMasonVersion, testMasonVersion); code != 400 || !strings.Contains(body, "node zed is not in the peer list") {
		t.Fatalf("unlisted: %d %s", code, body)
	}
	// Not a WebSocket upgrade: the accept fails after the checks.
	if code, _ := call(b.TLS.Leaf, headerHub, "b", headerMasonVersion, testMasonVersion); code/100 == 2 {
		t.Fatalf("a plain GET upgraded: %d", code)
	}
	m.Close()
	if code, body := call(b.TLS.Leaf, headerHub, "b", headerMasonVersion, testMasonVersion); code != 503 || !strings.Contains(body, "stopping") {
		t.Fatalf("stopping: %d %s", code, body)
	}
}

// fakeHelloServer accepts one mesh link with leaf and answers its hello
// with hello (none when nil).
func fakeHelloServer(t *testing.T, leaf hubtest.MeshLeaf, hello *Frame) string {
	t.Helper()
	ln, err := tls.Listen("tcp", "127.0.0.1:0", &tls.Config{Certificates: []tls.Certificate{leaf.TLS}, MinVersion: tls.VersionTLS13,
		ClientAuth: tls.RequireAnyClientCert})
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		if hello == nil {
			_ = conn.Close(websocket.StatusNormalClosure, "no hello")
			return
		}
		data, _ := encodeFrame(*hello)
		_ = conn.Write(r.Context(), websocket.MessageText, data)
		_, _, _ = conn.Read(r.Context())
	}), ErrorLog: log.New(io.Discard, "", 0)}
	go func() { _ = srv.Serve(ln) }()
	t.Cleanup(func() { _ = srv.Close() })
	return "https://" + ln.Addr().String()
}

func TestCluster_DialChecksTheHello(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	m := clusterMesh(t, "a")
	own := ca.Issue(t, "a", hubtest.LeafOptions{})
	b := ca.Issue(t, "b", hubtest.LeafOptions{})
	if e := m.SetCluster(ClusterConfig{CA: ca.Cert, Certificate: own.TLS}); e != nil {
		t.Fatal(e)
	}
	for _, c := range []struct {
		hello *Frame
		want  string
	}{
		{nil, "hello"},
		{&Frame{T: frameHello, Name: "zed", MasonVersion: testMasonVersion}, "node zed answered where node b was dialed"},
	} {
		addr := fakeHelloServer(t, b, c.hello)
		if e := m.SetCluster(ClusterConfig{CA: ca.Cert, Certificate: own.TLS, Peers: []ClusterPeer{{Name: "b", Addr: addr, Version: testMasonVersion}}}); e != nil {
			t.Fatal(e)
		}
		// The dialer races this dial; either may meet the fake first.
		_, err := m.dialCluster(ClusterPeer{Name: "b", Addr: addr, Version: testMasonVersion, Via: ViaDirect}, false)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", c.want, err)
		}
	}
}

// A node whose own certificate expired dials no one: its dialer reports it.
func TestCluster_ExpiredDialerWaits(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", nil)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	a.leaf = ca.Issue(t, "a", hubtest.LeafOptions{NotAfter: time.Now().Add(2 * time.Second)})
	a.mustSet([]ClusterPeer{{Name: "b", Addr: "https://" + ln.Addr().String(), Version: testMasonVersion}})
	waitFor(t, "the dialer's expiry", func() bool {
		p, _ := a.peerStatus(t, "b")
		return strings.HasPrefix(p.Error, "mesh certificate expired at")
	})
}

// A peer with no address dials this node, unless it runs Mason 2.17 or
// earlier and its own rule refuses this node's version: the status says so.
func TestNotDialed_NamesAReleasedPeersRule(t *testing.T) {
	for _, x := range []struct {
		peer, own string
		refuses   bool
	}{
		{"2.13.2", "2.18.0", true}, {"2.15.0", "3.0.0", true}, {"1.9.0", "2.10.0", true}, {"2.15.0", "2.13.0", true}, {"2.17.0", "2.30.0", true},
		{"2.17.0", "2.18.0", false}, {"2.18.0", "2.30.0", false}, {"3.0.0", "2.17.0", false}, {"", "2.18.0", false}, {"2.13.2", "dev", false},
	} {
		m := &Mesh{cfg: Config{MasonVersion: x.own}}
		why := m.notDialed(ClusterPeer{Name: "p", Version: x.peer})
		if !strings.HasPrefix(why, "no address: it links by dialing this node") || strings.Contains(why, "which its Mason "+x.peer+" does not do while this node runs "+x.own+": upgrade it") != x.refuses {
			t.Errorf("%s at %s: %s", x.peer, x.own, why)
		}
	}
}

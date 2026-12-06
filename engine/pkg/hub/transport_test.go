package hub

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

// pipeTransport hands the link an in-memory pipe whose far end it copies
// to the address target gives (by default the peer's): what a relay
// transport does, with no network of its own.
type pipeTransport struct {
	dials  atomic.Int32
	fail   atomic.Bool
	target atomic.Pointer[string]
}

func (p *pipeTransport) DialContext(ctx context.Context, peer ClusterPeer) (net.Conn, error) {
	p.dials.Add(1)
	if p.fail.Load() {
		return nil, errors.New("fake transport down")
	}
	hostPort, err := addrHostPort(peer.Addr)
	if t := p.target.Load(); t != nil {
		hostPort, err = *t, nil
	}
	if err != nil {
		return nil, err
	}
	far, err := (&net.Dialer{}).DialContext(ctx, "tcp", hostPort)
	if err != nil {
		return nil, err
	}
	near, end := net.Pipe()
	go func() {
		_, _ = io.Copy(far, end)
		_ = far.Close()
	}()
	go func() {
		_, _ = io.Copy(end, far)
		_ = end.Close()
	}()
	return near, nil
}

func TestTransport_AddrAndDirect(t *testing.T) {
	for in, want := range map[string]string{"https://h:9330": "h:9330", "h:1": "h:1", "https://[::1]:2": "[::1]:2",
		"https://[fe80::1%25en0]:9330": "[fe80::1%en0]:9330"} {
		if got, err := addrHostPort(in); err != nil || got != want {
			t.Errorf("%s: %q %v", in, got, err)
		}
	}
	for _, bad := range []string{"", "http://h:1", "https://h", "https://", "https://[fe80::1%en0]:9330"} {
		if _, err := addrHostPort(bad); err == nil {
			t.Errorf("%q: no error", bad)
		}
	}
	if _, err := (Direct{}).DialContext(context.Background(), ClusterPeer{Name: "x"}); err == nil {
		t.Fatal("Direct dialed no address")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	c, err := (Direct{Timeout: time.Second}).DialContext(context.Background(), ClusterPeer{Name: "x", Addr: "https://" + ln.Addr().String()})
	if err != nil {
		t.Fatal(err)
	}
	_ = c.Close()
}

// A registered transport carries the control link and the bulk links,
// with the same TLS identity checks; its dial errors are retried.
func TestTransport_Pluggable(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	pipe := &pipeTransport{}
	a := startClusterHub(t, ca, "a", testDevices("a-"), withTransport("pipe", pipe))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	c := startClusterHub(t, ca, "c", testDevices("c-"))
	a.bind()
	b.bind()
	c.bind()
	b.mustSet([]ClusterPeer{{Name: "a", Version: testMasonVersion}})
	c.mustSet([]ClusterPeer{{Name: "a", Version: testMasonVersion}})

	// The identity checks hold through it: c answering where b was dialed
	// is refused.
	cAddr := c.mesh.meshListenAddr()
	pipe.target.Store(&cAddr)
	via := b.peer()
	via.Via = "pipe"
	a.mustSet([]ClusterPeer{via})
	waitFor(t, "the refusal through the transport", func() bool {
		p, _ := a.peerStatus(t, "b")
		return strings.Contains(p.Error, "node c answered where node b was dialed")
	})
	if _, e := a.mesh.link("b"); e == nil {
		t.Fatal("linked to the wrong node")
	}
	p, _ := a.peerStatus(t, "b")
	t.Logf("through the pipe transport, node c at b's address is refused: %s", p.Error)

	// Its dial errors are retried with backoff.
	pipe.target.Store(nil)
	pipe.fail.Store(true)
	a.mustSet([]ClusterPeer{via})
	n := pipe.dials.Load()
	waitFor(t, "retries", func() bool { return pipe.dials.Load() >= n+3 })
	if p, _ := a.peerStatus(t, "b"); !strings.Contains(p.Error, "fake transport down") {
		t.Fatalf("status: %+v", p)
	}
	t.Logf("a failing transport is retried with backoff: %d dials so far", pipe.dials.Load()-n)
	pipe.fail.Store(false)
	l := waitLinked(t, a.testHub, "b")
	if !l.outbound || l.address() != via.Addr || !l.dialable.Load() {
		t.Fatalf("link: outbound %t addr %q dialable %t", l.outbound, l.address(), l.dialable.Load())
	}
	t.Logf("the control link to b runs on the pipe transport, verified certificate %s of node %s", SerialText(l.peerCert), MeshName(l.peerCert))

	// A 2 MB blob upload goes over a bulk link through the transport.
	lease := principalHeader("key:7", "testDevices.read", "testDevices.lease")
	code, body := a.front(t, "POST", "/v1/leases", lease, map[string]any{"device": "b-1@b", "holder": "pipe",
		"attach": map[string]any{"platform": "mock"}})
	var la leaseAnswer
	decodeJSON(t, body, &la)
	if code != 200 {
		t.Fatalf("lease: %d %s", code, body)
	}
	blob := make([]byte, 2<<20)
	_, _ = rand.Read(blob)
	sum := sha256.Sum256(blob)
	before := pipe.dials.Load()
	code, body = a.front(t, "PUT", "/v1/devices/b-1@b/blobs/"+hex.EncodeToString(sum[:]), lease, blob, daemon.HeaderLease, la.Lease.ID)
	if code/100 != 2 {
		t.Fatalf("upload: %d %s", code, body)
	}
	if pipe.dials.Load() <= before {
		t.Fatal("the upload did not dial a bulk link")
	}
	waitLogged(t, a.testHub, "bulk link to b for PUT /v1/devices/b-1@b/blobs/")
	t.Logf("a 2 MB blob upload to b-1@b: %d, on a bulk link through the transport (dials %d → %d)", code, before, pipe.dials.Load())
}

// The side that holds the inbound link takes its peer's address from the
// list, probes it, and opens its bulk links there through the transport.
func TestTransport_InboundBulkLinks(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	tb := &countingTransport{}
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"), withTransport(ViaDirect, tb))
	a.bind()
	b.bind()
	a.mustSet([]ClusterPeer{b.peer()})
	b.mustSet([]ClusterPeer{a.peer()})
	var l *Link
	waitFor(t, "b's inbound link from a", func() bool {
		x, e := b.mesh.link("a")
		if e == nil && !x.outbound {
			l = x
			return true
		}
		return false
	})
	waitFor(t, "the probe", func() bool { return l.dialable.Load() })
	if l.address() != a.peer().Addr {
		t.Fatalf("b's link to a is at %q", l.address())
	}
	t.Logf("b holds a's inbound link at a's listed address %s, probed dialable", l.address())
	p := principalHeader("key:7", "testDevices.read", "testDevices.lease")
	before := tb.dials.Load()
	b.front(t, "GET", "/v1/devices/a-1@a/stream", p, nil)
	waitLogged(t, b.testHub, "bulk link to a for GET /v1/devices/a-1@a/stream")
	blob := make([]byte, 2<<20)
	b.front(t, "PUT", "/v1/devices/a-1@a/blobs/"+strings.Repeat("0", 64), p, blob)
	waitLogged(t, b.testHub, "bulk link to a for PUT /v1/devices/a-1@a/blobs/")
	if tb.dials.Load() < before+2 {
		t.Fatalf("bulk dials %d → %d", before, tb.dials.Load())
	}
	t.Logf("a screen stream and a 2 MB upload made at b ran on bulk links to a (dials %d → %d)", before, tb.dials.Load())

	// With no address for a: the stream is refused, the upload falls back
	// to the control link.
	b.mustSet([]ClusterPeer{{Name: "a", Version: testMasonVersion}})
	if l.address() != "" || l.dialable.Load() {
		t.Fatalf("after the push: %q %t", l.address(), l.dialable.Load())
	}
	before = tb.dials.Load()
	code, body := b.front(t, "GET", "/v1/devices/a-1@a/stream", p, nil)
	if codeIn(body) != daemon.CodePeerUnavailable || !strings.Contains(string(body), ReasonPeerNotDialable) {
		t.Fatalf("stream with no address: %d %s", code, body)
	}
	n := b.logged("bulk link to a for PUT")
	b.front(t, "PUT", "/v1/devices/a-1@a/blobs/"+strings.Repeat("0", 64), p, blob)
	if tb.dials.Load() != before || b.logged("bulk link to a for PUT") != n {
		t.Fatal("a bulk dial with no address")
	}
	t.Logf("with no address for a: the stream is refused (%s), the upload falls back to the control link", ReasonPeerNotDialable)

	// A new address is set on the live link, and probed.
	moved := a.peer()
	moved.Addr = strings.Replace(moved.Addr, "127.0.0.1", "localhost", 1)
	b.mustSet([]ClusterPeer{moved})
	if l.address() != moved.Addr {
		t.Fatalf("address %q", l.address())
	}
	waitFor(t, "the probe of the new address", func() bool { return l.dialable.Load() })
	if x, _ := b.mesh.link("a"); x != l {
		t.Fatal("the link was replaced")
	}
	t.Logf("a new address for a, %s, is set on the live link and probed", l.address())
}

// testRelay plays masond's relay socket: it reads the peer line, then
// bridges the connection to the named peer's mesh listener, as masond and
// the master do through mesh.relay. With refuse set it closes each
// connection at once.
type testRelay struct {
	t       *testing.T
	sock    string
	ln      net.Listener
	refuse  atomic.Bool
	accepts atomic.Int32
	mu      sync.Mutex
	targets map[string]string
	hellos  []relayHello
	// replies are the first bytes each bridged peer answered: its TLS
	// ServerHello.
	replies [][]byte
}

// newTestRelay is a relay at a socket path in dir, not listening yet.
func newTestRelay(t *testing.T, dir string) *testRelay {
	return &testRelay{t: t, sock: filepath.Join(dir, "relay.sock"), targets: map[string]string{}}
}

// startTestRelay is a listening relay.
func startTestRelay(t *testing.T) *testRelay {
	r := newTestRelay(t, shortDir(t))
	r.listen()
	return r
}

// route bridges dials of peer to h's mesh listener.
func (r *testRelay) route(h *clusterHub) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.targets[h.name] = h.mesh.meshListenAddr()
}

func (r *testRelay) listen() {
	ln, err := net.Listen("unix", r.sock)
	if err != nil {
		r.t.Fatal(err)
	}
	r.ln = ln
	r.t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			r.accepts.Add(1)
			if r.refuse.Load() {
				_ = c.Close()
				continue
			}
			go r.bridge(c)
		}
	}()
}

func (r *testRelay) bridge(c net.Conn) {
	br := bufio.NewReader(c)
	line, err := br.ReadBytes('\n')
	var hello relayHello
	if err == nil {
		err = json.Unmarshal(line, &hello)
	}
	r.mu.Lock()
	target := r.targets[hello.Peer]
	if err == nil {
		r.hellos = append(r.hellos, hello)
	}
	r.mu.Unlock()
	if err != nil || target == "" {
		_ = c.Close()
		return
	}
	far, err := net.Dial("tcp", target)
	if err != nil {
		_ = c.Close()
		return
	}
	go func() {
		// The rest of br holds the first bytes of the TLS handshake.
		_, _ = io.Copy(far, br)
		_ = far.Close()
	}()
	go func() {
		buf := make([]byte, 16<<10)
		if n, err := far.Read(buf); err == nil {
			r.mu.Lock()
			r.replies = append(r.replies, append([]byte(nil), buf[:n]...))
			r.mu.Unlock()
			_, _ = c.Write(buf[:n])
			_, _ = io.Copy(c, far)
		}
		_ = c.Close()
	}()
}

// dials counts the dials of peer of kind the relay has bridged or turned
// away for want of a route.
func (r *testRelay) dials(peer, kind string) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, h := range r.hellos {
		if h.Peer == peer && h.Kind == kind {
			n++
		}
	}
	return n
}

// tls13Replies counts the bridged answers that are a TLS 1.3 ServerHello:
// a handshake record whose supported_versions extension names 0x0304.
func (r *testRelay) tls13Replies() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	n := 0
	for _, b := range r.replies {
		if len(b) > 5 && b[0] == 0x16 && b[5] == 0x02 && bytes.Contains(b, []byte{0x00, 0x2b, 0x00, 0x02, 0x03, 0x04}) {
			n++
		}
	}
	return n
}

// relayedPeer is h as a relayed member lists it: via relay, at the
// placeholder address.
func relayedPeer(h *clusterHub) ClusterPeer {
	return ClusterPeer{Name: h.name, Addr: "https://relay.invalid:9330", Version: h.mesh.cfg.MasonVersion, Via: ViaRelay}
}

// G4.1: Relay writes the peer line, naming the kind of link from the
// dial's context, and hands back the connection; it never reads the
// peer's address; a missing socket is a dial error.
func TestTransport_RelayDial(t *testing.T) {
	dir := shortDir(t)
	sock := filepath.Join(dir, "relay.sock")
	if _, err := (Relay{Socket: sock}).DialContext(context.Background(), ClusterPeer{Name: "b"}); err == nil {
		t.Fatal("dialed a missing socket")
	}
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	for _, c := range []struct {
		ctx  context.Context
		want string
	}{
		{context.Background(), `{"peer":"b","kind":"control"}`},
		{withBulkDial(context.Background(), false), `{"peer":"b","kind":"control"}`},
		{withBulkDial(context.Background(), true), `{"peer":"b","kind":"bulk"}`},
	} {
		conn, err := (Relay{Socket: sock}).DialContext(c.ctx, ClusterPeer{Name: "b", Addr: "https://relay.invalid:1", Via: ViaRelay})
		if err != nil {
			t.Fatal(err)
		}
		srv, err := ln.Accept()
		if err != nil {
			t.Fatal(err)
		}
		br := bufio.NewReader(srv)
		line, err := br.ReadString('\n')
		if err != nil || line != c.want+"\n" {
			t.Fatalf("line %q %v, want %s", line, err, c.want)
		}
		// The connection is the socket's: bytes pass both ways.
		_, _ = conn.Write([]byte("ping"))
		buf := make([]byte, 4)
		if _, err := io.ReadFull(br, buf); err != nil || string(buf) != "ping" {
			t.Fatalf("read %q %v", buf, err)
		}
		_, _ = srv.Write([]byte("pong"))
		if _, err := io.ReadFull(conn, buf); err != nil || string(buf) != "pong" {
			t.Fatalf("read back %q %v", buf, err)
		}
		_ = conn.Close()
		_ = srv.Close()
		t.Logf("relay dial: %s", strings.TrimSpace(line))
	}
	if bulkDial(context.Background()) {
		t.Fatal("a plain context is a bulk dial")
	}
}

// G4.3: a peer listed via relay on a node with no relay transport is not
// dialed, and says why; with the transport registered, the next push
// links it.
func TestTransport_RelayRegisteredLater(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	a.bind()
	b.bind()
	b.mustSet([]ClusterPeer{{Name: "a", Version: testMasonVersion}})
	a.mustSet([]ClusterPeer{relayedPeer(b)})
	p, _ := a.peerStatus(t, "b")
	if p.State != "connecting" || p.Error != "no transport relay on this node" || p.Via != ViaRelay {
		t.Fatalf("before: %+v", p)
	}
	t.Logf("with no relay transport: %s, %q", p.State, p.Error)
	r := startTestRelay(t)
	r.route(b)
	a.mesh.RegisterTransport(ViaRelay, Relay{Socket: r.sock})
	a.mustSet([]ClusterPeer{relayedPeer(b)})
	l := waitLinked(t, a.testHub, "b")
	if !l.outbound || r.dials("b", "control") == 0 {
		t.Fatalf("outbound %t, relayed control dials %d", l.outbound, r.dials("b", "control"))
	}
	t.Logf("registered, the next push links b through the relay (%d control dials)", r.dials("b", "control"))
}

// G4.4: a relay dial the socket refuses (no socket yet, or one that
// closes the connection at once) is retried with backoff, and links once
// the socket bridges.
func TestTransport_RelayRefusedBacksOff(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	r := newTestRelay(t, shortDir(t))
	a := startClusterHub(t, ca, "a", testDevices("a-"), withTransport(ViaRelay, Relay{Socket: r.sock}))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	a.bind()
	b.bind()
	b.mustSet([]ClusterPeer{{Name: "a", Version: testMasonVersion}})
	a.mustSet([]ClusterPeer{relayedPeer(b)})
	waitFor(t, "the missing socket's error", func() bool {
		p, _ := a.peerStatus(t, "b")
		return p.State != "linked" && strings.Contains(p.Error, "relay.sock")
	})
	p, _ := a.peerStatus(t, "b")
	t.Logf("no relay socket: %s, %q", p.State, p.Error)

	r.refuse.Store(true)
	r.listen()
	r.route(b)
	waitFor(t, "retries against the refusing socket", func() bool { return r.accepts.Load() >= 3 })
	if _, e := a.mesh.link("b"); e == nil {
		t.Fatal("linked through a refusing socket")
	}
	p, _ = a.peerStatus(t, "b")
	t.Logf("a socket that closes each connection: %d dials retried with backoff, %s, %q", r.accepts.Load(), p.State, p.Error)

	r.refuse.Store(false)
	waitLinked(t, a.testHub, "b")
	t.Logf("the socket bridges: a links b after %d relay dials", r.accepts.Load())
}

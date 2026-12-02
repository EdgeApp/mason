package hub

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net"
	"strings"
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

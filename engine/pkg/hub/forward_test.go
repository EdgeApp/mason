package hub

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

func withoutForward() hubOpt { return func(c *Config, _ *daemon.Config) { c.noForward = true } }

// U2 (entry side): a lease that requires portForward is refused at the
// entry when the device's node runs an engine that predates forwarding,
// by name and by a selector that names that hub; a selector over the
// mesh skips such a hub, and cloud devices are refused before routing.
func TestRouter_ForwardVersionSkew(t *testing.T) {
	setupHome(t)
	old := startHub(t, "hub-old", append(testDevices("o"), simDevice("SIM-O")...), withoutForward())
	entry := startHub(t, "hub-new", testDevices("n"), withPeers(old.addr))
	if l := waitLinked(t, entry, "hub-old"); l.forward {
		t.Fatal("an engine without forwarding said it had them")
	}
	if l := waitLinked(t, old, "hub-new"); !l.forward {
		t.Fatal("an engine with forwarding did not say so")
	}
	ctx := context.Background()
	c := entry.client()
	fwd := []string{daemon.RequirePortForward}
	_, err := c.AcquireLease(ctx, daemon.LeaseRequest{Device: "o1@hub-old", Require: fwd})
	if de := wantCode(t, err, daemon.CodeCapabilityUnavailable); de.Message != "o1@hub-old's node runs a Mason without port forwarding" {
		t.Fatalf("named: %q", de.Message)
	}
	_, err = c.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Hub: "hub-old"}, Require: fwd})
	if de := wantCode(t, err, daemon.CodeCapabilityUnavailable); de.Message != "hub hub-old runs a Mason without port forwarding" {
		t.Fatalf("selector naming the hub: %q", de.Message)
	}
	_, err = c.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Location: daemon.LocationCloud}, Require: fwd})
	wantCode(t, err, daemon.CodeCapabilityUnavailable)
	// Over the mesh the old hub is skipped: only the entry's own devices
	// are tried, and its mocks have no address.
	_, err = c.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "mock"}, Require: fwd})
	wantCode(t, err, daemon.CodeDeviceNotFound)
	if n := old.count("POST /v1/leases"); n != 0 {
		t.Fatalf("the old hub was asked %d times", n)
	}
	// Without the requirement the old hub's device leases as before.
	res, err := c.AcquireLease(ctx, daemon.LeaseRequest{Device: "o1@hub-old", TTLSec: 60})
	if err != nil || res.Lease.Device != "o1@hub-old" {
		t.Fatalf("plain lease: %+v %v", res, err)
	}
	// So does a selector, over the mesh and naming the old hub.
	for what, sel := range map[string]daemon.LeaseSelector{"over the mesh": {Platform: "ios"}, "naming the hub": {Hub: "hub-old", Platform: "ios"}} {
		if _, err := c.ReleaseLease(ctx, res.Lease.ID); err != nil {
			t.Fatal(err)
		}
		if res, err = c.AcquireLease(ctx, daemon.LeaseRequest{Select: &sel, TTLSec: 60}); err != nil || res.Lease.Device != "SIM-O@hub-old" {
			t.Fatalf("a plain selector %s: %+v %v", what, res, err)
		}
	}
}

// waitDialable waits until h can open bulk links to peer.
func waitDialable(t *testing.T, h *testHub, peer string) *Link {
	t.Helper()
	waitFor(t, h.name+"'s bulk links to "+peer, func() bool { return waitLinked(t, h, peer).dialable.Load() })
	return waitLinked(t, h, peer)
}

// A forwarding lease goes to another hub's device whichever end dialed the
// link, by name and by selector; but only while this hub can dial that
// hub, as the forward's stream will need: a selector takes another hub's
// device instead, and one that matches nothing says so and names the hub
// it passed over.
func TestRouter_ForwardLeaseNeedsADialablePeer(t *testing.T) {
	setupHome(t)
	owner := startHub(t, "hub-a", simDevice("SIM-A"))
	entry := startHub(t, "hub-b", testDevices("b"), withPeers(owner.addr))
	// The entry may learn of this hub from hub-a and dial it too. Of two
	// links the one dialed by the lower name stays: this hub's.
	other := startHub(t, "hub-aa", simDevice("SIM-C"), withPeers(entry.addr))
	l := waitDialable(t, entry, "hub-a")
	if !l.outbound {
		t.Fatal("hub-a was not dialed here")
	}
	waitFor(t, "the link hub-aa dialed", func() bool {
		c := waitLinked(t, entry, "hub-aa")
		return !c.outbound && c.dialable.Load()
	})
	ctx := context.Background()
	try := func(req daemon.LeaseRequest) (string, error) {
		t.Helper()
		req.Require, req.TTLSec = []string{daemon.RequirePortForward}, 60
		res, err := entry.client().AcquireLease(ctx, req)
		if err != nil {
			return "", err
		}
		if _, err := entry.client().ReleaseLease(ctx, res.Lease.ID); err != nil {
			t.Fatal(err)
		}
		return res.Lease.Device, nil
	}
	byName, byHub := daemon.LeaseRequest{Device: "SIM-A@hub-a"}, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Hub: "hub-a", Platform: "ios"}}
	byPlatform := daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "ios"}}
	for what, req := range map[string]daemon.LeaseRequest{"by name": byName, "by hub": byHub} {
		if d, err := try(req); d != "SIM-A@hub-a" {
			t.Fatalf("%s: %q %v", what, d, err)
		}
	}
	l.dialable.Store(false)
	refused := func(what, hub string, req daemon.LeaseRequest) {
		t.Helper()
		_, err := try(req)
		if de := wantCode(t, err, daemon.CodePeerUnavailable); de.Details["reason"] != ReasonPeerNotDialable || de.Details["hub"] != hub ||
			!strings.Contains(de.Message, "for port forwards (its address has not answered a bulk dial)") {
			t.Fatalf("%s: %v", what, de)
		}
	}
	refused("by name", "hub-a", byName)
	refused("by hub", "hub-a", byHub)
	if n := owner.count("POST /v1/leases"); n != 2 {
		t.Fatalf("hub-a was asked for %d leases, want the first 2", n)
	}
	if d, err := try(byPlatform); d != "SIM-C@hub-aa" {
		t.Fatalf("a selector with one hub that cannot be dialed: %q %v", d, err)
	}
	other.stop()
	waitDown(t, entry, "hub-aa")
	for what, sel := range map[string]daemon.LeaseSelector{"a selector with nothing else": {Platform: "ios"}, "a selector nothing matches": {Platform: "tvos"}} {
		_, err := try(daemon.LeaseRequest{Select: &sel})
		if de := wantCode(t, err, daemon.CodeDeviceNotFound); !strings.Contains(de.Message, "matches the selector {platform="+sel.Platform+"}") ||
			!strings.Contains(de.Message, "hub hub-a was passed over") {
			t.Fatalf("%s: %v", what, de)
		}
	}
	l.dialable.Store(true)
	_, err := try(daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "tvos"}})
	if de := wantCode(t, err, daemon.CodeDeviceNotFound); strings.Contains(de.Message, "passed over") {
		t.Fatalf("with every hub dialable: %v", de)
	}
	l.dialable.Store(false)
	// Without the requirement a selector leases there as ever.
	byPlatform.TTLSec = 60
	if res, err := entry.client().AcquireLease(ctx, byPlatform); err != nil || res.Lease.Device != "SIM-A@hub-a" {
		t.Fatalf("a plain selector: %+v %v", res, err)
	}
}

func wantCode(t *testing.T, err error, code daemon.Code) *daemon.Error {
	t.Helper()
	de, ok := err.(*daemon.Error)
	if !ok || de.Code != code {
		t.Fatalf("got %v, want %s", err, code)
	}
	return de
}

// U9: a forward's stream (POST …/forwards/{fid}/connect) is a long-lived
// bulk exchange outside bulkSem.
func TestBulk_ForwardConnectIsLongLived(t *testing.T) {
	connect := httptest.NewRequest(http.MethodPost, "/v1/devices/emulator-5554@hub-b/forwards/f1/connect", nil)
	if !needsBulk(connect) || !isForwardConnect(Request{Method: http.MethodPost, Path: connect.URL.Path}) {
		t.Fatal("connect is not a bulk stream")
	}
	for _, r := range []*http.Request{
		httptest.NewRequest(http.MethodGet, "/v1/devices/x/forwards/f1/connect", nil),
		httptest.NewRequest(http.MethodPost, "/v1/devices/x/forwards", nil),
		httptest.NewRequest(http.MethodPost, "/v1/devices/x/forwards/f1/connect/more", nil),
	} {
		if needsBulk(r) {
			t.Errorf("%s %s: bulk", r.Method, r.URL.Path)
		}
	}
	req := Request{Method: http.MethodPost, Path: "/v1/devices/x@hub-x/forwards/f1/connect"}
	_, err := (&Mesh{}).exchange(context.Background(), &Link{peer: "hub-x"}, req, true)
	if de, ok := err.(*daemon.Error); !ok || de.Code != daemon.CodePeerUnavailable || de.Details["reason"] != ReasonPeerNotDialable ||
		!strings.Contains(de.Message, "hub hub-x is not dialable from this hub for port forwards (it has no address this hub can dial)") {
		t.Fatalf("no address: %v", err)
	}
}

// connectOwner makes hub h answer every forward connect as a device-side
// service would: each chunk read is answered at once with "ack:" and the
// chunk, full duplex, until the body ends.
func connectOwner(h *testHub, got chan<- string) {
	h.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if !daemon.IsForwardConnectPath(r.URL.Path) {
			return false
		}
		rc := http.NewResponseController(w)
		_ = rc.EnableFullDuplex()
		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)
		_ = rc.Flush()
		buf := make([]byte, 64<<10)
		for {
			n, err := r.Body.Read(buf)
			if n > 0 {
				if got != nil {
					got <- r.URL.Path + " " + string(buf[:n])
				}
				_, _ = w.Write(append([]byte("ack:"), buf[:n]...))
				_ = rc.Flush()
			}
			if err != nil {
				return true
			}
		}
	})
}

// U9: across nodes the connect reaches the owning engine on a bulk link
// of its own; a request under 1 KB reaches the device's side and its
// answer comes back before the caller sends anything more, while every
// bulk slot to that peer is taken (uploads running); to an owner the entry
// cannot dial it is refused PEER_UNAVAILABLE peer-not-dialable.
func TestRouter_ForwardConnectAcrossNodes(t *testing.T) {
	setupHome(t)
	owner := startHub(t, "hub-owner", testDevices("o"))
	entry := startHub(t, "hub-entry", testDevices("e"), withPeers(owner.addr))
	l := waitLinked(t, entry, "hub-owner")
	got := make(chan string, 16)
	connectOwner(owner, got)
	// Four uploads hold every bulk slot to the owner.
	sem := entry.mesh.bulkSem("hub-owner")
	for range bulkPerPeer {
		sem <- struct{}{}
	}
	defer func() {
		for range bulkPerPeer {
			<-sem
		}
	}()
	pr, pw := io.Pipe()
	defer pw.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, "http://"+entry.addr+"/v1/devices/o1@hub-owner/forwards/f1/connect", pr)
	req.Header.Set("Authorization", "Bearer "+testToken)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%v: entry %v owner %v", err, entry.logLines(), owner.logLines())
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("connect: %d", res.StatusCode)
	}
	for i, msg := range []string{"GET /index.bundle HTTP/1.1\r\n\r\n", "second"} {
		if _, err := pw.Write([]byte(msg)); err != nil {
			t.Fatal(err)
		}
		select {
		case g := <-got:
			if g != "/v1/devices/o1/forwards/f1/connect "+msg {
				t.Fatalf("the owner read %q", g)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("message %d did not reach the owner before the caller sent more", i)
		}
		want := "ack:" + msg
		buf := make([]byte, len(want))
		if _, err := io.ReadFull(res.Body, buf); err != nil || string(buf) != want {
			t.Fatalf("answer %d: %q %v", i, buf, err)
		}
	}
	if entry.logged("bulk link to hub-owner for POST /v1/devices/o1@hub-owner/forwards/f1/connect") != 1 {
		t.Fatalf("not on a bulk link: %v", entry.logLines())
	}
	_ = pw.Close()
	if rest, _ := io.ReadAll(res.Body); len(rest) != 0 {
		t.Fatalf("after the end: %q", rest)
	}
	// An owner the entry cannot dial: refused, never on the control link.
	l.dialable.Store(false)
	defer l.dialable.Store(true)
	code, body := entry.do(t, http.MethodPost, "/v1/devices/o1@hub-owner/forwards/f1/connect", nil)
	if code != http.StatusServiceUnavailable || codeIn(body) != daemon.CodePeerUnavailable || !strings.Contains(string(body), ReasonPeerNotDialable) ||
		!strings.Contains(string(body), "for port forwards") {
		t.Fatalf("undialable: %d %s", code, body)
	}
	if owner.count("POST /v1/devices/o1/forwards/f1/connect") != 1 {
		t.Fatalf("the owner saw %d connects", owner.count("POST /v1/devices/o1/forwards/f1/connect"))
	}
}

// A connect whose bulk dial fails is refused, not sent on the control
// link.
func TestRouter_ForwardConnectBulkDialFails(t *testing.T) {
	setupHome(t)
	hole, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer hole.Close()
	quick := func(c *Config, _ *daemon.Config) { c.DialTimeout, c.BulkRetry = time.Second, time.Hour }
	a := startHub(t, "hub-a", testDevices("a"), quick)
	b := startHub(t, "hub-b", testDevices("b"), withPeers(a.addr), quick,
		func(c *Config, _ *daemon.Config) { c.Advertise = hole.Addr().String() })
	connectOwner(b, nil)
	l := waitLinked(t, a, "hub-b")
	deadline := time.Now().Add(10 * time.Second)
	for a.logged("bulk links to hub-b at "+hole.Addr().String()+" fail") == 0 {
		if time.Now().After(deadline) {
			t.Fatalf("no failed probe: %v", a.logLines())
		}
		time.Sleep(20 * time.Millisecond)
	}
	l.dialable.Store(true)
	code, body := a.do(t, http.MethodPost, "/v1/devices/b1@hub-b/forwards/f1/connect", nil)
	if codeIn(body) != daemon.CodePeerUnavailable || !strings.Contains(string(body), "its bulk link failed") ||
		a.logged("refusing the forward's stream") != 1 {
		t.Fatalf("bulk dial failed: %d %s %v", code, body, a.logLines())
	}
	if b.count("POST /v1/devices/b1/forwards/f1/connect") != 0 {
		t.Fatal("the connect ran on the control link")
	}
}

// simDevice is a simulator, which its node can forward for.
func simDevice(id string) []daemon.DeviceInfo {
	return []daemon.DeviceInfo{{ID: id, Platform: "ios", Kind: "simulator", Name: "iPhone", State: "booted", Ready: true}}
}

// The cluster mesh, Mason's own: a link says that its peer forwards
// ports whichever end dialed it, and a lease that requires it is granted
// on another node's simulator, by name and by selector.
func TestCluster_ForwardLease(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "hub-a", testDevices("a"))
	b := startClusterHub(t, ca, "hub-b", simDevice("SIM-B"))
	linkAll(t, a, b)
	for h, peer := range map[*clusterHub]string{a: "hub-b", b: "hub-a"} {
		if l := waitLinked(t, h.testHub, peer); !l.forward {
			t.Errorf("%s's link to %s (dialed here: %v) says it cannot forward", h.name, peer, l.outbound)
		}
	}
	alice := principalHeader("account:alice", daemon.PermTestDevicesRead, daemon.PermTestDevicesLease)
	for what, req := range map[string]daemon.LeaseRequest{
		"by name":     {Device: "SIM-B@hub-b"},
		"by selector": {Select: &daemon.LeaseSelector{Platform: "ios"}},
	} {
		req.Require, req.TTLSec = []string{daemon.RequirePortForward}, 60
		code, body := a.front(t, http.MethodPost, "/v1/leases", alice, req)
		var res daemon.LeaseResult
		if code != http.StatusOK || json.Unmarshal(body, &res) != nil || res.Lease.Device != "SIM-B@hub-b" {
			t.Fatalf("%s: %d %s", what, code, body)
		}
		if code, body := a.front(t, http.MethodPost, "/v1/devices/SIM-B@hub-b/forwards", alice, nil, daemon.HeaderLease, res.Lease.ID); code != http.StatusOK {
			t.Fatalf("a forward on the lease %s: %d %s", what, code, body)
		}
		if code, body := a.front(t, http.MethodDelete, "/v1/leases/"+res.Lease.ID, alice, nil); code != http.StatusOK {
			t.Fatalf("release: %d %s", code, body)
		}
	}
}

// A broker's session on one node learns why the owning node refused a
// forward's connect, wherever that node is.
func TestCluster_ForwardSessionRefusals(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "hub-a", simDevice("SIM-A"))
	b := startClusterHub(t, ca, "hub-b", simDevice("SIM-B"))
	linkAll(t, a, b)
	alice := principalHeader("account:alice", daemon.PermTestDevicesRead, daemon.PermTestDevicesLease)
	hc := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(a.dir, "front.sock"))
	}}}
	defer hc.CloseIdleConnections()
	conn, _, err := websocket.Dial(t.Context(), "ws://engine/v1/forwards/session",
		&websocket.DialOptions{HTTPClient: hc, HTTPHeader: http.Header{daemon.HeaderPrincipal: {alice}}})
	if err != nil {
		t.Fatal(err)
	}
	sess, err := wire.Client(websocket.NetConn(context.Background(), conn, websocket.MessageBinary))
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()
	// refusal opens h's stream and returns its last frame.
	refusal := func(h wire.Header) (string, error) {
		t.Helper()
		st, err := sess.OpenStream()
		if err != nil {
			t.Fatal(err)
		}
		if err := wire.WriteLine(st, h); err != nil {
			t.Fatal(err)
		}
		inner, err := wire.InnerServer(st)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { go inner.Close() }()
		_, ended, err := wire.AcceptStream(inner)
		return ended, err
	}
	for _, device := range []string{"SIM-A@hub-a", "SIM-B@hub-b"} {
		code, body := a.front(t, http.MethodPost, "/v1/leases", alice,
			daemon.LeaseRequest{Device: device, Require: []string{daemon.RequirePortForward}, TTLSec: 60})
		var res daemon.LeaseResult
		if code != http.StatusOK || json.Unmarshal(body, &res) != nil {
			t.Fatalf("lease %s: %d %s", device, code, body)
		}
		for h, want := range map[wire.Header]string{
			{Forward: "nope", Device: device, Lease: res.Lease.ID}: wire.EndedRemoved,
			{Forward: "nope", Device: device, Lease: "no-lease"}:   wire.EndedLease,
		} {
			for range 5 {
				if ended, err := refusal(h); ended != want {
					t.Fatalf("%+v: ended %q, %v; want %q", h, ended, err, want)
				}
			}
		}
	}
	// A node the mesh does not know, as none is just after an engine's
	// start, refuses the forward for now, saying why.
	var r *wire.Refusal
	if ended, err := refusal(wire.Header{Forward: "f", Device: "SIM@hub-c", Lease: "l@hub-c"}); ended != "" || !errors.As(err, &r) ||
		r.Code != string(daemon.CodeDeviceNotFound) || !strings.Contains(r.Message, "no hub named hub-c") {
		t.Fatalf("an unknown node: %q %v", ended, err)
	}
}

func withoutToDevice() hubOpt {
	return func(c *Config, _ *daemon.Config) { c.noForwardToDevice = true }
}

// U9: an engine says in its hello that it carries forwards toward the
// device, whichever end dialed. Toward an owner that did not, the entry
// refuses such a create, and any body too large to read, without asking
// the owner; forwards toward the agent are routed as ever, and the entry's
// own devices are its own.
func TestRouter_ForwardToDeviceVersionSkew(t *testing.T) {
	setupHome(t)
	old := startHub(t, "hub-old", simDevice("SIM-O"), withoutToDevice())
	entry := startHub(t, "hub-new", simDevice("SIM-N"), withPeers(old.addr))
	newer := startHub(t, "hub-newer", simDevice("SIM-R"), withPeers(entry.addr))
	if l := waitDialable(t, entry, "hub-old"); !l.forward || l.forwardToDevice {
		t.Fatalf("the older engine: %v %v", l.forward, l.forwardToDevice)
	}
	if l := waitLinked(t, old, "hub-new"); !l.forwardToDevice {
		t.Fatal("the end that was dialed was not told")
	}
	if l := waitDialable(t, entry, "hub-newer"); !l.forwardToDevice {
		t.Fatal("the end that dialed was not told")
	}
	if l := waitLinked(t, newer, "hub-new"); !l.forwardToDevice {
		t.Fatal("a newer engine did not say so")
	}
	create := func(device string, body any) (int, []byte) {
		t.Helper()
		res, err := entry.client().AcquireLease(context.Background(), daemon.LeaseRequest{Device: device, Require: []string{daemon.RequirePortForward}, TTLSec: 60})
		if err != nil {
			t.Fatal(err)
		}
		defer func() {
			if _, err := entry.client().ReleaseLease(context.Background(), res.Lease.ID); err != nil {
				t.Fatal(err)
			}
		}()
		return entry.do(t, http.MethodPost, "/v1/devices/"+device+"/forwards", body, daemon.HeaderLease, res.Lease.ID)
	}
	const older = "SIM-O@hub-old"
	toDevice := daemon.ForwardRequest{Direction: daemon.ForwardToDevice, Target: "tcp:80"}
	big := toDevice
	big.Label = strings.Repeat("l", maxInlineBody)
	bad := daemon.ForwardRequest{Direction: "sideways"}
	for what, c := range map[string]struct {
		body any
		code daemon.Code
		says string
	}{
		"inline":                        {toDevice, daemon.CodeCapabilityUnavailable, older + "'s node runs a Mason without forwarding toward the device"},
		"oversized":                     {big, daemon.CodeUsage, "the body is larger than"},
		"an unknown direction":          {bad, daemon.CodeUsage, "sideways"},
		"a direction of the wrong type": {map[string]any{"direction": 5}, daemon.CodeUsage, "direction"},
		"a target of the wrong type":    {map[string]any{"direction": daemon.ForwardToDevice, "target": 5}, daemon.CodeUsage, "target"},
	} {
		if _, body := create(older, c.body); codeIn(body) != c.code || !strings.Contains(string(body), c.says) {
			t.Errorf("%s: %s", what, body)
		}
	}
	const asked = "POST /v1/devices/SIM-O/forwards"
	if n := old.count(asked); n != 0 {
		t.Fatalf("the older owner was asked %d times", n)
	}
	if code, body := create(older, daemon.ForwardRequest{Label: "metro"}); code != http.StatusOK {
		t.Fatalf("toward the agent: %d %s", code, body)
	}
	if code, body := create(older, "no object"); code != http.StatusBadRequest {
		t.Fatalf("the owner's own refusal: %d %s", code, body)
	}
	if n := old.count(asked); n != 2 {
		t.Fatalf("the older owner was asked %d times, want 2", n)
	}
	// Owners that have them answer for themselves, whatever the size:
	// nothing listens in either simulator.
	for _, device := range []string{"SIM-N", "SIM-R@hub-newer"} {
		for _, req := range []daemon.ForwardRequest{toDevice, big} {
			if _, body := create(device, req); codeIn(body) != daemon.CodeCapabilityUnavailable || strings.Contains(string(body), "runs a Mason") {
				t.Errorf("%s: %s", device, body)
			}
		}
	}
}

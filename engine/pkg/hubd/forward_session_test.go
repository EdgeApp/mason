package hubd

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/hashicorp/yamux"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
)

// sessionEnv is a forwardEnv whose front socket names its callers.
func sessionEnv(t *testing.T) *hubEnv {
	t.Helper()
	return forwardEnv(t, func(c *daemon.Config) { c.PrincipalKey, c.VerifyPrincipal = []byte("k"), testPrincipal })
}

// sessionURL serves env's front socket as sub with perms, for a session.
func sessionURL(t *testing.T, env *hubEnv, sub, perms string) string {
	t.Helper()
	hs := httptest.NewServer(env.signed(sub, perms))
	t.Cleanup(hs.Close)
	return hs.URL + "/v1/forwards/session"
}

// testBroker is the broker's end of a forward session, for tests.
type testBroker struct {
	t    *testing.T
	sess *yamux.Session
}

// dialSession opens a forward session on env's front socket as sub.
func dialSession(t *testing.T, env *hubEnv, sub string) *testBroker {
	t.Helper()
	return dialSessionAs(t, env, sub, permsUse)
}

// dialSessionAs is dialSession for a caller that holds perms.
func dialSessionAs(t *testing.T, env *hubEnv, sub, perms string) *testBroker {
	t.Helper()
	u := sessionURL(t, env, sub, perms)
	conn, _, err := websocket.Dial(t.Context(), "ws"+strings.TrimPrefix(u, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	sess, err := wire.Client(websocket.NetConn(context.Background(), conn, websocket.MessageBinary))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sess.Close() })
	return &testBroker{t: t, sess: sess}
}

// brokerForward is one forward's stream at the broker: each connection the
// node opens is dialed to local.
type brokerForward struct {
	st    *yamux.Stream
	local atomic.Value // string
	ended chan string
	done  chan struct{}
	conns sync.WaitGroup
}

// open opens the stream of forward h, whose connections go to local.
func (b *testBroker) open(h wire.Header, local string) *brokerForward {
	b.t.Helper()
	st, err := b.sess.OpenStream()
	if err != nil {
		b.t.Fatal(err)
	}
	if err := wire.WriteLine(st, h); err != nil {
		b.t.Fatal(err)
	}
	bf := &brokerForward{st: st, ended: make(chan string, 1), done: make(chan struct{})}
	bf.local.Store(local)
	go bf.serve()
	return bf
}

func (bf *brokerForward) serve() {
	defer close(bf.done)
	inner, err := wire.InnerServer(bf.st)
	if err != nil {
		return
	}
	defer inner.Close()
	for {
		st, ended, err := wire.AcceptStream(inner)
		if ended != "" { // with the refusal behind it, if any, as err
			bf.ended <- ended
			return
		}
		if err != nil {
			return
		}
		bf.conns.Add(1)
		go func() {
			defer bf.conns.Done()
			c, err := net.DialTimeout("tcp", bf.local.Load().(string), time.Second)
			if err != nil {
				wire.Refuse(st, wire.Refusal{Code: "DAEMON_UNAVAILABLE", Message: err.Error()})
				return
			}
			_ = wire.Accept(st)
			wire.Pipe(c, st)
		}()
	}
}

// waitEnded waits for the forward's ended frame.
func (bf *brokerForward) waitEnded(t *testing.T) string {
	t.Helper()
	select {
	case r := <-bf.ended:
		return r
	case <-time.After(5 * time.Second):
		t.Fatal("no ended frame")
	}
	return ""
}

// waitClosed waits for the forward's stream to end.
func (bf *brokerForward) waitClosed(t *testing.T) {
	t.Helper()
	select {
	case <-bf.done:
	case <-time.After(5 * time.Second):
		t.Fatal("the forward's stream stayed open")
	}
}

// echoService answers each connection with everything it reads, then
// half-closes; it counts the connections it served.
func echoService(t *testing.T) (string, *sync.WaitGroup) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	var wg sync.WaitGroup
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			wg.Add(1)
			go func() {
				defer wg.Done()
				defer c.Close()
				_, _ = io.Copy(c, c)
				_ = c.(*net.TCPConn).CloseWrite()
			}()
		}
	}()
	return ln.Addr().String(), &wg
}

// waitAttached waits until the forward has the broker's stream.
func waitAttached(t *testing.T, env *hubEnv, lease, fid string) {
	t.Helper()
	waitUntil(t, 5*time.Second, "forward "+fid+" to attach", func() bool { return forwardOf(t, env, lease, fid).view().Attached })
}

// U7 (the engine's side): the session route needs a principal holding
// testDevices.lease and an upgrade; a forward header naming a lease the
// caller does not hold, an unknown forward, or no header at all ends that
// stream only, and the session's other forwards carry on.
func TestForwardSession_Refusals(t *testing.T) {
	env := sessionEnv(t)
	alice, bob := env.front("account:alice", permsUse), env.front("account:bob", permsUse)
	code, e, _ := fwdCall(t, env.local, http.MethodGet, "/v1/forwards/session", "", nil)
	wantCode(t, "no principal", code, e, http.StatusBadRequest, daemon.CodeUsage)
	res, err := http.Get(sessionURL(t, env, "account:alice", daemon.PermTestDevicesRead))
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("without testDevices.lease: %d", res.StatusCode)
	}
	res, err = http.Get(sessionURL(t, env, "account:alice", permsUse))
	if err != nil {
		t.Fatal(err)
	}
	_ = res.Body.Close()
	if res.StatusCode != http.StatusUpgradeRequired {
		t.Fatalf("not an upgrade: %d", res.StatusCode)
	}
	mine := env.lease(alice, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	env.emuAVD = "Pixel_9"
	theirs := env.lease(bob, daemon.LeaseRequest{Device: "emulator-5554", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	fMine := addForward(t, alice, "SIM-UP", mine.Lease.ID, "metro")
	fTheirs := addForward(t, bob, "emulator-5554", theirs.Lease.ID, "metro")
	local, _ := echoService(t)
	b := dialSession(t, env, "account:alice")
	// Another holder's lease: lease-ended, that stream closes.
	stolen := b.open(wire.Header{Forward: fTheirs.ID, Device: "emulator-5554", Lease: theirs.Lease.ID}, local)
	if r := stolen.waitEnded(t); r != wire.EndedLease {
		t.Fatalf("another holder's lease: %q", r)
	}
	stolen.waitClosed(t)
	if forwardOf(t, env, theirs.Lease.ID, fTheirs.ID).view().Attached {
		t.Fatal("another holder's forward was attached")
	}
	// No such forward: removed.
	gone := b.open(wire.Header{Forward: "nope", Device: "SIM-UP", Lease: mine.Lease.ID}, local)
	if r := gone.waitEnded(t); r != wire.EndedRemoved {
		t.Fatalf("an unknown forward: %q", r)
	}
	// A stream that is no header closes alone.
	junk, err := b.sess.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	_, _ = junk.Write([]byte("not a header\n"))
	_ = junk.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := junk.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("a stream without a header: %v", err)
	}
	// The session still carries the caller's own forward.
	b.open(wire.Header{Forward: fMine.ID, Device: "SIM-UP", Lease: mine.Lease.ID}, local)
	waitAttached(t, env, mine.Lease.ID, fMine.ID)
	if got, err := roundTrip(fMine.DevicePort, "hello"); got != "hello" {
		t.Fatalf("own forward: %q %v", got, err)
	}
	env.s.fwd.sessions.mu.Lock()
	n := len(env.s.fwd.sessions.open)
	env.s.fwd.sessions.mu.Unlock()
	if n != 1 {
		t.Fatalf("%d sessions", n)
	}
}

// U8: six forwards of one lease on one session, three concurrent device
// connections on each, each round-trips and half-closes on its own;
// deleting one forward, or one's local service refusing, leaves the other
// five carrying; a 20 MB transfer arrives intact.
func TestForwardSession_SixForwards(t *testing.T) {
	env := sessionEnv(t)
	alice := env.front("account:alice", permsUse)
	l := env.lease(alice, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	b := dialSession(t, env, "account:alice")
	var fws []daemon.Forward
	var bfs []*brokerForward
	for i := range maxForwardsPerLease {
		local, _ := echoService(t)
		fw := addForward(t, alice, "SIM-UP", l.Lease.ID, "svc"+strconv.Itoa(i))
		bfs = append(bfs, b.open(wire.Header{Forward: fw.ID, Device: "SIM-UP", Lease: l.Lease.ID}, local))
		fws = append(fws, fw)
	}
	for _, fw := range fws {
		waitAttached(t, env, l.Lease.ID, fw.ID)
	}
	// Three connections on each forward at once, each its own bytes.
	traffic := func(skip map[int]bool) {
		t.Helper()
		var wg sync.WaitGroup
		errs := make(chan error, 3*len(fws))
		for i, fw := range fws {
			if skip[i] {
				continue
			}
			for c := range 3 {
				wg.Add(1)
				go func() {
					defer wg.Done()
					msg := "forward " + strconv.Itoa(i) + " conn " + strconv.Itoa(c)
					got, err := roundTrip(fw.DevicePort, msg)
					if err != nil || got != msg {
						errs <- errors.New("forward " + strconv.Itoa(i) + ": " + got)
					}
				}()
			}
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			t.Fatal(err)
		}
	}
	traffic(nil)
	// A half-close: the device stops sending and still reads the answer.
	c, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(fws[0].DevicePort))
	if err != nil {
		t.Fatal(err)
	}
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	_, _ = c.Write([]byte("half"))
	_ = c.(*net.TCPConn).CloseWrite()
	if got, _ := io.ReadAll(c); string(got) != "half" {
		t.Fatalf("half-close: %q", got)
	}
	_ = c.Close()
	// 20 MB through one forward arrive intact.
	big := make([]byte, 20<<20)
	_, _ = rand.Read(big)
	got, err := roundTrip(fws[1].DevicePort, string(big))
	if err != nil || len(got) != len(big) || sha256.Sum256([]byte(got)) != sha256.Sum256(big) {
		t.Fatalf("20 MB: %d bytes, %v", len(got), err)
	}
	// One forward deleted: its stream ends, the other five carry on.
	if code, e, _ := fwdCall(t, alice, http.MethodDelete, "/v1/devices/SIM-UP/forwards/"+fws[2].ID, l.Lease.ID, nil); code != http.StatusOK {
		t.Fatalf("delete: %d %v", code, e)
	}
	if r := bfs[2].waitEnded(t); r != wire.EndedRemoved {
		t.Fatalf("deleted: %q", r)
	}
	// One forward's local service gone: its connections close at once.
	bfs[3].local.Store("127.0.0.1:1")
	if got, _ := roundTrip(fws[3].DevicePort, "x"); len(got) != 0 {
		t.Fatalf("refused service answered %q", got)
	}
	traffic(map[int]bool{2: true, 3: true})
}

// U10: a lease's end sends lease-ended on its forwards' streams and closes
// them; another lease's forward on the same session carries on.
func TestForwardSession_LeaseEndClosesOnlyItsStream(t *testing.T) {
	env := sessionEnv(t)
	env.emuAVD = "Pixel_9"
	alice := env.front("account:alice", permsUse)
	l1 := env.lease(alice, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	l2 := env.lease(alice, daemon.LeaseRequest{Device: "emulator-5554", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	local, _ := echoService(t)
	b := dialSession(t, env, "account:alice")
	f1 := addForward(t, alice, "SIM-UP", l1.Lease.ID, "")
	f2 := addForward(t, alice, "emulator-5554", l2.Lease.ID, "")
	bf1 := b.open(wire.Header{Forward: f1.ID, Device: "SIM-UP", Lease: l1.Lease.ID}, local)
	bf2 := b.open(wire.Header{Forward: f2.ID, Device: "emulator-5554", Lease: l2.Lease.ID}, local)
	waitAttached(t, env, l1.Lease.ID, f1.ID)
	waitAttached(t, env, l2.Lease.ID, f2.ID)
	// An open connection on the ending forward.
	c, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(f1.DevicePort))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_, _ = c.Write([]byte("x"))
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.ReadFull(c, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	if _, err := alice.ReleaseLease(t.Context(), l1.Lease.ID); err != nil {
		t.Fatal(err)
	}
	if r := bf1.waitEnded(t); r != wire.EndedLease {
		t.Fatalf("ended %q", r)
	}
	bf1.waitClosed(t)
	if _, err := c.Read(make([]byte, 1)); !errors.Is(err, syscall.ECONNRESET) {
		t.Fatalf("the ended forward's connection, cut before its end: %v, want a reset", err)
	}
	select {
	case <-bf2.done:
		t.Fatal("the other lease's stream closed")
	default:
	}
	if got, err := roundTrip(f2.DevicePort, "still"); got != "still" {
		t.Fatalf("other lease: %q %v", got, err)
	}
	// The hub stop closes the session after its forwards' ended frames.
	env.s.Server.Server.Shutdown("signal TERM")
	<-env.s.Done()
	if r := bf2.waitEnded(t); r != wire.EndedLease {
		t.Fatalf("suspended: %q", r)
	}
	deadline := time.Now().Add(5 * time.Second)
	for !b.sess.IsClosed() {
		if time.Now().After(deadline) {
			t.Fatal("the session outlived the hub")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if env.s.fwd.sessions.add(&yamux.Session{}) {
		t.Fatal("a session was taken after the stop")
	}
}

// A forward's stream outlives the wait for its header: idle for longer,
// it still carries a connection both ways.
func TestForwardSession_OutlivesTheHeaderWait(t *testing.T) {
	prev := forwardHeaderWait
	forwardHeaderWait = 300 * time.Millisecond
	t.Cleanup(func() { forwardHeaderWait = prev })
	env := sessionEnv(t)
	alice := env.front("account:alice", permsUse)
	l := env.lease(alice, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	fw := addForward(t, alice, "SIM-UP", l.Lease.ID, "")
	local, _ := echoService(t)
	dialSession(t, env, "account:alice").open(wire.Header{Forward: fw.ID, Device: "SIM-UP", Lease: l.Lease.ID}, local)
	waitAttached(t, env, l.Lease.ID, fw.ID)
	time.Sleep(2 * forwardHeaderWait)
	if got, err := roundTrip(fw.DevicePort, "later"); got != "later" {
		t.Fatalf("after the header wait: %q %v", got, err)
	}
}

// The connect route itself: a broker gone mid-exchange (the request's
// context ends) drops the link; the forward stays for the next stream.
func TestForwardConnect_ExchangeEnds(t *testing.T) {
	env := sessionEnv(t)
	alice := env.front("account:alice", permsUse)
	l := env.lease(alice, daemon.LeaseRequest{Device: "SIM-UP", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	fw := addForward(t, alice, "SIM-UP", l.Lease.ID, "")
	hs := httptest.NewServer(env.signed("account:alice", permsUse))
	t.Cleanup(hs.Close)
	pr, pw := io.Pipe()
	ctx, cancel := context.WithCancel(t.Context())
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, hs.URL+daemon.ForwardConnectPath("SIM-UP", fw.ID), pr)
	req.Header.Set(daemon.HeaderLease, l.Lease.ID)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	if res.StatusCode != http.StatusOK || res.Header.Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("connect: %d %s", res.StatusCode, res.Header.Get("Content-Type"))
	}
	waitAttached(t, env, l.Lease.ID, fw.ID)
	cancel()
	_ = pw.Close()
	detached := func(what string) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for forwardOf(t, env, l.Lease.ID, fw.ID).view().Attached {
			if time.Now().After(deadline) {
				t.Fatal(what)
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	detached("the link outlived its exchange")
	// The context alone ends it: over a mesh link the body's read may stay
	// blocked after its caller has gone.
	stuck, unstick := io.Pipe()
	defer unstick.Close()
	ctx, cancel = context.WithCancel(t.Context())
	blocked := httptest.NewRequest(http.MethodPost, daemon.ForwardConnectPath("SIM-UP", fw.ID), stuck).WithContext(ctx)
	blocked.SetPathValue("fid", fw.ID)
	returned := make(chan struct{})
	go func() {
		defer close(returned)
		env.s.handleConnectForward(&recordingWriter{header: http.Header{}}, blocked, leaseEntryOf(t, env, l.Lease.ID))
	}()
	waitAttached(t, env, l.Lease.ID, fw.ID)
	cancel()
	select {
	case <-returned:
	case <-time.After(5 * time.Second):
		t.Fatal("the connect outlived its request")
	}
	_ = unstick.Close()
	detached("the link outlived its request")
	// A forward closed before its connect attaches answers with an empty
	// stream.
	f := forwardOf(t, env, l.Lease.ID, fw.ID)
	f.close(wire.EndedRemoved)
	w := &recordingWriter{header: http.Header{}}
	r := httptest.NewRequest(http.MethodPost, daemon.ForwardConnectPath("SIM-UP", fw.ID), strings.NewReader(""))
	r.SetPathValue("fid", fw.ID)
	env.s.handleConnectForward(w, r, leaseEntryOf(t, env, l.Lease.ID))
	if w.status != http.StatusOK || w.body.Len() != 0 {
		t.Fatalf("closed forward: %d %q", w.status, w.body.String())
	}
}

// recordingWriter records an answer, flushes included.
type recordingWriter struct {
	header http.Header
	status int
	body   bytes.Buffer
}

func (w *recordingWriter) Header() http.Header { return w.header }
func (w *recordingWriter) WriteHeader(s int) {
	if w.status == 0 {
		w.status = s
	}
}
func (w *recordingWriter) Write(p []byte) (int, error) {
	w.WriteHeader(http.StatusOK)
	return w.body.Write(p)
}
func (w *recordingWriter) Flush() {}

// The parts of a bridged stream's answer: a refusal is kept, at most
// maxRefusal bytes, and read back as the daemon's error, whose code decides
// whether the broker drops the forward or tries again.
func TestForwardSession_StreamWriter(t *testing.T) {
	w := &streamWriter{header: http.Header{}}
	w.WriteHeader(http.StatusConflict)
	w.WriteHeader(http.StatusOK)
	if n, err := w.Write(bytes.Repeat([]byte("x"), maxRefusal+10)); n != maxRefusal+10 || err != nil || w.body.Len() != maxRefusal {
		t.Fatalf("refusal kept %d", w.body.Len())
	}
	w.header.Set(daemon.HeaderErrorCode, string(daemon.CodePeerUnavailable))
	if e := w.refusal(); e.Code != daemon.CodePeerUnavailable || e.Message != "HTTP 409" {
		t.Fatalf("refusal %+v", e)
	}
	for e, want := range map[*daemon.Error]string{
		daemon.Errorf(daemon.CodePeerUnavailable, "x"):                          "",
		daemon.Errorf(daemon.CodeForbidden, "x"):                                wire.EndedLease,
		daemon.Errorf(daemon.CodeForbidden, "x").WithDetails("permission", "p"): wire.EndedRemoved,
		daemon.Errorf(daemon.CodeDeviceNotFound, "x"):                           wire.EndedRemoved,
		daemon.Errorf(daemon.CodeDeviceNotFound, "x").WithDetails("hub", "h"):   "",
	} {
		if got := endedFor(e); got != want {
			t.Errorf("%v: ended %q, want %q", e, got, want)
		}
	}
	if w.EnableFullDuplex() != nil {
		t.Fatal("full duplex")
	}
	w.Flush()
}

// The daemon serves a request as a principal only on a front socket.
func TestForwardSession_ServeAsPrincipalNeedsFront(t *testing.T) {
	env := forwardEnv(t)
	w := httptest.NewRecorder()
	env.s.ServeAsPrincipal(w, httptest.NewRequest(http.MethodGet, "/v1/status", nil), &daemon.Principal{Sub: "key:1"})
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("no front socket: %d", w.Code)
	}
}

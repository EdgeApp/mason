package forward

import (
	"bufio"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
	"github.com/devicelab-dev/maestro-runner/pkg/fsage"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/forward/forwardtest"
)

// Forwards toward the device: the broker listens here, and the node takes
// one stream per connection.

// toDevice adds a forward toward the device to target and returns it.
func toDevice(t *testing.T, r *running, target, label string, owner int) *Info {
	t.Helper()
	res := call(t, r.p, Request{Op: OpAddToDevice, Device: "sim-1@node-a", Lease: "L1", Target: target, Label: label, OwnerPid: owner})
	if err := res.Err(); err != nil {
		t.Fatalf("add to %s: %v", target, err)
	}
	return res.Forward
}

// ask connects to a forward's local address, sends msg, closes its side and
// returns what comes back.
func ask(t *testing.T, addr, msg string) (string, error) {
	t.Helper()
	c, err := net.Dial("tcp", addr)
	if err != nil {
		t.Fatalf("connecting to the forward: %v", err)
	}
	defer c.Close()
	_ = c.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(c, msg); err != nil {
		return "", err
	}
	_ = c.(*net.TCPConn).CloseWrite()
	got, err := io.ReadAll(c)
	return string(got), err
}

// listening reports whether something listens at addr.
func listening(addr string) bool {
	c, err := net.DialTimeout("tcp", addr, time.Second)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

// freePort is a loopback address nothing listens on.
func freePort(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().String()
}

// U17: an add toward the device listens on 127.0.0.1, at a port the system
// picks or the one given, before it asks the node; any other address and a
// malformed target are USAGE, a port in use fails, and none of them reaches
// the node. A node's refusal closes the listener.
func TestToDevice_Listener(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)

	f := toDevice(t, r, "tcp:8080", "web", os.Getpid())
	host, port, _ := net.SplitHostPort(f.Local)
	if host != "127.0.0.1" || port == "0" || f.Direction != daemon.ForwardToDevice || f.Target != "tcp:8080" || f.DeviceHost != "" || f.DevicePort != 0 || !f.Attached {
		t.Fatalf("added %+v", f)
	}
	want := freePort(t)
	res := call(t, r.p, Request{Op: OpAddToDevice, Device: "sim-1@node-a", Lease: "L1", Target: "devtools", Local: want})
	if res.Err() != nil || res.Forward.Local != want {
		t.Fatalf("at a given port: %+v %v", res.Forward, res.Err())
	}

	held := n.Count()
	for _, c := range []struct {
		target, local string
		code          daemon.Code
		message       string
	}{
		{"tcp:8080", want, daemon.CodeCommandFailed, "address already in use"},
		{"tcp:8080", "0.0.0.0:0", daemon.CodeUsage, "listens on 127.0.0.1:<port> only"},
		{"tcp:8080", "localhost:0", daemon.CodeUsage, "listens on 127.0.0.1:<port> only"},
		{"tcp:8080", "[::1]:0", daemon.CodeUsage, "listens on 127.0.0.1:<port> only"},
		{"tcp:8080", "8080", daemon.CodeUsage, "listens on 127.0.0.1:<port> only"},
		{"tcp:8080", "127.0.0.1:70000", daemon.CodeUsage, "the port is not 0-65535"},
		{"tcp:0", "", daemon.CodeUsage, "tcp:0"},
		{"", "", daemon.CodeUsage, ""},
	} {
		err := call(t, r.p, Request{Op: OpAddToDevice, Device: "sim-1@node-a", Lease: "L1", Target: c.target, Local: c.local}).Err()
		if codeOf(err) != c.code || !strings.Contains(err.Error(), c.message) {
			t.Errorf("%q at %q: %v", c.target, c.local, err)
		}
	}
	if n.Count() != held {
		t.Fatalf("the node was asked: it holds %d forwards, not %d", n.Count(), held)
	}

	given := freePort(t)
	err := call(t, r.p, Request{Op: OpAddToDevice, Device: "sim-1@node-a", Lease: "over", Target: "tcp:8080", Local: given}).Err()
	if codeOf(err) != daemon.CodeLeaseExpired {
		t.Fatalf("on a lease that ended: %v", err)
	}
	if listening(given) {
		t.Fatal("the listener outlived the node's refusal")
	}
}

// A port that a program serves on every address is in use too, though macOS
// would let a listener on 127.0.0.1 bind beside it and take its clients.
func TestToDevice_PortServedOnEveryAddress(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	for network, addr := range map[string]string{"tcp4": "0.0.0.0:0", "tcp": "[::]:0"} {
		ln, err := net.Listen(network, addr)
		if err != nil {
			t.Fatal(err)
		}
		defer ln.Close()
		_, port, _ := net.SplitHostPort(ln.Addr().String())
		err = call(t, r.p, Request{Op: OpAddToDevice, Device: "sim-1@node-a", Lease: "L1", Target: "tcp:8080", Local: "127.0.0.1:" + port}).Err()
		if codeOf(err) != daemon.CodeCommandFailed || !strings.Contains(err.Error(), "address already in use") {
			t.Errorf("beside %s: %v", addr, err)
		}
	}
	if n.Count() != 0 {
		t.Errorf("the node holds %d forwards", n.Count())
	}
}

// U18: each connection made here has a stream of its own, copied both ways;
// one the node refuses ends alone, with the reason in the log; one a node
// opens on such a forward is refused.
func TestToDevice_Carries(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	f := toDevice(t, r, "tcp:8080", "web", os.Getpid())

	open, err := net.Dial("tcp", f.Local)
	if err != nil {
		t.Fatal(err)
	}
	defer open.Close()
	_ = open.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := io.WriteString(open, "fir"); err != nil {
		t.Fatal(err)
	}
	if got, err := ask(t, f.Local, "second"); got != "device:second" {
		t.Fatalf("beside an open connection: %q %v", got, err)
	}
	if got, _ := ask(t, f.Local, forwardtest.RefusedMessage); got != "" {
		t.Fatalf("a refused connection answered %q", got)
	}
	waitFor(t, "the refusal in the log", func() bool {
		return strings.Contains(r.log.String(), "a connection to tcp:8080 was refused: connection refused (DEVICE_ERROR)")
	})
	if _, err := io.WriteString(open, "st"); err != nil {
		t.Fatal(err)
	}
	_ = open.(*net.TCPConn).CloseWrite()
	if got, err := io.ReadAll(open); string(got) != "device:first" {
		t.Fatalf("the connection open all along: %q %v", got, err)
	}
	if got, err := n.Connect(f.Forward, "hi"); got != "" || err == nil || !strings.Contains(err.Error(), "the forward is toward the device") {
		t.Fatalf("a connection from the node: %q %v", got, err)
	}
	big := strings.Repeat("0123456789abcdef", 1<<16)
	if got, err := ask(t, f.Local, big); got != "device:"+big {
		t.Fatalf("1 MiB came back as %d bytes: %v", len(got), err)
	}
}

// U18: the listener closes, and the connections it carries end, on rm, when
// the owner dies and when the lease ends; on rm it does even while the node
// does not confirm the deletion.
func TestToDevice_ListenerCloses(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)

	// carrying opens a connection on f and returns a wait for its end.
	carrying := func(f *Info) (ended func()) {
		c, err := net.Dial("tcp", f.Local)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		if got, err := ask(t, f.Local, "up"); got != "device:up" {
			t.Fatalf("before the end: %q %v", got, err)
		}
		return func() {
			t.Helper()
			_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
			_, err := c.Read(make([]byte, 1))
			var ne net.Error
			if err == nil || errors.As(err, &ne) && ne.Timeout() {
				t.Errorf("a connection outlived its forward: %v", err)
			}
			waitFor(t, "the listener to close", func() bool { return !listening(f.Local) })
		}
	}

	f := toDevice(t, r, "tcp:1", "rm", os.Getpid())
	ended := carrying(f)
	// The owner loop may try first, so every deletion fails until rm answered.
	n.FailDeletes(1 << 20)
	if err := call(t, r.p, Request{Op: OpRemove, Forward: f.Forward}).Err(); err == nil {
		t.Fatal("the failed deletion was not told")
	}
	ended()
	n.FailDeletes(0)
	waitFor(t, "the deletion to be tried again", func() bool { return !n.Has(f.Forward) })

	owner := exec.Command("sleep", "30")
	if err := owner.Start(); err != nil {
		t.Fatal(err)
	}
	f = toDevice(t, r, "tcp:2", "owner", owner.Process.Pid)
	ended = carrying(f)
	_ = owner.Process.Kill()
	_ = owner.Wait()
	ended()
	waitFor(t, "the node's forward to go", func() bool { return !n.Has(f.Forward) })

	f = toDevice(t, r, "tcp:3", "lease", os.Getpid())
	ended = carrying(f)
	n.EndLease("L1")
	ended()
	if ls := call(t, r.p, Request{Op: OpList}).Forwards; len(ls) != 0 {
		t.Fatalf("left: %+v", ls)
	}
}

// U18: while the session to the master is down the listener stays bound and
// closes what connects; the session back, the same address works.
func TestToDevice_Reconnect(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	f := toDevice(t, r, "tcp:8080", "web", os.Getpid())
	n.RefuseSessions(1 << 20)
	n.DropSessions()
	waitFor(t, "the session to drop", func() bool { return call(t, r.p, Request{Op: OpStatus}).Status.Connection == "reconnecting" })
	c, err := net.Dial("tcp", f.Local)
	if err != nil {
		t.Fatalf("the listener closed with the session: %v", err)
	}
	defer c.Close()
	_ = c.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := c.Read(make([]byte, 1)); !errors.Is(err, io.EOF) {
		t.Fatalf("a connection made meanwhile: %v", err)
	}
	n.RefuseSessions(0)
	waitFor(t, "the forward to be attached again", func() bool {
		ls := call(t, r.p, Request{Op: OpList}).Forwards
		return len(ls) == 1 && ls[0].Attached && n.Attached(f.Forward)
	})
	if got, err := ask(t, f.Local, "back"); got != "device:back" {
		t.Fatalf("after the reconnect: %q %v", got, err)
	}
}

// U22: a create answered with another direction or target is deleted on the
// node, again until that is confirmed, its listener closed, and the add
// fails with the sentence the mesh gives for an older node.
func TestToDevice_CheckedAnswer(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	r := startBroker(t, n, nil)
	for name, alter := range map[string]func(*daemon.Forward){
		"no direction":   forwardtest.PredatesToDevice,
		"another target": func(f *daemon.Forward) { f.Target = "tcp:8081" },
	} {
		n.AlterCreates(alter)
		n.FailDeletes(2)
		local := freePort(t)
		err := call(t, r.p, Request{Op: OpAddToDevice, Device: "sim-1", Lease: "L1", Target: "tcp:8080", Local: local}).Err()
		if codeOf(err) != daemon.CodeCapabilityUnavailable || !strings.Contains(err.Error(), "sim-1@node-a's node runs a Mason without forwarding toward the device") {
			t.Fatalf("%s: %v", name, err)
		}
		if listening(local) {
			t.Errorf("%s: the listener stayed", name)
		}
		waitFor(t, "the node's forward to be deleted", func() bool { return n.Count() == 0 && len(call(t, r.p, Request{Op: OpList}).Forwards) == 0 })
	}
	if len(n.Deleted) != 2 {
		t.Errorf("deleted %v", n.Deleted)
	}
}

// A stream its node ends for good, with why, fails the add with that
// sentence and code.
func TestToDevice_ForbiddenStream(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	const why = "a devtools forward needs testDevices.shell"
	n.ForbidStreams(&wire.Refusal{Code: string(daemon.CodeForbidden), Message: why})
	r := startBroker(t, n, nil)
	req := Request{Op: OpAddToDevice, Device: "sim-1@node-a", Lease: "L1", Target: "devtools"}
	if err := call(t, r.p, req).Err(); codeOf(err) != daemon.CodeForbidden || !strings.Contains(err.Error(), "ended before its stream attached: "+why) {
		t.Fatalf("a forbidden stream: %v", err)
	}
	n.ForbidStreams(nil)
	if err := call(t, r.p, req).Err(); err != nil {
		t.Fatalf("once it may: %v", err)
	}
}

// A forward its node no longer has fails the add as gone, not with why an
// earlier stream was refused, which could pass.
func TestToDevice_GoneAfterARefusal(t *testing.T) {
	n := newNode(t)
	n.Lease("L1", "sim-1@node-a")
	n.RefuseStreams(&wire.Refusal{Code: string(daemon.CodePeerUnavailable), Message: "node-b is not linked"})
	r := startBroker(t, n, nil)
	added := make(chan error, 1)
	go func() {
		res, err := Call(r.p, Request{Op: OpAddToDevice, Device: "sim-1@node-a", Lease: "L1", Target: "tcp:80"}, 30*time.Second)
		if err == nil {
			err = res.Err()
		}
		added <- err
	}()
	// The second stream comes once the first one's refusal is noted.
	waitFor(t, "a stream after the refused one", func() bool { return n.StreamsOf("fwd-1") >= 2 })
	n.Forget("fwd-1")
	if err := <-added; codeOf(err) != daemon.CodeDeviceNotFound || strings.Contains(err.Error(), "not linked") {
		t.Fatalf("a forward gone after a refusal: %v", err)
	}
}

// U20: a broker that does not know addToDevice makes Add fail with the
// sentence that says so; its other refusals pass through.
func TestAdd_OlderBroker(t *testing.T) {
	p := PathsFor(shortHome(t), "https://m", "k", "", "")
	if err := p.ensureDir(); err != nil {
		t.Fatal(err)
	}
	ln, err := net.Listen("unix", p.Sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	refusal := func(req Request) *Response {
		if req.Op == OpStatus {
			return &Response{OK: true, Status: &Status{Running: true}}
		}
		// 2.14.1's words.
		return failed(daemon.Errorf(daemon.CodeUsage, "forward broker: unknown op %q", req.Op))
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(c).ReadBytes('\n')
			var req Request
			_ = json.Unmarshal(line, &req)
			if req.Lease == "other" {
				refusal = func(Request) *Response { return failed(daemon.Errorf(daemon.CodeUsage, "something else")) }
			}
			data, _ := json.Marshal(refusal(req))
			_, _ = c.Write(append(data, '\n'))
			_ = c.Close()
		}
	}()
	spawn := func(lock *os.File) error {
		fsage.UnlockFile(lock)
		return errors.New("spawned beside a running broker")
	}
	_, err = Add(p, spawn, Request{Device: "d", Lease: "l", Target: "devtools"}, time.Second)
	if codeOf(err) != daemon.CodeCapabilityUnavailable || !strings.Contains(err.Error(), "the running forward broker is older than this mason and cannot forward toward a device; it exits after its last forward ends") {
		t.Fatalf("an older broker: %v", err)
	}
	res, err := Add(p, spawn, Request{Device: "d", Lease: "l", Local: "127.0.0.1:1"}, time.Second)
	if err != nil || codeOf(res.Err()) != daemon.CodeUsage {
		t.Fatalf("an add toward the agent it refuses: %+v %v", res, err)
	}
	res, err = Add(p, func(*os.File) error { return nil }, Request{Device: "d", Lease: "other", Target: "devtools"}, time.Second)
	if err != nil || codeOf(res.Err()) != daemon.CodeUsage || !strings.Contains(res.Err().Error(), "something else") {
		t.Fatalf("another refusal: %+v %v", res, err)
	}
}

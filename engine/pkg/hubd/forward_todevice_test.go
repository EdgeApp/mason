package hubd

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/hashicorp/yamux"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/wda"
	"github.com/devicelab-dev/maestro-runner/pkg/forward/wire"
)

const permsShell = permsUse + "," + daemon.PermTestDevicesShell

// makeForward posts req on device under lease.
func makeForward(t *testing.T, c *daemon.Client, device, lease string, req daemon.ForwardRequest) (daemon.Forward, int, *daemon.Error) {
	t.Helper()
	code, e, data := fwdCall(t, c, http.MethodPost, "/v1/devices/"+device+"/forwards", lease, req)
	var res daemon.ForwardResult
	if e == nil {
		if err := json.Unmarshal(data, &res); err != nil {
			t.Fatal(err)
		}
	}
	return res.Forward, code, e
}

// addToDevice makes a forward toward device to target, failing the test on
// an error.
func addToDevice(t *testing.T, c *daemon.Client, device, lease, target string) daemon.Forward {
	t.Helper()
	f, code, e := makeForward(t, c, device, lease, daemon.ForwardRequest{Direction: daemon.ForwardToDevice, Target: target})
	if e != nil || f.Direction != daemon.ForwardToDevice || f.Target != target || f.DeviceHost != "" || f.DevicePort != 0 {
		t.Fatalf("forward to %s on %s: %+v %d %v", target, device, f, code, e)
	}
	return f
}

func listForwards(t *testing.T, c *daemon.Client, device, lease string) ([]daemon.Forward, string) {
	t.Helper()
	code, e, data := fwdCall(t, c, http.MethodGet, "/v1/devices/"+device+"/forwards", lease, nil)
	var res daemon.ForwardsResult
	if e != nil || json.Unmarshal(data, &res) != nil {
		t.Fatalf("list %d %v %s", code, e, data)
	}
	return res.Forwards, string(data)
}

func forwardingLease(env *hubEnv, c *daemon.Client, device string) string {
	return env.lease(c, daemon.LeaseRequest{Device: device, Require: []string{daemon.RequirePortForward}, TTLSec: 600}).Lease.ID
}

// emulatorEnv is an env with emulator-5554, reached through an adb server
// whose targets are what serve answers: a connection to copy to, or a FAIL.
func emulatorEnv(t *testing.T, env *hubEnv, serve func(target string) (net.Conn, error)) *hubEnv {
	t.Helper()
	env.mu.Lock()
	env.emuAVD = "Pixel_9"
	env.mu.Unlock()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				var target string
				for range 2 {
					size := make([]byte, 4)
					if _, err := io.ReadFull(c, size); err != nil {
						_ = c.Close()
						return
					}
					n, _ := strconv.ParseInt(string(size), 16, 32)
					req := make([]byte, n)
					_, _ = io.ReadFull(c, req)
					target = string(req)
					if target == "host:transport:emulator-5554" {
						_, _ = io.WriteString(c, "OKAY")
					}
				}
				to, err := serve(target)
				if err != nil {
					_, _ = fmt.Fprintf(c, "FAIL%04x%s", len(err.Error()), err)
					_ = c.Close()
					return
				}
				_, _ = io.WriteString(c, "OKAY")
				wire.Pipe(c, to)
			}()
		}
	}()
	env.s.fwd.adbServer = func() string { return ln.Addr().String() }
	return env
}

func echoTarget(t *testing.T) func(string) (net.Conn, error) {
	addr, _ := echoService(t)
	return func(string) (net.Conn, error) { return net.Dial("tcp", addr) }
}

// deviceBroker is the broker's end of a forward toward the device: it opens
// inner streams, and hears the ended frame.
type deviceBroker struct {
	inner *yamux.Session
	ended chan string
}

// openToward opens the stream of forward f on b's session.
func (b *testBroker) openToward(f daemon.Forward, lease string) *deviceBroker {
	b.t.Helper()
	st, err := b.sess.OpenStream()
	if err != nil {
		b.t.Fatal(err)
	}
	if err := wire.WriteLine(st, wire.Header{Forward: f.ID, Device: f.Device, Lease: lease}); err != nil {
		b.t.Fatal(err)
	}
	inner, err := wire.InnerServer(st)
	if err != nil {
		b.t.Fatal(err)
	}
	b.t.Cleanup(func() { _ = inner.Close() })
	db := &deviceBroker{inner: inner, ended: make(chan string, 1)}
	go func() {
		for {
			_, ended, err := wire.AcceptStream(inner)
			if ended != "" {
				db.ended <- ended
				return
			}
			if err != nil && inner.IsClosed() {
				return
			}
		}
	}()
	return db
}

// conn is one connection made to the broker's listener.
func (db *deviceBroker) conn(t *testing.T) *wire.Conn {
	t.Helper()
	c, err := wire.OpenConn(db.inner)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	_ = c.SetDeadline(time.Now().Add(20 * time.Second))
	return c
}

// ask sends msg on a new connection and reads as many bytes back.
func (db *deviceBroker) ask(t *testing.T, msg string) (string, error) {
	t.Helper()
	c := db.conn(t)
	defer c.Close()
	_, _ = io.WriteString(c, msg)
	buf := make([]byte, len(msg))
	n, err := io.ReadFull(c, buf)
	return string(buf[:n]), err
}

// refusal is why the node refused a new connection.
func (db *deviceBroker) refusal(t *testing.T) string {
	t.Helper()
	_, err := db.conn(t).Read(make([]byte, 1))
	var r *wire.Refusal
	if !errors.As(err, &r) {
		t.Fatalf("not refused: %v", err)
	}
	return r.Message
}

func (db *deviceBroker) waitEnded(t *testing.T, want string) {
	t.Helper()
	select {
	case r := <-db.ended:
		if r != want {
			t.Fatalf("ended %q, want %q", r, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no ended frame")
	}
}

// U1: the direction and target of a create, its answer and the list.
func TestToDevice_Requests(t *testing.T) {
	env := emulatorEnv(t, forwardEnv(t), echoTarget(t))
	lease := forwardingLease(env, env.remote, "emulator-5554")
	for _, req := range []daemon.ForwardRequest{
		{Direction: daemon.ForwardToDevice},
		{Target: "tcp:80"},
		{Direction: daemon.ForwardToAgent, Target: "tcp:80"},
		{Direction: "sideways"},
		{Direction: daemon.ForwardToDevice, Target: "tcp:0"},
		{Direction: daemon.ForwardToDevice, Target: "devtools:x"},
	} {
		_, code, e := makeForward(t, env.remote, "emulator-5554", lease, req)
		wantCode(t, fmt.Sprintf("%+v", req), code, e, http.StatusBadRequest, daemon.CodeUsage)
	}
	// One clock instant: the order is by port, then by id.
	want := map[string]string{}
	for _, target := range []string{"", "tcp:8080", "localabstract:chrome_devtools_remote", ""} {
		req := daemon.ForwardRequest{Target: target}
		if target != "" {
			req.Direction = daemon.ForwardToDevice
		}
		f, _, e := makeForward(t, env.remote, "emulator-5554", lease, req)
		if e != nil {
			t.Fatal(e)
		}
		if toAgent := target == ""; toAgent != (f.Direction == daemon.ForwardToAgent) || toAgent != (f.DevicePort > 0) || toAgent != (f.DeviceHost != "") {
			t.Fatalf("%q: %+v", target, f)
		}
		want[f.ID] = target
	}
	first, raw := listForwards(t, env.remote, "emulator-5554", lease)
	if len(first) != 4 || strings.Count(raw, `"devicePort"`) != 2 || strings.Count(raw, `"deviceHost"`) != 2 {
		t.Fatalf("%s", raw)
	}
	for i, f := range first {
		if want[f.ID] != f.Target || (f.DevicePort == 0) != (i < 2) {
			t.Fatalf("entry %d of %s", i, raw)
		}
	}
	if first[0].ID > first[1].ID {
		t.Fatalf("two of one instant out of order: %s", raw)
	}
	for range 5 {
		if again, _ := listForwards(t, env.remote, "emulator-5554", lease); !slices.Equal(again, first) {
			t.Fatalf("the order changed: %+v", again)
		}
	}
}

// U2: what each kind of device lists, and the refusal of what it does not.
func TestToDevice_Targets(t *testing.T) {
	env := forwardEnv(t)
	tcp, both := []string{"tcp"}, []string{"tcp", "localabstract"}
	for _, c := range []struct {
		d       daemon.DeviceInfo
		targets []string
		reason  string
		forward bool
	}{
		{daemon.DeviceInfo{ID: "A", Platform: "android", Kind: "device", Address: &daemon.DeviceAddress{IPv4: "192.0.2.9"}}, both, "", true},
		{daemon.DeviceInfo{ID: "B", Platform: "android", Kind: "device"}, both, "", false},
		{daemon.DeviceInfo{ID: "emulator-5554", Platform: "android", Kind: "emulator"}, both, "", true},
		{daemon.DeviceInfo{ID: "I", Platform: "ios", Kind: "device", Address: &daemon.DeviceAddress{IPv4: "192.0.2.8"}}, tcp, "", true},
		{daemon.DeviceInfo{ID: "J", Platform: "ios", Kind: "device"}, tcp, "", false},
		{daemon.DeviceInfo{ID: "S", Platform: "ios", Kind: "simulator"}, tcp, "", true},
		{daemon.DeviceInfo{ID: "browser-generic-1", Platform: "web", Kind: daemon.BrowserKind}, []string{"devtools"}, "", true},
		{daemon.DeviceInfo{ID: "arn:x", Platform: "android", Kind: "device", Provider: "devicefarm"}, nil, "cloud device", false},
		{daemon.DeviceInfo{ID: "TV-1", Platform: "ios", Kind: "tv"}, nil, "TV", false},
		{daemon.DeviceInfo{ID: daemon.ComputerID, Platform: daemon.ComputerPlatform, Kind: daemon.ComputerKind}, nil, "computer device", false},
		{daemon.DeviceInfo{ID: "mock-1", Platform: "mock", Kind: "device"}, nil, "mock device", false},
	} {
		d := c.d
		env.s.annotateForward(&d)
		if !slices.Equal(d.ForwardTargets, c.targets) || d.ForwardTargetsReason != c.reason || d.PortForward != c.forward {
			t.Errorf("%s: %v %q, portForward %v", d.ID, d.ForwardTargets, d.ForwardTargetsReason, d.PortForward)
		}
		// By id only what lists neither is refused.
		if e := env.s.forwardRefusal(d); (e != nil) != (c.targets == nil) {
			t.Errorf("%s: a lease by id: %v", d.ID, e)
		}
		if kept := env.s.forwardableOnly([]daemon.DeviceInfo{d}); (len(kept) == 1) != c.forward {
			t.Errorf("%s: a selector keeps %v", d.ID, kept)
		}
		for _, kind := range []string{"tcp", "localabstract", "devtools"} {
			e := targetRefusal(d, kind)
			if slices.Contains(c.targets, kind) != (e == nil) {
				t.Errorf("%s to %s: %v", d.ID, kind, e)
			}
			if e != nil && (e.Code != daemon.CodeCapabilityUnavailable || !strings.HasPrefix(e.Message, d.ID+" cannot forward to "+kind+": ")) {
				t.Errorf("%s to %s: %v", d.ID, kind, e)
			}
		}
	}
	sim := forwardingLease(env, env.remote, "SIM-UP")
	_, code, e := makeForward(t, env.remote, "SIM-UP", sim, daemon.ForwardRequest{Direction: daemon.ForwardToDevice, Target: "localabstract:x"})
	wantCode(t, "a simulator's abstract socket", code, e, http.StatusNotImplemented, daemon.CodeCapabilityUnavailable)
	if e.Message != "SIM-UP cannot forward to localabstract: iOS simulator" {
		t.Fatalf("sentence %q", e.Message)
	}
}

// U2: a phone with no known address is leased by id and takes a forward
// toward it, not one toward the agent; a selector passes over it.
func TestToDevice_PhoneWithoutAnAddress(t *testing.T) {
	env := forwardEnv(t)
	env.mu.Lock()
	env.phones = []daemon.DeviceInfo{{ID: "PHONE-A", Platform: "ios", Kind: "device", Name: "Plain Phone", State: "connected", Ready: true}}
	env.tv = true
	env.mu.Unlock()
	req := []string{daemon.RequirePortForward}
	_, err := env.remote.AcquireLease(t.Context(), daemon.LeaseRequest{Select: &daemon.LeaseSelector{Name: "Plain Phone"}, Require: req})
	wantErrCode(t, err, daemon.CodeDeviceNotFound)
	for _, id := range []string{"TV-1", "mock-1"} {
		_, err = env.local.AcquireLease(t.Context(), daemon.LeaseRequest{Device: id, Require: req})
		wantErrCode(t, err, daemon.CodeCapabilityUnavailable)
	}
	echo, _ := echoService(t)
	var asked []string
	env.s.fwd.iosDialer = func(udid string, port uint16) func(context.Context) (net.Conn, error) {
		asked = append(asked, udid+":"+strconv.Itoa(int(port)))
		return func(context.Context) (net.Conn, error) { return net.Dial("tcp", echo) }
	}
	res := env.lease(env.remote, daemon.LeaseRequest{Device: "PHONE-A", Require: req, TTLSec: 600})
	if d := res.Device; d == nil || d.PortForward || d.PortForwardReason != "no known address" || !slices.Equal(d.ForwardTargets, []string{"tcp"}) {
		t.Fatalf("listed %+v", res.Device)
	}
	_, code, e := makeForward(t, env.remote, "PHONE-A", res.Lease.ID, daemon.ForwardRequest{})
	wantCode(t, "toward the agent", code, e, http.StatusNotImplemented, daemon.CodeCapabilityUnavailable)
	if e.Message != "PHONE-A cannot forward ports: no known address" {
		t.Fatalf("sentence %q", e.Message)
	}
	addToDevice(t, env.remote, "PHONE-A", res.Lease.ID, "tcp:8100")
	if !slices.Equal(asked, []string{"PHONE-A:8100"}) {
		t.Fatalf("dialers for %v", asked)
	}
	if iosPortDialer("PHONE-A", 8100) == nil {
		t.Fatal("no dialer")
	}
}

// U3: six forwards in all, whatever their direction; one toward the device
// takes no port of the node's, and closing it frees its slot.
func TestToDevice_SharedLimit(t *testing.T) {
	env := emulatorEnv(t, forwardEnv(t), echoTarget(t))
	lease := forwardingLease(env, env.remote, "emulator-5554")
	var last daemon.Forward
	for range 3 {
		addForward(t, env.remote, "emulator-5554", lease, "")
		last = addToDevice(t, env.remote, "emulator-5554", lease, "tcp:9000")
	}
	env.s.fwd.ports.mu.Lock()
	used := len(env.s.fwd.ports.used)
	env.s.fwd.ports.mu.Unlock()
	if used != 3 {
		t.Fatalf("%d ports used by 3 forwards toward the agent", used)
	}
	toDevice := daemon.ForwardRequest{Direction: daemon.ForwardToDevice, Target: "tcp:1"}
	for _, req := range []daemon.ForwardRequest{{}, toDevice} {
		_, code, e := makeForward(t, env.remote, "emulator-5554", lease, req)
		wantCode(t, "a seventh", code, e, http.StatusConflict, daemon.CodeForwardLimit)
	}
	if code, e, _ := fwdCall(t, env.remote, http.MethodDelete, "/v1/devices/emulator-5554/forwards/"+last.ID, lease, nil); code != http.StatusOK {
		t.Fatal(e)
	}
	addToDevice(t, env.remote, "emulator-5554", lease, "tcp:9000")
}

// U4: a devtools forward needs testDevices.shell, when it is made and each
// time its stream attaches; no other target does.
func TestToDevice_DevToolsPermission(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON(), func(c *daemon.Config) {
		c.ForwardPorts, c.PrincipalKey, c.VerifyPrincipal = forwardRange(t, 10), []byte("k"), testPrincipal
	})
	env.s.fwd.reads = &fakeReads{admitAll: true}
	emulatorEnv(t, env.hubEnv, echoTarget(t))
	plain, shell := env.front("account:alice", permsUse), env.front("account:alice", permsShell)
	const browser = "browser-generic-1"
	lease := forwardingLease(env.hubEnv, plain, browser)
	devtools := daemon.ForwardRequest{Direction: daemon.ForwardToDevice, Target: "devtools"}
	_, code, e := makeForward(t, plain, browser, lease, devtools)
	wantCode(t, "without the permission", code, e, http.StatusForbidden, daemon.CodeForbidden)
	if e.Message != "a devtools forward needs testDevices.shell" {
		t.Fatalf("sentence %q", e.Message)
	}
	var fs []daemon.Forward
	for range maxForwardsPerLease {
		fs = append(fs, addToDevice(t, shell, browser, lease, "devtools"))
	}
	// The key lost the permission: its broker's stream is told the forward
	// is over, the node lists it no more, and its slot is free.
	b := dialSession(t, env.hubEnv, "account:alice")
	b.openToward(fs[0], lease).waitEnded(t, wire.EndedRemoved)
	if left, raw := listForwards(t, plain, browser, lease); len(left) != maxForwardsPerLease-1 || strings.Contains(raw, fs[0].ID) {
		t.Fatalf("left %s", raw)
	}
	addForward(t, plain, browser, lease, "")
	// The others need the lease alone, whatever the port or socket.
	emu := forwardingLease(env.hubEnv, plain, "emulator-5554")
	for _, target := range []string{"tcp:5555", "tcp:8100", "tcp:6790", "localabstract:webview_devtools_remote_1"} {
		addToDevice(t, plain, "emulator-5554", emu, target)
	}
	f := addToDevice(t, shell, "emulator-5554", emu, "tcp:1")
	if got, err := b.openToward(f, emu).ask(t, "hello"); got != "hello" {
		t.Fatalf("a tcp forward's stream: %q %v", got, err)
	}
	// A local caller has no permissions to lack.
	local := env.lease(env.local, daemon.LeaseRequest{Device: "browser-generic-2", Require: []string{daemon.RequirePortForward}, TTLSec: 600})
	addToDevice(t, env.local, "browser-generic-2", local.Lease.ID, "devtools")
}

// U8: each inner stream is connected to the target and copied both ways;
// one that cannot be connected is refused alone; the 65th is refused; the
// lease's end resets what is open and tells the broker.
func TestToDevice_CarriesConnections(t *testing.T) {
	prev := forwardDialTimeout
	forwardDialTimeout = time.Second
	t.Cleanup(func() { forwardDialTimeout = prev })
	echo := echoTarget(t)
	silent := make(chan struct{})
	t.Cleanup(func() { close(silent) })
	env := emulatorEnv(t, sessionEnv(t), func(target string) (net.Conn, error) {
		switch target {
		case "tcp:1":
			return nil, errors.New("closed")
		case "tcp:2":
			<-silent
			return nil, errors.New("late")
		}
		return echo(target)
	})
	logged := captureLog(t)
	alice := env.front("account:alice", permsUse)
	lease := forwardingLease(env, alice, "emulator-5554")
	b := dialSession(t, env, "account:alice")
	good := addToDevice(t, alice, "emulator-5554", lease, "tcp:9000")
	db := b.openToward(good, lease)
	if got, err := db.ask(t, "hello"); got != "hello" {
		t.Fatalf("%q %v", got, err)
	}
	refusing := b.openToward(addToDevice(t, alice, "emulator-5554", lease, "tcp:1"), lease)
	for range 2 {
		if got := refusing.refusal(t); got != "adb: tcp:1: closed" {
			t.Fatalf("refused %q", got)
		}
	}
	if !strings.Contains(logged(), "refused a connection to tcp:1: adb: tcp:1: closed") {
		t.Fatal("the refusal is not in the log")
	}
	stalled := b.openToward(addToDevice(t, alice, "emulator-5554", lease, "tcp:2"), lease)
	if got := stalled.refusal(t); !strings.Contains(got, "was not answered") {
		t.Fatalf("a dial past its timeout: %q", got)
	}
	// A stream that is no connection ends alone.
	junk, err := db.inner.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(junk, "junk\n")
	var open []*wire.Conn
	for i := range maxForwardConns {
		c := db.conn(t)
		_, _ = io.WriteString(c, "x")
		if _, err := io.ReadFull(c, make([]byte, 1)); err != nil {
			t.Fatalf("connection %d: %v", i, err)
		}
		open = append(open, c)
	}
	if got := db.refusal(t); got != "the forward already carries 64 connections" {
		t.Fatalf("the 65th: %q", got)
	}
	if !strings.Contains(logged(), "closed a connection on arrival: it carries 64 already") {
		t.Fatal("the 65th is not in the log")
	}
	_ = open[0].Close()
	waitUntil(t, 5*time.Second, "a place to be free", func() bool { got, _ := db.ask(t, "y"); return got == "y" })
	if _, err := alice.ReleaseLease(t.Context(), lease); err != nil {
		t.Fatal(err)
	}
	db.waitEnded(t, wire.EndedLease)
	for i, c := range open[1:] {
		if _, err := c.Read(make([]byte, 1)); err == nil || errors.Is(err, yamux.ErrTimeout) {
			t.Fatalf("connection %d outlived the lease: %v", i+1, err)
		}
	}
}

// localClient is a connection of the lessee's, carried over db as the broker
// does it.
func (db *deviceBroker) localClient(t *testing.T) *net.TCPConn {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	c, err := net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	near, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	st, err := wire.OpenConn(db.inner)
	if err != nil {
		t.Fatal(err)
	}
	go wire.Pipe(near, st)
	_ = c.SetDeadline(time.Now().Add(20 * time.Second))
	return c.(*net.TCPConn)
}

// The lease's end in the middle of an answer resets the lessee's connection:
// its reader never takes a part for the whole.
func TestToDevice_CutAnswerIsReset(t *testing.T) {
	env := emulatorEnv(t, sessionEnv(t), echoTarget(t))
	alice := env.front("account:alice", permsUse)
	b := dialSession(t, env, "account:alice")
	for i := range 5 {
		lease := forwardingLease(env, alice, "emulator-5554")
		db := b.openToward(addToDevice(t, alice, "emulator-5554", lease, "tcp:9000"), lease)
		c := db.localClient(t)
		_, _ = io.WriteString(c, "part")
		if _, err := io.ReadFull(c, make([]byte, 4)); err != nil {
			t.Fatal(err)
		}
		if _, err := alice.ReleaseLease(t.Context(), lease); err != nil {
			t.Fatal(err)
		}
		db.waitEnded(t, wire.EndedLease)
		if _, err := c.Read(make([]byte, 1)); !errors.Is(err, syscall.ECONNRESET) {
			t.Fatalf("lease %d ended: read %v, want a reset", i, err)
		}
	}
}

// A forward that closes while a connection is being dialled ends the dial.
func TestToDevice_CloseEndsADial(t *testing.T) {
	env := sessionEnv(t)
	env.s.fwd.reads.(*fakeReads).listens = map[int][]listenSocket{9000: {{pid: 7, v4: true}}}
	alice := env.front("account:alice", permsUse)
	lease := forwardingLease(env, alice, "SIM-UP")
	fw := addToDevice(t, alice, "SIM-UP", lease, "tcp:9000")
	f := forwardOf(t, env, lease, fw.ID)
	dialling, gaveUp := make(chan struct{}), make(chan struct{})
	f.to.dial = func(ctx context.Context) (net.Conn, error) {
		close(dialling)
		<-ctx.Done()
		close(gaveUp)
		return nil, ctx.Err()
	}
	db := dialSession(t, env, "account:alice").openToward(fw, lease)
	db.conn(t)
	<-dialling
	begun := time.Now()
	f.close(wire.EndedRemoved)
	select {
	case <-gaveUp:
	case <-time.After(5 * time.Second):
		t.Fatal("the dial outlived its forward")
	}
	if took := time.Since(begun); took > 3*time.Second {
		t.Fatalf("closed after %v", took)
	}
	if err := f.track(fakeConn{}); !errors.Is(err, errForwardClosed) {
		t.Fatalf("a connection on a closed forward: %v", err)
	}
}

// wholeClose is a connection to a device through a server that closes the
// whole of it once its client ends the sending side, as adb's and usbmuxd do.
type wholeClose struct{ net.Conn }

func (c wholeClose) CloseWrite() error { return c.Close() }

// heldForward makes a forward toward a device of kind, "adb" or "usbmux",
// each of whose connections goes to serve through a wholeClose.
func heldForward(t *testing.T, kind string, serve func(device net.Conn)) (*deviceBroker, *forward) {
	t.Helper()
	env := sessionEnv(t)
	open := func() net.Conn {
		server, device := net.Pipe()
		go serve(device)
		return wholeClose{server}
	}
	id := "emulator-5554"
	if kind == "adb" {
		emulatorEnv(t, env, func(string) (net.Conn, error) { return open(), nil })
	} else {
		id = "PHONE-A"
		env.mu.Lock()
		env.phones = []daemon.DeviceInfo{{ID: id, Platform: "ios", Kind: "device", Name: "Plain Phone", State: "connected", Ready: true}}
		env.mu.Unlock()
		env.s.fwd.iosDialer = func(string, uint16) func(context.Context) (net.Conn, error) {
			return func(context.Context) (net.Conn, error) { return wda.USBMuxConn{Conn: open()}, nil }
		}
	}
	alice := env.front("account:alice", permsUse)
	lease := forwardingLease(env, alice, id)
	fw := addToDevice(t, alice, id, lease, "tcp:9000")
	return dialSession(t, env, "account:alice").openToward(fw, lease), forwardOf(t, env, lease, fw.ID)
}

// A client that ends its sending side after its request gets the answer
// through adb's server and through usbmuxd, and one that has closed gives its
// place to the next once the forward is full.
func TestToDevice_AnswerAfterAHalfClose(t *testing.T) {
	for _, kind := range []string{"adb", "usbmux"} {
		t.Run(kind, func(t *testing.T) {
			asked, answer := make(chan struct{}, 2*maxForwardConns), make(chan struct{})
			db, f := heldForward(t, kind, func(device net.Conn) {
				defer device.Close()
				if _, err := io.ReadFull(device, make([]byte, 4)); err != nil {
					return
				}
				asked <- struct{}{}
				<-answer
				_, _ = io.WriteString(device, "PONG")
			})
			ended := func() (n int) {
				f.mu.Lock()
				defer f.mu.Unlock()
				for _, h := range f.conns {
					if h != nil {
						n++
					}
				}
				return n
			}
			ask := func() *net.TCPConn {
				t.Helper()
				c := db.localClient(t)
				_, _ = io.WriteString(c, "PING")
				_ = c.CloseWrite()
				<-asked
				return c
			}
			var last *net.TCPConn
			for range maxForwardConns {
				last = ask()
			}
			waitUntil(t, 10*time.Second, "every client's end", func() bool { return ended() == maxForwardConns })
			next := ask()
			close(answer)
			for _, c := range []*net.TCPConn{last, next} {
				if got, err := io.ReadAll(c); string(got) != "PONG" || err != nil {
					t.Fatalf("the answer after a half-close: %q %v", got, err)
				}
			}
		})
	}
}

// Once its client has ended, a device that sends nothing for heldSilence loses
// the connection, so a debug server is free for the next client; one that
// answers in pieces, or to a slow reader, is heard to the end.
func TestToDevice_SilentAfterItsClientEnded(t *testing.T) {
	prev := heldSilence
	heldSilence = 400 * time.Millisecond
	t.Cleanup(func() { heldSilence = prev })
	big := strings.Repeat("0123456789abcdef", 1<<20)
	for _, kind := range []string{"adb", "usbmux"} {
		t.Run(kind, func(t *testing.T) {
			freed := make(chan struct{}, 1)
			db, _ := heldForward(t, kind, func(device net.Conn) {
				defer device.Close()
				ask := make([]byte, 4)
				if _, err := io.ReadFull(device, ask); err != nil {
					return
				}
				switch string(ask) {
				case "SLOW":
					for range 6 {
						time.Sleep(heldSilence / 4)
						_, _ = io.WriteString(device, "part")
					}
				case "BIG!":
					_, _ = io.WriteString(device, big)
				default:
					_, _ = io.Copy(io.Discard, device)
					freed <- struct{}{}
				}
			})
			ask := func(what string) *net.TCPConn {
				c := db.localClient(t)
				_, _ = io.WriteString(c, what)
				return c
			}
			// Its client still there, a silent device keeps the connection.
			open := ask("HOLD")
			select {
			case <-freed:
				t.Fatal("closed under its client")
			case <-time.After(2 * heldSilence):
			}
			_ = open.Close()
			select {
			case <-freed:
			case <-time.After(10 * time.Second):
				t.Fatal("the device still has a client that closed")
			}
			slow := ask("SLOW")
			_ = slow.CloseWrite()
			if got, err := io.ReadAll(slow); string(got) != strings.Repeat("part", 6) || err != nil {
				t.Fatalf("an answer in pieces: %q %v", got, err)
			}
			unread := ask("BIG!")
			_ = unread.CloseWrite()
			time.Sleep(2 * heldSilence)
			if got, err := io.ReadAll(unread); string(got) != big || err != nil {
				t.Fatalf("an answer read late: %d bytes of %d, %v", len(got), len(big), err)
			}
		})
	}
}

// U8, toward the agent: the 65th connection is closed on arrival, and the
// others stay.
func TestForward_ConnectionCap(t *testing.T) {
	env := forwardEnv(t)
	lease := forwardingLease(env, env.remote, "SIM-UP")
	fw := addForward(t, env.remote, "SIM-UP", lease, "")
	f := forwardOf(t, env, lease, fw.ID)
	attachBroker(t, f)
	dial := func() net.Conn {
		c, err := net.Dial("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(fw.DevicePort)))
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = c.Close() })
		_ = c.SetDeadline(time.Now().Add(10 * time.Second))
		return c
	}
	var open []net.Conn
	for range maxForwardConns {
		open = append(open, dial())
	}
	waitUntil(t, 10*time.Second, "64 connections", func() bool {
		f.mu.Lock()
		defer f.mu.Unlock()
		return len(f.conns) == maxForwardConns
	})
	if n, err := dial().Read(make([]byte, 1)); n != 0 || err == nil || errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("the 65th: %d %v", n, err)
	}
	for _, c := range []net.Conn{open[0], open[63]} {
		_, _ = io.WriteString(c, "hi")
		buf := make([]byte, 7)
		if _, err := io.ReadFull(c, buf); err != nil || string(buf) != "echo:hi" {
			t.Fatalf("%q %v", buf, err)
		}
	}
}

// simPort is a simulatorPort on reads, whose set is the processes of the
// simulator SIM-1.
func simPort(reads peerReads, port int) *simulatorPort {
	return &simulatorPort{name: "SIM-1", port: port, peers: newPeerSet(reads, peerTarget{kind: fwdSimulator, udid: "SIM-1"})}
}

// U7: only the set's pids are read, a process that started since the set
// was resolved is found, and a listener is dialled at its own family.
func TestToDevice_ListenerLookup(t *testing.T) {
	table := []proc{{pid: 100, ppid: 1, name: "launchd_sim", args: []string{"launchd_sim", "/Devices/SIM-1/data"}}}
	for pid := 101; pid < 105; pid++ {
		table = append(table, proc{pid: pid, ppid: 100, name: "App"})
	}
	for pid := 1000; len(table) < 2000; pid++ {
		table = append(table, proc{pid: pid, ppid: 1, name: "other"})
	}
	reads := &fakeReads{listens: map[int][]listenSocket{
		80:   {{pid: 1500, v4: true}},
		81:   {{pid: 1500, v4: true}, {pid: 102, v4: true, v6: true}, {pid: 103, v4: true, v6: true}, {pid: 103, v4: true}},
		82:   {{pid: 104, v6: true}},
		9000: {{pid: 200, v4: true}},
	}}
	reads.set(table, nil)
	for port, want := range map[int]struct {
		addr string
		pids []int
	}{81: {"127.0.0.1:81", []int{102, 103}}, 82: {"[::1]:82", []int{104}}} {
		addr, pids, err := simPort(reads, port).listener(t.Context())
		if err != nil || addr != want.addr || !slices.Equal(pids, want.pids) {
			t.Errorf("port %d: %s %v %v", port, addr, pids, err)
		}
	}
	p := simPort(reads, 80)
	begun := time.Now()
	_, _, err := p.listener(t.Context())
	if took := time.Since(begun); took > 50*time.Millisecond {
		t.Errorf("%v with %d processes", took, len(table))
	}
	if err == nil || err.Error() != "nothing in SIM-1 listens on port 80" {
		t.Errorf("another process's listener: %v", err)
	}
	reads.mu.Lock()
	for _, pids := range reads.asked {
		if !slices.Equal(pids, []int{100, 101, 102, 103, 104}) {
			t.Errorf("read the sockets of %v", pids)
		}
	}
	reads.mu.Unlock()
	// An app started after the forward was made.
	p = simPort(reads, 9000)
	reads.set(append(slices.Clone(table), proc{pid: 200, ppid: 100, name: "New App"}), nil)
	if addr, pids, err := p.listener(t.Context()); err != nil || addr != "127.0.0.1:9000" || !slices.Equal(pids, []int{200}) {
		t.Errorf("a new process: %s %v %v", addr, pids, err)
	}
	// Reads past the deadline refuse.
	reads.mu.Lock()
	reads.slow = 2 * forwardCheckDeadline
	reads.mu.Unlock()
	if _, _, err := (&simulatorPort{name: "SIM-1", port: 80, peers: &peerSet{reads: reads, target: p.peers.target}}).listener(t.Context()); err == nil || !strings.Contains(err.Error(), "was not found within") {
		t.Errorf("a slow read: %v", err)
	}
	gone, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := p.dial(gone); err == nil {
		t.Error("dialled for a caller that left")
	}
	if _, err := (diagReads{}).listeners(t.Context(), nil, 1); !errors.Is(err, errNoListenerCheck) {
		t.Error(err)
	}
	if _, _, err := simPort(diagReads{}, 1).listener(t.Context()); err == nil || !strings.Contains(err.Error(), "nothing in SIM-1") {
		t.Errorf("without a pid set: %v", err)
	}
}

// diagReads is a platform that has no listener check.
type diagReads struct{ peerReads }

func (diagReads) procs(func(string) bool) ([]proc, error) { return nil, nil }
func (diagReads) listeners(context.Context, []int, int) ([]listenSocket, error) {
	return nil, errNoListenerCheck
}

// U7: a create toward a simulator's port is refused while nothing of its
// own listens there, and checked again for each connection.
func TestToDevice_SimulatorCreate(t *testing.T) {
	env := sessionEnv(t)
	reads := env.s.fwd.reads.(*fakeReads)
	echo, _ := echoService(t)
	port := int(netip.MustParseAddrPort(echo).Port())
	target := "tcp:" + strconv.Itoa(port)
	alice := env.front("account:alice", permsUse)
	lease := forwardingLease(env, alice, "SIM-UP")
	req := daemon.ForwardRequest{Direction: daemon.ForwardToDevice, Target: target}
	_, code, e := makeForward(t, alice, "SIM-UP", lease, req)
	wantCode(t, "nothing listens", code, e, http.StatusNotImplemented, daemon.CodeCapabilityUnavailable)
	if want := "nothing in SIM-UP listens on port " + strconv.Itoa(port); e.Message != want {
		t.Fatalf("sentence %q", e.Message)
	}
	set := func(l map[int][]listenSocket) { reads.mu.Lock(); reads.listens = l; reads.mu.Unlock() }
	set(map[int][]listenSocket{port: {{pid: 7, v4: true}}})
	db := dialSession(t, env, "account:alice").openToward(addToDevice(t, alice, "SIM-UP", lease, target), lease)
	if got, err := db.ask(t, "ping"); got != "ping" {
		t.Fatalf("%q %v", got, err)
	}
	set(nil)
	if got := db.refusal(t); got != "nothing in SIM-UP listens on port "+strconv.Itoa(port) {
		t.Fatalf("after the app stopped: %q", got)
	}
}

// selfReads are macOS's own reads with this test's process as the
// simulator SIM-1.
type selfReads struct{ peerReads }

func (selfReads) procs(func(string) bool) ([]proc, error) {
	return []proc{{pid: os.Getpid(), ppid: 1, name: "launchd_sim", args: []string{"launchd_sim", "/Devices/SIM-1/data"}}}, nil
}

// U7 on macOS, with real sockets: this process's listeners are found on
// both families, and neither a connected socket on the port nor another
// process's listener is.
func TestToDevice_RealListeners(t *testing.T) {
	if runtime.GOOS != "darwin" {
		if l, err := platformPeerReads().listeners(t.Context(), nil, 1); l != nil || !errors.Is(err, errNoListenerCheck) {
			t.Fatalf("%v %v", l, err)
		}
		t.Skip("simulators exist only on macOS")
	}
	reads := selfReads{platformPeerReads()}
	for _, c := range []struct{ network, at, want string }{
		{"tcp4", "127.0.0.1:0", "127.0.0.1"}, {"tcp4", "0.0.0.0:0", "127.0.0.1"}, {"tcp6", "[::1]:0", "::1"}, {"tcp", ":0", "127.0.0.1"},
	} {
		ln, err := net.Listen(c.network, c.at)
		if err != nil {
			t.Fatal(err)
		}
		port := ln.Addr().(*net.TCPAddr).Port
		go func() {
			for {
				s, err := ln.Accept()
				if err != nil {
					return
				}
				go func() { _, _ = io.Copy(s, s); _ = s.Close() }()
			}
		}()
		p := simPort(reads, port)
		addr, pids, err := p.listener(t.Context())
		if err != nil || addr != net.JoinHostPort(c.want, strconv.Itoa(port)) || !slices.Equal(pids, []int{os.Getpid()}) {
			t.Errorf("%s %s: %s %v %v", c.network, c.at, addr, pids, err)
		}
		conn, err := p.dial(t.Context())
		if err != nil {
			t.Errorf("%s %s: %v", c.network, c.at, err)
			_ = ln.Close()
			continue
		}
		// With the listener gone the accepted end still has the port.
		_ = ln.Close()
		if _, _, err := p.listener(t.Context()); err == nil || !strings.HasPrefix(err.Error(), "nothing in SIM-1") {
			t.Errorf("%s %s: a connected socket passed for a listener: %v", c.network, c.at, err)
		}
		_ = conn.Close()
	}
	if l, err := platformPeerReads().listeners(t.Context(), []int{1 << 30}, 80); len(l) != 0 || err != nil {
		t.Errorf("a pid that is gone: %v %v", l, err)
	}
	port, _ := otherListener(t)
	if _, err := simPort(reads, port).dial(t.Context()); err == nil || !strings.HasPrefix(err.Error(), "nothing in SIM-1") {
		t.Errorf("another process's listener: %v", err)
	}
}

// U7 on macOS: with the app on every address and another process on
// 127.0.0.1 at the same port, that process gets the connection: it is
// refused, and the process no byte. An app that accepts late is served, and
// one that never does is refused at the dial's end.
func TestToDevice_AcceptedEnd(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("simulators exist only on macOS")
	}
	reads := selfReads{platformPeerReads()}
	port, heard := otherListener(t)
	app, err := net.Listen("tcp", ":"+strconv.Itoa(port))
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 500*time.Millisecond)
	defer cancel()
	want := "no process of SIM-1 accepted the connection on port " + strconv.Itoa(port)
	if _, err := simPort(reads, port).dial(ctx); err == nil || err.Error() != want {
		t.Fatalf("a connection another process took: %v", err)
	}
	if got := heard(); got != "0" {
		t.Fatalf("the other process read %s bytes", got)
	}

	late, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer late.Close()
	latePort := late.Addr().(*net.TCPAddr).Port
	accepted := make(chan net.Conn, 1)
	go func() { time.Sleep(time.Second); c, _ := late.Accept(); accepted <- c }()
	c, err := simPort(reads, latePort).dial(t.Context())
	if err != nil {
		t.Fatalf("an app that accepts after 1 s: %v", err)
	}
	defer c.Close()
	defer (<-accepted).Close()
	ctx2, cancel2 := context.WithTimeout(t.Context(), 300*time.Millisecond)
	defer cancel2()
	if _, err := simPort(reads, latePort).dial(ctx2); err == nil || !strings.HasPrefix(err.Error(), "no process of SIM-1 accepted") {
		t.Fatalf("an app that never accepts: %v", err)
	}
}

// lateAccept is reads whose accepted end shows only at the second look at
// each connection.
type lateAccept struct {
	*fakeReads
	mu     sync.Mutex
	looked map[netip.AddrPort]bool
}

func (l *lateAccept) owner() socketOwner { return l }

func (l *lateAccept) owns(_ context.Context, _ []int, _, local netip.AddrPort) (bool, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	seen := l.looked[local]
	l.looked[local] = true
	return seen, nil
}

// An accepted end missed at the first look costs a connection a millisecond
// or so, not the longest wait between two looks.
func TestToDevice_AcceptedSoon(t *testing.T) {
	addr, _ := echoService(t)
	port := int(netip.MustParseAddrPort(addr).Port())
	reads := &lateAccept{fakeReads: &fakeReads{listens: map[int][]listenSocket{port: {{pid: 7, v4: true}}},
		table: []proc{{pid: 7, ppid: 1, name: "launchd_sim", args: []string{"launchd_sim", "/Devices/SIM-1/data"}}}}, looked: map[netip.AddrPort]bool{}}
	sim := simPort(reads, port)
	fastest := time.Hour
	for range 20 { // a busy machine slows some
		begun := time.Now()
		c, err := sim.dial(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		fastest = min(fastest, time.Since(begun))
		_ = c.Close()
	}
	if fastest >= acceptedMost {
		t.Fatalf("the fastest of 20 connections took %v", fastest)
	}
}

const otherListenerEnv = "MASON_TEST_OTHER_LISTENER"

// otherListener starts another process that listens on 127.0.0.1, at the
// port returned; heard waits for its first connection to end and says how
// many bytes it carried.
func otherListener(t *testing.T) (port int, heard func() string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestOtherListenerProcess$")
	cmd.Env = append(os.Environ(), otherListenerEnv+"=1")
	out, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	sc := bufio.NewScanner(out)
	line := func(key string) string {
		for sc.Scan() {
			if v, ok := strings.CutPrefix(sc.Text(), key+"="); ok {
				return v
			}
		}
		t.Fatalf("the other process never said its %s", key)
		return ""
	}
	port, _ = strconv.Atoi(line("port"))
	return port, func() string { return line("bytes") }
}

// TestOtherListenerProcess is otherListener's process, no test of its own.
func TestOtherListenerProcess(t *testing.T) {
	if os.Getenv(otherListenerEnv) == "" {
		t.Skip("run by otherListener")
	}
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	fmt.Printf("port=%d\n", ln.Addr().(*net.TCPAddr).Port)
	c, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	n, _ := io.Copy(io.Discard, c)
	fmt.Printf("bytes=%d\n", n)
	time.Sleep(time.Minute)
}

// devToolsDriver is a browser driver with a DevTools endpoint.
type devToolsDriver struct {
	core.Driver
	h http.Handler
}

func (d *devToolsDriver) DevToolsHandler() http.Handler { return d.h }

// wrappedDriver is a driver layer over another.
type wrappedDriver struct {
	core.Driver
}

func (d wrappedDriver) Inner() core.Driver { return d.Driver }

// U10: no DevTools on a node without a source, nor from a driver without
// the endpoint.
func TestToDevice_NoDevTools(t *testing.T) {
	s := &Server{}
	if _, err := s.devToolsOf("browser-generic-1"); err == nil || err.Error() != "this node serves no DevTools" {
		t.Fatalf("no source: %v", err)
	}
	for name, d := range map[string]core.Driver{"no endpoint": &fpDriver{}, "a nil endpoint": &devToolsDriver{}} {
		done := s.browserOpened("b", d, nil)
		if _, err := s.browserDevTools("b"); !errors.Is(err, errNoDevTools) {
			t.Errorf("%s: %v", name, err)
		}
		done()
	}
	// A browser opened again before the first one's cleanup stays open.
	first := s.browserOpened("b", &fpDriver{}, nil)
	var cleaned int
	second := s.browserOpened("b", wrappedDriver{&devToolsDriver{h: http.NotFoundHandler()}}, func() { cleaned++ })
	first()
	if h, err := s.browserDevTools("b"); h == nil || err != nil {
		t.Fatalf("after the first's cleanup: %v", err)
	}
	second()
	if _, err := s.browserDevTools("b"); err == nil || err.Error() != "no browser is open on b" || cleaned != 1 {
		t.Fatalf("after the second's: %v, %d cleanups", err, cleaned)
	}
}

// U16: each connection of a devtools forward is HTTP served by the driver
// of the browser open on the device at that moment.
func TestToDevice_DevToolsServed(t *testing.T) {
	var opened atomic.Int32
	var hijacked sync.WaitGroup
	env := newBrowserEnv(t, allSets, macProbeJSON(), func(c *daemon.Config) {
		c.ForwardPorts, c.PrincipalKey, c.VerifyPrincipal = forwardRange(t, 10), []byte("k"), testPrincipal
	})
	const browser = "browser-generic-1"
	alice := env.front("account:alice", permsShell)
	lease := forwardingLease(env.hubEnv, alice, browser)
	// The session's caller needs the permission as well.
	b := dialSessionAs(t, env.hubEnv, "account:alice", permsShell)
	db := b.openToward(addToDevice(t, alice, browser, lease, "devtools"), lease)
	if got := db.refusal(t); got != "no browser is open on "+browser {
		t.Fatalf("before an attach: %q", got)
	}
	if _, err := alice.Attach(t.Context(), browser, daemon.AttachConfig{}); err != nil {
		t.Fatal(err)
	}
	if got := db.refusal(t); got != "this node serves no DevTools" {
		t.Fatalf("the mock driver: %q", got)
	}
	// The same browser, its driver with an endpoint.
	env.s.browserLocal.mu.Lock()
	open := env.s.browserLocal.drivers[browser]
	open.driver = &devToolsDriver{Driver: open.driver, h: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		opened.Add(1)
		if r.URL.Path != "/hijack" {
			_, _ = fmt.Fprintf(w, "%s at %s", r.URL.Path, r.Host)
			return
		}
		hijacked.Add(1)
		defer hijacked.Done()
		c, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer c.Close()
		_, _ = io.WriteString(c, "HTTP/1.1 101 Switching Protocols\r\n\r\n")
		_, _ = io.Copy(c, c)
	})}
	env.s.browserLocal.mu.Unlock()
	client := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		DialContext: func(context.Context, string, string) (net.Conn, error) { return wire.OpenConn(db.inner) }}}
	defer client.CloseIdleConnections()
	for range 2 { // the second on the first's connection
		res, err := client.Get("http://127.0.0.1:9222/json/list")
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		_ = res.Body.Close()
		if string(body) != "/json/list at 127.0.0.1:9222" {
			t.Fatalf("%s", body)
		}
	}
	f := forwardOf(t, env.hubEnv, lease, mustOnly(t, alice, browser, lease).ID)
	conns := func() int { f.mu.Lock(); defer f.mu.Unlock(); return len(f.conns) }
	if n := conns(); n != 1 {
		t.Fatalf("%d connections for two requests of one client", n)
	}
	// A connection the handler takes over lasts until the lease ends.
	ws := db.conn(t)
	_, _ = io.WriteString(ws, "GET /hijack HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
	r := bufio.NewReader(ws)
	for {
		line, err := r.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if line == "\r\n" {
			break
		}
	}
	_, _ = io.WriteString(ws, "frame\n")
	if got, err := r.ReadString('\n'); got != "frame\n" {
		t.Fatalf("%q %v", got, err)
	}
	client.CloseIdleConnections()
	waitUntil(t, 5*time.Second, "the idle connection to go", func() bool { return conns() == 1 })
	if err := alice.Detach(t.Context(), browser); err != nil {
		t.Fatal(err)
	}
	if got := db.refusal(t); got != "no browser is open on "+browser {
		t.Fatalf("after a detach: %q", got)
	}
	if _, err := alice.ReleaseLease(t.Context(), lease); err != nil {
		t.Fatal(err)
	}
	ended := make(chan struct{})
	go func() { hijacked.Wait(); close(ended) }()
	select {
	case <-ended:
	case <-time.After(5 * time.Second):
		t.Fatal("a taken-over connection outlived the lease")
	}
}

// A client that keeps its connection through a detach is told that no browser
// is open, and gets the next browser's pages once one is.
func TestToDevice_DevToolsOfTheNextBrowser(t *testing.T) {
	const browser = "b"
	s := &Server{}
	s.devtools = s.browserDevTools
	pages := func(name string) core.Driver {
		return &devToolsDriver{h: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { _, _ = io.WriteString(w, name) })}
	}
	near, far := net.Pipe()
	defer near.Close()
	_ = near.SetDeadline(time.Now().Add(10 * time.Second))
	go serveDevTools(far, s.openDevTools(browser))
	r := bufio.NewReader(near)
	get := func(status int, want string) {
		t.Helper()
		_, _ = io.WriteString(near, "GET /json/list HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
		res, err := http.ReadResponse(r, nil)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(res.Body)
		if got := strings.TrimSpace(string(body)); res.StatusCode != status || got != want {
			t.Fatalf("%d %q, want %d %q", res.StatusCode, got, status, want)
		}
	}
	detach := s.browserOpened(browser, pages("first"), nil)
	get(http.StatusOK, "first")
	detach()
	get(http.StatusBadGateway, "no browser is open on "+browser)
	defer s.browserOpened(browser, pages("second"), nil)()
	get(http.StatusOK, "second")
}

func mustOnly(t *testing.T, c *daemon.Client, device, lease string) daemon.Forward {
	t.Helper()
	fs, raw := listForwards(t, c, device, lease)
	if len(fs) != 1 {
		t.Fatalf("%s", raw)
	}
	return fs[0]
}

// A handler that panics ends its connection alone, with a line in the log.
func TestToDevice_DevToolsPanic(t *testing.T) {
	logged := captureLog(t)
	near, far := net.Pipe()
	done := make(chan struct{})
	go func() {
		defer close(done)
		serveDevTools(far, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic("broken page") }))
	}()
	_, _ = io.WriteString(near, "GET / HTTP/1.1\r\nHost: x\r\n\r\n")
	_, _ = io.ReadAll(near)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("still serving")
	}
	if !strings.Contains(logged(), "devtools forward:") || !strings.Contains(logged(), "broken page") {
		t.Fatalf("log %s", logged())
	}
}

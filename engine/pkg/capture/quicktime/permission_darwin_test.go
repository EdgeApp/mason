//go:build darwin

package quicktime

import (
	"context"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
)

// permTest is a permission config on a short socket directory, launching
// the fake helper, with a fake clock that sleep advances.
type permTest struct {
	cfg   permissionConfig
	tmp   string
	mu    sync.Mutex
	clock time.Time
	slept []time.Duration
}

func newPermTest(t *testing.T, f *fakeHelper) *permTest {
	t.Helper()
	tmp, err := os.MkdirTemp("/tmp", "qp")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(tmp) })
	p := &permTest{tmp: tmp, clock: time.Unix(1_800_000_000, 0)}
	p.cfg = permissionConfig{
		app:    func() (string, error) { return "/fake/MaestroDCapture.app", nil },
		launch: f.launchPermission,
		tmpDir: func() string { return tmp },
		now:    func() time.Time { p.mu.Lock(); defer p.mu.Unlock(); return p.clock },
		sleep: func(d time.Duration) {
			p.mu.Lock()
			p.slept = append(p.slept, d)
			p.clock = p.clock.Add(d)
			p.mu.Unlock()
		},
		connectTimeout: 100 * time.Millisecond,
	}
	return p
}

// dir is the socket directory the capture host and the permission calls
// share.
func (p *permTest) dir() string {
	d, _ := socketPath(p.tmp, os.Getuid(), os.Getpid())
	return d
}

func ctxFor(t *testing.T, d time.Duration) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), d)
	t.Cleanup(cancel)
	return ctx
}

// U16: the permission modes' command line follows the capture one, which
// is unchanged without extra arguments.
func TestLaunchArgs_Permission(t *testing.T) {
	got := strings.Join(launchArgs("/c/MaestroDCapture.app", "/t/s.sock", "--permission", "request"), " ")
	want := "-n -g -j -a /c/MaestroDCapture.app --args --socket /t/s.sock --protocol 2 --permission request"
	if got != want {
		t.Fatalf("got %q", got)
	}
	var calls [][]string
	old := runCommand
	defer func() { runCommand = old }()
	runCommand = func(_ context.Context, name string, args ...string) ([]byte, error) {
		calls = append(calls, append([]string{name}, args...))
		return nil, nil
	}
	if err := launchHelper("/c/App.app", "/s.sock", "--permission", "status"); err != nil {
		t.Fatal(err)
	}
	if n := len(calls[0]); calls[0][n-2] != "--permission" || calls[0][n-1] != "status" || calls[0][n-3] != "2" {
		t.Fatalf("calls %v", calls)
	}
}

// U16: each answer maps to its state, and status mode passes
// --permission status.
func TestCheckPermission_Answers(t *testing.T) {
	for _, want := range []PermissionState{PermissionAuthorized, PermissionNotDetermined, PermissionDenied, PermissionRestricted} {
		f := newFakeHelper(t)
		f.camera = string(want)
		p := newPermTest(t, f)
		got, err := askPermission(ctxFor(t, 5*time.Second), p.cfg, "status", nil)
		if err != nil || got != want {
			t.Fatalf("%s: got %q, %v", want, got, err)
		}
		if len(f.extras) != 1 || strings.Join(f.extras[0], " ") != "--permission status" {
			t.Fatalf("extras %v", f.extras)
		}
	}
}

// U16: request mode reports waiting-permission through onWaiting, then
// the user's answer.
func TestRequestPermission_Waiting(t *testing.T) {
	f := newFakeHelper(t)
	f.camera, f.permWaits = "authorized", true
	p := newPermTest(t, f)
	var waited atomic.Bool
	go func() {
		for !waited.Load() {
			time.Sleep(5 * time.Millisecond)
		}
		close(f.grant)
	}()
	got, err := askPermission(ctxFor(t, 5*time.Second), p.cfg, "request", func() { waited.Store(true) })
	if err != nil || got != PermissionAuthorized || !waited.Load() {
		t.Fatalf("got %q, %v, waited %v", got, err, waited.Load())
	}
	if strings.Join(f.extras[0], " ") != "--permission request" {
		t.Fatalf("extras %v", f.extras)
	}
}

// U16: no answer is an error wrapping ErrNoAnswer and no state: a helper
// that never connects, one that connects and never answers, one that
// closes first, and an answer the Go side does not know.
func TestPermission_NoAnswer(t *testing.T) {
	cases := []struct {
		name   string
		setup  func(f *fakeHelper)
		bound  time.Duration
		reason string
	}{
		{"never connects", func(f *fakeHelper) { f.noConnect = 5; f.camera = "authorized" }, 5 * time.Second, "did not connect"},
		{"never answers", func(f *fakeHelper) {}, 300 * time.Millisecond, "deadline"},
		{"closes", func(f *fakeHelper) { f.camera = "close" }, 5 * time.Second, "closed its connection"},
		{"unknown answer", func(f *fakeHelper) { f.camera = "maybe" }, 5 * time.Second, "unknown answer"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFakeHelper(t)
			c.setup(f)
			p := newPermTest(t, f)
			got, err := askPermission(ctxFor(t, c.bound), p.cfg, "status", nil)
			if !errors.Is(err, ErrNoAnswer) || got != "" || !strings.Contains(err.Error(), c.reason) {
				t.Fatalf("got %q, %v", got, err)
			}
		})
	}
}

// U16: a build failure is its own error.
func TestPermission_BuildFails(t *testing.T) {
	f := newFakeHelper(t)
	p := newPermTest(t, f)
	p.cfg.app = func() (string, error) { return "", errors.New("swiftc: boom") }
	if _, err := askPermission(ctxFor(t, time.Second), p.cfg, "status", nil); err == nil || errors.Is(err, ErrNoAnswer) ||
		!strings.Contains(err.Error(), "swiftc: boom") {
		t.Fatalf("%v", err)
	}
	if f.launches.Load() != 0 {
		t.Fatal("launched without an app")
	}
}

// U16: the permission calls build the helper with the capture host's
// ensureHelperApp and launch it with launchHelper, so they share its
// signing identity and so its permission entry.
func TestPermission_SharesTheHelper(t *testing.T) {
	ptr := func(f any) uintptr { return reflect.ValueOf(f).Pointer() }
	if ptr(permCfg.app) != ptr(ensureHelperApp) || ptr(Default().cfg.app) != ptr(ensureHelperApp) {
		t.Fatal("the permission calls and the capture host build different helpers")
	}
	if ptr(permCfg.launch) != ptr(launchHelper) {
		t.Fatal("the permission calls launch the helper some other way")
	}
	if d1, _ := permissionSocket("/t", 501, 42, 1); d1 != "/t/maestro-d-cap-501" {
		t.Fatalf("dir %q", d1)
	}
	if _, p := permissionSocket("/t", 501, 42, 3); p != "/t/maestro-d-cap-501/42-p3.sock" {
		t.Fatalf("path %q", p)
	}
	long := "/" + strings.Repeat("x", 90)
	if d, p := permissionSocket(long, 501, 42, 1); d != "/tmp/maestro-d-cap-501" || p != "/tmp/maestro-d-cap-501/42-p1.sock" {
		t.Fatalf("long: %q %q", d, p)
	}
	// The exported calls use the process's config: off a Mac with the
	// helper's build seam failing, they answer its error.
	old := permCfg
	defer func() { permCfg = old }()
	permCfg.app = func() (string, error) { return "", errors.New("no build") }
	if _, err := CheckPermission(context.Background()); err == nil {
		t.Fatal("check without a helper")
	}
	if _, err := RequestPermission(context.Background(), nil); err == nil {
		t.Fatal("request without a helper")
	}
}

// U16: a permission check launched 3 s after a capture launch whose helper
// does not connect waits out the window and launches once more; every
// launch writes last-launch first.
func TestPermission_RelaunchWindowAfterCapture(t *testing.T) {
	f := newFakeHelper(t)
	f.camera, f.noConnect = "authorized", 1
	p := newPermTest(t, f)
	if err := os.MkdirAll(p.dir(), 0o700); err != nil {
		t.Fatal(err)
	}
	writeLastLaunch(p.dir(), p.clock.Add(-3*time.Second)) // the capture's launch
	got, err := askPermission(ctxFor(t, 5*time.Second), p.cfg, "status", nil)
	if err != nil || got != PermissionAuthorized {
		t.Fatalf("got %q, %v", got, err)
	}
	if f.launches.Load() != 2 || len(p.slept) != 1 || p.slept[0] != 7*time.Second {
		t.Fatalf("launches %d, slept %v", f.launches.Load(), p.slept)
	}
	if got := readLastLaunch(p.dir()); !got.Equal(p.clock) {
		t.Fatalf("last-launch %v, want the relaunch %v", got, p.clock)
	}
}

// A permission call whose ctx ends while its helper, launched 3 s after a
// capture's, has not connected returns at once, and its launch neither
// waits out the relaunch window nor launches again or rewrites last-launch
// after that, so a later capture is not sent into the window by it.
func TestPermission_NoRelaunchAfterTheCallEnds(t *testing.T) {
	f := newFakeHelper(t)
	f.camera, f.noConnect = "authorized", 5
	p := newPermTest(t, f)
	if err := os.MkdirAll(p.dir(), 0o700); err != nil {
		t.Fatal(err)
	}
	writeLastLaunch(p.dir(), p.clock.Add(-3*time.Second)) // the capture's launch
	if _, err := askPermission(ctxFor(t, 30*time.Millisecond), p.cfg, "status", nil); !errors.Is(err, ErrNoAnswer) {
		t.Fatalf("%v", err)
	}
	time.Sleep(4 * p.cfg.connectTimeout)
	p.mu.Lock()
	slept := p.slept
	p.mu.Unlock()
	if f.launches.Load() != 1 || len(slept) != 0 {
		t.Fatalf("launches %d, slept %v", f.launches.Load(), slept)
	}
	if got := readLastLaunch(p.dir()); !got.Equal(p.clock) {
		t.Fatalf("last-launch %v, want the call's own launch %v", got, p.clock)
	}
}

// U16: a launch more than 10 s after the previous one is not retried.
func TestPermission_NoRetryOutsideTheWindow(t *testing.T) {
	f := newFakeHelper(t)
	f.camera, f.noConnect = "authorized", 1
	p := newPermTest(t, f)
	_ = os.MkdirAll(p.dir(), 0o700)
	writeLastLaunch(p.dir(), p.clock.Add(-11*time.Second))
	if _, err := askPermission(ctxFor(t, 5*time.Second), p.cfg, "status", nil); !errors.Is(err, ErrNoAnswer) {
		t.Fatalf("%v", err)
	}
	if f.launches.Load() != 1 || len(p.slept) != 0 {
		t.Fatalf("launches %d, slept %v", f.launches.Load(), p.slept)
	}
	if got := readLastLaunch(p.dir()); !got.Equal(p.clock) {
		t.Fatalf("last-launch %v", got)
	}
}

// U16: a capture launched 3 s after a permission launch whose helper did
// not connect waits out the window, launches once more and captures; it
// does not fail "did not connect".
func TestHost_RelaunchWindowAfterPermission(t *testing.T) {
	f := newFakeHelper(t)
	f.camera = "authorized"
	f.skipLaunch = map[int32]bool{2: true} // the capture's first launch
	h := testHost(t, f)
	shortWaits(t, 30*time.Second, 2*time.Second)
	h.cfg.connectTimeout = 100 * time.Millisecond
	p := newPermTest(t, f)
	p.cfg.tmpDir = h.cfg.tmpDir
	if _, err := askPermission(ctxFor(t, 5*time.Second), p.cfg, "status", nil); err != nil {
		t.Fatal(err)
	}
	h.mu.Lock()
	if err := h.listenLocked(); err != nil {
		t.Fatal(err)
	}
	h.mu.Unlock()
	if got := readLastLaunch(h.dir); !got.Equal(p.clock) {
		t.Fatalf("the permission launch did not write last-launch in the host's directory: %v", got)
	}
	var mu sync.Mutex
	clock := p.clock.Add(3 * time.Second)
	var slept []time.Duration
	h.cfg.now = func() time.Time { mu.Lock(); defer mu.Unlock(); return clock }
	h.cfg.sleep = func(d time.Duration) { mu.Lock(); slept = append(slept, d); clock = clock.Add(d); mu.Unlock() }
	d := h.Open(Phone{UDID: "A", LockdownName: "A"})
	defer d.Close()
	mustCapture(t, d)
	mu.Lock()
	defer mu.Unlock()
	if f.launches.Load() != 3 || len(slept) != 1 || slept[0] != 7*time.Second {
		t.Fatalf("launches %d, slept %v", f.launches.Load(), slept)
	}
}

// U16: a capture refused for the Camera permission tells OnPermissionDenied's
// function at once.
func TestHost_DeniedNotifies(t *testing.T) {
	var n atomic.Int32
	OnPermissionDenied(func() { n.Add(1) })
	defer OnPermissionDenied(nil)
	f := newFakeHelper(t)
	f.permission = "deny"
	h := testHost(t, f)
	d := h.Open(Phone{UDID: "A", LockdownName: "A"})
	defer d.Close()
	if res := d.Wait(context.Background()); capture.ReasonOf(res.Err, "") != capture.ReasonCameraPermission {
		t.Fatalf("%+v", res)
	}
	deadline := time.Now().Add(2 * time.Second)
	for n.Load() == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	if n.Load() != 1 {
		t.Fatalf("notified %d times", n.Load())
	}
	notePermissionDenied() // with no function set it does nothing
	OnPermissionDenied(nil)
	notePermissionDenied()
}

// A helper whose connection is accepted just as the call returns (its ctx
// ended while the helper connected) is closed at once, so it exits and its
// prompt goes, instead of waiting on a connection nobody reads.
func TestPermission_ConnAcceptedAfterReturnIsClosed(t *testing.T) {
	tmp, err := os.MkdirTemp("/tmp", "qc")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(tmp) })
	sock := filepath.Join(tmp, "s.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	conns := &permConns{}
	conns.closeAll() // the call returned between Accept and add
	done := make(chan struct{})
	go func() {
		defer close(done)
		acceptPermission(ln, make(chan struct{}), make(chan permissionAnswer, 1), conns, nil)
	}()
	helperSeesClose(t, sock)
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Error("acceptPermission kept running after the call returned")
	}

	// End to end: ctx ends while the helper connects.
	f := newFakeHelper(t)
	p := newPermTest(t, f)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	closed := make(chan error, 1)
	p.cfg.launch = func(_, socket string, _ ...string) error {
		go func() {
			c, err := net.Dial("unix", socket)
			if err != nil {
				closed <- err
				return
			}
			defer c.Close()
			cancel()
			_ = writeFrame(c, statusFrame(status{State: stateHello, Protocol: ProtocolVersion, PID: 1, Version: "fake"}))
			_ = c.SetReadDeadline(time.Now().Add(3 * time.Second))
			_, err = c.Read(make([]byte, 1))
			closed <- err
		}()
		return nil
	}
	if _, err := askPermission(ctx, p.cfg, "request", nil); !errors.Is(err, ErrNoAnswer) {
		t.Fatalf("err %v", err)
	}
	if err := <-closed; !errors.Is(err, io.EOF) && !errors.Is(err, syscall.ECONNRESET) {
		t.Errorf("the helper's connection stayed open: %v", err)
	}
}

// helperSeesClose dials sock, says hello, and wants the connection closed
// within 2 s.
func helperSeesClose(t *testing.T, sock string) {
	t.Helper()
	c, err := net.Dial("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	_ = writeFrame(c, statusFrame(status{State: stateHello, Protocol: ProtocolVersion, PID: 1, Version: "fake"}))
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, err := c.Read(make([]byte, 1)); !errors.Is(err, io.EOF) && !errors.Is(err, syscall.ECONNRESET) {
		t.Errorf("the connection stayed open: %v", err)
	}
}

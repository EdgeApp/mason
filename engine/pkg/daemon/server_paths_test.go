package daemon

import (
	"context"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

// A daemon (not a hub) asked to listen on localhost binds 127.0.0.1, so a
// name that resolves to ::1 first never leaves it on another address.
func TestServerPaths_LocalhostListensOnIPv4Loopback(t *testing.T) {
	t.Setenv(EnvHome, shortTemp(t))
	var n int32
	ready := &syncBuf{}
	s := New(Config{Name: "localhost-listen", HTTPAddr: "localhost:0", Ready: ready, ReportsDir: t.TempDir()}, testDeps(&n, 0))
	done := make(chan error, 1)
	go func() { done <- s.Run(context.Background()) }()
	line := waitReady(t, ready, "READY")
	s.Shutdown("test")
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("run: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Run did not return after Shutdown")
	}
	if !strings.Contains(line, " http=127.0.0.1:") {
		t.Fatalf("READY line %q", line)
	}
}

// A second stop of a stopping daemon is a no-op, but a stop that would end
// leases is refused: they are already going with the process.
func TestServerPaths_ShutdownWhenAlreadyStopping(t *testing.T) {
	t.Setenv(EnvHome, t.TempDir())
	var n int32
	s := New(Config{Name: "already-stopping", ReportsDir: t.TempDir()}, testDeps(&n, 0))
	if err := s.shutdown("first", shutdownProcess); err != nil {
		t.Fatal(err)
	}
	<-s.Done()
	if err := s.shutdown("again", shutdownProcess); err != nil {
		t.Fatalf("second stop: %v", err)
	}
	err := s.shutdown("end leases", shutdownEndLeases)
	if err == nil || codeOf(t, err) != CodeDaemonUnavailable || !strings.Contains(err.Error(), "already stopping") {
		t.Fatalf("end-leases stop while stopping: %v", err)
	}
}

// A device the hub hides from a remote caller is not found, as if it did
// not exist; the local socket still sees it.
func TestServerPaths_GetDeviceHiddenByHub(t *testing.T) {
	t.Setenv(EnvHome, t.TempDir())
	h := new(recordingHub)
	devices := []DeviceInfo{{ID: "first", Ready: true}, {ID: "private", Ready: true}}
	s := New(Config{Name: "hidden-device", Hub: h, Token: "token"}, Deps{ListDevices: func(string) []DeviceInfo { return devices }})
	t.Cleanup(func() { s.Shutdown("test"); <-s.Done() })
	get := func(handler http.Handler, id string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, "/v1/devices/"+id, nil)
		r.Header.Set("Authorization", "Bearer token")
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	if w := get(s.TCPHandler(), "private"); w.Code != http.StatusNotFound || !strings.Contains(w.Body.String(), string(CodeDeviceNotFound)) {
		t.Fatalf("hidden device over TCP: %d %s", w.Code, w.Body)
	}
	if w := get(s.TCPHandler(), "first"); w.Code != http.StatusOK {
		t.Fatalf("visible device over TCP: %d %s", w.Code, w.Body)
	}
	if w := get(s.Handler(), "private"); w.Code != http.StatusOK {
		t.Fatalf("hidden device on the socket: %d %s", w.Code, w.Body)
	}
}

// ensureAttached's refusals: no attachment and no config to make one, an
// attachment that belongs to another lease, and a caller that gives up while
// another attach of the device is under way.
func TestServerPaths_EnsureAttachedRefusals(t *testing.T) {
	env := newTestEnv(t, 0)
	ctx := context.Background()
	if _, _, e := env.s.ensureAttached(ctx, "mock-1", nil); e == nil || e.Code != CodeDeviceNotAttached {
		t.Fatalf("not attached: %v", e)
	}
	env.attach("mock-1")
	otherLease := WithLeaseWindow(ctx, make(chan struct{}))
	if _, _, e := env.s.ensureAttached(otherLease, "mock-1", nil); e == nil || e.Code != CodeDeviceInUse {
		t.Fatalf("another lease's attachment: %v", e)
	}
	if a, reused, e := env.s.ensureAttached(ctx, "mock-1", nil); e != nil || a == nil || !reused {
		t.Fatalf("own attachment: %v %t", e, reused)
	}

	pending := make(chan struct{})
	env.s.mu.Lock()
	env.s.attaching["mock-2"] = pending
	env.s.mu.Unlock()
	defer func() {
		env.s.mu.Lock()
		delete(env.s.attaching, "mock-2")
		env.s.mu.Unlock()
		close(pending)
	}()
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	cfg := &AttachConfig{Platform: "mock", AppID: "com.example"}
	if _, _, e := env.s.ensureAttached(cancelled, "mock-2", cfg); e == nil || e.Code != CodeInterrupted {
		t.Fatalf("cancelled wait: %v", e)
	}
}

// DetachStale closes the attachment AttachmentLease reported and leaves one
// made since alone.
func TestServerPaths_DetachStale(t *testing.T) {
	env := newTestEnv(t, 0)
	attach := func(window chan struct{}) {
		t.Helper()
		cfg := &AttachConfig{Platform: "mock", AppID: "com.example"}
		if _, e := env.s.AttachDevice(WithLeaseWindow(context.Background(), window), "mock-1", cfg); e != nil {
			t.Fatal(e)
		}
	}
	if lease, ok := env.s.AttachmentLease("mock-1"); ok || lease != nil {
		t.Fatal("nothing is attached")
	}
	attach(make(chan struct{}))
	stale, ok := env.s.AttachmentLease("mock-1")
	if !ok {
		t.Fatal("not attached")
	}
	if !env.s.DetachStale("mock-1", stale) || env.s.getAttached("mock-1") != nil {
		t.Fatal("the stale attachment was not detached")
	}
	if env.s.DetachStale("mock-1", stale) {
		t.Fatal("detached twice")
	}
	newer := make(chan struct{})
	attach(newer)
	if env.s.DetachStale("mock-1", stale) {
		t.Fatal("a newer attachment was detached")
	}
	if lease, ok := env.s.AttachmentLease("mock-1"); !ok || lease != newer {
		t.Fatal("the newer attachment is gone")
	}
}

// An attach that completes after shutdown began is closed, not stored.
func TestServerPaths_AttachFinishingDuringShutdown(t *testing.T) {
	t.Setenv(EnvHome, t.TempDir())
	var n int32
	deps := testDeps(&n, 0)
	var s *Server
	base := deps.NewDriver
	deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
		s.shuttingDown.Store(true)
		return base(ctx, id, cfg)
	}
	s = New(Config{Name: "attach-while-stopping", ReportsDir: filepath.Join(t.TempDir(), "reports")}, deps)
	_, e := s.AttachDevice(context.Background(), "mock-1", &AttachConfig{Platform: "mock", AppID: "com.example"})
	if e == nil || e.Code != CodeDaemonUnavailable {
		t.Fatalf("attach during shutdown: %v", e)
	}
	s.mu.Lock()
	stored, waiting := s.attached["mock-1"], s.attaching["mock-1"]
	s.mu.Unlock()
	if stored != nil || waiting != nil {
		t.Fatalf("attachment kept: %v %v", stored, waiting)
	}
}

// A flow that does not parse is the caller's usage error.
func TestServerPaths_FlowParseErrorIsUsage(t *testing.T) {
	env := newTestEnv(t, 0)
	env.attach("mock-1")
	_, err := env.c.Flow(context.Background(), "mock-1", FlowRequest{YAML: "appId: x\n---\n- tapOn: [unclosed\n"}, true)
	if err == nil || codeOf(t, err) != CodeUsage {
		t.Fatalf("unparsable flow: %v", err)
	}
}

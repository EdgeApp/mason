package cli

import (
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/device"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/uiautomator2"
)

// fakeUIA2Server is a UiAutomator2 server on a fixed local address that can
// be closed (nothing listens: /status is refused) and opened again on it.
type fakeUIA2Server struct {
	t        *testing.T
	addr     string
	srv      *http.Server
	mu       sync.Mutex
	requests []string // "METHOD path body"
	ready    bool
	probe    func(w http.ResponseWriter)
	sessions int
	override http.HandlerFunc // answers every request instead, when set
}

func newFakeUIA2Server(t *testing.T) *fakeUIA2Server {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f := &fakeUIA2Server{t: t, addr: ln.Addr().String(), ready: true}
	f.serve(ln)
	t.Cleanup(f.close)
	return f
}

func (f *fakeUIA2Server) serve(ln net.Listener) {
	f.srv = &http.Server{Handler: http.HandlerFunc(f.handle)}
	go func() { _ = f.srv.Serve(ln) }()
}

func (f *fakeUIA2Server) close() {
	if f.srv != nil {
		_ = f.srv.Close()
		f.srv = nil
	}
}

func (f *fakeUIA2Server) reopen() error {
	ln, err := net.Listen("tcp", f.addr)
	if err != nil {
		return err
	}
	f.serve(ln)
	return nil
}

func (f *fakeUIA2Server) port() int {
	_, p, _ := net.SplitHostPort(f.addr)
	var n int
	fmt.Sscan(p, &n)
	return n
}

func (f *fakeUIA2Server) handle(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	f.mu.Lock()
	f.requests = append(f.requests, strings.TrimSpace(r.Method+" "+r.URL.Path+" "+string(body)))
	override, ready, probe := f.override, f.ready, f.probe
	f.mu.Unlock()
	if override != nil {
		override(w, r)
		return
	}
	switch {
	case r.URL.Path == "/status":
		fmt.Fprintf(w, `{"value":{"ready":%v,"message":"UiAutomator2 Server"}}`, ready)
	case r.Method == "POST" && r.URL.Path == "/session":
		f.sessions++
		fmt.Fprintf(w, `{"sessionId":"s%d","value":{}}`, f.sessions)
	case strings.HasSuffix(r.URL.Path, "/elements"):
		if probe != nil {
			probe(w)
			return
		}
		_, _ = w.Write([]byte(`{"value":[]}`))
	default:
		_, _ = w.Write([]byte(`{"value":null}`))
	}
}

func (f *fakeUIA2Server) log() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.requests...)
}

func (f *fakeUIA2Server) reset() {
	f.mu.Lock()
	f.requests = nil
	f.mu.Unlock()
}

// set changes the server's answers under its lock.
func (f *fakeUIA2Server) set(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

var testCaps = uiautomator2.Capabilities{PlatformName: "Android", DeviceName: "SM-S911U"}

// wantSessionSetup is the requests startUIA2Session sends after /session
// answers session id: the session with the attach's capabilities, then the
// settings, then the implicit wait.
func wantSessionSetup(id string) []string {
	return []string{
		`POST /session {"capabilities":{"platformName":"Android","deviceName":"SM-S911U"}}`,
		`POST /session/` + id + `/appium/settings {"settings":{"enableMultiWindows":true,"waitForIdleTimeout":1500}}`,
		`POST /session/` + id + `/appium/settings {"settings":{"implicitWait":100}}`,
	}
}

func sessionClient(t *testing.T, f *fakeUIA2Server) *uiautomator2.Client {
	t.Helper()
	client := uiautomator2.NewClientTCP(f.port())
	if err := startUIA2Session(client, testCaps, &RunConfig{WaitForIdleTimeout: 1500}); err != nil {
		t.Fatalf("startUIA2Session: %v", err)
	}
	if got, want := f.log(), wantSessionSetup("s1"); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("initial setup sent\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	f.reset()
	return client
}

func sessionLog(t *testing.T) func() string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "daemon.log")
	if err := logger.Init(path); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(logger.Close)
	return func() string {
		data, _ := os.ReadFile(path)
		return string(data)
	}
}

func TestUIA2RecoveryHookReadyServerKeepsItsSession(t *testing.T) {
	f := newFakeUIA2Server(t)
	client := sessionClient(t, f)
	restarts := 0
	hook := uia2RecoveryHook(client, testCaps, &RunConfig{WaitForIdleTimeout: 1500}, func() error { restarts++; return nil })
	if err := hook(); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"GET /status",
		`POST /session/s1/elements {"strategy":"id","selector":"mason:id/recovery-probe"}`,
	}
	if got := f.log(); strings.Join(got, "\n") != strings.Join(want, "\n") || restarts != 0 {
		t.Errorf("requests %q, restarts %d; want %q and none", got, restarts, want)
	}
}

func TestUIA2RecoveryHookProbeFailureCreatesTheSessionAgain(t *testing.T) {
	read := sessionLog(t)
	f := newFakeUIA2Server(t)
	client := sessionClient(t, f)
	f.set(func() {
		f.probe = func(w http.ResponseWriter) {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"value":{"error":"unknown error","message":"java.lang.IllegalStateException: UiAutomation not connected"}}`))
		}
	})
	restarts := 0
	hook := uia2RecoveryHook(client, testCaps, &RunConfig{WaitForIdleTimeout: 1500}, func() error { restarts++; return nil })
	if err := hook(); err != nil {
		t.Fatal(err)
	}
	want := append([]string{"GET /status", `POST /session/s1/elements {"strategy":"id","selector":"mason:id/recovery-probe"}`}, wantSessionSetup("s2")...)
	if got := f.log(); strings.Join(got, "\n") != strings.Join(want, "\n") || restarts != 0 {
		t.Errorf("requests\n%s\nrestarts %d; want\n%s", strings.Join(got, "\n"), restarts, strings.Join(want, "\n"))
	}
	if !strings.Contains(read(), "uiautomator2: server not ready after uiautomator dump (unknown error: java.lang.IllegalStateException: UiAutomation not connected); creating the session again") {
		t.Errorf("log:\n%s", read())
	}
}

func TestUIA2RecoveryHookNotReadyCreatesTheSessionAgain(t *testing.T) {
	read := sessionLog(t)
	f := newFakeUIA2Server(t)
	client := sessionClient(t, f)
	f.set(func() { f.ready = false })
	restarts := 0
	hook := uia2RecoveryHook(client, testCaps, &RunConfig{WaitForIdleTimeout: 1500}, func() error { restarts++; return nil })
	if err := hook(); err != nil {
		t.Fatal(err)
	}
	want := append([]string{"GET /status"}, wantSessionSetup("s2")...)
	if got := f.log(); strings.Join(got, "\n") != strings.Join(want, "\n") || restarts != 0 {
		t.Errorf("requests\n%s\nrestarts %d; want\n%s", strings.Join(got, "\n"), restarts, strings.Join(want, "\n"))
	}
	if !strings.Contains(read(), "server not ready after uiautomator dump (status not ready); creating the session again") {
		t.Errorf("log:\n%s", read())
	}
}

func TestUIA2RecoveryHookUnreachableRestartsFirst(t *testing.T) {
	read := sessionLog(t)
	f := newFakeUIA2Server(t)
	client := sessionClient(t, f)
	f.close()
	var order []string
	hook := uia2RecoveryHook(client, testCaps, &RunConfig{WaitForIdleTimeout: 1500}, func() error {
		order = append(order, fmt.Sprintf("restart after %d requests", len(f.log())))
		return f.reopen()
	})
	if err := hook(); err != nil {
		t.Fatal(err)
	}
	if len(order) != 1 || order[0] != "restart after 0 requests" {
		t.Errorf("restart calls %q, want one before any request reaches the server", order)
	}
	if got, want := f.log(), wantSessionSetup("s2"); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Errorf("requests\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	if !strings.Contains(read(), "uiautomator2: server unreachable after uiautomator dump (") || !strings.Contains(read(), "restarting the instrumentation") {
		t.Errorf("log:\n%s", read())
	}
}

func TestUIA2RecoveryHookRestartFailure(t *testing.T) {
	f := newFakeUIA2Server(t)
	client := sessionClient(t, f)
	f.close()
	hook := uia2RecoveryHook(client, testCaps, &RunConfig{}, func() error { return errors.New("instrumentation did not start") })
	err := hook()
	if err == nil || !strings.Contains(err.Error(), "instrumentation did not start") {
		t.Errorf("hook error = %v", err)
	}
	if got := f.log(); len(got) != 0 {
		t.Errorf("requests after a failed restart: %q", got)
	}
}

func TestUIA2RecoveryHookSessionFailure(t *testing.T) {
	f := newFakeUIA2Server(t)
	client := sessionClient(t, f)
	f.set(func() {
		f.override = func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/status" {
				_, _ = w.Write([]byte(`{"value":{"ready":false}}`))
				return
			}
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"value":{"error":"session not created","message":"no"}}`))
		}
	})
	err := uia2RecoveryHook(client, testCaps, &RunConfig{}, func() error { return nil })()
	if err == nil || !strings.Contains(err.Error(), "create session: session not created") {
		t.Errorf("hook error = %v", err)
	}
}

// startUIA2Session warns, and still succeeds, when the settings fail.
func TestStartUIA2SessionSettingsWarn(t *testing.T) {
	read := sessionLog(t)
	f := newFakeUIA2Server(t)
	f.set(func() {
		f.override = func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/session" {
				_, _ = w.Write([]byte(`{"sessionId":"s1"}`))
				return
			}
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"value":{"error":"unknown error","message":"settings"}}`))
		}
	})
	if err := startUIA2Session(uiautomator2.NewClientTCP(f.port()), testCaps, &RunConfig{}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(read(), "failed to set appium settings") || !strings.Contains(read(), "failed to set implicit wait") {
		t.Errorf("log:\n%s", read())
	}
}

type fakeUIA2Device struct {
	socket  string
	port    int
	started []device.UIAutomator2Config
	err     error
	running bool
}

func (d *fakeUIA2Device) StartUIAutomator2(cfg device.UIAutomator2Config) error {
	d.started = append(d.started, cfg)
	// The real start clears the address before it forwards again.
	d.socket, d.port = "", 0
	return d.err
}
func (d *fakeUIA2Device) IsUIAutomator2Running() bool { return d.running }
func (d *fakeUIA2Device) SocketPath() string          { return d.socket }
func (d *fakeUIA2Device) LocalPort() int              { return d.port }

func TestUIA2RestartFuncPinsTheAttachAddress(t *testing.T) {
	dev := &fakeUIA2Device{socket: "/tmp/uia2-X.sock", port: 0, running: true}
	attach := device.UIAutomator2Config{DevicePort: 6790, Timeout: 45 * time.Second, TCPForward: false}
	restart := uia2RestartFunc(dev, attach)
	for i := 0; i < 2; i++ {
		if err := restart(); err != nil {
			t.Fatal(err)
		}
	}
	for _, got := range dev.started {
		want := attach
		want.SocketPath = "/tmp/uia2-X.sock"
		if got != want {
			t.Errorf("StartUIAutomator2(%+v), want %+v", got, want)
		}
	}

	tcp := &fakeUIA2Device{port: 8201, running: true}
	attach = device.UIAutomator2Config{DevicePort: 6790, Timeout: 30 * time.Second, TCPForward: true}
	if err := uia2RestartFunc(tcp, attach)(); err != nil {
		t.Fatal(err)
	}
	if got := tcp.started[0]; got.LocalPort != 8201 || !got.TCPForward || got.Timeout != 30*time.Second || got.SocketPath != "" {
		t.Errorf("TCP restart config %+v", got)
	}

	failing := &fakeUIA2Device{err: errors.New("install check failed")}
	if err := uia2RestartFunc(failing, attach)(); err == nil || err.Error() != "install check failed" {
		t.Errorf("restart error = %v", err)
	}
	dead := &fakeUIA2Device{}
	if err := uia2RestartFunc(dead, attach)(); err == nil || !strings.Contains(err.Error(), "not responding") {
		t.Errorf("restart of a server that does not answer = %v", err)
	}
}

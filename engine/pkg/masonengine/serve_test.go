package masonengine

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/hub"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
	"github.com/urfave/cli/v2"
)

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// shortTemp is a private directory short enough for a unix socket path.
func shortTemp(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "mse")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	dir, _ = filepath.EvalSymlinks(dir)
	return dir
}

// engine is one in-process `serve`.
type engine struct {
	t     *testing.T
	dir   string
	key   []byte
	opts  Options
	out   *syncBuf
	done  chan error
	stop  context.CancelFunc
	stdin *io.PipeWriter
	mu    sync.Mutex
	boots []string
	// extra are listed beside testDevices.
	extra []daemon.DeviceInfo
}

func (e *engine) booted() []string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return append([]string(nil), e.boots...)
}

// devices are what the engine's fake discovery lists: two phones, ready,
// and the computer device.
var testDevices = []daemon.DeviceInfo{
	{ID: "mock-1", Name: "Pixel One", Platform: "android", Kind: "device", Ready: true, State: "device"},
	{ID: "mock-2", Name: "Pixel Two", Platform: "android", Kind: "device", Ready: true, State: "device"},
	{ID: daemon.ComputerID, Name: "lab", Platform: daemon.ComputerPlatform, Kind: daemon.ComputerKind, Ready: true},
}

func startEngine(t *testing.T, mutate func(*Options), mode string) *engine {
	t.Helper()
	dir := shortTemp(t)
	t.Setenv(daemon.EnvHome, "")
	t.Cleanup(func() { config.SetCacheDir("") })
	e := &engine{t: t, dir: dir, key: bytes.Repeat([]byte{7}, KeySize), out: &syncBuf{}, done: make(chan error, 1)}
	if err := os.WriteFile(filepath.Join(dir, "key"), e.key, 0o600); err != nil {
		t.Fatal(err)
	}
	e.opts = Options{Home: filepath.Join(dir, "home"), AdminSocket: filepath.Join(dir, "engine", "admin.sock"),
		FrontSocket: filepath.Join(dir, "engine", "front.sock"), KeyFile: filepath.Join(dir, "key"), Name: "scratch"}
	if mutate != nil {
		mutate(&e.opts)
	}
	full := func() daemon.Deps {
		return daemon.Deps{
			Version: "test",
			ListDevices: func(platform string) []daemon.DeviceInfo {
				var out []daemon.DeviceInfo
				e.mu.Lock()
				all := append(append([]daemon.DeviceInfo(nil), testDevices...), e.extra...)
				e.mu.Unlock()
				for _, d := range all {
					if platform == "" || d.Platform == platform {
						out = append(out, d)
					}
				}
				return out
			},
			BootDevice: func(platform, name string, timeout time.Duration) (string, error) {
				e.mu.Lock()
				defer e.mu.Unlock()
				e.boots = append(e.boots, name)
				return "booted-" + name, nil
			},
			ShutdownDevice: func(daemon.DeviceInfo) error { return nil },
			// The phones are mocks (MAESTRO_D_MOCK_DEVICES): never prepared.
			MockProps: func(id string) (daemon.MockProps, bool) {
				return daemon.MockProps{}, strings.HasPrefix(id, "mock-")
			},
			// Cloud devices (devicefarm_test.go) are driven by a mock.
			NewRemoteDriver: func(context.Context, string, map[string]any) (daemon.RemoteDriver, daemon.DriverInfo, error) {
				return &daemontest.RemoteDriver{Driver: mock.New(mock.Config{Platform: "android"})},
					daemon.DriverInfo{DriverName: "appium", Platform: "android", Kind: "cloud"}, nil
			},
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	e.stop = cancel
	stdin, w := io.Pipe()
	e.stdin = w
	go func() {
		e.done <- Serve(ctx, e.opts, stdin, e.out, func() daemon.Deps { return discoveryDeps(mode, full, full) })
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-e.done:
		case <-time.After(15 * time.Second):
			t.Error("engine did not stop")
		}
	})
	return e
}

func (e *engine) ready() string {
	e.t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		out := e.out.String()
		if strings.Contains(out, "READY") || strings.Contains(out, "FAILED") {
			return out
		}
		time.Sleep(10 * time.Millisecond)
	}
	e.t.Fatalf("no startup line: %q", e.out.String())
	return ""
}

func (e *engine) header(sub, role string, perms ...string) string {
	now := time.Now().Unix()
	return SignPrincipal(e.key, daemon.Principal{Sub: sub, Role: role, Perms: perms, Node: e.opts.Name, IssuedAt: now, Expires: now + 60})
}

type answer struct {
	status int
	body   map[string]any
	header http.Header
}

func (a answer) code() string {
	e, _ := a.body["error"].(map[string]any)
	c, _ := e["code"].(string)
	return c
}

func (a answer) message() string {
	e, _ := a.body["error"].(map[string]any)
	m, _ := e["message"].(string)
	return m
}

func (a answer) ids() []string {
	devs, _ := a.body["devices"].([]any)
	var out []string
	for _, d := range devs {
		out = append(out, d.(map[string]any)["id"].(string))
	}
	return out
}

// call sends one request over sock, with the principal header when it is
// not "".
func (e *engine) call(sock, method, path, principal string, body any) answer {
	e.t.Helper()
	return e.callWith(sock, method, path, principal, nil, body)
}

func (e *engine) callWith(sock, method, path, principal string, headers map[string]string, body ...any) answer {
	e.t.Helper()
	c := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", sock)
	}}}
	var rd io.Reader
	if len(body) > 0 && body[0] != nil {
		raw, _ := json.Marshal(body[0])
		rd = bytes.NewReader(raw)
	}
	req, _ := http.NewRequest(method, "http://engine"+path, rd)
	if principal != "" {
		req.Header.Set(daemon.HeaderPrincipal, principal)
	}
	for k, v := range headers {
		if v != "" {
			req.Header.Set(k, v)
		}
	}
	res, err := c.Do(req)
	if err != nil {
		e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	a := answer{status: res.StatusCode, header: res.Header}
	_ = json.NewDecoder(res.Body).Decode(&a.body)
	return a
}

func (e *engine) admin(method, path string, body any) answer {
	return e.call(e.opts.AdminSocket, method, path, "", body)
}

func (e *engine) front(method, path string, body any) answer {
	return e.call(e.opts.FrontSocket, method, path, e.header("key:7", "developer"), body)
}

func TestServe_SocketsAndPrincipals(t *testing.T) {
	e := startEngine(t, func(o *Options) { o.ShareLocal = true }, "")
	line := e.ready()
	if !strings.HasPrefix(line, "READY socket="+e.opts.AdminSocket+" front="+e.opts.FrontSocket+" pid=") {
		t.Fatalf("READY line %q", line)
	}
	// The admin socket is local and full power; a principal there is
	// ignored.
	if a := e.call(e.opts.AdminSocket, "GET", "/v1/status", e.header("key:7", "developer"), nil); a.status != 200 {
		t.Fatalf("admin status: %+v", a)
	}
	// No config API, even with --share-local: masond owns config.json.
	if a := e.admin("GET", "/v1/config/devices", nil); a.status != 404 || !strings.Contains(a.message(), "no config API") {
		t.Fatalf("admin config: %+v", a)
	}
	// The front socket refuses a request without a valid principal, the
	// mesh's own /v1/hub included.
	for _, path := range []string{"/v1/devices", "/v1/hub"} {
		if a := e.call(e.opts.FrontSocket, "GET", path, "", nil); a.status != 401 || a.code() != "USAGE" || !strings.Contains(a.message(), "missing X-Mason-Principal") {
			t.Fatalf("%s without a principal: %+v", path, a)
		}
		bad := e.header("key:7", "developer")
		bad = bad[:len(bad)-2] + "AA"
		if a := e.call(e.opts.FrontSocket, "GET", path, bad, nil); a.status != 401 || !strings.Contains(a.message(), "signature does not match") {
			t.Fatalf("%s with a bad MAC: %+v", path, a)
		}
	}
	other := SignPrincipal(e.key, daemon.Principal{Sub: "key:7", Role: "developer", Node: "lab", IssuedAt: time.Now().Unix(), Expires: time.Now().Unix() + 60})
	if a := e.call(e.opts.FrontSocket, "GET", "/v1/devices", other, nil); a.status != 401 || !strings.Contains(a.message(), `not "scratch"`) {
		t.Fatalf("another node's principal: %+v", a)
	}
	if a := e.front("GET", "/v1/hub", nil); a.status != 200 {
		t.Fatalf("hub with a principal: %+v", a)
	}
	// --share-local: the phones, not the computer.
	if a := e.front("GET", "/v1/devices", nil); a.status != 200 || strings.Join(a.ids(), ",") != "mock-1@scratch,mock-2@scratch" {
		t.Fatalf("front list: %+v", a.ids())
	}
	if a := e.admin("GET", "/v1/devices", nil); len(a.ids()) != 3 {
		t.Fatalf("admin list: %v", a.ids())
	}
	// Through the mesh's router and the daemon's own routes alike, the
	// node's devices are local to a front caller that names no machine,
	// and mesh to one that names another.
	for _, path := range []string{"/v1/devices", "/v1/devices?scope=local", "/v1/devices/mock-1"} {
		for machine, want := range map[string]string{"": daemon.LocationLocal, "elsewhere": daemon.LocationMesh} {
			a := e.callWith(e.opts.FrontSocket, "GET", path, e.header("key:7", "developer"), map[string]string{daemon.HeaderClientMachine: machine})
			loc := ""
			if d, ok := a.body["device"].(map[string]any); ok {
				loc, _ = d["location"].(string)
			} else if devs, _ := a.body["devices"].([]any); len(devs) > 0 {
				loc, _ = devs[0].(map[string]any)["location"].(string)
			}
			if a.status != 200 || loc != want {
				t.Errorf("%s from %q: %d %q, want %q", path, machine, a.status, loc, want)
			}
		}
	}
	// Remote refusals: shutdown, peer links; no config API.
	if a := e.front("POST", "/v1/shutdown", nil); a.status != 403 {
		t.Fatalf("front shutdown: %+v", a)
	}
	if a := e.front("GET", "/v1/config/devices", nil); a.status != 404 {
		t.Fatalf("front config: %+v", a)
	}
	if a := e.front("GET", "/v1/hub/link", nil); a.status < 400 || !strings.Contains(a.message(), "peer links") {
		t.Fatalf("front hub link: %+v", a)
	}
	// The principal holds a front caller's lease; its holder text is the label.
	a := e.front("POST", "/v1/leases", map[string]any{"device": "mock-1", "holder": "ci run 42"})
	lease, _ := a.body["lease"].(map[string]any)
	if a.status != 200 || lease["holder"] != "key:7" || lease["label"] != "ci run 42" {
		t.Fatalf("front lease: %+v", a)
	}
	// Through the mesh's router too, only the holder renews or releases it,
	// and testDevices.manage only releases it.
	id, _ := lease["id"].(string)
	stranger := e.header("key:8", "developer", daemon.PermTestDevicesRead, daemon.PermTestDevicesLease)
	manager := e.header("key:9", "manager", daemon.PermTestDevicesRead, daemon.PermTestDevicesManage)
	for _, c := range []struct{ method, path, principal string }{
		{"POST", "/v1/leases/" + id + "/renew", stranger},
		{"DELETE", "/v1/leases/" + id, stranger},
		{"POST", "/v1/leases/" + id + "/renew", manager},
	} {
		if a := e.call(e.opts.FrontSocket, c.method, c.path, c.principal, map[string]any{}); a.status != 403 || a.code() != "FORBIDDEN" || !strings.HasSuffix(a.message(), " is held by key:7") {
			t.Fatalf("%s %s: %+v", c.method, c.path, a)
		}
	}
	if a := e.call(e.opts.FrontSocket, "DELETE", "/v1/leases/"+id, manager, nil); a.status != 200 {
		t.Fatalf("manager release: %+v", a)
	}
	// A selector lease goes through the router's own acquisition: the
	// principal holds it there too.
	a = e.callWith(e.opts.FrontSocket, "POST", "/v1/leases", e.header("key:7", "developer"), map[string]string{daemon.HeaderRequestID: "sel-1"},
		map[string]any{"select": map[string]any{"name": "mock-2"}, "holder": "by selector"})
	lease, _ = a.body["lease"].(map[string]any)
	if a.status != 200 || lease["holder"] != "key:7" || lease["label"] != "by selector" {
		t.Fatalf("selector lease: %+v", a)
	}
	if a := e.callWith(e.opts.FrontSocket, "POST", "/v1/leases", stranger, map[string]string{daemon.HeaderRequestID: "sel-1"},
		map[string]any{"select": map[string]any{"name": "mock-2"}}); a.status == 200 || a.header.Get(daemon.HeaderReplayed) != "" {
		t.Fatalf("another principal's selector retry: %+v", a)
	}
	if a := e.front("DELETE", "/v1/leases/"+lease["id"].(string), nil); a.status != 200 {
		t.Fatalf("selector release: %+v", a)
	}
	// daemon.json: both sockets and no TCP.
	raw, err := os.ReadFile(filepath.Join(e.opts.Home, "hub", "run", "daemon.json"))
	if err != nil {
		t.Fatal(err)
	}
	var info map[string]any
	if err := json.Unmarshal(raw, &info); err != nil || info["frontSocket"] != e.opts.FrontSocket || info["socketPath"] != e.opts.AdminSocket || info["httpAddr"] != nil {
		t.Fatalf("daemon.json %s", raw)
	}
	if _, err := os.Stat(filepath.Join(e.opts.Home, "cache")); err != nil {
		t.Fatalf("cache: %v", err)
	}
	// The admin socket stops it.
	if a := e.admin("POST", "/v1/shutdown", nil); a.status != 200 {
		t.Fatalf("admin shutdown: %+v", a)
	}
	select {
	case err := <-e.done:
		e.done <- err
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("shutdown did not stop it")
	}
}

func TestServe_WithoutShareLocalSharesNothing(t *testing.T) {
	e := startEngine(t, nil, "")
	e.ready()
	if a := e.front("GET", "/v1/devices", nil); a.status != 200 || len(a.ids()) != 0 {
		t.Fatalf("front list: %+v", a)
	}
	if a := e.front("POST", "/v1/devices", map[string]any{"name": "mock-2"}); a.code() != "DEVICE_NOT_FOUND" {
		t.Fatalf("boot: %+v", a)
	}
	if a := e.front("POST", "/v1/devices", map[string]any{"name": "x", "platform": "android", "create": map[string]any{"name": "x"}}); a.status != 403 || !strings.Contains(a.message(), "shares only nothing") {
		t.Fatalf("create: %+v", a)
	}
}

// Without --share-local the engine shares what config.json lists, live:
// names, the computer when listed, the per-device and engine maximums, the
// reservation lead in leases and in GET /v1/hub; no config API on either
// socket.
func TestServe_ConfiguredSharing(t *testing.T) {
	e := startEngine(t, nil, "")
	e.ready()
	write := func(body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(e.opts.Home, "config.json"), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	hubLead := func() float64 {
		a := e.front("GET", "/v1/hub", nil)
		h, _ := a.body["hub"].(map[string]any)
		lead, _ := h["reservationLeadSec"].(float64)
		return lead
	}
	if lead := hubLead(); lead != 86400 {
		t.Fatalf("default lead %v", lead)
	}
	write(`{"hubDevices": [{"id": "mock-1", "name": "Bench A", "leaseMax": "2m"}, {"id": "mac", "name": "Screen"}],
		"engine": {"leaseMax": "5m", "reservationLead": "2h", "wda": {"teamId": "TEAMCFG001"}}}`)
	var names map[string]string
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		a := e.front("GET", "/v1/devices", nil)
		names = map[string]string{}
		devs, _ := a.body["devices"].([]any)
		for _, d := range devs {
			m := d.(map[string]any)
			names[m["id"].(string)], _ = m["name"].(string)
		}
		if len(names) == 2 {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if names["mock-1@scratch"] != "Bench A" || names["mac@scratch"] != "Screen" || len(names) != 2 {
		t.Fatalf("front list %v", names)
	}
	if a := e.admin("GET", "/v1/devices", nil); len(a.ids()) != 3 {
		t.Fatalf("admin list: %v", a.ids())
	}
	if a := e.front("POST", "/v1/leases", map[string]any{"device": "mock-1", "ttlSec": 600}); a.status != 400 || !strings.Contains(a.message(), "maximum of 2m0s") {
		t.Fatalf("over the device's maximum: %+v", a)
	}
	if a := e.front("POST", "/v1/leases", map[string]any{"device": "mock-2"}); a.code() != "DEVICE_NOT_FOUND" {
		t.Fatalf("unlisted: %+v", a)
	}
	if lead := hubLead(); lead != 7200 {
		t.Fatalf("configured lead %v", lead)
	}
	now := time.Now().UTC()
	reserve := func(after time.Duration) answer {
		return e.front("POST", "/v1/reservations", map[string]any{"device": "mac", "ttlSec": 60,
			"startAt": now.Add(after).Format(time.RFC3339), "clientTime": now.Format(time.RFC3339)})
	}
	if a := reserve(3 * time.Hour); a.code() != "USAGE" || !strings.Contains(a.message(), "ahead") {
		t.Fatalf("past the lead: %+v", a)
	}
	if a := reserve(time.Hour); a.status != 200 {
		t.Fatalf("within the lead: %+v", a)
	}
	for _, sock := range []string{e.opts.AdminSocket, e.opts.FrontSocket} {
		if a := e.call(sock, "PUT", "/v1/config/devices/mock-2", e.header("key:7", "developer"), map[string]any{}); a.status != 404 {
			t.Fatalf("config API on %s: %+v", sock, a)
		}
	}
}

func TestServe_ShareLocalBootAndCreate(t *testing.T) {
	e := startEngine(t, func(o *Options) { o.ShareLocal = true }, "")
	e.ready()
	if a := e.front("POST", "/v1/devices", map[string]any{"name": "mock-2"}); a.status != 200 {
		t.Fatalf("boot of a discovered device: %+v", a)
	}
	if a := e.front("POST", "/v1/devices", map[string]any{"name": "pixel two"}); a.status != 200 {
		t.Fatalf("boot by name: %+v", a)
	}
	for _, name := range []string{"iPhone 15", "avd:Pixel_8", daemon.ComputerID, ""} {
		if a := e.front("POST", "/v1/devices", map[string]any{"name": name}); a.status != 404 || a.code() != "DEVICE_NOT_FOUND" {
			t.Fatalf("boot of %q: %+v", name, a)
		}
	}
	a := e.front("POST", "/v1/devices", map[string]any{"name": "x", "platform": "android", "create": map[string]any{"name": "x", "deviceType": "pixel_8"}})
	details, _ := a.body["error"].(map[string]any)["details"].(map[string]any)
	if a.status != 403 || a.message() != "this node creates no devices for a remote caller until P6 pushes its device configuration" || details["field"] != "name" {
		t.Fatalf("create: %+v", a)
	}
	if b := e.booted(); len(b) != 0 {
		t.Fatalf("the booter ran for %v", b)
	}
	// The admin socket boots as today: an unknown simulator reaches the
	// booter.
	e.admin("POST", "/v1/devices", map[string]any{"name": "Pixel_9", "platform": "android"})
	if b := e.booted(); len(b) != 1 {
		t.Fatalf("admin boot: %v", b)
	}
}

func TestServe_OnlyRefusesAnUnlistedBoot(t *testing.T) {
	e := startEngine(t, func(o *Options) { o.ShareLocal = true }, "only:mock-2")
	e.ready()
	if a := e.front("GET", "/v1/devices", nil); strings.Join(a.ids(), ",") != "mock-2@scratch" {
		t.Fatalf("list: %v", a.ids())
	}
	if a := e.front("POST", "/v1/devices", map[string]any{"name": "mock-1"}); a.code() != "DEVICE_NOT_FOUND" {
		t.Fatalf("boot of mock-1: %+v", a)
	}
	if a := e.front("POST", "/v1/devices", map[string]any{"name": "mock-2"}); a.status != 200 {
		t.Fatalf("boot of mock-2: %+v", a)
	}
	if a := e.front("POST", "/v1/leases", map[string]any{"device": "mock-1"}); a.code() != "DEVICE_NOT_FOUND" {
		t.Fatalf("lease of mock-1: %+v", a)
	}
	if b := e.booted(); len(b) != 0 {
		t.Fatalf("the booter ran for %v", b)
	}
}

func TestServe_ExitWithStdin(t *testing.T) {
	e := startEngine(t, func(o *Options) { o.ExitWithStdin = true }, "")
	e.ready()
	_ = e.stdin.Close()
	select {
	case err := <-e.done:
		e.done <- err
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("did not exit with its stdin")
	}
	for _, p := range []string{e.opts.AdminSocket, e.opts.FrontSocket} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s left: %v", p, err)
		}
	}
	// Without the flag a closed stdin changes nothing.
	f := startEngine(t, nil, "")
	f.ready()
	_ = f.stdin.Close()
	select {
	case <-f.done:
		t.Fatal("exited without --exit-with-stdin")
	case <-time.After(300 * time.Millisecond):
	}
	if a := f.admin("GET", "/v1/status", nil); a.status != 200 {
		t.Fatalf("status: %+v", a)
	}
}

// nodeNames are the testdata/nodenames.json pairs, which masond's
// TypeScript test checks too.
func nodeNames(t *testing.T) []struct{ Host, Name string } {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "nodenames.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Names []struct{ Host, Name string } `json:"names"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil || len(doc.Names) == 0 {
		t.Fatalf("nodenames.json: %v", err)
	}
	return doc.Names
}

// masond derives a node's name from its host name as DefaultHubName does,
// and serve takes only valid hub names: a mixed-case host name is refused
// as it is, and accepted as masond derives it.
func TestServe_NodeNames(t *testing.T) {
	for _, pair := range nodeNames(t) {
		if got := daemon.HubNameOf(pair.Host); got != pair.Name || !hub.ValidName(got) {
			t.Errorf("HubNameOf(%q) = %q, want %q", pair.Host, got, pair.Name)
		}
		if pair.Host != pair.Name && hub.ValidName(pair.Host) {
			t.Errorf("%q is a valid name, yet masond rewrites it", pair.Host)
		}
	}
}

func TestServe_Failures(t *testing.T) {
	cases := map[string]struct {
		key  []byte
		path string
		name string
		want string
	}{
		"short key":   {key: []byte("short"), want: "FAILED code=USAGE --principal-key-file "},
		"missing key": {path: "missing", want: "FAILED code=USAGE --principal-key-file: "},
		// The router lowercases the suffixes clients send back: a name
		// that is not a hub name would never match itself.
		"mixed-case name": {name: "Lab-Mac", key: make([]byte, KeySize), want: `FAILED code=USAGE --name "Lab-Mac": a node name is 1-32 of a-z, 0-9 and -`},
		"underscore name": {name: "lab_mac", key: make([]byte, KeySize), want: `FAILED code=USAGE --name "lab_mac"`},
		"long name":       {name: strings.Repeat("a", 33), key: make([]byte, KeySize), want: "FAILED code=USAGE --name "},
		"empty name":      {name: "", key: make([]byte, KeySize), want: `FAILED code=USAGE --name ""`},
	}
	for name, c := range cases {
		dir := shortTemp(t)
		t.Setenv(daemon.EnvHome, "")
		keyFile := filepath.Join(dir, "key")
		if c.path != "" {
			keyFile = filepath.Join(dir, c.path)
		} else if err := os.WriteFile(keyFile, c.key, 0o600); err != nil {
			t.Fatal(err)
		}
		nodeName := "n"
		if strings.HasSuffix(name, " name") {
			nodeName = c.name
		}
		var out bytes.Buffer
		err := Serve(context.Background(), Options{Home: filepath.Join(dir, "home"), AdminSocket: filepath.Join(dir, "a.sock"),
			FrontSocket: filepath.Join(dir, "f.sock"), KeyFile: keyFile, Name: nodeName}, strings.NewReader(""), &out, nil)
		if ExitCode(err) != 1 || !strings.HasPrefix(out.String(), c.want) {
			t.Errorf("%s: %v %q", name, err, out.String())
		}
	}
	// A second engine on one home: FAILED code=HUB_RUNNING, once.
	e := startEngine(t, nil, "")
	e.ready()
	var out bytes.Buffer
	o := e.opts
	o.AdminSocket, o.FrontSocket = filepath.Join(e.dir, "2", "a.sock"), filepath.Join(e.dir, "2", "f.sock")
	err := Serve(context.Background(), o, strings.NewReader(""), &out, func() daemon.Deps { return daemon.Deps{} })
	if ExitCode(err) != 1 || !strings.HasPrefix(out.String(), "FAILED code=HUB_RUNNING ") || strings.Count(out.String(), "\n") != 1 {
		t.Fatalf("second engine: %v %q", err, out.String())
	}
	// Bad lease flags, and a malformed --forward-ports or
	// MASON_FORWARD_PORTS, are usage errors before anything binds.
	for _, bad := range []Options{{LeaseMax: []string{"=8h"}}, {LeaseMax: []string{"soon"}}, {ReservationLead: "soon"}, {MeshListen: "nowhere"}, {MeshListen: "127.0.0.1:"},
		{ForwardPorts: "41000"}, {ForwardPorts: "42000-41000"}, {ForwardPorts: "80-90"}} {
		bad.Home, bad.AdminSocket, bad.FrontSocket, bad.KeyFile, bad.Name = o.Home+"x", o.AdminSocket+"x", o.FrontSocket+"x", e.opts.KeyFile, "n"
		out.Reset()
		if err := Serve(context.Background(), bad, strings.NewReader(""), &out, func() daemon.Deps { return daemon.Deps{} }); ExitCode(err) != 1 || !strings.HasPrefix(out.String(), "FAILED code=USAGE") {
			t.Errorf("%+v: %v %q", bad, err, out.String())
		}
	}
	// A socket path the system cannot bind: a plain error, reported as
	// DAEMON_UNAVAILABLE.
	long := o
	long.Home = o.Home + "-long"
	long.AdminSocket = filepath.Join(e.dir, strings.Repeat("s", 120), "a.sock")
	out.Reset()
	err = Serve(context.Background(), long, strings.NewReader(""), &out, func() daemon.Deps { return daemon.Deps{} })
	if ExitCode(err) != 1 || !strings.HasPrefix(out.String(), "FAILED code=DAEMON_UNAVAILABLE ") || !errors.Is(err, err.(*ExitError).Err) || err.Error() != err.(*ExitError).Err.Error() {
		t.Fatalf("long socket path: %v %q", err, out.String())
	}
	if ExitCode(os.ErrNotExist) != 2 {
		t.Fatal("ExitCode of a plain error")
	}
}

func TestParseLeaseFlags(t *testing.T) {
	max, devs, err := parseLeaseMax([]string{"2h", "mock-1=30m", "4h"})
	if err != nil || max != 4*time.Hour || len(devs) != 1 || devs[0].Device != "mock-1" || devs[0].Max != 30*time.Minute {
		t.Fatalf("lease max: %v %v %v", max, devs, err)
	}
	if lead, err := parseReservationLead(" "); err != nil || lead != daemon.DefaultReservationLead {
		t.Fatalf("default lead: %v %v", lead, err)
	}
	if lead, err := parseReservationLead("90m"); err != nil || lead != 90*time.Minute {
		t.Fatalf("lead: %v %v", lead, err)
	}
}

func TestCommand_Arguments(t *testing.T) {
	app := &cli.App{Name: "mason-engine", Commands: []*cli.Command{Command(nil, nil)}, ExitErrHandler: func(*cli.Context, error) {}}
	err := app.Run([]string{"mason-engine", "serve", "--admin-socket", "a", "--front-socket", "f", "--principal-key-file", "k", "--name", "n", "extra"})
	if err == nil || !strings.Contains(err.Error(), "no arguments") || ExitCode(err) != 2 {
		t.Fatalf("extra argument: %v", err)
	}
}

// startAuditEngine is an in-process engine named n1 with an audit dir,
// whose mock phones attach with the mock driver.
func startAuditEngine(t *testing.T) *engine {
	t.Helper()
	dir := shortTemp(t)
	t.Setenv(daemon.EnvHome, "")
	t.Cleanup(func() { config.SetCacheDir("") })
	e := &engine{t: t, dir: dir, key: bytes.Repeat([]byte{7}, KeySize), out: &syncBuf{}, done: make(chan error, 1)}
	if err := os.WriteFile(filepath.Join(dir, "key"), e.key, 0o600); err != nil {
		t.Fatal(err)
	}
	e.opts = Options{Home: filepath.Join(dir, "home"), AdminSocket: filepath.Join(dir, "engine", "admin.sock"),
		FrontSocket: filepath.Join(dir, "engine", "front.sock"), KeyFile: filepath.Join(dir, "key"), Name: "n1",
		ShareLocal: true, AuditDir: filepath.Join(dir, "audit")}
	deps := func() daemon.Deps {
		return daemon.Deps{
			Version: "test",
			NewDriver: func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
				return mock.New(mock.Config{Platform: "android", DeviceID: id}), daemon.DriverInfo{DriverName: "mock", Platform: "android",
					Device: report.Device{ID: id, Platform: "android"}}, func() {}, nil
			},
			ListDevices: func(platform string) []daemon.DeviceInfo {
				return []daemon.DeviceInfo{
					{ID: "mock-1", Name: "Pixel One", Model: "Pixel 8", Platform: "android", Kind: "device", Ready: true, State: "device"},
					{ID: "mock-2", Name: "Pixel Two", Model: "Pixel 8", Platform: "android", Kind: "device", Ready: true, State: "device"},
				}
			},
			// Both are mocks: never prepared.
			MockProps: func(id string) (daemon.MockProps, bool) { return daemon.MockProps{}, strings.HasPrefix(id, "mock-") },
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	e.stop = cancel
	stdin, w := io.Pipe()
	e.stdin = w
	go func() { e.done <- Serve(ctx, e.opts, stdin, e.out, deps) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-e.done:
		case <-time.After(15 * time.Second):
			t.Error("engine did not stop")
		}
	})
	if line := e.ready(); !strings.Contains(line, "READY") {
		t.Fatalf("startup: %s", line)
	}
	return e
}

// auditPage is GET /v1/audit on the admin socket, raw.
func (e *engine) auditPage(after int) (status int, contentType string, records []map[string]any, last float64) {
	e.t.Helper()
	c := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", e.opts.AdminSocket)
	}}}
	res, err := c.Get("http://engine/v1/audit?after=" + strconv.Itoa(after))
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	var page struct {
		Records []map[string]any `json:"records"`
		Last    float64          `json:"last"`
	}
	_ = json.NewDecoder(res.Body).Decode(&page)
	return res.StatusCode, res.Header.Get("Content-Type"), page.Records, page.Last
}

func (e *engine) frontLabel(method, path, lease string, body any) answer {
	e.t.Helper()
	now := time.Now().Unix()
	p := SignPrincipal(e.key, daemon.Principal{Sub: "key:7", Role: "developer", Perms: []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease},
		Node: e.opts.Name, IssuedAt: now, Expires: now + 60, Addr: "192.0.2.10", Label: "call-label"})
	return e.callWith(e.opts.FrontSocket, method, path, p, map[string]string{daemon.HeaderLease: lease}, body)
}

// Ids in the client's form (P23): every request on the front socket
// passes the mesh router, which takes this node's @n1 off the lease and
// puts it back on every id in the answer; the records hold the ids as the
// client does.
func TestServe_AuditIdsInTheClientsForm(t *testing.T) {
	e := startAuditEngine(t)
	a := e.frontLabel("POST", "/v1/leases", "", map[string]any{"device": "mock-1", "holder": "lease-label"})
	lease, _ := a.body["lease"].(map[string]any)
	id, _ := lease["id"].(string)
	if a.status != 200 || !strings.HasSuffix(id, "@n1") {
		t.Fatalf("lease: %+v", a)
	}
	if a := e.frontLabel("POST", "/v1/devices/mock-1@n1/attach", id, map[string]any{"platform": "android"}); a.status != 200 && a.code() != "" {
		t.Logf("attach: %+v", a)
	}
	if a := e.frontLabel("POST", "/v1/devices/mock-1@n1/commands/tapOn", id, map[string]any{"text": "Login"}); a.status != 200 {
		t.Fatalf("tapOn: %+v", a)
	}
	if a := e.frontLabel("DELETE", "/v1/leases/"+id, id, nil); a.status != 200 {
		t.Fatalf("release: %+v", a)
	}
	status, ct, recs, last := e.auditPage(0)
	if status != 200 || ct != daemon.AuditContentType || len(recs) == 0 || int(last) != len(recs) {
		t.Fatalf("audit: %d %q %d records, last %v", status, ct, len(recs), last)
	}
	names := []string{}
	for _, r := range recs {
		names = append(names, r["name"].(string))
		if r["leaseId"] != id || r["deviceId"] != "mock-1@n1" || r["node"] != "n1" || r["platform"] != "android" || r["deviceModel"] != "Pixel 8" {
			t.Errorf("record %v", r)
		}
		if r["name"] == "tapOn" && (r["clientLabel"] != "call-label" || r["clientAddress"] != "192.0.2.10" || r["principal"] != "key:7") {
			t.Errorf("tapOn record %v", r)
		}
		if strings.HasPrefix(r["name"].(string), "lease.") && r["clientLabel"] != "lease-label" {
			t.Errorf("lease record %v", r)
		}
	}
	if strings.Join(names, ",") != "lease.acquire,tapOn,lease.release" {
		t.Errorf("names: %v", names)
	}
}

// Records leave the engine as they were spooled (P25): the mesh router
// rewrites no id inside a record's args, the answer is typed
// application/vnd.mason.audit+json, and an error answer stays JSON.
func TestServe_AuditRecordsLeaveAsSpooled(t *testing.T) {
	e := startAuditEngine(t)
	a := e.frontLabel("POST", "/v1/leases", "", map[string]any{"device": "mock-2", "holder": "e2"})
	lease, _ := a.body["lease"].(map[string]any)
	id, _ := lease["id"].(string)
	if a.status != 200 {
		t.Fatalf("lease: %+v", a)
	}
	e.frontLabel("POST", "/v1/devices/mock-2@n1/attach", id, map[string]any{"platform": "android"})
	if a := e.frontLabel("PUT", "/v1/devices/mock-2@n1/vars", id, map[string]any{"device": "x", "lease": "y"}); a.status != 200 {
		t.Fatalf("vars: %+v", a)
	}
	yaml := "appId: com.example\nenv:\n  lease: y\nproperties:\n  device: x\n---\n- back\n"
	if a := e.frontLabel("POST", "/v1/devices/mock-2@n1/flows", id, map[string]any{"yaml": yaml}); a.status != 200 {
		t.Fatalf("flow: %+v", a)
	}
	status, ct, recs, _ := e.auditPage(0)
	if status != 200 || ct != daemon.AuditContentType {
		t.Fatalf("audit: %d %q", status, ct)
	}
	var vars, flow map[string]any
	for _, r := range recs {
		switch r["name"] {
		case "vars":
			vars = r
		case "inline.yaml":
			flow = r
		}
	}
	if vars == nil || flow == nil {
		t.Fatalf("records: %v", recs)
	}
	raw, _ := json.Marshal(vars["argsRedacted"])
	if string(raw) != `{"vars":{"device":"x","lease":"y"}}` || vars["deviceId"] != "mock-2@n1" || vars["leaseId"] != id {
		t.Errorf("vars record: %s %v", raw, vars)
	}
	args, _ := flow["argsRedacted"].(map[string]any)
	env, _ := args["env"].(map[string]any)
	props, _ := args["properties"].(map[string]any)
	if env["lease"] != "y" || props["device"] != "x" || flow["leaseId"] != id {
		t.Errorf("flow record: %v", flow)
	}
	a = e.admin("GET", "/v1/audit?limit=x", nil)
	if a.status != 400 || !strings.HasPrefix(a.header.Get("Content-Type"), "application/json") {
		t.Errorf("a bad query: %d %q", a.status, a.header.Get("Content-Type"))
	}
	if a := e.front("GET", "/v1/audit", nil); a.status != 403 {
		t.Errorf("front audit: %+v", a)
	}
}

// serveCommand runs `mason-engine serve` with args beside the required
// ones, under the mock discovery, until its admin socket answers.
func serveCommand(t *testing.T, d daemon.Deps, args ...string) *engine {
	t.Helper()
	dir := shortTemp(t)
	t.Setenv(daemon.EnvHome, "")
	t.Setenv(EnvDiscovery, "mock")
	t.Cleanup(func() { config.SetCacheDir("") })
	e := &engine{t: t, dir: dir, key: bytes.Repeat([]byte{7}, KeySize)}
	if err := os.WriteFile(filepath.Join(dir, "key"), e.key, 0o600); err != nil {
		t.Fatal(err)
	}
	e.opts = Options{AdminSocket: filepath.Join(dir, "engine", "admin.sock"), FrontSocket: filepath.Join(dir, "engine", "front.sock"), Name: "scratch"}
	args = append([]string{"mason-engine", "serve", "--home", filepath.Join(dir, "home"), "--admin-socket", e.opts.AdminSocket,
		"--front-socket", e.opts.FrontSocket, "--principal-key-file", filepath.Join(dir, "key"), "--name", "scratch"}, args...)
	deps := func() daemon.Deps { return d }
	app := &cli.App{Name: "mason-engine", Commands: []*cli.Command{Command(deps, deps)}, ExitErrHandler: func(*cli.Context, error) {}}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- app.RunContext(ctx, args) }()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(15 * time.Second):
			t.Error("engine did not stop")
		}
	})
	deadline := time.Now().Add(15 * time.Second)
	for {
		if c, err := net.Dial("unix", e.opts.AdminSocket); err == nil {
			_ = c.Close()
			return e
		}
		select {
		case err := <-done:
			t.Fatalf("serve exited: %v", err)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("no admin socket")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// G4.5: `mason-engine serve --mesh-relay-socket PATH` registers the relay
// transport, which dials a peer listed via relay through PATH; without
// the flag such a peer is not dialed.
func TestServe_MeshRelaySocket(t *testing.T) {
	for _, withFlag := range []bool{true, false} {
		t.Run(fmt.Sprintf("flag=%t", withFlag), func(t *testing.T) {
			relay := filepath.Join(shortTemp(t), "relay.sock")
			args := []string{"--mesh-listen", "127.0.0.1:0", "--mason-version", testMason}
			if withFlag {
				args = append(args, "--mesh-relay-socket", relay)
			}
			e := serveCommand(t, daemon.Deps{Version: "test"}, args...)
			ca := hubtest.NewClusterCA(t)
			peer := hub.ClusterPeer{Name: "lab", Addr: "https://relay.invalid:9330", Version: testMason, Via: hub.ViaRelay}
			if a := e.admin("PUT", "/v1/hub/cluster", clusterBody(ca, ca.Issue(t, "scratch", hubtest.LeafOptions{}), "scratch", peer)); a.status != 200 {
				t.Fatalf("push: %+v", a)
			}
			want := "no transport relay on this node"
			if withFlag {
				// Dialed through the relay socket, which is not there.
				want = "dial unix " + relay
			}
			var got string
			for deadline := time.Now().Add(15 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
				for _, p := range e.hubStatus().Peers {
					if p.Name == "lab" {
						got = p.Error
					}
				}
				if strings.Contains(got, want) {
					break
				}
			}
			if !strings.Contains(got, want) {
				t.Fatalf("lab: %q, want %q", got, want)
			}
			t.Logf("--mesh-relay-socket %t: a peer via relay: %q", withFlag, got)
		})
	}
}

// The engine prepares the physical phones config.json shares, with the
// overrides of its preparation timings; mocks and the computer are never
// prepared, and the prepare route needs testDevices.manage on the front
// socket.
func TestServe_PreparesSharedPhones(t *testing.T) {
	t.Setenv(EnvAddressStaleSec, "120")
	t.Setenv(EnvPrepareRetrySec, "10")
	e := startEngine(t, nil, "")
	e.mu.Lock()
	e.extra = []daemon.DeviceInfo{{ID: "R5CTPREP01", Name: "Lab Pixel", Platform: "android", Kind: "device", Ready: true, State: "device"}}
	e.mu.Unlock()
	e.ready()
	if err := os.WriteFile(filepath.Join(e.opts.Home, "config.json"), []byte(`{"hubDevices": [{"id": "mock-1"}, {"id": "R5CTPREP01"}, {"id": "mac"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	prepOf := func(id string) map[string]any {
		devs, _ := e.admin("GET", "/v1/devices", nil).body["devices"].([]any)
		for _, d := range devs {
			if m := d.(map[string]any); m["id"] == id+"@scratch" {
				p, _ := m["prep"].(map[string]any)
				return p
			}
		}
		return nil
	}
	var prep map[string]any
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if prep = prepOf("R5CTPREP01"); prep != nil && prep["state"] == "ready" {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	// No adb device has that serial: ready, without an address, leasable.
	if prep == nil || prep["state"] != "ready" || !strings.HasPrefix(fmt.Sprint(prep["reason"]), "adb: ") {
		t.Fatalf("prep %v", prep)
	}
	for _, id := range []string{"mock-1", daemon.ComputerID} {
		if p := prepOf(id); p != nil {
			t.Fatalf("%s prepared: %v", id, p)
		}
	}
	a := e.front("POST", "/v1/leases", map[string]any{"device": "R5CTPREP01", "ttlSec": 60})
	if a.status != 200 {
		t.Fatalf("lease: %+v", a)
	}
	if a := e.front("POST", "/v1/devices/R5CTPREP01/prepare", nil); a.status != 403 {
		t.Fatalf("prepare without manage: %+v", a)
	}
	manage := e.header("key:1", "admin", daemon.PermTestDevicesRead, daemon.PermTestDevicesManage)
	// A Retry of a leased phone names its lease, as a lease of it would.
	if a := e.call(e.opts.FrontSocket, "POST", "/v1/devices/R5CTPREP01/prepare", manage, nil); a.status != 409 ||
		!strings.HasPrefix(a.message(), "device R5CTPREP01 is leased by key:7 until ") {
		t.Fatalf("prepare a leased phone: %+v", a)
	}
	if a := e.admin("POST", "/v1/devices/mock-1/prepare", nil); a.status != 400 || a.message() != "device mock-1 is not prepared" {
		t.Fatalf("prepare a mock: %+v", a)
	}
	log, _ := os.ReadFile(filepath.Join(daemon.HubRunDir(), "daemon.log"))
	for _, want := range []string{EnvPrepareRetrySec + `="10": want whole seconds, at least 30; ignored`,
		"prepares its shared phones (address read again after 2m0s idle, retried every 5m0s)"} {
		if !strings.Contains(string(log), want) {
			t.Errorf("daemon.log lacks %q", want)
		}
	}
}

func TestPrepareTimings(t *testing.T) {
	for _, c := range []struct {
		stale, retry string
		want         [2]time.Duration
		warnings     int
	}{
		{"", "", [2]time.Duration{}, 0},
		{"120", "60", [2]time.Duration{2 * time.Minute, time.Minute}, 0},
		{"30", " 45 ", [2]time.Duration{30 * time.Second, 45 * time.Second}, 0},
		{"29", "abc", [2]time.Duration{}, 2},
		{"-5", "1.5", [2]time.Duration{}, 2},
	} {
		env := map[string]string{EnvAddressStaleSec: c.stale, EnvPrepareRetrySec: c.retry}
		var warned []string
		stale, retry := prepareTimings(func(k string) string { return env[k] }, func(f string, a ...any) { warned = append(warned, fmt.Sprintf(f, a...)) })
		if stale != c.want[0] || retry != c.want[1] || len(warned) != c.warnings {
			t.Errorf("%q %q: %v %v %v", c.stale, c.retry, stale, retry, warned)
		}
	}
}

// U47 (engine side): serve takes --forward-ports, MASON_FORWARD_PORTS
// below it, and refuses a malformed one from the environment too.
func TestServe_ForwardPortsFlag(t *testing.T) {
	cmd := Command(nil, nil)
	var found bool
	for _, f := range cmd.Flags {
		if strings.Contains(f.String(), "--forward-ports") {
			found = true
		}
	}
	if !found {
		t.Fatal("serve has no --forward-ports")
	}
	dir := shortTemp(t)
	t.Setenv(daemon.EnvHome, "")
	t.Setenv(daemon.EnvForwardPorts, "nope")
	keyFile := filepath.Join(dir, "key")
	if err := os.WriteFile(keyFile, make([]byte, KeySize), 0o600); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	err := Serve(context.Background(), Options{Home: filepath.Join(dir, "home"), AdminSocket: filepath.Join(dir, "a.sock"),
		FrontSocket: filepath.Join(dir, "f.sock"), KeyFile: keyFile, Name: "n"}, strings.NewReader(""), &out, nil)
	if ExitCode(err) != 1 || !strings.HasPrefix(out.String(), "FAILED code=USAGE --forward-ports") {
		t.Fatalf("a malformed MASON_FORWARD_PORTS: %v %q", err, out.String())
	}
}

// The range given to --forward-ports is the one the engine's forwards
// listen in, over the environment's.
func TestServe_ForwardPortsUsed(t *testing.T) {
	t.Setenv(daemon.EnvForwardPorts, "45100-45199")
	const id = "SIM-FORWARD"
	e := serveCommand(t, daemon.Deps{Version: "test", ListDevices: func(string) []daemon.DeviceInfo {
		return []daemon.DeviceInfo{{ID: id, Name: "Lab iPhone", Platform: "ios", Kind: "simulator", Ready: true, State: "Booted"}}
	}}, "--forward-ports", "45300-45399")
	a := e.admin("POST", "/v1/leases", map[string]any{"device": id, "ttlSec": 60, "require": []string{daemon.RequirePortForward}})
	lease, _ := a.body["lease"].(map[string]any)
	if a.status != 200 || lease["id"] == nil {
		t.Fatalf("lease: %+v", a)
	}
	a = e.callWith(e.opts.AdminSocket, "POST", "/v1/devices/"+id+"/forwards", "", map[string]string{daemon.HeaderLease: lease["id"].(string)}, map[string]any{})
	if port, _ := a.body["devicePort"].(float64); a.status != 200 || port < 45300 || port > 45399 {
		t.Fatalf("a forward on --forward-ports 45300-45399: %+v", a)
	}
}

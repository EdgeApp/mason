package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
)

// fakeVerify accepts "good:<sub>:<role>[:<perm>,<perm>…]" signed for node,
// and refuses anything else with the reason a real verifier would give.
func fakeVerify(key []byte, node, header string, now time.Time) (*Principal, error) {
	parts := strings.Split(header, ":")
	if (len(parts) != 4 && len(parts) != 5) || parts[0] != "good" {
		return nil, errors.New("the signature does not match")
	}
	if string(key) != "k" {
		return nil, errors.New("wrong key")
	}
	perms := []string{}
	if len(parts) == 5 {
		perms = strings.Split(parts[4], ",")
	}
	return &Principal{Sub: parts[1] + ":" + parts[2], Role: parts[3], Perms: perms, Node: node, IssuedAt: now.Unix(), Expires: now.Unix() + 60}, nil
}

const goodPrincipal = "good:key:7:developer"

// withHeader sets X-Mason-Principal (when header is not "") on every
// request, as masond's proxy does.
func withHeader(header string, h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if header != "" {
			r.Header.Set(HeaderPrincipal, header)
		}
		h.ServeHTTP(w, r)
	})
}

type frontEnv struct {
	*callerEnv
	front    *Client // the front socket's handler with a valid principal
	frontURL string
	unixURL  string
}

func newFrontEnv(t *testing.T, cfg Config) *frontEnv {
	t.Helper()
	cfg.PrincipalKey, cfg.VerifyPrincipal = []byte("k"), fakeVerify
	if cfg.Hub == nil {
		cfg.Hub = NewTestHub()
	}
	e := &frontEnv{callerEnv: newCallerEnv(t, cfg)}
	fs := httptest.NewServer(e.s.FrontHandler())
	t.Cleanup(fs.Close)
	us := httptest.NewServer(e.s.Handler())
	t.Cleanup(us.Close)
	e.frontURL, e.unixURL = fs.URL, us.URL
	signed := httptest.NewServer(withHeader(goodPrincipal, e.s.FrontHandler()))
	t.Cleanup(signed.Close)
	e.front = NewHTTPClient(signed.URL, "", nil)
	return e
}

func (e *frontEnv) lease(t *testing.T, device string) {
	t.Helper()
	res, err := e.local.AcquireLease(context.Background(), LeaseRequest{Device: device, Holder: "test"})
	if err != nil {
		t.Fatal(err)
	}
	e.front.SetLease(device, res.Lease.ID)
	e.local.SetLease(device, res.Lease.ID)
}

func get(t *testing.T, url, header string, extra map[string]string) (int, map[string]any, http.Header) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, url, nil)
	if header != "" {
		req.Header.Set(HeaderPrincipal, header)
	}
	for k, v := range extra {
		req.Header.Set(k, v)
	}
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var body map[string]any
	_ = json.NewDecoder(res.Body).Decode(&body)
	return res.StatusCode, body, res.Header
}

func errMessage(body map[string]any) string {
	e, _ := body["error"].(map[string]any)
	m, _ := e["message"].(string)
	return m
}

// recordCaller is a handler that records the caller the middleware made.
func recordCaller(into *Caller) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		*into = CallerFrom(r.Context())
		WriteJSON(w, http.StatusOK, Envelope{OK: true})
	})
}

func TestListener_CallerPerKind(t *testing.T) {
	t.Setenv(EnvHome, t.TempDir())
	var n int32
	s := New(Config{Name: "kinds", Hub: NewTestHub(), HubName: "scratch", PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify}, testDeps(&n, 0))
	var c Caller
	call := func(h http.Handler, header string) int {
		hs := httptest.NewServer(h)
		defer hs.Close()
		code, _, _ := get(t, hs.URL+"/v1/status", header, nil)
		return code
	}
	// front: a valid principal makes a remote caller with no shell
	// unless it holds testDevices.shell.
	if code := call(s.frontAuth(s.middleware(recordCaller(&c), listenFront)), goodPrincipal+":"+PermTestDevicesShell); code != 200 || !c.AllowShell {
		t.Fatalf("front with testDevices.shell: %d %+v", code, c)
	}
	if code := call(s.frontAuth(s.middleware(recordCaller(&c), listenFront)), goodPrincipal); code != 200 {
		t.Fatalf("front: %d", code)
	}
	if !c.Remote || c.AllowShell || c.Addr != "principal key:7" || c.Principal == nil || c.Principal.Role != "developer" || c.Principal.Node != "scratch" {
		t.Fatalf("front caller: %+v %+v", c, c.Principal)
	}
	if DescribeCaller(c) != "principal key:7" {
		t.Fatalf("describe: %q", DescribeCaller(c))
	}
	// The middleware alone never makes a local caller of the front socket.
	if code := call(s.middleware(recordCaller(&c), listenFront), ""); code != http.StatusUnauthorized {
		t.Fatalf("front without frontAuth: %d", code)
	}
	// unix: the header is ignored, the caller local.
	c = Caller{Remote: true}
	if code := call(stripPrincipal(s.middleware(recordCaller(&c), listenUnix)), goodPrincipal); code != 200 || c.Remote || c.Principal != nil || c.Addr != "" {
		t.Fatalf("unix: %d %+v", code, c)
	}
	// tcp: the hub's remote caller, the header ignored.
	if code := call(stripPrincipal(s.middleware(recordCaller(&c), listenTCP)), goodPrincipal); code != 200 || !c.Remote || c.Principal != nil || strings.HasPrefix(c.Addr, "principal") {
		t.Fatalf("tcp: %d %+v", code, c)
	}
	// A verifier's daemon error gives its message alone.
	if got := principalReason(Errorf(CodeUsage, "expired")); got != "expired" {
		t.Fatalf("principalReason: %q", got)
	}
	// Without a key the front socket answers nobody.
	bare := New(Config{Name: "bare", Hub: NewTestHub()}, testDeps(&n, 0))
	hs := httptest.NewServer(bare.FrontHandler())
	defer hs.Close()
	if code, body, _ := get(t, hs.URL+"/v1/status", goodPrincipal, nil); code != 401 || !strings.Contains(errMessage(body), "no principal key") {
		t.Fatalf("no key: %d %v", code, body)
	}
}

func TestListener_FrontNeedsAPrincipal(t *testing.T) {
	for _, mesh := range []bool{false, true} {
		cfg := Config{HubName: "scratch"}
		if mesh {
			cfg.Mesh = &fakeMesh{}
		}
		e := newFrontEnv(t, cfg)
		for _, path := range []string{"/v1/devices", "/v1/hub", "/v1/status", "/v1/viewer"} {
			code, body, h := get(t, e.frontURL+path, "", nil)
			if code != http.StatusUnauthorized || h.Get(HeaderErrorCode) != string(CodeUsage) || !strings.Contains(errMessage(body), "missing X-Mason-Principal") {
				t.Fatalf("mesh %t %s without a header: %d %v", mesh, path, code, body)
			}
			code, body, _ = get(t, e.frontURL+path, "good:but-bad", nil)
			if code != http.StatusUnauthorized || !strings.Contains(errMessage(body), "invalid X-Mason-Principal: the signature does not match") {
				t.Fatalf("mesh %t %s bad header: %d %v", mesh, path, code, body)
			}
		}
		if mesh {
			if code, body, _ := get(t, e.frontURL+"/v1/hub", goodPrincipal, nil); code != 200 {
				t.Fatalf("hub with a principal: %d %v", code, body)
			}
		}
	}
}

func TestListener_FrontIsRemote(t *testing.T) {
	e := newFrontEnv(t, Config{HubName: "scratch", DeviceConfig: daemontest.DeviceConfig(t, "mock-1")})
	ctx := context.Background()
	// Shutdown and the local config API are refused.
	req, _ := http.NewRequest(http.MethodPost, e.frontURL+"/v1/shutdown", nil)
	req.Header.Set(HeaderPrincipal, goodPrincipal)
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	if res.StatusCode != http.StatusForbidden {
		t.Fatalf("shutdown: %d", res.StatusCode)
	}
	if code, _, _ := get(t, e.frontURL+"/v1/config/devices", goodPrincipal, nil); code != http.StatusForbidden {
		t.Fatalf("config: %d", code)
	}
	// runShell, cwd, flow files and host app paths are refused.
	e.lease(t, "mock-1")
	if _, err := e.front.Attach(ctx, "mock-1", AttachConfig{Platform: "mock", AppFile: "/tmp/app.apk"}); err == nil || codeOf(t, err) != CodeForbidden {
		t.Fatalf("host app path: %v", err)
	}
	if _, err := e.front.Attach(ctx, "mock-1", AttachConfig{Platform: "mock"}); err != nil {
		t.Fatal(err)
	}
	_, err = e.front.Command(ctx, "mock-1", "runShell", "echo hi", true)
	wantErrCode(t, err, CodeForbidden)
	_, err = e.front.CommandCwd(ctx, "mock-1", "tapOn", "X", "/home/someone", true)
	wantErrCode(t, err, CodeForbidden)
	_, err = e.front.Flow(ctx, "mock-1", FlowRequest{File: "/etc/flow.yaml"}, true)
	wantErrCode(t, err, CodeForbidden)
	_, err = e.front.Flow(ctx, "mock-1", FlowRequest{YAML: "appId: x\n---\n- tapOn: X\n", Cwd: "/tmp"}, true)
	wantErrCode(t, err, CodeForbidden)
	if _, err := e.front.CommandCwd(ctx, "mock-1", "tapOn", "X", "", true); err != nil {
		t.Fatalf("a plain step: %v", err)
	}
	// The unix socket still may.
	if _, err := e.local.Command(ctx, "mock-1", "runShell", map[string]any{"command": "echo hi", "output": "x"}, true); err != nil {
		t.Fatalf("unix runShell: %v", err)
	}
}

func TestListener_FrontLocations(t *testing.T) {
	t.Setenv(envTestMachine, "lab")
	e := newFrontEnv(t, Config{HubName: "scratch", DeviceConfig: daemontest.DeviceConfig(t, "mock-1")})
	location := func(path string, extra map[string]string) string {
		t.Helper()
		code, body, _ := get(t, e.frontURL+path, goodPrincipal, extra)
		if code != 200 {
			t.Fatalf("%s: %d %v", path, code, body)
		}
		if d, ok := body["device"].(map[string]any); ok {
			return d["location"].(string)
		}
		devs, _ := body["devices"].([]any)
		if len(devs) != 1 {
			t.Fatalf("%s: %v", path, body)
		}
		return devs[0].(map[string]any)["location"].(string)
	}
	for _, path := range []string{"/v1/devices", "/v1/devices?scope=local", "/v1/devices/mock-1"} {
		if got := location(path, nil); got != LocationLocal {
			t.Errorf("%s: %s, want local", path, got)
		}
		if got := location(path, map[string]string{HeaderClientMachine: "elsewhere"}); got != LocationMesh {
			t.Errorf("%s from elsewhere: %s, want mesh", path, got)
		}
	}
}

func TestListener_LeaseHolderNamesThePrincipal(t *testing.T) {
	e := newFrontEnv(t, Config{HubName: "scratch", DeviceConfig: daemontest.DeviceConfig(t, "mock-1")})
	ctx := context.Background()
	res, err := e.front.AcquireLease(ctx, LeaseRequest{Device: "mock-1", Holder: "ci run 42"})
	if err != nil {
		t.Fatal(err)
	}
	if res.Lease.Holder != "key:7" || res.Lease.Label != "ci run 42" {
		t.Fatalf("lease holder %q label %q", res.Lease.Holder, res.Lease.Label)
	}
	if _, err := e.front.ReleaseLease(ctx, res.Lease.ID); err != nil {
		t.Fatal(err)
	}
	now := time.Now().UTC()
	r, err := e.front.Reserve(ctx, ReservationRequest{Device: "mock-1", StartAt: now.Add(time.Hour).Format(time.RFC3339), ClientTime: now.Format(time.RFC3339)})
	if err != nil {
		t.Fatal(err)
	}
	if r.Lease.Holder != "key:7" || r.Lease.Label != "" {
		t.Fatalf("reservation holder %q label %q", r.Lease.Holder, r.Lease.Label)
	}
}

func TestListener_FrontRequestIDsArePerPrincipal(t *testing.T) {
	var n int32
	s := New(Config{Name: "ids", Hub: NewTestHub(), HubName: "scratch", PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify}, testDeps(&n, 0))
	var seen string
	record := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r.Header.Get(HeaderRequestID)
		WriteJSON(w, http.StatusOK, Envelope{OK: true})
	})
	for _, c := range []struct {
		h                http.Handler
		header, id, want string
	}{
		{s.frontAuth(record), goodPrincipal, "r1", "key:7/r1"},
		{s.frontAuth(record), "good:account:12:tester", "r1", "account:12/r1"},
		{s.frontAuth(record), goodPrincipal, "", ""},
		{stripPrincipal(record), goodPrincipal, "r1", "r1"},
	} {
		hs := httptest.NewServer(c.h)
		seen = "unset"
		extra := map[string]string{}
		if c.id != "" {
			extra[HeaderRequestID] = c.id
		}
		code, _, _ := get(t, hs.URL+"/v1/status", c.header, extra)
		hs.Close()
		if code != 200 || seen != c.want {
			t.Errorf("%s %q: %d %q, want %q", c.header, c.id, code, seen, c.want)
		}
	}
}

func TestListener_FrontShellNeedsTheShellPermission(t *testing.T) {
	e := newFrontEnv(t, Config{HubName: "scratch", DeviceConfig: daemontest.DeviceConfig(t, "mock-1")})
	ctx := context.Background()
	shell := httptest.NewServer(withHeader(goodPrincipal+":"+PermTestDevicesRead+","+PermTestDevicesShell, e.s.FrontHandler()))
	t.Cleanup(shell.Close)
	sc := NewHTTPClient(shell.URL, "", nil)
	res, err := sc.AcquireLease(ctx, LeaseRequest{Device: "mock-1", Attach: &AttachConfig{Platform: "mock"}})
	if err != nil {
		t.Fatal(err)
	}
	sc.SetLease("mock-1", res.Lease.ID)
	e.front.SetLease("mock-1", res.Lease.ID)
	// The same key:7 without testDevices.shell is refused its shell.
	_, err = e.front.Command(ctx, "mock-1", "runShell", "echo p4", true)
	if de := wantErrCode(t, err, CodeForbidden); !strings.Contains(de.Message, "runShell needs the testDevices.shell permission") {
		t.Fatalf("refusal %q", de.Message)
	}
	out, err := sc.Command(ctx, "mock-1", "runShell", map[string]any{"command": "echo p4", "output": "x"}, true)
	if err != nil {
		t.Fatalf("runShell with testDevices.shell: %v", err)
	}
	if !strings.Contains(fmt.Sprint(out), "p4") {
		t.Fatalf("runShell result %+v", out)
	}
	// It is still remote: no host paths.
	_, err = sc.CommandCwd(ctx, "mock-1", "tapOn", "X", "/home/someone", true)
	wantErrCode(t, err, CodeForbidden)
}

func TestListener_RunNeedsAKeyForTheFrontSocket(t *testing.T) {
	home := shortTemp(t)
	t.Setenv(EnvHome, home)
	var n int32
	front := filepath.Join(home, "front.sock")
	s := New(Config{HubProcess: true, Hub: NewTestHub(), Socket: filepath.Join(home, "admin.sock"), FrontSocket: front}, testDeps(&n, 0))
	err := s.Run(context.Background())
	if e, ok := err.(*Error); !ok || e.Code != CodeUsage || !strings.Contains(e.Message, "principal key") {
		t.Fatalf("run: %v", err)
	}
	for _, p := range []string{front, filepath.Join(home, "admin.sock")} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s bound: %v", p, err)
		}
	}
}

// shortTemp is a private temporary directory short enough for a unix
// socket path on macOS.
func shortTemp(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "mdl")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	dir, _ = filepath.EvalSymlinks(dir)
	return dir
}

func waitReady(t *testing.T, ready *syncBuf, want string) string {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if out := ready.String(); strings.Contains(out, want) {
			return out
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no %s: %q", want, ready.String())
	return ""
}

func TestListener_RunServesBothSocketsAndLeavesTheirDirectory(t *testing.T) {
	for _, failed := range []bool{false, true} {
		home := shortTemp(t)
		t.Setenv(EnvHome, filepath.Join(home, "home"))
		sockDir := filepath.Join(home, "engine")
		admin, front := filepath.Join(sockDir, "admin.sock"), filepath.Join(sockDir, "front.sock")
		var n int32
		ready := &syncBuf{}
		m := &fakeMesh{}
		if failed {
			m.startErr = Errorf(CodeHubNameTaken, "taken")
		}
		s := New(Config{HubProcess: true, Hub: NewTestHub(), HubName: "scratch", Mesh: m, Ready: ready,
			Socket: admin, FrontSocket: front, PrincipalKey: []byte("k"), VerifyPrincipal: fakeVerify}, testDeps(&n, 0))
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan error, 1)
		go func() { done <- s.Run(ctx) }()
		if failed {
			if err := <-done; err == nil {
				t.Fatal("mesh refusal: no error")
			}
			if !strings.HasPrefix(ready.String(), "FAILED code=HUB_NAME_TAKEN") {
				t.Fatalf("startup line %q", ready.String())
			}
		} else {
			line := waitReady(t, ready, "READY")
			if !strings.HasPrefix(line, "READY socket="+admin+" front="+front+" pid=") {
				t.Fatalf("READY line %q", line)
			}
			for _, p := range []string{admin, front} {
				st, err := os.Stat(p)
				if err != nil || st.Mode().Perm() != 0o600 {
					t.Fatalf("%s: %v %v", p, st, err)
				}
			}
			if st, err := os.Stat(sockDir); err != nil || st.Mode().Perm() != 0o700 {
				t.Fatalf("socket dir: %v %v", st, err)
			}
			info, err := readInfoAt(HubRunDir())
			if err != nil || info.FrontSocket != front || info.SocketPath != admin || info.HTTPAddr != "" || info.WebAddr != "" {
				t.Fatalf("daemon.json: %+v %v", info, err)
			}
			// Both sockets answer.
			for _, p := range []string{admin, front} {
				c := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
					return (&net.Dialer{}).DialContext(ctx, "unix", p)
				}}}
				req, _ := http.NewRequest(http.MethodGet, "http://x/v1/status", nil)
				req.Header.Set(HeaderPrincipal, goodPrincipal)
				res, err := c.Do(req)
				if err != nil || res.StatusCode != 200 {
					t.Fatalf("%s: %v %v", p, res, err)
				}
				res.Body.Close()
			}
			cancel()
			if err := <-done; err != nil {
				t.Fatal(err)
			}
		}
		cancel()
		for _, p := range []string{admin, front} {
			if _, err := os.Stat(p); !os.IsNotExist(err) {
				t.Fatalf("failed %t: %s left: %v", failed, p, err)
			}
		}
		if st, err := os.Stat(sockDir); err != nil || !st.IsDir() {
			t.Fatalf("failed %t: the socket directory went: %v", failed, err)
		}
	}
}

func TestListener_SocketDirectoryMustBePrivate(t *testing.T) {
	home := shortTemp(t)
	t.Setenv(EnvHome, filepath.Join(home, "home"))
	open := filepath.Join(home, "open")
	if err := os.Mkdir(open, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(open, 0o755); err != nil {
		t.Fatal(err)
	}
	var n int32
	s := New(Config{HubProcess: true, Hub: NewTestHub(), Socket: filepath.Join(open, "admin.sock")}, testDeps(&n, 0))
	err := s.Run(context.Background())
	if e, ok := err.(*Error); !ok || e.Code != CodeUsage || !strings.Contains(e.Message, "private directory") {
		t.Fatalf("run: %v", err)
	}
}

// A listener that cannot bind fails Run and closes the listeners bound
// before it, so the admin socket is gone and no READY line is written.
func TestListener_RunClosesTheBoundListenersWhenALaterOneFails(t *testing.T) {
	for _, tc := range []struct {
		name string
		cfg  func(t *testing.T, home string, cfg *Config)
		want string
	}{
		{"front socket in a shared directory", func(t *testing.T, home string, cfg *Config) {
			open := filepath.Join(home, "open")
			if err := os.Mkdir(open, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(open, 0o755); err != nil {
				t.Fatal(err)
			}
			cfg.FrontSocket = filepath.Join(open, "front.sock")
			cfg.PrincipalKey = []byte("k")
			cfg.VerifyPrincipal = fakeVerify
		}, "private directory"},
		{"TCP address in use", func(t *testing.T, home string, cfg *Config) {
			taken, err := net.Listen("tcp", "127.0.0.1:0")
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = taken.Close() })
			cfg.HTTPAddr = taken.Addr().String()
			cfg.Token = "t"
		}, "listen 127.0.0.1:"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := shortTemp(t)
			t.Setenv(EnvHome, filepath.Join(home, "home"))
			admin := filepath.Join(home, "engine", "admin.sock")
			ready := &syncBuf{}
			cfg := Config{HubProcess: true, Hub: NewTestHub(), Ready: ready, Socket: admin}
			tc.cfg(t, home, &cfg)
			var n int32
			err := New(cfg, testDeps(&n, 0)).Run(context.Background())
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("run: %v", err)
			}
			if _, err := net.Dial("unix", admin); err == nil {
				t.Fatal("the admin socket still answers")
			}
			if strings.Contains(ready.String(), "READY") {
				t.Fatalf("startup line %q", ready.String())
			}
		})
	}
}

func TestListener_HubSocketFallbackDirectoryStillRemoved(t *testing.T) {
	// A home long enough that the hub socket falls back to /tmp.
	home := filepath.Join(shortTemp(t), strings.Repeat("h", 100))
	t.Setenv(EnvHome, home)
	if err := os.MkdirAll(HubRunDir(), 0o700); err != nil {
		t.Fatal(err)
	}
	sock, err := hubSocketPath()
	if err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(sock) == HubRunDir() {
		t.Fatalf("no fallback: %s", sock)
	}
	var n int32
	ready := &syncBuf{}
	s := New(Config{HubProcess: true, Hub: NewTestHub(), Ready: ready}, testDeps(&n, 0))
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- s.Run(ctx) }()
	if line := waitReady(t, ready, "READY"); !strings.Contains(line, " http= pid=") || strings.Contains(line, "front=") {
		t.Fatalf("READY line %q", line)
	}
	cancel()
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Dir(sock)); !os.IsNotExist(err) {
		t.Fatalf("fallback directory left: %v", err)
	}
}

func TestReadyLine(t *testing.T) {
	cases := []struct{ http, front, want string }{
		{"", "", "READY socket=/a http= pid=7"},
		{"127.0.0.1:1", "", "READY socket=/a http=127.0.0.1:1 pid=7"},
		{"", "/f", "READY socket=/a front=/f pid=7"},
		{"127.0.0.1:1", "/f", "READY socket=/a http=127.0.0.1:1 front=/f pid=7"},
	}
	for _, c := range cases {
		if got := readyLine("/a", c.http, c.front, 7, ""); got != c.want {
			t.Errorf("readyLine(%q, %q) = %q", c.http, c.front, got)
		}
	}
}

package mason

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/hubd"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// node is a hub with the mock driver behind an HTTPS front door at
// /api/v2/test-devices, as a Mason node serves its engine, recording the
// requests it gets.
type node struct {
	url, pin string
	mu       sync.Mutex
	seen     []*http.Request
	// missing is what a route the node does not have answers ("" for Not found).
	missing string
}

func newNode(t *testing.T, key string) *node {
	t.Helper()
	deps := daemon.Deps{
		NewDriver: func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			return mock.New(mock.Config{Platform: "mock", DeviceID: id}), daemon.DriverInfo{DriverName: "mock", Platform: "mock"}, func() {}, nil
		},
		ListDevices: func(string) []daemon.DeviceInfo {
			return []daemon.DeviceInfo{{ID: "mock-1", Platform: "mock", Kind: "device", Ready: true}}
		},
	}
	s := daemon.New(daemon.Config{Name: "node", Hub: &hubd.Server{}, HubName: "node", Token: key, HTTPAddr: ":7433",
		ReportsDir: t.TempDir(), DeviceConfig: daemontest.DeviceConfig(t, "mock-1")}, deps)
	inner := s.TCPHandler()
	n := &node{}
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n.mu.Lock()
		n.seen = append(n.seen, r.Clone(context.Background()))
		n.mu.Unlock()
		rest, ok := strings.CutPrefix(r.URL.Path, TestDevicesPrefix)
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			msg := "Not found"
			if n.missing != "" {
				msg = n.missing
			}
			_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
			return
		}
		r2 := r.Clone(r.Context())
		r2.URL.Path, r2.URL.RawPath = "/v1"+rest, ""
		inner.ServeHTTP(w, r2)
	}))
	t.Cleanup(hs.Close)
	t.Cleanup(func() { s.Shutdown("test done"); <-s.Done() })
	n.url, n.pin = hs.URL, client.PinOf(hs.Certificate().RawSubjectPublicKeyInfo)
	return n
}

func (n *node) requests() []*http.Request {
	n.mu.Lock()
	defer n.mu.Unlock()
	return slices.Clone(n.seen)
}

func (n *node) find(method, path string) *http.Request {
	for _, r := range n.requests() {
		if r.Method == method && r.URL.Path == path {
			return r
		}
	}
	return nil
}

// targetEnv is a home whose config.json holds target t (n, with key) and
// any extra targets, with its own daemon home.
func targetEnv(t *testing.T, n *node, key string, extra string) []string {
	t.Helper()
	home := cleanEnv(t)
	if err := os.MkdirAll(filepath.Join(home, ".mason"), 0o700); err != nil {
		t.Fatal(err)
	}
	doc := fmt.Sprintf(`{"version":1,"defaults":{"test":"t"},"targets":{"t":{"url":%q,"pin":%q,"key":%q,"node":"master"}%s}}`, n.url, n.pin, key, extra)
	if err := os.WriteFile(filepath.Join(home, ".mason", "config.json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	daemonHome := filepath.Join(home, "daemon")
	t.Setenv("MASON_DAEMON_HOME", daemonHome)
	t.Setenv("MASON_DAEMON", "target-test")
	return []string{"HOME=" + home, "MASON_DAEMON_HOME=" + daemonHome}
}

// runMason runs mason in-process, with os.Stdout and os.Stderr captured
// (the engine's commands print there).
func runMason(t *testing.T, env []string, args ...string) (stdout, stderr string, code int) {
	t.Helper()
	outR, outW, _ := os.Pipe()
	errR, errW, _ := os.Pipe()
	oldOut, oldErr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = outW, errW
	done := make(chan [2]string)
	go func() {
		o, _ := io.ReadAll(outR)
		e, _ := io.ReadAll(errR)
		done <- [2]string{string(o), string(e)}
	}()
	var own bytes.Buffer
	func() {
		defer func() { os.Stdout, os.Stderr = oldOut, oldErr }()
		code = run(append([]string{"mason"}, args...), env, &own, newApp)
	}()
	outW.Close()
	errW.Close()
	r := <-done
	stdout, stderr = r[0], r[1]+own.String()
	t.Logf("$ mason %s\n%s%s(exit %d)", strings.Join(args, " "), stdout, stderr, code)
	return stdout, stderr, code
}

// The testing commands reach the node --target names, through
// /api/v2/test-devices, with the target's key and pin.
func TestMasonTarget(t *testing.T) {
	n := newNode(t, "node-key")
	env := targetEnv(t, n, "node-key", "")
	if out, _, code := runMason(t, env, "devices", "--target", "t"); code != 0 || !strings.Contains(out, "mock-1") || n.find("GET", TestDevicesPrefix+"/devices") == nil {
		t.Fatalf("devices: exit %d", code)
	}
	r := n.find("GET", TestDevicesPrefix+"/devices")
	if r.Header.Get("Authorization") != "Bearer node-key" || r.Header.Get(client.VersionHeader) != masonVersion() || !strings.HasPrefix(r.Header.Get("User-Agent"), "mason-cli/") {
		t.Errorf("headers %v", r.Header)
	}
	if _, _, code := runMason(t, env, "lease", "--target", "t", "--device", "mock-1"); code != 0 || n.find("POST", TestDevicesPrefix+"/leases") == nil {
		t.Fatalf("lease: exit %d", code)
	}
	if _, _, code := runMason(t, env, "device", "mock-1", "tapOn", "--text", "x", "--target", "t"); code != 0 {
		t.Fatalf("tapOn: exit %d", code)
	}
	tap := n.find("POST", TestDevicesPrefix+"/devices/mock-1/commands/tapOn")
	if tap == nil || tap.Header.Get(daemon.HeaderLease) == "" {
		t.Fatalf("the one-shot carried no lease: %v", tap)
	}
	if _, _, code := runMason(t, env, "renew", "--target", "t", "--device", "mock-1", "--ttl", "1h"); code != 0 {
		t.Fatalf("renew: exit %d", code)
	}
	flow := filepath.Join(t.TempDir(), "f.yaml")
	if err := os.WriteFile(flow, []byte("appId: x\n---\n- launchApp\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, errOut, code := runMason(t, env, "test", "--target", "t", "--record", flow, "--device", "mock-1"); code != 2 || !strings.Contains(errOut, "unavailable with test --target") {
		t.Errorf("test --record: exit %d", code)
	}
	if _, _, code := runMason(t, env, "test", "--target", "t", flow, "--device", "mock-1", "--output", t.TempDir()); code != 0 ||
		n.find("POST", TestDevicesPrefix+"/devices/mock-1/flows") == nil {
		t.Fatalf("test --target: exit %d", code)
	}
	if _, _, code := runMason(t, env, "release", "--target", "t", "--device", "mock-1"); code != 0 {
		t.Fatalf("release: exit %d", code)
	}
	for _, r := range n.requests() {
		if !strings.HasPrefix(r.URL.Path, TestDevicesPrefix+"/") {
			t.Errorf("%s %s is outside the engine's prefix", r.Method, r.URL.Path)
		}
	}
}

// The refusals: a / with no node after it, an unknown target, --target-hub,
// a 426, and MASON_TARGET alone running locally.
func TestMasonTargetRefusals(t *testing.T) {
	n := newNode(t, "node-key")
	old := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUpgradeRequired)
		fmt.Fprint(w, `{"error":"This node accepts mason 9.0.0 or later. Run mason update.","oldest":"9.0.0","version":"9.0.0"}`)
	}))
	t.Cleanup(old.Close)
	// A plain http:// node with a pin: nothing would check the pin, and
	// the key would go out in the clear.
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Errorf("the plain node was asked: %s %s (Authorization %q)", r.Method, r.URL.Path, r.Header.Get("Authorization"))
	}))
	t.Cleanup(plain.Close)
	otherPin := client.PinOf(old.Certificate().RawSubjectPublicKeyInfo)
	extra := fmt.Sprintf(`,"old":{"url":%q,"pin":%q,"key":"k"},"plain":{"url":%q,"pin":%q,"key":"k"},"bare":{"url":%q,"key":"k"}`,
		old.URL, otherPin, plain.URL, otherPin, plain.URL)
	env := targetEnv(t, n, "node-key", extra)
	for _, c := range []struct {
		args []string
		code int
		want string
	}{
		{[]string{"devices", "--target", "t/"}, 2, "--target <name>/<node> needs a node after the /"},
		{[]string{"devices", "--target", "nope/alpha"}, 2, "the targets are bare, old, plain, t"},
		{[]string{"devices", "--target", "t", "--key-file", "/no/such/key"}, 2, "--key-file: "},
		{[]string{"devices", "--target", "t", "--pin", "not-a-pin"}, 2, "--pin: "},
		{[]string{"devices", "--target", "nope"}, 2, "the targets are bare, old, plain, t"},
		{[]string{"lease", "--target-hub", "localhost:7433", "--device", "x"}, 2, "unknown flag --target-hub"},
		{[]string{"lease", "--ca", "f", "--device", "x"}, 2, "unknown flag --ca"},
		{[]string{"devices", "--target", "old"}, 1, "This node accepts mason 9.0.0 or later. Run mason update."},
		{[]string{"devices", "--key-file", "k"}, 2, "--key-file needs --target"},
		{[]string{"test", "--pin", "p", "f.yaml"}, 2, "--pin needs --target"},
		{[]string{"devices", "--target", "plain"}, 2, `target "plain": a pin needs an https origin, not ` + plain.URL},
		{[]string{"lease", "--target", "bare", "--pin", otherPin, "--device", "mock-1"}, 2, "a pin needs an https origin"},
	} {
		if _, errOut, code := runMason(t, env, c.args...); code != c.code || !strings.Contains(errOut, c.want) {
			t.Errorf("%v: exit %d, want %d and %q", c.args, code, c.code, c.want)
		}
	}
	// MASON_TARGET names the remote commands' target, not the testing
	// commands': devices lists this computer's.
	t.Setenv("MAESTRO_D_MOCK_DEVICES", "mock-local")
	before := len(n.requests())
	if out, _, code := runMason(t, append(env, "MASON_TARGET=t"), "-p", "mock", "devices", "--json"); code != 0 || !strings.Contains(out, "mock-local") || len(n.requests()) != before {
		t.Errorf("MASON_TARGET: exit %d %q", code, out)
	}
	if len(n.requests()) != 0 {
		t.Errorf("the node was asked: %d requests", len(n.requests()))
	}
}

// A worker target serves no builds: test --build from it says so.
func TestMasonTargetWorkerBuild(t *testing.T) {
	n := newNode(t, "node-key")
	env := targetEnv(t, n, "node-key", "")
	for _, n.missing = range []string{"", "This worker runs Mason 2.18.0 and has no GET /api/v2/runs, which mason 2.11.1 asked for. A worker serves only calls about itself; ask a master or a host."} {
		_, errOut, code := runMason(t, env, "test", "--target", "t", "--build", testRun, "f.yaml", "--device", "mock-1")
		if code != 1 || !strings.Contains(errOut, `target "t" serves no builds (HTTP 404): builds come from a master or host target`) {
			t.Errorf("%q: exit %d: %s", n.missing, code, errOut)
		}
	}
	// A master or host that lacks the route says so itself, with both versions.
	n.missing = "This master runs Mason 2.18.0 and has no GET /api/v2/runs, which mason 2.19.0 asked for. Update this master."
	if _, errOut, code := runMason(t, env, "test", "--target", "t", "--build", testRun, "f.yaml", "--device", "mock-1"); code != 1 || !strings.Contains(errOut, n.missing) || strings.Contains(errOut, "serves no builds") {
		t.Errorf("a master: exit %d: %s", code, errOut)
	}
}

// mason's help names no --target-hub and no client --ca or --token; the
// daemon's own --token stays on daemon serve.
func TestMasonHelpHasNoTargetHub(t *testing.T) {
	cleanEnv(t)
	app, _ := newApp()
	for _, s := range helpText(app.Commands, app.Flags) {
		if strings.Contains(s, "--target-hub") || strings.Contains(s, "MAESTRO_D_HUB") || strings.Contains(s, "MAESTRO_D_CA") {
			t.Errorf("help names --target-hub: %q", s)
		}
	}
	for _, path := range [][]string{{"lease"}, {"renew"}, {"release"}, {"reserve"}, {"claim"}, {"devices", "list"}} {
		if d := find(t, app, path...).Description; strings.Contains(d, "--token") || strings.Contains(d, "--ca ") || !strings.Contains(d, "--target value") {
			t.Errorf("%v --help:\n%s", path, d)
		}
	}
	if d := find(t, app, "install").Description; !strings.Contains(d, "--token value") || !strings.Contains(d, "--http listener") {
		t.Errorf("install --help:\n%s", d)
	}
	if d := find(t, app, "daemon", "serve").Description; !strings.Contains(d, "--token value") {
		t.Errorf("daemon serve --help:\n%s", d)
	}
	for _, path := range [][]string{{"devices"}, {"screenshot"}} {
		var names []string
		for _, f := range find(t, app, path...).Flags {
			names = append(names, f.Names()...)
		}
		if !slices.Contains(names, "target") || !slices.Contains(names, "key-file") || !slices.Contains(names, "pin") {
			t.Errorf("%v flags %v", path, names)
		}
	}
}

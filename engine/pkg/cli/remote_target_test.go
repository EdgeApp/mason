package cli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/cli/common"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/hubd"
)

const nodePrefix = "/api/v2/test-devices"

// nodeRequest is one request the test node saw.
type nodeRequest struct {
	method, path string
	header       http.Header
	body         []byte
}

// testNode is a hub with the mock driver behind an HTTPS front door that
// serves it at /api/v2/test-devices, as a Mason node does, recording every
// request.
type testNode struct {
	url, pin string
	mu       sync.Mutex
	seen     []nodeRequest
}

func newTestNode(t *testing.T) *testNode {
	t.Helper()
	deps := daemon.Deps{
		NewDriver: func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			return mock.New(mock.Config{Platform: "mock", DeviceID: id}), daemon.DriverInfo{DriverName: "mock", Platform: "mock"}, func() {}, nil
		},
		ListDevices: func(string) []daemon.DeviceInfo {
			return []daemon.DeviceInfo{{ID: "mock-1", Platform: "mock", Kind: "device", Ready: true}}
		},
	}
	s := daemon.New(daemon.Config{Name: "node", Hub: &hubd.Server{}, HubName: "node", Token: "node-key", HTTPAddr: ":7433",
		ReportsDir: t.TempDir(), DeviceConfig: daemontest.DeviceConfig(t, "mock-1")}, deps)
	inner := s.TCPHandler()
	n := &testNode{}
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body []byte
		if r.Method != http.MethodPut {
			body, _ = io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(body))
		}
		n.mu.Lock()
		n.seen = append(n.seen, nodeRequest{r.Method, r.URL.Path, r.Header.Clone(), body})
		n.mu.Unlock()
		rest, ok := strings.CutPrefix(r.URL.Path, nodePrefix)
		if !ok {
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `{"error":"Not found"}`)
			return
		}
		r2 := r.Clone(r.Context())
		r2.URL.Path, r2.URL.RawPath = "/v1"+rest, ""
		inner.ServeHTTP(w, r2)
	}))
	t.Cleanup(hs.Close)
	t.Cleanup(func() { s.Shutdown("test done"); <-s.Done() })
	n.url = hs.URL
	sum := sha256.Sum256(hs.Certificate().RawSubjectPublicKeyInfo)
	n.pin = "sha256//" + base64.StdEncoding.EncodeToString(sum[:])
	return n
}

func (n *testNode) requests() []nodeRequest {
	n.mu.Lock()
	defer n.mu.Unlock()
	return slices.Clone(n.seen)
}

// saw reports a request with that method and path.
func (n *testNode) saw(method, path string) bool {
	return slices.ContainsFunc(n.requests(), func(r nodeRequest) bool { return r.method == method && r.path == path })
}

// hookBrand is masonBrand with a --target hook whose only target, "t", is
// node. --key-file's file replaces the key; --pin the pin.
func hookBrand(n *testNode) Brand {
	b := masonBrand
	b.Remote = &RemoteTarget{Resolve: func(name, keyFile, pin string) (*common.Target, error) {
		if strings.Contains(name, "/") {
			return nil, daemon.Errorf(daemon.CodeUsage, "a node inside a target comes with the cluster mesh (P5); use the node's own target")
		}
		if name != "t" {
			return nil, daemon.Errorf(daemon.CodeUsage, "no target %q; the targets are t", name)
		}
		key := "node-key"
		if keyFile != "" {
			data, err := os.ReadFile(keyFile)
			if err != nil {
				return nil, err
			}
			key = strings.TrimSpace(string(data))
		}
		if pin == "" && n != nil {
			pin = n.pin
		}
		url := "https://node.test:9300"
		if n != nil {
			url = n.url
		}
		return &common.Target{Name: name, URL: url, Prefix: nodePrefix, Token: key, Pin: pin,
			Headers: map[string]string{"X-Mason-Cli-Version": "2.0.0-test"}}, nil
	}}
	return b
}

// runApp runs app with args, returning its output and exit code.
func runApp(t *testing.T, app *cli.App, args ...string) (stdout, stderr string, code int) {
	t.Helper()
	app.ExitErrHandler = func(*cli.Context, error) {}
	var err error
	stdout, stderr = captureOutput(t, func() { err = app.Run(append([]string{app.Name}, args...)) })
	if err != nil {
		var ec cli.ExitCoder
		if errors.As(err, &ec) {
			code = ec.ExitCode()
		} else {
			code = -1
			stderr += err.Error()
		}
	}
	t.Logf("$ %s %s\n%s%s(exit %d)", app.Name, strings.Join(args, " "), stdout, stderr, code)
	return stdout, stderr, code
}

func names(set []dflag) []string {
	var out []string
	for _, f := range set {
		out = append(out, f.Name)
	}
	return out
}

func TestSwapTarget(t *testing.T) {
	hook := hookBrand(nil).Remote
	if got := swapTarget(leaseFlags, nil); &got[0] != &leaseFlags[0] {
		t.Error("a nil hook copied the set")
	}
	if got := swapTarget(gcFlags, hook); len(got) != len(gcFlags) || &got[0] != &gcFlags[0] {
		t.Error("a set without --target-hub was copied")
	}
	before := names(leaseFlags)
	lease := names(swapTarget(leaseFlags, hook))
	if slices.Contains(lease, "target-hub") || slices.Contains(lease, "ca") || slices.Contains(lease, "token") ||
		!slices.Contains(lease, "target") || !slices.Contains(lease, "key-file") || !slices.Contains(lease, "pin") {
		t.Errorf("lease: %v", lease)
	}
	if i := slices.Index(before, "target-hub"); lease[i] != "target" || lease[i+1] != "key-file" || lease[i+2] != "pin" {
		t.Errorf("the hook's flags are not where --target-hub stood: %v", lease)
	}
	if !reflect.DeepEqual(names(leaseFlags), before) {
		t.Error("leaseFlags changed")
	}
	install := swapTarget(installFlags, hook)
	i := slices.IndexFunc(install, func(f dflag) bool { return f.Name == "token" })
	if i < 0 || install[i].Usage != listenerTokenUsage || slices.ContainsFunc(install, func(f dflag) bool { return f.Name == "target-hub" || f.Name == "ca" }) {
		t.Errorf("install: %v", names(install))
	}
	if j := slices.IndexFunc(installFlags, func(f dflag) bool { return f.Name == "token" }); installFlags[j].Usage == listenerTokenUsage {
		t.Error("installFlags' token was edited")
	}
}

// flagTables is every package table the hook could touch, as names and
// usages.
func flagTables() string {
	var b strings.Builder
	for _, set := range [][]dflag{targetFlags, leaseFlags, oneShotFlags, installFlags, deviceListFlags, getFlags} {
		for _, f := range set {
			fmt.Fprintf(&b, "%s=%s;", f.Name, f.Usage)
		}
		b.WriteString("\n")
	}
	for _, f := range testCommand.Flags {
		fmt.Fprintf(&b, "%v;", f.Names())
	}
	fmt.Fprintf(&b, "\n%d %d", len(devicesCommand.Flags), len(screenshotCommand.Flags))
	return b.String()
}

func TestNewAppHookSharesNoTables(t *testing.T) {
	brandEnv(t)
	before := flagTables()
	for _, order := range [][]Brand{{hookBrand(nil), MaestroD}, {MaestroD, hookBrand(nil)}} {
		for _, b := range order {
			NewApp(b)
		}
		if got := flagTables(); got != before {
			t.Errorf("after %s then %s: %s", order[0].Name, order[1].Name, firstDiff(got, before))
		}
	}
}

// Each app parses with its own table, whichever was built last.
func TestRemoteParsePerApp(t *testing.T) {
	brandEnv(t)
	n := newTestNode(t)
	for _, order := range []string{"hook last", "maestro-d last"} {
		t.Run(order, func(t *testing.T) {
			t.Setenv("MASON_DAEMON_HOME", t.TempDir())
			t.Setenv("MAESTRO_D_HOME", t.TempDir())
			var mason, md *cli.App
			if order == "hook last" {
				md, mason = NewApp(MaestroD), NewApp(hookBrand(n))
			} else {
				mason, md = NewApp(hookBrand(n)), NewApp(MaestroD)
			}
			if _, _, code := runApp(t, mason, "lease", "--target", "t", "--device", "mock-1"); code != 0 || !n.saw("POST", nodePrefix+"/leases") {
				t.Fatalf("lease: exit %d", code)
			}
			if out, _, code := runApp(t, mason, "tapOn", "OK", "--device", "mock-1", "--target", "t"); code != 0 || !n.saw("POST", nodePrefix+"/devices/mock-1/commands/tapOn") {
				t.Fatalf("one-shot: exit %d %s", code, out)
			}
			if _, _, code := runApp(t, mason, "release", "--target", "t", "--device", "mock-1"); code != 0 {
				t.Fatalf("release: exit %d", code)
			}
			for _, args := range [][]string{{"lease", "--target-hub", "h", "--device", "mock-1"}, {"lease", "--ca", "f", "--device", "mock-1"}} {
				if _, errOut, code := runApp(t, mason, args...); code != 2 || !strings.Contains(errOut, "unknown flag --"+strings.TrimPrefix(args[1], "--")) {
					t.Errorf("%v: exit %d %q", args, code, errOut)
				}
			}
			if _, errOut, code := runApp(t, md, "lease", "--target", "t", "--device", "mock-1"); code != 2 || !strings.Contains(errOut, "unknown flag --target") {
				t.Errorf("maestro-d lease --target: exit %d %q", code, errOut)
			}
			if _, errOut, code := runApp(t, md, "lease", "--target-hub=127.0.0.1:1", "--device", "mock-1"); code != 3 || strings.Contains(errOut, "unknown flag") {
				t.Errorf("maestro-d lease --target-hub: exit %d %q", code, errOut)
			}
		})
	}
}

// --key-file and --pin without --target are usage errors, before any
// request; with it, they replace the target's.
func TestRemoteKeyFileAndPin(t *testing.T) {
	brandEnv(t)
	n := newTestNode(t)
	app := NewApp(hookBrand(n))
	key := filepath.Join(t.TempDir(), "k")
	if err := os.WriteFile(key, []byte("other-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, args := range [][]string{
		{"lease", "--key-file", key, "--device", "mock-1"},
		{"install", "--key-file", key, "app.apk", "--device", "mock-1"},
		{"tapOn", "OK", "--key-file", key, "--device", "mock-1"},
		{"devices", "--key-file", key},
		{"screenshot", "--key-file", key},
	} {
		if _, errOut, code := runApp(t, app, args...); code != 2 || !strings.Contains(errOut, "--key-file needs --target") {
			t.Errorf("%v: exit %d %q", args, code, errOut)
		}
	}
	for _, args := range [][]string{{"lease", "--pin", "p", "--device", "mock-1"}, {"devices", "--pin", "p"}} {
		if _, errOut, code := runApp(t, app, args...); code != 2 || !strings.Contains(errOut, "--pin needs --target") {
			t.Errorf("%v: exit %d %q", args, code, errOut)
		}
	}
	if len(n.requests()) != 0 {
		t.Fatalf("requests before --target: %v", n.requests())
	}
	runApp(t, app, "device", "list", "--target", "t", "--key-file", key)
	if r := n.requests(); len(r) == 0 || r[len(r)-1].header.Get("Authorization") != "Bearer other-key" {
		t.Errorf("--key-file's key was not sent: %v", r)
	}
	other := "sha256//" + strings.Repeat("B", 43) + "="
	if _, errOut, code := runApp(t, app, "device", "list", "--target", "t", "--pin", other); code != 3 || !strings.Contains(errOut, n.url) || !strings.Contains(errOut, "does not match the pin") {
		t.Errorf("--pin: exit %d %q", code, errOut)
	}
}

// devices and screenshot keep their local actions, and with --target run
// device list and get on the node.
func TestRemoteDevicesAndScreenshot(t *testing.T) {
	brandEnv(t)
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	n := newTestNode(t)
	app := NewApp(hookBrand(n))
	if out, _, code := runApp(t, app, "devices", "--target", "t"); code != 0 || !strings.Contains(out, "mock-1") || !n.saw("GET", nodePrefix+"/devices") {
		t.Fatalf("devices --target: exit %d %q", code, out)
	}
	out, _, code := runApp(t, app, "devices", "--target", "t", "--json")
	var env struct {
		OK      bool `json:"ok"`
		Devices []struct {
			ID string `json:"id"`
		} `json:"devices"`
	}
	if code != 0 || json.Unmarshal([]byte(out), &env) != nil || !env.OK || len(env.Devices) != 1 || env.Devices[0].ID != "mock-1" {
		t.Errorf("devices --target --json: exit %d %q", code, out)
	}
	if _, errOut, code := runApp(t, app, "devices", "--target", "t", "--all"); code != 2 || !strings.Contains(errOut, "--all lists this computer's shut-down simulators; it cannot be used with --target") {
		t.Errorf("--all: exit %d %q", code, errOut)
	}
	t.Setenv("MAESTRO_D_MOCK_DEVICES", "mock-9")
	count := len(n.requests())
	if out, _, code := runApp(t, app, "--platform", "mock", "devices", "--json"); code != 0 || !strings.Contains(out, "mock-9") || len(n.requests()) != count {
		t.Errorf("local devices: exit %d %q", code, out)
	}
	if _, _, code := runApp(t, app, "lease", "--target", "t", "--device", "mock-1"); code != 0 {
		t.Fatal("lease")
	}
	png := filepath.Join(t.TempDir(), "out.png")
	if _, _, code := runApp(t, app, "--device", "mock-1", "screenshot", "--target", "t", png); code != 0 || !n.saw("GET", nodePrefix+"/devices/mock-1/screenshot") {
		t.Fatalf("screenshot --target: exit %d", code)
	}
	if data, err := os.ReadFile(png); err != nil || !bytes.HasPrefix(data, []byte("\x89PNG")) {
		t.Errorf("screenshot: %v %q", err, data[:min(len(data), 8)])
	}
	md := NewApp(MaestroD)
	for _, cmd := range []string{"devices", "screenshot"} {
		if out, errOut, code := runApp(t, md, cmd, "--target", "t"); code == 0 || !strings.Contains(out+errOut, "flag provided but not defined: -target") {
			t.Errorf("maestro-d %s --target: exit %d %q", cmd, code, errOut)
		}
	}
}

// A one-shot, an install and a lease with --target act as with
// --target-hub: no cwd, inputs uploaded, the app as a blob, the lease on
// file under the node.
func TestRemoteActsAsRemote(t *testing.T) {
	brandEnv(t)
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	n := newTestNode(t)
	app := NewApp(hookBrand(n))
	if _, _, code := runApp(t, app, "lease", "--target", "t", "--device", "mock-1"); code != 0 {
		t.Fatal("lease")
	}
	if recs := leasesFor(n.url); len(recs) != 1 || recs[0].Device != "mock-1" {
		t.Errorf("the lease is not on file under the node: %+v", recs)
	}
	dir := t.TempDir()
	photo := filepath.Join(dir, "photo.png")
	if err := os.WriteFile(photo, []byte("png"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, code := runApp(t, app, "addMedia", photo, "--device", "mock-1", "--target", "t"); code != 0 {
		t.Fatal("addMedia")
	}
	var command nodeRequest
	for _, r := range n.requests() {
		if r.path == nodePrefix+"/devices/mock-1/commands/addMedia" {
			command = r
		}
	}
	if command.body == nil || bytes.Contains(command.body, []byte(`"cwd"`)) || !bytes.Contains(command.body, []byte("blob:sha256:")) {
		t.Errorf("addMedia body: %s", command.body)
	}
	apk := filepath.Join(dir, "app.apk")
	if err := os.WriteFile(apk, []byte("apk"), 0o644); err != nil {
		t.Fatal(err)
	}
	runApp(t, app, "install", apk, "--device", "mock-1", "--target", "t")
	var install nodeRequest
	puts := 0
	for _, r := range n.requests() {
		if r.method == "PUT" && strings.HasPrefix(r.path, nodePrefix+"/devices/mock-1/blobs/") {
			puts++
		}
		if r.path == nodePrefix+"/devices/mock-1/apps" {
			install = r
		}
	}
	if puts < 2 || !bytes.Contains(install.body, []byte(`"app":"blob:sha256:`)) {
		t.Errorf("install: %d uploads, body %s", puts, install.body)
	}
	// A client that only has Remote set dials the node, and spawns nothing.
	o := &daemonOpts{Remote: &common.Target{Name: "t", URL: n.url, Prefix: nodePrefix, Token: "node-key", Pin: n.pin}, Name: "never"}
	c, err := connectDaemon(context.Background(), o, true)
	if err != nil || !o.remote() || c.BaseURL() != n.url || o.targetFlag() != "--target-hub" {
		t.Fatalf("connect: %v", err)
	}
	if label := targetLabel(o); label != `target "t"` {
		t.Errorf("label %q", label)
	}
	if info, _ := daemon.LiveInfo("never"); info != nil {
		t.Error("a local daemon was started")
	}
}

// Inside the parse, --target alone makes the daemon remote: the host
// directory refusals and the MAESTRO_OUTPUT notice name --target.
func TestRemoteCheckTargetedInsideTheParse(t *testing.T) {
	brandEnv(t)
	hook := hookBrand(nil).Remote
	_, _, err := parseDaemonArgs([]string{"--target", "t", "--output-dir", "d"}, swapTarget(leaseFlags, hook), nil)
	if err == nil || !strings.Contains(err.Error(), "cannot be used with --target") || strings.Contains(err.Error(), "--target-hub") {
		t.Errorf("--output-dir: %v", err)
	}
	_, _, err = parseDaemonArgs([]string{"--target", "t", "--caps", "c.json"}, swapTarget(leaseFlags, hook), nil)
	if err == nil || !strings.Contains(err.Error(), "--caps cannot be used with --target:") {
		t.Errorf("--caps: %v", err)
	}
	t.Setenv("MAESTRO_OUTPUT", "d")
	var o *daemonOpts
	stderr := captureStderr(t, func() {
		o, _, err = parseDaemonArgs([]string{"--target", "t", "--app-id", "x"}, swapTarget(attachCmdFlags, hook), nil)
	})
	if err != nil || o.Attach.OutputDir != "" || slices.Contains(o.AttachSet, "output-dir") || !strings.Contains(stderr, "with --target (it names") {
		t.Errorf("MAESTRO_OUTPUT: %v %q", err, stderr)
	}
	t.Setenv("MAESTRO_OUTPUT", "")
	_, _, err = parseDaemonArgs([]string{"--target-hub=h", "--output-dir", "d"}, leaseFlags, nil)
	if err == nil || !strings.Contains(err.Error(), "cannot be used with --target-hub") {
		t.Errorf("maestro-d --output-dir: %v", err)
	}
	// Through the app: refused before any request.
	n := newTestNode(t)
	app := NewApp(hookBrand(n))
	if _, errOut, code := runApp(t, app, "lease", "--target", "t", "--output-dir", "d", "--device", "mock-1"); code != 2 || !strings.Contains(errOut, "--target") || len(n.requests()) != 0 {
		t.Errorf("lease --output-dir: exit %d %q", code, errOut)
	}
	for _, args := range [][]string{{"lease", "--target", "t/other"}, {"lease", "--target", "nope"}} {
		if _, errOut, code := runApp(t, app, args...); code != 2 || (!strings.Contains(errOut, "cluster mesh (P5)") && !strings.Contains(errOut, "the targets are t")) {
			t.Errorf("%v: exit %d %q", args, code, errOut)
		}
	}
	if code := resolveRemote(&RemoteTarget{Resolve: func(string, string, string) (*common.Target, error) { return nil, errors.New("broken") }},
		&daemonOpts{remoteName: "x"}); code == nil || code.(*daemon.Error).Code != daemon.CodeCommandFailed {
		t.Errorf("a plain error: %v", code)
	}
}

// test --target runs the flows through runHubTest on the node, and
// refuses recording as --target-hub does.
func TestRemoteTest(t *testing.T) {
	brandEnv(t)
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	n := newTestNode(t)
	app := NewApp(hookBrand(n))
	flow := filepath.Join(t.TempDir(), "f.yaml")
	if err := os.WriteFile(flow, []byte("appId: x\n---\n- launchApp\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, errOut, code := runApp(t, app, "--device", "mock-1", "test", "--target", "t", "--record", flow); code != 2 || !strings.Contains(errOut, "unavailable with test --target") {
		t.Errorf("--record: exit %d %q", code, errOut)
	}
	// Without a lease, the refusal names mason's lease on the same target,
	// with an app to upload (a HEAD, whose answer has no sentence) too.
	apk := filepath.Join(t.TempDir(), "app.apk")
	if err := os.WriteFile(apk, []byte("apk"), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, extra := range [][]string{nil, {"--app-file", apk}} {
		args := append(append(extra, "--device", "mock-1"), "test", "--target", "t", "--output", t.TempDir(), flow)
		_, errOut, code := runApp(t, app, args...)
		if code != daemon.CodeLeaseRequired.ExitCode() || !strings.Contains(errOut, "run `mason lease --device mock-1 --target t`") ||
			strings.Contains(errOut, "maestro-d") || strings.Contains(errOut, "HTTP 409") {
			t.Errorf("%v without a lease: exit %d %q", extra, code, errOut)
		}
	}
	// install uploads before anything else: its HEAD gets the same hint.
	if _, errOut, code := runApp(t, app, "install", "--target", "t", "--device", "mock-1", "-p", "mock", apk); code != daemon.CodeLeaseRequired.ExitCode() ||
		!strings.Contains(errOut, "run `mason lease --device mock-1 --target t`") || strings.Contains(errOut, "HTTP 409") {
		t.Errorf("install without a lease: exit %d %q", code, errOut)
	}
	if _, _, code := runApp(t, app, "lease", "--target", "t", "--device", "mock-1"); code != 0 {
		t.Fatal("lease")
	}
	if _, _, code := runApp(t, app, "--device", "mock-1", "test", "--target", "t", "--output", t.TempDir(), flow); code != 0 {
		t.Fatalf("test --target: exit %d", code)
	}
	// Another client (no lease on file) finds the device leased and
	// attached: test and install name the holder, never a bare 409, and
	// send nothing past the device's record.
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	before := len(n.requests())
	for _, args := range [][]string{
		{"--device", "mock-1", "test", "--target", "t", "--output", t.TempDir(), flow},
		{"--app-file", apk, "--device", "mock-1", "test", "--target", "t", "--output", t.TempDir(), flow},
		{"install", "--target", "t", "--device", "mock-1", "-p", "mock", apk},
	} {
		_, errOut, code := runApp(t, app, args...)
		if code != daemon.CodeLeaseRequired.ExitCode() || !strings.Contains(errOut, "device mock-1 is leased by ") ||
			!strings.Contains(errOut, `on target "t"`) || strings.Contains(errOut, "HTTP 409") || strings.Contains(errOut, "mason lease") {
			t.Errorf("%v held elsewhere: exit %d %q", args, code, errOut)
		}
	}
	for _, r := range n.requests()[before:] {
		if r.method != http.MethodGet {
			t.Errorf("held elsewhere: %s %s reached the node", r.method, r.path)
		}
	}
	flows := slices.ContainsFunc(n.requests(), func(r nodeRequest) bool { return strings.HasSuffix(r.path, "/flows") })
	if !flows {
		t.Error("no flow reached the node")
	}
	if _, errOut, code := runApp(t, app, "test", "--key-file", "k", flow); code != 2 || !strings.Contains(errOut, "--key-file needs --target") {
		t.Errorf("test --key-file: exit %d %q", code, errOut)
	}
}

// Help: every command that lists --target-hub under maestro-d lists the
// hook's three instead, and none names --target-hub or its variables.
func TestRemoteHelp(t *testing.T) {
	brandEnv(t)
	hook, md := NewApp(hookBrand(nil)), NewApp(MaestroD)
	hubLine := common.FlagUsage(targetFlags[:1])
	checked := 0
	var walk func(path []string, mine, theirs []*cli.Command)
	walk = func(path []string, mine, theirs []*cli.Command) {
		for _, m := range mine {
			i := slices.IndexFunc(theirs, func(c *cli.Command) bool { return c.Name == m.Name })
			if i < 0 {
				continue
			}
			o := theirs[i]
			p := append(slices.Clone(path), m.Name)
			if m.SkipFlagParsing {
				has := strings.Contains(o.Description, hubLine)
				lists := strings.Contains(m.Description, "--target value") && strings.Contains(m.Description, "--key-file value") && strings.Contains(m.Description, "--pin value")
				if has != lists {
					t.Errorf("%v: maestro-d lists --target-hub %v, the hook lists --target %v", p, has, lists)
				}
				checked++
			}
			for _, bad := range []string{"--target-hub", "MAESTRO_D_HUB", "MAESTRO_D_CA"} {
				if strings.Contains(m.Description, bad) || strings.Contains(m.Usage, bad) {
					t.Errorf("%v names %s", p, bad)
				}
			}
			walk(p, m.Subcommands, o.Subcommands)
		}
	}
	walk(nil, hook.Commands, md.Commands)
	if checked < 30 {
		t.Errorf("only %d commands checked", checked)
	}
	lease := command(t, hook.Commands, "lease").Description
	if strings.Contains(lease, "--token") || !strings.Contains(lease, "--target lab") {
		t.Errorf("lease --help:\n%s", lease)
	}
	install := command(t, hook.Commands, "install").Description
	if !strings.Contains(install, listenerTokenUsage) || !strings.Contains(install, "With --target the file is uploaded") {
		t.Errorf("install --help:\n%s", install)
	}
	if d := command(t, md.Commands, "lease").Description; !strings.Contains(d, hubLine) || !strings.Contains(d, "--token") {
		t.Errorf("maestro-d lease --help:\n%s", d)
	}
	out, _, _ := runApp(t, NewApp(hookBrand(nil)), "tapOn", "--help")
	if !strings.Contains(out, "--target value") || strings.Contains(out, "--target-hub") {
		t.Errorf("tapOn --help:\n%s", out)
	}
	out, _, _ = runApp(t, NewApp(MaestroD), "tapOn", "--help")
	if !strings.Contains(out, "--target-hub") {
		t.Errorf("maestro-d tapOn --help:\n%s", out)
	}
	for _, c := range []struct{ cmd, sentence string }{
		{"devices", "With --target <name>, lists the target node's devices"},
		{"screenshot", "With --target <name>, captures the device on the target node"},
	} {
		help := appHelp(t, hookBrand(nil), c.cmd)
		if !strings.Contains(help, "--target value") || !strings.Contains(help, "--key-file value") || !strings.Contains(help, "--pin value") || !strings.Contains(help, c.sentence) {
			t.Errorf("%s --help:\n%s", c.cmd, help)
		}
		if help := appHelp(t, MaestroD, c.cmd); strings.Contains(help, "--target") || strings.Contains(help, "--pin") {
			t.Errorf("maestro-d %s --help:\n%s", c.cmd, help)
		}
	}
	test := appHelp(t, hookBrand(nil), "test")
	if strings.Contains(test, "--target-hub") || strings.Contains(test, "--ca ") || strings.Contains(test, "--token") || !strings.Contains(test, "--target value") {
		t.Errorf("test --help:\n%s", test)
	}
}

// resolveRemote sends the client's label with every request to the
// target: --holder when given, else defaultHolder(); without --target it
// sets nothing.
func TestResolveRemote_ClientLabel(t *testing.T) {
	hook := hookBrand(nil).Remote
	o := &daemonOpts{remoteName: "t"}
	if err := resolveRemote(hook, o); err != nil {
		t.Fatal(err)
	}
	if got := o.Remote.Headers[HeaderClientLabel]; got != defaultHolder() || got == "" || o.Remote.Headers["X-Mason-Cli-Version"] != "2.0.0-test" {
		t.Errorf("default label: %v", o.Remote.Headers)
	}
	// The holder session is the one of the target's master.
	old := currentHolder
	t.Cleanup(func() { currentHolder = old })
	currentHolder = func(origin, key string) (string, error) { return "session at " + origin + " with " + key, nil }
	o = &daemonOpts{remoteName: "t"}
	o.lease.holder = "ci run 42"
	if err := resolveRemote(hook, o); err != nil {
		t.Fatal(err)
	}
	if got := o.Remote.Headers[HeaderClientLabel]; got != "ci run 42" {
		t.Errorf("--holder label: %q", got)
	}
	if got := o.Remote.Headers["X-Mason-Holder"]; got != "session at https://node.test:9300 with node-key" {
		t.Errorf("holder session: %q", got)
	}
	// A --holder is cleaned as a lease's label is: control characters
	// dropped, trimmed, 64 characters; one left empty sends no label
	// (2.harness-review.4).
	for holder, want := range map[string]string{
		" ci\r\nrun\x00 42\x7f ": "cirun 42",
		strings.Repeat("é", 70):  strings.Repeat("é", 64),
		"\r\n\t ":                "",
	} {
		o = &daemonOpts{remoteName: "t"}
		o.lease.holder = holder
		if err := resolveRemote(hook, o); err != nil {
			t.Fatal(err)
		}
		got, ok := o.Remote.Headers[HeaderClientLabel]
		if got != want || ok != (want != "") {
			t.Errorf("--holder %q: label %q (%v), want %q", holder, got, ok, want)
		}
	}
	o = &daemonOpts{}
	o.lease.holder = "ci run 42"
	if err := resolveRemote(hook, o); err != nil || o.Remote != nil {
		t.Errorf("without --target: %+v %v", o.Remote, err)
	}
	// Through the app, every request to the node carries it, cleaned: a
	// --holder with a line break fails no request.
	brandEnv(t)
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	n := newTestNode(t)
	if _, errOut, code := runApp(t, NewApp(hookBrand(n)), "lease", "--target", "t", "--device", "mock-1", "--holder", "e1-lease\r\n"); code != 0 {
		t.Fatalf("lease: exit %d %q", code, errOut)
	}
	reqs := n.requests()
	if len(reqs) == 0 {
		t.Fatal("no request reached the node")
	}
	for _, r := range reqs {
		if got := r.header.Get(HeaderClientLabel); got != "e1-lease" {
			t.Errorf("%s %s: label %q", r.method, r.path, got)
		}
	}
}

package mason

// End to end: the built mason binary against the mock driver. It spawns
// and stops its own daemon under MASON_DAEMON_HOME, runs a one-shot as
// `device <id> <command>`, serves the JavaScript client's two execs, and
// hands a lifecycle command to masond through a real exec.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/masonengine"
)

type binE2E struct {
	t        *testing.T
	bin      string
	dir      string
	coverDir string
	env      []string
}

// newBinE2E builds cmd/mason, stamped, with -cover when `make
// cover-changed` sets MAESTRO_D_E2E_COVERDIR.
func newBinE2E(t *testing.T) *binE2E {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("unix sockets only")
	}
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	dir := realTemp(t)
	bin := filepath.Join(dir, "bin", "mason")
	ldflags := "-X github.com/devicelab-dev/maestro-runner/pkg/mason.Version=2.0.0-e2e -X github.com/devicelab-dev/maestro-runner/pkg/version.Version=4.0.0-e2e"
	args := []string{"build", "-ldflags", ldflags, "-o", bin, "./cmd/mason"}
	coverDir := os.Getenv("MAESTRO_D_E2E_COVERDIR")
	if coverDir != "" {
		if err := os.MkdirAll(coverDir, 0o755); err != nil {
			t.Fatal(err)
		}
		args = append([]string{"build", "-cover"}, args[1:]...)
	}
	build := exec.Command("go", args...)
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v\n%s", err, out)
	}
	e := &binE2E{t: t, bin: bin, dir: dir, coverDir: coverDir}
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(k, "MASON_") || strings.HasPrefix(k, "MAESTRO_D") || k == "MASOND_BIN" || k == "MAESTRO_DEVICE" || k == "HOME" {
			continue
		}
		e.env = append(e.env, kv)
	}
	e.env = append(e.env, "HOME="+filepath.Join(dir, "home"), "MASON_DAEMON_HOME="+filepath.Join(dir, "daemon"),
		"MASON_DAEMON=e2e", "MAESTRO_D_MOCK_DEVICES=mock-1", "NO_COLOR=1")
	if coverDir != "" {
		e.env = append(e.env, "GOCOVERDIR="+coverDir)
	}
	t.Cleanup(func() { e.run(nil, "", "daemon", "stop", "--all") })
	return e
}

type binResult struct {
	stdout, stderr string
	code           int
}

func (e *binE2E) run(extra []string, stdin string, args ...string) binResult {
	e.t.Helper()
	return e.runBin(e.bin, extra, stdin, args...)
}

func (e *binE2E) runBin(bin string, extra []string, stdin string, args ...string) binResult {
	e.t.Helper()
	cmd := exec.Command(bin, args...)
	cmd.Dir = e.dir
	cmd.Env = append(append([]string{}, e.env...), extra...)
	cmd.Stdin = strings.NewReader(stdin)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	err := cmd.Run()
	code := 0
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		code = ee.ExitCode()
	} else if err != nil {
		e.t.Fatalf("run %v: %v", args, err)
	}
	e.t.Logf("$ mason %s\n%s%s(exit %d)", strings.Join(args, " "), out.String(), errb.String(), code)
	return binResult{out.String(), errb.String(), code}
}

func (e *binE2E) ok(args ...string) binResult {
	e.t.Helper()
	r := e.run(nil, "", args...)
	if r.code != 0 {
		e.t.Fatalf("%v: exit %d\n%s%s", args, r.code, r.stdout, r.stderr)
	}
	return r
}

func TestE2E_MasonBinary(t *testing.T) {
	e := newBinE2E(t)

	r := e.ok("--version")
	if first, _, _ := strings.Cut(r.stdout, "\n"); !strings.HasPrefix(first, "mason 2.0.0-e2e (engine 4.0.0-e2e, maestro-runner ") {
		t.Errorf("--version: %s", r.stdout)
	}
	if r = e.ok("version"); r.stdout != "2.0.0-e2e\n" {
		t.Errorf("version: %q", r.stdout)
	}
	// The cluster mesh's commands: the mesh's state and a member's rename.
	if r = e.ok("cluster", "--help"); !strings.Contains(r.stdout, "mason cluster mesh [--json]") {
		t.Errorf("cluster --help:\n%s", r.stdout)
	}
	if r = e.ok("nodes", "--help"); !strings.Contains(r.stdout, "mason nodes mesh-name <mesh name|fingerprint|master> <new name> [--yes] [--json]") ||
		!strings.Contains(r.stdout, "without a terminal it renames only with --yes") {
		t.Errorf("nodes --help:\n%s", r.stdout)
	}

	// The daemon: started, running, stopped, all under MASON_DAEMON_HOME.
	if r = e.run(nil, "", "daemon", "status"); r.code != 3 {
		t.Fatalf("status before start: exit %d", r.code)
	}
	e.ok("daemon", "start")
	if r = e.ok("daemon", "status"); !strings.Contains(r.stdout+r.stderr, "e2e") {
		t.Errorf("status: %s%s", r.stdout, r.stderr)
	}
	if _, err := os.Stat(filepath.Join(e.dir, "daemon", "run", "e2e")); err != nil {
		t.Errorf("run dir: %v", err)
	}
	var listed []map[string]any
	if r = e.ok("devices", "--json"); json.Unmarshal([]byte(r.stdout), &listed) != nil {
		t.Errorf("devices --json: %s", r.stdout)
	}
	if r = e.ok("device", "mock-1", "tapOn", "Login", "--platform", "mock"); !strings.Contains(r.stdout, "✓ tapOn") || !strings.Contains(r.stderr, "Attached mock-1") {
		t.Errorf("one-shot: %s%s", r.stdout, r.stderr)
	}
	if r = e.ok("device", "mock-1", "commands"); !strings.Contains(r.stdout, "tapOn") || !strings.Contains(r.stdout, "launchApp") {
		t.Errorf("commands: %s", r.stdout)
	}
	// Every device command's help shows the form a user types, with the id.
	for _, w := range deviceWords {
		if r = e.ok("device", "mock-1", w, "--help"); !strings.Contains(r.stdout, "mason device <id> "+w) || strings.Contains(r.stdout, "mason device "+w) {
			t.Errorf("%s --help:\n%s", w, r.stdout)
		}
	}
	if r = e.run(nil, "", "device", "mock-1", "tapOn", "--bogus", "x"); r.code != 2 || !strings.Contains(r.stderr, "see `mason device <id> tapOn --help`") {
		t.Errorf("unknown flag: exit %d %s", r.code, r.stderr)
	}
	if r = e.run(nil, "", "devices", "create", "junk"); r.code != 2 || !strings.Contains(r.stderr, "usage: mason devices create --platform ios|android --name NAME") {
		t.Errorf("devices create junk: exit %d %s", r.code, r.stderr)
	}
	e.ok("daemon", "stop")
	if r = e.run(nil, "", "daemon", "status"); r.code != 3 {
		t.Errorf("status after stop: exit %d", r.code)
	}

	// The JavaScript client's execs.
	file := filepath.Join(e.dir, "unit.txt")
	if err := os.WriteFile(file, []byte("unit\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	r = e.ok("pack", "--json", file)
	var packed struct {
		Units []struct {
			Sha256 string `json:"sha256"`
		} `json:"units"`
	}
	if err := json.Unmarshal([]byte(r.stdout), &packed); err != nil || len(packed.Units) != 1 || len(packed.Units[0].Sha256) != 64 {
		t.Errorf("pack --json: %v %s", err, r.stdout)
	}
	soon := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	r = e.run(nil, `{"hub":"unix:e2e","lease":{"id":"l-1","device":"mock-1","ttlSec":3600,"expiresAt":"`+soon+`"},"replaceStarted":true}`, "lease-file-update")
	if r.code != 0 {
		t.Fatalf("lease-file-update: exit %d %s", r.code, r.stderr)
	}
	if data, err := os.ReadFile(filepath.Join(e.dir, "daemon", "leases.json")); err != nil || !strings.Contains(string(data), "l-1") {
		t.Errorf("leases.json: %v %s", err, data)
	}
}

func TestE2E_LifecycleHandoff(t *testing.T) {
	e := newBinE2E(t)
	// A release: bin/mason and bin/masond, reached through a symlink.
	masond := filepath.Join(e.dir, "bin", "masond")
	if err := os.WriteFile(masond, []byte("#!/bin/sh\necho \"masond $*\"\necho \"pid $$\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	links := filepath.Join(e.dir, "links")
	if err := os.MkdirAll(links, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(links, "mason")
	if err := os.Symlink(e.bin, link); err != nil {
		t.Fatal(err)
	}
	r := e.runBin(link, []string{"PATH=/usr/bin:/bin"}, "", "status", "--data", "d")
	if r.code != 0 || !strings.HasPrefix(r.stdout, "masond status --data d\n") {
		t.Errorf("status: exit %d %s%s", r.code, r.stdout, r.stderr)
	}
	// No masond anywhere: the documented error, and nothing runs.
	solo := filepath.Join(e.dir, "solo", "bin")
	if err := os.MkdirAll(solo, 0o755); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(e.bin)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(solo, "mason"), data, 0o755); err != nil {
		t.Fatal(err)
	}
	r = e.runBin(filepath.Join(solo, "mason"), []string{"PATH=/usr/bin:/bin"}, "", "master")
	if r.code != 1 || r.stdout != "" || r.stderr != "mason master needs the Mason service (masond). Install it with install.sh, or run it where Mason is installed.\n" {
		t.Errorf("no masond: exit %d %q %q", r.code, r.stdout, r.stderr)
	}
	// A bare mason there prints its commands, not the needs-the-service error.
	r = e.runBin(filepath.Join(solo, "mason"), []string{"PATH=/usr/bin:/bin"}, "")
	if r.code != 0 || !strings.Contains(r.stdout, "USAGE:") || r.stderr != "" {
		t.Errorf("bare mason, no masond: exit %d %q %q", r.code, r.stdout, r.stderr)
	}
}

// signingProxy is masond's front door in miniature: HTTPS, the API key
// checked, /api/v2/test-devices/... sent to the engine's front socket as
// /v1/... with a principal signed by key for node, and the stream passed
// through.
func signingProxy(t *testing.T, frontSocket string, key []byte, node, apiKey string) (url, pin string) {
	t.Helper()
	transport := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, "unix", frontSocket)
	}}
	proxy := &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		Rewrite: func(r *httputil.ProxyRequest) {
			r.Out.URL.Scheme, r.Out.URL.Host = "http", "engine"
			r.Out.URL.Path = "/v1" + strings.TrimPrefix(r.In.URL.Path, masonPrefix)
			r.Out.URL.RawPath = ""
			r.Out.Header.Del("Authorization")
			now := time.Now()
			r.Out.Header.Set("X-Mason-Principal", masonengine.SignPrincipal(key, daemon.Principal{
				Sub: "key:7", Role: "developer", Perms: []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease},
				Node: node, IssuedAt: now.Unix(), Expires: now.Add(time.Minute).Unix()}))
		},
	}
	hs := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+apiKey {
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"error":"An API key is required"}`)
			return
		}
		if !strings.HasPrefix(r.URL.Path, masonPrefix+"/") {
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprint(w, `{"error":"Not found"}`)
			return
		}
		proxy.ServeHTTP(w, r)
	}))
	t.Cleanup(hs.Close)
	sum := sha256.Sum256(hs.Certificate().RawSubjectPublicKeyInfo)
	return hs.URL, "sha256//" + base64.StdEncoding.EncodeToString(sum[:])
}

const masonPrefix = "/api/v2/test-devices"

// proxyLeases lists the engine's leases through the signing proxy at url.
func proxyLeases(t *testing.T, url, apiKey string) []daemon.Lease {
	t.Helper()
	req, _ := http.NewRequest(http.MethodGet, url+masonPrefix+"/leases", nil)
	req.Header.Set("Authorization", "Bearer "+apiKey)
	c := &http.Client{Transport: &http.Transport{TLSClientConfig: &tls.Config{MinVersion: tls.VersionTLS13, InsecureSkipVerify: true}}}
	res, err := c.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out daemon.LeasesResult
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil || res.StatusCode != http.StatusOK {
		t.Fatalf("leases: %d %v", res.StatusCode, err)
	}
	return out.Leases
}

// The built mason, with --target from config.json, against the built
// mason-engine serve behind a signing TLS proxy: list, lease, a one-shot,
// a flow and the release.
func TestE2E_MasonTarget(t *testing.T) {
	e := newBinE2E(t)
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	engineBin := filepath.Join(e.dir, "bin", "mason-engine")
	args := []string{"build", "-o", engineBin, "./cmd/mason-engine"}
	if e.coverDir != "" {
		args = append([]string{"build", "-cover"}, args[1:]...)
	}
	build := exec.Command("go", args...)
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build mason-engine: %v\n%s", err, out)
	}
	// Socket paths stay short: macOS caps them at 104 bytes.
	sockets, err := os.MkdirTemp("/tmp", "mt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(sockets) })
	key := bytes.Repeat([]byte{5}, 32)
	keyFile := filepath.Join(e.dir, "principal.key")
	if err := os.WriteFile(keyFile, key, 0o600); err != nil {
		t.Fatal(err)
	}
	front := filepath.Join(sockets, "engine", "front.sock")
	// The name masond gives a node on a mixed-case host: the engine
	// qualifies its ids with it, and the router reads every suffix sent
	// back lowercase.
	node := daemon.HubNameOf("Lab-MacBook-Pro.local")
	if node != "lab-macbook-pro" {
		t.Fatalf("node name %q", node)
	}
	serve := exec.Command(engineBin, "serve", "--home", filepath.Join(e.dir, "engine-home"), "--admin-socket", filepath.Join(sockets, "engine", "admin.sock"),
		"--front-socket", front, "--principal-key-file", keyFile, "--name", node, "--share-local")
	serve.Env = append(slices.Clone(e.env), "MASON_ENGINE_DISCOVERY=mock", "MAESTRO_D_MOCK_DEVICES=mock-1,mock-2")
	stdout, err := serve.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	serve.Stderr = os.Stderr
	if err := serve.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = serve.Process.Signal(syscall.SIGTERM); _ = serve.Wait() })
	ready := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		if sc.Scan() {
			ready <- sc.Text()
		}
		_, _ = io.Copy(io.Discard, stdout)
	}()
	select {
	case line := <-ready:
		if !strings.HasPrefix(line, "READY ") {
			t.Fatalf("engine: %q", line)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the engine never said READY")
	}
	url, pin := signingProxy(t, front, key, node, "e2e-key")
	home := filepath.Join(e.dir, "home")
	if err := os.MkdirAll(filepath.Join(home, ".mason"), 0o700); err != nil {
		t.Fatal(err)
	}
	doc := fmt.Sprintf(`{"version":1,"defaults":{},"targets":{"t":{"url":%q,"pin":%q,"key":"e2e-key","node":"master"}}}`, url, pin)
	if err := os.WriteFile(filepath.Join(home, ".mason", "config.json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}

	if r := e.ok("devices", "--target", "t"); !strings.Contains(r.stdout, "mock-1") || !strings.Contains(r.stdout, "mock-2") {
		t.Errorf("devices: %s", r.stdout)
	}
	// Leased and driven by the qualified id the engine lists, and by the
	// bare one: the lease id comes back qualified too.
	qualified := "mock-1@" + node
	if r := e.ok("devices", "--target", "t"); !strings.Contains(r.stdout, qualified) {
		t.Errorf("devices: no %s in %s", qualified, r.stdout)
	}
	if r := e.ok("lease", "--target", "t", "--device", qualified, "--holder", "e2e run"); !strings.Contains(r.stdout+r.stderr, "@"+node) {
		t.Errorf("lease: %s%s", r.stdout, r.stderr)
	}
	// The principal holds it; the CLI's holder text is its label.
	if leases := proxyLeases(t, url, "e2e-key"); len(leases) != 1 || leases[0].Holder != "key:7" || leases[0].Label != "e2e run" {
		t.Errorf("leases: %+v", leases)
	}
	for _, id := range []string{qualified, "mock-1"} {
		if r := e.ok("device", id, "tapOn", "Login", "--target", "t"); !strings.Contains(r.stdout, "✓ tapOn") {
			t.Errorf("one-shot on %s: %s%s", id, r.stdout, r.stderr)
		}
	}
	// The hub suite's flow, copied: its screenshot is fetched back beside it.
	flows := filepath.Join(e.dir, "hub")
	if err := os.CopyFS(flows, os.DirFS(filepath.Join(root, "e2e", "testdata", "hub"))); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(flows, "done.png")); err != nil {
		t.Fatal(err)
	}
	e.ok("test", "--target", "t", filepath.Join(flows, "main.yaml"), "--device", "mock-1", "--output", filepath.Join(e.dir, "reports"))
	if _, err := os.Stat(filepath.Join(flows, "done.png")); err != nil {
		t.Errorf("the flow's screenshot was not fetched back: %v", err)
	}
	e.ok("release", "--target", "t", "--device", "mock-1")
	// One node of the target's mesh: t/<node>, here the engine's own mesh
	// name. Its listing keeps that node's ids, and a bare id is qualified
	// with it.
	nodeTarget := "t/" + node
	if r := e.ok("devices", "--target", nodeTarget); !strings.Contains(r.stdout, "mock-2@"+node) {
		t.Errorf("devices --target %s: %s", nodeTarget, r.stdout)
	}
	e.ok("lease", "--target", nodeTarget, "--device", "mock-2", "--holder", "e2e node")
	if leases := proxyLeases(t, url, "e2e-key"); len(leases) != 1 || leases[0].Device != "mock-2@"+node || leases[0].Label != "e2e node" {
		t.Errorf("leases through %s: %+v", nodeTarget, leases)
	}
	if r := e.ok("device", "mock-2", "tapOn", "Login", "--target", nodeTarget); !strings.Contains(r.stdout, "✓ tapOn") {
		t.Errorf("one-shot through %s: %s%s", nodeTarget, r.stdout, r.stderr)
	}
	e.ok("release", "--target", nodeTarget, "--device", "mock-2")
	// A node the engine's mesh does not hold: refused, never an empty list.
	if r := e.run(nil, "", "devices", "--target", "t/nowhere"); r.code != 4 || !strings.Contains(r.stderr, "no hub named nowhere in the mesh") {
		t.Errorf("devices --target t/nowhere: exit %d %s%s", r.code, r.stdout, r.stderr)
	}
	// The local daemon was never started.
	if r := e.run(nil, "", "daemon", "status"); r.code != 3 {
		t.Errorf("a local daemon runs: exit %d", r.code)
	}
}

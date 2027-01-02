package mason

// End to end: the built mason binary against the mock driver. It spawns
// and stops its own daemon under MASON_DAEMON_HOME, runs a one-shot as
// `device <id> <command>`, serves the JavaScript client's two execs, and
// hands a lifecycle command to masond through a real exec.

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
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
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"golang.org/x/crypto/ssh"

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
		"MASON_DAEMON=e2e", "MAESTRO_D_MOCK_DEVICES=mock-1", "NO_COLOR=1",
		daemon.EnvCodeSignCloneRoot+"="+filepath.Join(dir, "X"))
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
	// Its daemons never sweep the code-sign copies of the caller's browsers.
	if want := daemon.EnvCodeSignCloneRoot + "=" + filepath.Join(e.dir, "X"); !slices.Contains(e.env, want) {
		t.Errorf("the harness's environment lacks %s", want)
	}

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
	if r = e.ok("conditioners", "--help"); !strings.Contains(r.stdout, "mason conditioners remove <name|id>") {
		t.Errorf("conditioners --help:\n%s", r.stdout)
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
	// devices prepare is the engine's device prepare, spelled mason's way.
	if r = e.ok("devices", "prepare", "--help"); !strings.Contains(r.stdout, "Prepare a shared phone again") || !strings.Contains(r.stdout, "mason devices prepare") {
		t.Errorf("devices prepare --help:\n%s", r.stdout)
	}
	if r = e.run(nil, "", "devices", "prepare"); r.code != 2 || !strings.Contains(r.stderr, "usage: mason devices prepare <device-id>") {
		t.Errorf("devices prepare: exit %d %s", r.code, r.stderr)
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
// /v1/... with a principal signed by key for node, which may read and lease
// test devices and do what perms adds, and the stream passed through.
func signingProxy(t *testing.T, frontSocket string, key []byte, node, apiKey string, perms ...string) (url, pin string) {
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
				Sub: "key:7", Role: "developer", Perms: append([]string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease}, perms...),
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

// buildEngine builds cmd/mason-engine, with -cover as newBinE2E does.
func (e *binE2E) buildEngine() string {
	e.t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		e.t.Fatal(err)
	}
	bin := filepath.Join(e.dir, "bin", "mason-engine")
	args := []string{"build", "-o", bin, "./cmd/mason-engine"}
	if e.coverDir != "" {
		args = append([]string{"build", "-cover"}, args[1:]...)
	}
	build := exec.Command("go", args...)
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		e.t.Fatalf("build mason-engine: %v\n%s", err, out)
	}
	return bin
}

// serveTarget runs engineBin serve as node behind a signing TLS proxy, and
// makes that the target "t" of e's config.json. It returns the proxy's url.
func (e *binE2E) serveTarget(engineBin, node string, env, args []string, perms ...string) string {
	t := e.t
	t.Helper()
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
	serve := exec.Command(engineBin, append([]string{"serve", "--home", filepath.Join(e.dir, "engine-home"), "--admin-socket", filepath.Join(sockets, "engine", "admin.sock"),
		"--front-socket", front, "--principal-key-file", keyFile, "--name", node}, args...)...)
	serve.Env = append(slices.Clone(e.env), env...)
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
	url, pin := signingProxy(t, front, key, node, "e2e-key", perms...)
	home := filepath.Join(e.dir, "home")
	if err := os.MkdirAll(filepath.Join(home, ".mason"), 0o700); err != nil {
		t.Fatal(err)
	}
	doc := fmt.Sprintf(`{"version":1,"defaults":{},"targets":{"t":{"url":%q,"pin":%q,"key":"e2e-key","node":"master"}}}`, url, pin)
	if err := os.WriteFile(filepath.Join(home, ".mason", "config.json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	return url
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
	// The name masond gives a node on a mixed-case host: the engine
	// qualifies its ids with it, and the router reads every suffix sent
	// back lowercase.
	node := daemon.HubNameOf("Lab-MacBook-Pro.local")
	if node != "lab-macbook-pro" {
		t.Fatalf("node name %q", node)
	}
	url := e.serveTarget(e.buildEngine(), node, []string{"MASON_ENGINE_DISCOVERY=mock", "MAESTRO_D_MOCK_DEVICES=mock-1,mock-2"}, []string{"--share-local"})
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

// sshRelay is a master's SSH side for the built mason: the certificate
// trade, signed by its own CA, and /api/v2/ssh/<id>: an echo for tm-echo,
// a 503 for tm-busy, else an SSH server with the relay's host key that
// accepts the CA's certificate for that machine and answers each exec with
// "ran: <command>" (exit 7 for `exit 7`).
type sshRelay struct {
	*httptest.Server
	pin      string
	ca, host ssh.Signer
	mu       sync.Mutex
	trades   int
	validFor time.Duration
	ran      []string
}

func newSSHRelay(t *testing.T, apiKey string) *sshRelay {
	t.Helper()
	signer := func() ssh.Signer {
		_, priv, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		s, err := ssh.NewSignerFromKey(priv)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	r := &sshRelay{ca: signer(), host: signer(), validFor: 24 * time.Hour}
	r.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Header.Get("Authorization") != "Bearer "+apiKey {
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, "An API key is required\n")
			return
		}
		if id, ok := strings.CutPrefix(req.URL.Path, "/api/v2/ssh/"); ok {
			r.socket(w, req, id)
			return
		}
		id := strings.TrimSuffix(strings.TrimPrefix(req.URL.Path, "/api/v2/test-machines/"), "/ssh-certificate")
		var body struct {
			PublicKey string `json:"publicKey"`
		}
		_ = json.NewDecoder(req.Body).Decode(&body)
		pub, _, _, _, err := ssh.ParseAuthorizedKey([]byte(body.PublicKey))
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprint(w, `{"error":"Not an ssh-ed25519 key"}`)
			return
		}
		r.mu.Lock()
		r.trades++
		serial, validFor := r.trades, r.validFor
		r.mu.Unlock()
		cert := &ssh.Certificate{Key: pub, Serial: uint64(serial), CertType: ssh.UserCert, KeyId: "key:k1/" + id, ValidPrincipals: []string{id},
			ValidAfter: uint64(time.Now().Add(-time.Minute).Unix()), ValidBefore: uint64(time.Now().Add(validFor).Unix()),
			Permissions: ssh.Permissions{Extensions: map[string]string{"permit-pty": ""}}}
		if err := cert.SignCert(rand.Reader, r.ca); err != nil {
			t.Error(err)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"certificate": strings.TrimSpace(string(ssh.MarshalAuthorizedKey(cert))), "serial": serial,
			"user": id, "relayHostKey": strings.TrimSpace(string(ssh.MarshalAuthorizedKey(r.host.PublicKey()))),
			"validAfter": time.Now().UnixMilli(), "validBefore": time.Now().Add(validFor).UnixMilli()})
	}))
	t.Cleanup(r.Close)
	sum := sha256.Sum256(r.Certificate().RawSubjectPublicKeyInfo)
	r.pin = "sha256//" + base64.StdEncoding.EncodeToString(sum[:])
	return r
}

func (r *sshRelay) tradeCount() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.trades
}

func (r *sshRelay) socket(w http.ResponseWriter, req *http.Request, id string) {
	if id == "tm-busy" {
		w.Header().Set("Content-Type", "text/plain")
		w.WriteHeader(http.StatusServiceUnavailable)
		fmt.Fprint(w, "This Mason host is waiting for its master.\n")
		return
	}
	c, err := websocket.Accept(w, req, nil)
	if err != nil {
		return
	}
	defer c.CloseNow()
	conn := websocket.NetConn(req.Context(), c, websocket.MessageBinary)
	if id == "tm-echo" {
		_, _ = io.Copy(conn, conn)
		return
	}
	checker := &ssh.CertChecker{IsUserAuthority: func(auth ssh.PublicKey) bool { return bytes.Equal(auth.Marshal(), r.ca.PublicKey().Marshal()) }}
	config := &ssh.ServerConfig{PublicKeyCallback: func(meta ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
		if meta.User() != id {
			return nil, fmt.Errorf("user %s on %s", meta.User(), id)
		}
		return checker.Authenticate(meta, key)
	}}
	config.AddHostKey(r.host)
	sc, chans, reqs, err := ssh.NewServerConn(conn, config)
	if err != nil {
		return
	}
	defer sc.Close()
	go ssh.DiscardRequests(reqs)
	for nc := range chans {
		if nc.ChannelType() != "session" {
			_ = nc.Reject(ssh.Prohibited, "sessions only")
			continue
		}
		ch, chReqs, err := nc.Accept()
		if err != nil {
			return
		}
		go func() {
			defer ch.Close()
			for rq := range chReqs {
				if rq.Type != "exec" {
					_ = rq.Reply(false, nil)
					continue
				}
				var exec struct{ Command string }
				_ = ssh.Unmarshal(rq.Payload, &exec)
				_ = rq.Reply(true, nil)
				r.mu.Lock()
				r.ran = append(r.ran, sc.User()+" "+exec.Command)
				r.mu.Unlock()
				fmt.Fprintf(ch, "ran: %s\n", exec.Command)
				status := uint32(0)
				if exec.Command == "exit 7" {
					status = 7
				}
				_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{status}))
				return
			}
		}()
	}
}

// The built mason ssh against a relay stand-in: --ensure-cert stores and
// renews the certificate, --proxy carries bytes both ways over the pinned
// WebSocket and reports a refusal, and, with OpenSSH on this computer,
// mason ssh and an ssh-config block reach the stand-in's SSH server with
// the certificate.
func TestE2E_MasonSsh(t *testing.T) {
	e := newBinE2E(t)
	r := newSSHRelay(t, "e2e-key")
	home := filepath.Join(e.dir, "home")
	if err := os.MkdirAll(filepath.Join(home, ".mason"), 0o700); err != nil {
		t.Fatal(err)
	}
	doc := fmt.Sprintf(`{"version":1,"defaults":{},"targets":{"t":{"url":%q,"pin":%q,"key":"e2e-key","node":"master"}}}`, r.URL, r.pin)
	if err := os.WriteFile(filepath.Join(home, ".mason", "config.json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(home, ".mason", "ssh")
	sum := sha256.Sum256([]byte("e2e-key"))
	tag := fmt.Sprintf("%x", sum[:8])

	// The certificate: traded once, stored, reused.
	res := e.ok("ssh", "--ensure-cert", "--target", "t", "tm-echo")
	certPath := filepath.Join(dir, "certs", "t", tag, "tm-echo-cert.pub")
	if res.stdout != certPath+"\n" {
		t.Errorf("--ensure-cert printed %q, want %s", res.stdout, certPath)
	}
	data, err := os.ReadFile(certPath)
	if err != nil || !strings.HasPrefix(string(data), "ssh-ed25519-cert-v01@openssh.com ") {
		t.Fatalf("certificate: %v %q", err, data)
	}
	for _, p := range []string{filepath.Join(dir, "id_ed25519"), certPath} {
		if fi, err := os.Stat(p); err != nil || fi.Mode().Perm() != 0o600 {
			t.Errorf("%s: %v %v", p, fi, err)
		}
	}
	e.ok("ssh", "--ensure-cert", "--target", "t", "tm-echo")
	if n := r.tradeCount(); n != 1 {
		t.Errorf("trades %d, want 1", n)
	}
	// Less than an hour left: traded again on the next use.
	r.mu.Lock()
	r.validFor = 30 * time.Minute
	r.mu.Unlock()
	e.ok("ssh", "--ensure-cert", "--target", "t", "tm-renew")
	e.ok("ssh", "--ensure-cert", "--target", "t", "tm-renew")
	if n := r.tradeCount(); n != 3 {
		t.Errorf("trades %d, want 3", n)
	}
	r.mu.Lock()
	r.validFor = 24 * time.Hour
	r.mu.Unlock()

	// --proxy: bytes both ways, nothing else on stdout; it ends when ssh
	// closes its stdin.
	cmd := exec.Command(e.bin, "ssh", "--proxy", "--target", "t", "tm-echo")
	cmd.Env = e.env
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	msg := "SSH-2.0-OpenSSH_10.3\r\n" + strings.Repeat("0123456789", 20000)
	go func() { _, _ = io.WriteString(stdin, msg) }()
	got := make([]byte, len(msg))
	if _, err := io.ReadFull(stdout, got); err != nil || string(got) != msg {
		t.Errorf("echo: %v (%d bytes)", err, len(got))
	}
	stdin.Close()
	rest, _ := io.ReadAll(stdout)
	if err := cmd.Wait(); err != nil || len(rest) != 0 || stderr.Len() != 0 {
		t.Errorf("--proxy: %v, then %q, stderr %q", err, rest, stderr.String())
	}

	// A refused upgrade: one line on stderr, nothing on stdout, exit 1.
	res = e.run(nil, "", "ssh", "--proxy", "--target", "t", "tm-busy")
	if res.code != 1 || res.stdout != "" || res.stderr != "mason: t refused the SSH connection: 503 This Mason host is waiting for its master.\n" {
		t.Errorf("tm-busy: %+v", res)
	}
	// A wrong pin: the WebSocket is refused before any byte of SSH.
	res = e.run(nil, "", "ssh", "--proxy", "--target", "t", "--pin", "sha256//"+strings.Repeat("A", 43)+"=", "tm-echo")
	if res.code != 1 || res.stdout != "" || !strings.Contains(res.stderr, "does not match the pin") {
		t.Errorf("wrong pin: %+v", res)
	}
	// The key changed since the block was printed.
	res = e.run(nil, "", "ssh", "--ensure-cert", "--target", "t", "--key-tag", "0000000000000000", "tm-echo")
	if res.code != 0 || res.stdout != "" || !strings.Contains(res.stderr, "print it again") {
		t.Errorf("--key-tag: %+v", res)
	}

	if _, err := exec.LookPath("ssh"); err != nil {
		t.Log("no OpenSSH here: mason ssh and the ssh-config block are not run")
		return
	}
	// mason ssh runs OpenSSH through mason ssh --proxy, as the machine's
	// user, with the certificate, and exits with its status.
	if res = e.ok("ssh", "--target", "t", "tm-real", "--", "echo", "hi"); res.stdout != "ran: echo hi\n" {
		t.Errorf("mason ssh: %+v", res)
	}
	if res = e.run(nil, "", "ssh", "--target", "t", "tm-real", "--", "exit", "7"); res.code != 7 {
		t.Errorf("exit 7: %+v", res)
	}
	// The ssh-config block, with OpenSSH itself.
	res = e.ok("ssh-config", "--target", "t")
	block := filepath.Join(e.dir, "ssh_config")
	if err := os.WriteFile(block, []byte(res.stdout), 0o600); err != nil {
		t.Fatal(err)
	}
	user := []string{}
	if strings.HasPrefix(res.stdout, "#") {
		user = []string{"-l", "tm-block"} // OpenSSH before 10.2
	}
	sshCmd := exec.Command("ssh", append(append([]string{"-F", block, "-o", "BatchMode=yes"}, user...), "tm-block", "uname")...)
	sshCmd.Env = e.env
	var sshErr bytes.Buffer
	sshCmd.Stderr = &sshErr
	// stderr may hold OpenSSH's warnings (the stand-in offers no
	// post-quantum key exchange).
	out, err := sshCmd.Output()
	if err != nil || string(out) != "ran: uname\n" {
		t.Errorf("ssh -F block: %v\n%s%s\n%s", err, out, sshErr.String(), res.stdout)
	}
	r.mu.Lock()
	ran := slices.Clone(r.ran)
	r.mu.Unlock()
	if !slices.Equal(ran, []string{"tm-real echo hi", "tm-real exit 7", "tm-block uname"}) {
		t.Errorf("ran %v", ran)
	}
}

// TestE2E_MasonMachineAgent runs the built mason machine-agent against a
// master stand-in: it dials the reach path with the pin and the reach token,
// connects the link to a local listener standing in for sshd, dials again
// when the master ends the link (after the backoff, as the link was short),
// and exits 0 on SIGTERM.
func TestE2E_MasonMachineAgent(t *testing.T) {
	e := newBinE2E(t)
	links := make(chan net.Conn, 4)
	var mu sync.Mutex
	var seen []string
	master := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		mu.Lock()
		seen = append(seen, req.URL.Path+" "+req.Header.Get("Authorization"))
		mu.Unlock()
		if req.Header.Get("Authorization") != "Bearer reach-token" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		c, err := websocket.Accept(w, req, nil)
		if err != nil {
			return
		}
		links <- websocket.NetConn(context.Background(), c, websocket.MessageBinary)
	}))
	t.Cleanup(master.Close)
	sum := sha256.Sum256(master.Certificate().RawSubjectPublicKeyInfo)
	pin := "sha256//" + base64.StdEncoding.EncodeToString(sum[:])
	sshd, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { sshd.Close() })
	go func() {
		for {
			c, err := sshd.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				_, _ = io.WriteString(c, "SSH-2.0-OpenSSH_stand-in\r\n")
				_, _ = io.Copy(c, c)
			}()
		}
	}()
	config := filepath.Join(e.dir, "reach.json")
	doc := fmt.Sprintf(`{"origin":%q,"pin":%q,"id":"tm-e2eagent0","token":"reach-token"}`, master.URL, pin)
	if err := os.WriteFile(config, []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(e.bin, "machine-agent", "--config", config, "--sshd", sshd.Addr().String())
	cmd.Env = e.env
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	next := func() net.Conn {
		t.Helper()
		select {
		case c := <-links:
			return c
		case <-time.After(20 * time.Second):
			t.Fatalf("no link; stderr %q", stderr.String())
		}
		return nil
	}
	exchange := func(c net.Conn) {
		t.Helper()
		_ = c.SetDeadline(time.Now().Add(10 * time.Second))
		if _, err := io.WriteString(c, "SSH-2.0-master\r\n"); err != nil {
			t.Fatal(err)
		}
		want := "SSH-2.0-OpenSSH_stand-in\r\nSSH-2.0-master\r\n"
		got := make([]byte, len(want))
		if _, err := io.ReadFull(c, got); err != nil || string(got) != want {
			t.Fatalf("through the agent: %q %v", got, err)
		}
	}
	link := next()
	exchange(link)
	// The master ends the link under the 5 s floor: the agent is back after
	// its first backoff, 1 s, not at once.
	start := time.Now()
	link.Close()
	link = next()
	if d := time.Since(start); d < 900*time.Millisecond || d > 10*time.Second {
		t.Errorf("redialled after %s, want about 1 s", d)
	}
	exchange(link)
	if err := cmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Errorf("after SIGTERM: %v; stderr %q", err, stderr.String())
	}
	mu.Lock()
	defer mu.Unlock()
	for _, s := range seen {
		if s != "/api/v2/test-machines/tm-e2eagent0/reach Bearer reach-token" {
			t.Errorf("request %q", s)
		}
	}
	if strings.Contains(stderr.String(), "reach-token") || !strings.Contains(stderr.String(), "tm-e2eagent0 is connected to "+master.URL) {
		t.Errorf("stderr %q", stderr.String())
	}
}

// snapshotStandIn is a master's snapshot routes for the built binary: each
// method and request URI answers its exchanges from cmds/testdata in
// order, the last one from then on; once dropAfter requests have been
// answered, every connection is dropped, as a master that went away.
type snapshotStandIn struct {
	*httptest.Server
	pin       string
	mu        sync.Mutex
	answers   map[string][]json.RawMessage
	statuses  map[string][]int
	served    int
	dropAfter int
}

func newSnapshotStandIn(t *testing.T, apiKey string) *snapshotStandIn {
	t.Helper()
	s := &snapshotStandIn{answers: map[string][]json.RawMessage{}, statuses: map[string][]int{}}
	s.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		s.mu.Lock()
		s.served++
		drop := s.dropAfter > 0 && s.served > s.dropAfter
		key := req.Method + " " + req.URL.RequestURI()
		answers, statuses := s.answers[key], s.statuses[key]
		if len(answers) > 1 {
			s.answers[key], s.statuses[key] = answers[1:], statuses[1:]
		}
		s.mu.Unlock()
		if drop {
			if conn, _, err := w.(http.Hijacker).Hijack(); err == nil {
				_ = conn.Close()
			}
			return
		}
		if req.Header.Get("Authorization") != "Bearer "+apiKey {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if len(answers) == 0 {
			w.WriteHeader(http.StatusNotFound)
			fmt.Fprintf(w, `{"error":"No route %s"}`, req.URL.RequestURI())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(statuses[0])
		_, _ = w.Write(answers[0])
	}))
	t.Cleanup(s.Close)
	sum := sha256.Sum256(s.Certificate().RawSubjectPublicKeyInfo)
	s.pin = "sha256//" + base64.StdEncoding.EncodeToString(sum[:])
	return s
}

// answer queues exchanges from a contract file by name, in order.
func (s *snapshotStandIn) answer(t *testing.T, file string, names ...string) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("cmds", "testdata", file))
	if err != nil {
		t.Fatal(err)
	}
	var recorded map[string]json.RawMessage
	if err := json.Unmarshal(data, &recorded); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.answers, s.statuses, s.served, s.dropAfter = map[string][]json.RawMessage{}, map[string][]int{}, 0, 0
	for _, name := range names {
		var e struct {
			Method string          `json:"method"`
			Path   string          `json:"path"`
			Status int             `json:"status"`
			Answer json.RawMessage `json:"answer"`
		}
		if err := json.Unmarshal(recorded[name], &e); err != nil || e.Path == "" {
			t.Fatalf("%s %s: %v", file, name, err)
		}
		key := e.Method + " " + e.Path
		s.answers[key] = append(s.answers[key], e.Answer)
		s.statuses[key] = append(s.statuses[key], e.Status)
	}
}

// TestE2E_MasonSnapshot runs the built mason machine snapshot, mason
// machine restore, mason machine create --from-snapshot and mason snapshot
// list, show and delete against a stand-in master answering the recorded
// exchanges: the waits, the exit statuses, --json and the lost master's
// sentence.
func TestE2E_MasonSnapshot(t *testing.T) {
	e := newBinE2E(t)
	s := newSnapshotStandIn(t, "e2e-key")
	home := filepath.Join(e.dir, "home")
	if err := os.MkdirAll(filepath.Join(home, ".mason"), 0o700); err != nil {
		t.Fatal(err)
	}
	doc := fmt.Sprintf(`{"version":1,"defaults":{},"targets":{"t":{"url":%q,"pin":%q,"key":"e2e-key","node":"master"}}}`, s.URL, s.pin)
	if err := os.WriteFile(filepath.Join(home, ".mason", "config.json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	env := []string{"HOME=" + home}
	run := func(args ...string) binResult {
		t.Helper()
		return e.run(env, "", append(args, "--target", "t")...)
	}

	// A live snapshot: its id, then each state until available.
	s.answer(t, "snapshot.api.json", "take", "available")
	if r := run("machine", "snapshot", "tm-abcdefghij", "--name", "e1-live", "--ttl", "2d"); r.code != 0 ||
		r.stdout != "ts-abcdefghij\ncreating\navailable\n" {
		t.Errorf("live: %q %q exit %d", r.stdout, r.stderr, r.code)
	}
	// A stop snapshot waits for the machine to come back.
	s.answer(t, "snapshot.api.json", "takeStop", "availableStop")
	s.mu.Lock()
	ready := `{"id":"tm-abcdefghij","state":"ready"}`
	s.answers["GET /api/v2/test-machines/tm-abcdefghij"] = []json.RawMessage{json.RawMessage(`{"id":"tm-abcdefghij","state":"snapshotting"}`), json.RawMessage(ready)}
	s.statuses["GET /api/v2/test-machines/tm-abcdefghij"] = []int{200, 200}
	s.mu.Unlock()
	if r := run("machine", "snapshot", "tm-abcdefghij", "--stop"); r.code != 0 ||
		r.stdout != "ts-bcdefghijk\ncreating\navailable\nmachine ready\n" {
		t.Errorf("stop: %q %q exit %d", r.stdout, r.stderr, r.code)
	}
	// A taken name is the master's sentence, exit 1; --live --stop is exit 2.
	s.answer(t, "snapshot.api.json", "taken")
	if r := run("machine", "snapshot", "tm-abcdefghij", "--name", "e1-live"); r.code != 1 ||
		!strings.Contains(r.stderr, "Snapshot name e1-live is taken by ts-abcdefghij") {
		t.Errorf("taken: %q exit %d", r.stderr, r.code)
	}
	if r := run("machine", "snapshot", "tm-abcdefghij", "--live", "--stop"); r.code != 2 {
		t.Errorf("--live --stop: exit %d", r.code)
	}
	// The master lost while it waits.
	s.answer(t, "snapshot.api.json", "take", "creating")
	s.mu.Lock()
	s.dropAfter = 1
	s.mu.Unlock()
	if r := run("machine", "snapshot", "tm-abcdefghij"); r.code != 1 ||
		!strings.Contains(r.stderr, "Lost the master; the snapshot goes on: mason snapshot show ts-abcdefghij") {
		t.Errorf("lost: %q %q exit %d", r.stdout, r.stderr, r.code)
	}

	// A restore in place: it waits for the machine and the restore, and
	// judges by the restore; show prints it.
	s.answer(t, "machine.api.json", "restore", "showRestored")
	if r := run("machine", "restore", "tm-abcdefghij", "e1-live"); r.code != 0 ||
		r.stdout != "restoring: restore 1 from ts-abcdefghij\nmachine ready\n" {
		t.Errorf("restore: %q %q exit %d", r.stdout, r.stderr, r.code)
	}
	if r := run("machine", "show", "tm-abcdefghij"); r.code != 0 || !strings.Contains(r.stdout, "restore:      ts-abcdefghij done\n") {
		t.Errorf("show restored: %q exit %d", r.stdout, r.code)
	}
	s.answer(t, "machine.api.json", "restore")
	s.mu.Lock()
	s.answers["GET /api/v2/test-machines/tm-abcdefghij"] = []json.RawMessage{json.RawMessage(
		`{"id":"tm-abcdefghij","state":"ready","restore":{"id":1,"snapshot":"ts-abcdefghij","state":"failed","reason":"DigitalOcean action 2703 failed","startedAt":1796030400000}}`)}
	s.statuses["GET /api/v2/test-machines/tm-abcdefghij"] = []int{200}
	s.mu.Unlock()
	if r := run("machine", "restore", "tm-abcdefghij", "e1-live"); r.code != 1 ||
		!strings.Contains(r.stderr, "Restore failed: DigitalOcean action 2703 failed") {
		t.Errorf("restore failed: %q %q exit %d", r.stdout, r.stderr, r.code)
	}
	s.answer(t, "machine.api.json", "restore")
	s.mu.Lock()
	s.dropAfter = 1
	s.mu.Unlock()
	if r := run("machine", "restore", "tm-abcdefghij", "e1-live"); r.code != 1 ||
		!strings.Contains(r.stderr, "Lost the master; the restore goes on: mason machine show tm-abcdefghij") {
		t.Errorf("restore lost: %q %q exit %d", r.stdout, r.stderr, r.code)
	}

	// A machine made from a snapshot, with no platform argument: ready with
	// no output, and show names the snapshot.
	s.answer(t, "machine.api.json", "showFromSnapshot")
	s.mu.Lock()
	s.answers["POST /api/v2/test-machines"] = []json.RawMessage{json.RawMessage(`{"id":"tm-cdefghijkl","state":"creating","fromSnapshot":"ts-abcdefghij"}`)}
	s.statuses["POST /api/v2/test-machines"] = []int{201}
	s.answers["GET /api/v2/test-machines/tm-cdefghijkl/logs?after=0"] = []json.RawMessage{json.RawMessage(`{"state":"ready","chunks":[],"done":true}`)}
	s.statuses["GET /api/v2/test-machines/tm-cdefghijkl/logs?after=0"] = []int{200}
	s.mu.Unlock()
	if r := run("machine", "create", "--from-snapshot", "e1-live", "--ttl", "30m"); r.code != 0 ||
		r.stdout != "tm-cdefghijkl\ncreating\nready\n" {
		t.Errorf("create from: %q %q exit %d", r.stdout, r.stderr, r.code)
	}
	if r := run("machine", "show", "tm-cdefghijkl"); r.code != 0 || !strings.Contains(r.stdout, "from snapshot: ts-abcdefghij\n") {
		t.Errorf("show from: %q exit %d", r.stdout, r.code)
	}

	// list, show, delete.
	s.answer(t, "snapshot.api.json", "list", "showByName", "missing", "delete", "deleting", "deleted")
	if r := run("snapshot", "list"); r.code != 0 || !strings.Contains(r.stdout, "CREATOR") ||
		!strings.Contains(r.stdout, "e1-live") || !strings.Contains(r.stdout, "key:k1") {
		t.Errorf("list: %q exit %d", r.stdout, r.code)
	}
	if r := run("snapshot", "list", "--all"); r.code != 2 {
		t.Errorf("list --all: exit %d", r.code)
	}
	if r := run("snapshot", "show", "e1-live", "--json"); r.code != 0 || !strings.Contains(r.stdout, `"name":"e1-live"`) ||
		strings.Contains(r.stdout, "providerId") || strings.Contains(r.stdout, "actionId") {
		t.Errorf("show: %q exit %d", r.stdout, r.code)
	}
	if r := run("snapshot", "show", "e1-failed"); r.code != 1 || !strings.Contains(r.stderr, "No snapshot e1-failed") {
		t.Errorf("show a failed name: %q exit %d", r.stderr, r.code)
	}
	if r := run("snapshot", "delete", "e1-live"); r.code != 0 || r.stdout != "ts-abcdefghij deleted\n" {
		t.Errorf("delete: %q %q exit %d", r.stdout, r.stderr, r.code)
	}
	s.answer(t, "snapshot.api.json", "delete")
	if r := run("snapshot", "delete", "e1-live", "--no-wait"); r.code != 0 || r.stdout != "ts-abcdefghij deleting\n" {
		t.Errorf("delete --no-wait: %q exit %d", r.stdout, r.code)
	}
	// A control socket is refused.
	if r := e.run(env, "", "snapshot", "list", "--data", e.dir); r.code != 2 {
		t.Errorf("--data: exit %d", r.code)
	}
}

// TestE2E_MasonSnapshotTransfer runs the built mason snapshot transfer
// against a stand-in master answering snapshot.api.json's copy exchanges:
// it posts the region, waits for the copy and prints the region it is in,
// stops after the first line with --no-wait, and exits 1 with the reason
// of a failed copy.
func TestE2E_MasonSnapshotTransfer(t *testing.T) {
	e := newBinE2E(t)
	s := newSnapshotStandIn(t, "e2e-key")
	home := filepath.Join(e.dir, "home")
	if err := os.MkdirAll(filepath.Join(home, ".mason"), 0o700); err != nil {
		t.Fatal(err)
	}
	doc := fmt.Sprintf(`{"version":1,"defaults":{},"targets":{"t":{"url":%q,"pin":%q,"key":"e2e-key","node":"master"}}}`, s.URL, s.pin)
	if err := os.WriteFile(filepath.Join(home, ".mason", "config.json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	env := []string{"HOME=" + home}
	run := func(args ...string) binResult {
		t.Helper()
		return e.run(env, "", append(args, "--target", "t")...)
	}

	// A copy: the first line at once, then the region once it is done.
	s.answer(t, "snapshot.api.json", "transfer", "transferring", "transferred")
	if r := run("snapshot", "transfer", "ts-abcdefghij", "sfo3"); r.code != 0 ||
		r.stdout != "ts-abcdefghij copying to sfo3\nts-abcdefghij in sfo3\n" {
		t.Errorf("transfer: %q %q exit %d", r.stdout, r.stderr, r.code)
	}
	if r := run("snapshot", "show", "ts-abcdefghij"); r.code != 0 || !strings.Contains(r.stdout, "regions:      nyc3, sfo3\n") ||
		!strings.Contains(r.stdout, "copy:         sfo3 done ") {
		t.Errorf("show: %q %q exit %d", r.stdout, r.stderr, r.code)
	}
	// --no-wait asks once and stops.
	s.answer(t, "snapshot.api.json", "transfer")
	if r := run("snapshot", "transfer", "ts-abcdefghij", "sfo3", "--no-wait"); r.code != 0 ||
		r.stdout != "ts-abcdefghij copying to sfo3\n" {
		t.Errorf("--no-wait: %q %q exit %d", r.stdout, r.stderr, r.code)
	}
	s.mu.Lock()
	served := s.served
	s.mu.Unlock()
	if served != 1 {
		t.Errorf("--no-wait made %d requests", served)
	}
	// A failed copy exits 1 with its reason.
	s.answer(t, "snapshot.api.json", "transfer", "transferFailed")
	if r := run("snapshot", "transfer", "ts-abcdefghij", "sfo3"); r.code != 1 ||
		r.stdout != "ts-abcdefghij copying to sfo3\n" ||
		!strings.Contains(r.stderr, "Copy to sfo3 failed: DigitalOcean action 2704 failed") {
		t.Errorf("failed: %q %q exit %d", r.stdout, r.stderr, r.code)
	}
	// A usage error is exit 2.
	if r := run("snapshot", "transfer", "ts-abcdefghij"); r.code != 2 {
		t.Errorf("no region: exit %d", r.code)
	}
}

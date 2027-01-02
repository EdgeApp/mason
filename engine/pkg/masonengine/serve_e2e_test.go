package masonengine

// End to end: the built mason-engine binary's serve, with the mock
// devices.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

type serveE2E struct {
	t   *testing.T
	bin string
	dir string
	env []string
	key []byte
	// configured leaves --share-local out: the engine shares config.json's
	// list.
	configured bool
}

// newServeE2E builds cmd/mason-engine, with -cover when `make
// cover-changed` sets MAESTRO_D_E2E_COVERDIR.
func newServeE2E(t *testing.T) *serveE2E {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("unix sockets only")
	}
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	dir := shortTemp(t)
	bin := filepath.Join(dir, "bin", "mason-engine")
	args := []string{"build", "-o", bin, "./cmd/mason-engine"}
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
	e := &serveE2E{t: t, bin: bin, dir: dir, key: bytes.Repeat([]byte{9}, KeySize)}
	for _, kv := range os.Environ() {
		k, _, _ := strings.Cut(kv, "=")
		if strings.HasPrefix(k, "MASON_") || strings.HasPrefix(k, "MAESTRO_D") || k == "HOME" || k == "GOCOVERDIR" {
			continue
		}
		e.env = append(e.env, kv)
	}
	e.env = append(e.env, "HOME="+filepath.Join(dir, "user"), EnvDiscovery+"=mock", "MAESTRO_D_MOCK_DEVICES=mock-1,mock-2",
		daemon.EnvCodeSignCloneRoot+"="+filepath.Join(dir, "X"))
	if coverDir != "" {
		e.env = append(e.env, "GOCOVERDIR="+coverDir)
	}
	if err := os.WriteFile(filepath.Join(dir, "key"), e.key, 0o600); err != nil {
		t.Fatal(err)
	}
	return e
}

func (e *serveE2E) home() string        { return filepath.Join(e.dir, "home") }
func (e *serveE2E) adminSocket() string { return filepath.Join(e.dir, "engine", "admin.sock") }
func (e *serveE2E) frontSocket() string { return filepath.Join(e.dir, "engine", "front.sock") }

func (e *serveE2E) args(extra ...string) []string {
	args := []string{"serve", "--home", e.home(), "--admin-socket", e.adminSocket(), "--front-socket", e.frontSocket(),
		"--principal-key-file", filepath.Join(e.dir, "key"), "--name", "scratch"}
	if !e.configured {
		args = append(args, "--share-local")
	}
	return append(args, extra...)
}

// run runs the binary to its end.
func (e *serveE2E) run(args ...string) (stdout, stderr string, code int) {
	e.t.Helper()
	cmd := exec.Command(e.bin, args...)
	cmd.Env = e.env
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err := cmd.Run()
	code = 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		e.t.Fatal(err)
	}
	return out.String(), errOut.String(), code
}

type served struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
	line  string
	exit  chan int
}

// start starts serve and waits for its startup line.
func (e *serveE2E) start(extra ...string) *served {
	e.t.Helper()
	cmd := exec.Command(e.bin, e.args(extra...)...)
	cmd.Env = e.env
	stdin, err := cmd.StdinPipe()
	if err != nil {
		e.t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		e.t.Fatal(err)
	}
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		e.t.Fatal(err)
	}
	s := &served{cmd: cmd, stdin: stdin, exit: make(chan int, 1)}
	lines := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stdout)
		if sc.Scan() {
			lines <- sc.Text()
		}
		close(lines)
		_, _ = io.Copy(io.Discard, stdout)
		err := cmd.Wait()
		code := 0
		if ee, ok := err.(*exec.ExitError); ok {
			code = ee.ExitCode()
		}
		s.exit <- code
	}()
	e.t.Cleanup(func() {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-s.exit:
		case <-time.After(15 * time.Second):
			_ = cmd.Process.Kill()
		}
	})
	select {
	case s.line = <-lines:
	case <-time.After(30 * time.Second):
		e.t.Fatal("no startup line")
	}
	if !strings.HasPrefix(s.line, "READY ") {
		e.t.Fatalf("startup line %q", s.line)
	}
	return s
}

func (s *served) waitExit(t *testing.T, within time.Duration) int {
	t.Helper()
	select {
	case code := <-s.exit:
		s.exit <- code
		return code
	case <-time.After(within):
		t.Fatalf("still running after %v", within)
		return -1
	}
}

func (e *serveE2E) call(sock, method, path, principal string, body any) (int, map[string]any) {
	e.t.Helper()
	return e.callLease(sock, method, path, principal, "", body)
}

// callLease is call with the lease header, when lease is not "".
func (e *serveE2E) callLease(sock, method, path, principal, lease string, body any) (int, map[string]any) {
	e.t.Helper()
	c := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", sock)
	}}}
	var rd io.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		rd = bytes.NewReader(raw)
	}
	req, _ := http.NewRequest(method, "http://engine"+path, rd)
	if principal != "" {
		req.Header.Set(daemon.HeaderPrincipal, principal)
	}
	if lease != "" {
		req.Header.Set(daemon.HeaderLease, lease)
	}
	res, err := c.Do(req)
	if err != nil {
		e.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer res.Body.Close()
	var out map[string]any
	_ = json.NewDecoder(res.Body).Decode(&out)
	return res.StatusCode, out
}

func (e *serveE2E) leases() []any {
	e.t.Helper()
	code, body := e.call(e.adminSocket(), "GET", "/v1/leases", "", nil)
	if code != 200 {
		e.t.Fatalf("leases: %d %v", code, body)
	}
	l, _ := body["leases"].([]any)
	return l
}

func TestE2E_MasonEngineServe(t *testing.T) {
	e := newServeE2E(t)
	// Its engines never sweep the code-sign copies of the caller's browsers.
	if want := daemon.EnvCodeSignCloneRoot + "=" + filepath.Join(e.dir, "X"); !slices.Contains(e.env, want) {
		t.Errorf("the harness's environment lacks %s", want)
	}

	// The app: serve and version, none of the hub's commands.
	help, _, code := e.run("--help")
	if code != 0 || !strings.Contains(help, "serve") || !strings.Contains(help, "version") {
		t.Fatalf("--help: %d %s", code, help)
	}
	for _, gone := range []string{"start", "service", "stop"} {
		if strings.Contains(help, gone) {
			t.Errorf("--help names %q:\n%s", gone, help)
		}
	}
	if out, _, code := e.run("serve", "--help"); code != 0 || strings.Contains(out, "--token") || strings.Contains(out, "--listen") {
		t.Errorf("serve --help: %d %s", code, out)
	}

	// Each required flag; a key it cannot read or of the wrong size.
	full := e.args()
	for _, flag := range []string{"--admin-socket", "--front-socket", "--principal-key-file", "--name"} {
		var args []string
		for i := 0; i < len(full); i++ {
			if full[i] == flag {
				i++
				continue
			}
			args = append(args, full[i])
		}
		if _, stderr, code := e.run(args...); code != 2 || !strings.Contains(stderr, strings.TrimPrefix(flag, "--")) {
			t.Errorf("without %s: exit %d %s", flag, code, stderr)
		}
	}
	missing := append(e.args(), "--principal-key-file", filepath.Join(e.dir, "nope"))
	if out, _, code := e.run(missing...); code != 1 || !strings.HasPrefix(out, "FAILED code=USAGE --principal-key-file: ") {
		t.Errorf("unreadable key: %d %q", code, out)
	}
	short := filepath.Join(e.dir, "short")
	if err := os.WriteFile(short, e.key[:31], 0o600); err != nil {
		t.Fatal(err)
	}
	if out, _, code := e.run(append(e.args(), "--principal-key-file", short)...); code != 1 || !strings.Contains(out, "holds 31 bytes, not 32") {
		t.Errorf("short key: %d %q", code, out)
	}

	// READY on both sockets, 0600 in a private directory.
	s := e.start()
	pid := s.cmd.Process.Pid
	want := "READY socket=" + e.adminSocket() + " front=" + e.frontSocket() + " pid="
	if !strings.HasPrefix(s.line, want) {
		t.Fatalf("READY line %q, want %q…", s.line, want)
	}
	for _, p := range []string{e.adminSocket(), e.frontSocket()} {
		if st, err := os.Stat(p); err != nil || st.Mode().Perm() != 0o600 || st.Mode()&os.ModeSocket == 0 {
			t.Fatalf("%s: %v %v", p, st, err)
		}
	}
	if st, err := os.Stat(filepath.Dir(e.adminSocket())); err != nil || st.Mode().Perm() != 0o700 {
		t.Fatalf("socket directory: %v %v", st, err)
	}

	// No TCP: daemon.json has no address, and the process has no socket.
	raw, err := os.ReadFile(filepath.Join(e.home(), "hub", "run", "daemon.json"))
	if err != nil {
		t.Fatal(err)
	}
	var info map[string]any
	if err := json.Unmarshal(raw, &info); err != nil || info["httpAddr"] != nil || info["frontSocket"] != e.frontSocket() {
		t.Fatalf("daemon.json: %s", raw)
	}
	if lsof, err := exec.LookPath("lsof"); err == nil {
		out, _ := exec.Command(lsof, "-nP", "-a", "-p", strconv.Itoa(pid), "-i").CombinedOutput()
		if strings.TrimSpace(string(out)) != "" {
			t.Fatalf("internet sockets:\n%s", out)
		}
	}

	// The front socket: a principal sees the mocks; none is refused.
	now := time.Now().Unix()
	header := SignPrincipal(e.key, daemon.Principal{Sub: "key:1", Role: "developer", Node: "scratch", IssuedAt: now, Expires: now + 60})
	if code, body := e.call(e.frontSocket(), "GET", "/v1/devices", header, nil); code != 200 || len(body["devices"].([]any)) != 2 {
		t.Fatalf("front devices: %d %v", code, body)
	}
	if code, _ := e.call(e.frontSocket(), "GET", "/v1/devices", "", nil); code != 401 {
		t.Fatalf("front without a principal: %d", code)
	}
	e.principals(now)

	// --home holds the journal, the run record and the cache.
	if code, body := e.call(e.adminSocket(), "POST", "/v1/leases", "", map[string]any{"device": "mock-1", "holder": "e2e"}); code != 200 {
		t.Fatalf("lease: %d %v", code, body)
	}
	for _, p := range []string{"hub/leases.json", "hub/run/daemon.json", "cache"} {
		if _, err := os.Stat(filepath.Join(e.home(), p)); err != nil {
			t.Errorf("%s: %v", p, err)
		}
	}

	// Without --exit-with-stdin a closed stdin changes nothing.
	_ = s.stdin.Close()
	time.Sleep(500 * time.Millisecond)
	if code, _ := e.call(e.adminSocket(), "GET", "/v1/status", "", nil); code != 200 {
		t.Fatalf("status after stdin closed: %d", code)
	}

	// SIGTERM: exit 0, the journal kept, the sockets gone.
	_ = s.cmd.Process.Signal(syscall.SIGTERM)
	if code := s.waitExit(t, 15*time.Second); code != 0 {
		t.Fatalf("SIGTERM: exit %d", code)
	}
	for _, p := range []string{e.adminSocket(), e.frontSocket()} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Fatalf("%s left: %v", p, err)
		}
	}

	// A new serve has the lease; with --exit-with-stdin, closing its stdin
	// exits 0 within 10 s with the journal kept and the lock free.
	s = e.start("--exit-with-stdin")
	if l := e.leases(); len(l) != 1 || l[0].(map[string]any)["holder"] != "e2e" {
		t.Fatalf("leases after a restart: %v", l)
	}
	_ = s.stdin.Close()
	if code := s.waitExit(t, 10*time.Second); code != 0 {
		t.Fatalf("stdin closed: exit %d", code)
	}
	s = e.start()
	if l := e.leases(); len(l) != 1 {
		t.Fatalf("leases after stdin: %v", l)
	}
	_ = s.cmd.Process.Signal(syscall.SIGTERM)
	if code := s.waitExit(t, 15*time.Second); code != 0 {
		t.Fatalf("SIGTERM: exit %d", code)
	}
	e.configuredSharing()
}

// configuredSharing runs the built engine without --share-local: it shares
// only what config.json lists, under its names, picks up an edit with no
// restart, and serves no /v1/config/devices on either socket.
func (e *serveE2E) configuredSharing() {
	t := e.t
	t.Helper()
	e.configured = true
	s := e.start()
	now := time.Now().Unix()
	header := SignPrincipal(e.key, daemon.Principal{Sub: "key:1", Role: "developer", Perms: []string{"testDevices.read", "testDevices.lease"},
		Node: "scratch", IssuedAt: now, Expires: now + 60})
	front := func() map[string]string {
		code, body := e.call(e.frontSocket(), "GET", "/v1/devices", header, nil)
		if code != 200 {
			t.Fatalf("front devices: %d %v", code, body)
		}
		out := map[string]string{}
		devs, _ := body["devices"].([]any)
		for _, d := range devs {
			m := d.(map[string]any)
			out[m["id"].(string)], _ = m["name"].(string)
		}
		return out
	}
	if got := front(); len(got) != 0 {
		t.Fatalf("shared with no config.json: %v", got)
	}
	if code, body := e.call(e.adminSocket(), "GET", "/v1/devices", "", nil); code != 200 || len(body["devices"].([]any)) != 2 {
		t.Fatalf("admin devices: %d %v", code, body)
	}
	data := []byte(`{"hubDevices": [{"id": "mock-1", "name": "Bench A", "leaseMax": "2m"}], "engine": {"leaseMax": "5m"}}`)
	if err := os.WriteFile(filepath.Join(e.home(), "config.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	var got map[string]string
	for deadline := time.Now().Add(5 * time.Second); time.Now().Before(deadline); time.Sleep(100 * time.Millisecond) {
		if got = front(); len(got) > 0 {
			break
		}
	}
	if len(got) != 1 || got["mock-1@scratch"] != "Bench A" {
		t.Fatalf("configured share: %v", got)
	}
	if code, body := e.call(e.frontSocket(), "POST", "/v1/leases", header, map[string]any{"device": "mock-2"}); code != 404 {
		t.Fatalf("lease an unlisted device: %d %v", code, body)
	}
	for _, sock := range []string{e.adminSocket(), e.frontSocket()} {
		for _, m := range []string{"GET", "PUT", "DELETE"} {
			path := "/v1/config/devices"
			if m != "GET" {
				path += "/mock-2"
			}
			if code, body := e.call(sock, m, path, header, map[string]any{}); code != 404 || !strings.Contains(fmt.Sprint(body), "no config API") {
				t.Fatalf("%s %s on %s: %d %v", m, path, sock, code, body)
			}
		}
	}
	_ = s.cmd.Process.Signal(syscall.SIGTERM)
	if code := s.waitExit(t, 15*time.Second); code != 0 {
		t.Fatalf("SIGTERM: exit %d", code)
	}
	e.mockPrepProps()
}

// mockPrepProps runs the built engine with MAESTRO_D_MOCK_DEVICE_PROPS
// giving mock-2 an address and a failed preparation: the listing carries
// both, and not ready, as its own entry does; a lease on it is refused as on
// a failed phone, and the mocks are never prepared (mock-1 lists neither
// field, and is ready; prepare is 400).
func (e *serveE2E) mockPrepProps() {
	t := e.t
	t.Helper()
	env := e.env
	e.env = append(append([]string(nil), env...), `MAESTRO_D_MOCK_DEVICE_PROPS={"mock-2":{"address":"10.10.5.10",`+
		`"prep":{"state":"failed","step":"webdriveragent","reason":"developer profile not trusted"}}}`)
	defer func() { e.env = env }()
	if err := os.WriteFile(filepath.Join(e.home(), "config.json"), []byte(`{"hubDevices": [{"id": "mock-1"}, {"id": "mock-2"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	s := e.start()
	_, body := e.call(e.adminSocket(), "GET", "/v1/devices", "", nil)
	devs := map[string]map[string]any{}
	for _, d := range body["devices"].([]any) {
		m := d.(map[string]any)
		devs[m["id"].(string)] = m
	}
	one, two := devs["mock-1@scratch"], devs["mock-2@scratch"]
	if one == nil || one["prep"] != nil || one["address"] != nil || one["ready"] != true {
		t.Fatalf("mock-1: %v", one)
	}
	addr, _ := two["address"].(map[string]any)
	prep, _ := two["prep"].(map[string]any)
	if addr["ipv4"] != "10.10.5.10" || addr["source"] != "mock" || prep["state"] != "failed" || two["available"] == true || two["ready"] != false {
		t.Fatalf("mock-2: %v", two)
	}
	if code, body := e.call(e.adminSocket(), "GET", "/v1/devices/mock-2", "", nil); code != 200 || body["device"].(map[string]any)["ready"] != false {
		t.Fatalf("the failed mock by id: %d %v", code, body)
	}
	if code, body := e.call(e.adminSocket(), "POST", "/v1/leases", "", map[string]any{"device": "mock-2"}); code != 409 ||
		!strings.Contains(fmt.Sprint(body), "device mock-2 is not ready (no lease holds it): developer profile not trusted") {
		t.Fatalf("lease the failed mock: %d %v", code, body)
	}
	if code, body := e.call(e.adminSocket(), "POST", "/v1/devices/mock-1/prepare", "", nil); code != 400 {
		t.Fatalf("prepare a mock: %d %v", code, body)
	}
	_ = s.cmd.Process.Signal(syscall.SIGTERM)
	if code := s.waitExit(t, 15*time.Second); code != 0 {
		t.Fatalf("SIGTERM: exit %d", code)
	}
}

// principals checks the built engine's front socket with signed callers:
// a header without perms is refused, the principal holds its lease with
// its holder text as the label, another principal cannot use it, and
// runShell needs testDevices.shell.
func (e *serveE2E) principals(now int64) {
	t := e.t
	t.Helper()
	sign := func(sub string, perms ...string) string {
		return SignPrincipal(e.key, daemon.Principal{Sub: sub, Role: "admin", Perms: perms, Node: "scratch", IssuedAt: now, Expires: now + 60})
	}
	bare := signPayload(e.key, []byte(fmt.Sprintf(`{"sub":"key:1","role":"developer","node":"scratch","iat":%d,"exp":%d}`, now, now+60)))
	if code, body := e.call(e.frontSocket(), "GET", "/v1/devices", bare, nil); code != 401 || !strings.Contains(fmt.Sprint(body), "invalid X-Mason-Principal: principal has no perms") {
		t.Fatalf("front without perms: %d %v", code, body)
	}
	use, shell := sign("key:1", "testDevices.read", "testDevices.lease"), sign("key:1", "testDevices.read", "testDevices.lease", "testDevices.shell")
	other, manager := sign("key:2", "testDevices.read", "testDevices.lease"), sign("key:3", "testDevices.read", "testDevices.manage")
	code, body := e.call(e.frontSocket(), "POST", "/v1/leases", use, map[string]any{"device": "mock-2", "holder": "e2e front", "attach": map[string]any{"platform": "mock"}})
	lease, _ := body["lease"].(map[string]any)
	if code != 200 || lease["holder"] != "key:1" || lease["label"] != "e2e front" {
		t.Fatalf("front lease: %d %v", code, body)
	}
	id, _ := lease["id"].(string)
	run := func(principal string) (int, map[string]any) {
		return e.callLease(e.frontSocket(), "POST", "/v1/devices/mock-2/commands/runShell", principal, id, map[string]any{"command": "echo p4", "output": "x"})
	}
	if code, body := run(use); code != 403 {
		t.Fatalf("runShell without testDevices.shell: %d %v", code, body)
	}
	if code, body := run(shell); code != 200 || !strings.Contains(fmt.Sprint(body), "p4") {
		t.Fatalf("runShell with testDevices.shell: %d %v", code, body)
	}
	// The message names the hub's own id; its details the id the client holds.
	local, _, _ := strings.Cut(id, "@")
	held := "lease " + local + " is held by key:1"
	for _, c := range []struct{ method, path, principal string }{
		{"GET", "/v1/devices/mock-2/screenshot", other},
		{"POST", "/v1/leases/" + id + "/renew", other},
		{"DELETE", "/v1/leases/" + id, other},
		{"POST", "/v1/leases/" + id + "/renew", manager},
	} {
		code, body := e.callLease(e.frontSocket(), c.method, c.path, c.principal, id, map[string]any{})
		details, _ := body["error"].(map[string]any)["details"].(map[string]any)
		if code != 403 || !strings.Contains(fmt.Sprint(body), held) || details["lease"] != id || details["holder"] != "key:1" {
			t.Fatalf("%s %s: %d %v", c.method, c.path, code, body)
		}
	}
	if code, body := e.call(e.frontSocket(), "DELETE", "/v1/leases/"+id, manager, nil); code != 200 {
		t.Fatalf("manager release: %d %v", code, body)
	}
}

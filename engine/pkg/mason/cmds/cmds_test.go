package cmds

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/config"
)

// runCmd runs one mason command line through the remote commands, with env.
func runCmd(env []string, argv ...string) (string, error) { return runCmdIn(env, "", argv...) }

// runCmdIn is runCmd with stdin.
func runCmdIn(env []string, stdin string, argv ...string) (string, error) {
	var out, errOut bytes.Buffer
	app := &cli.App{Name: "mason", Commands: Commands("1.2.2"), Reader: strings.NewReader(stdin), Writer: &out, ErrWriter: &errOut, ExitErrHandler: func(*cli.Context, error) {}}
	SetEnv(app, env)
	err := app.Run(append([]string{"mason"}, argv...))
	return out.String(), err
}

// exitCode is the code an error exits mason with.
func exitCode(err error) int {
	var ue *UsageError
	var ec cli.ExitCoder
	switch {
	case err == nil:
		return 0
	case errors.As(err, &ue):
		return 2
	case errors.As(err, &ec):
		return ec.ExitCode()
	}
	return 1
}

// apiServer is a master's API: it records what each request carried.
type apiServer struct {
	*httptest.Server
	pin  string
	last *http.Request
	body string
}

func newAPIServer(t *testing.T) *apiServer {
	t.Helper()
	s := &apiServer{}
	s.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.last = r
		b, _ := io.ReadAll(r.Body)
		s.body = string(b)
		switch r.URL.Path {
		case "/api/v2/keys":
			if r.Header.Get("Authorization") != "Bearer good" {
				w.WriteHeader(401)
				fmt.Fprint(w, `{"error":"Unauthorized"}`)
				return
			}
			fmt.Fprint(w, `[{"id":"k1"}]`)
		case "/api/v2/old":
			w.WriteHeader(426)
			fmt.Fprint(w, `{"error":"This mason CLI (1.2.2) is older than the oldest master 9.0.0 accepts (8.9.0). Run `+"`mason update`"+`.","oldest":"8.9.0","version":"9.0.0"}`)
		case "/api/v2/empty":
			w.WriteHeader(204)
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(s.Close)
	s.pin = client.PinOf(s.Certificate().RawSubjectPublicKeyInfo)
	return s
}

// controlNode is a local node's control socket answering status.
func controlNode(t *testing.T, status string) (dir string, commands *[]string) {
	t.Helper()
	d, err := os.MkdirTemp("/tmp", "mk")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(d) })
	d, _ = filepath.EvalSymlinks(d)
	l, err := net.Listen("unix", filepath.Join(d, "control.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.Close() })
	var seen []string
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(conn).ReadString('\n')
			seen = append(seen, withoutVersion(line))
			fmt.Fprintf(conn, `{"ok":true,"result":%s}`, status)
			conn.Close()
		}
	}()
	return d, &seen
}

// withoutVersion is a control request's line without the CLI's version,
// which every request ends with; one without it is marked.
func withoutVersion(line string) string {
	line = strings.TrimSpace(line)
	rest, ok := strings.CutSuffix(line, `,"version":"1.2.2"}`)
	if !ok {
		return "no CLI version: " + line
	}
	return rest + "}"
}

func TestAPIWithURL(t *testing.T) {
	s := newAPIServer(t)
	home := t.TempDir()
	keyFile := filepath.Join(home, "key")
	_ = os.WriteFile(keyFile, []byte("good\n"), 0o600)
	env := []string{"HOME=" + home}
	out, err := runCmd(env, "api", "get", "/api/v2/keys", "--url", s.URL, "--pin", s.pin, "--key-file", keyFile)
	if err != nil || out != `[{"id":"k1"}]`+"\n" || s.last.Method != "GET" {
		t.Fatalf("api = %q, %v", out, err)
	}
	if s.last.Header.Get(client.VersionHeader) != "1.2.2" || !strings.HasPrefix(s.last.UserAgent(), "mason-cli/1.2.2 (") {
		t.Errorf("headers %v", s.last.Header)
	}
	// The key from MASON_API_KEY; an error status prints the body and exits 1.
	out, err = runCmd(append(env, "MASON_API_KEY=bad"), "api", "DELETE", "/api/v2/keys", "--url", s.URL, "--pin", s.pin)
	if out != `{"error":"Unauthorized"}`+"\n" || exitCode(err) != 1 || s.last.Method != "DELETE" {
		t.Errorf("401 = %q, %v", out, err)
	}
	// An empty body prints HTTP <status>; --file is sent as JSON.
	body := filepath.Join(home, "b.json")
	_ = os.WriteFile(body, []byte(`{"a":1}`), 0o600)
	out, err = runCmd(append(env, "MASON_API_KEY=good"), "api", "--file", body, "PUT", "/api/v2/empty", "--url", s.URL, "--pin", s.pin)
	if err != nil || out != "HTTP 204\n" || s.body != `{"a":1}` || s.last.Header.Get("Content-Type") != "application/json" {
		t.Errorf("204 = %q, %v, body %q", out, err, s.body)
	}
	// 426: the server's message, exit 1.
	_, err = runCmd(append(env, "MASON_API_KEY=good"), "api", "GET", "/api/v2/old", "--url", s.URL, "--pin", s.pin)
	if exitCode(err) != 1 || !strings.Contains(err.Error(), "older than the oldest master 9.0.0 accepts (8.9.0). Run `mason update`.") {
		t.Errorf("426 = %v", err)
	}
	// A wrong pin names the origin.
	_, err = runCmd(append(env, "MASON_API_KEY=good"), "api", "GET", "/api/v2/keys", "--url", s.URL, "--pin", "sha256//"+strings.Repeat("A", 43)+"=")
	if err == nil || !strings.Contains(err.Error(), s.URL+": the server certificate does not match the pin") {
		t.Errorf("wrong pin = %v", err)
	}
	// A missing --file.
	if _, err := runCmd(append(env, "MASON_API_KEY=good"), "api", "PUT", "/api/v2/empty", "--url", s.URL, "--pin", s.pin, "--file", filepath.Join(home, "none")); err == nil {
		t.Error("a missing --file was sent")
	}
	// A bad pin.
	if _, err := runCmd(append(env, "MASON_API_KEY=good"), "api", "GET", "/api/v2/keys", "--url", s.URL, "--pin", "x"); err == nil {
		t.Error("a bad pin was used")
	}
}

func TestAPIWithTarget(t *testing.T) {
	s := newAPIServer(t)
	home := t.TempDir()
	path := filepath.Join(home, ".mason", "config.json")
	f := &config.File{Targets: map[string]config.Target{"scratch": {URL: s.URL, Pin: s.pin, Key: "good", KeyID: "k1"}}}
	if err := config.Save(path, f); err != nil {
		t.Fatal(err)
	}
	env := []string{"HOME=" + home, "MASON_API_KEY=bad"}
	out, err := runCmd(env, "api", "GET", "/api/v2/keys", "--target", "scratch")
	if err != nil || out != `[{"id":"k1"}]`+"\n" {
		t.Errorf("--target = %q, %v", out, err)
	}
	// Without --url or --target, the local node: never the builds default,
	// MASON_TARGET or MASON_URL, and the key stays MASON_API_KEY.
	f.Defaults.Builds = "scratch"
	_ = config.Save(path, f)
	for _, extra := range [][]string{nil, {"MASON_TARGET=scratch"}, {"MASON_URL=" + s.URL}} {
		_, err := runCmd(append(slices.Clone(env), extra...), "api", "GET", "/api/v2/keys")
		if err == nil || err.Error() != "No Mason node is running at "+filepath.Join(home, ".mason") {
			t.Errorf("%v: %v", extra, err)
		}
	}
	// --url wins over --data.
	if out, err := runCmd([]string{"HOME=" + home, "MASON_API_KEY=good"}, "api", "GET", "/api/v2/keys", "--url", s.URL, "--pin", s.pin, "--data", t.TempDir()); err != nil || out != `[{"id":"k1"}]`+"\n" {
		t.Errorf("--url with --data = %q, %v", out, err)
	}
	if _, err := runCmd(env, "api", "GET", "/api/v2/keys", "--target", "scratch/n1"); err == nil || !strings.Contains(err.Error(), "a node is only for test-device commands") {
		t.Errorf("node suffix = %v", err)
	}
	// A target saved without a key.
	f.Targets["nokey"] = config.Target{URL: s.URL}
	_ = config.Save(path, f)
	if _, err := runCmd(env, "api", "GET", "/api/v2/keys", "--target", "nokey"); !errors.Is(err, client.ErrNoKey) {
		t.Errorf("no key = %v", err)
	}
}

func TestAPIThroughTheLocalNode(t *testing.T) {
	s := newAPIServer(t)
	port := s.URL[strings.LastIndex(s.URL, ":")+1:]
	old := hostname
	t.Cleanup(func() { hostname = old })
	hostname = func() (string, error) { return "buildbox", nil }
	dir, seen := controlNode(t, fmt.Sprintf(`{"web":"https://buildbox:%s","pin":%q}`, port, s.pin))
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=good"}
	out, err := runCmd(env, "api", "GET", "/api/v2/keys", "--data", dir)
	if err != nil || out != `[{"id":"k1"}]`+"\n" || len(*seen) != 1 || (*seen)[0] != `{"command":"status","args":{}}` {
		t.Errorf("--data = %q, %v, %v", out, err, *seen)
	}
	// --pin replaces the node's.
	if _, err := runCmd(env, "api", "GET", "/api/v2/keys", "--data", dir, "--pin", "sha256//"+strings.Repeat("A", 43)+"="); err == nil || !strings.Contains(err.Error(), "does not match the pin") {
		t.Errorf("--pin = %v", err)
	}
	// The key is asked for before the node.
	if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "api", "GET", "/api/v2/keys", "--data", dir); !errors.Is(err, client.ErrNoKey) || len(*seen) != 2 {
		t.Errorf("no key = %v (%d requests)", err, len(*seen))
	}
	if _, err := runCmd(append(env, "x"), "api", "GET", "/api/v2/keys", "--data", dir, "--key-file", "/nonexistent"); err == nil {
		t.Error("a missing key file")
	}
	// No web listener.
	plain, _ := controlNode(t, `{"web":null}`)
	if _, err := runCmd(env, "api", "GET", "/api/v2/keys", "--data", plain); err == nil || err.Error() != "This node has no web listener" {
		t.Errorf("no web = %v", err)
	}
	// Not running.
	none := t.TempDir()
	if _, err := runCmd(env, "api", "GET", "/api/v2/keys", "--data", none); err == nil || err.Error() != "No Mason node is running at "+none {
		t.Errorf("not running = %v", err)
	}
	// The default: ~/.mason.
	home := t.TempDir()
	if _, err := runCmd([]string{"HOME=" + home, "MASON_API_KEY=good"}, "api", "GET", "/api/v2/keys"); err == nil || err.Error() != "No Mason node is running at "+filepath.Join(home, ".mason") {
		t.Errorf("~/.mason = %v", err)
	}
	// A web address that is not a URL.
	bad, _ := controlNode(t, `{"web":"::"}`)
	if _, err := runCmd(env, "api", "GET", "/api/v2/keys", "--data", bad); err == nil {
		t.Error("a bad web address")
	}
}

func TestAPIUsage(t *testing.T) {
	env := []string{"HOME=" + t.TempDir()}
	for _, argv := range [][]string{
		{"api"}, {"api", "GET"}, {"api", "PATCH", "/api/v2/x"}, {"api", "GET", "/v2/x"}, {"api", "GET", "/api/x", "extra"},
	} {
		_, err := runCmd(env, argv...)
		if exitCode(err) != 2 || err.Error() != "usage: "+apiUsage {
			t.Errorf("%v: %v", argv, err)
		}
	}
	for argv, want := range map[string]string{
		"api GET /api/x --bogus":             "Unknown option --bogus",
		"api GET /api/x --url":               "--url needs a value",
		"api GET /api/x --url --pin":         "--url needs a value",
		"api GET /api/x --url a --url b":     "--url may be given once",
		"api GET /api/x --target a --target": "--target needs a value",
	} {
		if _, err := runCmd(env, strings.Fields(argv)...); exitCode(err) != 2 || err.Error() != want {
			t.Errorf("%s: %v", argv, err)
		}
	}
	if _, err := runCmd(env, "api", "GET", "/api/x", "--url", "https://x"); err == nil || err.Error() != "Give an API key with --key-file or MASON_API_KEY" {
		t.Errorf("no key: %v", err)
	}
	out := captureStdout(t, func() {
		if _, err := runCmd(env, "api", "--help"); err != nil {
			t.Error(err)
		}
	})
	_ = out
}

// captureStdout runs f with os.Stdout captured: urfave's help writes there
// when the app's writer is not set on the help printer.
func captureStdout(t *testing.T, f func()) string {
	t.Helper()
	old := os.Stdout
	r, w, _ := os.Pipe()
	os.Stdout = w
	done := make(chan string)
	go func() { b, _ := io.ReadAll(r); done <- string(b) }()
	f()
	os.Stdout = old
	w.Close()
	return <-done
}

func TestLocalOrigin(t *testing.T) {
	for _, c := range [][3]string{
		{"https://buildbox:9400", "buildbox", "https://127.0.0.1:9400"},
		{"https://10.0.0.5:9400", "buildbox", "https://10.0.0.5:9400"},
		{"https://BuildBox:9400/x", "buildbox", "https://127.0.0.1:9400"},
		{"https://buildbox", "buildbox", "https://127.0.0.1"},
		// macOS host names keep their case.
		{"https://alexs-macbook.local:9400", "Alexs-MacBook.local", "https://127.0.0.1:9400"},
	} {
		if got, err := localOrigin(c[0], c[1]); err != nil || got != c[2] {
			t.Errorf("localOrigin(%s, %s) = %s, %v", c[0], c[1], got, err)
		}
	}
}

func TestTargetsAndLogout(t *testing.T) {
	home := t.TempDir()
	env := []string{"HOME=" + home}
	path := filepath.Join(home, ".mason", "config.json")
	if out, err := runCmd(env, "targets"); err != nil || out != "No targets. Sign in with mason login <origin>.\n" {
		t.Errorf("empty = %q, %v", out, err)
	}
	if _, err := runCmd(env, "logout"); err == nil || err.Error() != "there are no targets" {
		t.Errorf("logout of nothing = %v", err)
	}
	f := &config.File{
		Defaults: config.Defaults{Test: "cedar", Builds: "maple"},
		Targets: map[string]config.Target{
			"maple": {URL: "https://master.example.com:9300", Key: "mason_v1_secret.maple", KeyID: "kj", Node: "master"},
			"cedar": {URL: "https://host.example.com:9300", Key: "mason_v1_secret.cedar", KeyID: "kb", Node: "host"},
			"viaH":  {URL: "https://h:9300", Key: "mason_v1_secret.h", KeyID: "kh", Node: "host"},
		},
	}
	if err := config.Save(path, f); err != nil {
		t.Fatal(err)
	}
	out, err := runCmd(env, "targets", "list")
	want := "cedar  https://host.example.com:9300  host  default for test\nmaple  https://master.example.com:9300  master  default for builds\nviaH  https://h:9300  host\n"
	if err != nil || out != want || strings.Contains(out, "secret") {
		t.Errorf("list = %q, %v", out, err)
	}
	if out, err := runCmd(env, "targets", "default", "viaH", "test"); err != nil || out != "viaH is the default for test\n" {
		t.Errorf("default = %q, %v", out, err)
	}
	if out, err := runCmd(env, "targets", "default", "cedar"); err != nil || out != "cedar is the default for test, builds\n" {
		t.Errorf("default both = %q, %v", out, err)
	}
	for argv, want := range map[string]string{
		"targets default nope":              `no target "nope"; the targets are cedar, maple, viaH`,
		"targets default cedar deploy":      `usage: ` + targetsUsage + `: a default is test or builds, not "deploy"`,
		"targets frob":                      "usage: " + targetsUsage,
		"targets list --json":               "Unknown option --json",
		"targets remove nope":               `no target "nope"; the targets are cedar, maple, viaH`,
		"logout a b":                        "usage: " + logoutUsage,
		"logout":                            "usage: " + logoutUsage + ": name one of cedar, maple, viaH",
		"logout --x":                        "Unknown option --x",
		"login":                             "usage: " + loginUsage,
		"login https://a --name a --name b": "--name may be given once",
		"login https://a --bogus":           "Unknown option --bogus",
	} {
		if _, err := runCmd(env, strings.Fields(argv)...); err == nil || err.Error() != want {
			t.Errorf("%s: %v, want %q", argv, err, want)
		}
	}
	if out, err := runCmd(env, "targets", "remove", "maple"); err != nil || out != "Removed maple. Its key kj still works until it is revoked on https://master.example.com:9300.\n" {
		t.Errorf("remove = %q, %v", out, err)
	}
	if out, err := runCmd(env, "logout", "viaH"); err != nil || !strings.HasPrefix(out, "Removed viaH. Its key kh") {
		t.Errorf("logout viaH = %q, %v", out, err)
	}
	// One left: logout with no name takes it.
	if out, err := runCmd(env, "logout"); err != nil || !strings.HasPrefix(out, "Removed cedar.") {
		t.Errorf("logout = %q, %v", out, err)
	}
	if _, err := runCmd(env, "targets", "remove", "cedar"); err == nil || err.Error() != `no target "cedar": there are no targets` {
		t.Errorf("remove from none = %v", err)
	}
	got, _ := config.Load(path)
	if len(got.Targets) != 0 || got.Defaults != (config.Defaults{}) {
		t.Errorf("left %+v", got)
	}
	// A config.json mason refuses.
	_ = os.Chmod(path, 0o644)
	for _, argv := range []string{"targets", "logout", "targets default x"} {
		if _, err := runCmd(env, strings.Fields(argv)...); err == nil || !strings.Contains(err.Error(), "readable by others") {
			t.Errorf("%s: %v", argv, err)
		}
	}
	_ = os.Chmod(path, 0o600)
	// A config.json that cannot be replaced.
	_ = config.Save(path, f)
	dir := filepath.Dir(path)
	_ = os.Chmod(dir, 0o500)
	t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
	if os.Getuid() != 0 {
		for _, argv := range []string{"targets default cedar", "logout cedar"} {
			if _, err := runCmd(env, strings.Fields(argv)...); err == nil {
				t.Errorf("%s saved in a read-only directory", argv)
			}
		}
	}
}

func TestLoginCommand(t *testing.T) {
	// A master's sign-in, approved at once.
	mux := http.NewServeMux()
	s := httptest.NewTLSServer(mux)
	t.Cleanup(s.Close)
	mux.HandleFunc("/api/v2/node", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"role":"master","version":"1.2.2","cli":{"oldest":"1.2.2"}}`)
	})
	mux.HandleFunc("/api/v2/cli/login", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, `{"deviceCode":"d","userCode":"WXYZ-2345","verificationUriComplete":"%s/cli/login?code=WXYZ-2345","expiresIn":600,"interval":5}`, s.URL)
	})
	mux.HandleFunc("/api/v2/cli/login/token", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"token":"mason_v1_k.s","key":{"id":"k","name":"n","role":"admin"},"account":"paul"}`)
	})
	pin := client.PinOf(s.Certificate().RawSubjectPublicKeyInfo)
	var opened []string
	var slept []time.Duration
	old := loginHooks
	t.Cleanup(func() { loginHooks = old })
	loginHooks.open = func(u string) error { opened = append(opened, u); return nil }
	loginHooks.desktop = func() bool { return true }
	loginHooks.sleep = func(d time.Duration) { slept = append(slept, d) }
	home := t.TempDir()
	out, err := runCmd([]string{"HOME=" + home}, "login", s.URL, "--pin", pin, "--name", "scratch", "--no-browser", "--default", "test")
	if err != nil || !strings.HasSuffix(out, "Signed in to scratch as paul (admin key k)\n") || len(opened) != 0 || len(slept) != 1 {
		t.Fatalf("login = %q, %v (opened %v)", out, err, opened)
	}
	got, _ := config.Load(filepath.Join(home, ".mason", "config.json"))
	if got.Targets["scratch"].Key != "mason_v1_k.s" || got.Defaults.Builds != "scratch" || got.Defaults.Test != "scratch" {
		t.Errorf("stored %+v", got)
	}
	// MASON_CONFIG names the file; the browser opens.
	alt := filepath.Join(t.TempDir(), "alt.json")
	if _, err := runCmd([]string{"HOME=" + home, "MASON_CONFIG=" + alt}, "login", s.URL, "--pin", pin); err != nil || len(opened) != 1 {
		t.Errorf("MASON_CONFIG login: %v, opened %v", err, opened)
	}
	if got, _ := config.Load(alt); got.Targets["127.0.0.1"].KeyID != "k" {
		t.Errorf("alt = %+v", got)
	}
}

func TestEnvOfReadsTheHome(t *testing.T) {
	app := &cli.App{}
	c := cli.NewContext(app, nil, nil)
	if e := envOf(c, "v"); e.Home == "" || e.Getenv("HOME") != "" || e.Version != "v" {
		t.Errorf("envOf without SetEnv = %+v", e)
	}
	SetEnv(app, []string{"A=1", "A=2", "B"})
	if e := envOf(c, "v"); e.Getenv("A") != "2" || e.Getenv("B") != "" {
		t.Error("envOf reads the last value")
	}
}

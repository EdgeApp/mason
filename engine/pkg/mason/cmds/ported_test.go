package cmds

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// goldenCase is one recorded command (scripts/record-cli-goldens.ts): its
// argv, the control request lib/cli.js sent and the result it read, and
// the HTTPS exchanges of the same request.
type goldenCase struct {
	Argv     []string          `json:"argv"`
	APIArgv  []string          `json:"apiArgv"`
	Files    map[string]string `json:"files"`
	APIFiles map[string]string `json:"apiFiles"`
	Stdin    string            `json:"stdin"`
	Exit     int               `json:"exit"`
	Control  struct {
		Request json.RawMessage `json:"request"`
		Result  json.RawMessage `json:"result"`
		// Error is the control socket's refusal, in place of a result.
		Error string `json:"error"`
	} `json:"control"`
	API []exchange `json:"api"`
}

// exchange is one recorded HTTPS request and its answer.
type exchange struct {
	Method string          `json:"method"`
	Path   string          `json:"path"`
	Body   json.RawMessage `json:"body"`
	Status int             `json:"status"`
	Answer json.RawMessage `json:"answer"`
}

func jsonEqual(t *testing.T, a, b []byte) bool {
	t.Helper()
	var x, y any
	if err := json.Unmarshal(a, &x); err != nil {
		t.Fatalf("not JSON %q: %v", a, err)
	}
	if err := json.Unmarshal(b, &y); err != nil {
		t.Fatalf("not JSON %q: %v", b, err)
	}
	return reflect.DeepEqual(x, y)
}

// fakeControl is a node's control socket answering every request with
// reply, recording each request line.
type fakeControl struct {
	dir   string
	mu    sync.Mutex
	lines []string
}

func newFakeControl(t *testing.T, reply string) *fakeControl {
	t.Helper()
	d, err := os.MkdirTemp("/tmp", "mfc")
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
	f := &fakeControl{dir: d}
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			line, _ := bufio.NewReader(conn).ReadString('\n')
			f.mu.Lock()
			f.lines = append(f.lines, strings.TrimSpace(line))
			f.mu.Unlock()
			fmt.Fprint(conn, reply)
			conn.Close()
		}
	}()
	return f
}

func (f *fakeControl) requests() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.lines)
}

// fakeAPI is a master's /api/v2 answering the exchanges in order, and
// failing the test on any request it does not expect.
type fakeAPI struct {
	*httptest.Server
	pin  string
	mu   sync.Mutex
	next int
	errs []string
}

func newFakeAPI(t *testing.T, exchanges []exchange) *fakeAPI {
	t.Helper()
	f := &fakeAPI{}
	f.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		body, _ := io.ReadAll(r.Body)
		if f.next >= len(exchanges) {
			f.errs = append(f.errs, fmt.Sprintf("unexpected %s %s", r.Method, r.URL.RequestURI()))
			w.WriteHeader(500)
			return
		}
		e := exchanges[f.next]
		f.next++
		if r.Method != e.Method || r.URL.RequestURI() != e.Path {
			f.errs = append(f.errs, fmt.Sprintf("request %d: %s %s, want %s %s", f.next, r.Method, r.URL.RequestURI(), e.Method, e.Path))
		}
		if len(e.Body) != 0 && !jsonEqual(t, body, e.Body) {
			f.errs = append(f.errs, fmt.Sprintf("request %d body %s, want %s", f.next, body, e.Body))
		}
		if r.Header.Get("Authorization") != "Bearer test-key" || r.Header.Get(client.VersionHeader) != "1.2.2" {
			f.errs = append(f.errs, fmt.Sprintf("request %d headers %v", f.next, r.Header))
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(e.Status)
		_, _ = w.Write(e.Answer)
	}))
	t.Cleanup(f.Close)
	f.pin = client.PinOf(f.Certificate().RawSubjectPublicKeyInfo)
	t.Cleanup(func() {
		f.mu.Lock()
		defer f.mu.Unlock()
		for _, e := range f.errs {
			t.Error(e)
		}
		if f.next != len(exchanges) {
			t.Errorf("%d of %d requests sent", f.next, len(exchanges))
		}
	})
	return f
}

// inDir runs f in a fresh working directory holding files.
func inDir(t *testing.T, files map[string]string, f func(dir string)) {
	t.Helper()
	dir := t.TempDir()
	for name, text := range files {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	t.Chdir(dir)
	f(dir)
}

// checkOut checks the file a command's --out names: owner-only, holding
// the token of the answer.
func checkOut(t *testing.T, dir string, argv []string, answer json.RawMessage) {
	t.Helper()
	i := slices.Index(argv, "--out")
	if i < 0 {
		return
	}
	var key struct{ Token string }
	_ = json.Unmarshal(answer, &key)
	path := filepath.Join(dir, argv[i+1])
	data, err := os.ReadFile(path)
	if err != nil || string(data) != key.Token+"\n" {
		t.Errorf("%s = %q, %v; want the token", path, data, err)
	}
	if st, err := os.Stat(path); err != nil || st.Mode().Perm() != 0o600 {
		t.Errorf("%s mode %v, %v", path, st.Mode(), err)
	}
}

// TestPortedCommandsMatchLibCli drives every recorded command twice, over
// a fake control socket answering the recorded control result and over a
// fake API answering the recorded /api/v2 bodies, and checks each output
// against lib/cli.js's.
func TestPortedCommandsMatchLibCli(t *testing.T) {
	files, err := filepath.Glob("testdata/*.json")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, f := range files {
		if !strings.HasSuffix(f, ".api.json") {
			names = append(names, strings.TrimSuffix(filepath.Base(f), ".json"))
		}
	}
	for _, want := range []string{"runs-list", "runs-list-json", "runs-list-project", "runs-list-workflow", "runs-list-branch",
		"runs-list-status", "runs-list-all", "runs-cleanup", "keys-list", "keys-list-json", "keys-create", "keys-revoke",
		"keys-create-permissions", "keys-list-permissions", "keys-list-permissions-json",
		"projects-list", "projects-list-json", "projects-get", "projects-set", "projects-remove",
		"nodes-list", "nodes-list-json", "nodes-list-none", "nodes-add", "nodes-set", "nodes-set-json", "nodes-remove",
		"settings-get", "settings-get-backup", "settings-set", "people-list", "people-add", "people-set", "people-remove",
		"groups-list", "groups-add", "groups-set", "groups-remove",
		"cloud-accounts-list", "cloud-accounts-list-json", "cloud-accounts-list-checked", "cloud-accounts-add", "cloud-accounts-remove",
		"cloud-accounts-check-digitalocean", "cloud-accounts-check-nomac", "cloud-accounts-check-refused",
		"cloud-accounts-add-aws", "cloud-accounts-list-aws", "cloud-accounts-check-aws",
		"cloud-hosts-list", "cloud-hosts-list-json", "cloud-hosts-list-made", "cloud-hosts-add", "cloud-hosts-reconcile",
		"cloud-hosts-reconcile-error", "cloud-hosts-remove",
		"cloud-nodes-list", "cloud-nodes-list-json", "cloud-nodes-list-made", "cloud-nodes-add", "cloud-nodes-reconcile",
		"cloud-nodes-reconcile-error", "cloud-nodes-remove",
		"releases-list", "releases-list-json", "releases-list-stored", "releases-list-stored-json", "releases-add", "releases-fetch",
		"releases-current", "releases-current-set", "apple-status", "apple-status-json", "apple-status-signed-in",
		"apple-status-signed-in-json", "apple-sign-out", "cluster-check", "cluster-check-json", "cluster-check-updating",
		"cluster-check-green", "cluster-check-none", "cluster-mesh", "cluster-mesh-json", "cluster-mesh-unbacked",
		"nodes-mesh-name-preview", "nodes-mesh-name-yes", "nodes-mesh-name-json", "nodes-mesh-name-taken", "recover", "host-trust-root",
		"backup", "backup-unchanged", "backup-failed", "backup-failed-unknown"} {
		if !slices.Contains(names, want) {
			t.Errorf("no recorded case %s", want)
		}
	}
	for _, name := range names {
		t.Run(name, func(t *testing.T) {
			var c goldenCase
			data, err := os.ReadFile(filepath.Join("testdata", name+".json"))
			if err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal(data, &c); err != nil {
				t.Fatal(err)
			}
			golden, err := os.ReadFile(filepath.Join("testdata", name+".golden"))
			if err != nil {
				t.Fatal(err)
			}
			apiGolden, err := os.ReadFile(filepath.Join("testdata", name+".api.golden"))
			if err != nil {
				apiGolden = golden
			}
			home := t.TempDir()
			env := []string{"HOME=" + home}

			// Over the control socket.
			result := c.Control.Result
			if len(result) == 0 {
				result = json.RawMessage("null")
			}
			reply := fmt.Sprintf(`{"ok":true,"result":%s}`, result)
			if c.Control.Error != "" {
				message, _ := json.Marshal(c.Control.Error)
				reply = fmt.Sprintf(`{"ok":false,"error":%s}`, message)
			}
			ctl := newFakeControl(t, reply)
			inDir(t, c.Files, func(dir string) {
				out, err := runCmdIn(env, c.Stdin, append(slices.Clone(c.Argv), "--data", ctl.dir)...)
				if exitCode(err) != c.Exit || out != string(golden) {
					t.Errorf("control: %q, %v\nwant %q, exit %d", out, err, golden, c.Exit)
				}
				reqs := ctl.requests()
				if len(reqs) != 1 || !jsonEqual(t, []byte(reqs[0]), c.Control.Request) {
					t.Errorf("control requests %q, want %s", reqs, c.Control.Request)
				}
				checkOut(t, dir, c.Argv, c.Control.Result)
			})

			// Over HTTPS.
			if c.API == nil {
				return
			}
			argv := c.APIArgv
			if argv == nil {
				argv = c.Argv
			}
			files := c.APIFiles
			if files == nil {
				files = c.Files
			}
			api := newFakeAPI(t, c.API)
			inDir(t, files, func(dir string) {
				out, err := runCmdIn(append(env, "MASON_API_KEY=test-key"), c.Stdin, append(slices.Clone(argv), "--url", api.URL, "--pin", api.pin)...)
				if exitCode(err) != c.Exit || out != string(apiGolden) {
					t.Errorf("https: %q, %v\nwant %q, exit %d", out, err, apiGolden, c.Exit)
				}
				checkOut(t, dir, argv, c.API[len(c.API)-1].Answer)
			})
		})
	}
}

// TestPortedCommandsThroughATarget reaches the API through a config.json
// target, as mason login stores it.
func TestPortedCommandsThroughATarget(t *testing.T) {
	var c goldenCase
	data, _ := os.ReadFile("testdata/runs-list.json")
	if err := json.Unmarshal(data, &c); err != nil {
		t.Fatal(err)
	}
	golden, _ := os.ReadFile("testdata/runs-list.golden")
	api := newFakeAPI(t, c.API)
	home := t.TempDir()
	writeTarget(t, home, "scratch", api.URL, api.pin, "test-key")
	out, err := runCmd([]string{"HOME=" + home}, "runs", "list", "--target", "scratch")
	if err != nil || out != string(golden) {
		t.Errorf("runs list --target = %q, %v", out, err)
	}
}

func writeTarget(t *testing.T, home, name, url, pin, key string) {
	t.Helper()
	dir := filepath.Join(home, ".mason")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	doc := fmt.Sprintf(`{"version":1,"defaults":{"test":%q,"builds":%q},"targets":{%q:{"url":%q,"pin":%q,"key":%q,"keyId":"k1","node":"master"}}}`,
		name, name, name, url, pin, key)
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestRunsCleanupIsControlOnly(t *testing.T) {
	home := t.TempDir()
	api := newFakeAPI(t, nil)
	writeTarget(t, home, "scratch", api.URL, api.pin, "test-key")
	env := []string{"HOME=" + home}
	for _, argv := range [][]string{
		{"runs", "cleanup", "--target", "scratch"},
		{"runs", "cleanup", "--url", api.URL, "--key-file", "k"},
	} {
		_, err := runCmd(env, argv...)
		if exitCode(err) != 2 || !strings.Contains(err.Error(), "runs on the master") {
			t.Errorf("%v: %v", argv, err)
		}
	}
	for _, e := range []string{"MASON_TARGET=scratch", "MASON_URL=" + api.URL} {
		if _, err := runCmd(append(env, e), "runs", "cleanup"); exitCode(err) != 2 {
			t.Errorf("%s: %v", e, err)
		}
	}
	// The default builds target does not take it off the master: with no
	// --data, it is ~/.mason's socket.
	_, err := runCmd(env, "runs", "cleanup")
	var nr *client.NotRunning
	if !errorsAs(err, &nr) || nr.Dir != filepath.Join(home, ".mason") {
		t.Errorf("runs cleanup = %v", err)
	}
}

func TestPortedUsage(t *testing.T) {
	ctl := newFakeControl(t, `{"ok":true,"result":null}`)
	env := []string{"HOME=" + t.TempDir()}
	for _, argv := range [][]string{
		{"runs"}, {"runs", "frob"}, {"runs", "list", "extra"}, {"runs", "list", "--bogus"}, {"runs", "list", "--status", "a", "--status", "b"},
		{"keys"}, {"keys", "create", "--role", "developer"}, {"keys", "create", "--out", "x"}, {"keys", "revoke"}, {"keys", "list", "x"},
		{"keys", "create", "--role", "a", "--out", "x", "--out", "y"},
		{"keys", "create", "--role", "developer", "--permissions", "", "--out", "x"},
		{"keys", "create", "--role", "developer", "--permissions", "testDevices.read,", "--out", "x"},
		{"keys", "create", "--role", "developer", "--permissions", "--out", "x"},
		{"projects"}, {"projects", "get"}, {"projects", "set", "s"}, {"projects", "remove"}, {"projects", "frob", "s"}, {"projects", "set", "s", "--file", "a", "--file", "b"},
		{"builds"}, {"builds", "get"}, {"builds", "download"}, {"builds", "frob"}, {"builds", "list", "--run", "a", "--run", "b"},
		{"builds", "download", "1", "--out", "a", "--out", "b"},
	} {
		_, err := runCmd(env, append(argv, "--data", ctl.dir)...)
		if exitCode(err) != 2 {
			t.Errorf("%v: %v, want a usage error", argv, err)
		}
	}
	if n := len(ctl.requests()); n != 0 {
		t.Errorf("%d control requests", n)
	}
	// --help shows the command's help.
	if out, err := runCmd(env, "keys", "--help"); err != nil || !strings.Contains(out, "mason keys create --role") {
		t.Errorf("keys --help = %q, %v", out, err)
	}
}

// TestKeysCreatePermissionsRepeat merges repeated --permissions flags into
// one list, in the order given.
func TestKeysCreatePermissionsRepeat(t *testing.T) {
	ctl := newFakeControl(t, `{"ok":true,"result":{"id":"k","role":"developer","name":"n","token":"mason_v1_k.t"}}`)
	env := []string{"HOME=" + t.TempDir()}
	inDir(t, nil, func(dir string) {
		if _, err := runCmd(env, "keys", "create", "--role", "developer", "--permissions", "testDevices.read",
			"--permissions", "testDevices.lease, keys.create", "--out", "k.key", "--data", ctl.dir); err != nil {
			t.Fatal(err)
		}
	})
	reqs := ctl.requests()
	want := `{"command":"keys.create","args":{"role":"developer","projects":[],"branches":[],"permissions":["testDevices.read","testDevices.lease","keys.create"]}}`
	if len(reqs) != 1 || !jsonEqual(t, []byte(reqs[0]), []byte(want)) {
		t.Errorf("requests %q, want %s", reqs, want)
	}
}

func TestKeysCreateRefusesAnExistingFile(t *testing.T) {
	ctl := newFakeControl(t, `{"ok":true,"result":{"id":"k","role":"developer","name":"n","token":"t"}}`)
	env := []string{"HOME=" + t.TempDir()}
	inDir(t, map[string]string{"taken": "old"}, func(dir string) {
		_, err := runCmd(env, "keys", "create", "--role", "developer", "--out", "taken", "--data", ctl.dir)
		if err == nil || err.Error() != "taken already exists" || len(ctl.requests()) != 0 {
			t.Errorf("existing --out: %v", err)
		}
		if b, _ := os.ReadFile("taken"); string(b) != "old" {
			t.Errorf("taken = %q", b)
		}
		// A file that appears while the key is made is not overwritten.
		if err := writeNew("taken", []byte("x")); err == nil || !strings.Contains(err.Error(), "already exists") {
			t.Errorf("writeNew = %v", err)
		}
		if err := writeNew(filepath.Join(dir, "no", "such"), []byte("x")); err == nil {
			t.Error("writeNew into a missing directory")
		}
	})
	// An answer with no token writes nothing.
	empty := newFakeControl(t, `{"ok":true,"result":{"id":"k"}}`)
	inDir(t, nil, func(string) {
		_, err := runCmd(env, "keys", "create", "--role", "developer", "--out", "k.key", "--data", empty.dir)
		if err == nil || !strings.Contains(err.Error(), "no token") {
			t.Errorf("no token: %v", err)
		}
		if _, err := os.Stat("k.key"); err == nil {
			t.Error("k.key written")
		}
	})
}

func TestProjectsSet(t *testing.T) {
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	t.Run("secrets are refused", func(t *testing.T) {
		api := newFakeAPI(t, nil)
		inDir(t, map[string]string{"p.json": `{"secrets":[{"name":"A"}]}`}, func(string) {
			_, err := runCmd(env, "projects", "set", "p", "--file", "p.json", "--url", api.URL, "--pin", api.pin)
			if err == nil || !strings.HasPrefix(err.Error(), "Set secrets one variant at a time") {
				t.Errorf("secrets: %v", err)
			}
		})
	})
	t.Run("fields only", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{
			{Method: "PUT", Path: "/api/v2/projects/p", Body: json.RawMessage(`{"name":"P"}`), Status: 200, Answer: json.RawMessage(`{}`)},
			{Method: "GET", Path: "/api/v2/projects/p", Status: 200, Answer: json.RawMessage(`{"slug":"p","apps":[]}`)},
		})
		inDir(t, map[string]string{"p.json": `{"name":"P","apps":null,"secrets":null}`}, func(string) {
			out, err := runCmd(env, "projects", "set", "p", "--file", "p.json", "--url", api.URL, "--pin", api.pin)
			if err != nil || out != "{\n  \"slug\": \"p\",\n  \"apps\": []\n}\n" {
				t.Errorf("set = %q, %v", out, err)
			}
		})
	})
	t.Run("not an object", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{
			{Method: "PUT", Path: "/api/v2/projects/p", Body: json.RawMessage(`[1]`), Status: 400, Answer: json.RawMessage(`{"error":"Expected an object"}`)},
		})
		inDir(t, map[string]string{"p.json": `[1]`}, func(string) {
			_, err := runCmd(env, "projects", "set", "p", "--file", "p.json", "--url", api.URL, "--pin", api.pin)
			if err == nil || err.Error() != "HTTP 400: Expected an object" || exitCode(err) != 1 {
				t.Errorf("array: %v", err)
			}
		})
	})
	t.Run("apps that are not a list", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{
			{Method: "PUT", Path: "/api/v2/projects/p", Status: 200, Answer: json.RawMessage(`{}`)},
		})
		inDir(t, map[string]string{"p.json": `{"apps":{}}`}, func(string) {
			_, err := runCmd(env, "projects", "set", "p", "--file", "p.json", "--url", api.URL, "--pin", api.pin)
			if err == nil || err.Error() != "apps is a list of apps" {
				t.Errorf("apps: %v", err)
			}
		})
	})
	t.Run("a failing app or rules", func(t *testing.T) {
		for _, failing := range []string{"apps", "rules"} {
			ex := []exchange{{Method: "PUT", Path: "/api/v2/projects/p", Status: 200, Answer: json.RawMessage(`{}`)}}
			if failing == "apps" {
				ex = append(ex, exchange{Method: "POST", Path: "/api/v2/projects/p/apps", Status: 409, Answer: json.RawMessage(`{"error":"taken"}`)})
			} else {
				ex = append(ex, exchange{Method: "POST", Path: "/api/v2/projects/p/apps", Status: 201, Answer: json.RawMessage(`{}`)},
					exchange{Method: "PUT", Path: "/api/v2/projects/p/rules", Status: 400, Answer: json.RawMessage(`{"error":"bad rules"}`)})
			}
			api := newFakeAPI(t, ex)
			inDir(t, map[string]string{"p.json": `{"apps":[{}],"rules":[]}`}, func(string) {
				if _, err := runCmd(env, "projects", "set", "p", "--file", "p.json", "--url", api.URL, "--pin", api.pin); err == nil {
					t.Errorf("%s: no error", failing)
				}
			})
		}
	})
	t.Run("the file", func(t *testing.T) {
		ctl := newFakeControl(t, `{"ok":true,"result":null}`)
		inDir(t, map[string]string{"bad.json": `{`}, func(string) {
			if _, err := runCmd(env, "projects", "set", "p", "--file", "bad.json", "--data", ctl.dir); err == nil || !strings.Contains(err.Error(), "not JSON") {
				t.Errorf("bad JSON: %v", err)
			}
			if _, err := runCmd(env, "projects", "set", "p", "--file", "missing.json", "--data", ctl.dir); err == nil {
				t.Error("missing file")
			}
		})
		if n := len(ctl.requests()); n != 0 {
			t.Errorf("%d requests", n)
		}
	})
}

// TestPortedErrors: a node's refusal over either transport, and answers
// that are not the shape expected.
func TestPortedErrors(t *testing.T) {
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	refusing := newFakeControl(t, `{"ok":false,"error":"No such key"}`)
	if _, err := runCmd(env, "keys", "revoke", "k", "--data", refusing.dir); err == nil || err.Error() != "No such key" || exitCode(err) != 1 {
		t.Errorf("control refusal: %v", err)
	}
	api := newFakeAPI(t, []exchange{{Method: "DELETE", Path: "/api/v2/keys/k", Status: 404, Answer: json.RawMessage(`{"error":"No such key"}`)}})
	if _, err := runCmd(env, "keys", "revoke", "k", "--url", api.URL, "--pin", api.pin); err == nil || err.Error() != "HTTP 404: No such key" {
		t.Errorf("https refusal: %v", err)
	}
	old := newFakeAPI(t, []exchange{{Method: "GET", Path: "/api/v2/projects", Status: 426, Answer: json.RawMessage(`{"error":"Too old. Run ` + "`mason update`" + `.","oldest":"9.0.0","version":"9.1.0"}`)}})
	if _, err := runCmd(env, "projects", "list", "--url", old.URL, "--pin", old.pin); exitCode(err) != 1 || !strings.Contains(err.Error(), "Too old") {
		t.Errorf("426: %v", err)
	}
	notList := newFakeControl(t, `{"ok":true,"result":{}}`)
	for _, argv := range [][]string{{"runs", "list"}, {"keys", "list"}, {"projects", "list"}} {
		if _, err := runCmd(env, append(argv, "--data", notList.dir)...); err == nil || !strings.Contains(err.Error(), "is not a list") {
			t.Errorf("%v: %v", argv, err)
		}
	}
	// No key for an origin; a target that is not there.
	if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "keys", "list", "--url", api.URL); err == nil || err != client.ErrNoKey {
		t.Errorf("no key: %v", err)
	}
	if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "projects", "get", "x", "--target", "nope"); err == nil || !strings.Contains(err.Error(), "no target") {
		t.Errorf("unknown target: %v", err)
	}
	// Each transport's failures, for every command.
	gone := filepath.Join(t.TempDir(), "gone")
	for _, argv := range [][]string{{"runs", "list"}, {"runs", "cleanup"}, {"keys", "list"}, {"keys", "revoke", "k"},
		{"keys", "create", "--role", "r", "--out", filepath.Join(t.TempDir(), "k")}, {"projects", "list"}, {"projects", "get", "p"},
		{"projects", "remove", "p"}} {
		var nr *client.NotRunning
		if _, err := runCmd(env, append(argv, "--data", gone)...); !errorsAs(err, &nr) {
			t.Errorf("%v not running: %v", argv, err)
		}
		if argv[1] == "cleanup" {
			continue
		}
		if _, err := runCmd(env, append(argv, "--url", "https://127.0.0.1:1", "--pin", api.pin, "--target", "x", "--target", "y")...); exitCode(err) != 2 {
			t.Errorf("%v twice: %v", argv, err)
		}
		if _, err := runCmd(env, append(argv, "--url", "ftp://x")...); err == nil {
			t.Errorf("%v ftp: no error", argv)
		}
	}
	inDir(t, map[string]string{"p.json": `{}`}, func(string) {
		if _, err := runCmd(env, "projects", "set", "p", "--file", "p.json", "--url", "ftp://x"); err == nil {
			t.Error("set ftp: no error")
		}
		if _, err := runCmd(env, "projects", "set", "p", "--file", "p.json", "--target", "x", "--target", "y"); exitCode(err) != 2 {
			t.Errorf("set twice: %v", err)
		}
	})
}

func TestPrintHelpers(t *testing.T) {
	for v, want := range map[string]bool{"": false, "null": false, "false": false, "0": false, "-0": false, "0.0": false, `""`: false,
		"true": true, "1": true, `"x"`: true, "[]": true, "{}": true} {
		if truthy(json.RawMessage(v)) != want {
			t.Errorf("truthy(%s) != %v", v, want)
		}
	}
	if text(nil) != "undefined" || text(json.RawMessage(`"a"`)) != "a" || text(json.RawMessage("12")) != "12" {
		t.Error("text")
	}
	var b bytes.Buffer
	if err := printIndented(&b, nil); err != nil || b.String() != "null\n" {
		t.Errorf("printIndented(nil) = %q, %v", b.String(), err)
	}
	if err := printCompact(&b, json.RawMessage("{")); err == nil {
		t.Error("printCompact of broken JSON")
	}
	if err := printIndented(&b, json.RawMessage("{")); err == nil {
		t.Error("printIndented of broken JSON")
	}
}

func errorsAs(err error, target any) bool { return errors.As(err, target) }

// Over HTTPS the backup area and the node list carry what the web app
// shows; each command prints only what the control socket answers, in the
// order the node wrote it.
func TestHTTPSAnswersPrintTheControlShape(t *testing.T) {
	var out bytes.Buffer
	view := raw(`{"repository":"git@h:o/r.git","branch":"main","configured":true,"backedUp":true,` +
		`"lastSuccess":{"at":1,"commit":"c","kind":"daily"},"nextAt":2,"lastFailure":{"at":0,"error":"x"},` +
		`"lastUnchanged":{"at":1,"commit":"c"},"auth":"deployKey","backupKey":"k","keyConfirmed":false,"debounceSeconds":120}`)
	if err := printSetting(Env{Stdout: &out}, "backup", view); err != nil {
		t.Fatal(err)
	}
	if want := "{\n  \"repository\": \"git@h:o/r.git\",\n  \"branch\": \"main\",\n  \"auth\": \"deployKey\",\n  \"debounceSeconds\": 120\n}\n"; out.String() != want {
		t.Errorf("backup: %q", out.String())
	}
	out.Reset()
	if err := printSetting(Env{Stdout: &out}, "host", raw(`{"configured":1}`)); err != nil || out.String() != "{\n  \"configured\": 1\n}\n" {
		t.Errorf("host: %q, %v", out.String(), err)
	}
	nodes := raw(`[{"id":1,"name":"a<&>é","status":"idle","checklist":[],"connected":true,"inventory":{"os":"macos"},"stage":"r s"},{"id":2}]`)
	got, err := keepEach(nodes, func(k string) bool { return slices.Contains(nodeRecordKeys, k) })
	if err != nil || string(got) != `[{"id":1,"name":"a<&>é","connected":true},{"id":2}]` {
		t.Errorf("nodes: %s, %v", got, err)
	}
	for _, notObject := range []string{`null`, `[]`, `"x"`, `3`} {
		if got, err := keepEach(raw(notObject), func(string) bool { return false }); err != nil || string(got) != notObject {
			t.Errorf("keepEach(%s) = %s, %v", notObject, got, err)
		}
		if got, err := keepKeys(raw(notObject), func(string) bool { return false }); err != nil || string(got) != notObject {
			t.Errorf("keepKeys(%s) = %s, %v", notObject, got, err)
		}
	}
	if _, err := keepKeys(raw(`{"a":`), func(string) bool { return true }); err == nil {
		t.Error("keepKeys took a truncated object")
	}
}

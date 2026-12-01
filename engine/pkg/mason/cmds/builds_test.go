package cmds

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// recordedBuilds is builds.api.json: the builds list and one build as a
// master answered them.
type recordedBuilds struct {
	List exchange `json:"list"`
	Get  exchange `json:"get"`
}

func loadBuilds(t *testing.T) recordedBuilds {
	t.Helper()
	var r recordedBuilds
	data, err := os.ReadFile("testdata/builds.api.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, &r); err != nil {
		t.Fatal(err)
	}
	return r
}

// buildsAPI is a master's builds routes: the recorded answers, a file for
// each build (served, or redirected to another origin), and the runs.
type buildsAPI struct {
	*httptest.Server
	pin      string
	mu       sync.Mutex
	requests []string
	files    map[string][]byte
	// storage, when set, is where a download is redirected to.
	storage     *httptest.Server
	disposition string
	runs        map[string]string // request URI → answer
	builds      map[string]string
}

func newBuildsAPI(t *testing.T) *buildsAPI {
	t.Helper()
	rec := loadBuilds(t)
	b := &buildsAPI{files: map[string][]byte{}, runs: map[string]string{}, builds: map[string]string{
		"/api/v2/builds":   string(rec.List.Answer),
		"/api/v2/builds/1": string(rec.Get.Answer),
	}}
	b.Server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b.mu.Lock()
		b.requests = append(b.requests, r.Method+" "+r.URL.RequestURI())
		b.mu.Unlock()
		if r.Header.Get("Authorization") != "Bearer test-key" {
			w.WriteHeader(401)
			fmt.Fprint(w, `{"error":"Unauthorized"}`)
			return
		}
		uri := r.URL.RequestURI()
		if id, ok := strings.CutSuffix(strings.TrimPrefix(r.URL.Path, "/api/v2/builds/"), "/download"); ok {
			data, found := b.files[id]
			switch {
			case !found:
				w.WriteHeader(404)
				fmt.Fprint(w, `{"error":"No such build"}`)
			case b.storage != nil:
				http.Redirect(w, r, b.storage.URL+"/files/"+id+"?sig=x", http.StatusFound)
			default:
				if b.disposition != "" {
					w.Header().Set("Content-Disposition", b.disposition)
				}
				_, _ = w.Write(data)
			}
			return
		}
		answer, ok := b.builds[uri]
		if !ok {
			answer, ok = b.runs[uri]
		}
		if !ok {
			w.WriteHeader(404)
			fmt.Fprintf(w, `{"error":"No route %s"}`, uri)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, answer)
	}))
	t.Cleanup(b.Close)
	b.pin = client.PinOf(b.Certificate().RawSubjectPublicKeyInfo)
	return b
}

// apk is the recorded build's file: bytes whose SHA-256 the answers give.
func (b *buildsAPI) apk(t *testing.T) []byte {
	t.Helper()
	data := []byte("PK fake alpha.apk")
	sum := sha256.Sum256(data)
	b.files["1"] = data
	for uri, answer := range b.builds {
		var v any
		_ = json.Unmarshal([]byte(answer), &v)
		fix := func(m map[string]any) {
			m["digest"] = hex.EncodeToString(sum[:])
			m["size"] = len(data)
		}
		switch x := v.(type) {
		case []any:
			for _, e := range x {
				fix(e.(map[string]any))
			}
		case map[string]any:
			fix(x)
		}
		out, _ := json.Marshal(v)
		b.builds[uri] = string(out)
	}
	return data
}

func (b *buildsAPI) args() []string { return []string{"--url", b.URL, "--pin", b.pin} }

func (b *buildsAPI) seen() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]string(nil), b.requests...)
}

func TestBuildsList(t *testing.T) {
	b := newBuildsAPI(t)
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	out, err := runCmd(env, append([]string{"builds", "list"}, b.args()...)...)
	want := "1  com.example.alpha 1.0.1 (26112901)  master  android  apk  418 bytes  run 474a75af-ec80-4be5-9430-e6662f52a103\n"
	if err != nil || out != want {
		t.Errorf("builds list = %q, %v", out, err)
	}
	out, err = runCmd(env, append([]string{"builds", "list", "--json"}, b.args()...)...)
	var compact strings.Builder
	_ = printCompact(&compact, json.RawMessage(b.builds["/api/v2/builds"]))
	if err != nil || out != compact.String() {
		t.Errorf("builds list --json = %q, %v", out, err)
	}
	// Every filter goes into the query.
	b.builds["/api/v2/builds?app=a&branch=master&latest=true&limit=5&platform=ios&project=fixture&run=r&variant=v"] = `[{"id":7,"app":"a","version":"2","buildNumber":"3","branch":"master","platform":"ios","variant":"v","format":"ipa","size":9,"run":null}]`
	out, err = runCmd(env, append([]string{"builds", "list", "--project", "fixture", "--app", "a", "--branch", "master", "--platform", "ios",
		"--variant", "v", "--run", "r", "--latest", "--limit", "5"}, b.args()...)...)
	if err != nil || out != "7  a 2 (3)  master  ios/v  ipa  9 bytes  run -\n" {
		t.Errorf("filtered = %q, %v", out, err)
	}
	// Through a target, as mason login stores it.
	home := t.TempDir()
	writeTarget(t, home, "maple", b.URL, b.pin, "test-key")
	if out, err := runCmd([]string{"HOME=" + home}, "builds", "list"); err != nil || out != want {
		t.Errorf("builds list (default target) = %q, %v", out, err)
	}
	b.builds["/api/v2/builds?run=x"] = `{}`
	if _, err := runCmd(env, append([]string{"builds", "list", "--run", "x"}, b.args()...)...); err == nil || !strings.Contains(err.Error(), "not a list") {
		t.Errorf("not a list: %v", err)
	}
	if _, err := runCmd([]string{"HOME=" + t.TempDir(), "MASON_API_KEY=bad"}, append([]string{"builds", "list"}, b.args()...)...); err == nil || err.Error() != "HTTP 401: Unauthorized" {
		t.Errorf("401: %v", err)
	}
}

func TestBuildsGet(t *testing.T) {
	b := newBuildsAPI(t)
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	out, err := runCmd(env, append([]string{"builds", "get", "1"}, b.args()...)...)
	var want strings.Builder
	_ = printIndented(&want, json.RawMessage(b.builds["/api/v2/builds/1"]))
	if err != nil || out != want.String() || !strings.Contains(out, "\n  \"app\": \"com.example.alpha\",\n") {
		t.Errorf("builds get = %q, %v", out, err)
	}
	if _, err := runCmd(env, append([]string{"builds", "get", "2"}, b.args()...)...); err == nil || !strings.HasPrefix(err.Error(), "HTTP 404") {
		t.Errorf("unknown build: %v", err)
	}
}

func TestBuildsDownload(t *testing.T) {
	b := newBuildsAPI(t)
	data := b.apk(t)
	sum := sha256.Sum256(data)
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	t.Run("the host's name", func(t *testing.T) {
		b.disposition = `attachment; filename="com.example.alpha-1.0.1-26112901.apk"`
		inDir(t, nil, func(dir string) {
			out, err := runCmd(env, append([]string{"builds", "download", "1"}, b.args()...)...)
			want := fmt.Sprintf("Downloaded build 1 to com.example.alpha-1.0.1-26112901.apk (%d bytes, SHA-256 %x)\n", len(data), sum)
			if err != nil || out != want {
				t.Errorf("download = %q, %v", out, err)
			}
			if got, _ := os.ReadFile(filepath.Join(dir, "com.example.alpha-1.0.1-26112901.apk")); string(got) != string(data) {
				t.Errorf("file = %q", got)
			}
			// It refuses to overwrite.
			if _, err := runCmd(env, append([]string{"builds", "download", "1"}, b.args()...)...); err == nil || !strings.Contains(err.Error(), "already exists") {
				t.Errorf("second download: %v", err)
			}
		})
	})
	t.Run("--out", func(t *testing.T) {
		inDir(t, map[string]string{"taken.apk": "old"}, func(dir string) {
			out, err := runCmd(env, append([]string{"builds", "download", "1", "--out", "b.apk"}, b.args()...)...)
			if err != nil || !strings.HasPrefix(out, "Downloaded build 1 to b.apk (") {
				t.Errorf("--out = %q, %v", out, err)
			}
			before := len(b.seen())
			if _, err := runCmd(env, append([]string{"builds", "download", "1", "--out", "taken.apk"}, b.args()...)...); err == nil || err.Error() != "taken.apk already exists" {
				t.Errorf("existing --out: %v", err)
			}
			if len(b.seen()) != before {
				t.Error("a request for an existing --out")
			}
			if got, _ := os.ReadFile("taken.apk"); string(got) != "old" {
				t.Errorf("taken.apk = %q", got)
			}
		})
	})
	t.Run("no name: the build's own", func(t *testing.T) {
		for _, d := range []string{"", `attachment; filename="../../etc/passwd"`, `attachment; filename=".."`, "attachment; filename*=bad''"} {
			b.disposition = d
			inDir(t, nil, func(dir string) {
				out, err := runCmd(env, append([]string{"builds", "download", "1"}, b.args()...)...)
				name := "com.example.alpha-1.0.1-26112901.apk"
				if d == `attachment; filename="../../etc/passwd"` {
					name = "passwd"
				}
				if err != nil || !strings.HasPrefix(out, "Downloaded build 1 to "+name+" (") {
					t.Errorf("%q: %q, %v", d, out, err)
				}
				if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
					t.Errorf("%q: %v", d, err)
				}
			})
		}
		b.disposition = ""
	})
	t.Run("redirected to storage", func(t *testing.T) {
		var auth string
		b.storage = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			auth = r.Header.Get("Authorization")
			w.Header().Set("Content-Disposition", `attachment; filename="stored.apk"`)
			_, _ = w.Write(data)
		}))
		defer func() { b.storage.Close(); b.storage = nil }()
		old := client.StorageTransport
		client.StorageTransport = b.storage.Client().Transport
		defer func() { client.StorageTransport = old }()
		inDir(t, nil, func(dir string) {
			out, err := runCmd(env, append([]string{"builds", "download", "1"}, b.args()...)...)
			if err != nil || !strings.HasPrefix(out, "Downloaded build 1 to stored.apk (") || auth != "" {
				t.Errorf("redirect = %q, %v, Authorization %q", out, err, auth)
			}
		})
	})
	t.Run("a wrong file is removed", func(t *testing.T) {
		b.files["1"] = []byte("PK fake alpha.apX")
		defer func() { b.files["1"] = data }()
		inDir(t, nil, func(dir string) {
			_, err := runCmd(env, append([]string{"builds", "download", "1", "--out", "b.apk"}, b.args()...)...)
			if err == nil || !strings.Contains(err.Error(), "SHA-256 is") {
				t.Errorf("digest mismatch: %v", err)
			}
			if _, err := os.Stat("b.apk"); err == nil {
				t.Error("b.apk left behind")
			}
		})
		b.files["1"] = []byte("PK")
		inDir(t, nil, func(dir string) {
			if _, err := runCmd(env, append([]string{"builds", "download", "1", "--out", "b.apk"}, b.args()...)...); err == nil || !strings.Contains(err.Error(), "got 2 bytes") {
				t.Errorf("short: %v", err)
			}
		})
	})
	t.Run("a failed download", func(t *testing.T) {
		delete(b.files, "1")
		defer func() { b.files["1"] = data }()
		inDir(t, nil, func(dir string) {
			if _, err := runCmd(env, append([]string{"builds", "download", "1", "--out", "b.apk"}, b.args()...)...); err == nil || err.Error() != "HTTP 404: No such build" {
				t.Errorf("404: %v", err)
			}
			if _, err := runCmd(env, append([]string{"builds", "download", "1", "--out", filepath.Join(dir, "no", "b.apk")}, b.args()...)...); err == nil {
				t.Error("into a missing directory")
			}
		})
	})
}

// TestBuildsNeedHTTPS: with --data, or with nothing configured (rule 6),
// every builds command fails before connecting, exit 2.
func TestBuildsNeedHTTPS(t *testing.T) {
	ctl := newFakeControl(t, `{"ok":true,"result":[]}`)
	home := t.TempDir()
	if err := os.Symlink(ctl.dir, filepath.Join(home, ".mason")); err != nil {
		t.Fatal(err)
	}
	for _, argv := range [][]string{{"builds", "list"}, {"builds", "get", "1"}, {"builds", "download", "1"}} {
		for _, where := range [][]string{{"--data", ctl.dir}, nil} {
			_, err := runCmd([]string{"HOME=" + home}, append(append([]string(nil), argv...), where...)...)
			if exitCode(err) != 2 || err.Error() != "mason builds needs an HTTPS target: builds are served by the host. Use --target, or sign in with mason login." {
				t.Errorf("%v %v: %v", argv, where, err)
			}
		}
	}
	if n := len(ctl.requests()); n != 0 {
		t.Errorf("%d control connections", n)
	}
	// A broken target is the target's error, not the HTTPS one.
	if _, err := runCmd([]string{"HOME=" + home}, "builds", "list", "--target", "a/b"); err == nil || !strings.Contains(err.Error(), "only for test-device commands") {
		t.Errorf("node suffix: %v", err)
	}
}

// fetchApp runs FetchBuild through a cli context, as mason test does.
func fetchApp(t *testing.T, env []string, ref, target, platform string) (string, error) {
	t.Helper()
	return fetchProjectApp(t, env, ref, "", target, platform)
}

// fetchProjectApp is fetchApp with --project.
func fetchProjectApp(t *testing.T, env []string, ref, project, target, platform string) (string, error) {
	t.Helper()
	dir := t.TempDir()
	var file string
	var ferr error
	app := &cli.App{Name: "mason", Action: func(c *cli.Context) error {
		file, ferr = FetchBuild(c, "1.2.2", ref, project, client.Options{Target: target}, platform, dir)
		return nil
	}}
	SetEnv(app, env)
	if err := app.Run([]string{"mason"}); err != nil {
		t.Fatal(err)
	}
	return file, ferr
}

func TestFetchBuild(t *testing.T) {
	b := newBuildsAPI(t)
	data := b.apk(t)
	run := "474a75af-ec80-4be5-9430-e6662f52a103"
	b.runs["/api/v2/runs/"+run] = `{"id":"` + run + `","status":"succeeded"}`
	b.runs["/api/v2/runs?branch=master&limit=20&status=succeeded"] = `[{"id":"` + run + `"}]`
	b.builds["/api/v2/builds?limit=500&run="+run] = b.builds["/api/v2/builds"]
	home := t.TempDir()
	writeTarget(t, home, "maple", b.URL, b.pin, "test-key")
	env := []string{"HOME=" + home}
	for _, ref := range []string{run, "master"} {
		file, err := fetchApp(t, env, ref, "maple", "")
		got, _ := os.ReadFile(file)
		if err != nil || string(got) != string(data) || filepath.Base(file) != "com.example.alpha-1.0.1-26112901.apk" {
			t.Errorf("%s: %s %q, %v", ref, file, got, err)
		}
	}
	// The default target, and a platform that matches.
	if _, err := fetchApp(t, env, "master", "", "Android"); err != nil {
		t.Errorf("default target: %v", err)
	}
	if _, err := fetchApp(t, env, "master", "", "ios"); err == nil || err.Error() != "run "+run+" published no ios build" {
		t.Errorf("ios: %v", err)
	}
	// No run, no succeeded run, no build, several builds.
	b.runs["/api/v2/runs/00000000-0000-0000-0000-000000000000"] = `null`
	if _, err := fetchApp(t, env, "00000000-0000-0000-0000-000000000000", "", ""); err == nil || err.Error() != "no run 00000000-0000-0000-0000-000000000000" {
		t.Errorf("no run: %v", err)
	}
	if _, err := fetchApp(t, env, "11111111-0000-0000-0000-000000000000", "", ""); err == nil || !strings.HasPrefix(err.Error(), "HTTP 404") {
		t.Errorf("unknown run: %v", err)
	}
	b.runs["/api/v2/runs?branch=develop&limit=20&status=succeeded"] = `[]`
	if _, err := fetchApp(t, env, "develop", "", ""); err == nil || err.Error() != "no succeeded run on branch develop among its newest 20: give --project to look in one project" {
		t.Errorf("develop: %v", err)
	}
	// A branch two projects share: refused without --project, naming
	// them; with it, the master filters by project, and a run id must be
	// that project's.
	b.runs["/api/v2/runs?branch=shared&limit=20&status=succeeded"] = `[{"id":"` + run + `","project":"beta"},{"id":"r5","project":"alpha"},{"id":"r6","project":"beta"}]`
	if _, err := fetchApp(t, env, "shared", "", ""); exitCode(err) != 2 || err.Error() != "branch shared has succeeded runs in projects alpha, beta: choose one with --project" {
		t.Errorf("shared: %v", err)
	}
	b.runs["/api/v2/runs?branch=shared&limit=1&project=beta&status=succeeded"] = `[{"id":"` + run + `","project":"beta"}]`
	if file, err := fetchProjectApp(t, env, "shared", "beta", "", ""); err != nil || filepath.Base(file) != "com.example.alpha-1.0.1-26112901.apk" {
		t.Errorf("shared in beta: %s %v", file, err)
	}
	b.runs["/api/v2/runs?branch=shared&limit=1&project=gamma&status=succeeded"] = `[]`
	if _, err := fetchProjectApp(t, env, "shared", "gamma", "", ""); err == nil || err.Error() != "no succeeded run on branch shared in project gamma" {
		t.Errorf("shared in gamma: %v", err)
	}
	b.runs["/api/v2/runs/"+run] = `{"id":"` + run + `","status":"succeeded","project":"beta"}`
	if _, err := fetchProjectApp(t, env, run, "beta", "", ""); err != nil {
		t.Errorf("run in beta: %v", err)
	}
	if _, err := fetchProjectApp(t, env, run, "alpha", "", ""); err == nil || err.Error() != "run "+run+" is project beta's, not alpha" {
		t.Errorf("run in alpha: %v", err)
	}
	b.runs["/api/v2/runs?branch=empty&limit=20&status=succeeded"] = `[{"id":"r2"}]`
	b.builds["/api/v2/builds?limit=500&run=r2"] = `[]`
	if _, err := fetchApp(t, env, "empty", "", ""); err == nil || err.Error() != "run r2 published no build" {
		t.Errorf("no build: %v", err)
	}
	b.runs["/api/v2/runs?branch=two&limit=20&status=succeeded"] = `[{"id":"r3"}]`
	b.builds["/api/v2/builds?limit=500&run=r3"] = `[{"id":4,"app":"a","platform":"ios","format":"ipa"},{"id":5,"app":"a","platform":"android","format":"apk"}]`
	if _, err := fetchApp(t, env, "two", "", ""); err == nil || !strings.Contains(err.Error(), "published 2 builds: 4 (a ios ipa), 5 (a android apk). Choose one") || !strings.Contains(err.Error(), "Choose one with --platform") {
		t.Errorf("two builds: %v", err)
	}
	b.runs["/api/v2/runs?branch=bad&limit=20&status=succeeded"] = `{}`
	if _, err := fetchApp(t, env, "bad", "", ""); err == nil {
		t.Error("a runs answer that is not a list")
	}
	b.runs["/api/v2/runs?branch=nobuilds&limit=20&status=succeeded"] = `[{"id":"r4"}]`
	if _, err := fetchApp(t, env, "nobuilds", "", ""); err == nil || !strings.HasPrefix(err.Error(), "HTTP 404") {
		t.Errorf("builds refused: %v", err)
	}
	// Only HTTPS: no target at all is the HTTPS-target error, exit 2.
	_, err := fetchApp(t, []string{"HOME=" + t.TempDir()}, "master", "", "")
	if exitCode(err) != 2 || err.Error() != "mason test --build needs an HTTPS target: builds are served by the host. Use --target, or sign in with mason login." {
		t.Errorf("no target: %v", err)
	}
	if _, err := fetchApp(t, env, "master", "nope", ""); err == nil || !strings.Contains(err.Error(), "no target") {
		t.Errorf("unknown target: %v", err)
	}
	if _, err := fetchApp(t, []string{"HOME=" + t.TempDir(), "MASON_URL=" + b.URL}, "master", "", ""); err == nil {
		t.Error("MASON_URL without a key")
	}
	// --key-file and --pin replace the target's key and pin, as for the
	// flows: a target with a stale key and another server's pin downloads
	// with them, and is refused without them.
	stale := t.TempDir()
	other := httptest.NewTLSServer(http.NotFoundHandler())
	t.Cleanup(other.Close)
	writeTarget(t, stale, "stale", b.URL, client.PinOf(other.Certificate().RawSubjectPublicKeyInfo), "stale-key")
	keyFile := filepath.Join(stale, "key")
	if err := os.WriteFile(keyFile, []byte("test-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	fetchWith := func(where client.Options) (string, error) {
		var file string
		var ferr error
		app := &cli.App{Name: "mason", Action: func(c *cli.Context) error {
			file, ferr = FetchBuild(c, "1.2.2", "master", "", where, "", t.TempDir())
			return nil
		}}
		SetEnv(app, []string{"HOME=" + stale})
		if err := app.Run([]string{"mason"}); err != nil {
			t.Fatal(err)
		}
		return file, ferr
	}
	if _, err := fetchWith(client.Options{Target: "stale"}); err == nil {
		t.Error("the stale target's own pin was trusted")
	}
	if _, err := fetchWith(client.Options{Target: "stale", Pin: b.pin}); err == nil || !strings.Contains(err.Error(), "401") {
		t.Errorf("the stale key: %v", err)
	}
	before := len(b.seen())
	file, err := fetchWith(client.Options{Target: "stale", KeyFile: keyFile, Pin: b.pin})
	if got, _ := os.ReadFile(file); err != nil || string(got) != string(data) {
		t.Errorf("--key-file and --pin: %s %v", file, err)
	}
	if after := b.seen()[before:]; !slices.Contains(after, "GET /api/v2/builds/1/download") {
		t.Errorf("no download with the given key: %v", after)
	}
}

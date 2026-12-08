package cmds

import (
	"bytes"
	"encoding/json"
	"errors"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

// storageFixture is a testdata/storage file; a .json one is compacted, as
// the master writes its answers.
func storageFixture(t *testing.T, name string) []byte {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("testdata", "storage", name))
	if err != nil {
		t.Fatal(err)
	}
	if strings.HasSuffix(name, ".json") {
		var b bytes.Buffer
		if err := json.Compact(&b, data); err != nil {
			t.Fatal(err)
		}
		return b.Bytes()
	}
	return data
}

// storageEnv is the environment of a command sent to api with --url and
// --pin, the key in MASON_API_KEY.
func storageEnv(t *testing.T, api *fakeAPI, argv ...string) ([]string, []string) {
	t.Helper()
	return []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}, append(argv, "--url", api.URL, "--pin", api.pin)
}

// shorten sets a package duration for one test.
func shorten(t *testing.T, v *time.Duration, d time.Duration) {
	t.Helper()
	old := *v
	*v = d
	t.Cleanup(func() { *v = old })
}

func TestStorageCreate(t *testing.T) {
	created := storageFixture(t, "created.json")
	post := func(body string, status int, answer []byte) exchange {
		return exchange{Method: "POST", Path: "/api/v2/test-storage", Body: json.RawMessage(body), Status: status, Answer: answer}
	}
	t.Run("prints the secret once", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{post(`{"region":"sfo3","ttlHours":2,"name":"mason-ts-0123456789abcdef"}`, 201, created)})
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3", "--ttl", "2", "--name", "mason-ts-0123456789abcdef")
		out, err := runCmd(env, argv...)
		if want := string(storageFixture(t, "create.golden")); err != nil || out != want {
			t.Errorf("create = %v\n%s\nwant\n%s", err, out, want)
		}
	})
	t.Run("--out keeps the secret off the terminal", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{post(`{"region":"sfo3"}`, 201, created)})
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3", "--out", "s.json")
		want := string(storageFixture(t, "create-out.golden"))
		inDir(t, nil, func(dir string) {
			out, err := runCmd(env, argv...)
			if err != nil || out != want {
				t.Errorf("create --out = %v\n%s\nwant\n%s", err, out, want)
			}
			if strings.Contains(out, "test-secret-shown-once") {
				t.Error("the secret is on stdout")
			}
			data, err := os.ReadFile(filepath.Join(dir, "s.json"))
			if err != nil || !jsonEqual(t, data, created) {
				t.Errorf("s.json = %s, %v", data, err)
			}
			if st, err := os.Stat(filepath.Join(dir, "s.json")); err != nil || st.Mode().Perm() != 0o600 {
				t.Errorf("s.json mode %v, %v", st.Mode(), err)
			}
		})
	})
	t.Run("an existing --out is refused before sending", func(t *testing.T) {
		api := newFakeAPI(t, nil)
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3", "--out", "taken")
		inDir(t, map[string]string{"taken": "old"}, func(string) {
			_, err := runCmd(env, argv...)
			if exitCode(err) != 1 || err.Error() != "taken already exists" {
				t.Errorf("existing --out: %v", err)
			}
			if b, _ := os.ReadFile("taken"); string(b) != "old" {
				t.Errorf("taken = %q", b)
			}
		})
	})
	t.Run("an --out that cannot be written is refused before sending", func(t *testing.T) {
		api := newFakeAPI(t, nil)
		path := filepath.Join(t.TempDir(), "no", "s.json")
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3", "--out", path)
		_, err := runCmd(env, argv...)
		if exitCode(err) != 1 || err.Error() != "cannot write "+path+": no such file or directory" {
			t.Errorf("unwritable --out: %v", err)
		}
	})
	t.Run("a refused create leaves no --out file", func(t *testing.T) {
		answer, _ := json.Marshal(map[string]string{"error": "At most 50 test Spaces may be alive at once"})
		api := newFakeAPI(t, []exchange{post(`{"region":"sfo3"}`, 409, answer)})
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3", "--out", "s.json")
		inDir(t, nil, func(string) {
			if _, err := runCmd(env, argv...); exitCode(err) != 1 {
				t.Errorf("refused create --out: %v", err)
			}
			if _, err := os.Lstat("s.json"); !errors.Is(err, fs.ErrNotExist) {
				t.Errorf("s.json after a refusal: %v", err)
			}
		})
	})
	t.Run("--json", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{post(`{"region":"sfo3"}`, 201, created), post(`{"region":"sfo3"}`, 201, created)})
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3", "--json")
		out, err := runCmd(env, argv...)
		want := string(storageFixture(t, "create-json.golden"))
		if err != nil || out != want {
			t.Errorf("create --json = %v\n%s\nwant\n%s", err, out, want)
		}
		want = string(storageFixture(t, "create-json-out.golden"))
		inDir(t, nil, func(string) {
			out, err := runCmd(env, append(argv, "--out", "s.json")...)
			if err != nil || out != want {
				t.Errorf("create --json --out = %v\n%s\nwant\n%s", err, out, want)
			}
		})
	})
	t.Run("refusals exit 1 with the master's sentence", func(t *testing.T) {
		for status, sentence := range map[int]string{
			409: "At most 50 test Spaces may be alive at once",
			502: "DigitalOcean refused the Space: 503",
		} {
			answer, _ := json.Marshal(map[string]string{"error": sentence})
			api := newFakeAPI(t, []exchange{post(`{"region":"sfo3"}`, status, answer)})
			env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3")
			_, err := runCmd(env, argv...)
			if exitCode(err) != 1 || !strings.Contains(err.Error(), sentence) {
				t.Errorf("%d: %v", status, err)
			}
		}
	})
	t.Run("an answer that is not a Space", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{post(`{"region":"sfo3"}`, 201, []byte(`{}`))})
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3")
		if _, err := runCmd(env, argv...); exitCode(err) != 1 || !strings.Contains(err.Error(), "is not a Space") {
			t.Errorf("not a Space: %v", err)
		}
	})
}

// TestStorageCors (U6.8): create's --cors-origin/--cors-method body, cors
// with --origin/--method and with --clear, against the recorded answers
// testStorageApi.test.ts checks against the route (U6.9).
func TestStorageCors(t *testing.T) {
	path := "/api/v2/test-storage/mason-ts-0123456789abcdef/cors"
	t.Run("create sends cors and prints it", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{{Method: "POST", Path: "/api/v2/test-storage", Body: json.RawMessage(`{"region":"sfo3","cors":{"origins":["https://example.com"],"methods":["GET","PUT"]}}`), Status: 201, Answer: storageFixture(t, "created-cors.json")}})
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3", "--cors-origin", "https://example.com", "--cors-method", "GET", "--cors-method", "PUT")
		out, err := runCmd(env, argv...)
		if want := string(storageFixture(t, "create-cors.golden")); err != nil || out != want {
			t.Errorf("create --cors-* = %v\n%s\nwant\n%s", err, out, want)
		}
	})
	t.Run("cors sets the origins and methods", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{{Method: "PUT", Path: path, Body: json.RawMessage(`{"origins":["https://app.example.com","http://localhost:3000"],"methods":["GET","HEAD","PUT"]}`), Status: 200, Answer: storageFixture(t, "cors.json")}})
		env, argv := storageEnv(t, api, "storage", "cors", "mason-ts-0123456789abcdef", "--origin", "https://app.example.com", "--method", "GET", "--origin", "http://localhost:3000", "--method", "HEAD", "--method", "PUT")
		out, err := runCmd(env, argv...)
		if want := "mason-ts-0123456789abcdef allows GET, HEAD, PUT from https://app.example.com, http://localhost:3000\n"; err != nil || out != want {
			t.Errorf("cors = %v %q, want %q", err, out, want)
		}
	})
	t.Run("--clear sends no origins", func(t *testing.T) {
		cleared := storageFixture(t, "cors-cleared.json")
		api := newFakeAPI(t, []exchange{
			{Method: "PUT", Path: path, Body: json.RawMessage(`{"origins":[]}`), Status: 200, Answer: cleared},
			{Method: "PUT", Path: path, Body: json.RawMessage(`{"origins":[]}`), Status: 200, Answer: cleared},
		})
		env, argv := storageEnv(t, api, "storage", "cors", "mason-ts-0123456789abcdef", "--clear")
		out, err := runCmd(env, argv...)
		if want := "mason-ts-0123456789abcdef has no CORS\n"; err != nil || out != want {
			t.Errorf("cors --clear = %v %q, want %q", err, out, want)
		}
		out, err = runCmd(env, append(argv, "--json")...)
		if err != nil || !jsonEqual(t, []byte(out), cleared) {
			t.Errorf("cors --clear --json = %v\n%s", err, out)
		}
	})
	t.Run("a refusal exits 1 with the master's sentence", func(t *testing.T) {
		sentence := "Test Space mason-ts-0123456789abcdef is deleting; its CORS changes only while it is ready"
		answer, _ := json.Marshal(map[string]string{"error": sentence})
		api := newFakeAPI(t, []exchange{{Method: "PUT", Path: path, Body: json.RawMessage(`{"origins":[]}`), Status: 409, Answer: answer}})
		env, argv := storageEnv(t, api, "storage", "cors", "mason-ts-0123456789abcdef", "--clear")
		if _, err := runCmd(env, argv...); exitCode(err) != 1 || !strings.Contains(err.Error(), sentence) {
			t.Errorf("refused cors: %v", err)
		}
	})
	t.Run("an answer that is not a Space", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{{Method: "PUT", Path: path, Body: json.RawMessage(`{"origins":[]}`), Status: 200, Answer: []byte(`{}`)}})
		env, argv := storageEnv(t, api, "storage", "cors", "mason-ts-0123456789abcdef", "--clear")
		if _, err := runCmd(env, argv...); exitCode(err) != 1 || !strings.Contains(err.Error(), "is not a Space") {
			t.Errorf("not a Space: %v", err)
		}
	})
}

// TestStorageLabels (U9.6): create's --label body and labels line, list
// --label's query and the LABELS column, against the recorded answers
// testStorageApi.test.ts checks against the route (U9.5).
func TestStorageLabels(t *testing.T) {
	t.Run("create sends labels and prints them", func(t *testing.T) {
		created := storageFixture(t, "created-labels.json")
		api := newFakeAPI(t, []exchange{
			{Method: "POST", Path: "/api/v2/test-storage", Body: json.RawMessage(`{"region":"sfo3","labels":["ci","run:42"]}`), Status: 201, Answer: created},
			{Method: "POST", Path: "/api/v2/test-storage", Body: json.RawMessage(`{"region":"sfo3","labels":["ci","run:42"]}`), Status: 201, Answer: created},
		})
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3", "--label", "ci", "--label", "run:42")
		out, err := runCmd(env, argv...)
		if want := string(storageFixture(t, "create-labels.golden")); err != nil || out != want {
			t.Errorf("create --label = %v\n%s\nwant\n%s", err, out, want)
		}
		out, err = runCmd(env, append(argv, "--json")...)
		if err != nil || !jsonEqual(t, []byte(out), created) {
			t.Errorf("create --label --json = %v\n%s", err, out)
		}
	})
	t.Run("a create without --label sends none", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{{Method: "POST", Path: "/api/v2/test-storage", Body: json.RawMessage(`{"region":"sfo3"}`), Status: 201, Answer: storageFixture(t, "created.json")}})
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3")
		if out, err := runCmd(env, argv...); err != nil || strings.Contains(out, "labels") {
			t.Errorf("create = %v\n%s", err, out)
		}
	})
	t.Run("list --label sends the label and shows LABELS", func(t *testing.T) {
		labelled := storageFixture(t, "list-label.json")
		api := newFakeAPI(t, []exchange{
			{Method: "GET", Path: "/api/v2/test-storage?label=ci", Status: 200, Answer: labelled},
			{Method: "GET", Path: "/api/v2/test-storage?deleted=1&label=run%3A42", Status: 200, Answer: labelled},
			{Method: "GET", Path: "/api/v2/test-storage?label=none", Status: 200, Answer: []byte(`{"spaces":[]}`)},
		})
		env, argv := storageEnv(t, api, "storage", "list", "--label", "ci")
		out, err := runCmd(env, argv...)
		want := string(storageFixture(t, "list-label.golden"))
		if err != nil || out != want {
			t.Errorf("list --label = %v\n%s\nwant\n%s", err, out, want)
		}
		env, argv = storageEnv(t, api, "storage", "list", "--deleted", "--label", "run:42")
		if out, err = runCmd(env, argv...); err != nil || out != want {
			t.Errorf("list --deleted --label = %v\n%s", err, out)
		}
		env, argv = storageEnv(t, api, "storage", "list", "--label", "none")
		if out, err = runCmd(env, argv...); err != nil || out != "No test Spaces\n" {
			t.Errorf("list --label none = %v %q", err, out)
		}
	})
	t.Run("a refused label exits 1 with the master's sentence", func(t *testing.T) {
		sentence := "The label mason-x starts with mason-, which Mason keeps for its own tags"
		answer, _ := json.Marshal(map[string]string{"error": sentence})
		api := newFakeAPI(t, []exchange{{Method: "POST", Path: "/api/v2/test-storage", Body: json.RawMessage(`{"region":"sfo3","labels":["mason-x"]}`), Status: 400, Answer: answer}})
		env, argv := storageEnv(t, api, "storage", "create", "--region", "sfo3", "--label", "mason-x")
		if _, err := runCmd(env, argv...); exitCode(err) != 1 || !strings.Contains(err.Error(), sentence) {
			t.Errorf("refused label: %v", err)
		}
	})
}

func TestStorageCreateTimeout(t *testing.T) {
	if createTimeout != 270*time.Second || createTimeout >= 5*time.Minute {
		t.Errorf("createTimeout = %s: it must be 270s, below the 5-minute http.Client Timeout that client.New sets, so its sentence fires first", createTimeout)
	}
	shorten(t, &createTimeout, 50*time.Millisecond)
	release := make(chan struct{})
	slow := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(slow.Close)
	t.Cleanup(func() { close(release) })
	pin := client.PinOf(slow.Certificate().RawSubjectPublicKeyInfo)
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	for name, want := range map[string]string{"": "mason storage delete <name> if", "tmp-a": "mason storage delete tmp-a if"} {
		argv := []string{"storage", "create", "--region", "sfo3", "--url", slow.URL, "--pin", pin}
		if name != "" {
			argv = append(argv, "--name", name)
		}
		_, err := runCmd(env, argv...)
		if exitCode(err) != 1 || !strings.Contains(err.Error(), "No answer from the master in 50ms; the Space may still be made. Run mason storage list") || !strings.Contains(err.Error(), want) {
			t.Errorf("slow master (%q): %v", name, err)
		}
	}
}

// TestStorageCreateInterrupted: Ctrl-C while the master makes the Space
// exits 130 with the list-and-delete sentence and removes the empty --out,
// so the same --out can be used again.
func TestStorageCreateInterrupted(t *testing.T) {
	arrived := make(chan struct{}, 1)
	release := make(chan struct{})
	slow := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		arrived <- struct{}{}
		select {
		case <-release:
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(slow.Close)
	t.Cleanup(func() { close(release) })
	pin := client.PinOf(slow.Certificate().RawSubjectPublicKeyInfo)
	env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
	inDir(t, nil, func(string) {
		done := make(chan error, 1)
		go func() {
			_, err := runCmd(env, "storage", "create", "--region", "sfo3", "--name", "tmp-a", "--out", "s.json", "--url", slow.URL, "--pin", pin)
			done <- err
		}()
		select {
		case <-arrived:
		case <-time.After(10 * time.Second):
			t.Fatal("the create never reached the master")
		}
		if st, err := os.Stat("s.json"); err != nil || st.Size() != 0 {
			t.Fatalf("s.json while the create waits: %v, %v", st, err)
		}
		if err := syscall.Kill(os.Getpid(), syscall.SIGINT); err != nil {
			t.Fatal(err)
		}
		var err error
		select {
		case err = <-done:
		case <-time.After(10 * time.Second):
			t.Fatal("SIGINT did not end the create")
		}
		if exitCode(err) != 130 || err.Error() != "Interrupted before the master answered; the Space may still be made. Run mason storage list, and mason storage delete tmp-a if it is there." {
			t.Errorf("interrupted create: exit %d, %v", exitCode(err), err)
		}
		if _, err := os.Lstat("s.json"); !errors.Is(err, fs.ErrNotExist) {
			t.Errorf("s.json after Ctrl-C: %v", err)
		}
	})
}

func TestStorageUsage(t *testing.T) {
	api := newFakeAPI(t, nil)
	env, remote := storageEnv(t, api)
	for _, argv := range [][]string{
		{"storage"},
		{"storage", "make"},
		{"storage", "create"},
		{"storage", "create", "--region", "sfo3", "--ttl", "two"},
		{"storage", "create", "--region", "sfo3", "--ttl", "1.5"},
		{"storage", "create", "--region", "sfo3", "--bogus"},
		{"storage", "create", "--region", "sfo3", "extra"},
		{"storage", "create", "--region", "sfo3", "--no-wait"},
		{"storage", "create", "--region", "sfo3", "--region", "nyc3"},
		{"storage", "list", "--region", "sfo3"},
		{"storage", "list", "extra"},
		{"storage", "delete"},
		{"storage", "delete", "a", "b"},
		{"storage", "delete", "a", "--json"},
		{"storage", "create", "--region", "sfo3", "--cors-origin", "https://a.example"},
		{"storage", "create", "--region", "sfo3", "--cors-method", "GET"},
		{"storage", "create", "--region", "sfo3", "--origin", "https://a.example", "--method", "GET"},
		{"storage", "cors"},
		{"storage", "cors", "a"},
		{"storage", "cors", "a", "b", "--clear"},
		{"storage", "cors", "a", "--origin", "https://a.example"},
		{"storage", "cors", "a", "--method", "GET"},
		{"storage", "cors", "a", "--clear", "--origin", "https://a.example", "--method", "GET"},
		{"storage", "cors", "a", "--cors-origin", "https://a.example", "--cors-method", "GET"},
		{"storage", "cors", "a", "--clear", "--no-wait"},
		{"storage", "list", "--label", "a", "--label", "b"},
		{"storage", "cors", "a", "--clear", "--label", "x"},
		{"storage", "delete", "a", "--label", "x"},
	} {
		if _, err := runCmd(env, append(argv, remote...)...); exitCode(err) != 2 {
			t.Errorf("%v: exit %d, %v", argv, exitCode(err), err)
		}
	}
	// A control socket is refused before connecting.
	dir := t.TempDir()
	for _, argv := range [][]string{{"storage", "list", "--data", dir}, {"storage", "create", "--region", "sfo3", "--data", dir}, {"storage", "delete", "a", "--data", dir}} {
		_, err := runCmd([]string{"HOME=" + t.TempDir()}, argv...)
		if exitCode(err) != 2 || !strings.Contains(err.Error(), "mason storage needs an HTTPS target: test storage is the master's API") {
			t.Errorf("%v: %v", argv, err)
		}
	}
	// No target at all is the local node: refused the same way.
	if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "storage", "list"); exitCode(err) != 2 {
		t.Errorf("no target: %v", err)
	}
	if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "storage", "list", "--target", "nope"); exitCode(err) != 1 || !strings.Contains(err.Error(), "no target") {
		t.Errorf("unknown target: %v", err)
	}
	if _, err := runCmd([]string{"HOME=" + t.TempDir()}, "storage", "list", "--url", api.URL); err != client.ErrNoKey {
		t.Errorf("no key: %v", err)
	}
}

func TestStorageList(t *testing.T) {
	list := storageFixture(t, "list.json")
	get := func(path string, answer []byte) exchange {
		return exchange{Method: "GET", Path: path, Status: 200, Answer: answer}
	}
	api := newFakeAPI(t, []exchange{
		get("/api/v2/test-storage", list),
		get("/api/v2/test-storage", list),
		get("/api/v2/test-storage?deleted=1", []byte(`{"spaces":[]}`)),
		get("/api/v2/test-storage", []byte(`{"spaces":{}}`)),
		{Method: "GET", Path: "/api/v2/test-storage", Status: 403, Answer: json.RawMessage(`{"error":"Not allowed for the developer role"}`)},
	})
	env, argv := storageEnv(t, api, "storage", "list")
	out, err := runCmd(env, argv...)
	if want := string(storageFixture(t, "list.golden")); err != nil || out != want {
		t.Errorf("list = %v\n%s\nwant\n%s", err, out, want)
	}
	out, err = runCmd(env, append(argv, "--json")...)
	if want := string(storageFixture(t, "list-json.golden")); err != nil || out != want {
		t.Errorf("list --json = %v\n%s\nwant\n%s", err, out, want)
	}
	if out, err = runCmd(env, append(argv, "--deleted")...); err != nil || out != "No test Spaces\n" {
		t.Errorf("list --deleted = %v %q", err, out)
	}
	if _, err = runCmd(env, argv...); exitCode(err) != 1 || !strings.Contains(err.Error(), "is not a list") {
		t.Errorf("not a list: %v", err)
	}
	if _, err = runCmd(env, argv...); exitCode(err) != 1 || err.Error() != "HTTP 403: Not allowed for the developer role" {
		t.Errorf("403: %v", err)
	}
}

func TestStorageThroughATarget(t *testing.T) {
	created := storageFixture(t, "created.json")
	api := newFakeAPI(t, []exchange{
		{Method: "POST", Path: "/api/v2/test-storage", Body: json.RawMessage(`{"region":"sfo3"}`), Status: 201, Answer: created},
		{Method: "GET", Path: "/api/v2/test-storage", Status: 200, Answer: storageFixture(t, "list.json")},
	})
	home := t.TempDir()
	writeTarget(t, home, "scratch", api.URL, api.pin, "test-key")
	env := []string{"HOME=" + home}
	if out, err := runCmd(env, "storage", "create", "--region", "sfo3", "--target", "scratch"); err != nil || out != string(storageFixture(t, "create.golden")) {
		t.Errorf("create --target = %v\n%s", err, out)
	}
	if out, err := runCmd(env, "storage", "list", "--target", "scratch"); err != nil || out != string(storageFixture(t, "list.golden")) {
		t.Errorf("list --target = %v\n%s", err, out)
	}
}

func TestStorageDelete(t *testing.T) {
	shorten(t, &pollInterval, time.Millisecond)
	space := func(state, why string) []byte {
		b, _ := json.Marshal(map[string]any{"name": "tmp-a", "region": "sfo3", "state": state, "error": why})
		return b
	}
	t.Run("waits until deleted", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{
			{Method: "DELETE", Path: "/api/v2/test-storage/tmp-a", Status: 202, Answer: space("deleting", "")},
			{Method: "GET", Path: "/api/v2/test-storage/tmp-a", Status: 200, Answer: space("deleting", "Spaces answered 503")},
			{Method: "GET", Path: "/api/v2/test-storage/tmp-a", Status: 200, Answer: space("deleting", "")},
			{Method: "GET", Path: "/api/v2/test-storage/tmp-a", Status: 200, Answer: space("deleted", "")},
		})
		env, argv := storageEnv(t, api, "storage", "delete", "tmp-a")
		if out, err := runCmd(env, argv...); err != nil || out != "Deleted tmp-a\n" {
			t.Errorf("delete = %v %q", err, out)
		}
	})
	t.Run("--no-wait", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{{Method: "DELETE", Path: "/api/v2/test-storage/tmp-a", Status: 202, Answer: space("deleting", "")}})
		env, argv := storageEnv(t, api, "storage", "delete", "tmp-a", "--no-wait")
		if out, err := runCmd(env, argv...); err != nil || out != "Deleting tmp-a\n" {
			t.Errorf("delete --no-wait = %v %q", err, out)
		}
	})
	t.Run("still deleting at the timeout", func(t *testing.T) {
		shorten(t, &deleteTimeout, 30*time.Millisecond)
		var gets atomic.Int32
		stuck := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method == "GET" {
				gets.Add(1)
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(200)
			_, _ = w.Write(space("deleting", "Spaces answered 503"))
		}))
		t.Cleanup(stuck.Close)
		env := []string{"HOME=" + t.TempDir(), "MASON_API_KEY=test-key"}
		_, err := runCmd(env, "storage", "delete", "tmp-a", "--url", stuck.URL, "--pin", client.PinOf(stuck.Certificate().RawSubjectPublicKeyInfo))
		if exitCode(err) != 1 || err.Error() != "tmp-a is still deleting after 30ms: Spaces answered 503" || gets.Load() == 0 {
			t.Errorf("stuck: %v (%d reads)", err, gets.Load())
		}
	})
	t.Run("refusals", func(t *testing.T) {
		api := newFakeAPI(t, []exchange{
			{Method: "DELETE", Path: "/api/v2/test-storage/nope", Status: 404, Answer: json.RawMessage(`{"error":"No test Space named nope"}`)},
			{Method: "DELETE", Path: "/api/v2/test-storage/a%20b", Status: 202, Answer: space("deleting", "")},
			{Method: "GET", Path: "/api/v2/test-storage/a%20b", Status: 500, Answer: json.RawMessage(`{"error":"boom"}`)},
		})
		env, argv := storageEnv(t, api, "storage", "delete", "nope")
		if _, err := runCmd(env, argv...); exitCode(err) != 1 || err.Error() != "HTTP 404: No test Space named nope" {
			t.Errorf("404: %v", err)
		}
		env, argv = storageEnv(t, api, "storage", "delete", "a b")
		if _, err := runCmd(env, argv...); exitCode(err) != 1 || err.Error() != "HTTP 500: boom" {
			t.Errorf("a failed read: %v", err)
		}
	})
}

func TestBinarySize(t *testing.T) {
	for n, want := range map[float64]string{0: "0 B", 812: "812 B", 1023: "1023 B", 1024: "1.0 KiB", 5242880: "5.0 MiB",
		1.5 * (1 << 30): "1.5 GiB", 1 << 40: "1.0 TiB", 1 << 60: "1024.0 PiB"} {
		if got := binarySize(n); got != want {
			t.Errorf("binarySize(%v) = %q, want %q", n, got, want)
		}
	}
}

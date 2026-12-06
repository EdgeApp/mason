package mason

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
)

const testRun = "474a75af-ec80-4be5-9430-e6662f52a103"

// buildsMaster answers the runs and builds routes mason test --build reads,
// and serves one build's file.
func buildsMaster(t *testing.T, file []byte) (url, pin string) {
	t.Helper()
	sum := sha256.Sum256(file)
	build := fmt.Sprintf(`{"id":1,"app":"com.example.alpha","platform":"android","variant":"","version":"1.0.1","buildNumber":"7","format":"apk","size":%d,"digest":%q,"run":%q,"download":"/api/v2/builds/1/download"}`,
		len(file), hex.EncodeToString(sum[:]), testRun)
	answers := map[string]string{
		"/api/v2/runs/" + testRun:                                           `{"id":"` + testRun + `"}`,
		"/api/v2/runs?branch=master&limit=20&status=succeeded":              `[{"id":"` + testRun + `"}]`,
		"/api/v2/builds?limit=500&run=" + testRun:                           "[" + build + "]",
		"/api/v2/runs?branch=nothing&limit=20&status=succeeded":             `[]`,
		"/api/v2/runs?branch=master&limit=1&project=alpha&status=succeeded": `[{"id":"` + testRun + `","project":"alpha"}]`,
	}
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-key" {
			w.WriteHeader(401)
			return
		}
		if r.URL.Path == "/api/v2/builds/1/download" {
			w.Header().Set("Content-Disposition", `attachment; filename="com.example.alpha-1.0.1-7.apk"`)
			_, _ = w.Write(file)
			return
		}
		answer, ok := answers[r.URL.RequestURI()]
		if !ok {
			w.WriteHeader(404)
			fmt.Fprint(w, `{"error":"No such route"}`)
			return
		}
		fmt.Fprint(w, answer)
	}))
	t.Cleanup(s.Close)
	return s.URL, client.PinOf(s.Certificate().RawSubjectPublicKeyInfo)
}

// buildEnv is a home with the builds target maple as the default, a fake
// MASON_CLI_BIN that records any spawn, and an empty TMPDIR.
func buildEnv(t *testing.T, url, pin string) (env []string, tmp, spawned string) {
	t.Helper()
	home := cleanEnv(t)
	dir := filepath.Join(home, ".mason")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	doc := fmt.Sprintf(`{"version":1,"defaults":{"builds":"maple"},"targets":{"maple":{"url":%q,"pin":%q,"key":"test-key","keyId":"k","node":"master"}}}`, url, pin)
	if err := os.WriteFile(filepath.Join(dir, "config.json"), []byte(doc), 0o600); err != nil {
		t.Fatal(err)
	}
	spawned = filepath.Join(home, "spawned")
	bin := filepath.Join(home, "fake-mason")
	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho \"$@\" >> "+spawned+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	tmp = t.TempDir()
	t.Setenv("TMPDIR", tmp)
	t.Setenv("MASON_CLI_BIN", bin)
	t.Setenv("MAESTRO_APP_FILE", "")
	os.Unsetenv("MAESTRO_APP_FILE")
	return []string{"HOME=" + home, "TMPDIR=" + tmp, "MASON_CLI_BIN=" + bin}, tmp, spawned
}

// appFileRecorder is mason's app with the engine test's action replaced:
// it records the global --app-file and the file's bytes as test sees them.
func appFileRecorder(t *testing.T, appFile *string, bytesSeen *[]byte, flows *[]string) func() (*cli.App, []cli.Flag) {
	return func() (*cli.App, []cli.Flag) {
		app, flags := newApp()
		find(t, app, "test").Action = func(c *cli.Context) error {
			*appFile = c.Lineage()[1].String("app-file")
			*bytesSeen, _ = os.ReadFile(*appFile)
			*flows = c.Args().Slice()
			return nil
		}
		return app, flags
	}
}

func TestTestBuild(t *testing.T) {
	file := []byte("PK the served alpha.apk")
	url, pin := buildsMaster(t, file)
	for _, ref := range []string{testRun, "master"} {
		t.Run(ref, func(t *testing.T) {
			env, tmp, spawned := buildEnv(t, url, pin)
			var appFile string
			var seen []byte
			var flows []string
			var stderr bytes.Buffer
			code := run([]string{"mason", "test", "flow.yaml", "--build", ref, "--target", "maple"}, env, &stderr, appFileRecorder(t, &appFile, &seen, &flows))
			if code != 0 || !bytes.Equal(seen, file) || filepath.Base(appFile) != "com.example.alpha-1.0.1-7.apk" ||
				!strings.HasPrefix(appFile, tmp) || len(flows) != 1 || flows[0] != "flow.yaml" {
				t.Fatalf("code %d, --app-file %q (%q), flows %v; %s", code, appFile, seen, flows, stderr.String())
			}
			// The temporary directory is gone, and no daemon was spawned.
			if _, err := os.Stat(filepath.Dir(appFile)); !os.IsNotExist(err) {
				t.Errorf("%s still there: %v", filepath.Dir(appFile), err)
			}
			if _, err := os.Stat(spawned); !os.IsNotExist(err) {
				b, _ := os.ReadFile(spawned)
				t.Errorf("spawned %q", b)
			}
		})
	}
	t.Run("the default target", func(t *testing.T) {
		env, _, _ := buildEnv(t, url, pin)
		var appFile string
		var seen []byte
		var flows []string
		if code := run([]string{"mason", "test", "--build", "master", "flow.yaml"}, env, &bytes.Buffer{}, appFileRecorder(t, &appFile, &seen, &flows)); code != 0 || !bytes.Equal(seen, file) {
			t.Errorf("code %d, %q", code, seen)
		}
	})
	t.Run("--project asks for that project's run", func(t *testing.T) {
		env, _, _ := buildEnv(t, url, pin)
		var appFile string
		var seen []byte
		var flows []string
		var stderr bytes.Buffer
		if code := run([]string{"mason", "test", "--build", "master", "--project", "alpha", "flow.yaml"}, env, &stderr, appFileRecorder(t, &appFile, &seen, &flows)); code != 0 || !bytes.Equal(seen, file) {
			t.Errorf("code %d, %q, %s", code, seen, stderr.String())
		}
	})
	t.Run("an empty MAESTRO_APP_FILE is unset", func(t *testing.T) {
		env, _, _ := buildEnv(t, url, pin)
		t.Setenv("MAESTRO_APP_FILE", "")
		var appFile string
		var seen []byte
		var flows []string
		var stderr bytes.Buffer
		if code := run([]string{"mason", "test", "--build", "master", "flow.yaml"}, env, &stderr, appFileRecorder(t, &appFile, &seen, &flows)); code != 0 || !bytes.Equal(seen, file) {
			t.Errorf("code %d, %q, %s", code, seen, stderr.String())
		}
	})
	t.Run("the engine's signal handler removes the download before it exits", func(t *testing.T) {
		env, _, _ := buildEnv(t, url, pin)
		var hook func()
		withdrawn := false
		old := onSignalExit
		t.Cleanup(func() { onSignalExit = old })
		onSignalExit = func(fn func()) func() {
			hook = fn
			return func() { withdrawn = true }
		}
		var appFile string
		var seen []byte
		var flows []string
		if code := run([]string{"mason", "test", "--build", "master", "flow.yaml"}, env, &bytes.Buffer{}, appFileRecorder(t, &appFile, &seen, &flows)); code != 0 || hook == nil || !withdrawn {
			t.Fatalf("code %d, hook %v, withdrawn %v", code, hook != nil, withdrawn)
		}
		// What the engine's handler would run removes the download's directory.
		if err := os.MkdirAll(filepath.Dir(appFile), 0o700); err != nil {
			t.Fatal(err)
		}
		hook()
		if _, err := os.Stat(filepath.Dir(appFile)); !os.IsNotExist(err) {
			t.Errorf("%s still there: %v", filepath.Dir(appFile), err)
		}
	})
	t.Run("--key-file and --pin reach the download, as they reach the flows", func(t *testing.T) {
		// maple's own key is stale and its pin another server's.
		other := httptest.NewTLSServer(http.NotFoundHandler())
		t.Cleanup(other.Close)
		env, _, _ := buildEnv(t, url, client.PinOf(other.Certificate().RawSubjectPublicKeyInfo))
		home := strings.TrimPrefix(env[0], "HOME=")
		config := filepath.Join(home, ".mason", "config.json")
		doc, _ := os.ReadFile(config)
		if err := os.WriteFile(config, bytes.Replace(doc, []byte(`"key":"test-key"`), []byte(`"key":"stale-key"`), 1), 0o600); err != nil {
			t.Fatal(err)
		}
		keyFile := filepath.Join(home, "key")
		if err := os.WriteFile(keyFile, []byte("test-key\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		var appFile string
		var seen []byte
		var flows []string
		var stderr bytes.Buffer
		if code := run([]string{"mason", "test", "flow.yaml", "--build", "master", "--target", "maple"}, env, &stderr, appFileRecorder(t, &appFile, &seen, &flows)); code == 0 {
			t.Errorf("maple's own pin and key: code 0, %q", seen)
		}
		stderr.Reset()
		if code := run([]string{"mason", "test", "flow.yaml", "--build", "master", "--target", "maple", "--key-file", keyFile, "--pin", pin}, env, &stderr, appFileRecorder(t, &appFile, &seen, &flows)); code != 0 || !bytes.Equal(seen, file) {
			t.Errorf("code %d, %q, %s", code, seen, stderr.String())
		}
	})
	t.Run("without --build nothing changes", func(t *testing.T) {
		env, _, _ := buildEnv(t, url, pin)
		var appFile string
		var seen []byte
		var flows []string
		if code := run([]string{"mason", "test", "flow.yaml"}, env, &bytes.Buffer{}, appFileRecorder(t, &appFile, &seen, &flows)); code != 0 || appFile != "" {
			t.Errorf("code %d, --app-file %q", code, appFile)
		}
	})
	t.Run("a failed download", func(t *testing.T) {
		env, tmp, _ := buildEnv(t, url, pin)
		var appFile string
		var seen []byte
		var flows []string
		var stderr bytes.Buffer
		code := run([]string{"mason", "test", "flow.yaml", "--build", "nothing"}, env, &stderr, appFileRecorder(t, &appFile, &seen, &flows))
		if code != 1 || stderr.String() != "Error: no succeeded run on branch nothing among its newest 20: give --project to look in one project\n" || flows != nil {
			t.Errorf("code %d, %q", code, stderr.String())
		}
		if left, _ := os.ReadDir(tmp); len(left) != 0 {
			t.Errorf("left in TMPDIR: %v", left)
		}
	})
}

func TestTestBuildUsage(t *testing.T) {
	url, pin := buildsMaster(t, []byte("x"))
	for _, tc := range []struct {
		name string
		argv []string
		env  string
		want string
	}{
		{"--app-file", []string{"mason", "test", "--app-file", "a.apk", "flow.yaml", "--build", "master"}, "", "--build and --app-file"},
		{"--app-file after", []string{"mason", "test", "flow.yaml", "--build", "master", "--app-file", "a.apk"}, "", "--build and --app-file"},
		{"MAESTRO_APP_FILE", []string{"mason", "test", "flow.yaml", "--build", "master"}, "a.apk", "--build and --app-file"},
		{"--project alone", []string{"mason", "test", "flow.yaml", "--project", "alpha"}, "", "give --build"},
		{"--data", []string{"mason", "test", "flow.yaml", "--build", "master", "--data", "d"}, "", "Error: mason test --build needs an HTTPS target: builds are served by the host."},
		{"--data alone", []string{"mason", "test", "--data", "d", "flow.yaml"}, "", "mason test takes no --data"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env, tmp, _ := buildEnv(t, url, pin)
			if tc.env != "" {
				t.Setenv("MAESTRO_APP_FILE", tc.env)
			}
			var appFile string
			var seen []byte
			var flows []string
			var stderr bytes.Buffer
			code := run(tc.argv, env, &stderr, appFileRecorder(t, &appFile, &seen, &flows))
			if code != 2 || !strings.Contains(stderr.String(), tc.want) || flows != nil {
				t.Errorf("code %d, %q", code, stderr.String())
			}
			if left, _ := os.ReadDir(tmp); len(left) != 0 {
				t.Errorf("left in TMPDIR: %v", left)
			}
		})
	}
	// No HTTPS target: the HTTPS-target error, exit 2, and no connection
	// to ~/.mason's control socket.
	home := cleanEnv(t)
	sock := client.SocketPath(filepath.Join(home, ".mason"))
	if err := os.MkdirAll(filepath.Dir(sock), 0o700); err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	connected := make(chan struct{}, 1)
	go func() {
		if c, err := l.Accept(); err == nil {
			connected <- struct{}{}
			c.Close()
		}
	}()
	var stderr bytes.Buffer
	var appFile string
	var seen []byte
	var flows []string
	code := run([]string{"mason", "test", "flow.yaml", "--build", "master"}, []string{"HOME=" + home}, &stderr, appFileRecorder(t, &appFile, &seen, &flows))
	if code != 2 || stderr.String() != "Error: mason test --build needs an HTTPS target: builds are served by the host. Use --target, or sign in with mason login.\n" {
		t.Errorf("no target: %d %q", code, stderr.String())
	}
	select {
	case <-connected:
		t.Error("the control socket was opened")
	case <-time.After(100 * time.Millisecond):
	}
}

// --key-file and --pin without --target are refused before the download:
// the builds target (MASON_TARGET or the builds default) never sees the key.
func TestTestBuildKeyNeedsTarget(t *testing.T) {
	var asked atomic.Int32
	s := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asked.Add(1)
		w.WriteHeader(500)
	}))
	t.Cleanup(s.Close)
	pin := client.PinOf(s.Certificate().RawSubjectPublicKeyInfo)
	keyFile := filepath.Join(t.TempDir(), "other.key")
	if err := os.WriteFile(keyFile, []byte("other-key\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		argv []string
		env  []string
		want string
	}{
		{"--key-file", []string{"mason", "test", "flow.yaml", "--build", "master", "--key-file", keyFile}, nil, "Error: --key-file needs --target\n"},
		{"--pin", []string{"mason", "test", "flow.yaml", "--build", "master", "--pin", pin}, nil, "Error: --pin needs --target\n"},
		{"--key-file with MASON_TARGET", []string{"mason", "test", "flow.yaml", "--build", testRun, "--key-file", keyFile}, []string{"MASON_TARGET=maple"}, "Error: --key-file needs --target\n"},
		{"--pin with MASON_TARGET", []string{"mason", "test", "flow.yaml", "--build", testRun, "--pin", pin}, []string{"MASON_TARGET=maple"}, "Error: --pin needs --target\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env, tmp, _ := buildEnv(t, s.URL, pin)
			var appFile string
			var seen []byte
			var flows []string
			var stderr bytes.Buffer
			code := run(tc.argv, append(env, tc.env...), &stderr, appFileRecorder(t, &appFile, &seen, &flows))
			if code != 2 || stderr.String() != tc.want || flows != nil {
				t.Errorf("code %d, %q", code, stderr.String())
			}
			if n := asked.Load(); n != 0 {
				t.Errorf("the builds server was asked %d times", n)
			}
			if left, _ := os.ReadDir(tmp); len(left) != 0 {
				t.Errorf("left in TMPDIR: %v", left)
			}
		})
	}
}

func TestTestHelpNamesBuild(t *testing.T) {
	cleanEnv(t)
	app, _ := newApp()
	test := find(t, app, "test")
	var names []string
	for _, f := range test.Flags {
		names = append(names, f.Names()...)
	}
	count := func(n string) int {
		return len(slices.DeleteFunc(slices.Clone(names), func(s string) bool { return s != n }))
	}
	if count("build") != 1 || count("target") != 1 || count("project") != 1 || count("key-file") != 1 || count("pin") != 1 ||
		slices.Contains(names, "target-hub") || slices.Contains(names, "token") || slices.Contains(names, "ca") {
		t.Errorf("test flags %v", names)
	}
}

func TestRemoveOnSignal(t *testing.T) {
	for _, sig := range []syscall.Signal{syscall.SIGTERM, syscall.SIGHUP} {
		t.Run(sig.String(), func(t *testing.T) { removedOn(t, sig) })
	}
}

func removedOn(t *testing.T, sig syscall.Signal) {
	dir := t.TempDir()
	// Stopped before any signal: the directory stays.
	removeOnSignal(dir)()
	if _, err := os.Stat(dir); err != nil {
		t.Fatal(err)
	}
	// A signal removes it, then passes on: this test's own handler takes
	// it in place of the default, which would end the test binary. The
	// handler sees the signal twice (the test's own kill, then the one
	// removeOnSignal sends again) and stays registered until both have
	// arrived, so the second never meets the default action.
	caught := make(chan os.Signal, 4)
	signal.Notify(caught, sig)
	defer signal.Stop(caught)
	stop := removeOnSignal(dir)
	defer stop()
	if err := syscall.Kill(os.Getpid(), sig); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(dir); os.IsNotExist(err) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("not removed")
		}
		time.Sleep(10 * time.Millisecond)
	}
	for _, what := range []string{"the test's own signal", "the signal passed on"} {
		select {
		case <-caught:
		case <-time.After(5 * time.Second):
			t.Fatalf("%s did not arrive", what)
		}
	}
}

package login

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/devicelab-dev/maestro-runner/pkg/mason/client"
	"github.com/devicelab-dev/maestro-runner/pkg/mason/config"
)

// fake is a master's sign-in routes: it answers the token polls in turn.
type fake struct {
	mu      sync.Mutex
	version string
	noCLI   bool     // a node from before CLI sign-in
	refuse  string   // the 426 sentence of a node that refuses this CLI
	polls   []string // each poll's answer: an error name, or "token"
	started int
	client  string
	headers http.Header
	server  *httptest.Server
	pin     string
}

func newFake(t *testing.T, version string, polls ...string) *fake {
	t.Helper()
	f := &fake{version: version, polls: polls}
	f.server = httptest.NewTLSServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.server.Close)
	f.pin = client.PinOf(f.server.Certificate().RawSubjectPublicKeyInfo)
	return f
}

func (f *fake) serve(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.headers = r.Header.Clone()
	switch r.URL.Path {
	case nodePath:
		if f.noCLI {
			fmt.Fprintf(w, `{"role":"master","version":%q}`, f.version)
			return
		}
		fmt.Fprintf(w, `{"role":"master","version":%q,"cli":{"oldest":"1.1.0"}}`, f.version)
	case startPath:
		if f.refuse != "" {
			w.WriteHeader(http.StatusUpgradeRequired)
			fmt.Fprintf(w, `{"error":%q,"oldest":"2.0.0","version":%q}`, f.refuse, f.version)
			return
		}
		f.started++
		var body struct{ Client string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.client = body.Client
		fmt.Fprintf(w, `{"deviceCode":"dc","userCode":"ABCD-EFGH","verificationUri":"%[1]s/cli/login","verificationUriComplete":"%[1]s/cli/login?code=ABCD-EFGH","expiresIn":600,"interval":5}`, f.server.URL)
	case tokenPath:
		var body struct{ DeviceCode string }
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body.DeviceCode != "dc" || len(f.polls) == 0 {
			w.WriteHeader(500)
			return
		}
		answer := f.polls[0]
		f.polls = f.polls[1:]
		switch answer {
		case "token":
			fmt.Fprint(w, `{"token":"mason_v1_k1.secret","key":{"id":"k1","name":"mason CLI: me@box","role":"admin"},"account":"paul"}`)
		case "anonymous":
			fmt.Fprint(w, `{"token":"mason_v1_k2.secret","key":{"id":"k2","name":"mason CLI: me@box","role":"developer"}}`)
		case "empty":
			fmt.Fprint(w, `{}`)
		case "teapot":
			w.WriteHeader(418)
			fmt.Fprint(w, `{"error":"short and stout"}`)
		default:
			w.WriteHeader(400)
			fmt.Fprintf(w, `{"error":%q}`, answer)
		}
	default:
		w.WriteHeader(404)
	}
}

type run struct {
	opts   Options
	out    *bytes.Buffer
	sleeps []time.Duration
	opened []string
}

func newRun(t *testing.T, f *fake, home string) *run {
	r := &run{out: &bytes.Buffer{}}
	r.opts = Options{
		Origin:     f.server.URL,
		Pin:        f.pin,
		Version:    "1.2.2",
		ConfigPath: filepath.Join(home, ".mason", "config.json"),
		Out:        r.out,
		Client:     "me@box",
		Sleep:      func(d time.Duration) { r.sleeps = append(r.sleeps, d) },
		Open:       func(u string) error { r.opened = append(r.opened, u); return nil },
		Desktop:    func() bool { return true },
	}
	return r
}

func load(t *testing.T, path string) *config.File {
	t.Helper()
	f, err := config.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func TestSignInPollsAndStoresTheTarget(t *testing.T) {
	f := newFake(t, "1.2.2", "authorization_pending", "slow_down", "authorization_pending", "token")
	home := t.TempDir()
	r := newRun(t, f, home)
	r.opts.Name = "scratch"
	if err := Run(context.Background(), r.opts); err != nil {
		t.Fatal(err)
	}
	want := []time.Duration{5 * time.Second, 5 * time.Second, 10 * time.Second, 10 * time.Second}
	if !reflect.DeepEqual(r.sleeps, want) {
		t.Errorf("sleeps = %v, want %v", r.sleeps, want)
	}
	complete := f.server.URL + "/cli/login?code=ABCD-EFGH"
	if got := r.out.String(); got != "Open "+complete+" and approve code ABCD-EFGH\nSigned in to scratch as paul (admin key k1)\n" {
		t.Errorf("out:\n%s", got)
	}
	if !reflect.DeepEqual(r.opened, []string{complete}) || f.client != "me@box" || f.headers.Get(client.VersionHeader) != "1.2.2" {
		t.Errorf("opened %v, client %q, headers %v", r.opened, f.client, f.headers)
	}
	c := load(t, r.opts.ConfigPath)
	if c.Targets["scratch"] != (config.Target{URL: f.server.URL, Pin: f.pin, Key: "mason_v1_k1.secret", KeyID: "k1", Node: "master"}) {
		t.Errorf("target = %+v", c.Targets["scratch"])
	}
	if c.Defaults != (config.Defaults{Test: "scratch", Builds: "scratch"}) {
		t.Errorf("the first target is not both defaults: %+v", c.Defaults)
	}
	st, _ := os.Stat(r.opts.ConfigPath)
	if st.Mode().Perm() != 0o600 {
		t.Errorf("mode %v", st.Mode().Perm())
	}

	// A second target, --default test, named by the host: only that default moves.
	f.polls = []string{"anonymous"}
	r2 := newRun(t, f, home)
	r2.opts.Defaults = []string{"test"}
	r2.opts.NoBrowser = true
	if err := Run(context.Background(), r2.opts); err != nil {
		t.Fatal(err)
	}
	c = load(t, r.opts.ConfigPath)
	if c.Defaults != (config.Defaults{Test: "127.0.0.1", Builds: "scratch"}) || c.Targets["127.0.0.1"].KeyID != "k2" {
		t.Errorf("after the second: %+v", c)
	}
	if len(r2.opened) != 0 {
		t.Errorf("--no-browser opened %v", r2.opened)
	}
	if !strings.HasSuffix(r2.out.String(), "Signed in to 127.0.0.1 (developer key k2)\n") {
		t.Errorf("out:\n%s", r2.out)
	}

	// Signing in again under a name says which key it replaced.
	f.polls = []string{"token"}
	r3 := newRun(t, f, home)
	r3.opts.Name = "127.0.0.1"
	r3.opts.Desktop = func() bool { return false }
	if err := Run(context.Background(), r3.opts); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(r3.out.String(), "This replaced the target's key k2, which still works until it is revoked on "+f.server.URL) || len(r3.opened) != 0 {
		t.Errorf("out:\n%s (opened %v)", r3.out, r3.opened)
	}
}

func TestDeniedAndExpiredStoreNothing(t *testing.T) {
	for answer, want := range map[string]error{"access_denied": ErrDenied, "expired_token": ErrExpired} {
		f := newFake(t, "1.2.2", "authorization_pending", answer)
		home := t.TempDir()
		r := newRun(t, f, home)
		if err := Run(context.Background(), r.opts); err != want {
			t.Errorf("%s: %v", answer, err)
		}
		if _, err := os.Stat(r.opts.ConfigPath); !os.IsNotExist(err) {
			t.Errorf("%s stored a config: %v", answer, err)
		}
	}
	if ErrDenied.Error() != "The sign-in was denied" {
		t.Error(ErrDenied)
	}
	// The CLI's own clock runs out.
	f := newFake(t, "1.2.2", "authorization_pending", "authorization_pending", "authorization_pending")
	r := newRun(t, f, t.TempDir())
	clock := time.Unix(0, 0)
	r.opts.Now = func() time.Time { return clock }
	r.opts.Sleep = func(d time.Duration) { clock = clock.Add(400 * time.Second) }
	if err := Run(context.Background(), r.opts); err != ErrExpired {
		t.Errorf("past expiresIn: %v", err)
	}
}

func TestOtherAnswers(t *testing.T) {
	for answer, want := range map[string]string{
		"teapot":     "HTTP 418: short and stout",
		"unexpected": "HTTP 400: unexpected",
		"empty":      "answered the sign-in without a key",
	} {
		f := newFake(t, "1.2.2", answer)
		r := newRun(t, f, t.TempDir())
		if err := Run(context.Background(), r.opts); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("%s: %v, want %q", answer, err, want)
		}
	}
	// The server goes away mid-poll.
	f := newFake(t, "1.2.2", "authorization_pending")
	r := newRun(t, f, t.TempDir())
	n := 0
	r.opts.Sleep = func(time.Duration) {
		if n++; n == 2 {
			f.server.Close()
		}
	}
	if err := Run(context.Background(), r.opts); err == nil || !strings.Contains(err.Error(), "cannot reach") {
		t.Errorf("gone: %v", err)
	}
}

func TestSignsInToAnOlderMajor(t *testing.T) {
	for _, node := range []string{"0.9.0", "0.9.0-rc.1", "dev"} {
		f := newFake(t, node, "token")
		r := newRun(t, f, t.TempDir())
		r.opts.Name = "far"
		if err := Run(context.Background(), r.opts); err != nil {
			t.Errorf("mason 1.2.2 to a node on %s: %v", node, err)
			continue
		}
		if got := load(t, r.opts.ConfigPath).Targets["far"]; got.KeyID != "k1" || f.started != 1 {
			t.Errorf("%s: target %+v, started %d", node, got, f.started)
		}
	}
}

// A node of a newer major refuses the CLI itself; its sentence is printed.
func TestANewerMajorRefuses(t *testing.T) {
	f := newFake(t, "2.0.1", "token")
	f.refuse = "This mason CLI (1.2.2) speaks Mason 1; this master runs 2.0.1. Run `mason update`."
	r := newRun(t, f, t.TempDir())
	err := Run(context.Background(), r.opts)
	var refused *client.VersionRefused
	if !errors.As(err, &refused) || !strings.HasPrefix(err.Error(), f.refuse) {
		t.Errorf("err = %v, want the node's own refusal", err)
	}
	if _, statErr := os.Stat(r.opts.ConfigPath); !os.IsNotExist(statErr) {
		t.Errorf("a refused sign-in wrote %s: %v", r.opts.ConfigPath, statErr)
	}
}

func TestRefusedBeforeStarting(t *testing.T) {
	f := newFake(t, "2.0.1")
	home := t.TempDir()
	for _, c := range []struct {
		mod  func(*Options)
		want string
	}{
		{func(o *Options) { o.Defaults = []string{"deploy"} }, `--default is test or builds, not "deploy"`},
		{func(o *Options) { o.Origin = "maple" }, "is not an http or https origin"},
		{func(o *Options) { o.Name = "a/b" }, "a target name has no slash or space"},
		{func(o *Options) { o.Pin = "sha256//x" }, "expected a pin like"},
		{func(o *Options) { o.Pin = "sha256//" + strings.Repeat("B", 43) + "=" }, "does not match the pin"},
	} {
		r := newRun(t, f, home)
		c.mod(&r.opts)
		if err := Run(context.Background(), r.opts); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%v, want %q", err, c.want)
		}
	}
	// A config.json mason refuses is refused before anyone approves.
	path := filepath.Join(home, ".mason", "config.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(`{"version":1}`), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := Run(context.Background(), newRun(t, f, home).opts); err == nil || !strings.Contains(err.Error(), "readable by others") || f.started != 0 {
		t.Errorf("open config: %v", err)
	}
	// A node from before CLI sign-in has no cli: the start is never asked.
	old := newFake(t, "1.2.1")
	old.noCLI = true
	r := newRun(t, old, t.TempDir())
	if err := Run(context.Background(), r.opts); err == nil || err.Error() != old.server.URL+" runs Mason 1.2.1, which predates mason login: update it, or use --key-file / MASON_API_KEY" || old.started != 0 {
		t.Errorf("no cli: %v (started %d)", err, old.started)
	}
	// The start itself fails.
	g := newFake(t, "1.2.2")
	r = newRun(t, g, t.TempDir())
	r.opts.Origin = g.server.URL + "/"
	g.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == startPath {
			w.WriteHeader(429)
			fmt.Fprint(w, `{"error":"Too many sign-ins"}`)
			return
		}
		g.serve(w, req)
	})
	if err := Run(context.Background(), r.opts); err == nil || err.Error() != "HTTP 429: Too many sign-ins" {
		t.Errorf("429: %v", err)
	}
}

func TestHostNamedTargetOfAnotherOrigin(t *testing.T) {
	f := newFake(t, "1.2.2", "token")
	home := t.TempDir()
	r := newRun(t, f, home)
	if err := Run(context.Background(), r.opts); err != nil {
		t.Fatal(err)
	}
	// The target is the same host on another port: refused before starting.
	path := r.opts.ConfigPath
	c := load(t, path)
	first := c.Targets["127.0.0.1"]
	moved := first
	moved.URL = "https://127.0.0.1:1"
	c.Targets["127.0.0.1"] = moved
	if err := config.Save(path, c); err != nil {
		t.Fatal(err)
	}
	started := f.started
	f.polls = []string{"token"}
	err := Run(context.Background(), newRun(t, f, home).opts)
	want := "the target 127.0.0.1 is https://127.0.0.1:1, not " + f.server.URL + ": pass --name to sign in to " + f.server.URL + " under another name"
	if err == nil || err.Error() != want || f.started != started {
		t.Errorf("other port: %v (started %d)", err, f.started-started)
	}
	if got := load(t, path).Targets["127.0.0.1"]; got != moved {
		t.Errorf("the first target changed: %+v", got)
	}
	// --name signs in beside it.
	r2 := newRun(t, f, home)
	r2.opts.Name = "second"
	if err := Run(context.Background(), r2.opts); err != nil {
		t.Fatal(err)
	}
	c = load(t, path)
	if c.Targets["127.0.0.1"] != moved || c.Targets["second"].URL != f.server.URL {
		t.Errorf("after --name: %+v", c.Targets)
	}
	// The same origin again replaces its target.
	c.Targets["127.0.0.1"] = first
	if err := config.Save(path, c); err != nil {
		t.Fatal(err)
	}
	f.polls = []string{"anonymous"}
	r3 := newRun(t, f, home)
	if err := Run(context.Background(), r3.opts); err != nil {
		t.Fatal(err)
	}
	if got := load(t, path).Targets["127.0.0.1"]; got.KeyID != "k2" || got.URL != f.server.URL {
		t.Errorf("same origin: %+v", got)
	}
	// A target of another origin stored while the person approves is kept.
	f.polls = []string{"token"}
	r4 := newRun(t, f, home)
	r4.opts.Sleep = func(time.Duration) {
		c := load(t, path)
		c.Targets["127.0.0.1"] = moved
		_ = config.Save(path, c)
	}
	// The key the master made is named, for the person to revoke.
	want = "the target 127.0.0.1 is https://127.0.0.1:1, not " + f.server.URL + ": pass --name to sign in to " + f.server.URL + " under another name; the key k1 was made on " + f.server.URL + " but not saved: revoke it with mason keys revoke k1 --target <a target signed in there>"
	if err := Run(context.Background(), r4.opts); err == nil || err.Error() != want {
		t.Errorf("stored while approving: %v", err)
	}
	if got := load(t, path).Targets["127.0.0.1"]; got != moved {
		t.Errorf("the other target changed: %+v", got)
	}
}

func TestStoreFailsOnARefusedConfig(t *testing.T) {
	f := newFake(t, "1.2.2", "token")
	home := t.TempDir()
	r := newRun(t, f, home)
	// config.json becomes unreadable while the person approves.
	r.opts.Sleep = func(time.Duration) {
		_ = os.MkdirAll(filepath.Dir(r.opts.ConfigPath), 0o700)
		_ = os.WriteFile(r.opts.ConfigPath, []byte("{"), 0o600)
	}
	if err := Run(context.Background(), r.opts); err == nil || !strings.Contains(err.Error(), "is not valid JSON") || !strings.Contains(err.Error(), "the key k1 was made on "+f.server.URL+" but not saved") {
		t.Errorf("Run = %v", err)
	}
	// Or cannot be written.
	f.polls = []string{"token"}
	blocker := filepath.Join(t.TempDir(), "file")
	_ = os.WriteFile(blocker, nil, 0o600)
	r = newRun(t, f, home)
	r.opts.ConfigPath = filepath.Join(blocker, "config.json")
	r.opts.Sleep = func(time.Duration) {}
	if err := Run(context.Background(), r.opts); err == nil {
		t.Error("Run under a file succeeded")
	}
}

func TestLabelDesktop(t *testing.T) {
	label := Label()
	host, _ := os.Hostname()
	if !strings.HasSuffix(label, "@"+host) && len(label) != clientMax {
		t.Errorf("Label = %q", label)
	}
	if len(label) > clientMax || !strings.Contains(label, "@") {
		t.Errorf("Label = %q", label)
	}
	// A long label is cut to 109 UTF-16 code units, the master's count,
	// between characters: never inside a multi-byte one.
	for _, c := range []struct{ in, want string }{
		{"short@box", "short@box"},
		{strings.Repeat("a", 120), strings.Repeat("a", 109)},
		{strings.Repeat("a", 108) + "é" + "b", strings.Repeat("a", 108) + "é"},
		{strings.Repeat("a", 107) + "é" + "日本", strings.Repeat("a", 107) + "é" + "日"},
		{strings.Repeat("a", 108) + "😀", strings.Repeat("a", 108)},
		{strings.Repeat("a", 107) + "😀" + "b", strings.Repeat("a", 107) + "😀"},
	} {
		got := fitLabel(c.in)
		if got != c.want || !utf8.ValidString(got) || len(utf16.Encode([]rune(got))) > clientMax {
			t.Errorf("fitLabel(%q) = %q", c.in, got)
		}
	}
	t.Setenv("DISPLAY", "")
	t.Setenv("WAYLAND_DISPLAY", "")
	_ = Desktop()
	t.Setenv("DISPLAY", ":0")
	if !Desktop() {
		t.Error("a display is a desktop")
	}
}

func TestRunUsesTheDefaults(t *testing.T) {
	// No Sleep, Now, Open or Desktop given: the real ones. An interval of
	// zero polls at once, and no desktop opens nothing.
	f := newFake(t, "1.2.2", "token")
	f.server.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path == startPath {
			fmt.Fprint(w, `{"deviceCode":"dc","userCode":"A","verificationUriComplete":"x","expiresIn":60,"interval":0}`)
			return
		}
		f.serve(w, req)
	})
	t.Setenv("DISPLAY", "")
	t.Setenv("WAYLAND_DISPLAY", "")
	o := Options{Origin: f.server.URL, Pin: f.pin, Version: "1.0.0", ConfigPath: filepath.Join(t.TempDir(), "c.json"), Out: &bytes.Buffer{}, NoBrowser: true}
	orig := time.Now()
	if err := Run(context.Background(), o); err != nil {
		t.Fatal(err)
	}
	if time.Since(orig) < 4*time.Second {
		t.Errorf("an interval of 0 did not wait the default 5 s")
	}
}

func TestOpenRunsTheDesktopOpener(t *testing.T) {
	bin := t.TempDir()
	mark := filepath.Join(bin, "opened")
	script := "#!/bin/sh\necho \"$1\" > " + mark + "\n"
	for _, name := range []string{"open", "xdg-open"} {
		if err := os.WriteFile(filepath.Join(bin, name), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", bin)
	if err := Open("https://m/cli/login?code=A"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 100; i++ {
		if data, err := os.ReadFile(mark); err == nil && string(data) == "https://m/cli/login?code=A\n" {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Error("the opener did not run")
}

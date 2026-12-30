package cli

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/rfb/rfbtest"
)

func initScripts(scripts ...any) map[string]any { return map[string]any{"initScripts": scripts} }

func source(text string) map[string]any { return map[string]any{"source": text} }

// wantBadField checks a refusal and its field.
func wantBadField(t *testing.T, name string, err error, field string) {
	t.Helper()
	var de *daemon.Error
	if !errors.As(err, &de) || de.Code != daemon.CodeUsage || de.Details["field"] != field {
		t.Errorf("%s: %v, want USAGE on %s", name, err, field)
	}
}

// A5 and A6: files from an absolute path and from flowDir, and the limits.
func TestLoadInitScripts(t *testing.T) {
	dir := t.TempDir()
	full := strings.Repeat("x", core.MaxInitScriptBytes)
	write(t, filepath.Join(dir, "a.js"), []byte("from a"))
	write(t, filepath.Join(dir, "full.js"), []byte(full))
	write(t, filepath.Join(dir, "over.js"), []byte(full+"x"))
	write(t, filepath.Join(dir, "latin1.js"), []byte("caf\xe9"))
	got, e := loadInitScripts(initScripts(
		map[string]any{"name": "one", "file": filepath.Join(dir, "a.js"), "allFrames": true}, "a.js", source(" text\n"), "full.js"), dir)
	want := []core.InitScript{{Name: "one", Source: "from a", AllFrames: true}, {Source: "from a"}, {Source: " text\n"}, {Source: full}}
	if e != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("%d scripts, %v", len(got), e)
	}
	if got, e := loadInitScripts(initScripts(source(full), source(full), source(full), source(full)), ""); e != nil || len(got) != 4 {
		t.Fatalf("16 MiB: %v", e)
	}
	for _, tc := range []struct {
		name, flowDir, field string
		scripts              []any
	}{
		{"relative without flowDir", "", "[0].file", []any{map[string]any{"file": "a.js"}}},
		{"missing", dir, "[1]", []any{"a.js", "gone.js"}},
		{"directory", dir, "[0]", []any{dir}},
		{"file over the size", dir, "[0]", []any{"over.js"}},
		{"source over the size", "", "[0].source", []any{source(full + "x")}},
		{"empty", "", "[0].source", []any{source("")}},
		{"file not UTF-8", dir, "[0]", []any{"latin1.js"}},
		{"source not UTF-8", "", "[0].source", []any{source("caf\xe9")}},
		{"name", "", "[0].name", []any{map[string]any{"source": "x", "name": strings.Repeat("n", 129)}}},
		{"total", dir, "", []any{"full.js", "full.js", "full.js", "full.js", source("x")}},
		{"shape", "", "[0]", []any{7}},
	} {
		_, e := loadInitScripts(initScripts(tc.scripts...), tc.flowDir)
		if e == nil {
			t.Errorf("%s passed", tc.name)
			continue
		}
		wantBadField(t, tc.name, e, "extra.initScripts"+tc.field)
		if len(e.Message) > 1000 {
			t.Errorf("%s: the message has %d bytes", tc.name, len(e.Message))
		}
	}
}

// A7: refused scripts start no browser, and accepted ones reach its driver.
func TestDaemonNewDriver_InitScripts(t *testing.T) {
	attach := func(cfg daemon.AttachConfig) error {
		_, _, cleanup, err := daemonNewDriver(context.Background(), "web-1", cfg)
		if err == nil {
			cleanup()
		}
		return err
	}
	extra := initScripts(source(""))
	browser := filepath.Join(t.TempDir(), "browser")
	started := browser + ".started"
	if err := os.WriteFile(browser, []byte("#!/bin/sh\ntouch '"+started+"'\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	extra["browser"] = browser
	wantBadField(t, "empty", attach(daemon.AttachConfig{Platform: "web", Extra: extra}), "extra.initScripts[0].source")
	if _, err := os.Stat(started); err == nil {
		t.Fatal("a browser started for refused scripts")
	}
	extra["initScripts"] = []any{source("ok")}
	if err := attach(daemon.AttachConfig{Platform: "web", Extra: extra}); err == nil {
		t.Error("a browser that exits attached")
	}
	if _, err := os.Stat(started); err != nil {
		t.Errorf("no browser started for accepted scripts: %v", err)
	}
	scripts := []core.InitScript{{Source: "ok"}}
	if got := buildWebDriverConfig(&RunConfig{InitScripts: scripts}).InitScripts; !reflect.DeepEqual(got, scripts) {
		t.Errorf("the driver's config has %v", got)
	}
}

// A8: only a browser takes them. Without them nothing changes.
func TestInitScripts_OtherDevices(t *testing.T) {
	computerEnv(t, rfbtest.Config{User: "paul", Password: "mac-pw"}, goodConfig, 0o600)
	t.Setenv(envMockDevices, "mock-1")
	for id, cfg := range map[string]daemon.AttachConfig{
		"emulator-5554": {Platform: "android"},
		"00008140-1":    {Platform: "ios"},
		"mock-1":        {Platform: "web"},
		"mock-2":        {Driver: "mock"},
		"mock-3":        {Platform: "web", Driver: "mock"},
		"mac":           {},
	} {
		cfg.Extra = initScripts(source("x"))
		_, _, _, err := daemonNewDriver(context.Background(), id, cfg)
		wantBadField(t, id, err, "extra.initScripts")
	}
	for _, id := range []string{"mock-1", "mac"} {
		for _, extra := range []map[string]any{nil, initScripts()} {
			_, _, cleanup, err := daemonNewDriver(context.Background(), id, daemon.AttachConfig{Extra: extra})
			if err != nil {
				t.Fatalf("%s without scripts: %v", id, err)
			}
			cleanup()
		}
	}
}

// 2.harness-review.1: a named pipe is no init script file on the way to a hub
// either: packed, or put in a packed file's place before the upload.
func TestUploadAttachFiles_NamedPipe(t *testing.T) {
	env := newHubEnv(t)
	pipe := filepath.Join(env.cwd, "pipe.js")
	if err := syscall.Mkfifo(pipe, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cfg := daemon.AttachConfig{Extra: initScripts(map[string]any{"file": pipe})}
	for name, call := range map[string]func() error{
		"attach": func() error {
			return uploadAttachFiles(ctx, env.c, &daemonOpts{Target: "h", JSON: true}, "mock-1", &cfg)
		},
		"upload": func() error {
			_, err := env.c.UploadBlob(ctx, "mock-1", strings.Repeat("a", 64), pipe, 5)
			return err
		},
	} {
		got := make(chan error, 1)
		go func() { got <- call() }()
		select {
		case err := <-got:
			var de *daemon.Error
			if !errors.As(err, &de) || de.Code != daemon.CodeUsage || !strings.Contains(de.Message, "pipe.js is not a file") {
				t.Errorf("%s: %v", name, err)
			}
			if name == "attach" && de != nil && de.Details["field"] != "extra.initScripts[0].file" {
				t.Errorf("%s names no field: %v", name, de.Details)
			}
		case <-ctx.Done():
			t.Fatalf("%s waits for the pipe", name)
		}
	}
}

// 3.harness-review.1: a lease file update answers the attach that was on file
// before and was kept, and never the one it was sent.
func TestLeaseFileUpdate_AnswersOnlyWhatWasOnFile(t *testing.T) {
	onFile := &daemon.AttachConfig{AppID: "on file"}
	sent := &daemon.AttachConfig{AppID: "sent", Extra: initScripts(source("text"))}
	stripped := &daemon.AttachConfig{AppID: "sent", Extra: initScripts(map[string]any{"sourceLeftOut": true})}
	other := leaseRecord{Hub: "h", Device: "other", ID: "o", Attach: &daemon.AttachConfig{AppID: "other"}}
	for state, had := range map[string][]leaseRecord{
		"no record":           {other},
		"a record":            {other, {Hub: "h", Device: "d", ID: "l"}},
		"a record and attach": {other, {Hub: "h", Device: "d", ID: "l", Attach: onFile}},
	} {
		for _, attach := range []*daemon.AttachConfig{nil, sent} {
			for _, keep := range []bool{false, true} {
				for _, replace := range []bool{false, true} {
					for _, drop := range []string{"", "l"} {
						what := fmt.Sprintf("%s, attach sent %t, keepAttach %t, replaceStarted %t, drop %q", state, attach != nil, keep, replace, drop)
						u := leaseFileUpdate{Hub: "h", Lease: daemon.Lease{ID: "l", Device: "d"}, Attach: attach, KeepAttach: keep, ReplaceStarted: replace, Drop: drop}
						var before *daemon.AttachConfig
						if len(had) > 1 {
							before = had[1].Attach
						}
						recorded := drop == "" && (len(had) > 1 || replace)
						var answer, after *daemon.AttachConfig
						if recorded {
							after = before
							if attach != nil && (!keep || before == nil) {
								after = stripped
							}
							if keep {
								answer = before
							}
						}
						left := u.apply(slices.Clone(had))
						if !reflect.DeepEqual(u.Attach, answer) {
							t.Errorf("%s: answered %+v, want %+v", what, u.Attach, answer)
						}
						if !reflect.DeepEqual(left[0], other) || (len(left) == 2) != recorded {
							t.Errorf("%s: left %+v", what, left)
						} else if recorded && !reflect.DeepEqual(left[1].Attach, after) {
							t.Errorf("%s: recorded %+v, want %+v", what, left[1].Attach, after)
						}
					}
				}
			}
		}
	}
}

// A11: leases.json and what lease-file-update prints hold no script's text.
func TestLeaseFile_KeepsNoScriptText(t *testing.T) {
	e := newE2E(t)
	t.Setenv(daemon.EnvHome, e.home)
	text := strings.Repeat("TOP-SECRET", 2<<20/10)
	attach := daemon.AttachConfig{AppID: "a", Extra: initScripts(
		map[string]any{"name": "big", "source": text, "allFrames": true}, map[string]any{"name": "f", "file": "/x/f.js"}, "/x/g.js")}
	want := initScripts(
		map[string]any{"name": "big", "sourceLeftOut": true, "allFrames": true}, map[string]any{"name": "f", "file": "/x/f.js"}, "/x/g.js")
	update := func(u leaseFileUpdate) string {
		cmd := exec.Command(e.bin, "lease-file-update")
		cmd.Env = e.env()
		in, _ := json.Marshal(u)
		cmd.Stdin = strings.NewReader(string(in))
		out, err := cmd.Output()
		if err != nil {
			t.Fatal(err)
		}
		return string(out)
	}
	check := func(what, printed string) {
		t.Helper()
		data, err := os.ReadFile(leasesPath())
		if err != nil || strings.Contains(string(data), "TOP-SECRET") || strings.Contains(printed, "TOP-SECRET") {
			t.Fatalf("%s: text kept (%d bytes on file, %d printed), %v", what, len(data), len(printed), err)
		}
		rec := findLease("h", "d")
		if rec == nil || rec.Attach == nil || rec.Attach.AppID != "a" || !reflect.DeepEqual(rec.Attach.Extra, want) {
			t.Fatalf("%s: %+v", what, rec)
		}
	}
	u := leaseFileUpdate{Hub: "h", Lease: daemon.Lease{ID: "l", Device: "d"}, Attach: &attach, ReplaceStarted: true}
	check("a new lease", update(u))
	u.Attach, u.KeepAttach = &daemon.AttachConfig{AppID: "ignored", Extra: initScripts(source(text))}, true
	printed := update(u)
	var out daemon.AttachConfig
	if err := json.Unmarshal([]byte(printed), &out); err != nil || !reflect.DeepEqual(out.Extra, want) {
		t.Fatalf("a reused attach printed %.200s, %v", printed, err)
	}
	check("a reused attach", printed)
	// 1.harness-review.2: with none on file it is recorded, and the answer
	// says that none was: the caller's own has the text.
	fresh := leaseFileUpdate{Hub: "h2", Lease: daemon.Lease{ID: "l2", Device: "d2"}, Attach: &attach, ReplaceStarted: true, KeepAttach: true}
	if got := update(fresh); got != "null\n" {
		t.Fatalf("a reused attach with none on file printed %.200s", got)
	}
	if rec := findLease("h2", "d2"); rec == nil || rec.Attach == nil || !reflect.DeepEqual(rec.Attach.Extra, want) {
		t.Fatalf("a reused attach with none on file: %+v", rec)
	}
	rememberAttach("h", "l", attach)
	check("rememberAttach", "")
	if attach.Extra["initScripts"].([]any)[0].(map[string]any)["source"] != text {
		t.Fatal("the caller's attach was written to")
	}
}

// restartedHub is a hub that lost its sessions: a command is refused until
// the device is attached again. It keeps the blobs and attaches it is sent.
type restartedHub struct {
	*httptest.Server
	mu       sync.Mutex
	attached bool
	attaches []daemon.AttachConfig
	blobs    map[string]string
	other    []string // what else it was asked, but for reads
}

func newRestartedHub(t *testing.T, grant, device string) *restartedHub {
	h := &restartedHub{blobs: map[string]string{}}
	h.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.mu.Lock()
		defer h.mu.Unlock()
		prefix := "/v1/devices/" + device
		switch {
		case r.URL.Path == "/v1/status":
			daemon.WriteJSON(w, 200, map[string]any{"ok": true, "daemon": map[string]string{"hub": "lab"}})
		case r.URL.Path == "/v1/leases/"+grant:
			daemon.WriteJSON(w, 200, daemon.LeaseResult{Lease: daemon.Lease{ID: grant, Device: device, State: daemon.LeaseActive, AwaitingAttach: !h.attached}})
		case strings.HasPrefix(r.URL.Path, prefix+"/blobs/"):
			name := path.Base(r.URL.Path)
			if r.Method == http.MethodHead {
				if _, ok := h.blobs[name]; !ok {
					w.WriteHeader(404)
				}
				return
			}
			data, _ := io.ReadAll(r.Body)
			h.blobs[name] = string(data)
			daemon.WriteJSON(w, 200, map[string]any{"ok": true, "complete": true})
		case r.URL.Path == prefix+"/attach":
			var cfg daemon.AttachConfig
			_ = json.NewDecoder(r.Body).Decode(&cfg)
			h.attaches, h.attached = append(h.attaches, cfg), true
			daemon.WriteJSON(w, 200, daemon.DeviceResult{Device: daemon.DeviceInfo{ID: device, Attached: true}})
		case strings.HasPrefix(r.URL.Path, prefix+"/commands/"):
			if !h.attached {
				daemon.WriteError(w, daemon.Errorf(daemon.CodeDeviceNotAttached, "detached"))
				return
			}
			daemon.WriteJSON(w, 200, map[string]any{"ok": true, "step": "tapOn"})
		case r.URL.Path == prefix:
			daemon.WriteJSON(w, 200, daemon.DeviceResult{Device: daemon.DeviceInfo{ID: device, Attached: h.attached}})
		default:
			h.other = append(h.other, r.Method+" "+r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(h.Close)
	return h
}

func (h *restartedHub) restart() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.attached, h.blobs = false, map[string]string{}
}

// text is what an uploaded file's ref holds.
func (h *restartedHub) text(ref string) string {
	hash, _, _ := strings.Cut(strings.TrimPrefix(ref, "blob:sha256:"), "/")
	return h.blobs[hash]
}

// A12: after a hub restart the CLI uploads the attach's files again, and the
// record keeps their paths.
func TestReattach_UploadsInitScripts(t *testing.T) {
	e := newE2E(t)
	t.Setenv(daemon.EnvHome, e.home)
	const grant, device = "grant-1", "web-1@lab"
	h := newRestartedHub(t, grant, device)
	a, b, app := filepath.Join(e.cwd, "a.js"), filepath.Join(e.cwd, "b.js"), filepath.Join(e.cwd, "x.apk")
	write(t, a, []byte("script a"))
	write(t, b, []byte("script b"))
	write(t, app, []byte("the app"))
	ref := "blob:sha256:" + strings.Repeat("a", 64) + "/c.js"
	saved := daemon.AttachConfig{AppFile: app, Extra: initScripts(map[string]any{"name": "a", "file": a}, b, ref, a)}
	recordLeaseTarget(h.URL, daemon.Lease{ID: grant, Device: device}, device)
	rememberAttach(h.URL, grant, saved)
	for restart := 1; restart <= 2; restart++ {
		h.restart()
		if r := e.run("tapOn", "x", "--device", device, "--target-hub="+h.URL); r.code != 0 || !strings.Contains(r.stderr, "the hub restarted") {
			t.Fatal(r)
		}
		if len(h.attaches) != restart || len(h.blobs) != 3 || len(h.other) != 0 {
			t.Fatalf("restart %d: %d attaches, %d blobs, %v", restart, len(h.attaches), len(h.blobs), h.other)
		}
		sent := h.attaches[restart-1]
		specs, bad := daemon.ParseInitScripts(sent.Extra)
		if bad != nil || len(specs) != 4 || h.text(sent.AppFile) != "the app" || specs[0].Name != "a" || h.text(specs[0].File) != "script a" ||
			h.text(specs[1].File) != "script b" || specs[2].File != ref || specs[3].File != specs[0].File {
			t.Fatalf("sent %+v, %v", sent, bad)
		}
		rec := findLease(h.URL, device)
		if rec == nil || rec.Attach == nil || rec.Attach.AppFile != app || fmt.Sprint(rec.Attach.Extra) != fmt.Sprint(saved.Extra) {
			t.Fatalf("on file: %+v", rec)
		}
	}
	// A file that is gone names its entry, and nothing is attached.
	h.restart()
	if err := os.Remove(b); err != nil {
		t.Fatal(err)
	}
	if r := e.run("tapOn", "x", "--device", device, "--json", "--target-hub="+h.URL); r.code == 0 || !strings.Contains(r.stdout+r.stderr, "extra.initScripts[1]") || len(h.attaches) != 2 {
		t.Fatal(r)
	}
}

// A11: a CLI command cannot attach again from a record whose text was left
// out: it says so and attaches nothing.
func TestReattach_RefusesLeftOutScripts(t *testing.T) {
	e := newE2E(t)
	t.Setenv(daemon.EnvHome, e.home)
	const grant, device = "grant-1", "web-1@lab"
	h := newRestartedHub(t, grant, device)
	recordLeaseTarget(h.URL, daemon.Lease{ID: grant, Device: device}, device)
	rememberAttach(h.URL, grant, daemon.AttachConfig{Extra: initScripts(
		map[string]any{"name": "marker", "source": "TOP-SECRET"}, "/x/g.js", source("TOP-SECRET"))})
	r := e.run("tapOn", "x", "--device", device, "--target-hub="+h.URL)
	if r.code == 0 || !strings.Contains(r.stderr, `"marker", number 3`) || !strings.Contains(r.stderr, "from the program that has them") {
		t.Fatal(r)
	}
	if len(h.attaches) != 0 || len(h.blobs) != 0 {
		t.Fatalf("attached %+v", h.attaches)
	}
}

// The command line gives a script as it is, also one that reads as YAML.
func TestOneShot_AddInitScriptKeepsTheText(t *testing.T) {
	for _, script := range []string{"[1, 2].forEach((n) => { window.n = n })", "{ window.a = 1 }", "1.50", "true"} {
		_, p := oneShotParse(t, "addInitScript", "--name", "a", "--script", script, "--allFrames", "--device", "d")
		v, err := buildStepValue(daemon.CommandSpecs["addInitScript"], p)
		m, _ := v.(map[string]any)
		if err != nil || m["script"] != script || m["name"] != "a" || m["allFrames"] != true {
			t.Errorf("%s: %#v %v", script, v, err)
		}
	}
}

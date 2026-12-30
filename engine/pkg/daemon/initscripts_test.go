package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
)

func extraOf(t *testing.T, text string) map[string]any {
	t.Helper()
	var extra map[string]any
	if err := json.Unmarshal([]byte(text), &extra); err != nil {
		t.Fatal(err)
	}
	return extra
}

// A1: every accepted shape.
func TestParseInitScripts_Shapes(t *testing.T) {
	got, e := ParseInitScripts(extraOf(t, `{"initScripts": [
		{"name": "a", "source": "one"},
		{"file": "blob:sha256:x/two.js", "allFrames": true},
		"three.js",
		{"source": "", "allFrames": false, "name": ""}]}`))
	field := func(i int, key string) string { return fmt.Sprintf("extra.initScripts[%d]%s", i, key) }
	want := []InitScriptSpec{
		{Name: "a", Source: "one", Field: field(0, ".source"), NameField: field(0, ".name")},
		{File: "blob:sha256:x/two.js", AllFrames: true, Field: field(1, ".file"), NameField: field(1, ".name")},
		{File: "three.js", Field: field(2, ""), NameField: field(2, ".name")},
		{Field: field(3, ".source"), NameField: field(3, ".name")},
	}
	if e != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("%+v, %v", got, e)
	}
	for _, none := range []map[string]any{nil, {}, {"initScripts": nil}, {"initScripts": []any{}}} {
		if got, e := ParseInitScripts(none); e != nil || len(got) != 0 {
			t.Errorf("%v: %v, %v", none, got, e)
		}
	}
	if _, e := ParseInitScripts(map[string]any{"initScripts": make32("x.js", 32)}); e != nil {
		t.Error(e)
	}
}

func make32(file string, n int) []any {
	out := make([]any, n)
	for i := range out {
		out[i] = file
	}
	return out
}

// A2: every refusal names its field and quotes no script.
func TestParseInitScripts_Refusals(t *testing.T) {
	const secret = "TOP-SECRET"
	for _, tc := range []struct{ scripts, field string }{
		{`"TOP-SECRET"`, ""},
		{`{"source": "TOP-SECRET"}`, ""},
		{`[7]`, "[0]"},
		{`[null]`, "[0]"},
		{`[{}]`, "[0]"},
		{`[{"name": "x"}]`, "[0]"},
		{`["a.js", {"source": "TOP-SECRET", "file": "b.js"}]`, "[1]"},
		{`[{"source": ["TOP-SECRET"]}]`, "[0].source"},
		{`[{"file": 1}]`, "[0].file"},
		{`[{"file": ""}]`, "[0].file"},
		{`[""]`, "[0]"},
		{`[{"source": "TOP-SECRET", "name": 1}]`, "[0].name"},
		{`[{"source": "TOP-SECRET", "allFrames": "yes"}]`, "[0].allFrames"},
		{`[{"source": "TOP-SECRET", "world": "x"}]`, "[0].world"},
		{`[{"name": "x", "sourceLeftOut": true}]`, "[0]"},
		{`[{"name": "x", "source": "TOP-SECRET"}, {"name": "x", "file": "b.js"}]`, "[1].name"},
		{`["TOP-SECRET` + strings.Repeat(" ", maxInitScriptPath) + `"]`, "[0]"},
	} {
		_, e := ParseInitScripts(extraOf(t, `{"initScripts": `+tc.scripts+`}`))
		if e == nil || e.Code != CodeUsage || e.Details["field"] != "extra.initScripts"+tc.field || strings.Contains(e.Message, secret) {
			t.Errorf("%.60s: %v", tc.scripts, e)
		}
	}
	if _, e := ParseInitScripts(map[string]any{"initScripts": make32("x.js", 33)}); e == nil || e.Details["field"] != "extra.initScripts" {
		t.Error("33 scripts passed")
	}
}

// A4: a blob is read from the session's copy, and the caller's extra is not
// written to.
func TestAttach_InitScriptBlobs(t *testing.T) {
	env := newCallerEnv(t, Config{Hub: handlerTestHub{NewTestHub()}, HTTPAddr: "127.0.0.1:7433", Token: "t"})
	ctx := context.Background()
	var got AttachConfig
	next := env.s.deps.NewDriver
	env.s.deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
		got = cfg
		return next(ctx, id, cfg)
	}
	js := []byte("window.x = 1")
	if _, err := env.remote.UploadBlob(ctx, "mock-1", sha(js), writeTemp(t, "a.js", js), int64(len(js))); err != nil {
		t.Fatal(err)
	}
	ref := "blob:sha256:" + sha(js) + "/a.js"
	attach := func(scripts ...any) error {
		_, err := env.remote.Attach(ctx, "mock-1", AttachConfig{Platform: "mock", Extra: map[string]any{"windowSize": "9x9", "initScripts": scripts}})
		return err
	}
	if err := attach(map[string]any{"name": "a", "file": ref}, ref, map[string]any{"source": "kept"}); err != nil {
		t.Fatal(err)
	}
	specs, e := ParseInitScripts(got.Extra)
	if e != nil || len(specs) != 3 || specs[0].Name != "a" || specs[2].Source != "kept" || got.Extra["windowSize"] != "9x9" {
		t.Fatalf("%+v, %v", specs, e)
	}
	for _, s := range specs[:2] {
		if data, err := os.ReadFile(s.File); err != nil || !bytes.Equal(data, js) || !filepath.IsAbs(s.File) {
			t.Fatalf("%q: %q, %v", s.File, data, err)
		}
	}
	if err := env.local.Detach(ctx, "mock-1"); err != nil {
		t.Fatal(err)
	}
	for scripts, code := range map[string]Code{"blob:sha256:" + sha([]byte("none")) + "/a.js": CodeUsage, "blob:sha256:zz/a.js": CodeForbidden} {
		err := attach(ref, map[string]any{"file": scripts})
		wantErrCode(t, err, code)
		var de *Error
		if errors.As(err, &de); de.Details["field"] != "extra.initScripts[1].file" {
			t.Errorf("%s: %v", scripts, de.Details)
		}
	}
	wantErrCode(t, attach(1), CodeUsage)

	cfg := AttachConfig{Extra: map[string]any{"initScripts": []any{map[string]any{"file": ref}, ref}}}
	before := fmt.Sprint(cfg.Extra)
	kept := cfg.Extra
	if e := env.s.mapAttachBlobs(&cfg, t.TempDir()); e != nil || fmt.Sprint(kept) != before || fmt.Sprint(cfg.Extra) == before {
		t.Fatalf("%v\n%v\n%v", e, kept, cfg.Extra)
	}
}

// A8: a cloud device runs none; an attach without them is unchanged.
func TestCloudAttach_RefusesInitScripts(t *testing.T) {
	e, _, _ := newInstallEnv(t)
	ctx := context.Background()
	dev := e.launch(cloudprov.CloudSpec{})
	_, err := e.c.Attach(ctx, dev.ID, AttachConfig{Extra: map[string]any{"initScripts": []any{map[string]any{"source": "x"}}}})
	var de *Error
	if !errors.As(err, &de) || de.Code != CodeUsage || de.Details["field"] != "extra.initScripts" {
		t.Fatal(err)
	}
	if _, err := e.c.Attach(ctx, dev.ID, AttachConfig{Extra: map[string]any{"initScripts": []any{}}}); err != nil {
		t.Fatal(err)
	}
}

// 1.review-perf.1: a session keeps none of its scripts' text, which is its
// driver's to hold.
func TestAttach_KeepsNoScriptText(t *testing.T) {
	env := newTestEnv(t, 0)
	const size = 4 << 20
	heap := func() int64 {
		runtime.GC()
		runtime.GC()
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		return int64(m.HeapAlloc)
	}
	before := heap()
	if _, err := env.c.Attach(context.Background(), "mock-1", AttachConfig{Platform: "mock", Extra: map[string]any{
		"initScripts": []any{
			map[string]any{"source": strings.Repeat("a", size)}, map[string]any{"source": strings.Repeat("b", size)},
			map[string]any{"source": strings.Repeat("c", size)}, map[string]any{"source": strings.Repeat("d", size)},
		}}}); err != nil {
		t.Fatal(err)
	}
	a := env.s.getAttached("mock-1")
	if grown := heap() - before; grown > size {
		t.Errorf("the heap holds %d bytes more with 16 MiB of scripts attached", grown)
	}
	runtime.KeepAlive(a)
}

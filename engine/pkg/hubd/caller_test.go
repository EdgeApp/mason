package hubd

import (
	"context"
	"net/http"
	"strings"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// fromAddr makes every request look as if it came from addr, as a TCP
// listener sees a LAN client.
func fromAddr(addr string, h http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.RemoteAddr = addr
		h.ServeHTTP(w, r)
	})
}

func wantErrCode(t *testing.T, err error, code daemon.Code) *daemon.Error {
	t.Helper()
	if err == nil {
		t.Fatalf("expected %s, got success", code)
	}
	if got := codeOf(t, err); got != code {
		t.Fatalf("code %s, want %s: %v", got, code, err)
	}
	de, _ := err.(*daemon.Error)
	return de
}

// A3: a remote caller's init scripts are text or uploaded files.
func TestCheckRemoteAttach_InitScripts(t *testing.T) {
	blob := "blob:sha256:" + strings.Repeat("a", 64) + "/a.js"
	for _, tc := range []struct {
		name   string
		script any
		code   daemon.Code
		field  string
	}{
		{"source", map[string]any{"source": "x"}, "", ""},
		{"blob", map[string]any{"file": blob}, "", ""},
		{"blob string", blob, "", ""},
		{"absolute path", map[string]any{"file": "/etc/passwd"}, daemon.CodeForbidden, ".file"},
		{"relative path", map[string]any{"file": "a.js"}, daemon.CodeForbidden, ".file"},
		{"path string", "a.js", daemon.CodeForbidden, ""},
		{"bundle", "bundle:sha256:" + strings.Repeat("a", 64) + "/a.js", daemon.CodeForbidden, ""},
		{"shape", map[string]any{"source": 1}, daemon.CodeUsage, ".source"},
	} {
		e := checkRemoteAttachTo(&daemon.AttachConfig{Platform: "web", Extra: map[string]any{"initScripts": []any{map[string]any{"source": "first"}, tc.script}}}, false, true)
		switch {
		case tc.code == "" && e != nil:
			t.Errorf("%s: %v", tc.name, e)
		case tc.code != "" && (e == nil || e.Code != tc.code || e.Details["field"] != "extra.initScripts[1]"+tc.field):
			t.Errorf("%s: %+v", tc.name, e)
		}
	}
}

// A3 and A10: the rule holds at the attach and, before a lease is granted, in
// a lease's attach. The lease file holds no text of an attach's scripts.
func TestBrowsers_InitScripts(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	ctx := context.Background()
	scripts := func(script any) *daemon.AttachConfig {
		return &daemon.AttachConfig{Platform: "web", Extra: map[string]any{"initScripts": []any{script}}}
	}
	for _, req := range []daemon.LeaseRequest{
		{Select: &daemon.LeaseSelector{Platform: "web"}, Attach: scripts("/etc/passwd")},
		{Device: "browser-gpu-1", Attach: scripts("a.js")},
	} {
		if _, err := env.remote.AcquireLease(ctx, req); codeOf(t, err) != daemon.CodeForbidden {
			t.Error(err)
		}
	}
	for _, ev := range env.s.Events().Recent("", 0) {
		if ev.Type == "lease.granted" {
			t.Fatalf("a refused attach leased %s", ev.Device)
		}
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "browser-gpu-1"})
	if _, err := env.remote.Attach(ctx, "browser-gpu-1", *scripts("/etc/passwd")); codeOf(t, err) != daemon.CodeForbidden {
		t.Error(err)
	}
	text := "TOP-SECRET" + strings.Repeat("x", 4<<20-10)
	if _, err := env.remote.Attach(ctx, "browser-gpu-1", *scripts(map[string]any{"source": text})); err != nil {
		t.Fatal(err)
	}
	if specs, e := daemon.ParseInitScripts(env.attachCfg("browser-gpu-1").Extra); e != nil || len(specs) != 1 || specs[0].Source != text {
		t.Fatalf("the driver got %d scripts, %v", len(specs), e)
	}
	if data := mustRead(t, LeasesPath(env.s.cfg.Name)); len(data) == 0 || strings.Contains(string(data), "TOP-SECRET") {
		t.Fatalf("the lease file has %d bytes", len(data))
	}
}

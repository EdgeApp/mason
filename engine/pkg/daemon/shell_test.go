package daemon

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// shellDumpsys is a fake `dumpsys package com.example.app`.
const shellDumpsys = `Packages:
  Package [com.example.app] (a1b2c3d):
    versionCode=4203 minSdk=24 targetSdk=35
    versionName=4.20.3
    lastUpdateTime=2026-11-30 10:12:44
    User 0: installed=true
      firstInstallTime=2026-10-01 08:00:01

Queries:
`

type shellCall struct{ id, platform, command string }

type shellEnv struct {
	t     *testing.T
	s     *Server
	h     http.Handler
	sink  *captureSink
	mu    sync.Mutex
	calls []shellCall
	// out and err are the fake shell's answer.
	out string
	err error
}

// newShellEnv is a daemon whose registry lists an Android phone, an iPhone,
// a browser and the computer, none attached; hub makes it a hub whose lease
// gate admits every request (the gate itself: TestShell_HubGate).
func newShellEnv(t *testing.T, hub bool) *shellEnv {
	t.Helper()
	return newShellEnvWith(t, func(cfg *Config) {
		if hub {
			cfg.Hub = handlerTestHub{NewTestHub()}
		}
	})
}

// newShellEnvWith is newShellEnv with its config changed by edit.
func newShellEnvWith(t *testing.T, edit func(*Config)) *shellEnv {
	t.Helper()
	t.Setenv(EnvHome, t.TempDir())
	var n int32
	env := &shellEnv{t: t, sink: &captureSink{}, out: shellDumpsys}
	deps := testDeps(&n, 0)
	deps.ListDevices = func(platform string) []DeviceInfo {
		all := []DeviceInfo{
			{ID: "FAKESERIAL01", Platform: "android", Kind: "device", Ready: true, State: "device"},
			{ID: "00000000-FAKE-UDID", Platform: "ios", Kind: "device", Ready: true, State: "connected"},
			{ID: "web-1", Platform: "web", Kind: "browser", Ready: true},
			{ID: ComputerID, Platform: ComputerPlatform, Kind: ComputerKind, Ready: true},
			{ID: "ios-attached", Platform: "ios", Kind: "simulator", Ready: true, State: "Booted"},
		}
		var out []DeviceInfo
		for _, d := range all {
			if platform == "" || d.Platform == platform {
				out = append(out, d)
			}
		}
		return out
	}
	deps.NewDriver = func(ctx context.Context, id string, cfg AttachConfig) (core.Driver, DriverInfo, func(), error) {
		return mock.New(mock.Config{Platform: cfg.Platform, DeviceID: id}),
			DriverInfo{DriverName: "mock", Device: report.Device{ID: id, Platform: cfg.Platform}, Platform: cfg.Platform, Kind: "simulator"}, func() {}, nil
	}
	deps.DeviceShell = func(ctx context.Context, id, platform, command string) (string, error) {
		env.mu.Lock()
		defer env.mu.Unlock()
		env.calls = append(env.calls, shellCall{id, platform, command})
		return env.out, env.err
	}
	cfg := Config{Name: "shelltest", ReportsDir: filepath.Join(t.TempDir(), "reports"), Audit: env.sink}
	edit(&cfg)
	env.s = New(cfg, deps)
	env.s.info = Info{Name: cfg.Name, PID: os.Getpid(), APIVersion: APIVersion, Version: "test"}
	t.Cleanup(env.s.detachAll)
	env.h = env.s.Handler()
	return env
}

func (e *shellEnv) post(id string, body any) answer {
	e.t.Helper()
	return do(e.t, e.h, "POST", "/v1/devices/"+id+"/shell", body, nil)
}

// refused checks a refusal's code and message, and that the shell never ran.
func (e *shellEnv) refused(a answer, code Code, contains string) {
	e.t.Helper()
	m := a.json(e.t)
	errBody, _ := m["error"].(map[string]any)
	if m["ok"] != false || errBody == nil || errBody["code"] != string(code) || !strings.Contains(errBody["message"].(string), contains) {
		e.t.Fatalf("want %s %q, got %d %s", code, contains, a.status, a.body)
	}
	if a.header.Get(HeaderErrorCode) != string(code) {
		e.t.Errorf("error code header %q", a.header.Get(HeaderErrorCode))
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	if len(e.calls) != 0 {
		e.t.Fatalf("the shell ran on a refusal: %+v", e.calls)
	}
}

var chromeQuery = map[string]any{"query": "packageInfo", "args": map[string]string{"package": "com.example.app"}}

func TestShell_NotAHub(t *testing.T) {
	env := newShellEnv(t, false)
	env.refused(env.post("FAKESERIAL01", chromeQuery), CodeLeaseRequired, "shell runs only on a leased device, and daemon shelltest is not a hub")
	recs := env.sink.all()
	if len(recs) != 1 || recs[0].Name != "shell:packageInfo" || recs[0].Kind != audit.KindCommand || recs[0].Result != audit.ResultFailed ||
		!strings.HasPrefix(recs[0].Error, "LEASE_REQUIRED: ") || argsJSON(t, recs[0]) != `{"args":{"package":"com.example.app"},"query":"packageInfo"}` {
		t.Fatalf("records: %+v", recs)
	}
}

func TestShell_Refusals(t *testing.T) {
	env := newShellEnv(t, true)
	for _, tc := range []struct {
		name, id string
		body     any
		code     Code
		contains string
		record   string
	}{
		{"a command field", "FAKESERIAL01", map[string]any{"command": "pm clear com.example.app"}, CodeForbidden,
			"shell runs named read-only queries only; a command string is refused", "shell"},
		{"a command beside a query", "FAKESERIAL01", map[string]any{"query": "packageInfo", "args": map[string]string{"package": "com.example.app"}, "argv": []string{"rm"}}, CodeForbidden,
			"a command string is refused", "shell:packageInfo"},
		{"off the allowlist", "FAKESERIAL01", map[string]any{"query": "rm", "args": map[string]string{}}, CodeForbidden,
			"shell: rm is not on the read-only allowlist (allowed: packageInfo)", "shell"},
		{"a query holding a newline", "FAKESERIAL01", map[string]any{"query": "packageInfo\nshell:forged"}, CodeForbidden,
			"is not on the read-only allowlist", "shell"},
		{"no query", "FAKESERIAL01", map[string]any{}, CodeUsage, "shell: query is required (allowed: packageInfo)", "shell"},
		{"no body", "FAKESERIAL01", "", CodeUsage, "query is required", "shell"},
		{"invalid JSON", "FAKESERIAL01", "{", CodeUsage, "invalid JSON body", "shell"},
		{"a non-string argument", "FAKESERIAL01", `{"query":"packageInfo","args":{"package":5}}`, CodeUsage, "invalid JSON body", "shell:packageInfo"},
		{"a bad package", "FAKESERIAL01", map[string]any{"query": "packageInfo", "args": map[string]string{"package": "com.example.app; reboot"}}, CodeUsage,
			"is not valid", "shell:packageInfo"},
		{"a missing package", "FAKESERIAL01", map[string]any{"query": "packageInfo"}, CodeUsage, "package is required", "shell:packageInfo"},
		{"an unknown argument", "FAKESERIAL01", map[string]any{"query": "packageInfo", "args": map[string]string{"package": "com.example.app", "user": "0"}}, CodeUsage,
			"unknown argument user", "shell:packageInfo"},
		{"an unknown device", "FAKESERIAL99", chromeQuery, CodeDeviceNotFound, "device FAKESERIAL99 not found", "shell:packageInfo"},
		{"an iPhone", "00000000-FAKE-UDID", chromeQuery, CodeUnsupported, "shell packageInfo runs on android devices, and 00000000-FAKE-UDID is ios", "shell:packageInfo"},
		{"a browser", "web-1", chromeQuery, CodeUnsupported, "is web", "shell:packageInfo"},
		{"the computer", ComputerID, chromeQuery, CodeUnsupported, "is " + ComputerPlatform, "shell:packageInfo"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env.t = t
			env.sink.reset()
			env.refused(env.post(tc.id, tc.body), tc.code, tc.contains)
			recs := env.sink.all()
			result := audit.ResultFailed
			if tc.code == CodeForbidden {
				result = audit.ResultRefused
			}
			if len(recs) != 1 || recs[0].Name != tc.record || !strings.HasPrefix(recs[0].DeviceID, tc.id+"@") || recs[0].Result != result ||
				!strings.HasPrefix(recs[0].Error, string(tc.code)+": ") {
				t.Fatalf("records: %+v", recs)
			}
		})
	}
	// The refused command, and a refused query, are on record as sent, in
	// the args.
	env.t = t
	env.sink.reset()
	env.post("FAKESERIAL01", map[string]any{"command": "pm clear com.example.app"})
	if recs := env.sink.all(); len(recs) != 1 || argsJSON(t, recs[0]) != `{"command":"pm clear com.example.app"}` {
		t.Fatalf("records: %+v", recs)
	}
	env.sink.reset()
	env.post("FAKESERIAL01", map[string]any{"query": "rm"})
	if recs := env.sink.all(); len(recs) != 1 || recs[0].Name != "shell" || argsJSON(t, recs[0]) != `{"query":"rm"}` {
		t.Fatalf("records: %+v", recs)
	}
}

func TestShell_AttachedNonAndroidIsUnsupported(t *testing.T) {
	env := newShellEnv(t, true)
	if a := do(t, env.h, "POST", "/v1/devices/ios-attached/attach", AttachConfig{Platform: "ios"}, nil); a.status != http.StatusOK {
		t.Fatalf("attach: %d %s", a.status, a.body)
	}
	env.refused(env.post("ios-attached", chromeQuery), CodeUnsupported, "ios-attached is ios")
}

func TestShell_DeviceFarmIsUsage(t *testing.T) {
	env := newShellEnv(t, true)
	env.s.remoteMu.Lock()
	env.s.remotes = map[string]*remoteDevice{"df-1": {id: "df-1"}}
	env.s.remoteMu.Unlock()
	t.Cleanup(func() {
		env.s.remoteMu.Lock()
		delete(env.s.remotes, "df-1")
		env.s.remoteMu.Unlock()
	})
	env.refused(env.post("df-1", chromeQuery), CodeUsage, "a Device Farm device has no device shell")
}

func TestShell_RunsOnAnUnattachedAndroid(t *testing.T) {
	env := newShellEnv(t, true)
	a := env.post("FAKESERIAL01", chromeQuery)
	if a.status != http.StatusOK {
		t.Fatalf("shell: %d %s", a.status, a.body)
	}
	m := a.json(t)
	data, _ := m["data"].(map[string]any)
	want := map[string]any{"query": "packageInfo", "package": "com.example.app", "versionName": "4.20.3", "versionCode": "4203",
		"firstInstallTime": "2026-10-01 08:00:01", "lastUpdateTime": "2026-11-30 10:12:44"}
	if m["ok"] != true || m["device"] != "FAKESERIAL01" || len(data) != len(want) {
		t.Fatalf("answer: %s", a.body)
	}
	for k, v := range want {
		if data[k] != v {
			t.Errorf("%s = %v, want %v", k, data[k], v)
		}
	}
	if len(env.calls) != 1 || env.calls[0] != (shellCall{"FAKESERIAL01", "android", "dumpsys package 'com.example.app'"}) {
		t.Fatalf("calls: %+v", env.calls)
	}
	recs := env.sink.all()
	if len(recs) != 1 || recs[0].Name != "shell:packageInfo" || recs[0].Result != audit.ResultOK || recs[0].Error != "" || !strings.HasPrefix(recs[0].DeviceID, "FAKESERIAL01@") {
		t.Fatalf("records: %+v", recs)
	}
}

func TestShell_DeviceAndParseFailures(t *testing.T) {
	env := newShellEnv(t, true)
	env.out, env.err = "", errors.New("adb: device offline")
	a := env.post("FAKESERIAL01", chromeQuery)
	if m := a.json(t); a.status < 300 || m["error"].(map[string]any)["code"] != string(CodeDeviceError) {
		t.Fatalf("device error: %d %s", a.status, a.body)
	}
	env.out, env.err = "Unable to find package: com.example.app\n", nil
	a = env.post("FAKESERIAL01", chromeQuery)
	if m := a.json(t); m["error"].(map[string]any)["code"] != string(CodeCommandFailed) ||
		m["error"].(map[string]any)["message"] != "package com.example.app is not installed" {
		t.Fatalf("not installed: %d %s", a.status, a.body)
	}
	// A daemon error from the hook (the discovery gate's) is kept.
	env.out, env.err = "", Errorf(CodeDeviceNotFound, "device FAKESERIAL01 not found (gate)")
	a = env.post("FAKESERIAL01", chromeQuery)
	if m := a.json(t); m["error"].(map[string]any)["code"] != string(CodeDeviceNotFound) {
		t.Fatalf("gate error: %d %s", a.status, a.body)
	}
	recs := env.sink.all()
	if len(recs) != 3 || recs[0].Result != audit.ResultFailed || !strings.HasPrefix(recs[1].Error, "COMMAND_FAILED: ") {
		t.Fatalf("records: %+v", recs)
	}
	// No hook: INTERNAL.
	env.s.deps.DeviceShell = nil
	a = env.post("FAKESERIAL01", chromeQuery)
	if m := a.json(t); m["error"].(map[string]any)["code"] != string(CodeInternal) {
		t.Fatalf("no hook: %d %s", a.status, a.body)
	}
}

func TestShell_ClientShell(t *testing.T) {
	env := newShellEnv(t, true)
	hs := httptest.NewServer(env.h)
	t.Cleanup(hs.Close)
	c := NewHTTPClient(hs.URL, "", nil)
	res, err := c.Shell(context.Background(), "FAKESERIAL01", "packageInfo", map[string]string{"package": "com.example.app"})
	if err != nil || !res.OK || res.Device != "FAKESERIAL01" || res.Data["versionCode"] != "4203" {
		t.Fatalf("Shell: %+v %v", res, err)
	}
	_, err = c.Shell(context.Background(), "FAKESERIAL01", "rm", nil)
	wantErrCode(t, err, CodeForbidden)
}

// TestShell_HubGate runs the route behind a real hub's lease gate, with
// front-socket principals as masond signs them.
func TestShell_HubGate(t *testing.T) {
	env := newShellEnvWith(t, func(cfg *Config) {
		cfg.Hub, cfg.HubName, cfg.PrincipalKey, cfg.VerifyPrincipal = NewTestHub(), "scratch", []byte("k"), fakeVerify
		cfg.DeviceConfig = daemontest.DeviceConfig(t, "FAKESERIAL01")
	})
	perms := ":" + PermTestDevicesRead + "," + PermTestDevicesLease
	front := func(principal string) *Client {
		h := env.s.FrontHandler()
		hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			r.Header.Set(HeaderPrincipal, principal)
			h.ServeHTTP(w, r)
		}))
		t.Cleanup(hs.Close)
		return NewHTTPClient(hs.URL, "", nil)
	}
	holder, other := front("good:key:7:developer"+perms), front("good:key:8:developer"+perms)
	ctx := context.Background()
	args := map[string]string{"package": "com.example.app"}

	// No lease: refused before the handler.
	_, err := holder.Shell(ctx, "FAKESERIAL01", "packageInfo", args)
	wantErrCode(t, err, CodeLeaseRequired)
	lease, err := holder.AcquireLease(ctx, LeaseRequest{Device: "FAKESERIAL01", Holder: "shell test"})
	if err != nil {
		t.Fatal(err)
	}
	// Another principal sending the holder's lease.
	other.SetLease("FAKESERIAL01", lease.Lease.ID)
	_, err = other.Shell(ctx, "FAKESERIAL01", "packageInfo", args)
	if de := wantErrCode(t, err, CodeForbidden); de.Message != "lease "+lease.Lease.ID+" is held by key:7" {
		t.Fatalf("other principal: %v", de)
	}
	if len(env.calls) != 0 {
		t.Fatalf("the shell ran: %+v", env.calls)
	}
	// The holder.
	holder.SetLease("FAKESERIAL01", lease.Lease.ID)
	res, err := holder.Shell(ctx, "FAKESERIAL01", "packageInfo", args)
	if err != nil || res.Data["versionName"] != "4.20.3" || len(env.calls) != 1 {
		t.Fatalf("holder: %+v %v %+v", res, err, env.calls)
	}
	recs := env.sink.all()
	// The gate's two refusals, the lease, and the query under it.
	if len(recs) != 4 || recs[0].Name != "lease.refused" || recs[2].Name != "lease.refused" || recs[2].Principal != "key:8" ||
		recs[3].Principal != "key:7" || recs[3].Name != "shell:packageInfo" || recs[3].Result != audit.ResultOK || recs[3].LeaseID == "" {
		t.Fatalf("records: %+v", recs)
	}
	// An ended lease.
	if _, err := holder.ReleaseLease(ctx, lease.Lease.ID); err != nil {
		t.Fatal(err)
	}
	holder.SetLease("FAKESERIAL01", lease.Lease.ID)
	_, err = holder.Shell(ctx, "FAKESERIAL01", "packageInfo", args)
	wantErrCode(t, err, CodeLeaseExpired)
	if len(env.calls) != 1 {
		t.Fatalf("the shell ran without a lease: %+v", env.calls)
	}
}

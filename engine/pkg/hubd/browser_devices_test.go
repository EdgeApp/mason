package hubd

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/browsers"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/browser/cdp"
	"github.com/devicelab-dev/maestro-runner/pkg/netshape"
)

// browserEnv is a hub with a browser pool on a stored Mac-like probe (U1),
// config.json asking for counts, and every attach's config recorded.
type browserEnv struct {
	*hubEnv
	pool   *browsers.Pool
	probes atomic.Int32

	mu       sync.Mutex
	attaches map[string]daemon.AttachConfig
	// fp, when set, is the fingerprint each opened driver reports.
	fp string
	// afterCounts, when set, runs once the pool has read config.json's
	// counts, before it lists from them.
	afterCounts atomic.Pointer[func()]
}

const storedFP = "Chrome/158.0|apple|m-series|1.0"

func macProbeJSON() cdp.ProbeResult {
	return cdp.ProbeResult{State: cdp.ProbeOK, Source: cdp.SourceChrome, Browser: "Chrome/158.0", Binary: "/opt/chrome/chrome",
		GPUBackend: []string{"--use-angle=metal"}, GPU: true, VideoDecode: true, HEVC: true, Fingerprint: storedFP, CheckedAt: time.Now()}
}

// fpDriver is a driver whose browser reports a fingerprint.
type fpDriver struct {
	core.Driver
	fp  string
	off bool
}

func (d *fpDriver) Fingerprint() (string, error) { return d.fp, nil }

// GPUOff is true for a Generic browser, which launches with the GPU off.
func (d *fpDriver) GPUOff() bool { return d.off }

func newBrowserEnv(t *testing.T, browsersBlock string, probe cdp.ProbeResult, mutate ...func(*daemon.Config)) *browserEnv {
	t.Helper()
	be := &browserEnv{attaches: map[string]daemon.AttachConfig{}}
	var hubCfg daemon.Config
	for _, m := range mutate {
		m(&hubCfg)
	}
	be.hubEnv = newHubEnvWith(t, hubCfg, func(s *Server, deps daemon.Deps) daemon.Deps {
		home := daemon.Home()
		data, _ := json.Marshal(probe)
		if err := os.WriteFile(filepath.Join(home, browsers.ProbeFile), data, 0o600); err != nil {
			t.Fatal(err)
		}
		var ids []map[string]string
		for _, id := range hubEnvShared {
			ids = append(ids, map[string]string{"id": id})
		}
		cfg, _ := json.Marshal(map[string]any{"hubDevices": ids, "browsers": json.RawMessage(browsersBlock)})
		if err := os.WriteFile(daemon.DeviceConfigPath(""), cfg, 0o600); err != nil {
			t.Fatal(err)
		}
		counts := func() netshape.Browsers {
			c := s.BrowserCounts()
			if f := be.afterCounts.Load(); f != nil {
				(*f)()
			}
			return c
		}
		be.pool = browsers.New(browsers.Options{Home: home, Counts: counts, Logf: t.Logf,
			Probe: func(context.Context, cdp.ProbeOptions) cdp.ProbeResult {
				be.probes.Add(1)
				r := probe
				r.Fingerprint = "probed"
				return r
			}})
		ctx, cancel := context.WithCancel(context.Background())
		t.Cleanup(func() { cancel(); be.pool.Close() })
		be.pool.Start(ctx)
		inner := deps.NewDriver
		deps.NewDriver = func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			be.mu.Lock()
			be.attaches[id] = cfg
			fp := be.fp
			be.mu.Unlock()
			d, info, cleanup, err := inner(ctx, id, cfg)
			if err == nil && fp != "" {
				d = &fpDriver{Driver: d, fp: fp, off: strings.HasPrefix(id, "browser-generic-")}
			}
			return d, info, cleanup, err
		}
		return s.UseBrowsers(be.pool, deps)
	})
	return be
}

func (be *browserEnv) attachCfg(id string) daemon.AttachConfig {
	be.mu.Lock()
	defer be.mu.Unlock()
	return be.attaches[id]
}

const allSets = `{"generic": 2, "gpu": 1, "videoDecode": 1, "hevc": 1}`

// U13: the least capable free browser that matches: a gpu selector takes
// the GPU browser, then the video one, then the HEVC one, and never a
// Generic one; a web selector takes a Generic browser first.
func TestBrowsers_SelectorTakesLeastCapable(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	sel := &daemon.LeaseSelector{Platform: "web", Features: []string{"gpu"}}
	for _, want := range []string{"browser-gpu-1", "browser-video-1", "browser-hevc-1"} {
		if got := env.lease(env.local, daemon.LeaseRequest{Select: sel}).Lease.Device; got != want {
			t.Fatalf("gpu lease got %s, want %s", got, want)
		}
	}
	_, err := env.local.AcquireLease(context.Background(), daemon.LeaseRequest{Select: sel})
	if codeOf(t, err) != daemon.CodeDeviceInUse || strings.Contains(err.Error(), "generic") {
		t.Fatalf("fourth gpu lease: %v", err)
	}
	if got := env.lease(env.local, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "web"}}).Lease.Device; got != "browser-generic-1" {
		t.Fatalf("web lease got %s", got)
	}
	// Features alone, with no platform, pick a browser too.
	_, err = env.local.AcquireLease(context.Background(), daemon.LeaseRequest{Select: &daemon.LeaseSelector{Features: []string{"hevc"}}})
	if codeOf(t, err) != daemon.CodeDeviceInUse {
		t.Fatalf("hevc lease with every hevc browser held: %v", err)
	}
	// A selector for phones never lands on a browser.
	if got := env.lease(env.local, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "mock"}}).Lease.Device; daemon.IsBrowserID(got) {
		t.Fatalf("mock lease got %s", got)
	}
}

// U14: a reservation by features takes the least capable browser too, and
// select.features passes the strict decode.
func TestBrowsers_ReservationTakesLeastCapable(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	l := env.mustReserve(env.local, daemon.ReservationRequest{Select: &daemon.LeaseSelector{Features: []string{"videoDecode"}},
		StartAt: env.at(time.Hour), TTLSec: 600})
	if l.Device != "browser-video-1" {
		t.Fatalf("reservation got %s", l.Device)
	}
}

// U15, U16: a remote caller attaches a listed browser as web; the hub
// overlays the pool's binary, headless, the set's GPU mode and the lease's
// profile, which a detach and re-attach keep and the lease's end removes.
func TestBrowsers_RemoteAttachOverlayAndProfile(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	ctx := context.Background()
	res := env.lease(env.remote, daemon.LeaseRequest{Device: "browser-gpu-1"})
	if _, err := env.remote.Attach(ctx, "browser-gpu-1", daemon.AttachConfig{Platform: "web", Extra: map[string]any{"windowSize": "800x600"}}); err != nil {
		t.Fatal(err)
	}
	cfg := env.attachCfg("browser-gpu-1")
	profile := filepath.Join(env.pool.ProfileRoot(), res.Lease.ID)
	backend, _ := cfg.Extra["gpuBackend"].([]any)
	if cfg.Platform != "web" || cfg.Driver != "cdp" || cfg.Extra["browser"] != "/opt/chrome/chrome" || cfg.Extra["headed"] != false ||
		cfg.Extra["gpu"] != "on" || len(backend) != 1 || backend[0] != "--use-angle=metal" ||
		cfg.Extra["userDataDir"] != profile || cfg.Extra["windowSize"] != "800x600" || cfg.Extra["webOnly"] != true {
		t.Fatalf("attach config: %+v", cfg)
	}
	if st, err := os.Stat(profile); err != nil || !st.IsDir() || st.Mode().Perm() != 0o700 {
		t.Fatalf("profile %s: %v %v", profile, st, err)
	}
	if err := env.remote.Detach(ctx, "browser-gpu-1"); err != nil {
		t.Fatal(err)
	}
	if _, err := env.remote.Attach(ctx, "browser-gpu-1", daemon.AttachConfig{}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(profile); err != nil {
		t.Fatalf("a re-attach under the lease lost its profile: %v", err)
	}
	if _, err := env.remote.ReleaseLease(ctx, res.Lease.ID); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { _, err := os.Stat(profile); return os.IsNotExist(err) })

	// A Generic browser starts with the GPU off, and no backend.
	res = env.lease(env.remote, daemon.LeaseRequest{Device: "browser-generic-2", Attach: &daemon.AttachConfig{Platform: "web"}})
	if cfg := env.attachCfg("browser-generic-2"); cfg.Extra["gpu"] != "off" || len(cfg.Extra["gpuBackend"].([]any)) != 0 {
		t.Fatalf("generic attach config: %+v", cfg)
	}
	// The sweeper's expiry removes the profile too.
	profile = filepath.Join(env.pool.ProfileRoot(), res.Lease.ID)
	if _, err := os.Stat(profile); err != nil {
		t.Fatal(err)
	}
	env.clock.advance(9 * time.Hour)
	env.sweep()
	waitFor(t, func() bool { _, err := os.Stat(profile); return os.IsNotExist(err) })
}

// U15: what a remote caller may not set on a browser, and what stays
// refused around it.
func TestBrowsers_RemoteAttachRefusals(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	ctx := context.Background()
	env.lease(env.remote, daemon.LeaseRequest{Device: "browser-hevc-1"})
	for field, cfg := range map[string]daemon.AttachConfig{
		"extra.browser":     {Platform: "web", Extra: map[string]any{"browser": "/bin/sh"}},
		"extra.userDataDir": {Platform: "web", Extra: map[string]any{"userDataDir": "/tmp/x"}},
		"extra.headed":      {Platform: "web", Extra: map[string]any{"headed": true}},
		"extra.gpu":         {Platform: "web", Extra: map[string]any{"gpu": "off"}},
		"extra.gpuBackend":  {Platform: "web", Extra: map[string]any{"gpuBackend": []any{"--use-gl=egl"}}},
		"extra.browserArgs": {Platform: "web", Extra: map[string]any{"browserArgs": []any{}}},
		"platform":          {Platform: "android"},
		"driver":            {Platform: "web", Driver: "playwright"},
		// The start URL is a web address: never the host's files or
		// the browser's own pages.
		"appId": {Platform: "web", AppID: "file:///etc/hosts"},
		"url":   {Platform: "web", URL: "chrome://settings"},
	} {
		_, err := env.remote.Attach(ctx, "browser-hevc-1", cfg)
		var de *daemon.Error
		if codeOf(t, err) != daemon.CodeForbidden || !asErr(err, &de) || de.Details["field"] != field {
			t.Errorf("%s: %v", field, err)
		}
	}
	// A web attach to anything but a listed browser stays refused.
	if e := checkRemoteAttachTo(&daemon.AttachConfig{Platform: "web"}, false, false); e == nil || e.Code != daemon.CodeForbidden {
		t.Fatalf("web-1: %v", e)
	}
	if _, err := env.remote.Attach(ctx, "browser-gpu-9", daemon.AttachConfig{Platform: "web"}); err == nil {
		t.Fatal("an unlisted browser id attached")
	}
	// The computer and Appium rules hold for a browser too.
	if e := checkRemoteAttachTo(&daemon.AttachConfig{Platform: "macos"}, false, true); e == nil || e.Code != daemon.CodeForbidden {
		t.Fatalf("computer: %v", e)
	}
	if e := checkRemoteAttachTo(&daemon.AttachConfig{Driver: "appium"}, false, true); e == nil || e.Details["field"] != "driver" {
		t.Fatalf("appium: %v", e)
	}
	// A local caller's attach gets the pool's settings over its own.
	env.lease(env.local, daemon.LeaseRequest{Device: "browser-gpu-1"})
	if _, err := env.local.Attach(ctx, "browser-gpu-1", daemon.AttachConfig{Platform: "web", Extra: map[string]any{"headed": true, "browser": "/bin/sh"}}); err != nil {
		t.Fatal(err)
	}
	if cfg := env.attachCfg("browser-gpu-1"); cfg.Extra["headed"] != false || cfg.Extra["browser"] != "/opt/chrome/chrome" {
		t.Fatalf("local attach config: %+v", cfg)
	}
	// Only a remote caller's browser is web-only, and a web start URL is
	// fine for one.
	if cfg := env.attachCfg("browser-gpu-1"); cfg.Extra["webOnly"] != nil {
		t.Fatalf("a local attach is web-only: %+v", cfg)
	}
	if _, err := env.remote.Attach(ctx, "browser-hevc-1", daemon.AttachConfig{Platform: "web", AppID: "https://example.com/app"}); err != nil {
		t.Fatal(err)
	}
	if cfg := env.attachCfg("browser-hevc-1"); cfg.Extra["webOnly"] != true || cfg.AppID != "https://example.com/app" {
		t.Fatalf("remote attach config: %+v", cfg)
	}
}

// 6.harness-review.6: a remote lease request whose attach breaks the
// browser rules, and that can land on a browser only (by features,
// platform web, kind browser or a browser's id), is refused before any
// device is leased: no grant is published and the browsers stay free. A
// selector that may land on a phone keeps a bundle id as its appId.
func TestBrowsers_RemoteLeaseChecksBrowserAttachFirst(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	ctx := context.Background()
	for name, req := range map[string]daemon.LeaseRequest{
		"features": {Select: &daemon.LeaseSelector{Features: []string{"gpu"}}, Attach: &daemon.AttachConfig{URL: "file:///etc/passwd"}},
		"web":      {Select: &daemon.LeaseSelector{Platform: "web"}, Attach: &daemon.AttachConfig{AppID: "chrome://settings"}},
		"kind":     {Select: &daemon.LeaseSelector{Kind: daemon.BrowserKind}, Attach: &daemon.AttachConfig{Platform: "web", Driver: "playwright"}},
		"id":       {Device: "browser-gpu-1", Attach: &daemon.AttachConfig{Platform: "web", URL: "file:///etc/hosts"}},
	} {
		_, err := env.remote.AcquireLease(ctx, req)
		if codeOf(t, err) != daemon.CodeForbidden {
			t.Errorf("%s: %v", name, err)
		}
	}
	for _, ev := range env.s.Events().Recent("", 0) {
		if ev.Type == "lease.granted" {
			t.Fatalf("a refused attach leased %s", ev.Device)
		}
	}
	// Features with another platform match nothing: not found, as before.
	_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Features: []string{"gpu"}, Platform: "android"},
		Attach: &daemon.AttachConfig{Platform: "android"}})
	if codeOf(t, err) != daemon.CodeDeviceNotFound {
		t.Fatalf("features on android: %v", err)
	}
	if got := env.lease(env.remote, daemon.LeaseRequest{Device: "browser-gpu-1"}).Lease.Device; got != "browser-gpu-1" {
		t.Fatalf("browser-gpu-1 is not free: %s", got)
	}
	if got := env.lease(env.remote, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "mock"},
		Attach: &daemon.AttachConfig{Platform: "mock", AppID: "com.example.app"}}).Lease.Device; daemon.IsBrowserID(got) {
		t.Fatalf("a phone selector got %s", got)
	}
}

// 7.harness-review.1: a remote caller's start URL reads none of the hub's
// environment. The hub checks it as the browser will get it, expanded
// with the caller's env and --pass-env names alone, and hands the driver
// an attach that imports nothing else (the cli test
// TestBuildWebDriverConfig_HubAttachReadsNoHostEnv expands it).
func TestBrowsers_RemoteStartURLReadsNoHubEnv(t *testing.T) {
	t.Setenv("MASON_TEST_HUB_ONLY", "file:///hub-only-value")
	t.Setenv("MASON_TEST_PASSED", "file:///passed")
	env := newBrowserEnv(t, allSets, macProbeJSON(), func(c *daemon.Config) { c.PassEnv = []string{"MASON_TEST_PASSED"} })
	ctx := context.Background()
	env.lease(env.remote, daemon.LeaseRequest{Device: "browser-gpu-1"})
	// A name only the hub's environment holds expands to nothing: the
	// attach goes ahead, and the value is in no error.
	if _, err := env.remote.Attach(ctx, "browser-gpu-1", daemon.AttachConfig{Platform: "web", AppID: "https://example.test/?t=${MASON_TEST_HUB_ONLY}"}); err != nil {
		t.Fatal(err)
	}
	cfg := env.attachCfg("browser-gpu-1")
	if cfg.ImportEnv || !slices.Equal(cfg.PassEnv, []string{"MASON_TEST_PASSED"}) {
		t.Fatalf("the driver may read the hub's environment: importEnv %v passEnv %v", cfg.ImportEnv, cfg.PassEnv)
	}
	if err := env.remote.Detach(ctx, "browser-gpu-1"); err != nil {
		t.Fatal(err)
	}
	// The caller's env expands: a portable ${BASE_URL} attaches, and a
	// non-web one is refused, as is a --pass-env name's.
	if _, err := env.remote.Attach(ctx, "browser-gpu-1", daemon.AttachConfig{Platform: "web", AppID: "${BASE_URL}",
		Env: map[string]string{"BASE_URL": "https://example.test/app"}}); err != nil {
		t.Fatalf("${BASE_URL} with env: %v", err)
	}
	// 8.harness-review.1: the driver opens the URL the hub checked, with
	// no ${ left for it to evaluate; the appId stays the caller's
	// template (sec-data.1).
	if got := env.attachCfg("browser-gpu-1"); got.StartURL == nil || *got.StartURL != "https://example.test/app" || got.AppID != "${BASE_URL}" {
		t.Fatalf("the driver got appId %q, start URL %v", got.AppID, got.StartURL)
	}
	if err := env.remote.Detach(ctx, "browser-gpu-1"); err != nil {
		t.Fatal(err)
	}
	for name, cfg := range map[string]daemon.AttachConfig{
		"env":      {Platform: "web", AppID: "${BASE_URL}", Env: map[string]string{"BASE_URL": "file:///etc/hosts"}},
		"pass-env": {Platform: "web", URL: "${MASON_TEST_PASSED}"},
	} {
		_, err := env.remote.Attach(ctx, "browser-gpu-1", cfg)
		if codeOf(t, err) != daemon.CodeForbidden {
			t.Errorf("%s: %v", name, err)
		}
	}
	_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "browser-hevc-1",
		Attach: &daemon.AttachConfig{AppID: "${BASE_URL}", Env: map[string]string{"BASE_URL": "chrome://settings"}}})
	if codeOf(t, err) != daemon.CodeForbidden {
		t.Errorf("lease with a non-web ${BASE_URL}: %v", err)
	}
	// The hub-only name as the whole start URL: empty, so nothing to
	// refuse and nothing read.
	_, err = env.remote.Attach(ctx, "browser-gpu-1", daemon.AttachConfig{Platform: "web", AppID: "${MASON_TEST_HUB_ONLY}"})
	if err != nil && strings.Contains(err.Error(), "hub-only-value") {
		t.Fatalf("the hub's value reached the caller: %v", err)
	}
}

// 8.harness-review.1: before a lease is granted the hub runs none of a
// remote caller's JavaScript. A start URL whose ${…} is anything but a
// plain name (an endless loop, a call into the http module) is refused
// at once, in the lease request and in an attach, and nothing is leased.
func TestBrowsers_RemoteStartURLRunsNoJS(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	ctx := context.Background()
	exprs := []string{
		"${(function(){while(true){}})()}",
		"https://example.test/${http.get('http://192.0.2.1/')}",
		"${while(true){}}",
		"${BASE_URL || 'https://example.test'}",
		"https://example.test/${BASE_URL",
	}
	run := func(name string, f func() error) {
		t.Helper()
		done := make(chan error, 1)
		go func() { done <- f() }()
		select {
		case err := <-done:
			if codeOf(t, err) != daemon.CodeForbidden {
				t.Errorf("%s: %v", name, err)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: the hub ran the caller's expression", name)
		}
	}
	for _, u := range exprs {
		run("lease "+u, func() error {
			_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Features: []string{"gpu"}},
				Attach: &daemon.AttachConfig{URL: u, Env: map[string]string{"BASE_URL": "https://example.test"}}})
			return err
		})
	}
	for _, ev := range env.s.Events().Recent("", 0) {
		if ev.Type == "lease.granted" {
			t.Fatalf("a refused start URL leased %s", ev.Device)
		}
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "browser-gpu-1"})
	for _, u := range exprs {
		run("attach "+u, func() error {
			_, err := env.remote.Attach(ctx, "browser-gpu-1", daemon.AttachConfig{Platform: "web", AppID: u})
			return err
		})
	}
	// A name whose value brings a new ${ in is refused too: the driver
	// would evaluate it.
	run("value", func() error {
		_, err := env.remote.Attach(ctx, "browser-gpu-1", daemon.AttachConfig{Platform: "web", AppID: "${A}",
			Env: map[string]string{"A": "${while(true){}}"}})
		return err
	})
	// A value and the text after it that build a new ${ between them are
	// refused too (9.harness-review.1).
	run("assembled", func() error {
		_, err := env.remote.Attach(ctx, "browser-gpu-1", daemon.AttachConfig{Platform: "web",
			AppID: "https://example.test/${D}{while(true){}}", Env: map[string]string{"D": "$"}})
		return err
	})
	if got := env.attachCfg("browser-gpu-1").AppID; got != "" {
		t.Fatalf("a refused start URL reached the driver: %q", got)
	}
}

// sec-authz.1: a front-socket principal that sends another principal's
// lease id (every remote caller can list them) is not that lease's holder:
// its listing and its single-device answer hold no appId or reportDir. The
// holder's own principal, sending the same id, sees both.
func TestBrowsers_ForeignLeaseIDShowsNoAppID(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON(), func(c *daemon.Config) {
		c.PrincipalKey, c.VerifyPrincipal = []byte("k"), testPrincipal
	})
	ctx := context.Background()
	const appID = "https://example.test/app?t=holder-only"
	holder := env.front("key:7", permsUse)
	l := env.lease(holder, daemon.LeaseRequest{Device: "browser-gpu-1", Attach: &daemon.AttachConfig{Platform: "web", AppID: appID}}).Lease
	other := env.front("key:8", daemon.PermTestDevicesRead)
	other.SetLease(l.Device, l.ID)
	for name, c := range map[string]*daemon.Client{"the holder": holder, "another principal with the holder's lease id": other} {
		want := appID
		if c == other {
			want = ""
		}
		one, err := c.Device(ctx, "browser-gpu-1")
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if one.AppID != want || (c == other && one.ReportDir != "") {
			t.Errorf("%s's device answer has appId %q reportDir %q, want appId %q", name, one.AppID, one.ReportDir, want)
		}
		list, err := c.Devices(ctx, "")
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		found := false
		for _, d := range list {
			if d.ID != "browser-gpu-1" {
				continue
			}
			found = true
			if d.AppID != want || (c == other && d.ReportDir != "") {
				t.Errorf("%s's listing has appId %q reportDir %q, want appId %q", name, d.AppID, d.ReportDir, want)
			}
		}
		if !found {
			t.Errorf("%s's listing lacks the browser", name)
		}
	}
}

// sec-data.1, sec-secrets.1: a remote caller's browser start URL keeps
// its ${NAME} template everywhere but the driver: the holder's listing,
// the local socket's, the device's record and every file under the hub's
// home hold the template, never a value the caller's env filled in, and
// another remote caller's listing holds no appId or reportDir at all. The
// driver opens the expansion the hub checked. A refused start URL is named
// redacted, without its userinfo, query or fragment, in the error and the
// hub's log.
func TestBrowsers_ListingHoldsNoExpandedStartURL(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	logged := captureLog(t)
	ctx := context.Background()
	const secret = "staging-pass-7f3a"
	const tmpl = "https://tester:${STAGING_PASS}@staging.example.test/app?t=${TOKEN}"
	secretEnv := map[string]string{"STAGING_PASS": secret, "TOKEN": secret + "-token"}
	for _, refused := range []string{
		"http://tester:${STAGING_PASS}@localhost:3000/app?t=${TOKEN}#${TOKEN}",
		"http://tester:${STAGING_PASS}@127.0.0.1:8100/status?t=${TOKEN}",
		"file://tester:${STAGING_PASS}@host/etc/hosts?t=${TOKEN}",
	} {
		_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Features: []string{"gpu"}},
			Attach: &daemon.AttachConfig{Platform: "web", AppID: refused, Env: secretEnv}})
		if codeOf(t, err) != daemon.CodeForbidden {
			t.Fatalf("%s: %v", refused, err)
		}
		if strings.Contains(err.Error(), secret) {
			t.Errorf("the refusal of %s names the expanded URL: %v", refused, err)
		}
	}
	// The refusals are logged, by the redacted URL.
	if !strings.Contains(logged(), `"http://localhost:3000/app"`) {
		t.Errorf("the hub's log does not name the refused URL redacted: %s", logged())
	}
	if strings.Contains(logged(), secret) {
		t.Errorf("the hub's log holds the expanded start URL: %s", logged())
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "browser-gpu-1", Attach: &daemon.AttachConfig{Platform: "web", AppID: tmpl, URL: tmpl,
		Env: secretEnv}})
	cfg := env.attachCfg("browser-gpu-1")
	if cfg.StartURL == nil || *cfg.StartURL != "https://tester:"+secret+"@staging.example.test/app?t="+secret+"-token" {
		t.Fatalf("the driver's start URL: %v", cfg.StartURL)
	}
	if cfg.AppID != tmpl || cfg.URL != tmpl {
		t.Fatalf("the attach kept appId %q url %q", cfg.AppID, cfg.URL)
	}
	hs := httptest.NewServer(fromAddr("192.0.2.21:40000", env.s.TCPHandler()))
	defer hs.Close()
	other := daemon.NewHTTPClient(hs.URL, "t", nil)
	for name, c := range map[string]*daemon.Client{"another remote caller": other, "the holder": env.remote, "the local socket": env.local} {
		list, err := c.Devices(ctx, "")
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		one, err := c.Device(ctx, "browser-gpu-1")
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		data, _ := json.Marshal([]any{list, one})
		if strings.Contains(string(data), secret) {
			t.Errorf("%s's listing holds the expanded start URL: %s", name, data)
		}
		want := tmpl
		if c == other {
			want = ""
		}
		if one.AppID != want {
			t.Errorf("%s lists appId %q, want %q", name, one.AppID, want)
		}
		for _, d := range list {
			if d.ID == "browser-gpu-1" && d.AppID != want {
				t.Errorf("%s's listing has appId %q, want %q", name, d.AppID, want)
			}
		}
		if c == other && one.ReportDir != "" {
			t.Errorf("another remote caller sees the reportDir %q", one.ReportDir)
		}
	}
	if rec, ok := env.s.Registry().Record("browser-gpu-1"); !ok || rec.AppID != tmpl {
		t.Fatalf("the device record: %+v", rec)
	}
	err := filepath.WalkDir(daemon.Home(), func(path string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := os.ReadFile(path)
		if err == nil && strings.Contains(string(data), secret) {
			t.Errorf("%s holds the expanded start URL", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestExpandStartURL(t *testing.T) {
	t.Setenv("MASON_TEST_PASSED", "passed")
	t.Setenv("MASON_TEST_HUB_ONLY", "hub-only")
	env := map[string]string{"HOST": "example.test", "MASON_TEST_PASSED": "caller"}
	for in, want := range map[string]string{
		"":                                       "",
		"https://example.test/$HOST":             "https://example.test/$HOST",
		"https://${HOST}/a":                      "https://example.test/a",
		"https://${ HOST }/${MASON_TEST_PASSED}": "https://example.test/caller",
		"https://x/${MASON_TEST_HUB_ONLY}":       "https://x/",
		"https://x/${UNSET}":                     "https://x/",
	} {
		got, err := expandStartURL(in, env, []string{"MASON_TEST_PASSED"})
		if err != nil || got != want {
			t.Errorf("%q: %q, %v", in, got, err)
		}
	}
	if got, _ := expandStartURL("${MASON_TEST_PASSED}", nil, []string{"MASON_TEST_PASSED"}); got != "passed" {
		t.Errorf("a --pass-env name: %q", got)
	}
	env["D"] = "$"
	for _, in := range []string{"${a.b}", "${1}", "${}", "${A}${", "${f()}", "https://example.test/${D}{while(true){}}"} {
		if _, err := expandStartURL(in, env, nil); err == nil {
			t.Errorf("%q expanded", in)
		}
	}
}

func asErr(err error, out **daemon.Error) bool {
	de, ok := err.(*daemon.Error)
	if ok {
		*out = de
	}
	return ok
}

// U16: an attach outside any lease has a profile of its own, removed at
// its detach.
func TestBrowsers_LocalAttachProfile(t *testing.T) {
	env := newBrowserEnv(t, `{"gpu": 1}`, macProbeJSON())
	ctx := context.Background()
	s := env.s.Server
	if _, err := s.Attach(ctx, "browser-gpu-1", &daemon.AttachConfig{Platform: "web"}); err != nil {
		t.Fatal(err)
	}
	dir, _ := env.attachCfg("browser-gpu-1").Extra["userDataDir"].(string)
	if !strings.HasPrefix(filepath.Base(dir), "local-") {
		t.Fatalf("local profile %q", dir)
	}
	if _, err := os.Stat(dir); err != nil {
		t.Fatal(err)
	}
	// A second attach outside a lease keeps the same profile.
	env.s.browserLocal.mu.Lock()
	kept := env.s.browserLocal.local["browser-gpu-1"]
	env.s.browserLocal.mu.Unlock()
	if kept != filepath.Base(dir) {
		t.Fatalf("local profile %q, kept %q", dir, kept)
	}
	env.s.OnEvent(daemon.Event{Type: "device.detached", Device: "browser-gpu-1"})
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the detach left %s: %v", dir, err)
	}
	env.s.OnEvent(daemon.Event{Type: "device.detached", Device: "mock-1"})

	// An attach that waits for an earlier session's detach keeps the
	// profile it was given when that detach ends, and its own detach
	// removes it.
	s.DetachForStop("browser-gpu-1")
	cfg, done, de := env.s.browserAttach("browser-gpu-1", nil, &daemon.AttachConfig{Platform: "web"}, false)
	if de != nil {
		t.Fatal(de)
	}
	dir, _ = cfg.Extra["userDataDir"].(string)
	if _, err := os.Stat(dir); err != nil {
		t.Fatal(err)
	}
	env.s.OnEvent(daemon.Event{Type: "device.detached", Device: "browser-gpu-1"}) // the earlier session's
	if _, err := os.Stat(dir); err != nil {
		t.Fatalf("an earlier session's detach removed the waiting attach's profile: %v", err)
	}
	done(true)
	env.s.OnEvent(daemon.Event{Type: "device.detached", Device: "browser-gpu-1"})
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the attach's own detach left %s: %v", dir, err)
	}
	// An attach that fails leaves no profile behind.
	cfg, done, de = env.s.browserAttach("browser-gpu-1", nil, &daemon.AttachConfig{Platform: "web"}, false)
	if de != nil {
		t.Fatal(de)
	}
	dir, _ = cfg.Extra["userDataDir"].(string)
	done(false)
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("a failed attach left %s: %v", dir, err)
	}
}

// U18: browsers are shared: listed to a remote caller with their features,
// visible to shared(); the mock devices keep their sharing.
func TestBrowsers_SharedAndListed(t *testing.T) {
	env := newBrowserEnv(t, `{"generic": 1, "hevc": 1}`, macProbeJSON())
	devs, err := env.remote.Devices(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, d := range devs {
		if daemon.IsBrowser(d) {
			got = append(got, d.ID+":"+strings.Join(d.Features, ","))
			if d.Platform != "web" || !d.Available || d.Model != "Chrome/158.0" {
				t.Errorf("listed browser %+v", d)
			}
		}
	}
	if !slices.Equal(got, []string{"browser-generic-1:", "browser-hevc-1:gpu,videoDecode,hevc"}) {
		t.Fatalf("remote listing: %v", got)
	}
	if !env.s.shared("browser-hevc-1") || env.s.shared("browser-gpu-1") || env.s.shared("browser-hevc-2") {
		t.Fatal("shared() of browsers")
	}
	if !env.s.shared("mock-1") {
		t.Fatal("mock-1 is no longer shared")
	}
	// The web platform lists browsers; android lists none.
	if web, _ := env.local.Devices(context.Background(), "web"); len(web) != 2 {
		t.Fatalf("web listing: %+v", web)
	}
	if android, _ := env.local.Devices(context.Background(), "android"); slices.ContainsFunc(android, daemon.IsBrowser) {
		t.Fatal("android listing has a browser")
	}
}

// U11 on a hub: a withdrawn browser that is leased stays listed, not
// available, until its lease ends; config edits publish device.updated.
func TestBrowsers_WithdrawnWhileLeased(t *testing.T) {
	env := newBrowserEnv(t, `{"gpu": 3}`, macProbeJSON())
	ctx := context.Background()
	res := env.lease(env.local, daemon.LeaseRequest{Device: "browser-gpu-3"})
	cfg, _ := json.Marshal(map[string]any{"hubDevices": []map[string]string{{"id": "mock-1"}}, "browsers": map[string]int{"gpu": 1}})
	if err := os.WriteFile(daemon.DeviceConfigPath(""), cfg, 0o600); err != nil {
		t.Fatal(err)
	}
	env.s.config.mu.Lock()
	env.s.config.nextCheck = time.Time{}
	env.s.config.mu.Unlock()
	devs, _ := env.local.Devices(ctx, "web")
	var ids []string
	for _, d := range devs {
		ids = append(ids, d.ID+":"+d.State)
		if d.ID == "browser-gpu-3" && (d.Available || d.Ready) {
			t.Fatalf("withdrawn browser %+v", d)
		}
	}
	if !slices.Equal(ids, []string{"browser-gpu-1:ready", "browser-gpu-3:withdrawn"}) {
		t.Fatalf("listing after the count went down: %v", ids)
	}
	// The config change publishes on its own goroutine (publishBrowserList).
	waitFor(t, func() bool {
		return slices.ContainsFunc(env.s.Events().Recent("", 0), func(ev daemon.Event) bool {
			return ev.Type == "device.updated" && daemon.IsBrowserID(ev.Device)
		})
	})
	if _, err := env.local.ReleaseLease(ctx, res.Lease.ID); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool {
		devs, _ := env.local.Devices(ctx, "web")
		return len(devs) == 1
	})
	// The withdrawn browser left the listing with its lease: a remote
	// caller is told it went.
	waitFor(t, func() bool {
		return slices.ContainsFunc(env.s.Events().Recent("", 0), func(ev daemon.Event) bool {
			return ev.Type == "device.unshared" && ev.Device == "browser-gpu-3" && ev.PreviouslyShared
		})
	})
}

// 6.harness-review.4: a reservation on a browser withdrawn before its
// start is missed, with the reason, and never attaches; one on a browser
// still offered starts. Only a lease live at the withdrawal keeps its
// browser.
func TestBrowsers_ReservationOnWithdrawnBrowserIsMissed(t *testing.T) {
	env := newBrowserEnv(t, `{"gpu": 2}`, macProbeJSON())
	ctx := context.Background()
	kept := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "browser-gpu-1", StartAt: env.at(time.Hour), TTLSec: 600})
	gone := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "browser-gpu-2", StartAt: env.at(time.Hour), TTLSec: 600})
	cfg, _ := json.Marshal(map[string]any{"hubDevices": []map[string]string{{"id": "mock-1"}}, "browsers": map[string]int{"gpu": 1}})
	if err := os.WriteFile(daemon.DeviceConfigPath(""), cfg, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := env.s.config.snapshot(time.Now(), true); err != nil {
		t.Fatal(err)
	}
	env.s.config.waitPublished()
	if _, why := env.s.reservationStart(&leaseEntry{device: "browser-gpu-2"}, env.clock.now()); !strings.Contains(why, "browser-gpu-2: its set was withdrawn: this hub now offers 1 GPU browsers") {
		t.Fatalf("reason %q", why)
	}
	env.clock.advance(time.Hour)
	env.sweep()
	if l, err := env.remote.Lease(ctx, kept.ID); err != nil || l.Lease.State != daemon.LeaseActive {
		t.Fatalf("the offered browser's reservation: %+v %v", l, err)
	}
	if _, err := env.remote.Lease(ctx, gone.ID); err == nil {
		t.Fatal("the withdrawn browser's reservation is still there")
	}
	if env.lastEventIndex("lease.expired", "browser-gpu-2") < 0 || env.lastEventIndex("lease.granted", "browser-gpu-2") >= 0 {
		t.Fatal("the withdrawn browser's reservation was not missed")
	}
	if _, err := env.remote.Attach(ctx, "browser-gpu-2", daemon.AttachConfig{Platform: "web"}); err == nil {
		t.Fatal("the withdrawn browser attached")
	}
	env.mu.Lock()
	got, launched := env.attaches["browser-gpu-2"]
	env.mu.Unlock()
	if launched {
		t.Fatalf("the withdrawn browser launched: %+v", got)
	}
}

// A remote subscriber's feed reports a browser that a lowered count took
// away: shared() is false for it then, so device.updated would not reach
// it; device.unshared does. A raised count reports device.shared.
func TestBrowsers_RemoteFeedReportsCountChanges(t *testing.T) {
	env := newBrowserEnv(t, `{"gpu": 1}`, macProbeJSON())
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if devs, err := env.remote.Devices(ctx, ""); err != nil || !slices.ContainsFunc(devs, func(d daemon.DeviceInfo) bool { return d.ID == "browser-gpu-1" }) {
		t.Fatalf("remote listing: %+v %v", devs, err)
	}
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, env.remote.BaseURL()+"/v1/events", nil)
	req.Header.Set("Authorization", "Bearer t")
	stream, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	if stream.StatusCode != http.StatusOK {
		t.Fatal(stream.Status)
	}
	setCounts := func(counts map[string]int) {
		cfg, _ := json.Marshal(map[string]any{"hubDevices": []map[string]string{{"id": "mock-1"}}, "browsers": counts})
		if err := os.WriteFile(daemon.DeviceConfigPath(""), cfg, 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := env.s.config.snapshot(time.Now(), true); err != nil {
			t.Fatal(err)
		}
		env.s.config.waitPublished()
	}
	setCounts(map[string]int{"gpu": 0})
	if env.s.shared("browser-gpu-1") {
		t.Fatal("browser-gpu-1 is still shared")
	}
	setCounts(map[string]int{"generic": 1})
	env.s.Events().Publish(daemon.Event{Type: "step", Device: "mock-1", Message: "end"})
	var got []string
	scan := bufio.NewScanner(stream.Body)
	for scan.Scan() {
		payload, ok := strings.CutPrefix(scan.Text(), "data: ")
		if !ok {
			continue
		}
		var ev daemon.Event
		if err := json.Unmarshal([]byte(payload), &ev); err != nil {
			t.Fatal(err)
		}
		if ev.Message == "end" {
			break
		}
		if daemon.IsBrowserID(ev.Device) {
			got = append(got, ev.Device+"/"+ev.Type)
		}
	}
	if err := scan.Err(); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(got, []string{"browser-gpu-1/device.unshared", "browser-generic-1/device.shared"}) {
		t.Fatalf("remote feed: %v", got)
	}
}

// A remote subscriber hears how the lease on a withdrawn browser ended:
// by then the browser is neither offered nor held, so shared() is false
// for it, but its device.detached and lease.expired still reach the
// feed, as for any other device.
func TestBrowsers_RemoteFeedReportsWithdrawnLeaseEnd(t *testing.T) {
	env := newBrowserEnv(t, `{"gpu": 2}`, macProbeJSON())
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	env.lease(env.remote, daemon.LeaseRequest{Device: "browser-gpu-2", TTLSec: 5, Attach: &daemon.AttachConfig{Platform: "web"}})
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, env.remote.BaseURL()+"/v1/events", nil)
	req.Header.Set("Authorization", "Bearer t")
	stream, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Body.Close()
	if stream.StatusCode != http.StatusOK {
		t.Fatal(stream.Status)
	}
	cfg, _ := json.Marshal(map[string]any{"hubDevices": []map[string]string{{"id": "mock-1"}}, "browsers": map[string]int{"gpu": 1}})
	if err := os.WriteFile(daemon.DeviceConfigPath(""), cfg, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := env.s.config.snapshot(time.Now(), true); err != nil {
		t.Fatal(err)
	}
	env.s.config.waitPublished()
	env.clock.advance(6 * time.Second)
	env.sweep()
	if env.s.shared("browser-gpu-2") {
		t.Fatal("browser-gpu-2 is still shared")
	}
	env.s.Events().Publish(daemon.Event{Type: "step", Device: "mock-1", Message: "end"})
	var got []string
	scan := bufio.NewScanner(stream.Body)
	for scan.Scan() {
		payload, ok := strings.CutPrefix(scan.Text(), "data: ")
		if !ok {
			continue
		}
		var ev daemon.Event
		if err := json.Unmarshal([]byte(payload), &ev); err != nil {
			t.Fatal(err)
		}
		if ev.Message == "end" {
			break
		}
		if ev.Device == "browser-gpu-2" {
			got = append(got, ev.Type)
		}
	}
	if err := scan.Err(); err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"device.detached", "lease.expired", "device.unshared"} {
		if !slices.Contains(got, want) {
			t.Fatalf("remote feed for browser-gpu-2 lacks %s: %v", want, got)
		}
	}
}

// Two browser publishes never swap in their listings out of order: a
// lease teardown's publish that read the listing before a count went up
// must not, finishing after the count change's own publish, report the
// new browser as gone and drop it from what was last listed.
func TestBrowsers_PublishesDoNotSwapStaleListings(t *testing.T) {
	env := newBrowserEnv(t, `{"gpu": 1}`, macProbeJSON())
	paused, resume := make(chan struct{}), make(chan struct{})
	var once sync.Once
	hook := func() {
		once.Do(func() {
			close(paused)
			<-resume
		})
	}
	env.afterCounts.Store(&hook)
	stale := make(chan struct{})
	go func() {
		defer close(stale)
		env.s.publishBrowserChanges() // a teardown's publish, with gpu 1
	}()
	<-paused
	env.afterCounts.Store(nil)
	cfg, _ := json.Marshal(map[string]any{"hubDevices": []map[string]string{{"id": "mock-1"}}, "browsers": map[string]int{"gpu": 2}})
	if err := os.WriteFile(daemon.DeviceConfigPath(""), cfg, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := env.s.config.snapshot(time.Now(), true); err != nil {
		t.Fatal(err)
	}
	fresh := make(chan struct{})
	go func() {
		defer close(fresh)
		env.s.config.waitPublished() // the count change's publish, with gpu 2
	}()
	// Unserialised, the count change's publish finishes here, before the
	// stale one swaps in its listing.
	select {
	case <-fresh:
	case <-time.After(200 * time.Millisecond):
	}
	close(resume)
	<-stale
	<-fresh
	env.s.browserLocal.mu.Lock()
	listed := slices.Clone(env.s.browserLocal.listed)
	env.s.browserLocal.mu.Unlock()
	if !slices.Equal(listed, []string{"browser-gpu-1", "browser-gpu-2"}) {
		t.Fatalf("listed after both publishes: %v", listed)
	}
	var last string
	for _, ev := range env.s.Events().Recent("browser-gpu-2", 0) {
		last = ev.Type
	}
	if last != "device.shared" {
		t.Fatalf("browser-gpu-2's last event is %q, want device.shared", last)
	}
}

// U22: a browser lease's launch hands its fingerprint to the pool, which
// probes again only when it differs from the stored one.
func TestBrowsers_FingerprintReprobes(t *testing.T) {
	env := newBrowserEnv(t, `{"gpu": 2}`, macProbeJSON())
	env.mu.Lock()
	env.fp = storedFP
	env.mu.Unlock()
	env.lease(env.local, daemon.LeaseRequest{Device: "browser-gpu-1", Attach: &daemon.AttachConfig{Platform: "web"}})
	time.Sleep(100 * time.Millisecond)
	if n := env.probes.Load(); n != 0 {
		t.Fatalf("the same fingerprint probed %d times", n)
	}
	env.mu.Lock()
	env.fp = "Chrome/159.0|apple|m-series|2.0"
	env.mu.Unlock()
	env.lease(env.local, daemon.LeaseRequest{Device: "browser-gpu-2", Attach: &daemon.AttachConfig{Platform: "web"}})
	waitFor(t, func() bool { return env.probes.Load() == 1 })
	waitFor(t, func() bool { st := env.pool.State(); return st.Probe != nil && st.Probe.Fingerprint == "probed" })
	env.lease(env.local, daemon.LeaseRequest{Device: "mock-1", Attach: &daemon.AttachConfig{Platform: "mock"}})
	time.Sleep(50 * time.Millisecond)
	if n := env.probes.Load(); n != 1 {
		t.Fatalf("a phone's attach probed: %d", n)
	}
}

// U22: a Generic browser runs with the GPU off, so its GPU drivers never
// match the probe's: only its browser version is compared, and a new
// version still probes.
func TestBrowsers_GenericComparesVersionOnly(t *testing.T) {
	env := newBrowserEnv(t, `{"generic": 3}`, macProbeJSON())
	env.mu.Lock()
	env.fp = "Chrome/158.0|106b:0000:software"
	env.mu.Unlock()
	for i := 1; i <= 2; i++ {
		env.lease(env.local, daemon.LeaseRequest{Device: "browser-generic-" + strconv.Itoa(i), Attach: &daemon.AttachConfig{Platform: "web"}})
	}
	time.Sleep(100 * time.Millisecond)
	if n := env.probes.Load(); n != 0 {
		t.Fatalf("a Generic lease of the probed version probed %d times", n)
	}
	env.mu.Lock()
	env.fp = "Chrome/159.0|106b:0000:software"
	env.mu.Unlock()
	env.lease(env.local, daemon.LeaseRequest{Device: "browser-generic-3", Attach: &daemon.AttachConfig{Platform: "web"}})
	waitFor(t, func() bool { return env.probes.Load() == 1 })
}

// U20a: UseBrowsers appends the pool's browsers for "" and web only, and
// refuses an id the pool does not list before the inner driver opens.
func TestUseBrowsers_ListAndOpen(t *testing.T) {
	t.Setenv(daemon.EnvHome, t.TempDir())
	s := &Server{}
	home := daemon.Home()
	data, _ := json.Marshal(macProbeJSON())
	if err := os.WriteFile(filepath.Join(home, browsers.ProbeFile), data, 0o600); err != nil {
		t.Fatal(err)
	}
	pool := browsers.New(browsers.Options{Home: home, Counts: func() netshape.Browsers { return netshape.Browsers{GPU: 1} }})
	defer pool.Close()
	pool.Start(context.Background())
	var opened []string
	deps := s.UseBrowsers(pool, daemon.Deps{
		ListDevices: func(platform string) []daemon.DeviceInfo {
			return []daemon.DeviceInfo{{ID: "phone-1", Platform: "android"}}
		},
		NewDriver: func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			opened = append(opened, id)
			return nil, daemon.DriverInfo{Kind: "device"}, func() {}, nil
		},
	})
	for platform, want := range map[string]int{"": 2, "web": 2, "WEB": 2, "android": 1} {
		if got := len(deps.ListDevices(platform)); got != want {
			t.Errorf("list %q: %d devices, want %d", platform, got, want)
		}
	}
	if _, _, _, err := deps.NewDriver(context.Background(), "browser-gpu-9", daemon.AttachConfig{}); codeOf(t, err) != daemon.CodeDeviceNotFound {
		t.Fatalf("unlisted browser: %v", err)
	}
	_, info, _, err := deps.NewDriver(context.Background(), "browser-gpu-1", daemon.AttachConfig{})
	if err != nil || info.Kind != daemon.BrowserKind {
		t.Fatalf("listed browser: %+v %v", info, err)
	}
	if _, _, _, err := deps.NewDriver(context.Background(), "phone-1", daemon.AttachConfig{}); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(opened, []string{"browser-gpu-1", "phone-1"}) {
		t.Fatalf("opened %v", opened)
	}
	// Before Bind, nothing is held and publishing is a no-op.
	if s.browserHeld("browser-gpu-1") {
		t.Fatal("held before Bind")
	}
	s.publishBrowsers()
}

// A config change runs its callback, whose discovery lists the browsers
// and so reads the counts. When config.json is rewritten again while that
// discovery is slow, the read inside the callback answers at once (a read
// runs no callback and waits for no turn), and the second rewrite is
// published after the first.
func TestBrowsers_ConfigRewrittenDuringSlowListing(t *testing.T) {
	env := newBrowserEnv(t, `{"generic": 1}`, macProbeJSON())
	if got := env.s.BrowserCounts(); got.Generic != 1 {
		t.Fatalf("counts at the start = %+v", got)
	}
	// Each rewrite gets a time of its own: two of one size within a tick of
	// the file system's clock look like one unchanged file.
	written := time.Now()
	write := func(block string) {
		t.Helper()
		var ids []map[string]string
		for _, id := range hubEnvShared {
			ids = append(ids, map[string]string{"id": id})
		}
		cfg, _ := json.Marshal(map[string]any{"hubDevices": ids, "browsers": json.RawMessage(block)})
		if err := os.WriteFile(daemon.DeviceConfigPath(""), cfg, 0o600); err != nil {
			t.Fatal(err)
		}
		written = written.Add(time.Second)
		if err := os.Chtimes(daemon.DeviceConfigPath(""), written, written); err != nil {
			t.Fatal(err)
		}
		env.s.config.mu.Lock()
		env.s.config.nextCheck = time.Time{}
		env.s.config.mu.Unlock()
	}
	listing := make(chan struct{})
	release := make(chan struct{})
	var once, slow sync.Once
	t.Cleanup(func() { once.Do(func() { close(release) }) })
	env.hubEnv.mu.Lock()
	env.onList = func() {
		slow.Do(func() {
			close(listing)
			<-release
		})
	}
	env.hubEnv.mu.Unlock()

	write(`{"generic": 2}`)
	read := make(chan netshape.Browsers, 1)
	go func() { read <- env.s.BrowserCounts() }()
	select {
	case <-listing:
	case <-time.After(5 * time.Second):
		t.Fatal("the config change ran no discovery")
	}
	// The callback's discovery is under way: rewrite the file again.
	write(`{"generic": 3}`)
	time.Sleep(1100 * time.Millisecond) // past the cache's recheck
	once.Do(func() { close(release) })
	select {
	case got := <-read:
		if got.Generic < 2 {
			t.Fatalf("counts read during the change = %+v", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the config cache deadlocked inside its own changed callback")
	}
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		env.s.config.mu.Lock()
		env.s.config.nextCheck = time.Time{}
		env.s.config.mu.Unlock()
		if env.s.BrowserCounts().Generic == 3 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("the second rewrite was never published: %+v", env.s.BrowserCounts())
		}
	}
	if !slices.ContainsFunc(env.pool.Devices(), func(d daemon.DeviceInfo) bool { return d.ID == "browser-generic-3" }) {
		t.Fatal("the pool does not list the third Generic browser")
	}
}

// A config-cache read never runs the change it finds: the boot pass reads
// a device's lease maximum (config.json, under configured sharing) while
// it holds the lease table, and the change's callback lists the devices,
// whose browsers ask the lease table whether they are held. The read
// answers at once, the change publishes once the table is free, and a
// boot-selector lease that finds config.json rewritten finishes, with the
// device listing still answering after it.
func TestBrowsers_ConfigReadUnderLeaseTableRunsNoCallback(t *testing.T) {
	env := newBrowserEnv(t, `{"generic": 1}`, macProbeJSON(), func(c *daemon.Config) { c.ConfiguredSharing = true })
	env.s.DeviceConfig() // the first snapshot, as Start takes it
	write := func(block string, extra ...string) {
		t.Helper()
		var ids []map[string]string
		for _, id := range append(slices.Clone(hubEnvShared), extra...) {
			ids = append(ids, map[string]string{"id": id})
		}
		cfg, _ := json.Marshal(map[string]any{"hubDevices": ids, "browsers": json.RawMessage(block)})
		if err := os.WriteFile(daemon.DeviceConfigPath(""), cfg, 0o600); err != nil {
			t.Fatal(err)
		}
		env.s.config.mu.Lock()
		env.s.config.nextCheck = time.Time{} // past the cache's recheck
		env.s.config.mu.Unlock()
	}

	// The boot pass's own lock state: leaseMu and the lease table.
	write(`{"generic": 2}`, "mock-new")
	read := make(chan time.Duration, 1)
	env.s.leaseMu.Lock()
	env.s.leases.mu.Lock()
	go func() {
		read <- env.s.leaseMaxInfo(daemon.DeviceInfo{ID: "avd:Pixel", Platform: "android", Kind: "emulator", Name: "Pixel"})
	}()
	select {
	case <-read:
	case <-time.After(5 * time.Second):
		t.Fatal("a config read under the lease table waited on its own change's callback")
	}
	env.s.leases.mu.Unlock()
	env.s.leaseMu.Unlock()
	waitFor(t, func() bool { return env.eventSeen("device.shared", "mock-new") })
	waitFor(t, func() bool {
		return slices.ContainsFunc(env.pool.Devices(), func(d daemon.DeviceInfo) bool { return d.ID == "browser-generic-2" })
	})

	// The same through a real boot-selector lease.
	env.hubEnv.mu.Lock()
	env.downAVD = "Pixel"
	env.hubEnv.mu.Unlock()
	env.s.boot = func(platform, name string, timeout time.Duration) (string, error) {
		env.hubEnv.mu.Lock()
		env.downAVD, env.emuAVD = "", name
		env.hubEnv.mu.Unlock()
		return "emulator-5554", nil
	}
	write(`{"generic": 3}`)
	type leased struct {
		res *daemon.LeaseResult
		err error
	}
	got := make(chan leased, 1)
	go func() {
		res, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "android", Kind: "emulator", Name: "Pixel", Boot: true}})
		got <- leased{res, err}
	}()
	select {
	case l := <-got:
		if l.err != nil || l.res.Lease.Device != "emulator-5554" {
			t.Fatalf("lease %+v: %v", l.res, l.err)
		}
	case <-time.After(20 * time.Second):
		t.Fatal("a boot-selector lease that found config.json rewritten never finished")
	}
	listed := make(chan error, 1)
	go func() {
		_, err := env.remote.Devices(context.Background(), "")
		listed <- err
	}()
	select {
	case err := <-listed:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("GET /v1/devices hangs after the lease")
	}
	waitFor(t, func() bool {
		return slices.ContainsFunc(env.pool.Devices(), func(d daemon.DeviceInfo) bool { return d.ID == "browser-generic-3" })
	})
}

// The hub's start sweeps the profiles an earlier run left after it has
// restored its durable leases: a restored browser lease keeps its
// profile (cookies and storage last as long as the lease), and any other
// profile goes.
func TestBrowsers_StartKeepsRestoredLeaseProfiles(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	lease := env.lease(env.local, daemon.LeaseRequest{Device: "browser-gpu-1", TTLSec: 3600}).Lease
	if err := env.s.queueLeases(false).wait(); err != nil {
		t.Fatal(err)
	}
	state := stateOnDisk(t, env.s.Server)
	if len(state.Leases) != 1 {
		t.Fatal(state)
	}

	next := newBrowserEnv(t, allSets, macProbeJSON())
	if err := writeLeases(LeasesPath(next.s.cfg.Name), state); err != nil {
		t.Fatal(err)
	}
	root := next.pool.ProfileRoot()
	t.Cleanup(func() { os.RemoveAll(root) })
	for _, dir := range []string{lease.ID, "left-over"} {
		if err := os.MkdirAll(filepath.Join(root, dir, "Default"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := next.s.Start(ctx); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = next.s.Shutdown(context.Background()) })
	if _, ok := next.s.leases.get(lease.ID); !ok {
		t.Fatal("the durable lease was not restored")
	}
	if _, err := os.Stat(filepath.Join(root, lease.ID, "Default")); err != nil {
		t.Fatalf("the restored lease lost its profile: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "left-over")); !os.IsNotExist(err) {
		t.Fatalf("a profile no lease holds was kept: %v", err)
	}
}

// A features selector with no platform lists the web devices alone, not
// the full discovery; an unknown feature is USAGE naming the field.
func TestBrowsers_FeaturesSelectorListsWebOnly(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	env.hubEnv.mu.Lock()
	env.listed = nil
	env.hubEnv.mu.Unlock()
	res := env.lease(env.local, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Features: []string{"gpu"}}})
	if res.Lease.Device != "browser-gpu-1" {
		t.Fatalf("lease %+v", res.Lease)
	}
	env.hubEnv.mu.Lock()
	listed := slices.Clone(env.listed)
	env.hubEnv.mu.Unlock()
	if slices.Contains(listed, "") {
		t.Fatalf("a features selector ran the full discovery: %q", listed)
	}
	_, err := env.local.AcquireLease(context.Background(), daemon.LeaseRequest{Select: &daemon.LeaseSelector{Features: []string{"videodecode"}}})
	var de *daemon.Error
	if codeOf(t, err) != daemon.CodeUsage || !asErr(err, &de) || de.Details["field"] != "select.features" {
		t.Fatalf("unknown feature: %v", err)
	}
}

// A remote web attach on a selector that can only land on a phone,
// simulator or the computer is refused before any device is leased; one
// that may land on a browser is left to the attach.
func TestBrowsers_RemoteWebAttachOnAPhoneSelector(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	_, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{
		Select: &daemon.LeaseSelector{Platform: "ios", Boot: true}, Attach: &daemon.AttachConfig{Platform: "web"}})
	if codeOf(t, err) != daemon.CodeForbidden {
		t.Fatalf("ios selector with a web attach: %v", err)
	}
	env.hubEnv.mu.Lock()
	booted := len(env.booted)
	env.hubEnv.mu.Unlock()
	if booted != 0 || len(env.leaseEvents()) != 0 {
		t.Fatalf("the refused request booted %d or leased: %v", booted, env.leaseEvents())
	}
	// A name with boot, or a cloud location, answers only a device to boot
	// or launch, never a browser: refused before anything boots.
	_, err = env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{
		Select: &daemon.LeaseSelector{Name: "iPhone 15", Boot: true}, Attach: &daemon.AttachConfig{Platform: "web"}})
	if codeOf(t, err) != daemon.CodeForbidden {
		t.Fatalf("name and boot selector with a web attach: %v", err)
	}
	env.hubEnv.mu.Lock()
	booted = len(env.booted)
	env.hubEnv.mu.Unlock()
	if booted != 0 || len(env.leaseEvents()) != 0 {
		t.Fatalf("the refused name-and-boot request booted %d or leased: %v", booted, env.leaseEvents())
	}
	for _, sel := range []*daemon.LeaseSelector{nil, {Platform: "ios"}, {Kind: "simulator"}, {Platform: "macos"},
		{Name: "iPhone 15", Boot: true}, {Boot: true}, {Location: "cloud"}, {Name: "x", Location: "cloud"}, {Features: []string{"gpu"}, Location: "cloud"}} {
		if selectsBrowser(sel) {
			t.Errorf("%+v may land on a browser", sel)
		}
	}
	for _, sel := range []*daemon.LeaseSelector{{}, {Name: "x"}, {Platform: "WEB"}, {Kind: "browser"}, {Features: []string{"gpu"}},
		{Features: []string{"gpu"}, Boot: true}, {Platform: "web", Boot: true}} {
		if !selectsBrowser(sel) {
			t.Errorf("%+v may not land on a browser", sel)
		}
	}
}

// An attach that arrives after its lease ended answers LEASE_EXPIRED and
// makes no profile: the lease is counted before the profile is made, so
// none is left behind until the next hub start.
func TestBrowsers_LateAttachLeavesNoProfile(t *testing.T) {
	env := newBrowserEnv(t, allSets, macProbeJSON())
	ctx := context.Background()
	res := env.lease(env.remote, daemon.LeaseRequest{Device: "browser-gpu-1"})
	env.s.leases.mu.Lock()
	e := env.s.leases.byID[res.Lease.ID]
	env.s.leases.mu.Unlock()
	if e == nil {
		t.Fatal("no lease entry")
	}
	if _, err := env.remote.ReleaseLease(ctx, res.Lease.ID); err != nil {
		t.Fatal(err)
	}
	profile := filepath.Join(env.pool.ProfileRoot(), res.Lease.ID)
	waitFor(t, func() bool { _, err := os.Stat(profile); return os.IsNotExist(err) })
	r := withLease(httptest.NewRequest(http.MethodPost, "/v1/devices/browser-gpu-1/attach", nil), e)
	if _, err := env.s.Attach(r.Context(), "browser-gpu-1", &daemon.AttachConfig{Platform: "web"}); err == nil || err.Code != daemon.CodeLeaseExpired {
		t.Fatalf("late attach: %v", err)
	}
	if _, err := os.Stat(profile); !os.IsNotExist(err) {
		t.Fatalf("the late attach left a profile: %v", err)
	}
}

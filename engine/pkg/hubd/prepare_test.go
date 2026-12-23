package hubd

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/netguard"
)

// The phones a prepEnv lists: an iPhone and an Android phone.
var (
	prepIPhone = daemon.DeviceInfo{ID: "IPHONE-1", Platform: "ios", Kind: "device", Name: "Lab iPhone", State: "connected", Ready: true}
	prepPixel  = daemon.DeviceInfo{ID: "PIXEL-1", Platform: "android", Kind: "device", Name: "Lab Pixel", State: "device", Ready: true}
)

const (
	wlan0Out  = "3: wlan0    inet 10.10.5.23/24 brd 10.10.5.255 scope global wlan0\\       valid_lft forever preferred_lft forever\n02:00:00:aa:bb:cc\n"
	wlan0NoIP = "02:00:00:aa:bb:cc\n"
	iphoneIP  = "10.10.6.20"
	pixelIP   = "10.10.5.23"
	// prepShared names a team for WebDriverAgent, as a master with one
	// pushes; prepNoTeam is a master's push without one.
	prepShared = `{"hubDevices": [{"id": "IPHONE-1"}, {"id": "PIXEL-1"}, {"id": "mock-1"}, {"id": "mock-2"}, {"id": "SIM-UP"}, {"id": "TV-1"}, {"id": "emulator-5554"}, {"id": "mac"}], "engine": {"wda": {"teamId": "TEAM000001", "bundleId": "com.example.mason.wda"}}}`
	prepNoTeam = `{"hubDevices": [{"id": "IPHONE-1"}, {"id": "PIXEL-1"}, {"id": "mock-1"}, {"id": "mock-2"}, {"id": "SIM-UP"}, {"id": "TV-1"}, {"id": "emulator-5554"}, {"id": "mac"}]}`
)

// prepEnv is a hub that prepares devices (Mason's engine), with fakes for
// the iPhone's maintenance session and the Android adb shell.
type prepEnv struct {
	*hubEnv
	readsMu sync.Mutex // guards ios and adb; mu is hubEnv's, for what it lists
	ios     func(ctx context.Context, id string, attached func()) (map[string]any, error)
	adb     func(ctx context.Context, serial string) (string, error)
	// sessions and shells count the reads.
	sessions, shells atomic.Int32
}

func statusWithIP(ip string) map[string]any {
	return map[string]any{"value": map[string]any{"ios": map[string]any{"ip": ip}, "ready": true}}
}

func newPrepEnv(t *testing.T, mutate ...func(*daemon.Config)) *prepEnv {
	t.Helper()
	env := configuredEnv(t, prepShared, append([]func(*daemon.Config){func(c *daemon.Config) {
		c.PrepareDevices = true
		c.PrincipalKey, c.VerifyPrincipal = []byte("k"), testPrincipal
	}}, mutate...)...)
	pe := &prepEnv{hubEnv: env}
	pe.ios = func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		attached()
		return statusWithIP(iphoneIP), nil
	}
	pe.adb = func(ctx context.Context, serial string) (string, error) { return wlan0Out, nil }
	if p := env.s.prep; p != nil {
		p.iosStatus = func(ctx context.Context, id string, attached func()) (map[string]any, error) {
			pe.sessions.Add(1)
			pe.readsMu.Lock()
			f := pe.ios
			pe.readsMu.Unlock()
			return f(ctx, id, attached)
		}
		p.adbShell = func(ctx context.Context, serial string) (string, error) {
			pe.shells.Add(1)
			pe.readsMu.Lock()
			f := pe.adb
			pe.readsMu.Unlock()
			return f(ctx, serial)
		}
	}
	env.mu.Lock()
	env.phones = []daemon.DeviceInfo{prepIPhone, prepPixel}
	env.mu.Unlock()
	return pe
}

func (e *prepEnv) setIOS(f func(ctx context.Context, id string, attached func()) (map[string]any, error)) {
	e.readsMu.Lock()
	e.ios = f
	e.readsMu.Unlock()
}

func (e *prepEnv) setADB(f func(ctx context.Context, serial string) (string, error)) {
	e.readsMu.Lock()
	e.adb = f
	e.readsMu.Unlock()
}

// device lists id as the unix socket sees it.
func (e *prepEnv) device(id string) daemon.DeviceInfo {
	e.t.Helper()
	devs, err := e.local.Devices(context.Background(), "")
	if err != nil {
		e.t.Fatal(err)
	}
	for _, d := range devs {
		if d.ID == id {
			return d
		}
	}
	e.t.Fatalf("%s not listed", id)
	return daemon.DeviceInfo{}
}

// waitPrep lists the devices until id's prep matches.
func (e *prepEnv) waitPrep(id string, ok func(*daemon.DevicePrep) bool) daemon.DeviceInfo {
	e.t.Helper()
	var d daemon.DeviceInfo
	waitFor(e.t, func() bool {
		d = e.device(id)
		return ok(d.Prep)
	})
	return d
}

func isState(state string) func(*daemon.DevicePrep) bool {
	return func(p *daemon.DevicePrep) bool { return p != nil && p.State == state }
}

// settled waits until no preparation or read runs.
func (e *prepEnv) settled() {
	e.t.Helper()
	if !e.s.prep.runs.wait(20 * time.Second) {
		e.t.Fatal("reads still run")
	}
}

func (e *prepEnv) wantRefused(id, msg string) *daemon.Error {
	e.t.Helper()
	_, err := e.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Device: id, TTLSec: 60})
	de := wantErrCode(e.t, err, daemon.CodeDeviceInUse)
	if de.Message != msg {
		e.t.Fatalf("message %q, want %q", de.Message, msg)
	}
	e.t.Logf("lease %s: %d %s", id, daemon.CodeDeviceInUse.HTTPStatus(), de.Message)
	return de
}

// wantHeld fails unless refusal de says heldBy holds its device, since
// since ("": no since).
func wantHeld(t *testing.T, de *daemon.Error, heldBy, since string) {
	t.Helper()
	got, _ := de.Details["since"].(string)
	if de.Details["heldBy"] != heldBy || got != since {
		t.Fatalf("held by %v since %q, want %s since %q", de.Details["heldBy"], got, heldBy, since)
	}
}

// logPrep logs id's prep and address as the listing shows them.
func (e *prepEnv) logPrep(when, id string) {
	e.t.Helper()
	d := e.device(id)
	p, _ := json.Marshal(d.Prep)
	a, _ := json.Marshal(d.Address)
	e.t.Logf("%s: %s prep %s address %s available %t", when, id, p, a, d.Available)
}

// postPrepare posts POST /v1/devices/<id>/prepare to c's daemon.
func postPrepare(t *testing.T, c *daemon.Client, id string) (int, *daemon.Error, daemon.DeviceInfo) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, c.BaseURL()+"/v1/devices/"+id+"/prepare", nil)
	req.Header.Set("Authorization", "Bearer t")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out daemon.DeviceResult
	_ = json.NewDecoder(res.Body).Decode(&out)
	if out.Error != nil {
		return res.StatusCode, &daemon.Error{ErrorBody: *out.Error}, out.Device
	}
	return res.StatusCode, nil, out.Device
}

// A listing answered from an earlier discovery says nothing about the phones
// now: it neither ends the preparation of one that came since nor prepares
// one that went. The live discovery behind a listing does both.
func TestPrepare_OldSnapshotIsNotTheTruth(t *testing.T) {
	env := newPrepEnv(t, func(c *daemon.Config) { c.InventoryFresh = time.Hour })
	list := func(phones ...daemon.DeviceInfo) {
		env.mu.Lock()
		env.phones = phones
		env.mu.Unlock()
	}
	records := func() string {
		env.s.prep.mu.Lock()
		defer env.s.prep.mu.Unlock()
		return strings.Join(slices.Sorted(maps.Keys(env.s.prep.recs)), ",")
	}
	listing := func(noCache bool) {
		t.Helper()
		req, _ := http.NewRequest(http.MethodGet, env.remote.BaseURL()+"/v1/devices", nil)
		req.Header.Set("Authorization", "Bearer t")
		if noCache {
			req.Header.Set("Cache-Control", "no-store, no-cache")
		}
		res, err := http.DefaultClient.Do(req)
		if err != nil || res.StatusCode != http.StatusOK {
			t.Fatalf("listing: %v %v", res, err)
		}
		res.Body.Close()
	}
	list(prepPixel)
	listing(false)
	if got := records(); got != "PIXEL-1" {
		t.Fatalf("the first listing's discovery: %s", got)
	}
	list(prepIPhone)
	env.s.prep.observe([]daemon.DeviceInfo{prepIPhone}, true) // the tick's
	listing(false)
	if got := records(); got != "IPHONE-1" {
		t.Fatalf("after a listing from the snapshot: %s", got)
	}
	list(prepIPhone, prepPixel)
	listing(true)
	if got := records(); got != "IPHONE-1,PIXEL-1" {
		t.Fatalf("after a new discovery: %s", got)
	}
}

// A listing given up before the first discovery ended has no answer: it is
// no listing of an empty hub, and drops no prepared phone.
func TestPrepare_CancelledFirstListingIsNoListing(t *testing.T) {
	env := newPrepEnv(t)
	env.s.prep.observe([]daemon.DeviceInfo{prepIPhone, prepPixel}, true)
	release := make(chan struct{})
	defer close(release)
	env.mu.Lock()
	env.onList = func() { <-release }
	env.mu.Unlock()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := httptest.NewRequestWithContext(ctx, http.MethodGet, "/v1/devices", nil)
	req.Header.Set("Authorization", "Bearer t")
	rec := httptest.NewRecorder()
	env.s.TCPHandler().ServeHTTP(rec, req)
	if rec.Code == http.StatusOK {
		t.Errorf("a listing with no discovery behind it: %d %s", rec.Code, rec.Body)
	}
	env.s.prep.mu.Lock()
	defer env.s.prep.mu.Unlock()
	if len(env.s.prep.recs) != 2 {
		t.Errorf("records %v", env.s.prep.recs)
	}
}

func TestPrepare_IOSWebDriverAgentThenAddress(t *testing.T) {
	env := newPrepEnv(t)
	inWDA, wdaGo, addrGo := make(chan struct{}), make(chan struct{}), make(chan struct{})
	var order []string
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		close(inWDA)
		<-wdaGo
		order = append(order, "session")
		attached()
		<-addrGo
		order = append(order, "status")
		return statusWithIP(iphoneIP), nil
	})
	// A new phone lists preparing, unavailable; a lease is refused with
	// the step and a selector lease passes over it.
	d := env.device("IPHONE-1")
	if d.Prep == nil || d.Prep.State != daemon.PrepPreparing || d.Prep.Step != daemon.PrepStepWDA || d.Available || d.Address != nil {
		t.Fatalf("new iPhone %+v %+v", d.Prep, d)
	}
	<-inWDA
	env.wantRefused("IPHONE-1", "device IPHONE-1 is preparing (webdriveragent; no lease holds it)")
	sel, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "ios"}, TTLSec: 60})
	if err != nil || sel.Lease.Device != "SIM-UP" {
		t.Fatalf("selector: %+v %v", sel, err)
	}
	close(wdaGo)
	env.waitPrep("IPHONE-1", func(p *daemon.DevicePrep) bool { return p != nil && p.Step == daemon.PrepStepAddress })
	env.wantRefused("IPHONE-1", "device IPHONE-1 is preparing (address; no lease holds it)")
	close(addrGo)
	d = env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	if d.Address == nil || d.Address.IPv4 != iphoneIP || d.Address.MAC != "" || d.Address.Source != "wda" || d.Prep.Reason != "" || d.Prep.RetryAt != "" || !d.Available {
		t.Fatalf("ready iPhone %+v %+v", d.Prep, d.Address)
	}
	if d.Address.ReadAt != env.clock.now().UTC().Format(time.RFC3339) {
		t.Fatalf("readAt %s", d.Address.ReadAt)
	}
	if strings.Join(order, ",") != "session,status" {
		t.Fatalf("order %v", order)
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60})
}

func TestPrepare_IOSWebDriverAgentFailureRetries(t *testing.T) {
	env := newPrepEnv(t)
	var fail atomic.Bool
	fail.Store(true)
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		if fail.Load() {
			return nil, errors.New("developer profile not trusted")
		}
		attached()
		return statusWithIP(iphoneIP), nil
	})
	d := env.waitPrep("IPHONE-1", isState(daemon.PrepFailed))
	if d.Prep.Step != daemon.PrepStepWDA || d.Prep.Reason != "developer profile not trusted" || d.Available || d.Address != nil ||
		d.Prep.RetryAt != env.at(5*time.Minute) {
		t.Fatalf("failed iPhone %+v", d.Prep)
	}
	env.logPrep("WebDriverAgent fails", "IPHONE-1")
	failedSince := d.Prep.Since
	if failedSince == "" {
		t.Fatal("no since on the failed iPhone")
	}
	de := env.wantRefused("IPHONE-1", "device IPHONE-1 is not ready (no lease holds it): developer profile not trusted")
	wantHeld(t, de, daemon.HeldByPreparation, failedSince)
	// Not retried at 4 minutes; at 5, from WebDriverAgent, and still failing.
	env.settled()
	n := env.sessions.Load()
	env.clock.advance(4 * time.Minute)
	env.s.prep.tick()
	env.settled()
	if env.sessions.Load() != n {
		t.Fatal("retried before 5 minutes")
	}
	t.Logf("at 4 minutes: %d maintenance sessions, none new", n)
	env.clock.advance(time.Minute)
	env.s.prep.tick()
	env.settled()
	if env.sessions.Load() != n+1 {
		t.Fatal("not retried at 5 minutes")
	}
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepFailed || d.Prep.RetryAt != env.at(5*time.Minute) || d.Prep.Since != failedSince {
		t.Fatalf("still failing %+v, since %s", d.Prep, failedSince)
	}
	env.logPrep("at 5 minutes, retried from WebDriverAgent", "IPHONE-1")
	// A reconnect retries at once, and a working WebDriverAgent makes it ready.
	fail.Store(false)
	env.mu.Lock()
	env.phones = []daemon.DeviceInfo{prepPixel}
	env.mu.Unlock()
	env.device("PIXEL-1")
	if _, _, _, ok := env.s.prep.view("IPHONE-1"); ok {
		t.Fatal("the unplugged iPhone kept its record")
	}
	env.mu.Lock()
	env.phones = []daemon.DeviceInfo{prepIPhone, prepPixel}
	env.mu.Unlock()
	d = env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	if d.Address == nil || d.Address.IPv4 != iphoneIP || !d.Available {
		t.Fatalf("reconnected %+v %+v", d.Prep, d.Address)
	}
	env.logPrep("reconnected with WebDriverAgent working", "IPHONE-1")
}

func TestPrepare_IOSWithoutAppleTeam(t *testing.T) {
	env := newPrepEnv(t)
	env.rewrite(prepNoTeam)
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return nil, errors.New(`Signing for "WebDriverAgentRunner" requires a development team.`)
	})
	// No team signs WebDriverAgent: no maintenance session runs, and the
	// iPhone is ready, leasable, with no address and the reason.
	d := env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	if d.Address != nil || d.Prep.Reason != noAppleTeam || !d.Available || d.Prep.RetryAt != env.at(5*time.Minute) || env.sessions.Load() != 0 {
		t.Fatalf("no team %+v %+v sessions %d", d.Prep, d.Address, env.sessions.Load())
	}
	env.logPrep("no engine.wda", "IPHONE-1")
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60})
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.settled()
	// Read again at its retry, still with no session.
	env.clock.advance(5 * time.Minute)
	env.s.prep.tick()
	env.settled()
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || d.Prep.Reason != noAppleTeam || env.sessions.Load() != 0 {
		t.Fatalf("retried without a team %+v sessions %d", d.Prep, env.sessions.Load())
	}
	// The master chooses a team: Prepare again (masond's, once the node's
	// build is done) runs WebDriverAgent with it at once.
	env.rewrite(prepShared)
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		attached()
		return statusWithIP(iphoneIP), nil
	})
	if code, e, _ := postPrepare(t, env.local, "IPHONE-1"); code != http.StatusOK {
		t.Fatalf("prepare: %d %v", code, e)
	}
	d = env.waitPrep("IPHONE-1", func(p *daemon.DevicePrep) bool { return p != nil && p.State == daemon.PrepReady && p.Reason == "" })
	if d.Address == nil || d.Address.IPv4 != iphoneIP || env.sessions.Load() != 1 {
		t.Fatalf("with a team %+v %+v sessions %d", d.Prep, d.Address, env.sessions.Load())
	}
	env.logPrep("engine.wda arrived, prepared again", "IPHONE-1")
	// With a team, a WebDriverAgent that fails is failed, as ever.
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return nil, errors.New("developer profile not trusted")
	})
	env.settled()
	if code, e, _ := postPrepare(t, env.local, "IPHONE-1"); code != http.StatusOK {
		t.Fatalf("prepare: %d %v", code, e)
	}
	env.waitPrep("IPHONE-1", isState(daemon.PrepFailed))
	env.wantRefused("IPHONE-1", "device IPHONE-1 is not ready (no lease holds it): developer profile not trusted")
}

func TestPrepare_FailureReasonIsOneLine(t *testing.T) {
	xcode := "attach IPHONE-1: WDA build failed: exit status 65\n" +
		"Command line invocation:\n    /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild build-for-testing -project /tmp/wda/WebDriverAgent.xcodeproj\n" +
		"User defaults from command line:\n    IDEPackageSupportUseBuiltinSCM = YES\n" +
		"/tmp/wda/WebDriverAgent.xcodeproj: error: Signing for \"WebDriverAgentRunner\" requires a development team. Select a development team in the Signing & Capabilities editor. (in target 'WebDriverAgentRunner' from project 'WebDriverAgent')\n" +
		"** TEST BUILD FAILED **\n"
	for msg, want := range map[string]string{
		xcode: `Signing for "WebDriverAgentRunner" requires a development team. Select a development team in the Signing & Capabilities editor. (in target 'WebDriverAgentRunner' from project 'WebDriverAgent')`,
		"attach X: WDA build failed\n/p/x.swift:3: error: cannot find 'Foo' in scope\nmore": "cannot find 'Foo' in scope",
		"developer profile not trusted": "developer profile not trusted",
		"first line\nsecond line":       "first line",
		strings.Repeat("x", 300):        strings.Repeat("x", reasonMax-1) + "…",
	} {
		if got := oneLineReason(msg); got != want {
			t.Errorf("oneLineReason(%.40q) = %q, want %q", msg, got, want)
		}
	}
	env := newPrepEnv(t)
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return nil, errors.New(xcode)
	})
	d := env.waitPrep("IPHONE-1", isState(daemon.PrepFailed))
	if strings.Contains(d.Prep.Reason, "\n") || len([]rune(d.Prep.Reason)) > reasonMax || !strings.Contains(d.Prep.Reason, "requires a development team") {
		t.Fatalf("reason %q", d.Prep.Reason)
	}
	env.logPrep("xcodebuild's whole output", "IPHONE-1")
}

func TestPrepare_IOSStatusWithoutAddress(t *testing.T) {
	env := newPrepEnv(t)
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		attached()
		return map[string]any{"value": map[string]any{"ios": map[string]any{}}}, nil
	})
	d := env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	if d.Address != nil || d.Prep.Reason != noWiFiAddress || !d.Available || d.Prep.RetryAt != env.at(5*time.Minute) {
		t.Fatalf("no ios.ip %+v %+v", d.Prep, d.Address)
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60})
}

func TestPrepare_AndroidAddress(t *testing.T) {
	env := newPrepEnv(t)
	d := env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	if d.Address == nil || d.Address.IPv4 != pixelIP || d.Address.MAC != "02:00:00:aa:bb:cc" || d.Address.Source != "adb" || !d.Available {
		t.Fatalf("pixel %+v %+v", d.Prep, d.Address)
	}
	// An adb error, a timeout and no Wi-Fi address leave it ready and
	// leasable without one, with the reason; nothing fails it.
	adbReadTimeout = 50 * time.Millisecond
	t.Cleanup(func() { adbReadTimeout = 5 * time.Second })
	front := env.front("admin", permsManage)
	for _, c := range []struct {
		adb    func(ctx context.Context, serial string) (string, error)
		reason string
	}{
		{func(ctx context.Context, serial string) (string, error) { return wlan0NoIP, nil }, noWiFiAddress},
		{func(ctx context.Context, serial string) (string, error) {
			return "", errors.New("device offline")
		}, "adb: device offline"},
		{func(ctx context.Context, serial string) (string, error) {
			<-ctx.Done()
			return "", ctx.Err()
		}, "adb: context deadline exceeded"},
	} {
		env.setADB(c.adb)
		if code, e, _ := postPrepare(t, front, "PIXEL-1"); code != http.StatusOK || e != nil {
			t.Fatalf("prepare: %d %v", code, e)
		}
		env.settled()
		d := env.device("PIXEL-1")
		if d.Prep.State != daemon.PrepReady || d.Address != nil || d.Prep.Reason != c.reason || !d.Available || d.Prep.RetryAt != env.at(5*time.Minute) {
			t.Fatalf("%q: %+v %+v", c.reason, d.Prep, d.Address)
		}
		env.logPrep("an address read that finds none (never failed)", "PIXEL-1")
		l := env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 60})
		if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
			t.Fatal(err)
		}
	}
}

func TestPrepare_ParseWlan0(t *testing.T) {
	for out, want := range map[string][2]string{
		wlan0Out: {pixelIP, "02:00:00:aa:bb:cc"},
		"3: wlan0    inet 169.254.1.2/16 scope link wlan0\n3: wlan0    inet 192.168.1.40/24 brd 192.168.1.255 scope global wlan0\n" +
			"3: wlan0    inet 10.0.0.9/8 scope global secondary wlan0\nAA:BB:CC:DD:EE:FF\n": {"192.168.1.40", "aa:bb:cc:dd:ee:ff"},
		wlan0NoIP: {"", "02:00:00:aa:bb:cc"},
		// Android 16: sysfs is denied to the shell; cmd wifi status has it.
		"47: wlan0    inet 10.10.6.12/24 brd 10.10.6.255 scope global dynamic wlan0\\       valid_lft 81734sec\nMAC: 56:EE:EE:70:49:07\n": {"10.10.6.12", "56:ee:ee:70:49:07"},
		"": {"", ""},
	} {
		if ip, mac := parseWlan0(out); ip != want[0] || mac != want[1] {
			t.Errorf("%q: %s %s, want %v", out, ip, mac, want)
		}
	}
	for st, want := range map[string]string{
		`{"value":{"ios":{"ip":"10.10.6.20"}}}`: "10.10.6.20",
		`{"ios":{"ip":" 10.10.6.21 "}}`:         "10.10.6.21",
		`{"value":{"ios":{"ip":"fe80::1"}}}`:    "",
		`{"value":{"ios":{}}}`:                  "",
		`{"value":{}}`:                          "",
	} {
		var m map[string]any
		_ = json.Unmarshal([]byte(st), &m)
		if got := statusIP(m); got != want {
			t.Errorf("%s: %q, want %q", st, got, want)
		}
	}
}

func TestPrepare_MissingAddressRetriedUnderAHold(t *testing.T) {
	env := newPrepEnv(t)
	env.setADB(func(ctx context.Context, serial string) (string, error) { return wlan0NoIP, nil })
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	n := env.shells.Load()
	env.clock.advance(4 * time.Minute)
	env.s.prep.tick()
	env.settled()
	if env.shells.Load() != n {
		t.Fatal("read before 5 minutes")
	}
	// At 5 minutes it is read under a probe hold: unavailable, and a lease
	// request waits for the read, then is granted.
	inRead, readGo := make(chan struct{}), make(chan struct{})
	env.setADB(func(ctx context.Context, serial string) (string, error) {
		close(inRead)
		<-readGo
		return wlan0Out, nil
	})
	env.clock.advance(time.Minute)
	env.s.prep.tick()
	<-inRead
	if d := env.device("PIXEL-1"); d.Available || d.Prep.State != daemon.PrepReady {
		t.Fatalf("held %+v available %t", d.Prep, d.Available)
	}
	granted := make(chan error, 1)
	go func() {
		_, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 60})
		granted <- err
	}()
	select {
	case err := <-granted:
		t.Fatalf("granted during the hold: %v", err)
	case <-time.After(200 * time.Millisecond):
	}
	close(readGo)
	if err := <-granted; err != nil {
		t.Fatal(err)
	}
	d := env.device("PIXEL-1")
	if d.Address == nil || d.Address.IPv4 != pixelIP || d.Prep.Reason != "" || d.Prep.RetryAt != "" {
		t.Fatalf("read %+v %+v", d.Prep, d.Address)
	}
}

func TestPrepare_IdleReReadAtStaleAge(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	shells, sessions := env.shells.Load(), env.sessions.Load()
	env.clock.advance(29 * time.Minute)
	// The tick wakes the idle iPhone (one maintenance session) and keeps
	// the address it has, which is not due; the Pixel is not read.
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return statusWithIP("10.10.6.99"), nil
	})
	env.s.prep.tick()
	env.settled()
	if env.shells.Load() != shells || env.sessions.Load() != sessions+1 {
		t.Fatalf("at 29 minutes: shells %d sessions %d, want only the wake", env.shells.Load()-shells, env.sessions.Load()-sessions)
	}
	if d := env.device("IPHONE-1"); d.Address == nil || d.Address.IPv4 != iphoneIP || d.Address.ReadAt != env.at(-29*time.Minute) {
		t.Fatalf("the wake read the address: %+v", d.Address)
	}
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return statusWithIP(iphoneIP), nil
	})
	sessions++
	// At 30 the iPhone's re-read is a maintenance session too; the Pixel
	// finds no address now, which clears its address and keeps it ready.
	env.setADB(func(ctx context.Context, serial string) (string, error) { return wlan0NoIP, nil })
	env.clock.advance(time.Minute)
	env.s.prep.tick()
	env.settled()
	if env.shells.Load() != shells+1 || env.sessions.Load() != sessions+1 {
		t.Fatalf("at 30 minutes: shells %d sessions %d", env.shells.Load()-shells, env.sessions.Load()-sessions)
	}
	d := env.device("PIXEL-1")
	if d.Prep.State != daemon.PrepReady || d.Address != nil || d.Prep.Reason != noWiFiAddress || !d.Available {
		t.Fatalf("pixel %+v %+v", d.Prep, d.Address)
	}
	if d := env.device("IPHONE-1"); d.Address == nil || d.Address.ReadAt != env.at(0) {
		t.Fatalf("iphone %+v", d.Address)
	}
}

func TestPrepare_NeverReadWhileInUse(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 7200})
	env.s.Registry().MarkAttached(daemon.DeviceInfo{ID: "IPHONE-1", Platform: "ios", Attached: true})
	shells, sessions := env.shells.Load(), env.sessions.Load()
	env.clock.advance(31 * time.Minute)
	env.s.prep.tick()
	env.settled()
	if env.shells.Load() != shells || env.sessions.Load() != sessions {
		t.Fatal("read a phone in use")
	}
	// A step in flight, and an expired lease the sweeper has not ended.
	env.s.Registry().SetBusy("IPHONE-1", true)
	env.s.prep.tick()
	env.settled()
	if env.sessions.Load() != sessions {
		t.Fatal("read a busy phone")
	}
	// A Retry says what holds the phone, as a lease's refusal does.
	code, e, _ := postPrepare(t, env.front("admin", permsManage), "PIXEL-1")
	if code != http.StatusConflict || !strings.HasPrefix(e.Message, "device PIXEL-1 is leased by ") || e.Details["heldBy"] != daemon.HeldByLease || e.Details["holder"] != l.Lease.Holder {
		t.Fatalf("prepare on a leased phone: %d %v", code, e)
	}
	code, e, _ = postPrepare(t, env.front("admin", permsManage), "IPHONE-1")
	if code != http.StatusConflict || e.Message != "device IPHONE-1 is attached to another session" || e.Details["heldBy"] != daemon.HeldByLease {
		t.Fatalf("prepare on an attached phone: %d %v", code, e)
	}
}

func TestPrepare_LeaseEndReadsBeforeRelease(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	ctx := context.Background()
	// A fresh address: the release wakes the iPhone (one maintenance
	// session) and keeps the address it has.
	sessions := env.sessions.Load()
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		attached()
		return statusWithIP("10.10.6.99"), nil
	})
	if _, err := env.remote.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.settled()
	if env.sessions.Load() != sessions+1 {
		t.Fatalf("%d sessions at the release, want the one wake", env.sessions.Load()-sessions)
	}
	if d := env.device("IPHONE-1"); !d.Available || d.Address.IPv4 != iphoneIP {
		t.Fatalf("the wake read a fresh address: %+v", d.Address)
	}
	// A stale one: the read runs after the release has answered, and the
	// phone is unavailable until it is done.
	l = env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	env.clock.advance(31 * time.Minute)
	inRead, readGo := make(chan struct{}), make(chan struct{})
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		close(inRead)
		<-readGo
		attached()
		return statusWithIP("10.10.6.21"), nil
	})
	if _, err := env.remote.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	<-inRead
	if d := env.device("IPHONE-1"); d.Available {
		t.Fatal("available before its read")
	}
	close(readGo)
	env.settled()
	if d := env.device("IPHONE-1"); !d.Available || d.Address.IPv4 != "10.10.6.21" {
		t.Fatalf("after the read %+v", d.Address)
	}
	// An expiry reads too, and so does a phone with no address whose retry
	// time has come.
	env.setADB(func(ctx context.Context, serial string) (string, error) { return wlan0NoIP, nil })
	if code, _, _ := postPrepare(t, env.front("admin", permsManage), "PIXEL-1"); code != http.StatusOK {
		t.Fatal(code)
	}
	env.settled()
	shells := env.shells.Load()
	env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 600})
	env.setADB(func(ctx context.Context, serial string) (string, error) { return wlan0Out, nil })
	env.clock.advance(601 * time.Second)
	env.sweep()
	env.settled()
	if env.shells.Load() != shells+1 {
		t.Fatal("no read at the expiry")
	}
	if d := env.device("PIXEL-1"); !d.Available || d.Address == nil {
		t.Fatalf("after the expiry %+v %+v", d.Prep, d.Address)
	}
}

func TestPrepare_OtherEndsNeverRead(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	shells := env.shells.Load()
	env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 3600})
	env.clock.advance(31 * time.Minute)
	if e := env.s.DeviceStopped(context.Background(), false, "PIXEL-1"); e != nil {
		t.Fatal(e)
	}
	env.settled()
	if env.shells.Load() != shells {
		t.Fatal("a stopped device's lease end read it")
	}
	for _, reason := range []string{endHubStopped, endAttachFailed, endDeleted, endRemoved, endCloudReleased} {
		env.clock.advance(31 * time.Minute)
		res := env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 600})
		e := env.s.leases.lookup(res.Lease.ID)
		env.s.leaseMu.Lock()
		td := env.s.endLeaseLocked(e, reason)
		env.s.leaseMu.Unlock()
		td()
		env.settled()
		if env.shells.Load() != shells {
			t.Fatalf("%s read it", reason)
		}
	}
}

func TestPrepare_ShutdownCancelsARead(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	inRead := make(chan struct{})
	env.setADB(func(ctx context.Context, serial string) (string, error) {
		close(inRead)
		<-ctx.Done()
		return "", ctx.Err()
	})
	env.clock.advance(31 * time.Minute)
	env.s.prep.tick()
	<-inRead
	if env.s.prep.hold("PIXEL-1") == nil {
		t.Fatal("no hold during the read")
	}
	start := time.Now()
	if err := env.s.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	if took := time.Since(start); took > leaseShutdownWait {
		t.Fatalf("shutdown took %v", took)
	}
	if env.s.prep.hold("PIXEL-1") != nil {
		t.Fatal("the hold outlived the shutdown")
	}
}

func TestPrepare_HoldBoundedAndWDAFailureOnReRead(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	probeHoldMax = 300 * time.Millisecond
	t.Cleanup(func() { probeHoldMax = 60 * time.Second })
	// A re-read whose session hangs: the read ends at its bound as one
	// that found no address, the iPhone stays ready, and the lease that
	// waited on the hold is granted.
	inRead := make(chan struct{})
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		close(inRead)
		<-release
		return nil, errors.New("late")
	})
	env.clock.advance(30 * time.Minute)
	env.s.prep.tick()
	<-inRead
	start := time.Now()
	l, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60})
	if err != nil {
		t.Fatalf("a slow re-read refused the lease: %v", err)
	}
	if took := time.Since(start); took > 5*time.Second {
		t.Fatalf("the hold lasted %v", took)
	}
	d := env.device("IPHONE-1")
	if d.Prep.State != daemon.PrepReady || d.Address != nil || d.Prep.Reason != "the address read did not finish in time" {
		t.Fatalf("after a slow re-read %+v %+v", d.Prep, d.Address)
	}
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return statusWithIP(iphoneIP), nil // the release's wake
	})
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.settled()
	// A re-read whose session cannot reach WebDriverAgent makes the iPhone
	// failed, and a lease that waited on the hold gets the 409.
	inRead2, fail := make(chan struct{}), make(chan struct{})
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		close(inRead2)
		<-fail
		return nil, errors.New("WebDriverAgent refused the session")
	})
	env.clock.advance(6 * time.Minute)
	env.s.prep.tick()
	<-inRead2
	go func() {
		time.Sleep(100 * time.Millisecond)
		close(fail)
	}()
	env.wantRefused("IPHONE-1", "device IPHONE-1 is not ready (no lease holds it): WebDriverAgent refused the session")
}

func TestPrepare_ReReadBoundStartsWithItsLane(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	probeHoldMax = 300 * time.Millisecond
	t.Cleanup(func() { probeHoldMax = 60 * time.Second })
	// Another iPhone's preparation holds the lane past the read's bound:
	// the read waits under its hold, a lease request waits a quarter more
	// than probeHoldMax in all and gets the 409, and the read, once it has the lane, still has
	// its whole bound and finds the address.
	lane := env.s.prep.lanes["ios"]
	lane.Lock()
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		attached()
		return statusWithIP("10.10.6.21"), nil
	})
	env.clock.advance(30 * time.Minute)
	env.s.prep.tick()
	if env.s.prep.hold("IPHONE-1") == nil {
		lane.Unlock()
		t.Fatal("no hold while the read waits for its lane")
	}
	start := time.Now()
	de := env.wantRefused("IPHONE-1", "device IPHONE-1 is having its address read (no lease holds it); try again")
	wantHeld(t, de, daemon.HeldByProbe, env.at(0))
	if took := time.Since(start); took < probeHoldMax || took > 5*time.Second {
		lane.Unlock()
		t.Fatalf("the lease request waited %v", took)
	}
	time.Sleep(probeHoldMax)
	lane.Unlock()
	env.settled()
	d := env.device("IPHONE-1")
	if d.Prep.State != daemon.PrepReady || d.Address == nil || d.Address.IPv4 != "10.10.6.21" || !d.Available {
		t.Fatalf("after the queued read %+v %+v available %t", d.Prep, d.Address, d.Available)
	}
}

func TestPrepare_ReservationWaitsForPreparation(t *testing.T) {
	env := newPrepEnv(t)
	ctx := context.Background()
	wdaGo := make(chan struct{})
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		<-wdaGo
		attached()
		return statusWithIP(iphoneIP), nil
	})
	env.device("IPHONE-1")
	// Its start comes while the iPhone is preparing: it waits, then starts
	// once the iPhone is ready.
	r := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-1", StartAt: env.at(time.Minute), TTLSec: 600})
	env.clock.advance(time.Minute)
	env.sweep()
	if l, _ := env.remote.Lease(ctx, r.ID); l.Lease.State != daemon.LeaseScheduled {
		t.Fatalf("started while preparing: %+v", l)
	}
	close(wdaGo)
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.sweep()
	if l, err := env.remote.Lease(ctx, r.ID); err != nil || l.Lease.State != daemon.LeaseActive {
		t.Fatalf("not started once ready: %+v %v", l, err)
	}
	if _, err := env.remote.ReleaseLease(ctx, r.ID); err != nil {
		t.Fatal(err)
	}
	env.settled()
	// Still preparing 2 minutes after its start: it fails with the step.
	block := make(chan struct{})
	t.Cleanup(func() { close(block) })
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		select {
		case <-block:
		case <-ctx.Done():
		}
		return nil, ctx.Err()
	})
	if code, _, _ := postPrepare(t, env.front("admin", permsManage), "IPHONE-1"); code != http.StatusOK {
		t.Fatal(code)
	}
	r = env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-1", StartAt: env.at(time.Minute), TTLSec: 600})
	env.clock.advance(time.Minute + 119*time.Second)
	env.sweep()
	if l, _ := env.remote.Lease(ctx, r.ID); l.Lease.State != daemon.LeaseScheduled {
		t.Fatalf("given up before 2 minutes: %+v", l)
	}
	env.clock.advance(time.Second)
	env.sweep()
	if _, err := env.remote.Lease(ctx, r.ID); err == nil {
		t.Fatal("still there after 2 minutes")
	}
	if i := env.lastEventIndex("lease.expired", "IPHONE-1"); i < 0 {
		t.Fatal("no lease.expired")
	}
}

func TestPrepare_ReservationOnAFailedPhoneFailsAtOnce(t *testing.T) {
	env := newPrepEnv(t)
	ctx := context.Background()
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return nil, errors.New("WebDriverAgent is not signed for this node yet")
	})
	env.waitPrep("IPHONE-1", isState(daemon.PrepFailed))
	r := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-1", StartAt: env.at(time.Minute), TTLSec: 600})
	env.clock.advance(time.Minute)
	env.sweep()
	if _, err := env.remote.Lease(ctx, r.ID); err == nil {
		t.Fatal("a reservation on a failed iPhone started or waited")
	}
	if got := env.s.leases.scheduledOn("IPHONE-1"); len(got) != 0 {
		t.Fatalf("scheduled %v", got)
	}
}

func TestPrepare_NeverPreparedDevices(t *testing.T) {
	env := newPrepEnv(t)
	env.emuAVD, env.tv, env.tvKnown = "Pixel_9", true, true
	env.s.deps.MockProps = func(id string) (daemon.MockProps, bool) {
		switch id {
		case "mock-1":
			return daemon.MockProps{}, true
		case "MOCK-PHONE":
			return daemon.MockProps{}, true
		}
		return daemon.MockProps{}, false
	}
	// A mock whose props make it an Android phone is still a mock.
	env.mu.Lock()
	env.phones = append(env.phones, daemon.DeviceInfo{ID: "MOCK-PHONE", Platform: "android", Kind: "device", State: "device", Ready: true})
	env.mu.Unlock()
	env.rewrite(strings.Replace(prepShared, `{"id": "mac"}`, `{"id": "mac"}, {"id": "MOCK-PHONE"}`, 1))
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	devs, err := env.local.Devices(context.Background(), "")
	if err != nil {
		t.Fatal(err)
	}
	seen := 0
	for _, d := range devs {
		if d.ID == "PIXEL-1" || d.ID == "IPHONE-1" {
			continue
		}
		seen++
		if d.Prep != nil || d.Address != nil {
			t.Errorf("%s (%s %s) has prep %+v", d.ID, d.Platform, d.Kind, d.Prep)
		}
	}
	if seen < 6 {
		t.Fatalf("listed %d others: %+v", seen, devs)
	}
	for _, d := range []daemon.DeviceInfo{{ID: "df-1", Platform: "android", Kind: "device", Provider: "devicefarm"},
		{ID: daemon.ComputerID, Platform: daemon.ComputerPlatform, Kind: daemon.ComputerKind}, {ID: "avd:Pixel", Platform: "android", Kind: "device"},
		{ID: "emulator-5556", Platform: "android", Kind: "device"}, {ID: "X", Platform: "web", Kind: "device"}} {
		if env.s.preparable(d) {
			t.Errorf("%s preparable", d.ID)
		}
	}
	front := env.front("admin", permsManage)
	for _, id := range []string{"SIM-UP", "mock-1", "TV-1", "MOCK-PHONE"} {
		if code, e, _ := postPrepare(t, front, id); code != http.StatusBadRequest || e.Message != "device "+id+" is not prepared" {
			t.Fatalf("prepare %s: %d %v", id, code, e)
		}
	}
}

func TestPrepare_ConfiguredSharingOnly(t *testing.T) {
	env := newPrepEnv(t)
	shared := prepShared
	env.rewrite(strings.Replace(shared, `{"id": "PIXEL-1"}, `, "", 1))
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	// The unshared Pixel: no record, no read, nothing in its listing.
	if d := env.device("PIXEL-1"); d.Prep != nil || d.Address != nil {
		t.Fatalf("unshared pixel %+v", d.Prep)
	}
	env.clock.advance(31 * time.Minute)
	env.s.prep.tick()
	env.settled()
	if env.shells.Load() != 0 {
		t.Fatal("read an unshared phone")
	}
	if code, e, _ := postPrepare(t, env.front("admin", permsManage), "PIXEL-1"); code != http.StatusNotFound {
		t.Fatalf("prepare unshared from the front: %d %v", code, e)
	}
	// Shared by a push: preparation starts. Unshared during a read: the
	// record goes, the read is cancelled and its hold released.
	inRead := make(chan struct{})
	env.setADB(func(ctx context.Context, serial string) (string, error) {
		close(inRead)
		<-ctx.Done()
		return "", ctx.Err()
	})
	env.rewrite(shared)
	<-inRead
	waitFor(t, func() bool { _, _, _, ok := env.s.prep.view("PIXEL-1"); return ok })
	env.rewrite(strings.Replace(shared, `{"id": "PIXEL-1"}, `, "", 1))
	waitFor(t, func() bool { _, _, _, ok := env.s.prep.view("PIXEL-1"); return !ok })
	env.settled()
	if d := env.device("PIXEL-1"); d.Prep != nil {
		t.Fatalf("unshared again %+v", d.Prep)
	}
}

func TestPrepare_UnshareReleasesAHold(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	inRead := make(chan struct{})
	env.setADB(func(ctx context.Context, serial string) (string, error) {
		close(inRead)
		<-ctx.Done()
		return "", ctx.Err()
	})
	env.clock.advance(31 * time.Minute)
	env.s.prep.tick()
	<-inRead
	held := env.s.prep.hold("PIXEL-1")
	if held == nil {
		t.Fatal("no hold")
	}
	env.rewrite(strings.Replace(prepShared, `{"id": "PIXEL-1"}, `, "", 1))
	select {
	case <-held:
	case <-time.After(10 * time.Second):
		t.Fatal("the hold outlived the unshare")
	}
	env.settled()
}

func TestPrepare_MockProps(t *testing.T) {
	env := newPrepEnv(t)
	env.s.deps.MockProps = func(id string) (daemon.MockProps, bool) {
		switch id {
		case "mock-1":
			return daemon.MockProps{Address: "10.10.5.10", Prep: &daemon.DevicePrep{State: daemon.PrepFailed, Step: daemon.PrepStepWDA, Reason: "developer profile not trusted"}}, true
		case "mock-2":
			return daemon.MockProps{Prep: &daemon.DevicePrep{State: daemon.PrepPreparing, Step: daemon.PrepStepAddress}}, true
		}
		return daemon.MockProps{}, false
	}
	d := env.device("mock-1")
	if d.Address == nil || d.Address.IPv4 != "10.10.5.10" || d.Address.Source != "mock" || d.Address.ReadAt != env.at(0) ||
		d.Prep == nil || d.Prep.State != daemon.PrepFailed || d.Available {
		t.Fatalf("mock-1 %+v %+v", d.Prep, d.Address)
	}
	env.wantRefused("mock-1", "device mock-1 is not ready (no lease holds it): developer profile not trusted")
	env.wantRefused("mock-2", "device mock-2 is preparing (address; no lease holds it)")
	env.s.deps.MockProps = func(id string) (daemon.MockProps, bool) { return daemon.MockProps{}, id == "mock-1" || id == "mock-2" }
	if d := env.device("mock-2"); d.Address != nil || d.Prep != nil || !d.Available {
		t.Fatalf("mock-2 without props %+v", d)
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "mock-2", TTLSec: 60})
}

func TestPrepare_OffKeepsTheHubAsItWas(t *testing.T) {
	env := newPrepEnv(t, func(c *daemon.Config) { c.PrepareDevices = false })
	if env.s.prep != nil {
		t.Fatal("a preparer without PrepareDevices")
	}
	env.s.deps.MockProps = func(id string) (daemon.MockProps, bool) {
		return daemon.MockProps{Address: "10.10.5.10", Prep: &daemon.DevicePrep{State: daemon.PrepFailed}}, id == "mock-1"
	}
	for _, id := range []string{"IPHONE-1", "PIXEL-1", "mock-1"} {
		d := env.device(id)
		if d.Prep != nil || d.Address != nil || !d.Available {
			t.Fatalf("%s %+v", id, d)
		}
		l := env.lease(env.remote, daemon.LeaseRequest{Device: id, TTLSec: 60})
		if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
			t.Fatal(err)
		}
	}
	// No prepare route: 404, with the words any path without a route gets.
	if code, e, _ := postPrepare(t, env.local, "PIXEL-1"); code != http.StatusNotFound || e == nil || e.Message != daemon.NoRouteMessage(http.MethodPost, "/v1/devices/PIXEL-1/prepare") {
		t.Fatalf("prepare route without PrepareDevices: %d %v", code, e)
	}
}

func TestPrepare_FrontRouteNeedsManage(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	if code, e, _ := postPrepare(t, env.front("dev", permsUse), "PIXEL-1"); code != http.StatusForbidden || e.Code != daemon.CodeForbidden {
		t.Fatalf("without manage: %d %v", code, e)
	}
	shells := env.shells.Load()
	code, e, d := postPrepare(t, env.front("admin", permsManage), "PIXEL-1")
	if code != http.StatusOK || e != nil || d.ID != "PIXEL-1" || d.Prep == nil {
		t.Fatalf("with manage: %d %v %+v", code, e, d)
	}
	env.settled()
	if env.shells.Load() != shells+1 {
		t.Fatal("prepare ran no read")
	}
	// The admin socket (masond) needs no principal.
	if code, e, _ := postPrepare(t, env.local, "PIXEL-1"); code != http.StatusOK {
		t.Fatalf("admin socket: %d %v", code, e)
	}
	env.settled()
	if code, _, _ := postPrepare(t, env.local, "NOPE"); code != http.StatusNotFound {
		t.Fatalf("unknown device: %d", code)
	}
}

func TestPrepare_PrepareAgainWhileRunningIsInUse(t *testing.T) {
	env := newPrepEnv(t)
	block := make(chan struct{})
	env.setADB(func(ctx context.Context, serial string) (string, error) {
		<-block
		return wlan0Out, nil
	})
	env.device("PIXEL-1")
	if code, e, _ := postPrepare(t, env.local, "PIXEL-1"); code != http.StatusConflict || e.Message != "device PIXEL-1 is preparing (address; no lease holds it)" || e.Details["heldBy"] != daemon.HeldByPreparation {
		t.Fatalf("during preparation: %d %v", code, e)
	}
	close(block)
	env.settled()
}

func TestPrepare_InUseAsItAppears(t *testing.T) {
	env := newPrepEnv(t)
	// Attached before the hub first saw it (a local session): ready with no
	// address, read once idle.
	env.s.Registry().MarkAttached(daemon.DeviceInfo{ID: "PIXEL-1", Platform: "android", Attached: true})
	d := env.device("PIXEL-1")
	if d.Prep == nil || d.Prep.State != daemon.PrepReady || d.Address != nil {
		t.Fatalf("in use %+v", d.Prep)
	}
	env.settled()
	if env.shells.Load() != 0 {
		t.Fatal("read a phone in use")
	}
	env.s.Registry().MarkDetached("PIXEL-1")
	env.s.prep.tick()
	env.settled()
	if d := env.device("PIXEL-1"); d.Address == nil || d.Address.IPv4 != pixelIP {
		t.Fatalf("idle %+v %+v", d.Prep, d.Address)
	}
}

// A lease request and a read taking its hold race: the request is either
// granted before the hold (no read runs), or waits it out and is granted.
func TestPrepare_RaceGrantAgainstHold(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	for range 20 {
		env.clock.advance(31 * time.Minute)
		var wg sync.WaitGroup
		var res *daemon.LeaseResult
		var err error
		wg.Add(2)
		go func() { defer wg.Done(); env.s.prep.tick() }()
		go func() {
			defer wg.Done()
			res, err = env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 60})
		}()
		wg.Wait()
		if err != nil {
			t.Fatal(err)
		}
		env.settled()
		if _, err := env.remote.ReleaseLease(context.Background(), res.Lease.ID); err != nil {
			t.Fatal(err)
		}
		env.settled()
	}
}

// postDeviceRoute posts POST /v1/devices/<id>/<route> to c's daemon.
func postDeviceRoute(t *testing.T, c *daemon.Client, id, route string) (int, *daemon.Error, daemon.DeviceInfo) {
	t.Helper()
	req, _ := http.NewRequest(http.MethodPost, c.BaseURL()+"/v1/devices/"+id+"/"+route, nil)
	req.Header.Set("Authorization", "Bearer t")
	res, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var out daemon.DeviceResult
	_ = json.NewDecoder(res.Body).Decode(&out)
	if out.Error != nil {
		return res.StatusCode, &daemon.Error{ErrorBody: *out.Error}, out.Device
	}
	return res.StatusCode, nil, out.Device
}

// savedPreps reads the hub's prepared.json.
func (e *prepEnv) savedPreps() map[string]savedPrep {
	e.t.Helper()
	data, err := os.ReadFile(e.s.prep.preparedPath())
	if err != nil {
		e.t.Fatal(err)
	}
	var f preparedFile
	if err := json.Unmarshal(data, &f); err != nil {
		e.t.Fatal(err)
	}
	return f.Devices
}

// The hub restarts with a lease restored on a prepared phone: the phone is
// in use as it appears, so nothing reads it, and it keeps the address
// prepared.json kept from before the restart. A phone with nothing saved
// has no address, as before.
func TestPrepare_RestoredLeaseKeepsItsAddress(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	saved := env.savedPreps()
	pixel, iphone := saved["PIXEL-1"], saved["IPHONE-1"]
	if pixel.State != daemon.PrepReady || pixel.Address == nil || pixel.Address.IPv4 != pixelIP || pixel.Address.MAC != "02:00:00:aa:bb:cc" || pixel.Address.ReadAt != env.at(0) {
		t.Fatalf("saved pixel %+v %+v", pixel, pixel.Address)
	}
	if iphone.Address == nil || iphone.Address.IPv4 != iphoneIP {
		t.Fatalf("saved iphone %+v", iphone)
	}
	if info, err := os.Stat(env.s.prep.preparedPath()); err != nil || info.Mode().Perm() != 0o600 || filepath.Dir(env.s.prep.preparedPath()) != filepath.Dir(LeasesPath(env.s.cfg.Name)) {
		t.Fatalf("prepared.json %v %v", info, err)
	}
	pl := env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 7200})
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 7200})
	// The restart: the hub has no records, and the leases are restored.
	// The iPhone was never prepared before it.
	f := env.s.prep.readPrepared()
	delete(f.Devices, "IPHONE-1")
	data, err := json.Marshal(f)
	if err != nil {
		t.Fatal(err)
	}
	if err := writePrepared(env.s.prep.preparedPath(), data); err != nil {
		t.Fatal(err)
	}
	env.s.prep.mu.Lock()
	env.s.prep.last = env.s.prep.readPrepared().Devices
	env.s.prep.mu.Unlock()
	env.s.prep.drop("PIXEL-1", "restart")
	env.s.prep.drop("IPHONE-1", "restart")
	shells, sessions := env.shells.Load(), env.sessions.Load()
	env.clock.advance(10 * time.Minute)
	d := env.device("PIXEL-1")
	if d.Prep == nil || d.Prep.State != daemon.PrepReady || d.Address == nil || d.Address.IPv4 != pixelIP || d.Address.MAC != "02:00:00:aa:bb:cc" || d.Address.ReadAt != env.at(-10*time.Minute) {
		t.Fatalf("restored pixel %+v %+v", d.Prep, d.Address)
	}
	env.logPrep("a lease restored across a restart", "PIXEL-1")
	if d := env.device("IPHONE-1"); d.Prep == nil || d.Prep.State != daemon.PrepReady || d.Address != nil {
		t.Fatalf("never prepared %+v %+v", d.Prep, d.Address)
	}
	env.s.prep.tick()
	env.settled()
	if env.shells.Load() != shells || env.sessions.Load() != sessions {
		t.Fatal("read a phone in use")
	}
	// Its read time came with it: once it is 30 minutes old, the lease's
	// end reads it before the phone is free.
	env.clock.advance(21 * time.Minute)
	if _, err := env.remote.ReleaseLease(context.Background(), pl.Lease.ID); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return env.shells.Load() == shells+1 })
	env.settled()
}

// An Android phone's address is read again now on the admin socket, also
// during a lease: a new network's address and MAC replace the old ones in
// the listing and prepared.json, and a read that finds none clears them.
func TestPrepare_ReadAddressNow(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 7200})
	env.setADB(func(ctx context.Context, serial string) (string, error) {
		return "3: wlan0    inet 10.10.8.105/24 brd 10.10.8.255 scope global wlan0\n72:cc:33:14:94:ad\n", nil
	})
	env.clock.advance(time.Minute)
	code, e, d := postDeviceRoute(t, env.local, "PIXEL-1", "address")
	if code != http.StatusOK || e != nil || d.Address == nil || d.Address.IPv4 != "10.10.8.105" || d.Address.MAC != "72:cc:33:14:94:ad" || d.Address.ReadAt != env.at(0) || d.Lease == nil {
		t.Fatalf("read now: %d %v %+v %+v", code, e, d.Address, d.Lease)
	}
	t.Logf("read now during a lease (holder %s): %d address %+v", l.Lease.Holder, code, *d.Address)
	if listed := env.device("PIXEL-1"); listed.Address == nil || listed.Address.IPv4 != "10.10.8.105" {
		t.Fatalf("listing %+v", listed.Address)
	}
	if saved := env.savedPreps()["PIXEL-1"]; saved.Address == nil || saved.Address.MAC != "72:cc:33:14:94:ad" {
		t.Fatalf("saved %+v", saved)
	}
	env.setADB(func(ctx context.Context, serial string) (string, error) { return wlan0NoIP, nil })
	code, e, d = postDeviceRoute(t, env.local, "PIXEL-1", "address")
	if code != http.StatusOK || e != nil || d.Address != nil || d.Prep == nil || d.Prep.Reason != noWiFiAddress {
		t.Fatalf("no address: %d %v %+v %+v", code, e, d.Address, d.Prep)
	}
	if saved := env.savedPreps()["PIXEL-1"]; saved.Address != nil || saved.Reason != noWiFiAddress {
		t.Fatalf("saved %+v", saved)
	}
	// Only masond's admin socket; Android only; a read in flight is 409.
	if code, e, _ := postDeviceRoute(t, env.front("admin", permsManage), "PIXEL-1", "address"); code != http.StatusForbidden || e.Code != daemon.CodeForbidden {
		t.Fatalf("front: %d %v", code, e)
	}
	if code, e, _ := postDeviceRoute(t, env.local, "IPHONE-1", "address"); code != http.StatusBadRequest || !strings.Contains(e.Message, "only on Android") {
		t.Fatalf("iphone: %d %v", code, e)
	}
	if code, _, _ := postDeviceRoute(t, env.local, "NOPE", "address"); code != http.StatusNotFound {
		t.Fatalf("unknown: %d", code)
	}
	if code, _, _ := postDeviceRoute(t, env.local, "mock-1", "address"); code != http.StatusBadRequest {
		t.Fatalf("mock: %d", code)
	}
	block := make(chan struct{})
	env.setADB(func(ctx context.Context, serial string) (string, error) {
		<-block
		return wlan0Out, nil
	})
	done := make(chan int)
	go func() {
		code, _, _ := postDeviceRoute(t, env.local, "PIXEL-1", "address")
		done <- code
	}()
	waitFor(t, func() bool {
		env.s.prep.mu.Lock()
		defer env.s.prep.mu.Unlock()
		return env.s.prep.recs["PIXEL-1"].running
	})
	// A second read on the leased phone names the lease that holds it,
	// never "no lease holds it".
	if code, e, _ := postDeviceRoute(t, env.local, "PIXEL-1", "address"); code != http.StatusConflict || e.Code != daemon.CodeDeviceInUse ||
		e.Details["heldBy"] != daemon.HeldByLease || e.Details["holder"] != l.Lease.Holder ||
		!strings.HasPrefix(e.Message, "device PIXEL-1 is leased by") || strings.Contains(e.Message, "no lease holds it") {
		close(block)
		t.Fatalf("during a read on a leased phone: %d %v", code, e)
	}
	close(block)
	if code := <-done; code != http.StatusOK {
		t.Fatalf("blocked read: %d", code)
	}
	env.settled()
	// With no lease, it says another address read runs.
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.settled()
	block = make(chan struct{})
	go func() {
		code, _, _ := postDeviceRoute(t, env.local, "PIXEL-1", "address")
		done <- code
	}()
	waitFor(t, func() bool {
		env.s.prep.mu.Lock()
		defer env.s.prep.mu.Unlock()
		return env.s.prep.recs["PIXEL-1"].running
	})
	if code, e, _ := postDeviceRoute(t, env.local, "PIXEL-1", "address"); code != http.StatusConflict || e.Details["heldBy"] != daemon.HeldByProbe ||
		e.Message != "device PIXEL-1 is having its address read by another request; try again" {
		close(block)
		t.Fatalf("during a read: %d %v", code, e)
	}
	close(block)
	if code := <-done; code != http.StatusOK {
		t.Fatalf("blocked read: %d", code)
	}
	env.settled()
	// During a preparation it says the phone is preparing.
	block = make(chan struct{})
	if code, e, _ := postPrepare(t, env.local, "PIXEL-1"); code != http.StatusOK {
		t.Fatalf("retry: %d %v", code, e)
	}
	if code, e, _ := postDeviceRoute(t, env.local, "PIXEL-1", "address"); code != http.StatusConflict || !strings.HasPrefix(e.Message, "device PIXEL-1 is preparing") || e.Details["heldBy"] != daemon.HeldByPreparation {
		t.Fatalf("during a preparation: %d %v", code, e)
	}
	close(block)
	env.settled()
}

// DeviceInfo's prep and address keep the JSON names of the JavaScript
// client's copy (types/mason/testing/types.ts).
func TestPrepare_JSONNamesMatchTypesTS(t *testing.T) {
	src, err := os.ReadFile(filepath.Join("..", "..", "..", "types", "mason", "testing", "types.ts"))
	if err != nil {
		t.Fatal(err)
	}
	ts := string(src)
	b, _ := json.Marshal(daemon.DeviceInfo{Prep: &daemon.DevicePrep{State: "s", Step: "x", Reason: "r", RetryAt: "t"},
		Address: &daemon.DeviceAddress{IPv4: "i", MAC: "m", Source: "s", ReadAt: "t"}})
	var m map[string]any
	_ = json.Unmarshal(b, &m)
	for field, iface := range map[string]string{"prep": "DevicePrep", "address": "DeviceAddress"} {
		if !regexp.MustCompile(`(?m)^\s+` + field + `\?: ` + iface + `$`).MatchString(ts) {
			t.Errorf("types.ts DeviceInfo has no %s?: %s", field, iface)
		}
		body := regexp.MustCompile(`(?s)export interface ` + iface + ` \{(.*?)\n\}`).FindStringSubmatch(ts)
		if body == nil {
			t.Fatalf("types.ts has no interface %s", iface)
		}
		for name := range m[field].(map[string]any) {
			if !regexp.MustCompile(`(?m)^\s+` + name + `\??: `).MatchString(body[1]) {
				t.Errorf("%s lacks %s", iface, name)
			}
		}
	}
}

// A device whose calls need its Wi-Fi address (masond's conditioner relay
// writes needsAddress) is listed shapeable only while it has one and is
// neither preparing nor failed, in the listing, the config view and the
// attach answer; ordinary calls keep shaping whatever the phone's state.
func TestPrepare_TrafficShapingNeedsAddress(t *testing.T) {
	env := newPrepEnv(t)
	shaping := func(needsAddress bool) string {
		s := `"trafficShaping": {"setTrafficShape": {"method": "POST", "url": "http://127.0.0.1:1/shape"}, "resetTrafficShape": {"method": "DELETE", "url": "http://127.0.0.1:1/shape"}`
		if needsAddress {
			s += `, "needsAddress": true`
		}
		return s + "}"
	}
	env.rewrite(`{"hubDevices": [{"id": "IPHONE-1"}, {"id": "PIXEL-1", ` + shaping(false) + `}, {"id": "mock-1", ` + shaping(true) + `}, {"id": "mock-2", ` + shaping(true) + `}, {"id": "offline", ` + shaping(true) + `}], "engine": {"wda": {"teamId": "TEAM000001"}}}`)
	props := map[string]daemon.MockProps{
		"mock-1": {Address: "10.10.5.10"},
		"mock-2": {Prep: &daemon.DevicePrep{State: daemon.PrepPreparing, Step: daemon.PrepStepAddress}},
	}
	var mu sync.Mutex
	env.s.deps.MockProps = func(id string) (daemon.MockProps, bool) {
		mu.Lock()
		defer mu.Unlock()
		m, ok := props[id]
		return m, ok
	}
	check := func(id string, shaping bool, reason string) {
		t.Helper()
		if d := env.device(id); d.TrafficShaping != shaping || d.TrafficShapingReason != reason {
			t.Errorf("%s listed: %v %q, want %v %q", id, d.TrafficShaping, d.TrafficShapingReason, shaping, reason)
		}
		var view daemon.HubConfigListing
		if err := json.Unmarshal(configRequest(t, env.local, "GET", "", "", 200), &view); err != nil {
			t.Fatal(err)
		}
		for _, row := range view.Devices {
			if row.ID == id && (row.TrafficShaping != shaping || row.TrafficShapingReason != reason) {
				t.Errorf("%s config row: %v %q, want %v %q", id, row.TrafficShaping, row.TrafficShapingReason, shaping, reason)
			}
		}
	}
	check("mock-1", true, "")
	check("mock-2", false, "preparing (address)")
	// Ordinary calls: shapeable while it prepares, and once ready.
	check("PIXEL-1", true, "")
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	check("PIXEL-1", true, "")
	var view daemon.HubConfigListing
	if err := json.Unmarshal(configRequest(t, env.local, "GET", "", "", 200), &view); err != nil {
		t.Fatal(err)
	}
	found := false
	for _, row := range view.Devices {
		if row.ID != "offline" {
			continue
		}
		found = true
		if row.Listed || row.TrafficShaping || row.TrafficShapingReason != daemon.NotConnectedReason {
			t.Errorf("an unlisted relay device's row: %+v", row)
		}
	}
	if !found {
		t.Errorf("the config listing has no row for the unlisted relay device: %+v", view.Devices)
	}

	// The lease answer is annotated; the attach answer is not, so the
	// hub's prep and address decide.
	if l := env.lease(env.local, daemon.LeaseRequest{Device: "mock-1", TTLSec: 60}); l.Device == nil || !l.Device.TrafficShaping {
		t.Errorf("lease answer: %+v", l.Device)
	}
	d, err := env.local.Attach(context.Background(), "mock-1", daemon.AttachConfig{Platform: "mock"})
	if err != nil {
		t.Fatal(err)
	}
	if !d.TrafficShaping || d.TrafficShapingReason != "" {
		t.Errorf("attach answer with an address: %+v", d)
	}
	mu.Lock()
	props["mock-1"] = daemon.MockProps{Prep: &daemon.DevicePrep{State: daemon.PrepReady, Reason: noWiFiAddress}}
	props["mock-2"] = daemon.MockProps{Prep: &daemon.DevicePrep{State: daemon.PrepFailed, Reason: "developer profile not trusted"}, Address: "10.10.5.11"}
	mu.Unlock()
	check("mock-1", false, noWiFiAddress)
	check("mock-2", false, "not ready: developer profile not trusted")
	if p, a := env.s.ShapingPrep("mock-1"); p == nil || p.Reason != noWiFiAddress || a != nil {
		t.Errorf("ShapingPrep(mock-1) = %+v %+v", p, a)
	}
	if p, a := env.s.ShapingPrep("IPHONE-9"); p != nil || a != nil {
		t.Errorf("ShapingPrep of a device without a record = %+v %+v", p, a)
	}
}

// A prepared phone's Wi-Fi address, which its WebDriverAgent listens on,
// is refused to a remote caller's browser and session JavaScript
// (netguard) while the hub lists it, and allowed again once the phone
// leaves the listing or the hub stops.
func TestPrepare_ListedAddressIsGuarded(t *testing.T) {
	const phoneIP = "192.0.2.61"
	ip := net.ParseIP(phoneIP)
	env := newPrepEnv(t)
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		attached()
		return statusWithIP(phoneIP), nil
	})
	if d := env.waitPrep("IPHONE-1", isState(daemon.PrepReady)); d.Address == nil || d.Address.IPv4 != phoneIP {
		t.Fatalf("ready iPhone %+v", d.Address)
	}
	waitFor(t, func() bool { return netguard.Reason(ip) == "a listed device's address" })
	if err := netguard.Control("tcp", net.JoinHostPort(phoneIP, "8100"), nil); !errors.Is(err, netguard.ErrRefused) {
		t.Fatalf("the phone's WebDriverAgent port dialed: %v", err)
	}
	// The phone goes: a whole listing drops its record, and a refresh its
	// address.
	env.mu.Lock()
	env.phones = []daemon.DeviceInfo{prepPixel}
	env.mu.Unlock()
	waitFor(t, func() bool {
		if _, err := env.local.Devices(context.Background(), ""); err != nil {
			t.Fatal(err)
		}
		return !netguard.Blocked(ip)
	})
	// Back, then the hub stops: its source goes with it.
	env.mu.Lock()
	env.phones = []daemon.DeviceInfo{prepIPhone, prepPixel}
	env.mu.Unlock()
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	waitFor(t, func() bool { return netguard.Blocked(ip) })
	env.settled()
	if err := env.s.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return !netguard.Blocked(ip) })
}

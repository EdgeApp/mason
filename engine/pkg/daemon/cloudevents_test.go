package daemon

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
)

// eventLog collects the daemon's events.
type eventLog struct {
	mu  sync.Mutex
	all []Event
}

func collectEvents(t *testing.T, s *Server) *eventLog {
	t.Helper()
	ch, _, unsub := s.events.Subscribe("", 0)
	l := &eventLog{}
	stop := make(chan struct{})
	go func() {
		for {
			select {
			case ev := <-ch:
				l.mu.Lock()
				l.all = append(l.all, ev)
				l.mu.Unlock()
			case <-stop:
				return
			}
		}
	}()
	// The subscription's channel is never closed: stop the reader.
	t.Cleanup(func() { unsub(); close(stop) })
	return l
}

// of lists the events of type typ (and message msg, when not "").
func (l *eventLog) of(typ, msg string) []Event {
	l.mu.Lock()
	defer l.mu.Unlock()
	var out []Event
	for _, ev := range l.all {
		if ev.Type == typ && (msg == "" || ev.Message == msg) {
			out = append(out, ev)
		}
	}
	return out
}

func (l *eventLog) wait(t *testing.T, typ, msg string, n int) []Event {
	t.Helper()
	waitUntil(t, 5*time.Second, typ+" "+msg, func() bool { return len(l.of(typ, msg)) >= n })
	return l.of(typ, msg)
}

// A cloud device's device.created and device.released name its session;
// device.released carries its minutes.
func TestCloudEvents_CreatedAndReleased(t *testing.T) {
	e := newRemoteEnv(t, nil)
	log := collectEvents(t, e.s)
	dev := e.launch(cloudprov.CloudSpec{})
	created := log.wait(t, "device.created", "", 1)[0]
	c := created.Cloud
	if c == nil || c.Provider != "devicefarm" || c.Ref != dev.ProviderRef || c.Model != "Google Pixel 8" || c.Platform != "android" ||
		c.Holder != "" || c.StartedAt == "" || c.ReleasePending {
		t.Fatalf("device.created cloud: %+v", c)
	}
	if _, err := e.c.StopDeviceResult(context.Background(), dev.ID, false); err != nil {
		t.Fatal(err)
	}
	rel := log.wait(t, "device.released", "stopped", 1)[0]
	if rel.Cloud == nil || *rel.Cloud != *c || rel.DeviceMinutes == nil || rel.DeviceMinutes.Total != 2 {
		t.Fatalf("device.released: %+v %+v", rel.Cloud, rel.DeviceMinutes)
	}
	// The ledger entry recorded the platform.
	e.f.Hold = make(chan struct{})
	go func() {
		_, _ = e.c.CreateDevice(context.Background(), BootRequest{Create: &CreateSpec{Cloud: &cloudprov.CloudSpec{Platform: "ios"}}})
	}()
	waitUntil(t, 5*time.Second, "the ledger entry", func() bool {
		entries, _ := ReadLedger()
		return len(entries) == 1 && entries[0].Platform == "ios"
	})
	close(e.f.Hold)
}

// A release that fails publishes device.released with releasePending and
// no minutes; the retry that ends the session publishes the minutes for
// the same ref.
func TestCloudEvents_ReleasePendingThenRetried(t *testing.T) {
	e := newRemoteEnv(t, nil)
	log := collectEvents(t, e.s)
	dev := e.launch(cloudprov.CloudSpec{})
	var fails atomic.Int32
	fails.Store(1)
	e.f.ReleaseFn = func(string) error {
		if fails.Add(-1) >= 0 {
			return errors.New("InternalServiceException")
		}
		return nil
	}
	_, _ = e.c.StopDeviceResult(context.Background(), dev.ID, false)
	first := log.wait(t, "device.released", "stopped", 1)[0]
	if first.Cloud == nil || !first.Cloud.ReleasePending || first.DeviceMinutes != nil || first.Cloud.Ref != dev.ProviderRef {
		t.Fatalf("the failed release: %+v %+v", first.Cloud, first.DeviceMinutes)
	}
	retried := log.wait(t, "device.released", "retried", 1)[0]
	if retried.Cloud == nil || retried.Cloud.ReleasePending || retried.Cloud.Ref != dev.ProviderRef || retried.Cloud.Model != "Google Pixel 8" ||
		retried.DeviceMinutes == nil || retried.DeviceMinutes.Total != 4 || retried.Device != dev.ID {
		t.Fatalf("the retried release: %+v %+v", retried.Cloud, retried.DeviceMinutes)
	}
}

// A launch that fails after its session exists publishes one
// launch-failed device.released when the session is stopped; when the stop
// fails, a launch-failed with releasePending (so the ledger counts the
// running session) and then the retried one that ends it.
func TestCloudEvents_LaunchFailed(t *testing.T) {
	e := newRemoteEnv(t, nil)
	log := collectEvents(t, e.s)
	ctx := context.Background()
	create := func(platform string) error {
		_, err := e.c.CreateDevice(ctx, BootRequest{Create: &CreateSpec{Cloud: &cloudprov.CloudSpec{Platform: platform}}})
		return err
	}
	// The WebDriver session does not open; the stop succeeds.
	e.s.deps.NewRemoteDriver = func(context.Context, string, map[string]any) (RemoteDriver, DriverInfo, error) {
		return nil, DriverInfo{}, errors.New("session not created")
	}
	if err := create("android"); err == nil {
		t.Fatal("the launch passed")
	}
	lf := log.wait(t, "device.released", "launch-failed", 1)
	if len(lf) != 1 || lf[0].Cloud == nil || lf[0].Cloud.Provider != "devicefarm" || lf[0].Cloud.Platform != "android" ||
		lf[0].Cloud.Ref == "" || lf[0].Cloud.StartedAt == "" || lf[0].DeviceMinutes == nil || lf[0].DeviceMinutes.Total != 2 {
		t.Fatalf("launch-failed: %+v", lf)
	}
	if n := len(log.of("device.released", "retried")); n != 0 {
		t.Fatalf("%d retried event(s) after a stop that succeeded", n)
	}
	// The stop fails once: the retry publishes, with the orphan's shape.
	var fails atomic.Int32
	fails.Store(1)
	e.f.ReleaseFn = func(string) error {
		if fails.Add(-1) >= 0 {
			return errors.New("ServiceUnavailableException")
		}
		return nil
	}
	if err := create("ios"); err == nil {
		t.Fatal("the launch passed")
	}
	r := log.wait(t, "device.released", "retried", 1)[0]
	if r.Cloud == nil || r.Cloud.Platform != "ios" || r.Cloud.Ref == "" || r.Cloud.Model != "" || r.Cloud.ReleasePending || r.DeviceMinutes == nil {
		t.Fatalf("retried after a failed launch: %+v", r)
	}
	all := log.of("device.released", "launch-failed")
	if len(all) != 2 {
		t.Fatalf("%d launch-failed events", len(all))
	}
	if p := all[1]; p.Cloud == nil || !p.Cloud.ReleasePending || p.Cloud.Ref != r.Cloud.Ref || p.Cloud.Platform != "ios" ||
		p.Cloud.StartedAt == "" || p.DeviceMinutes != nil || p.Seq > r.Seq {
		t.Fatalf("the pending launch-failed: %+v %+v", p, p.Cloud)
	}
	// The provider gives up a session it could not stop: pending, then
	// retried, under the ledger entry's ref.
	e.f.ReleaseFn = nil
	e.f.FailAfterCreated = cloudprov.Errorf(cloudprov.DeviceBusy, "busy; stopping the session failed")
	if err := create("android"); err == nil {
		t.Fatal("the launch passed")
	}
	all = log.wait(t, "device.released", "launch-failed", 3)
	p := all[2]
	if p.Cloud == nil || !p.Cloud.ReleasePending || p.Cloud.Platform != "android" || p.Cloud.StartedAt == "" {
		t.Fatalf("the pending launch-failed of an unstopped session: %+v", p.Cloud)
	}
	r2 := log.wait(t, "device.released", "retried", 2)[1]
	if r2.Cloud == nil || r2.Cloud.Ref != p.Cloud.Ref || r2.Cloud.ReleasePending {
		t.Fatalf("its retried release: %+v", r2.Cloud)
	}
}

// A launch cancelled while the provider holds it publishes one
// session.abandoned with the provider's minutes, and its ledger entry goes.
func TestCloudEvents_CancelledLaunch(t *testing.T) {
	e := newRemoteEnv(t, nil)
	log := collectEvents(t, e.s)
	e.f.Hold = make(chan struct{})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan *Error, 1)
	go func() {
		_, err := e.s.launchCloud(ctx, cloudprov.CloudSpec{Provider: "devicefarm", Platform: "android"}, "key:7")
		done <- err
	}()
	waitUntil(t, 5*time.Second, "the session to be recorded", func() bool {
		entries, _ := ReadLedger()
		return len(entries) == 1
	})
	cancel()
	if err := <-done; err == nil {
		t.Fatal("a cancelled launch passed")
	}
	lf := log.wait(t, "session.abandoned", "launch-failed", 1)
	if len(lf) != 1 || lf[0].Cloud.Platform != "android" || lf[0].Cloud.StartedAt == "" || lf[0].DeviceMinutes == nil || lf[0].DeviceMinutes.Total != 1 {
		t.Fatalf("session.abandoned: %+v", lf)
	}
	if n := len(log.of("device.released", "")); n != 0 {
		t.Fatalf("%d device.released for a device never created", n)
	}
	if entries, _ := ReadLedger(); len(entries) != 0 {
		t.Fatalf("ledger: %+v", entries)
	}
}

// The orphan a dead engine left is released with its account, ref and
// platform (none for an entry written before the platform was recorded),
// by the first SetCloud that installs its account.
func TestCloudEvents_Orphaned(t *testing.T) {
	e := newRemoteEnv(t, nil)
	log := collectEvents(t, e.s)
	self := e.s.cfg.Name
	for _, en := range []CloudEntry{
		{Daemon: self, PID: 999999, ID: "df-aaaa0001", Provider: "devicefarm", Account: "aws-a", ProviderRef: "ref-1", StartedAt: "2026-12-02T10:00:00Z", Platform: "android"},
		{Daemon: self, PID: 999999, ID: "df-aaaa0002", Provider: "devicefarm", Account: "aws-a", ProviderRef: "ref-2", StartedAt: "2026-12-02T10:01:00Z"},
	} {
		if err := addLedgerEntry(en); err != nil {
			t.Fatal(err)
		}
	}
	e.s.SetCloud(CloudConfig{Providers: map[string]func() (cloudprov.RemoteProvider, error){
		"devicefarm": func() (cloudprov.RemoteProvider, error) { return e.f, nil }}, MaxDevices: 2, Account: "aws-a"})
	got := log.wait(t, "device.released", "orphaned", 2)
	byRef := map[string]*CloudEvent{}
	for _, ev := range got {
		byRef[ev.Cloud.Ref] = ev.Cloud
	}
	if c := byRef["ref-1"]; c == nil || c.Provider != "devicefarm" || c.Account != "aws-a" || c.Platform != "android" || c.StartedAt != "2026-12-02T10:00:00Z" {
		t.Fatalf("ref-1: %+v", c)
	}
	if c := byRef["ref-2"]; c == nil || c.Platform != "" || c.Account != "aws-a" {
		t.Fatalf("ref-2: %+v", c)
	}
}

// A session an earlier run left on another account is not released with
// the installed account's credentials, which cannot stop it: it waits for
// the SetCloud that installs its own account.
func TestCloudEvents_OrphanedOnAnotherAccount(t *testing.T) {
	e := newRemoteEnv(t, nil)
	log := collectEvents(t, e.s)
	self := e.s.cfg.Name
	for _, en := range []CloudEntry{
		{Daemon: self, PID: 999999, ID: "df-aaaa0001", Provider: "devicefarm", Account: "aws-a", ProviderRef: "ref-a", StartedAt: "2026-12-02T10:00:00Z"},
		{Daemon: self, PID: 999999, ID: "df-bbbb0001", Provider: "devicefarm", Account: "aws-b", ProviderRef: "ref-b", StartedAt: "2026-12-02T10:01:00Z"},
	} {
		if err := addLedgerEntry(en); err != nil {
			t.Fatal(err)
		}
	}
	push := func(account string) {
		e.s.SetCloud(CloudConfig{Providers: map[string]func() (cloudprov.RemoteProvider, error){
			"devicefarm": func() (cloudprov.RemoteProvider, error) { return e.f, nil }}, MaxDevices: 2, Account: account})
	}
	push("aws-b")
	if got := log.wait(t, "device.released", "orphaned", 1); got[0].Cloud.Ref != "ref-b" {
		t.Fatalf("released on aws-b: %+v", got[0].Cloud)
	}
	waitUntil(t, 5*time.Second, "ref-b to leave the ledger", func() bool {
		entries, _ := ReadLedger()
		return len(entries) == 1
	})
	if refs := e.f.ReleasedRefs(); len(refs) != 1 || refs[0] != "ref-b" {
		t.Fatalf("released %v with aws-b's credentials", refs)
	}
	if entries, _ := ReadLedger(); entries[0].ProviderRef != "ref-a" {
		t.Fatalf("ledger: %+v", entries)
	}
	// The same account pushed again (new limits) runs nothing more.
	push("aws-b")
	// Switching to aws-a releases aws-a's session.
	push("aws-a")
	got := log.wait(t, "device.released", "orphaned", 2)
	if got[1].Cloud.Ref != "ref-a" || got[1].Cloud.Account != "aws-a" {
		t.Fatalf("released on aws-a: %+v", got[1].Cloud)
	}
	waitUntil(t, 5*time.Second, "an empty ledger", func() bool {
		entries, _ := ReadLedger()
		return len(entries) == 0
	})
	if refs := e.f.ReleasedRefs(); len(refs) != 2 {
		t.Fatalf("released %v", refs)
	}
}

// SetCloud replaces the providers, the cap and the limits; the first one
// with a provider releases the orphans the start skipped.
func TestCloud_SetCloud(t *testing.T) {
	e := newCloudEnv(t, true, nil)
	if e.s.CloudMaxDevices() != 2 || e.s.CloudCapSetting() != "" || e.s.CloudSessionLimit() != 0 || e.s.CloudIdleRelease() != 0 || !e.s.CloudBudgetGate().Open {
		t.Fatal("the defaults")
	}
	if _, pe := e.s.provider("devicefarm"); pe != nil {
		t.Fatal(pe)
	}
	other := daemontest.NewProvider()
	mk := func() (cloudprov.RemoteProvider, error) { return other, nil }
	e.s.SetCloud(CloudConfig{Providers: map[string]func() (cloudprov.RemoteProvider, error){"devicefarm": mk}, MaxDevices: 3,
		IdleRelease: 2 * time.Minute, SessionLimit: 5 * time.Minute, CapSetting: "cloud.deviceFarm.limits.df.maxDevices",
		Budget: CloudBudget{Open: false, Reason: "spent"}})
	if p, _ := e.s.provider("devicefarm"); p != cloudprov.RemoteProvider(e.f) {
		t.Fatal("a SetCloud without Rebuild dropped the built provider")
	}
	if st := e.s.cloudStatus(); len(st) != 1 || st[0].MaxDevices != 3 {
		t.Fatalf("status %+v", st)
	}
	if e.s.CloudCapSetting() != "cloud.deviceFarm.limits.df.maxDevices" || e.s.CloudSessionLimit() != 5*time.Minute ||
		e.s.CloudIdleRelease() != 2*time.Minute || e.s.CloudBudgetGate() != (CloudBudget{Reason: "spent"}) {
		t.Fatal("the limits")
	}
	e.s.SetCloudBudget(CloudBudget{Open: true})
	if !e.s.CloudBudgetGate().Open {
		t.Fatal("the budget alone")
	}
	e.s.SetCloud(CloudConfig{Providers: map[string]func() (cloudprov.RemoteProvider, error){"devicefarm": mk}, Rebuild: true, MaxDevices: 3})
	if p, _ := e.s.provider("devicefarm"); p != cloudprov.RemoteProvider(other) {
		t.Fatal("Rebuild kept the old provider")
	}
	// No provider: no cloud entry, and the hub's sentence.
	e.s.SetCloud(CloudConfig{Budget: CloudBudget{Open: true}})
	if st := e.s.cloudStatus(); st != nil || e.s.HasCloudProviders() {
		t.Fatalf("status %+v", st)
	}
	if _, pe := e.s.provider("devicefarm"); pe == nil || !strings.Contains(pe.Message, "start it with --devicefarm") {
		t.Fatalf("no provider: %v", pe)
	}
	// SetCloud racing the status readers.
	var wg sync.WaitGroup
	for i := 0; i < 50; i++ {
		wg.Add(2)
		go func(i int) {
			defer wg.Done()
			e.s.SetCloud(CloudConfig{Providers: map[string]func() (cloudprov.RemoteProvider, error){"devicefarm": mk}, MaxDevices: i % 4})
		}(i)
		go func() {
			defer wg.Done()
			_ = e.s.cloudStatus()
			_ = e.s.CloudMaxDevices()
		}()
	}
	wg.Wait()
}

// Mason's wording replaces the hub's sentence for a provider it has none of.
func TestCloud_Wording(t *testing.T) {
	s := &Server{cfg: Config{Hub: NewTestHub(), HubName: "h", CloudWording: &CloudWording{Unconfigured: "Device Farm is not set up on this node"}}}
	if _, e := s.provider("devicefarm"); e == nil || e.Message != "Device Farm is not set up on this node" {
		t.Fatalf("wording: %v", e)
	}
	plain := &Server{cfg: Config{}}
	if _, e := plain.provider("devicefarm"); e == nil || !strings.Contains(e.Message, "is not supported") {
		t.Fatalf("plain: %v", e)
	}
}

// A principal without testDevices.cloud is refused a cloud catalog and the
// provider routes before any provider lookup; with it, they answer; a local
// catalog needs nothing new.
func TestCloud_RequireCloudPerm(t *testing.T) {
	e := newCloudEnv(t, false, nil)
	h := e.s.routes(listenUnix)
	call := func(path string, p *Principal) int {
		r := httptest.NewRequest(http.MethodGet, path, nil)
		if p != nil {
			r = r.WithContext(context.WithValue(r.Context(), principalKey{}, p))
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	without := &Principal{Sub: "key:7", Role: "developer", Perms: []string{PermTestDevicesRead, PermTestDevicesLease}}
	with := &Principal{Sub: "key:7", Role: "developer", Perms: []string{PermTestDevicesRead, PermTestDevicesLease, PermTestDevicesCloud}}
	paths := []string{"/v1/catalog?location=cloud", "/v1/providers/devicefarm/sessions", "/v1/providers/devicefarm/account", "/v1/providers/devicefarm/apps"}
	for _, p := range paths {
		if code := call(p, without); code != http.StatusForbidden {
			t.Fatalf("%s without testDevices.cloud: %d", p, code)
		}
	}
	r := httptest.NewRequest(http.MethodPost, "/v1/providers/devicefarm/apps", strings.NewReader(`{"app":"x"}`))
	r = r.WithContext(context.WithValue(r.Context(), principalKey{}, without))
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), CloudPermMessage) {
		t.Fatalf("upload: %d %s", w.Code, w.Body)
	}
	if e.made.Load() != 0 {
		t.Fatal("a refused request built the provider")
	}
	for _, p := range paths {
		if code := call(p, with); code != http.StatusOK {
			t.Fatalf("%s with testDevices.cloud: %d", p, code)
		}
	}
	// A local catalog needs nothing new (the test daemon has no simulator
	// catalog to answer it with, but it is not refused).
	if code := call("/v1/catalog", without); code == http.StatusForbidden {
		t.Fatalf("a local catalog: %d", code)
	}
	if code := call("/v1/catalog?location=cloud", nil); code != http.StatusOK {
		t.Fatalf("no principal: %d", code)
	}
}

// /v1/cloud/… reaches CloudAdmin on the unix socket only.
func TestCloud_AdminOnlyOnTheUnixSocket(t *testing.T) {
	t.Setenv(EnvHome, t.TempDir())
	var hits atomic.Int32
	admin := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		WriteJSON(w, http.StatusOK, Envelope{OK: true})
	})
	var n int32
	s := New(Config{Name: "test-cloudadmin", CloudAdmin: admin}, testDeps(&n, 0))
	s.info = Info{Name: "test-cloudadmin", PID: os.Getpid(), APIVersion: APIVersion}
	do := func(h http.Handler, method, path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequest(method, path, strings.NewReader(`{}`)))
		return w
	}
	if w := do(s.Handler(), "PUT", "/v1/cloud/devicefarm"); w.Code != 200 || hits.Load() != 1 {
		t.Fatalf("unix: %d", w.Code)
	}
	for _, path := range []string{"/v1/cloud", "/v1/cloud/devicefarm", "/v1/cloud/devicefarm/budget"} {
		if w := do(s.TCPHandler(), "PUT", path); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), CloudAdminOnly) {
			t.Fatalf("tcp %s: %d %s", path, w.Code, w.Body)
		}
		if w := do(s.MeshHandler(), "GET", path); w.Code != http.StatusForbidden {
			t.Fatalf("mesh %s: %d", path, w.Code)
		}
	}
	if hits.Load() != 1 {
		t.Fatal("another listener reached CloudAdmin")
	}
}

// A busy candidate the launch gave up is session.abandoned, never a
// device.released: the device it may still become is created after it.
func TestCloudEvents_BusyCandidateIsAbandoned(t *testing.T) {
	e := newRemoteEnv(t, nil)
	log := collectEvents(t, e.s)
	e.f.BusyFirst = 1
	dev := e.launch(cloudprov.CloudSpec{})
	created := log.wait(t, "device.created", "", 1)[0]
	ab := log.of("session.abandoned", "launch-failed")
	if len(ab) != 1 || ab[0].Device != dev.ID || ab[0].Cloud == nil || ab[0].Cloud.Ref == dev.ProviderRef ||
		ab[0].DeviceMinutes == nil || ab[0].DeviceMinutes.Total != 1 || ab[0].Seq > created.Seq {
		t.Fatalf("session.abandoned: %+v", ab)
	}
	if n := len(log.of("device.released", "")); n != 0 {
		t.Fatalf("%d device.released before the device was released", n)
	}
}

// Each session carries the account its launch took with its provider: a
// SetCloud that switches accounts under the same provider name while a
// launch waits leaves that launch's events and ledger entry on the old one.
func TestCloudEvents_AccountOfTheLaunch(t *testing.T) {
	e := newRemoteEnv(t, nil)
	log := collectEvents(t, e.s)
	mk := func() (cloudprov.RemoteProvider, error) { return e.f, nil }
	set := func(account string) {
		e.s.SetCloud(CloudConfig{Providers: map[string]func() (cloudprov.RemoteProvider, error){"devicefarm": mk},
			MaxDevices: 2, Budget: CloudBudget{Open: true}, Account: account})
	}
	set("aws-a")
	e.f.Hold = make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := e.c.CreateDevice(context.Background(), BootRequest{Create: &CreateSpec{Cloud: &cloudprov.CloudSpec{Platform: "android"}}})
		done <- err
	}()
	waitUntil(t, 5*time.Second, "the ledger entry", func() bool {
		entries, _ := ReadLedger()
		return len(entries) == 1 && entries[0].Account == "aws-a"
	})
	set("aws-b")
	close(e.f.Hold)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	created := log.wait(t, "device.created", "", 1)[0]
	if created.Cloud == nil || created.Cloud.Account != "aws-a" {
		t.Fatalf("device.created: %+v", created.Cloud)
	}
	if _, err := e.c.StopDeviceResult(context.Background(), created.Device, false); err != nil {
		t.Fatal(err)
	}
	if rel := log.wait(t, "device.released", "stopped", 1)[0]; rel.Cloud == nil || rel.Cloud.Account != "aws-a" {
		t.Fatalf("device.released: %+v", rel.Cloud)
	}
	// The next launch is on the new account.
	e.launch(cloudprov.CloudSpec{})
	if c := log.wait(t, "device.created", "", 2)[1].Cloud; c == nil || c.Account != "aws-b" {
		t.Fatalf("the next launch: %+v", c)
	}
}

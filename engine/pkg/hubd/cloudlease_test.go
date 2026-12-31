package hubd

import (
	"context"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/driver/mock"
)

// cloudHub is a hub test env whose devicefarm provider is a cloudFake.
type cloudHub struct {
	*hubEnv
	f       *daemontest.Cloud
	mu      sync.Mutex
	drivers []*daemontest.RemoteDriver
	delay   time.Duration
}

func newCloudHub(t *testing.T, cfg daemon.Config) *cloudHub {
	t.Helper()
	t.Setenv("MAESTRO_D_TEST_FAST_CLOUD", "1")
	if cfg.CloudMaxDevices == 0 {
		cfg.CloudMaxDevices = 2
	}
	h := &cloudHub{hubEnv: newHubEnv(t, cfg), f: daemontest.NewCloud()}
	h.s.deps.Providers["devicefarm"] = func() (cloudprov.RemoteProvider, error) { return h.f, nil }
	h.s.deps.NewRemoteDriver = func(ctx context.Context, endpoint string, caps map[string]any) (daemon.RemoteDriver, daemon.DriverInfo, error) {
		h.mu.Lock()
		defer h.mu.Unlock()
		d := &daemontest.RemoteDriver{Driver: mock.New(mock.Config{Platform: "android", StepDelay: h.delay})}
		h.drivers = append(h.drivers, d)
		return d, daemon.DriverInfo{DriverName: "appium", Platform: "android", Kind: "cloud"}, nil
	}
	t.Cleanup(func() { h.s.close() })
	return h
}

func cloudSel(extra ...func(*daemon.LeaseSelector)) *daemon.LeaseSelector {
	sel := &daemon.LeaseSelector{Location: "cloud", Platform: "android", Name: "Google Pixel 8"}
	for _, f := range extra {
		f(sel)
	}
	return sel
}

func TestCloudLease_LaunchBindRelease(t *testing.T) {
	h := newCloudHub(t, daemon.Config{DeviceConfig: daemontest.DeviceConfig(t, "mock-1")})
	ctx := context.Background()
	events, _, unsub := h.s.Events().Subscribe("", 0)
	defer unsub()
	res, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), Cloud: &cloudprov.CloudSpec{IdleReleaseSec: 600}, Attach: &daemon.AttachConfig{}})
	if err != nil {
		t.Fatal(err)
	}
	id := res.Lease.Device
	if !strings.HasPrefix(id, "df-") || res.Device == nil || !res.Device.Attached || res.Lease.MaxSec != 9000 || res.Lease.TTLSec != 9000 {
		t.Fatalf("lease: %+v device %+v", res.Lease, res.Device)
	}
	// A remote caller sees it, though config.json names another device,
	// and drives it under the lease.
	h.remote.SetLease(id, res.Lease.ID)
	if step, err := h.remote.Command(ctx, id, "tapOn", "Login", true); err != nil || !step.OK {
		t.Fatalf("step: %+v %v", step, err)
	}
	devs, _ := h.remote.Devices(ctx, "")
	var cd *daemon.DeviceInfo
	for i := range devs {
		if devs[i].ID == id {
			cd = &devs[i]
		}
	}
	if cd == nil || cd.Available || cd.Lease == nil || cd.MaxSec != 9000 || cd.Location != daemon.LocationCloud {
		t.Fatalf("listed: %+v", cd)
	}
	// It belongs to its lease: a second lease on it is DEVICE_IN_USE, and
	// a plain selector never takes it.
	if _, err := h.local.AcquireLease(ctx, daemon.LeaseRequest{Device: id}); codeOf(t, err) != daemon.CodeDeviceInUse {
		t.Fatalf("second lease: %v", err)
	}
	if _, err := h.local.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "android"}}); codeOf(t, err) != daemon.CodeDeviceNotFound {
		t.Fatalf("plain selector: %v", err)
	}
	// Renewing counts as activity, within the cap.
	if _, err := h.remote.RenewLease(ctx, res.Lease.ID, 600); err != nil {
		t.Fatalf("renew: %v", err)
	}
	if _, err := h.remote.RenewLease(ctx, res.Lease.ID, 9001); codeOf(t, err) != daemon.CodeUsage {
		t.Fatalf("renew over the cap: %v", err)
	}
	// Releasing the lease releases the device, with its minutes.
	rel, err := h.remote.ReleaseLease(ctx, res.Lease.ID)
	if err != nil || rel.DeviceMinutes == nil || rel.DeviceMinutes.Total != 2 {
		t.Fatalf("release: %+v %v", rel, err)
	}
	if h.s.held(id) || len(h.f.ReleasedRefs()) != 1 {
		t.Fatalf("still held: %v", h.f.ReleasedRefs())
	}
	var sawReleased, sawLease bool
	for len(events) > 0 {
		ev := <-events
		sawReleased = sawReleased || (ev.Type == "device.released" && ev.Message == "lease-end")
		sawLease = sawLease || ev.Type == "lease.released"
	}
	if !sawReleased || !sawLease {
		t.Fatalf("events: released %v lease %v", sawReleased, sawLease)
	}
}

func TestCloudLease_CapTTLAndRefusals(t *testing.T) {
	h := newCloudHub(t, daemon.Config{CloudMaxDevices: 1})
	ctx := context.Background()
	if _, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), TTLSec: 9001}); codeOf(t, err) != daemon.CodeUsage ||
		!strings.Contains(err.Error(), "a window of ttlSec 9001 is over a cloud device's maximum of 2h30m0s (maxSec 9000)") {
		t.Fatalf("ttl over the cap: %v", err)
	}
	res, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), TTLSec: 600})
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel()})
	if codeOf(t, err) != daemon.CodeBusy || !strings.Contains(err.Error(), "--cloud-max-devices 1") {
		t.Fatalf("over the cap: %v", err)
	}
	if st, _ := h.local.Status(ctx); len(st.Cloud) != 1 || st.Cloud[0].Held != 1 || st.Cloud[0].MaxDevices != 1 {
		t.Fatalf("status: %+v", st.Cloud)
	}
	_, _ = h.remote.ReleaseLease(ctx, res.Lease.ID)
	for _, c := range []struct {
		name string
		req  daemon.LeaseRequest
	}{
		{"app", daemon.LeaseRequest{Select: cloudSel(), Cloud: &cloudprov.CloudSpec{App: "/x.apk"}}},
		{"no platform", daemon.LeaseRequest{Select: cloudSel(func(s *daemon.LeaseSelector) { s.Platform = "" })}},
		{"idle", daemon.LeaseRequest{Select: cloudSel(), Cloud: &cloudprov.CloudSpec{IdleReleaseSec: 99999}}},
		{"provider", daemon.LeaseRequest{Select: cloudSel(func(s *daemon.LeaseSelector) { s.Provider = "browserstack" })}},
		{"location", daemon.LeaseRequest{Select: cloudSel(func(s *daemon.LeaseSelector) { s.Location = "mesh" })}},
		{"features", daemon.LeaseRequest{Select: cloudSel(func(s *daemon.LeaseSelector) { s.Features = []string{"gpu"} })}},
	} {
		h.f.Mu.Lock()
		launched := len(h.f.Refs)
		h.f.Mu.Unlock()
		if _, err := h.remote.AcquireLease(ctx, c.req); codeOf(t, err) != daemon.CodeUsage {
			t.Errorf("%s: %v", c.name, err)
		} else if c.name == "features" && !strings.Contains(err.Error(), "select.features") {
			t.Errorf("features: %v", err)
		}
		h.f.Mu.Lock()
		if len(h.f.Refs) != launched {
			t.Errorf("%s launched a cloud device", c.name)
		}
		h.f.Mu.Unlock()
	}
	// A launch that fails frees the cap.
	h.f.AllocErr = cloudprov.Errorf(cloudprov.NoCapacity, "account full")
	if _, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel()}); codeOf(t, err) != daemon.CodeBusy {
		t.Fatalf("launch failure: %v", err)
	}
	h.f.AllocErr = nil
	if res, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel()}); err != nil {
		t.Fatalf("cap after a failed launch: %v", err)
	} else {
		_, _ = h.remote.ReleaseLease(ctx, res.Lease.ID)
	}
	// A hub without the provider says so.
	clear(h.s.deps.Providers)
	if _, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel()}); codeOf(t, err) != daemon.CodeUsage {
		t.Fatalf("no provider: %v", err)
	}
	// A cap of 0 holds none.
	zero := newCloudHub(t, daemon.Config{CloudMaxDevices: -1})
	zero.s.cfg.CloudMaxDevices = 0
	if _, err := zero.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel()}); codeOf(t, err) != daemon.CodeBusy {
		t.Fatalf("cap 0: %v", err)
	}
}

func TestCloudLease_ExpiryReleasesTheDevice(t *testing.T) {
	h := newCloudHub(t, daemon.Config{})
	ctx := context.Background()
	res, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), TTLSec: 120})
	if err != nil {
		t.Fatal(err)
	}
	h.clock.advance(121 * time.Second)
	h.s.sweepLeases()
	waitUntil(t, 5*time.Second, "the device's release", func() bool { return !h.s.held(res.Lease.Device) })
	if len(h.f.ReleasedRefs()) != 1 {
		t.Fatalf("released %v", h.f.ReleasedRefs())
	}
}

func TestCloudLease_IdleReleaseEndsTheLease(t *testing.T) {
	h := newCloudHub(t, daemon.Config{})
	ctx := context.Background()
	events, _, unsub := h.s.Events().Subscribe("", 0)
	defer unsub()
	res, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), Cloud: &cloudprov.CloudSpec{IdleReleaseSec: 1}})
	if err != nil {
		t.Fatal(err)
	}
	h.remote.SetLease(res.Lease.Device, res.Lease.ID)
	var got []string
	waitUntil(t, 5*time.Second, "lease.expired", func() bool {
		for len(events) > 0 {
			ev := <-events
			if ev.Device == res.Lease.Device {
				got = append(got, ev.Type+":"+ev.Message)
			}
		}
		return strings.Contains(strings.Join(got, " "), "lease.expired")
	})
	if !strings.Contains(strings.Join(got, " "), "device.released:idle") {
		t.Fatalf("events: %v", got)
	}
	if _, err := h.remote.Lease(ctx, res.Lease.ID); codeOf(t, err) != daemon.CodeLeaseExpired {
		t.Fatalf("the lease after the device went: %v", err)
	}
	// Once the device has gone, a step under the ended lease still answers
	// LEASE_EXPIRED (clients forget the lease on it).
	waitUntil(t, 5*time.Second, "the device to go", func() bool { _, ok := h.s.Registry().Lookup(res.Lease.Device); return !ok })
	_, err = h.remote.Command(ctx, res.Lease.Device, "tapOn", "x", true)
	var de *daemon.Error
	if !errors.As(err, &de) || de.Code != daemon.CodeLeaseExpired || de.Details["hint"] != "maestro-d lease --location cloud --platform ios|android" ||
		!strings.Contains(de.Message, "the device is gone with it") {
		t.Fatalf("a step under the ended lease: %v", err)
	}
	// Without a lease the gone device is not found (not offered for one).
	h.remote.SetLease(res.Lease.Device, "")
	if _, err := h.remote.Command(ctx, res.Lease.Device, "tapOn", "x", true); codeOf(t, err) != daemon.CodeDeviceNotFound {
		t.Fatalf("a step without a lease: %v", err)
	}
}

// A cloud device's idle clock does not run while its lease is granted: a
// slow scan of the hub's local devices between the launch and the grant
// (adb and simctl on a busy machine) does not let a short idle release
// take the device before its lease exists.
func TestCloudLease_IdleClockHeldUntilTheGrant(t *testing.T) {
	h := newCloudHub(t, daemon.Config{})
	ctx := context.Background()
	var launched atomic.Bool
	nrd := h.s.deps.NewRemoteDriver
	h.s.deps.NewRemoteDriver = func(ctx context.Context, endpoint string, caps map[string]any) (daemon.RemoteDriver, daemon.DriverInfo, error) {
		launched.Store(true)
		return nrd(ctx, endpoint, caps)
	}
	h.hubEnv.mu.Lock()
	h.onList = func() {
		if launched.Load() {
			time.Sleep(1500 * time.Millisecond)
		}
	}
	h.hubEnv.mu.Unlock()
	res, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), Cloud: &cloudprov.CloudSpec{IdleReleaseSec: 1}})
	if err != nil {
		t.Fatalf("lease: %v", err)
	}
	h.hubEnv.mu.Lock()
	h.onList = nil
	h.hubEnv.mu.Unlock()
	// The idle clock starts at the grant: the device then goes idle.
	waitUntil(t, 5*time.Second, "the idle release", func() bool { return !h.s.held(res.Lease.Device) })
}

func TestCloudLease_ReleaseWaitsForWorkThenAnswers(t *testing.T) {
	h := newCloudHub(t, daemon.Config{})
	h.delay = 2 * time.Second
	ctx := context.Background()
	res, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), Attach: &daemon.AttachConfig{}})
	if err != nil {
		t.Fatal(err)
	}
	h.remote.SetLease(res.Lease.Device, res.Lease.ID)
	// A step that ends within the wait: the release answers once it has,
	// with the minutes.
	go func() { _, _ = h.remote.Command(ctx, res.Lease.Device, "tapOn", "x", true) }()
	time.Sleep(300 * time.Millisecond)
	rel, err := h.remote.ReleaseLease(ctx, res.Lease.ID)
	if err != nil || rel.DeviceMinutes == nil {
		t.Fatalf("release behind a step: %+v %v", rel, err)
	}
	// One still running when the wait runs out: no minutes in the answer.
	old := cloudLeaseReleaseWait
	cloudLeaseReleaseWait = 200 * time.Millisecond
	defer func() { cloudLeaseReleaseWait = old }()
	res, err = h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), Attach: &daemon.AttachConfig{}})
	if err != nil {
		t.Fatal(err)
	}
	h.remote.SetLease(res.Lease.Device, res.Lease.ID)
	go func() { _, _ = h.remote.Command(ctx, res.Lease.Device, "tapOn", "x", true) }()
	time.Sleep(300 * time.Millisecond)
	rel, err = h.remote.ReleaseLease(ctx, res.Lease.ID)
	if err != nil || rel.DeviceMinutes != nil {
		t.Fatalf("release behind a long step: %+v %v", rel, err)
	}
	waitUntil(t, 5*time.Second, "the deferred release", func() bool { return !h.s.held(res.Lease.Device) })
	// A non-cloud lease answers as before.
	l, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-1"})
	if err != nil {
		t.Fatal(err)
	}
	if rel, err := h.remote.ReleaseLease(ctx, l.Lease.ID); err != nil || rel.DeviceMinutes != nil {
		t.Fatalf("mock release: %+v %v", rel, err)
	}
}

func TestCloudLease_StopUnderTheLease(t *testing.T) {
	h := newCloudHub(t, daemon.Config{})
	ctx := context.Background()
	res, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel()})
	if err != nil {
		t.Fatal(err)
	}
	h.remote.SetLease(res.Lease.Device, res.Lease.ID)
	events, _, unsub := h.s.Events().Subscribe("", 0)
	defer unsub()
	st, err := h.remote.StopDeviceResult(ctx, res.Lease.Device, false)
	if err != nil || st.Device.DeviceMinutes == nil {
		t.Fatalf("stop: %+v %v", st, err)
	}
	if _, err := h.remote.Lease(ctx, res.Lease.ID); codeOf(t, err) != daemon.CodeLeaseExpired {
		t.Fatalf("the lease after a stop: %v", err)
	}
	if n := len(h.f.ReleasedRefs()); n != 1 {
		t.Fatalf("released %d times", n)
	}
	// The holder's own stop ends the lease as released, not as an expiry.
	var leaseEvents []string
	for len(events) > 0 {
		if ev := <-events; strings.HasPrefix(ev.Type, "lease.") {
			leaseEvents = append(leaseEvents, ev.Type)
		}
	}
	if strings.Join(leaseEvents, " ") != "lease.released" {
		t.Fatalf("lease events: %v", leaseEvents)
	}
}

// leaseDevice's bind runs on the granted entry while leaseMu is still held,
// so a lease that ends at once (the hub stopping) sees its cloud device.
func TestCloudLease_BindRunsUnderTheLeaseLock(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	var held, published bool
	e, le := env.s.leaseDevice(false, daemon.DeviceInfo{ID: "mock-1"}, leaseOwner{holder: "bob"}, 0, claimNone, func(e *leaseEntry) {
		if env.s.leaseMu.TryLock() {
			env.s.leaseMu.Unlock()
		} else {
			held = true
		}
		published = env.s.leases.lookup(e.id) == e
	})
	if le != nil || e == nil || !held || !published {
		t.Fatalf("bind: lease %v %v, held %v, published %v", e, le, held, published)
	}
}

// A selector's OS bounds apply to the hub's own devices too, and what only a
// cloud launch reads is refused without select.location cloud.
func TestCloudLease_SelectorFieldsWithoutCloud(t *testing.T) {
	env := newHubEnv(t, daemon.Config{})
	ctx := context.Background()
	// The shared simulator runs 26.5.
	for _, sel := range []daemon.LeaseSelector{{Platform: "ios", OSVersionMin: "27"}, {Platform: "ios", OSVersionMax: "26.4"}} {
		if _, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &sel}); codeOf(t, err) != daemon.CodeDeviceNotFound {
			t.Fatalf("%+v: %v", sel, err)
		}
	}
	res, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "ios", Kind: "simulator", OSVersionMin: "26", OSVersionMax: "26"}})
	if err != nil || res.Lease.Device != "SIM-UP" {
		t.Fatalf("in range: %+v %v", res, err)
	}
	for _, req := range []daemon.LeaseRequest{
		{Select: &daemon.LeaseSelector{Platform: "ios", Provider: "devicefarm"}},
		{Select: &daemon.LeaseSelector{Platform: "ios"}, Cloud: &cloudprov.CloudSpec{IdleReleaseSec: 300}},
		{Select: &daemon.LeaseSelector{Platform: "ios", OSVersionMin: "x"}},
	} {
		if _, err := env.remote.AcquireLease(ctx, req); codeOf(t, err) != daemon.CodeUsage {
			t.Fatalf("%+v: %v", req.Select, err)
		}
	}
}

// A per-device maximum named for the model refuses an over-long window
// before any session is launched.
func TestCloudLease_ModelMaximumBeforeTheLaunch(t *testing.T) {
	h := newCloudHub(t, daemon.Config{LeaseMaxDevices: []daemon.LeaseMax{{Device: "Google Pixel 8", Max: 30 * time.Minute}}})
	ctx := context.Background()
	_, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), TTLSec: 3600})
	if codeOf(t, err) != daemon.CodeUsage || !strings.Contains(err.Error(), "maximum of 30m0s") {
		t.Fatalf("over the model's maximum: %v", err)
	}
	h.f.Provider.Mu.Lock()
	n := strings.Count(strings.Join(h.f.Provider.Calls, " "), "Allocate")
	h.f.Provider.Mu.Unlock()
	if n != 0 {
		t.Fatalf("launched %d session(s) for a refused window", n)
	}
	if _, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), TTLSec: 1800}); err != nil {
		t.Fatalf("within it: %v", err)
	}
}

// The limits Mason's master pushes (SetCloud): the cap names its setting,
// the idle release is the default and the longest a lease asks, and the
// session limit caps the window. The budget gate refuses a launch before
// the provider is called, and leaves held devices alone.
func TestCloudLease_PushedLimitsAndBudget(t *testing.T) {
	h := newCloudHub(t, daemon.Config{})
	ctx := context.Background()
	mk := func() (cloudprov.RemoteProvider, error) { return h.f, nil }
	h.s.SetCloud(daemon.CloudConfig{Providers: map[string]func() (cloudprov.RemoteProvider, error){"devicefarm": mk},
		MaxDevices: 1, IdleRelease: 120 * time.Second, SessionLimit: 5 * time.Minute,
		CapSetting: "cloud.deviceFarm.limits.df.maxDevices", Budget: daemon.CloudBudget{Open: true}})
	events, _, unsub := h.s.Events().Subscribe("", 0)
	defer unsub()
	// The window is at most the session.
	if _, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), TTLSec: 600}); codeOf(t, err) != daemon.CodeUsage {
		t.Fatalf("a window over the session: %v", err)
	}
	res, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), TTLSec: 300, Cloud: &cloudprov.CloudSpec{IdleReleaseSec: 600}})
	if err != nil {
		t.Fatal(err)
	}
	if res.Lease.MaxSec != 300 {
		t.Fatalf("max %d", res.Lease.MaxSec)
	}
	d, _ := h.s.Registry().Lookup(res.Lease.Device)
	if d.IdleReleaseSec != 120 {
		t.Fatalf("idle release %d, want the pushed 120", d.IdleReleaseSec)
	}
	// device.created names the session and the lease holder.
	var created *daemon.Event
	for created == nil {
		select {
		case ev := <-events:
			if ev.Type == "device.created" {
				created = &ev
			}
		case <-time.After(5 * time.Second):
			t.Fatal("no device.created")
		}
	}
	if c := created.Cloud; c == nil || c.Holder != res.Lease.Holder || c.Holder == "" || c.Ref != d.ProviderRef || c.Model != "Google Pixel 8" {
		t.Fatalf("device.created cloud %+v (holder %q)", created.Cloud, res.Lease.Holder)
	}
	// The cap's BUSY names the pushed setting.
	_, err = h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), TTLSec: 60})
	var de *daemon.Error
	if !errors.As(err, &de) || de.Code != daemon.CodeBusy || !strings.Contains(de.Message, "its limit (cloud.deviceFarm.limits.df.maxDevices 1)") ||
		de.Details["limit"] != float64(1) {
		t.Fatalf("over the cap: %+v", err)
	}
	// A closed budget refuses before the provider, and the held device stays.
	h.s.SetCloudBudget(daemon.CloudBudget{Reason: "The monthly cloud budget of $200 is spent"})
	h.f.Mu.Lock()
	calls := len(h.f.Calls)
	h.f.Mu.Unlock()
	_, err = h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), TTLSec: 60})
	if !errors.As(err, &de) || de.Code != daemon.CodeBusy || de.Message != "The monthly cloud budget of $200 is spent" || de.Details["budget"] != "spent" {
		t.Fatalf("budget: %+v", err)
	}
	h.f.Mu.Lock()
	if len(h.f.Calls) != calls {
		t.Fatalf("the provider was called: %v", h.f.Calls[calls:])
	}
	h.f.Mu.Unlock()
	if _, ok := h.s.Registry().Lookup(res.Lease.Device); !ok {
		t.Fatal("the budget released a held device")
	}
	// The budget opens: the next lease goes through once the cap allows.
	h.s.SetCloudBudget(daemon.CloudBudget{Open: true})
	if _, err := h.remote.ReleaseLease(ctx, res.Lease.ID); err != nil {
		t.Fatal(err)
	}
	if res2, err := h.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: cloudSel(), TTLSec: 60}); err != nil {
		t.Fatalf("after the budget opened: %v", err)
	} else {
		_, _ = h.remote.ReleaseLease(ctx, res2.Lease.ID)
	}
	if got := h.s.leaseMaxInfo(daemon.DeviceInfo{ID: "df-00000001", Provider: "devicefarm"}); got != 5*time.Minute {
		t.Fatalf("leaseMaxInfo %v", got)
	}
}

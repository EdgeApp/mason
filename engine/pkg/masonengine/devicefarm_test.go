package masonengine

import (
	"bufio"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/daemontest"
	"github.com/devicelab-dev/maestro-runner/pkg/cloudprov"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/devicefarm"
)

const (
	dfKey    = "AKIDEXAMPLEP9TEST001"
	dfSecret = "madeUpSecretForTestsOnly0000000000000000"
)

// dfFakes builds an in-process provider for every push that needs one, and
// records the options each was built from.
type dfFakes struct {
	mu     sync.Mutex
	clouds []*daemontest.Cloud
	opts   []devicefarm.Options
	// hold, when set, is each new provider's Hold: its launches wait for
	// their device until it is closed.
	hold chan struct{}
}

func fakeDeviceFarm(t *testing.T) *dfFakes {
	t.Helper()
	t.Setenv("MAESTRO_D_TEST_FAST_CLOUD", "1")
	f := &dfFakes{}
	saved := newDeviceFarmProvider
	newDeviceFarmProvider = func(o devicefarm.Options) (cloudprov.RemoteProvider, error) {
		f.mu.Lock()
		defer f.mu.Unlock()
		c := daemontest.NewCloud()
		c.Expires = o.SessionLimit
		c.Hold = f.hold
		f.clouds = append(f.clouds, c)
		f.opts = append(f.opts, o)
		return c, nil
	}
	t.Cleanup(func() { newDeviceFarmProvider = saved })
	return f
}

func (f *dfFakes) built() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.clouds)
}

func (f *dfFakes) cloud(i int) *daemontest.Cloud {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.clouds[i]
}

func (f *dfFakes) opt(i int) devicefarm.Options {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.opts[i]
}

// push is a valid PUT /v1/cloud/devicefarm body; change edits it.
func push(change func(map[string]any)) map[string]any {
	b := map[string]any{"accessKeyId": dfKey, "secretAccessKey": dfSecret, "account": "df", "project": "mason",
		"maxDevices": 2, "idleReleaseSec": 600, "sessionMinutes": 150}
	if change != nil {
		change(b)
	}
	return b
}

func (e *engine) frontAs(method, path string, body any, perms ...string) answer {
	e.t.Helper()
	return e.call(e.opts.FrontSocket, method, path, e.header("key:7", "developer", perms...), body)
}

var (
	cloudPerms = []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease, daemon.PermTestDevicesCloud}
	leasePerms = []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease}
)

// hubCloud is the cloud entry of GET /v1/hub on sock.
func (e *engine) hubCloud(sock string) []any {
	e.t.Helper()
	a := e.call(sock, "GET", "/v1/hub", e.header("key:7", "developer", cloudPerms...), nil)
	if a.status != 200 {
		e.t.Fatalf("GET /v1/hub: %+v", a)
	}
	hub, _ := a.body["hub"].(map[string]any)
	c, _ := hub["cloud"].([]any)
	return c
}

func (e *engine) statusCloud() []any {
	e.t.Helper()
	a := e.admin("GET", "/v1/status", nil)
	c, _ := a.body["cloud"].([]any)
	return c
}

// cloudLease leases a cloud phone on the front socket.
func (e *engine) cloudLease(ttl int, idle int, perms ...string) answer {
	e.t.Helper()
	body := map[string]any{"select": map[string]any{"location": "cloud", "platform": "android"}, "holder": "test"}
	if ttl > 0 {
		body["ttlSec"] = ttl
	}
	if idle > 0 {
		body["cloud"] = map[string]any{"idleReleaseSec": idle}
	}
	return e.frontAs("POST", "/v1/leases", body, perms...)
}

func leaseOf(a answer) (id, device string) {
	l, _ := a.body["lease"].(map[string]any)
	id, _ = l["id"].(string)
	device, _ = l["device"].(string)
	return id, device
}

// events reads the engine's local event stream on the admin socket from
// after=0 until stop holds or the wait ends.
func (e *engine) events(within time.Duration, stop func([]daemon.Event) bool) []daemon.Event {
	e.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), within)
	defer cancel()
	c := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", e.opts.AdminSocket)
	}}}
	req, _ := http.NewRequestWithContext(ctx, "GET", "http://engine/v1/events?scope=local&after=0", nil)
	res, err := c.Do(req)
	if err != nil {
		e.t.Fatal(err)
	}
	defer res.Body.Close()
	var out []daemon.Event
	sc := bufio.NewScanner(res.Body)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		data, ok := strings.CutPrefix(sc.Text(), "data: ")
		if !ok {
			continue
		}
		var ev daemon.Event
		if json.Unmarshal([]byte(data), &ev) == nil {
			out = append(out, ev)
			if stop(out) {
				return out
			}
		}
	}
	return out
}

func released(evs []daemon.Event, reason string) []daemon.Event {
	var out []daemon.Event
	for _, ev := range evs {
		if ev.Type == "device.released" && (reason == "" || ev.Message == reason) {
			out = append(out, ev)
		}
	}
	return out
}

// Before a push, a cloud request that names no hub finds none in the mesh,
// and one that names this hub is told the master pushes the credentials;
// the routes take a push on the admin socket only, refuse each bad field,
// never show the secret, and DELETE puts everything back.
func TestDeviceFarm_AdminRoutes(t *testing.T) {
	fakeDeviceFarm(t)
	e := startEngine(t, func(o *Options) { o.MasonVersion = "2.18.0" }, "")
	e.ready()
	before := func(when string) {
		t.Helper()
		for _, sock := range []string{e.opts.AdminSocket, e.opts.FrontSocket} {
			a := e.call(sock, "GET", "/v1/catalog?location=cloud", e.header("key:7", "developer", cloudPerms...), nil)
			if a.code() != "USAGE" || a.message() != "no hub in this mesh has Device Farm credentials" {
				t.Fatalf("%s: the catalog on %s: %+v", when, sock, a)
			}
			a = e.call(sock, "GET", "/v1/catalog?location=cloud&hub=scratch", e.header("key:7", "developer", cloudPerms...), nil)
			if a.code() != "USAGE" || a.message() != DeviceFarmUnconfigured {
				t.Fatalf("%s: the named catalog on %s: %+v", when, sock, a)
			}
		}
		a := e.frontAs("POST", "/v1/leases", map[string]any{"select": map[string]any{"location": "cloud", "platform": "android", "hub": "scratch"}}, cloudPerms...)
		if a.code() != "USAGE" || a.message() != DeviceFarmUnconfigured {
			t.Fatalf("%s: a named lease: %+v", when, a)
		}
		if c := e.hubCloud(e.opts.AdminSocket); len(c) != 0 {
			t.Fatalf("%s: hub cloud %v", when, c)
		}
		if c := e.statusCloud(); len(c) != 0 {
			t.Fatalf("%s: status cloud %v", when, c)
		}
		if a := e.admin("GET", "/v1/cloud/devicefarm", nil); a.status != 200 || a.body["configured"] != false {
			t.Fatalf("%s: GET %+v", when, a)
		}
	}
	before("before a push")
	if a := e.admin("POST", "/v1/cloud/devicefarm/budget", nil); a.message() != "no route for POST /v1/cloud/devicefarm/budget (this node runs Mason 2.18.0)" {
		t.Fatalf("a route it does not have: %+v", a)
	}
	// Each bad field is refused, named.
	for _, c := range []struct {
		field string
		edit  func(map[string]any)
	}{
		{"accessKeyId", func(b map[string]any) { delete(b, "accessKeyId") }},
		{"secretAccessKey", func(b map[string]any) { b["secretAccessKey"] = "" }},
		{"account", func(b map[string]any) { delete(b, "account") }},
		{"maxDevices", func(b map[string]any) { b["maxDevices"] = 21 }},
		{"maxDevices", func(b map[string]any) { b["maxDevices"] = -1 }},
		{"idleReleaseSec", func(b map[string]any) { b["idleReleaseSec"] = 59 }},
		{"idleReleaseSec", func(b map[string]any) { b["idleReleaseSec"] = 9001 }},
		{"sessionMinutes", func(b map[string]any) { b["sessionMinutes"] = 4 }},
		{"sessionMinutes", func(b map[string]any) { b["sessionMinutes"] = 151 }},
		{"budget.reason", func(b map[string]any) { b["budget"] = map[string]any{"open": false} }},
	} {
		a := e.admin("PUT", "/v1/cloud/devicefarm", push(c.edit))
		details, _ := a.body["error"].(map[string]any)["details"].(map[string]any)
		if a.status != 400 || a.code() != "USAGE" || details["field"] != c.field {
			t.Fatalf("%s: %+v", c.field, a)
		}
	}
	if a := e.call(e.opts.AdminSocket, "PUT", "/v1/cloud/devicefarm", "", "not json"); a.status != 400 {
		t.Fatalf("bad JSON: %+v", a)
	}
	// A valid push.
	a := e.admin("PUT", "/v1/cloud/devicefarm", push(nil))
	if a.status != 200 || a.body["configured"] != true || a.body["accessKeyId"] != "…T001" || a.body["account"] != "df" || a.body["maxDevices"] != float64(2) {
		t.Fatalf("PUT: %+v", a)
	}
	for _, ans := range []answer{a, e.admin("GET", "/v1/cloud/devicefarm", nil)} {
		raw, _ := json.Marshal(ans.body)
		if strings.Contains(string(raw), dfSecret) || strings.Contains(string(raw), dfKey) {
			t.Fatalf("the answer shows a credential: %s", raw)
		}
	}
	// Not on the front socket.
	if a := e.frontAs("PUT", "/v1/cloud/devicefarm", push(nil), daemon.TestDevicePerms...); a.status != 403 || a.message() != daemon.CloudAdminOnly {
		t.Fatalf("front PUT: %+v", a)
	}
	if a := e.frontAs("GET", "/v1/cloud/devicefarm", nil, daemon.TestDevicePerms...); a.status != 403 {
		t.Fatalf("front GET: %+v", a)
	}
	// Other methods and paths under /v1/cloud/ are not routes.
	for _, c := range [][2]string{{"PATCH", "/v1/cloud/devicefarm"}, {"GET", "/v1/cloud/devicefarm/budget"}, {"GET", "/v1/cloud/other"}} {
		if a := e.admin(c[0], c[1], nil); a.status != 400 || a.code() != "USAGE" {
			t.Fatalf("%s %s: %+v", c[0], c[1], a)
		}
	}
	// The hub's cloud entry is the pushed cap, in /v1/hub and /v1/status.
	want := func(max int) {
		t.Helper()
		for _, c := range [][]any{e.hubCloud(e.opts.AdminSocket), e.hubCloud(e.opts.FrontSocket), e.statusCloud()} {
			if len(c) != 1 {
				t.Fatalf("cloud entry %v", c)
			}
			m := c[0].(map[string]any)
			if m["provider"] != "devicefarm" || m["maxDevices"] != float64(max) || m["held"] != float64(0) {
				t.Fatalf("cloud entry %v, want maxDevices %d", m, max)
			}
		}
	}
	want(2)
	e.admin("PUT", "/v1/cloud/devicefarm", push(func(b map[string]any) { b["maxDevices"] = 3 }))
	want(3)
	// A push racing the hub status.
	var wg sync.WaitGroup
	for i := 0; i < 10; i++ {
		wg.Add(2)
		go func(i int) {
			defer wg.Done()
			e.admin("PUT", "/v1/cloud/devicefarm", push(func(b map[string]any) { b["maxDevices"] = i % 3 }))
		}(i)
		go func() {
			defer wg.Done()
			e.hubCloud(e.opts.AdminSocket)
		}()
	}
	wg.Wait()
	// The budget route.
	if a := e.admin("PUT", "/v1/cloud/devicefarm/budget", map[string]any{"open": false}); a.status != 400 {
		t.Fatalf("a closed budget without a reason: %+v", a)
	}
	if a := e.admin("PUT", "/v1/cloud/devicefarm/budget", "x"); a.status != 400 {
		t.Fatalf("a bad budget body: %+v", a)
	}
	a = e.admin("PUT", "/v1/cloud/devicefarm/budget", map[string]any{"open": false, "reason": "spent"})
	if b, _ := a.body["budget"].(map[string]any); a.status != 200 || b["open"] != false || b["reason"] != "spent" {
		t.Fatalf("budget: %+v", a)
	}
	// DELETE: back to the start, the budget open again.
	if a := e.admin("DELETE", "/v1/cloud/devicefarm", nil); a.status != 200 || a.body["configured"] != false {
		t.Fatalf("DELETE: %+v", a)
	}
	before("after DELETE")
	if a := e.admin("GET", "/v1/cloud/devicefarm", nil); a.body["budget"].(map[string]any)["open"] != true {
		t.Fatalf("budget after DELETE: %+v", a)
	}
}

// A push's limits: the cap and its setting, the idle release, the session
// length; testDevices.cloud is checked before any provider is built; the
// budget gate refuses new leases and keeps held phones.
func TestDeviceFarm_LeasesLimitsAndBudget(t *testing.T) {
	f := fakeDeviceFarm(t)
	e := startEngine(t, nil, "")
	e.ready()
	e.admin("PUT", "/v1/cloud/devicefarm", push(func(b map[string]any) {
		b["maxDevices"], b["idleReleaseSec"], b["sessionMinutes"] = 1, 120, 5
	}))
	// Without testDevices.cloud: refused, and no provider is built.
	for _, a := range []answer{
		e.cloudLease(60, 0, leasePerms...),
		e.frontAs("GET", "/v1/catalog?location=cloud", nil, leasePerms...),
		e.frontAs("GET", "/v1/providers/devicefarm/sessions", nil, leasePerms...),
		e.frontAs("GET", "/v1/catalog?location=cloud&hub=scratch", nil, leasePerms...),
	} {
		if a.status != 403 || a.message() != daemon.CloudPermMessage {
			t.Fatalf("without testDevices.cloud: %+v", a)
		}
	}
	if f.built() != 0 {
		t.Fatal("a refused request built the provider")
	}
	// A local listing needs nothing new.
	if a := e.frontAs("GET", "/v1/devices", nil, leasePerms...); a.status != 200 {
		t.Fatalf("devices: %+v", a)
	}
	// The window is at most the session.
	if a := e.cloudLease(600, 0, cloudPerms...); a.code() != "USAGE" || !strings.Contains(a.message(), "ttlSec 600") {
		t.Fatalf("a window over the session: %+v", a)
	}
	a := e.cloudLease(300, 600, cloudPerms...)
	lid, dev := leaseOf(a)
	if a.status != 200 || !strings.HasPrefix(dev, "df-") || !strings.HasSuffix(dev, "@scratch") {
		t.Fatalf("lease: %+v", a)
	}
	if d, _ := a.body["device"].(map[string]any); d == nil || d["idleReleaseSec"] != float64(120) || d["name"] != "Google Pixel 8" || d["kind"] != "cloud" {
		t.Fatalf("device %+v", a.body["device"])
	}
	listed := e.frontAs("GET", "/v1/devices", nil, cloudPerms...)
	found := false
	for _, d := range listed.body["devices"].([]any) {
		if m := d.(map[string]any); m["id"] == dev {
			found = m["location"] == "cloud"
		}
	}
	if !found {
		t.Fatalf("%s is not listed in location cloud: %+v", dev, listed.body["devices"])
	}
	if o := f.opt(0); o.Static == nil || o.Static.AccessKeyID != dfKey || o.Static.SecretAccessKey != dfSecret || o.Project != "mason" || o.SessionLimit != 5*time.Minute {
		t.Fatalf("options %+v", o)
	}
	// The catalog and the sessions answer with the permission.
	if a := e.frontAs("GET", "/v1/catalog?location=cloud", nil, cloudPerms...); a.status != 200 {
		t.Fatalf("catalog: %+v", a)
	}
	if a := e.frontAs("GET", "/v1/providers/devicefarm/sessions", nil, cloudPerms...); a.status != 200 {
		t.Fatalf("sessions: %+v", a)
	}
	// The cap names its setting.
	a = e.cloudLease(60, 0, cloudPerms...)
	details, _ := a.body["error"].(map[string]any)["details"].(map[string]any)
	if a.status != 409 || a.code() != "BUSY" || !strings.Contains(a.message(), "its limit (cloud.deviceFarm.limits.df.maxDevices 1)") || details["limit"] != float64(1) {
		t.Fatalf("over the cap: %+v", a)
	}
	// A closed budget: BUSY with its sentence, nothing launched, the held
	// phone kept.
	e.admin("PUT", "/v1/cloud/devicefarm/budget", map[string]any{"open": false, "reason": "The monthly cloud budget of $200 is spent"})
	e.admin("PUT", "/v1/cloud/devicefarm", push(func(b map[string]any) {
		b["maxDevices"], b["idleReleaseSec"], b["sessionMinutes"] = 2, 120, 5
		b["budget"] = map[string]any{"open": false, "reason": "The monthly cloud budget of $200 is spent"}
	}))
	refs := len(f.cloud(0).Refs)
	a = e.cloudLease(60, 0, cloudPerms...)
	details, _ = a.body["error"].(map[string]any)["details"].(map[string]any)
	if a.status != 409 || a.message() != "The monthly cloud budget of $200 is spent" || details["budget"] != "spent" {
		t.Fatalf("a closed budget: %+v", a)
	}
	if len(f.cloud(0).Refs) != refs || f.built() != 1 {
		t.Fatal("a closed budget launched")
	}
	if a := e.frontAs("GET", "/v1/devices/"+dev, nil, cloudPerms...); a.status != 200 {
		t.Fatalf("the held phone: %+v", a)
	}
	e.admin("PUT", "/v1/cloud/devicefarm/budget", map[string]any{"open": true})
	a = e.cloudLease(60, 0, cloudPerms...)
	if a.status != 200 || f.built() != 1 {
		t.Fatalf("after the budget opened: %+v (built %d)", a, f.built())
	}
	if a := e.frontAs("DELETE", "/v1/leases/"+lid, nil, cloudPerms...); a.status != 200 {
		t.Fatalf("release: %+v", a)
	}
}

// New credentials build a new provider for new launches while a held phone
// is released by the one that launched it; DELETE releases every held
// phone with credentials-removed. The first push releases what a dead
// engine left on the pushed account; what it left on another account
// waits until that account is pushed.
func TestDeviceFarm_CredentialsChangeRemoveAndOrphans(t *testing.T) {
	f := fakeDeviceFarm(t)
	e := startEngine(t, nil, "")
	e.ready()
	// Orphans an earlier engine left in the ledger: one on another account
	// (first, so the pass reaches it before the one it releases), one on
	// the account the push installs.
	if err := addOrphans(orphan("df-old", "arn:orphan-old"), orphan("df", "arn:orphan")); err != nil {
		t.Fatal(err)
	}
	e.admin("PUT", "/v1/cloud/devicefarm", push(func(b map[string]any) { b["maxDevices"] = 3 }))
	first := e.cloudLease(60, 0, cloudPerms...)
	firstLease, _ := leaseOf(first)
	if first.status != 200 {
		t.Fatalf("first: %+v", first)
	}
	evs := e.events(5*time.Second, func(evs []daemon.Event) bool { return len(released(evs, "orphaned")) > 0 })
	if o := released(evs, "orphaned"); len(o) != 1 || o[0].Cloud == nil || o[0].Cloud.Ref != "arn:orphan" || o[0].Cloud.Platform != "android" ||
		o[0].Cloud.Provider != "devicefarm" || o[0].DeviceMinutes == nil {
		t.Fatalf("orphaned: %+v", o)
	}
	if refs := ledgerRefs(t); len(refs) != 2 || !slices.Contains(refs, "arn:orphan-old") || slices.Contains(refs, "arn:orphan") {
		t.Fatalf("ledger after the first push: %v", refs)
	}
	// The same credentials with other limits keep the built provider.
	e.admin("PUT", "/v1/cloud/devicefarm", push(func(b map[string]any) { b["maxDevices"] = 3; b["idleReleaseSec"] = 300 }))
	if a := e.cloudLease(60, 0, cloudPerms...); a.status != 200 || f.built() != 1 {
		t.Fatalf("same credentials: %+v built %d", a, f.built())
	}
	// A new key: a new provider for the next launch.
	e.admin("PUT", "/v1/cloud/devicefarm", push(func(b map[string]any) {
		b["maxDevices"], b["accessKeyId"] = 3, "AKIDEXAMPLEP9TEST002"
	}))
	if a := e.cloudLease(60, 0, cloudPerms...); a.status != 200 || f.built() != 2 || len(f.cloud(1).Refs) != 1 || f.opt(1).Static.AccessKeyID != "AKIDEXAMPLEP9TEST002" {
		t.Fatalf("new key: %+v built %d", a, f.built())
	}
	// The first phone is released by the provider that launched it.
	if a := e.frontAs("DELETE", "/v1/leases/"+firstLease, nil, cloudPerms...); a.status != 200 {
		t.Fatalf("release: %+v", a)
	}
	if got := f.cloud(0).ReleasedRefs(); len(got) != 2 || got[1] != f.cloud(0).Refs[0] {
		t.Fatalf("old provider released %v (refs %v)", got, f.cloud(0).Refs)
	}
	// DELETE releases the two held phones, ending their leases.
	a := e.admin("DELETE", "/v1/cloud/devicefarm", nil)
	if a.status != 200 || a.body["released"] != float64(2) {
		t.Fatalf("DELETE: %+v", a)
	}
	evs = e.events(5*time.Second, func(evs []daemon.Event) bool { return len(released(evs, CredentialsRemoved)) >= 2 })
	if r := released(evs, CredentialsRemoved); len(r) != 2 || r[0].Cloud == nil || r[0].Cloud.Holder != "key:7" {
		t.Fatalf("credentials-removed: %+v", r)
	}
	if a := e.admin("GET", "/v1/leases", nil); len(a.body["leases"].([]any)) != 0 {
		t.Fatalf("leases after DELETE: %+v", a.body["leases"])
	}
	if a := e.cloudLease(60, 0, cloudPerms...); a.code() != "USAGE" {
		t.Fatalf("a lease after DELETE: %+v", a)
	}
	// The other account, pushed, releases its orphan on its own
	// credentials.
	e.admin("PUT", "/v1/cloud/devicefarm", push(func(b map[string]any) {
		b["account"], b["accessKeyId"] = "df-old", "AKIDEXAMPLEP9TEST003"
	}))
	evs = e.events(5*time.Second, func(evs []daemon.Event) bool { return len(released(evs, "orphaned")) >= 2 })
	if o := released(evs, "orphaned"); len(o) != 2 || o[1].Cloud == nil || o[1].Cloud.Ref != "arn:orphan-old" {
		t.Fatalf("orphaned after df-old: %+v", o)
	}
	if got := f.cloud(f.built() - 1).ReleasedRefs(); f.opt(f.built()-1).Static.AccessKeyID != "AKIDEXAMPLEP9TEST003" || len(got) != 1 || got[0] != "arn:orphan-old" {
		t.Fatalf("df-old's provider released %v", got)
	}
	if refs := ledgerRefs(t); slices.Contains(refs, "arn:orphan-old") {
		t.Fatalf("ledger after df-old: %v", refs)
	}
}

// A launch already waiting for its device when DELETE runs does not hold
// a phone on the removed credentials: as its device comes, its session is
// released with credentials-removed and the lease is refused.
func TestDeviceFarm_RemoveDuringLaunch(t *testing.T) {
	f := fakeDeviceFarm(t)
	f.hold = make(chan struct{})
	e := startEngine(t, nil, "")
	e.ready()
	e.admin("PUT", "/v1/cloud/devicefarm", push(nil))
	leased := make(chan answer, 1)
	go func() { leased <- e.cloudLease(60, 0, cloudPerms...) }()
	deadline := time.Now().Add(10 * time.Second)
	for {
		if f.built() == 1 {
			c := f.cloud(0)
			c.Mu.Lock()
			n := len(c.Refs)
			c.Mu.Unlock()
			if n == 1 {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatal("the launch never created its session")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if a := e.admin("DELETE", "/v1/cloud/devicefarm", nil); a.status != 200 || (a.body["released"] != nil && a.body["released"] != float64(0)) {
		t.Fatalf("DELETE: %+v", a)
	}
	close(f.hold)
	var a answer
	select {
	case a = <-leased:
	case <-time.After(10 * time.Second):
		t.Fatal("the lease never answered")
	}
	if a.status == 200 || !strings.Contains(a.message(), "credentials were removed while it launched") {
		t.Fatalf("the lease: %+v", a)
	}
	c := f.cloud(0)
	if got := c.ReleasedRefs(); len(got) != 1 || got[0] != c.Refs[0] {
		t.Fatalf("released %v (refs %v)", got, c.Refs)
	}
	evs := e.events(5*time.Second, func(evs []daemon.Event) bool { return len(released(evs, CredentialsRemoved)) > 0 })
	if r := released(evs, CredentialsRemoved); len(r) != 1 || r[0].Cloud == nil || r[0].Cloud.Ref != c.Refs[0] {
		t.Fatalf("credentials-removed: %+v", r)
	}
	if a := e.admin("GET", "/v1/leases", nil); len(a.body["leases"].([]any)) != 0 {
		t.Fatalf("leases after DELETE: %+v", a.body["leases"])
	}
}

// orphan is a ledger entry for a session a dead engine (another pid)
// launched on account.
func orphan(account, ref string) daemon.CloudEntry {
	return daemon.CloudEntry{Daemon: hubDaemonName, Hub: true, PID: 999999, ID: "df-" + strings.TrimPrefix(ref, "arn:"), Provider: "devicefarm",
		Account: account, ProviderRef: ref, StartedAt: time.Now().UTC().Format(time.RFC3339), Platform: "android"}
}

// addOrphans appends entries to the cloud ledger.
func addOrphans(add ...daemon.CloudEntry) error {
	entries, err := daemon.ReadLedger()
	if err != nil {
		return err
	}
	entries = append(entries, add...)
	data, err := json.Marshal(entries)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(daemon.LedgerPath()), 0o700); err != nil {
		return err
	}
	return os.WriteFile(daemon.LedgerPath(), data, 0o600)
}

// ledgerRefs is the provider refs the cloud ledger holds.
func ledgerRefs(t *testing.T) []string {
	t.Helper()
	entries, err := daemon.ReadLedger()
	if err != nil {
		t.Fatal(err)
	}
	var refs []string
	for _, e := range entries {
		refs = append(refs, e.ProviderRef)
	}
	return refs
}

func TestDeviceFarm_LastFourAndCapSetting(t *testing.T) {
	if lastFour("AKIDEXAMPLEP9TEST001") != "…T001" || lastFour("ab") != "…ab" {
		t.Fatal("lastFour")
	}
	if CapSetting("df") != "cloud.deviceFarm.limits.df.maxDevices" {
		t.Fatal("CapSetting")
	}
	if !sameProvider(&DeviceFarmBody{AccessKeyID: "a"}, &DeviceFarmBody{AccessKeyID: "a"}) || sameProvider(nil, &DeviceFarmBody{}) ||
		sameProvider(&DeviceFarmBody{SessionMinutes: 5}, &DeviceFarmBody{SessionMinutes: 6}) {
		t.Fatal("sameProvider")
	}
}

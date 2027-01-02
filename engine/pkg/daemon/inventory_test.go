package daemon

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

// slowDiscovery is a host whose full discovery reads the devices as it
// starts and answers them after took; adb alone answers after adbTook.
type slowDiscovery struct {
	mu           sync.Mutex
	took         time.Duration
	adbTook      time.Duration
	devs, web    []DeviceInfo
	panics       bool
	full         int // full discoveries started
	busy, atOnce int
	platforms    []string // the platforms of the other listings
}

func (s *slowDiscovery) set(change func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	change()
}

func (s *slowDiscovery) runs() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.full
}

func (s *slowDiscovery) list(platform string) []DeviceInfo {
	s.mu.Lock()
	if platform != "" {
		defer s.mu.Unlock()
		s.platforms = append(s.platforms, platform)
		switch platform {
		case "web":
			return slices.Clone(s.web)
		case "android":
			devs := slices.DeleteFunc(slices.Clone(s.devs), func(d DeviceInfo) bool { return d.Platform != platform })
			took := s.adbTook
			s.mu.Unlock()
			time.Sleep(took)
			s.mu.Lock()
			return devs
		}
		return []DeviceInfo{{ID: "live-" + platform, Platform: platform}}
	}
	s.full++
	s.busy++
	s.atOnce = max(s.atOnce, s.busy)
	// As hubd's UseBrowsers does, a full listing ends with the browsers.
	devs, took, panics := slices.Concat(s.devs, s.web), s.took, s.panics
	s.mu.Unlock()
	time.Sleep(took)
	s.set(func() { s.busy-- })
	if panics {
		panic("usbmuxd went away")
	}
	return devs
}

func phones(ids ...string) []DeviceInfo {
	out := make([]DeviceInfo, 0, len(ids))
	for _, id := range ids {
		out = append(out, DeviceInfo{ID: id, Platform: "ios"})
	}
	return out
}

func idsOf(devs []DeviceInfo) string {
	ids := make([]string, 0, len(devs))
	for _, d := range devs {
		ids = append(ids, d.ID)
	}
	return strings.Join(ids, ",")
}

// discovered is a listing's devices, or an entry that shows its error.
func discovered(devs []DeviceInfo, err error) []DeviceInfo {
	if err != nil {
		return []DeviceInfo{{ID: err.Error()}}
	}
	return devs
}

// listing is one timed answer.
type listing struct {
	ids  string
	took time.Duration
}

func ask(ctx context.Context, i *inventory, req inventoryRequest) listing {
	start := time.Now()
	ids := idsOf(discovered(i.devices(ctx, "", req)))
	return listing{ids, time.Since(start)}
}

func (l listing) want(t *testing.T, what, ids string, took time.Duration) {
	t.Helper()
	if l.ids != ids || l.took != took {
		t.Errorf("%s: %q after %v, want %q after %v", what, l.ids, l.took, ids, took)
	}
}

// bubble runs fn on a fake clock with an inventory of the defaults over d.
func bubble(t *testing.T, d *slowDiscovery, fn func(t *testing.T, i *inventory)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) { fn(t, newInventory(d.list, 0, 0)) })
}

var node = inventoryRequest{}

func inGroup(wg *sync.WaitGroup, fn func()) {
	wg.Add(1)
	go func() {
		defer wg.Done()
		fn()
	}()
}

func TestInventory_SingleFlight(t *testing.T) {
	d := &slowDiscovery{took: 500 * time.Millisecond, devs: phones("a")}
	bubble(t, d, func(t *testing.T, i *inventory) {
		all := func(what, ids string) {
			var wg sync.WaitGroup
			for range 20 {
				inGroup(&wg, func() { ask(t.Context(), i, node).want(t, what, ids, d.took) })
			}
			wg.Wait()
		}
		all("first", "a")
		d.set(func() { d.devs = phones("a", "b") })
		time.Sleep(defaultInventoryFresh)
		all("stale", "a,b")
	})
	if d.full != 2 || d.atOnce != 1 {
		t.Errorf("%d discoveries, %d at once; want 2, one at a time", d.full, d.atOnce)
	}
}

func TestInventory_FreshSnapshotRunsNoDiscovery(t *testing.T) {
	d := &slowDiscovery{devs: phones("a")}
	bubble(t, d, func(t *testing.T, i *inventory) {
		ask(t.Context(), i, node)
		time.Sleep(defaultInventoryFresh - time.Millisecond)
		ask(t.Context(), i, node).want(t, "fresh", "a", 0)
		if d.runs() != 1 {
			t.Errorf("a fresh snapshot ran discovery: %d", d.runs())
		}
		time.Sleep(time.Millisecond)
		ask(t.Context(), i, node)
		if d.runs() != 2 {
			t.Errorf("an old snapshot ran no discovery: %d", d.runs())
		}
	})
}

func TestInventory_SlowDiscoveryAnswersTheLastSnapshot(t *testing.T) {
	d := &slowDiscovery{took: 5 * time.Second, devs: phones("a")}
	bubble(t, d, func(t *testing.T, i *inventory) {
		ask(t.Context(), i, node).want(t, "first", "a", 5*time.Second)
		time.Sleep(defaultInventoryFresh)
		d.set(func() { d.devs = phones("a", "b") })
		ask(t.Context(), i, node).want(t, "slow", "a", defaultInventoryWait)
		ask(t.Context(), i, node).want(t, "joined", "a", defaultInventoryWait)
		time.Sleep(3 * time.Second)
		ask(t.Context(), i, node).want(t, "after it", "a,b", 0)
	})
	if d.full != 2 {
		t.Errorf("%d discoveries, want 2", d.full)
	}
}

func TestInventory_CancelledRequestLeavesTheRefresh(t *testing.T) {
	d := &slowDiscovery{took: 5 * time.Second, devs: phones("a")}
	bubble(t, d, func(t *testing.T, i *inventory) {
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		defer cancel()
		ask(ctx, i, node).want(t, "cancelled", context.DeadlineExceeded.Error(), 2*time.Second)
		time.Sleep(3 * time.Second)
		synctest.Wait()
		ask(t.Context(), i, node).want(t, "next", "a", 0)
	})
	if d.full != 1 {
		t.Errorf("%d discoveries, want 1", d.full)
	}
}

func TestInventory_InvalidateWaitsForANewerDiscovery(t *testing.T) {
	d := &slowDiscovery{took: 5 * time.Second, devs: phones("a")}
	bubble(t, d, func(t *testing.T, i *inventory) {
		ask(t.Context(), i, node)
		i.invalidate()
		ask(t.Context(), i, node).want(t, "idle", "a", 5*time.Second)

		// A discovery that started before the change answers nobody.
		time.Sleep(defaultInventoryFresh)
		var wg sync.WaitGroup
		inGroup(&wg, func() { ask(t.Context(), i, node).want(t, "before the change", "a", defaultInventoryWait) })
		synctest.Wait()
		d.set(func() { d.devs = phones("a", "booted") })
		i.invalidate()
		inGroup(&wg, func() { ask(t.Context(), i, node).want(t, "node", "a,booted", 10*time.Second) })
		inGroup(&wg, func() { ask(t.Context(), i, inventoryRequest{mesh: true}).want(t, "mesh", "a", defaultInventoryWait) })
		wg.Wait()
		ask(t.Context(), i, node).want(t, "after", "a,booted", 0)
	})
	if d.full != 4 || d.atOnce != 1 {
		t.Errorf("%d discoveries, %d at once; want 4, one at a time", d.full, d.atOnce)
	}
}

// The refresh a peer asked for runs even when the peer left while an older
// one was in flight, and a peer with no snapshot to fall back on waits.
func TestInventory_MeshRequest(t *testing.T) {
	d := &slowDiscovery{took: 5 * time.Second, devs: phones("a")}
	mesh := inventoryRequest{mesh: true}
	bubble(t, d, func(t *testing.T, i *inventory) {
		ask(t.Context(), i, mesh).want(t, "no snapshot", "a", 5*time.Second)
		time.Sleep(defaultInventoryFresh)
		ask(t.Context(), i, mesh)
		d.set(func() { d.devs = phones("b") })
		i.invalidate()
		ask(t.Context(), i, mesh).want(t, "changed", "a", defaultInventoryWait)
		time.Sleep(8 * time.Second)
		synctest.Wait()
		ask(t.Context(), i, mesh).want(t, "later", "b", 0)
	})
	if d.full != 3 {
		t.Errorf("%d discoveries, want 3", d.full)
	}
}

func TestInventory_NoCacheWaitsForADiscoveryAfterIt(t *testing.T) {
	d := &slowDiscovery{took: 3 * time.Second, devs: phones("a")}
	noCache := inventoryRequest{noCache: true, mesh: true}
	bubble(t, d, func(t *testing.T, i *inventory) {
		ask(t.Context(), i, node)
		d.set(func() { d.devs = phones("a", "b") })
		ask(t.Context(), i, node).want(t, "fresh", "a", 0)
		ask(t.Context(), i, noCache).want(t, "no-cache", "a,b", 3*time.Second)

		time.Sleep(defaultInventoryFresh)
		var wg sync.WaitGroup
		inGroup(&wg, func() { ask(t.Context(), i, node) })
		synctest.Wait()
		d.set(func() { d.devs = phones("c") })
		ask(t.Context(), i, noCache).want(t, "one in flight", "c", 6*time.Second)
		wg.Wait()
	})
	if d.full != 4 || d.atOnce != 1 {
		t.Errorf("%d discoveries, %d at once; want 4, one at a time", d.full, d.atOnce)
	}
}

func TestInventory_Platforms(t *testing.T) {
	d := &slowDiscovery{devs: []DeviceInfo{{ID: "i", Platform: "ios"}, {ID: "a", Platform: "android"}}}
	bubble(t, d, func(t *testing.T, i *inventory) {
		i.devices(t.Context(), "", node)
		for platform, want := range map[string]string{"ios": "i", "Android": "a", "": "i,a"} {
			if got := idsOf(discovered(i.devices(t.Context(), platform, node))); got != want {
				t.Errorf("platform %q: %q, want %q", platform, got, want)
			}
		}
		d.set(func() { d.platforms = nil })
		for range 2 {
			i.devices(t.Context(), "web", node)
			for _, platform := range []string{"mock", "macos"} {
				if got := idsOf(discovered(i.devices(t.Context(), platform, node))); got != "live-"+platform {
					t.Errorf("%s: %q", platform, got)
				}
			}
		}
	})
	if got := strings.Join(d.platforms, ","); got != "web,mock,macos,web,mock,macos" || d.full != 1 {
		t.Errorf("live listings %s and %d discoveries", got, d.full)
	}
}

// An Android listing waits for adb and for no other tool: cold, after a
// change, and with no-cache. Any number of them run adb once.
func TestInventory_OnePlatformWaitsForItsOwnTools(t *testing.T) {
	d := &slowDiscovery{took: 8 * time.Second, adbTook: 200 * time.Millisecond,
		devs: []DeviceInfo{{ID: "i", Platform: "ios"}, {ID: "a", Platform: "android"}}}
	bubble(t, d, func(t *testing.T, i *inventory) {
		android := func(what string, req inventoryRequest, ids string, took time.Duration) {
			t.Helper()
			start := time.Now()
			got := idsOf(discovered(i.devices(t.Context(), "android", req)))
			listing{got, time.Since(start)}.want(t, what, ids, took)
		}
		var wg sync.WaitGroup
		for range 5 {
			inGroup(&wg, func() { android("cold", node, "a", d.adbTook) })
		}
		wg.Wait()
		i.invalidate()
		android("after a change", node, "a", d.adbTook)
		android("no-cache", inventoryRequest{noCache: true}, "a", d.adbTook)
		if got := strings.Join(d.platforms, ","); got != "android,android,android" || d.runs() != 0 {
			t.Errorf("listings %s and %d full discoveries", got, d.runs())
		}
	})
}

// While adb is slow, a peer's Android listing is answered from the last full
// discovery, and the newer of the two answers.
func TestInventory_OnePlatformFallsBackOnTheFullSnapshot(t *testing.T) {
	d := &slowDiscovery{adbTook: 5 * time.Second,
		devs: []DeviceInfo{{ID: "i", Platform: "ios"}, {ID: "a", Platform: "android"}}}
	bubble(t, d, func(t *testing.T, i *inventory) {
		android := func(what, ids string, took time.Duration) {
			t.Helper()
			start := time.Now()
			got := idsOf(discovered(i.devices(t.Context(), "android", inventoryRequest{mesh: true})))
			listing{got, time.Since(start)}.want(t, what, ids, took)
		}
		i.devices(t.Context(), "", node)
		android("fresh", "a", 0)
		i.invalidate()
		d.set(func() { d.devs = append(d.devs, DeviceInfo{ID: "b", Platform: "android"}) })
		android("changed", "a", defaultInventoryWait)
		time.Sleep(4 * time.Second)
		synctest.Wait()
		android("adb answered", "a,b", 0)
		d.set(func() { d.devs = d.devs[:2] })
		i.invalidate()
		i.devices(t.Context(), "", node)
		android("a newer full discovery", "a", 0)
	})
}

// Nothing refreshes a snapshot between requests, so after an idle spell it
// says nothing of now: a request waits for the refresh, and a peer's does
// once the snapshot is older than any listing may be.
func TestInventory_OldSnapshotAnswersNobody(t *testing.T) {
	d := &slowDiscovery{took: 2 * time.Second, devs: phones("a")}
	mesh := inventoryRequest{mesh: true}
	bubble(t, d, func(t *testing.T, i *inventory) {
		ask(t.Context(), i, node)
		d.set(func() { d.devs = phones("b") })
		time.Sleep(inventoryMaxAge - time.Millisecond)
		ask(t.Context(), i, node).want(t, "just young enough", "a", defaultInventoryWait)
		time.Sleep(time.Second + inventoryMaxAge)
		d.set(func() { d.devs = phones("c") })
		ask(t.Context(), i, node).want(t, "after an idle spell", "c", d.took)

		d.set(func() { d.devs = phones("d") })
		time.Sleep(inventoryMeshMaxAge - time.Millisecond)
		ask(t.Context(), i, mesh).want(t, "a peer", "c", defaultInventoryWait)
		time.Sleep(time.Second + inventoryMeshMaxAge)
		d.set(func() { d.devs = phones("e") })
		ask(t.Context(), i, mesh).want(t, "a peer, past the longest", "e", d.took)
	})
}

// Only live discoveries reach seen, each before a listing is answered with
// it.
func TestInventory_SeenOncePerDiscovery(t *testing.T) {
	d := &slowDiscovery{devs: phones("a"), web: []DeviceInfo{{ID: "browser-1", Platform: "web"}}}
	bubble(t, d, func(t *testing.T, i *inventory) {
		var seen []string
		i.seen = func(_ time.Time, platform string, devs []DeviceInfo) {
			d.set(func() { seen = append(seen, platform+":"+idsOf(devs)) })
		}
		want := func(what, all string) {
			t.Helper()
			d.mu.Lock()
			defer d.mu.Unlock()
			if got := strings.Join(seen, " "); got != all {
				t.Errorf("%s: seen %q, want %q", what, got, all)
			}
		}
		ask(t.Context(), i, node)
		want("the first", ":a")
		ask(t.Context(), i, node)
		want("a snapshot", ":a")
		for _, platform := range []string{"mock", "web", "android"} {
			i.invalidate()
			_, _ = i.devices(t.Context(), platform, node)
		}
		want("one platform", ":a mock:live-mock android:")
	})
}

// The browsers of a full listing are the pool's as they are now, once each.
func TestInventory_BrowsersAreLive(t *testing.T) {
	browser := func(id, state string) DeviceInfo { return DeviceInfo{ID: id, Platform: "web", State: state} }
	d := &slowDiscovery{devs: phones("a"), web: []DeviceInfo{browser("browser-1", "ready")}}
	bubble(t, d, func(t *testing.T, i *inventory) {
		ask(t.Context(), i, node).want(t, "first", "a,browser-1", 0)
		d.set(func() { d.web = []DeviceInfo{browser("browser-1", "withdrawn"), browser("browser-2", "ready")} })
		if got := discovered(i.devices(t.Context(), "", node)); idsOf(got) != "a,browser-1,browser-2" || got[1].State != "withdrawn" {
			t.Errorf("after a count change: %+v", got)
		}
		d.set(func() { d.web = nil })
		ask(t.Context(), i, node).want(t, "after the held browser's lease", "a", 0)
	})
	if d.full != 1 {
		t.Errorf("%d discoveries, want 1", d.full)
	}
}

func TestInventory_PanicKeepsTheLastSnapshot(t *testing.T) {
	d := &slowDiscovery{panics: true, devs: phones("a")}
	bubble(t, d, func(t *testing.T, i *inventory) {
		ask(t.Context(), i, node).want(t, "nothing yet", errNoDiscovery.Error(), 0)
		d.set(func() { d.panics = false })
		ask(t.Context(), i, node).want(t, "recovered", "a", 0)
		d.set(func() { d.panics = true })
		i.invalidate()
		ask(t.Context(), i, node).want(t, "panicked after a change", errNoDiscovery.Error(), 0)
		ask(t.Context(), i, inventoryRequest{mesh: true}).want(t, "to a peer", "a", 0)
		d.set(func() { d.panics = false })
		ask(t.Context(), i, node).want(t, "recovered again", "a", 0)
		d.set(func() { d.panics = true })
		time.Sleep(defaultInventoryFresh)
		ask(t.Context(), i, node).want(t, "panicked with nothing changed", "a", 0)
	})
	if d.full != 6 {
		t.Errorf("%d discoveries, want 6", d.full)
	}
}

// ---------------------------------------------------------------------------
// GET /v1/devices

// getDevices lists over the daemon's handler, with an optional
// Cache-Control.
func getDevices(t *testing.T, s *Server, query, cacheControl string) map[string]DeviceInfo {
	t.Helper()
	r := httptest.NewRequest("GET", "/v1/devices"+query, nil)
	if cacheControl != "" {
		r.Header.Set("Cache-Control", cacheControl)
	}
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	var res DevicesResult
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil || w.Code != 200 {
		t.Fatalf("GET /v1/devices%s: %d %s", query, w.Code, w.Body)
	}
	out := map[string]DeviceInfo{}
	for _, d := range res.Devices {
		out[d.ID] = d
	}
	return out
}

func TestListDevices_RecordsShowOnTheSnapshot(t *testing.T) {
	d := &slowDiscovery{devs: phones("a")}
	t.Setenv(EnvHome, t.TempDir())
	s := New(Config{Name: "inv", InventoryFresh: time.Hour}, Deps{ListDevices: d.list})
	if got := getDevices(t, s, "", ""); got["a"].Attached {
		t.Fatalf("%+v", got)
	}
	s.registry.MarkAttached(DeviceInfo{ID: "a", Platform: "ios", AppID: "com.example"})
	if got := getDevices(t, s, "", "")["a"]; !got.Attached || got.AppID != "com.example" {
		t.Errorf("after an attach: %+v", got)
	}
	s.registry.MarkDetached("a")
	if got := getDevices(t, s, "", "")["a"]; got.Attached {
		t.Errorf("after a detach: %+v", got)
	}
	if d.runs() != 1 {
		t.Errorf("%d discoveries, want 1", d.runs())
	}
}

func TestListDevices_NoCacheAndScope(t *testing.T) {
	d := &slowDiscovery{devs: phones("a")}
	t.Setenv(EnvHome, t.TempDir())
	s := New(Config{Name: "inv", InventoryFresh: time.Hour, InventoryWait: 20 * time.Millisecond}, Deps{ListDevices: d.list})
	getDevices(t, s, "", "")
	d.set(func() { d.devs = phones("b") })
	if got := getDevices(t, s, "", ""); len(got) != 1 || got["a"].ID == "" {
		t.Errorf("cached: %+v", got)
	}
	if got := getDevices(t, s, "", "No-Cache"); len(got) != 1 || got["b"].ID == "" {
		t.Errorf("no-cache: %+v", got)
	}
	// After a change a peer takes the last snapshot rather than wait.
	d.set(func() { d.devs, d.took = phones("c"), 300*time.Millisecond })
	s.inventory.invalidate()
	if got := getDevices(t, s, "?scope=local", ""); got["b"].ID == "" {
		t.Errorf("scope=local: %+v", got)
	}
	if got := getDevices(t, s, "", ""); got["c"].ID == "" {
		t.Errorf("on the node: %+v", got)
	}
}

// Each change made through the registry shows on the next listing, however
// fresh the snapshot is: through the daemon's routes, and called directly
// as the hub's leases and boot duties do.
func TestListDevices_ChangesShowAtOnce(t *testing.T) {
	host := newFakeHost()
	host.live = []DeviceInfo{{ID: "SIM", Platform: "ios", Kind: "simulator", Name: "Bench", State: "Shutdown"}}
	e := newMgmtEnv(t, host)
	e.s.inventory.fresh = time.Hour
	r := e.s.registry
	r.shutdown = shutdownForDelete
	state := func(what, id, want string) {
		t.Helper()
		if got := getDevices(t, e.s, "", "")[id].State; got != want {
			t.Errorf("%s: %s is %q, want %q", what, id, got, want)
		}
	}
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	boot := BootRequest{Platform: "ios", Name: "SIM"}
	state("at first", "SIM", "Shutdown")

	_, err := e.c.StartDevice(bg, boot)
	must(err)
	state("device start", "SIM", "Booted")
	must(e.c.StopDevice(bg, "SIM", false))
	state("device stop", "SIM", "Shutdown")

	_, err = r.Boot(bg, boot)
	must(err)
	state("Registry.Boot", "SIM", "Booted")
	must(r.Stop("SIM", false))
	state("Registry.Stop", "SIM", "Shutdown")

	// Booted outside the daemon: Boot finds it running.
	host.set("SIM", func(d *DeviceInfo) { d.State, d.Ready = "Booted", true })
	state("booted elsewhere", "SIM", "Shutdown")
	_, err = r.Boot(bg, boot)
	must(err)
	state("already running", "SIM", "Booted")
	must(r.StopLeaseBoot(DeviceInfo{ID: "SIM", Platform: "ios", Kind: "simulator"}))
	state("StopLeaseBoot", "SIM", "Shutdown")

	if _, e := r.Create(bg, BootRequest{Platform: "ios", Boot: boolp(false), Create: &CreateSpec{Name: "New"}}); e != nil {
		t.Fatal(e)
	}
	state("Create", "NEW-UDID", "Shutdown")
	if _, _, e := r.Delete("NEW-UDID", false, nil); e != nil {
		t.Fatal(e)
	}
	state("Delete", "NEW-UDID", "")
}

// A boot whose caller left still boots, and then shows.
func TestListDevices_CancelledBootShows(t *testing.T) {
	host := newFakeHost()
	host.live = []DeviceInfo{{ID: "SIM", Platform: "ios", Kind: "simulator", Name: "Bench", State: "Shutdown"}}
	e := newMgmtEnv(t, host)
	e.s.inventory.fresh = time.Hour
	release, booted := make(chan struct{}), make(chan struct{})
	boot := e.s.registry.boot
	e.s.registry.boot = func(platform, name string, timeout time.Duration) (string, error) {
		<-release
		return boot(platform, name, timeout)
	}
	e.s.registry.SetOnChange(func() { e.s.inventory.invalidate(); close(booted) })
	getDevices(t, e.s, "", "")
	ctx, cancel := context.WithCancel(bg)
	cancel()
	_, err := e.s.registry.Boot(ctx, BootRequest{Platform: "ios", Name: "SIM"})
	wantCode(t, err, CodeInterrupted)
	close(release)
	<-booted
	if got := getDevices(t, e.s, "", "")["SIM"].State; got != "Booted" {
		t.Errorf("SIM is %q", got)
	}
}

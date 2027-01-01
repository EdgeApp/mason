package hub

// stale_test.go: a linked peer that stops answering the device listing is
// listed from its last good answer, marked stale, until the answer is too
// old or the link ends.

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

const silentError = "no answer within 200ms"

func shortFanout(c *Config, _ *daemon.Config) { c.FanoutTimeout = 200 * time.Millisecond }

// silence makes h hold every mesh listing (devices and leases) until its
// caller gives up; the returned func lets h answer again.
func silence(t *testing.T, h *testHub) (answer func()) {
	t.Helper()
	release := make(chan struct{})
	t.Cleanup(func() { close(release) })
	h.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v1/devices" && r.URL.Path != "/v1/leases" {
			return false
		}
		select {
		case <-r.Context().Done():
		case <-release:
		}
		return true
	})
	return func() { h.setHook(func(http.ResponseWriter, *http.Request) bool { return false }) }
}

// listThrough is GET /v1/devices of the whole mesh through h.
func listThrough(t *testing.T, h *testHub, hdr ...string) daemon.DevicesResult {
	t.Helper()
	code, body := h.do(t, http.MethodGet, "/v1/devices", nil, hdr...)
	return decodeListing(t, code, body)
}

func decodeListing(t *testing.T, code int, body []byte) daemon.DevicesResult {
	t.Helper()
	var res daemon.DevicesResult
	if code != http.StatusOK || json.Unmarshal(body, &res) != nil {
		t.Fatalf("listing: %d %s", code, body)
	}
	return res
}

// advance moves the cache's clock d ahead of the real one.
func advance(m *Mesh, d time.Duration) {
	m.cache.mu.Lock()
	defer m.cache.mu.Unlock()
	m.cache.now = func() time.Time { return time.Now().Add(d) }
}

// ofHub is the listed devices of hub, and how many of them are stale.
func ofHub(res daemon.DevicesResult, hub string) (ids []string, stale int) {
	for _, d := range res.Devices {
		if d.Hub != hub {
			continue
		}
		ids = append(ids, d.ID)
		if d.Stale {
			stale++
		}
	}
	return ids, stale
}

func wantFresh(t *testing.T, res daemon.DevicesResult, hub string) {
	t.Helper()
	if ids, stale := ofHub(res, hub); len(ids) != 2 || stale != 0 || len(res.Stale) != 0 || len(res.Unreachable) != 0 {
		t.Fatalf("not listed fresh: %+v", res)
	}
}

func wantStale(t *testing.T, res daemon.DevicesResult, hub string) {
	t.Helper()
	ids, stale := ofHub(res, hub)
	if len(ids) != 2 || stale != 2 || len(res.Unreachable) != 0 || len(res.Stale) != 1 || res.Stale[0].Hub != hub || res.Stale[0].Error != silentError {
		t.Fatalf("not listed stale: %+v", res)
	}
}

func wantUnreachable(t *testing.T, res daemon.DevicesResult, hub string) {
	t.Helper()
	if ids, _ := ofHub(res, hub); len(ids) != 0 || len(res.Stale) != 0 || len(res.Unreachable) != 1 || res.Unreachable[0].Hub != hub {
		t.Fatalf("not listed unreachable: %+v", res)
	}
}

func TestStaleListing_SilentPeer(t *testing.T) {
	a, b := twoHubs(t, shortFanout)
	before := time.Now().Add(-time.Second)
	wantFresh(t, listThrough(t, b), "hub-a")
	after := time.Now()
	answer := silence(t, a)
	advance(b.mesh, 40*time.Second) // past CacheFor
	res := listThrough(t, b)
	wantStale(t, res, "hub-a")
	at, err := time.Parse(time.RFC3339, res.Stale[0].ListedAt)
	if err != nil || at.Before(before) || at.After(after) || res.Stale[0].ListedAt != at.UTC().Format(time.RFC3339) {
		t.Fatalf("listedAt %q (%v), listed between %v and %v", res.Stale[0].ListedAt, err, before, after)
	}
	if ids, stale := ofHub(res, "hub-b"); len(ids) != 2 || stale != 0 {
		t.Fatalf("this hub's own devices: %+v", res.Devices)
	}
	// The peer answers again: nothing is stale.
	answer()
	wantFresh(t, listThrough(t, b), "hub-a")
}

// A peer that answers with an error, or with something that is no listing,
// is listed stale too, and its answer does not replace the good one.
func TestStaleListing_BadAnswers(t *testing.T) {
	a, b := twoHubs(t, shortFanout)
	wantFresh(t, listThrough(t, b), "hub-a")
	for _, tc := range []struct {
		name   string
		status int
		body   string
	}{{"error", http.StatusInternalServerError, "{}"}, {"unparsable", http.StatusOK, "not json"}} {
		a.setHook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path != "/v1/devices" {
				return false
			}
			w.WriteHeader(tc.status)
			_, _ = w.Write([]byte(tc.body))
			return true
		})
		b.mesh.cache.drop("hub-a")
		// Twice: the second unparsable answer comes from the fan-out cache.
		for range 2 {
			res := listThrough(t, b)
			if ids, stale := ofHub(res, "hub-a"); len(ids) != 2 || stale != 2 || len(res.Stale) != 1 || res.Stale[0].Error == "" || len(res.Unreachable) != 0 {
				t.Fatalf("%s: %+v", tc.name, res)
			}
		}
	}
}

func TestStaleListing_Expires(t *testing.T) {
	a, b := twoHubs(t, shortFanout)
	wantFresh(t, listThrough(t, b), "hub-a")
	silence(t, a)
	advance(b.mesh, 10*time.Minute-30*time.Second)
	wantStale(t, listThrough(t, b), "hub-a")
	advance(b.mesh, 10*time.Minute+time.Second)
	wantUnreachable(t, listThrough(t, b), "hub-a")
}

func TestStaleListing_LinkDropForgets(t *testing.T) {
	a, b := twoHubs(t, shortFanout)
	wantFresh(t, listThrough(t, b), "hub-a")
	keys := func() int {
		b.mesh.cache.mu.Lock()
		defer b.mesh.cache.mu.Unlock()
		return len(b.mesh.cache.good)
	}
	// A link a newer one replaced ends while the peer stays linked.
	replaced := &Link{peer: "hub-a", closed: make(chan struct{})}
	close(replaced.closed)
	b.mesh.watch(replaced)
	silence(t, a)
	wantStale(t, listThrough(t, b), "hub-a")
	// The last link ends: no stale listing, though the peer may link again.
	a.srv.Shutdown("test")
	waitDown(t, b, "hub-a")
	waitFor(t, "the listing to be forgotten", func() bool { return keys() == 0 })
	if ids, _ := ofHub(listThrough(t, b), "hub-a"); len(ids) != 0 {
		t.Fatalf("a peer whose link ended is still listed: %v", ids)
	}
}

func TestStaleListing_LeavingNodeForgotten(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	short := func(c *Config, _ *daemon.Config, m *Mesh) {
		if m == nil {
			c.FanoutTimeout = 200 * time.Millisecond
		}
	}
	a := startClusterHub(t, ca, "node-a", testDevices("a"), short)
	b := startClusterHub(t, ca, "node-b", testDevices("b"), short)
	linkAll(t, a, b)
	list := func() daemon.DevicesResult {
		code, body := b.admin(t, http.MethodGet, "/v1/devices", nil)
		return decodeListing(t, code, body)
	}
	wantFresh(t, list(), "node-a")
	silence(t, a.testHub)
	advance(b.mesh, time.Minute)
	wantStale(t, list(), "node-a")
	b.mustSet(nil)
	b.mesh.cache.mu.Lock()
	left := len(b.mesh.cache.good)
	b.mesh.cache.mu.Unlock()
	if left != 0 {
		t.Fatalf("%d listings of a node that left are kept", left)
	}
	if ids, _ := ofHub(list(), "node-a"); len(ids) != 0 {
		t.Fatalf("a node that left is still listed: %v", ids)
	}
}

// Lease listings, device counts and selector ranking use fresh answers only.
func TestStaleListing_FreshOnlyReaders(t *testing.T) {
	a, b := twoHubs(t, shortFanout)
	wantFresh(t, listThrough(t, b), "hub-a")
	rank := func() []string {
		req := httptest.NewRequest(http.MethodGet, "/v1/leases", nil)
		req.Header.Set("Authorization", "Bearer "+testToken)
		return b.mesh.tcpRouter.Load().rankFor(req, []string{"hub-b", "hub-a"}, daemon.LeaseSelector{Platform: "web"}, false)
	}
	// Neither hub lists a browser, so neither is asked for one.
	if got := rank(); len(got) != 0 {
		t.Fatalf("ranked %v with no browser listed", got)
	}
	silence(t, a)
	advance(b.mesh, time.Minute)
	wantStale(t, listThrough(t, b), "hub-a")

	code, body := b.do(t, http.MethodGet, "/v1/leases", nil)
	var leases daemon.LeasesResult
	if code != http.StatusOK || json.Unmarshal(body, &leases) != nil || len(leases.Unreachable) != 1 || leases.Unreachable[0].Hub != "hub-a" {
		t.Fatalf("leases with a silent peer: %d %s", code, body)
	}
	if counts := b.mesh.deviceCounts(context.Background()); len(counts) != 0 {
		t.Fatalf("a silent peer's devices are counted: %v", counts)
	}
	if got := rank(); !slices.Equal(got, []string{"hub-a"}) {
		t.Fatalf("ranked %v; a silent hub is still asked", got)
	}
}

// The holder of a lease on the silent peer has its devices listed too: from
// what it was last shown with that lease, which nobody else is, else from
// its last listing without one.
func TestStaleListing_LeaseHolder(t *testing.T) {
	a, b := twoHubs(t, shortFanout)
	wantFresh(t, listThrough(t, b), "hub-a")
	lease := []string{daemon.HeaderLease, "some-lease@hub-a"}
	answer := silence(t, a)
	advance(b.mesh, time.Minute)
	wantStale(t, listThrough(t, b, lease...), "hub-a")

	answer()
	wantFresh(t, listThrough(t, b, lease...), "hub-a")
	silence(t, a)
	// Past what was kept without the lease, only the holder's is left.
	b.mesh.cache.mu.Lock()
	for key := range b.mesh.cache.good {
		if !strings.Contains(key, " lease=") {
			delete(b.mesh.cache.good, key)
		}
	}
	kept := len(b.mesh.cache.good)
	b.mesh.cache.mu.Unlock()
	if kept != 1 {
		t.Fatalf("%d listings kept for the holder, want 1", kept)
	}
	wantStale(t, listThrough(t, b, lease...), "hub-a")
	wantUnreachable(t, listThrough(t, b, daemon.HeaderLease, "another@hub-a"), "hub-a")
	wantUnreachable(t, listThrough(t, b), "hub-a")
}

// A filtered listing nobody asked for before is answered from the whole one.
func TestStaleListing_AnotherFilter(t *testing.T) {
	a, b := twoHubs(t, shortFanout)
	wantFresh(t, listThrough(t, b), "hub-a")
	silence(t, a)
	advance(b.mesh, time.Minute)
	code, body := b.do(t, http.MethodGet, "/v1/devices?platform=mock", nil)
	wantStale(t, decodeListing(t, code, body), "hub-a")
	code, body = b.do(t, http.MethodGet, "/v1/devices?platform=ios", nil)
	if res := decodeListing(t, code, body); len(res.Devices) != 0 || len(res.Stale) != 1 || len(res.Unreachable) != 0 {
		t.Fatalf("a filter none of its devices match: %+v", res)
	}
}

// Of the same listing and the whole one the newer stands in, whichever it
// is: what went since the older one does not come back.
func TestStaleListing_NewestStandsIn(t *testing.T) {
	a, b := twoHubs(t, shortFanout)
	filtered := func() daemon.DevicesResult {
		code, body := b.do(t, http.MethodGet, "/v1/devices?platform=mock", nil)
		return decodeListing(t, code, body)
	}
	// lists has hub-a list only ids, and lists it with ask.
	lists := func(ids []string, ask func() daemon.DevicesResult) {
		t.Helper()
		a.setHook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path != "/v1/devices" {
				return false
			}
			devs := []daemon.DeviceInfo{}
			for _, id := range ids {
				devs = append(devs, daemon.DeviceInfo{ID: id + "@hub-a", LocalID: id, Hub: "hub-a", Platform: "mock"})
			}
			_, _ = w.Write(listingBody(t, devs...))
			return true
		})
		b.mesh.cache.drop("hub-a")
		if got, stale := ofHub(ask(), "hub-a"); len(got) != len(ids) || stale != 0 {
			t.Fatalf("listed %v, want %v", got, ids)
		}
	}
	whole := func() daemon.DevicesResult { return listThrough(t, b) }
	for name, asks := range map[string][2]func() daemon.DevicesResult{
		"the whole list is newer": {filtered, whole}, "the filtered one is newer": {whole, filtered},
	} {
		lists([]string{"a1", "a2"}, asks[0])
		lists([]string{"a1"}, asks[1])
		silence(t, a)
		b.mesh.cache.drop("hub-a")
		if ids, stale := ofHub(filtered(), "hub-a"); !slices.Equal(ids, []string{"a1@hub-a"}) || stale != 1 {
			t.Errorf("%s: %v, %d stale", name, ids, stale)
		}
	}
}

// A peer that answers and refuses is not silent: its devices are not listed,
// nor from before the refusal once it is.
func TestStaleListing_RefusalIsAnAnswer(t *testing.T) {
	a, b := twoHubs(t, shortFanout)
	wantFresh(t, listThrough(t, b), "hub-a")
	advance(b.mesh, time.Minute)
	for status, want := range map[int]func(*testing.T, daemon.DevicesResult, string){
		http.StatusUnauthorized: wantUnreachable, http.StatusForbidden: wantUnreachable,
	} {
		a.setHook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path == "/v1/devices" {
				w.WriteHeader(status)
				return true
			}
			return false
		})
		want(t, listThrough(t, b), "hub-a")
	}
	silence(t, a)
	wantUnreachable(t, listThrough(t, b), "hub-a")
}

// A busy peer answers from its last discovery, so an id nobody lists is
// looked for in a new one before it is said to be nowhere.
func TestResolve_AsksForANewDiscovery(t *testing.T) {
	a, b := twoHubs(t, shortFanout)
	var mu sync.Mutex
	asked := []string{}
	a.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v1/devices" {
			return false
		}
		mu.Lock()
		defer mu.Unlock()
		asked = append(asked, r.Header.Get("Cache-Control"))
		devs := []daemon.DeviceInfo{}
		if daemon.NoCache(r) {
			devs = append(devs, daemon.DeviceInfo{ID: "NEW-1@hub-a", LocalID: "NEW-1", Hub: "hub-a", Platform: "ios"})
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(listingBody(t, devs...))
		return true
	})
	req := httptest.NewRequest(http.MethodGet, "/v1/devices/NEW-1", nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	hub, e := b.mesh.tcpRouter.Load().resolve(req, "NEW-1")
	mu.Lock()
	defer mu.Unlock()
	if e != nil || hub != "hub-a" || !slices.Equal(asked, []string{"", "no-cache"}) {
		t.Fatalf("resolved to %q, %v after asking %q", hub, e, asked)
	}
	// Nor does one nobody has keep the peers discovering.
	mu.Unlock()
	for range 5 {
		if _, e := b.mesh.tcpRouter.Load().resolve(req, "NOBODYS"); e != nil {
			t.Error(e)
		}
	}
	mu.Lock()
	if len(asked) != 2 {
		t.Fatalf("asked %q for an id nobody has", asked)
	}
}

// Two hubs that list a device may be one it has moved from, which has not
// discovered since: a new discovery decides. And a hub that has not the
// device it was sent for is not asked for it again.
func TestResolve_AMovedDevice(t *testing.T) {
	setupHome(t)
	hubs := map[string]*testHub{"hub-a": startHub(t, "hub-a", testDevices("a")), "hub-c": startHub(t, "hub-c", testDevices("c"))}
	b := startHub(t, "hub-b", testDevices("b"), withPeers(hubs["hub-a"].addr, hubs["hub-c"].addr))
	for name, h := range hubs {
		waitLinked(t, b, name)
		h.setHook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.URL.Path != "/v1/devices" {
				return false
			}
			devs := []daemon.DeviceInfo{}
			if name == "hub-c" || !daemon.NoCache(r) {
				devs = append(devs, daemon.DeviceInfo{ID: "MOVED@" + name, LocalID: "MOVED", Hub: name, Platform: "ios"})
			}
			_, _ = w.Write(listingBody(t, devs...))
			return true
		})
	}
	req := httptest.NewRequest(http.MethodGet, "/v1/devices/MOVED", nil)
	req.Header.Set("Authorization", "Bearer "+testToken)
	if hub, e := b.mesh.tcpRouter.Load().resolve(req, "MOVED"); e != nil || hub != "hub-c" {
		t.Fatalf("resolved to %q, %v", hub, e)
	}
	b.mesh.rememberPeerID("MOVED", "hub-a")
	b.mesh.rememberPeerID("OTHER", "hub-a")
	if code, body := b.do(t, http.MethodGet, "/v1/devices/MOVED", nil); code != http.StatusNotFound {
		t.Fatalf("asked of a hub without it: %d %s", code, body)
	}
	if _, ok := b.mesh.peerIDFor("MOVED"); ok {
		t.Error("the hub without it is remembered")
	}
	for what, ask := range map[string]func() (int, []byte){
		"a lease":    func() (int, []byte) { return b.do(t, http.MethodPost, "/v1/leases", map[string]any{"device": "MOVED"}) },
		"its events": func() (int, []byte) { return b.do(t, http.MethodGet, "/v1/events?device=MOVED", nil) },
	} {
		b.mesh.rememberPeerID("MOVED", "hub-a")
		if code, body := ask(); code != http.StatusNotFound {
			t.Fatalf("%s of a hub without it: %d %s", what, code, body)
		}
		if _, ok := b.mesh.peerIDFor("MOVED"); ok {
			t.Errorf("the hub without it is remembered after %s", what)
		}
	}
	if _, ok := b.mesh.peerIDFor("OTHER"); !ok {
		t.Error("another device of that hub is forgotten")
	}

	// Two hubs have it, and one is too busy to discover again: that the
	// other has it settles nothing.
	hubs["hub-a"].setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v1/devices" {
			return false
		}
		if daemon.NoCache(r) {
			w.WriteHeader(http.StatusServiceUnavailable)
			return true
		}
		_, _ = w.Write(listingBody(t, daemon.DeviceInfo{ID: "MOVED@hub-a", LocalID: "MOVED", Hub: "hub-a", Platform: "ios"}))
		return true
	})
	b.mesh.cache.dropAll()
	b.mesh.forgetPeerIDs()
	if hub, e := b.mesh.tcpRouter.Load().resolve(req, "MOVED"); e == nil || e.Code != daemon.CodePeerUnavailable {
		t.Fatalf("resolved to %q, %v", hub, e)
	}
}

func listingBody(t *testing.T, devs ...daemon.DeviceInfo) []byte {
	t.Helper()
	b, err := json.Marshal(daemon.DevicesResult{Envelope: daemon.Envelope{OK: true}, Devices: devs})
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestFanoutCache_LastGood(t *testing.T) {
	const key = "peer sub /v1/devices?scope=local"
	at := time.Now()
	c := newFanoutCache(10 * time.Minute)
	c.now = func() time.Time { return at }
	phone := func(id, ip string) fanoutResult {
		return fanoutResult{hub: "peer", body: listingBody(t, daemon.DeviceInfo{ID: id + "@peer", Address: &daemon.DeviceAddress{IPv4: ip}})}
	}
	addrs := func() int { return len(c.deviceAddrs()) }
	kept := func(key string) bool {
		_, _, ok := c.lastGood([]string{key}, 10*time.Minute)
		return ok
	}
	c.put(key, phone("P1", "192.0.2.70"))
	c.put("peer sub /v1/leases?scope=local", fanoutResult{hub: "peer", body: []byte(`{"ok":true,"leases":[]}`)})
	c.put("peer sub /v1/devices/P1?scope=local", fanoutResult{hub: "peer", body: []byte(`{"ok":true}`)})
	if len(c.good) != 1 || !kept(key) {
		t.Fatalf("kept %v; only device listings are", c.good)
	}
	if addrs() != 1 {
		t.Fatalf("%d addresses; a key in both maps counts once", addrs())
	}
	// A request that changed the peer asks it again, but keeps the listing.
	c.drop("peer")
	if _, ok := c.get(key, time.Hour); ok || !kept(key) || addrs() != 1 {
		t.Fatalf("after drop: fresh %v, kept %v, %d addresses", ok, kept(key), addrs())
	}
	// An answer that is no listing leaves the kept one, and its addresses.
	c.put(key, fanoutResult{hub: "peer", body: []byte("not JSON")})
	if !kept(key) || addrs() != 1 {
		t.Fatalf("after a bad answer: kept %v, %d addresses", kept(key), addrs())
	}
	c.forget("peer")
	if kept(key) || addrs() != 0 {
		t.Fatal("forget kept the listing")
	}
	c.put(key, phone("P1", "192.0.2.70"))
	c.dropAll()
	if kept(key) || addrs() != 0 {
		t.Fatal("dropAll kept the listing")
	}
	// A refusal leaves the addresses alone, until the link or the time ends.
	c.put(key, phone("P1", "192.0.2.70"))
	c.refuse("peer sub ")
	if _, ok := c.get(key, time.Hour); ok || kept(key) || addrs() != 1 {
		t.Fatalf("after a refusal: fresh %v, kept %v, %d addresses", ok, kept(key), addrs())
	}
	c.put(key, phone("P2", "192.0.2.71"))
	if addrs() != 1 {
		t.Fatalf("%d addresses once it lists again", addrs())
	}
	// They count from the refusal, however old the listing was.
	at = at.Add(11 * time.Minute)
	c.refuse("peer sub ")
	if addrs() != 1 {
		t.Fatalf("%d addresses after a refusal 11 minutes later", addrs())
	}
	at = at.Add(10*time.Minute + time.Second)
	if addrs() != 0 {
		t.Fatal("a refused listing's addresses outlive StaleFor")
	}
	c.put(key, phone("P1", "192.0.2.70"))
	c.refuse("peer sub ")
	c.forget("peer")
	if addrs() != 0 {
		t.Fatal("forget kept a refused listing's addresses")
	}
	// One that no longer counted does not count anew.
	c.put(key, phone("P1", "192.0.2.70"))
	c.drop("peer")
	at = at.Add(11 * time.Minute)
	c.refuse("peer sub ")
	if addrs() != 0 {
		t.Fatal("a refusal brought back the addresses of a listing past StaleFor")
	}
	// Past StaleFor the listing and its addresses are gone, and the next
	// put deletes it.
	c.put(key, phone("P1", "192.0.2.70"))
	c.drop("peer")
	at = at.Add(10*time.Minute + time.Second)
	if kept(key) || addrs() != 0 {
		t.Fatal("a listing older than StaleFor is used")
	}
	c.put("other sub /v1/devices?scope=local", phone("P2", "192.0.2.71"))
	if _, ok := c.good[key]; ok || addrs() != 1 {
		t.Fatalf("put kept an expired listing: %v", c.good)
	}
	// Every kept listing is looked at once a minute at most, and never for
	// an answer that is no device listing.
	old := c.good["other sub /v1/devices?scope=local"]
	old.at = at.Add(-11 * time.Minute)
	c.good["old"] = old
	c.put(key, phone("P1", "192.0.2.70"))
	at = at.Add(pruneEvery)
	c.put("peer sub /v1/leases?scope=local", fanoutResult{hub: "peer", body: []byte(`{"ok":true,"leases":[]}`)})
	if _, ok := c.good["old"]; !ok {
		t.Fatal("an answer before its time, or of leases, looked at every listing")
	}
	c.put(key, phone("P1", "192.0.2.70"))
	if _, ok := c.good["old"]; ok {
		t.Fatal("a put a minute later kept an expired listing")
	}
}

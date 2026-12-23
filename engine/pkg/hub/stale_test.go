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

// A listing asked with a lease the peer owns may hold what only that
// holder sees: a failure of it is never covered by a listing kept for
// another request, and lease listings and selector ranking use fresh
// answers only.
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
	wantUnreachable(t, listThrough(t, b, daemon.HeaderLease, "some-lease@hub-a"), "hub-a")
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
		_, _, ok := c.lastGood(key, 10*time.Minute)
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
	c.forget("peer")
	if kept(key) || addrs() != 0 {
		t.Fatal("forget kept the listing")
	}
	c.put(key, phone("P1", "192.0.2.70"))
	c.dropAll()
	if kept(key) || addrs() != 0 {
		t.Fatal("dropAll kept the listing")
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
}

package hub

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

func browserDev(id string, features ...string) daemon.DeviceInfo {
	return daemon.DeviceInfo{ID: id, Platform: "web", Kind: daemon.BrowserKind, Name: id, State: "ready", Ready: true, Features: features}
}

var (
	gpuOnly  = []string{"gpu"}
	hevcFull = []string{"gpu", "videoDecode", "hevc"}
)

// browserHubs is hub-a with an HEVC browser and a phone, and hub-b, its
// peer, with a GPU browser and a phone.
func browserHubs(t *testing.T, devsA, devsB []daemon.DeviceInfo) (*testHub, *testHub) {
	t.Helper()
	setupHome(t)
	a := startHub(t, "hub-a", devsA)
	b := startHub(t, "hub-b", devsB, withPeers(a.addr))
	waitLinked(t, a, "hub-b")
	waitLinked(t, b, "hub-a")
	return a, b
}

func gpuSel() *daemon.LeaseSelector { return &daemon.LeaseSelector{Features: []string{"gpu"}} }

// U19: the mesh takes the least capable matching browser: hub-b's GPU one
// before hub-a's own HEVC one; with it held, hub-a's; with both held, both
// are asked and the owner's DEVICE_IN_USE is the answer. A reservation
// ranks over every match, held or not. A hub with no match is never asked,
// and a phone selector keeps this hub first.
func TestMesh_BrowserSelectorLeastCapable(t *testing.T) {
	a, b := browserHubs(t,
		[]daemon.DeviceInfo{browserDev("browser-hevc-1", hevcFull...), {ID: "a1", Platform: "mock", Kind: "device", State: "device", Ready: true}},
		[]daemon.DeviceInfo{browserDev("browser-gpu-1", gpuOnly...), {ID: "b1", Platform: "mock", Kind: "device", State: "device", Ready: true}})
	c := a.client()
	ctx := context.Background()
	first, err := c.AcquireLease(ctx, daemon.LeaseRequest{Select: gpuSel(), TTLSec: 60})
	if err != nil || first.Lease.Device != "browser-gpu-1@hub-b" {
		t.Fatalf("first gpu lease: %+v %v", first, err)
	}
	// hub-b's GPU browser is leased for a minute: a reservation an hour on
	// still goes to it, not to hub-a's HEVC browser.
	start := time.Now().Add(time.Hour).UTC().Format(time.RFC3339)
	res, err := c.Reserve(ctx, daemon.ReservationRequest{Select: gpuSel(), StartAt: start, TTLSec: 60})
	if err != nil || res.Lease.Device != "browser-gpu-1@hub-b" {
		t.Fatalf("reservation: %+v %v", res, err)
	}
	second, err := c.AcquireLease(ctx, daemon.LeaseRequest{Select: gpuSel(), TTLSec: 60})
	if err != nil || second.Lease.Device != "browser-hevc-1@hub-a" {
		t.Fatalf("second gpu lease: %+v %v", second, err)
	}
	asked := b.count("POST /v1/leases")
	if _, err := c.AcquireLease(ctx, daemon.LeaseRequest{Select: gpuSel(), TTLSec: 60}); !isCode(err, daemon.CodeDeviceInUse) {
		t.Fatalf("third gpu lease: %v", err)
	}
	if b.count("POST /v1/leases") <= asked {
		t.Fatal("hub-b, whose match is held, was not asked")
	}
	if _, err := c.ReleaseLease(ctx, second.Lease.ID); err != nil {
		t.Fatal(err)
	}
	asked = b.count("POST /v1/leases")
	hevc, err := c.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Features: []string{"hevc"}}})
	if err != nil || hevc.Lease.Device != "browser-hevc-1@hub-a" {
		t.Fatalf("hevc lease: %+v %v", hevc, err)
	}
	if b.count("POST /v1/leases") != asked {
		t.Fatal("hub-b, with no hevc browser, was asked")
	}
	if phone, err := c.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "mock"}}); err != nil || phone.Lease.Device != "a1@hub-a" {
		t.Fatalf("phone lease: %+v %v", phone, err)
	}
}

// U19: equal ranks keep this hub first, then RTT order.
func TestMesh_BrowserSelectorEqualRanks(t *testing.T) {
	a, b := browserHubs(t, []daemon.DeviceInfo{browserDev("browser-gpu-1", gpuOnly...)}, []daemon.DeviceInfo{browserDev("browser-gpu-1", gpuOnly...)})
	ctx := context.Background()
	for _, tc := range []struct {
		h    *testHub
		want string
	}{{a, "browser-gpu-1@hub-a"}, {b, "browser-gpu-1@hub-b"}} {
		lr, err := tc.h.client().AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "web"}})
		if err != nil || lr.Lease.Device != tc.want {
			t.Fatalf("through %s: %+v %v", tc.h.name, lr, err)
		}
	}
}

// U19: a peer whose listing does not answer is unknown, not empty: it is
// asked last, its grant is taken, and when it does not answer the lease
// either the answer is the retryable PEER_UNAVAILABLE naming it.
func TestMesh_BrowserSelectorFailedListing(t *testing.T) {
	a, b := browserHubs(t, []daemon.DeviceInfo{{ID: "a1", Platform: "mock", Kind: "device", State: "device", Ready: true}},
		[]daemon.DeviceInfo{browserDev("browser-gpu-1", gpuOnly...)})
	b.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodGet && r.URL.Path == "/v1/devices" && r.URL.Query().Get("scope") == "local" {
			time.Sleep(1500 * time.Millisecond) // past FanoutTimeout
		}
		return false
	})
	c := a.client()
	ctx := context.Background()
	lr, err := c.AcquireLease(ctx, daemon.LeaseRequest{Select: gpuSel()})
	if err != nil || lr.Lease.Device != "browser-gpu-1@hub-b" {
		t.Fatalf("lease with hub-b's listing late: %+v %v", lr, err)
	}
	if _, err := c.ReleaseLease(ctx, lr.Lease.ID); err != nil {
		t.Fatal(err)
	}
	b.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/v1/devices" && r.URL.Query().Get("scope") == "local":
			time.Sleep(1500 * time.Millisecond)
		case r.Method == http.MethodPost && r.URL.Path == "/v1/leases":
			daemon.WriteError(w, daemon.Errorf(daemon.CodeDaemonUnavailable, "hub-b is stopping"))
			return true
		}
		return false
	})
	_, err = c.AcquireLease(ctx, daemon.LeaseRequest{Select: gpuSel()})
	var de *daemon.Error
	if !errors.As(err, &de) || de.Code != daemon.CodePeerUnavailable {
		t.Fatalf("with hub-b unavailable: %v", err)
	}
	hubs, _ := de.Details["hubs"].([]any)
	if !slices.Contains(hubs, any("hub-b")) {
		t.Fatalf("PEER_UNAVAILABLE names %v", de.Details["hubs"])
	}
}

// rankHubs on its own: tiers, ranks and the dropped hub.
func TestRankHubs(t *testing.T) {
	free := func(id string, f ...string) daemon.DeviceInfo {
		d := browserDev(id, f...)
		d.Available = true
		return d
	}
	held := func(id string, f ...string) daemon.DeviceInfo { return browserDev(id, f...) }
	listed := map[string]hubListing{
		"self": {ok: true, devices: []daemon.DeviceInfo{free("h", hevcFull...)}},
		"p1":   {ok: true, devices: []daemon.DeviceInfo{held("g", gpuOnly...)}},
		"p2":   {ok: true, devices: []daemon.DeviceInfo{free("v", "gpu", "videoDecode"), {ID: "x", Platform: "mock"}}},
		"p3":   {},
		"p4":   {ok: true, devices: []daemon.DeviceInfo{{ID: "x", Platform: "mock", Available: true}}},
		"p5":   {ok: true, devices: []daemon.DeviceInfo{{ID: "c@p5", LocalID: "c", Platform: "web", Kind: daemon.BrowserKind, Features: gpuOnly, Provider: "devicefarm", Available: true}}},
	}
	hubs := []string{"self", "p1", "p2", "p3", "p4", "p5", "p6"}
	sel := daemon.LeaseSelector{Features: gpuOnly}
	if got := rankHubs(hubs, listed, sel, false); !slices.Equal(got, []string{"p2", "self", "p1", "p3", "p6"}) {
		t.Fatalf("lease order %v", got)
	}
	if got := rankHubs(hubs, listed, sel, true); !slices.Equal(got, []string{"p1", "p2", "self", "p3", "p6"}) {
		t.Fatalf("reservation order %v", got)
	}
	// A withdrawn browser (not ready), held still, counts for a lease's
	// owner but never for a reservation, which no hub makes on one: p1's
	// withdrawn GPU browser neither wins the reservation nor stops
	// leastRank's shortcut from asking the peers.
	withdrawn := held("g", gpuOnly...)
	withdrawn.Ready, withdrawn.State = false, "withdrawn"
	listed["p1"] = hubListing{ok: true, devices: []daemon.DeviceInfo{withdrawn}}
	if got := rankHubs(hubs, listed, sel, true); !slices.Equal(got, []string{"p2", "self", "p3", "p6"}) {
		t.Fatalf("reservation order with a withdrawn browser %v", got)
	}
	if got := rankHubs(hubs, listed, sel, false); !slices.Equal(got, []string{"p2", "self", "p1", "p3", "p6"}) {
		t.Fatalf("lease order with a withdrawn browser %v", got)
	}
	if r := leastRank([]daemon.DeviceInfo{withdrawn}, sel, true); r != -1 {
		t.Fatalf("leastRank counted a withdrawn browser for a reservation: %d", r)
	}
	if r := leastRank([]daemon.DeviceInfo{withdrawn, held("h", hevcFull...)}, sel, true); r != 3 {
		t.Fatalf("leastRank for a reservation: %d, want the ready HEVC browser's 3", r)
	}
	if !ranksBrowsers(daemon.LeaseSelector{Platform: "WEB"}) || ranksBrowsers(daemon.LeaseSelector{Platform: "ios"}) {
		t.Fatal("ranksBrowsers")
	}
}

// peerListings is how many device listings hub h has answered a peer.
func peerListings(h *testHub) int { return h.count("GET /v1/devices") }

// A browser selector costs no peer listing when it cannot be ranked
// (select.hub leaves one hub) or when this hub holds a free match of the
// least rank any match can have; otherwise only the hubs left are asked.
func TestMesh_BrowserSelectorSkipsNeedlessListings(t *testing.T) {
	free := func(id string, f ...string) daemon.DeviceInfo {
		d := browserDev(id, f...)
		d.Available = true
		return d
	}
	a, b := browserHubs(t,
		[]daemon.DeviceInfo{free("browser-generic-1"), free("browser-gpu-1", gpuOnly...)},
		[]daemon.DeviceInfo{free("browser-gpu-1", gpuOnly...)})
	c := a.client()
	ctx := context.Background()
	for _, sel := range []*daemon.LeaseSelector{{Platform: "web"}, gpuSel(), {Features: gpuOnly, Hub: "hub-a"}} {
		before := peerListings(b)
		lr, err := c.AcquireLease(ctx, daemon.LeaseRequest{Select: sel, TTLSec: 60})
		if err != nil || !strings.HasSuffix(lr.Lease.Device, "@hub-a") {
			t.Fatalf("%+v: %+v %v", sel, lr, err)
		}
		if n := peerListings(b) - before; n != 0 {
			t.Fatalf("%+v: hub-b listed %d times", sel, n)
		}
		if _, err := c.ReleaseLease(ctx, lr.Lease.ID); err != nil {
			t.Fatal(err)
		}
	}
	// Pinned to hub-b, hub-b alone is asked, unranked.
	before := peerListings(b)
	lr, err := c.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Features: gpuOnly, Hub: "hub-b"}, TTLSec: 60})
	if err != nil || lr.Lease.Device != "browser-gpu-1@hub-b" {
		t.Fatalf("pinned to hub-b: %+v %v", lr, err)
	}
	if n := peerListings(b) - before; n != 0 {
		t.Fatalf("a lease pinned to hub-b listed it %d times", n)
	}
}

// A features selector with no platform reaches each owner as platform
// web, so an owner that ignores features answers not found instead of
// leasing any device; an unknown feature is USAGE naming the field.
func TestMesh_FeaturesSelectorIsWeb(t *testing.T) {
	a, b := browserHubs(t, []daemon.DeviceInfo{{ID: "a1", Platform: "mock", Kind: "device", State: "device", Ready: true}},
		[]daemon.DeviceInfo{browserDev("browser-gpu-1", gpuOnly...)})
	var mu sync.Mutex
	var platforms []string
	b.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method == http.MethodPost && r.URL.Path == "/v1/leases" {
			body, _ := io.ReadAll(r.Body)
			r.Body = io.NopCloser(bytes.NewReader(body))
			var req daemon.LeaseRequest
			_ = json.Unmarshal(body, &req)
			mu.Lock()
			if req.Select != nil {
				platforms = append(platforms, req.Select.Platform)
			}
			mu.Unlock()
		}
		return false
	})
	c := a.client()
	ctx := context.Background()
	lr, err := c.AcquireLease(ctx, daemon.LeaseRequest{Select: gpuSel(), TTLSec: 60})
	if err != nil || lr.Lease.Device != "browser-gpu-1@hub-b" {
		t.Fatalf("gpu lease: %+v %v", lr, err)
	}
	mu.Lock()
	got := slices.Clone(platforms)
	mu.Unlock()
	if len(got) == 0 || slices.ContainsFunc(got, func(p string) bool { return p != "web" }) {
		t.Fatalf("hub-b was asked with platforms %q", got)
	}
	_, err = c.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Features: []string{"HEVC"}}})
	var de *daemon.Error
	if !errors.As(err, &de) || de.Code != daemon.CodeUsage || de.Details["field"] != "select.features" {
		t.Fatalf("unknown feature: %v", err)
	}
}

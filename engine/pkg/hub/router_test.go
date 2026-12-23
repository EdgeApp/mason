package hub

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

func TestRouterConfigLocalOnly(t *testing.T) {
	a, b := twoHubs(t)
	path := "/v1/config/devices/b1@hub-b"
	for _, token := range []string{testToken, testPeerToken, ""} {
		status, data := a.do(t, http.MethodPut, path, `{}`, "Authorization", "Bearer "+token)
		if status != http.StatusForbidden || codeIn(data) != daemon.CodeForbidden {
			t.Fatalf("TCP config write: %d %s", status, data)
		}
	}
	// A peer submitting an inbound request reaches the same TCP guard.
	resp := httptest.NewRecorder()
	a.mesh.serveForwarded(resp, httptest.NewRequest(http.MethodGet, "/v1/config/devices", nil), "hub-b")
	if resp.Code != http.StatusForbidden || codeIn(resp.Body.Bytes()) != daemon.CodeForbidden {
		t.Fatalf("peer config read: %d %s", resp.Code, resp.Body)
	}

	a.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != path {
			return false
		}
		w.WriteHeader(http.StatusNoContent)
		return true
	})
	resp = httptest.NewRecorder()
	a.mesh.unixRouter.Load().ServeHTTP(resp, httptest.NewRequest(http.MethodPut, path, strings.NewReader("{}")))
	if resp.Code != http.StatusNoContent || a.count("PUT "+path) != 1 || b.count("PUT "+path) != 0 || b.logged("forwarded by hub-a: PUT /v1/config") != 0 {
		t.Fatalf("config write routed to wrong handler: HTTP %d", resp.Code)
	}
}

func TestPeerListsAddedConfigDevice(t *testing.T) {
	a, b := twoHubs(t, withShare(t, "b1"))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	client := a.client()
	hasB2 := func() bool {
		t.Helper()
		devices, err := client.Devices(ctx, "mock")
		if err != nil {
			t.Fatal(err)
		}
		return slices.ContainsFunc(devices, func(d daemon.DeviceInfo) bool { return d.ID == "b2@hub-b" })
	}
	if hasB2() {
		t.Fatal("b2 was shared before PUT")
	}
	resp := httptest.NewRecorder()
	b.mesh.unixRouter.Load().ServeHTTP(resp, httptest.NewRequest("PUT", "/v1/config/devices/b2", strings.NewReader(`{"description":"bench"}`)))
	if resp.Code != http.StatusCreated {
		t.Fatalf("local PUT: %d %s", resp.Code, resp.Body)
	}
	// The cached answer, taken before the PUT, expires within CacheFor;
	// the next list then asks B afresh, which takes at most FanoutTimeout.
	wait := a.mesh.cfg.CacheFor + a.mesh.cfg.FanoutTimeout
	for deadline := time.Now().Add(wait); !hasB2(); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("peer did not list b2 after its cached response expired")
		}
	}
}

// A10: a lease request holds at most 64 KiB of init script source, whichever
// way it names its device; one over is refused before it is stored or sent.
func TestLeaseRequestScriptLimit(t *testing.T) {
	journal := &testSelectorJournal{}
	owner, entry := twoHubs(t, func(c *Config, _ *daemon.Config) { c.SelectorJournal = journal })
	body := func(target string, size int) string {
		half := strings.Repeat("é", size/4)
		rest := strings.Repeat("\n", size-len(half))
		return string(mustJSON(map[string]any{"ttlSec": 60, "attach": map[string]any{"platform": "mock", "extra": map[string]any{"initScripts": []any{
			map[string]any{"name": "a", "source": half}, "blob:sha256:x/b.js", map[string]any{"source": rest},
		}}}, target: map[string]any{"device": any("a1"), "select": map[string]any{"platform": "mock", "hub": "hub-a"}}[target]}))
	}
	for _, target := range []string{"device", "select"} {
		var reached atomic.Int32
		owner.setHook(func(w http.ResponseWriter, r *http.Request) bool {
			if r.Method != http.MethodPost || r.URL.Path != "/v1/leases" {
				return false
			}
			reached.Add(1)
			mockSelectorGrant(w)
			return true
		})
		_ = journal.FinishSelectorAttempt("", nil)
		code, data := entry.do(t, http.MethodPost, "/v1/leases", body(target, 64<<10+1), daemon.HeaderRequestID, "over-"+target)
		var env daemon.Envelope
		if err := json.Unmarshal(data, &env); err != nil || code != http.StatusBadRequest || env.Error == nil || env.Error.Code != daemon.CodeUsage ||
			env.Error.Details["field"] != "attach.extra.initScripts" || !strings.Contains(env.Error.Message, "/attach") {
			t.Errorf("%s: %d %s", target, code, data)
		}
		if replay, pending, _ := journal.SelectorOutcome(""); reached.Load() != 0 || replay != nil || pending != nil {
			t.Errorf("%s: a refused request was stored or sent on", target)
		}
		if code, data := entry.do(t, http.MethodPost, "/v1/leases", body(target, 64<<10), daemon.HeaderRequestID, "fits-"+target); code != http.StatusOK || reached.Load() != 1 {
			t.Errorf("%s with 64 KiB: %d %s", target, code, data)
		}
	}
	// What is no list of scripts is left to the attach's own check.
	for _, other := range []string{"[" + strings.Repeat(" ", 64<<10) + "]", `{"attach": {"extra": {"initScripts": "` + strings.Repeat("x", 64<<10) + `"}}}`} {
		if e := checkLeaseScripts([]byte(other)); e != nil {
			t.Error(e)
		}
	}
}

const (
	holderA = "hs_aaaaaaaaaaaaaaaaaaaaaaaaaa"
	holderB = "hs_bbbbbbbbbbbbbbbbbbbbbbbbbb"
)

// holderHeader is key:7's principal under holder session hid ("" for none).
func holderHeader(hid string) string {
	h := principalHeader("key:7", daemon.PermTestDevicesRead, daemon.PermTestDevicesLease)
	if hid != "" {
		h += "|" + hid
	}
	return h
}

// leaseAsks records the queries of the lease listings h answers; with
// answer, it answers them itself.
type leaseAsks struct {
	mu      sync.Mutex
	queries []url.Values
}

func watchLeases(h *testHub, answer func() []daemon.Lease) *leaseAsks {
	a := &leaseAsks{}
	h.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.Method != http.MethodGet || r.URL.Path != "/v1/leases" {
			return false
		}
		a.mu.Lock()
		a.queries = append(a.queries, r.URL.Query())
		a.mu.Unlock()
		if answer == nil {
			return false
		}
		writeJSON(w, http.StatusOK, daemon.LeasesResult{Envelope: daemon.Envelope{OK: true}, Leases: answer()})
		return true
	})
	return a
}

// take is the queries since the last take.
func (a *leaseAsks) take() []url.Values {
	a.mu.Lock()
	defer a.mu.Unlock()
	q := a.queries
	a.queries = nil
	return q
}

func leaseCacheEntries(m *Mesh) int {
	m.cache.mu.Lock()
	defer m.cache.mu.Unlock()
	n := 0
	for k := range m.cache.entries {
		if strings.Contains(k, " /v1/leases?") {
			n++
		}
	}
	return n
}

// ?mine=1 crosses the mesh: each peer filters its own leases for the
// forwarded principal and holder session, an id of another hub asks that
// hub alone, and no answer is cached for another session to be served.
func TestRouter_ListMineAcrossTheMesh(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	c := startClusterHub(t, ca, "c", testDevices("c-"))
	linkAll(t, a, b, c)
	for _, dev := range []string{"a-1", "b-1@b", "c-1@c"} {
		if code, body := a.front(t, "POST", "/v1/leases", holderHeader(holderA), map[string]any{"device": dev}); code != 200 || !strings.Contains(string(body), `"holderId": "`+holderA+`"`) {
			t.Fatalf("lease %s: %d %s", dev, code, body)
		}
	}
	askedB, askedC := watchLeases(b.testHub, nil), watchLeases(c.testHub, nil)
	askedA := watchLeases(a.testHub, nil)
	list := func(principal, query string, mine bool, want string) {
		t.Helper()
		code, body := a.front(t, "GET", "/v1/leases"+query, principal, nil)
		var res daemon.LeasesResult
		if err := json.Unmarshal(body, &res); err != nil || code != 200 || res.Leases == nil {
			t.Fatalf("%s: %d %s", query, code, body)
		}
		var ids []string
		for _, l := range res.Leases {
			ids = append(ids, l.Device)
		}
		slices.Sort(ids)
		if got := strings.Join(ids, " "); got != want || res.Mine != mine || len(res.Unreachable) != 0 {
			t.Fatalf("%s: %q, mine %v, unreachable %v; want %q", query, got, res.Mine, res.Unreachable, want)
		}
	}
	// Asked twice within CacheFor, by one session and then another: each
	// asks the peers, which are sent the filter, and nothing is kept.
	for range 2 {
		list(holderHeader(holderA), "?mine=1", true, "a-1@a b-1@b c-1@c")
		list(holderHeader(holderB), "?mine=1", true, "")
		list(holderHeader(""), "?mine=1", true, "")
	}
	for name, asks := range map[string]*leaseAsks{"b": askedB, "c": askedC} {
		qs := asks.take()
		if len(qs) != 6 {
			t.Fatalf("%s was asked %d times: %v", name, len(qs), qs)
		}
		for _, q := range qs {
			if q.Get("mine") != "1" || q.Get("scope") != "local" {
				t.Fatalf("%s was asked %v", name, q)
			}
		}
	}
	if n := leaseCacheEntries(a.mesh); n != 0 {
		t.Fatalf("%d mine answers cached", n)
	}
	// A device of another hub asks that hub alone, one of this hub no
	// other, and a bare id every hub.
	askedA.take()
	for _, tc := range []struct {
		device, want string
		a, b, c      int
	}{
		{"b-1@b", "b-1@b", 0, 1, 0},
		{"b-1@B", "b-1@b", 0, 1, 0},
		{"b-2@b", "", 0, 1, 0},
		{"a-1@a", "a-1@a", 1, 0, 0},
		{"c-1", "c-1@c", 1, 1, 1},
	} {
		list(holderHeader(holderA), "?mine=1&device="+tc.device, true, tc.want)
		qa, qb, qc := askedA.take(), askedB.take(), askedC.take()
		if len(qa) != tc.a || len(qb) != tc.b || len(qc) != tc.c {
			t.Fatalf("device %s asked a %v, b %v, c %v", tc.device, qa, qb, qc)
		}
		for _, q := range append(qb, qc...) {
			if q.Get("device") != tc.device {
				t.Fatalf("device %s asked %v", tc.device, q)
			}
		}
	}
	if code, body := a.front(t, "GET", "/v1/leases?mine=1&device=x@nowhere", holderHeader(holderA), nil); code == 200 || codeIn(body) != daemon.CodeDeviceNotFound {
		t.Fatalf("a hub not in the mesh: %d %s", code, body)
	}
	// Without mine the whole listing is cached as before.
	for range 2 {
		list(holderHeader(holderB), "", false, "a-1@a b-1@b c-1@c")
	}
	if qb := askedB.take(); len(qb) != 1 || leaseCacheEntries(a.mesh) != 2 {
		t.Fatalf("b was asked %v, %d entries", qb, leaseCacheEntries(a.mesh))
	}
}

// A peer one release older ignores mine and answers with every lease: the
// entry keeps the caller's own, and still marks its answer. A peer that
// answers nonsense is unreachable, never a silent gap.
func TestRouter_ListMineFromAnOlderPeer(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	linkAll(t, a, b)
	watchLeases(b.testHub, func() []daemon.Lease {
		return []daemon.Lease{
			{ID: "1@b", Device: "b-1@b", Holder: "key:7", HolderID: holderA},
			{ID: "2@b", Device: "b-2@b", Holder: "key:7", HolderID: holderB},
			{ID: "3@b", Device: "b-3@b", Holder: "key:7"},
			{ID: "4@b", Device: "b-4@b", Holder: "key:8", HolderID: holderA},
			{ID: "5@b", Device: "b-5@b", Holder: "lab"},
		}
	})
	ids := func(code int, body []byte) string {
		t.Helper()
		var res daemon.LeasesResult
		if err := json.Unmarshal(body, &res); err != nil || code != 200 || !res.Mine {
			t.Fatalf("%d %s", code, body)
		}
		return fmt.Sprint(leaseIDs(res.Leases))
	}
	for _, tc := range []struct{ principal, query, want string }{
		{holderHeader(holderA), "", "[1@b]"},
		{holderHeader(holderB), "", "[2@b]"},
		{holderHeader(""), "", "[3@b]"},
		{holderHeader(holderA), "&device=b-1", "[1@b]"},
		{holderHeader(holderA), "&device=b-1@b", "[1@b]"},
		{holderHeader(holderA), "&device=b-2", "[]"},
	} {
		if got := ids(a.front(t, "GET", "/v1/leases?mine=1"+tc.query, tc.principal, nil)); got != tc.want {
			t.Errorf("%s%s: %s, want %s", tc.principal, tc.query, got, tc.want)
		}
	}
	// The admin socket's caller is no principal: by holder text.
	if got := ids(a.admin(t, "GET", "/v1/leases?mine=1&holder=lab", nil)); got != "[5@b]" {
		t.Errorf("by text: %s", got)
	}
	if got := ids(a.admin(t, "GET", "/v1/leases?mine=1", nil)); got != "[]" {
		t.Errorf("unnamed: %s", got)
	}
	b.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if r.URL.Path != "/v1/leases" {
			return false
		}
		_, _ = w.Write([]byte("[]"))
		return true
	})
	code, body := a.front(t, "GET", "/v1/leases?mine=1", holderHeader(holderA), nil)
	var res daemon.LeasesResult
	if err := json.Unmarshal(body, &res); err != nil || code != 200 || len(res.Unreachable) != 1 || res.Unreachable[0].Hub != "b" {
		t.Fatalf("nonsense: %d %s", code, body)
	}
}

func leaseIDs(leases []daemon.Lease) []string {
	out := []string{}
	for _, l := range leases {
		out = append(out, l.ID)
	}
	return out
}

// Outside cluster mode a caller that names no holder finds the leases it
// took on a peer through its own hub: the peer holds them by how this hub
// describes it.
func TestRouter_ListMineUnnamedCaller(t *testing.T) {
	a, _ := twoHubs(t)
	unix := func(method, path, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.RemoteAddr = "@"
		w := httptest.NewRecorder()
		a.mesh.unixRouter.Load().ServeHTTP(w, r)
		return w
	}
	if w := unix("POST", "/v1/leases", `{"device":"b1@hub-b"}`); w.Code != 200 {
		t.Fatalf("lease: %d %s", w.Code, w.Body)
	}
	var res daemon.LeasesResult
	w := unix("GET", "/v1/leases?mine=1", "")
	if err := json.Unmarshal(w.Body.Bytes(), &res); err != nil || !res.Mine || len(res.Leases) != 1 || res.Leases[0].Device != "b1@hub-b" {
		t.Fatalf("mine: %d %s", w.Code, w.Body)
	}
}

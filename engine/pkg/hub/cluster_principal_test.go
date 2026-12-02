package hub

import (
	"context"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

type leaseAnswer struct {
	Lease struct {
		ID, Holder, Label, Device string
	} `json:"lease"`
}

// The principal crosses the mesh: the owner serves a request forwarded
// from another node's front socket as that node's verified principal.
func TestCluster_PrincipalAcrossTheMesh(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	linkAll(t, a, b)
	var mu sync.Mutex
	var seen []*daemon.ForwardedPrincipal
	var headers []http.Header
	b.setHook(func(w http.ResponseWriter, r *http.Request) bool {
		if strings.HasPrefix(r.URL.Path, "/v1/leases") || strings.Contains(r.URL.Path, "/commands/") {
			mu.Lock()
			seen = append(seen, daemon.ForwardedPrincipalFrom(r.Context()))
			headers = append(headers, r.Header.Clone())
			mu.Unlock()
		}
		return false
	})
	seven := principalHeader("key:7", "testDevices.read", "testDevices.lease")
	code, body := a.front(t, "POST", "/v1/leases", seven, map[string]any{"device": "b-1@b", "holder": "e1 run",
		"attach": map[string]any{"platform": "mock"}}, "Authorization", "Bearer stray", "X-Maestro-Api-Version", "1")
	var la leaseAnswer
	decodeJSON(t, body, &la)
	if code != 200 || la.Lease.Holder != "key:7" || la.Lease.Label != "e1 run" || !strings.HasSuffix(la.Lease.ID, "@b") {
		t.Fatalf("lease across: %d %s", code, body)
	}
	mu.Lock()
	if len(seen) == 0 || seen[0] == nil || seen[0].Sub != "key:7" || seen[0].Entry != "a" || seen[0].Role != "developer" {
		t.Fatalf("b saw %+v", seen)
	}
	for _, h := range headers {
		if h.Get("Authorization") != "" || h.Get(daemon.HeaderPrincipal) != "" || h.Get("X-Maestro-Api-Version") != "" {
			t.Fatalf("forwarded headers: %v", h)
		}
	}
	mu.Unlock()
	// The owner's own listing names the principal as holder.
	code, body = b.front(t, "GET", "/v1/leases", principalHeader("key:1", "testDevices.read"), nil)
	if code != 200 || !strings.Contains(string(body), `"holder": "key:7"`) || !strings.Contains(string(body), `"label": "e1 run"`) {
		t.Fatalf("b's leases: %d %s", code, body)
	}

	// Another principal through a: held by key:7.
	id := la.Lease.ID
	local, _, _ := strings.Cut(id, "@")
	eight := principalHeader("key:8", "testDevices.read", "testDevices.lease")
	code, body = a.front(t, "POST", "/v1/leases/"+id+"/renew", eight, map[string]any{})
	if code != 403 || !strings.Contains(string(body), "lease "+local+" is held by key:7") {
		t.Fatalf("key:8 renews: %d %s", code, body)
	}
	// runShell needs testDevices.shell, on the owner.
	shell := func(p string) (int, []byte) {
		return a.front(t, "POST", "/v1/devices/b-1@b/commands/runShell", p, map[string]any{"command": "echo p5", "output": "x"},
			daemon.HeaderLease, id)
	}
	if code, body := shell(seven); code != 403 || !strings.Contains(string(body), "testDevices.shell") {
		t.Fatalf("runShell without the permission: %d %s", code, body)
	}
	if code, body := shell(principalHeader("key:7", "testDevices.read", "testDevices.lease", "testDevices.shell")); code != 200 || !strings.Contains(string(body), "p5") {
		t.Fatalf("runShell with the permission: %d %s", code, body)
	}
	// testDevices.manage ends another principal's lease.
	manage := principalHeader("key:8", "testDevices.read", "testDevices.manage")
	if code, body := a.front(t, "DELETE", "/v1/leases/"+id, manage, nil); code != 200 {
		t.Fatalf("manage ends it: %d %s", code, body)
	}
}

// One request id from two principals makes two leases on the owner; a
// retry from one replays that principal's lease.
func TestCluster_RequestIDsArePerPrincipal(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	linkAll(t, a, b)
	lease := func(p string) leaseAnswer {
		t.Helper()
		code, body := a.front(t, "POST", "/v1/leases", p, map[string]any{"select": map[string]any{"platform": "mock", "hub": "b"}, "holder": "same"},
			daemon.HeaderRequestID, "req-1")
		var la leaseAnswer
		decodeJSON(t, body, &la)
		if code != 200 {
			t.Fatalf("lease: %d %s", code, body)
		}
		return la
	}
	one := lease(principalHeader("key:1", "testDevices.read", "testDevices.lease"))
	two := lease(principalHeader("key:2", "testDevices.read", "testDevices.lease"))
	if one.Lease.ID == two.Lease.ID || one.Lease.Holder != "key:1" || two.Lease.Holder != "key:2" {
		t.Fatalf("two principals: %+v %+v", one, two)
	}
	again := lease(principalHeader("key:1", "testDevices.read", "testDevices.lease"))
	if again.Lease.ID != one.Lease.ID {
		t.Fatalf("the retry: %+v, want %s", again, one.Lease.ID)
	}
}

// roundTrip sends one request on a's link to peer, as the router would.
func roundTrip(t *testing.T, l *Link, method, path, query string, caller *daemon.ForwardedPrincipal, body string) (int, string) {
	t.Helper()
	res, err := l.RoundTrip(context.Background(), Request{Method: method, Path: path, Query: query, Header: l.m.peerHeaders(nil),
		Principal: "test", Caller: caller, Body: []byte(body)})
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	data, _ := io.ReadAll(res.Body)
	return res.Status, string(data)
}

func TestCluster_ForwardedRefusals(t *testing.T) {
	ca := hubtest.NewClusterCA(t)
	a := startClusterHub(t, ca, "a", testDevices("a-"))
	b := startClusterHub(t, ca, "b", testDevices("b-"))
	linkAll(t, a, b)
	l := waitLinked(t, a.testHub, "b")
	all := &daemon.ForwardedPrincipal{Sub: "key:9", Role: "admin", Perms: daemon.TestDevicePerms, Entry: "a"}

	// Without a caller: only the mesh's own reads.
	for _, c := range []struct {
		method, path, query string
		want                int
	}{
		{"GET", "/v1/hub", "", 200},
		{"GET", "/v1/devices", "scope=local", 200},
		{"GET", "/v1/leases", "scope=local", 200},
		{"GET", "/v1/devices", "", 401},
		{"POST", "/v1/leases", "", 401},
		{"GET", "/v1/devices/b-1", "", 401},
	} {
		code, body := roundTrip(t, l, c.method, c.path, c.query, nil, `{"device":"b-1"}`)
		if code != c.want || (c.want == 401 && !strings.Contains(body, "a forwarded request needs a principal")) {
			t.Errorf("%s %s?%s without a caller: %d %s", c.method, c.path, c.query, code, body)
		}
	}
	// With a caller: no bearer is needed.
	if code, body := roundTrip(t, l, "GET", "/v1/devices/b-1", "", all, ""); code != 200 {
		t.Fatalf("with a caller: %d %s", code, body)
	}
	// Configuration is local only; peer links and the cluster are not
	// served forwarded.
	before := b.count("GET /v1/config") + b.count("PUT /v1/config") + b.count("GET /v1/config/maxDevices")
	for _, c := range []struct{ method, path, want string }{
		{"GET", "/v1/config", daemon.ConfigLocalOnlyMessage},
		{"PUT", "/v1/config", daemon.ConfigLocalOnlyMessage},
		{"GET", "/v1/config/maxDevices", daemon.ConfigLocalOnlyMessage},
		{"GET", "/v1/hub/link", "peer links are made to a hub's TCP listener"},
		{"PUT", "/v1/hub/cluster", daemon.HubClusterAdminOnly},
	} {
		code, body := roundTrip(t, l, c.method, c.path, "", all, `{"devices":{}}`)
		if (code != 403 && code != 400) || !strings.Contains(body, c.want) {
			t.Errorf("forwarded %s %s: %d %s", c.method, c.path, code, body)
		}
	}
	if after := b.count("GET /v1/config") + b.count("PUT /v1/config") + b.count("GET /v1/config/maxDevices"); after != before {
		t.Fatal("a forwarded config request reached the owner's handler")
	}
	// The front socket answers the cluster route 403 too.
	if code, body := a.front(t, "PUT", "/v1/hub/cluster", principalHeader("key:1", daemon.TestDevicePerms...), map[string]any{}); code != 403 ||
		!strings.Contains(string(body), daemon.HubClusterAdminOnly) {
		t.Fatalf("front PUT /v1/hub/cluster: %d %s", code, body)
	}
}

// Outside cluster mode a frame's caller is ignored: the owner serves it as
// a TCP caller, never as the named principal.
func TestMesh_CallerIgnoredOutsideCluster(t *testing.T) {
	a, _ := twoHubs(t)
	l := waitLinked(t, a, "hub-b")
	code, body := roundTrip(t, l, "POST", "/v1/leases", "", &daemon.ForwardedPrincipal{Sub: "key:7", Role: "admin", Perms: daemon.TestDevicePerms, Entry: "hub-a"},
		`{"device":"b1","holder":"plain"}`)
	if code != 200 || strings.Contains(body, "key:7") || !strings.Contains(body, `"holder": "plain"`) {
		t.Fatalf("a caller outside cluster mode: %d %s", code, body)
	}
}

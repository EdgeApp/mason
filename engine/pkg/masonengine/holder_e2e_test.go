package masonengine

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/hub"
	"github.com/devicelab-dev/maestro-runner/pkg/hub/hubtest"
)

// TestE2E_HolderScopedLeases: two built engines in one cluster. A lease
// taken through the first on the second's device under one holder session
// is refused to the same key under another session or none, listed by
// mine=1 to its own session alone, and still scoped after the second
// restarts; a lease taken under no session is the whole key's. A session
// the second is told has ended leases nothing on it any more.
func TestE2E_HolderScopedLeases(t *testing.T) {
	e := newServeE2E(t)
	ca := hubtest.NewClusterCA(t)
	const (
		v    = "1.4.2"
		hidA = "hs_aaaaaaaaaaaaaaaaaaaaaaaaaa"
		hidB = "hs_bbbbbbbbbbbbbbbbbbbbbbbbbb"
	)
	a := &meshNode{e: e, name: "a", dir: filepath.Join(e.dir, "a"), listen: freePort(t)}
	b := &meshNode{e: e, name: "b", dir: filepath.Join(e.dir, "b"), listen: freePort(t)}
	leaves := map[*meshNode]hubtest.MeshLeaf{a: ca.Issue(t, "a", hubtest.LeafOptions{}), b: ca.Issue(t, "b", hubtest.LeafOptions{})}
	push := func(n, peer *meshNode) {
		t.Helper()
		body := clusterBody(ca, leaves[n], n.name, hub.ClusterPeer{Name: peer.name, Addr: "https://" + peer.listen, Version: v, Via: hub.ViaDirect})
		if code, res := e.call(n.admin(), "PUT", "/v1/hub/cluster", "", body); code != 200 {
			t.Fatalf("push to %s: %d %v", n.name, code, res)
		}
	}
	linked := func(p map[string]any) bool { return p["state"] == "linked" }
	for _, n := range []*meshNode{a, b} {
		t.Cleanup(n.stop)
		n.start(v)
	}
	push(a, b)
	push(b, a)
	a.waitPeer("linked", linked)
	b.waitPeer("linked", linked)

	use := []string{daemon.PermTestDevicesRead, daemon.PermTestDevicesLease}
	// as is key:7 under holder session hid, signed for n.
	as := func(n *meshNode, hid string, perms ...string) string {
		now := time.Now().Unix()
		return SignPrincipal(e.key, daemon.Principal{Sub: "key:7", Role: "developer", Perms: perms, Node: n.name, IssuedAt: now, Expires: now + 60, HolderID: hid})
	}
	who := map[string]string{hidA: "A", hidB: "B", "": "no session"}
	step := func(hid, format string, args ...any) { t.Logf("%-10s %s", who[hid], fmt.Sprintf(format, args...)) }
	lease := func(hid, device string) string {
		t.Helper()
		code, body := e.call(a.front(), "POST", "/v1/leases", as(a, hid, use...), map[string]any{"device": device, "attach": map[string]any{"platform": "mock"}})
		l, _ := body["lease"].(map[string]any)
		got, _ := l["holderId"].(string)
		if code != 200 || l["holder"] != "key:7" || got != hid {
			t.Fatalf("lease %s: %d %v", device, code, body)
		}
		id, _ := l["id"].(string)
		step(hid, "leases %s through a: %d, lease %s, holderId %q", device, code, id, got)
		return id
	}
	// mine is the caller's own leases, as n answers them.
	mine := func(n *meshNode, hid, query string, want ...string) {
		t.Helper()
		start := time.Now()
		code, body := e.call(n.front(), "GET", "/v1/leases?mine=1"+query, as(n, hid, use...), nil)
		list, _ := body["leases"].([]any)
		ids := []string{}
		for _, l := range list {
			m, _ := l.(map[string]any)
			id, _ := m["id"].(string)
			ids = append(ids, id)
			if got, _ := m["holderId"].(string); got != hid {
				t.Fatalf("mine%s through %s lists %v", query, n.name, m)
			}
		}
		slices.Sort(ids)
		slices.Sort(want)
		if code != 200 || body["mine"] != true || strings.Join(ids, " ") != strings.Join(want, " ") {
			t.Fatalf("mine%s through %s: %d %v, want %v", query, n.name, code, body, want)
		}
		step(hid, "GET /v1/leases?mine=1%s through %s: %v (%v)", query, n.name, ids, time.Since(start).Round(time.Millisecond))
	}
	refused := func(hid, id string) {
		t.Helper()
		for _, r := range []struct {
			what, method, path string
			body               any
		}{
			{"uses", "POST", "/v1/devices/b-1@b/commands/launchApp", map[string]any{"appId": "x"}},
			{"renews", "POST", "/v1/leases/" + id + "/renew", map[string]any{}},
			{"releases", "DELETE", "/v1/leases/" + id, nil},
		} {
			code, body := e.callLease(a.front(), r.method, r.path, as(a, hid, use...), id, r.body)
			fail, _ := body["error"].(map[string]any)
			details, _ := fail["details"].(map[string]any)
			if code != 403 || fail["code"] != "FORBIDDEN" || details["holderId"] != hidA {
				t.Fatalf("%s %s it: %d %v", who[hid], r.what, code, body)
			}
			step(hid, "%s A's lease: %d %v, details.holderId %v", r.what, code, fail["code"], details["holderId"])
		}
	}
	renews := func(hid, id string) {
		t.Helper()
		if code, body := e.call(a.front(), "POST", "/v1/leases/"+id+"/renew", as(a, hid, use...), map[string]any{}); code != 200 {
			t.Fatalf("%s renews %s: %d %v", who[hid], id, code, body)
		}
		step(hid, "renews %s: 200", id)
	}
	releases := func(n *meshNode, hid, id string, perms ...string) {
		t.Helper()
		if code, body := e.call(n.front(), "DELETE", "/v1/leases/"+id, as(n, hid, perms...), nil); code != 200 {
			t.Fatalf("release %s: %d %v", id, code, body)
		}
	}

	across, here := lease(hidA, "b-1@b"), lease(hidA, "a-1@a")
	refused(hidB, across)
	refused("", across)
	if code, body := e.callLease(a.front(), "POST", "/v1/devices/b-1@b/commands/launchApp", as(a, hidA, use...), across, map[string]any{"appId": "x"}); code != 200 {
		t.Fatalf("A uses it: %d %v", code, body)
	}

	// Each engine filters its own, and a's answer for one session is never
	// another's.
	mine(b, hidA, "&scope=local", across)
	mine(b, hidB, "&scope=local")
	mine(a, hidA, "", across, here)
	mine(a, hidB, "")
	mine(a, "", "")
	mine(a, hidA, "", across, here)
	// An id of b's device is b's to answer, one of a's is a's.
	mine(a, hidA, "&device=b-1@b", across)
	mine(a, hidA, "&device=a-1@a", here)
	mine(a, hidB, "&device=b-1@b")

	// b restarts: the journal keeps the holder session.
	b.stop()
	b.start(v)
	push(b, a)
	a.waitPeer("relinked", linked)
	b.waitPeer("relinked", linked)
	t.Log("b restarted")
	mine(a, hidA, "&device=b-1@b", across)
	refused(hidB, across)
	renews(hidA, across)

	// Released on b, not through a, it is gone from a's next listing at
	// once: an answer a had kept for its 2 s would still list it.
	mine(a, hidA, "", across, here)
	releases(b, hidB, strings.TrimSuffix(across, "@b"), daemon.PermTestDevicesRead, daemon.PermTestDevicesManage)
	t.Log("a manager (testDevices.manage) releases A's lease on b")
	mine(a, hidA, "", here)

	// A lease under no session is every caller's of the key.
	open := lease("", "b-1@b")
	renews(hidA, open)
	renews(hidB, open)
	mine(a, "", "", open)
	mine(a, hidA, "", here)
	releases(a, hidB, open, use...)

	// The master ends A's session and masond names it to b, whose devices a
	// leases too: b grants A nothing more, a restart later included. What A
	// still holds is A's to release.
	ended := map[string]any{"holder": "key:7", "holderIds": []string{hidA}}
	if code, body := e.call(b.front(), "POST", "/v1/holders/ended", as(b, hidB, daemon.TestDevicePerms...), ended); code != 403 {
		t.Fatalf("a caller names an ended session: %d %v", code, body)
	}
	if code, body := e.call(b.admin(), "POST", "/v1/holders/ended", "", ended); code != 200 {
		t.Fatalf("masond names an ended session: %d %v", code, body)
	}
	over := func() {
		t.Helper()
		code, body := e.call(a.front(), "POST", "/v1/leases", as(a, hidA, use...), map[string]any{"device": "b-1@b"})
		fail, _ := body["error"].(map[string]any)
		details, _ := fail["details"].(map[string]any)
		if code != 410 || fail["code"] != "HOLDER_ENDED" || details["holderId"] != hidA {
			t.Fatalf("a lease under the ended session: %d %v", code, body)
		}
		step(hidA, "has ended; leases b-1@b through a: %d %v", code, fail["message"])
	}
	over()
	b.stop()
	b.start(v)
	push(b, a)
	a.waitPeer("relinked", linked)
	b.waitPeer("relinked", linked)
	over()
	releases(a, hidB, lease(hidB, "b-1@b"), use...)
	releases(a, hidA, here, use...)
}

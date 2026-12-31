package cli

// lease_scope_test.go: which leases renew and release act on, against a
// stand-in for a Mason node that scopes leases as the engine does.

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/urfave/cli/v2"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/holder"
	"github.com/devicelab-dev/maestro-runner/pkg/tlspin"
)

const (
	hidA = "hs_aaaaaaaaaaaaaaaaaaaaaaaaaa"
	hidB = "hs_bbbbbbbbbbbbbbbbbbbbbbbbbb"
)

// scopedNode holds the leases of API keys, key:7 unless sub is set, each under the holder session of the
// request that took it, and answers as the engine does: another session's
// lease is FORBIDDEN, an unknown one LEASE_EXPIRED, and mine=1 lists the
// session's own.
type scopedNode struct {
	url, pin string
	app      *cli.App
	t        *testing.T

	mu     sync.Mutex
	leases []daemon.Lease
	// sub is whose API key the requests carry.
	sub string
	n   int
	// old is a hub that predates mine=1: it lists every lease, unmarked.
	old bool
	// extra is listed in every mine=1 answer, whatever was asked.
	extra []daemon.Lease
	// unreachable names a peer the listing lacks.
	unreachable []daemon.UnreachablePeer
	// broken fails the listing.
	broken bool
	// brokenUnscoped fails the listing of what the key took under no session.
	brokenUnscoped bool
	// noList is a key with testDevices.lease and not testDevices.read: it
	// may read nothing.
	noList bool
	// lost fails the answer about one lease.
	lost bool
	// manager is a key with testDevices.manage, which may end any lease.
	manager bool
	// ended are the leases a DELETE was sent for.
	ended []string
	// unscoped is a node from before holder sessions: it drops the header.
	unscoped bool
	// queries are the queries of the listings asked for.
	queries []url.Values
	// holders are the holder ids the requests carried.
	holders []string
}

func newScopedNode(t *testing.T) *scopedNode {
	t.Helper()
	n := &scopedNode{t: t, sub: "key:7"}
	hs := httptest.NewTLSServer(http.HandlerFunc(n.serve))
	t.Cleanup(hs.Close)
	n.url, n.pin = hs.URL, tlspin.Of(hs.Certificate().RawSubjectPublicKeyInfo)
	n.app = NewApp(meshBrand(&meshEntry{url: n.url, pin: n.pin}))
	t.Cleanup(func() { NewApp(MaestroD) })
	t.Setenv("MASON_DAEMON_HOME", t.TempDir())
	old := currentHolder
	t.Cleanup(func() { currentHolder = old })
	return n
}

func (n *scopedNode) serve(w http.ResponseWriter, r *http.Request) {
	n.mu.Lock()
	defer n.mu.Unlock()
	hid := r.Header.Get(holder.Header)
	n.holders = append(n.holders, hid)
	if n.unscoped {
		hid = ""
	}
	path := strings.TrimPrefix(r.URL.Path, nodePrefix)
	ok := daemon.Envelope{OK: true}
	reply := func(v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}
	id, renew := strings.CutSuffix(strings.TrimPrefix(path, "/leases/"), "/renew")
	if n.noList && r.Method == http.MethodGet {
		if path == "/leases" {
			n.queries = append(n.queries, r.URL.Query())
		}
		daemon.WriteError(w, daemon.Forbidden("This needs the testDevices.read permission"))
		return
	}
	switch {
	case path == "/status":
		reply(daemon.StatusResult{Envelope: ok, Daemon: daemon.Info{Name: "scratch", Hub: "scratch"}})
	case strings.HasPrefix(path, "/devices/"):
		id := strings.TrimPrefix(path, "/devices/")
		if !strings.Contains(id, "@") {
			id += "@scratch"
		}
		reply(daemon.DeviceResult{Envelope: ok, Device: daemon.DeviceInfo{ID: id, Platform: "mock"}})
	case path == "/leases" && r.Method == http.MethodGet:
		q := r.URL.Query()
		n.queries = append(n.queries, q)
		if n.broken || n.brokenUnscoped && hid == "" {
			daemon.WriteError(w, daemon.Errorf(daemon.CodeInternal, "the listing failed"))
			return
		}
		out := daemon.LeasesResult{Envelope: ok, Mine: !n.old, Unreachable: n.unreachable, Leases: slices.Clone(n.extra)}
		for _, l := range n.leases {
			if n.old || daemon.ParseLeaseQuery(q).Keeps(l, &daemon.Principal{Sub: n.sub, HolderID: hid}, "scratch") {
				out.Leases = append(out.Leases, l)
			}
		}
		reply(out)
	case (path == "/leases" || path == "/reservations") && r.Method == http.MethodPost:
		var req struct{ Device, StartAt string }
		_ = json.NewDecoder(r.Body).Decode(&req)
		start := time.Now()
		if path == "/reservations" {
			start, _ = time.Parse(time.RFC3339, req.StartAt)
			hid = ""
		}
		reply(daemon.LeaseResult{Envelope: ok, Lease: n.grant(req.Device, hid, start)})
	default:
		i := slices.IndexFunc(n.leases, func(l daemon.Lease) bool { return l.ID == id })
		if i < 0 {
			daemon.WriteError(w, daemon.Errorf(daemon.CodeLeaseExpired, "lease %s has ended", id))
			return
		}
		l := n.leases[i]
		if n.lost && r.Method == http.MethodGet {
			daemon.WriteError(w, daemon.Errorf(daemon.CodePeerUnavailable, "hub scratch is away"))
			return
		}
		if r.Method == http.MethodDelete {
			n.ended = append(n.ended, id)
		}
		foreign := daemon.PrincipalHolder(l.Holder) && (l.Holder != n.sub || l.HolderID != "" && l.HolderID != hid)
		if foreign && r.Method != http.MethodGet && !(n.manager && r.Method == http.MethodDelete) {
			daemon.WriteError(w, daemon.Forbidden("lease %s is held by %s under holder %s", id, l.Holder, l.HolderID))
			return
		}
		if renew {
			n.leases[i].TTLSec, n.leases[i].ExpiresAt = 1234, time.Now().Add(1234*time.Second).UTC().Format(time.RFC3339)
			l = n.leases[i]
		}
		if r.Method == http.MethodDelete {
			n.leases = slices.Delete(n.leases, i, i+1)
		}
		reply(daemon.LeaseResult{Envelope: ok, Lease: l})
	}
}

// grant adds a lease; the caller holds mu.
func (n *scopedNode) grant(device, hid string, start time.Time) daemon.Lease {
	n.n++
	l := daemon.Lease{ID: fmt.Sprintf("L%d@scratch", n.n), Device: strings.TrimSuffix(device, "@scratch") + "@scratch", Holder: n.sub, HolderID: hid, TTLSec: 600,
		State: daemon.LeaseActive, StartsAt: start.UTC().Format(time.RFC3339), ExpiresAt: start.Add(10 * time.Minute).UTC().Format(time.RFC3339)}
	if start.After(time.Now()) {
		l.State = daemon.LeaseScheduled
	}
	n.leases = append(n.leases, l)
	return l
}

// elsewhere is a lease another process or home took under hid.
func (n *scopedNode) elsewhere(device, hid string) string {
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.grant(device, hid, time.Now()).ID
}

// as runs mason under the holder session hid, against the node.
func (n *scopedNode) as(hid string, args ...string) (string, string, int) {
	n.t.Helper()
	currentHolder = func(string, string) (string, error) { return hid, nil }
	return runApp(n.t, n.app, append([]string{args[0], "--target", "scratch"}, args[1:]...)...)
}

// take leases device under hid from this home and returns the lease's id.
func (n *scopedNode) take(hid, device string) string {
	n.t.Helper()
	if _, _, code := n.as(hid, "lease", "--device", device, "--no-attach"); code != 0 {
		n.t.Fatalf("lease %s: exit %d", device, code)
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	return n.leases[len(n.leases)-1].ID
}

// live is the ids of the leases the node holds; renewed the ones renew moved.
func (n *scopedNode) live() []string { return n.ids(func(daemon.Lease) bool { return true }) }
func (n *scopedNode) renewed() []string {
	return n.ids(func(l daemon.Lease) bool { return l.TTLSec == 1234 })
}
func (n *scopedNode) ids(keep func(daemon.Lease) bool) []string {
	n.mu.Lock()
	defer n.mu.Unlock()
	out := []string{}
	for _, l := range n.leases {
		if keep(l) {
			out = append(out, l.ID)
		}
	}
	return out
}

func (n *scopedNode) lastQuery() url.Values {
	n.mu.Lock()
	defer n.mu.Unlock()
	if len(n.queries) == 0 {
		return nil
	}
	return n.queries[len(n.queries)-1]
}

func (n *scopedNode) onFile() []string {
	out := []string{}
	for _, r := range leasesFor(n.url) {
		out = append(out, r.ID)
	}
	slices.Sort(out)
	return out
}

func want(t *testing.T, what string, got []string, ids ...string) {
	t.Helper()
	if !slices.Equal(got, append([]string{}, ids...)) {
		t.Errorf("%s: %v, want %v", what, got, ids)
	}
}

func TestRenewLeaseByID(t *testing.T) {
	n := newScopedNode(t)
	mine := n.take(hidA, "d1")
	off := n.elsewhere("d2", hidA)
	other := n.elsewhere("d3", hidB)
	// Off file: renewed and printed, and not put on file.
	if out, _, code := n.as(hidA, "renew", "--lease", off); code != 0 || !strings.Contains(out, "d2@scratch renewed: lease "+off) {
		t.Errorf("off file: %d %q", code, out)
	}
	want(t, "on file", n.onFile(), mine)
	// On file: its record gets the new end. --json is one lease.
	out, _, code := n.as(hidA, "renew", "--lease", mine, "--json")
	var res daemon.LeaseResult
	if err := json.Unmarshal([]byte(out), &res); code != 0 || err != nil || res.Lease.ID != mine {
		t.Errorf("--json: %d %v %q", code, err, out)
	}
	if r := findLease(n.url, "d1@scratch"); r == nil || r.TTLSec != 1234 || r.HolderID != hidA {
		t.Errorf("record: %+v", r)
	}
	want(t, "renewed", n.renewed(), mine, off)
	if _, errOut, code := n.as(hidA, "renew", "--lease", other); code == 0 || !strings.Contains(errOut, "FORBIDDEN") {
		t.Errorf("another session's: %d %q", code, errOut)
	}
	if _, errOut, code := n.as(hidA, "renew", "--lease", "gone"); code != 5 || !strings.Contains(errOut, "LEASE_EXPIRED") {
		t.Errorf("unknown: %d %q", code, errOut)
	}
	if _, errOut, code := n.as(hidA, "renew", "--lease", mine, "--device", "d1"); code != 2 || !strings.Contains(errOut, "one of --device ID or --lease ID") {
		t.Errorf("both flags: %d %q", code, errOut)
	}
	if n.lastQuery() != nil {
		t.Errorf("--lease listed the leases: %v", n.queries)
	}
}

// --device finds the session's lease on the hub from a home that has no
// record of it, acts once on one that is in both, and leaves another
// session's alone.
func TestDeviceLeasesUniteHubAndFile(t *testing.T) {
	n := newScopedNode(t)
	both := n.take(hidA, "d1")
	off := n.elsewhere("d2", hidA)
	other := n.elsewhere("d3", hidB)
	for _, d := range []string{"d1", "d2"} {
		if out, _, code := n.as(hidA, "renew", "--device", d); code != 0 || strings.Count(out, "renewed") != 1 {
			t.Errorf("renew %s: %d %q", d, code, out)
		}
	}
	want(t, "renewed", n.renewed(), both, off)
	if q := n.lastQuery(); q.Get("mine") != "1" || q.Get("device") != "d2@scratch" || q.Get("holder") != defaultHolder() {
		t.Errorf("query: %v", q)
	}
	if out, errOut, code := n.as(hidA, "renew", "--device", "d3"); code != 5 || !strings.Contains(errOut, "LEASE_REQUIRED") {
		t.Errorf("another session's: %d %q%q", code, out, errOut)
	}
	if out, _, code := n.as(hidA, "release", "--device", "d3"); code != 0 || !strings.Contains(out, "No lease on file to release.") {
		t.Errorf("release another session's: %d %q", code, out)
	}
	for _, d := range []string{"d1", "d2"} {
		if out, _, code := n.as(hidA, "release", "--device", d); code != 0 || strings.Count(out, "released") != 1 {
			t.Errorf("release %s: %d %q", d, code, out)
		}
	}
	want(t, "live", n.live(), other)
	want(t, "on file", n.onFile())
	for _, h := range n.holders {
		if h != hidA {
			t.Fatalf("a request without the holder id: %v", n.holders)
		}
	}
}

// Two agents share one home. Each acts only on its own leases, and the
// other's records stay on file.
func TestHolderSessionsShareAHome(t *testing.T) {
	n := newScopedNode(t)
	a := n.take(hidA, "d1")
	b := n.take(hidB, "d2")
	if r := findLease(n.url, "d2@scratch"); r == nil || r.HolderID != hidB {
		t.Fatalf("record: %+v", r)
	}
	if out, _, code := n.as(hidA, "renew"); code != 0 || strings.Contains(out, b) {
		t.Errorf("renew: %d %q", code, out)
	}
	want(t, "renewed", n.renewed(), a)
	// B's record does not stand in for a lease of A's.
	if out, _, code := n.as(hidA, "lease", "--device", "d2", "--no-attach", "--json"); code != 0 || strings.Contains(out, `"`+b+`"`) {
		t.Errorf("lease on B's device printed B's lease: %d %q", code, out)
	}
	if _, _, code := n.as(hidA, "release", "--all"); code != 0 {
		t.Errorf("release --all: %d", code)
	}
	want(t, "live", n.live(), b)
	// Under no session the file alone counts: B's lease is refused and
	// reported, the rest are done, and the refusal is the exit code.
	mine := n.take("", "d3")
	n.elsewhere("d4", "")
	listings := len(n.queries)
	recordLease(n.url, daemon.Lease{ID: b, Device: "d2@scratch", HolderID: hidB, StartsAt: time.Now().UTC().Format(time.RFC3339)})
	for _, args := range [][]string{{"renew"}, {"release", "--all"}} {
		out, errOut, code := n.as("", args...)
		if code != 2 || !strings.Contains(errOut, "d2@scratch skipped: lease "+b) || !strings.Contains(errOut, `"FORBIDDEN"`) || !strings.Contains(out, mine) {
			t.Errorf("%v: %d %q %q", args, code, out, errOut)
		}
	}
	// renew asks for no listing, and --all for the one that tells the key's
	// own leases on file from another key's.
	if len(n.queries) != listings+1 {
		t.Errorf("--all and renew under no session asked the hub: %v", n.queries[listings:])
	}
	want(t, "live", n.live(), b, "L5@scratch")
	want(t, "on file", n.onFile(), b)
}

// Under no session, `release --device` passes over the lease another session
// holds on the device, says so, and still ends the caller's own there,
// whichever comes first on file.
func TestReleaseDevicePassesOverAnotherSessions(t *testing.T) {
	n := newScopedNode(t)
	b := n.take(hidB, "d1")
	if _, _, code := n.as("", "reserve", "--device", "d1", "--start-at", "1h"); code != 0 {
		t.Fatalf("reserve: %d", code)
	}
	mine := n.live()[1]
	if recs := leasesFor(n.url); len(recs) != 2 || recs[0].ID != b {
		t.Fatalf("on file: %+v", recs)
	}
	out, errOut, code := n.as("", "release", "--device", "d1")
	if code != 2 || !strings.Contains(out, "reservation cancelled (lease "+mine+")") || !strings.Contains(errOut, "d1@scratch skipped: lease "+b) || !strings.Contains(errOut, `"FORBIDDEN"`) {
		t.Errorf("%d %q %q", code, out, errOut)
	}
	want(t, "live", n.live(), b)
	want(t, "on file", n.onFile(), b)
	// One lease asked for by its id is the whole command.
	if _, errOut, code := n.as("", "release", "--lease", b); code != 2 || strings.Contains(errOut, "skipped") {
		t.Errorf("--lease: %d %q", code, errOut)
	}
}

// A key with testDevices.manage may end any lease, so the hub refuses it
// none: under no session, --all and --device still leave another session's
// alone, and only --lease ends one.
func TestManagerReleasePassesOverAnotherSessions(t *testing.T) {
	n := newScopedNode(t)
	n.manager = true
	b := n.take(hidB, "d1")
	mine := n.take("", "d2")
	for _, args := range [][]string{{"release", "--device", "d1"}, {"release", "--all"}} {
		out, errOut, code := n.as("", args...)
		if code != 2 || strings.Contains(out, b) || !strings.Contains(errOut, "d1@scratch skipped: lease "+b+" is held under holder "+hidB) || !strings.Contains(errOut, `"FORBIDDEN"`) {
			t.Errorf("%v: %d %q %q", args, code, out, errOut)
		}
	}
	want(t, "asked to end", n.ended, mine)
	want(t, "live", n.live(), b)
	want(t, "on file", n.onFile(), b)
	if out, errOut, code := n.as("", "release", "--lease", b); code != 0 || !strings.Contains(out, b) {
		t.Errorf("--lease: %d %q %q", code, out, errOut)
	}
	want(t, "live", n.live())
	// One that ended with its session leaves the file, and is no refusal.
	recordLease(n.url, daemon.Lease{ID: "gone", Device: "d3@scratch", HolderID: hidB})
	if out, errOut, code := n.as("", "release", "--all"); code != 0 || !strings.Contains(out, "No lease on file") {
		t.Errorf("an ended one: %d %q %q", code, out, errOut)
	}
	want(t, "on file", n.onFile())
}

// Two API keys use one home, whose leases.json does not tell their leases
// apart. The hub would let the manager's end any: --all and --device leave the
// other key's alone, also one taken under no session, a reservation and an
// emulator's, and only --lease ends one.
func TestManagerReleasePassesOverAnotherKeys(t *testing.T) {
	for _, hid := range []string{"", hidA} {
		n := newScopedNode(t)
		theirs := []string{n.take("", "d1"), n.take("", "emulator-5554")}
		if _, _, code := n.as("", "reserve", "--device", "d2", "--start-at", "1h"); code != 0 {
			t.Fatalf("reserve: %d", code)
		}
		theirs = append(theirs, n.live()[2])
		n.sub, n.manager = "key:1", true
		unscoped, own := n.take("", "d3"), n.take(hid, "d4")
		// The same AVD's serial and name are on file, as its lease has them.
		updateLeases(func(recs []leaseRecord) []leaseRecord {
			for i := range recs {
				if recs[i].ID == theirs[1] {
					recs[i].RequestedDevice = "avd:pixel"
				}
			}
			return recs
		})
		for _, tc := range []struct {
			args []string
			skip []string
		}{
			{[]string{"--device", "d1"}, theirs[:1]},
			{[]string{"--device", "emulator-5554"}, theirs[1:2]},
			{[]string{"--device", "avd:pixel"}, theirs[1:2]},
			{[]string{"--device", "d2"}, theirs[2:]},
			{[]string{"--all"}, theirs},
		} {
			out, errOut, code := n.as(hid, append([]string{"release"}, tc.args...)...)
			if code != 2 || strings.Count(errOut, " skipped: ") != len(tc.skip) || !strings.Contains(errOut, `"FORBIDDEN"`) {
				t.Errorf("under %q, %v: %d %q %q", hid, tc.args, code, out, errOut)
			}
			for _, id := range tc.skip {
				if strings.Contains(out, id) || !strings.Contains(errOut, "skipped: lease "+id+" is held by key:7") {
					t.Errorf("under %q, %v: lease %s: %q %q", hid, tc.args, id, out, errOut)
				}
			}
		}
		slices.Sort(n.ended)
		want(t, "asked to end", n.ended, unscoped, own)
		want(t, "live", n.live(), theirs...)
		want(t, "on file", n.onFile(), theirs...)
		if out, errOut, code := n.as(hid, "release", "--lease", theirs[0]); code != 0 || !strings.Contains(out, theirs[0]) {
			t.Errorf("--lease: %d %q %q", code, out, errOut)
		}
		// One that has ended counts as released, whosever it was.
		n.mu.Lock()
		n.leases = nil
		n.mu.Unlock()
		if out, errOut, code := n.as(hid, "release", "--all"); code != 0 || strings.Count(out, theirs[1]) != 1 {
			t.Errorf("ended ones: %d %q %q", code, out, errOut)
		}
		want(t, "on file", n.onFile())
	}
}

// Where nothing says whose the leases on file are, release ends them as it
// always has, and warns; one that a silent hub holds waits for a retry.
func TestReleaseWhoseLeaseCannotBeTold(t *testing.T) {
	n := newScopedNode(t)
	n.manager = true
	for what, unsure := range map[string]*bool{"cannot be told": &n.old, "may not list leases": &n.noList} {
		id := n.take("", "d1")
		*unsure = true
		if out, errOut, code := n.as("", "release", "--all", "--json"); code != 0 || !strings.Contains(out, id) || !strings.Contains(errOut, "warning: ") || !strings.Contains(errOut, what) {
			t.Errorf("%s: %d %q %q", what, code, out, errOut)
		}
		*unsure = false
	}
	// A hub that is no Mason node names holders by their own text.
	n.sub = "ann@mac"
	id := n.take("", "d2")
	listings := len(n.queries)
	if _, errOut, code := n.as("", "release", "--all"); code != 0 || strings.Contains(errOut, "warning") || len(n.queries) != listings {
		t.Errorf("a plain hub: %d %q, %d listings", code, errOut, len(n.queries)-listings)
	}
	// There a lease under another text is released too, and one whose record
	// on file names no holder.
	n.sub = "ci 7"
	id2 := n.elsewhere("d2", "")
	n.sub = "ann@mac"
	recordLease(n.url, daemon.Lease{ID: id2, Device: "d2@scratch"})
	if out, errOut, code := n.as("", "release", "--all"); code != 0 || !strings.Contains(out, id2) {
		t.Errorf("a plain hub's, with no holder on file: %d %q %q", code, out, errOut)
	}
	want(t, "asked to end", n.ended, "L1@scratch", "L2@scratch", id, id2)

	n.sub = "key:7"
	theirs := n.take("", "d3")
	n.sub, n.ended = "key:1", nil
	kept := func(what string, code int, says string) {
		t.Helper()
		if out, errOut, got := n.as("", "release", "--all"); got != code || strings.Contains(out, theirs) || !strings.Contains(errOut, says) {
			t.Errorf("%s: %d %q %q", what, got, out, errOut)
		}
		want(t, what+": asked to end", n.ended)
		want(t, what+": on file", n.onFile(), theirs)
	}
	n.unreachable = []daemon.UnreachablePeer{{Hub: "scratch", Error: "no answer"}}
	kept("its hub did not answer the listing", 3, "whose lease "+theirs+" is cannot be told")
	// An emulator that is not running: its lease has no device.
	n.leases[0].Device = ""
	kept("its hub did not answer, and it has no device", 3, "whose lease "+theirs+" is cannot be told")
	n.unreachable, n.lost = nil, true
	kept("the lease cannot be read", 3, "hub scratch is away")
	n.lost, n.broken = false, true
	kept("the listing failed", 4, "the listing failed")
}

// A key that may take leases and not list them renews and releases, under a
// session, the ones on file: the session's and those taken under none. It is
// told once that it sees no others.
func TestLeaseOnlyKeyUnderASession(t *testing.T) {
	n := newScopedNode(t)
	mine, unscoped, emulator, other := n.take(hidA, "d1"), n.take("", "d2"), n.take(hidA, "emulator-5554"), n.take(hidB, "d3")
	n.noList = true
	run := func(did []string, args ...string) {
		t.Helper()
		before := len(n.queries)
		out, errOut, code := n.as(hidA, args...)
		if code != 0 || strings.Count(errOut, "may not list leases") != 1 || len(n.queries) != before+1 {
			t.Errorf("%v: %d %q %q, %d listings", args, code, out, errOut, len(n.queries)-before)
		}
		for _, id := range []string{mine, unscoped, emulator, other} {
			if strings.Contains(out, id) != slices.Contains(did, id) {
				t.Errorf("%v: lease %s: %q", args, id, out)
			}
		}
	}
	run([]string{emulator}, "renew", "--device", "emulator-5554")
	want(t, "renewed", n.renewed(), emulator)
	run([]string{mine, unscoped, emulator}, "renew")
	want(t, "renewed", n.renewed(), mine, unscoped, emulator)
	run([]string{emulator}, "release", "--device", "emulator-5554")
	want(t, "live", n.live(), mine, unscoped, other)
	run([]string{mine, unscoped}, "release", "--all")
	want(t, "live", n.live(), other)
	want(t, "on file", n.onFile(), other)
}

// The hub has listed the session's leases, and then fails the listing that
// tells whose the ones under no session are: the session's are released, the
// others wait for a retry, and the command ends with the error.
func TestReleaseWhenOnlyTheSecondListingFails(t *testing.T) {
	for _, args := range [][]string{{"release", "--all"}, {"release", "--device", "d1"}} {
		n := newScopedNode(t)
		mine := n.take(hidA, "d1")
		if _, _, code := n.as("", "reserve", "--device", "d1", "--start-at", "1h"); code != 0 {
			t.Fatalf("reserve: %d", code)
		}
		unsure := n.live()[1]
		n.brokenUnscoped = true
		out, errOut, code := n.as(hidA, args...)
		if code != 4 || !strings.Contains(out, "released (lease "+mine+")") || !strings.Contains(errOut, "skipped: whose lease "+unsure+" is cannot be told: the listing failed") || !strings.Contains(errOut, `"INTERNAL"`) {
			t.Errorf("%v: %d %q %q", args, code, out, errOut)
		}
		want(t, "asked to end", n.ended, mine)
		want(t, "on file", n.onFile(), unsure)
		n.brokenUnscoped = false
		if out, errOut, code := n.as(hidA, args...); code != 0 || !strings.Contains(out, unsure) {
			t.Errorf("%v again: %d %q %q", args, code, out, errOut)
		}
	}
}

// A node from before holder sessions drops the header: the lease it grants is
// under none, and the command says so. Under no session there is no warning.
func TestLeaseWarnsOfANodeWithoutSessions(t *testing.T) {
	n := newScopedNode(t)
	for _, tc := range []struct {
		hid      string
		unscoped bool
		warns    bool
	}{{hidA, true, true}, {hidA, false, false}, {"", true, false}} {
		n.unscoped = tc.unscoped
		_, errOut, code := n.as(tc.hid, "lease", "--device", fmt.Sprintf("w%d", len(n.leases)), "--no-attach")
		if code != 0 || strings.Contains(errOut, "was taken under no holder session") != tc.warns {
			t.Errorf("%+v: %d %q", tc, code, errOut)
		}
	}
}

// `lease` never answers with a lease another session took from the same
// home, also when it runs under none: that lease is of no use to it.
func TestLeaseUnderNoSessionTakesItsOwn(t *testing.T) {
	n := newScopedNode(t)
	for _, device := range []string{"d1", "emulator-5554"} {
		b := n.take(hidB, device)
		out, errOut, code := n.as("", "lease", "--device", device, "--no-attach", "--json")
		var res daemon.LeaseResult
		if err := json.Unmarshal([]byte(out), &res); code != 0 || err != nil || res.Lease.ID == b || res.Lease.HolderID != "" {
			t.Errorf("%s: %d %v %q %q", device, code, err, out, errOut)
		}
		// Its own on file still stands in for a new one, under a session too.
		for _, hid := range []string{"", hidA} {
			if again, _, code := n.as(hid, "lease", "--device", device, "--no-attach", "--json"); code != 0 || !strings.Contains(again, `"`+res.Lease.ID+`"`) {
				t.Errorf("%s again under %q: %d %q", device, hid, code, again)
			}
		}
	}
}

// A reservation has no holder id: the session that made it cancels it and
// renews the lease it starts, from the record on file.
func TestReservationsUnderAHolderSession(t *testing.T) {
	n := newScopedNode(t)
	for _, args := range [][]string{{"release", "--device", "d1"}, {"release", "--all"}} {
		if _, _, code := n.as(hidA, "reserve", "--device", "d1", "--start-at", "1h"); code != 0 {
			t.Fatalf("reserve: %d", code)
		}
		if out, _, code := n.as(hidA, args...); code != 0 || !strings.Contains(out, "reservation cancelled") {
			t.Errorf("%v: %d %q", args, code, out)
		}
		want(t, "live", n.live())
	}
	n.mu.Lock()
	started := n.grant("d1", "", time.Now())
	n.mu.Unlock()
	recordLease(n.url, started)
	if out, _, code := n.as(hidA, "renew"); code != 0 || !strings.Contains(out, started.ID) {
		t.Errorf("renew: %d %q", code, out)
	}
	want(t, "renewed", n.renewed(), started.ID)
}

// A session's lease on file that the hub no longer lists has ended, unless
// the hub could not ask every peer.
func TestSessionLeaseTheHubDoesNotList(t *testing.T) {
	n := newScopedNode(t)
	recordLease(n.url, daemon.Lease{ID: "gone", Device: "d1@scratch", HolderID: hidA})
	if out, _, code := n.as(hidA, "release", "--all"); code != 0 || !strings.Contains(out, "No lease on file") {
		t.Errorf("ended: %d %q", code, out)
	}
	if _, errOut, code := n.as(hidA, "renew"); code != 5 || !strings.Contains(errOut, "LEASE_REQUIRED") {
		t.Errorf("renew: %d %q", code, errOut)
	}
	n.unreachable = []daemon.UnreachablePeer{{Hub: "bravo"}}
	if _, errOut, code := n.as(hidA, "renew"); code != 3 || !strings.Contains(errOut, "d1@scratch not renewed: lease gone has ended") {
		t.Errorf("with a peer away: %d %q", code, errOut)
	}
	want(t, "on file", n.onFile())
}

// A listing that lacks a hub's leases is never the whole answer: what it has
// is done, the hub is named, and the command does not succeed.
func TestListingThatLacksAHub(t *testing.T) {
	n := newScopedNode(t)
	n.unreachable = []daemon.UnreachablePeer{{Hub: "bravo", Error: "no answer within 2s"}}
	refused := func(did string, done []string, args ...string) {
		t.Helper()
		out, errOut, code := n.as(hidA, args...)
		_, body, _ := strings.Cut(errOut, "{")
		var res struct {
			Error struct {
				Code    string
				Details map[string][]string
			}
		}
		if err := json.Unmarshal([]byte("{"+body), &res); err != nil {
			t.Fatalf("%v: %v %q", args, err, errOut)
		}
		if code != 3 || !strings.Contains(errOut, "unreachable: hub bravo (no answer within 2s)") || strings.Contains(out, "No lease") || res.Error.Code != "PEER_UNAVAILABLE" ||
			!slices.Equal(res.Error.Details[did], done) || !slices.Equal(res.Error.Details["unreachable"], []string{"bravo"}) {
			t.Errorf("%v: %d %q %q", args, code, out, errOut)
		}
	}
	refused("released", []string{}, "release", "--all")
	refused("released", []string{}, "release", "--device", "d7")
	refused("released", []string{}, "release", "--device", "emulator-5554@bravo")
	refused("renewed", []string{}, "renew")
	refused("renewed", []string{}, "renew", "--device", "d7")
	// An emulator of a hub that answered is on no other.
	if out, errOut, code := n.as(hidA, "release", "--device", "emulator-5554@scratch"); code != 0 || !strings.Contains(out, "No lease on file") {
		t.Errorf("another hub's emulator: %d %q %q", code, out, errOut)
	}
	mine := n.elsewhere("d1", hidA)
	refused("renewed", []string{mine}, "renew")
	want(t, "renewed", n.renewed(), mine)
	if out, errOut, code := n.as(hidA, "renew", "--device", "d1"); code != 0 || !strings.Contains(out, mine) {
		t.Errorf("a lease that was found: %d %q %q", code, out, errOut)
	}
	refused("released", []string{mine}, "release", "--all")
	want(t, "live", n.live())
	// Another holder's lease among them is the error; the hub is named too.
	b := n.elsewhere("d2", hidB)
	n.extra = []daemon.Lease{{ID: b, Device: "d2@scratch", HolderID: hidB}}
	for _, args := range [][]string{{"renew"}, {"release", "--all"}} {
		if _, errOut, code := n.as(hidA, args...); code != 2 || !strings.Contains(errOut, "unreachable: hub bravo") || !strings.Contains(errOut, `"FORBIDDEN"`) {
			t.Errorf("%v: %d %q", args, code, errOut)
		}
	}
	// Under no session the file is the whole answer.
	if out, _, code := n.as("", "release", "--all"); code != 0 || !strings.Contains(out, "No lease on file") {
		t.Errorf("under none: %d %q", code, out)
	}
}

// A hub that predates mine=1 lists every client's leases: only the file is
// used. From a marked answer, --device still takes that device's alone.
func TestListingThatIsNotFiltered(t *testing.T) {
	n := newScopedNode(t)
	n.old = true
	for _, hid := range []string{"", hidA} {
		_, d2 := n.take(hid, "d1"), n.take(hid, "d2")
		b1, b2 := n.elsewhere("d1", ""), n.elsewhere("d5", "")
		if out, _, code := n.as(hid, "release", "--device", "d1"); code != 0 || strings.Count(out, "released") != 1 {
			t.Errorf("release --device: %d %q", code, out)
		}
		want(t, "live", n.live(), d2, b1, b2)
		if _, _, code := n.as(hid, "release", "--all"); code != 0 {
			t.Errorf("release --all: %d", code)
		}
		want(t, "live", n.live(), b1, b2)
		n.mu.Lock()
		n.leases = nil
		n.mu.Unlock()
	}
	n.old = false
	d9 := n.elsewhere("d9", hidA)
	n.extra = []daemon.Lease{{ID: d9, Device: "d9@scratch", Holder: "key:7", HolderID: hidA}}
	if out, _, code := n.as(hidA, "release", "--device", "d1"); code != 0 || !strings.Contains(out, "No lease on file") {
		t.Errorf("another device's lease: %d %q", code, out)
	}
	want(t, "live", n.live(), d9)
}

func TestLeaseListingHolderAndErrors(t *testing.T) {
	n := newScopedNode(t)
	for _, args := range [][]string{{"renew", "--device", "d1", "--holder", "ci 7"}, {"release", "--device", "d1", "--holder", "ci 7"}} {
		n.as("", args...)
		if q := n.lastQuery(); q.Get("holder") != "ci 7" {
			t.Errorf("%v asked %v", args, q)
		}
	}
	// Only a principal under no session finds the key's other unscoped leases.
	unscoped := n.elsewhere("d1", "")
	if out, _, code := n.as("", "release", "--device", "d1"); code != 0 || !strings.Contains(out, unscoped) {
		t.Errorf("an unscoped lease of the key: %d %q", code, out)
	}
	// An emulator is matched here, since its serial moves.
	emu := n.elsewhere("emulator-5554", hidA)
	if out, _, code := n.as(hidA, "renew", "--device", "emulator-5554"); code != 0 || !strings.Contains(out, emu) || n.lastQuery().Has("device") {
		t.Errorf("emulator: %d %q %v", code, out, n.lastQuery())
	}
	if _, errOut, code := n.as(hidA, "renew", "--device", "emulator-5556"); code != 5 || !strings.Contains(errOut, "LEASE_REQUIRED") {
		t.Errorf("another emulator: %d %q", code, errOut)
	}
	n.broken = true
	for _, args := range [][]string{{"renew"}, {"renew", "--device", "d1"}, {"release", "--all"}, {"release", "--device", "emulator-5554"}} {
		if _, errOut, code := n.as(hidA, args...); code == 0 || !strings.Contains(errOut, "the listing failed") {
			t.Errorf("%v: %d %q", args, code, errOut)
		}
	}
	// A malformed MASON_HOLDER stops the command before any request.
	asked := len(n.holders)
	currentHolder = func(string, string) (string, error) {
		return "", daemon.Errorf(daemon.CodeUsage, "MASON_HOLDER is malformed")
	}
	if _, errOut, code := runApp(t, n.app, "renew", "--target", "scratch"); code != 2 || !strings.Contains(errOut, "MASON_HOLDER") || len(n.holders) != asked {
		t.Errorf("malformed: %d %q", code, errOut)
	}
}

// Records written before the field, and by it.
func TestLeaseRecordHolderID(t *testing.T) {
	t.Setenv(daemon.EnvHome, t.TempDir())
	recordLease("h", daemon.Lease{ID: "l1", Device: "d1", HolderID: hidA})
	recordLease("h", daemon.Lease{ID: "l2", Device: "d2"})
	refreshLease("h", daemon.Lease{ID: "l1", Device: "d1", TTLSec: 5})
	if r := findLease("h", "d1"); r.HolderID != hidA || r.TTLSec != 5 {
		t.Errorf("%+v", r)
	}
	// The JavaScript client's updates are stamped the same way.
	for _, u := range []leaseFileUpdate{
		{Hub: "h", Lease: daemon.Lease{ID: "l3", Device: "d3", HolderID: hidB}, ReplaceStarted: true},
		{Hub: "h", Lease: daemon.Lease{ID: "l3", Device: "d3", HolderID: hidB, TTLSec: 9}},
	} {
		in, err := json.Marshal(u)
		if err != nil {
			t.Fatal(err)
		}
		app := &cli.App{Commands: []*cli.Command{leaseFileCommand}, Reader: bytes.NewReader(in), Writer: io.Discard}
		if err := app.Run([]string{"maestro-d", "lease-file-update"}); err != nil {
			t.Fatal(err)
		}
	}
	if r := findLease("h", "d3"); r.HolderID != hidB || r.TTLSec != 9 {
		t.Errorf("lease-file-update: %+v", r)
	}
	data, err := os.ReadFile(filepath.Join(daemon.Home(), "leases.json"))
	if err != nil || strings.Count(string(data), "holderId") != 2 {
		t.Errorf("%v %s", err, data)
	}
}

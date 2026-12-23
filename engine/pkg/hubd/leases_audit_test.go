package hubd

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// captureSink keeps every record it is given, numbered as a spool would.
type captureSink struct {
	mu   sync.Mutex
	recs []audit.Record
}

func (c *captureSink) Append(rec *audit.Record) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	rec.Seq = uint64(len(c.recs) + 1)
	rec.ID = fmt.Sprintf("test:%d", rec.Seq)
	c.recs = append(c.recs, *rec)
	return nil
}

// leases returns the lease records, in order.
func (c *captureSink) leases() []audit.Record {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []audit.Record
	for _, r := range c.recs {
		if r.Kind == audit.KindLease {
			out = append(out, r)
		}
	}
	return out
}

// since returns the lease records after the first n.
func (c *captureSink) since(n int) []audit.Record {
	return c.leases()[n:]
}

// of returns the lease records of lease id (local), as name:result.
func (c *captureSink) of(id string) []string {
	var out []string
	for _, r := range c.leases() {
		if r.LeaseID == id+"@hubtest" {
			out = append(out, r.Name+":"+string(r.Result))
		}
	}
	return out
}

// waitRecords waits until the sink holds n lease records.
func (c *captureSink) waitRecords(t *testing.T, n int) []audit.Record {
	t.Helper()
	waitFor(t, func() bool { return len(c.leases()) >= n })
	return c.leases()
}

// auditHubEnv is a hubEnv whose records go to the returned sink.
func auditHubEnv(t *testing.T, cfg daemon.Config) (*hubEnv, *captureSink) {
	t.Helper()
	sink := &captureSink{}
	cfg.Audit = sink
	return newHubEnv(t, cfg), sink
}

// labelledPrincipal is testPrincipal with a client label and address:
// "p|<sub>|<perms>#<label>".
func labelledPrincipal(key []byte, node, header string, now time.Time) (*daemon.Principal, error) {
	signed, label, _ := strings.Cut(header, "#")
	p, err := testPrincipal(key, node, signed, now)
	if p != nil {
		p.Label, p.Addr = label, "192.0.2.7"
	}
	return p, err
}

// frontAs is a client of the front socket as sub with perms, labelled.
func (e *hubEnv) frontAs(sub, perms, label string) *daemon.Client {
	e.t.Helper()
	h := e.s.FrontHandler()
	hs := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set(daemon.HeaderPrincipal, "p|"+sub+"|"+perms+"#"+label)
		h.ServeHTTP(w, r)
	}))
	e.t.Cleanup(hs.Close)
	return daemon.NewHTTPClient(hs.URL, "", nil)
}

// wantRecord checks a lease record's fields.
func wantRecord(t *testing.T, r audit.Record, name string, result audit.Result, device, principal, label string) {
	t.Helper()
	if r.Kind != audit.KindLease || r.Name != name || r.Result != result || r.DeviceID != device+"@hubtest" || r.Principal != principal ||
		r.ClientLabel != label || r.Node != "hubtest" {
		t.Fatalf("record %+v, want %s %s on %s by %s labelled %q", r, name, result, device, principal, label)
	}
}

// A principal's lease: the holder's acquire, renew and release and an
// expiry carry the lease's label; a gate refusal, another principal's
// refused renew or release and a manager's release carry that request's
// own (1.harness-review.7); the daemon's records under the lease carry its
// id.
func TestLeaseAudit_PrincipalLeaseLifecycle(t *testing.T) {
	env, sink := auditHubEnv(t, daemon.Config{PrincipalKey: []byte("k"), VerifyPrincipal: labelledPrincipal})
	ctx := t.Context()
	k7, k8, k9 := env.frontAs("key:7", permsUse, "cli-7"), env.frontAs("key:8", permsUse, "cli-8"), env.frontAs("key:9", permsManage, "cli-9")

	l := env.lease(k7, daemon.LeaseRequest{Device: "mock-1", Holder: "ci run 42", Attach: &daemon.AttachConfig{Platform: "mock"}, TTLSec: 60}).Lease
	recs := sink.leases()
	if len(recs) != 1 {
		t.Fatalf("records %+v", recs)
	}
	wantRecord(t, recs[0], audit.LeaseAcquire, audit.ResultOK, "mock-1", "key:7", "ci run 42")
	if recs[0].LeaseID != l.ID+"@hubtest" || recs[0].ClientAddress != "192.0.2.7" || recs[0].Seq != 1 || recs[0].ID != "test:1" {
		t.Fatalf("acquire %+v", recs[0])
	}
	// A command under the lease carries the lease id and its own label.
	k7.SetLease("mock-1", l.ID)
	if _, err := k7.Command(ctx, "mock-1", "tapOn", "x", true); err != nil {
		t.Fatal(err)
	}
	sink.mu.Lock()
	var cmd *audit.Record
	for i := range sink.recs {
		if sink.recs[i].Kind == audit.KindCommand {
			cmd = &sink.recs[i]
		}
	}
	sink.mu.Unlock()
	if cmd == nil || cmd.LeaseID != l.ID+"@hubtest" || cmd.ClientLabel != "cli-7" || cmd.Principal != "key:7" {
		t.Fatalf("command record %+v", cmd)
	}
	if _, err := k7.RenewLease(ctx, l.ID, 120); err != nil {
		t.Fatal(err)
	}
	wantRecord(t, sink.since(1)[0], audit.LeaseRenew, audit.ResultOK, "mock-1", "key:7", "ci run 42")
	// A renew over the maximum fails.
	if _, err := k7.RenewLease(ctx, l.ID, 9*3600); err == nil {
		t.Fatal("renewed over the maximum")
	}
	wantRecord(t, sink.since(2)[0], audit.LeaseRenew, audit.ResultFailed, "mock-1", "key:7", "ci run 42")

	// Another principal is refused: the gate's refusal, its renew and its
	// release have its own label; the gate's refusal has the route.
	k8.SetLease("mock-1", l.ID)
	wantHeldBy(t, errOnly(k8.Command(ctx, "mock-1", "tapOn", "x", true)), l.ID, "key:7")
	r := sink.since(3)[0]
	wantRecord(t, r, audit.LeaseRefused, audit.ResultRefused, "mock-1", "key:8", "cli-8")
	if route, _ := r.ArgsRedacted["route"].(string); !strings.Contains(route, "/v1/devices/{id}/commands/") || r.LeaseID != "" {
		t.Fatalf("refusal %+v", r)
	}
	wantHeldBy(t, errOnly(k8.RenewLease(ctx, l.ID, 60)), l.ID, "key:7")
	wantHeldBy(t, errOnly(k8.ReleaseLease(ctx, l.ID)), l.ID, "key:7")
	recs = sink.since(4)
	wantRecord(t, recs[0], audit.LeaseRenew, audit.ResultRefused, "mock-1", "key:8", "cli-8")
	wantRecord(t, recs[1], audit.LeaseRelease, audit.ResultRefused, "mock-1", "key:8", "cli-8")
	// No lease at all: LEASE_REQUIRED, refused.
	k9.SetLease("mock-1", "")
	wantErrCode(t, errOnly(k9.Command(ctx, "mock-1", "tapOn", "x", true)), daemon.CodeLeaseRequired)
	wantRecord(t, sink.since(6)[0], audit.LeaseRefused, audit.ResultRefused, "mock-1", "key:9", "cli-9")

	// The holder's release: one lease.release with the reason.
	if _, err := k7.ReleaseLease(ctx, l.ID); err != nil {
		t.Fatal(err)
	}
	recs = sink.waitRecords(t, 8)
	wantRecord(t, recs[7], audit.LeaseRelease, audit.ResultOK, "mock-1", "key:7", "ci run 42")
	if recs[7].ArgsRedacted["reason"] != endReleased {
		t.Fatalf("release %+v", recs[7])
	}

	// testDevices.manage ends another's lease: the manager is the
	// principal, with its own label.
	m := env.lease(k7, daemon.LeaseRequest{Device: "mock-1", Holder: "ci run 43"}).Lease
	if _, err := k9.ReleaseLease(ctx, m.ID); err != nil {
		t.Fatal(err)
	}
	recs = sink.waitRecords(t, 10)
	wantRecord(t, recs[9], audit.LeaseRelease, audit.ResultOK, "mock-1", "key:9", "cli-9")
	if recs[9].ClientAddress != "192.0.2.7" {
		t.Fatalf("manage release %+v", recs[9])
	}

	// An expiry: the holder is the principal, no address.
	x := env.lease(k7, daemon.LeaseRequest{Device: "mock-2", Holder: "short", TTLSec: 30}).Lease
	env.clock.advance(31 * time.Second)
	env.sweep()
	recs = sink.waitRecords(t, 12)
	wantRecord(t, recs[11], audit.LeaseExpire, audit.ResultOK, "mock-2", "key:7", "short")
	if recs[11].ArgsRedacted["reason"] != endExpired || recs[11].ClientAddress != "" {
		t.Fatalf("expiry %+v", recs[11])
	}
	for _, id := range []string{l.ID, m.ID, x.ID} {
		if got := sink.of(id); len(got) == 0 || !strings.HasSuffix(got[len(got)-1], ":ok") {
			t.Fatalf("lease %s records %v", id, got)
		}
	}
	if got := sink.of(x.ID); !slices.Equal(got, []string{"lease.acquire:ok", "lease.expire:ok"}) {
		t.Fatalf("expired lease records %v", got)
	}
}

// Reservations: reserve, the sweeper's start, a cancel, an overlap
// refused, and a reservation whose whole window passed before the sweeper
// could start it, which writes one lease.expire and nothing else.
func TestLeaseAudit_Reservations(t *testing.T) {
	env, sink := auditHubEnv(t, daemon.Config{})
	ctx := t.Context()
	a := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "mock-1", StartAt: env.at(10 * time.Second), TTLSec: 60, Holder: "alice"})
	recs := sink.leases()
	wantRecord(t, recs[0], audit.LeaseReserve, audit.ResultOK, "mock-1", "remote 192.0.2.20:40000", "")
	// An overlapping window on a listed device is refused, with it.
	if _, err := env.reserve(env.remote, daemon.ReservationRequest{Device: "mock-1", StartAt: env.at(20 * time.Second), TTLSec: 60}); err == nil {
		t.Fatal("an overlapping reservation was granted")
	}
	recs = sink.leases()
	wantRecord(t, recs[1], audit.LeaseReserve, audit.ResultRefused, "mock-1", "remote 192.0.2.20:40000", "")
	// An unlisted device and a selector no device fits write nothing.
	if _, err := env.reserve(env.remote, daemon.ReservationRequest{Device: "mock-9", StartAt: env.at(20 * time.Second)}); err == nil {
		t.Fatal("reserved an unlisted device")
	}
	if _, err := env.reserve(env.remote, daemon.ReservationRequest{Select: &daemon.LeaseSelector{Name: "Nope"}, StartAt: env.at(20 * time.Second)}); err == nil {
		t.Fatal("reserved a selector nothing matches")
	}
	if n := len(sink.leases()); n != 2 {
		t.Fatalf("records %+v", sink.leases())
	}
	// The sweeper starts it: lease.start as the holder.
	env.clock.advance(10 * time.Second)
	env.sweep()
	recs = sink.leases()
	wantRecord(t, recs[2], audit.LeaseStart, audit.ResultOK, "mock-1", "alice", "")
	// A cancel is its release.
	c := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "mock-2", StartAt: env.at(time.Hour), TTLSec: 60, Holder: "bob"})
	if _, err := env.remote.ReleaseLease(ctx, c.ID); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(sink.of(c.ID)) == 2 })
	if got := sink.of(c.ID); !slices.Equal(got, []string{"lease.reserve:ok", "lease.release:ok"}) {
		t.Fatalf("cancelled reservation %v", got)
	}
	// Missed: the whole window passes before any sweep.
	missed := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "mock-2", StartAt: env.at(time.Hour), TTLSec: 60, Holder: "carol"})
	env.clock.advance(2 * time.Hour)
	env.sweep()
	waitFor(t, func() bool { return len(sink.of(a.ID)) == 3 })
	got := sink.of(missed.ID)
	if !slices.Equal(got, []string{"lease.reserve:ok", "lease.expire:ok"}) {
		t.Fatalf("missed reservation %v", got)
	}
	for _, r := range sink.leases() {
		if r.LeaseID == missed.ID+"@hubtest" && r.Name == audit.LeaseExpire {
			wantRecord(t, r, audit.LeaseExpire, audit.ResultOK, "mock-2", "carol", "")
			if r.ArgsRedacted["reason"] != endExpired {
				t.Fatalf("missed %+v", r)
			}
		}
	}
	if got := sink.of(a.ID); !slices.Equal(got, []string{"lease.reserve:ok", "lease.start:ok", "lease.expire:ok"}) {
		t.Fatalf("started reservation %v", got)
	}
	// Each end once: another sweep adds nothing.
	n := len(sink.leases())
	env.sweep()
	if len(sink.leases()) != n {
		t.Fatalf("a second sweep recorded %+v", sink.since(n))
	}
}

// A restart: a restored active lease writes no lease.start, a restored
// reservation whose start passed writes one, a lease whose window ran out
// while the engine was down writes one lease.expire, and a second restart
// writes none; a restored lease's release and a restored reservation's
// cancel record their ends.
func TestLeaseAudit_Restart(t *testing.T) {
	env, sink := auditHubEnv(t, daemon.Config{})
	active := env.lease(env.local, daemon.LeaseRequest{Device: "mock-1", Holder: "alice"}).Lease
	later := env.mustReserve(env.local, daemon.ReservationRequest{Device: "mock-2", StartAt: env.at(time.Hour), TTLSec: 60, Holder: "bob"})
	soon := env.mustReserve(env.local, daemon.ReservationRequest{Device: "SIM-UP", StartAt: env.at(10 * time.Second), TTLSec: 600, Holder: "carol"})
	short := env.lease(env.local, daemon.LeaseRequest{Device: "SIM-DOWN", Holder: "dave", TTLSec: 30}).Lease
	saved := stateOnDisk(t, env.s.Server)
	if len(saved.Leases) != 4 {
		t.Fatalf("journal %+v", saved.Leases)
	}
	// A malformed entry and a duplicate of an expired one record nothing
	// more.
	bad := saved.Leases[0]
	bad.ID = ""
	saved.Leases = append(saved.Leases, bad)
	for _, r := range saved.Leases {
		if r.ID == short.ID {
			saved.Leases = append(saved.Leases, r)
		}
	}

	restart := func() *hubEnv {
		t.Helper()
		next := newHubEnv(t, daemon.Config{Audit: sink})
		next.clock.advance(40 * time.Second)
		return next
	}
	env2 := restart()
	before := len(sink.leases())
	loadRestartState(t, env2, saved)
	recs := sink.since(before)
	if len(recs) != 2 {
		t.Fatalf("restart records %+v", recs)
	}
	wantRecord(t, recs[0], audit.LeaseStart, audit.ResultOK, "SIM-UP", "carol", "")
	wantRecord(t, recs[1], audit.LeaseExpire, audit.ResultOK, "SIM-DOWN", "dave", "")
	if recs[0].LeaseID != soon.ID+"@hubtest" || recs[1].LeaseID != short.ID+"@hubtest" || recs[1].ArgsRedacted["reason"] != endExpired {
		t.Fatalf("restart records %+v", recs)
	}
	// A second restart from the journal the first wrote writes none.
	again := stateOnDisk(t, env2.s.Server)
	env3 := restart()
	before = len(sink.leases())
	loadRestartState(t, env3, again)
	if recs := sink.since(before); len(recs) != 0 {
		t.Fatalf("second restart records %+v", recs)
	}
	// Ends after the restart are recorded, once each.
	ctx := t.Context()
	if _, err := env3.local.ReleaseLease(ctx, active.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := env3.local.ReleaseLease(ctx, later.ID); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(sink.of(later.ID)) == 2 })
	if got := sink.of(active.ID); !slices.Equal(got, []string{"lease.acquire:ok", "lease.release:ok"}) {
		t.Fatalf("restored lease %v", got)
	}
	if got := sink.of(later.ID); !slices.Equal(got, []string{"lease.reserve:ok", "lease.release:ok"}) {
		t.Fatalf("restored reservation %v", got)
	}
	if got := sink.of(short.ID); !slices.Equal(got, []string{"lease.acquire:ok", "lease.expire:ok"}) {
		t.Fatalf("expired while down %v", got)
	}
}

// Selector tries (P16): the per-hub, per-pass bodies router.selectLease
// sends write a record only on the hub that grants; a direct acquire of a
// listed device in use is refused with it; an unlisted id writes nothing.
func TestLeaseAudit_SelectorTries(t *testing.T) {
	a, sinkA := auditHubEnv(t, daemon.Config{})
	b, sinkB := auditHubEnv(t, daemon.Config{})
	phone := daemon.DeviceInfo{ID: "PHONE-A", Platform: "android", Kind: "device", Name: "Lab Phone", State: "device", Ready: true}
	b.phones = []daemon.DeviceInfo{phone}
	ctx := t.Context()
	try := func(env *hubEnv, name string, boot bool) error {
		_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Name: name, Hub: "hubtest", Boot: boot}, TTLSec: 60})
		return err
	}
	// A matches nothing: its ready and boot passes write nothing.
	for _, boot := range []bool{false, true} {
		if err := try(a, "Lab Phone", boot); err == nil {
			t.Fatal("A granted a device it does not list")
		}
	}
	if err := try(b, "Lab Phone", false); err != nil {
		t.Fatal(err)
	}
	if recs := sinkA.leases(); len(recs) != 0 {
		t.Fatalf("A recorded %+v", recs)
	}
	recs := sinkB.leases()
	if len(recs) != 1 {
		t.Fatalf("B recorded %+v", recs)
	}
	wantRecord(t, recs[0], audit.LeaseAcquire, audit.ResultOK, "PHONE-A", "remote 192.0.2.20:40000", "")

	// Every match on A in use: its tries write nothing either.
	a.phones = []daemon.DeviceInfo{phone}
	a.lease(a.local, daemon.LeaseRequest{Device: "PHONE-A", Holder: "other"})
	n := len(sinkA.leases())
	for _, boot := range []bool{false, true} {
		wantErrCode(t, try(a, "Lab Phone", boot), daemon.CodeDeviceInUse)
	}
	// A selector neither can grant writes nothing on either.
	nB := len(sinkB.leases())
	for _, env := range []*hubEnv{a, b} {
		for _, boot := range []bool{false, true} {
			if err := try(env, "Nope", boot); err == nil {
				t.Fatal("granted a selector nothing matches")
			}
		}
	}
	if len(sinkA.leases()) != n || len(sinkB.leases()) != nB {
		t.Fatalf("selector tries recorded A %+v B %+v", sinkA.since(n), sinkB.since(nB))
	}
	// A direct acquire of the listed device in use is refused with it.
	_, err := a.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "PHONE-A", Holder: "late"})
	wantErrCode(t, err, daemon.CodeDeviceInUse)
	recs = sinkA.since(n)
	if len(recs) != 1 {
		t.Fatalf("refused acquire records %+v", recs)
	}
	wantRecord(t, recs[0], audit.LeaseAcquire, audit.ResultRefused, "PHONE-A", "remote 192.0.2.20:40000", "")
	if recs[0].LeaseID != "" || !strings.Contains(recs[0].Error, "leased by other") {
		t.Fatalf("refused acquire %+v", recs[0])
	}
	// An unlisted id writes nothing.
	_, err = a.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "mock-9"})
	wantErrCode(t, err, daemon.CodeDeviceNotFound)
	if len(sinkA.leases()) != n+1 {
		t.Fatalf("unlisted acquire recorded %+v", sinkA.since(n+1))
	}
}

// A replayed acquire writes no second record; an acquire whose commit or
// attach fails writes lease.acquire failed and no end record.
func TestLeaseAudit_ReplayAndFailedAcquire(t *testing.T) {
	env, sink := auditHubEnv(t, daemon.Config{})
	s := env.s.Server
	post := func(key, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodPost, "/v1/leases", strings.NewReader(body))
		r.Header.Set(daemon.HeaderRequestID, key)
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		return w
	}
	for i := range 2 {
		w := post("once", `{"device":"mock-1"}`)
		if w.Code != 200 || (i == 1) != (w.Header().Get(daemon.HeaderReplayed) == "true") {
			t.Fatal(i, w.Code, w.Body, w.Header())
		}
	}
	if recs := sink.leases(); len(recs) != 1 || recs[0].Name != audit.LeaseAcquire || recs[0].Result != audit.ResultOK {
		t.Fatalf("replayed acquire records %+v", recs)
	}
	// The commit fails: failed, and its end records nothing.
	fail := failLeaseWrites(s)
	if w := post("broken", `{"device":"mock-2"}`); w.Code != 500 {
		t.Fatal(w.Code, w.Body)
	}
	// A reservation without a request id reaches its commit, which fails.
	body := fmt.Sprintf(`{"device":"SIM-UP","startAt":%q,"clientTime":%q}`, env.at(time.Hour), env.at(0))
	r := httptest.NewRequest(http.MethodPost, "/v1/reservations", strings.NewReader(body))
	w := httptest.NewRecorder()
	s.Handler().ServeHTTP(w, r)
	if w.Code != 500 {
		t.Fatal(w.Code, w.Body)
	}
	fail.Store(false)
	recs := sink.leases()
	if len(recs) != 3 {
		t.Fatalf("failed commit records %+v", recs)
	}
	wantRecord(t, recs[1], audit.LeaseAcquire, audit.ResultFailed, "mock-2", "unix socket", "")
	if !strings.Contains(recs[1].Error, "journal unwritable") || recs[1].LeaseID == "" {
		t.Fatalf("failed commit %+v", recs[1])
	}
	wantRecord(t, recs[2], audit.LeaseReserve, audit.ResultFailed, "SIM-UP", "unix socket", "")
	// The attach fails: failed, and no end record.
	env.s.deps.NewDriver = func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
		return nil, daemon.DriverInfo{}, nil, errors.New("no driver")
	}
	if w := post("attach", `{"device":"mock-2","attach":{"platform":"mock"}}`); w.Code == 200 {
		t.Fatal(w.Code, w.Body)
	}
	recs = sink.leases()
	if len(recs) != 4 {
		t.Fatalf("failed attach records %+v", recs)
	}
	wantRecord(t, recs[3], audit.LeaseAcquire, audit.ResultFailed, "mock-2", "unix socket", "")
	// A while later still no end record of any.
	env.sweep()
	if recs := sink.leases(); len(recs) != 4 {
		t.Fatalf("records after the failures %+v", recs)
	}
}

// An end that came before the acquisition was recorded is recorded once it
// is; one whose acquisition was never recorded never is.
func TestLeaseAudit_EndBeforeTheGrantRecord(t *testing.T) {
	env, sink := auditHubEnv(t, daemon.Config{})
	s := env.s.Server
	e, de := s.leaseDevice(false, daemon.DeviceInfo{ID: "mock-1", Platform: "mock", Ready: true}, leaseOwner{holder: "alice"}, 60, claimNone)
	if de != nil {
		t.Fatal(de)
	}
	if err := s.endLease(e, endStopped); err != nil {
		t.Fatal(err)
	}
	if recs := sink.leases(); len(recs) != 0 {
		t.Fatalf("an unrecorded lease recorded its end %+v", recs)
	}
	s.recordGrant(audit.Origin{Principal: "unix socket"}, e, audit.LeaseAcquire)
	if got := sink.of(e.id); !slices.Equal(got, []string{"lease.acquire:ok", "lease.end:ok"}) {
		t.Fatalf("records %v", got)
	}
	// A recorder that keeps nothing records nothing, and marks nothing.
	plain := newHubEnv(t, daemon.Config{})
	p, de := plain.s.leaseDevice(false, daemon.DeviceInfo{ID: "mock-1", Platform: "mock", Ready: true}, leaseOwner{holder: "alice"}, 60, claimNone)
	if de != nil {
		t.Fatal(de)
	}
	plain.s.recordGrant(audit.Origin{}, p, audit.LeaseAcquire)
	plain.s.recordRefusedGrant(audit.Origin{}, "", "mock-1", audit.LeaseAcquire, daemon.Errorf(daemon.CodeDeviceInUse, "in use"))
	plain.s.recordJournalExpiry(leaseRecord{})
	if p.recorded {
		t.Fatal("a plain hub marked its lease recorded")
	}
}

// Ends by a device stop name the stopping request's principal; an end at
// device removal and at the hub's stop name the holder.
func TestLeaseAudit_StopRemovalAndHubStop(t *testing.T) {
	env, sink := auditHubEnv(t, daemon.Config{})
	ctx := t.Context()
	stopped := env.lease(env.local, daemon.LeaseRequest{Device: "mock-1", Holder: "alice"}).Lease
	if err := env.local.StopDevice(ctx, "mock-1", true); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(sink.of(stopped.ID)) == 2 })
	recs := sink.leases()
	wantRecord(t, recs[1], audit.LeaseEnd, audit.ResultOK, "mock-1", "unix socket", "")
	if recs[1].ArgsRedacted["reason"] != endStopped {
		t.Fatalf("stop %+v", recs[1])
	}
	// Removal from config.json: the holder.
	removed := env.lease(env.local, daemon.LeaseRequest{Device: "mock-2", Holder: "bob"}).Lease
	configRequest(t, env.local, "DELETE", "/mock-2?endLeases=true", "", 200)
	waitFor(t, func() bool { return len(sink.of(removed.ID)) == 2 })
	recs = sink.leases()
	wantRecord(t, recs[3], audit.LeaseEnd, audit.ResultOK, "mock-2", "bob", "")
	if recs[3].ArgsRedacted["reason"] != endRemoved {
		t.Fatalf("removal %+v", recs[3])
	}
	// The hub stopping and ending its leases: the holder.
	last := env.lease(env.local, daemon.LeaseRequest{Device: "SIM-UP", Holder: "carol"}).Lease
	if err := env.s.stopLeases(true); err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { return len(sink.of(last.ID)) == 2 })
	recs = sink.leases()
	wantRecord(t, recs[5], audit.LeaseEnd, audit.ResultOK, "SIM-UP", "carol", "")
	if recs[5].ArgsRedacted["reason"] != endHubStopped {
		t.Fatalf("hub stop %+v", recs[5])
	}
}

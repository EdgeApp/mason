package hubd

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// statusOf is id's own status, GET /v1/devices/<id>, as c's caller sees it.
func statusOf(t *testing.T, c *daemon.Client, id string) daemon.DeviceInfo {
	t.Helper()
	d, err := c.Device(context.Background(), id)
	if err != nil {
		t.Fatal(err)
	}
	return *d
}

// wantReady fails unless every listing of id says ready: the unix socket's,
// a remote caller's, and its own status. discovery's word, which the
// preparation works on, stays ready.
func (e *prepEnv) wantReady(when, id string, ready bool) {
	e.t.Helper()
	local := e.device(id)
	remote, err := e.remote.Devices(context.Background(), "")
	if err != nil {
		e.t.Fatal(err)
	}
	said := map[string]bool{"local listing": local.Ready, "local status": statusOf(e.t, e.local, id).Ready, "remote status": statusOf(e.t, e.remote, id).Ready}
	for _, d := range remote {
		if d.ID == id {
			said["remote listing"] = d.Ready
		}
	}
	if len(said) != 4 {
		e.t.Fatalf("%s: %s is not in the remote listing", when, id)
	}
	for who, got := range said {
		if got != ready {
			e.t.Errorf("%s: the %s says ready %t", when, who, got)
		}
	}
	if raw, ok := e.s.Registry().Lookup(id); !ok || !raw.Ready {
		e.t.Errorf("%s: discovery lists %+v", when, raw)
	}
	j, _ := json.Marshal(local.Prep)
	e.t.Logf("%s: %s ready %t state %q available %t prep %s", when, id, local.Ready, local.State, local.Available, j)
}

// A phone whose preparation failed is listed not ready, with the reason,
// however often it is listed, until the retry works: nobody does anything.
func TestListedReady_FollowsThePreparation(t *testing.T) {
	env := newPrepEnv(t)
	env.setIOS(func(context.Context, string, func()) (map[string]any, error) {
		return nil, errors.New("WebDriverAgent refused the session")
	})
	env.waitPrep("IPHONE-1", isState(daemon.PrepFailed))
	env.settled()
	before, _ := env.recOf("IPHONE-1")
	for range 10 {
		env.listAll()
	}
	env.wantReady("after a failed preparation", "IPHONE-1", false)
	if after, _ := env.recOf("IPHONE-1"); after.gen != before.gen {
		t.Fatalf("listing it prepared it again: run %d, then %d", before.gen, after.gen)
	}
	if d := env.device("IPHONE-1"); d.State != "connected" || d.Prep.Reason == "" || d.Available {
		t.Fatalf("listed %+v %+v", d, d.Prep)
	}
	env.wantReady("after a failed preparation of the iPhone", "PIXEL-1", true)
	// The retry, which is running, is not ready either.
	gate := make(chan struct{})
	env.setIOS(func(_ context.Context, _ string, attached func()) (map[string]any, error) {
		<-gate
		attached()
		return statusWithIP(iphoneIP), nil
	})
	env.clock.advance(5 * time.Minute)
	env.s.prep.tick()
	env.waitPrep("IPHONE-1", isState(daemon.PrepPreparing))
	env.wantReady("during the retry", "IPHONE-1", false)
	close(gate)
	env.settled()
	env.wantReady("after the retry worked", "IPHONE-1", true)
}

// A phone whose address is read under a hold is ready, though not available
// at that moment, and so is an Android phone without an address.
func TestListedReady_DuringARead(t *testing.T) {
	env := newPrepEnv(t)
	env.setADB(func(context.Context, string) (string, error) { return wlan0NoIP, nil })
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	env.wantReady("with no address", "PIXEL-1", true)
	gate, inRead := make(chan struct{}), make(chan struct{})
	env.setIOS(func(_ context.Context, _ string, attached func()) (map[string]any, error) {
		close(inRead)
		<-gate
		return statusWithIP(iphoneIP), nil
	})
	env.clock.advance(30 * time.Minute)
	env.s.prep.tick()
	<-inRead
	env.wantReady("during an address read", "IPHONE-1", true)
	if env.device("IPHONE-1").Available {
		t.Error("available during its address read")
	}
	close(gate)
	env.settled()
}

// A marked Apple TV is listed not ready until its mark goes.
func TestListedReady_MarkedAppleTV(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	env.wantReady("before", "TV-1", true)
	env.attachFails("TV-1")
	env.wantReady("after its attach failed on its destination", "TV-1", false)
	env.tickSettled()
	if r.n.Load() != 1 {
		t.Fatalf("%d resets", r.n.Load())
	}
	env.wantReady("after the CoreDevice reset", "TV-1", true)
}

// The answers that carry one device say the same as the listing.
func TestListedReady_InAnswers(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	l, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60})
	if err != nil || l.Device == nil || !l.Device.Ready {
		t.Fatalf("lease of a ready iPhone: %+v, %v", l, err)
	}
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	gate := make(chan struct{})
	env.setIOS(func(_ context.Context, _ string, attached func()) (map[string]any, error) {
		<-gate
		return statusWithIP(iphoneIP), nil
	})
	code, de, d := postPrepare(t, env.local, "IPHONE-1")
	if code != http.StatusOK || de != nil || d.Prep == nil || d.Prep.State != daemon.PrepPreparing || d.Ready {
		t.Fatalf("Retry answered %d %v %+v", code, de, d)
	}
	close(gate)
	env.settled()
}

// Selectors and reservations work on what discovery says: a phone that is
// preparing now is reserved for later, by selector too.
func TestListedReady_ReservedWhilePreparing(t *testing.T) {
	env := newPrepEnv(t)
	gate := make(chan struct{})
	env.setIOS(func(_ context.Context, _ string, attached func()) (map[string]any, error) {
		<-gate
		attached()
		return statusWithIP(iphoneIP), nil
	})
	env.waitPrep("IPHONE-1", isState(daemon.PrepPreparing))
	env.wantReady("preparing", "IPHONE-1", false)
	r, err := env.reserve(env.remote, daemon.ReservationRequest{
		Select: &daemon.LeaseSelector{Platform: "ios", Kind: "device"}, StartAt: env.at(time.Hour), TTLSec: 600,
	})
	if err != nil {
		t.Fatal(err)
	}
	if r.Lease.Device != "IPHONE-1" || r.Device == nil || r.Device.Ready {
		t.Fatalf("reserved %+v, device %+v", r.Lease, r.Device)
	}
	close(gate)
	env.settled()
}

// An iPhone that discovery lists not ready (not paired) is not leased by its
// id: the refusal says so at once, and no driver starts on it. Leased, it is
// refused as held, and its holder keeps it.
func TestListedReady_NotReadyIPhoneIsNotLeased(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	ctx := context.Background()
	const state = "connected (not paired — unlock the device and trust this computer)"
	list := func(ready bool, state string) {
		env.mu.Lock()
		for i := range env.phones {
			if env.phones[i].ID == "IPHONE-1" {
				env.phones[i].Ready, env.phones[i].State = ready, state
			}
		}
		env.mu.Unlock()
		env.listAll()
	}
	list(false, state)
	sessions := env.sessions.Load()
	for what, req := range map[string]daemon.LeaseRequest{
		"alone":          {Device: "IPHONE-1", TTLSec: 60},
		"with an attach": {Device: "IPHONE-1", TTLSec: 60, Attach: attachCfg},
	} {
		_, err := env.local.AcquireLease(ctx, req)
		de := wantErrCode(t, err, daemon.CodeDeviceError)
		if want := "device IPHONE-1 is not ready: " + state; de.Message != want || de.Details["state"] != state {
			t.Errorf("lease %s: %q %v, want %q", what, de.Message, de.Details, want)
		}
		t.Logf("lease of IPHONE-1 %s: %d %s", what, daemon.CodeDeviceError.HTTPStatus(), de.Message)
	}
	if n := env.sessions.Load(); n != sessions {
		t.Fatalf("the refused leases ran %d sessions", n-sessions)
	}
	env.tickSettled()
	if r.n.Load() != 0 || !env.cd().wantedSince.IsZero() {
		t.Fatalf("%d resets, %+v", r.n.Load(), env.cd())
	}
	// A selector still passes it over, and takes the other iPhone.
	got, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "ios", Kind: "device"}, TTLSec: 60})
	if err != nil || got.Lease.Device != "IPHONE-2" {
		t.Fatalf("a selector got %+v, %v", got, err)
	}
	if _, err := env.remote.ReleaseLease(ctx, got.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()

	list(true, "connected")
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	env.settled()
	l, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600})
	if err != nil {
		t.Fatalf("paired again: %v", err)
	}
	list(false, state)
	_, err = env.local.AcquireLease(ctx, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60})
	if de := wantErrCode(t, err, daemon.CodeDeviceInUse); de.Details["heldBy"] != daemon.HeldByLease {
		t.Errorf("leased and not ready: %q %v", de.Message, de.Details)
	}
	if _, err := env.remote.RenewLease(ctx, l.Lease.ID, 600); err != nil {
		t.Errorf("its holder's renewal: %v", err)
	}
	if _, err := env.remote.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
}

// An iPhone listed not ready for a moment while a CoreDevice reset runs is
// refused as the reset's, which is worth waiting for.
func TestListedReady_NotReadyDuringAReset(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	env.noteDestFail("IPHONE-1")
	env.noteDestFail("IPHONE-2")
	entered, release := r.block()
	defer release()
	go env.s.prep.tick()
	<-entered
	env.setReady("IPHONE-1", false)
	env.s.Registry().List("")
	_, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60})
	if de := wantErrCode(t, err, daemon.CodeDeviceInUse); de.Details["heldBy"] != daemon.HeldByCoreDeviceReset {
		t.Errorf("during the reset: %q %v", de.Message, de.Details)
	}
	release()
	env.settled()
}

// An Android phone that is listed not ready is leased by id as before.
func TestListedReady_NotReadyAndroidPhoneIsLeasedAsBefore(t *testing.T) {
	env := newPrepEnv(t)
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	env.settled()
	env.mu.Lock()
	for i := range env.phones {
		if env.phones[i].ID == "PIXEL-1" {
			env.phones[i].Ready, env.phones[i].State = false, "offline"
		}
	}
	env.mu.Unlock()
	env.listAll()
	if _, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 60}); err != nil {
		t.Fatal(err)
	}
}

// A selector lease that is the first to list an iPhone does not take it: it is
// prepared first.
func TestListedReady_SelectorPreparesWhatItFinds(t *testing.T) {
	env := newPrepEnv(t)
	gate := make(chan struct{})
	env.setIOS(func(_ context.Context, _ string, attached func()) (map[string]any, error) {
		<-gate
		return statusWithIP(iphoneIP), nil
	})
	_, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "ios", Kind: "device"}, TTLSec: 60})
	wantErrCode(t, err, daemon.CodeDeviceInUse)
	env.wantReady("found by a selector", "IPHONE-1", false)
	close(gate)
	env.settled()
}

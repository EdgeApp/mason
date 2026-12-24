package hubd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// newWedgeEnv is newCDEnv with TV-1, a shared Apple TV, listed: three
// Apple devices (IPHONE-1, IPHONE-2 and TV-1), so two of them failing on
// their destination wedge the machine.
func newWedgeEnv(t *testing.T) (*prepEnv, *usbFake, *fakeReset) {
	t.Helper()
	env, f, r := newCDEnv(t)
	env.mu.Lock()
	env.tv = true
	env.mu.Unlock()
	env.listAll()
	if n := env.appleCount(); n != 3 {
		t.Fatalf("%d Apple devices", n)
	}
	return env, f, r
}

// spareAppleTVs lists n more ready Apple TVs, SPARE-TV-1 and on, which
// nothing prepares: the machine has more Apple devices, so the wedge's
// threshold is higher.
func spareAppleTVs(env *prepEnv, n int) {
	env.t.Helper()
	env.mu.Lock()
	for i := 1; i <= n; i++ {
		env.phones = append(env.phones, daemon.DeviceInfo{ID: fmt.Sprintf("SPARE-TV-%d", i), Platform: "ios", Kind: "tv", Name: "Spare TV", State: "connected", Ready: true})
	}
	env.mu.Unlock()
	env.listAll()
}

// dropPhone stops listing id.
func (e *prepEnv) dropPhone(id string) {
	e.mu.Lock()
	e.phones = slices.DeleteFunc(e.phones, func(d daemon.DeviceInfo) bool { return d.ID == id })
	e.mu.Unlock()
}

// setReady lists id ready or not.
func (e *prepEnv) setReady(id string, ready bool) {
	e.mu.Lock()
	for i := range e.phones {
		if e.phones[i].ID == id {
			e.phones[i].Ready = ready
		}
	}
	e.mu.Unlock()
}

func (e *prepEnv) appleCount() int {
	e.s.prep.mu.Lock()
	defer e.s.prep.mu.Unlock()
	return e.s.prep.appleCountLocked()
}

// wedgeOf is the latched wedge, nil when none is.
func (e *prepEnv) wedgeOf() []string {
	e.s.prep.mu.Lock()
	defer e.s.prep.mu.Unlock()
	return slices.Clone(e.s.prep.cd.wedge)
}

// destFailed reports whether id's destination failure is noted.
func (e *prepEnv) destFailed(id string) bool {
	e.s.prep.mu.Lock()
	defer e.s.prep.mu.Unlock()
	_, ok := e.s.prep.cd.destFails[id]
	return ok
}

func (e *prepEnv) cd() cdState {
	e.s.prep.mu.Lock()
	defer e.s.prep.mu.Unlock()
	return e.s.prep.cd
}

// wedged fails IPHONE-1 and IPHONE-2 on their destination, one armed fault
// each (extra more), and checks that the machine is wedged, the reset
// wanted and draining at once, with no USB attempt.
func wedged(t *testing.T, env *prepEnv, extra int) *daemon.CoreDeviceReset {
	t.Helper()
	env.failOn("IPHONE-1", 1)
	if env.wedgeOf() != nil || resetOf(env, "IPHONE-1") != nil {
		t.Fatalf("one failure wedged the machine: %v %+v", env.wedgeOf(), resetOf(env, "IPHONE-1"))
	}
	env.failOn("IPHONE-2", 1)
	if extra > 0 {
		env.s.prep.setFaults("IPHONE-1", extra)
		env.s.prep.setFaults("IPHONE-2", extra)
	}
	if w := env.wedgeOf(); !slices.Equal(w, []string{"IPHONE-1", "IPHONE-2"}) {
		t.Fatalf("wedge %v", w)
	}
	d := env.device("IPHONE-1")
	if d.Prep.Recovery == nil || d.Prep.Recovery.USBAttempts != 0 {
		t.Fatalf("recovery %+v", d.Prep.Recovery)
	}
	v := d.Prep.Recovery.CoreDeviceReset
	now := env.at(0)
	if v == nil || v.State != daemon.ResetDraining || !slices.Equal(v.Devices, []string{"IPHONE-1", "IPHONE-2"}) ||
		!slices.Equal(v.Wedge, []string{"IPHONE-1", "IPHONE-2"}) || v.WantedSince != now || v.DueAt != now ||
		v.DrainAt != now || v.DrainEndsAt != env.at(2*time.Hour) || len(v.BlockedBy) != 0 {
		t.Fatalf("reset %+v", v)
	}
	env.logPrep("wedged", "IPHONE-1")
	return v
}

func TestCoreDeviceWedge_Threshold(t *testing.T) {
	for n, want := range map[int]int{0: 2, 1: 2, 2: 2, 3: 2, 4: 2, 5: 3, 6: 3, 7: 4} {
		if got := wedgeThreshold(n); got != want {
			t.Fatalf("wedgeThreshold(%d) = %d, want %d", n, got, want)
		}
	}
}

// Two of three Apple devices failing on their destination within 10
// minutes wedge the machine: the reset is wanted at once with no USB
// attempt, and the machine drains as soon as it is due. USB recovery
// holds off the members past usbFailedAge, the next tick runs the reset,
// both phones are prepared again, and the wedge and the want end.
func TestCoreDeviceWedge_TwoFailuresResetAtOnce(t *testing.T) {
	env, f, r := newWedgeEnv(t)
	logged := captureLog(t)
	wedged(t, env, 0)
	if d := env.device("TV-1"); d.Available {
		t.Fatal("TV-1 is available while the machine drains")
	}
	// USB recovery waits for the reset.
	env.clock.advance(30 * time.Second)
	env.listAll()
	if f.helped() != 0 {
		t.Fatalf("%d re-enumerations while wedged", f.helped())
	}
	if _, ok := env.episodeOf("IPHONE-1"); ok {
		t.Fatal("an episode began")
	}
	sessions := env.sessions.Load()
	env.tickSettled()
	if r.n.Load() != 1 || env.sessions.Load() != sessions+2 {
		t.Fatalf("%d resets, %d preparations", r.n.Load(), env.sessions.Load()-sessions)
	}
	for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
		if d := env.device(id); d.Prep.State != daemon.PrepReady || d.Prep.Recovery != nil || !d.Available || env.destFailed(id) {
			t.Fatalf("%s after the reset: %+v available %t", id, d.Prep, d.Available)
		}
	}
	if cd := env.cd(); cd.wedge != nil || !cd.wantedSince.IsZero() || cd.streak != 0 || cd.draining {
		t.Fatalf("after the reset: %+v", cd)
	}
	log := logged()
	for _, want := range []string{
		"prepare: this machine's CoreDevice looks wedged: IPHONE-1, IPHONE-2 failed on their destination within 10m0s; a CoreDevice reset is wanted now, and the machine drains once it is due",
		"prepare: CoreDevice reset wanted: this machine's CoreDevice looks wedged (IPHONE-1, IPHONE-2); it runs once this machine's Apple devices are idle, from " + env.at(-30*time.Second),
		"prepare: draining this machine for the CoreDevice reset: this machine's CoreDevice looks wedged (IPHONE-1, IPHONE-2); new leases of its Apple devices are refused until it runs, for 2h0m0s at most",
		"prepare: CoreDevice reset for IPHONE-1, IPHONE-2 after draining the machine: restarting CoreDeviceService",
		"prepare: CoreDevice reset: devicectl answers again after",
		"prepare: this machine's CoreDevice no longer looks wedged",
		"prepare: CoreDevice reset no longer wanted",
	} {
		if countIn(log, want) != 1 {
			t.Fatalf("%q logged %d times:\n%s", want, countIn(log, want), log)
		}
	}
	if strings.Contains(log, "USB recovery attempts have not made it ready") {
		t.Fatalf("the per-phone want logged:\n%s", log)
	}
}

// Failures more than 10 minutes apart do not wedge the machine.
func TestCoreDeviceWedge_ElevenMinutesApart(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.failOn("IPHONE-1", 1)
	env.clock.advance(11 * time.Minute)
	env.failOn("IPHONE-2", 1)
	if w := env.wedgeOf(); w != nil {
		t.Fatalf("wedge %v", w)
	}
	if v := resetOf(env, "IPHONE-2"); v != nil {
		t.Fatalf("reset %+v", v)
	}
}

// One Apple device never wedges a machine; of five, two do not and a third
// does.
func TestCoreDeviceWedge_ThresholdOnTheMachine(t *testing.T) {
	t.Run("one", func(t *testing.T) {
		env, _ := newUSBEnv(t)
		if n := env.appleCount(); n != 1 {
			t.Fatalf("%d Apple devices", n)
		}
		env.failOn("IPHONE-1", 1)
		if env.wedgeOf() != nil || resetOf(env, "IPHONE-1") != nil {
			t.Fatal("one failure wedged the machine")
		}
	})
	t.Run("five", func(t *testing.T) {
		env, f, _ := newCDEnv(t)
		addIPhone(env, f, "IPHONE-3", 9)
		spareAppleTVs(env, 2)
		if n := env.appleCount(); n != 5 {
			t.Fatalf("%d Apple devices", n)
		}
		env.failOn("IPHONE-1", 1)
		env.failOn("IPHONE-2", 1)
		if env.wedgeOf() != nil {
			t.Fatal("two of five wedged the machine")
		}
		env.failOn("IPHONE-3", 1)
		if w := env.wedgeOf(); !slices.Equal(w, []string{"IPHONE-1", "IPHONE-2", "IPHONE-3"}) {
			t.Fatalf("wedge %v", w)
		}
	})
}

// A failure a restart cannot fix is not noted.
func TestCoreDeviceWedge_UnfixableNotNoted(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.failOn("IPHONE-1", 1)
	for _, reason := range []string{"Lab iPhone is locked", "Lab iPhone is not trusted"} {
		env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
			return nil, errors.New(ineligible(reason))
		})
		if code, de, _ := postPrepare(t, env.local, "IPHONE-2"); code != http.StatusOK {
			t.Fatalf("prepare: %d %v", code, de)
		}
		env.settled()
		if r, _ := env.recOf("IPHONE-2"); r.state != daemon.PrepFailed || r.destination || env.destFailed("IPHONE-2") || env.wedgeOf() != nil {
			t.Fatalf("%s: record %+v, wedge %v", reason, r, env.wedgeOf())
		}
	}
}

// A wake's destination failure is noted and leaves the record ready; a
// wake that works clears the note. Two wakes failing wedge the machine.
func TestCoreDeviceWedge_Wakes(t *testing.T) {
	env := newWakeEnv(t, 2, true)
	pe := &prepEnv{hubEnv: env.hubEnv}
	fail := func(on string) {
		env.s.prep.iosStatus = func(ctx context.Context, id string, attached func()) (map[string]any, error) {
			if id == on || on == "" {
				return nil, errors.New("xcodebuild: error: Timed out waiting for all destinations matching the provided destination specifier to become available")
			}
			attached()
			return statusWithIP(iphoneIP), nil
		}
	}
	fail("IPHONE-1")
	env.s.prep.tick()
	env.settled()
	if d := pe.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available || !pe.destFailed("IPHONE-1") || pe.destFailed("IPHONE-2") {
		t.Fatalf("after a failed wake: %+v available %t", d.Prep, d.Available)
	}
	// Its back-off skips one tick; the wake after it works.
	fail("none")
	for range 2 {
		env.s.prep.tick()
		env.settled()
	}
	if pe.destFailed("IPHONE-1") {
		t.Fatal("a wake that worked kept the note")
	}
	// Both wakes fail: the machine is wedged, and both stay ready.
	env.clock.advance(time.Minute)
	fail("")
	env.s.prep.tick()
	env.settled()
	if w := pe.wedgeOf(); !slices.Equal(w, []string{"IPHONE-1", "IPHONE-2"}) {
		t.Fatalf("wedge %v", w)
	}
	for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
		if r, _ := pe.recOf(id); r.state != daemon.PrepReady {
			t.Fatalf("%s %+v", id, r)
		}
	}
}

// An address read under a probe hold (the one at a lease's end, among
// others) that fails on its destination fails the record and is noted.
func TestCoreDeviceWedge_ProbeReadNoted(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return nil, errors.New("xcodebuild: error: Timed out waiting for all destinations matching the provided destination specifier to become available")
	})
	env.clock.advance(31 * time.Minute)
	env.tickSettled()
	for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
		if r, _ := env.recOf(id); r.state != daemon.PrepFailed || !r.destination || !env.destFailed(id) {
			t.Fatalf("%s after its read: %+v", id, r)
		}
	}
	if w := env.wedgeOf(); !slices.Equal(w, []string{"IPHONE-1", "IPHONE-2"}) {
		t.Fatalf("wedge %v", w)
	}
}

// With a lease running the wedge drains at once: a new lease of an Apple
// device is DEVICE_IN_USE coredevice-reset naming the wedge, the reset
// waits for the lease, and runs once it is released; the phones are
// prepared again.
func TestCoreDeviceWedge_DrainsAtOnceUnderALease(t *testing.T) {
	ctx := context.Background()
	env, f, r := newWedgeEnv(t)
	logged := captureLog(t)
	addIPhone(env, f, "IPHONE-3", 9)
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-3", TTLSec: 3600})
	v := wedged(t, env, 0)
	_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "TV-1", TTLSec: 60})
	de := wantErrCode(t, err, daemon.CodeDeviceInUse)
	want := "device TV-1: this machine is draining for a CoreDevice reset: this machine's CoreDevice looks wedged (IPHONE-1, IPHONE-2); its Apple devices take no new lease until the reset has run or until " + v.DrainEndsAt
	if de.Message != want || de.Details["coreDeviceReset"] == nil {
		t.Fatalf("lease TV-1: %q %v, want %q", de.Message, de.Details, want)
	}
	wantHeld(t, de, daemon.HeldByCoreDeviceReset, v.DrainAt)
	t.Logf("lease TV-1: %s", de.Message)
	env.clock.advance(time.Minute)
	env.tickSettled()
	if r.n.Load() != 0 {
		t.Fatal("reset while IPHONE-3 is leased")
	}
	if v := resetOf(env, "IPHONE-1"); v == nil || v.State != daemon.ResetDraining || !slices.Equal(v.BlockedBy, []string{"IPHONE-3"}) {
		t.Fatalf("reset %+v", v)
	}
	if _, err := env.remote.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.sweep()
	env.tornDown()
	env.tickSettled()
	if r.n.Load() != 1 || !strings.Contains(logged(), "prepare: CoreDevice reset for IPHONE-1, IPHONE-2 after draining the machine") {
		t.Fatalf("%d resets; log:\n%s", r.n.Load(), logged())
	}
	for _, id := range []string{"IPHONE-1", "IPHONE-2", "IPHONE-3"} {
		if d := env.device(id); d.Prep.State != daemon.PrepReady || !d.Available {
			t.Fatalf("%s %+v", id, d.Prep)
		}
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "TV-1", TTLSec: 60})
}

// Members that still fail after a reset keep the wedge and the want: the
// next reset is due 30 minutes after the last, the view's drainAt is its
// dueAt until then, the machine drains at that due time, and a reset that
// heals neither makes the next one 1 hour after it.
func TestCoreDeviceWedge_StillFailingAfterAReset(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	wedged(t, env, 20)
	first := env.clock.now()
	env.tickSettled()
	if r.n.Load() != 1 {
		t.Fatalf("%d resets", r.n.Load())
	}
	v := resetOf(env, "IPHONE-1")
	if v == nil || v.State != daemon.ResetWanted || !slices.Equal(v.Wedge, []string{"IPHONE-1", "IPHONE-2"}) ||
		v.DueAt != first.Add(30*time.Minute).UTC().Format(time.RFC3339) || v.DrainAt != v.DueAt || v.LastResetAt != first.UTC().Format(time.RFC3339) {
		t.Fatalf("after the first reset: %+v", v)
	}
	env.logPrep("after the first reset", "IPHONE-1")
	if cd := env.cd(); cd.wedgeDrained || cd.draining {
		t.Fatalf("%+v", cd)
	}
	// Its 5-minute retries run before the reset is due, and fail again.
	for range 5 {
		env.clock.advance(5 * time.Minute)
		env.tickSettled()
	}
	if r.n.Load() != 1 || env.wedgeOf() == nil {
		t.Fatalf("%d resets, wedge %v", r.n.Load(), env.wedgeOf())
	}
	env.clock.advance(5 * time.Minute)
	env.tickSettled()
	second := env.clock.now()
	if r.n.Load() != 2 {
		t.Fatalf("%d resets 30 minutes after the first", r.n.Load())
	}
	if v := resetOf(env, "IPHONE-1"); v == nil || v.DueAt != second.Add(time.Hour).UTC().Format(time.RFC3339) {
		t.Fatalf("after the second reset: %+v", v)
	}
}

// USB recovery holds off a latched wedge; once a member heals and the
// wedge ends without a reset, the other member's USB recovery is due
// again. A wedge member's 5-minute retry waits while the reset is due.
func TestCoreDeviceWedge_HoldsUSBRecoveryAndRetries(t *testing.T) {
	ctx := context.Background()
	env, f, r := newWedgeEnv(t)
	addIPhone(env, f, "IPHONE-3", 9)
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-3", TTLSec: 3600})
	wedged(t, env, 5)
	before, _ := env.recOf("IPHONE-1")
	env.clock.advance(6 * time.Minute)
	env.tickSettled()
	env.listAll()
	if after, _ := env.recOf("IPHONE-1"); after.gen != before.gen || !after.failedAt.Equal(before.failedAt) || f.helped() != 0 {
		t.Fatalf("retried or recovered while the reset is due: %+v, %d helps", after, f.helped())
	}
	// IPHONE-2 heals: the wedge ends, and the want with it.
	env.s.prep.setFaults("IPHONE-2", 0)
	if code, de, _ := postPrepare(t, env.local, "IPHONE-2"); code != http.StatusOK {
		t.Fatalf("prepare: %d %v", code, de)
	}
	env.settled()
	if env.wedgeOf() != nil || resetOf(env, "IPHONE-1") != nil || env.destFailed("IPHONE-2") {
		t.Fatalf("after IPHONE-2 healed: wedge %v, reset %+v", env.wedgeOf(), resetOf(env, "IPHONE-1"))
	}
	if !env.destFailed("IPHONE-1") {
		t.Fatal("IPHONE-1's failure was forgotten")
	}
	env.listAll()
	if f.helped() != 1 {
		t.Fatalf("%d re-enumerations after the wedge ended", f.helped())
	}
	if _, err := env.remote.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.sweep()
	env.tornDown()
	if r.n.Load() != 0 {
		t.Fatalf("%d resets", r.n.Load())
	}
}

// The wedge's drain is kept across refreshes (a Retry's apply, listings,
// ticks), ends once at 2 hours with a lease renewing, sets wedgeDrained,
// and the reset then waits for an idle gap. The reset that runs clears
// wedgeDrained.
func TestCoreDeviceWedge_DrainLastsTwoHoursOnce(t *testing.T) {
	ctx := context.Background()
	env, f, r := newWedgeEnv(t)
	logged := captureLog(t)
	addIPhone(env, f, "IPHONE-3", 9)
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-3", TTLSec: 3600})
	wedged(t, env, 40)
	start := env.cd().drainStart
	for range 4 {
		env.clock.advance(29 * time.Minute)
		if _, err := env.remote.RenewLease(ctx, l.Lease.ID, 3600); err != nil {
			t.Fatal(err)
		}
		env.tickSettled()
		env.listAll()
		// A Retry fails again (apply), the listing and the tick refresh:
		// none moves the drain's start.
		if code, de, _ := postPrepare(t, env.local, "IPHONE-1"); code != http.StatusOK {
			t.Fatalf("retry while draining: %d %v", code, de)
		}
		env.settled()
		if cd := env.cd(); !cd.draining || !cd.drainStart.Equal(start) {
			t.Fatalf("drain %+v", cd)
		}
	}
	env.clock.advance(5 * time.Minute)
	env.tickSettled()
	cd := env.cd()
	if cd.draining || !cd.wedgeDrained || r.n.Load() != 0 {
		t.Fatalf("after 2 hours: %+v, %d resets", cd, r.n.Load())
	}
	if v := resetOf(env, "IPHONE-1"); v == nil || v.State != daemon.ResetWanted || v.DrainAt != "" {
		t.Fatalf("reset %+v", v)
	}
	if n := countIn(logged(), "prepare: the drain for the CoreDevice reset: this machine's CoreDevice looks wedged (IPHONE-1, IPHONE-2) ends after 2h0m0s: IPHONE-3 stayed in use"); n != 1 {
		t.Fatalf("drain end logged %d times:\n%s", n, logged())
	}
	// TV-1 leased in turn: no second drain, no reset.
	tv := env.lease(env.remote, daemon.LeaseRequest{Device: "TV-1", TTLSec: 3600})
	if _, err := env.remote.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.sweep()
	env.tornDown()
	env.clock.advance(time.Minute)
	env.tickSettled()
	if r.n.Load() != 0 || env.cd().draining {
		t.Fatalf("%d resets, %+v", r.n.Load(), env.cd())
	}
	if _, err := env.remote.ReleaseLease(ctx, tv.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.sweep()
	env.tornDown()
	env.tickSettled()
	if r.n.Load() != 1 || env.cd().wedgeDrained {
		t.Fatalf("%d resets, %+v", r.n.Load(), env.cd())
	}
}

// A third Apple device failing on its destination after the wedge latched
// joins it and is held from USB recovery.
func TestCoreDeviceWedge_ALaterFailureJoins(t *testing.T) {
	env, f, _ := newWedgeEnv(t)
	addIPhone(env, f, "IPHONE-3", 9)
	wedged(t, env, 0)
	env.failOn("IPHONE-3", 1)
	if v := resetOf(env, "IPHONE-3"); v == nil || !slices.Equal(v.Wedge, []string{"IPHONE-1", "IPHONE-2", "IPHONE-3"}) ||
		!slices.Equal(v.Devices, v.Wedge) {
		t.Fatalf("reset %+v", v)
	}
	env.clock.advance(30 * time.Second)
	env.listAll()
	if f.helped() != 0 {
		t.Fatalf("%d re-enumerations", f.helped())
	}
}

// A member leaves the wedge when it fails for a reason a restart cannot
// fix, is no longer shared, or is listed not ready past a re-enumeration
// (not for less, and not during the reset); the wedge, and the want, end
// with too few members.
func TestCoreDeviceWedge_MembersLeave(t *testing.T) {
	t.Run("locked after the reset", func(t *testing.T) {
		env, _, r := newWedgeEnv(t)
		wedged(t, env, 0)
		env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
			return nil, errors.New(ineligible("Lab iPhone is locked"))
		})
		env.tickSettled()
		if r.n.Load() != 1 || env.wedgeOf() != nil || env.destFailed("IPHONE-1") || env.destFailed("IPHONE-2") || resetOf(env, "IPHONE-1") != nil {
			t.Fatalf("%d resets, wedge %v, reset %+v", r.n.Load(), env.wedgeOf(), resetOf(env, "IPHONE-1"))
		}
		env.clock.advance(5 * time.Hour)
		env.tickSettled()
		if r.n.Load() != 1 || env.cd().draining {
			t.Fatalf("%d resets", r.n.Load())
		}
	})
	t.Run("unshared", func(t *testing.T) {
		env, _, _ := newWedgeEnv(t)
		wedged(t, env, 0)
		env.rewrite(strings.Replace(prepShared, `{"id": "IPHONE-1"}`, `{"id": "IPHONE-1"}, {"id": "IPHONE-3"}`, 1))
		env.listAll()
		if env.wedgeOf() != nil || env.destFailed("IPHONE-2") || resetOf(env, "IPHONE-1") != nil {
			t.Fatalf("wedge %v, reset %+v", env.wedgeOf(), resetOf(env, "IPHONE-1"))
		}
	})
	t.Run("not ready", func(t *testing.T) {
		env, _, r := newWedgeEnv(t)
		wedged(t, env, 0)
		// During the reset a not-ready listing starts no spell.
		entered, release := r.block()
		go env.s.prep.tick()
		<-entered
		env.setReady("IPHONE-2", false)
		// A listing, without waiting for the reset that runs.
		if _, err := env.local.Devices(context.Background(), ""); err != nil {
			t.Fatal(err)
		}
		if _, ok := env.cd().destNotReady["IPHONE-2"]; ok {
			t.Fatal("a spell began during the reset")
		}
		env.setReady("IPHONE-2", true)
		if _, err := env.local.Devices(context.Background(), ""); err != nil {
			t.Fatal(err)
		}
		env.s.prep.setFaults("IPHONE-1", 9)
		env.s.prep.setFaults("IPHONE-2", 9)
		release()
		env.settled()
		if env.wedgeOf() == nil {
			t.Fatal("the wedge ended")
		}
		// Not ready for less than 30 s, then ready: it stays.
		env.setReady("IPHONE-2", false)
		env.listAll()
		env.clock.advance(20 * time.Second)
		env.listAll()
		env.setReady("IPHONE-2", true)
		env.listAll()
		if !env.destFailed("IPHONE-2") || env.wedgeOf() == nil {
			t.Fatal("a short spell forgot the failure")
		}
		env.setReady("IPHONE-2", false)
		env.listAll()
		env.clock.advance(31 * time.Second)
		env.listAll()
		if _, ok := env.episodeOf("IPHONE-2"); ok {
			t.Fatal("IPHONE-2 has an episode")
		}
		if env.destFailed("IPHONE-2") || env.wedgeOf() != nil || resetOf(env, "IPHONE-1") != nil {
			t.Fatalf("after 31 s not ready: wedge %v, reset %+v", env.wedgeOf(), resetOf(env, "IPHONE-1"))
		}
		if _, ok := env.cd().destNotReady["IPHONE-2"]; ok {
			t.Fatal("the spell stayed")
		}
	})
}

// A device listed as another kind leaves destFails and the wedge; an
// unplugged one keeps its entry, and a reset prunes a member with no
// record.
func TestCoreDeviceWedge_OtherKindAndUnprepared(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	env.failOn("IPHONE-1", 1)
	p := env.s.prep
	p.mu.Lock()
	p.noteDestFailLocked("TV-1", p.now())
	p.noteDestFailLocked("NOT-APPLE", p.now())
	p.cdRefreshLocked(p.now())
	p.mu.Unlock()
	if w := env.wedgeOf(); !slices.Equal(w, []string{"IPHONE-1", "TV-1"}) || env.destFailed("NOT-APPLE") {
		t.Fatalf("wedge %v", w)
	}
	// Unplugged: it keeps its entry and still counts.
	env.mu.Lock()
	env.tv = false
	env.mu.Unlock()
	env.listAll()
	if w := env.wedgeOf(); len(w) != 2 || env.appleCount() != 3 {
		t.Fatalf("unplugged: wedge %v, %d Apple devices", w, env.appleCount())
	}
	// The reset prunes it: nothing prepares it again.
	env.tickSettled()
	if r.n.Load() != 1 || env.destFailed("TV-1") || env.wedgeOf() != nil {
		t.Fatalf("%d resets, wedge %v", r.n.Load(), env.wedgeOf())
	}
	// Listed as something else, a device's failure is forgotten.
	p.mu.Lock()
	p.cd.known["SPARE"] = true
	p.noteDestFailLocked("SPARE", p.now())
	p.mu.Unlock()
	env.mu.Lock()
	env.phones = append(env.phones, daemon.DeviceInfo{ID: "SPARE", Platform: "android", Kind: "device", Ready: true})
	env.mu.Unlock()
	env.listAll()
	if env.destFailed("SPARE") {
		t.Fatal("SPARE listed as Android keeps its failure")
	}
}

// Swapped phones: five Apple devices listed, then two unplugged with no
// failure noted: the machine counts three, so two failures wedge it.
func TestCoreDeviceWedge_SwappedPhones(t *testing.T) {
	env, _, _ := newCDEnv(t)
	spareAppleTVs(env, 3)
	if n := env.appleCount(); n != 5 {
		t.Fatalf("%d Apple devices", n)
	}
	env.dropPhone("SPARE-TV-1")
	env.dropPhone("SPARE-TV-2")
	env.listAll()
	if n := env.appleCount(); n != 3 {
		t.Fatalf("%d Apple devices after two left", n)
	}
	wedged(t, env, 0)
}

// The reset's JSON carries the wedge, and daemon round-trips it.
func TestCoreDeviceWedge_JSON(t *testing.T) {
	in := daemon.CoreDeviceReset{State: daemon.ResetDraining, Devices: []string{"A", "B"}, Wedge: []string{"A", "B"}}
	b, err := json.Marshal(in)
	if err != nil || !strings.Contains(string(b), `"wedge":["A","B"]`) {
		t.Fatalf("%s %v", b, err)
	}
	var out daemon.CoreDeviceReset
	if err := json.Unmarshal(b, &out); err != nil || !slices.Equal(out.Wedge, in.Wedge) {
		t.Fatalf("%+v %v", out, err)
	}
	b, _ = json.Marshal(daemon.CoreDeviceReset{State: daemon.ResetWanted, Devices: []string{"A"}})
	if strings.Contains(string(b), "wedge") {
		t.Fatalf("%s", b)
	}
}

// The drain switch with wedge members that have no episode beside a phone
// whose episode wants the reset and has not drained the machine: the
// wedge's drain starts at the due time with nothing in use, is kept by
// every refresh, ends once at coreDeviceDrainMax setting wedgeDrained and
// the episode's drained (the members, with none, are skipped), and the
// episode's own rules apply after it. The cause names both.
func TestCoreDeviceWedge_DrainSwitchBesideAnEpisode(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	logged := captureLog(t)
	p := env.s.prep
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	p.cd.destFails = map[string]time.Time{"IPHONE-1": now, "IPHONE-2": now}
	p.cd.wedge = []string{"IPHONE-1", "IPHONE-2"}
	p.episodeLocked("PHONE-X").wantsReset = true
	ids := p.cdRefreshLocked(now)
	if !slices.Equal(ids, []string{"IPHONE-1", "IPHONE-2", "PHONE-X"}) || !p.cd.draining || !p.cd.drainStart.Equal(now) {
		t.Fatalf("%v %+v", ids, p.cd)
	}
	if got := p.cdCauseLocked(ids); got != "this machine's CoreDevice looks wedged (IPHONE-1, IPHONE-2); PHONE-X, whose USB recovery has not made it ready" {
		t.Fatalf("cause %q", got)
	}
	for _, d := range []time.Duration{time.Minute, time.Hour, 2*time.Hour - time.Second} {
		p.cdRefreshLocked(now.Add(d))
		if !p.cd.draining || !p.cd.drainStart.Equal(now) {
			t.Fatalf("at %s: %+v", d, p.cd)
		}
	}
	p.cdRefreshLocked(now.Add(2 * time.Hour))
	if p.cd.draining || !p.cd.wedgeDrained || !p.episodes["PHONE-X"].drained || p.episodes["IPHONE-1"] != nil {
		t.Fatalf("after 2 hours: %+v", p.cd)
	}
	// The episode has drained too: no drain however long the machine is busy.
	p.cd.blockedBy = []string{"TV-1"}
	p.cdRefreshLocked(now.Add(5 * time.Hour))
	if p.cd.draining || p.cdViewLocked().DrainAt != "" {
		t.Fatalf("after 5 hours: %+v", p.cd)
	}
	if n := countIn(logged(), "ends after 2h0m0s: its Apple devices stayed in use"); n != 1 {
		t.Fatalf("drain end logged %d times:\n%s", n, logged())
	}
}

// The wedge's drain ends with the wedge when another device still wants
// the reset: that want has its own rules, so the machine takes leases again
// and drains for it only once the reset has been due for
// coreDeviceDrainAfter with an Apple device in use.
func TestCoreDeviceWedge_DrainEndsWithTheWedge(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	logged := captureLog(t)
	p := env.s.prep
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	p.cd.destFails = map[string]time.Time{"IPHONE-1": now, "IPHONE-2": now}
	p.cd.wedge = []string{"IPHONE-1", "IPHONE-2"}
	p.episodeLocked("PHONE-X").wantsReset = true
	p.cd.blockedBy = []string{"TV-1"}
	p.cdRefreshLocked(now)
	if !p.cd.draining {
		t.Fatalf("the wedge does not drain: %+v", p.cd)
	}
	p.noteSuccessLocked("IPHONE-1")
	if ids := p.cdRefreshLocked(now.Add(time.Minute)); !slices.Equal(ids, []string{"PHONE-X"}) || p.cd.wedge != nil || p.cd.draining {
		t.Fatalf("after the wedge: %v %+v", ids, p.cd)
	}
	due := now.Add(coreDeviceDrainAfter)
	if v := p.cdViewLocked(); v.State != daemon.ResetWanted || v.DrainAt != due.UTC().Format(time.RFC3339) {
		t.Fatalf("view %+v", v)
	}
	if n := countIn(logged(), "prepare: the drain for the CoreDevice reset ends with the wedge"); n != 1 {
		t.Fatalf("drain end logged %d times:\n%s", n, logged())
	}
	if p.cdRefreshLocked(due.Add(-time.Second)); p.cd.draining {
		t.Fatalf("drains before %s: %+v", coreDeviceDrainAfter, p.cd)
	}
	p.cdRefreshLocked(due)
	if !p.cd.draining || !p.cd.drainStart.Equal(due) {
		t.Fatalf("no drain of its own: %+v", p.cd)
	}
	// Its own drain is kept, and lasts as long as any.
	if p.cdRefreshLocked(due.Add(coreDeviceDrainMax - time.Second)); !p.cd.draining {
		t.Fatalf("its own drain ended early: %+v", p.cd)
	}
	if p.cdRefreshLocked(due.Add(coreDeviceDrainMax)); p.cd.draining || !p.episodes["PHONE-X"].drained {
		t.Fatalf("its own drain does not end: %+v", p.cd)
	}
}

// A wedge that ends once its drain has lasted coreDeviceDrainMax and
// latches again, another device keeping the reset wanted, does not drain
// the machine a second time before a reset: only the reset, or the end of
// the want, allows another drain.
func TestCoreDeviceWedge_LatchedAgainDrainsOnce(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	p := env.s.prep
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	latch := func(at time.Time) {
		p.noteDestFailLocked("IPHONE-1", at)
		p.noteDestFailLocked("IPHONE-2", at)
		p.cdRefreshLocked(at)
		if p.cd.wedge == nil {
			t.Fatalf("no wedge: %+v", p.cd)
		}
	}
	unlatch := func(at time.Time) {
		p.noteSuccessLocked("IPHONE-1")
		p.noteSuccessLocked("IPHONE-2")
		p.cdRefreshLocked(at)
		if p.cd.wedge != nil {
			t.Fatalf("still wedged: %+v", p.cd)
		}
	}
	ep := p.episodeLocked("PHONE-X")
	ep.wantsReset = true
	latch(now)
	if !p.cd.draining {
		t.Fatalf("the wedge does not drain: %+v", p.cd)
	}
	at := now.Add(coreDeviceDrainMax)
	p.cdRefreshLocked(at)
	unlatch(at)
	latch(at)
	if p.cd.draining || !p.cd.wedgeDrained {
		t.Fatalf("a second drain with no reset between: %+v", p.cd)
	}
	if v := p.cdViewLocked(); v.State != daemon.ResetWanted || v.DrainAt != "" {
		t.Fatalf("view %+v", v)
	}
	// The want ends with the last device that has it; a later wedge is a
	// new want, and drains.
	ep.wantsReset = false
	unlatch(at)
	if !p.cd.wantedSince.IsZero() || p.cd.wedgeDrained {
		t.Fatalf("the want goes on: %+v", p.cd)
	}
	latch(at.Add(time.Hour))
	if !p.cd.draining {
		t.Fatalf("a new want's wedge does not drain: %+v", p.cd)
	}
}

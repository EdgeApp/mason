package hubd

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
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

// spareAppleTVs shares and lists n more ready Apple TVs, SPARE-TV-1 and on,
// which nothing prepares: the machine has more Apple devices, so the
// wedge's threshold is higher.
func spareAppleTVs(env *prepEnv, n int) {
	env.t.Helper()
	config, err := os.ReadFile(env.s.config.path)
	if err != nil {
		env.t.Fatal(err)
	}
	shared := `{"id": "TV-1"}`
	env.mu.Lock()
	for i := 1; i <= n; i++ {
		id := fmt.Sprintf("SPARE-TV-%d", i)
		shared += fmt.Sprintf(`, {"id": %q}`, id)
		env.phones = append(env.phones, daemon.DeviceInfo{ID: id, Platform: "ios", Kind: "tv", Name: "Spare TV", State: "connected", Ready: true})
	}
	env.mu.Unlock()
	env.rewrite(strings.Replace(string(config), `{"id": "TV-1"}`, shared, 1))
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
	// Its own drain is kept, and lasts for what the wedge's minute left of the
	// due period's time.
	end := due.Add(coreDeviceDrainMax - time.Minute)
	if p.cdRefreshLocked(end.Add(-time.Second)); !p.cd.draining {
		t.Fatalf("its own drain ended early: %+v", p.cd)
	}
	if p.cdRefreshLocked(end); p.cd.draining || !p.episodes["PHONE-X"].drained {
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

// hangs makes every maintenance session of the environment hang until the
// test ends, answering nothing at its limit.
func (e *prepEnv) hangs() {
	stop := make(chan struct{})
	e.t.Cleanup(func() { close(stop) })
	e.setIOS(func(context.Context, string, func()) (map[string]any, error) {
		<-stop
		return nil, errors.New("late")
	})
}

// noteDestFail notes a destination failure of id, its record left as it is,
// as a wake's is.
func (e *prepEnv) noteDestFail(id string) {
	p := e.s.prep
	p.mu.Lock()
	defer p.mu.Unlock()
	p.noteDestFailLocked(id, p.now())
	p.cdRefreshLocked(p.now())
}

// busyFor advances d with lease id renewed, listing and ticking every 5
// minutes, or every minute when d is under 20.
func (e *prepEnv) busyFor(id string, d time.Duration) {
	e.t.Helper()
	step := time.Minute
	if d >= 20*time.Minute {
		step = 5 * time.Minute
	}
	for ; d > 0; d -= step {
		e.clock.advance(min(d, step))
		if _, err := e.remote.RenewLease(context.Background(), id, 3600); err != nil {
			e.t.Fatal(err)
		}
		e.tickSettled()
	}
}

// A session cut at its time limit says nothing of the iPhone: a hung
// CoreDevice does not clear its own evidence. The wedge, its drain, the
// noted failures and an episode's want all stay, whether the session was a
// wake, a due address read or a preparation, and whether it hung or came
// back with its context's error.
func TestCoreDeviceWedge_CutSessionSaysNothing(t *testing.T) {
	start := func(t *testing.T) *prepEnv {
		env, _, _ := newWedgeEnv(t)
		env.lease(env.remote, daemon.LeaseRequest{Device: "TV-1", TTLSec: 3600})
		env.noteDestFail("IPHONE-1")
		env.noteDestFail("IPHONE-2")
		if !env.cd().draining {
			t.Fatalf("not wedged: %+v", env.cd())
		}
		return env
	}
	check := func(t *testing.T, env *prepEnv) {
		t.Helper()
		if cd := env.cd(); !slices.Equal(cd.wedge, []string{"IPHONE-1", "IPHONE-2"}) || !cd.draining || cd.wantedSince.IsZero() || !env.destFailed("IPHONE-1") {
			t.Fatalf("a cut session changed the wedge: %+v", cd)
		}
	}
	t.Run("wake", func(t *testing.T) {
		env := start(t)
		prev := wakeHoldMax
		wakeHoldMax = 30 * time.Millisecond
		t.Cleanup(func() { wakeHoldMax = prev })
		env.hangs()
		if !env.s.prep.queueWake("IPHONE-1", "test") {
			t.Fatal("no wake")
		}
		env.settled()
		check(t, env)
		if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady || rec.wakeFailures != 1 {
			t.Fatalf("record %+v", rec)
		}
		// One that works does end the wedge.
		env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
			attached()
			return statusWithIP(iphoneIP), nil
		})
		env.s.prep.queueWake("IPHONE-1", "test")
		env.settled()
		if env.wedgeOf() != nil || env.destFailed("IPHONE-1") {
			t.Fatalf("a wake that worked kept the wedge: %v", env.wedgeOf())
		}
	})
	t.Run("address read", func(t *testing.T) {
		env := start(t)
		prev := probeHoldMax
		probeHoldMax = 30 * time.Millisecond
		t.Cleanup(func() { probeHoldMax = prev })
		env.hangs()
		// Begun directly: a tick leaves the wedge's members to the due reset.
		p := env.s.prep
		p.mu.Lock()
		p.startLocked("IPHONE-1", p.recs["IPHONE-1"], true)
		p.mu.Unlock()
		env.settled()
		check(t, env)
		if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady || rec.address != nil {
			t.Fatalf("record %+v", rec)
		}
	})
	for name, ios := range map[string]func(context.Context, string, func()) (map[string]any, error){
		"preparation": nil,
		"preparation, its session ended by the limit": func(ctx context.Context, _ string, _ func()) (map[string]any, error) {
			<-ctx.Done()
			return nil, fmt.Errorf("WDA not started: %w", ctx.Err())
		},
	} {
		t.Run(name, func(t *testing.T) {
			env := start(t)
			env.hangs()
			if ios != nil {
				env.setIOS(ios)
			}
			p := env.s.prep
			p.mu.Lock()
			rec := p.recs["IPHONE-1"]
			ep := p.episodeLocked("IPHONE-1")
			ep.attempts, ep.wantsReset = 3, true
			p.mu.Unlock()
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
			defer cancel()
			res := p.read(ctx, "IPHONE-1", "ios", false, func() {}, func(readResult) {})
			if !p.apply("IPHONE-1", rec, rec.gen, res) {
				t.Fatal("not applied")
			}
			check(t, env)
			if r, _ := env.recOf("IPHONE-1"); r.state != daemon.PrepFailed || r.destination || r.reason != "WebDriverAgent did not answer in time" {
				t.Fatalf("record %+v", r)
			}
			if ep, _ := env.episodeOf("IPHONE-1"); !ep.wantsReset {
				t.Fatal("a cut preparation ended the episode's want")
			}
		})
	}
	// A session that failed on its destination says so, past the limit too.
	t.Run("destination failure at the limit", func(t *testing.T) {
		env, _, _ := newWedgeEnv(t)
		env.setIOS(func(ctx context.Context, _ string, _ func()) (map[string]any, error) {
			return nil, errors.New(injectedDestinationFault)
		})
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		for range 20 {
			res := env.s.prep.read(ctx, "IPHONE-1", "ios", false, func() {}, func(readResult) {})
			if res.untested == destinationFailure(res.wdaErr.Error()) {
				t.Fatalf("%+v", res)
			}
		}
	})
}

// Two iPhones that only a re-enumeration heals wedge an idle machine. The
// reset runs first; it heals neither, and in the gap before the next one
// their USB recovery does. Due again, the reset holds it again.
func TestCoreDeviceWedge_USBRecoveryAfterAResetThatDidNotHelp(t *testing.T) {
	env, f, r := newWedgeEnv(t)
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		f.mu.Lock()
		helped := slices.Contains(f.helps, id)
		f.mu.Unlock()
		if !helped {
			return nil, errors.New(injectedDestinationFault)
		}
		attached()
		return statusWithIP(iphoneIP), nil
	})
	wedged(t, env, 0)
	env.clock.advance(usbFailedAge)
	env.tickSettled()
	if r.n.Load() != 1 || f.helped() != 0 || env.wedgeOf() == nil {
		t.Fatalf("%d resets, %d re-enumerations, wedge %v", r.n.Load(), f.helped(), env.wedgeOf())
	}
	for range 3 {
		env.clock.advance(time.Minute)
		env.tickSettled()
	}
	for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
		if d := env.device(id); d.Prep.State != daemon.PrepReady || !d.Available {
			t.Fatalf("%s 3 minutes after the reset: %+v", id, d.Prep)
		}
	}
	if cd := env.cd(); r.n.Load() != 1 || f.helped() != 2 || cd.wedge != nil || cd.streak != 0 {
		t.Fatalf("%d resets, %d re-enumerations, %+v", r.n.Load(), f.helped(), cd)
	}
}

// On a machine that is never idle the wedge's members wait for the reset
// while the machine drains for it, and get their retry and USB recovery
// back once the drain is spent: iPhones that work again heal with no reset.
// Members whose USB attempts are then spent start no drain of their own.
func TestCoreDeviceWedge_BusyMachineGivesTheRetryBack(t *testing.T) {
	for name, unsupported := range map[string]error{"USB recovery": nil, "the retry": errors.New("no helper")} {
		t.Run(name, func(t *testing.T) {
			env, f, r := newWedgeEnv(t)
			addIPhone(env, f, "IPHONE-3", 9)
			f.mu.Lock()
			f.unsupported = unsupported
			f.mu.Unlock()
			l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-3", TTLSec: 3600})
			wedged(t, env, 0)
			env.busyFor(l.Lease.ID, 119*time.Minute)
			if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepFailed || f.helped() != 0 || !env.cd().draining {
				t.Fatalf("while draining: %+v, %d re-enumerations", rec, f.helped())
			}
			env.busyFor(l.Lease.ID, 8*time.Minute)
			for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
				if d := env.device(id); d.Prep.State != daemon.PrepReady || !d.Available {
					t.Fatalf("%s after the drain: %+v", id, d.Prep)
				}
			}
			if r.n.Load() != 0 || !env.cd().wantedSince.IsZero() {
				t.Fatalf("%d resets, %+v", r.n.Load(), env.cd())
			}
		})
	}
	t.Run("still failing", func(t *testing.T) {
		env, f, r := newWedgeEnv(t)
		addIPhone(env, f, "IPHONE-3", 9)
		l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-3", TTLSec: 3600})
		wedged(t, env, 500)
		env.busyFor(l.Lease.ID, 121*time.Minute)
		for range 15 {
			env.busyFor(l.Lease.ID, 20*time.Minute)
			if env.cd().draining {
				t.Fatalf("a second drain with no reset between, at %s", env.at(0))
			}
		}
		if ep, _ := env.episodeOf("IPHONE-1"); ep.attempts < usbAttemptsMax || !ep.wantsReset || r.n.Load() != 0 {
			t.Fatalf("episode %+v, %d resets", ep, r.n.Load())
		}
		if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
			t.Fatal(err)
		}
		env.tornDown()
		for range 3 {
			env.clock.advance(time.Minute)
			env.tickSettled()
		}
		if r.n.Load() != 1 {
			t.Fatalf("%d resets once idle", r.n.Load())
		}
	})
}

// What the due reset holds, and until when: a wanting iPhone's retry while
// the machine drains or only the hub's own work keeps it busy; nothing
// before the reset is due, nor while something in use keeps it off with no
// drain. It holds again as soon as nothing is in use, spent drain or not, so
// the hub's own retries never keep the reset off for good.
func TestCoreDeviceWedge_WhatTheResetHolds(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	p := env.s.prep
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	for _, tc := range []struct {
		name               string
		draining, reserved bool
		blocked            []string
		lastAgo            time.Duration
		wedge, held        bool
	}{
		{name: "due, idle", held: true},
		{name: "due, idle, wedge", wedge: true, held: true},
		{name: "in the gap", lastAgo: 10 * time.Minute},
		{name: "in the gap, wedge", lastAgo: 10 * time.Minute, wedge: true},
		{name: "in use, not draining", blocked: []string{"TV-1"}},
		{name: "in use, not draining, wedge", blocked: []string{"TV-1"}, wedge: true},
		{name: "reserved", reserved: true},
		{name: "draining", draining: true, blocked: []string{"TV-1"}, held: true},
		{name: "draining, wedge", draining: true, blocked: []string{"TV-1"}, wedge: true, held: true},
	} {
		p.episodes = map[string]*usbEpisode{"IPHONE-1": {attempts: 3, wantsReset: !tc.wedge, drained: true}}
		p.cd = cdState{wantedSince: now.Add(-3 * time.Hour), draining: tc.draining, reserved: tc.reserved, blockedBy: tc.blocked, wedgeDrained: true, streak: 1}
		if tc.lastAgo > 0 {
			p.cd.last = now.Add(-tc.lastAgo)
		}
		if tc.wedge {
			p.cd.wedge = []string{"IPHONE-1", "IPHONE-2"}
		}
		if got := p.cdHoldsLocked("IPHONE-1", now); got != tc.held {
			t.Errorf("%s: held %t, want %t", tc.name, got, tc.held)
		}
		if p.cdHoldsLocked("IPHONE-9", now) {
			t.Errorf("%s: holds a phone that wants no reset", tc.name)
		}
	}
	p.episodes, p.cd = nil, cdState{}
}

// The drains of one due period last coreDeviceDrainMax in all. A drain of an
// iPhone's own, begun by the 2-hour rule after a wedge's stopped early, has
// what the wedge's left. It goes on with its start when a wedge latches
// again and takes the iPhone in (EdgeApp/mason#67, QA's Q5), and once the
// time is spent a newer want drains nothing until a reset has run.
func TestCoreDeviceWedge_OwnDrainOutlivesARelatch(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	p := env.s.prep
	p.mu.Lock()
	defer p.mu.Unlock()
	due := p.now()
	p.cd.marks = map[string]*attachMark{"TV-1": {at: due, drained: true}}
	p.noteDestFailLocked("TV-1", due)
	p.noteDestFailLocked("IPHONE-1", due)
	p.cdRefreshLocked(due)
	p.cd.blockedBy = []string{"IPHONE-2"}
	p.noteSuccessLocked("IPHONE-1")
	p.cdRefreshLocked(due.Add(30 * time.Minute))
	if p.cd.wedge != nil || p.cd.draining || p.cd.wedgeDrained || p.cd.drainUsed != 30*time.Minute {
		t.Fatalf("the wedge's drain did not stop with it: %+v", p.cd)
	}
	// IPHONE-1 fails anew, its USB attempts spent.
	at := due.Add(coreDeviceDrainAfter)
	p.recs["IPHONE-1"].state = daemon.PrepFailed
	p.noteDestFailLocked("IPHONE-1", at)
	ep := p.episodeLocked("IPHONE-1")
	ep.attempts, ep.wantsReset = usbAttemptsMax, true
	p.cdRefreshLocked(at)
	end := at.Add(90 * time.Minute)
	if v := p.cdViewLocked(); v.State != daemon.ResetDraining || v.DrainEndsAt != end.UTC().Format(time.RFC3339) {
		t.Fatalf("its own drain: %+v", v)
	}
	p.noteDestFailLocked("IPHONE-2", at.Add(5*time.Minute))
	p.cdRefreshLocked(at.Add(5 * time.Minute))
	if p.cd.wedge == nil || !p.cd.draining || !p.cd.drainStart.Equal(at) {
		t.Fatalf("the wedge cut the drain short: %+v", p.cd)
	}
	p.cdRefreshLocked(end.Add(-time.Second))
	if !p.cd.draining {
		t.Fatalf("the drain ends early: %+v", p.cd)
	}
	p.cdRefreshLocked(end)
	if p.cd.draining || !p.cd.wedgeDrained || !ep.drained {
		t.Fatalf("the drain does not end: %+v", p.cd)
	}
	// A newer want, undrained, waits for an idle gap; so does its view.
	p.cd.marks["TV-1"].drained = false
	p.cdRefreshLocked(end.Add(time.Minute))
	p.forgetDestFailLocked("IPHONE-2")
	p.forgetDestFailLocked("TV-1")
	p.cdRefreshLocked(end.Add(3 * time.Hour))
	if v := p.cdViewLocked(); p.cd.wedge != nil || v.State != daemon.ResetWanted || v.DrainAt != "" {
		t.Fatalf("a drain past the due period's time: %+v", v)
	}
}

// A wedge that ends and latches again, over and over, while a marked Apple TV
// keeps the want and a lease goes on, drains the machine for 2 hours in all;
// the reset that then runs allows as much again.
func TestCoreDeviceWedge_RelatchedDrainsShareTheTime(t *testing.T) {
	env, f, r := newWedgeEnv(t)
	addIPhone(env, f, "IPHONE-3", 9)
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-3", TTLSec: 3600})
	fail := func() {
		t.Helper()
		env.failOn("IPHONE-1", 1)
		env.failOn("IPHONE-2", 1)
		if env.wedgeOf() == nil {
			t.Fatal("no wedge")
		}
	}
	heal := func() {
		t.Helper()
		for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
			env.s.prep.setFaults(id, 0)
			if code, de, _ := postPrepare(t, env.local, id); code != http.StatusOK {
				t.Fatal(code, de)
			}
			env.settled()
		}
		if env.wedgeOf() != nil || env.cd().draining || env.cd().wantedSince.IsZero() {
			t.Fatalf("healed: %+v", env.cd())
		}
	}
	env.attachFails("TV-1")
	fail()
	due := resetOf(env, "TV-1").DueAt
	env.busyFor(l.Lease.ID, 55*time.Minute)
	heal()
	env.busyFor(l.Lease.ID, 2*time.Minute)
	fail()
	env.busyFor(l.Lease.ID, 60*time.Minute)
	heal()
	fail()
	v := resetOf(env, "TV-1")
	if v.State != daemon.ResetDraining || v.DueAt != due || v.DrainAt != env.at(0) || v.DrainEndsAt != env.at(5*time.Minute) {
		t.Fatalf("5 minutes are left: %+v", v)
	}
	env.busyFor(l.Lease.ID, 5*time.Minute)
	for range 9 {
		if v := resetOf(env, "TV-1"); v.State != daemon.ResetWanted || v.DrainAt != "" {
			t.Fatalf("drains past 2 hours in all: %+v", v)
		}
		env.busyFor(l.Lease.ID, 20*time.Minute)
	}
	if r.n.Load() != 0 {
		t.Fatalf("%d resets under a lease", r.n.Load())
	}
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	env.tickSettled()
	if cd := env.cd(); r.n.Load() != 1 || cd.drainUsed != 0 || cd.wedgeDrained {
		t.Fatalf("%d resets, %+v", r.n.Load(), cd)
	}
}

// Only devices that can fail count toward the threshold: an Apple TV listed
// not ready (off, or not paired with this Mac) and one that is not shared do
// not, and a marked one does, listed or not, its failure noted or not.
func TestCoreDeviceWedge_ThresholdCountsUsableDevices(t *testing.T) {
	env, _, _ := newCDEnv(t)
	spareAppleTVs(env, 3)
	for i := 1; i <= 3; i++ {
		env.setReady(fmt.Sprintf("SPARE-TV-%d", i), false)
	}
	env.mu.Lock()
	env.phones = append(env.phones,
		daemon.DeviceInfo{ID: "PRIVATE-TV-1", Platform: "ios", Kind: "tv", Name: "Private TV", State: "connected", Ready: true},
		daemon.DeviceInfo{ID: "PRIVATE-TV-2", Platform: "ios", Kind: "tv", Name: "Private TV", State: "connected", Ready: true})
	env.mu.Unlock()
	env.listAll()
	if n := env.appleCount(); n != 2 {
		t.Fatalf("%d Apple devices, want the two iPhones", n)
	}
	wedged(t, env, 0)

	env, _, _ = newWedgeEnv(t)
	p := env.s.prep
	p.mu.Lock()
	p.cd.marks = map[string]*attachMark{"TV-1": {at: p.now()}}
	p.mu.Unlock()
	env.mu.Lock()
	env.tv = false
	env.mu.Unlock()
	env.listAll()
	if n := env.appleCount(); n != 3 {
		t.Fatalf("%d Apple devices with a marked TV unplugged, want 3", n)
	}
}

// A wake that answers a state a restart cannot fix ends the iPhone's earlier
// destination failure and leaves its record ready: another iPhone's failure
// alone does not wedge the machine. A wake that fails for any other reason
// leaves the note.
func TestCoreDeviceWedge_LockedWake(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	wake := func(text string) {
		t.Helper()
		env.setIOS(func(context.Context, string, func()) (map[string]any, error) { return nil, errors.New(text) })
		if !env.s.prep.queueWake("IPHONE-1", "test") {
			t.Fatal("no wake was queued")
		}
		env.settled()
		if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady || rec.address == nil {
			t.Fatalf("a wake changed the record: %+v", rec)
		}
	}
	wake(realDest)
	if !env.destFailed("IPHONE-1") {
		t.Fatal("not noted")
	}
	wake("WDA failed to start: create session: connection refused")
	if !env.destFailed("IPHONE-1") {
		t.Fatal("a session's failure ended the note")
	}
	wake(ineligible("Lab iPhone is not trusted"))
	if env.destFailed("IPHONE-1") {
		t.Fatal("not trusted, its failure is still noted")
	}
	env.noteDestFail("IPHONE-2")
	if w := env.wedgeOf(); w != nil {
		t.Fatalf("one failure wedged the machine: %v", w)
	}
	// In a latched wedge, it leaves it.
	wake(realDest)
	if env.wedgeOf() == nil || env.cd().wantedSince.IsZero() {
		t.Fatal("no wedge")
	}
	wake(ineligible("Lab iPhone is locked"))
	if env.wedgeOf() != nil || !env.cd().wantedSince.IsZero() {
		t.Fatalf("locked, it is still in the wedge: %+v", env.cd())
	}
}

// Two recent failures among five devices do not wedge the machine; a healthy
// TV going off leaves four, and the listing that shows it latches the wedge,
// once, with the want and the drain a noted failure's has, before any phone
// is re-enumerated. Failures over 10 minutes old latch nothing, nor does a
// listing while the reset runs.
func TestCoreDeviceWedge_LatchedByAListing(t *testing.T) {
	five := func(t *testing.T) (*prepEnv, *usbFake) {
		env, f, _ := newWedgeEnv(t)
		spareAppleTVs(env, 2)
		env.failOn("IPHONE-1", 1)
		env.failOn("IPHONE-2", 1)
		if n := env.appleCount(); n != 5 || env.wedgeOf() != nil {
			t.Fatalf("%d Apple devices, wedge %v", n, env.wedgeOf())
		}
		env.setReady("SPARE-TV-1", false)
		return env, f
	}
	t.Run("latches once", func(t *testing.T) {
		env, f := five(t)
		env.lease(env.remote, daemon.LeaseRequest{Device: "TV-1", TTLSec: 3600})
		env.clock.advance(usbFailedAge)
		logged := captureLog(t)
		env.listAll()
		ids := []string{"IPHONE-1", "IPHONE-2"}
		if w := env.wedgeOf(); !slices.Equal(w, ids) {
			t.Fatalf("wedge %v", w)
		}
		now := env.at(0)
		if v := resetOf(env, "IPHONE-1"); v == nil || v.State != daemon.ResetDraining || !slices.Equal(v.Wedge, ids) || v.WantedSince != now || v.DrainAt != now {
			t.Fatalf("reset %+v", v)
		}
		env.clock.advance(time.Second)
		env.listAll()
		if n := strings.Count(logged(), "this machine's CoreDevice looks wedged: "); n != 1 || f.helped() != 0 {
			t.Fatalf("latched %d times, %d re-enumerations", n, f.helped())
		}
	})
	t.Run("old failures", func(t *testing.T) {
		env, _ := five(t)
		p := env.s.prep
		p.mu.Lock()
		for id := range p.cd.destFails {
			p.cd.destFails[id] = p.now().Add(-wedgeWindow)
		}
		p.mu.Unlock()
		env.listAll()
		if w := env.wedgeOf(); w != nil {
			t.Fatalf("wedge %v", w)
		}
	})
	t.Run("during the reset", func(t *testing.T) {
		env, _ := five(t)
		setResetting := func(on bool) {
			env.s.prep.mu.Lock()
			env.s.prep.cd.resetting = on
			env.s.prep.mu.Unlock()
		}
		setResetting(true)
		env.listAll()
		if w := env.wedgeOf(); w != nil {
			t.Fatalf("wedge %v", w)
		}
		setResetting(false)
		env.listAll()
		if env.wedgeOf() == nil {
			t.Fatal("no wedge once the reset ended")
		}
	})
}

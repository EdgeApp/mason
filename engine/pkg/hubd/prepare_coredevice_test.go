package hubd

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// fakeReset stands in for the restart of CoreDeviceService: it counts its
// runs, answers err, and, while gate is set, blocks until it is closed.
type fakeReset struct {
	n       atomic.Int32
	mu      sync.Mutex
	err     error
	gate    chan struct{}
	entered chan struct{}
}

func (r *fakeReset) run(ctx context.Context) error {
	r.n.Add(1)
	r.mu.Lock()
	gate, entered, err := r.gate, r.entered, r.err
	r.mu.Unlock()
	if gate != nil {
		close(entered)
		select {
		case <-gate:
		case <-ctx.Done():
		}
	}
	return err
}

// block makes the next run wait until release is called.
func (r *fakeReset) block() (entered <-chan struct{}, release func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.gate, r.entered = make(chan struct{}), make(chan struct{})
	gate := r.gate
	var once sync.Once
	return r.entered, func() { once.Do(func() { close(gate) }) }
}

// newCDEnv is a USB env with a second prepared iPhone (IPHONE-2, DeviceID
// 8) and a fake CoreDevice reset.
func newCDEnv(t *testing.T, mutate ...func(*daemon.Config)) (*prepEnv, *usbFake, *fakeReset) {
	t.Helper()
	env, f := newUSBEnv(t, mutate...)
	addIPhone(env, f, "IPHONE-2", 8)
	r := &fakeReset{}
	env.s.prep.resetCoreDevice = r.run
	return env, f, r
}

// exhaust fails id on its destination through three USB attempts, with
// extra faults armed beyond the four they spend, and returns once the
// third attempt's preparation failed: the reset is wanted.
func exhaust(t *testing.T, env *prepEnv, f *usbFake, id string, extra int) {
	t.Helper()
	helped := f.helped()
	env.failOn(id, 4)
	// The fault endpoint takes at most 10; the rest are set directly.
	env.s.prep.setFaults(id, 3+extra)
	for _, gap := range []time.Duration{30 * time.Second, 5 * time.Minute, 15 * time.Minute} {
		env.clock.advance(gap)
		env.listAll()
	}
	ep, _ := env.episodeOf(id)
	if r, _ := env.recOf(id); f.helped() != helped+3 || ep.attempts != 3 || r.state != daemon.PrepFailed {
		t.Fatalf("%s after three attempts: %d helps, episode %+v, record %+v", id, f.helped()-helped, ep, r)
	}
}

// resetOf is id's listed CoreDevice reset, nil when it has none.
func resetOf(env *prepEnv, id string) *daemon.CoreDeviceReset {
	d := env.device(id)
	if d.Prep == nil || d.Prep.Recovery == nil {
		return nil
	}
	return d.Prep.Recovery.CoreDeviceReset
}

// tickSettled runs a tick and waits for what it started.
func (e *prepEnv) tickSettled() {
	e.t.Helper()
	e.s.prep.tick()
	e.settled()
}

// tornDown waits for the teardowns of the leases that ended, and what they
// left running. A release of an iPhone whose address is due reads it on a
// teardown of its own; one whose address is not due queues a wake once its
// teardown is done. Either holds the phone until done, so a tick before it
// ends finds the machine busy.
func (e *prepEnv) tornDown() {
	e.t.Helper()
	if !e.s.teardowns.wait(20 * time.Second) {
		e.t.Fatal("a lease's teardown still runs")
	}
	e.settled()
}

// The third attempt that does not heal an iPhone makes the reset wanted,
// listed on that iPhone alone; the next tick on an idle machine restarts
// CoreDeviceService and prepares every iPhone again, and the want ends
// once they are ready.
func TestCoreDeviceReset_RunsWhenIdleAndHeals(t *testing.T) {
	env, f, r := newCDEnv(t)
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 0)
	wantedAt := env.at(0)
	d := env.device("IPHONE-1")
	if d.Prep.Recovery == nil || d.Prep.Recovery.USBAttempts != 3 || d.Prep.Recovery.NextUSBAttemptAt != env.at(30*time.Minute) {
		t.Fatalf("recovery %+v", d.Prep.Recovery)
	}
	v := d.Prep.Recovery.CoreDeviceReset
	if v == nil || v.State != daemon.ResetWanted || !slices.Equal(v.Devices, []string{"IPHONE-1"}) || v.WantedSince != wantedAt ||
		v.DueAt != wantedAt || v.DrainAt != env.at(2*time.Hour) || v.LastResetAt != "" {
		t.Fatalf("reset %+v", v)
	}
	env.logPrep("wanted", "IPHONE-1")
	if d2 := env.device("IPHONE-2"); d2.Prep.Recovery != nil || !d2.Available {
		t.Fatalf("IPHONE-2 %+v available %t", d2.Prep.Recovery, d2.Available)
	}
	sessions := env.sessions.Load()
	env.tickSettled()
	if r.n.Load() != 1 || env.sessions.Load() != sessions+2 {
		t.Fatalf("%d resets, %d preparations", r.n.Load(), env.sessions.Load()-sessions)
	}
	for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
		if rec, _ := env.recOf(id); rec.state != daemon.PrepReady {
			t.Fatalf("%s after the reset: %+v", id, rec)
		}
		if d := env.device(id); d.Prep.Recovery != nil || !d.Available {
			t.Fatalf("%s listed %+v available %t", id, d.Prep.Recovery, d.Available)
		}
	}
	if _, ok := env.episodeOf("IPHONE-1"); ok {
		t.Fatal("ready kept the episode")
	}
	log := logged()
	for _, want := range []string{
		"prepare: CoreDevice reset wanted for IPHONE-1: 3 USB recovery attempts have not made it ready",
		"prepare: CoreDevice reset for IPHONE-1: restarting CoreDeviceService",
		"prepare: CoreDevice reset: devicectl answers again after",
		"prepare: preparing 2 iPhones again after the CoreDevice reset",
		"prepare: CoreDevice reset no longer wanted: every device that wanted it is ready, gone, no longer shared or listed not ready, or had its attach mark cleared",
	} {
		if countIn(log, want) != 1 {
			t.Fatalf("%q logged %d times:\n%s", want, countIn(log, want), log)
		}
	}
	// Nothing wants it now.
	env.clock.advance(time.Hour)
	env.tickSettled()
	if r.n.Load() != 1 {
		t.Fatalf("%d resets", r.n.Load())
	}
}

// The tick that starts a reset does nothing else, even when the reset has
// ended by the time it looks: maybeReset says it started one, and, with
// nothing wanted, that it did not.
func TestCoreDeviceReset_StartedIsReportedOnceItEnded(t *testing.T) {
	env, f, r := newCDEnv(t)
	if env.s.prep.maybeReset() {
		t.Fatal("started a reset nothing wants")
	}
	exhaust(t, env, f, "IPHONE-1", 0)
	started := env.s.prep.maybeReset()
	env.settled()
	if !started || r.n.Load() != 1 || env.s.prep.resettingNow() {
		t.Fatalf("started %t, %d resets, resetting %t", started, r.n.Load(), env.s.prep.resettingNow())
	}
	if env.s.prep.maybeReset() {
		t.Fatal("started a second reset")
	}
}

// The want lasts until every iPhone that wants it is ready: one that heals
// leaves the list, and the last one's healing ends it before any reset.
func TestCoreDeviceReset_EveryPhoneMustHeal(t *testing.T) {
	env, f, r := newCDEnv(t)
	// Five Apple devices: two failing phones do not wedge the machine
	// (prepare_wedge.go), so this is the per-phone USB path.
	spareAppleTVs(env, 3)
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 1)
	exhaust(t, env, f, "IPHONE-2", 0)
	if v := resetOf(env, "IPHONE-1"); v == nil || !slices.Equal(v.Devices, []string{"IPHONE-1", "IPHONE-2"}) {
		t.Fatalf("reset %+v", v)
	}
	if code, de, _ := postPrepare(t, env.local, "IPHONE-2"); code != 200 {
		t.Fatalf("retry IPHONE-2: %d %v", code, de)
	}
	env.settled()
	if v := resetOf(env, "IPHONE-1"); v == nil || !slices.Equal(v.Devices, []string{"IPHONE-1"}) {
		t.Fatalf("after IPHONE-2 healed: %+v", v)
	}
	if resetOf(env, "IPHONE-2") != nil {
		t.Fatal("a healed iPhone lists the reset")
	}
	for range 2 {
		if code, de, _ := postPrepare(t, env.local, "IPHONE-1"); code != 200 {
			t.Fatalf("retry IPHONE-1: %d %v", code, de)
		}
		env.settled()
	}
	if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady || resetOf(env, "IPHONE-1") != nil {
		t.Fatalf("IPHONE-1 %+v, reset %+v", rec, resetOf(env, "IPHONE-1"))
	}
	env.tickSettled()
	if r.n.Load() != 0 || countIn(logged(), "CoreDevice reset no longer wanted") != 1 {
		t.Fatalf("%d resets; log:\n%s", r.n.Load(), logged())
	}
}

// The third attempt's own hold and the preparation after it may still heal
// the phone: nothing wants a reset meanwhile, and a phone that third
// attempt heals never wanted one.
func TestCoreDeviceReset_NotWantedDuringTheThirdAttempt(t *testing.T) {
	env, f, r := newCDEnv(t)
	logged := captureLog(t)
	env.failOn("IPHONE-1", 4)
	// Attempts 1 and 2 fail; the third heals it.
	env.s.prep.setFaults("IPHONE-1", 2)
	for _, gap := range []time.Duration{30 * time.Second, 5 * time.Minute} {
		env.clock.advance(gap)
		env.listAll()
	}
	entered, release := blockHelp(f)
	defer release()
	env.clock.advance(15 * time.Minute)
	if _, err := env.local.Devices(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	<-entered
	if ep, _ := env.episodeOf("IPHONE-1"); ep.attempts != 3 || !ep.inFlight {
		t.Fatalf("episode %+v", ep)
	}
	d := env.device("IPHONE-1")
	if d.Prep.Recovery == nil || d.Prep.Recovery.USBAttempts != 3 || d.Prep.Recovery.CoreDeviceReset != nil {
		t.Fatalf("during the third attempt: %+v", d.Prep.Recovery)
	}
	release()
	env.settled()
	if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady || resetOf(env, "IPHONE-1") != nil {
		t.Fatalf("after the third attempt: %+v, %+v", rec, resetOf(env, "IPHONE-1"))
	}
	env.tickSettled()
	if r.n.Load() != 0 || strings.Contains(logged(), "CoreDevice reset") {
		t.Fatalf("%d resets; log:\n%s", r.n.Load(), logged())
	}
}

// A phone whose preparation after the third attempt fails on a state a
// restart cannot fix (it is locked) never wants the reset, and neither
// does its 5-minute retry that fails the same way.
func TestCoreDeviceReset_LockedPhoneWantsNone(t *testing.T) {
	env, f, r := newCDEnv(t)
	logged := captureLog(t)
	env.failOn("IPHONE-1", 4)
	env.s.prep.setFaults("IPHONE-1", 2)
	for _, gap := range []time.Duration{30 * time.Second, 5 * time.Minute} {
		env.clock.advance(gap)
		env.listAll()
	}
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		return nil, errors.New(ineligible("Lab iPhone is locked"))
	})
	env.clock.advance(15 * time.Minute)
	env.listAll()
	ep, _ := env.episodeOf("IPHONE-1")
	rec, _ := env.recOf("IPHONE-1")
	if f.helped() != 3 || ep.attempts != 3 || ep.wantsReset || rec.state != daemon.PrepFailed || rec.destination {
		t.Fatalf("after the third attempt: %d helps, episode %+v, record %+v", f.helped(), ep, rec)
	}
	if resetOf(env, "IPHONE-1") != nil {
		t.Fatalf("wanted: %+v", resetOf(env, "IPHONE-1"))
	}
	env.clock.advance(5 * time.Minute)
	env.tickSettled()
	env.clock.advance(3 * time.Hour)
	env.tickSettled()
	if ep, _ := env.episodeOf("IPHONE-1"); ep.wantsReset || r.n.Load() != 0 || strings.Contains(logged(), "CoreDevice reset") {
		t.Fatalf("episode %+v, %d resets; log:\n%s", ep, r.n.Load(), logged())
	}
}

// A phone that wants the reset and is no longer shared (its record is
// dropped; nothing would prepare it after a reset) wants it no more.
func TestCoreDeviceReset_UnsharedPhoneWantsNone(t *testing.T) {
	env, f, r := newCDEnv(t)
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 20)
	if resetOf(env, "IPHONE-1") == nil {
		t.Fatal("the reset is not wanted")
	}
	env.rewrite(strings.Replace(prepShared, `{"id": "IPHONE-1"}`, `{"id": "IPHONE-2"}, {"id": "IPHONE-3"}`, 1))
	env.listAll()
	if _, ok := env.recOf("IPHONE-1"); ok {
		t.Fatal("the unshared phone kept its record")
	}
	env.s.prep.mu.Lock()
	v := env.s.prep.cdViewLocked()
	env.s.prep.mu.Unlock()
	if v != nil {
		t.Fatalf("still wanted: %+v", v)
	}
	env.clock.advance(3 * time.Hour)
	env.tickSettled()
	if r.n.Load() != 0 || countIn(logged(), "CoreDevice reset no longer wanted") != 1 || strings.Contains(logged(), "draining") {
		t.Fatalf("%d resets; log:\n%s", r.n.Load(), logged())
	}
}

// The reset waits for every Apple device of the machine to be idle and
// for no reservation of one to start within 2 minutes. Android does not
// count, and neither does a screen capture kept between leases, which
// nobody holds: on an iPhone below iOS 27 it lasts as long as the engine,
// so it would hold the reset, and a drain, off for good.
func TestCoreDeviceReset_WaitsForTheMachine(t *testing.T) {
	ctx := context.Background()
	cases := []struct {
		name  string
		busy  func(env *prepEnv) (undo func())
		waits string // "" when the reset runs at once
	}{
		{"another iPhone leased", func(env *prepEnv) func() {
			l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 3600})
			return func() { _, _ = env.remote.ReleaseLease(ctx, l.Lease.ID) }
		}, "IPHONE-2 is in use"},
		{"the Apple TV leased", func(env *prepEnv) func() {
			env.mu.Lock()
			env.tv = true
			env.mu.Unlock()
			env.listAll()
			l := env.lease(env.remote, daemon.LeaseRequest{Device: "TV-1", TTLSec: 3600})
			return func() { _, _ = env.remote.ReleaseLease(ctx, l.Lease.ID) }
		}, "TV-1 is in use"},
		{"a reservation within 2 minutes", func(env *prepEnv) func() {
			l := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-2", StartAt: env.at(110 * time.Second), TTLSec: 600})
			return func() { _, _ = env.remote.ReleaseLease(ctx, l.ID) }
		}, "IPHONE-2 has a reservation starting at"},
		{"a kept screen capture", func(env *prepEnv) func() {
			env.s.prep.mu.Lock()
			env.s.prep.keptCapture = func(udid string) bool { return udid == "IPHONE-2" }
			env.s.prep.mu.Unlock()
			return func() {
				env.s.prep.mu.Lock()
				env.s.prep.keptCapture = func(string) bool { return false }
				env.s.prep.mu.Unlock()
			}
		}, ""},
		{"a reservation 3 minutes away", func(env *prepEnv) func() {
			env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-2", StartAt: env.at(3 * time.Minute), TTLSec: 600})
			return func() {}
		}, ""},
		{"an Android phone leased", func(env *prepEnv) func() {
			env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 3600})
			return func() {}
		}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			env, f, r := newCDEnv(t)
			logged := captureLog(t)
			exhaust(t, env, f, "IPHONE-1", 20)
			undo := tc.busy(env)
			env.tickSettled()
			if tc.waits == "" {
				if r.n.Load() != 1 {
					t.Fatalf("%d resets", r.n.Load())
				}
				return
			}
			if r.n.Load() != 0 || !strings.Contains(logged(), "prepare: CoreDevice reset waits for this machine's Apple devices to be idle: "+tc.waits) {
				t.Fatalf("%d resets; log:\n%s", r.n.Load(), logged())
			}
			env.tickSettled()
			if countIn(logged(), "CoreDevice reset waits") != 1 {
				t.Fatal("the wait was logged again")
			}
			undo()
			env.sweep()
			env.tornDown()
			env.tickSettled()
			if r.n.Load() != 1 {
				t.Fatalf("%d resets once idle", r.n.Load())
			}
		})
	}
}

// A leased Apple device the latest listing missed still keeps the reset
// off, and a reservation of one whose start comes during the reset waits
// for it.
func TestCoreDeviceReset_UnlistedLeasedAppleDeviceCounts(t *testing.T) {
	ctx := context.Background()
	env, f, r := newCDEnv(t)
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 20)
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 3600})
	env.mu.Lock()
	var kept []daemon.DeviceInfo
	for _, d := range env.phones {
		if d.ID != "IPHONE-2" {
			kept = append(kept, d)
		}
	}
	env.phones = kept
	env.mu.Unlock()
	env.listAll()
	if _, ok := env.recOf("IPHONE-2"); ok {
		t.Fatal("the unlisted iPhone kept its record")
	}
	env.tickSettled()
	if r.n.Load() != 0 || !strings.Contains(logged(), "CoreDevice reset waits for this machine's Apple devices to be idle: IPHONE-2 is in use") {
		t.Fatalf("%d resets; log:\n%s", r.n.Load(), logged())
	}
	if _, err := env.remote.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.sweep()
	entered, release := r.block()
	defer release()
	go env.s.prep.tick()
	<-entered
	if !env.s.prep.cdBlocks("IPHONE-2") {
		t.Fatal("the reset does not hold the unlisted iPhone")
	}
	release()
	env.settled()
	if r.n.Load() != 1 {
		t.Fatalf("%d resets once idle", r.n.Load())
	}
}

// A reset with no idle gap 2 hours after it is due drains the machine: a
// new lease of an Apple device is DEVICE_IN_USE with the reset in its
// details, a lease of the leased iPhone that holds the reset off names
// its holder, an Android lease is granted, and a reservation whose start
// comes waits. Once the last lease ends the reset runs, the reservation
// starts on the iPhone prepared after it, and the episode never drains
// the machine again.
func TestCoreDeviceReset_DrainsAfterTwoHours(t *testing.T) {
	ctx := context.Background()
	env, f, r := newCDEnv(t)
	logged := captureLog(t)
	addIPhone(env, f, "IPHONE-3", 9)
	exhaust(t, env, f, "IPHONE-1", 40)
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 3 * 3600})
	env.clock.advance(2*time.Hour - time.Minute)
	env.tickSettled()
	if v := resetOf(env, "IPHONE-1"); v == nil || v.State != daemon.ResetWanted || !env.device("IPHONE-3").Available {
		t.Fatalf("before 2 hours: %+v", v)
	}
	env.clock.advance(time.Minute)
	env.tickSettled()
	d3 := env.device("IPHONE-3")
	if d3.Available || d3.Prep.Recovery == nil || d3.Prep.Recovery.CoreDeviceReset == nil || d3.Prep.Recovery.CoreDeviceReset.State != daemon.ResetDraining {
		t.Fatalf("IPHONE-3 while draining: %+v available %t", d3.Prep, d3.Available)
	}
	env.logPrep("draining", "IPHONE-3")
	if p := env.device("PIXEL-1").Prep; p == nil || p.Recovery != nil {
		t.Fatalf("PIXEL-1 while draining: %+v", p)
	}
	_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "IPHONE-3", TTLSec: 60})
	de := wantErrCode(t, err, daemon.CodeDeviceInUse)
	if !strings.Contains(de.Message, "device IPHONE-3: this machine is draining for a CoreDevice reset for IPHONE-1") || de.Details["coreDeviceReset"] == nil {
		t.Fatalf("lease while draining: %s %v", de.Message, de.Details)
	}
	wantHeld(t, de, daemon.HeldByCoreDeviceReset, d3.Prep.Recovery.CoreDeviceReset.DrainAt)
	t.Logf("lease IPHONE-3: %s", de.Message)
	// The leased iPhone that keeps the reset off says who holds it.
	_, err = env.local.AcquireLease(ctx, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 60})
	de = wantErrCode(t, err, daemon.CodeDeviceInUse)
	wantHeld(t, de, daemon.HeldByLease, "")
	if de.Details["holder"] != l.Lease.Holder || l.Lease.Holder == "" || !strings.HasPrefix(de.Message, "device IPHONE-2 is leased by ") {
		t.Fatalf("lease of the leased IPHONE-2 while draining: %s %v", de.Message, de.Details)
	}
	if _, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Platform: "ios", Kind: "device"}, TTLSec: 60}); err == nil {
		t.Fatal("a selector lease took an iPhone while draining")
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 60})
	res := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-3", StartAt: env.at(time.Minute), TTLSec: 600})
	env.clock.advance(time.Minute)
	env.sweep()
	if got, err := env.remote.Lease(ctx, res.ID); err != nil || got.Lease.State != daemon.LeaseScheduled {
		t.Fatalf("the reservation while draining: %+v %v", got, err)
	}
	if r.n.Load() != 0 {
		t.Fatal("reset while IPHONE-2 is leased")
	}
	if _, err := env.remote.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.sweep()
	env.tornDown()
	env.tickSettled()
	if r.n.Load() != 1 || !strings.Contains(logged(), "prepare: CoreDevice reset for IPHONE-1 after draining the machine") {
		t.Fatalf("%d resets; log:\n%s", r.n.Load(), logged())
	}
	env.sweep()
	if got, err := env.remote.Lease(ctx, res.ID); err != nil || got.Lease.State != daemon.LeaseActive {
		t.Fatalf("the reservation after the reset: %+v %v", got, err)
	}
	if v := resetOf(env, "IPHONE-1"); v == nil || v.State != daemon.ResetWanted || v.LastResetAt == "" {
		t.Fatalf("still failing after the reset: %+v", v)
	}
	// Busy for hours again: no second drain for this episode.
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 3 * 3600})
	for range 4 {
		env.clock.advance(time.Hour)
		env.tickSettled()
	}
	if v := resetOf(env, "IPHONE-1"); v == nil || v.State != daemon.ResetWanted || r.n.Load() != 1 {
		t.Fatalf("after 4 more hours busy: %+v, %d resets", v, r.n.Load())
	}
	if n := countIn(logged(), "prepare: draining this machine for the CoreDevice reset for IPHONE-1"); n != 1 {
		t.Fatalf("drained %d times", n)
	}
}

// Resets start at least 30 minutes apart, and a failed restart still
// prepares the iPhones again and is listed.
func TestCoreDeviceReset_ThirtyMinutesApart(t *testing.T) {
	env, f, r := newCDEnv(t)
	r.err = errors.New("pkill -U 501 -x CoreDeviceService: exit status 2: no permission")
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 40)
	first := env.clock.now()
	env.tickSettled()
	v := resetOf(env, "IPHONE-1")
	if r.n.Load() != 1 || v == nil || v.LastResetError != "pkill -U 501 -x CoreDeviceService: exit status 2: no permission" ||
		v.DueAt != first.Add(30*time.Minute).UTC().Format(time.RFC3339) {
		t.Fatalf("%d resets, %+v", r.n.Load(), v)
	}
	if !strings.Contains(logged(), "prepare: CoreDevice reset failed after") {
		t.Fatalf("log:\n%s", logged())
	}
	env.clock.advance(30*time.Minute - time.Second)
	env.tickSettled()
	if r.n.Load() != 1 {
		t.Fatalf("%d resets before 30 minutes", r.n.Load())
	}
	env.clock.advance(time.Second)
	env.tickSettled()
	if r.n.Load() != 2 {
		t.Fatalf("at 30 minutes: %d resets", r.n.Load())
	}
	if ep, _ := env.episodeOf("IPHONE-1"); ep.resets != 2 || ep.drained {
		t.Fatalf("episode %+v", ep)
	}
}

// Each reset that has not ended the want doubles the gap to the next: 30
// minutes, 1 hour, 2 hours, then every 4 hours; dueAt says when. The want's
// end puts the gap back to 30 minutes.
func TestCoreDeviceReset_BacksOff(t *testing.T) {
	env, f, r := newCDEnv(t)
	exhaust(t, env, f, "IPHONE-1", 60)
	reset := func() {
		env.s.prep.maybeReset()
		env.settled()
	}
	reset()
	if r.n.Load() != 1 {
		t.Fatalf("%d resets", r.n.Load())
	}
	last := env.clock.now()
	for i, gap := range []time.Duration{30 * time.Minute, time.Hour, 2 * time.Hour, 4 * time.Hour, 4 * time.Hour} {
		if v := resetOf(env, "IPHONE-1"); v == nil || v.DueAt != last.Add(gap).UTC().Format(time.RFC3339) {
			t.Fatalf("after reset %d: %+v, want due %s later", i+1, v, gap)
		}
		env.clock.advance(gap - time.Second)
		reset()
		if int(r.n.Load()) != i+1 {
			t.Fatalf("%d resets a second before the gap of %s", r.n.Load(), gap)
		}
		env.clock.advance(time.Second)
		reset()
		if int(r.n.Load()) != i+2 {
			t.Fatalf("%d resets after the gap of %s", r.n.Load(), gap)
		}
		last = env.clock.now()
	}
	env.s.prep.setFaults("IPHONE-1", 0)
	if code, de, _ := postPrepare(t, env.local, "IPHONE-1"); code != 200 {
		t.Fatalf("retry: %d %v", code, de)
	}
	env.settled()
	env.s.prep.mu.Lock()
	streak, v := env.s.prep.cd.streak, env.s.prep.cdViewLocked()
	env.s.prep.mu.Unlock()
	if v != nil || streak != 0 || coreDeviceGapAfter(streak) != coreDeviceGap {
		t.Fatalf("after healing: %+v, streak %d", v, streak)
	}
}

// The want lasts as long as the episode, not the record: a wanting phone
// listed not ready for a moment loses its record, yet the reset stays
// wanted with its start and its streak, so the next gap still doubles.
func TestCoreDeviceReset_WantOutlivesADroppedRecord(t *testing.T) {
	env, f, r := newCDEnv(t)
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 60)
	reset := func() {
		env.s.prep.maybeReset()
		env.settled()
	}
	setReady := func(ready bool) {
		env.mu.Lock()
		for i := range env.phones {
			if env.phones[i].ID == "IPHONE-1" {
				env.phones[i].Ready = ready
			}
		}
		env.mu.Unlock()
		env.listAll()
	}
	view := func() (*daemon.CoreDeviceReset, int) {
		env.s.prep.mu.Lock()
		defer env.s.prep.mu.Unlock()
		return env.s.prep.cdViewLocked(), env.s.prep.cd.streak
	}
	wantedSince := env.at(0)
	reset()
	env.clock.advance(30 * time.Minute)
	reset()
	last := env.clock.now()
	if v, streak := view(); r.n.Load() != 2 || streak != 2 || v == nil || v.DueAt != last.Add(time.Hour).UTC().Format(time.RFC3339) {
		t.Fatalf("%d resets, streak %d, %+v", r.n.Load(), streak, v)
	}
	env.clock.advance(10 * time.Minute)
	setReady(false)
	if _, ok := env.recOf("IPHONE-1"); ok {
		t.Fatal("the phone listed not ready kept its record")
	}
	v, streak := view()
	if v == nil || !slices.Equal(v.Devices, []string{"IPHONE-1"}) || v.WantedSince != wantedSince || streak != 2 ||
		v.DueAt != last.Add(time.Hour).UTC().Format(time.RFC3339) {
		t.Fatalf("with no record: %+v, streak %d", v, streak)
	}
	setReady(true)
	if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepFailed {
		t.Fatalf("listed ready again: %+v", rec)
	}
	env.clock.advance(50*time.Minute - time.Second)
	reset()
	if r.n.Load() != 2 {
		t.Fatalf("%d resets before the doubled gap", r.n.Load())
	}
	env.clock.advance(time.Second)
	reset()
	if v, streak := view(); r.n.Load() != 3 || streak != 3 || v == nil || v.WantedSince != wantedSince ||
		v.DueAt != env.clock.now().Add(2*time.Hour).UTC().Format(time.RFC3339) {
		t.Fatalf("%d resets, streak %d, %+v", r.n.Load(), streak, v)
	}
	if strings.Contains(logged(), "CoreDevice reset no longer wanted") {
		t.Fatalf("log:\n%s", logged())
	}
}

// A phone that wants the reset and stays listed not ready (left
// untrusted, or rebooted and locked) needs a person: past a brief
// re-enumeration it wants the reset no more, so the machine neither resets
// nor drains for it. Listed ready again, it is prepared, and a failure on
// its destination wants the reset again.
func TestCoreDeviceReset_NotReadyPhoneStopsWanting(t *testing.T) {
	env, f, r := newCDEnv(t)
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 60)
	setReady := func(ready bool) {
		env.mu.Lock()
		for i := range env.phones {
			if env.phones[i].ID == "IPHONE-1" {
				env.phones[i].Ready = ready
			}
		}
		env.mu.Unlock()
		env.listAll()
	}
	view := func() *daemon.CoreDeviceReset {
		env.s.prep.mu.Lock()
		defer env.s.prep.mu.Unlock()
		return env.s.prep.cdViewLocked()
	}
	setReady(false)
	env.clock.advance(usbAbsentEnd)
	env.listAll()
	if v := view(); v == nil || !slices.Equal(v.Devices, []string{"IPHONE-1"}) {
		t.Fatalf("the want ended within a re-enumeration: %+v", v)
	}
	for range 8 {
		env.clock.advance(time.Hour)
		env.tickSettled()
	}
	v := view()
	ep, _ := env.episodeOf("IPHONE-1")
	if v != nil || ep.wantsReset || r.n.Load() != 0 || strings.Contains(logged(), "draining") ||
		countIn(logged(), "it no longer wants a CoreDevice reset") != 1 {
		t.Fatalf("listed not ready: %+v, episode %+v, %d resets; log:\n%s", v, ep, r.n.Load(), logged())
	}
	setReady(true)
	rec, _ := env.recOf("IPHONE-1")
	if rec.state != daemon.PrepFailed || !rec.destination {
		t.Fatalf("listed ready again: %+v", rec)
	}
	if v := resetOf(env, "IPHONE-1"); v == nil || !slices.Equal(v.Devices, []string{"IPHONE-1"}) {
		t.Fatalf("not wanted again: %+v", v)
	}
}

// A drain that has not let the reset run within 2 hours (a lease that
// keeps renewing holds it up, named in blockedBy) ends: new leases are
// taken again, the episode counts as drained, and the reset waits for an
// idle gap.
func TestCoreDeviceReset_DrainEndsAfterTwoHours(t *testing.T) {
	ctx := context.Background()
	env, f, r := newCDEnv(t)
	logged := captureLog(t)
	addIPhone(env, f, "IPHONE-3", 9)
	exhaust(t, env, f, "IPHONE-1", 60)
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 3600})
	renew := func() {
		if _, err := env.remote.RenewLease(ctx, l.Lease.ID, 3600); err != nil {
			t.Fatal(err)
		}
	}
	for range 2 {
		env.clock.advance(time.Hour - time.Minute)
		renew()
	}
	// A tick's USB attempt keeps that tick from checking the machine.
	env.tickSettled()
	env.tickSettled()
	env.clock.advance(2 * time.Minute)
	env.tickSettled()
	drainAt := env.clock.now()
	v := resetOf(env, "IPHONE-3")
	if v == nil || v.State != daemon.ResetDraining || v.DrainAt != drainAt.UTC().Format(time.RFC3339) ||
		v.DrainEndsAt != drainAt.Add(2*time.Hour).UTC().Format(time.RFC3339) || !slices.Equal(v.BlockedBy, []string{"IPHONE-2"}) {
		t.Fatalf("draining: %+v", v)
	}
	env.logPrep("draining", "IPHONE-3")
	_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "IPHONE-3", TTLSec: 60})
	de := wantErrCode(t, err, daemon.CodeDeviceInUse)
	if want := "its Apple devices take no new lease until the reset has run (it waits for IPHONE-2, in use) or until " + v.DrainEndsAt; !strings.HasSuffix(de.Message, want) {
		t.Fatalf("lease while draining: %q, want it to end %q", de.Message, want)
	}
	if got, _ := de.Details["coreDeviceReset"].(map[string]any); got == nil || fmt.Sprint(got["blockedBy"]) != "[IPHONE-2]" {
		t.Fatalf("details %v", de.Details)
	}
	for range 4 {
		env.clock.advance(29 * time.Minute)
		renew()
		env.tickSettled()
	}
	if v := resetOf(env, "IPHONE-3"); v == nil || v.State != daemon.ResetDraining {
		t.Fatalf("before 2 hours of draining: %+v", v)
	}
	env.clock.advance(4 * time.Minute)
	env.tickSettled()
	if d := env.device("IPHONE-3"); !d.Available || d.Prep.Recovery != nil {
		t.Fatalf("IPHONE-3 after the drain: %+v available %t", d.Prep, d.Available)
	}
	v = resetOf(env, "IPHONE-1")
	if v == nil || v.State != daemon.ResetWanted || v.DrainAt != "" || v.DrainEndsAt != "" || !slices.Equal(v.BlockedBy, []string{"IPHONE-2"}) {
		t.Fatalf("after the drain: %+v", v)
	}
	if ep, _ := env.episodeOf("IPHONE-1"); !ep.drained {
		t.Fatalf("episode %+v", ep)
	}
	if !strings.Contains(logged(), "prepare: the drain for the CoreDevice reset for IPHONE-1 ends after 2h0m0s: IPHONE-2 stayed in use") {
		t.Fatalf("log:\n%s", logged())
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-3", TTLSec: 60})
	// No second drain; the reset runs once the machine is idle.
	for range 10 {
		env.clock.advance(30 * time.Minute)
		renew()
		env.tickSettled()
	}
	if v := resetOf(env, "IPHONE-1"); v == nil || v.State != daemon.ResetWanted || r.n.Load() != 0 {
		t.Fatalf("5 hours later: %+v, %d resets", v, r.n.Load())
	}
	if _, err := env.remote.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.sweep()
	env.tornDown()
	env.tickSettled()
	if r.n.Load() != 1 || strings.Contains(logged(), "after draining the machine") {
		t.Fatalf("%d resets; log:\n%s", r.n.Load(), logged())
	}
}

// The hub's own work never keeps a due reset off for good. Two iPhones
// want it, and their 5-minute retries, each still running on the iOS lane
// when the next tick checks the machine, would keep it busy at every
// check; no lease holds anything. Once the reset is due, the tick retries
// neither, so the lane goes idle and the next tick runs the reset, with
// no drain: nothing a drain can end was in the way.
func TestCoreDeviceReset_RetriesWaitForTheDueReset(t *testing.T) {
	env, f, r := newCDEnv(t)
	// Five Apple devices: two failing phones do not wedge the machine
	// (prepare_wedge.go), so this is the per-phone USB path.
	spareAppleTVs(env, 3)
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 0)
	exhaust(t, env, f, "IPHONE-2", 0)
	// Their 30-minute USB attempts are kept out of the way: only the
	// retries fill the lane.
	env.s.prep.mu.Lock()
	for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
		env.s.prep.episodes[id].skipUntil = env.clock.now().Add(24 * time.Hour)
	}
	env.s.prep.mu.Unlock()
	// Each preparation fails on its destination once the test lets it go.
	entered := make(chan string, 8)
	release, stop := make(chan struct{}), make(chan struct{})
	var once sync.Once
	unblock := func() { once.Do(func() { close(stop) }) }
	t.Cleanup(unblock)
	env.setIOS(func(ctx context.Context, id string, attached func()) (map[string]any, error) {
		entered <- id
		select {
		case <-release:
		case <-stop:
		case <-ctx.Done():
		}
		return nil, errors.New(injectedDestinationFault)
	})
	running := func() bool {
		env.s.prep.mu.Lock()
		defer env.s.prep.mu.Unlock()
		for _, rec := range env.s.prep.recs {
			if rec.running {
				return true
			}
		}
		return false
	}
	// finish lets the preparation on the lane fail; the next queued one
	// takes the lane.
	finish := func() {
		t.Helper()
		var id string
		select {
		case id = <-entered:
		case <-time.After(10 * time.Second):
			t.Fatal("no preparation took the lane")
		}
		release <- struct{}{}
		waitFor(t, func() bool {
			rec, _ := env.recOf(id)
			return !rec.running && rec.state == daemon.PrepFailed
		})
	}
	// tick runs a tick and lets one preparation that runs fail, so another
	// is still running (queued, or on the lane) when the next tick checks.
	tick := func() {
		t.Helper()
		env.s.prep.tick()
		waitFor(t, func() bool { return !env.s.prep.resettingNow() })
		if running() {
			finish()
		}
	}
	// The first reset runs at once and prepares both again: they fail.
	tick()
	finish()
	if r.n.Load() != 1 || running() {
		t.Fatalf("%d resets, running %t", r.n.Load(), running())
	}
	dueAt := env.clock.now().Add(30 * time.Minute)
	// Every 5 minutes both are retried, one behind the other, until the
	// next reset is due 30 minutes on; then for up to 3 hours more.
	for env.clock.now().Before(dueAt.Add(3*time.Hour)) && r.n.Load() < 2 {
		env.clock.advance(5 * time.Minute)
		tick()
		if env.clock.now().Before(dueAt) && !running() {
			t.Fatalf("at %s, before the reset is due, no retry fills the lane", env.clock.now().UTC().Format(time.RFC3339))
		}
	}
	log := logged()
	if r.n.Load() != 2 || env.clock.now().After(dueAt.Add(5*time.Minute)) {
		t.Fatalf("%d resets by %s (due %s); log:\n%s", r.n.Load(), env.clock.now().UTC().Format(time.RFC3339), dueAt.UTC().Format(time.RFC3339), log)
	}
	if !strings.Contains(log, "prepare: CoreDevice reset waits for this machine's Apple devices to be idle: IPHONE-") ||
		strings.Contains(log, "draining this machine") || strings.Contains(log, "after draining the machine") {
		t.Fatalf("log:\n%s", log)
	}
	if n := countIn(log, "trying WebDriverAgent again"); n != 6 {
		t.Fatalf("%d retries before the reset was due", n)
	}
	unblock()
	env.settled()
}

// The want can end during a drain on a path other than the tick: the only
// iPhone that wants the reset is no longer shared. Nothing refuses then:
// the device read, a platform listing and a lease of another Apple device
// all answer, with no drain left.
func TestCoreDeviceReset_DrainEndsWithTheWant(t *testing.T) {
	ctx := context.Background()
	env, f, r := newCDEnv(t)
	addIPhone(env, f, "IPHONE-3", 9)
	exhaust(t, env, f, "IPHONE-1", 40)
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 3 * 3600})
	env.clock.advance(2 * time.Hour)
	// The first tick's USB attempt keeps it from checking the machine; the
	// next finds the lease, which a drain can end.
	env.tickSettled()
	env.tickSettled()
	if v := resetOf(env, "IPHONE-3"); v == nil || v.State != daemon.ResetDraining {
		t.Fatalf("draining: %+v", v)
	}
	env.rewrite(strings.Replace(prepShared, `{"id": "IPHONE-1"}`, `{"id": "IPHONE-2"}, {"id": "IPHONE-3"}`, 1))
	env.s.prep.shareChanged(daemon.DeviceInfo{ID: "IPHONE-1"}, false)
	d, err := env.local.Device(ctx, "IPHONE-3")
	if err != nil || !d.Available || d.Prep == nil || d.Prep.Recovery != nil {
		t.Fatalf("IPHONE-3 once the want ended: %+v %v", d, err)
	}
	devs, err := env.local.Devices(ctx, "ios")
	if err != nil || len(devs) == 0 {
		t.Fatalf("iOS listing: %d devices, %v", len(devs), err)
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-3", TTLSec: 60})
	env.s.prep.mu.Lock()
	draining, v := env.s.prep.cd.draining, env.s.prep.cdViewLocked()
	env.s.prep.mu.Unlock()
	if draining || v != nil || r.n.Load() != 0 {
		t.Fatalf("draining %t, reset %+v, %d resets", draining, v, r.n.Load())
	}
}

// While the reset runs, a lease of an Apple device and a Retry are 409,
// the listing shows the iPhones unavailable, the tick prepares nothing
// and USB recovery waits; Android is untouched. Then every iPhone is
// prepared again.
func TestCoreDeviceReset_HoldsTheMachineWhileItRuns(t *testing.T) {
	ctx := context.Background()
	env, f, r := newCDEnv(t)
	exhaust(t, env, f, "IPHONE-1", 0)
	entered, release := r.block()
	defer release()
	go env.s.prep.tick()
	<-entered
	const msg = "device IPHONE-2: CoreDevice is being reset on this machine (no lease holds it); try again in a minute"
	wantHeld(t, env.wantRefused("IPHONE-2", msg), daemon.HeldByCoreDeviceReset, env.at(0))
	if code, de, _ := postPrepare(t, env.local, "IPHONE-2"); code != 409 || de == nil || de.Message != msg {
		t.Fatalf("retry during the reset: %d %v", code, de)
	}
	// The Retry's refusal is decided where the reset was seen, under the
	// same lock: it stays the reset's however soon the reset ends.
	d, _ := env.s.Registry().Lookup("IPHONE-2")
	if ok, de := env.s.prep.prepareAgain(d); ok || de == nil || de.Message != msg || de.Details["coreDeviceReset"] == nil {
		t.Fatalf("prepareAgain during the reset: %t %v", ok, de)
	}
	d2 := env.device("IPHONE-2")
	if d2.Available || d2.Prep.Recovery == nil || d2.Prep.Recovery.CoreDeviceReset == nil || d2.Prep.Recovery.CoreDeviceReset.State != daemon.ResetResetting {
		t.Fatalf("IPHONE-2 during the reset: %+v available %t", d2.Prep, d2.Available)
	}
	// Android is no part of it: listed without it, and its Retry runs.
	if p := env.device("PIXEL-1").Prep; p == nil || p.Recovery != nil {
		t.Fatalf("PIXEL-1 during the reset: %+v", p)
	}
	if code, de, _ := postPrepare(t, env.local, "PIXEL-1"); code != 200 {
		t.Fatalf("retry PIXEL-1 during the reset: %d %v", code, de)
	}
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	sessions, helped := env.sessions.Load(), f.helped()
	env.clock.advance(time.Hour)
	env.s.prep.tick()
	if _, err := env.local.Devices(ctx, ""); err != nil {
		t.Fatal(err)
	}
	if env.sessions.Load() != sessions || f.helped() != helped {
		t.Fatalf("during the reset: %d preparations, %d USB attempts", env.sessions.Load()-sessions, f.helped()-helped)
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "PIXEL-1", TTLSec: 60})
	release()
	env.settled()
	for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
		if rec, _ := env.recOf(id); rec.state != daemon.PrepReady {
			t.Fatalf("%s after the reset: %+v", id, rec)
		}
	}
	if _, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 60}); err != nil {
		t.Fatalf("lease after the reset: %v", err)
	}
}

// A phone that appears during the reset: an iPhone is left to the reset,
// listed preparing (webdriveragent) meanwhile, which prepares it as it ends (or records it in use, saying so, when
// another daemon has it then); an Android phone is prepared at once.
func TestCoreDeviceReset_PhonesThatAppearDuringIt(t *testing.T) {
	env, f, r := newCDEnv(t)
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 20)
	shared := strings.Replace(prepShared, `{"id": "IPHONE-1"}`, `{"id": "IPHONE-1"}, {"id": "IPHONE-2"}, {"id": "IPHONE-3"}, {"id": "IPHONE-4"}`, 1)
	env.rewrite(strings.Replace(shared, `{"id": "PIXEL-1"}, `, "", 1))
	env.listAll()
	if _, ok := env.recOf("PIXEL-1"); ok {
		t.Fatal("the unshared Pixel kept its record")
	}
	entered, release := r.block()
	defer release()
	go env.s.prep.tick()
	<-entered
	env.rewrite(shared)
	for id, usbID := range map[string]int{"IPHONE-3": 9, "IPHONE-4": 10} {
		f.set(id, func(p *usbPhone) { p.id, p.conn = usbID, "USB" })
	}
	env.mu.Lock()
	for _, id := range []string{"IPHONE-3", "IPHONE-4"} {
		env.phones = append(env.phones, daemon.DeviceInfo{ID: id, Platform: "ios", Kind: "device", Name: "Lab " + id, State: "connected", Ready: true})
	}
	env.mu.Unlock()
	env.waitPrep("PIXEL-1", isState(daemon.PrepReady))
	for _, id := range []string{"IPHONE-3", "IPHONE-4"} {
		if rec, ok := env.recOf(id); !ok || rec.state != "" || rec.running {
			t.Fatalf("%s during the reset: %+v %t", id, rec, ok)
		}
		// Listed as the reset will prepare it, never in state "".
		if d := env.device(id); d.Available || d.Prep == nil || d.Prep.State != daemon.PrepPreparing || d.Prep.Step != daemon.PrepStepWDA {
			t.Fatalf("%s listed during the reset: %+v available %t", id, d.Prep, d.Available)
		}
	}
	ownedByOther(t, "IPHONE-4", true)
	release()
	env.settled()
	if rec, _ := env.recOf("IPHONE-3"); rec.state != daemon.PrepReady || rec.address == nil {
		t.Fatalf("IPHONE-3 after the reset: %+v", rec)
	}
	if rec, _ := env.recOf("IPHONE-4"); rec.state != daemon.PrepReady || rec.address != nil || rec.retryAt.IsZero() {
		t.Fatalf("IPHONE-4 after the reset: %+v", rec)
	}
	log := logged()
	for _, want := range []string{
		"prepare IPHONE-3: listed during the CoreDevice reset; the reset prepares it",
		"prepare IPHONE-4: in use as the CoreDevice reset ended; its address is read once it is idle",
		"prepare: preparing 3 iPhones again after the CoreDevice reset",
	} {
		if countIn(log, want) != 1 {
			t.Fatalf("%q logged %d times:\n%s", want, countIn(log, want), log)
		}
	}
	if strings.Contains(log, "PIXEL-1: listed during the CoreDevice reset") || strings.Contains(log, "USB recovery ended") {
		t.Fatalf("log:\n%s", log)
	}
}

// After a reset the iPhones are prepared one after another, the reserved
// ones first by start, and a reservation whose phone waits behind others
// for the iOS lane waits with it: its 2 minutes for the preparation count
// from when that preparation has the lane, not from the reset's end.
func TestCoreDeviceReset_ReservationLateInTheQueue(t *testing.T) {
	ctx := context.Background()
	env, f, r := newCDEnv(t)
	addIPhone(env, f, "IPHONE-3", 9)
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 20)
	entered, release := r.block()
	defer release()
	go env.s.prep.tick()
	<-entered
	r3 := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-3", StartAt: env.at(time.Minute), TTLSec: 3600})
	r2 := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-2", StartAt: env.at(2 * time.Minute), TTLSec: 3600})
	env.clock.advance(2 * time.Minute)
	env.sweep()
	// Another phone's long preparation holds the iOS lane as the reset
	// ends: every iPhone the reset prepares waits behind it.
	lane := env.s.prep.lanes["ios"]
	lane.Lock()
	release()
	waitFor(t, func() bool { return !env.s.prep.resettingNow() })
	env.clock.advance(10 * time.Minute)
	env.sweep()
	for _, res := range []daemon.Lease{r3, r2} {
		if got, err := env.remote.Lease(ctx, res.ID); err != nil || got.Lease.State != daemon.LeaseScheduled {
			t.Fatalf("%s queued for the lane: %+v %v", res.Device, got, err)
		}
	}
	lane.Unlock()
	env.settled()
	env.sweep()
	for _, res := range []daemon.Lease{r3, r2} {
		if got, err := env.remote.Lease(ctx, res.ID); err != nil || got.Lease.State != daemon.LeaseActive {
			t.Fatalf("%s after its preparation: %+v %v", res.Device, got, err)
		}
	}
	log := logged()
	i3, i2, i1 := strings.Index(log, "prepare IPHONE-3: preparation starts"), strings.LastIndex(log, "prepare IPHONE-2: preparation starts"), strings.LastIndex(log, "prepare IPHONE-1: preparation starts")
	if i3 < 0 || !(i3 < i2 && i2 < i1) {
		t.Fatalf("order %d %d %d; log:\n%s", i3, i2, i1, log)
	}
	// The reset's end moves a reservation's wait for an Apple device only.
	if _, _, end := env.s.prep.prepWait("PIXEL-1"); !end.IsZero() {
		t.Fatalf("PIXEL-1 waits from the reset's end, %v", end)
	}
	if _, _, end := env.s.prep.prepWait("IPHONE-2"); end.IsZero() {
		t.Fatal("IPHONE-2 does not wait from the reset's end")
	}
}

// resetCoreDevice kills the engine's own user's CoreDeviceService by name
// (pkill -U <uid>), takes pkill's "none matched" as done, and retries devicectl until it answers; any other
// pkill failure is the error. pkill and xcrun are fakes on PATH.
func TestCoreDeviceReset_TheRestart(t *testing.T) {
	if runtime.GOOS != "darwin" {
		if err := resetCoreDevice(context.Background()); !errors.Is(err, errNotMacOS) {
			t.Fatalf("off macOS: %v", err)
		}
		return
	}
	prev := coreDeviceAnswerPause
	coreDeviceAnswerPause = 10 * time.Millisecond
	t.Cleanup(func() { coreDeviceAnswerPause = prev })
	for _, tc := range []struct {
		name       string
		pkillExit  int
		xcrunFails int
		wantErr    string
	}{
		{"killed", 0, 0, ""},
		{"none running", 1, 0, ""},
		{"devicectl answers on the third try", 0, 2, ""},
		{"pkill fails", 2, 0, "pkill -U " + strconv.Itoa(os.Getuid()) + " -x CoreDeviceService: exit status 2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			calls := filepath.Join(dir, "calls")
			script := func(name, body string) {
				if err := os.WriteFile(filepath.Join(dir, name), []byte("#!/bin/sh\necho \""+name+" $*\" >> "+calls+"\n"+body), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			script("pkill", fmt.Sprintf("exit %d\n", tc.pkillExit))
			script("xcrun", fmt.Sprintf("n=$(grep -c '^xcrun' %s)\n[ \"$n\" -gt %d ] && exit 0\necho 'Failed to allocate RSD device' >&2\nexit 1\n", calls, tc.xcrunFails))
			t.Setenv("PATH", dir+string(os.PathListSeparator)+"/bin:/usr/bin")
			err := resetCoreDevice(context.Background())
			if tc.wantErr == "" && err != nil || tc.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantErr)) {
				t.Fatalf("err %v, want %q", err, tc.wantErr)
			}
			b, _ := os.ReadFile(calls)
			want := "pkill -U " + strconv.Itoa(os.Getuid()) + " -x CoreDeviceService\n"
			if tc.wantErr == "" {
				want += strings.Repeat("xcrun devicectl list devices -q\n", tc.xcrunFails+1)
			}
			if string(b) != want {
				t.Fatalf("calls:\n%s\nwant:\n%s", b, want)
			}
		})
	}
}

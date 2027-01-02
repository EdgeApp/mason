package hubd

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// injectedAttachReason is the one line a listing shows for an injected
// attach fault.
const injectedAttachReason = "Timed out waiting for all destinations matching the provided destination specifier to become available (injected test fault)"

// attachCfg is the attach config the tests lease with: the fake driver
// takes anything.
var attachCfg = &daemon.AttachConfig{Platform: "mock"}

// armAttach arms n attach faults on id through the admin socket.
func (e *prepEnv) armAttach(id string, n int) {
	e.t.Helper()
	code, de, out := faultCall(e.t, e.local, http.MethodPost, id, fmt.Sprintf(`{"count": %d, "attach": true}`, n))
	if code != http.StatusOK || de != nil || out["ok"] != true || out["device"] != id || out["attachFaults"] != float64(n) {
		e.t.Fatalf("arm %d attach faults on %s: %d %v %v", n, id, code, de, out)
	}
	e.t.Logf("POST /v1/devices/%s/prepare/fault {\"count\": %d, \"attach\": true}: %d %v", id, n, code, out)
}

// attachFails leases id with an attach, armed to fail on its destination,
// and checks the answer: DEVICE_ERROR with the injected text.
func (e *prepEnv) attachFails(id string) {
	e.t.Helper()
	e.armAttach(id, 1)
	_, err := e.local.AcquireLease(context.Background(), daemon.LeaseRequest{Device: id, TTLSec: 60, Attach: attachCfg})
	de := wantErrCode(e.t, err, daemon.CodeDeviceError)
	if want := "attach " + id + ": WDA failed to start: xcodebuild: error: " + injectedAttachReason; de.Message != want {
		e.t.Fatalf("attach %s: %q, want %q", id, de.Message, want)
	}
	e.t.Logf("lease %s with attach: %d %s", id, daemon.CodeDeviceError.HTTPStatus(), de.Message)
	e.tornDown()
}

// markOf is a copy of id's attach mark.
func (e *prepEnv) markOf(id string) (attachMark, bool) {
	e.s.prep.mu.Lock()
	defer e.s.prep.mu.Unlock()
	if m := e.s.prep.cd.marks[id]; m != nil {
		return *m, true
	}
	return attachMark{}, false
}

// shareTV2 shares and lists a second, healthy Apple TV, TV-2.
func shareTV2(env *prepEnv) {
	env.t.Helper()
	env.rewrite(strings.Replace(prepShared, `{"id": "TV-1"}`, `{"id": "TV-1"}, {"id": "TV-2"}, {"id": "IPHONE-2"}, {"id": "IPHONE-3"}`, 1))
	env.mu.Lock()
	env.phones = append(env.phones, daemon.DeviceInfo{ID: "TV-2", Platform: "ios", Kind: "tv", Name: "Lab TV 2", State: "connected", Ready: true})
	env.mu.Unlock()
	env.listAll()
}

// An Apple TV whose attach fails on its destination leaves the pool: it
// is listed failed (webdriveragent) with xcodebuild's reason, wants the
// reset, refuses a lease DEVICE_ERROR, is passed over by a selector and
// fails a reservation at once. The machine is idle, so the next tick runs
// the reset, which clears the mark; the TV leases and attaches again.
func TestAttachFailure_AppleTVLeavesThePoolUntilTheReset(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	logged := captureLog(t)
	ctx := context.Background()
	shareTV2(env)
	failedAt := env.at(0)
	env.attachFails("TV-1")
	d := env.device("TV-1")
	if d.Prep == nil || d.Prep.State != daemon.PrepFailed || d.Prep.Step != daemon.PrepStepWDA || d.Prep.Reason != injectedAttachReason ||
		d.Prep.Since != failedAt || d.Available {
		t.Fatalf("TV-1 listed %+v available %t", d.Prep, d.Available)
	}
	v := d.Prep.Recovery.CoreDeviceReset
	if v == nil || v.State != daemon.ResetWanted || !slices.Equal(v.Devices, []string{"TV-1"}) || v.Wedge != nil || v.DueAt != failedAt ||
		v.DrainAt != env.at(2*time.Hour) {
		t.Fatalf("reset %+v", v)
	}
	env.logPrep("after the attach failed", "TV-1")
	if !env.destFailed("TV-1") || env.wedgeOf() != nil {
		t.Fatalf("noted %t, wedge %v", env.destFailed("TV-1"), env.wedgeOf())
	}
	// By id: DEVICE_ERROR with the prep and the reset.
	_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "TV-1", TTLSec: 60})
	de := wantErrCode(t, err, daemon.CodeDeviceError)
	if want := "device TV-1: WebDriverAgent could not start on its destination at " + failedAt + " (" + injectedAttachReason + "); it takes no lease until this machine's CoreDevice reset has run"; de.Message != want {
		t.Fatalf("lease: %q, want %q", de.Message, want)
	}
	prep, _ := de.Details["prep"].(map[string]any)
	reset, _ := de.Details["coreDeviceReset"].(map[string]any)
	if prep == nil || prep["state"] != daemon.PrepFailed || reset == nil || fmt.Sprint(reset["devices"]) != "[TV-1]" {
		t.Fatalf("details %v", de.Details)
	}
	t.Logf("lease TV-1: %d %s", daemon.CodeDeviceError.HTTPStatus(), de.Message)
	// A selector passes it over for the healthy TV, and finds none
	// without it.
	got := env.lease(env.remote, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Kind: "tv"}, TTLSec: 60})
	if got.Lease.Device != "TV-2" {
		t.Fatalf("the selector took %s", got.Lease.Device)
	}
	if _, err := env.remote.ReleaseLease(ctx, got.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	env.dropPhone("TV-2")
	if _, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Select: &daemon.LeaseSelector{Kind: "tv"}, TTLSec: 60}); err == nil {
		t.Fatal("a selector leased the marked TV")
	} else {
		t.Logf("selector {kind: tv} with only the marked TV: %v", err)
	}
	// A reservation whose start comes fails at once.
	res := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "TV-1", StartAt: env.at(time.Minute), TTLSec: 600})
	env.clock.advance(time.Minute)
	env.sweep()
	if _, err := env.remote.Lease(ctx, res.ID); err == nil {
		t.Fatal("a reservation on the marked TV started or waited")
	}
	// The machine is idle: the tick resets, and the mark is gone.
	env.tickSettled()
	if r.n.Load() != 1 {
		t.Fatalf("%d resets", r.n.Load())
	}
	if _, ok := env.markOf("TV-1"); ok || env.destFailed("TV-1") {
		t.Fatal("the reset left the mark")
	}
	if d := env.device("TV-1"); d.Prep != nil || !d.Available {
		t.Fatalf("TV-1 after the reset %+v available %t", d.Prep, d.Available)
	}
	l := env.lease(env.local, daemon.LeaseRequest{Device: "TV-1", TTLSec: 60, Attach: attachCfg})
	if l.Device == nil || !l.Device.Attached {
		t.Fatalf("lease after the reset: %+v", l.Device)
	}
	log := logged()
	for _, want := range []string{
		"prepare TV-1: injected attach destination fault (0 left)",
		"prepare TV-1: an attach failed on its destination; it takes no lease until this machine's CoreDevice reset has run or an attach of it works",
		"prepare: CoreDevice reset wanted for TV-1, whose attach failed on its destination; it runs once this machine's Apple devices are idle",
		"prepare: CoreDevice reset for TV-1: restarting CoreDeviceService",
		"prepare: the CoreDevice reset clears the attach marks of TV-1; their next attach decides",
		"prepare: CoreDevice reset no longer wanted",
	} {
		if countIn(log, want) != 1 {
			t.Fatalf("%q logged %d times:\n%s", want, countIn(log, want), log)
		}
	}
}

// A reset that fails still clears the marks: their next attach decides.
func TestAttachFailure_FailedResetClearsTheMark(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	r.err = fmt.Errorf("devicectl did not answer")
	env.attachFails("TV-1")
	env.tickSettled()
	if _, ok := env.markOf("TV-1"); ok || r.n.Load() != 1 {
		t.Fatalf("after a failed reset: mark kept %t, %d resets", ok, r.n.Load())
	}
	if d := env.device("TV-1"); d.Prep != nil || !d.Available {
		t.Fatalf("TV-1 %+v available %t", d.Prep, d.Available)
	}
}

// An attach that works clears the mark and the device's note, at once:
// under a lease taken before the mark, the attach route fails, then works.
func TestAttachFailure_WorkingAttachClearsTheMark(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	ctx := context.Background()
	env.lease(env.local, daemon.LeaseRequest{Device: "TV-1", TTLSec: 600})
	env.armAttach("TV-1", 1)
	_, err := env.local.Attach(ctx, "TV-1", *attachCfg)
	wantErrCode(t, err, daemon.CodeDeviceError)
	if _, ok := env.markOf("TV-1"); !ok {
		t.Fatal("no mark")
	}
	if _, err := env.local.Attach(ctx, "TV-1", *attachCfg); err != nil {
		t.Fatal(err)
	}
	if _, ok := env.markOf("TV-1"); ok || env.destFailed("TV-1") {
		t.Fatal("a working attach left the mark or the note")
	}
	if v := resetOf(env, "TV-1"); v != nil {
		t.Fatalf("reset %+v", v)
	}
	env.tickSettled()
	if r.n.Load() != 0 {
		t.Fatalf("%d resets", r.n.Load())
	}
}

// An attach that fails for another reason marks nothing: a locked phone's
// ineligible reason forgets the device's destination failure; a lease that
// ended and a cancelled attach say nothing of the device.
func TestAttachFailure_OtherFailuresMarkNothing(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	p := env.s.prep
	locked := "attach TV-1: WDA failed to start: xcodebuild: error: Unable to find a destination matching the provided destination specifier\nIneligible destination: Lab TV is locked"
	p.mu.Lock()
	p.noteDestFailLocked("TV-1", env.clock.now())
	p.mu.Unlock()
	for _, ae := range []*daemon.Error{
		daemon.Errorf(daemon.CodeLeaseExpired, "lease l1 on device TV-1 ended while the device attached; take a new one"),
		daemon.Errorf(daemon.CodeInterrupted, "attach TV-1 cancelled"),
	} {
		p.noteAttach(context.Background(), "TV-1", ae)
		if _, ok := env.markOf("TV-1"); ok || !env.destFailed("TV-1") {
			t.Fatalf("%s: marked %t, noted %t", ae.Code, ok, env.destFailed("TV-1"))
		}
	}
	p.noteAttach(context.Background(), "TV-1", daemon.Errorf(daemon.CodeDeviceError, "%s", locked))
	if _, ok := env.markOf("TV-1"); ok || env.destFailed("TV-1") {
		t.Fatalf("locked: marked %t, noted %t", ok, env.destFailed("TV-1"))
	}
	// A ready iPhone it takes out, but not on its destination: no USB recovery
	// and no reset, only a preparation once it is idle.
	p.noteAttach(context.Background(), "IPHONE-1", daemon.Errorf(daemon.CodeDeviceError, "%s", strings.ReplaceAll(locked, "TV", "iPhone")))
	if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepFailed || rec.destination || rec.reason != "Lab iPhone is locked" || env.destFailed("IPHONE-1") {
		t.Fatalf("IPHONE-1 %+v", rec)
	}
	if v := resetOf(env, "TV-1"); v != nil {
		t.Fatalf("reset %+v", v)
	}
}

// On a USB iPhone with a record, an attach's destination failure fails the
// record on its destination, as a preparation would: a later lease is
// refused as a failed iPhone's, and USB recovery re-enumerates it.
func TestAttachFailure_USBIPhoneFailsItsRecord(t *testing.T) {
	env, f, _ := newWedgeEnv(t)
	failedAt := env.clock.now()
	env.attachFails("IPHONE-1")
	rec, _ := env.recOf("IPHONE-1")
	if rec.state != daemon.PrepFailed || rec.step != daemon.PrepStepWDA || rec.reason != injectedAttachReason || !rec.destination ||
		!rec.failedAt.Equal(failedAt) || !rec.retryAt.Equal(failedAt.Add(5*time.Minute)) {
		t.Fatalf("record %+v", rec)
	}
	if _, ok := env.markOf("IPHONE-1"); ok || !env.destFailed("IPHONE-1") {
		t.Fatal("an iPhone with a record was marked, or not noted")
	}
	de := env.wantRefused("IPHONE-1", "device IPHONE-1 is not ready (no lease holds it): "+injectedAttachReason)
	wantHeld(t, de, daemon.HeldByPreparation, env.at(0))
	env.settled()
	if saved := env.savedPreps()["IPHONE-1"]; saved.State != daemon.PrepFailed || saved.Reason != injectedAttachReason {
		t.Fatalf("saved %+v", saved)
	}
	env.clock.advance(usbFailedAge)
	env.listAll()
	if f.helped() != 1 {
		t.Fatalf("%d re-enumerations", f.helped())
	}
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available {
		t.Fatalf("after its recovery %+v", d.Prep)
	}
	if env.destFailed("IPHONE-1") {
		t.Fatal("ready kept the note")
	}
}

// An attach's destination failure while a preparation runs leaves the
// record to the run.
func TestAttachFailure_RunningRecordIsLeftToItsRun(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	p := env.s.prep
	p.mu.Lock()
	p.recs["IPHONE-1"].running = true
	p.mu.Unlock()
	p.noteAttach(context.Background(), "IPHONE-1", injectedAttachFault("IPHONE-1"))
	p.mu.Lock()
	p.recs["IPHONE-1"].running = false
	p.mu.Unlock()
	if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady || !env.destFailed("IPHONE-1") {
		t.Fatalf("record %+v, noted %t", rec, env.destFailed("IPHONE-1"))
	}
}

// A network-only iPhone (usbmux lists it without USB) whose preparation
// fails on its destination wants the reset after its first recovery look,
// with no USB attempt counted. Plugged in on USB later, the next attempt
// counts and USB recovery applies again.
func TestAttachFailure_NetworkOnlyIPhoneWantsTheReset(t *testing.T) {
	env, f, _ := newCDEnv(t)
	spareAppleTVs(env, 3)
	logged := captureLog(t)
	f.set("IPHONE-1", func(p *usbPhone) { p.conn = "Network" })
	env.failOn("IPHONE-1", 1)
	if v := resetOf(env, "IPHONE-1"); v != nil {
		t.Fatalf("wanted before the recovery looked: %+v", v)
	}
	env.clock.advance(usbFailedAge)
	env.listAll()
	ep, _ := env.episodeOf("IPHONE-1")
	if !ep.notUSB || !ep.wantsReset || ep.attempts != 0 || f.helped() != 0 {
		t.Fatalf("episode %+v, %d re-enumerations", ep, f.helped())
	}
	v := resetOf(env, "IPHONE-1")
	if v == nil || !slices.Equal(v.Devices, []string{"IPHONE-1"}) || v.Wedge != nil {
		t.Fatalf("reset %+v", v)
	}
	env.logPrep("network only", "IPHONE-1")
	if want := "prepare: CoreDevice reset wanted for IPHONE-1, on the network only, whose preparation failed on its destination; it runs once"; !strings.Contains(logged(), want) {
		t.Fatalf("log lacks %q:\n%s", want, logged())
	}
	// A destination failure after the episode began wants it at once too.
	env.s.prep.mu.Lock()
	env.s.prep.episodes["IPHONE-1"].wantsReset = false
	env.s.prep.mu.Unlock()
	env.failOn("IPHONE-1", 1)
	if ep, _ := env.episodeOf("IPHONE-1"); !ep.wantsReset {
		t.Fatalf("apply on a network-only phone: %+v", ep)
	}
	// On USB again.
	f.set("IPHONE-1", func(p *usbPhone) { p.conn = "USB" })
	env.clock.advance(usbNotUSBSkip)
	env.listAll()
	if f.helped() != 1 {
		t.Fatalf("%d re-enumerations", f.helped())
	}
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady {
		t.Fatalf("after the attempt %+v", d.Prep)
	}
	if _, ok := env.episodeOf("IPHONE-1"); ok {
		t.Fatal("ready kept the episode")
	}
	if v := resetOf(env, "IPHONE-1"); v != nil {
		t.Fatalf("reset %+v", v)
	}
}

// Plugged in on USB, a network-only phone's next attempt counts and clears
// notUSB and its want while the phone still fails.
func TestAttachFailure_NetworkOnlyThenUSBCountsTheAttempt(t *testing.T) {
	env, f, _ := newCDEnv(t)
	spareAppleTVs(env, 3)
	f.set("IPHONE-1", func(p *usbPhone) { p.conn = "Network" })
	env.failOn("IPHONE-1", 3)
	env.clock.advance(usbFailedAge)
	env.listAll()
	if ep, _ := env.episodeOf("IPHONE-1"); !ep.notUSB || !ep.wantsReset {
		t.Fatalf("episode %+v", ep)
	}
	f.set("IPHONE-1", func(p *usbPhone) { p.conn = "USB" })
	env.clock.advance(usbNotUSBSkip)
	env.listAll()
	ep, _ := env.episodeOf("IPHONE-1")
	if ep.notUSB || ep.wantsReset || ep.attempts != 1 || f.helped() != 1 {
		t.Fatalf("episode %+v, %d re-enumerations", ep, f.helped())
	}
	if v := resetOf(env, "IPHONE-1"); v != nil {
		t.Fatalf("reset %+v", v)
	}
}

// Attach failures on two Apple devices within 10 minutes latch the wedge.
func TestAttachFailure_TwoLatchTheWedge(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.attachFails("TV-1")
	env.clock.advance(9 * time.Minute)
	env.attachFails("IPHONE-1")
	if w := env.wedgeOf(); !slices.Equal(w, []string{"IPHONE-1", "TV-1"}) {
		t.Fatalf("wedge %v", w)
	}
	v := resetOf(env, "TV-1")
	if v == nil || v.State != daemon.ResetDraining || !slices.Equal(v.Wedge, []string{"IPHONE-1", "TV-1"}) || !slices.Equal(v.Devices, []string{"IPHONE-1", "TV-1"}) {
		t.Fatalf("reset %+v", v)
	}
	env.logPrep("wedged by attaches", "TV-1")
}

// An attach of anything but an Apple device of the machine is ignored,
// and so is any attach on a hub without a preparer.
func TestAttachFailure_OnlyAppleDevicesAreNoted(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	p := env.s.prep
	for _, id := range []string{"PIXEL-1", "SIM-UP", "mock-1", "emulator-5554", "browser-generic-1", "cloud-1", daemon.ComputerID} {
		p.noteAttach(context.Background(), id, injectedAttachFault(id))
		if _, ok := env.markOf(id); ok || env.destFailed(id) {
			t.Fatalf("%s was noted", id)
		}
	}
	if v := resetOf(env, "TV-1"); v != nil {
		t.Fatalf("reset %+v", v)
	}
	var none *preparer
	none.noteAttach(context.Background(), "TV-1", injectedAttachFault("TV-1"))
	if none.takeAttachFault("TV-1") {
		t.Fatal("no preparer spent a fault")
	}
	if handled, e := none.retryMark(daemon.DeviceInfo{ID: "TV-1"}, "test"); handled || e != nil {
		t.Fatal("no preparer retried a mark")
	}
	// A hub with no preparer attaches as before.
	plain := newHubEnv(t, daemon.Config{})
	l := plain.lease(plain.local, daemon.LeaseRequest{Device: "mock-1", TTLSec: 60, Attach: attachCfg})
	if l.Device == nil || !l.Device.Attached {
		t.Fatalf("lease on a hub without a preparer: %+v", l.Device)
	}
}

// A mark's drain comes after 2 hours with a lease in the way, once, and
// its log lines and refusal name the attach failure, never USB recovery.
// Next to a USB phone whose episode wants the reset, the drain's end sets
// both drained.
func TestAttachFailure_MarkDrainsOnce(t *testing.T) {
	ctx := context.Background()
	env, f, r := newWedgeEnv(t)
	spareAppleTVs(env, 3)
	logged := captureLog(t)
	exhaust(t, env, f, "IPHONE-1", 60)
	env.attachFails("TV-1")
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
	env.tickSettled()
	env.tickSettled()
	env.clock.advance(2 * time.Minute)
	env.tickSettled()
	v := resetOf(env, "TV-1")
	if v == nil || v.State != daemon.ResetDraining || !slices.Equal(v.Devices, []string{"IPHONE-1", "TV-1"}) || !slices.Equal(v.BlockedBy, []string{"IPHONE-2"}) {
		t.Fatalf("draining: %+v", v)
	}
	env.logPrep("draining", "TV-1")
	_, err := env.local.AcquireLease(ctx, daemon.LeaseRequest{Device: "SPARE-TV-1", TTLSec: 60})
	de := wantErrCode(t, err, daemon.CodeDeviceInUse)
	if want := "this machine is draining for a CoreDevice reset for IPHONE-1, whose USB recovery has not made it ready; TV-1, whose attach failed on its destination; its Apple devices take no new lease"; !strings.Contains(de.Message, want) {
		t.Fatalf("refusal %q lacks %q", de.Message, want)
	}
	for range 4 {
		env.clock.advance(29 * time.Minute)
		renew()
		env.tickSettled()
	}
	env.clock.advance(4 * time.Minute)
	env.tickSettled()
	if v := resetOf(env, "TV-1"); v == nil || v.State != daemon.ResetWanted || v.DrainAt != "" {
		t.Fatalf("after the drain: %+v", v)
	}
	if ep, _ := env.episodeOf("IPHONE-1"); !ep.drained {
		t.Fatalf("episode %+v", ep)
	}
	if m, _ := env.markOf("TV-1"); !m.drained {
		t.Fatalf("mark %+v", m)
	}
	for range 6 {
		env.clock.advance(30 * time.Minute)
		renew()
		env.tickSettled()
	}
	if v := resetOf(env, "TV-1"); v == nil || v.State != daemon.ResetWanted || r.n.Load() != 0 {
		t.Fatalf("3 hours later: %+v, %d resets", v, r.n.Load())
	}
	log := logged()
	for _, want := range []string{
		"prepare: draining this machine for the CoreDevice reset for IPHONE-1, whose USB recovery has not made it ready; TV-1, whose attach failed on its destination: its Apple devices were not idle for 2h0m0s",
		"prepare: the drain for the CoreDevice reset for IPHONE-1, whose USB recovery has not made it ready; TV-1, whose attach failed on its destination ends after 2h0m0s: IPHONE-2 stayed in use",
	} {
		if countIn(log, want) != 1 {
			t.Fatalf("%q logged %d times:\n%s", want, countIn(log, want), log)
		}
	}
}

// A mark alone: its drain's log line and refusal name only its attach
// failure.
func TestAttachFailure_MarkAloneNamesItsCause(t *testing.T) {
	ctx := context.Background()
	env, _, _ := newWedgeEnv(t)
	logged := captureLog(t)
	env.attachFails("TV-1")
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 3600})
	for range 2 {
		env.clock.advance(time.Hour - time.Minute)
		if _, err := env.remote.RenewLease(ctx, l.Lease.ID, 3600); err != nil {
			t.Fatal(err)
		}
		env.tickSettled()
	}
	env.clock.advance(2 * time.Minute)
	env.tickSettled()
	_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60})
	de := wantErrCode(t, err, daemon.CodeDeviceInUse)
	if want := "device IPHONE-1: this machine is draining for a CoreDevice reset for TV-1, whose attach failed on its destination; its Apple devices take no new lease until the reset has run (it waits for IPHONE-2, in use)"; !strings.HasPrefix(de.Message, want) {
		t.Fatalf("refusal %q, want %q", de.Message, want)
	}
	log := logged()
	if want := "prepare: draining this machine for the CoreDevice reset for TV-1, whose attach failed on its destination: its Apple devices were not idle for 2h0m0s"; countIn(log, want) != 1 {
		t.Fatalf("%q logged %d times:\n%s", want, countIn(log, want), log)
	}
	if strings.Contains(log, "USB recovery") {
		t.Fatalf("USB recovery named:\n%s", log)
	}
}

// A manager's Retry on a marked TV clears the mark: 200, the TV listed
// with no prep and leasable, its note gone, and the want gone with it.
// Under a lease it is refused as prepareAgain refuses; an unmarked TV is
// still 400.
func TestAttachFailure_RetryClearsTheMark(t *testing.T) {
	ctx := context.Background()
	env, _, _ := newWedgeEnv(t)
	logged := captureLog(t)
	if code, de, _ := postPrepare(t, env.local, "TV-1"); code != http.StatusBadRequest || !strings.Contains(de.Message, "is not prepared") {
		t.Fatalf("unmarked TV: %d %v", code, de)
	}
	// Marked under a lease, by the attach route.
	l := env.lease(env.local, daemon.LeaseRequest{Device: "TV-1", TTLSec: 600})
	env.armAttach("TV-1", 1)
	_, err := env.local.Attach(ctx, "TV-1", *attachCfg)
	wantErrCode(t, err, daemon.CodeDeviceError)
	if _, ok := env.markOf("TV-1"); !ok {
		t.Fatal("the attach route's failure marked nothing")
	}
	if _, live := env.s.leases.get(l.Lease.ID); !live {
		t.Fatal("the attach route's failure ended the lease")
	}
	code, de, _ := postPrepare(t, env.local, "TV-1")
	if code != http.StatusConflict || de.Code != daemon.CodeDeviceInUse {
		t.Fatalf("retry under a lease: %d %v", code, de)
	}
	t.Logf("retry under a lease: %d %s", code, de.Message)
	if _, err := env.local.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	if v := resetOf(env, "TV-1"); v == nil {
		t.Fatal("the mark wants no reset")
	}
	// While the reset runs it is refused too.
	env.s.prep.mu.Lock()
	env.s.prep.cd.resetting = true
	env.s.prep.mu.Unlock()
	code, de, _ = postPrepare(t, env.local, "TV-1")
	env.s.prep.mu.Lock()
	env.s.prep.cd.resetting = false
	env.s.prep.mu.Unlock()
	if code != http.StatusConflict || de.Details["heldBy"] != daemon.HeldByCoreDeviceReset {
		t.Fatalf("retry while resetting: %d %v", code, de)
	}
	code, de, d := postPrepare(t, env.local, "TV-1")
	if code != http.StatusOK || de != nil || d.Prep != nil || !d.Available {
		t.Fatalf("retry: %d %v %+v available %t", code, de, d.Prep, d.Available)
	}
	t.Logf("POST /v1/devices/TV-1/prepare: %d, prep %v, available %t", code, d.Prep, d.Available)
	if _, ok := env.markOf("TV-1"); ok || env.destFailed("TV-1") {
		t.Fatal("the retry left the mark or the note")
	}
	if v := resetOf(env, "IPHONE-1"); v != nil || !env.cd().wantedSince.IsZero() {
		t.Fatalf("reset %+v", v)
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "TV-1", TTLSec: 60})
	if !strings.Contains(logged(), "prepare TV-1: its attach mark is cleared by ") {
		t.Fatalf("log:\n%s", logged())
	}
	// A failed iPhone's Retry still prepares it again.
	env.failOn("IPHONE-1", 1)
	if code, _, _ := postPrepare(t, env.local, "IPHONE-1"); code != http.StatusOK {
		t.Fatalf("iPhone retry: %d", code)
	}
	env.settled()
	if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady {
		t.Fatalf("IPHONE-1 %+v", rec)
	}
}

// A listing that shows a marked device as another kind, or unsharing it,
// clears its mark.
func TestAttachFailure_MarkEndsWithTheDevice(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.attachFails("TV-1")
	env.s.prep.shareChanged(daemon.DeviceInfo{ID: "TV-1", Platform: "ios", Kind: "tv"}, false)
	if _, ok := env.markOf("TV-1"); ok {
		t.Fatal("unsharing kept the mark")
	}
	env.attachFails("TV-1")
	env.s.prep.noteApple([]daemon.DeviceInfo{{ID: "TV-1", Platform: "android", Kind: "device", Ready: true}})
	if _, ok := env.markOf("TV-1"); ok {
		t.Fatal("a listing as another kind kept the mark")
	}
}

// An attach, by lease or by route, working or failing on an injected
// fault, lists the devices no more often on a preparing hub with marks
// and faults than on a plain one: noteAttach and the fault spend read
// memory only.
func TestAttachFailure_NoLiveDiscovery(t *testing.T) {
	ctx := context.Background()
	count := func(env *prepEnv, what string, f func()) int32 {
		t.Helper()
		before := env.lists.Load()
		f()
		n := env.lists.Load() - before
		t.Logf("%s: %d live discoveries", what, n)
		return n
	}
	leaseAttach := func(env *prepEnv, id string, fails bool) func() {
		return func() {
			res, err := env.local.AcquireLease(ctx, daemon.LeaseRequest{Device: id, TTLSec: 60, Attach: attachCfg})
			if fails {
				wantErrCode(t, err, daemon.CodeDeviceError)
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			defer env.local.ReleaseLease(ctx, res.Lease.ID)
		}
	}
	// The attach route runs under a lease taken first.
	routeAttach := func(env *prepEnv, id string, fails bool) func() {
		return func() {
			_, err := env.local.Attach(ctx, id, *attachCfg)
			if fails {
				wantErrCode(t, err, daemon.CodeDeviceError)
				return
			}
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	measure := func(env *prepEnv, armed bool) []int32 {
		var out []int32
		leased := func(id string) func() {
			l := env.lease(env.local, daemon.LeaseRequest{Device: id, TTLSec: 600})
			return func() {
				if _, err := env.local.ReleaseLease(ctx, l.Lease.ID); err != nil {
					t.Fatal(err)
				}
				env.tornDown()
			}
		}
		for _, id := range []string{"TV-1", "PIXEL-1"} {
			out = append(out, count(env, "lease "+id, leaseAttach(env, id, false)))
			env.tornDown()
			release := leased(id)
			out = append(out, count(env, "route "+id, routeAttach(env, id, false)))
			release()
		}
		if armed {
			env.armAttach("TV-1", 2)
			out = append(out, count(env, "lease TV-1, fault", leaseAttach(env, "TV-1", true)))
			env.tornDown()
			// TV-1 is marked now: the lease the route runs under is
			// taken with the mark set aside, as one taken before it.
			env.s.prep.mu.Lock()
			m := env.s.prep.cd.marks["TV-1"]
			delete(env.s.prep.cd.marks, "TV-1")
			env.s.prep.mu.Unlock()
			release := leased("TV-1")
			env.s.prep.mu.Lock()
			env.s.prep.cd.marks["TV-1"] = m
			env.s.prep.mu.Unlock()
			out = append(out, count(env, "route TV-1, fault", routeAttach(env, "TV-1", true)))
			release()
			if err := env.s.prep.markRefusal("TV-1"); err == nil {
				t.Fatal("no mark")
			}
		}
		return out
	}
	plain, _, _ := newWedgeEnv(t)
	want := measure(plain, false)
	if !slices.Equal(want, []int32{2, 1, 2, 1}) {
		t.Fatalf("plain hub: %v", want)
	}
	env, _, _ := newWedgeEnv(t)
	// A mark elsewhere and armed faults on the machine.
	env.s.prep.mu.Lock()
	env.s.prep.cd.marks = map[string]*attachMark{"SPARE": {reason: "x", at: env.clock.now()}}
	env.s.prep.attachFaults = map[string]int{"IPHONE-2": 3}
	env.s.prep.mu.Unlock()
	got := measure(env, true)
	if !slices.Equal(got, []int32{2, 1, 2, 1, 1, 0}) {
		t.Fatalf("with marks and faults: %v, want %v then 1 and 0", got, want)
	}
}

// failDriver makes the driver itself fail to start with msg while on.
func failDriver(env *prepEnv, on *atomic.Bool, msg func(id string) string) {
	prev := env.s.deps.NewDriver
	env.s.deps.NewDriver = func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
		if on.Load() {
			return nil, daemon.DriverInfo{}, nil, daemon.Errorf(daemon.CodeDeviceError, "WDA failed to start: %s", msg(id))
		}
		return prev(ctx, id, cfg)
	}
}

const realDest = "xcodebuild: error: Timed out waiting for all destinations matching the provided destination specifier to become available\n\nFull log: /tmp/runner.log"

// The driver's own multi-line failure, not the injected fault, reaches
// noteAttach through AttachDevice whole.
func TestAttachFailure_DriverFailureText(t *testing.T) {
	ctx := context.Background()
	env, _, _ := newWedgeEnv(t)
	var on atomic.Bool
	text := realDest
	failDriver(env, &on, func(string) string { return text })
	on.Store(true)
	_, err := env.local.AcquireLease(ctx, daemon.LeaseRequest{Device: "TV-1", TTLSec: 60, Attach: attachCfg})
	wantErrCode(t, err, daemon.CodeDeviceError)
	env.tornDown()
	if m, ok := env.markOf("TV-1"); !ok || strings.Contains(m.reason, "\n") {
		t.Fatalf("mark %+v %t", m, ok)
	}
	// The iPhone's own ineligible entry, locked: no restart fixes it.
	text = ineligible("Lab iPhone is locked. Unlock it to continue.")
	_, err = env.local.AcquireLease(ctx, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60, Attach: attachCfg})
	wantErrCode(t, err, daemon.CodeDeviceError)
	env.tornDown()
	if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady || env.destFailed("IPHONE-1") {
		t.Fatalf("locked iPhone: %+v", rec)
	}
}

// An attach that fails on its destination after its lease expired is still
// noted and marks the TV; the request itself was answered LEASE_EXPIRED.
func TestAttachFailure_LateAttachIsNoted(t *testing.T) {
	ctx := context.Background()
	env, _, _ := newWedgeEnv(t)
	attaching, release := make(chan struct{}), make(chan struct{})
	prev := env.s.deps.NewDriver
	env.s.deps.NewDriver = func(c context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
		if id != "TV-1" {
			return prev(c, id, cfg)
		}
		close(attaching)
		<-release
		return nil, daemon.DriverInfo{}, nil, daemon.Errorf(daemon.CodeDeviceError, "WDA failed to start: %s", realDest)
	}
	done := make(chan error, 1)
	go func() {
		_, err := env.local.AcquireLease(ctx, daemon.LeaseRequest{Device: "TV-1", TTLSec: 5, Attach: attachCfg})
		done <- err
	}()
	<-attaching
	env.clock.advance(6 * time.Second)
	env.s.sweepLeases()
	wantErrCode(t, <-done, daemon.CodeLeaseExpired)
	if _, ok := env.markOf("TV-1"); ok {
		t.Fatal("marked before the attach ended")
	}
	close(release)
	env.tornDown()
	waitFor(t, func() bool { _, ok := env.markOf("TV-1"); return ok })
	if !env.destFailed("TV-1") {
		t.Fatal("not noted")
	}
}

// Under a held lease the attach route fails an iPhone's record: nothing
// re-enumerates, retries or resets the phone while the lease holds it, a
// second attach works, and it is leasable again as the lease ends.
func TestAttachFailure_FailedRecordUnderAHeldLease(t *testing.T) {
	ctx := context.Background()
	env, f, r := newWedgeEnv(t)
	l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	env.armAttach("IPHONE-1", 1)
	_, err := env.local.Attach(ctx, "IPHONE-1", *attachCfg)
	wantErrCode(t, err, daemon.CodeDeviceError)
	var on1 atomic.Int32
	env.mu.Lock()
	ios := env.ios
	env.ios = func(c context.Context, id string, attached func()) (map[string]any, error) {
		if id == "IPHONE-1" {
			on1.Add(1)
		}
		return ios(c, id, attached)
	}
	env.mu.Unlock()
	for range 3 {
		env.clock.advance(6 * time.Minute)
		env.listAll()
		env.tickSettled()
	}
	if f.helped() != 0 || r.n.Load() != 0 || on1.Load() != 0 {
		t.Fatalf("under the lease: %d re-enumerations, %d resets, %d sessions on the phone", f.helped(), r.n.Load(), on1.Load())
	}
	if _, live := env.s.leases.get(l.Lease.ID); !live {
		t.Fatal("the lease ended")
	}
	if _, err := env.local.Attach(ctx, "IPHONE-1", *attachCfg); err != nil {
		t.Fatalf("second attach: %v", err)
	}
	if env.destFailed("IPHONE-1") {
		t.Fatal("a working attach kept the note")
	}
	env.logPrep("attached again under the lease", "IPHONE-1")
	if _, err := env.local.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	env.logPrep("after the release", "IPHONE-1")
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available {
		t.Fatalf("after the release: %+v available %t", d.Prep, d.Available)
	}
}

// A new engine on the same home starts with no mark, note or wedge.
func TestAttachFailure_RestartForgets(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.attachFails("TV-1")
	env.attachFails("IPHONE-1")
	if env.wedgeOf() == nil {
		t.Fatal("no wedge")
	}
	env.settled()
	p := newPreparer(env.s.Server)
	defer p.stop()
	p.mu.Lock()
	defer p.mu.Unlock()
	if len(p.cd.marks) != 0 || len(p.cd.destFails) != 0 || p.cd.wedge != nil || p.cdViewLocked() != nil {
		t.Fatalf("a new preparer starts with %+v", p.cd)
	}
}

// A marked TV asked for with portForward keeps the answer a TV always
// had, by id and by selector.
func TestAttachFailure_PortForwardOnAMarkedTV(t *testing.T) {
	ctx := context.Background()
	env, _, _ := newWedgeEnv(t)
	ask := func() (out []string) {
		for _, req := range []daemon.LeaseRequest{
			{Device: "TV-1", TTLSec: 60, Require: []string{daemon.RequirePortForward}},
			{Select: &daemon.LeaseSelector{Kind: "tv"}, TTLSec: 60, Require: []string{daemon.RequirePortForward}},
		} {
			_, err := env.local.AcquireLease(ctx, req)
			if err == nil {
				t.Fatal("leased")
			}
			out = append(out, err.Error())
		}
		return out
	}
	before := ask()
	env.attachFails("TV-1")
	after := ask()
	if strings.Join(before, "|") != strings.Join(after, "|") {
		t.Fatalf("before %q\nafter %q", before, after)
	}
	t.Logf("%q", after)
	if code, _, _ := postPrepare(t, env.local, "TV-1"); code != http.StatusOK {
		t.Fatalf("retry %d", code)
	}
}

// Under one lease the attach fails on its destination, then works: the
// iPhone's record is ready again at once, on disk too, with the address it
// had, and its episode and its part in the wedge over. It is leased again
// with no re-enumeration.
func TestAttachFailure_WorkingAttachReadiesTheIPhone(t *testing.T) {
	ctx := context.Background()
	env, f, r := newWedgeEnv(t)
	logged := captureLog(t)
	l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	env.attachFails("TV-1")
	env.armAttach("IPHONE-1", 1)
	_, err := env.local.Attach(ctx, "IPHONE-1", *attachCfg)
	wantErrCode(t, err, daemon.CodeDeviceError)
	if w := env.wedgeOf(); !slices.Equal(w, []string{"IPHONE-1", "TV-1"}) {
		t.Fatalf("wedge %v", w)
	}
	// Its episode wants the reset too, as a network-only phone's does.
	env.s.prep.mu.Lock()
	ep := env.s.prep.episodeLocked("IPHONE-1")
	ep.notUSB, ep.wantsReset = true, true
	env.s.prep.mu.Unlock()
	env.clock.advance(time.Minute)
	if _, err := env.local.Attach(ctx, "IPHONE-1", *attachCfg); err != nil {
		t.Fatal(err)
	}
	env.settled()
	now := env.clock.now()
	rec, _ := env.recOf("IPHONE-1")
	if rec.state != daemon.PrepReady || rec.step != "" || rec.reason != "" || rec.destination || !rec.failedAt.IsZero() ||
		!rec.since.Equal(now) || !rec.retryAt.IsZero() || rec.address == nil || rec.address.IPv4 != iphoneIP {
		t.Fatalf("record %+v", rec)
	}
	if _, ok := env.episodeOf("IPHONE-1"); ok || env.destFailed("IPHONE-1") || env.wedgeOf() != nil {
		t.Fatalf("episode kept %t, noted %t, wedge %v", ok, env.destFailed("IPHONE-1"), env.wedgeOf())
	}
	if v := resetOf(env, "TV-1"); v == nil || v.Wedge != nil || !slices.Equal(v.Devices, []string{"TV-1"}) {
		t.Fatalf("reset %+v", v)
	}
	if saved := env.savedPreps()["IPHONE-1"]; saved.State != daemon.PrepReady || saved.Reason != "" || saved.Address == nil || saved.Address.IPv4 != iphoneIP {
		t.Fatalf("saved %+v", saved)
	}
	env.logPrep("attached and working", "IPHONE-1")
	// TV-1's Retry ends its own want, the last one.
	if code, de, _ := postPrepare(t, env.local, "TV-1"); code != http.StatusOK {
		t.Fatalf("retry TV-1: %d %v", code, de)
	}
	if !env.cd().wantedSince.IsZero() {
		t.Fatal("the reset is still wanted")
	}
	if _, err := env.local.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	d := env.device("IPHONE-1")
	if d.Prep.State != daemon.PrepReady || !d.Available || d.Address == nil || d.Address.IPv4 != iphoneIP {
		t.Fatalf("released: %+v, address %+v, available %t", d.Prep, d.Address, d.Available)
	}
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60})
	env.clock.advance(usbFailedAge)
	env.listAll()
	if f.helped() != 0 || r.n.Load() != 0 {
		t.Fatalf("%d re-enumerations, %d resets of a phone that works", f.helped(), r.n.Load())
	}
	if want := "prepare IPHONE-1: ready: an attach works again"; countIn(logged(), want) != 1 {
		t.Fatalf("log lacks %q:\n%s", want, logged())
	}
}

// A working attach leaves alone a record that something running decides: a
// preparation, a read or a USB recovery. Any other is ready, whatever failed.
// With no record it ends the episode's want.
func TestAttachFailure_WorkingAttachLeavesOtherRecords(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	p := env.s.prep
	for name, set := range map[string]func(*prepState, *usbEpisode){
		"running":    func(rec *prepState, _ *usbEpisode) { rec.running = true },
		"probing":    func(rec *prepState, _ *usbEpisode) { rec.probing = true },
		"recovering": func(_ *prepState, ep *usbEpisode) { ep.inFlight = true },
		// Decided by the attach.
		"other failures": func(rec *prepState, _ *usbEpisode) { rec.destination = false },
	} {
		p.mu.Lock()
		old := p.recs["IPHONE-1"]
		rec := &prepState{platform: "ios", state: daemon.PrepFailed, destination: true}
		p.recs["IPHONE-1"] = rec
		p.episodes = map[string]*usbEpisode{"IPHONE-1": {attempts: 3}}
		set(rec, p.episodes["IPHONE-1"])
		p.mu.Unlock()
		p.noteAttach(context.Background(), "IPHONE-1", nil)
		p.mu.Lock()
		state, ep := rec.state, p.episodes["IPHONE-1"]
		p.recs["IPHONE-1"], p.episodes = old, nil
		p.mu.Unlock()
		if name == "other failures" {
			if state != daemon.PrepReady || ep != nil {
				t.Fatalf("%s: state %s, episode %+v", name, state, ep)
			}
			continue
		}
		if state != daemon.PrepFailed || ep == nil {
			t.Fatalf("%s: state %s, episode %+v", name, state, ep)
		}
	}
	p.mu.Lock()
	old := p.recs["IPHONE-1"]
	delete(p.recs, "IPHONE-1")
	p.episodes = map[string]*usbEpisode{"IPHONE-1": {attempts: 3, wantsReset: true}}
	p.cdRefreshLocked(p.now())
	p.mu.Unlock()
	if env.cd().wantedSince.IsZero() {
		t.Fatal("the episode wants no reset")
	}
	p.noteAttach(context.Background(), "IPHONE-1", nil)
	if _, ok := env.episodeOf("IPHONE-1"); ok || !env.cd().wantedSince.IsZero() {
		t.Fatal("a working attach left the want of a phone with no record")
	}
	p.mu.Lock()
	p.recs["IPHONE-1"] = old
	p.mu.Unlock()
}

// stillFails has every iPhone's session fail as an injected attach fault
// does, until heal.
func (e *prepEnv) stillFails() (heal func()) {
	e.mu.Lock()
	works := e.ios
	e.mu.Unlock()
	e.setIOS(func(context.Context, string, func()) (map[string]any, error) {
		return nil, errors.New(injectedAttachReason)
	})
	return func() { e.setIOS(works) }
}

// markedIPhone leases IPHONE-1, lists it not ready, so its record is
// dropped, and fails an attach of it on its destination: it is marked.
func markedIPhone(t *testing.T, env *prepEnv) (lease string) {
	t.Helper()
	l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	env.armAttach("IPHONE-1", 1)
	env.setReady("IPHONE-1", false)
	env.listAll()
	if _, ok := env.recOf("IPHONE-1"); ok {
		t.Fatal("listed not ready, it kept its record")
	}
	_, err := env.local.Attach(context.Background(), "IPHONE-1", *attachCfg)
	wantErrCode(t, err, daemon.CodeDeviceError)
	if _, ok := env.markOf("IPHONE-1"); !ok {
		t.Fatal("an iPhone with no record was not marked")
	}
	return l.Lease.ID
}

// A marked iPhone listed ready again while it is leased gets a failed
// record in place of its mark, not a ready one: it stays out of the pool
// until an attach or a preparation of it works. A preparation that works
// ends every want of the reset, so the healthy phone never drains the
// machine.
func TestAttachFailure_IPhoneMarkBecomesItsRecord(t *testing.T) {
	ctx := context.Background()
	env, _, r := newWedgeEnv(t)
	failedAt := env.clock.now()
	lease := markedIPhone(t, env)
	env.clock.advance(5 * time.Second)
	env.setReady("IPHONE-1", true)
	env.listAll()
	rec, _ := env.recOf("IPHONE-1")
	if _, ok := env.markOf("IPHONE-1"); ok || rec.state != daemon.PrepFailed || !rec.destination || rec.reason != injectedAttachReason ||
		!rec.since.Equal(failedAt) || !rec.failedAt.Equal(failedAt) {
		t.Fatalf("marked %t, record %+v", ok, rec)
	}
	if saved := env.savedPreps()["IPHONE-1"]; saved.State != daemon.PrepFailed || saved.Address == nil || saved.Address.IPv4 != iphoneIP {
		t.Fatalf("saved %+v", saved)
	}
	// Its retry has come, so the lease's end prepares it.
	heal := env.stillFails()
	if _, err := env.local.ReleaseLease(ctx, lease); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	env.wantRefused("IPHONE-1", "device IPHONE-1 is not ready (no lease holds it): "+injectedAttachReason)
	heal()
	if code, de, _ := postPrepare(t, env.local, "IPHONE-1"); code != http.StatusOK {
		t.Fatalf("prepare: %d %v", code, de)
	}
	env.settled()
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available || d.Prep.Recovery != nil {
		t.Fatalf("prepared again: %+v available %t", d.Prep, d.Available)
	}
	env.lease(env.local, daemon.LeaseRequest{Device: "TV-1", TTLSec: 4 * 3600})
	env.tickSettled()
	env.clock.advance(2*time.Hour + time.Minute)
	env.tickSettled()
	env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 60})
	if r.n.Load() != 0 {
		t.Fatalf("%d resets", r.n.Load())
	}
}

// A marked iPhone that is idle when it is listed ready again is prepared,
// and the preparation takes the mark over whatever it finds: ready, failed
// on its destination (the record then carries the failure), or failed for
// a reason a restart cannot fix.
func TestAttachFailure_PreparationTakesTheMarkOver(t *testing.T) {
	for name, tc := range map[string]struct {
		err   error
		state string
		noted bool
	}{
		"ready":       {nil, daemon.PrepReady, false},
		"destination": {errors.New(injectedDestinationFault), daemon.PrepFailed, true},
		"locked":      {errors.New(ineligible("Lab iPhone is locked. Unlock it to continue.")), daemon.PrepFailed, false},
	} {
		t.Run(name, func(t *testing.T) {
			env, _, _ := newWedgeEnv(t)
			lease := markedIPhone(t, env)
			if _, err := env.local.ReleaseLease(context.Background(), lease); err != nil {
				t.Fatal(err)
			}
			env.tornDown()
			if tc.err != nil {
				env.setIOS(func(context.Context, string, func()) (map[string]any, error) { return nil, tc.err })
			}
			if _, ok := env.markOf("IPHONE-1"); !ok {
				t.Fatal("the lease's end cleared the mark")
			}
			env.setReady("IPHONE-1", true)
			env.listAll()
			rec, _ := env.recOf("IPHONE-1")
			if _, ok := env.markOf("IPHONE-1"); ok || rec.state != tc.state || rec.destination != tc.noted || env.destFailed("IPHONE-1") != tc.noted {
				t.Fatalf("marked %t, noted %t, record %+v", ok, env.destFailed("IPHONE-1"), rec)
			}
			if !env.cd().wantedSince.IsZero() {
				t.Fatal("the reset is still wanted")
			}
		})
	}
}

// An attach whose client goes while the driver starts answers the driver
// start's error, a DEVICE_ERROR, and says nothing of the device: its
// destination failure and its mark stay. One that failed on its
// destination is a verdict, client or no client.
func TestAttachFailure_CancelledAttachKeepsTheNote(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	l := env.lease(env.local, daemon.LeaseRequest{Device: "TV-1", TTLSec: 3600})
	env.armAttach("TV-1", 1)
	_, err := env.local.Attach(context.Background(), "TV-1", *attachCfg)
	wantErrCode(t, err, daemon.CodeDeviceError)
	prev := env.s.deps.NewDriver
	started := make(chan struct{})
	env.s.deps.NewDriver = func(c context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
		if id != "TV-1" {
			return prev(c, id, cfg)
		}
		close(started)
		<-c.Done()
		return nil, daemon.DriverInfo{}, nil, c.Err()
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { _, err := env.local.Attach(ctx, "TV-1", *attachCfg); done <- err }()
	<-started
	cancel()
	if err := <-done; err == nil {
		t.Fatal("the cancelled attach worked")
	}
	// The teardown waits for the attach to unwind, and so to be noted.
	if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	if _, ok := env.markOf("TV-1"); !ok || !env.destFailed("TV-1") {
		t.Fatalf("after a cancelled attach: marked %t, noted %t", ok, env.destFailed("TV-1"))
	}
	p := env.s.prep
	p.noteAttach(ctx, "IPHONE-1", injectedAttachFault("IPHONE-1"))
	if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepFailed || !env.destFailed("IPHONE-1") {
		t.Fatalf("a destination failure after the client left: %+v", rec)
	}
	env.settled()
}

// attachUnderLease runs the attach route on id under a lease its test
// holds: armed to fail on its destination when fails.
func (e *prepEnv) attachUnderLease(id string, fails bool) {
	e.t.Helper()
	if fails {
		e.armAttach(id, 1)
	}
	_, err := e.local.Attach(context.Background(), id, *attachCfg)
	if fails {
		wantErrCode(e.t, err, daemon.CodeDeviceError)
	} else if err != nil {
		e.t.Fatal(err)
	}
	e.settled()
}

// An Apple TV a restart does not fix, leased again after each reset, is
// reset for with the gap's doubling: the reset clears its mark, which says
// nothing of whether the TV works. An attach that works, a Retry, unsharing
// it, or its being gone ends the streak.
func TestAttachFailure_StreakOutlivesTheMark(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	env.attachFails("TV-1")
	env.tickSettled()
	for i, gap := range []time.Duration{30 * time.Minute, time.Hour, 2 * time.Hour, 4 * time.Hour, 4 * time.Hour} {
		if int(r.n.Load()) != i+1 || env.cd().streak != i+1 || !env.cd().wantedSince.IsZero() {
			t.Fatalf("after reset %d: %d resets, %+v", i+1, r.n.Load(), env.cd())
		}
		last := env.cd().last
		env.attachFails("TV-1")
		if v := resetOf(env, "TV-1"); v == nil || v.DueAt != last.Add(gap).UTC().Format(time.RFC3339) {
			t.Fatalf("after reset %d: %+v, want due %s later", i+1, v, gap)
		}
		env.clock.advance(gap - time.Second)
		env.tickSettled()
		if int(r.n.Load()) != i+1 {
			t.Fatalf("reset before the gap of %s", gap)
		}
		env.clock.advance(time.Second)
		env.tickSettled()
	}
	streak := env.cd().streak
	restore := func() {
		env.s.prep.mu.Lock()
		defer env.s.prep.mu.Unlock()
		env.s.prep.cd.streak = streak
		env.s.prep.cd.last = env.clock.now()
		env.s.prep.unhealedLocked("TV-1").reset = true
	}
	over := func(what string) {
		t.Helper()
		if cd := env.cd(); cd.streak != 0 || len(cd.unhealed) != 0 {
			t.Fatalf("%s: streak %d, unhealed %v", what, cd.streak, cd.unhealed)
		}
	}
	// Left alone, the TV keeps the streak for a day, and that it drained the
	// machine for longer.
	env.clock.advance(coreDeviceStreakMax - time.Second)
	env.tickSettled()
	if env.cd().streak != streak {
		t.Fatal("the streak ended within a day")
	}
	env.clock.advance(time.Second)
	env.tickSettled()
	if cd := env.cd(); cd.streak != 0 || cd.unhealed["TV-1"] == nil {
		t.Fatalf("a day on: %+v", cd)
	}
	restore()
	l := env.lease(env.local, daemon.LeaseRequest{Device: "TV-1", TTLSec: 60, Attach: attachCfg})
	over("an attach that works")
	if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	restore()
	env.attachFails("TV-1")
	if code, de, _ := postPrepare(t, env.local, "TV-1"); code != http.StatusOK {
		t.Fatalf("retry: %d %v", code, de)
	}
	over("a Retry")
	restore()
	env.mu.Lock()
	env.tv = false
	env.mu.Unlock()
	env.listAll()
	env.clock.advance(usbAbsentAfterRecovery)
	env.listAll()
	if env.cd().streak != streak {
		t.Fatal("forgotten within the absence allowed")
	}
	env.clock.advance(time.Second)
	env.listAll()
	over("gone")
	restore()
	env.s.prep.shareChanged(daemon.DeviceInfo{ID: "TV-1"}, false)
	over("unshared")
}

// A TV whose mark has drained the busy machine does not drain it again
// after a reset that did not heal it.
func TestAttachFailure_DrainedOutlivesTheMark(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	drains := 0
	for cycle := 1; cycle <= 3; cycle++ {
		env.attachFails("TV-1")
		l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 3600})
		was := false
		for range 21 {
			env.busyFor(l.Lease.ID, 20*time.Minute)
			now := env.cd().draining
			if now && !was {
				drains++
			}
			was = now
		}
		if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
			t.Fatal(err)
		}
		env.tornDown()
		env.tickSettled()
		if int(r.n.Load()) != cycle || env.cd().streak != cycle {
			t.Fatalf("cycle %d: %d resets, streak %d", cycle, r.n.Load(), env.cd().streak)
		}
	}
	if drains != 1 {
		t.Fatalf("one bad TV drained the machine %d times", drains)
	}
}

// A TV and an iPhone that go on failing latch the wedge again after each
// reset; the reset that pruned the TV from it does not end the streak.
func TestAttachFailure_WedgeWithATVKeepsTheStreak(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	for i := 1; i <= 3; i++ {
		env.failOn("IPHONE-1", 1)
		env.s.prep.setFaults("IPHONE-1", 50)
		env.noteDestFail("TV-1")
		if env.wedgeOf() == nil {
			t.Fatalf("no wedge in cycle %d", i)
		}
		env.clock.advance(coreDeviceGapAfter(env.cd().streak))
		env.tickSettled()
		if int(r.n.Load()) != i || env.cd().streak != i {
			t.Fatalf("cycle %d: %d resets, streak %d", i, r.n.Load(), env.cd().streak)
		}
		env.s.prep.setFaults("IPHONE-1", 0)
	}
}

// A marked TV's holder retries the failing attach: the mark takes the new
// reason and keeps when it began and that it has drained the machine, which
// drains once, not at each attach.
func TestAttachFailure_RepeatedFailureKeepsTheMark(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	since := env.at(0)
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "TV-1", TTLSec: 3600})
	drains, was := 0, false
	for range 24 {
		env.armAttach("TV-1", 1)
		_, err := env.remote.Attach(context.Background(), "TV-1", *attachCfg)
		wantErrCode(t, err, daemon.CodeDeviceError)
		env.busyFor(l.Lease.ID, 30*time.Minute)
		now := env.cd().draining
		if now && !was {
			drains++
		}
		was = now
	}
	if m, _ := env.markOf("TV-1"); !m.drained || m.at.UTC().Format(time.RFC3339) != since {
		t.Fatalf("mark %+v, want since %s", m, since)
	}
	if d := env.device("TV-1"); d.Prep.Since != since {
		t.Fatalf("prep %+v", d.Prep)
	}
	if drains != 1 || r.n.Load() != 0 {
		t.Fatalf("%d drains, %d resets", drains, r.n.Load())
	}
	env.s.prep.noteAttach(context.Background(), "TV-1", daemon.Errorf(daemon.CodeDeviceError, "%s", injectedDestinationFault))
	if m, _ := env.markOf("TV-1"); m.reason == injectedAttachReason || m.reason == "" {
		t.Fatalf("the reason is not the latest: %+v", m)
	}
}

// An Apple device that is not shared is no part of the pool: its failed
// attach is neither noted nor marked, so the shared pool never resets or
// drains for it. A listing that finds a marked TV no longer shared forgets
// its mark and its failure; shared again, it is noted again.
func TestAttachFailure_UnsharedDeviceIsIgnored(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.attachFails("TV-1")
	env.rewrite(strings.Replace(prepShared, `{"id": "TV-1"}`, `{"id": "IPHONE-2"}`, 1))
	env.listAll()
	if _, ok := env.markOf("TV-1"); ok || env.destFailed("TV-1") || !env.cd().wantedSince.IsZero() {
		t.Fatalf("no longer shared: marked %t, noted %t", ok, env.destFailed("TV-1"))
	}
	// A local caller may still lease and attach it.
	var on atomic.Bool
	failDriver(env, &on, func(string) string { return realDest })
	on.Store(true)
	_, err := env.local.AcquireLease(context.Background(), daemon.LeaseRequest{Device: "TV-1", TTLSec: 60, Attach: attachCfg})
	wantErrCode(t, err, daemon.CodeDeviceError)
	env.tornDown()
	on.Store(false)
	if _, ok := env.markOf("TV-1"); ok || env.destFailed("TV-1") || !env.cd().wantedSince.IsZero() {
		t.Fatalf("unshared: marked %t, noted %t", ok, env.destFailed("TV-1"))
	}
	env.failOn("IPHONE-1", 1)
	if env.wedgeOf() != nil {
		t.Fatal("an unshared TV's failure latched the wedge")
	}
	env.rewrite(strings.Replace(prepShared, `{"id": "TV-1"}`, `{"id": "TV-1"}, {"id": "IPHONE-2"}`, 1))
	env.listAll()
	env.attachFails("TV-1")
	if _, ok := env.markOf("TV-1"); !ok || !env.destFailed("TV-1") {
		t.Fatal("shared again, its failure was not noted")
	}
}

// A marked TV that is switched off wants no reset after 30 s, so the
// machine neither resets nor drains for it, but keeps its mark; switched on
// again, or failing again, it wants the reset again.
func TestAttachFailure_NotReadyTVPausesItsWant(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	shareTV2(env)
	env.attachFails("TV-2")
	env.setReady("TV-2", false)
	env.listAll()
	env.clock.advance(20 * time.Second)
	env.listAll()
	if env.cd().wantedSince.IsZero() {
		t.Fatal("the want ended within a re-enumeration")
	}
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "TV-1", TTLSec: 3600})
	env.clock.advance(11 * time.Second)
	env.listAll()
	if cd := env.cd(); !cd.wantedSince.IsZero() || env.destFailed("TV-2") {
		t.Fatalf("31 s not ready: %+v", cd)
	}
	env.busyFor(l.Lease.ID, 3*time.Hour)
	if r.n.Load() != 0 || env.cd().draining {
		t.Fatalf("%d resets, %+v", r.n.Load(), env.cd())
	}
	if d := env.device("TV-2"); d.Prep == nil || d.Prep.State != daemon.PrepFailed || d.Prep.Reason != injectedAttachReason {
		t.Fatalf("the mark is gone: %+v", d.Prep)
	}
	env.s.prep.noteAttach(context.Background(), "TV-2", injectedAttachFault("TV-2"))
	if env.cd().wantedSince.IsZero() {
		t.Fatal("failing again, it wants no reset")
	}
	env.listAll()
	env.clock.advance(31 * time.Second)
	env.listAll()
	if !env.cd().wantedSince.IsZero() {
		t.Fatal("still not ready, the want goes on")
	}
	env.setReady("TV-2", true)
	env.listAll()
	if v := resetOf(env, "TV-2"); v == nil || !slices.Equal(v.Devices, []string{"TV-2"}) {
		t.Fatalf("ready again: %+v", v)
	}
	if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	env.tickSettled()
	if _, ok := env.markOf("TV-2"); ok || r.n.Load() != 1 {
		t.Fatalf("marked %t, %d resets", ok, r.n.Load())
	}
}

// An attach failure costs the lease holder no port forwarding: the iPhone
// keeps its last known address, failed and ready again, also when its record
// was dropped meanwhile and across an engine restart.
func TestAttachFailure_KeepsTheAddress(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	forwards := func(when string) {
		t.Helper()
		ip, de := env.s.forwardAddress(context.Background(), env.device("IPHONE-1"))
		if de != nil || ip.String() != iphoneIP {
			t.Fatalf("%s: %v %v", when, ip, de)
		}
	}
	l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	forwards("leased")
	env.attachUnderLease("IPHONE-1", true)
	forwards("after a failed attach")
	again := newPreparer(env.s.Server)
	defer again.stop()
	if a := again.last["IPHONE-1"].Address; a == nil || a.IPv4 != iphoneIP {
		t.Fatalf("a restarted engine restores no address from %+v", again.last["IPHONE-1"])
	}
	env.attachUnderLease("IPHONE-1", false)
	forwards("after a working attach")
	if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()

	markedIPhone(t, env)
	env.setReady("IPHONE-1", true)
	env.listAll()
	forwards("recorded again, failed")
	env.attachUnderLease("IPHONE-1", false)
	forwards("recorded again, working")
}

// On a hub with no team a preparation runs no session, so it tests nothing:
// the iPhone an attach failed is leasable again after its re-enumeration,
// but its failure stays noted and its attempts count, and the fourth
// failure wants the reset. The reset, which nothing tests either, ends the
// want and keeps the streak; an attach that works ends all of it.
func TestAttachFailure_NoTeamTestsNothing(t *testing.T) {
	env, f, r := newWedgeEnv(t)
	env.rewrite(strings.Replace(prepNoTeam, `{"id": "TV-1"}`, `{"id": "TV-1"}, {"id": "IPHONE-2"}`, 1))
	env.listAll()
	for i, gap := range []time.Duration{0, 5 * time.Minute, 15 * time.Minute} {
		env.clock.advance(gap)
		env.attachFails("IPHONE-1")
		env.clock.advance(usbFailedAge)
		env.listAll()
		ep, _ := env.episodeOf("IPHONE-1")
		if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady || ep.attempts != i+1 || f.helped() != i+1 || !env.destFailed("IPHONE-1") {
			t.Fatalf("after failure %d: %+v, episode %+v, noted %t", i+1, rec, ep, env.destFailed("IPHONE-1"))
		}
	}
	env.attachFails("IPHONE-1")
	if v := resetOf(env, "IPHONE-1"); v == nil || v.Wedge != nil {
		t.Fatalf("its USB attempts are spent: %+v", v)
	}
	env.tickSettled()
	if cd := env.cd(); r.n.Load() != 1 || !cd.wantedSince.IsZero() || cd.streak != 1 || env.destFailed("IPHONE-1") {
		t.Fatalf("after the reset: %d resets, %+v", r.n.Load(), cd)
	}
	if d := env.device("IPHONE-1"); !d.Available {
		t.Fatalf("not leasable after the reset: %+v", d.Prep)
	}
	env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 60, Attach: attachCfg})
	if _, ok := env.episodeOf("IPHONE-1"); ok || env.cd().streak != 0 {
		t.Fatalf("an attach that works left the episode or the streak %d", env.cd().streak)
	}
}

// With no team, two attach failures wedge the machine and one reset ends
// it: nothing tests the phones after it, so nothing else could.
func TestAttachFailure_NoTeamWedgeEndsWithTheReset(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	env.rewrite(strings.Replace(prepNoTeam, `{"id": "TV-1"}`, `{"id": "TV-1"}, {"id": "IPHONE-2"}`, 1))
	env.listAll()
	env.attachFails("IPHONE-1")
	env.attachFails("IPHONE-2")
	if env.wedgeOf() == nil {
		t.Fatal("no wedge")
	}
	for range 10 {
		env.tickSettled()
		env.clock.advance(time.Hour)
	}
	if r.n.Load() != 1 || env.wedgeOf() != nil || !env.device("IPHONE-1").Available {
		t.Fatalf("%d resets, wedge %v", r.n.Load(), env.wedgeOf())
	}
}

// A network-only iPhone found on USB again keeps wanting the reset when its
// USB attempts are already spent, with the streak and its gap.
func TestAttachFailure_NetworkOnlyThenUSBKeepsASpentWant(t *testing.T) {
	env, f, _ := newCDEnv(t)
	spareAppleTVs(env, 3)
	exhaust(t, env, f, "IPHONE-1", 60)
	p := env.s.prep
	p.mu.Lock()
	p.episodes["IPHONE-1"].notUSB = true
	p.cd.streak, p.cd.last = 3, p.now()
	due := p.cdDueLocked()
	p.mu.Unlock()
	env.clock.advance(usbGapLate)
	env.listAll()
	ep, _ := env.episodeOf("IPHONE-1")
	if ep.notUSB || !ep.wantsReset || ep.attempts != 4 || env.cd().streak != 3 {
		t.Fatalf("episode %+v, streak %d", ep, env.cd().streak)
	}
	if v := resetOf(env, "IPHONE-1"); v == nil || v.DueAt != due.UTC().Format(time.RFC3339) {
		t.Fatalf("reset %+v, want due %s", v, due.UTC().Format(time.RFC3339))
	}
}

// A network-only iPhone on a machine another lease keeps in use keeps its
// 5-minute retry, its only other recovery.
func TestAttachFailure_NetworkOnlyRetriesOnABusyMachine(t *testing.T) {
	env, f, r := newCDEnv(t)
	spareAppleTVs(env, 3)
	f.set("IPHONE-1", func(p *usbPhone) { p.conn = "Network" })
	l := env.lease(env.remote, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 3600})
	env.failOn("IPHONE-1", 1)
	env.busyFor(l.Lease.ID, time.Minute)
	if ep, _ := env.episodeOf("IPHONE-1"); !ep.wantsReset {
		t.Fatalf("episode %+v", ep)
	}
	env.busyFor(l.Lease.ID, 5*time.Minute)
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || r.n.Load() != 0 {
		t.Fatalf("6 minutes on: %+v, %d resets", d.Prep, r.n.Load())
	}
}

// The steps of the e2e script's attach-wedge phase: the first phone, whose
// attach failed under no lease of its own, is refused as a failed iPhone,
// with the drain in its prep; a healthy Apple device is refused for the
// drain, which names the wedge.
func TestAttachFailure_RefusalsUnderTheWedge(t *testing.T) {
	ctx := context.Background()
	env, _, r := newWedgeEnv(t)
	l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 900})
	env.attachFails("IPHONE-1")
	env.attachUnderLease("IPHONE-2", true)
	de := env.wantRefused("IPHONE-1", "device IPHONE-1 is not ready (no lease holds it): "+injectedAttachReason)
	wantHeld(t, de, daemon.HeldByPreparation, env.at(0))
	prep, _ := de.Details["prep"].(map[string]any)
	recovery, _ := prep["recovery"].(map[string]any)
	reset, _ := recovery["coreDeviceReset"].(map[string]any)
	if reset["state"] != daemon.ResetDraining || fmt.Sprint(reset["wedge"]) != "[IPHONE-1 IPHONE-2]" {
		t.Fatalf("details.prep %v", prep)
	}
	_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "TV-1", TTLSec: 60})
	if de := wantErrCode(t, err, daemon.CodeDeviceInUse); de.Details["heldBy"] != daemon.HeldByCoreDeviceReset || !strings.Contains(de.Message, "CoreDevice looks wedged") {
		t.Fatalf("TV-1: %q %v", de.Message, de.Details)
	}
	if _, err := env.local.ReleaseLease(ctx, l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	env.tickSettled()
	if r.n.Load() != 1 || !env.device("IPHONE-1").Available || !env.device("IPHONE-2").Available {
		t.Fatalf("%d resets", r.n.Load())
	}
}

// A lease whose own attach failed on its destination still holds its
// device: another caller is told so, with the holder, as for any leased
// device, whether the attach failed a record or marked the device. Once the
// lease ends the device itself is what refuses.
func TestAttachFailure_TheHolderIsNamed(t *testing.T) {
	ctx := context.Background()
	env, _, _ := newWedgeEnv(t)
	spareAppleTVs(env, 3)
	for _, id := range []string{"IPHONE-1", "TV-1"} {
		l := env.lease(env.local, daemon.LeaseRequest{Device: id, TTLSec: 600, Holder: "alice"})
		_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: id, TTLSec: 60})
		before := wantErrCode(t, err, daemon.CodeDeviceInUse)
		env.attachUnderLease(id, true)
		_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: id, TTLSec: 60})
		de := wantErrCode(t, err, daemon.CodeDeviceInUse)
		if de.Message != before.Message || de.Details["heldBy"] != daemon.HeldByLease || de.Details["holder"] != before.Details["holder"] || de.Details["holder"] == nil {
			t.Fatalf("%s: %q %v, want %q", id, de.Message, de.Details, before.Message)
		}
		if id == "IPHONE-1" {
			// Also for a lease that needs an address it does not have.
			env.s.prep.mu.Lock()
			rec := env.s.prep.recs[id]
			addr := rec.address
			rec.address = nil
			env.s.prep.mu.Unlock()
			if e := env.s.forwardRefusal(env.device(id)); e == nil || e.Details["heldBy"] != daemon.HeldByLease {
				t.Fatalf("a forward: %v", e)
			}
			env.s.prep.mu.Lock()
			rec.address = addr
			env.s.prep.mu.Unlock()
		}
		if _, err := env.local.ReleaseLease(ctx, l.Lease.ID); err != nil {
			t.Fatal(err)
		}
		env.tornDown()
		_, err = env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: id, TTLSec: 60})
		if id == "TV-1" {
			wantErrCode(t, err, daemon.CodeDeviceError)
		} else if de := wantErrCode(t, err, daemon.CodeDeviceInUse); de.Details["heldBy"] != daemon.HeldByPreparation {
			t.Fatalf("%s released: %v", id, de.Details)
		}
	}
}

// An attach that fails for a reason that names no state of the device, such
// as its caller's signing, leaves the wedge, its drain and the want; a
// locked phone's ends its part.
func TestAttachFailure_CallersErrorKeepsTheWedge(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.lease(env.remote, daemon.LeaseRequest{Device: "TV-1", TTLSec: 3600})
	wedged(t, env, 0)
	p := env.s.prep
	for _, msg := range []string{
		`WDA build failed: build failed:\nSigning for "WebDriverAgentRunner" requires a development team`,
		"WDA failed to start: timed out waiting for WebDriverAgent",
		"WDA failed to start: create session: connection refused",
	} {
		p.noteAttach(context.Background(), "IPHONE-2", daemon.Errorf(daemon.CodeDeviceError, "%s", msg))
		if cd := env.cd(); !slices.Equal(cd.wedge, []string{"IPHONE-1", "IPHONE-2"}) || !cd.draining || !env.destFailed("IPHONE-2") {
			t.Fatalf("%s: %+v", msg, cd)
		}
	}
	p.noteAttach(context.Background(), "IPHONE-2", daemon.Errorf(daemon.CodeDeviceError,
		"WDA build failed: build failed:\nxcodebuild: error: Unable to find a destination matching the provided destination specifier:\nIneligible destination: Lab iPhone is locked"))
	if env.wedgeOf() != nil || env.destFailed("IPHONE-2") {
		t.Fatalf("locked, it is still in the wedge %v", env.wedgeOf())
	}
}

// On a hub with no team the want ends with the reset, or with the retry that
// makes the record ready, for good: unplugged later, the iPhone wants no
// reset. Its attempts stay, so another failure does.
func TestAttachFailure_NoTeamUnpluggedWantsNothing(t *testing.T) {
	for _, resets := range []bool{true, false} {
		env, _, r := newWedgeEnv(t)
		env.rewrite(strings.Replace(prepNoTeam, `{"id": "TV-1"}`, `{"id": "TV-1"}, {"id": "IPHONE-2"}`, 1))
		env.listAll()
		p := env.s.prep
		p.mu.Lock()
		p.episodeLocked("IPHONE-1").attempts = usbAttemptsMax
		p.episodeLocked("IPHONE-1").lastAttempt = p.now()
		p.mu.Unlock()
		want := int32(0)
		if resets {
			env.attachFails("IPHONE-1")
			env.tickSettled()
			want = 1
		} else {
			l := env.lease(env.remote, daemon.LeaseRequest{Device: "TV-1", TTLSec: 3600})
			env.attachFails("IPHONE-1")
			env.busyFor(l.Lease.ID, 6*time.Minute)
			if _, err := env.remote.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
				t.Fatal(err)
			}
			env.tornDown()
		}
		if d := env.device("IPHONE-1"); int32(r.n.Load()) != want || !d.Available || !env.cd().wantedSince.IsZero() {
			t.Fatalf("resets %t: %d, %+v", resets, r.n.Load(), d.Prep)
		}
		env.clock.advance(time.Hour)
		env.dropPhone("IPHONE-1")
		env.listAll()
		env.tickSettled()
		if int32(r.n.Load()) != want || !env.cd().wantedSince.IsZero() {
			t.Fatalf("resets %t: unplugged, %d resets, %+v", resets, r.n.Load(), env.cd())
		}
		p.mu.Lock()
		ep := p.episodes["IPHONE-1"]
		if ep == nil || ep.attempts != usbAttemptsMax {
			t.Fatalf("its attempts are gone: %+v", ep)
		}
		p.mu.Unlock()
	}
}

// A marked Apple TV that is off keeps no gap doubled for the others: no
// reset runs for it. That its mark drained the machine is still remembered.
func TestAttachFailure_PausedMarkKeepsNoStreak(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	shareTV2(env)
	for i := 1; i <= 3; i++ {
		env.setReady("TV-2", true)
		env.listAll()
		env.attachFails("TV-2")
		env.s.prep.mu.Lock()
		env.s.prep.cd.marks["TV-2"].drained = true
		env.s.prep.mu.Unlock()
		env.setReady("TV-2", false)
		env.listAll()
		env.clock.advance(31 * time.Second)
		env.listAll()
		wedged(t, env, 0)
		env.tickSettled()
		cd := env.cd()
		if int(r.n.Load()) != i || cd.streak != 0 || cd.unhealed["TV-2"] == nil || !cd.unhealed["TV-2"].drained {
			t.Fatalf("reset %d: %d ran, %+v", i, r.n.Load(), cd)
		}
		env.clock.advance(5 * time.Hour)
	}
}

// The log says why the want ended, a cleared mark among the reasons.
func TestAttachFailure_WantsEndIsLogged(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.attachFails("TV-1")
	logged := captureLog(t)
	if code, de, _ := postPrepare(t, env.local, "TV-1"); code != http.StatusOK {
		t.Fatal(code, de)
	}
	if out := logged(); !strings.Contains(out, "no longer wanted: every device that wanted it is ready, gone, no longer shared or listed not ready, or had its attach mark cleared") {
		t.Fatal(out)
	}
}

// restarted forgets what the preparer holds in memory, as an engine that
// starts again does; its leases and prepared.json stay.
func (e *prepEnv) restarted() {
	e.t.Helper()
	e.settled()
	p := e.s.prep
	p.mu.Lock()
	defer p.mu.Unlock()
	p.recs, p.episodes, p.cd = map[string]*prepState{}, map[string]*usbEpisode{}, cdState{}
	p.last = p.readPrepared().Devices
}

// blip lists id not ready once, which drops its record, and ready again.
func (e *prepEnv) blip(id string) {
	e.t.Helper()
	e.setReady(id, false)
	e.listAll()
	if _, ok := e.recOf(id); ok {
		e.t.Fatalf("listed not ready, %s kept its record", id)
	}
	e.setReady(id, true)
	e.listAll()
}

// An iPhone whose attach failed on its destination stays out of the pool
// when its record is made again during the lease, whether it was listed not
// ready for a moment or the engine started again: failed on its destination,
// with its address. USB recovery follows the lease's end, and an attach that
// works makes it ready.
func TestAttachFailure_FailedRecordMadeAgain(t *testing.T) {
	for _, tc := range []struct {
		name  string
		again func(env *prepEnv)
	}{
		{"not ready for one listing", func(env *prepEnv) { env.blip("IPHONE-1") }},
		{"engine restart", func(env *prepEnv) { env.restarted(); env.listAll() }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env, f, _ := newWedgeEnv(t)
			l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
			env.attachUnderLease("IPHONE-1", true)
			env.clock.advance(5 * time.Second)
			tc.again(env)
			rec, _ := env.recOf("IPHONE-1")
			if rec.state != daemon.PrepFailed || !rec.destination || rec.reason != injectedAttachReason || rec.address == nil || rec.address.IPv4 != iphoneIP {
				t.Fatalf("made again: %+v", rec)
			}
			if saved := env.savedPreps()["IPHONE-1"]; saved.State != daemon.PrepFailed || !saved.Destination || saved.Address == nil {
				t.Fatalf("saved %+v", saved)
			}
			// Its retry has come, so the lease's end prepares it.
			heal := env.stillFails()
			if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
				t.Fatal(err)
			}
			env.tornDown()
			env.wantRefused("IPHONE-1", "device IPHONE-1 is not ready (no lease holds it): "+injectedAttachReason)
			heal()
			env.clock.advance(usbFailedAge)
			env.listAll()
			if f.helped() != 1 {
				t.Fatalf("%d re-enumerations", f.helped())
			}
			if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available {
				t.Fatalf("after its recovery %+v", d.Prep)
			}
		})
	}
	t.Run("an attach works", func(t *testing.T) {
		env, _, _ := newWedgeEnv(t)
		env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
		env.attachUnderLease("IPHONE-1", true)
		env.blip("IPHONE-1")
		env.attachUnderLease("IPHONE-1", false)
		if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady || rec.address == nil || env.destFailed("IPHONE-1") {
			t.Fatalf("record %+v", rec)
		}
	})
}

// A record made again under a lease starts from the phone's last answer: ready
// with its address when that worked, though the wedge may still count a
// failure, and failed when it was a failure, a wake's too.
func TestAttachFailure_RecordMadeAgain(t *testing.T) {
	blip := func(env *prepEnv) { env.blip("IPHONE-1") }
	restart := func(env *prepEnv) { env.restarted(); env.listAll() }
	locked := func(env *prepEnv) {
		env.s.prep.noteAttach(context.Background(), "IPHONE-1", daemon.Errorf(daemon.CodeDeviceError, "%s", ineligible("Lab iPhone is locked")))
	}
	for _, tc := range []struct {
		name          string
		before, again func(env *prepEnv)
		failed        string
	}{
		{"healthy", func(*prepEnv) {}, blip, ""},
		{"healthy, engine restart", func(*prepEnv) {}, restart, ""},
		{"an attach worked while it had no record", func(env *prepEnv) { env.attachUnderLease("IPHONE-1", true) }, func(env *prepEnv) {
			env.setReady("IPHONE-1", false)
			env.listAll()
			env.attachUnderLease("IPHONE-1", false)
			env.setReady("IPHONE-1", true)
			env.listAll()
		}, ""},
		{"locked, engine restart", locked, restart, "Lab iPhone is locked"},
		{"failed, then locked", func(env *prepEnv) { env.attachUnderLease("IPHONE-1", true); locked(env) }, blip, "Lab iPhone is locked"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env, _, _ := newWedgeEnv(t)
			env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
			tc.before(env)
			tc.again(env)
			rec, _ := env.recOf("IPHONE-1")
			want := daemon.PrepReady
			if tc.failed != "" {
				want = daemon.PrepFailed
			}
			if rec.state != want || rec.reason != tc.failed || rec.destination || rec.address == nil || rec.address.IPv4 != iphoneIP {
				t.Fatalf("record %+v", rec)
			}
		})
	}
}

// An attach that answers a state a restart cannot fix ends all that an
// earlier destination failure under the same lease left: after the release
// the TV's mark resets nothing, and the iPhone is not re-enumerated. The
// iPhone stays failed, with the preparation's 5-minute retry.
func TestAttachFailure_LockedEndsTheEarlierFailure(t *testing.T) {
	ctx := context.Background()
	for _, id := range []string{"TV-1", "IPHONE-1"} {
		t.Run(id, func(t *testing.T) {
			env, f, r := newWedgeEnv(t)
			var on atomic.Bool
			text := realDest
			failDriver(env, &on, func(string) string { return text })
			on.Store(true)
			l := env.lease(env.local, daemon.LeaseRequest{Device: id, TTLSec: 3600})
			attach := func() {
				_, err := env.local.Attach(ctx, id, *attachCfg)
				wantErrCode(t, err, daemon.CodeDeviceError)
				env.settled()
			}
			attach()
			if !env.destFailed(id) {
				t.Fatal("not noted")
			}
			text = ineligible("Lab device is locked")
			attach()
			if _, ok := env.markOf(id); ok || env.destFailed(id) || !env.cd().wantedSince.IsZero() {
				t.Fatalf("locked: marked %t, noted %t, %+v", ok, env.destFailed(id), env.cd())
			}
			if id == "IPHONE-1" {
				if rec, _ := env.recOf(id); rec.state != daemon.PrepFailed || rec.destination || !rec.retryAt.Equal(env.clock.now().Add(5*time.Minute)) {
					t.Fatalf("record %+v", rec)
				}
				if saved := env.savedPreps()[id]; saved.State != daemon.PrepFailed || saved.Destination {
					t.Fatalf("saved %+v", saved)
				}
			}
			if _, err := env.local.ReleaseLease(ctx, l.Lease.ID); err != nil {
				t.Fatal(err)
			}
			env.tornDown()
			env.clock.advance(usbFailedAge)
			env.tickSettled()
			env.listAll()
			if r.n.Load() != 0 || f.helped() != 0 {
				t.Fatalf("%d resets, %d re-enumerations", r.n.Load(), f.helped())
			}
			// Failing on its destination again, it is noted again.
			env.s.prep.noteAttach(ctx, id, injectedAttachFault(id))
			if !env.destFailed(id) || id == "TV-1" && env.cd().wantedSince.IsZero() {
				t.Fatalf("failing again: %+v", env.cd())
			}
		})
	}
}

// The same answer ends the want of an iPhone whose USB attempts are spent,
// and a mark it clears that had drained the machine leaves that memory. A
// record a preparation runs on is left to it.
func TestAttachFailure_LockedEndsTheWant(t *testing.T) {
	env, f, _ := newWedgeEnv(t)
	locked := func(id string) {
		env.s.prep.noteAttach(context.Background(), id, daemon.Errorf(daemon.CodeDeviceError, "%s", ineligible("Lab device is locked")))
		env.settled()
	}
	exhaust(t, env, f, "IPHONE-1", 0)
	if resetOf(env, "IPHONE-1") == nil {
		t.Fatal("no want")
	}
	locked("IPHONE-1")
	if ep, _ := env.episodeOf("IPHONE-1"); ep.wantsReset || ep.attempts != 3 || !env.cd().wantedSince.IsZero() {
		t.Fatalf("episode %+v, %+v", ep, env.cd())
	}
	env.s.prep.noteAttach(context.Background(), "TV-1", injectedAttachFault("TV-1"))
	env.s.prep.mu.Lock()
	env.s.prep.cd.marks["TV-1"].drained = true
	env.s.prep.mu.Unlock()
	locked("TV-1")
	env.s.prep.noteAttach(context.Background(), "TV-1", injectedAttachFault("TV-1"))
	if m, ok := env.markOf("TV-1"); !ok || !m.drained {
		t.Fatalf("marked again %+v %t", m, ok)
	}
	p := env.s.prep
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs["IPHONE-2"]
	rec.state, rec.destination, rec.running = daemon.PrepFailed, true, true
	if p.restartCannotFixLocked("IPHONE-2", "locked", p.now()) || !rec.destination {
		t.Fatalf("a running record was changed: %+v", rec)
	}
	rec.state, rec.destination, rec.running = daemon.PrepReady, false, false
}

// A reservation that starts later does not hide why an idle device takes no
// lease, however long a window is asked for; a lease that holds it now is
// still named, with a reservation after it.
func TestAttachFailure_LaterReservationHidesNothing(t *testing.T) {
	ctx := context.Background()
	env, _, _ := newWedgeEnv(t)
	spareAppleTVs(env, 3)
	for _, id := range []string{"IPHONE-1", "TV-1"} {
		l := env.lease(env.local, daemon.LeaseRequest{Device: id, TTLSec: 600, Holder: "alice"})
		env.mustReserve(env.local, daemon.ReservationRequest{Device: id, Holder: "Grace", StartAt: env.at(30 * time.Minute), TTLSec: 600})
		env.attachUnderLease(id, true)
		_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: id, TTLSec: 3600})
		if de := wantErrCode(t, err, daemon.CodeDeviceInUse); de.Details["heldBy"] != daemon.HeldByLease {
			t.Fatalf("%s leased: %v", id, de.Details)
		}
		if _, err := env.local.ReleaseLease(ctx, l.Lease.ID); err != nil {
			t.Fatal(err)
		}
		env.tornDown()
		for _, ttl := range []int{60, 3600} {
			_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: id, TTLSec: ttl})
			code := daemon.CodeDeviceInUse
			if id == "TV-1" {
				code = daemon.CodeDeviceError
			}
			if de := wantErrCode(t, err, code); de.Details["prep"] == nil || strings.Contains(de.Message, "is reserved by") {
				t.Fatalf("%s for %d s: %q %v", id, ttl, de.Message, de.Details)
			}
		}
	}
	// A healthy one is refused for the reservation, as before.
	env.mustReserve(env.local, daemon.ReservationRequest{Device: "IPHONE-2", Holder: "Grace", StartAt: env.at(30 * time.Minute), TTLSec: 600})
	_, err := env.remote.AcquireLease(ctx, daemon.LeaseRequest{Device: "IPHONE-2", TTLSec: 3600})
	if de := wantErrCode(t, err, daemon.CodeDeviceInUse); de.Details["heldBy"] != daemon.HeldByReservation {
		t.Fatalf("IPHONE-2: %v", de.Details)
	}
}

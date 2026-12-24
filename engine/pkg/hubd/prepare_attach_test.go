package hubd

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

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
		p.noteAttach("TV-1", ae)
		if _, ok := env.markOf("TV-1"); ok || !env.destFailed("TV-1") {
			t.Fatalf("%s: marked %t, noted %t", ae.Code, ok, env.destFailed("TV-1"))
		}
	}
	p.noteAttach("TV-1", daemon.Errorf(daemon.CodeDeviceError, "%s", locked))
	if _, ok := env.markOf("TV-1"); ok || env.destFailed("TV-1") {
		t.Fatalf("locked: marked %t, noted %t", ok, env.destFailed("TV-1"))
	}
	// On an iPhone it changes no record.
	p.noteAttach("IPHONE-1", daemon.Errorf(daemon.CodeDeviceError, "%s", strings.ReplaceAll(locked, "TV", "iPhone")))
	if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady {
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
	p.noteAttach("IPHONE-1", injectedAttachFault("IPHONE-1"))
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
		p.noteAttach(id, injectedAttachFault(id))
		if _, ok := env.markOf(id); ok || env.destFailed(id) {
			t.Fatalf("%s was noted", id)
		}
	}
	if v := resetOf(env, "TV-1"); v != nil {
		t.Fatalf("reset %+v", v)
	}
	var none *preparer
	none.noteAttach("TV-1", injectedAttachFault("TV-1"))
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

package hubd

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

const lockdownDead = "connected (not answering: Failed connecting to Lockdown with error code:3)"

// silentPhone is d as it is listed while it does not answer.
func silentPhone(d daemon.DeviceInfo) daemon.DeviceInfo {
	d.Ready, d.Fault, d.State = false, phonestate.FaultUnreachable, "offline"
	if d.Platform == "ios" {
		d.State = lockdownDead
	}
	return d
}

// after advances the clock by each of gaps and lists the phones each time.
func (e *prepEnv) after(gaps ...time.Duration) {
	e.t.Helper()
	for _, gap := range gaps {
		e.clock.advance(gap)
		e.listAll()
	}
}

// silence has the listings say that phone d does not answer, until it counts as
// unreachable.
func (e *restartEnv) silence(d daemon.DeviceInfo) {
	e.t.Helper()
	e.list(silentPhone(d))
	e.after(0, time.Minute, time.Minute)
	if !e.s.prep.unreachable(d.ID) {
		e.t.Fatalf("%s does not count as unreachable", d.ID)
	}
}

// mute has Android phone id's shell hang for n rounds of questions.
func (e *restartEnv) mute(id string, n int) {
	e.t.Helper()
	e.f.set(id, func(b *fakeBoot) { b.mute = true })
	e.setADB(func(_ context.Context, serial string) (string, error) {
		if serial == id {
			return "", errors.New("timed out after 5s")
		}
		return wlan0Out, nil
	})
	e.s.prep.askAnswers() // what reached it before counts for this round
	for range n {
		e.clock.advance(answerEvery)
		e.s.prep.askAnswers()
	}
	e.settled()
}

func (e *restartEnv) speaks(id string) {
	e.f.set(id, func(b *fakeBoot) { b.mute = false })
	e.setADB(func(context.Context, string) (string, error) { return wlan0Out, nil })
}

func (e *restartEnv) reconnected() []string {
	e.f.mu.Lock()
	defer e.f.mu.Unlock()
	return slices.Clone(e.f.reconnects)
}

func (e *restartEnv) wantConnection(id, reason string) daemon.DeviceInfo {
	e.t.Helper()
	d := e.device(id)
	if d.Prep == nil || d.Prep.State != daemon.PrepFailed || d.Prep.Step != daemon.PrepStepConnection || d.Prep.Reason != reason || d.Prep.RetryAt != "" ||
		d.Available || d.Fault != phonestate.FaultUnreachable || d.Name == "" {
		e.t.Fatalf("%s listed %+v, prep %+v", id, d, d.Prep)
	}
	return d
}

func TestUnreachable_RecordAfterThreeListings(t *testing.T) {
	for _, phone := range []daemon.DeviceInfo{prepIPhone, prepPixel} {
		t.Run(phone.ID, func(t *testing.T) {
			env := newRestartEnv(t).ready()
			listed := silentPhone(phone)
			env.list(listed)
			env.after(0, time.Minute)
			if _, ok := env.recOf(phone.ID); ok {
				t.Fatal("two listings make a record")
			}
			env.after(59 * time.Second)
			if _, ok := env.recOf(phone.ID); ok {
				t.Fatal("three listings within two minutes make a record")
			}
			env.after(time.Second)
			env.wantConnection(phone.ID, listed.State)
			env.wantRefused(phone.ID, "device "+phone.ID+" is not ready (no lease holds it): "+listed.State)
			own := &env.sessions
			if phone.Platform == "android" {
				own = &env.shells
			}
			before := own.Load()
			env.clock.advance(5 * time.Minute)
			env.tickSettled()
			if own.Load() != before {
				t.Error("a phone that does not answer was prepared")
			}
			if last := env.savedPreps()[phone.ID]; last.State != daemon.PrepReady {
				t.Errorf("its last answer %+v", last)
			}
			env.list(phone)
			env.waitPrep(phone.ID, isState(daemon.PrepReady))
			if d := env.device(phone.ID); !d.Available || d.Fault != "" || env.s.prep.unreachable(phone.ID) {
				t.Errorf("once it answers %+v", d)
			}
		})
	}
}

// Only a phone that does not answer gets the record, and one that answers in
// between starts over.
func TestUnreachable_OtherFaultsAndBreaks(t *testing.T) {
	env := newRestartEnv(t).ready()
	untrusted := silentPhone(prepIPhone)
	untrusted.Fault, untrusted.State = phonestate.FaultUntrusted, "connected (not paired)"
	env.list(untrusted)
	env.after(0, time.Hour, time.Hour, time.Hour)
	if _, ok := env.recOf("IPHONE-1"); ok || env.device("IPHONE-1").Prep != nil {
		t.Error("an untrusted phone has a record")
	}
	env.list(silentPhone(prepPixel))
	env.after(0, time.Minute)
	env.list(prepPixel)
	env.after(time.Minute)
	env.list(silentPhone(prepPixel))
	env.after(time.Minute, time.Minute)
	if env.s.prep.unreachable("PIXEL-1") {
		t.Error("a phone that answered in between counts as unreachable")
	}
	env.after(time.Minute)
	env.wantConnection("PIXEL-1", "offline")
	// It waits for somebody to trust the computer now.
	env.code("PIXEL-1", phonestate.PasscodeSet)
	env.after(10 * time.Minute)
	wantNeeds(t, env.device("PIXEL-1").Prep.NeedsHand, handMessage("it has a passcode"))
	untrusted = silentPhone(prepPixel)
	untrusted.Fault, untrusted.State = phonestate.FaultUntrusted, "unauthorized"
	env.list(untrusted)
	env.after(time.Second)
	if d := env.device("PIXEL-1"); d.Prep != nil {
		t.Errorf("unauthorized: %+v", d.Prep)
	}
}

// A silence outlives an absence shorter than ten minutes, and no longer one,
// and ends with the phone's sharing.
func TestUnreachable_Absence(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.silence(prepPixel)
	env.unlist("PIXEL-1")
	env.after(0, 9*time.Minute)
	if _, ok := env.recOf("PIXEL-1"); ok {
		t.Error("a phone that is gone has a record")
	}
	env.list(silentPhone(prepPixel))
	env.after(time.Second)
	env.wantConnection("PIXEL-1", "offline")
	env.unlist("PIXEL-1")
	env.after(0, 11*time.Minute)
	env.list(silentPhone(prepPixel))
	env.after(time.Second)
	if env.s.prep.unreachable("PIXEL-1") {
		t.Error("its silence outlives eleven minutes of absence")
	}
	env.after(time.Minute, time.Minute)
	env.rewrite(strings.Replace(prepShared, `{"id": "PIXEL-1"}, `, "", 1))
	env.listAll()
	if env.s.prep.unreachable("PIXEL-1") {
		t.Error("a phone that is not shared counts as unreachable")
	}
}

// A phone in use that turns silent is its user's again once it answers.
func TestUnreachable_InUse(t *testing.T) {
	env := newRestartEnv(t).ready()
	ownedByOther(t, "PIXEL-1", true)
	env.silence(prepPixel)
	env.after(time.Hour)
	if got := env.reconnected(); len(got) != 0 || len(env.f.sent) != 0 {
		t.Errorf("a phone in use: reconnected %v, restarted %v", got, env.f.sent)
	}
	env.list(prepPixel)
	env.after(time.Second)
	if r, _ := env.recOf("PIXEL-1"); r.state != daemon.PrepReady || env.s.prep.unreachable("PIXEL-1") {
		t.Errorf("once it answers %+v", r)
	}
}

// An iPhone that does not answer is re-enumerated three times and then, as
// Mason may not restart it, needs a hand. Its Mac wants no reset for it, and
// counts no wedge.
func TestUnreachable_IPhoneReplugs(t *testing.T) {
	env, usb, reset := newCDRestartEnv(t)
	env.code("IPHONE-1", phonestate.PasscodeUnknown)
	env.silence(prepIPhone)
	if usb.helped() != 1 {
		t.Fatalf("%d re-enumerations as it becomes unreachable", usb.helped())
	}
	apple := env.appleCount()
	for i, gap := range []time.Duration{5 * time.Minute, 15 * time.Minute} {
		env.after(gap - time.Second)
		if usb.helped() != i+1 {
			t.Fatalf("attempt %d came early", i+2)
		}
		env.after(time.Second)
		if usb.helped() != i+2 {
			t.Fatalf("attempt %d did not come", i+2)
		}
		wantNeeds(t, env.wantConnection("IPHONE-1", lockdownDead).Prep.NeedsHand, "")
	}
	env.after(time.Minute)
	wantNeeds(t, env.device("IPHONE-1").Prep.NeedsHand, "")
	env.after(time.Minute)
	why := handMessage("it may have a passcode")
	wantNeeds(t, env.device("IPHONE-1").Prep.NeedsHand, why)
	env.after(28 * time.Minute)
	if usb.helped() != 4 {
		t.Errorf("%d re-enumerations, want one more after 30 minutes", usb.helped())
	}
	wantNeeds(t, env.wantConnection("IPHONE-1", lockdownDead).Prep.NeedsHand, why)
	if r := env.cd(); reset.n.Load() != 0 || !r.wantedSince.IsZero() || r.draining || r.wedge != nil || len(r.destFails) != 0 {
		t.Errorf("the reset: %+v", r)
	}
	if apple != 1 || len(env.f.sent) != 0 {
		t.Errorf("%d Apple devices can wedge, restarted %v", apple, env.f.sent)
	}
	// The next engine knows it before it has its record.
	env.s.prep.drop("IPHONE-1", "the engine restarts")
	env.rereadFacts()
	d := env.s.prep
	d.mu.Lock()
	left := d.leftForHandLocked("IPHONE-1")
	d.mu.Unlock()
	if left == nil || left.Step != daemon.PrepStepConnection || left.Reason != why {
		t.Errorf("without a record %+v", left)
	}
	env.list(prepIPhone)
	d2 := env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	wantNeeds(t, d2.Prep.NeedsHand, "")
	if _, ok := env.episodeOf("IPHONE-1"); ok {
		t.Error("its episode goes on")
	}
}

// One that answers after its re-enumeration is prepared by the recovery.
func TestUnreachable_IPhoneHealedByAReplug(t *testing.T) {
	env, usb, _ := newCDRestartEnv(t)
	usb.mu.Lock()
	usb.onHelp = func(string) { env.list(prepIPhone) }
	usb.mu.Unlock()
	env.list(silentPhone(prepIPhone))
	env.after(0, time.Minute, time.Minute)
	if d := env.device("IPHONE-1"); usb.helped() != 1 || d.Prep == nil || d.Prep.State != daemon.PrepReady || !d.Available {
		t.Errorf("%d re-enumerations, listed %+v", usb.helped(), d.Prep)
	}
}

// A listing from before a restart's end says nothing of the phone after it.
func TestUnreachable_ListingFromBeforeARestartsEnd(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.list(silentPhone(prepPixel))
	env.after(0, time.Minute)
	env.code("PIXEL-1", phonestate.PasscodeNone)
	began := time.Now()
	env.restart("PIXEL-1")
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	env.clock.advance(time.Hour)
	env.s.prep.observeFrom(began, []daemon.DeviceInfo{prepIPhone, silentPhone(prepPixel)}, true)
	if r, ok := env.recOf("PIXEL-1"); !ok || r.state != daemon.PrepReady || env.s.prep.unreachable("PIXEL-1") {
		t.Errorf("its record %+v", r)
	}
}

// An attach that works shows a phone that half works: it is left alone.
func TestUnreachable_AttachWorks(t *testing.T) {
	env, usb, _ := newCDRestartEnv(t)
	env.silence(prepIPhone)
	env.s.prep.noteAttach(context.Background(), "IPHONE-1", daemon.Errorf(daemon.CodeDeviceError, "%s", injectedDestinationFault))
	if env.destFailed("IPHONE-1") {
		t.Error("a failed attach of a phone that does not answer counts toward the wedge")
	}
	env.s.prep.noteAttach(context.Background(), "IPHONE-1", nil)
	env.after(time.Hour, time.Hour, time.Hour)
	if usb.helped() != 1 || len(env.f.sent) != 0 || env.s.prep.unreachable("IPHONE-1") {
		t.Errorf("%d re-enumerations, restarted %v", usb.helped(), env.f.sent)
	}
	env.mute("PIXEL-1", 3)
	env.s.prep.noteAttach(context.Background(), "PIXEL-1", nil)
	if r, _ := env.recOf("PIXEL-1"); r.state != daemon.PrepReady || env.s.prep.unreachable("PIXEL-1") {
		t.Errorf("an Android phone: %+v", r)
	}
}

func TestUnreachable_AndroidShell(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.mute("PIXEL-1", 2)
	env.speaks("PIXEL-1")
	env.clock.advance(answerEvery)
	env.s.prep.askAnswers()
	env.mute("PIXEL-1", 1)
	if env.s.prep.unreachable("PIXEL-1") {
		t.Fatal("one good answer does not start the count over")
	}
	env.clock.advance(answerEvery)
	env.s.prep.askAnswers()
	reason := "adb: adb true did not answer in time"
	env.wantConnection("PIXEL-1", reason)

	// Retry leaves it failed.
	if code, de, _ := postPrepare(t, env.local, "PIXEL-1"); code != 200 {
		t.Fatalf("retry: %d %v", code, de)
	}
	env.settled()
	env.wantConnection("PIXEL-1", "adb: timed out after 5s")
	// It is listed anew meanwhile.
	env.unlist("PIXEL-1")
	env.listAll()
	env.list(prepPixel)
	env.listAll()
	env.wantConnection("PIXEL-1", "adb: timed out after 5s")

	env.speaks("PIXEL-1")
	env.clock.advance(answerEvery)
	env.s.prep.askAnswers()
	env.settled()
	if d := env.device("PIXEL-1"); d.Prep.State != daemon.PrepReady || !d.Available || d.Fault != "" {
		t.Errorf("once its shell works %+v", d.Prep)
	}
}

// The same failed read leaves a phone that is not recorded as unreachable ready
// without an address.
func TestUnreachable_FailedReadAlone(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.setADB(func(context.Context, string) (string, error) { return "", errors.New("timed out after 5s") })
	if code, de, _ := postPrepare(t, env.local, "PIXEL-1"); code != 200 {
		t.Fatalf("retry: %d %v", code, de)
	}
	env.settled()
	if d := env.device("PIXEL-1"); d.Prep.State != daemon.PrepReady || d.Address != nil || !d.Available {
		t.Errorf("%+v", d.Prep)
	}
}

// What reaches a phone for something else counts as its sign of life.
func TestUnreachable_ReachedOtherwise(t *testing.T) {
	for name, reach := range map[string]func(*restartEnv){
		"address read": func(env *restartEnv) {
			if !env.s.prep.readNow(context.Background(), prepPixel) {
				env.t.Fatal("not read")
			}
		},
		"passcode": func(env *restartEnv) {
			env.clock.advance(25 * time.Hour)
			env.s.prep.readDuePasscodes(map[string]time.Time{})
		},
	} {
		t.Run(name, func(t *testing.T) {
			env := newRestartEnv(t).ready()
			env.mute("PIXEL-1", 2)
			env.setADB(func(context.Context, string) (string, error) { return wlan0Out, nil })
			reach(env)
			var asked int
			env.f.mu.Lock()
			env.f.onAnswer = func(string) { asked++ }
			env.f.mu.Unlock()
			env.s.prep.askAnswers()
			if asked != 0 {
				t.Error("it is asked all the same")
			}
			env.mute("PIXEL-1", 1)
			if env.s.prep.unreachable("PIXEL-1") {
				t.Error("its count did not start over")
			}
		})
	}
}

// Of six phones whose shells hang at most four are asked at once, and nothing
// else waits for them.
func TestUnreachable_SixHangingShells(t *testing.T) {
	env := newRestartEnv(t).ready()
	shared := `{"id": "PIXEL-1"}`
	ids := []string{"PIXEL-1"}
	for _, id := range []string{"PIXEL-2", "PIXEL-3", "PIXEL-4", "PIXEL-5", "PIXEL-6", "PIXEL-7"} {
		shared += `, {"id": "` + id + `"}`
		env.f.phones[id] = &fakeBoot{android: true, passcode: "NONE"}
		ids = append(ids, id)
	}
	env.rewrite(strings.Replace(prepShared, `{"id": "PIXEL-1"}`, shared, 1))
	for _, id := range ids[1:] {
		d := prepPixel
		d.ID = id
		env.list(d)
		env.waitPrep(id, isState(daemon.PrepReady))
	}
	env.settled()
	env.s.prep.askAnswers() // their preparations reached them all
	ownedByOther(t, "PIXEL-7", true)
	var mu sync.Mutex
	now, most, asked := 0, 0, map[string]int{}
	four, hang := make(chan struct{}), make(chan struct{})
	env.f.mu.Lock()
	env.f.onAnswer = func(id string) {
		mu.Lock()
		now++
		most = max(most, now)
		asked[id]++
		if now == answersAtOnce {
			close(four)
		}
		mu.Unlock()
		<-hang
		mu.Lock()
		now--
		mu.Unlock()
	}
	env.f.mu.Unlock()
	done := make(chan struct{})
	go func() { defer close(done); env.s.prep.askAnswers() }()
	<-four
	env.s.prep.tick()
	if d := env.device("PIXEL-5"); d.ID == "" {
		t.Error("not listed")
	}
	if code, de, _ := postPrepare(t, env.local, "IPHONE-1"); code != 200 {
		t.Errorf("prepare: %d %v", code, de)
	}
	env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
	mu.Lock()
	if most != answersAtOnce {
		t.Errorf("%d asked at once", most)
	}
	four = make(chan struct{})
	mu.Unlock()
	close(hang)
	<-done
	if most > answersAtOnce || len(asked) != 6 || asked["PIXEL-7"] != 0 {
		t.Errorf("at most %d at once; asked %v", most, asked)
	}
	for id, n := range asked {
		if n != 1 {
			t.Errorf("%s asked %d times", id, n)
		}
	}
}

func TestUnreachable_Watcher(t *testing.T) {
	t.Setenv(recoveryScaleEnv, "100000")
	env := newRestartEnv(t).ready()
	if env.s.prep.scale != 100000 {
		t.Fatalf("scale %d", env.s.prep.scale)
	}
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.mute = true })
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); env.s.prep.watchAnswers(ctx) }()
	waitFor(t, func() bool { env.clock.advance(time.Millisecond); return env.s.prep.unreachable("PIXEL-1") })
	cancel()
	<-done
	t.Setenv(recoveryScaleEnv, "none")
	if recoveryScale() != 1 {
		t.Error("a scale that is no number")
	}
}

// What a session from before the silence says after it is no answer of a phone
// that no longer answers.
func TestUnreachable_LateAnswer(t *testing.T) {
	for name, res := range map[string]readResult{
		"worked":        {},
		"did not start": {wdaErr: startErr("IPHONE-1", realDest)},
	} {
		t.Run(name, func(t *testing.T) {
			env := newRestartEnv(t).ready()
			env.silence(prepIPhone)
			p := env.s.prep
			p.mu.Lock()
			rec := p.recs["IPHONE-1"]
			p.mu.Unlock()
			p.late("IPHONE-1", rec, false, res)
			env.wantConnection("IPHONE-1", lockdownDead)
		})
	}
}

// A reservation of a phone whose shell hangs, which adb lists as working, fails
// as it starts: no retry comes that it could wait for.
func TestUnreachable_Reservation(t *testing.T) {
	env := newRestartEnv(t).ready()
	r := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "PIXEL-1", StartAt: env.at(time.Hour), TTLSec: 600})
	env.mute("PIXEL-1", 3)
	if !env.s.prep.unreachable("PIXEL-1") {
		t.Fatal("the phone does not count as unreachable")
	}
	env.clock.advance(time.Hour - 3*answerEvery) // its start, to the second
	env.sweep()
	if l, err := env.remote.Lease(context.Background(), r.ID); err == nil {
		t.Errorf("the reservation is %s", l.Lease.State)
	}
}

package hubd

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

func (e *restartEnv) restarts() []string {
	e.f.mu.Lock()
	defer e.f.mu.Unlock()
	return slices.Clone(e.f.sent)
}

// healsOnRestart lists each phone that takes a restart as working again.
func (e *restartEnv) healsOnRestart() {
	e.f.mu.Lock()
	defer e.f.mu.Unlock()
	e.f.onSent = func(id string) {
		e.speaks(id)
		for _, d := range []daemon.DeviceInfo{prepIPhone, prepPixel} {
			if d.ID == id {
				e.list(d)
			}
		}
	}
}

// iPhoneDue is an env whose IPHONE-1 failed on through three re-enumerations
// and a CoreDevice reset: the next listing restarts it.
func iPhoneDue(t *testing.T) *restartEnv {
	t.Helper()
	env, usb, reset := newCDRestartEnv(t)
	exhaust(t, env.prepEnv, usb, "IPHONE-1", 3)
	env.after(time.Second)
	if got := env.restarts(); len(got) != 0 {
		t.Fatalf("restarted %v before the reset", got)
	}
	env.tickSettled()
	if r, _ := env.recOf("IPHONE-1"); reset.n.Load() != 1 || r.state != daemon.PrepFailed || !r.destination {
		t.Fatalf("%d resets, record %+v", reset.n.Load(), r)
	}
	return env
}

// pixelDue is an env whose PIXEL-1 has been offline for ten minutes: the next
// listing restarts it.
func pixelDue(t *testing.T) *restartEnv {
	t.Helper()
	env := newRestartEnv(t).ready()
	env.silence(prepPixel)
	env.after(10*time.Minute - time.Second)
	if got := env.restarts(); len(got) != 0 {
		t.Fatalf("restarted %v before its time", got)
	}
	env.clock.advance(time.Second)
	return env
}

func TestAutoRestart_IPhoneOrder(t *testing.T) {
	env := iPhoneDue(t)
	if env.cd().wantedSince.IsZero() {
		t.Fatal("the reset is not wanted again")
	}
	env.s.prep.setFaults("IPHONE-1", 0)
	env.after(time.Second)
	if got := env.restarts(); !slices.Equal(got, []string{"IPHONE-1"}) {
		t.Fatalf("restarted %v", got)
	}
	p := env.ended("IPHONE-1", daemon.RestartOK, allSeen...)
	if p.By != daemon.RestartByMason {
		t.Errorf("%+v", p)
	}
	d := env.device("IPHONE-1")
	if r := d.Prep.Recovery.Restart; !d.Available || r.Count != 1 || r.By != daemon.RestartByMason || r.NextAt != "" || !strings.Contains(r.Why, "Unable to find a destination") {
		t.Errorf("listed %+v, %+v", d.Prep, r)
	}
	if rec := env.records()[0]; rec.Principal != masonItself || rec.Kind != audit.KindCommand {
		t.Errorf("record %+v", rec)
	}
}

func TestAutoRestart_AndroidOrder(t *testing.T) {
	env := pixelDue(t)
	if got := env.reconnected(); !slices.Equal(got, []string{"PIXEL-1"}) {
		t.Fatalf("reconnected %v", got)
	}
	env.healsOnRestart()
	env.after(0)
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	if d := env.device("PIXEL-1"); !d.Available || len(env.reconnected()) != 1 || len(env.restarts()) != 1 {
		t.Errorf("listed %+v, reconnected %v, restarted %v", d.Prep, env.reconnected(), env.restarts())
	}
}

// A phone whose shell hangs though adb lists it as working goes the same way.
func TestAutoRestart_AndroidShell(t *testing.T) {
	env := newRestartEnv(t).ready()
	env.mute("PIXEL-1", 3)
	env.after(0, 10*time.Minute-time.Second)
	if len(env.reconnected()) != 1 || len(env.restarts()) != 0 {
		t.Fatalf("reconnected %v, restarted %v", env.reconnected(), env.restarts())
	}
	env.healsOnRestart()
	env.after(time.Second)
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
}

// Each condition alone keeps a phone that is due from its restart. Those that a
// person can end say so in the listing.
func TestAutoRestart_Conditions(t *testing.T) {
	type breaks struct {
		how  func(env *restartEnv, id string)
		hand string
	}
	noAuto := func(env *restartEnv, id string) {
		env.rewrite(strings.Replace(prepShared, `{"id": "`+id+`"}`, `{"id": "`+id+`", "autoRestart": false}`, 1))
	}
	both := map[string]breaks{
		"autoRestart off": {noAuto, handMessage("automatic restarts are off for it")},
		"passcode set": {func(env *restartEnv, id string) { env.code(id, phonestate.PasscodeSet) },
			handMessage("it has a passcode")},
		"passcode unknown": {func(env *restartEnv, id string) { env.code(id, phonestate.PasscodeUnknown) },
			handMessage("it may have a passcode")},
		"used since its reading": {func(env *restartEnv, id string) { env.s.usedPhone(id) },
			handMessage("it may have a passcode")},
		"waits for its first unlock": {func(env *restartEnv, id string) {
			env.s.restarts.edit(id, func(f *phoneFacts) { f.AwaitsUnlock, f.ReadLocked = true, true })
		}, handMessage("it may have a passcode")},
		"three tries": {func(env *restartEnv, id string) {
			env.s.restarts.edit(id, func(f *phoneFacts) { f.Restart.Count = 3 })
		}, handMessage("three restarts did not help")},
		"in use": {func(env *restartEnv, id string) { ownedByOther(env.t, id, true) }, ""},
		"reserved": {func(env *restartEnv, id string) {
			if _, err := env.reserve(env.local, daemon.ReservationRequest{Device: id, TTLSec: 60, StartAt: env.at(14 * time.Minute)}); err != nil {
				env.t.Fatal(err)
			}
		}, ""},
		"another recovery": {func(env *restartEnv, _ string) {
			env.s.prep.mu.Lock()
			defer env.s.prep.mu.Unlock()
			env.s.prep.recovering = true
		}, ""},
		"another restart": {func(env *restartEnv, _ string) {
			env.s.prep.holds.begin("OTHER", &restartHold{restartAsk: restartAsk{by: daemon.RestartByMason, d: daemon.DeviceInfo{ID: "OTHER"}}})
		}, ""},
		"an attach works": {func(env *restartEnv, id string) { env.s.prep.noteAttach(context.Background(), id, nil) }, ""},
		"not shared": {func(env *restartEnv, id string) {
			env.rewrite(strings.Replace(prepShared, `{"id": "`+id+`"}, `, "", 1))
		}, ""},
	}
	apple := map[string]breaks{
		"a wedge": {func(env *restartEnv, id string) {
			env.s.prep.mu.Lock()
			defer env.s.prep.mu.Unlock()
			env.s.prep.cd.wedge = []string{id, "IPHONE-2"}
		}, ""},
		"another failure": {func(env *restartEnv, id string) {
			env.s.prep.mu.Lock()
			defer env.s.prep.mu.Unlock()
			env.s.prep.recs[id].destination = false
		}, ""},
		"a kept capture": {func(env *restartEnv, id string) {
			env.s.deps.KeptCapture = func(udid string) bool { return udid == id }
		}, ""},
		"used between the check and the lock": {func(env *restartEnv, id string) {
			env.s.deps.KeptCapture = func(string) bool { env.s.usedPhone(id); return false }
		}, ""},
		"no reset yet": {func(env *restartEnv, id string) {
			env.s.prep.mu.Lock()
			defer env.s.prep.mu.Unlock()
			env.s.prep.episodes[id].resets, env.s.prep.episodes[id].failedAfterReset = 0, false
		}, ""},
		"a due reset": {func(env *restartEnv, _ string) {
			env.s.prep.mu.Lock()
			defer env.s.prep.mu.Unlock()
			env.s.prep.cd.last = env.s.prep.cd.last.Add(-time.Hour)
		}, ""},
	}
	for id, due := range map[string]func(*testing.T) *restartEnv{"IPHONE-1": iPhoneDue, "PIXEL-1": pixelDue} {
		cases := map[string]breaks{"nothing": {func(*restartEnv, string) {}, ""}}
		for name, c := range both {
			cases[name] = c
		}
		if id == "IPHONE-1" {
			for name, c := range apple {
				cases[name] = c
			}
		}
		for name, c := range cases {
			t.Run(id+" "+name, func(t *testing.T) {
				env := due(t)
				env.f.set(id, func(b *fakeBoot) { b.refuses = "no" })
				c.how(env, id)
				env.listAll()
				if got := env.restarts(); (name == "nothing") != (len(got) == 1) {
					t.Fatalf("restarted %v", got)
				}
				if name == "nothing" || name == "not shared" {
					return
				}
				if name == "a kept capture" {
					env.listAll()
				}
				d := env.device(id)
				var hand *daemon.NeedsHand
				if d.Prep != nil {
					hand = d.Prep.NeedsHand
				}
				if name != "used between the check and the lock" {
					wantNeeds(t, hand, c.hand)
				}
			})
		}
	}
}

// A passcode that may have been set in a lease keeps Mason off until a new
// reading says that there is none; then the hand is not needed any more.
func TestAutoRestart_HandEnds(t *testing.T) {
	env := pixelDue(t)
	env.code("PIXEL-1", phonestate.PasscodeNone)
	env.s.usedPhone("PIXEL-1")
	env.after(0)
	since := env.at(0)
	hand := env.device("PIXEL-1").Prep.NeedsHand
	wantNeeds(t, hand, handMessage("it may have a passcode"))
	env.code("PIXEL-1", phonestate.PasscodeSet)
	env.after(time.Minute)
	hand = env.device("PIXEL-1").Prep.NeedsHand
	wantNeeds(t, hand, handMessage("it has a passcode"))
	if hand.Since != since {
		t.Errorf("since %s, want %s", hand.Since, since)
	}
	env.code("PIXEL-1", phonestate.PasscodeNone)
	env.healsOnRestart()
	env.after(time.Minute)
	wantNeeds(t, env.ended("PIXEL-1", daemon.RestartOK, allSeen...).NeedsHand, "")
}

func TestAutoRestart_NoCommandReachesIt(t *testing.T) {
	env := pixelDue(t)
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.refuses = "device offline" })
	env.after(0)
	wantNeeds(t, env.ended("PIXEL-1", daemon.RestartFailed).NeedsHand, unreachedMessage)
	env.after(time.Minute)
	d := env.device("PIXEL-1")
	wantNeeds(t, d.Prep.NeedsHand, unreachedMessage)
	if d.Prep.RetryAt != "" || d.Prep.State != daemon.PrepFailed {
		t.Errorf("listed %+v", d.Prep)
	}
}

// At once, after 6 hours, after 24, and never again in the episode; a person's
// restart counts for nothing, and neither does an engine that starts.
func TestAutoRestart_Limits(t *testing.T) {
	env := pixelDue(t)
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.back = 0 })
	want := func(when string, n int, next string) {
		t.Helper()
		if got := env.restarts(); len(got) != n {
			t.Fatalf("%s: %d restarts, want %d", when, len(got), n)
		}
		if r := env.device("PIXEL-1").Prep.Recovery.Restart; r.NextAt != next {
			t.Fatalf("%s: next at %q, want %q", when, r.NextAt, next)
		}
	}
	env.after(0)
	want("at once", 1, env.at(6*time.Hour))
	env.after(6*time.Hour - time.Second)
	want("before 6 hours", 1, env.at(time.Second))
	env.rereadFacts()
	env.after(time.Second)
	want("after 6 hours", 2, env.at(24*time.Hour))
	env.restart("PIXEL-1") // by a person
	env.ended("PIXEL-1", daemon.RestartFailed, "sent", "left")
	env.rereadFacts()
	env.after(24*time.Hour - time.Second)
	want("before 24 hours", 3, env.at(time.Second))
	env.after(time.Second)
	want("after 24 hours", 4, "")
	env.after(time.Minute, 1000*time.Hour)
	want("a fourth", 4, "")
	wantNeeds(t, env.device("PIXEL-1").Prep.NeedsHand, handMessage("three restarts did not help"))
}

// The episode ends once the phone was ready for an hour without a break.
func TestAutoRestart_EpisodeEnds(t *testing.T) {
	env := pixelDue(t)
	env.healsOnRestart()
	env.after(400 * time.Millisecond) // the record keeps whole seconds
	env.ended("PIXEL-1", daemon.RestartOK, allSeen...)
	count := func() int { return env.s.restarts.of("PIXEL-1").Restart.Count }
	env.after(59 * time.Minute)
	if count() != 1 {
		t.Fatalf("after 59 minutes: %d tries", count())
	}
	env.rereadFacts()
	env.after(time.Minute)
	if count() != 0 || !env.s.restarts.of("PIXEL-1").Restart.TriedAt.IsZero() {
		t.Errorf("after an hour: %+v", env.s.restarts.of("PIXEL-1").Restart)
	}
	if r := env.device("PIXEL-1").Prep.Recovery.Restart; r == nil || r.By != daemon.RestartByMason {
		t.Errorf("its last restart: %+v", r)
	}
}

// androids has n more Android phones, PIXEL-2 and on, prepared.
func (e *restartEnv) androids(n int) []daemon.DeviceInfo {
	e.t.Helper()
	shared, out := `{"id": "PIXEL-1"}`, []daemon.DeviceInfo{prepPixel}
	for i := 2; i < n+2; i++ {
		d := prepPixel
		d.ID = fmt.Sprintf("PIXEL-%d", i)
		shared += `, {"id": "` + d.ID + `"}`
		out = append(out, d)
		e.f.mu.Lock()
		e.f.phones[d.ID] = &fakeBoot{android: true, refuses: "no", passcode: "NONE"}
		e.f.mu.Unlock()
		e.list(d)
	}
	e.rewrite(strings.Replace(prepShared, `{"id": "PIXEL-1"}`, shared, 1))
	for _, d := range out {
		e.waitPrep(d.ID, isState(daemon.PrepReady))
		e.settled()
		e.code(d.ID, phonestate.PasscodeNone)
	}
	return out
}

// Two phones that are due are restarted one after the other; half of the
// computer's Android phones together not at all.
func TestAutoRestart_SeveralAndroidPhones(t *testing.T) {
	env := newRestartEnv(t).ready()
	phones := env.androids(4)
	for _, d := range phones[:3] {
		env.list(silentPhone(d))
	}
	env.after(0, time.Minute, time.Minute, 10*time.Minute, time.Hour)
	if got := env.restarts(); len(got) != 0 {
		t.Fatalf("three of five unreachable, and restarted %v", got)
	}
	env.f.set("PIXEL-1", func(b *fakeBoot) { b.refuses = "" })
	away := env.f.pauseAt(10 * time.Second)
	env.list(phones[2])
	// Its preparation reaches it, and PIXEL-1 is due: that restart may start
	// at once, and stays away.
	env.waitPrep("PIXEL-3", func(p *daemon.DevicePrep) bool {
		return isState(daemon.PrepReady)(p) && !env.s.prep.unreachable("PIXEL-3")
	})
	if _, err := env.local.Devices(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	away.wait(t)
	env.clock.advance(time.Minute)
	env.s.prep.tick()
	if got := env.restarts(); !slices.Equal(got, []string{"PIXEL-1"}) {
		t.Fatalf("restarted %v at once", got)
	}
	away.resume()
	env.settled()
	env.after(time.Minute)
	if got := env.restarts(); !slices.Equal(got, []string{"PIXEL-1", "PIXEL-2"}) {
		t.Errorf("restarted %v", got)
	}
}

// Where a step cannot come: an iPhone on a computer that cannot re-enumerate,
// and one on the network only.
func TestAutoRestart_StepsThatCannotCome(t *testing.T) {
	t.Run("no re-enumeration", func(t *testing.T) {
		env, usb, reset := newCDRestartEnv(t)
		usb.unsupported = fmt.Errorf("not here")
		env.failOn("IPHONE-1", 9)
		env.after(time.Minute)
		for range 5 {
			env.clock.advance(5 * time.Minute)
			env.tickSettled()
		}
		if r, _ := env.recOf("IPHONE-1"); r.destFails < 3 || len(env.restarts()) != 0 {
			t.Fatalf("after 26 minutes %+v, restarted %v", r, env.restarts())
		}
		env.after(5 * time.Minute)
		if got := env.restarts(); !slices.Equal(got, []string{"IPHONE-1"}) || reset.n.Load() != 0 {
			t.Errorf("restarted %v, %d resets", got, reset.n.Load())
		}
	})
	t.Run("no re-enumeration, unreachable", func(t *testing.T) {
		env, usb, _ := newCDRestartEnv(t)
		usb.unsupported = fmt.Errorf("not here")
		env.silence(prepIPhone)
		env.after(30*time.Minute - time.Second)
		if got := env.restarts(); len(got) != 0 {
			t.Fatalf("restarted %v early", got)
		}
		env.after(time.Second)
		if got := env.restarts(); len(got) != 1 {
			t.Errorf("restarted %v", got)
		}
	})
	t.Run("network only", func(t *testing.T) {
		env, usb, reset := newCDRestartEnv(t)
		usb.set("IPHONE-1", func(p *usbPhone) { p.conn = "Network" })
		env.failOn("IPHONE-1", 9)
		env.after(time.Minute, time.Minute)
		if len(env.restarts()) != 0 || env.cd().wantedSince.IsZero() {
			t.Fatalf("restarted %v before the reset", env.restarts())
		}
		env.tickSettled()
		env.after(time.Second)
		if got := env.restarts(); len(got) != 1 || reset.n.Load() != 1 || usb.helped() != 0 {
			t.Errorf("restarted %v, %d resets, %d re-enumerations", got, reset.n.Load(), usb.helped())
		}
	})
	t.Run("network only, unreachable", func(t *testing.T) {
		env, usb, reset := newCDRestartEnv(t)
		usb.set("IPHONE-1", func(p *usbPhone) { p.conn = "Network" })
		env.silence(prepIPhone)
		env.after(time.Second)
		if got := env.restarts(); len(got) != 1 || reset.n.Load() != 0 {
			t.Errorf("restarted %v, %d resets", got, reset.n.Load())
		}
	})
}

// An iPhone without a passcode goes through three re-enumerations to a restart,
// and they go on between its restarts, none during one.
func TestAutoRestart_ReplugsBetweenRestarts(t *testing.T) {
	env, usb, _ := newCDRestartEnv(t)
	env.f.set("IPHONE-1", func(b *fakeBoot) { b.back = 0 })
	env.silence(prepIPhone)
	env.after(5*time.Minute, 15*time.Minute)
	if len(env.restarts()) != 0 || usb.helped() != 3 {
		t.Fatalf("%d re-enumerations, restarted %v", usb.helped(), env.restarts())
	}
	away := env.f.pauseAt(10 * time.Second)
	env.clock.advance(2 * time.Minute)
	if _, err := env.local.Devices(context.Background(), ""); err != nil {
		t.Fatal(err)
	}
	away.wait(t)
	env.clock.advance(time.Hour)
	env.s.prep.tick()
	if usb.helped() != 3 {
		t.Error("re-enumerated during its restart")
	}
	away.resume()
	env.settled()
	env.after(time.Minute, 30*time.Minute)
	if usb.helped() != 5 || len(env.restarts()) != 1 {
		t.Errorf("%d re-enumerations, restarted %v", usb.helped(), env.restarts())
	}
}

// An iPhone that did not come back to work, and may have a passcode, keeps that
// reason for a person.
func TestAutoRestart_PasscodeHandStands(t *testing.T) {
	env, _, _ := newCDRestartEnv(t)
	env.silence(prepIPhone)
	env.code("IPHONE-1", phonestate.PasscodeUnknown)
	env.f.set("IPHONE-1", func(b *fakeBoot) { b.back = 0 })
	env.restart("IPHONE-1")
	wantNeeds(t, env.ended("IPHONE-1", daemon.RestartFailed, "sent", "left").NeedsHand, mayAwaitPasscode)
	env.after(5*time.Minute, 15*time.Minute, 5*time.Minute)
	wantNeeds(t, env.device("IPHONE-1").Prep.NeedsHand, mayAwaitPasscode)
}

// A session that was cut at its limit, and may still say that the phone works,
// keeps the phone from its restart until it has answered.
func TestAutoRestart_WaitsForACutSession(t *testing.T) {
	env := iPhoneDue(t)
	p := env.s.prep
	unheard := func(n int) {
		p.mu.Lock()
		defer p.mu.Unlock()
		p.recs["IPHONE-1"].unheard = n
	}
	unheard(1)
	env.after(time.Second)
	if got := env.restarts(); len(got) != 0 {
		t.Fatalf("restarted %v while its session may still answer", got)
	}
	unheard(0)
	p.setFaults("IPHONE-1", 0)
	env.after(time.Second)
	env.ended("IPHONE-1", daemon.RestartOK, allSeen...)
}

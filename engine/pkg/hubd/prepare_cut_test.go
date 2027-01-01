package hubd

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// startErr is a maintenance session's error for a driver that did not start,
// as the engine's iOS driver gives it.
func startErr(id, text string) error {
	return daemon.WrapErr(daemon.CodeDeviceError, fmt.Errorf("attach %s: %w", id,
		&daemon.DriverStartError{Err: errors.New("WDA start failed: " + text)}))
}

const notAnswering = "WDA failed to start after 4 attempts: WDA not ready: GET http://localhost:8100/status did not answer ready within 30s"

// shortHolds cuts reads and wakes after 30 ms and preparations as before.
func shortHolds(t *testing.T) {
	t.Helper()
	read, wake := probeHoldMax, wakeHoldMax
	probeHoldMax, wakeHoldMax = 30*time.Millisecond, 30*time.Millisecond
	t.Cleanup(func() { probeHoldMax, wakeHoldMax = read, wake })
}

// answersLate makes every session run until the returned answer is called,
// which ends those that run with err (nil: they worked), and waits until the
// hub has heard them.
func (e *prepEnv) answersLate(id string) (answer func(err error)) {
	e.t.Helper()
	gate := make(chan error)
	stop := make(chan struct{})
	e.t.Cleanup(func() { close(stop) })
	e.setIOS(func(_ context.Context, who string, attached func()) (map[string]any, error) {
		if who != id {
			attached()
			return statusWithIP(iphoneIP), nil
		}
		select {
		case err := <-gate:
			if err != nil {
				return nil, err
			}
			attached()
			return statusWithIP(iphoneIP), nil
		case <-stop:
			return nil, errors.New("the test ended")
		}
	})
	return func(err error) {
		e.t.Helper()
		gate <- err
		waitFor(e.t, func() bool { r, _ := e.recOf(id); return r.outlived == 0 })
	}
}

// works makes every session work from now on.
func (e *prepEnv) works() {
	e.setIOS(func(_ context.Context, _ string, attached func()) (map[string]any, error) {
		attached()
		return statusWithIP(iphoneIP), nil
	})
}

// isCut waits until id is ready after its session was cut at its limit.
func (e *prepEnv) isCut(id string) {
	e.t.Helper()
	e.settled()
	if r, _ := e.recOf(id); r.state != daemon.PrepReady || r.outlived != 1 || r.probing {
		e.t.Fatalf("after the cut %+v", r)
	}
	e.wantReady("after the cut", id, true)
}

// xcodebuild takes 62 seconds to say that it cannot find an iPhone, 2 more than
// an address read has. The hub hears it all the same: the phone leaves the pool
// then, and USB recovery heals it, with nobody doing anything.
func TestCutRead_LateDestinationFailureTakesThePhoneOut(t *testing.T) {
	env, f := newUSBEnv(t)
	shortHolds(t)
	answer := env.answersLate("IPHONE-1")
	env.clock.advance(30 * time.Minute)
	env.s.prep.tick()
	env.isCut("IPHONE-1")
	answer(startErr("IPHONE-1", "WDA failed to start: "+realDest))
	d := env.waitPrep("IPHONE-1", isState(daemon.PrepFailed))
	env.wantReady("after xcodebuild's late answer", "IPHONE-1", false)
	if r, _ := env.recOf("IPHONE-1"); !r.destination || d.Available || !env.destFailed("IPHONE-1") {
		t.Fatalf("failed as %+v, noted %t", r, env.destFailed("IPHONE-1"))
	}
	env.wantRefused("IPHONE-1", "device IPHONE-1 is not ready (no lease holds it): "+d.Prep.Reason)
	env.works()
	env.clock.advance(30 * time.Second)
	env.listAll()
	if f.helped() != 1 {
		t.Fatalf("%d USB recoveries", f.helped())
	}
	env.wantReady("after its USB recovery", "IPHONE-1", true)
}

// A driver that fails its start attempts after the limit: the phone is out
// then, and prepared again at the next tick.
func TestCutRead_LateStartFailure(t *testing.T) {
	env := readyIPhone(t)
	shortHolds(t)
	answer := env.answersLate("IPHONE-1")
	env.clock.advance(30 * time.Minute)
	env.s.prep.tick()
	env.isCut("IPHONE-1")
	answer(startErr("IPHONE-1", notAnswering))
	env.waitPrep("IPHONE-1", isState(daemon.PrepFailed))
	if r, _ := env.recOf("IPHONE-1"); r.destination || !env.cd().wantedSince.IsZero() {
		t.Fatalf("failed as %+v", r)
	}
	env.works()
	env.tickSettled()
	env.wantReady("at the next tick", "IPHONE-1", true)
}

// One slow moment: every iPhone's session runs over its limit and then ends
// with no word against the phone. None leaves the pool, each was held once, and
// no tick starts another session while the slow one runs.
func TestCutRead_SlowMomentCostsNoPhone(t *testing.T) {
	env, _, _ := newCDEnv(t)
	shortHolds(t)
	gate := make(chan struct{})
	env.setIOS(func(context.Context, string, func()) (map[string]any, error) {
		<-gate
		return nil, daemon.Errorf(daemon.CodeInterrupted, "attach cancelled")
	})
	sessions := env.sessions.Load()
	env.clock.advance(30 * time.Minute)
	for range 5 {
		env.tickSettled()
		env.clock.advance(6 * time.Minute) // over the retry of a read
	}
	if n := env.sessions.Load() - sessions; n != 2 {
		t.Errorf("%d sessions on 2 slow iPhones, want 2", n)
	}
	for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
		env.isCut(id)
	}
	close(gate)
	for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
		waitFor(t, func() bool { r, _ := env.recOf(id); return r.outlived == 0 })
		env.wantReady("after the slow moment", id, true)
	}
	env.works()
	env.tickSettled()
	for _, id := range []string{"IPHONE-1", "IPHONE-2"} {
		if d := env.device(id); d.Address == nil || !d.Available {
			t.Errorf("%s after the slow moment: %+v", id, d)
		}
	}
}

// Five iPhones of which three never start their driver: the other two are read
// and leased as ever, and each broken one costs the lane one session.
func TestCutRead_BrokenPhonesDoNotHoldUpTheOthers(t *testing.T) {
	env, f := newUSBEnv(t)
	shortHolds(t)
	env.rewrite(`{"hubDevices": [{"id": "IPHONE-1"}, {"id": "IPHONE-2"}, {"id": "IPHONE-3"}, {"id": "IPHONE-4"}, {"id": "IPHONE-5"}], "engine": {"wda": {"teamId": "TEAM000001", "bundleId": "com.example.mason.wda"}}}`)
	for i := 2; i <= 5; i++ {
		id := fmt.Sprintf("IPHONE-%d", i)
		f.set(id, func(p *usbPhone) { p.id, p.conn = 7+i, "USB" })
		env.mu.Lock()
		env.phones = append(env.phones, daemon.DeviceInfo{ID: id, Platform: "ios", Kind: "device", State: "connected", Ready: true})
		env.mu.Unlock()
	}
	env.listAll()
	stop := make(chan struct{})
	t.Cleanup(func() { close(stop) })
	env.setIOS(func(_ context.Context, id string, attached func()) (map[string]any, error) {
		if id < "IPHONE-4" {
			<-stop
			return nil, errors.New("the test ended")
		}
		attached()
		return statusWithIP(iphoneIP), nil
	})
	sessions := env.sessions.Load()
	env.clock.advance(30 * time.Minute)
	began := time.Now()
	env.tickSettled()
	t.Logf("a tick with 3 broken iPhones of 5: %s, 3 of them cut at %s", time.Since(began), probeHoldMax)
	if n := env.sessions.Load() - sessions; n != 5 {
		t.Errorf("%d sessions, want one for each iPhone", n)
	}
	for range 3 {
		sessions = env.sessions.Load()
		env.tickSettled()
		if n := env.sessions.Load() - sessions; n != 2 {
			t.Errorf("a later tick ran %d sessions, want the 2 working iPhones' wakes", n)
		}
	}
	for _, id := range []string{"IPHONE-4", "IPHONE-5"} {
		l, err := env.remote.AcquireLease(context.Background(), daemon.LeaseRequest{Device: id, TTLSec: 60})
		if err != nil {
			t.Fatal(err)
		}
		if l.Device.Address == nil || !l.Device.Ready {
			t.Errorf("%s: %+v", id, l.Device)
		}
	}
}

// Retries of iPhones whose drivers go on failing after minutes of start
// attempts hold the lane for a read's limit each, not a preparation's, and
// another phone is leased meanwhile. What the last one says is the reason, and
// a start that works, if late, makes the phone ready.
func TestCutRead_RetriesDoNotHoldTheLane(t *testing.T) {
	env := readyIPhone(t)
	shortHolds(t)
	answer := env.answersLate("IPHONE-1")
	env.clock.advance(30 * time.Minute)
	env.s.prep.tick()
	env.isCut("IPHONE-1")
	answer(startErr("IPHONE-1", notAnswering))
	for i := 1; i <= 3; i++ {
		sessions := env.sessions.Load()
		began := time.Now()
		env.tickSettled() // prepareMax is 3 minutes here
		if took := time.Since(began); took > prepareMax/2 {
			t.Fatalf("retry %d held the lane for %s", i, took)
		}
		if n := env.sessions.Load() - sessions; n != 1 {
			t.Errorf("retry %d ran %d sessions", i, n)
		}
		if d := env.device("IPHONE-1"); d.Prep.Reason != errNoAnswer.Error() {
			t.Errorf("retry %d, cut: %+v", i, d.Prep)
		}
		env.wantReady("after a retry that was cut", "IPHONE-1", false)
		env.tickSettled()
		if n := env.sessions.Load() - sessions; n != 1 {
			t.Errorf("retry %d: a tick while it runs made it %d sessions", i, n)
		}
		if i == 3 {
			break
		}
		answer(startErr("IPHONE-1", notAnswering))
		if d := env.device("IPHONE-1"); !strings.Contains(d.Prep.Reason, notAnswering) {
			t.Errorf("retry %d's own answer: %+v", i, d.Prep)
		}
		env.clock.advance(5 * time.Minute)
	}
	answer(nil)
	env.wantReady("once its driver started", "IPHONE-1", true)
	if d := env.device("IPHONE-1"); d.Address == nil || d.Address.IPv4 != iphoneIP {
		t.Errorf("without the address its session read: %+v", d.Address)
	}
}

// Whatever a cut preparation then failed with is why the phone is not ready,
// such as a WebDriverAgent build that does not sign; its end at its own limit
// says nothing.
func TestCutRead_ARetrysOwnReasonIsListed(t *testing.T) {
	const build = "attach IPHONE-1: WDA build failed: error: no signing certificate was found"
	for _, c := range []struct {
		err  error
		want string
	}{
		{daemon.WrapErr(daemon.CodeDeviceError, errors.New(build)), "no signing certificate was found"},
		{daemon.Errorf(daemon.CodeInterrupted, "attach IPHONE-1 cancelled"), errNoAnswer.Error()},
	} {
		env := readyIPhone(t)
		shortHolds(t)
		answer := env.answersLate("IPHONE-1")
		p := env.s.prep
		p.mu.Lock()
		p.startFailedLocked("IPHONE-1", notAnswering, env.clock.now())
		p.mu.Unlock()
		env.tickSettled()
		answer(c.err)
		if d := env.device("IPHONE-1"); d.Ready || d.Prep.State != daemon.PrepFailed || !strings.Contains(d.Prep.Reason, c.want) {
			t.Errorf("after %v: %+v", c.err, d.Prep)
		}
	}
}

// A cut session can answer before its run has recorded the cut. Its answer
// counts as one that comes after it: for a retry, and for an address read,
// whose hold has to end first.
func TestCutRead_AnAnswerBeforeTheCutIsRecorded(t *testing.T) {
	for _, c := range []struct {
		read  bool
		err   error
		state string
		why   string
	}{
		{false, nil, daemon.PrepReady, ""},
		{false, startErr("IPHONE-1", notAnswering), daemon.PrepFailed, "did not answer ready"},
		{true, nil, daemon.PrepReady, ""},
		{true, startErr("IPHONE-1", notAnswering), daemon.PrepFailed, "did not answer ready"},
		{true, startErr("IPHONE-1", ineligible("Lab iPhone is locked")), daemon.PrepFailed, "locked"},
	} {
		env := readyIPhone(t)
		p := env.s.prep
		p.mu.Lock()
		rec := p.recs["IPHONE-1"]
		if c.read {
			p.takeHoldLocked(rec)
		} else {
			p.startFailedLocked("IPHONE-1", notAnswering, env.clock.now())
		}
		r := p.beginLocked("IPHONE-1", rec, c.read)
		p.mu.Unlock()
		p.late("IPHONE-1", rec, false, readResult{wdaErr: c.err})
		p.apply("IPHONE-1", rec, r.gen, cutRead("ios", c.read))
		r.cancel()
		p.runs.done()
		if d := env.device("IPHONE-1"); d.Prep.State != c.state || !strings.Contains(d.Prep.Reason, c.why) || d.Ready != (c.state == daemon.PrepReady) {
			t.Errorf("read %v, after %v: %+v", c.read, c.err, d.Prep)
		}
	}
}

// A reservation whose start comes while a retry, out of the lane, still starts
// its driver waits for it as for a preparation: it begins once that works, and
// ends once the retry has failed, or 2 minutes have passed.
func TestCutRead_AReservationWaitsForTheRetry(t *testing.T) {
	for _, c := range []struct {
		name    string
		then    func(env *prepEnv, answer func(error))
		started bool
	}{
		{"works", func(_ *prepEnv, answer func(error)) { answer(nil) }, true},
		{"fails", func(_ *prepEnv, answer func(error)) { answer(startErr("IPHONE-1", notAnswering)) }, false},
		{"goes on", func(env *prepEnv, _ func(error)) { env.clock.advance(reservationPrepWait) }, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx := context.Background()
			env := readyIPhone(t)
			shortHolds(t)
			answer := env.answersLate("IPHONE-1")
			r := env.mustReserve(env.remote, daemon.ReservationRequest{Device: "IPHONE-1", StartAt: env.at(time.Minute), TTLSec: 600})
			p := env.s.prep
			p.mu.Lock()
			p.startFailedLocked("IPHONE-1", notAnswering, env.clock.now())
			p.mu.Unlock()
			env.tickSettled()
			env.clock.advance(time.Minute)
			env.sweep()
			if l, err := env.remote.Lease(ctx, r.ID); err != nil || l.Lease.State != daemon.LeaseScheduled {
				t.Fatalf("while the retry runs: %+v %v", l, err)
			}
			c.then(env, answer)
			env.sweep()
			l, err := env.remote.Lease(ctx, r.ID)
			if c.started && (err != nil || l.Lease.State != daemon.LeaseActive) || !c.started && err == nil {
				t.Errorf("after it: %+v %v", l, err)
			}
		})
	}
}

// statusDriver is a mock driver that answers WebDriverAgent's /status.
type statusDriver struct{ core.Driver }

func (statusDriver) WDAStatus() (map[string]any, error) { return statusWithIP(iphoneIP), nil }

// The engine's own maintenance session, whose driver starts only after the hub
// stopped waiting. In a failed iPhone's retry that start is the answer: the
// phone is ready after one retry. In an address read of a ready one the driver
// is discarded, which says nothing, and the phone stays ready.
func TestCutRead_TheDriverStartsAfterTheLimit(t *testing.T) {
	for _, failed := range []bool{true, false} {
		t.Run(fmt.Sprintf("failed %t", failed), func(t *testing.T) {
			env := readyIPhone(t)
			shortHolds(t)
			start := make(chan struct{})
			var starts atomic.Int32
			prev := env.s.deps.NewDriver
			env.s.deps.NewDriver = func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
				starts.Add(1)
				<-start
				d, info, cleanup, err := prev(ctx, id, cfg)
				return statusDriver{d}, info, cleanup, err
			}
			env.setIOS(env.s.MaintenanceStatus)
			p := env.s.prep
			if failed {
				p.mu.Lock()
				p.startFailedLocked("IPHONE-1", notAnswering, env.clock.now())
				p.mu.Unlock()
			} else {
				env.clock.advance(30 * time.Minute)
			}
			env.tickSettled()
			if r, _ := env.recOf("IPHONE-1"); r.outlived != 1 || r.running {
				t.Fatalf("not cut: %+v", r)
			}
			env.wantReady("while its driver starts", "IPHONE-1", !failed)
			close(start)
			waitFor(t, func() bool { r, _ := env.recOf("IPHONE-1"); return r.outlived == 0 })
			env.wantReady("once its driver started", "IPHONE-1", true)
			if d := env.device("IPHONE-1"); starts.Load() != 1 || (d.Address != nil) != failed || d.Attached {
				t.Errorf("%d starts, %+v", starts.Load(), d)
			}
		})
	}
}

// A session that never ends is a driver that does not start: the phone is out
// once lateMax has passed, and prepared again when the session has ended.
func TestCutRead_NoAnswerAtAll(t *testing.T) {
	env := readyIPhone(t)
	shortHolds(t)
	prev := lateMax
	lateMax = 50 * time.Millisecond
	t.Cleanup(func() { lateMax = prev })
	answer := env.answersLate("IPHONE-1")
	env.clock.advance(30 * time.Minute)
	env.s.prep.tick()
	d := env.waitPrep("IPHONE-1", isState(daemon.PrepFailed))
	if d.Prep.Reason != errNoAnswer.Error() {
		t.Errorf("reason %q", d.Prep.Reason)
	}
	sessions := env.sessions.Load()
	env.clock.advance(5 * time.Minute)
	env.tickSettled()
	if n := env.sessions.Load() - sessions; n != 0 {
		t.Errorf("%d more sessions while it runs", n)
	}
	answer(daemon.Errorf(daemon.CodeInterrupted, "attach cancelled"))
	env.works()
	env.tickSettled()
	env.wantReady("once the session ended", "IPHONE-1", true)
}

// A cut preparation's late answer counts too: a destination failure brings USB
// recovery, and a session that worked makes the phone ready.
func TestCutRead_LateAnswerOfAPreparation(t *testing.T) {
	for what, err := range map[string]error{"fails": startErr("IPHONE-1", realDest), "works": nil} {
		t.Run(what, func(t *testing.T) {
			env := readyIPhone(t)
			answer := env.answersLate("IPHONE-1")
			p := env.s.prep
			p.mu.Lock()
			rec := p.recs["IPHONE-1"]
			p.mu.Unlock()
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			cut := p.read(ctx, "IPHONE-1", "ios", false, func() {}, func(res readResult) { p.late("IPHONE-1", rec, false, res) })
			if !cut.untested || !p.apply("IPHONE-1", rec, rec.gen, cut) {
				t.Fatalf("not cut: %+v", cut)
			}
			env.wantReady("after the cut preparation", "IPHONE-1", false)
			answer(err)
			if err == nil {
				env.waitPrep("IPHONE-1", isState(daemon.PrepReady))
				return
			}
			waitFor(t, func() bool { r, _ := env.recOf("IPHONE-1"); return r.destination })
			env.wantReady("after its late failure", "IPHONE-1", false)
		})
	}
}

// A phone leased since its read was cut: the late failure takes it out under
// that lease, the holder's attach that works brings it back, and a lease that
// ends without one has it prepared before it is free.
func TestCutRead_LateFailureUnderALease(t *testing.T) {
	for _, attach := range []bool{true, false} {
		t.Run(fmt.Sprintf("attach %t", attach), func(t *testing.T) {
			env := readyIPhone(t)
			shortHolds(t)
			answer := env.answersLate("IPHONE-1")
			env.clock.advance(30 * time.Minute)
			env.s.prep.tick()
			env.isCut("IPHONE-1")
			l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
			answer(startErr("IPHONE-1", notAnswering))
			env.waitPrep("IPHONE-1", isState(daemon.PrepFailed))
			env.wantReady("under the lease", "IPHONE-1", false)
			env.works()
			if attach {
				env.attachUnderLease("IPHONE-1", false)
				env.wantReady("after an attach that worked", "IPHONE-1", true)
			}
			if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
				t.Fatal(err)
			}
			env.tornDown()
			env.wantReady("after the lease", "IPHONE-1", true)
			if !env.device("IPHONE-1").Available {
				t.Error("not free after the lease")
			}
		})
	}
}

// What a cut session says later is ignored when it names no driver that failed,
// when the phone's record has gone or been made again, and during a USB
// recovery, whose own preparation answers.
func TestCutRead_LateAnswersThatSayNothing(t *testing.T) {
	env, _ := newUSBEnv(t)
	p := env.s.prep
	p.mu.Lock()
	rec := p.recs["IPHONE-1"]
	p.mu.Unlock()
	stillReady := func(when string) {
		t.Helper()
		if r, _ := env.recOf("IPHONE-1"); r.state != daemon.PrepReady || !r.retryAt.IsZero() {
			t.Errorf("%s: %+v", when, r)
		}
	}
	failed := readResult{wdaErr: startErr("IPHONE-1", realDest)}
	p.late("IPHONE-1", rec, false, readResult{wdaErr: daemon.Errorf(daemon.CodeInterrupted, "attach cancelled")})
	stillReady("a cancelled session")
	p.late("IPHONE-1", rec, false, cutRead("ios", true))
	stillReady("a session that was cut itself")
	p.late("IPHONE-1", &prepState{}, false, failed)
	stillReady("another record's session")
	p.mu.Lock()
	ep := p.episodeLocked("IPHONE-1")
	ep.inFlight, p.recovering = true, true
	p.mu.Unlock()
	p.late("IPHONE-1", rec, false, failed)
	p.mu.Lock()
	ep.inFlight, p.recovering = false, false
	p.mu.Unlock()
	stillReady("during a USB recovery")
	if env.destFailed("IPHONE-1") {
		t.Error("a destination failure is noted")
	}
}

// A wake whose session fails, in its time or after it, leaves the phone ready
// and has the next tick read it, which decides.
func TestCutRead_AFailedWakeIsReadAtTheNextTick(t *testing.T) {
	for _, late := range []bool{false, true} {
		t.Run(fmt.Sprintf("late %t", late), func(t *testing.T) {
			env := readyIPhone(t)
			fails := func(context.Context, string, func()) (map[string]any, error) {
				return nil, startErr("IPHONE-1", realDest)
			}
			if late {
				shortHolds(t)
				answer := env.answersLate("IPHONE-1")
				env.tickSettled()
				env.isCut("IPHONE-1")
				answer(startErr("IPHONE-1", realDest))
				waitFor(t, func() bool { r, _ := env.recOf("IPHONE-1"); return !r.retryAt.IsZero() })
			} else {
				env.setIOS(fails)
				env.tickSettled()
			}
			env.wantReady("after the failed wake", "IPHONE-1", true)
			env.setIOS(fails)
			env.tickSettled()
			env.wantReady("after the read", "IPHONE-1", false)
		})
	}
}

// While a CoreDevice reset is about to run, its members' reads and wakes do not
// keep it waiting.
func TestCutRead_NoneKeepsADueResetWaiting(t *testing.T) {
	env, _, r := newWedgeEnv(t)
	env.noteDestFail("IPHONE-1")
	env.noteDestFail("IPHONE-2")
	if len(env.wedgeOf()) != 2 {
		t.Fatalf("wedge %v", env.wedgeOf())
	}
	sessions := env.sessions.Load()
	env.s.prep.tickOne("IPHONE-1", env.clock.now(), &wakeShare{})
	env.settled()
	if n := env.sessions.Load() - sessions; n != 0 {
		t.Errorf("%d sessions before the reset", n)
	}
	env.tickSettled()
	if r.n.Load() != 1 {
		t.Errorf("%d resets", r.n.Load())
	}
}

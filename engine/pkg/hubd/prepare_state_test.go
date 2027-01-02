package hubd

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
)

// answersRun drives IPHONE-1 through events that say, or do not say, whether
// it works, on the fake devices. broken is what the phone's sessions and
// attaches would say now, "" when it works; lease is the lease that holds it,
// granted in memory alone: hundreds of sequences would else wait on the lease
// journal's writes.
type answersRun struct {
	*prepEnv
	broken string
	lease  *leaseEntry
	// away is listed not ready, offFor for longer than a re-enumeration
	// takes, private not shared.
	away, offFor, private bool
	// forgot is that the hub forgot the phone's last destination failure,
	// and that none came since.
	forgot bool
}

const (
	answersID = "IPHONE-1"
	// noDriver is a start failure that names no state of the phone.
	noDriver = "WDA not ready: GET http://localhost:8100/status did not answer ready within 30s"
	// answersTTL is over the retry of a failed preparation, so a lease that
	// expires finds it due.
	answersTTL = 10 * time.Minute
)

// begin leases a healthy, prepared IPHONE-1 whose USB attempts are spent, so
// that a destination failure wants the reset.
func (a *answersRun) begin() {
	a.t.Helper()
	a.end(endReleased) // of a sequence that did not apply
	a.share(true)
	a.broken, a.away, a.offFor, a.forgot = "", false, false, false
	a.setReady(answersID, true)
	p := a.s.prep
	p.mu.Lock()
	p.recs, p.episodes, p.cd = map[string]*prepState{}, map[string]*usbEpisode{}, cdState{}
	p.last = map[string]savedPrep{}
	p.mu.Unlock()
	a.listAll()
	p.mu.Lock()
	p.episodeLocked(answersID).attempts = usbAttemptsMax
	p.mu.Unlock()
	a.take()
	if a.lease == nil {
		a.t.Fatal("a healthy iPhone was refused")
	}
}

// take leases the phone when it may be leased.
func (a *answersRun) take() {
	if a.s.prepRefusal(answersID) == nil {
		a.lease, _ = a.s.leases.grant(answersID, "", leaseOwner{holder: "test"}, a.clock.now(), answersTTL, answersTTL, false)
	}
}

// end ends the lease, if one holds the phone, for reason, and waits for the
// lease end's read, preparation or wake. A phone that is broken is not
// leasable at any moment of it.
func (a *answersRun) end(reason string) {
	a.t.Helper()
	if a.lease != nil {
		a.s.leaseMu.Lock()
		teardown := a.s.endLeaseLocked(a.lease, reason)
		a.notLeasable(reason + ", before its teardown")
		a.s.leaseMu.Unlock()
		a.lease = nil
		teardown()
	}
	a.tornDown()
}

// notLeasable fails the test when the record of a phone whose last answer is a
// failure gives it to a lease now.
func (a *answersRun) notLeasable(when string) {
	a.t.Helper()
	p := a.s.prep
	p.mu.Lock()
	failed, rec := p.last[answersID].State == daemon.PrepFailed, p.recs[answersID]
	// As view has it, under the same lock: a preparation that ends now changes both.
	leasable := rec != nil && rec.state == daemon.PrepReady && !rec.probing && !p.usbHeldLocked(answersID)
	p.mu.Unlock()
	if failed && leasable {
		a.t.Errorf("%s: its last answer is a failure and it is leasable", when)
	}
}

// reserve reserves the phone from the end of its lease.
func (a *answersRun) reserve() (r *leaseEntry) {
	a.t.Helper()
	r, e := a.s.leases.grant(answersID, "", leaseOwner{holder: "next"}, a.lease.expires, answersTTL, answersTTL, false)
	if e != nil {
		a.t.Fatal(e)
	}
	return r
}

// share makes the phone shared or not, and lists it.
func (a *answersRun) share(on bool) {
	if a.private != on {
		return
	}
	a.private = !on
	config := prepShared
	if !on {
		config = strings.Replace(prepShared, `{"id": "IPHONE-1"}, `, "", 1)
	}
	a.rewrite(config)
	a.settled()
	a.listAll()
}

// ready lists the phone ready, or not ready.
func (a *answersRun) ready(on bool) {
	a.away = !on
	a.offFor = a.offFor && a.away
	a.setReady(answersID, on)
	a.listAll()
}

func (a *answersRun) attach(broken string) {
	a.broken = broken
	var ae *daemon.Error
	if broken != "" {
		ae = daemon.WrapErr(daemon.CodeDeviceError, fmt.Errorf("attach %s: %w", answersID, &daemon.DriverStartError{Err: errors.New("WDA failed to start: " + broken)}))
		a.forgot = a.forgot && !destinationFailure(broken)
	}
	a.s.prep.noteAttach(context.Background(), answersID, ae)
	a.settled()
}

// worked checks what an attach that worked last leaves, whatever came before
// it.
func (a *answersRun) worked() {
	a.t.Helper()
	p := a.s.prep
	p.mu.Lock()
	defer p.mu.Unlock()
	rec, ep := p.recs[answersID], p.episodes[answersID]
	_, noted := p.cd.destFails[answersID]
	if rec != nil && rec.state != daemon.PrepReady || rec == nil && !a.away && !a.private || ep != nil && ep.wantsReset || noted ||
		p.cd.marks[answersID] != nil || !p.cd.wantedSince.IsZero() {
		a.t.Errorf("a phone that worked last has record %+v, episode %+v, noted %t, reset %+v", rec, ep, noted, p.cd)
	}
	if last := p.last[answersID]; last.State == daemon.PrepFailed {
		a.t.Errorf("a phone that worked last has the last answer %+v", last)
	}
}

// answerEvent is an event; run reports whether it applies, and fails is that
// it is a failure of the phone.
type answerEvent struct {
	name  string
	fails bool
	run   func(a *answersRun) bool
}

var answerEvents = []answerEvent{
	// What an attach says while the phone is not shared is ignored, so a
	// failure then is no answer.
	{"attach fails on the destination", true, func(a *answersRun) bool {
		if a.private {
			return false
		}
		a.attach(realDest)
		return true
	}},
	{"attach finds it locked", true, func(a *answersRun) bool {
		if a.private {
			return false
		}
		a.attach(ineligible("Lab iPhone is locked"))
		return true
	}},
	{"attach finds no driver", true, func(a *answersRun) bool {
		if a.private {
			return false
		}
		a.attach(noDriver)
		return true
	}},
	{"attach works", false, func(a *answersRun) bool {
		a.attach("")
		if saved := a.s.prep.readPrepared().Devices[answersID]; !a.private && saved.State != daemon.PrepReady {
			a.t.Errorf("it left saved %+v", saved)
		}
		return true
	}},
	{"attach works during a USB recovery", false, func(a *answersRun) bool {
		if a.away || a.private {
			return false
		}
		p := a.s.prep
		p.mu.Lock()
		ep := p.episodeLocked(answersID)
		ep.inFlight, p.recovering = true, true
		p.mu.Unlock()
		a.attach("")
		p.restart(answersID, ep)
		if _, ok := a.episodeOf(answersID); ok {
			a.t.Error("it left the episode")
		}
		return true
	}},
	{"preparation cut", true, func(a *answersRun) bool {
		p := a.s.prep
		p.mu.Lock()
		rec := p.recs[answersID]
		p.mu.Unlock()
		if rec == nil {
			return false
		}
		if a.broken == "" {
			a.broken = realDest
		}
		if p.apply(answersID, rec, rec.gen, cutRead("ios", false)) {
			p.persist()
		}
		return true
	}},
	{"cut session fails on the destination", true, func(a *answersRun) bool {
		p := a.s.prep
		p.mu.Lock()
		rec := p.recs[answersID]
		p.mu.Unlock()
		if rec == nil {
			return false
		}
		a.broken, a.forgot = realDest, false
		p.late(answersID, rec, false, readResult{wdaErr: errors.New(realDest)})
		a.settled()
		return true
	}},
	{"a restart does not bring it back", true, func(a *answersRun) bool {
		if a.away || a.private {
			return false
		}
		p := a.s.prep
		a.s.leaseMu.Lock()
		h, e := p.takeRestartLocked(restartAsk{d: prepIPhone, lease: a.lease, by: daemon.RestartByPerson}, true)
		a.s.leaseMu.Unlock()
		if e != nil {
			a.t.Errorf("no restart: %v", e)
			return false
		}
		p.observe(nil, true) // nothing lists it meanwhile
		p.endRestart(h, restartEnd{outcome: daemon.RestartFailed, reason: "it was not back", step: daemon.PrepStepRestart})
		p.runs.done()
		if a.broken == "" {
			a.broken = realDest
		}
		return true
	}},
	{"wake fails", true, func(a *answersRun) bool {
		if a.away || a.private || a.broken != "" {
			return false
		}
		a.end(endReleased)
		a.broken, a.forgot = realDest, false
		if !a.s.prep.queueWake(answersID, "test") {
			a.t.Error("no wake")
		}
		a.settled()
		if rec, _ := a.recOf(answersID); rec.state != daemon.PrepReady {
			a.t.Errorf("a wake left record %+v", rec)
		}
		a.take()
		return true
	}},
	{"not ready", false, func(a *answersRun) bool {
		if a.away {
			return false
		}
		a.ready(false)
		return true
	}},
	{"not ready past a re-enumeration", false, func(a *answersRun) bool {
		if a.offFor {
			return false
		}
		if !a.away {
			a.ready(false)
		}
		a.listAll() // a failure's spell counts from the listing after it
		a.clock.advance(spellEnd(false) + time.Second)
		a.listAll()
		a.offFor, a.forgot = true, true
		return true
	}},
	{"ready again", false, func(a *answersRun) bool {
		if !a.away {
			return false
		}
		a.ready(true)
		return true
	}},
	{"unshared", false, func(a *answersRun) bool {
		if a.private {
			return false
		}
		a.share(false)
		a.forgot = true
		return true
	}},
	{"shared again", false, func(a *answersRun) bool {
		if !a.private {
			return false
		}
		a.share(true)
		return true
	}},
	{"engine restart", false, func(a *answersRun) bool { a.restarted(); a.listAll(); return true }},
}

// answerEnd is a way a sequence's lease ends, with or without a reservation
// that starts as it would have expired. heals is that a broken phone works
// again by then, which only a session on it can tell.
type answerEnd struct {
	reason         string
	reserve, heals bool
}

var answerEnds = []answerEnd{
	{endReleased, false, false}, {endAttachFailed, false, false}, {endExpired, false, false},
	{endReleased, true, false}, {endAttachFailed, true, false}, {endExpired, true, false},
	{endExpired, true, true},
}

// play runs seq, ends the lease as end says and checks the phone. False when
// an event of it does not apply.
func (a *answersRun) play(seq []int, end int) bool {
	a.t.Helper()
	a.begin()
	for _, e := range seq {
		if !answerEvents[e].run(a) {
			return false
		}
		if a.broken == "" {
			a.worked()
		}
		if ep, ok := a.episodeOf(answersID); ok && ep.wantsReset && a.forgot {
			a.t.Errorf("after %q: a forgotten failure wants the reset again", answerEvents[e].name)
		}
	}
	// The lease ends on a phone that is listed and shared.
	a.share(true)
	if a.away {
		a.ready(true)
	}
	if ep, ok := a.episodeOf(answersID); ok && ep.wantsReset && a.forgot {
		a.t.Error("a forgotten failure wants the reset again")
	}
	works := a.broken == ""
	if works {
		a.worked()
	}
	if a.lease == nil {
		a.t.Fatal("no lease holds it")
	}
	how := answerEnds[end]
	if how.heals {
		a.broken, works = "", true
	}
	expires := a.lease.expires
	var next *leaseEntry
	if how.reserve {
		next = a.reserve()
	}
	if how.reason == endExpired {
		// The idle ticker has seen what is leased and reserved by then, which
		// keeps a wanted reset waiting.
		a.clock.advance(expires.Sub(a.clock.now()) - time.Second)
		a.tickSettled()
		a.clock.advance(time.Second)
		a.lease = nil
		a.s.sweepLeases()
		if next == nil || !next.started.Load() {
			a.notLeasable("as it expired")
		} else if !works {
			a.t.Error("the reservation started on a broken phone")
		}
		a.tornDown()
	} else {
		a.end(how.reason)
	}
	if next != nil {
		a.clock.advance(expires.Sub(a.clock.now()))
		a.s.sweepLeases()
		a.tornDown()
		if !works && !next.started.Load() && next.missedWhy == "" {
			// Its retry is due: the reservation waits for the idle tick's.
			a.tickSettled()
			a.s.sweepLeases()
			a.tornDown()
		}
		if started := next.started.Load(); started != works || !works && next.missedWhy == "" {
			a.t.Errorf("the reservation started: %t, want %t (%q)", started, works, next.missedWhy)
		}
		if next.started.Load() {
			a.lease = next // begin ends it
		}
		return true
	}
	for _, when := range []string{"at the lease's end", "a tick later"} {
		d := a.device(answersID)
		leasable := a.s.prepRefusal(answersID) == nil
		if d.Available != works || leasable != works || (d.Prep.State == daemon.PrepReady) != works {
			a.t.Errorf("%s: prep %+v, available %t, leasable %t, want %t", when, d.Prep, d.Available, leasable, works)
		}
		a.tickSettled()
	}
	return true
}

// pairsOnly reports whether event e comes in no sequence of three.
func pairsOnly(e int) bool {
	n := answerEvents[e].name
	return n == "attach finds no driver" || n == "cut session fails on the destination"
}

func newAnswersRun(t *testing.T) *answersRun {
	env, _ := newUSBEnv(t)
	env.s.prep.resetCoreDevice = (&fakeReset{}).run
	a := &answersRun{prepEnv: env}
	env.setIOS(func(_ context.Context, id string, attached func()) (map[string]any, error) {
		if id == answersID && a.broken != "" {
			return nil, errors.New(a.broken)
		}
		attached()
		return statusWithIP(iphoneIP), nil
	})
	return a
}

// After a sequence of events, however the lease then ends, before the next
// tick and after it, an iPhone whose last answer was a failure takes no lease
// and starts no reservation, and one that works does at once. After each
// event one that worked last is ready and wants no reset, and a failure that
// was forgotten wants none again.
//
// Chosen to run in under 30 seconds: every event alone, with every end of the
// lease; every pair that begins with a failure, with the four ends that differ
// most; every other pair, and every sequence of three that begins with a
// failure, with one end each, which take turns. A sequence of three that
// begins with no failure is left out: a shorter one has what follows. So is one
// with a start failure (pairsOnly), which leaves what a failed attach or a
// failed preparation does.
func TestPreparedAnswers_EverySequence(t *testing.T) {
	a := newAnswersRun(t)
	ran, turn := 0, 0
	names := func(seq []int, end int) string {
		var out []string
		for _, e := range seq {
			out = append(out, answerEvents[e].name)
		}
		return fmt.Sprintf("%s; lease end %+v", strings.Join(out, ", "), answerEnds[end])
	}
	var walk func(seq []int)
	walk = func(seq []int) {
		ends := []int{0, 1, 2, 3, 4, 5, 6}
		switch {
		case len(seq) == 2 && answerEvents[seq[0]].fails:
			ends = []int{0, 1, 5, 6} // released, attach failed, expired into a reservation
		case len(seq) > 1:
			ends = []int{turn % len(answerEnds)}
		}
		if len(seq) > 0 {
			for _, end := range ends {
				applies := a.play(seq, end)
				if t.Failed() {
					t.Fatalf("after: %s", names(seq, end))
				}
				if !applies {
					return // nor does any longer one
				}
				ran++
			}
			turn++
		}
		if len(seq) < 3 {
			for e := range answerEvents {
				if len(seq) == 2 && !answerEvents[seq[0]].fails {
					break
				}
				if len(seq) == 2 && (pairsOnly(seq[0]) || pairsOnly(seq[1]) || pairsOnly(e)) {
					continue
				}
				walk(append(seq[:len(seq):len(seq)], e))
			}
		}
	}
	walk(nil)
	if ran < 500 {
		t.Fatalf("only %d sequences ran", ran)
	}
	t.Logf("%d sequences", ran)
}

// An iPhone that failed and gets its record made again during a lease takes no
// lease after it, though its address is fresh, until a preparation works.
func TestPreparedAnswers_FailedPhoneIsNotLeasedAfterRelease(t *testing.T) {
	locked := func(env *prepEnv) {
		env.s.prep.noteAttach(context.Background(), "IPHONE-1", daemon.Errorf(daemon.CodeDeviceError, "%s", ineligible("Lab iPhone is locked")))
		env.settled()
	}
	restart := func(env *prepEnv) { env.restarted(); env.listAll() }
	for name, events := range map[string]func(env *prepEnv){
		"failed, locked, restart": func(env *prepEnv) { env.attachUnderLease("IPHONE-1", true); locked(env); restart(env) },
		"locked":                  locked,
		"failed, restart, not ready once": func(env *prepEnv) {
			env.attachUnderLease("IPHONE-1", true)
			restart(env)
			env.blip("IPHONE-1")
		},
	} {
		t.Run(name, func(t *testing.T) {
			env, _, _ := newWedgeEnv(t)
			l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
			events(env)
			env.setIOS(func(context.Context, string, func()) (map[string]any, error) { return nil, errors.New(realDest) })
			if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
				t.Fatal(err)
			}
			env.tornDown()
			for m := range 28 {
				if d := env.device("IPHONE-1"); d.Available || d.Prep.State == daemon.PrepReady {
					t.Fatalf("%d minutes after the release: %+v", m, d.Prep)
				}
				env.clock.advance(time.Minute)
				env.tickSettled()
			}
		})
	}
}

// A wake's failure leaves the idle phone in the pool; the end of its next
// lease reads it under a hold, and a read cut there does not say it works.
func TestPreparedAnswers_LeaseEndReadsAfterAFailedWake(t *testing.T) {
	for name, cut := range map[string]bool{"fails": false, "cut": true} {
		t.Run(name, func(t *testing.T) {
			env, _, _ := newWedgeEnv(t)
			env.setIOS(func(context.Context, string, func()) (map[string]any, error) { return nil, errors.New(realDest) })
			env.s.prep.queueWake("IPHONE-1", "test")
			env.settled()
			l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 600})
			if cut {
				prev := probeHoldMax
				probeHoldMax = 30 * time.Millisecond
				t.Cleanup(func() { probeHoldMax = prev })
				env.hangs()
			}
			if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
				t.Fatal(err)
			}
			env.tornDown()
			if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepFailed || !rec.destination || rec.address != nil {
				t.Fatalf("record %+v", rec)
			}
		})
	}
}

// An attach that works readies a phone that a locked answer kept failed, at
// once: the lease's end gives it back.
func TestPreparedAnswers_WorksAfterLocked(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	env.attachUnderLease("IPHONE-1", true)
	env.s.prep.noteAttach(context.Background(), "IPHONE-1", daemon.Errorf(daemon.CodeDeviceError, "%s", ineligible("Lab iPhone is locked")))
	env.attachUnderLease("IPHONE-1", false)
	if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available {
		t.Fatalf("released: %+v", d.Prep)
	}
}

// An attach that works ends the want that a preparation cut at its limit left.
func TestPreparedAnswers_WorksAfterACutPreparation(t *testing.T) {
	env, f, _ := newWedgeEnv(t)
	exhaust(t, env, f, "IPHONE-1", 0)
	p := env.s.prep
	p.mu.Lock()
	rec := p.recs["IPHONE-1"]
	p.mu.Unlock()
	if !p.apply("IPHONE-1", rec, rec.gen, cutRead("ios", false)) || env.cd().wantedSince.IsZero() {
		t.Fatal("no want")
	}
	p.noteAttach(context.Background(), "IPHONE-1", nil)
	env.settled()
	if _, ok := env.episodeOf("IPHONE-1"); ok || !env.cd().wantedSince.IsZero() {
		t.Fatalf("the want is left: %+v", env.cd())
	}
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady {
		t.Fatalf("%+v", d.Prep)
	}
}

// An attach that works while the phone has no record is saved: an engine
// that restarts later does not fail the healthy phone.
func TestPreparedAnswers_WorksWithNoRecordThenRestart(t *testing.T) {
	env, f, _ := newWedgeEnv(t)
	l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	env.attachUnderLease("IPHONE-1", true)
	env.setReady("IPHONE-1", false)
	env.listAll()
	env.attachUnderLease("IPHONE-1", false)
	env.setReady("IPHONE-1", true)
	env.listAll()
	env.restarted()
	env.listAll()
	if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
		t.Fatal(err)
	}
	env.tornDown()
	env.clock.advance(usbFailedAge)
	env.listAll()
	if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady || !d.Available || f.helped() != 0 {
		t.Fatalf("%+v, %d re-enumerations", d.Prep, f.helped())
	}
}

// A failure for a state only a person can change names that state, in the
// record's reason and in the log.
func TestPreparedAnswers_ReasonNamesTheState(t *testing.T) {
	for _, state := range []string{"Lab iPhone is locked", "Lab iPhone is not trusted"} {
		if got := oneLineReason(fmt.Sprintf("attach: WDA failed to start: %s", ineligible(state))); got != state {
			t.Errorf("reason %q, want %q", got, state)
		}
	}
	if got := oneLineReason(ineligible("Lab iPhone has gone fishing")); !strings.HasPrefix(got, "Unable to find a destination") {
		t.Errorf("reason %q", got)
	}
	env, _, _ := newWedgeEnv(t)
	env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	env.attachUnderLease("IPHONE-1", true)
	logged := captureLog(t)
	env.s.prep.noteAttach(context.Background(), "IPHONE-1", daemon.Errorf(daemon.CodeDeviceError, "%s", ineligible("Lab iPhone is locked")))
	env.settled()
	if rec, _ := env.recOf("IPHONE-1"); rec.reason != "Lab iPhone is locked" || !strings.Contains(logged(), "fixes: Lab iPhone is locked;") {
		t.Fatalf("reason %q, log %s", rec.reason, logged())
	}
}

// An attach that works during a hold on the phone, which ends with the phone
// still in use, counts: the record it had then is ready.
func TestPreparedAnswers_WorksDuringAHold(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	env.attachUnderLease("IPHONE-1", true)
	p := env.s.prep
	p.mu.Lock()
	rec := &prepState{platform: "ios"}
	p.recs["IPHONE-1"] = rec
	p.mu.Unlock()
	p.noteAttach(context.Background(), "IPHONE-1", nil)
	p.mu.Lock()
	state := rec.state
	p.inUseLocked("IPHONE-1", rec, "the CoreDevice reset ended")
	p.mu.Unlock()
	if rec, _ := env.recOf("IPHONE-1"); state != "" || rec.state != daemon.PrepReady || rec.address == nil {
		t.Fatalf("during %q, after %+v", state, rec)
	}
}

// The sequences that a rule was missing for once, each on a hub of its own.
func TestPreparedAnswers_NamedSequences(t *testing.T) {
	for _, tc := range []struct {
		name   string
		end    answerEnd
		events []string
	}{
		{"the lease's own attach finds it locked", answerEnd{reason: endAttachFailed}, []string{"attach finds it locked"}},
		{"the lease's own attach fails after a wake did", answerEnd{reason: endAttachFailed}, []string{"wake fails"}},
		{"a destination failure forgotten while not ready", answerEnd{reason: endReleased},
			[]string{"attach fails on the destination", "not ready past a re-enumeration", "ready again"}},
		{"a record made again from a wake's failure, then a reservation", answerEnd{endExpired, true, true}, []string{"wake fails", "engine restart"}},
		{"a failure while unshared for a while, then a reservation", answerEnd{endExpired, true, true},
			[]string{"attach fails on the destination", "unshared", "shared again"}},
		{"it worked during a USB recovery", answerEnd{reason: endReleased},
			[]string{"attach fails on the destination", "attach works during a USB recovery"}},
		{"it worked while unshared", answerEnd{reason: endReleased},
			[]string{"attach fails on the destination", "unshared", "attach works", "shared again"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var seq []int
			for _, name := range tc.events {
				seq = append(seq, slices.IndexFunc(answerEvents, func(e answerEvent) bool { return e.name == name }))
			}
			if !newAnswersRun(t).play(seq, slices.Index(answerEnds, tc.end)) {
				t.Fatal("it does not apply")
			}
		})
	}
}

// A recovery that ends with no attempt made leaves the phone ready when an
// attach of it worked during the hold, in use or not; one that failed keeps
// its failure.
func TestPreparedAnswers_WorksDuringARecoveryWithoutAnAttempt(t *testing.T) {
	for name, works := range map[string]bool{"works": true, "locked": false} {
		t.Run(name, func(t *testing.T) {
			env, _, _ := newWedgeEnv(t)
			env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
			env.attachUnderLease("IPHONE-1", true)
			p := env.s.prep
			p.mu.Lock()
			ep := p.episodeLocked("IPHONE-1")
			ep.inFlight, p.recovering = true, true
			p.mu.Unlock()
			var ae *daemon.Error
			if !works {
				ae = daemon.Errorf(daemon.CodeDeviceError, "%s", ineligible("Lab iPhone is locked"))
			}
			p.noteAttach(context.Background(), "IPHONE-1", ae)
			env.settled()
			p.endWithoutAttempt("IPHONE-1", ep)
			env.settled()
			rec, _ := env.recOf("IPHONE-1")
			_, open := env.episodeOf("IPHONE-1")
			if works && (rec.state != daemon.PrepReady || rec.address == nil || open) {
				t.Fatalf("record %+v, episode %t", rec, open)
			}
			if !works && (rec.state != daemon.PrepFailed || rec.destination || rec.reason != "Lab iPhone is locked") {
				t.Fatalf("record %+v", rec)
			}
			if saved := env.savedPreps()["IPHONE-1"]; (saved.State == daemon.PrepReady) != works || saved.Destination {
				t.Fatalf("saved %+v", saved)
			}
		})
	}
}

// A lease that ends while a USB recovery holds its phone leaves the phone to
// the recovery, though its retry has come.
func TestPreparedAnswers_LeaseEndLeavesARecoveryAlone(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
	env.attachUnderLease("IPHONE-1", true)
	env.clock.advance(6 * time.Minute)
	p := env.s.prep
	hold := func() func() {
		env.s.leaseMu.Lock()
		defer env.s.leaseMu.Unlock()
		return p.teardownHold("IPHONE-1", nil, true)
	}
	p.mu.Lock()
	ep := p.episodeLocked("IPHONE-1")
	ep.inFlight = true
	p.mu.Unlock()
	if hold() != nil {
		t.Fatal("prepared under the recovery's hold")
	}
	p.mu.Lock()
	ep.inFlight, p.cd.resetting = false, true
	p.mu.Unlock()
	if hold() != nil {
		t.Fatal("prepared during a CoreDevice reset")
	}
	p.mu.Lock()
	p.cd.resetting = false
	p.mu.Unlock()
	run := hold()
	if rec, _ := env.recOf("IPHONE-1"); run == nil || rec.state != daemon.PrepPreparing {
		t.Fatalf("its retry has come: %+v", rec)
	}
	run()
	if rec, _ := env.recOf("IPHONE-1"); rec.state != daemon.PrepReady {
		t.Fatalf("prepared: %+v", rec)
	}
}

// A person's Retry of a marked device, and a reset that clears its mark, end
// its last answer's want of the reset too.
func TestPreparedAnswers_AClearedMarkIsForgotten(t *testing.T) {
	for name, clear := range map[string]func(p *preparer){
		"retry": func(p *preparer) {
			if handled, e := p.retryMark(daemon.DeviceInfo{ID: "TV-1"}, "test"); !handled || e != nil {
				panic(fmt.Sprint(handled, e))
			}
		},
		"reset": func(p *preparer) {
			p.mu.Lock()
			p.clearMarksLocked(false)
			p.mu.Unlock()
		},
		"another platform's": func(p *preparer) {
			p.mu.Lock()
			p.pruneNotAppleLocked(map[string]bool{"TV-1": true})
			p.mu.Unlock()
		},
	} {
		t.Run(name, func(t *testing.T) {
			env, _, _ := newWedgeEnv(t)
			env.s.prep.noteAttach(context.Background(), "TV-1", daemon.Errorf(daemon.CodeDeviceError, "%s", realDest))
			env.settled()
			if saved := env.savedPreps()["TV-1"]; !saved.Destination {
				t.Fatalf("saved %+v", saved)
			}
			clear(env.s.prep)
			env.settled()
			saved := env.savedPreps()["TV-1"]
			if want := map[bool]string{true: daemon.PrepFailed, false: ""}[name == "reset"]; saved.Destination || saved.State != want {
				t.Fatalf("saved %+v", saved)
			}
		})
	}
}

// A due wake cut at its limit leaves the record as it was, also after a wake
// that failed: a wake never makes an idle iPhone failed.
func TestPreparedAnswers_ACutWakeChangesNothing(t *testing.T) {
	env, _, _ := newWedgeEnv(t)
	env.setIOS(func(context.Context, string, func()) (map[string]any, error) { return nil, errors.New(realDest) })
	p := env.s.prep
	p.queueWake("IPHONE-1", "test")
	env.settled()
	p.mu.Lock()
	rec := p.recs["IPHONE-1"]
	p.mu.Unlock()
	env.clock.advance(p.stale + time.Minute)
	prev := wakeHoldMax
	wakeHoldMax = 30 * time.Millisecond
	t.Cleanup(func() { wakeHoldMax = prev })
	env.hangs()
	p.queueWake("IPHONE-1", "test")
	env.settled()
	now, _ := env.recOf("IPHONE-1")
	if now.state != daemon.PrepReady || now.address == nil || now.probing || now.running {
		t.Fatalf("record %+v", now)
	}
	p.mu.Lock()
	due, last := p.dueLocked(rec, p.now()), p.last["IPHONE-1"]
	p.mu.Unlock()
	if !due || last.State != daemon.PrepFailed || !last.Destination {
		t.Fatalf("due %t, last answer %+v", due, last)
	}
}

// A due CoreDevice reset that waited only for a lease runs as the lease ends,
// before the phone's retry; one that another device's lease keeps waiting
// does not hold the retry.
func TestPreparedAnswers_ADueResetRunsBeforeTheRetry(t *testing.T) {
	for name, other := range map[string]bool{"alone": false, "another device leased": true} {
		t.Run(name, func(t *testing.T) {
			env, _, r := newWedgeEnv(t)
			p := env.s.prep
			p.mu.Lock()
			p.episodeLocked("IPHONE-1").attempts = usbAttemptsMax
			p.mu.Unlock()
			l := env.lease(env.local, daemon.LeaseRequest{Device: "IPHONE-1", TTLSec: 3600})
			if other {
				env.lease(env.local, daemon.LeaseRequest{Device: "TV-1", TTLSec: 3600})
			}
			env.attachUnderLease("IPHONE-1", true)
			env.clock.advance(6 * time.Minute)
			env.tickSettled()
			if by := env.cd().blockedBy; !slices.Contains(by, "IPHONE-1") {
				t.Fatalf("blocked by %v", by)
			}
			sessions := env.sessions.Load()
			if _, err := env.local.ReleaseLease(context.Background(), l.Lease.ID); err != nil {
				t.Fatal(err)
			}
			env.tornDown()
			if ran := env.sessions.Load() != sessions; ran != other {
				t.Fatalf("prepared at the lease's end: %t, want %t", ran, other)
			}
			env.tickSettled()
			want := int32(1)
			if other {
				want = 0
			}
			if n := r.n.Load(); int32(n) != want {
				t.Fatalf("%d resets, want %d", n, want)
			}
			if d := env.device("IPHONE-1"); d.Prep.State != daemon.PrepReady {
				t.Fatalf("%+v", d.Prep)
			}
		})
	}
}

// A read cut at its limit does not say that a phone whose failure was
// forgotten works.
func TestPreparedAnswers_ACutReadIsNoAnswer(t *testing.T) {
	a := newAnswersRun(t)
	a.begin()
	a.attach(realDest)
	a.share(false)
	a.share(true)
	prev := probeHoldMax
	probeHoldMax = 30 * time.Millisecond
	t.Cleanup(func() { probeHoldMax = prev })
	a.hangs()
	a.end(endReleased)
	rec, _ := a.recOf(answersID)
	if saved := a.savedPreps()[answersID]; rec.state != daemon.PrepFailed || rec.reason == "" || rec.destination || saved.State != daemon.PrepFailed ||
		a.s.prepRefusal(answersID) == nil {
		t.Fatalf("record %+v, saved %+v", rec, saved)
	}
}

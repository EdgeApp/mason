package hubd

// A phone that is attached and does not answer.
//
// An iPhone is listed so (its lockdown refuses the connection), and an Android
// phone that adb lists as offline. Another Android phone is listed as one that
// works while its shell hangs, so each idle one is asked for a sign of life
// every answerEvery, outside the listings, the locks and the preparation lane.
//
// Each spell of it is a silence. Once it has lasted, the phone counts as
// unreachable: its record is failed, at step connection with the error, and
// stays while the silence does. Nothing prepares it by the clock, since
// nothing would answer; an iPhone is re-enumerated on USB (considerRecovery),
// an Android phone's adb connection is made anew once, and then Mason may
// restart it (restart_auto.go). It is no part of a CoreDevice wedge. The record
// is no answer of the phone's (prepare_state.go): its last one is kept.
//
// The silence ends when the phone is listed as working (an iPhone), when its
// shell works (an Android phone), when it is listed with another fault, and
// when it was gone for usbAbsentAfterRecovery. One that an attach worked in is
// left alone until then: the phone half works.

import (
	"context"
	"os"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/phonerestart"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

const (
	// silentTimes is how often in a row a phone is found silent before it
	// counts as unreachable, over silentListed in the listings or silentShell
	// by its shell.
	silentTimes  = 3
	silentListed = 2 * time.Minute
	silentShell  = 5 * time.Minute
	// answerEvery is how often an idle Android phone is asked for a sign of
	// life, and answersAtOnce how many are at a time.
	answerEvery   = 150 * time.Second
	answersAtOnce = 4
)

// recoveryScaleEnv divides the waits of this file and of restart_auto.go, for
// end-to-end tests alone.
const recoveryScaleEnv = "MAESTRO_D_TEST_RECOVERY_SCALE"

// recoveryScale is recoveryScaleEnv's number; 1 without one.
func recoveryScale() time.Duration {
	n, err := strconv.Atoi(os.Getenv(recoveryScaleEnv))
	if err != nil || n < 1 {
		return 1
	}
	logger.Warn("prepare: %s=%d shortens the recovery of phones that do not answer; it is for tests", recoveryScaleEnv, n)
	return time.Duration(n)
}

// silence is a spell in which a phone does not answer. Under preparer.mu.
type silence struct {
	platform string
	// shell is that its shell does not answer though adb lists it as one
	// that works; else the listings say it.
	shell bool
	since time.Time // when it was first found silent
	times int       // how often in a row since
	// at is when it came to count as unreachable; zero before.
	at time.Time
	// worked is that an attach worked since: the phone is left alone.
	worked bool
	// reconnected is that an Android phone's adb connection was made anew.
	reconnected bool
	// absentSince is when a complete listing first lacked it.
	absentSince time.Time
}

// unreachableLocked reports whether phone id counts as unreachable. The caller
// holds p.mu.
func (p *preparer) unreachableLocked(id string) bool {
	s := p.silent[id]
	return s != nil && !s.at.IsZero()
}

// unreachable is unreachableLocked, taking p.mu.
func (p *preparer) unreachable(id string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.unreachableLocked(id)
}

// silentLocked notes that phone id was found silent at now, by its shell or by
// a listing, for reason, and makes its record once it counts as unreachable. A
// run on the phone goes first. The caller holds p.mu.
func (p *preparer) silentLocked(id, platform string, shell bool, reason string, now time.Time) {
	s := p.silent[id]
	if s == nil || s.at.IsZero() && !s.worked && s.shell != shell {
		s = &silence{platform: platform, since: now}
		p.silent[id] = s
	}
	s.shell, s.absentSince = shell, time.Time{}
	if s.worked {
		return
	}
	s.times++
	long := silentListed
	if shell {
		long = silentShell
	}
	if s.at.IsZero() && (s.times < silentTimes || now.Sub(s.since) < long/p.scale) {
		return
	}
	rec := p.recs[id]
	switch {
	case p.usbHeldLocked(id) || rec != nil && (rec.running || rec.probing):
		return
	case rec == nil:
		rec = &prepState{platform: platform}
		p.recs[id] = rec
	case !s.at.IsZero() && rec.state == daemon.PrepFailed:
		if rec.step == daemon.PrepStepConnection {
			rec.reason = reason
		}
		return
	}
	if s.at.IsZero() {
		s.at = now
	}
	p.failPhoneLocked(id, rec, daemon.PrepStepConnection, reason, now)
	p.cdRefreshLocked(now)
}

// answersLocked ends phone id's silence: it answers. It reports whether the
// phone had counted as unreachable. The caller holds p.mu.
func (p *preparer) answersLocked(id string) bool {
	was := p.unreachableLocked(id)
	delete(p.silent, id)
	return was
}

// reachedLocked is answersLocked for an Android phone whose adb shell has just
// worked for something else, which counts as its next sign of life. The caller
// holds p.mu.
func (p *preparer) reachedLocked(id string) {
	p.answersLocked(id)
	p.reached[id] = true
}

// attachedLocked follows an attach of phone id that worked. The caller holds
// p.mu.
func (p *preparer) attachedLocked(id string) {
	if s := p.silent[id]; s != nil && s.platform == "ios" {
		s.worked, s.at = true, time.Time{}
		return
	}
	if rec := p.recs[id]; p.answersLocked(id) && rec != nil && !rec.running && !rec.probing {
		p.inUseLocked(id, rec, "an attach of it worked")
	}
}

// followSilence follows shared phone d as a complete listing shows it, and
// reports whether its record stays though it is not listed as working.
func (p *preparer) followSilence(d daemon.DeviceInfo) (stays bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if d.Fault == phonestate.FaultUnreachable && !d.Ready {
		p.silentLocked(d.ID, d.Platform, false, d.State, p.now())
		return p.unreachableLocked(d.ID)
	}
	p.answersLocked(d.ID)
	// A phone that waits for somebody to trust the computer, say, is no
	// longer one that does not answer.
	if p.s.restarts.edit(d.ID, func(f *phoneFacts) {
		if f.NeedsHand.Reason == daemon.NeedsUnreachable {
			f.NeedsHand = daemon.NeedsHand{}
		}
	}) {
		p.s.saveFacts()
	}
	return false
}

// listedAgain follows phone d, listed as working. One that the listings had
// said is silent is prepared, or is its user's again. An Android phone stays
// unreachable until its shell works.
func (p *preparer) listedAgain(d daemon.DeviceInfo) {
	p.mu.Lock()
	sil := p.silent[d.ID]
	p.mu.Unlock()
	if sil == nil {
		return
	}
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	idle := s.idleLocked(d.ID)
	p.mu.Lock()
	defer p.mu.Unlock()
	sil = p.silent[d.ID]
	if sil == nil {
		return
	}
	sil.absentSince = time.Time{}
	if sil.shell {
		return
	}
	if d.Platform == "android" && !sil.at.IsZero() && idle {
		sil.shell = true
	} else {
		p.answersLocked(d.ID)
	}
	p.prepareAnsweringLocked(d.ID, idle, "it is listed as working again")
}

// prepareAnsweringLocked prepares phone id, unreachable until now, when it is
// idle; else it is its user's again. A phone with no record is left to appear.
// The caller holds s.leaseMu and p.mu.
func (p *preparer) prepareAnsweringLocked(id string, idle bool, why string) {
	rec := p.recs[id]
	if rec == nil || rec.state != daemon.PrepFailed || rec.running || rec.probing || p.holds.of(id) != nil || p.usbHeldLocked(id) ||
		rec.platform == "ios" && p.cd.resetting || p.ctx.Err() != nil {
		return
	}
	if !idle {
		p.inUseLocked(id, rec, why)
		return
	}
	logger.Info("prepare %s: %s; preparing it", id, why)
	p.startLocked(id, rec, false)
}

// followAbsentSilences ends the silences of the phones that the complete
// listing listed has lacked for usbAbsentAfterRecovery.
func (p *preparer) followAbsentSilences(listed map[string]bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now()
	for id, s := range p.silent {
		switch {
		case listed[id]:
		case s.absentSince.IsZero():
			s.absentSince = now
		case now.Sub(s.absentSince) > usbAbsentAfterRecovery:
			delete(p.silent, id)
		}
	}
}

// watchAnswers asks the idle Android phones for a sign of life, until ctx ends.
func (p *preparer) watchAnswers(ctx context.Context) {
	every := answerEvery / p.scale
	for next := time.Now().Add(every); phonerestart.Sleep(ctx, time.Until(next)) == nil && p.ctx.Err() == nil; {
		next = time.Now().Add(every)
		p.askAnswers()
	}
}

// askAnswers asks each idle Android phone that adb lists as working, and that
// nothing has reached since the last round, for a sign of life.
func (p *preparer) askAnswers() {
	p.runs.add()
	defer p.runs.done()
	p.mu.Lock()
	var ids []string
	for id, rec := range p.recs {
		s := p.silent[id]
		if rec.platform == "android" && !p.reached[id] && (s == nil || s.shell) {
			ids = append(ids, id)
		}
	}
	clear(p.reached)
	p.mu.Unlock()
	slices.Sort(ids)
	now := p.now()
	slots := make(chan struct{}, answersAtOnce)
	var asked sync.WaitGroup
	for _, id := range ids {
		slots <- struct{}{}
		if !p.askable(id) {
			<-slots
			continue
		}
		asked.Add(1)
		go func() {
			defer func() { <-slots; asked.Done() }()
			p.answered(id, p.phones.Answers(p.ctx, id), now)
		}()
	}
	asked.Wait()
}

// askable reports whether phone id has a record that nothing runs on, and
// nobody has it.
func (p *preparer) askable(id string) bool {
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	idle := s.idleLocked(id)
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs[id]
	return idle && rec != nil && !rec.running && !rec.probing && p.ctx.Err() == nil
}

// answered follows Android phone id, asked for a sign of life in the round that
// began at now, which failed with err, or came. What took the phone meanwhile
// has its own answer.
func (p *preparer) answered(id string, err error, now time.Time) {
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	idle := s.idleLocked(id)
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs[id]
	if !idle || rec == nil || rec.running || rec.probing || p.reached[id] || p.ctx.Err() != nil {
		return
	}
	if err != nil {
		p.silentLocked(id, rec.platform, true, "adb: "+oneLineReason(err.Error()), now)
		return
	}
	if p.answersLocked(id) {
		p.prepareAnsweringLocked(id, idle, "its adb shell works again")
	}
}

// reconnect makes Android phone id's adb connection anew. It was counted in
// p.runs.
func (p *preparer) reconnect(id string) {
	defer p.runs.done()
	if err := p.phones.Reconnect(p.ctx, id); err != nil {
		logger.Warn("prepare %s: adb reconnect failed: %v", id, err)
	}
}

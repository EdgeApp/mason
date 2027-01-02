package hubd

// When Mason restarts a phone by itself: last, and seldom.
//
// A phone that failed has gentler recoveries first. An iPhone is re-enumerated
// on USB three times, then its machine's CoreDevice is reset, and its restart
// comes once a preparation has failed on its destination after that; an
// unreachable one is not prepared and wants no reset, so its comes once it
// stays silent after the third. An Android phone's adb connection is made anew
// once. restartNextLocked says where a step cannot come.
//
// A phone is restarted only while it is shared and idle, with no reservation
// near, one at a time on this computer, and never one by one where several
// fail together: that points to the computer. And only when nobody is needed
// afterwards: its last reading, with no use since, says that it has no
// passcode. Otherwise, with autoRestart off, or with its tries spent, its
// listing says that it needs a hand (restartBarLocked).
//
// The tries of an episode are counted in restarts.json, so an engine restart
// starts nothing over. The episode ends once the phone was ready for
// restartEpisodeEnd without a break.

import (
	"sort"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/audit"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
)

const (
	// restartEpisodeEnd is how long a phone is ready before its tries are
	// forgotten: one that fails again sooner was not healed.
	restartEpisodeEnd = time.Hour
	// androidRestartAfter is how long an Android phone is unreachable before
	// it is restarted.
	androidRestartAfter = 10 * time.Minute
	// replugSettle is how long after its last USB re-enumeration an
	// unreachable iPhone has to answer.
	replugSettle = 2 * time.Minute
	// unpluggableAfter and unpluggableFailures are how long, and in how many
	// preparations, an iPhone fails before its restart on a computer that
	// cannot re-enumerate.
	unpluggableAfter    = 30 * time.Minute
	unpluggableFailures = 3
)

// restartGaps are the least times between one of Mason's restarts of a phone
// and the next. A second try the same day covers a passing fault; what three
// did not heal is not the phone's software.
var restartGaps = []time.Duration{6 * time.Hour, 24 * time.Hour}

// restartsMax is how many restarts Mason makes in an episode.
var restartsMax = len(restartGaps) + 1

// masonItself is the principal of Mason's own restarts in the command log.
const masonItself = "mason"

// handMessage is what the listing says of a phone that Mason does not restart.
func handMessage(why string) string {
	return "it does not answer, and Mason does not restart it by itself (" + why + ")"
}

// unreachedMessage is what it says of a phone that no command could restart.
const unreachedMessage = "no restart command reaches it; force-restart it by hand"

// restartNextLocked reports whether every gentler recovery of phone id, with
// record rec, was tried, so that a restart is next. The caller holds p.mu.
func (p *preparer) restartNextLocked(id string, rec *prepState, now time.Time) bool {
	if rec == nil || rec.state != daemon.PrepFailed || rec.running || rec.probing || p.holds.of(id) != nil || p.usbHeldLocked(id) {
		return false
	}
	if rec.unheard > 0 {
		return false // a session that was cut may still say that the phone works
	}
	s := p.silent[id]
	unreachable := p.unreachableLocked(id)
	if rec.platform == "android" {
		return unreachable && s.reconnected && now.Sub(s.at) >= androidRestartAfter/p.scale && !p.androidsDownLocked()
	}
	ep := p.episodes[id]
	if ep == nil {
		return false
	}
	if unreachable {
		switch {
		case ep.stopped:
			return now.Sub(s.at) >= unpluggableAfter
		case ep.notUSB:
			return true // no re-enumeration reaches it
		}
		return ep.attempts > usbAttemptsMax || ep.attempts == usbAttemptsMax && now.Sub(ep.lastAttempt) >= replugSettle
	}
	switch {
	case !rec.destination || p.cd.wedge != nil || p.cdHoldsLocked(id, now):
		return false
	case ep.stopped:
		return rec.destFails >= unpluggableFailures && now.Sub(rec.destSince) >= unpluggableAfter
	}
	// The reset may be wanted again: that alone keeps nothing waiting.
	return (ep.attempts >= usbAttemptsMax || ep.notUSB) && ep.failedAfterReset
}

// androidsDownLocked reports whether so many of this computer's Android phones
// are unreachable together, by the measure of a CoreDevice wedge, that its adb
// or USB is at fault. The caller holds p.mu.
func (p *preparer) androidsDownLocked() bool {
	all, down := map[string]bool{}, 0
	for id, rec := range p.recs {
		if rec.platform == "android" {
			all[id] = true
		}
	}
	for id, s := range p.silent {
		if s.platform == "android" && !s.at.IsZero() {
			all[id] = true
			down++
		}
	}
	return down >= wedgeThreshold(len(all))
}

// restartBarLocked is why Mason may not restart phone id by itself, until
// somebody does something about it; "" when it may. The caller holds p.mu.
func (p *preparer) restartBarLocked(id string) string {
	facts := p.s.restarts.of(id)
	code := facts.passcode()
	if facts.UsedSince && code == phonestate.PasscodeNone {
		code = phonestate.PasscodeUnknown // who used it may have set one
	}
	switch {
	case p.s.DeviceConfig().Devices[id].NoAutoRestart:
		return "automatic restarts are off for it"
	case code == phonestate.PasscodeSet:
		return "it has a passcode"
	case code != phonestate.PasscodeNone || facts.ReadLocked:
		return "it may have a passcode"
	case facts.Restart.Count >= restartsMax:
		return "three restarts did not help"
	}
	return ""
}

// nextTry is when Mason may restart the phone again, by its tries so far; zero
// for at once.
func (p *preparer) nextTry(e restartEpisode) time.Time {
	if e.Count < 1 || e.Count > len(restartGaps) {
		return time.Time{}
	}
	return e.TriedAt.Add(restartGaps[e.Count-1] / p.scale)
}

// nextRestartLocked is nextTry for phone id's listing, when Mason is to make
// that restart; zero else. The caller holds p.mu.
func (p *preparer) nextRestartLocked(id string, e restartEpisode) time.Time {
	next := p.nextTry(e)
	if next.IsZero() || !p.restartNextLocked(id, p.recs[id], p.now()) || p.restartBarLocked(id) != "" {
		return time.Time{}
	}
	return next
}

// handLocked has phone id's listing say that it needs a hand, as Mason may not
// restart it (bar), or no longer. What its last restart left for a person
// stands. It reports whether that is new. The caller holds p.mu.
func (p *preparer) handLocked(id, bar string, now time.Time) bool {
	return p.s.restarts.edit(id, func(f *phoneFacts) {
		ours := f.NeedsHand.Reason == daemon.NeedsUnreachable && f.NeedsHand.Message != unreachedMessage
		switch {
		case f.NeedsHand != daemon.NeedsHand{} && !ours:
		case bar == "":
			f.NeedsHand = daemon.NeedsHand{}
		case ours:
			f.NeedsHand.Message = handMessage(bar)
		default:
			f.NeedsHand = daemon.NeedsHand{Reason: daemon.NeedsUnreachable, Message: handMessage(bar), Since: rfc3339(now)}
			logger.Warn("prepare %s: it needs a hand: %s", id, f.NeedsHand.Message)
		}
	})
}

// considerRestart runs after a complete listing devs: of the phones whose next
// step is a restart it notes those that need a hand, and restarts the one that
// has failed longest of the others. It also makes the adb connection of each
// Android phone that has become unreachable anew.
func (p *preparer) considerRestart(devs []daemon.DeviceInfo) {
	byID := map[string]daemon.DeviceInfo{}
	for _, d := range devs {
		byID[d.ID] = d
	}
	now := p.now()
	var due, silent []daemon.DeviceInfo
	failed := map[string]time.Time{}
	changed := false
	p.mu.Lock()
	for id, rec := range p.recs {
		d, listed := byID[id]
		if !listed || p.holds.of(id) != nil || rec.running || rec.probing || p.usbHeldLocked(id) {
			continue
		}
		if s := p.silent[id]; rec.platform == "android" && p.unreachableLocked(id) && !s.reconnected {
			silent = append(silent, d)
		}
		next, bar := p.restartNextLocked(id, rec, now), ""
		if next {
			bar = p.restartBarLocked(id)
		}
		changed = p.handLocked(id, bar, now) || changed
		if next && bar == "" && !now.Before(p.nextTry(p.s.restarts.of(id).Restart)) {
			due = append(due, d)
			failed[id] = rec.since
		}
	}
	p.mu.Unlock()
	if changed {
		p.s.saveFacts()
	}
	for _, d := range silent {
		p.startReconnect(d.ID)
	}
	sort.Slice(due, func(i, j int) bool {
		a, b := failed[due[i].ID], failed[due[j].ID]
		if !a.Equal(b) {
			return a.Before(b)
		}
		return due[i].ID < due[j].ID
	})
	for _, d := range due {
		if d.Platform == "ios" && p.keptCapture(d.ID) {
			p.logKeptCapture(d.ID)
			continue
		}
		if p.restartItself(d) {
			return
		}
	}
}

// logKeptCapture logs, once in its episode, that iPhone id is left alone as a
// restart would end the screen capture that is kept running for it.
func (p *preparer) logKeptCapture(id string) {
	p.mu.Lock()
	ep := p.episodeLocked(id)
	first := !ep.keptRestartLogged
	ep.keptRestartLogged = true
	p.mu.Unlock()
	if first {
		logger.Info("restart %s: not restarted: a screen capture is kept running for it", id)
	}
}

// startReconnect makes Android phone id's adb connection anew, when nobody has
// the phone.
func (p *preparer) startReconnect(id string) {
	if !p.askable(id) {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	s := p.silent[id]
	if s == nil || s.at.IsZero() || s.reconnected {
		return
	}
	s.reconnected = true
	logger.Info("prepare %s: it does not answer; its adb connection is made anew", id)
	p.runs.add()
	go p.reconnect(id)
}

// restartItself restarts phone d for Mason, unless what made that due has
// changed, or it must wait; false then.
func (p *preparer) restartItself(d daemon.DeviceInfo) bool {
	s, id := p.s, d.ID
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	if s.reservedWithin(id, p.now(), restartReservationLead) != nil || !s.sharedInfo(d) {
		return false
	}
	ask := restartAsk{d: d, by: daemon.RestartByMason, origin: audit.Origin{Principal: masonItself}, args: map[string]any{"allowPasscode": false}}
	ask.still = func() bool {
		rec, now := p.recs[id], p.now()
		return !p.recovering && !p.cd.resetting && !p.holds.mason() && p.restartNextLocked(id, rec, now) && p.restartBarLocked(id) == "" &&
			!now.Before(p.nextTry(s.restarts.of(id).Restart))
	}
	p.mu.Lock()
	ask.why = "the phone failed, and its other recoveries did not help"
	if rec := p.recs[id]; rec != nil {
		ask.why += ": " + rec.reason
	}
	p.mu.Unlock()
	h, e := p.takeRestartLocked(ask, false)
	if e != nil {
		return false
	}
	closed := make(chan struct{})
	close(closed) // nobody has a session on it
	go p.runRestart(h, closed, make(chan struct{}))
	return true
}

// mason reports whether a restart that Mason makes by itself runs.
func (h *restartHolds) mason() bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, hold := range h.byID {
		if hold.by == daemon.RestartByMason {
			return true
		}
	}
	return false
}

package hubd

// prepare_wedge.go: noticing that the machine's CoreDevice layer is
// wedged, so the CoreDevice reset (prepare_coredevice.go) runs without
// waiting for one iPhone's three USB recovery attempts, and taking a device
// whose attach failed on its destination out of the pool.
//
// What a session says. Each preparation, address read, wake and attach of an
// Apple device ends in one of four ways:
//   - it worked: WebDriverAgent answered (noteSuccessLocked);
//   - it failed on its destination (destinationFailure): the device's
//     failure is noted with its time (noteDestFailLocked);
//   - it failed for a reason a restart cannot fix (locked, untrusted,
//     Developer Mode off): whichever of the four gave that answer, all that
//     an earlier destination failure left ends (restartCannotFixLocked): the
//     noted failure, the episode's want, the record's destination and the
//     mark. A preparation or read that fails for any other reason (signing,
//     WebDriverAgent's start budget) counts as one: it decides the record,
//     whose own retry follows. A wake's other failure leaves all of these,
//     and no wake fails the record, unless its session has still not ended
//     lateMax after its limit (late);
//   - it says nothing of the device: it was cut at its time limit (what it
//     says once it ends counts as above: late), its client went, or, with no
//     team to sign WebDriverAgent, none ran
//     (readResult.untested); or an attach failed for a reason that names no
//     state of the device (its caller's signing, an app, a start budget).
//     The noted failure, the wedge, the episode and the want stay as they
//     were, though the record may be ready again, or, when the driver did not
//     start, failed until the hub has prepared the phone
//     (attachStartFailedLocked).
//
// The first three are answers. Each device's last one outlives its record
// (prepare_state.go), whose two rules decide whether the phone may be leased.
//
// The wedge. When at least wedgeThreshold of the machine's Apple devices
// (half of them, rounded up, and never fewer than 2) have failed on their
// destination within wedgeWindow, the machine is wedged: the reset is wanted
// at once for those devices (the wedge's members) and the machine drains as
// soon as the reset is due. The machine's devices are the shared ones listed
// ready, and any with a preparation record, a noted failure or a mark: one
// that is off, not paired or not shared is not in use, cannot fail, and does
// not raise the threshold (appleCountLocked). The threshold is checked after
// each noted failure and on each complete listing (considerRecovery), which
// may find fewer devices in use. A device that fails on its destination
// while the wedge is latched joins it.
//
// A member leaves the wedge, and its failure is forgotten, when it works,
// when it fails for a reason a restart cannot fix, when it is no longer
// shared, when it is listed not ready for longer than a re-enumeration takes
// (a person must see to it), when a listing shows it as something other than
// an Apple device, or, once a reset has run, when nothing tests it after the
// reset (it has no preparation record, or the hub has no team). The wedge
// ends once fewer than the threshold of its members remain. What the wedge
// holds, and until when, is cdHoldsLocked's (prepare_coredevice.go).
//
// An attach (a lease's, or the attach route's) that fails on its
// destination counts the same (noteAttach). It also takes the device out
// of the pool until the reset: an iPhone with a preparation record has the
// record failed on its destination, as a preparation would, but keeps its
// last known address, which its lease may be forwarding to; an Apple
// device with no record (an Apple TV) is marked (attachMark). An attach that
// works makes the device ready, whatever had failed (attachWorkedLocked). One
// that finds the phone locked, say, or whose driver does not start, fails a
// ready record, not on its destination, and the phone is prepared as its lease
// ends, before it is leased again (attachCannotWorkLocked,
// attachStartFailedLocked). A device that is not shared is neither noted nor
// marked, and unsharing one forgets both.
//
// A mark wants the reset, lists the device failed and refuses its leases
// DEVICE_ERROR. While a lease holds the device, marked or its record failed,
// another caller is refused as for any leased device, with the holder; a
// reservation that has not started hides neither (prepOrHolderRefusal).
// There is one mark per device: a further failure updates its reason and
// keeps when it began and whether it has drained the machine.
// Its want pauses while the device is listed not ready for longer than a
// re-enumeration takes, until it is listed ready or fails again. The reset,
// an attach of it that works or that fails for a reason a restart cannot
// fix, a manager's Retry (retryMark), its being unshared, or a listing that
// shows it as another kind clears it. An iPhone marked while its record was
// dropped loses the mark to the record it gets when it is listed ready again:
// one that starts from its last answer, the failure, while it is in use
// (inUseLocked), else its preparation's result (apply).
//
// Nothing on the attach path lists devices: the device is known as an
// Apple device, and as shared or not, from memory (appleLocked, unshared).

import (
	"context"
	"slices"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// wedgeWindow is how close together the destination failures that latch
// the wedge must be.
const wedgeWindow = 10 * time.Minute

// wedgeThreshold is how many of a machine's n Apple devices must fail on
// their destination within wedgeWindow for the machine to be wedged: half
// of them, rounded up, and never fewer than 2.
func wedgeThreshold(n int) int {
	return max(2, (n+1)/2)
}

// notReadySpell is one destination-failed device's spell of being listed
// not ready: when it began, and whether its USB recovery was in flight
// then (spellEnd).
type notReadySpell struct {
	since      time.Time
	inRecovery bool
}

// noteDestFailLocked records a destination failure of device id at now,
// when it is an Apple device of the machine, joins it to a latched wedge
// and latches one when enough devices have failed. The caller holds p.mu
// and refreshes the reset's state.
func (p *preparer) noteDestFailLocked(id string, now time.Time) {
	if !p.appleLocked(id) {
		return
	}
	if p.cd.destFails == nil {
		p.cd.destFails = map[string]time.Time{}
	}
	p.cd.destFails[id] = now
	if p.cd.wedge != nil && !slices.Contains(p.cd.wedge, id) {
		p.cd.wedge = append(p.cd.wedge, id)
		slices.Sort(p.cd.wedge)
		logger.Warn("prepare %s: failed on its destination while this machine's CoreDevice looks wedged; it waits for the CoreDevice reset with %s",
			id, strings.Join(p.cd.wedge, ", "))
		return
	}
	p.wedgeCheckLocked(now)
}

// wedgeCheckLocked latches the wedge when none is latched and at least
// wedgeThreshold of the machine's Apple devices have failed on their
// destination within wedgeWindow of now. The caller holds p.mu.
func (p *preparer) wedgeCheckLocked(now time.Time) {
	if p.cd.wedge != nil {
		return
	}
	var recent []string
	for id, at := range p.cd.destFails {
		if at.After(now.Add(-wedgeWindow)) {
			recent = append(recent, id)
		}
	}
	if len(recent) < wedgeThreshold(p.appleCountLocked()) {
		return
	}
	slices.Sort(recent)
	p.cd.wedge = recent
	logger.Warn("prepare: this machine's CoreDevice looks wedged: %s failed on their destination within %s; a CoreDevice reset is wanted now, and the machine drains once it is due",
		strings.Join(recent, ", "), wedgeWindow)
}

// noteSuccessLocked follows device id working (WebDriverAgent answered on
// it): its destination failure is forgotten, and no reset is left that has
// not healed it (cdState.unhealed). It reports whether anything changed. The
// caller holds p.mu and refreshes the reset's state.
func (p *preparer) noteSuccessLocked(id string) bool {
	_, unhealed := p.cd.unhealed[id]
	delete(p.cd.unhealed, id)
	return p.forgetDestFailLocked(id) || unhealed
}

// forgetDestFailLocked forgets id's destination failure: it works, or
// failed for a reason a restart cannot fix, or the reset is no longer
// for it. It leaves the wedge, which ends when fewer than the threshold of
// its members remain. It reports whether anything changed. The caller
// holds p.mu and refreshes the reset's state.
func (p *preparer) forgetDestFailLocked(id string) bool {
	_, failed := p.cd.destFails[id]
	delete(p.cd.destFails, id)
	delete(p.cd.destNotReady, id)
	i := slices.Index(p.cd.wedge, id)
	if i < 0 {
		return failed
	}
	p.cd.wedge = slices.Delete(p.cd.wedge, i, i+1)
	p.wedgeHoldsLocked()
	return true
}

// restartCannotFixLocked ends all that an earlier destination failure of
// Apple device id left, once an attach, a wake or a preparation of it answers
// reason, which neither a USB re-enumeration nor a CoreDevice reset fixes: a
// person must see to it. Its noted failure and its episode's want of the
// reset end, its mark is cleared (such an answer alone marks nothing), and a
// record failed on its destination stays failed, for reason, with the
// 5-minute retry and no USB recovery. A record that something runs on is
// left to that run. It reports whether anything changed. The caller holds
// p.mu and refreshes the reset's state.
func (p *preparer) restartCannotFixLocked(id, reason string, now time.Time) bool {
	changed := p.forgetDestFailLocked(id)
	if ep := p.episodes[id]; ep != nil && ep.wantsReset {
		ep.wantsReset = false
		changed = true
	}
	if m := p.cd.marks[id]; m != nil {
		if m.drained {
			p.unhealedLocked(id).drained = true // for its next mark
		}
		delete(p.cd.marks, id)
		changed = true
		logger.Info("prepare %s: its attach mark is cleared, since no CoreDevice reset fixes its failure: %s", id, reason)
	}
	rec := p.recs[id]
	if rec != nil && rec.state == daemon.PrepFailed && rec.destination && !rec.running && !rec.probing {
		rec.destination, rec.reason, rec.retryAt = false, reason, p.failedRetryLocked(id, now, false)
		changed = true
		logger.Info("prepare %s: still failed, for a reason neither a USB re-enumeration nor a CoreDevice reset fixes: %s; retried at %s",
			id, reason, rec.retryAt.UTC().Format(time.RFC3339))
		p.answerLocked(id, rec)
		p.persistLater()
	}
	return changed
}

// wedgeHoldsLocked ends a latched wedge whose members are fewer than the
// threshold. The caller holds p.mu.
func (p *preparer) wedgeHoldsLocked() {
	if p.cd.wedge == nil {
		return
	}
	if n := wedgeThreshold(p.appleCountLocked()); len(p.cd.wedge) < n {
		left := "none"
		if len(p.cd.wedge) > 0 {
			left = strings.Join(p.cd.wedge, ", ")
		}
		logger.Info("prepare: this machine's CoreDevice no longer looks wedged: %d of its Apple devices still fail on their destination (%s), fewer than %d",
			len(p.cd.wedge), left, n)
		p.cd.wedge = nil
	}
}

// wedgeMemberLocked reports whether id is a member of a latched wedge. The
// caller holds p.mu.
func (p *preparer) wedgeMemberLocked(id string) bool {
	return slices.Contains(p.cd.wedge, id)
}

// followDestNotReadyLocked follows, on a complete listing (listed, ready) at
// now, the spell of being listed not ready of each device that is marked, or
// whose destination failure is noted or its last answer: one that outlasts a
// re-enumeration (spellEnd), with no USB recovery of it in flight, forgets its
// failure and pauses its mark's want (attachMark.away), as
// followNotReadyLocked ends an episode's want. A device listed ready, or not
// listed, has no spell; one listed ready wants the reset for its mark again.
// The caller holds p.mu and refreshes the reset's state.
func (p *preparer) followDestNotReadyLocked(listed, ready map[string]bool, now time.Time) {
	ids := map[string]bool{}
	for id := range p.cd.destFails {
		ids[id] = true
	}
	for id, last := range p.last {
		if last.Destination {
			ids[id] = true
		}
	}
	for id, m := range p.cd.marks {
		if ready[id] {
			m.away = false
		}
		if !m.away {
			ids[id] = true
		}
	}
	for id := range p.cd.destNotReady {
		if !ids[id] {
			delete(p.cd.destNotReady, id) // its mark went, with no failure noted
		}
	}
	for id := range ids {
		if !listed[id] || ready[id] {
			delete(p.cd.destNotReady, id)
			continue
		}
		ep := p.episodes[id]
		inFlight := ep != nil && ep.inFlight
		spell, ok := p.cd.destNotReady[id]
		switch {
		case !ok:
			if p.cd.destNotReady == nil {
				p.cd.destNotReady = map[string]notReadySpell{}
			}
			p.cd.destNotReady[id] = notReadySpell{since: now, inRecovery: inFlight}
		case !inFlight && now.Sub(spell.since) > spellEnd(spell.inRecovery):
			logger.Info("prepare %s: listed not ready since %s (off, not trusted, or locked since a reboot); its destination failure no longer counts toward a CoreDevice reset, until it fails on its destination again",
				id, spell.since.UTC().Format(time.RFC3339))
			p.forgetDestFailLocked(id)
			p.forgetDestinationLocked(id)
			if m := p.cd.marks[id]; m != nil {
				m.away = true
			}
		}
	}
}

// appleCountLocked is how many Apple devices the machine has, as the
// wedge's threshold counts them: the shared ones the latest complete listing
// listed ready, every iPhone with a record that answers, and every device whose
// destination failure is noted or that carries a mark, listed or not. Any
// other (an Apple TV that is off or not paired, a device that is not shared,
// an unplugged one) cannot fail, so it must not raise a threshold only the
// others can reach. The caller holds p.mu.
func (p *preparer) appleCountLocked() int {
	ids := map[string]bool{}
	for id := range p.cd.usable {
		ids[id] = true
	}
	for id, rec := range p.recs {
		if rec.platform == "ios" && !p.unreachableLocked(id) {
			ids[id] = true
		}
	}
	for id := range p.cd.destFails {
		ids[id] = true
	}
	for id := range p.cd.marks {
		ids[id] = true
	}
	return len(ids)
}

// pruneUntestedLocked forgets, after a reset, the destination failures of
// the devices no preparation tests after it, so nothing would ever clear
// them: those with no preparation record, and, on a hub with no team to sign
// WebDriverAgent, every one, with the episodes' want of the reset. An
// episode's attempts stay, so its phone's next destination failure wants the
// reset again. The caller holds p.mu.
func (p *preparer) pruneUntestedLocked() {
	team := p.wdaTeam()
	for id := range p.cd.destFails {
		if p.recs[id] == nil || !team {
			p.forgetDestFailLocked(id)
		}
	}
	for id := range p.last {
		if p.recs[id] == nil || !team {
			p.forgetDestinationLocked(id)
		}
	}
	if !team {
		for _, ep := range p.episodes {
			ep.wantsReset = false
		}
	}
}

// pruneNotAppleLocked forgets the destination failures, the marks and the
// resets of the devices a listing showed as something other than an Apple
// device (other), unless they are iPhones with a record. The caller holds
// p.mu.
func (p *preparer) pruneNotAppleLocked(other map[string]bool) {
	for id := range other {
		if rec := p.recs[id]; rec != nil && rec.platform == "ios" {
			continue
		}
		delete(p.cd.marks, id)
		p.noteSuccessLocked(id)
		p.forgetAnswerLocked(id)
	}
}

// unhealedDevice is a device a reset has run for (reset) that has not worked
// since, or one whose paused mark a reset for others cleared, remembered only
// because that mark had drained the machine: whether its mark had, and when
// the listings stopped listing it.
type unhealedDevice struct {
	reset       bool
	drained     bool
	absentSince time.Time
}

// unhealedLocked is id's unhealedDevice, created when it has none. The
// caller holds p.mu.
func (p *preparer) unhealedLocked(id string) *unhealedDevice {
	u := p.cd.unhealed[id]
	if u == nil {
		u = &unhealedDevice{}
		if p.cd.unhealed == nil {
			p.cd.unhealed = map[string]*unhealedDevice{}
		}
		p.cd.unhealed[id] = u
	}
	return u
}

// anyUnhealedLocked reports whether a device a reset ran for has not worked
// since. The caller holds p.mu.
func (p *preparer) anyUnhealedLocked() bool {
	for _, u := range p.cd.unhealed {
		if u.reset {
			return true
		}
	}
	return false
}

// followUnhealedLocked forgets, on a complete listing (listed) at now, the
// unhealed devices gone from the listings for more than
// usbAbsentAfterRecovery: unplugged for good, one would otherwise keep the
// streak. The caller holds p.mu and refreshes the reset's state.
func (p *preparer) followUnhealedLocked(listed map[string]bool, now time.Time) {
	for id, u := range p.cd.unhealed {
		switch {
		case listed[id]:
			u.absentSince = time.Time{}
		case u.absentSince.IsZero():
			u.absentSince = now
		case now.Sub(u.absentSince) > usbAbsentAfterRecovery:
			delete(p.cd.unhealed, id)
		}
	}
}

// attachMark is an Apple device with no preparation record whose attach
// failed on its destination: xcodebuild's latest reason, when the first
// attach failed, whether its want of the reset has drained the machine once
// (as an episode's drained), here or before a reset that did not heal it,
// and whether that want is paused (away: listed not ready for longer than a
// re-enumeration takes, until it is listed ready or fails again).
type attachMark struct {
	reason  string
	at      time.Time
	drained bool
	away    bool
}

// markedLocked reports whether id carries an attach mark. The caller holds
// p.mu.
func (p *preparer) markedLocked(id string) bool {
	return p.cd.marks[id] != nil
}

// noteAttach follows an attach of device id, run under ctx, that answered
// ae (nil: it worked). On an Apple device of the machine, known from memory
// alone, a working attach returns it to the pool (attachWorkedLocked); one
// that failed on its destination is noted toward the wedge and takes the
// device out of the pool until the reset (failAttachLocked); a DEVICE_ERROR
// a restart cannot fix (unfixableReason) ends what its destination failure
// left (restartCannotFixLocked), and any other, such as the caller's own
// signing, leaves it. A device that is not shared is no part of the pool,
// and is ignored. A lease that ended
// or a cancelled attach says nothing of the device: a driver start cut off
// by ctx answers DEVICE_ERROR too, with whatever it was doing as its text,
// so once ctx is done only a destination failure counts. It lists nothing
// and does no I/O under p.mu: it runs before the attach answers.
func (p *preparer) noteAttach(ctx context.Context, id string, ae *daemon.Error) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.cd.unshared[id] {
		return
	}
	if ae == nil {
		p.attachedLocked(id)
	}
	if !p.appleLocked(id) || ae != nil && p.unreachableLocked(id) {
		return // no Apple device, or its record says already that it does not answer
	}
	now := p.now()
	changed := false
	switch {
	case ae == nil:
		changed = p.attachWorkedLocked(id, now)
	case ae.Code != daemon.CodeDeviceError:
		return
	case destinationFailure(ae.Message), ctx.Err() == nil && (unfixableReason(ae.Message) != "" || startFailure(ae)):
		changed = p.startFailedLocked(id, ae.Message, now)
	}
	if changed {
		p.cdRefreshLocked(now)
	}
}

// attachWorkedLocked follows an attach of Apple device id that worked at now:
// whatever failed before it, and whether or not the device has a record, the
// device is ready and wants no reset. Its destination failure, its mark and
// its episode, with its want, end; that it works is its last answer, which a
// record made later starts from; and its record is ready with the address it
// had, or, with none, its address read once the phone is idle. Only what runs
// on the phone at that moment answers after it: a preparation, a read, or the
// preparation that ends a USB recovery or a CoreDevice reset (state ""). A
// recovery that ends with no preparation takes this answer
// (workedInRecoveryLocked). It reports whether anything changed. The caller
// holds p.mu and refreshes the reset's state.
func (p *preparer) attachWorkedLocked(id string, now time.Time) bool {
	changed := p.noteSuccessLocked(id)
	if last, ok := p.last[id]; ok && last.State != daemon.PrepReady {
		p.last[id] = savedPrep{State: daemon.PrepReady, Address: last.Address, Guard: last.Guard}
		p.persistLater()
	}
	if p.markedLocked(id) {
		delete(p.cd.marks, id)
		changed = true
		logger.Info("prepare %s: an attach works again; its attach mark is cleared", id)
	}
	rec := p.recs[id]
	busy := p.usbHeldLocked(id) || rec != nil && (rec.running || rec.probing || rec.state == "")
	if ep := p.episodes[id]; ep != nil {
		ep.wantsReset = false
		if !busy {
			p.readyLocked(id)
		}
		changed = true
	}
	if rec == nil || busy {
		return changed
	}
	if rec.state == daemon.PrepFailed {
		p.readyAgainLocked(id, rec, now)
		changed = true
	} else if rec.address != nil {
		rec.retryAt = time.Time{} // an earlier failed attach's read is not needed
	}
	return changed
}

// readyAgainLocked makes id's failed record rec, on which nothing runs, ready
// at now, since an attach works. The caller holds p.mu.
func (p *preparer) readyAgainLocked(id string, rec *prepState, now time.Time) {
	setSince(rec, daemon.PrepReady, now)
	rec.state, rec.step, rec.reason, rec.retryAt = daemon.PrepReady, "", "", time.Time{}
	rec.destination, rec.failedAt, rec.destFails = false, time.Time{}, 0
	if rec.address != nil {
		logger.Info("prepare %s: ready: an attach works again; it keeps the address %s", id, rec.address.IPv4)
	} else {
		rec.retryAt = now
		logger.Info("prepare %s: ready: an attach works again; its address is read once it is idle", id)
	}
}

// startFailedLocked follows a driver of Apple device id that did not start, as
// msg says, at now: an attach's, or a session's that was cut before it answered
// (late). On its destination, the device is noted toward the wedge and leaves
// the pool (failAttachLocked); for a state of the phone a restart cannot fix,
// attachCannotWorkLocked; for any other reason, attachStartFailedLocked. It
// reports whether anything changed. The caller holds p.mu and refreshes the
// reset's state.
func (p *preparer) startFailedLocked(id, msg string, now time.Time) bool {
	switch {
	case destinationFailure(msg):
		p.noteDestFailLocked(id, now)
		p.failAttachLocked(id, msg, now)
		return true
	case unfixableReason(msg) != "":
		return p.attachCannotWorkLocked(id, oneLineReason(msg), now)
	}
	return p.attachStartFailedLocked(id, oneLineReason(msg), now)
}

// attachStartFailedLocked fails iPhone id's ready record for reason, why a
// driver, signed with the hub's team, did not start on it at now. One failure
// does not say that it will not start again: the record is due at once, so the
// phone is prepared as its lease ends, before it is free, or at the next idle
// tick, and ready when that works. With a run in flight, or no record (listed
// not ready for a moment, or in a USB recovery), the failure is the last
// answer, which the run or the record made next follows. A record that has
// failed already is left as it is, with what recovers it, but for the reason
// of a run that was cut; a read's is due at once too. It wants no CoreDevice reset, and marks no Apple TV:
// no preparation would ever test one again. Nor does it do anything on a hub
// with no team, where the caller's own signs the driver. It reports whether
// anything changed. The caller holds p.mu.
func (p *preparer) attachStartFailedLocked(id, reason string, now time.Time) bool {
	if !p.wdaTeam() {
		return false
	}
	rec := p.recs[id]
	switch {
	case rec == nil || rec.state == "" || rec.running || rec.probing:
		p.answerFailedLocked(id, reason, false, now)
	case rec.state == daemon.PrepReady:
		p.failRecordLocked(id, rec, reason, false, now, now)
	case rec.cutFailure():
		if rec.cut == readCut {
			rec.retryAt = now // as after a read whose phone was still ready
		}
		rec.reason, rec.cut = reason, "" // its run was cut: this is its answer
		p.answerFailedLocked(id, reason, false, now)
		return true
	default:
		return false
	}
	if rec != nil && rec.state != "" {
		rec.retryAt = now
	}
	return true
}

// cutFailure reports whether rec is failed because its run was cut, whatever
// reason it lists, or its session did not end: what the session then says is the
// reason.
func (rec *prepState) cutFailure() bool {
	return rec.state == daemon.PrepFailed && !rec.destination && (rec.cut != "" || rec.reason == errNoAnswer.Error())
}

// attachCannotWorkLocked follows an attach of Apple device id that failed at
// now for reason, a state a restart cannot fix. All that an earlier
// destination failure left ends (restartCannotFixLocked), and the failure is
// the device's last answer, whatever runs on the phone. A ready record that
// nothing runs on fails, due at once: the phone is prepared as its lease ends,
// before it is leased again. A record that had failed has this for its reason
// from now on: a person can help. It reports whether anything changed. The caller
// holds p.mu and refreshes the reset's state.
func (p *preparer) attachCannotWorkLocked(id, reason string, now time.Time) bool {
	changed := p.restartCannotFixLocked(id, reason, now)
	p.answerFailedLocked(id, reason, false, now)
	rec := p.recs[id]
	switch {
	case rec == nil:
	case rec.state == daemon.PrepReady:
		if !rec.running && !rec.probing {
			p.failRecordLocked(id, rec, reason, false, now, now)
			changed = true
		}
		rec.retryAt = now
	case rec.state == daemon.PrepFailed && !rec.running:
		if rec.cut == readCut {
			rec.retryAt = now
		}
		rec.reason, rec.cut, changed = reason, "", true
	}
	return changed
}

// failAttachLocked takes Apple device id, whose attach failed on its
// destination with msg at now, out of the pool: a record that nothing runs on
// fails as a preparation's failure does (USB recovery and the 5-minute retry
// follow), a record with a run in flight is left to the run, whose own answer,
// if it has one, comes after this one, and a device with no record is marked,
// or its mark's reason updated. The caller holds p.mu and refreshes the
// reset's state.
func (p *preparer) failAttachLocked(id, msg string, now time.Time) {
	rec := p.recs[id]
	switch {
	case rec != nil && (rec.running || rec.probing):
		p.answerFailedLocked(id, oneLineReason(msg), true, now)
		if rec.state == daemon.PrepReady {
			rec.retryAt = now // the run may end without an answer
		}
	case rec != nil:
		p.failRecordLocked(id, rec, oneLineReason(msg), true, now, p.failedRetryLocked(id, now, true))
	default:
		if p.cd.marks == nil {
			p.cd.marks = map[string]*attachMark{}
		}
		m := p.cd.marks[id]
		if m == nil {
			m = &attachMark{at: now}
			if u := p.cd.unhealed[id]; u != nil {
				m.drained = u.drained
			}
			p.cd.marks[id] = m
		}
		m.reason, m.away = oneLineReason(msg), false
		p.answerFailedLocked(id, m.reason, true, now)
		logger.Warn("prepare %s: an attach failed on its destination; it takes no lease until this machine's CoreDevice reset has run or an attach of it works", id)
	}
}

// failRecordLocked fails iPhone id's record rec, on which nothing runs, for
// reason, on its destination or not, as an answer it gave at at, no later
// than now, says: an attach's, or its last answer for a record made again. The
// record keeps its address: the phone may be leased, with ports forwarded to
// it or its traffic shaped, and only a read says it changed. The caller holds
// p.mu and refreshes the reset's state.
func (p *preparer) failRecordLocked(id string, rec *prepState, reason string, destination bool, at, retryAt time.Time) {
	setSince(rec, daemon.PrepFailed, at)
	rec.state, rec.step, rec.reason, rec.retryAt = daemon.PrepFailed, daemon.PrepStepWDA, reason, retryAt
	rec.destination, rec.failedAt, rec.cut = destination, at, ""
	if ep := p.episodes[id]; destination && ep != nil && !ep.inFlight && (ep.attempts >= usbAttemptsMax || ep.notUSB) {
		ep.wantsReset = true
	}
	logger.Warn("prepare %s: failed: WebDriverAgent did not start: %s; retried at %s",
		id, reason, rec.retryAt.UTC().Format(time.RFC3339))
	p.answerLocked(id, rec)
	p.persistLater()
}

// markPrepLocked is the prep a marked device with no record is listed with:
// failed (webdriveragent) since its attach failed, with xcodebuild's
// reason; nil when id has no mark. The caller holds p.mu.
func (p *preparer) markPrepLocked(id string) *daemon.DevicePrep {
	m := p.cd.marks[id]
	if m == nil {
		return nil
	}
	return &daemon.DevicePrep{State: daemon.PrepFailed, Step: daemon.PrepStepWDA, Reason: m.reason, Since: rfc3339(m.at), Recovery: p.recoveryLocked(id)}
}

// markRefusal is DEVICE_ERROR for a lease of device id while it carries
// an attach mark, with its prep and the reset in the details; nil
// otherwise.
func (p *preparer) markRefusal(id string) *daemon.Error {
	p.mu.Lock()
	defer p.mu.Unlock()
	m := p.cd.marks[id]
	if m == nil || p.recs[id] != nil {
		return nil
	}
	prep := p.markPrepLocked(id)
	e := daemon.Errorf(daemon.CodeDeviceError, "device %s: WebDriverAgent could not start on its destination at %s (%s); it takes no lease until this machine's CoreDevice reset has run",
		id, rfc3339(m.at), m.reason).WithDetails("prep", prep)
	if v := p.cdViewLocked(); v != nil {
		e = e.WithDetails("coreDeviceReset", v)
	}
	return e
}

// retryMark is a manager's Retry (POST /v1/devices/{id}/prepare) of d,
// a ready, shared device with an attach mark and no record: refused, as
// prepareAgain refuses, while it is in use or a reset runs; otherwise its
// mark and its destination failure are forgotten, and its next attach
// decides again. handled is false for a device with no mark, which the
// route answers as before.
func (p *preparer) retryMark(d daemon.DeviceInfo, caller string) (handled bool, refusal *daemon.Error) {
	if p == nil {
		return false, nil
	}
	p.mu.Lock()
	marked := p.markedLocked(d.ID) && p.recs[d.ID] == nil
	p.mu.Unlock()
	if !marked {
		return false, nil
	}
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	if !s.idleLocked(d.ID) {
		return true, s.inUseRefusalLocked(d)
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.markedLocked(d.ID) || p.recs[d.ID] != nil {
		return false, nil
	}
	if p.cd.resetting {
		return true, p.cdRefusalLocked(d.ID)
	}
	delete(p.cd.marks, d.ID)
	p.noteSuccessLocked(d.ID)
	p.forgetAnswerLocked(d.ID)
	p.cdRefreshLocked(p.now())
	logger.Info("prepare %s: its attach mark is cleared by %s; the next attach decides", d.ID, caller)
	return true, nil
}

// clearMarksLocked forgets every attach mark: the reset they wanted has
// run (after a drain when drained), whether or not it worked. That they have
// drained the machine is kept for a later mark of the same device
// (unhealedDevice). No reset ran for a device whose want was paused (away),
// so it does not keep the streak. The caller holds p.mu.
func (p *preparer) clearMarksLocked(drained bool) {
	if len(p.cd.marks) == 0 {
		return
	}
	ids := make([]string, 0, len(p.cd.marks))
	for id, m := range p.cd.marks {
		ids = append(ids, id)
		p.forgetDestinationLocked(id)
		if !m.away {
			u := p.unhealedLocked(id)
			u.reset, u.drained = true, m.drained || drained
		} else if m.drained {
			p.unhealedLocked(id).drained = true
		}
	}
	slices.Sort(ids)
	p.cd.marks = nil
	logger.Info("prepare: the CoreDevice reset clears the attach marks of %s; their next attach decides", strings.Join(ids, ", "))
}

// injectedAttachFault is the attach error an armed attach fault answers:
// xcodebuild's words when the destination does not come up, marked as
// the test's.
func injectedAttachFault(id string) *daemon.Error {
	return daemon.Errorf(daemon.CodeDeviceError, "attach %s: WDA failed to start: %s", id,
		"xcodebuild: error: Timed out waiting for all destinations matching the provided destination specifier to become available (injected test fault)")
}

// takeAttachFault spends one of id's armed attach faults, logging it;
// false when it has none. It reads only the in-memory count.
func (p *preparer) takeAttachFault(id string) bool {
	if p == nil {
		return false
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	n := p.attachFaults[id]
	if n <= 0 {
		return false
	}
	n--
	if n == 0 {
		delete(p.attachFaults, id)
	} else {
		p.attachFaults[id] = n
	}
	logger.Warn("prepare %s: injected attach destination fault (%d left)", id, n)
	return true
}

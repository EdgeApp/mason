package hubd

// prepare_wedge.go: noticing that the machine's CoreDevice layer is
// wedged, so the CoreDevice reset (prepare_coredevice.go) runs without
// waiting for one iPhone's three USB recovery attempts.
//
// Every destination failure (destinationFailure) of an Apple device of the
// machine is noted with its time: a preparation's, an address read's under
// a probe hold, a wake's. When at least wedgeThreshold of the machine's
// Apple devices (half of them, rounded up, and never fewer than 2) have
// failed on their destination within wedgeWindow, the machine is wedged:
// the reset is wanted at once for those devices (the wedge's members), the
// machine drains as soon as the reset is due, and USB recovery and the
// 5-minute retry of a member wait for the reset, which prepares it again.
// A device that fails on its destination while the wedge is latched joins
// it.
//
// A member leaves the wedge, and its failure is forgotten, when it works
// again (a preparation or read made it ready, a wake's session worked),
// when it fails for a reason a restart cannot fix (locked, untrusted,
// Developer Mode off), when it is no longer shared, when it is listed not
// ready for longer than a re-enumeration takes (a person must see to it),
// when a listing shows it as something other than an Apple device, or,
// with no preparation record (nothing prepares it after the reset), when a
// reset has run. The wedge ends once fewer than the threshold of its
// members remain.
//
// An attach (a lease's, or the attach route's) that fails on its
// destination counts the same (noteAttach). It also takes the device out
// of the pool until the reset: an iPhone with a preparation record has the
// record failed on its destination, as a preparation would, and an Apple
// device with none (an Apple TV) is marked (attachMark). A mark wants the
// reset, lists the device failed and refuses its leases DEVICE_ERROR. The
// reset, an attach of it that works, a manager's Retry (retryMark), its
// being unshared, or a listing that shows it as another kind clears it.
// Nothing on the attach path lists devices: the device is known as an
// Apple device from memory (appleLocked).

import (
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
	p.cd.wedge, p.cd.wedgeDrained = recent, false
	logger.Warn("prepare: this machine's CoreDevice looks wedged: %s failed on their destination within %s; a CoreDevice reset is wanted now, and the machine drains once it is due",
		strings.Join(recent, ", "), wedgeWindow)
}

// noteSuccessLocked forgets id's destination failure: it works again, or
// failed for a reason a restart cannot fix, or the reset is no longer
// for it. It leaves the wedge, which ends when fewer than the threshold of
// its members remain. It reports whether anything changed. The caller
// holds p.mu and refreshes the reset's state.
func (p *preparer) noteSuccessLocked(id string) bool {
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
		p.cd.wedge, p.cd.wedgeDrained = nil, false
	}
}

// wedgeMemberLocked reports whether id is a member of a latched wedge. The
// caller holds p.mu.
func (p *preparer) wedgeMemberLocked(id string) bool {
	return slices.Contains(p.cd.wedge, id)
}

// followDestNotReadyLocked follows, on a complete listing (listed, ready)
// at now, each destination-failed device's spell of being listed not
// ready: one that outlasts a re-enumeration (spellEnd), with no USB
// recovery of it in flight, forgets its failure, as followNotReadyLocked
// ends an episode's want. A device listed ready, or not listed, has no
// spell. The caller holds p.mu and refreshes the reset's state.
func (p *preparer) followDestNotReadyLocked(listed, ready map[string]bool, now time.Time) {
	for id := range p.cd.destFails {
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
			logger.Info("prepare %s: listed not ready since %s (not trusted, or locked since a reboot); its destination failure no longer counts toward a CoreDevice reset, until it fails on its destination again",
				id, spell.since.UTC().Format(time.RFC3339))
			p.noteSuccessLocked(id)
		}
	}
}

// appleCountLocked is how many Apple devices the machine has, as the
// wedge's threshold counts them: those the latest complete listing listed,
// every iPhone with a record, and a device last listed as one while its
// destination failure is noted. An unplugged device with neither is not
// counted, so a machine whose phones were swapped keeps a threshold its
// devices can reach. The caller holds p.mu.
func (p *preparer) appleCountLocked() int {
	n := len(p.cd.apple)
	counted := func(id string) bool { return p.cd.apple[id] }
	for id, rec := range p.recs {
		if rec.platform == "ios" && !counted(id) {
			n++
		}
	}
	for id := range p.cd.destFails {
		if rec := p.recs[id]; !counted(id) && (rec == nil || rec.platform != "ios") && p.cd.known[id] {
			n++
		}
	}
	return n
}

// pruneUnpreparedLocked forgets, after a reset, the destination failures
// of the devices with no preparation record: nothing prepares them after
// it, so nothing would ever clear them. The caller holds p.mu.
func (p *preparer) pruneUnpreparedLocked() {
	for id := range p.cd.destFails {
		if p.recs[id] == nil {
			p.noteSuccessLocked(id)
		}
	}
}

// pruneNotAppleLocked forgets the destination failures of the devices a
// listing showed as something other than an Apple device (other), unless
// they are iPhones with a record. The caller holds p.mu.
func (p *preparer) pruneNotAppleLocked(other map[string]bool) {
	for id := range p.cd.destFails {
		if rec := p.recs[id]; other[id] && (rec == nil || rec.platform != "ios") {
			p.noteSuccessLocked(id)
		}
	}
	for id := range p.cd.marks {
		if rec := p.recs[id]; other[id] && (rec == nil || rec.platform != "ios") {
			delete(p.cd.marks, id)
		}
	}
}

// attachMark is an Apple device with no preparation record whose attach
// failed on its destination: xcodebuild's reason, when, and whether its
// want of the reset has drained the machine once (as an episode's
// drained).
type attachMark struct {
	reason  string
	at      time.Time
	drained bool
}

// markedLocked reports whether id carries an attach mark. The caller holds
// p.mu.
func (p *preparer) markedLocked(id string) bool {
	return p.cd.marks[id] != nil
}

// noteAttach follows an attach of device id that answered ae (nil: it
// worked). On an Apple device of the machine, known from memory alone, a
// working attach forgets its destination failure and its mark; one that
// failed on its destination is noted toward the wedge and takes the device
// out of the pool until the reset (failAttachLocked); a DEVICE_ERROR a
// restart cannot fix forgets its destination failure. A lease that ended
// or a cancelled attach says nothing of the device. It lists nothing and
// does no I/O under p.mu: it runs before the attach answers.
func (p *preparer) noteAttach(id string, ae *daemon.Error) {
	if p == nil {
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.appleLocked(id) {
		return
	}
	now := p.now()
	changed := false
	switch {
	case ae == nil:
		changed = p.noteSuccessLocked(id)
		if p.markedLocked(id) {
			delete(p.cd.marks, id)
			changed = true
			logger.Info("prepare %s: an attach works again; its attach mark is cleared", id)
		}
	case ae.Code != daemon.CodeDeviceError:
		return
	case destinationFailure(ae.Message):
		p.noteDestFailLocked(id, now)
		p.failAttachLocked(id, ae.Message, now)
		changed = true
	default:
		changed = p.noteSuccessLocked(id)
	}
	if changed {
		p.cdRefreshLocked(now)
	}
}

// failAttachLocked takes Apple device id, whose attach failed on its
// destination with msg at now, out of the pool: a record that nothing runs
// on fails as a preparation's failure does (USB recovery and the 5-minute
// retry follow), a record with a run in flight is left to the run, and a
// device with no record is marked. The caller holds p.mu and refreshes the
// reset's state.
func (p *preparer) failAttachLocked(id, msg string, now time.Time) {
	rec := p.recs[id]
	switch {
	case rec != nil && (rec.running || rec.probing):
		return
	case rec != nil:
		setSince(rec, daemon.PrepFailed, now)
		rec.state, rec.step, rec.reason, rec.retryAt, rec.address = daemon.PrepFailed, daemon.PrepStepWDA, oneLineReason(msg), p.failedRetryLocked(id, now, true), nil
		rec.destination, rec.failedAt = true, now
		if ep := p.episodes[id]; ep != nil && !ep.inFlight && (ep.attempts >= usbAttemptsMax || ep.notUSB) {
			ep.wantsReset = true
		}
		logger.Warn("prepare %s: failed: an attach's WebDriverAgent did not start on its destination: %s; retried at %s",
			id, oneLineReason(msg), rec.retryAt.UTC().Format(time.RFC3339))
		p.runs.add()
		go func() {
			defer p.runs.done()
			p.persist(id)
		}()
	default:
		if p.cd.marks == nil {
			p.cd.marks = map[string]*attachMark{}
		}
		p.cd.marks[id] = &attachMark{reason: oneLineReason(msg), at: now}
		logger.Warn("prepare %s: an attach failed on its destination; it takes no lease until this machine's CoreDevice reset has run or an attach of it works", id)
	}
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
	p.cdRefreshLocked(p.now())
	logger.Info("prepare %s: its attach mark is cleared by %s; the next attach decides", d.ID, caller)
	return true, nil
}

// clearMarksLocked forgets every attach mark: the reset they wanted has
// run, whether or not it worked. The caller holds p.mu.
func (p *preparer) clearMarksLocked() {
	if len(p.cd.marks) == 0 {
		return
	}
	ids := make([]string, 0, len(p.cd.marks))
	for id := range p.cd.marks {
		ids = append(ids, id)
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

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

import (
	"slices"
	"strings"
	"time"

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
}

package hubd

// prepare_coredevice.go: restarting the machine's CoreDeviceService once
// USB recovery has not healed an iPhone.
//
// An iPhone whose third USB recovery attempt (prepare_reenumerate.go) has
// not made it ready, its preparation still failing on its destination,
// wants a CoreDevice reset: CoreDeviceService, the
// per-user service behind devicectl and Xcode's device connections, is
// killed, launchd starts it again on demand, and every idle iPhone of the
// machine is prepared again. The reset stays wanted until every iPhone
// that wants it is ready (by the 5-minute retry, a later USB attempt or a
// reset), no longer shared, listed not ready for longer than a
// re-enumeration takes (untrusted, or locked since a reboot: a person
// must see to it), or gone (its episode ends); it is never
// wanted for a phone the host cannot re-enumerate (its episode is
// stopped).
//
// It runs from the 60-second tick, before the tick's own retries, once it
// is due (coreDeviceGapAfter the last reset: 30 minutes, doubling for
// each reset that has not ended the want, up to coreDeviceGapMax) and
// every Apple device of the machine (an iPhone, iPad or Apple TV listed as
// a device, or last listed as one and held by a lease, boot or teardown;
// never an Android phone, browser, simulator or emulator) is idle: not leased,
// reserved by a boot or a teardown, attached, busy or owned by another
// daemon, with no preparation, read, wake or USB recovery running on it,
// and no reservation starting within coreDeviceReservationLead. A screen
// capture kept between leases does not count: nobody holds it, and the
// restart only makes the next stream dial again. While it is due, the
// tick does not retry an iPhone that wants it (the reset prepares it
// again), so the hub's own work leaves the machine idle within one
// preparation. When none such gap comes within coreDeviceDrainAfter of its
// being due, and what keeps it off is something a drain can end (a lease,
// attach, boot, teardown, another daemon or a reservation, not the hub's
// own preparations, reads, wakes or USB recoveries), the machine drains:
// new leases of its Apple devices are refused DEVICE_IN_USE and a
// reservation whose start comes waits, so the running leases end and the
// reset runs. A drain lasts coreDeviceDrainMax at most (a lease that keeps
// renewing would hold it for good). A phone's episode drains the machine
// once; a later reset for it waits for an idle gap however long it takes.
//
// While it runs (resetting) nothing prepares, reads, wakes or recovers
// an iPhone, a lease of an Apple device and a Retry are refused, and a
// reservation's start waits.
//
// A machine whose CoreDevice looks wedged (prepare_wedge.go: at least half
// of its Apple devices, and never fewer than 2, failed on their
// destination within 10 minutes) wants the reset too, for those devices,
// with no USB attempt first: USB recovery and the 5-minute retry of its
// members wait for the reset. Its drain starts as soon as the reset is due,
// whatever keeps the machine busy, since its Apple devices cannot be used
// anyway; it lasts coreDeviceDrainMax at most, once per due period (each
// reset that runs allows another). The gap and its doubling apply as for
// any want.
//
// An Apple device whose attach failed on its destination (prepare_wedge.go:
// an Apple TV, marked, or an iPhone, its record failed) counts toward the
// wedge; a marked device wants the reset itself, with the per-device due
// time and drain, and its mark ends when the reset has run. So does an
// iPhone usbmux lists on the network only once its preparation failed on
// its destination: no re-enumeration can reach it.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

const (
	// coreDeviceGap is the least time between two resets' starts. It
	// doubles for each reset after the first that has not ended the want
	// (coreDeviceGapAfter), up to coreDeviceGapMax.
	coreDeviceGap    = 30 * time.Minute
	coreDeviceGapMax = 4 * time.Hour
	// coreDeviceDrainAfter is how long a due reset waits for an idle gap
	// before the machine drains; coreDeviceDrainMax bounds the drain, after
	// which the reset waits for an idle gap however long it takes.
	coreDeviceDrainAfter = 2 * time.Hour
	coreDeviceDrainMax   = 2 * time.Hour
	// coreDeviceReservationLead: a reservation of an Apple device starting
	// within it keeps an undrained reset from starting.
	coreDeviceReservationLead = 2 * time.Minute
	// coreDeviceAnswerMax bounds the wait for devicectl to answer again
	// after the restart; coreDeviceAnswerTry bounds each try.
	coreDeviceAnswerMax = 90 * time.Second
	coreDeviceAnswerTry = 30 * time.Second
)

// coreDeviceAnswerPause is the pause between two tries; tests shorten it.
var coreDeviceAnswerPause = 2 * time.Second

// cdState is the machine's CoreDevice reset. Under preparer.mu.
type cdState struct {
	// wantedSince is when the reset became wanted; zero while it is not.
	wantedSince time.Time
	draining    bool
	resetting   bool
	started     time.Time // when the reset that runs began
	// last is when the last reset started; lastEnd when it ended, and
	// lastErr why it failed ("" when it worked).
	last, lastEnd time.Time
	lastErr       string
	// waitLogged is set once a wait for the machine to be idle is logged,
	// until the next reset or the want's end.
	waitLogged bool
	// streak counts the resets run since the want began: each that has not
	// ended it doubles the gap to the next. drainStart is when the drain
	// began. blockedBy are the Apple devices in use (a lease, attach, boot,
	// teardown or another daemon) that kept the last due check from
	// running it, sorted; reserved is set when that check found a
	// reservation of one starting within coreDeviceReservationLead. Only
	// those can start a drain: the hub's own work ends by itself.
	streak     int
	drainStart time.Time
	blockedBy  []string
	reserved   bool
	// apple are the Apple devices the last complete listing listed; known
	// every device a complete listing has shown as one, until one shows it
	// as another kind, so a leased Apple device the latest listing missed
	// still counts.
	apple, known map[string]bool
	// destFails is each Apple device's latest destination failure that
	// nothing has cleared; wedge, sorted and non-nil while the machine is
	// wedged, the devices whose failures latched it or joined it since;
	// wedgeDrained is set once the wedge's drain ran coreDeviceDrainMax in
	// the current due period, until the next reset; destNotReady follows
	// each destFails device listed not ready (prepare_wedge.go).
	destFails    map[string]time.Time
	wedge        []string
	wedgeDrained bool
	destNotReady map[string]notReadySpell
	// marks are the Apple devices with no preparation record whose attach
	// failed on their destination (prepare_wedge.go): each wants the
	// reset, is listed failed and takes no lease until it has run.
	marks map[string]*attachMark
}

// appleHardware reports whether d is a physical Apple device CoreDevice
// serves: an iPhone, iPad or Apple TV, never a simulator, a cloud device,
// the computer device or a mock.
func (s *Server) appleHardware(d daemon.DeviceInfo) bool {
	return d.Platform == "ios" && (d.Kind == "device" || d.Kind == "tv") && d.Provider == "" &&
		!daemon.IsComputer(d) && !s.isMock(d.ID)
}

// noteApple records the Apple devices of complete listing devs.
func (p *preparer) noteApple(devs []daemon.DeviceInfo) {
	apple := map[string]bool{}
	other := map[string]bool{}
	for _, d := range devs {
		if p.s.appleHardware(d) {
			apple[d.ID] = true
		} else {
			other[d.ID] = true
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.cd.apple = apple
	if p.cd.known == nil {
		p.cd.known = map[string]bool{}
	}
	for id := range apple {
		p.cd.known[id] = true
	}
	for id := range other {
		delete(p.cd.known, id)
	}
	p.pruneNotAppleLocked(other)
}

// wantingLocked are the Apple devices that want a reset, sorted: the
// members of a latched wedge and the attach-marked devices
// (prepare_wedge.go), and the iPhones whose preparation failed on their
// destination after their episode's usbAttemptsMax attempt (or, on the
// network only, at once), and nothing else has failed since (not during
// its hold, while that attempt may still heal it), and their record, if
// they have one, is not ready. The want lasts while the episode does: a record
// dropped for a moment (the phone listed not ready, or not listed again as
// a USB attempt ends) keeps it, with its gap and drain deadline. A phone
// no longer shared wants none (unshareLocked): nothing would prepare it
// after the reset; nor does one listed not ready past a re-enumeration
// (followNotReadyLocked). The caller holds p.mu.
func (p *preparer) wantingLocked() []string {
	var ids []string
	for id, ep := range p.episodes {
		if ep.stopped || !ep.wantsReset {
			continue
		}
		if rec := p.recs[id]; rec != nil && rec.state == daemon.PrepReady {
			continue
		}
		ids = append(ids, id)
	}
	for _, id := range p.cd.wedge {
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	for id := range p.cd.marks {
		if !slices.Contains(ids, id) {
			ids = append(ids, id)
		}
	}
	sort.Strings(ids)
	return ids
}

// cdCauseLocked names why the reset is wanted for ids, by group, joined
// with "; ": the wedge while one is latched, the iPhones whose USB
// recovery has not made them ready, those usbmux lists on the network
// only, and the devices whose attach failed on their destination. The
// caller holds p.mu.
func (p *preparer) cdCauseLocked(ids []string) string {
	var parts, usb, network, marked []string
	if p.cd.wedge != nil {
		parts = append(parts, "this machine's CoreDevice looks wedged ("+strings.Join(p.cd.wedge, ", ")+")")
	}
	for _, id := range ids {
		switch {
		case p.wedgeMemberLocked(id):
		case p.markedLocked(id):
			marked = append(marked, id)
		case p.episodes[id] != nil && p.episodes[id].notUSB:
			network = append(network, id)
		default:
			usb = append(usb, id)
		}
	}
	if len(usb) > 0 {
		parts = append(parts, strings.Join(usb, ", ")+", whose USB recovery has not made it ready")
	}
	if len(network) > 0 {
		parts = append(parts, strings.Join(network, ", ")+", on the network only, whose preparation failed on its destination")
	}
	if len(marked) > 0 {
		parts = append(parts, strings.Join(marked, ", ")+", whose attach failed on its destination")
	}
	return strings.Join(parts, "; ")
}

// cdUSBOnlyLocked reports whether only USB recovery wants the reset for
// ids: no wedge, no mark and no network-only iPhone, so its messages keep
// the text they have always had. The caller holds p.mu.
func (p *preparer) cdUSBOnlyLocked(ids []string) bool {
	if p.cd.wedge != nil {
		return false
	}
	for _, id := range ids {
		if p.markedLocked(id) || p.episodes[id] != nil && p.episodes[id].notUSB {
			return false
		}
	}
	return true
}

// cdForLocked is the reset's cause as messages put it after "the
// CoreDevice reset": " for <cause>", or ": <cause>" while a wedge is
// latched. ids alone (" for <ids>") when bare and only USB recovery wants
// it, the text the drain's log lines have always had. The caller holds
// p.mu.
func (p *preparer) cdForLocked(ids []string, bare bool) string {
	switch {
	case p.cd.wedge != nil:
		return ": " + p.cdCauseLocked(ids)
	case bare && p.cdUSBOnlyLocked(ids):
		return " for " + strings.Join(ids, ", ")
	}
	return " for " + p.cdCauseLocked(ids)
}

// coreDeviceGapAfter is the least time from a reset's start to the next
// one's after streak resets of the same want: coreDeviceGap after the
// first (and before any), doubled for each later one, at most
// coreDeviceGapMax: 30 minutes, 1 hour, 2 hours, then every 4 hours.
func coreDeviceGapAfter(streak int) time.Duration {
	gap := coreDeviceGap
	for i := 1; i < streak && gap < coreDeviceGapMax; i++ {
		gap *= 2
	}
	return min(gap, coreDeviceGapMax)
}

// cdDueLocked is when the wanted reset may run: when it became wanted, or
// coreDeviceGapAfter the want's resets so far after the last one started.
// The caller holds p.mu.
func (p *preparer) cdDueLocked() time.Time {
	due := p.cd.wantedSince
	if next := p.cd.last.Add(coreDeviceGapAfter(p.cd.streak)); !p.cd.last.IsZero() && next.After(due) {
		due = next
	}
	return due
}

// cdUndrainedLocked reports whether a device of ids, which want the
// reset, has not drained the machine yet: one that is not a wedge member
// (the wedge's own drain is wedgeDrained) and whose episode or attach mark
// has not. The caller holds p.mu.
func (p *preparer) cdUndrainedLocked(ids []string) bool {
	for _, id := range ids {
		if p.wedgeMemberLocked(id) {
			continue
		}
		if ep := p.episodes[id]; ep != nil && !ep.drained {
			return true
		}
		if m := p.cd.marks[id]; m != nil && !m.drained {
			return true
		}
	}
	return false
}

// cdWedgeDrainsLocked reports whether the wedge's drain rules apply: a
// wedge is latched and its drain has not run its course since the last
// reset. The caller holds p.mu.
func (p *preparer) cdWedgeDrainsLocked() bool {
	return p.cd.wedge != nil && !p.cd.wedgeDrained
}

// cdRefreshLocked follows the want at now: it starts when an iPhone wants
// a reset, ends when none does (the gap between resets is then back to
// coreDeviceGap), drains the machine when the reset has been due for
// coreDeviceDrainAfter, an iPhone that wants it has not drained it yet and
// the last due check found it kept off by something a drain can end
// (blockedBy or reserved), and ends a drain that has lasted coreDeviceDrainMax without the reset
// running, as if it had drained the machine. It returns the iPhones that
// want it. The caller holds p.mu.
func (p *preparer) cdRefreshLocked(now time.Time) []string {
	ids := p.wantingLocked()
	switch {
	case len(ids) == 0:
		if !p.cd.wantedSince.IsZero() {
			logger.Info("prepare: CoreDevice reset no longer wanted: every iPhone that wanted it is ready, gone, no longer shared or listed not ready")
		}
		p.cd.wantedSince, p.cd.draining, p.cd.waitLogged = time.Time{}, false, false
		p.cd.streak, p.cd.drainStart, p.cd.blockedBy, p.cd.reserved = 0, time.Time{}, nil, false
		return nil
	case p.cd.wantedSince.IsZero():
		p.cd.wantedSince = now
		due := p.cdDueLocked()
		switch {
		case p.cdUSBOnlyLocked(ids):
			logger.Warn("prepare: CoreDevice reset wanted for %s: %d USB recovery attempts have not made it ready; it runs once this machine's Apple devices are idle, from %s, and the machine drains at %s if they are not",
				strings.Join(ids, ", "), usbAttemptsMax, due.UTC().Format(time.RFC3339), due.Add(coreDeviceDrainAfter).UTC().Format(time.RFC3339))
		case p.cd.wedge == nil:
			logger.Warn("prepare: CoreDevice reset wanted%s; it runs once this machine's Apple devices are idle, from %s, and the machine drains at %s if they are not",
				p.cdForLocked(ids, false), due.UTC().Format(time.RFC3339), due.Add(coreDeviceDrainAfter).UTC().Format(time.RFC3339))
		default:
			logger.Warn("prepare: CoreDevice reset wanted%s; it runs once this machine's Apple devices are idle, from %s, and the machine drains from then until it has run, for %s at most",
				p.cdForLocked(ids, false), due.UTC().Format(time.RFC3339), coreDeviceDrainMax)
		}
	}
	switch {
	case p.cdWedgeDrainsLocked():
		switch {
		case p.cd.draining && !p.cd.resetting && !now.Before(p.cd.drainStart.Add(coreDeviceDrainMax)):
			p.cdDrainEndLocked(ids)
			p.cd.wedgeDrained = true
		case !p.cd.draining && !p.cd.resetting && !now.Before(p.cdDueLocked()):
			p.cd.draining, p.cd.drainStart = true, now
			logger.Warn("prepare: draining this machine for the CoreDevice reset%s; new leases of its Apple devices are refused until it runs, for %s at most",
				p.cdForLocked(ids, true), coreDeviceDrainMax)
		}
	case !p.cdUndrainedLocked(ids):
		p.cd.draining = false
	case p.cd.draining && !p.cd.resetting && !now.Before(p.cd.drainStart.Add(coreDeviceDrainMax)):
		p.cdDrainEndLocked(ids)
	case !p.cd.draining && !p.cd.resetting && (len(p.cd.blockedBy) > 0 || p.cd.reserved) && !now.Before(p.cdDueLocked().Add(coreDeviceDrainAfter)):
		p.cd.draining, p.cd.drainStart = true, now
		logger.Warn("prepare: draining this machine for the CoreDevice reset%s: its Apple devices were not idle for %s; new leases of them are refused until it runs, for %s at most",
			p.cdForLocked(ids, true), coreDeviceDrainAfter, coreDeviceDrainMax)
	}
	return ids
}

// cdDrainEndLocked ends a drain that has lasted coreDeviceDrainMax without
// the reset running, as if it had drained the machine: every episode and
// attach mark of ids is drained. The caller holds p.mu.
func (p *preparer) cdDrainEndLocked(ids []string) {
	p.cd.draining = false
	for _, id := range ids {
		if ep := p.episodes[id]; ep != nil {
			ep.drained = true
		}
		if m := p.cd.marks[id]; m != nil {
			m.drained = true
		}
	}
	held := "its Apple devices"
	if len(p.cd.blockedBy) > 0 {
		held = strings.Join(p.cd.blockedBy, ", ")
	}
	logger.Warn("prepare: the drain for the CoreDevice reset%s ends after %s: %s stayed in use; new leases are taken again, and the reset waits for an idle gap",
		p.cdForLocked(ids, true), coreDeviceDrainMax, held)
}

// cdHoldsRetryLocked reports whether the tick's 5-minute retry of failed
// iPhone id waits for the reset: the reset is due at now and id wants it,
// through its episode or as a wedge member.
// The reset prepares id again right after it runs, and the retries of the
// phones that want it, one after another on the iOS lane, could
// otherwise keep the machine busy at every check. The caller holds p.mu.
func (p *preparer) cdHoldsRetryLocked(id string, now time.Time) bool {
	if p.cd.wantedSince.IsZero() || now.Before(p.cdDueLocked()) {
		return false
	}
	if p.wedgeMemberLocked(id) {
		return true
	}
	ep := p.episodes[id]
	return ep != nil && !ep.stopped && ep.wantsReset
}

// resettingNow reports whether a reset runs.
func (p *preparer) resettingNow() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cd.resetting
}

// cdBlocksLocked reports whether the reset keeps Apple device id from a
// lease or a reservation's start: the machine drains or resets. The
// caller holds p.mu.
func (p *preparer) cdBlocksLocked(id string) bool {
	if !p.cd.draining && !p.cd.resetting {
		return false
	}
	return p.appleLocked(id)
}

// cdBlocks is cdBlocksLocked, taking p.mu.
func (p *preparer) cdBlocks(id string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cdBlocksLocked(id)
}

// cdViewLocked is the reset as a listing and a refusal carry it, nil while
// it is not wanted and none runs. The caller holds p.mu.
func (p *preparer) cdViewLocked() *daemon.CoreDeviceReset {
	ids := p.wantingLocked()
	if len(ids) == 0 && !p.cd.resetting {
		return nil
	}
	v := &daemon.CoreDeviceReset{State: daemon.ResetWanted, Devices: ids, LastResetError: p.cd.lastErr}
	if v.Devices == nil {
		v.Devices = []string{}
	}
	if p.cd.wedge != nil {
		v.Wedge = slices.Clone(p.cd.wedge)
	}
	switch {
	case p.cd.resetting:
		v.State = daemon.ResetResetting
	case p.cd.draining:
		v.State = daemon.ResetDraining
	}
	if !p.cd.wantedSince.IsZero() {
		due := p.cdDueLocked()
		v.WantedSince = p.cd.wantedSince.UTC().Format(time.RFC3339)
		v.DueAt = due.UTC().Format(time.RFC3339)
		switch {
		case p.cd.draining:
			v.DrainAt = p.cd.drainStart.UTC().Format(time.RFC3339)
			v.DrainEndsAt = p.cd.drainStart.Add(coreDeviceDrainMax).UTC().Format(time.RFC3339)
		case p.cdWedgeDrainsLocked():
			v.DrainAt = v.DueAt
		case p.cdUndrainedLocked(ids):
			v.DrainAt = due.Add(coreDeviceDrainAfter).UTC().Format(time.RFC3339)
		}
		v.BlockedBy = p.cd.blockedBy
	}
	if !p.cd.last.IsZero() {
		v.LastResetAt = p.cd.last.UTC().Format(time.RFC3339)
	}
	return v
}

// recoveryLocked is id's Recovery for its listing: its USB episode once
// an attempt was made, and, on an Apple device, the reset while it wants
// one (a wedge member wants it), or while the machine drains or resets (an
// Android phone is no part of it). nil otherwise. The caller holds p.mu.
func (p *preparer) recoveryLocked(id string) *daemon.DeviceRecovery {
	var r daemon.DeviceRecovery
	ep := p.episodes[id]
	if ep != nil && ep.attempts > 0 {
		r.USBAttempts = ep.attempts
		r.LastUSBAttemptAt = ep.lastAttempt.UTC().Format(time.RFC3339)
		r.NextUSBAttemptAt = ep.lastAttempt.Add(usbGap(ep.attempts)).UTC().Format(time.RFC3339)
	}
	if v := p.cdViewLocked(); v != nil && p.appleLocked(id) {
		if slices.Contains(v.Devices, id) || v.State != daemon.ResetWanted {
			r.CoreDeviceReset = v
		}
	}
	if r.USBAttempts == 0 && r.CoreDeviceReset == nil {
		return nil
	}
	return &r
}

// prepWait is what a reservation whose start has come waits for on
// device id while it is preparing: whether its preparation still waits for
// its platform's lane (queued), when it took it, and, for an Apple device,
// when the last CoreDevice reset ended (the start waited for it, and for
// the preparations it began).
func (p *preparer) prepWait(id string) (queued bool, laneAt, resetEnd time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs[id]
	if rec != nil && rec.running {
		queued, laneAt = !rec.onLane, rec.laneAt
	}
	if p.appleLocked(id) {
		resetEnd = p.cd.lastEnd
	}
	return queued, laneAt, resetEnd
}

// appleLocked reports whether id is an Apple device of the machine as the
// reset knows it: listed as one, last listed as one, or an iPhone with a
// record. The caller holds p.mu.
func (p *preparer) appleLocked(id string) bool {
	rec := p.recs[id]
	return p.cd.apple[id] || p.cd.known[id] || rec != nil && rec.platform == "ios"
}

// latest is the latest of times.
func latest(times ...time.Time) time.Time {
	var out time.Time
	for _, t := range times {
		if t.After(out) {
			out = t
		}
	}
	return out
}

// coreDeviceRefusal is DEVICE_IN_USE for a lease of Apple device d while
// the machine drains for a CoreDevice reset or runs one, with the reset in
// details.coreDeviceReset; nil otherwise.
func (s *Server) coreDeviceRefusal(d daemon.DeviceInfo) *daemon.Error {
	if s.prep == nil || !s.appleHardware(d) {
		return nil
	}
	return s.prep.cdRefusal(d.ID)
}

// cdRefusal is coreDeviceRefusal for an Apple device id.
func (p *preparer) cdRefusal(id string) *daemon.Error {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.cdRefusalLocked(id)
}

// cdRefusalLocked is cdRefusal; the caller holds p.mu. A drain whose want
// has ended (every path that ends it refreshes the state, so this is a
// guard) is ended here, and refuses nothing.
func (p *preparer) cdRefusalLocked(id string) *daemon.Error {
	if !p.cd.draining && !p.cd.resetting {
		return nil
	}
	v := p.cdViewLocked()
	if v == nil {
		p.cdRefreshLocked(p.now())
		return nil
	}
	if p.cd.resetting {
		e := daemon.Errorf(daemon.CodeDeviceInUse, "device %s: CoreDevice is being reset on this machine (no lease holds it); try again in a minute", id)
		return notReadyErr(e, daemon.HeldByCoreDeviceReset, rfc3339(p.cd.started)).WithDetails("coreDeviceReset", v)
	}
	msg := fmt.Sprintf("device %s: this machine is draining for a CoreDevice reset%s; its Apple devices take no new lease until the reset has run",
		id, p.cdForLocked(v.Devices, false))
	if len(v.BlockedBy) > 0 {
		msg += fmt.Sprintf(" (it waits for %s, in use) or until %s", strings.Join(v.BlockedBy, ", "), v.DrainEndsAt)
	} else {
		msg += " or until " + v.DrainEndsAt
	}
	e := daemon.Errorf(daemon.CodeDeviceInUse, "%s", msg)
	return notReadyErr(e, daemon.HeldByCoreDeviceReset, v.DrainAt).WithDetails("coreDeviceReset", v)
}

// maybeReset starts the wanted reset when it is due and the machine's
// Apple devices are idle, and records what a drain could end (blockedBy,
// reserved). The tick calls it first, so the tick's own retries and wakes
// do not keep the machine busy, and holds the retries of the iPhones that
// want it while it is due (cdHoldsRetryLocked).
func (p *preparer) maybeReset() {
	now := p.now()
	p.mu.Lock()
	ids := p.cdRefreshLocked(now)
	due := len(ids) > 0 && !p.cd.resetting && !p.recovering && !now.Before(p.cdDueLocked()) && p.ctx.Err() == nil
	draining := p.cd.draining
	apple := make([]string, 0, len(p.cd.apple))
	for id := range p.cd.apple {
		apple = append(apple, id)
	}
	for id, rec := range p.recs {
		if rec.platform == "ios" && !p.cd.apple[id] {
			apple = append(apple, id)
		}
	}
	known := map[string]bool{}
	for id := range p.cd.known {
		known[id] = !p.cd.apple[id] && (p.recs[id] == nil || p.recs[id].platform != "ios")
	}
	p.mu.Unlock()
	if !due {
		return
	}
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	// A leased, booting or ending device last listed as an Apple device
	// counts even when the latest listing missed it.
	for _, id := range s.leases.heldDevices() {
		if known[id] {
			apple = append(apple, id)
			known[id] = false
		}
	}
	sort.Strings(apple)
	busy := ""
	var inUse []string
	reserved := false
	for _, id := range apple {
		switch {
		case !s.idleLocked(id):
			inUse = append(inUse, id)
			if busy == "" {
				busy = id + " is in use"
			}
		case !draining:
			for _, e := range s.leases.scheduledOn(id) {
				if e.starts.Before(now.Add(coreDeviceReservationLead)) {
					reserved = true
					if busy == "" {
						busy = fmt.Sprintf("%s has a reservation starting at %s", id, e.starts.UTC().Format(time.RFC3339))
					}
					break
				}
			}
		}
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.cd.blockedBy, p.cd.reserved = inUse, reserved
	if busy == "" {
		for _, id := range apple {
			rec := p.recs[id]
			switch {
			case p.usbHeldLocked(id):
				busy = id + " is re-enumerating on USB"
			case rec != nil && (rec.running || rec.probing):
				busy = id + " is being prepared or read"
			case rec != nil && rec.wakeQueued:
				busy = id + " has a wake queued"
			}
			if busy != "" {
				break
			}
		}
	}
	ids = p.cdRefreshLocked(now)
	if len(ids) == 0 || p.cd.resetting || p.recovering || now.Before(p.cdDueLocked()) || p.ctx.Err() != nil {
		return
	}
	if busy != "" {
		if !p.cd.waitLogged {
			p.cd.waitLogged = true
			logger.Info("prepare: CoreDevice reset waits for this machine's Apple devices to be idle: %s", busy)
		}
		return
	}
	draining = p.cd.draining
	p.cd.resetting, p.cd.started, p.cd.blockedBy, p.cd.reserved = true, now, nil, false
	p.runs.add()
	go p.runReset(ids, draining, now)
}

// runReset restarts CoreDeviceService, then ends the reset and prepares
// every idle iPhone again: the ones that wanted it, and the others, whose
// WebDriverAgent ran through the service it restarted, with any phone
// that appeared during it. They are prepared one after another, in the
// order of their earliest reservation (one whose start has come, waiting
// for the reset, first), then those with none, so a reserved phone is not
// left behind the others in the iOS lane.
func (p *preparer) runReset(ids []string, drained bool, start time.Time) {
	defer p.runs.done()
	note := ""
	if drained {
		note = " after draining the machine"
	}
	logger.Info("prepare: CoreDevice reset for %s%s: restarting CoreDeviceService", strings.Join(ids, ", "), note)
	began := time.Now()
	err := p.resetCoreDevice(p.ctx)
	if err != nil {
		logger.Warn("prepare: CoreDevice reset failed after %s: %v; its iPhones are prepared again anyway", time.Since(began).Round(time.Millisecond), err)
	} else {
		logger.Info("prepare: CoreDevice reset: devicectl answers again after %s", time.Since(began).Round(time.Millisecond))
	}
	// The phones are listed under s.leaseMu, held until resetting is
	// cleared: appear records a phone only under it, so one that appears
	// meanwhile is either in this list or prepared by appear itself.
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	p.mu.Lock()
	var phones []string
	for id, rec := range p.recs {
		if rec.platform == "ios" || rec.state == "" {
			phones = append(phones, id)
		}
	}
	p.mu.Unlock()
	idle := map[string]bool{}
	first := map[string]time.Time{}
	for _, id := range phones {
		idle[id] = s.idleLocked(id)
		for _, e := range s.leases.scheduledOn(id) {
			if first[id].IsZero() || e.starts.Before(first[id]) {
				first[id] = e.starts
			}
		}
	}
	sort.Slice(phones, func(i, j int) bool {
		a, b := first[phones[i]], first[phones[j]]
		if a.IsZero() != b.IsZero() {
			return !a.IsZero()
		}
		if !a.Equal(b) {
			return a.Before(b)
		}
		return phones[i] < phones[j]
	})
	p.mu.Lock()
	defer p.mu.Unlock()
	p.cd.resetting, p.cd.draining, p.cd.waitLogged = false, false, false
	p.cd.last, p.cd.lastEnd, p.cd.lastErr = start, p.now(), ""
	p.cd.streak++
	p.cd.drainStart = time.Time{}
	if err != nil {
		p.cd.lastErr = oneLineReason(err.Error())
	}
	for _, id := range ids {
		if ep := p.episodes[id]; ep != nil {
			ep.resets++
			ep.drained = ep.drained || drained
		}
	}
	// The next due period's wedge may drain again; a device with no
	// record leaves the wedge: nothing prepares it again to clear it.
	p.cd.wedgeDrained = false
	p.pruneUnpreparedLocked()
	p.clearMarksLocked()
	if p.ctx.Err() != nil {
		return
	}
	var runs []prepRun
	for _, id := range phones {
		rec := p.recs[id]
		switch {
		case rec == nil || rec.running || rec.probing || p.usbHeldLocked(id):
		case !idle[id]:
			if rec.state == "" {
				p.inUseLocked(id, rec, "the CoreDevice reset")
			}
		default:
			runs = append(runs, p.beginLocked(id, rec, false))
		}
	}
	logger.Info("prepare: preparing %d iPhones again after the CoreDevice reset", len(runs))
	go func() {
		for _, r := range runs {
			r.run()
		}
	}()
	p.cdRefreshLocked(p.now())
}

// coreDeviceResetter is each preparer's reset; the package's tests put
// one there that never touches the machine's CoreDeviceService.
var coreDeviceResetter = resetCoreDevice

// errNotMacOS answers a reset off macOS, where there is no CoreDevice.
var errNotMacOS = errors.New("CoreDevice is on macOS only")

// resetCoreDevice kills the engine's own user's CoreDeviceService (pkill
// exits 1 when none runs, which is fine; another user's is never touched)
// and waits, up to coreDeviceAnswerMax, for `devicectl list devices` to
// answer through the one launchd starts again.
func resetCoreDevice(ctx context.Context) error {
	if runtime.GOOS != "darwin" {
		return errNotMacOS
	}
	args := []string{"-U", strconv.Itoa(os.Getuid()), "-x", "CoreDeviceService"}
	out, err := exec.CommandContext(ctx, "pkill", args...).CombinedOutput()
	var exit *exec.ExitError
	if err != nil && !(errors.As(err, &exit) && exit.ExitCode() == 1) {
		return fmt.Errorf("pkill %s: %v: %s", strings.Join(args, " "), err, strings.TrimSpace(string(out)))
	}
	deadline := time.Now().Add(coreDeviceAnswerMax)
	for {
		tctx, cancel := context.WithTimeout(ctx, coreDeviceAnswerTry)
		out, err := exec.CommandContext(tctx, "xcrun", "devicectl", "list", "devices", "-q").CombinedOutput()
		cancel()
		if err == nil {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("devicectl did not answer within %s of the restart: %v: %s", coreDeviceAnswerMax, err, oneLineReason(string(out)))
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(coreDeviceAnswerPause):
		}
	}
}

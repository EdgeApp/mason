package hubd

// prepare_reenumerate.go: recovering a shared USB iPhone that stays listed
// while Xcode cannot find its destination, or while its lockdown does not
// answer (unreachable.go), which wants no CoreDevice reset after it.
//
// A phone whose preparation failed on its destination (destinationFailure)
// at least usbFailedAge ago is re-enumerated on USB by the engine that owns
// its cable (pkg/usbreenum): it leaves USB, usbmux lists it again, and it
// is prepared again at once. A complete device listing looks for such a phone (considerRecovery) without calling usbmux
// and without the lease lock unless one is due. One phone is recovered at a
// time per worker, usbRecoveryGap apart, and with USB to itself until the
// phone is back (aloneOnUSB): no other phone's screen capture starts, stops
// or learns its capture device meanwhile. A phone's attempts form an
// episode: attempt 2 waits 5 minutes after attempt 1, attempt 3 15
// minutes after attempt 2, and each later one 30 minutes (usbGap). Once
// the third has not healed it, its machine wants a CoreDevice reset
// (prepare_coredevice.go). The episode ends when the phone is ready, or
// has been gone from the listings for more than usbAbsentEnd, or
// usbAbsentAfterRecovery when it left during its own recovery. A
// phone that is leased, attached, busy, owned by another daemon, running or
// probing, on the network only, or holding a kept screen capture is left
// alone.
//
// While a recovery runs on a phone (its recovery hold) nothing else
// prepares it, it is listed as preparing, a lease is refused 409 "is
// re-enumerating on USB", and a reservation whose start comes waits. The
// hold ends under s.leaseMu and p.mu, where the phone's record is decided;
// when the phone is unlisted then, the reservation waits up to
// usbRelistWait more for a listing to record it.

import (
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/phonestate"
	"github.com/devicelab-dev/maestro-runner/pkg/usbreenum"
)

const (
	// usbFailedAge is how old a destination failure is before its phone is
	// re-enumerated. One failure is enough: nothing prepares a failed phone
	// again within the wait (its retry is minutes away), so the wait only
	// keeps the re-enumeration from landing at the moment of the failure.
	usbFailedAge = 10 * time.Second
	// usbRecoveryGap is the least time between two recoveries' starts on
	// one worker.
	usbRecoveryGap = 30 * time.Second
	// usbBusySkip is how long a due phone that is not idle is passed over.
	usbBusySkip = 30 * time.Second
	// usbNotUSBSkip is how long a due phone usbmux does not list over USB
	// is passed over, so other due phones get their turn.
	usbNotUSBSkip = 5 * time.Minute
	// usbAbsentEnd is how long a phone is gone from the listings before
	// its episode ends.
	usbAbsentEnd = 30 * time.Second
	// usbAbsentAfterRecovery replaces usbAbsentEnd for an absence that
	// began during the phone's own recovery (it was still unlisted when the
	// hold ended): a phone slow to come back after its re-enumeration keeps
	// its attempt count, so it cannot start afresh at attempt 1 each time.
	usbAbsentAfterRecovery = 10 * time.Minute
	// usbRelistWait is how long after a recovery that ended with its phone
	// unlisted a reservation whose start has come waits for a listing to
	// record the phone (and then for its preparation): the restart's
	// lookup can miss a phone that is there, and the next listing prepares
	// it.
	usbRelistWait = 30 * time.Second
	// usbAttemptsMax is how many attempts an episode makes before its
	// machine wants a CoreDevice reset; attempts go on after it, usbGapLate
	// apart.
	usbAttemptsMax = 3
	// usbGapLate is the gap after each attempt from the third on.
	usbGapLate = 30 * time.Minute
)

// usbAttemptGap is how long after attempt n started attempt n+1 may run,
// for the first two.
var usbAttemptGap = [usbAttemptsMax]time.Duration{1: 5 * time.Minute, 2: 15 * time.Minute}

// usbGap is how long after attempt n (n >= 1) started attempt n+1 may run.
func usbGap(n int) time.Duration {
	if n < usbAttemptsMax {
		return usbAttemptGap[n]
	}
	return usbGapLate
}

// The relisting wait's bounds, the ones waitForRelisting in
// pkg/cli/ios_capture.go uses; variables for tests.
var (
	// usbPollEvery is how often usbmux is asked whether the phone is back.
	usbPollEvery = 250 * time.Millisecond
	// usbRelistMax bounds the wait, from the helper's return.
	usbRelistMax = 15 * time.Second
	// usbSettle is how long a relisted phone is left before preparation.
	usbSettle = 1500 * time.Millisecond
)

// destinationFailures are the words of xcodebuild's failures that mean it
// cannot use the phone's destination: the phone needs re-enumerating.
var destinationFailures = []string{
	"Unable to find a destination matching",
	"Unable to find a device matching",
	"Timed out waiting for all destinations",
}

// ineligibleUnfixable names, each by a phrase that says it, the states an
// ineligible destination's reason (the "Ineligible destination: <reason>"
// lines the WebDriverAgent runner carries from xcodebuild's log) can give
// that re-enumerating cannot fix: a phone unpaired or not trusted, with
// Developer Mode off, busy preparing for development (re-enumerating would
// start that over), locked, or on an OS this Xcode does not support. The
// phrases are Xcode's own (IDEFoundation's device ineligibility errors,
// DVTCoreDeviceCore's and DTDeviceKitBase's states and operations). None is
// a bare word: the reasons for a phone CoreDevice has lost while usbmux
// still lists it, the state re-enumerating fixes, carry hints that name
// those states, as "Browsing on the local area network for <name>. Ensure
// the device is unlocked and attached with a cable … The device must be
// opted into Developer Mode to connect wirelessly." and "<name> is busy:
// Connecting to <name>" do. Matched without case.
var ineligibleUnfixable = func() []*regexp.Regexp {
	phrases := []string{
		// Unpaired or not trusted.
		`\bis unpaired\b`, `\bnot (yet )?(been )?paired\b`,
		`pairing is (in progress|not supported)`,
		`\b(does not|doesn't|must) trust this (mac|computer)\b`,
		`\bdeclined to trust\b`, `\bis not trusted\b`, `\buntrusted\b`,
		`\btrust this computer\b`,
		// Developer Mode off.
		`\bdeveloper mode (is )?(disabled|turned off|off)\b`,
		`\b(enable|turn on) developer mode\b`,
		// Busy preparing for development: the operation opens the reason
		// or follows "is busy:" or "Device is busy (", so "There was an
		// error preparing <name> for development", which reattaching fixes,
		// is not one.
		`(^|[:(]\s*)(preparing .+ for development|preparing device support|copying shared cache|fetching debug symbols|extracting shared cache)`,
		// Locked.
		`\bis locked\b`, `\b(must|needs to) be unlocked\b`,
		`\bpasscode protected\b`, `\bwaiting for first unlock\b`,
		// An OS or platform this Xcode does not support.
		`\bnot supported by this version of xcode\b`,
		`\bmay not support the connected device\b`,
		`\btoo new for this xcode\b`, `\bdeployment target\b`,
		`\bunsupported (os|platform|sdk|product type|architecture)\b`,
		`\b(does not|doesn't) support\b`, `\bis not installed\b`,
	}
	out := make([]*regexp.Regexp, len(phrases))
	for i, p := range phrases {
		out[i] = regexp.MustCompile(`(?i)` + p)
	}
	return out
}()

// ineligiblePrefix starts each line of a runner error that gives
// xcodebuild's reason for an ineligible destination.
const ineligiblePrefix = "Ineligible destination: "

// destinationFailure reports whether a WebDriverAgent failure's whole text
// says xcodebuild cannot use the phone's destination for a reason
// re-enumerating can fix: none of its ineligible destinations' reasons
// names one of ineligibleUnfixable's states.
func destinationFailure(msg string) bool {
	found := false
	for _, f := range destinationFailures {
		if strings.Contains(msg, f) {
			found = true
			break
		}
	}
	return found && unfixableReason(msg) == ""
}

// unfixableReason is the ineligible destination's reason in a WebDriverAgent
// failure's whole text that gives one of ineligibleUnfixable's states, which
// neither re-enumerating nor a CoreDevice reset fixes; "" when none does.
func unfixableReason(msg string) string {
	for _, line := range strings.Split(msg, "\n") {
		reason, ok := strings.CutPrefix(strings.TrimSpace(line), ineligiblePrefix)
		if !ok {
			continue
		}
		for _, state := range ineligibleUnfixable {
			if state.MatchString(reason) {
				return reason
			}
		}
	}
	return ""
}

// usbEpisode is one phone's recovery attempts, from its first destination
// failure until it is ready or gone. It survives drop. Under p.mu.
type usbEpisode struct {
	attempts    int       // counted attempts
	lastAttempt time.Time // when the last counted attempt started
	inFlight    bool      // a recovery runs: the recovery hold
	heldSince   time.Time // when the recovery hold began
	// device is the phone as the listing showed it when the hold began:
	// a reservation by id takes it while usbmux does not list the phone.
	device      daemon.DeviceInfo
	absentSince time.Time // when the listings stopped listing the phone
	// absentInRecovery says the absence began during a recovery hold:
	// it ends the episode after usbAbsentAfterRecovery.
	absentInRecovery bool
	// notReadySince is when the listings began listing the phone not
	// ready (untrusted, or rebooted and locked); notReadyInRecovery says
	// that began during a recovery hold. Past absentEnd's spell for it the
	// phone no longer wants a CoreDevice reset (wantsReset).
	notReadySince      time.Time
	notReadyInRecovery bool
	// relistBy is set when the recovery ended with the phone unlisted: until
	// then a reservation whose start has come waits for a listing to record
	// the phone, and then for its preparation.
	relistBy time.Time
	stopped  bool // no attempts in this episode: the host cannot re-enumerate
	// notUSB is set when usbmux answered without the phone on USB (it is
	// on the network only), until an attempt finds it on USB: no
	// re-enumeration reaches it, so a destination failure wants a
	// CoreDevice reset at once (wantsReset).
	notUSB bool
	// wantsReset is set once a preparation failed on its destination after
	// its usbAttemptsMax attempt's hold ended, or while the phone is on the
	// network only (notUSB), and cleared by a failure on
	// anything else (a locked or untrusted phone), by the phone's no
	// longer being shared, or by its being listed not ready for longer
	// than a re-enumeration takes: its phone wants a CoreDevice reset
	// while its record, if it has one, is not ready. resets counts the resets run
	// while it wanted one; drained is set once one ran after a drain, or a
	// drain for it or for a wedge it was a member of ran its course, which no
	// later reset of this episode starts again (prepare_coredevice.go).
	wantsReset bool
	resets     int
	drained    bool
	// failedAfterReset is that a preparation begun after the last of those
	// resets failed on its destination too: a restart is next
	// (restart_auto.go).
	failedAfterReset bool
	skipUntil        time.Time // passed over until then
	// Logged once per episode.
	unsupportedLogged, keptLogged, notUSBLogged, busyLogged, keptRestartLogged bool
}

// absentEnd is how long the episode's phone may be gone from the
// listings before the episode ends.
func (ep *usbEpisode) absentEnd() time.Duration {
	return spellEnd(ep.absentInRecovery)
}

// spellEnd is how long a phone may be gone from the listings, or listed
// not ready, before that counts: usbAbsentEnd, or usbAbsentAfterRecovery
// when it began during a recovery hold.
func spellEnd(inRecovery bool) time.Duration {
	if inRecovery {
		return usbAbsentAfterRecovery
	}
	return usbAbsentEnd
}

// episodeLocked is id's episode, created when it has none: one created for a
// member of a wedge whose drain is spent has drained the machine with it.
// The caller holds p.mu.
func (p *preparer) episodeLocked(id string) *usbEpisode {
	ep := p.episodes[id]
	if ep == nil {
		ep = &usbEpisode{drained: p.cd.wedgeDrained && p.wedgeMemberLocked(id)}
		if p.episodes == nil {
			p.episodes = map[string]*usbEpisode{}
		}
		p.episodes[id] = ep
	}
	return ep
}

// usbHeldLocked reports whether a recovery holds id. The caller holds p.mu.
func (p *preparer) usbHeldLocked(id string) bool {
	ep := p.episodes[id]
	return ep != nil && ep.inFlight
}

// usbHeld reports whether a recovery holds id.
func (p *preparer) usbHeld(id string) bool {
	_, held := p.usbHeldSince(id)
	return held
}

// usbHeldSince is when the recovery that holds id began, and whether one
// holds it.
func (p *preparer) usbHeldSince(id string) (time.Time, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.usbHeldLocked(id) {
		return time.Time{}, false
	}
	return p.episodes[id].heldSince, true
}

// awaitingRelist reports whether a reservation on id whose start has come
// waits at now for a listing to record the phone: its last recovery ended
// with it unlisted less than usbRelistWait ago, and no listing has recorded
// it since.
func (p *preparer) awaitingRelist(id string, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	ep := p.episodes[id]
	return ep != nil && p.recs[id] == nil && now.Before(ep.relistBy)
}

// heldDevice is id as the listing showed it when the recovery that holds
// it began, and whether a recovery holds it.
func (p *preparer) heldDevice(id string) (daemon.DeviceInfo, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.usbHeldLocked(id) {
		return daemon.DeviceInfo{}, false
	}
	return p.episodes[id].device, true
}

// readyLocked ends id's episode: its preparation, or an attach of it,
// worked. The caller holds p.mu.
func (p *preparer) readyLocked(id string) {
	if ep := p.episodes[id]; ep != nil && !ep.inFlight {
		delete(p.episodes, id)
	}
}

// failedRetryLocked is when the tick retries id's failed preparation,
// failed at now: now plus p.retry, or, for a destination failure that
// follows attempt 1 or 2 of an episode that goes on, the next attempt's
// earliest time plus p.retry, so the recovery and its restart run first.
// From the third attempt on the 5-minute retry is never deferred. The
// caller holds p.mu.
func (p *preparer) failedRetryLocked(id string, now time.Time, destination bool) time.Time {
	ep := p.episodes[id]
	if !destination || ep == nil || ep.attempts == 0 || ep.attempts >= usbAttemptsMax || ep.stopped {
		return now.Add(p.retry)
	}
	next := ep.lastAttempt.Add(usbGap(ep.attempts))
	if next.Before(now) {
		next = now
	}
	return next.Add(p.retry)
}

// usbDueLocked reports whether rec's phone may be recovered at now by its
// record and episode alone: unreachable (unreachable.go), or failed on its
// destination at least usbFailedAge ago, nothing running, not a member of a
// latched CoreDevice wedge that the reset holds (cdHoldsLocked), and its
// episode neither stopped, passed over, in flight nor waiting out its backoff.
// The caller holds p.mu.
func (p *preparer) usbDueLocked(id string, rec *prepState, now time.Time) bool {
	unreachable := p.unreachableLocked(id)
	if rec == nil || rec.state != daemon.PrepFailed || !rec.destination && !unreachable || rec.running || rec.probing ||
		now.Sub(rec.failedAt) < usbFailedAge && !unreachable || p.wedgeMemberLocked(id) && p.cdHoldsLocked(id, now) {
		// A wedge member waits for a CoreDevice reset that is about to run:
		// a re-enumeration would prepare it again before the reset ran.
		return false
	}
	ep := p.episodes[id]
	if ep == nil {
		return true
	}
	if ep.stopped || ep.inFlight || now.Before(ep.skipUntil) {
		return false
	}
	if ep.attempts == 0 {
		return true
	}
	// Attempt n+1: its gap has passed and preparation failed again since
	// attempt n; an unreachable phone is not prepared, and still silent.
	return !now.Before(ep.lastAttempt.Add(usbGap(ep.attempts))) && (unreachable || !rec.failedAt.Before(ep.lastAttempt))
}

// gateLocked reports whether the worker may start a recovery at now: none
// runs and the last started at least usbRecoveryGap ago. The caller holds
// p.mu.
func (p *preparer) gateLocked(now time.Time) bool {
	return !p.recovering && !p.cd.resetting && (p.lastRecovery.IsZero() || now.Sub(p.lastRecovery) >= usbRecoveryGap)
}

// considerRecovery runs after a complete listing devs: it follows each
// episode's phone's absence, and starts the recovery of the oldest due
// phone. It calls no usbmux, and takes s.leaseMu only for a phone the
// in-memory checks find due.
func (p *preparer) considerRecovery(devs []daemon.DeviceInfo) {
	listed, ready := map[string]bool{}, map[string]bool{}
	var phones []daemon.DeviceInfo
	for _, d := range devs {
		listed[d.ID] = true
		ready[d.ID] = d.Ready
		if d.Platform == "ios" && d.Kind == "device" && (d.Ready || d.Fault == phonestate.FaultUnreachable) && p.s.preparable(d) {
			phones = append(phones, d)
		}
	}
	now := p.now()
	type candidate struct {
		d        daemon.DeviceInfo
		failedAt time.Time
	}
	var due []candidate
	p.mu.Lock()
	if p.cd.resetting {
		// The reset can drop phones off the listings for a moment: no
		// absence counts, and nothing is recovered, until it is done.
		p.mu.Unlock()
		return
	}
	for id, ep := range p.episodes {
		switch {
		case listed[id]:
			ep.absentSince, ep.absentInRecovery = time.Time{}, false
		case ep.absentSince.IsZero():
			ep.absentSince, ep.absentInRecovery = now, ep.inFlight
		case !ep.inFlight && now.Sub(ep.absentSince) > ep.absentEnd():
			delete(p.episodes, id)
			continue
		}
		p.followNotReadyLocked(id, ep, listed[id] && !ready[id], now)
	}
	p.followDestNotReadyLocked(listed, ready, now)
	// A device that went off or was unplugged lowers the threshold, which
	// the failures already noted may then reach.
	p.wedgeCheckLocked(now)
	p.followUnhealedLocked(listed, now)
	p.cdRefreshLocked(now)
	if p.gateLocked(now) {
		for _, d := range phones {
			if rec := p.recs[d.ID]; p.usbDueLocked(d.ID, rec, now) {
				due = append(due, candidate{d, rec.failedAt})
			}
		}
	}
	p.mu.Unlock()
	if len(due) == 0 {
		return
	}
	sort.Slice(due, func(i, j int) bool {
		if !due[i].failedAt.Equal(due[j].failedAt) {
			return due[i].failedAt.Before(due[j].failedAt)
		}
		return due[i].d.ID < due[j].d.ID
	})
	for _, c := range due {
		// A kept capture would be lost, and losing it can drop the Mac's
		// other iPhones off usbmux.
		if p.keptCapture(c.d.ID) {
			p.mu.Lock()
			ep := p.episodeLocked(c.d.ID)
			first := !ep.keptLogged
			ep.keptLogged = true
			p.mu.Unlock()
			if first {
				logger.Info("prepare %s: USB recovery skipped: a screen capture is kept running for it", c.d.ID)
			}
			continue
		}
		p.startRecovery(c.d, now)
		return
	}
}

// followNotReadyLocked follows id's spell of being listed not ready
// (notReady): one that outlasts a re-enumeration (spellEnd) ends its want
// of a CoreDevice reset, as unsharing it does. A phone left untrusted, or
// rebooted and not yet unlocked, needs a person, not a restart of
// CoreDeviceService; nothing prepares it while it is not ready, so only a
// later preparation that fails on its destination wants the reset again.
// The caller holds p.mu and refreshes the reset's state.
func (p *preparer) followNotReadyLocked(id string, ep *usbEpisode, notReady bool, now time.Time) {
	switch {
	case !notReady:
		ep.notReadySince, ep.notReadyInRecovery = time.Time{}, false
	case ep.notReadySince.IsZero():
		ep.notReadySince, ep.notReadyInRecovery = now, ep.inFlight
	case ep.wantsReset && !ep.inFlight && now.Sub(ep.notReadySince) > spellEnd(ep.notReadyInRecovery):
		ep.wantsReset = false
		p.forgetDestinationLocked(id)
		logger.Info("prepare %s: listed not ready since %s (not trusted, or locked since a reboot); it no longer wants a CoreDevice reset, until a preparation fails on its destination again",
			id, ep.notReadySince.UTC().Format(time.RFC3339))
	}
}

// startRecovery checks due phone d, as the listing shows it, again under
// s.leaseMu and p.mu and, when it is still due and idle, puts it under the
// recovery hold and starts its recovery. A phone that is not idle is
// passed over for usbBusySkip.
func (p *preparer) startRecovery(d daemon.DeviceInfo, now time.Time) {
	id := d.ID
	if p.recoveryLock != nil {
		p.recoveryLock()
	}
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	idle := s.idleLocked(id)
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs[id]
	if !p.gateLocked(now) || !p.usbDueLocked(id, rec, now) || p.ctx.Err() != nil {
		return
	}
	ep := p.episodeLocked(id)
	if !idle {
		ep.skipUntil = now.Add(usbBusySkip)
		if !ep.busyLogged {
			ep.busyLogged = true
			logger.Info("prepare %s: USB recovery waits: the phone is in use", id)
		}
		return
	}
	ep.inFlight, ep.heldSince, ep.device, p.recovering, p.lastRecovery = true, now, d, true, now
	p.runs.add()
	go p.recover(id, ep, rec.reason)
}

// recover re-enumerates id on USB, waits for usbmux to list it again and
// prepares it again; it ends the recovery hold. On a host that cannot
// re-enumerate it stops the episode, counting and preparing nothing: the
// phone keeps the 5-minute retry.
func (p *preparer) recover(id string, ep *usbEpisode, reason string) {
	defer p.runs.done()
	if err := p.usbSupport(); err != nil {
		p.mu.Lock()
		ep.stopped = true
		first := !ep.unsupportedLogged
		ep.unsupportedLogged = true
		p.mu.Unlock()
		if first {
			logger.Info("prepare %s: USB recovery is not available on this host (%v)", id, err)
		}
		p.endWithoutAttempt(id, ep)
		return
	}
	release := p.aloneOnUSB(p.ctx, id)
	if p.ctx.Err() != nil { // the hub stopped during the wait
		release()
		p.endWithoutAttempt(id, ep)
		return
	}
	before, onUSB, listErr := usbreenum.DeviceID(id)
	if !onUSB {
		release()
		p.mu.Lock()
		first := !ep.notUSBLogged
		ep.notUSBLogged = true
		ep.skipUntil = p.now().Add(usbNotUSBSkip)
		if listErr == nil {
			// usbmux answered without it on USB: it is on the network
			// only, which no re-enumeration reaches, so its destination
			// failure wants the CoreDevice reset now.
			ep.notUSB = true
			if rec := p.recs[id]; rec != nil && rec.state == daemon.PrepFailed && rec.destination && !ep.wantsReset {
				ep.wantsReset = true
				logger.Warn("prepare %s: on the network only, and its preparation failed on its destination; it wants a CoreDevice reset", id)
				p.cdRefreshLocked(p.now())
			}
		}
		p.mu.Unlock()
		if first && listErr != nil {
			logger.Info("prepare %s: USB recovery skipped: %v", id, listErr)
		} else if first {
			logger.Info("prepare %s: USB recovery skipped: usbmux does not list it over USB", id)
		}
		p.endWithoutAttempt(id, ep)
		return
	}
	p.mu.Lock()
	if ep.notUSB {
		// On USB again: USB recovery applies, and the reset is wanted
		// after its usbAttemptsMax attempt, as for any USB phone: still,
		// when those are already spent.
		ep.notUSB = false
		ep.wantsReset = ep.wantsReset && ep.attempts >= usbAttemptsMax
		p.cdRefreshLocked(p.now())
	}
	ep.attempts++
	ep.lastAttempt = p.now()
	attempt := ep.attempts
	p.mu.Unlock()
	logger.Info("prepare %s: re-enumerating USB after %s (attempt %d)", id, reason, attempt)
	res, err := p.reenumerate(p.ctx, id)
	if err != nil {
		logger.Warn("prepare %s: USB re-enumeration failed: %v", id, err)
	} else {
		how := "plain open"
		if res.Seized {
			how = "seized"
		}
		logger.Info("prepare %s: USB re-enumerated (%s)", id, how)
		p.waitRelisted(id, before)
	}
	release()
	p.restart(id, ep)
}

// waitRelisted waits, at most usbRelistMax, for usbmux to list id over USB
// again after a re-enumeration, then usbSettle more. The helper returns
// before the device's service is torn down, so the old entry can still be
// listed at first: the phone is back once its DeviceID differs from
// before, or once it is listed after a poll whose listing answered without
// it. A listing that failed or did not answer says nothing of the drop.
func (p *preparer) waitRelisted(id string, before int) {
	deadline := time.Now().Add(usbRelistMax)
	gone := false
	for {
		if !p.sleep(usbPollEvery) {
			return
		}
		devID, on, err := usbreenum.DeviceID(id)
		if on && (devID != before || gone) {
			p.sleep(usbSettle)
			return
		}
		if !on && err == nil {
			gone = true
		}
		if !time.Now().Before(deadline) {
			logger.Info("prepare %s: usbmux did not list it again within %v", id, usbRelistMax)
			return
		}
	}
}

// sleep waits d, or until the hub stops; false then.
func (p *preparer) sleep(d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-p.ctx.Done():
		return false
	}
}

// endWithoutAttempt ends the recovery hold of a phone no attempt was made on
// (usbmux does not list it over USB, the host cannot re-enumerate, or the hub
// stopped first): a failed record stays for the tick's retry, unless an attach
// worked during the hold (workedInRecoveryLocked), and a record a reappearance
// made during the hold is prepared when the phone is idle.
func (p *preparer) endWithoutAttempt(id string, ep *usbEpisode) {
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	idle := s.idleLocked(id)
	p.mu.Lock()
	defer p.mu.Unlock()
	ep.inFlight, p.recovering = false, false
	p.workedInRecoveryLocked(id)
	rec := p.recs[id]
	if rec == nil || rec.state != "" || p.ctx.Err() != nil {
		return
	}
	if idle {
		logger.Info("prepare %s: preparing the %s phone that appeared", id, rec.platform)
		p.startLocked(id, rec, false)
		return
	}
	p.inUseLocked(id, rec, "its USB recovery ended")
}

// workedInRecoveryLocked follows the end of id's recovery hold when nothing
// prepares the phone after it: an attach that worked during the hold, its last
// answer, ends its episode and readies its failed record. The last answer of a
// phone that is unreachable is from before. The caller holds p.mu.
func (p *preparer) workedInRecoveryLocked(id string) {
	if p.last[id].State != daemon.PrepReady || p.unreachableLocked(id) {
		return
	}
	p.readyLocked(id)
	if rec := p.recs[id]; rec != nil && rec.state == daemon.PrepFailed && !rec.running {
		p.readyAgainLocked(id, rec, p.now())
		p.cdRefreshLocked(p.now())
	}
}

// restart ends the recovery hold and prepares id again: the registry is
// read with no lock held (the hold still refuses a lease and a Retry
// meanwhile), then the record is decided under s.leaseMu and p.mu.
func (p *preparer) restart(id string, ep *usbEpisode) {
	d, there := p.s.Registry().Lookup(id)
	there = there && p.s.preparable(d) && p.s.sharedInfo(d)
	listed := there && d.Ready
	silent := there && !listed && d.Fault == phonestate.FaultUnreachable
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	idle := s.idleLocked(id)
	p.mu.Lock()
	defer p.mu.Unlock()
	ep.inFlight, p.recovering = false, false
	if p.ctx.Err() != nil {
		return
	}
	if listed || silent {
		ep.absentSince, ep.absentInRecovery, ep.relistBy = time.Time{}, false, time.Time{}
	} else {
		// Unlisted as its recovery ends: it left during it, whether or
		// not a listing has seen it gone yet. A reservation whose start
		// has come waits for the listing that records it.
		if ep.absentSince.IsZero() {
			ep.absentSince = p.now()
		}
		ep.absentInRecovery, ep.relistBy = true, p.now().Add(usbRelistWait)
	}
	rec := p.recs[id]
	if listed {
		p.answersLocked(id)
	}
	switch {
	case silent && p.unreachableLocked(id):
		logger.Info("prepare %s: still does not answer after USB re-enumeration", id)
	case !listed:
		// The listing that lists it again finds no record and prepares it.
		// A failed record goes too: the lookup can miss a phone that is
		// there (usbmuxd fails or answers slowly right after a
		// re-enumeration) or run during a drop no listing saw, and a
		// failed record the listings never drop would wait for its retry.
		// Its hold is over and nothing runs on it. A reservation whose
		// start has come waits for that listing, up to usbRelistWait
		// (awaitingRelist), so it starts on a prepared phone.
		if rec != nil && (rec.state == "" || rec.state == daemon.PrepFailed && !rec.running) {
			delete(p.recs, id)
			rec.end()
			logger.Info("prepare %s: not listed after USB re-enumeration; it is prepared when it is listed again", id)
			p.cdRefreshLocked(p.now())
		}
	case !idle:
		p.workedInRecoveryLocked(id)
		switch {
		case rec == nil:
			// The listing that lists it next records it in use.
			logger.Info("prepare %s: in use after USB re-enumeration; it is recorded when it is listed again", id)
		case rec.state == "":
			p.inUseLocked(id, rec, "its USB recovery ended")
			logger.Info("prepare %s: in use after USB re-enumeration; it is prepared again once it is idle", id)
		case rec.state == daemon.PrepFailed:
			// Its failed record waits for its retry, which an attempt
			// may have deferred past the next one.
			logger.Info("prepare %s: in use after USB re-enumeration; its failed preparation is retried at %s", id, rec.retryAt.UTC().Format(time.RFC3339))
		}
	case rec != nil && (rec.running || rec.probing):
		// A Retry got there first.
	default:
		if rec == nil {
			rec = &prepState{platform: d.Platform}
			p.recs[id] = rec
		}
		logger.Info("prepare %s: preparing again after USB re-enumeration", id)
		p.startLocked(id, rec, false)
	}
}

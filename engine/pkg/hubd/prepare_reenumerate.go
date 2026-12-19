package hubd

// prepare_reenumerate.go: recovering a shared USB iPhone that stays listed
// while Xcode cannot find its destination.
//
// A phone whose preparation failed on its destination (destinationFailure)
// at least usbFailedAge ago is re-enumerated on USB by the engine that owns
// its cable (reenumerateUSB, usb_reenumerate.go): it leaves USB, usbmux
// lists it again, and it is prepared again at once. A complete device
// listing looks for such a phone (considerRecovery) without calling usbmux
// and without the lease lock unless one is due. One phone is recovered at a
// time per worker, usbRecoveryGap apart. A phone's attempts form an
// episode: attempt 2 waits usbAttemptGap[1] after attempt 1, attempt 3
// usbAttemptGap[2] after attempt 2, and none follows the third until the
// phone has been gone from the listings for more than usbAbsentEnd. A
// phone that is leased, attached, busy, owned by another daemon, running or
// probing, on the network only, or holding a kept screen capture is left
// alone.
//
// While a recovery runs on a phone (its recovery hold) nothing else
// prepares it, and a lease is refused 409 "is re-enumerating on USB". The
// hold ends under s.leaseMu and p.mu, where the phone's record is decided.

import (
	"errors"
	"sort"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

const (
	// usbFailedAge is how old a destination failure is before its phone is
	// re-enumerated: one transient xcodebuild miss does not yank the cable.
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
	// usbAttemptsMax is how many attempts an episode makes.
	usbAttemptsMax = 3
)

// usbAttemptGap is how long after attempt n started attempt n+1 may run.
var usbAttemptGap = [usbAttemptsMax]time.Duration{1: 5 * time.Minute, 2: 15 * time.Minute}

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

// destinationFailure reports whether a WebDriverAgent failure's whole text
// says xcodebuild cannot use the phone's destination.
func destinationFailure(msg string) bool {
	for _, f := range destinationFailures {
		if strings.Contains(msg, f) {
			return true
		}
	}
	return false
}

// usbEpisode is one phone's recovery attempts, from its first destination
// failure until it is ready or gone. It survives drop. Under p.mu.
type usbEpisode struct {
	attempts    int       // counted attempts
	lastAttempt time.Time // when the last counted attempt started
	inFlight    bool      // a recovery runs: the recovery hold
	absentSince time.Time // when the listings stopped listing the phone
	stopped     bool      // no more attempts in this episode
	skipUntil   time.Time // passed over until then
	// Logged once per episode.
	unsupportedLogged, keptLogged, notUSBLogged bool
}

// episodeLocked is id's episode, created when it has none. The caller
// holds p.mu.
func (p *preparer) episodeLocked(id string) *usbEpisode {
	ep := p.episodes[id]
	if ep == nil {
		ep = &usbEpisode{}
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
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.usbHeldLocked(id)
}

// readyLocked ends id's episode: its preparation worked. The caller holds
// p.mu.
func (p *preparer) readyLocked(id string) {
	if ep := p.episodes[id]; ep != nil && !ep.inFlight {
		delete(p.episodes, id)
	}
}

// failedRetryLocked is when the tick retries id's failed preparation,
// failed at now: now plus p.retry, or, for a destination failure that
// follows a counted attempt of an episode that goes on, the next attempt's
// earliest time plus p.retry, so the recovery and its restart run first.
// The caller holds p.mu.
func (p *preparer) failedRetryLocked(id string, now time.Time, destination bool) time.Time {
	ep := p.episodes[id]
	if !destination || ep == nil || ep.attempts == 0 || ep.stopped {
		return now.Add(p.retry)
	}
	next := ep.lastAttempt.Add(usbAttemptGap[ep.attempts])
	if next.Before(now) {
		next = now
	}
	return next.Add(p.retry)
}

// usbDueLocked reports whether rec's phone may be recovered at now by its
// record and episode alone: failed on its destination at least
// usbFailedAge ago, nothing running, and its episode neither stopped,
// passed over, in flight nor waiting out its backoff. The caller holds
// p.mu.
func (p *preparer) usbDueLocked(id string, rec *prepState, now time.Time) bool {
	if rec == nil || rec.state != daemon.PrepFailed || !rec.destination || rec.running || rec.probing ||
		now.Sub(rec.failedAt) < usbFailedAge {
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
	// attempt n.
	return ep.attempts < usbAttemptsMax && !now.Before(ep.lastAttempt.Add(usbAttemptGap[ep.attempts])) &&
		!rec.failedAt.Before(ep.lastAttempt)
}

// gateLocked reports whether the worker may start a recovery at now: none
// runs and the last started at least usbRecoveryGap ago. The caller holds
// p.mu.
func (p *preparer) gateLocked(now time.Time) bool {
	return !p.recovering && (p.lastRecovery.IsZero() || now.Sub(p.lastRecovery) >= usbRecoveryGap)
}

// considerRecovery runs after a complete listing devs: it follows each
// episode's phone's absence, and starts the recovery of the oldest due
// phone. It calls no usbmux, and takes s.leaseMu only for a phone the
// in-memory checks find due.
func (p *preparer) considerRecovery(devs []daemon.DeviceInfo) {
	listed := map[string]bool{}
	var phones []daemon.DeviceInfo
	for _, d := range devs {
		listed[d.ID] = true
		if d.Platform == "ios" && d.Kind == "device" && d.Ready && p.s.preparable(d) {
			phones = append(phones, d)
		}
	}
	now := p.now()
	type candidate struct {
		id       string
		failedAt time.Time
	}
	var due []candidate
	p.mu.Lock()
	for id, ep := range p.episodes {
		switch {
		case listed[id]:
			ep.absentSince = time.Time{}
		case ep.absentSince.IsZero():
			ep.absentSince = now
		case now.Sub(ep.absentSince) > usbAbsentEnd && !ep.inFlight:
			delete(p.episodes, id)
		}
	}
	if p.gateLocked(now) {
		for _, d := range phones {
			if rec := p.recs[d.ID]; p.usbDueLocked(d.ID, rec, now) {
				due = append(due, candidate{d.ID, rec.failedAt})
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
		return due[i].id < due[j].id
	})
	for _, c := range due {
		// A kept capture would be lost, and losing it can drop the Mac's
		// other iPhones off usbmux.
		if p.keptCapture(c.id) {
			p.mu.Lock()
			ep := p.episodeLocked(c.id)
			first := !ep.keptLogged
			ep.keptLogged = true
			p.mu.Unlock()
			if first {
				logger.Info("prepare %s: USB recovery skipped: a screen capture is kept running for it", c.id)
			}
			continue
		}
		p.startRecovery(c.id, now)
		return
	}
}

// startRecovery checks due phone id again under s.leaseMu and p.mu and,
// when it is still due and idle, puts it under the recovery hold and starts
// its recovery. A phone that is not idle is passed over for usbBusySkip.
func (p *preparer) startRecovery(id string, now time.Time) {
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
		logger.Info("prepare %s: USB recovery waits: the phone is in use", id)
		return
	}
	ep.inFlight, p.recovering, p.lastRecovery = true, true, now
	p.runs.add()
	go p.recover(id, ep, rec.reason)
}

// recover re-enumerates id on USB, waits for usbmux to list it again and
// prepares it again; it ends the recovery hold.
func (p *preparer) recover(id string, ep *usbEpisode, reason string) {
	defer p.runs.done()
	before, onUSB := usbDeviceID(id)
	if !onUSB {
		p.mu.Lock()
		first := !ep.notUSBLogged
		ep.notUSBLogged = true
		ep.skipUntil = p.now().Add(usbNotUSBSkip)
		p.mu.Unlock()
		if first {
			logger.Info("prepare %s: USB recovery skipped: usbmux does not list it over USB", id)
		}
		p.endNotOnUSB(id, ep)
		return
	}
	p.mu.Lock()
	ep.attempts++
	ep.lastAttempt = p.now()
	attempt := ep.attempts
	if attempt >= usbAttemptsMax {
		// Stopped before the call: the restart can fail at once, and its
		// failure must see the episode stopped.
		ep.stopped = true
	}
	p.mu.Unlock()
	logger.Info("prepare %s: re-enumerating USB after %s (attempt %d)", id, reason, attempt)
	res, err := p.reenumerate(p.ctx, id)
	switch {
	case errors.Is(err, errUSBUnsupported):
		p.mu.Lock()
		ep.attempts--
		ep.stopped = true
		first := !ep.unsupportedLogged
		ep.unsupportedLogged = true
		p.mu.Unlock()
		if first {
			logger.Info("prepare %s: USB recovery is not available on this host (%v)", id, err)
		}
		attempt = 0
	case err != nil:
		logger.Warn("prepare %s: USB re-enumeration failed: %v", id, err)
	default:
		how := "plain open"
		if res.seized {
			how = "seized"
		}
		logger.Info("prepare %s: USB re-enumerated (%s)", id, how)
		p.waitRelisted(id, before)
	}
	p.restart(id, ep)
	if attempt >= usbAttemptsMax {
		logger.Info("prepare %s: USB recovery stopped after %d attempts", id, usbAttemptsMax)
	}
}

// waitRelisted waits, at most usbRelistMax, for usbmux to list id over USB
// again after a re-enumeration, then usbSettle more. The helper returns
// before the device's service is torn down, so the old entry can still be
// listed at first: the phone is back once its DeviceID differs from
// before, or once it is listed after a poll that did not list it.
func (p *preparer) waitRelisted(id string, before int) {
	deadline := time.Now().Add(usbRelistMax)
	gone := false
	for {
		if !p.sleep(usbPollEvery) {
			return
		}
		devID, on := usbDeviceID(id)
		if on && (devID != before || gone) {
			p.sleep(usbSettle)
			return
		}
		if !on {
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

// endNotOnUSB ends the recovery hold of a phone usbmux does not list over
// USB: a failed record stays for the tick's retry, and a record a
// reappearance made during the hold is prepared when the phone is idle.
func (p *preparer) endNotOnUSB(id string, ep *usbEpisode) {
	s := p.s
	s.leaseMu.Lock()
	defer s.leaseMu.Unlock()
	idle := s.idleLocked(id)
	p.mu.Lock()
	defer p.mu.Unlock()
	ep.inFlight, p.recovering = false, false
	rec := p.recs[id]
	if rec == nil || rec.state != "" || p.ctx.Err() != nil {
		return
	}
	if idle {
		logger.Info("prepare %s: preparing the %s phone that appeared", id, rec.platform)
		p.startLocked(id, rec, false)
		return
	}
	p.inUseLocked(id, rec)
}

// restart ends the recovery hold and prepares id again: the registry is
// read with no lock held (the hold still refuses a lease and a Retry
// meanwhile), then the record is decided under s.leaseMu and p.mu.
func (p *preparer) restart(id string, ep *usbEpisode) {
	d, listed := p.s.Registry().Lookup(id)
	listed = listed && d.Ready && p.s.preparable(d) && p.s.sharedInfo(d)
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
	if listed {
		ep.absentSince = time.Time{}
	}
	rec := p.recs[id]
	switch {
	case !listed:
		// The listing that lists it again finds no record and prepares it;
		// a failed record stays until the listings drop it.
		if rec != nil && rec.state == "" {
			delete(p.recs, id)
			logger.Info("prepare %s: not listed after USB re-enumeration; it is prepared when it is listed again", id)
		}
	case !idle:
		if rec != nil && rec.state == "" {
			p.inUseLocked(id, rec)
		}
		logger.Info("prepare %s: in use after USB re-enumeration; it is prepared again once it is idle", id)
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

// inUseLocked gives a record a reappearance made during a recovery hold
// the form appear gives a phone in use: ready, its address read once it is
// idle. The caller holds p.mu.
func (p *preparer) inUseLocked(id string, rec *prepState) {
	rec.state, rec.step, rec.reason, rec.retryAt, rec.address = daemon.PrepReady, "", "", p.now(), nil
	logger.Info("prepare %s: in use as its USB recovery ended; its address is read once it is idle", id)
}

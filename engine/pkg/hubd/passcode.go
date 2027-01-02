package hubd

// Whether a phone has a passcode, which decides whether it can be restarted
// without a person. It is read from a phone that is ready and idle, outside
// every lock and lane, one phone at a time: once it has been used since the
// last reading, and once a day. A reading that fails changes nothing.

import (
	"context"
	"slices"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/phonerestart"
)

// passcodeStale is how long a reading stands on a phone that nobody uses.
const passcodeStale = 24 * time.Hour

// passcodesSoon has the passcodes that are due read.
func (p *preparer) passcodesSoon() {
	select {
	case p.readPasscodes <- struct{}{}:
	default: // it is to be woken already
	}
}

// watchPasscodes reads the passcodes that are due each time it is woken, until
// ctx ends.
func (p *preparer) watchPasscodes(ctx context.Context) {
	tried := map[string]time.Time{}
	for {
		select {
		case <-ctx.Done():
			return
		case <-p.ctx.Done():
			return
		case <-p.readPasscodes:
			p.readDuePasscodes(tried)
		}
	}
}

// readDuePasscodes reads the passcode of each phone that is due. tried is when
// each phone's reading last failed: it is tried again p.retry later.
func (p *preparer) readDuePasscodes(tried map[string]time.Time) {
	p.runs.add()
	defer p.runs.done()
	p.mu.Lock()
	var ids []string
	for id := range p.recs {
		ids = append(ids, id)
	}
	p.mu.Unlock()
	slices.Sort(ids)
	for _, id := range ids {
		if at, ok := tried[id]; ok && p.now().Before(at.Add(p.retry)) {
			continue
		}
		android, due := p.passcodeDue(id)
		if !due {
			continue
		}
		delete(tried, id)
		uses := p.s.restarts.usesOf(id)
		code, err := p.phones.Passcode(p.ctx, phonerestart.Phone{ID: id, Android: android})
		if p.ctx.Err() != nil {
			return
		}
		if err != nil {
			tried[id] = p.now()
			logger.Info("prepare %s: whether it has a passcode could not be read: %v", id, err)
			continue
		}
		if android {
			p.mu.Lock()
			p.reachedLocked(id)
			p.mu.Unlock()
		}
		used := p.s.restarts.usesOf(id) != uses
		if p.s.restarts.edit(id, func(facts *phoneFacts) {
			facts.Passcode, facts.PasscodeAt, facts.UsedSince = code, p.now().UTC().Truncate(time.Second), used
		}) {
			p.s.restarts.save()
		}
	}
}

// passcodeDue reports whether phone id, an Android phone or not, is ready and
// idle and its passcode is to be read.
func (p *preparer) passcodeDue(id string) (android, due bool) {
	facts := p.s.restarts.of(id)
	if facts.Passcode != "" && !facts.UsedSince && p.now().Before(facts.PasscodeAt.Add(passcodeStale)) {
		return false, false
	}
	p.s.leaseMu.Lock()
	idle := p.s.idleLocked(id)
	p.s.leaseMu.Unlock()
	p.mu.Lock()
	defer p.mu.Unlock()
	rec := p.recs[id]
	if !idle || rec == nil {
		return false, false
	}
	return rec.platform == "android", rec.state == daemon.PrepReady && !rec.running && !rec.probing && !rec.wakeQueued
}

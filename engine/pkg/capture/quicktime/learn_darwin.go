//go:build darwin

package quicktime

// learn_darwin.go: a learning run. It holds the USB gate alone, re-enumerates
// the phone at most once, and follows the capture list and usbmux until the
// phone is back, when learn.go's rules say what that proved.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/usbreenum"
)

// The limits of a learning run (variables so the tests can shorten them).
// usbreenum bounds the program itself, at 10 s.
var (
	// stillWait bounds the wait for a quiet capture list that is not empty,
	// with the phone on USB, before the re-enumeration.
	stillWait = 10 * time.Second
	// followWait bounds the return of the phone and its capture device after
	// it.
	followWait = 15 * time.Second
	// followPoll is the pace of usbmux listings meanwhile.
	followPoll = 250 * time.Millisecond
	// aloneWait bounds Alone's wait. It outlasts any one learning run, which
	// ends within 46 s: stillWait, 11 s for the program, followWait, openHold
	// and closedWait.
	aloneWait = time.Minute
)

// Alone gives the USB recovery of the phone udid, which re-enumerates it
// outside this package, USB to itself as a learning run has it: no run, open
// or stop of this process goes on until release, and no run or open of another
// one. It waits for its turn for aloneWait at most and then answers without
// one, so a broken phone can always be recovered; a run that this disturbs
// proves nothing and fails. A turn it got in this process alone it keeps.
func Alone(ctx context.Context, udid string) (release func()) { return Default().alone(ctx, udid) }

func (h *Host) alone(ctx context.Context, udid string) (release func()) {
	s := &source{h: h, udid: udid, failed: make(chan struct{})}
	release = func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		h.releaseLocked(s)
	}
	wait, cancel := context.WithTimeout(ctx, aloneWait)
	defer cancel()
	err := s.queue(wait, gateLearn)
	if err == nil {
		return release
	}
	h.mu.Lock()
	granted := s.gate != nil && s.gate.granted
	h.mu.Unlock()
	if !granted {
		release()
	}
	switch {
	case ctx.Err() != nil: // the caller does not go on
	case granted:
		logger.Warn("capture: the USB recovery of %s goes on without the USB lock, which another process on this Mac has: %v", udid, err)
	default:
		logger.Warn("capture: the USB recovery of %s has no turn on USB and goes on without: %v", udid, err)
	}
	return release
}

// learn finds the phone's capture device by re-enumerating the phone, unless
// a rule matches it first. The caller holds the USB gate alone.
func (s *source) learn(ctx context.Context) (captureDevice, string, error) {
	h := s.h
	known := h.remembered(s.udid)
	h.mu.Lock()
	defer h.mu.Unlock()
	s.ev.known = known
	d, match, err := s.settleLocked(ctx)
	if match != "" || err != nil {
		return d, match, err
	}

	l := newLearning(s.udid, s.ev.names[s.udid], s.ev.usb.now, s.helper.devices)
	s.learning, s.running = l, true
	h.mu.Unlock()
	res, err := s.reenumerate(ctx)
	h.mu.Lock()
	ended := h.cfg.now()
	s.running = false
	if !errors.Is(err, usbreenum.ErrNotStarted) {
		s.found, s.at = true, ended
	}
	h.notifyLocked()
	switch {
	case s.err != nil || s.closed:
		h.releaseLocked(s)
		if s.err == nil {
			return d, "", errClosed
		}
		return d, "", s.err
	case ctx.Err() != nil:
		return d, "", ctx.Err()
	case errors.Is(err, usbreenum.ErrNotStarted):
		logger.Warn("capture %s: its capture device cannot be learned, so its name decides: %v", s.udid, err)
		s.ev.learnErr = err
		d, err = s.byName()
		return d, matchName, err
	case err != nil:
		return d, "", s.ev.missing("re-enumerating it on USB failed: " + err.Error())
	}
	logger.Info("capture %s: re-enumerated on USB to learn its capture device (seized: %v)", s.udid, res.Seized)

	why, err := s.followLocked(ctx, ended)
	s.learning = nil // l is complete
	if err != nil {
		return d, "", err
	}
	id := ""
	if why == "" {
		h.mu.Unlock()
		id, why = h.conclude(l)
		h.mu.Lock()
	}
	s.ev.see(s.helper.devices)
	if why != "" {
		return d, "", s.ev.missing("re-enumerating it on USB proved nothing: " + why)
	}
	s.ev.known = id
	for _, d = range s.helper.devices {
		if d.ID == id {
			return d, matchLearned, nil
		}
	}
	return captureDevice{}, "", s.ev.missing("its capture device left again")
}

// settleLocked waits until the capture list has been quiet for quietWait,
// counted from the last open or stop too since either can drop other phones off
// USB a moment later, and a listing made then has the phone. An empty list is
// waited out: a run from it could prove nothing. It answers a match when a rule
// applies, and an error after stillWait.
func (s *source) settleLocked(ctx context.Context) (d captureDevice, match string, err error) {
	h, hp := s.h, s.helper
	begin := h.cfg.now()
	limit := begin.Add(stillWait)
	for {
		if s.err != nil {
			return d, "", s.err
		}
		s.ev.see(hp.devices)
		if d, match = s.ev.byID(); match != "" {
			return d, match, nil
		}
		now := h.cfg.now()
		quietAt := later(hp.listedAt, h.movedAt).Add(quietWait)
		quiet := !now.Before(quietAt)
		if quiet && len(hp.devices) > 0 && !s.usbAt.Before(later(begin, quietAt)) && s.ev.usb.lists(s.udid) {
			if d, ok := s.ev.alone(); ok {
				return d, matchName, nil
			}
			return d, "", nil
		}
		if !now.Before(limit) {
			why := ""
			switch {
			case len(hp.devices) == 0:
				why = fmt.Sprintf("no capture device was listed at the end of a %s wait, so it was not re-enumerated on USB", stillWait)
			case !quiet:
				why = fmt.Sprintf("the capture devices kept changing for %s, so it was not re-enumerated on USB", stillWait)
			}
			return d, "", s.ev.missing(why)
		}
		next := quietAt
		if quiet {
			next = h.pollUSBLocked(later(begin, quietAt), usbPoll, limit)
		}
		if err := s.pauseLocked(ctx, earlier(next, limit)); err != nil {
			return d, "", err
		}
	}
}

// followLocked follows the phone's return until usbmux lists it again, the
// capture device that left with it is listed again, and the capture list has
// been quiet for quietWait since the program ended or the list changed. A
// capture device that is still away at followWait is left to the verdict. The
// verdict compares every phone's DeviceID in the latest listing that answered,
// so that one must have begun after the quiet and have the phone: one that
// fails ends nothing. why is not empty when that did not happen within
// followWait.
func (s *source) followLocked(ctx context.Context, ended time.Time) (why string, err error) {
	h, hp, l := s.h, s.helper, s.learning
	limit := ended.Add(followWait)
	returned := false
	for {
		if s.err != nil {
			return "", s.err
		}
		now := h.cfg.now()
		if !returned && l.back() {
			returned = true
			s.at = now
		}
		quietAt := later(hp.listedAt, ended).Add(quietWait)
		quiet := !now.Before(quietAt)
		over := !now.Before(limit)
		if returned && quiet && !s.usbAt.Before(quietAt) && s.ev.usb.lists(s.udid) && (over || !l.awaited()) {
			return "", nil
		}
		if over {
			switch {
			case !returned:
				return fmt.Sprintf("usbmux did not list it again within %s", followWait), nil
			case quiet:
				return fmt.Sprintf("usbmux gave no listing with it after the capture devices were quiet, within %s", followWait), nil
			}
			return fmt.Sprintf("the capture devices kept changing for %s", followWait), nil
		}
		if err := s.pauseLocked(ctx, h.pollUSBLocked(quietAt, followPoll, limit)); err != nil {
			return "", err
		}
	}
}

// pollUSBLocked starts a usbmux listing when one is due: every pace, and at
// quietAt if the latest began before it. It answers when to look again.
func (h *Host) pollUSBLocked(quietAt time.Time, pace time.Duration, limit time.Time) time.Time {
	if h.usbBusy {
		return limit // its answer wakes every waiter
	}
	now, due := h.cfg.now(), h.usbAt.Add(pace)
	if h.usbAt.Before(quietAt) && quietAt.Before(due) {
		due = quietAt
	}
	if due.After(now) {
		return earlier(due, limit)
	}
	h.listUSBLocked()
	return limit
}

// pauseLocked is pause for a caller that holds the Host's mutex.
func (s *source) pauseLocked(ctx context.Context, until time.Time) error {
	ch := s.h.changed
	s.h.mu.Unlock()
	defer s.h.mu.Lock()
	return s.pause(ctx, ch, until)
}

// reenumerate re-enumerates the phone. A run is cut short when the open is
// over.
func (s *source) reenumerate(ctx context.Context) (usbreenum.Result, error) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	go func() {
		select {
		case <-s.failed:
			cancel()
		case <-ctx.Done():
		}
	}()
	return s.h.cfg.reenumerate(ctx, s.udid)
}

// conclude is l's verdict, kept in the memory.
func (h *Host) conclude(l *learning) (id, why string) {
	path := h.cfg.memory()
	id, owner, why := l.verdict(readMemory(path))
	var err error
	switch {
	case owner != "":
		err = changeMemory(path, func(m map[string]memoryEntry) {
			delete(m, l.udid)
			delete(m, owner)
		})
	case why == "":
		logger.Info("capture %s: learned its capture device %s: its usbmux DeviceID went from %d to %d, and the other USB iOS devices kept theirs (%s)",
			l.udid, id, l.usbBefore[l.udid], l.usb[l.udid], l.others())
		err = changeMemory(path, func(m map[string]memoryEntry) {
			m[l.udid] = memoryEntry{Capture: id, LearnedAt: h.cfg.now().UTC()}
		})
	}
	if err != nil {
		logger.Warn("capture %s: its capture device is not remembered: %v", l.udid, err)
	}
	return id, why
}

// remembered is the capture device the memory has for udid, or "".
func (h *Host) remembered(udid string) string { return readMemory(h.cfg.memory())[udid].Capture }

func later(a, b time.Time) time.Time {
	if b.After(a) {
		return b
	}
	return a
}

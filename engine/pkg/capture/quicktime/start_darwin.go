//go:build darwin

package quicktime

// start_darwin.go: a device's capture start. Its phases run in order in the
// source's Run, each within its own limit: the helper starts (startWait),
// the search looks for the phone's capture device (searchWait, by
// identity.go's rules), the open waits for its turn at the USB gate
// (queueWait) and for a capture device that left meanwhile (returnWait), a
// phone the search did not find is learned (learn_darwin.go), and the helper
// opens its capture device (openWait).

import (
	"context"
	"errors"
	"fmt"
	"net"
	"slices"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// How a capture device was matched (Result.Match).
const (
	matchSerial  = "serial"
	matchLearned = "learned"
	matchName    = "name"
)

// byID is the listed capture device whose unique ID is the phone's UDID, else
// the one remembered for the phone. match is empty when there is neither.
func (e *evidence) byID() (d captureDevice, match string) {
	if d, ok := bySerial(e.udid, e.devices); ok {
		return d, matchSerial
	}
	if e.known != "" {
		if d, ok := bySerial(e.known, e.devices); ok {
			return d, matchLearned
		}
	}
	return captureDevice{}, ""
}

// mustLearn is the search's answer in place of a match when the phone has to
// be learned.
const mustLearn = "learn"

// errClosed ends the start of a device closed meanwhile. Its context has
// ended too, so nobody is told.
var errClosed = errors.New("the capture was closed")

// start takes s to an open device connection. The opening phase lasts until
// the device captures, so its clock is still running then: opening fails s
// when it runs out, and the caller stops it once the capture is over.
func (s *source) start(ctx context.Context) (conn net.Conn, opening *time.Timer, err error) {
	// usbmux's devices from before the helper switches every one of them
	// into capture mode, when they leave USB and return.
	if err := s.firstListing(ctx); err != nil {
		return nil, nil, err
	}
	if err := s.h.request(s); err != nil {
		return nil, nil, err
	}
	if err := s.awaitReady(ctx); err != nil {
		return nil, nil, err
	}
	if err := s.awaitStopped(ctx); err != nil {
		return nil, nil, err
	}
	d, match, err := s.find(ctx)
	if err != nil {
		return nil, nil, err
	}
	return s.open(ctx, d, match)
}

// find takes s to its capture device, and to the USB gate that opening it
// needs. The capture list is watched until then.
func (s *source) find(ctx context.Context) (d captureDevice, match string, err error) {
	h := s.h
	known, learnErr := h.remembered(s.udid), h.cfg.canLearn()
	h.mu.Lock()
	hp := s.helper
	s.ev.known, s.ev.learnErr = known, learnErr
	h.watchLocked(hp)
	h.mu.Unlock()
	defer func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		s.tracking = false
		h.unwatchLocked(hp)
	}()
	if d, match, err = s.search(ctx); err != nil {
		return d, "", err
	}
	if match != mustLearn {
		if err := s.queue(ctx, gateOpen); err != nil {
			return d, "", err
		}
		if match != matchLearned || h.remembered(s.udid) == known {
			return d, match, s.awaitReturn(ctx, d)
		}
		// A run that this open waited for proved the memory wrong.
		h.mu.Lock()
		h.releaseLocked(s)
		h.mu.Unlock()
	}
	if err := s.queue(ctx, gateLearn); err != nil {
		return d, "", err
	}
	return s.learn(ctx)
}

// queue takes s's place at the USB gate, for an open or a learning run, and
// waits for its turn, then for that of its process on this Mac. s gives both
// up when it captures, when it has no frame openHold after its open, or when
// it has failed or been closed and its session is stopped.
func (s *source) queue(ctx context.Context, use gateUse) error {
	h := s.h
	h.mu.Lock()
	defer h.mu.Unlock()
	if s.err != nil || s.closed {
		return errClosed
	}
	began := h.cfg.now()
	until := began.Add(queueWait)
	t := h.gate.enter(use, nil)
	s.gate = t
	for !t.granted {
		if !h.cfg.now().Before(until) {
			return s.queuedTooLong()
		}
		if err := s.pauseLocked(ctx, until); err != nil {
			return err
		}
	}
	if err := s.lockUSBLocked(ctx, t, until); err != nil {
		return err
	}
	if waited := h.cfg.now().Sub(began); waited >= time.Millisecond {
		logger.Info("capture %s: waited %s for its turn on USB", s.udid, waited.Round(time.Millisecond))
	}
	return nil
}

// awaitReturn waits until d, which s was matched with before it queued, is in
// the capture list, where it is at once unless the phone left USB meanwhile.
// Only the same ID will do.
func (s *source) awaitReturn(ctx context.Context, d captureDevice) error {
	h := s.h
	h.mu.Lock()
	defer h.mu.Unlock()
	limit := h.cfg.now().Add(returnWait)
	for {
		if s.err != nil {
			return s.err
		}
		s.ev.see(s.helper.devices)
		if slices.ContainsFunc(s.ev.devices, func(l captureDevice) bool { return l.ID == d.ID }) {
			return nil
		}
		if !h.cfg.now().Before(limit) {
			return s.ev.missing(fmt.Sprintf("it was matched with %q %s, which then left and did not return within %s", d.Name, d.ID, returnWait))
		}
		// The listings are for the failure's message.
		if err := s.pauseLocked(ctx, h.pollUSBLocked(limit, usbPoll, limit)); err != nil {
			return err
		}
	}
}

func (s *source) queuedTooLong() error {
	return &capture.Unavailable{Reason: capture.ReasonHelperFailed,
		Message: fmt.Sprintf("%s waited %s for other captures on this Mac to start or stop, and its own did not start; attach it again", s.udid, queueWait)}
}

// pause blocks until the Host's state changes after ch was read, until
// passes, or s fails or ctx ends, which it answers.
func (s *source) pause(ctx context.Context, ch <-chan struct{}, until time.Time) error {
	timer := time.NewTimer(until.Sub(s.h.cfg.now()))
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
	case <-s.failed:
		return s.fail(nil)
	case <-ctx.Done():
		return ctx.Err()
	}
	return nil
}

// firstListing waits, up to usbWait, for the open's first usbmux listing.
func (s *source) firstListing(ctx context.Context) error {
	h := s.h
	h.mu.Lock()
	until := h.cfg.now().Add(usbWait)
	h.listUSBLocked()
	for !s.usbListed && h.cfg.now().Before(until) {
		ch := h.changed
		h.mu.Unlock()
		if err := s.pause(ctx, ch, until); err != nil {
			return err
		}
		h.mu.Lock()
	}
	h.mu.Unlock()
	return nil
}

// awaitReady is the start phase: it waits until the helper has capture mode
// on.
func (s *source) awaitReady(ctx context.Context) error {
	h := s.h
	until := h.cfg.now().Add(startWait)
	asked := false
	for {
		h.mu.Lock()
		hp := s.helper
		if hp == nil { // closed before it had one
			h.mu.Unlock()
			return errClosed
		}
		ready, perm, ch := hp.ready, hp.waitingPermission, h.changed
		h.mu.Unlock()
		if ready {
			return nil
		}
		if perm && !asked {
			logger.Warn("approve camera access for MaestroDCapture on this Mac")
			asked = true
		}
		if !h.cfg.now().Before(until) {
			if perm {
				return &capture.Unavailable{Reason: capture.ReasonCameraPermission,
					Message: fmt.Sprintf("camera access for MaestroDCapture was not approved within %s", startWait)}
			}
			return &capture.Unavailable{Reason: capture.ReasonHelperFailed,
				Message: fmt.Sprintf("the capture helper did not start within %s", startWait)}
		}
		if err := s.pause(ctx, ch, until); err != nil {
			return err
		}
	}
}

// awaitStopped waits for the phone's previous session to stop, which can wait
// for the USB gate itself.
func (s *source) awaitStopped(ctx context.Context) error {
	s.h.mu.Lock()
	st := s.h.stopping[s.udid]
	s.h.mu.Unlock()
	if st == nil {
		return nil
	}
	if err := s.pause(ctx, st.done, s.h.cfg.now().Add(queueWait)); err != nil {
		return err
	}
	select {
	case <-st.done:
		return nil
	default:
		return s.queuedTooLong()
	}
}

// search is the search phase: it follows the capture list until a rule
// matches the phone. The serial and the remembered ID decide at any time.
// The rest is decided only once the list is settled, or when the phase runs
// out, since until then a device that would make it unclear, or the phone's
// own, can still appear.
func (s *source) search(ctx context.Context) (captureDevice, string, error) {
	h := s.h
	h.mu.Lock()
	defer h.mu.Unlock()
	limit := h.cfg.now().Add(searchWait)
	for {
		if s.err != nil {
			return captureDevice{}, "", s.err
		}
		d, match, next, err := h.stepLocked(s, limit)
		if match != "" || err != nil {
			return d, match, err
		}
		if err := s.pauseLocked(ctx, next); err != nil {
			return captureDevice{}, "", err
		}
	}
}

// stepLocked is one look at s's search, whose phase ends at limit: the
// matched device, or the refusal, or when to look again if nothing changes
// first.
func (h *Host) stepLocked(s *source, limit time.Time) (d captureDevice, match string, next time.Time, err error) {
	hp, now := s.helper, h.cfg.now()
	quiet := false
	quietAt := hp.listedAt.Add(quietWait)
	if hp.listed {
		s.ev.see(hp.devices)
		if d, match := s.ev.byID(); match != "" {
			return d, match, next, nil
		}
		h.askNamesLocked(s)
		quiet = !now.Before(quietAt)
	}

	if !now.Before(limit) {
		// The end of the search reads usbmux once more. A usbmux that has
		// been silent for usbWait is not waited for again.
		silentAt := limit.Add(usbWait)
		if h.usbBusy && h.usbAt.Add(usbWait).Before(silentAt) {
			silentAt = h.usbAt.Add(usbWait)
		}
		if s.usbAt.Before(limit) {
			if now.Before(silentAt) {
				h.listUSBLocked()
				return d, "", silentAt, nil
			}
			s.ev.usb.add(nil, fmt.Errorf("none within %s", usbWait))
		}
		d, match, err = s.decide()
		return d, match, next, err
	}

	if s.ev.known != "" {
		return d, "", limit, nil // its remembered capture device may still come
	}
	if !quiet {
		if hp.listed && quietAt.Before(limit) {
			return d, "", quietAt, nil
		}
		return d, "", limit, nil
	}
	// On a host that cannot learn only devicectl's names tell several phones
	// apart, so they have the whole search. A phone that is alone needs them no
	// longer than namesWait.
	named := s.namesDone
	if !named && !now.Before(s.namesAt.Add(namesWait)) {
		_, named = s.ev.alone()
	}
	if named && !s.usbAt.Before(quietAt) && s.ev.usb.allBack(s.udid, len(hp.devices)) {
		d, match, err = s.decide()
		return d, match, next, err
	}
	return d, "", h.pollUSBLocked(quietAt, usbPoll, limit), nil
}

// decide ends the search: a phone that is alone is matched by its name, any
// other that is present is learned where that is possible, and matched by its
// name elsewhere. The caller holds the Host's mutex.
func (s *source) decide() (captureDevice, string, error) {
	if err := s.ev.absent(); err != nil {
		return captureDevice{}, "", err
	}
	if d, ok := s.ev.alone(); ok {
		return d, matchName, nil
	}
	if s.ev.learnErr == nil {
		return captureDevice{}, mustLearn, nil
	}
	d, err := s.byName()
	return d, matchName, err
}

// byName applies the name rules to what s knows. The caller holds the Host's
// mutex.
func (s *source) byName() (captureDevice, error) {
	if !s.namesDone {
		s.ev.namesErr = errors.New("no answer yet")
	}
	return s.ev.byName()
}

func earlier(a, b time.Time) time.Time {
	if b.Before(a) {
		return b
	}
	return a
}

// watchLocked has the helper report its capture devices, for the first
// search that follows them.
func (h *Host) watchLocked(hp *helper) {
	if hp.watchers++; hp.watchers == 1 && !hp.gone {
		hp.listed, hp.devices = false, nil
		h.sendLocked(hp, controlOp{Op: opWatch})
	}
}

// unwatchLocked ends that once the last search has ended.
func (h *Host) unwatchLocked(hp *helper) {
	if hp.watchers--; hp.watchers == 0 && !hp.gone {
		h.sendLocked(hp, controlOp{Op: opUnwatch})
	}
}

// listUSBLocked starts a usbmux listing, which every open still searching
// reads, unless one is running, so a silent usbmux gets one at a time however
// many opens wait for it.
func (h *Host) listUSBLocked() {
	if h.usbBusy {
		return
	}
	at := h.cfg.now()
	h.usbBusy, h.usbAt = true, at
	go func() {
		devices, err := h.cfg.usb()
		h.mu.Lock()
		defer h.mu.Unlock()
		h.usbBusy = false
		for _, s := range h.devices {
			if s.tracking {
				s.usbListed, s.usbAt = true, at
				s.ev.usb.add(devices, err)
				if s.learning != nil {
					s.learning.listing(devices, err)
				}
			}
		}
		h.notifyLocked()
	}()
}

// askNamesLocked looks the devices' current names up for s, once per open.
// Opens that ask while a lookup runs share it.
func (h *Host) askNamesLocked(s *source) {
	if s.namesAsked {
		return
	}
	s.namesAsked, s.namesAt = true, h.cfg.now()
	if s.phone.Names == nil {
		s.namesDone, s.ev.namesErr = true, errors.New("no lookup")
		return
	}
	if h.lookup != nil {
		h.lookup.waiting = append(h.lookup.waiting, s)
		return
	}
	l, wait := &nameLookup{waiting: []*source{s}}, namesWait
	if s.ev.learnErr != nil {
		wait = searchWait
	}
	h.lookup = l
	go func() {
		names, err := lookUp(s.phone.Names, wait)
		if err != nil {
			logger.Warn("capture: the devices' current names are unknown, so lockdown's are used: %v", err)
		}
		h.mu.Lock()
		defer h.mu.Unlock()
		h.lookup = nil
		for _, w := range l.waiting {
			w.namesDone, w.ev.names, w.ev.namesErr = true, names, err
		}
		h.notifyLocked()
	}()
}

// lookUp runs names within wait, also when names does not heed its context.
func lookUp(names func(context.Context) (map[string]string, error), wait time.Duration) (map[string]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	type answer struct {
		names map[string]string
		err   error
	}
	done := make(chan answer, 1)
	go func() {
		n, err := names(ctx)
		done <- answer{n, err}
	}()
	select {
	case a := <-done:
		return a.names, a.err
	case <-ctx.Done():
		return nil, fmt.Errorf("no answer within %s", wait)
	}
}

// open is the opening phase: it has the helper open d, and waits for the
// device's connection. The phase fails s openWait later unless s captures by
// then, and gives the USB gate up openHold after the open.
func (s *source) open(ctx context.Context, d captureDevice, match string) (net.Conn, *time.Timer, error) {
	h := s.h
	h.mu.Lock()
	if s.closed || s.err != nil {
		err := s.err
		h.mu.Unlock()
		if err == nil {
			err = errClosed
		}
		return nil, nil, err
	}
	s.match, s.opened = match, true
	h.sendLocked(s.helper, controlOp{Op: opOpen, UDID: s.udid, ID: d.ID})
	h.mu.Unlock()
	time.AfterFunc(openHold, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if s.gate != nil {
			logger.Info("capture %s: no frame within %s of its open; other captures go on", s.udid, openHold)
			h.releaseLocked(s)
		}
	})
	opening := time.AfterFunc(openWait, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if !s.capturing && !s.closed {
			s.failLocked(&capture.Unavailable{Reason: capture.ReasonHelperFailed,
				Message: fmt.Sprintf("%s did not start capturing within %s of opening its capture device (%q %s)", s.udid, openWait, d.Name, d.ID)})
		}
	})
	select {
	case conn := <-s.connCh:
		return conn, opening, nil
	case <-s.failed:
		opening.Stop()
		return nil, nil, s.fail(nil)
	case <-ctx.Done():
		opening.Stop()
		return nil, nil, ctx.Err()
	}
}

//go:build darwin

package quicktime

// start_darwin.go: a device's capture start. Its phases run in order in the
// source's Run, each within its own limit: the helper starts (startWait),
// the search finds the phone's capture device (searchWait, by identity.go's
// rules), and the helper opens it (openWait).

import (
	"context"
	"errors"
	"fmt"
	"net"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
)

// How a capture device was matched (Result.Match).
const (
	matchSerial = "serial"
	matchName   = "name"
)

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
	d, match, err := s.search(ctx)
	if err != nil {
		return nil, nil, err
	}
	return s.open(ctx, d, match)
}

// pause blocks until the Host's state changes after ch was read, until
// passes (zero: no limit), or s fails or ctx ends, which it answers.
func (s *source) pause(ctx context.Context, ch <-chan struct{}, until time.Time) error {
	var timer <-chan time.Time
	if !until.IsZero() {
		t := time.NewTimer(until.Sub(s.h.cfg.now()))
		defer t.Stop()
		timer = t.C
	}
	select {
	case <-ch:
	case <-timer:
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

// awaitStopped waits for the phone's previous session to stop, which takes
// closedWait at most.
func (s *source) awaitStopped(ctx context.Context) error {
	s.h.mu.Lock()
	st := s.h.stopping[s.udid]
	s.h.mu.Unlock()
	if st == nil {
		return nil
	}
	return s.pause(ctx, st.done, time.Time{})
}

// search is the search phase: it follows the capture list until a rule
// matches the phone. The serial decides at any time. The name decides only
// once the list is settled, or when the phase runs out, since until then a
// device that would make it unclear can still appear.
func (s *source) search(ctx context.Context) (captureDevice, string, error) {
	h := s.h
	h.mu.Lock()
	defer h.mu.Unlock()
	hp := s.helper
	h.watchLocked(hp)
	defer func() {
		s.tracking = false
		h.unwatchLocked(hp)
	}()
	limit := h.cfg.now().Add(searchWait)
	for {
		if s.err != nil {
			return captureDevice{}, "", s.err
		}
		d, match, next, err := h.stepLocked(s, limit)
		if match != "" || err != nil {
			return d, match, err
		}
		ch := h.changed
		h.mu.Unlock()
		err = s.pause(ctx, ch, next)
		h.mu.Lock()
		if err != nil {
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
		if d, ok := bySerial(s.udid, hp.devices); ok {
			return d, matchSerial, next, nil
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
		d, err = s.byName()
		return d, matchName, next, err
	}

	if !quiet {
		if hp.listed && quietAt.Before(limit) {
			return d, "", quietAt, nil
		}
		return d, "", limit, nil
	}
	if s.namesDone && !s.usbAt.Before(quietAt) && s.ev.usb.allBack(s.udid, len(hp.devices)) {
		d, err = s.byName()
		return d, matchName, next, err
	}
	next = limit
	if !h.usbBusy {
		pollAt := h.usbAt.Add(usbPoll)
		if h.usbAt.Before(quietAt) {
			pollAt = now
		}
		if pollAt.After(now) {
			next = earlier(limit, pollAt)
		} else {
			h.listUSBLocked()
		}
	}
	return d, "", next, nil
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
	s.namesAsked = true
	if s.phone.Names == nil {
		s.namesDone, s.ev.namesErr = true, errors.New("no lookup")
		return
	}
	if h.lookup != nil {
		h.lookup.waiting = append(h.lookup.waiting, s)
		return
	}
	l := &nameLookup{waiting: []*source{s}}
	h.lookup = l
	go func() {
		names, err := lookUp(s.phone.Names)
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

// lookUp runs names within namesWait, also when names does not heed its
// context.
func lookUp(names func(context.Context) (map[string]string, error)) (map[string]string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), namesWait)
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
		return nil, fmt.Errorf("no answer within %s", namesWait)
	}
}

// open is the opening phase: it has the helper open d, and waits for the
// device's connection. The phase fails s openWait later unless s captures by
// then.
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

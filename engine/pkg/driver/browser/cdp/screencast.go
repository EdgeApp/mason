package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// One screencast per page. CDP runs a single Page.startScreencast per page,
// so the recording (recording.go) and the live stream (capture.go) share
// one: the first subscriber starts it, every frame reaches every
// subscriber, and the last subscriber's stop stops it. Stopping either
// the recording or the stream leaves the other's frames flowing. It runs
// on the current page at the current viewport's size: a tab change
// (follow), an orientation change (resize) or a subscriber that finds the
// page or the size changed restarts it there, keeping its subscribers. See
// docs/daemon/streaming.md#the-browsers-stream.
//
// Chrome sends a screencast frame only when the page repaints, and one
// when the screencast starts. A subscriber that joins a running screencast
// (a stream beside a recording a failed flow left running, or a recording
// beside a stream) would get nothing until the page changes, so it is
// handed the screencast's last frame as it joins.

import (
	"sync"
	"time"
)

// sharedScreencast is the driver's one screencast, shared by its
// subscribers. It is itself a frameSource.
type sharedScreencast struct {
	// source returns the frameSource a new screencast starts on: the
	// current page's, or a fake in tests. It is asked at each subscriber
	// and each tab change, so the screencast follows the current tab.
	source func() frameSource

	// size returns the current viewport's size. startCurrent reads it
	// under ctl, so a viewer never starts the screencast at a size that
	// a resize (setOrientation) already replaced (8.harness-review.3).
	size func() (w, h int)

	// ctl serialises starting and stopping the screencast. mu guards the
	// subscribers and the last frame; frames are delivered under dmu and
	// mu only, so a frame that arrives while the screencast starts or
	// stops never waits on ctl. dmu orders deliveries, so a joining
	// subscriber's last frame never lands after a newer one.
	ctl    sync.Mutex
	dmu    sync.Mutex
	mu     sync.Mutex
	subs   map[uint64]func([]byte, time.Time)
	nextID uint64
	stop   func(send bool) error // the running screencast's, or nil
	on     frameSource           // what the running screencast runs on
	w, h   int                   // the size it runs at
	last   []byte                // the running screencast's last frame, or nil
}

// start adds a subscriber. The first starts the screencast at w×h; a
// later one joins it, restarting it at w×h when it runs at another size.
func (s *sharedScreencast) start(w, h int, onFrame func([]byte, time.Time)) (func(bool) error, error) {
	s.ctl.Lock()
	defer s.ctl.Unlock()
	return s.startLocked(w, h, onFrame)
}

// startCurrent is start at the current viewport's size, read under ctl,
// for a subscriber on another goroutine than the flow's (a viewer). It
// returns the size the screencast runs at.
func (s *sharedScreencast) startCurrent(onFrame func([]byte, time.Time)) (stop func(bool) error, w, h int, err error) {
	s.ctl.Lock()
	defer s.ctl.Unlock()
	w, h = s.size()
	stop, err = s.startLocked(w, h, onFrame)
	return stop, w, h, err
}

// startLocked is start with ctl held.
func (s *sharedScreencast) startLocked(w, h int, onFrame func([]byte, time.Time)) (func(bool) error, error) {
	src := s.source()
	s.dmu.Lock()
	s.mu.Lock()
	if s.subs == nil {
		s.subs = map[uint64]func([]byte, time.Time){}
	}
	s.nextID++
	id := s.nextID
	s.subs[id] = onFrame
	join := s.stop != nil && src == s.on && s.w == w && s.h == h
	last := s.last
	s.mu.Unlock()
	if join && last != nil {
		// A running screencast on an unchanged page sends nothing more
		// until the page repaints: hand the joiner the page as it is.
		onFrame(last, time.Now())
	}
	s.dmu.Unlock()
	if !join {
		// The first subscriber starts it; a later one that finds the page
		// or the viewport changed moves it to the current page and size.
		if err := s.restartLocked(src, w, h); err != nil {
			s.mu.Lock()
			delete(s.subs, id)
			s.mu.Unlock()
			return nil, err
		}
	}
	var once sync.Once
	return func(send bool) error {
		var err error
		once.Do(func() { err = s.remove(id, send) })
		return err
	}, nil
}

// follow moves a running screencast to the current page after a tab
// change (openTab, switchTab, closeTab), at the size it runs at. Its
// subscribers keep their callbacks. A start that fails leaves it stopped
// with its subscribers (no frames); the next tab change, size change or
// subscriber tries again (8.harness-review.2).
func (s *sharedScreencast) follow() error {
	s.ctl.Lock()
	defer s.ctl.Unlock()
	s.mu.Lock()
	running, subs, on, w, h := s.stop != nil, len(s.subs), s.on, s.w, s.h
	s.mu.Unlock()
	if subs == 0 || s.source == nil {
		return nil
	}
	src := s.source()
	if running && src == on {
		return nil
	}
	return s.restartLocked(src, w, h)
}

// resize restarts the screencast at w×h after the viewport changed size
// (setOrientation), so its frames are the new viewport's, not ones scaled
// to fit the old size. Its subscribers keep their callbacks. One that a
// failed restart left stopped starts again here while it has subscribers.
func (s *sharedScreencast) resize(w, h int) error {
	s.ctl.Lock()
	defer s.ctl.Unlock()
	return s.resizeLocked(w, h)
}

// fit is resize to the current view, read under ctl, so that the last of two
// changes wins.
func (s *sharedScreencast) fit() error {
	s.ctl.Lock()
	defer s.ctl.Unlock()
	if s.size == nil {
		return nil
	}
	w, h := s.size()
	return s.resizeLocked(w, h)
}

// resizeLocked is resize with ctl held.
func (s *sharedScreencast) resizeLocked(w, h int) error {
	s.mu.Lock()
	running, subs, same := s.stop != nil, len(s.subs), s.w == w && s.h == h
	s.mu.Unlock()
	if subs == 0 || (running && same) || s.source == nil {
		return nil
	}
	return s.restartLocked(s.source(), w, h)
}

// restartLocked stops the running screencast, if any, and starts one on
// src at w×h. ctl is held. The old page may be closed: its stop's error
// is ignored. It keeps w×h even when the start fails, so a retry
// (follow) asks for the size last wanted.
func (s *sharedScreencast) restartLocked(src frameSource, w, h int) error {
	s.mu.Lock()
	old := s.stop
	s.stop, s.on, s.w, s.h, s.last = nil, nil, w, h, nil
	s.mu.Unlock()
	if old != nil {
		_ = old(true)
		// A frame the old page sent while it stopped is not the new one's.
		s.mu.Lock()
		s.last = nil
		s.mu.Unlock()
	}
	stop, err := src.start(w, h, s.deliver)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.stop, s.on = stop, src
	s.mu.Unlock()
	return nil
}

// remove drops one subscriber. The last one stops the screencast; with
// send false (a stuck page) it sends the browser nothing.
func (s *sharedScreencast) remove(id uint64, send bool) error {
	s.ctl.Lock()
	defer s.ctl.Unlock()
	s.mu.Lock()
	delete(s.subs, id)
	var stop func(bool) error
	if len(s.subs) == 0 {
		stop, s.stop, s.on, s.last = s.stop, nil, nil, nil
	}
	s.mu.Unlock()
	if stop == nil {
		return nil
	}
	return stop(send)
}

// deliver hands one frame, acknowledged once by the page's screencast, to
// every subscriber, and keeps it for the next one to join.
func (s *sharedScreencast) deliver(jpeg []byte, at time.Time) {
	s.dmu.Lock()
	defer s.dmu.Unlock()
	s.mu.Lock()
	s.last = jpeg
	subs := make([]func([]byte, time.Time), 0, len(s.subs))
	for _, fn := range s.subs {
		subs = append(subs, fn)
	}
	s.mu.Unlock()
	for _, fn := range subs {
		fn(jpeg, at)
	}
}

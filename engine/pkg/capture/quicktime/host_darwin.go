//go:build darwin

package quicktime

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/config"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/devicelab-dev/maestro-runner/pkg/usbreenum"
)

// The limits of a capture start (variables so the tests can shorten them).
// Its phases each have a clock of their own: starting the helper, searching
// for the phone's capture device, waiting for the USB gate, learning the
// device (learn_darwin.go), and opening it.
var (
	// startWait bounds the start phase: the helper's build and launch, and
	// the user's answer to the Camera prompt.
	startWait = 120 * time.Second
	// searchWait bounds the search phase, from the helper being ready.
	searchWait = 10 * time.Second
	// queueWait bounds an open's wait for the USB gate.
	queueWait = 5 * time.Minute
	// returnWait bounds an open's wait, once it has its turn, for its capture
	// device to be listed again: the open or stop before it can have dropped
	// the phone off USB, which it is back on in a second or two. The phones
	// behind it wait as long.
	returnWait = 5 * time.Second
	// openWait bounds the opening phase, from the open to capturing.
	openWait = 15 * time.Second
	// openHold is how long an open without a frame keeps the USB gate and
	// this Mac's USB lock, so that phones that never send one (a display that
	// is off) cost those behind them little. The first frame came 0.5 to 1.5 s
	// after the open in 78 opens of real iPhones; this is over three times
	// the slowest.
	openHold = 5 * time.Second

	// quietWait is how long the capture list must be unchanged to count as
	// settled.
	quietWait = 2 * time.Second
	// usbPoll is the pace of usbmux listings while the capture list is
	// quiet and a search is undecided.
	usbPoll = 500 * time.Millisecond
	// usbWait is how long an open waits for usbmux where it needs a listing
	// to go on: its first one, and the one that ends a search.
	usbWait = 2 * time.Second
	// namesWait bounds the lookup of the devices' current names, where
	// something else can still identify the phone. On a host that cannot learn
	// the lookup has searchWait.
	namesWait = 3 * time.Second
	// closedWait is how long a session that was told to stop has to say it
	// did, before the USB gate and a new open of its phone go on without
	// that.
	closedWait = 5 * time.Second
	// handshakeWait bounds a new connection's hello.
	handshakeWait = 10 * time.Second
	// writeWait bounds a control line's write.
	writeWait = 5 * time.Second
)

// hostConfig is what a Host needs from the system; the tests replace it.
type hostConfig struct {
	// app returns the helper app to launch, building it on first use.
	app func() (string, error)
	// launch starts the helper app with the socket path.
	launch func(app, socket string) error
	// tmpDir is where the socket directory goes (os.TempDir).
	tmpDir func() string
	// now and sleep are the clock of the quick-relaunch rule.
	now   func() time.Time
	sleep func(time.Duration)
	// usb lists usbmux's USB devices, UDID to DeviceID, and gives up on a
	// usbmux that does not answer: the Host runs one listing at a time.
	usb func() (map[string]int, error)
	// reenumerate re-enumerates one USB phone, and canLearn says why this
	// host cannot, nil when it can.
	reenumerate func(ctx context.Context, udid string) (usbreenum.Result, error)
	canLearn    func() error
	// lockUSB takes the lock that this Mac's engine processes share, at once
	// or not at all: fsage.ErrLocked says that another one has it. left is
	// when a process last gave it up, zero when none is known to have.
	lockUSB func() (unlock func(), left time.Time, err error)
	// memory is the file of the learned capture devices.
	memory func() string
	// connectTimeout is how long a launched helper has to connect.
	connectTimeout time.Duration
}

// Host owns a process's capture helper: one helper per maestro-d process,
// launched with the first device opened and kept until the process exits
// (or the helper goes), shared by every device the process captures.
type Host struct {
	cfg hostConfig

	mu       sync.Mutex
	ln       net.Listener
	dir      string // the socket directory (holds last-launch)
	sockPath string
	helper   *helper            // the current helper, nil when none runs
	devices  map[string]*source // open devices by UDID
	changed  chan struct{}      // closed and replaced on every state change

	gate     usbGate                 // has captures start one at a time, and USB still while a phone is learned
	stopping map[string]*sessionStop // sessions that are to stop and have not said they did, by UDID
	movedAt  time.Time               // when what can drop phones off USB last ended: a session's stop, a hold of the gate, or another process's
	unlocked time.Time               // when this process last gave the Mac's USB lock up

	usbBusy bool        // a usbmux listing is running
	usbAt   time.Time   // when the latest usbmux listing began
	lookup  *nameLookup // the name lookup under way, nil when none is
}

// sessionStop is the stop of a capture session, which holds the USB gate from
// the helper being told until it says that the session stopped.
type sessionStop struct {
	helper *helper
	gate   *gateTicket
	done   chan struct{} // closed once it stopped, or closedWait passed
	timer  *time.Timer   // closedWait, once the helper was told
	at     time.Time     // when done closed
}

// nameLookup is one run of a Phone's Names, shared by the opens that need it
// while it runs.
type nameLookup struct{ waiting []*source }

// helper is one launched helper process, as the Host sees it.
type helper struct {
	ctrl              net.Conn // the control connection, once it said hello
	connected         chan struct{}
	pid               int
	version           string
	waitingPermission bool
	ready             bool  // capture mode is on
	denied            error // the camera-permission answer it gave before exiting
	gone              bool

	watchers int             // searches that follow the capture list
	listed   bool            // the list arrived since the watch began
	devices  []captureDevice // the list
	listedAt time.Time       // when it last changed

	// unconfirmed counts, by UDID, the closes that closedWait gave up on and
	// that no closed has answered since.
	unconfirmed map[string]int
}

// launching reports whether the helper is still being built or launched.
func (hp *helper) launching() bool { return hp.ctrl == nil }

var (
	defaultOnce sync.Once
	defaultHost *Host
)

// Default is the process-wide Host.
func Default() *Host {
	defaultOnce.Do(func() {
		defaultHost = newHost(hostConfig{
			app:            ensureHelperApp,
			launch:         func(app, socket string) error { return launchHelper(app, socket) },
			tmpDir:         os.TempDir,
			now:            time.Now,
			sleep:          time.Sleep,
			usb:            usbreenum.Devices,
			reenumerate:    usbreenum.Reenumerate,
			canLearn:       func() error { _, err := usbreenum.Supported(); return err },
			lockUSB:        func() (func(), time.Time, error) { return lockUSB(usbLockPath(os.Getuid())) },
			memory:         func() string { return filepath.Join(config.GetCacheDir(), memoryFile) },
			connectTimeout: 10 * time.Second,
		})
	})
	return defaultHost
}

func newHost(cfg hostConfig) *Host {
	return &Host{cfg: cfg, devices: map[string]*source{}, stopping: map[string]*sessionStop{}, changed: make(chan struct{})}
}

// Open starts capturing a phone on the process's helper.
func Open(phone Phone) *Device { return Default().Open(phone) }

// Device is one device's always-on capture.
type Device struct {
	src  *source
	sess *capture.Session
	err  error
}

// Open starts capturing phone: it registers the device, launches the
// helper when none runs, and starts the device's always-on session.
// Device.Wait then says whether it captures.
func (h *Host) Open(phone Phone) *Device {
	udid := phone.UDID
	h.mu.Lock()
	if old := h.devices[udid]; old != nil {
		h.mu.Unlock()
		return &Device{err: &capture.Unavailable{Reason: capture.ReasonHelperFailed,
			Message: fmt.Sprintf("device %s is already being captured by this process", udid)}}
	}
	s := &source{h: h, udid: udid, phone: phone, tracking: true, ev: evidence{udid: udid, lockdown: phone.LockdownName}, connCh: make(chan net.Conn, 1), failed: make(chan struct{})}
	h.devices[udid] = s
	h.mu.Unlock()
	sess := capture.NewSession(s)
	if err := sess.Start(capture.Options{FPS: capture.DefaultFPS, Audio: true}); err != nil {
		h.closeSource(s)
		return &Device{err: err}
	}
	return &Device{src: s, sess: sess}
}

// Session is the device's always-on capture session, or nil when Open
// failed outright.
func (d *Device) Session() *capture.Session { return d.sess }

// Close ends the device's capture: the device's connection closes, and the
// helper is told to stop its capture session, in the background once no other
// phone is being learned. The helper keeps running.
func (d *Device) Close() {
	if d.sess != nil {
		d.sess.Close()
	}
	if d.src != nil {
		d.src.h.closeSource(d.src)
	}
}

// Wait blocks until the device captures or its capture start fails, which
// each phase of the start does at its own limit. A failure is answered once the
// session it opened has stopped too. When ctx ends first, Wait closes the
// device and answers that; a ctx that ends later changes nothing.
func (d *Device) Wait(ctx context.Context) Result {
	if d.err != nil {
		return Result{Err: d.err}
	}
	res, done := d.src.wait(ctx)
	if !done {
		d.Close()
		// The close cut a re-enumeration short, which may have taken the phone
		// off USB all the same.
		res, _ = d.src.wait(context.Background())
		res.Err = &capture.Unavailable{Reason: capture.ReasonHelperFailed,
			Message: fmt.Sprintf("the capture start of %s ended with its caller: %v", d.src.udid, ctx.Err())}
		return res
	}
	if res.Err != nil {
		// The source's Run returns the failure a moment after wait sees it;
		// answer only once the session has recorded it, so its State and
		// Subscribe agree with the result.
		select {
		case <-d.sess.RunDone():
		case <-ctx.Done():
		case <-time.After(2 * time.Second):
		}
		if at := d.src.awaitOwnStop(ctx); !at.IsZero() {
			res.At = at
		}
	}
	return res
}

// awaitOwnStop waits until the session of s, which has failed, has stopped, and
// answers when that was. The stop can be queued behind learning runs and can
// drop the phone off USB, so the caller must not connect to the phone before
// it. The answer is zero when s has no stop, or ctx or queueWait ended first.
func (s *source) awaitOwnStop(ctx context.Context) time.Time {
	s.h.mu.Lock()
	st := s.stop
	s.h.mu.Unlock()
	if st == nil {
		return time.Time{}
	}
	limit := time.NewTimer(queueWait)
	defer limit.Stop()
	select {
	case <-st.done:
		return st.at
	case <-ctx.Done():
	case <-limit.C:
		logger.Warn("capture %s: its capture session has not stopped within %s; going on without that", s.udid, queueWait)
	}
	return time.Time{}
}

// source is one device's capture.Source on the Host. Its state is
// guarded by the Host's mutex.
type source struct {
	h     *Host
	udid  string
	phone Phone

	tracking   bool      // it searches for its device, so usbmux listings are its evidence
	ev         evidence  // what it matches its device with
	usbListed  bool      // a usbmux listing ended since the open began
	usbAt      time.Time // when the latest of those began
	namesAsked bool
	namesAt    time.Time // when it asked
	namesDone  bool

	gate     *gateTicket // its hold of the USB gate, or its place in the queue; nil without one
	learning *learning   // what the learning run under way has seen
	running  bool        // the re-enumeration program runs for it

	helper    *helper
	opened    bool         // the helper was told to open it
	stopped   bool         // and to stop it
	stop      *sessionStop // that stop, nil without one
	conn      net.Conn
	connCh    chan net.Conn // the device connection, once the helper opened it
	found     bool
	capturing bool
	at        time.Time
	match     string
	err       error         // terminal
	failed    chan struct{} // closed when err is set
	closed    bool
}

func (*source) Mode() capture.Mode { return capture.AlwaysOn }

// FPSControl is false: the device sends about 60 fps whatever is asked.
func (*source) FPSControl() bool { return false }

// failLocked records the source's terminal error once, and has the helper
// stop its session.
func (s *source) failLocked(err error) {
	if s.err != nil {
		return
	}
	s.err = err
	close(s.failed)
	if s.conn != nil {
		_ = s.conn.Close()
	}
	s.h.stopLocked(s)
	s.h.notifyLocked()
}

func (s *source) fail(err error) error {
	s.h.mu.Lock()
	defer s.h.mu.Unlock()
	s.failLocked(err)
	return s.err
}

// Run takes the device through its capture start, then turns its frames
// into packets until ctx ends or the capture fails.
func (s *source) Run(ctx context.Context, _ capture.Options, emit func(capture.Packet)) error {
	defer s.h.closeSource(s)
	conn, opening, err := s.start(ctx)
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return s.fail(err)
	}
	defer opening.Stop()
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()
	audioOff := false
	var dec decoder
	for {
		f, err := readFrame(conn)
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			return s.ended(err)
		}
		if f.typ == frameStatus {
			if err := s.onStatus(f.payload); err != nil {
				return s.fail(err)
			}
			continue
		}
		if audioOff && (f.typ == frameAudioConfig || f.typ == frameAudioSample) {
			continue
		}
		p, ok, err := dec.packet(f)
		switch {
		case err != nil && (f.typ == frameAudioConfig || f.typ == frameAudioSample):
			logger.Warn("capture %s: audio dropped: %v", s.udid, err)
			audioOff = true
		case err != nil:
			return s.fail(&capture.Unavailable{Reason: capture.ReasonHelperFailed, Message: err.Error()})
		case ok:
			if p.Kind == capture.AudioConfig {
				logger.Info("capture %s: audio lpcm %s", s.udid, describeAudio(p.Audio, dec.planar))
			}
			emit(p)
		}
	}
}

// onStatus handles a status on the device's connection.
func (s *source) onStatus(payload []byte) error {
	st, err := parseStatus(payload)
	if err != nil {
		return &capture.Unavailable{Reason: capture.ReasonHelperFailed, Message: err.Error()}
	}
	h := s.h
	switch st.State {
	case stateDeviceFound:
		h.mu.Lock()
		s.found, s.at = true, h.cfg.now()
		h.notifyLocked()
		h.mu.Unlock()
		logger.Info("capture %s: device found (%s)", s.udid, st.Message)
	case stateCapturing:
		h.mu.Lock()
		if s.err != nil {
			h.mu.Unlock()
			return nil // the opening phase ended first: its connection is closed
		}
		s.found, s.capturing, s.at = true, true, h.cfg.now()
		h.releaseLocked(s)
		match := s.match
		h.notifyLocked()
		h.mu.Unlock()
		logger.Info("capture %s: capturing (match: %s)", s.udid, match)
	case stateUnavailable:
		if st.Reason == capture.ReasonNoCaptureDevice {
			h.mu.Lock()
			defer h.mu.Unlock()
			return s.ev.missing("its capture device left before it opened")
		}
		reason := st.Reason
		if reason == "" {
			reason = capture.ReasonHelperFailed
		}
		return &capture.Unavailable{Reason: reason, Message: st.Message}
	}
	return nil
}

// ended answers a device connection that closed: the Host's reason when
// it gave one (the helper went), capture-lost after capturing began,
// else helper-failed.
func (s *source) ended(cause error) error {
	s.h.mu.Lock()
	defer s.h.mu.Unlock()
	if s.err == nil {
		msg := ""
		if cause != nil && !errors.Is(cause, io.EOF) {
			msg = ": " + cause.Error()
		}
		if s.capturing {
			s.failLocked(&capture.Unavailable{Reason: capture.ReasonCaptureLost,
				Message: fmt.Sprintf("the capture of %s stopped%s", s.udid, msg)})
		} else {
			s.failLocked(&capture.Unavailable{Reason: capture.ReasonHelperFailed,
				Message: fmt.Sprintf("the capture helper closed %s's connection%s", s.udid, msg)})
		}
	}
	return s.err
}

// wait blocks until the source captures or has failed or been closed; done
// is false when ctx ended first.
func (s *source) wait(ctx context.Context) (res Result, done bool) {
	h := s.h
	for {
		h.mu.Lock()
		res = Result{Found: s.found, At: s.at, Err: s.err}
		if s.capturing {
			res.Match = s.match
		}
		if s.closed && res.Err == nil {
			res.Err = &capture.Unavailable{Reason: capture.ReasonHelperFailed, Message: fmt.Sprintf("the capture of %s was closed", s.udid)}
		}
		done = s.capturing || (res.Err != nil && !s.running)
		ch := h.changed
		h.mu.Unlock()
		if done {
			return res, true
		}
		select {
		case <-ch:
		case <-ctx.Done():
			return res, false
		}
	}
}

// notifyLocked wakes everything that waits for a change.
func (h *Host) notifyLocked() {
	close(h.changed)
	h.changed = make(chan struct{})
}

// request gives s the process's helper, launching one when none runs.
func (h *Host) request(s *source) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if s.closed {
		return nil
	}
	if err := h.listenLocked(); err != nil {
		return &capture.Unavailable{Reason: capture.ReasonHelperFailed, Message: "capture socket: " + err.Error()}
	}
	hp := h.helper
	if hp == nil {
		hp = &helper{connected: make(chan struct{})}
		h.helper = hp
		go h.launch(hp)
	}
	s.helper = hp
	h.notifyLocked()
	return nil
}

// closeSource forgets s and has its helper stop its session.
func (h *Host) closeSource(s *source) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if s.closed {
		return
	}
	s.closed = true
	if h.devices[s.udid] == s {
		delete(h.devices, s.udid)
	}
	s.tracking = false
	h.stopLocked(s)
	if s.conn != nil {
		_ = s.conn.Close()
	}
	h.notifyLocked()
}

// stopLocked has the helper stop s's session, once. One that was never opened
// has nothing to stop. The stop keeps the USB gate s still holds; a session
// that captures has given it up, so its stop takes it anew, and waits for the
// learning run in progress.
func (h *Host) stopLocked(s *source) {
	if !s.opened || s.stopped || s.helper.gone {
		s.stopped = s.opened
		h.releaseLocked(s)
		return
	}
	s.stopped = true
	st := &sessionStop{helper: s.helper, gate: s.gate, done: make(chan struct{})}
	s.stop, h.stopping[s.udid] = st, st
	tell := func() { h.tellStopLocked(s.udid, st) }
	if s.gate != nil {
		s.gate = nil
		tell()
		return
	}
	st.gate = h.gate.enter(gateStop, tell)
}

// tellStopLocked tells the helper to stop udid's session, now that st holds
// the USB gate.
func (h *Host) tellStopLocked(udid string, st *sessionStop) {
	if st.helper.gone {
		return // goneLocked ends st
	}
	st.timer = time.AfterFunc(closedWait, func() {
		h.mu.Lock()
		defer h.mu.Unlock()
		if h.stopping[udid] == st {
			logger.Warn("capture %s: the capture helper did not say its session stopped within %s", udid, closedWait)
			if st.helper.unconfirmed == nil {
				st.helper.unconfirmed = map[string]int{}
			}
			st.helper.unconfirmed[udid]++
			h.stoppedLocked(udid)
			h.notifyLocked()
		}
	})
	h.sendLocked(st.helper, controlOp{Op: opClose, UDID: udid})
}

// closedLocked handles hp's closed for udid, which says only the UDID. The
// helper answers every close once, so while an earlier one is unconfirmed this
// may be its answer, and the current stop waits for the next one or for
// closedWait. A stop the helper has not been told of is not answered yet.
func (h *Host) closedLocked(hp *helper, udid string) {
	if hp.unconfirmed[udid] > 0 {
		hp.unconfirmed[udid]--
		h.movedAt = h.cfg.now()
		return
	}
	if st := h.stopping[udid]; st != nil && st.helper == hp && st.timer != nil {
		h.stoppedLocked(udid)
	}
}

// stoppedLocked ends the stop of udid's session: the USB gate is free.
func (h *Host) stoppedLocked(udid string) {
	st := h.stopping[udid]
	if st == nil {
		return
	}
	if st.timer != nil {
		st.timer.Stop()
	}
	delete(h.stopping, udid)
	h.movedAt = h.cfg.now()
	st.at = h.movedAt
	close(st.done)
	h.gate.leave(st.gate)
}

// releaseLocked gives up s's hold of the USB gate, or its place in the queue.
// A source whose phone the re-enumeration program is running for keeps it
// until that ends.
func (h *Host) releaseLocked(s *source) {
	if s.gate == nil || s.running {
		return
	}
	t := s.gate
	s.gate = nil
	if t.granted { // it may have opened or re-enumerated a phone
		h.movedAt = h.cfg.now()
	}
	h.gate.leave(t)
	h.notifyLocked()
}

// sendLocked writes one control line.
func (h *Host) sendLocked(hp *helper, op controlOp) {
	b, _ := json.Marshal(op)
	_ = hp.ctrl.SetWriteDeadline(time.Now().Add(writeWait))
	if _, err := hp.ctrl.Write(append(b, '\n')); err != nil {
		logger.Warn("capture helper: %s %s: %v", op.Op, op.UDID, err)
	}
}

// helperFailed fails every device waiting on hp and forgets it.
func (h *Host) helperFailed(hp *helper, err error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.goneLocked(hp, err)
	logger.Warn("capture helper: %v", err)
}

// goneLocked forgets hp, whose sessions ended with it, and fails its
// devices with err.
func (h *Host) goneLocked(hp *helper, err error) {
	hp.gone = true
	if h.helper == hp {
		h.helper = nil
	}
	for udid, st := range h.stopping {
		if st.helper == hp {
			h.stoppedLocked(udid)
		}
	}
	for _, s := range h.devices {
		if s.helper == hp {
			s.failLocked(err)
		}
	}
	if hp.ctrl != nil {
		_ = hp.ctrl.Close()
	}
	h.notifyLocked()
}

// serve accepts the helper's connections.
func (h *Host) serve(ln net.Listener) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		go h.handshake(c)
	}
}

// handshake reads a new connection's hello: the control connection says
// its protocol, a device connection its UDID.
func (h *Host) handshake(c net.Conn) {
	_ = c.SetReadDeadline(time.Now().Add(handshakeWait))
	f, err := readFrame(c)
	_ = c.SetReadDeadline(time.Time{})
	var st status
	if err == nil && f.typ == frameStatus {
		st, err = parseStatus(f.payload)
	}
	if err != nil || f.typ != frameStatus || st.State != stateHello {
		_ = c.Close()
		return
	}
	if st.UDID == "" {
		h.control(c, st)
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	s := h.devices[st.UDID]
	if s == nil || s.closed || !s.opened || s.conn != nil || s.err != nil || s.helper == nil || s.helper.gone {
		_ = c.Close()
		return
	}
	s.conn = c
	s.connCh <- c
	h.notifyLocked()
}

// control adopts a helper's control connection.
func (h *Host) control(c net.Conn, st status) {
	if st.Protocol != ProtocolVersion {
		logger.Warn("capture helper speaks protocol %d, want %d", st.Protocol, ProtocolVersion)
		_ = c.Close()
		return
	}
	h.mu.Lock()
	hp := h.helper
	if hp == nil || hp.gone || !hp.launching() {
		h.mu.Unlock()
		_ = c.Close()
		return
	}
	hp.ctrl, hp.pid, hp.version = c, st.PID, st.Version
	close(hp.connected)
	h.notifyLocked()
	h.mu.Unlock()
	logger.Info("capture helper pid %d (version %s) connected", st.PID, st.Version)
	go h.readControl(hp)
}

// readControl follows the helper's control statuses until it exits.
func (h *Host) readControl(hp *helper) {
	for {
		f, err := readFrame(hp.ctrl)
		if err != nil {
			break
		}
		if f.typ != frameStatus {
			continue
		}
		st, err := parseStatus(f.payload)
		if err != nil {
			continue
		}
		refused := false
		h.mu.Lock()
		switch st.State {
		case stateWaitingPermission:
			hp.waitingPermission = true
		case stateReady:
			hp.waitingPermission = false
			hp.ready = true
		case stateDevices:
			if !hp.listed || !slices.Equal(hp.devices, st.Devices) {
				hp.listed, hp.devices, hp.listedAt = true, st.Devices, h.cfg.now()
				for _, s := range h.devices {
					if s.helper == hp && s.learning != nil {
						s.learning.list(st.Devices)
					}
				}
			}
		case stateClosed:
			h.closedLocked(hp, st.UDID)
		case stateUnavailable:
			hp.waitingPermission = false
			reason := st.Reason
			if reason == "" {
				reason = capture.ReasonHelperFailed
			}
			err := &capture.Unavailable{Reason: reason, Message: st.Message}
			if reason == capture.ReasonCameraPermission {
				hp.denied = err
				refused = true
			}
			for _, s := range h.devices {
				if s.helper == hp {
					s.failLocked(err)
				}
			}
		}
		h.notifyLocked()
		h.mu.Unlock()
		if refused {
			notePermissionDenied()
		}
	}
	h.mu.Lock()
	lost := error(&capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: "the capture helper exited"})
	if hp.denied != nil {
		lost = hp.denied
	}
	h.goneLocked(hp, lost)
	h.mu.Unlock()
	logger.Warn("capture helper pid %d exited", hp.pid)
}

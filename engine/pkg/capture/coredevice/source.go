package coredevice

import (
	"context"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/google/uuid"
)

// displayControl is the display service's requests, as source uses them.
type displayControl interface {
	supportInfo() (supportInfo, error)
	start(startRequest) (answer, error)
	status() (serverStatus, error)
	stop(ssrcs ...uint32) ([]uint32, error)
}

// displayReader reads how far the streamed display is turned and its
// panel's size.
type displayReader interface {
	read() (displayState, error)
}

// link is a connection to a device's display service: its controller, the
// tunnel's two addresses, and the display's turn (nil reads as upright).
type link struct {
	ctl           displayControl
	turn          displayReader
	Local, Remote net.IP
	close         func()
}

func (l *link) Close() {
	if l != nil && l.close != nil {
		l.close()
	}
}

// Timings of a run. Tests shorten them.
var (
	// reportEvery is the receiver report's period.
	reportEvery = time.Second
	// statusEvery is the status poll's period.
	statusEvery = 2 * time.Second
	// pliEvery is the shortest time between two PLIs.
	pliEvery = 500 * time.Millisecond
	// restartAfterPLIs is how many PLIs go unanswered before the media
	// stream restarts.
	restartAfterPLIs = 2
	// restartCooldown is the shortest time between two restarts: each one
	// churns the device's CoreDevice daemons.
	restartCooldown = 15 * time.Second
	// stopTimeout bounds the stop request at the end of a run.
	stopTimeout = 2 * time.Second
)

// replacedMessage is the capture-lost message when another client took
// the device's display stream.
const replacedMessage = "another client (Xcode Device Hub) took the device's screen stream"

// source is a capture.Source on a device's display stream.
type source struct {
	udid string
	// dial connects to the display service. Device sets it, and hands a
	// connection Wait already made to the first run through take.
	dial func(ctx context.Context) (*link, error)
	take func() *link

	keyOnce sync.Once
	keyReq  chan struct{} // a joiner's keyframe request, for the running run
}

func (s *source) Mode() capture.Mode { return capture.OnDemand }

// FPSControl is false: the device sends frames as its screen changes.
func (s *source) FPSControl() bool { return false }

// PlansAudio is true when the first subscriber asks for audio: the run
// then starts the device's audio stream beside its display stream.
func (s *source) PlansAudio(first capture.Options) bool { return first.Audio }

// RequestKeyframe asks the running stream for an IDR: the device sends one
// only when asked. A request while one is pending is dropped.
func (s *source) RequestKeyframe() {
	select {
	case s.keys() <- struct{}{}:
	default:
	}
}

func (s *source) keys() chan struct{} {
	s.keyOnce.Do(func() { s.keyReq = make(chan struct{}, 1) })
	return s.keyReq
}

// Run streams the device's display until ctx ends or the stream is lost.
func (s *source) Run(ctx context.Context, opts capture.Options, emit func(capture.Packet)) error {
	l := s.take()
	held := l != nil
	if l == nil {
		var err error
		if l, err = s.dial(ctx); err != nil {
			return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: err.Error()}
		}
	}
	r := &run{s: s, l: l, held: held, now: time.Now, wantAudio: opts.Audio}
	defer func() { r.l.Close() }()
	r.emit = func(p capture.Packet) {
		if p.Kind == capture.Video {
			r.lastFrame, r.lastVideoPTS, r.videoSeen = r.now(), p.PTS, true
			if p.Key {
				r.needKey, r.plis = false, 0 // the IDR came
			}
		}
		emit(p)
	}
	return r.loop(ctx)
}

// run is one media session.
type run struct {
	s    *source
	l    *link
	held bool // l is the connection Wait made, not one this run dialed
	emit func(capture.Packet)
	now  func() time.Time

	udp  *net.UDPConn
	ssrc uint32
	a    answer

	wantAudio bool
	au        *audioSession // nil without audio

	order reorderer
	asm   *assembler
	stats receiverStats

	lastHeard    time.Time
	lastFrame    time.Time // when the latest video frame was emitted
	lastVideoPTS time.Duration
	videoSeen    bool
	needKey      bool
	lastPLI      time.Time
	plis         int
	restarted    time.Time
	seenOurs     bool
	missing      int
}

func (r *run) loop(ctx context.Context) error {
	udp, err := net.ListenUDP("udp", &net.UDPAddr{IP: r.l.Local})
	if err != nil {
		return &capture.Unavailable{Reason: capture.ReasonHelperFailed, Message: fmt.Sprintf("UDP socket on %v: %v", r.l.Local, err)}
	}
	r.udp = udp
	defer udp.Close()
	r.asm = newAssembler(r.emit, func() { r.needKey = true })
	// The first VideoConfig carries the display's turn and its crop to the
	// panel.
	if d, err := r.display(); err == nil {
		r.asm.setRotation(d.rotation)
		r.asm.setPanel(d.width, d.height)
	} else {
		logger.Info("capture %s: reading the display's orientation: %v", r.s.udid, err)
	}
	if err := r.begin(ctx); err != nil {
		return err
	}
	in := make(chan datagram, 256)
	recvErr := make(chan error, 1)
	go receive(ctx, udp, r.now, in, recvErr)
	audioIn := make(chan datagram, 256)
	audioErr := make(chan error, 1)
	if r.wantAudio {
		r.startAudio(ctx, audioIn, audioErr)
	}
	defer func() {
		if r.au == nil {
			r.stop(r.ssrc)
			return
		}
		r.stop(r.ssrc, r.au.ssrc)
		_ = r.au.udp.Close()
	}()
	statusDone := make(chan statusResult, 1)
	statusBusy := false

	report := time.NewTicker(reportEvery)
	defer report.Stop()
	poll := time.NewTicker(statusEvery)
	defer poll.Stop()
	wake := time.NewTimer(time.Hour)
	defer wake.Stop()

	for {
		if t := r.order.waiting(); !t.IsZero() {
			wake.Reset(time.Until(t))
		}
		select {
		case <-ctx.Done():
			return nil
		case err := <-recvErr:
			return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: "the stream's UDP socket failed: " + err.Error()}
		case d := <-in:
			r.datagram(d.b, d.at)
		case d := <-audioIn:
			r.audioDatagram(d.b, d.at)
		case err := <-audioErr:
			logger.Info("capture %s: the audio stream's UDP socket failed: %v; streaming video only", r.s.udid, err)
		case <-wake.C:
			r.release(r.order.ready(r.now()))
		case <-r.s.keys():
			r.askKey(r.now())
		case <-report.C:
			now := r.now()
			if silent := now.Sub(r.lastHeard); silent > r.a.RTCPTimeout {
				return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: fmt.Sprintf("the device sent nothing for %v", silent.Round(time.Second))}
			}
			r.send(r.stats.report(r.ssrc, r.a.DeviceSSRC, now))
			if r.au != nil {
				r.au.send(r.s.udid, r.au.stats.report(r.au.ssrc, r.au.a.DeviceSSRC, now))
			}
			if err := r.recover(now); err != nil {
				return err
			}
		case <-poll.C:
			if !statusBusy {
				statusBusy = true
				go func() {
					var res statusResult
					res.st, res.err = r.l.ctl.status()
					res.disp, res.dispErr = r.display()
					statusDone <- res
				}()
			}
		case res := <-statusDone:
			statusBusy = false
			if err := r.checkStatus(res); err != nil {
				return err
			}
			r.checkRotation(res, r.now())
		}
	}
}

// statusResult is one status poll: the stream status and the display's
// state.
type statusResult struct {
	st      serverStatus
	err     error
	disp    displayState
	dispErr error
}

// display reads the display's state; a link without a reader is upright,
// of unknown size.
func (r *run) display() (displayState, error) {
	if r.l.turn == nil {
		return displayState{}, nil
	}
	return r.l.turn.read()
}

// checkRotation follows a turn of the display: the assembler announces it
// before the next IDR, and a PLI asks for that IDR now. A failed read keeps
// the last turn. The panel's size, for the crop, is kept up to date too.
func (r *run) checkRotation(res statusResult, now time.Time) {
	if res.dispErr != nil {
		logger.Info("capture %s: reading the display's orientation: %v", r.s.udid, res.dispErr)
		return
	}
	r.asm.setPanel(res.disp.width, res.disp.height)
	if res.disp.rotation == r.asm.rotation {
		return
	}
	logger.Info("capture %s: the display turned to %d degrees", r.s.udid, res.disp.rotation)
	r.asm.setRotation(res.disp.rotation)
	r.send(pli(r.ssrc, r.a.DeviceSSRC))
	r.lastPLI = now
}

// begin starts the run's first media stream. The connection Wait made at
// the attach can have ended by the time the first run uses it; the run
// then connects again and starts once more.
func (r *run) begin(ctx context.Context) error {
	err := r.start()
	if err != nil && r.held && errors.Is(err, errClosed) {
		logger.Info("capture %s: the display service connection made at attach ended (%v); connecting again", r.s.udid, err)
		r.held = false
		l, derr := r.s.dial(ctx)
		if derr != nil {
			return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: derr.Error()}
		}
		r.l.Close()
		r.l = l
		err = r.start()
	}
	if err != nil {
		return refused(err)
	}
	return nil
}

// refused is a start the device refused.
func refused(err error) error {
	return &capture.Unavailable{Reason: capture.ReasonHelperFailed, Message: "the device refused the display stream: " + err.Error()}
}

// start asks the device for a media stream to our UDP socket.
func (r *run) start() error {
	r.ssrc = randomSSRC()
	offer, err := buildOffer(uuid.New().String(), r.ssrc, false)
	if err != nil {
		return err
	}
	a, err := r.l.ctl.start(startRequest{
		Offer:           offer,
		ClientSessionID: uuid.New(),
		DisplayID:       1,
		ReceiverIP:      r.l.Local.String(),
		ReceiverPort:    r.udp.LocalAddr().(*net.UDPAddr).Port,
		SenderIP:        r.l.Remote.String(),
	})
	if err != nil {
		return err
	}
	r.a = a
	r.lastHeard = r.now()
	r.seenOurs, r.missing = false, 0
	logger.Info("capture %s: CoreDevice display stream started (%dx%d, ssrc %#x)", r.s.udid, a.Width, a.Height, r.ssrc)
	return nil
}

// stop ends our own sessions, and only ours.
func (r *run) stop(ssrcs ...uint32) {
	done := make(chan struct{})
	go func() {
		defer close(done)
		if _, err := r.l.ctl.stop(ssrcs...); err != nil {
			logger.Info("capture %s: stopping the display stream: %v", r.s.udid, err)
		}
	}()
	select {
	case <-done:
	case <-time.After(stopTimeout):
	}
}

func (r *run) send(b []byte) {
	if _, err := r.udp.WriteToUDP(b, r.a.Sender); err != nil {
		logger.Info("capture %s: RTCP to %v: %v", r.s.udid, r.a.Sender, err)
	}
}

// datagram handles one datagram from the device.
func (r *run) datagram(b []byte, at time.Time) {
	r.lastHeard = at
	if isRTCP(b) {
		if ntp, ok := readRTCP(b, r.a.DeviceSSRC); ok {
			r.stats.senderReport(ntp, at)
		}
		return
	}
	p, err := parseRTP(b)
	if err != nil || p.PT != uint8(r.a.PayloadType) || p.SSRC != r.a.DeviceSSRC {
		return
	}
	out := r.order.push(p, at)
	r.stats.packet(p.Seq, p.TS, at)
	r.release(out)
}

func (r *run) release(out []released) {
	for _, x := range out {
		if x.gap {
			r.asm.gap()
		}
		r.asm.push(x.p)
	}
}

// askKey sends a PLI for a joiner, unless the stream already waits for an
// IDR; recover follows it up like any other.
func (r *run) askKey(now time.Time) {
	if r.needKey || r.asm.needIDR {
		return
	}
	r.needKey = true
	r.send(pli(r.ssrc, r.a.DeviceSSRC))
	r.lastPLI = now
	r.plis = 1
}

// recover sends a PLI while the stream waits for an IDR, and restarts the
// media stream when PLIs go unanswered.
func (r *run) recover(now time.Time) error {
	if !r.needKey && !r.asm.needIDR {
		return nil
	}
	if now.Sub(r.lastPLI) < pliEvery {
		return nil
	}
	if r.plis >= restartAfterPLIs && now.Sub(r.restarted) >= restartCooldown {
		logger.Info("capture %s: no IDR after %d PLIs; restarting the display stream", r.s.udid, r.plis)
		r.stop(r.ssrc)
		r.restarted = now
		r.plis = 0
		r.order = reorderer{}
		r.stats = receiverStats{}
		r.asm.newStream(now.Sub(r.lastFrame))
		if err := r.start(); err != nil {
			return refused(err)
		}
		return nil
	}
	r.send(pli(r.ssrc, r.a.DeviceSSRC))
	r.lastPLI = now
	r.plis++
	return nil
}

// checkStatus ends the run when our session is gone: replaced by another
// client's video session, or ended by the device.
func (r *run) checkStatus(res statusResult) error {
	if res.err != nil {
		if errors.Is(res.err, errClosed) || strings.Contains(res.err.Error(), "GOAWAY") {
			return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: "the display service connection ended: " + res.err.Error()}
		}
		logger.Info("capture %s: display stream status: %v", r.s.udid, res.err)
		return nil
	}
	ours, other := res.st.find(r.ssrc)
	switch {
	case ours:
		r.seenOurs, r.missing = true, 0
	case other:
		return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: replacedMessage}
	default:
		// A status right after the start can miss the new session.
		r.missing++
		if r.seenOurs || r.missing >= 2 {
			return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: "the device ended the display stream"}
		}
	}
	return nil
}

// datagram is one datagram from the device and when it arrived.
type datagram struct {
	b  []byte
	at time.Time
}

// receive reads udp into in until it fails, which it reports on errc, or
// ctx ends.
func receive(ctx context.Context, udp *net.UDPConn, now func() time.Time, in chan<- datagram, errc chan<- error) {
	buf := make([]byte, 65536)
	for {
		n, err := udp.Read(buf)
		if err != nil {
			errc <- err
			return
		}
		select {
		case in <- datagram{append([]byte(nil), buf[:n]...), now()}:
		case <-ctx.Done():
			return
		}
	}
}

// audioSession is a run's audio stream: a second media session, to a UDP
// socket of its own.
type audioSession struct {
	udp   *net.UDPConn
	ssrc  uint32
	a     answer
	stats receiverStats
	dep   audioDepacketizer
}

func (au *audioSession) send(udid string, b []byte) {
	if _, err := au.udp.WriteToUDP(b, au.a.Sender); err != nil {
		logger.Info("capture %s: audio RTCP to %v: %v", udid, au.a.Sender, err)
	}
}

// startAudio starts the device's audio stream and announces its format.
// When it cannot, the run goes on with video only: it announces no audio,
// so subscribers stop waiting for it.
func (r *run) startAudio(ctx context.Context, in chan<- datagram, errc chan<- error) {
	fail := func(err error) {
		logger.Info("capture %s: %v; streaming video only", r.s.udid, err)
		r.emit(capture.Packet{Kind: capture.AudioConfig})
	}
	udp, err := net.ListenUDP("udp", &net.UDPAddr{IP: r.l.Local})
	if err != nil {
		fail(fmt.Errorf("audio UDP socket on %v: %w", r.l.Local, err))
		return
	}
	ssrc := randomSSRC()
	offer, err := buildOffer(uuid.New().String(), ssrc, true)
	if err != nil {
		_ = udp.Close()
		fail(err)
		return
	}
	a, err := r.l.ctl.start(startRequest{
		Audio:           true,
		Offer:           offer,
		ClientSessionID: uuid.New(),
		ReceiverIP:      r.l.Local.String(),
		ReceiverPort:    udp.LocalAddr().(*net.UDPAddr).Port,
		SenderIP:        r.l.Remote.String(),
	})
	if err != nil {
		_ = udp.Close()
		fail(fmt.Errorf("the device refused the audio stream: %w", err))
		return
	}
	format, err := audioFormat(a.AudioMode)
	if err != nil {
		r.stop(ssrc)
		_ = udp.Close()
		fail(err)
		return
	}
	r.au = &audioSession{udp: udp, ssrc: ssrc, a: a, stats: receiverStats{clock: audioClock}, dep: audioDepacketizer{emit: r.emit}}
	logger.Info("capture %s: CoreDevice audio stream started (AAC-ELD, ssrc %#x)", r.s.udid, ssrc)
	r.emit(capture.Packet{Kind: capture.AudioConfig, Audio: format})
	go receive(ctx, udp, r.now, in, errc)
}

// audioDatagram handles one datagram from the device's audio stream.
func (r *run) audioDatagram(b []byte, at time.Time) {
	au := r.au
	if isRTCP(b) {
		if ntp, ok := readRTCP(b, au.a.DeviceSSRC); ok {
			au.stats.senderReport(ntp, at)
		}
		return
	}
	p, err := parseRTP(b)
	if err != nil || p.PT != uint8(au.a.PayloadType) || p.SSRC != au.a.DeviceSSRC {
		return
	}
	au.stats.packet(p.Seq, p.TS, at)
	au.dep.push(p, func() (time.Duration, bool) {
		return r.lastVideoPTS + at.Sub(r.lastFrame), r.videoSeen
	})
}

// randomSSRC returns a nonzero random SSRC.
func randomSSRC() uint32 {
	var b [4]byte
	for {
		_, _ = rand.Read(b[:])
		if v := binary.BigEndian.Uint32(b[:]); v != 0 {
			return v
		}
	}
}

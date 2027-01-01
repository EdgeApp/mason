package coredevice

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
)

// fakeDisplay is a display service whose media stream is a loopback UDP
// socket the test drives.
type fakeDisplay struct {
	t   *testing.T
	dev *net.UDPConn // the device's RTP/RTCP socket
	// devSSRC is the SSRC the device sends with: the recording's.
	devSSRC     uint32
	rtcpTimeout time.Duration

	mu       sync.Mutex
	starts   []startRequest
	ssrcs    []uint32 // ours, from each start's offer
	stops    [][]uint32
	startErr error
	support  supportInfo
	statusFn func(ours uint32) (serverStatus, error)
	started  chan startRequest
	turn     *fakeTurn

	// The audio stream: its starts, our SSRC from each, the SSRC the
	// device sends with (the audio recording's), the mode it answers and
	// a refusal.
	audioStarts  []startRequest
	audioSSRCs   []uint32
	audioDevSSRC uint32
	audioMode    int
	audioErr     error
	audioStarted chan startRequest
}

func newFakeDisplay(t *testing.T) *fakeDisplay {
	t.Helper()
	dev, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = dev.Close() })
	return &fakeDisplay{
		t: t, dev: dev, devSSRC: recordingSSRC(t), rtcpTimeout: 20 * time.Second,
		support:      supportInfo{Description: mirroredCapability},
		started:      make(chan startRequest, 8),
		audioDevSSRC: audioRecordingSSRC(t), audioMode: eldStreamMode,
		audioStarted: make(chan startRequest, 8),
	}
}

func audioRecordingSSRC(t *testing.T) uint32 {
	for _, r := range readRecording(t, "audio.rtp") {
		if !isRTCP(r.Data) {
			return binary.BigEndian.Uint32(r.Data[8:])
		}
	}
	t.Fatal("no RTP in the audio recording")
	return 0
}

func recordingSSRC(t *testing.T) uint32 {
	for _, r := range readRecording(t, "video.rtp") {
		if !isRTCP(r.Data) {
			return binary.BigEndian.Uint32(r.Data[8:])
		}
	}
	t.Fatal("no RTP in the recording")
	return 0
}

func (f *fakeDisplay) supportInfo() (supportInfo, error) { return f.support, nil }

func (f *fakeDisplay) start(r startRequest) (answer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.Audio {
		return f.startAudio(r)
	}
	if f.startErr != nil {
		return answer{}, f.startErr
	}
	_, blob := decodeOffer(f.t, r.Offer)
	settings := readPB(f.t, readPB(f.t, blob)[5][0].([]byte))
	f.starts = append(f.starts, r)
	f.ssrcs = append(f.ssrcs, uint32(settings[1][0].(uint64)))
	f.started <- r
	return answer{
		Sender:       f.dev.LocalAddr().(*net.UDPAddr),
		ReceiverPort: r.ReceiverPort,
		PayloadType:  payloadTypeAVC,
		DeviceSSRC:   f.devSSRC,
		SSRC:         f.ssrcs[len(f.ssrcs)-1],
		Width:        1184, Height: 2560, FPS: 60,
		RTCPTimeout: f.rtcpTimeout,
	}, nil
}

// startAudio answers an audio start; the caller holds mu.
func (f *fakeDisplay) startAudio(r startRequest) (answer, error) {
	if f.audioErr != nil {
		return answer{}, f.audioErr
	}
	_, blob := decodeOffer(f.t, r.Offer)
	settings := readPB(f.t, readPB(f.t, blob)[3][0].([]byte))
	f.audioStarts = append(f.audioStarts, r)
	f.audioSSRCs = append(f.audioSSRCs, uint32(settings[1][0].(uint64)))
	f.audioStarted <- r
	return answer{
		Sender:       f.dev.LocalAddr().(*net.UDPAddr),
		ReceiverPort: r.ReceiverPort,
		PayloadType:  payloadTypeAACELD,
		DeviceSSRC:   f.audioDevSSRC,
		SSRC:         f.audioSSRCs[len(f.audioSSRCs)-1],
		RTCPTimeout:  f.rtcpTimeout,
		AudioMode:    f.audioMode,
	}, nil
}

func (f *fakeDisplay) status() (serverStatus, error) {
	f.mu.Lock()
	fn := f.statusFn
	ours := uint32(0)
	if len(f.ssrcs) > 0 {
		ours = f.ssrcs[len(f.ssrcs)-1]
	}
	f.mu.Unlock()
	if fn != nil {
		return fn(ours)
	}
	return serverStatus{Running: true, Sessions: []session{{Video: true, SSRC: ours}}}, nil
}

func (f *fakeDisplay) stop(ssrcs ...uint32) ([]uint32, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.stops = append(f.stops, ssrcs)
	return ssrcs, nil
}

func (f *fakeDisplay) counts() (starts, stops int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.starts), len(f.stops)
}

// to is where the device sends: our UDP socket.
func (f *fakeDisplay) to(r startRequest) *net.UDPAddr {
	return &net.UDPAddr{IP: net.ParseIP(r.ReceiverIP), Port: r.ReceiverPort}
}

// replay sends the recording's datagrams to r's socket, in order, without
// its delays. It stops when the test closes the device's socket.
func (f *fakeDisplay) replay(r startRequest, recs []rtpRecord) {
	f.replayPaced(r, recs, func(int) bool { return true })
}

// replayPaced is replay for a test that needs every unit: after the nth
// unit's last datagram it waits until got(n), so a source that the computer
// runs late loses none to a full socket buffer. It stops when the test ends.
func (f *fakeDisplay) replayPaced(r startRequest, recs []rtpRecord, got func(units int) bool) {
	units := 0
	for _, rec := range recs {
		if _, err := f.dev.WriteToUDP(rec.Data, f.to(r)); err != nil {
			return
		}
		time.Sleep(50 * time.Microsecond) // stay inside the socket buffer
		if isRTCP(rec.Data) || rec.Data[1]&0x80 == 0 {
			continue
		}
		units++
		for !got(units) {
			if f.t.Context().Err() != nil {
				return
			}
			time.Sleep(50 * time.Microsecond)
		}
	}
}

// readRTCPFrom returns the next datagram our source sent the device.
func (f *fakeDisplay) readRTCPFrom(timeout time.Duration) ([]byte, error) {
	_ = f.dev.SetReadDeadline(time.Now().Add(timeout))
	buf := make([]byte, 1500)
	n, _, err := f.dev.ReadFromUDP(buf)
	return buf[:n], err
}

func (f *fakeDisplay) link() *link {
	l := &link{ctl: f, Local: net.IPv4(127, 0, 0, 1), Remote: net.IPv4(127, 0, 0, 1)}
	if f.turn != nil {
		l.turn = f.turn
	}
	return l
}

// fakeTurn is a display whose turn the test sets.
type fakeTurn struct {
	mu    sync.Mutex
	rot   int
	w, h  int // the panel
	err   error
	reads int
}

func (f *fakeTurn) read() (displayState, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reads++
	return displayState{rotation: f.rot, width: f.w, height: f.h}, f.err
}

func (f *fakeTurn) set(rot int, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.rot, f.err = rot, err
}

func (f *fakeTurn) count() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.reads
}

func (f *fakeDisplay) source() *source {
	return &source{udid: fakeUDID, dial: func(context.Context) (*link, error) { return f.link(), nil }, take: func() *link { return nil }}
}

// packets collects emitted packets.
type packets struct {
	mu sync.Mutex
	pk []capture.Packet
}

func (p *packets) emit(x capture.Packet) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pk = append(p.pk, x)
}

func (p *packets) count(kind capture.Kind) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	n := 0
	for _, x := range p.pk {
		if x.Kind == kind {
			n++
		}
	}
	return n
}

func (p *packets) all() []capture.Packet {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]capture.Packet(nil), p.pk...)
}

// shorten sets the run's timings for a test.
func shorten(t *testing.T, report, status, pliGap time.Duration, plis int, cooldown time.Duration) {
	old := []any{reportEvery, statusEvery, pliEvery, restartAfterPLIs, restartCooldown}
	reportEvery, statusEvery, pliEvery, restartAfterPLIs, restartCooldown = report, status, pliGap, plis, cooldown
	t.Cleanup(func() {
		reportEvery, statusEvery, pliEvery = old[0].(time.Duration), old[1].(time.Duration), old[2].(time.Duration)
		restartAfterPLIs, restartCooldown = old[3].(int), old[4].(time.Duration)
	})
}

type runResult struct{ err error }

func runSource(src *source, opts capture.Options, p *packets) (context.CancelFunc, chan runResult) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan runResult, 1)
	go func() { done <- runResult{src.Run(ctx, opts, p.emit)} }()
	return cancel, done
}

func waitStart(t *testing.T, f *fakeDisplay) startRequest {
	t.Helper()
	select {
	case r := <-f.started:
		return r
	case <-time.After(5 * time.Second):
		t.Fatal("no start")
	}
	return startRequest{}
}

func waitDone(t *testing.T, done chan runResult) error {
	t.Helper()
	select {
	case r := <-done:
		return r.err
	case <-time.After(10 * time.Second):
		t.Fatal("Run did not return")
	}
	return nil
}

func TestSourceReplay(t *testing.T) {
	f := newFakeDisplay(t)
	recs := readRecording(t, "video.rtp")
	markers := 0
	for _, r := range recs {
		if !isRTCP(r.Data) && r.Data[1]&0x80 != 0 {
			markers++
		}
	}
	var p packets
	cancel, done := runSource(f.source(), capture.Options{FPS: 15}, &p)
	req := waitStart(t, f)
	if req.DisplayID != 1 || req.ReceiverIP != "127.0.0.1" || req.SenderIP != "127.0.0.1" || req.Audio {
		t.Fatalf("start %+v", req)
	}
	go f.replayPaced(req, recs, func(units int) bool { return p.count(capture.Video) >= units })
	waitFor(t, fmt.Sprintf("every unit (%d)", markers), func() bool {
		return p.count(capture.Video) == markers
	})
	cancel()
	if err := waitDone(t, done); err != nil {
		t.Fatal(err)
	}
	pk := p.all()
	if pk[0].Kind != capture.VideoConfig || pk[1].Kind != capture.Video || !pk[1].Key {
		t.Fatalf("first packets %v %v", pk[0].Kind, pk[1].Kind)
	}
	for i := 2; i < len(pk); i++ {
		if pk[i].PTS < pk[i-1].PTS {
			t.Fatalf("packet %d out of order", i)
		}
	}
	// ctx cancel stopped our own session, and only ours, and closed the
	// socket.
	if len(f.stops) != 1 || len(f.stops[0]) != 1 || f.stops[0][0] != f.ssrcs[0] {
		t.Fatalf("stops %v for %#x", f.stops, f.ssrcs[0])
	}
	c, err := net.ListenUDP("udp", f.to(req))
	if err != nil {
		t.Fatalf("the socket is still bound: %v", err)
	}
	_ = c.Close()
}

func TestSourceSendsReports(t *testing.T) {
	shorten(t, 20*time.Millisecond, time.Hour, time.Hour, 2, time.Hour)
	f := newFakeDisplay(t)
	var p packets
	cancel, done := runSource(f.source(), capture.Options{}, &p)
	defer func() { cancel(); _ = waitDone(t, done) }()
	waitStart(t, f)
	for i := 0; i < 3; {
		b, err := f.readRTCPFrom(time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if b[1] == rtcpPSFB {
			continue // no IDR yet, so the source also asks for one
		}
		i++
		if b[1] != rtcpRR || binary.BigEndian.Uint32(b[4:]) != f.ssrcs[0] || binary.BigEndian.Uint32(b[8:]) != f.devSSRC || len(b) != 44 || b[33] != rtcpSDES {
			t.Fatalf("report % x", b)
		}
	}
}

// After a gap the source asks for an IDR every pliEvery; when two go
// unanswered it restarts the stream, stopping its old session.
func TestSourcePLIThenRestart(t *testing.T) {
	shorten(t, 10*time.Millisecond, time.Hour, 30*time.Millisecond, 2, 0)
	f := newFakeDisplay(t)
	sps, pps, _ := fixtureParams(t)
	var p packets
	cancel, done := runSource(f.source(), capture.Options{}, &p)
	defer func() { cancel(); _ = waitDone(t, done) }()
	req := waitStart(t, f)
	send := func(seq uint16, ts uint32, marker bool, payload []byte) {
		b := rtpBytes(seq, ts, marker, payload)
		binary.BigEndian.PutUint32(b[8:], f.devSSRC)
		if _, err := f.dev.WriteToUDP(b, f.to(req)); err != nil {
			t.Fatal(err)
		}
	}
	send(1, 0, false, configPayload(sps, pps))
	send(2, 0, true, nal(5, 1))
	waitFor(t, "the IDR", func() bool { return p.count(capture.Video) == 1 })
	send(4, 800, true, nal(1, 2)) // 3 is lost
	plis := 0
	deadline := time.Now().Add(3 * time.Second)
	for plis < 2 && time.Now().Before(deadline) {
		b, err := f.readRTCPFrom(time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if b[1] == rtcpPSFB && b[0]&0x1f == 1 {
			if binary.BigEndian.Uint32(b[4:]) != f.ssrcs[0] || binary.BigEndian.Uint32(b[8:]) != f.devSSRC {
				t.Fatalf("PLI % x", b)
			}
			plis++
		}
	}
	if plis < 2 {
		t.Fatalf("%d PLIs", plis)
	}
	waitFor(t, "the restart", func() bool { s, st := f.counts(); return s == 2 && st == 1 })
	if f.stops[0][0] != f.ssrcs[0] || f.ssrcs[1] == f.ssrcs[0] {
		t.Fatalf("restart stopped %v; ssrcs %v", f.stops, f.ssrcs)
	}
	// The new session's timestamps start anywhere; its first IDR still
	// follows the last frame, by about the time since it: two PLI periods
	// at least, not the microsecond a clamped timestamp would get.
	req = waitStart(t, f)
	send(1, 3_000_000_000, false, configPayload(sps, pps))
	send(2, 3_000_000_000, true, nal(5, 3))
	waitFor(t, "the new session's IDR", func() bool { return p.count(capture.Video) == 2 })
	var pts []time.Duration
	for _, x := range p.all() {
		if x.Kind == capture.Video {
			pts = append(pts, x.PTS)
		}
	}
	if gap := pts[1] - pts[0]; gap < 50*time.Millisecond || gap > 5*time.Second {
		t.Fatalf("PTS across the restart %v", pts)
	}
}

// An IDR answering the PLI ends the recovery: no restart.
func TestSourcePLIAnswered(t *testing.T) {
	shorten(t, 10*time.Millisecond, time.Hour, 20*time.Millisecond, 6, 0)
	f := newFakeDisplay(t)
	sps, pps, _ := fixtureParams(t)
	var p packets
	cancel, done := runSource(f.source(), capture.Options{}, &p)
	defer func() { cancel(); _ = waitDone(t, done) }()
	req := waitStart(t, f)
	// The stream has no IDR yet, so the source asks for one.
	for {
		got, err := f.readRTCPFrom(time.Second)
		if err != nil {
			t.Fatal(err)
		}
		if got[1] == rtcpPSFB {
			break
		}
	}
	for i, d := range [][]byte{
		rtpBytes(1, 400, false, configPayload(sps, pps)),
		rtpBytes(2, 400, true, nal(5, 1)),
	} {
		binary.BigEndian.PutUint32(d[8:], f.devSSRC)
		if _, err := f.dev.WriteToUDP(d, f.to(req)); err != nil {
			t.Fatal(i, err)
		}
	}
	waitFor(t, "the IDR", func() bool { return p.count(capture.Video) == 1 })
	time.Sleep(200 * time.Millisecond) // ten PLI gaps
	if s, _ := f.counts(); s != 1 {
		t.Fatalf("%d starts", s)
	}
}

func TestSourceSilence(t *testing.T) {
	shorten(t, 10*time.Millisecond, time.Hour, time.Hour, 2, time.Hour)
	f := newFakeDisplay(t)
	f.rtcpTimeout = 300 * time.Millisecond
	var p packets
	cancel, done := runSource(f.source(), capture.Options{}, &p)
	defer cancel()
	req := waitStart(t, f)
	sr := recordedSR(t)
	binary.BigEndian.PutUint32(sr[4:], f.devSSRC)
	// Sender reports alone, as on a still screen, keep the run alive.
	for i := 0; i < 10; i++ {
		_, _ = f.dev.WriteToUDP(sr, f.to(req))
		time.Sleep(60 * time.Millisecond)
	}
	select {
	case r := <-done:
		t.Fatalf("a still screen ended the run: %v", r.err)
	default:
	}
	// Then nothing at all.
	err := waitDone(t, done)
	var u *capture.Unavailable
	if !errors.As(err, &u) || u.Reason != capture.ReasonCaptureLost || !strings.Contains(u.Message, "sent nothing") {
		t.Fatalf("error %v", err)
	}
}

func TestSourceReplaced(t *testing.T) {
	shorten(t, time.Hour, 10*time.Millisecond, time.Hour, 2, time.Hour)
	f := newFakeDisplay(t)
	polls := 0
	f.statusFn = func(ours uint32) (serverStatus, error) {
		polls++
		if polls < 3 {
			return serverStatus{Sessions: []session{{Video: true, SSRC: ours}}}, nil
		}
		return serverStatus{Sessions: []session{{Video: true, SSRC: ours + 1}}}, nil
	}
	var p packets
	_, done := runSource(f.source(), capture.Options{}, &p)
	err := waitDone(t, done)
	var u *capture.Unavailable
	if !errors.As(err, &u) || u.Reason != capture.ReasonCaptureLost || u.Message != replacedMessage {
		t.Fatalf("error %v", err)
	}
	if _, stops := f.counts(); stops != 1 {
		t.Fatalf("%d stops", stops)
	}
}

func TestSourceSessionEnded(t *testing.T) {
	shorten(t, time.Hour, 10*time.Millisecond, time.Hour, 2, time.Hour)
	for _, seen := range []bool{false, true} {
		f := newFakeDisplay(t)
		polls := 0
		f.statusFn = func(ours uint32) (serverStatus, error) {
			polls++
			if seen && polls == 1 {
				return serverStatus{Sessions: []session{{Video: true, SSRC: ours}}}, nil
			}
			if polls == 2 && !seen {
				return serverStatus{}, errors.New("a slow reply") // logged, not fatal
			}
			return serverStatus{}, nil
		}
		var p packets
		_, done := runSource(f.source(), capture.Options{}, &p)
		err := waitDone(t, done)
		if !strings.Contains(err.Error(), "ended the display stream") {
			t.Fatalf("seen=%v: %v", seen, err)
		}
	}
}

func TestSourceConnectionEnded(t *testing.T) {
	shorten(t, time.Hour, 10*time.Millisecond, time.Hour, 2, time.Hour)
	f := newFakeDisplay(t)
	f.statusFn = func(uint32) (serverStatus, error) { return serverStatus{}, errClosed }
	var p packets
	_, done := runSource(f.source(), capture.Options{}, &p)
	if err := waitDone(t, done); !strings.Contains(err.Error(), "connection ended") {
		t.Fatalf("error %v", err)
	}
}

func TestSourceStartRefused(t *testing.T) {
	f := newFakeDisplay(t)
	f.startErr = &controlError{Code: codeMediaInUse, Message: "busy"}
	var p packets
	_, done := runSource(f.source(), capture.Options{}, &p)
	err := waitDone(t, done)
	var u *capture.Unavailable
	if !errors.As(err, &u) || u.Reason != capture.ReasonHelperFailed || !strings.Contains(u.Message, "9022") {
		t.Fatalf("error %v", err)
	}
	if _, stops := f.counts(); stops != 0 {
		t.Fatal("stopped a stream that never started")
	}
}

func TestSourceDialFails(t *testing.T) {
	src := &source{udid: fakeUDID, take: func() *link { return nil },
		dial: func(context.Context) (*link, error) { return nil, errors.New("no CoreDevice tunnel") }}
	err := src.Run(context.Background(), capture.Options{}, func(capture.Packet) {})
	var u *capture.Unavailable
	if !errors.As(err, &u) || u.Reason != capture.ReasonCaptureLost || !strings.Contains(u.Message, "tunnel") {
		t.Fatalf("error %v", err)
	}
}

func TestSourceBadLocalAddress(t *testing.T) {
	f := newFakeDisplay(t)
	src := &source{udid: fakeUDID, take: func() *link { return nil },
		dial: func(context.Context) (*link, error) {
			return &link{ctl: f, Local: net.ParseIP("203.0.113.9"), Remote: net.IPv4(127, 0, 0, 1)}, nil
		}}
	err := src.Run(context.Background(), capture.Options{}, func(capture.Packet) {})
	if err == nil || !strings.Contains(err.Error(), "UDP socket") {
		t.Fatalf("error %v", err)
	}
}

func TestSourceTakesWaitsLink(t *testing.T) {
	f := newFakeDisplay(t)
	dialed := false
	held := f.link()
	closed := false
	held.close = func() { closed = true }
	src := &source{udid: fakeUDID, take: func() *link { l := held; held = nil; return l },
		dial: func(context.Context) (*link, error) { dialed = true; return f.link(), nil }}
	var p packets
	cancel, done := runSource(src, capture.Options{}, &p)
	waitStart(t, f)
	cancel()
	_ = waitDone(t, done)
	if dialed || !closed {
		t.Fatalf("dialed %v, closed %v", dialed, closed)
	}
}

func TestSourceModes(t *testing.T) {
	s := &source{}
	if s.Mode() != capture.OnDemand || s.FPSControl() || !s.PlansAudio(capture.Options{Audio: true}) || s.PlansAudio(capture.Options{}) {
		t.Fatal("modes")
	}
	if randomSSRC() == 0 {
		t.Fatal("zero SSRC")
	}
}

// sendUnits sends RTP units from the device: each is a timestamp and its
// payloads, the last one marked.
func (f *fakeDisplay) sendUnits(t *testing.T, req startRequest, seq *uint16, units ...rtpUnit) {
	t.Helper()
	for _, u := range units {
		for i, pl := range u.payloads {
			*seq++
			b := rtpBytes(*seq, u.ts, i == len(u.payloads)-1, pl)
			binary.BigEndian.PutUint32(b[8:], f.devSSRC)
			if _, err := f.dev.WriteToUDP(b, f.to(req)); err != nil {
				t.Fatal(err)
			}
		}
	}
}

type rtpUnit struct {
	ts       uint32
	payloads [][]byte
}

// configs returns the rotations of the VideoConfigs emitted.
func (p *packets) configs() []int {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []int
	for _, x := range p.pk {
		if x.Kind == capture.VideoConfig {
			out = append(out, x.Video.Rotation)
		}
	}
	return out
}

// The first VideoConfig carries the turn read before the start, and the
// SPS cropped to the panel read with it.
func TestSourceRotationFirstConfig(t *testing.T) {
	f := newFakeDisplay(t)
	f.turn = &fakeTurn{rot: 270, w: 1179, h: 2556}
	var p packets
	cancel, done := runSource(f.source(), capture.Options{}, &p)
	defer func() { cancel(); _ = waitDone(t, done) }()
	req := waitStart(t, f)
	go f.replay(req, readRecording(t, "video.rtp"))
	waitFor(t, "the first frame", func() bool { return p.count(capture.Video) > 0 })
	if got := p.configs(); len(got) == 0 || got[0] != 270 {
		t.Fatalf("configs %v", got)
	}
	for _, x := range p.all() {
		if x.Kind == capture.VideoConfig {
			if x.Video.Width != 1178 || x.Video.Height != 2556 {
				t.Fatalf("first config %dx%d", x.Video.Width, x.Video.Height)
			}
			break
		}
	}
}

// A turn seen at a poll sends a PLI, and the next IDR comes after a
// VideoConfig with the new turn.
func TestSourceRotationChange(t *testing.T) {
	shorten(t, time.Hour, 10*time.Millisecond, time.Hour, 2, time.Hour)
	f := newFakeDisplay(t)
	f.turn = &fakeTurn{}
	sps, pps, _ := fixtureParams(t)
	var p packets
	cancel, done := runSource(f.source(), capture.Options{}, &p)
	defer func() { cancel(); _ = waitDone(t, done) }()
	req := waitStart(t, f)
	seq := uint16(0)
	f.sendUnits(t, req, &seq, rtpUnit{0, [][]byte{configPayload(sps, pps), nal(5, 1)}})
	waitFor(t, "the IDR", func() bool { return p.count(capture.Video) == 1 })
	f.turn.set(90, nil)
	for {
		b, err := f.readRTCPFrom(time.Second)
		if err != nil {
			t.Fatal("no PLI after the turn: ", err)
		}
		if b[1] == rtcpPSFB {
			break
		}
	}
	f.sendUnits(t, req, &seq,
		rtpUnit{400, [][]byte{nal(1, 2)}},
		rtpUnit{800, [][]byte{configPayload(sps, pps), nal(5, 3)}},
	)
	waitFor(t, "the frames", func() bool { return p.count(capture.Video) == 3 })
	pk := p.all()
	var order []string
	for _, x := range pk {
		switch {
		case x.Kind == capture.VideoConfig:
			order = append(order, "config"+strconv.Itoa(x.Video.Rotation))
		case x.Key:
			order = append(order, "I")
		default:
			order = append(order, "P")
		}
	}
	if got := strings.Join(order, " "); got != "config0 I P config90 I" {
		t.Fatalf("packets %s", got)
	}
}

// A failed read keeps the last turn and does not end the run.
func TestSourceRotationReadFails(t *testing.T) {
	shorten(t, time.Hour, 10*time.Millisecond, time.Hour, 2, time.Hour)
	f := newFakeDisplay(t)
	f.turn = &fakeTurn{rot: 90}
	sps, pps, _ := fixtureParams(t)
	var p packets
	cancel, done := runSource(f.source(), capture.Options{}, &p)
	defer func() { cancel(); _ = waitDone(t, done) }()
	req := waitStart(t, f)
	f.turn.set(0, errors.New("deviceinfo: no reply within 5s"))
	reads := f.turn.count()
	waitFor(t, "failed reads", func() bool { return f.turn.count() >= reads+3 })
	seq := uint16(0)
	f.sendUnits(t, req, &seq, rtpUnit{0, [][]byte{configPayload(sps, pps), nal(5, 1)}})
	waitFor(t, "the IDR", func() bool { return p.count(capture.Video) == 1 })
	if got := p.configs(); len(got) != 1 || got[0] != 90 {
		t.Fatalf("configs %v", got)
	}
	select {
	case r := <-done:
		t.Fatalf("the run ended: %v", r.err)
	default:
	}
}

// A failed read before the start leaves the stream upright.
func TestSourceRotationFirstReadFails(t *testing.T) {
	f := newFakeDisplay(t)
	f.turn = &fakeTurn{rot: 90, err: errors.New("the device does not offer " + deviceInfoService)}
	var p packets
	cancel, done := runSource(f.source(), capture.Options{}, &p)
	defer func() { cancel(); _ = waitDone(t, done) }()
	req := waitStart(t, f)
	go f.replay(req, readRecording(t, "video.rtp"))
	waitFor(t, "the first frame", func() bool { return p.count(capture.Video) > 0 })
	if got := p.configs(); got[0] != 0 {
		t.Fatalf("configs %v", got)
	}
}

// readPLI reads RTCP until a PLI, failing after timeout.
func (f *fakeDisplay) readPLI(t *testing.T, timeout time.Duration) {
	t.Helper()
	for {
		b, err := f.readRTCPFrom(timeout)
		if err != nil {
			t.Fatal("no PLI: ", err)
		}
		if b[1] == rtcpPSFB {
			return
		}
	}
}

// A joiner's keyframe request sends a PLI at once; the IDR that answers it
// ends the wait with no restart. A request while one is pending is
// dropped, and one before any run waits for it.
func TestSourceRequestKeyframe(t *testing.T) {
	shorten(t, 10*time.Millisecond, time.Hour, 20*time.Millisecond, 2, 0)
	f := newFakeDisplay(t)
	sps, pps, _ := fixtureParams(t)
	src := f.source()
	src.RequestKeyframe()
	src.RequestKeyframe() // pending: dropped
	var p packets
	cancel, done := runSource(src, capture.Options{}, &p)
	defer func() { cancel(); _ = waitDone(t, done) }()
	req := waitStart(t, f)
	seq := uint16(0)
	f.sendUnits(t, req, &seq, rtpUnit{0, [][]byte{configPayload(sps, pps), nal(5, 1)}})
	waitFor(t, "the IDR", func() bool { return p.count(capture.Video) == 1 })
	f.sendUnits(t, req, &seq, rtpUnit{400, [][]byte{nal(1, 2)}})
	waitFor(t, "the delta", func() bool { return p.count(capture.Video) == 2 })

	src.RequestKeyframe()
	f.readPLI(t, time.Second)
	f.sendUnits(t, req, &seq, rtpUnit{800, [][]byte{configPayload(sps, pps), nal(5, 3)}})
	waitFor(t, "the answering IDR", func() bool { return p.count(capture.Video) == 3 })
	time.Sleep(100 * time.Millisecond) // five PLI gaps
	if s, _ := f.counts(); s != 1 {
		t.Fatalf("%d starts", s)
	}
}

// The connection Wait held can have ended by the first run: the run
// connects again, starts on the new connection and closes the old one.
// Another refusal, or a closed connection the run dialed itself, ends the
// run without a second dial.
func TestSourceHeldLinkEnded(t *testing.T) {
	for _, tc := range []struct {
		name     string
		held     bool
		err      error
		redial   bool
		startsOK bool
	}{
		{"held and closed", true, fmt.Errorf("mediastreamstart: %w", errClosed), true, true},
		{"held and refused", true, errors.New("media in use"), false, false},
		{"dialed and closed", false, fmt.Errorf("mediastreamstart: %w", errClosed), false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dead := newFakeDisplay(t)
			dead.startErr = tc.err
			fresh := newFakeDisplay(t)
			oldClosed := false
			first := dead.link()
			first.close = func() { oldClosed = true }
			dials := 0
			src := &source{udid: fakeUDID,
				take: func() *link {
					if !tc.held {
						return nil
					}
					l := first
					first = nil
					return l
				},
				dial: func(context.Context) (*link, error) {
					dials++
					if !tc.held && dials == 1 {
						return first, nil
					}
					return fresh.link(), nil
				}}
			var p packets
			cancel, done := runSource(src, capture.Options{}, &p)
			if tc.startsOK {
				waitStart(t, fresh)
				cancel()
				if err := waitDone(t, done); err != nil {
					t.Fatal(err)
				}
			} else {
				err := waitDone(t, done)
				cancel()
				var u *capture.Unavailable
				if !errors.As(err, &u) || u.Reason != capture.ReasonHelperFailed {
					t.Fatalf("err %v", err)
				}
			}
			wantDials := 0
			if tc.redial {
				wantDials = 1
			}
			if !tc.held {
				wantDials = 1
			}
			if dials != wantDials || (tc.redial && !oldClosed) {
				t.Fatalf("dials %d (want %d), old link closed %v", dials, wantDials, oldClosed)
			}
		})
	}
}

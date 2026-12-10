package cdp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/fake"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/h264"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/daemon"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/report"
)

// manualFrames is a frameSource whose frames a test sends with push. It
// counts its starts, the frames it handed on (each acknowledged once, as
// pageScreencast acknowledges each), and its stops.
type manualFrames struct {
	mu      sync.Mutex
	onFrame func([]byte, time.Time)
	starts  int
	sizes   [][2]int // each start's size
	sent    int
	stops   []bool // each stop's send
}

func (m *manualFrames) start(w, h int, onFrame func([]byte, time.Time)) (func(bool) error, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.starts++
	m.sizes = append(m.sizes, [2]int{w, h})
	m.onFrame = onFrame
	return func(send bool) error {
		m.mu.Lock()
		defer m.mu.Unlock()
		m.stops = append(m.stops, send)
		m.onFrame = nil
		return nil
	}, nil
}

func (m *manualFrames) push(jpeg []byte) {
	m.mu.Lock()
	fn := m.onFrame
	if fn != nil {
		m.sent++
	}
	m.mu.Unlock()
	if fn != nil {
		fn(jpeg, time.Now())
	}
}

func (m *manualFrames) counts() (starts, sent int, stops []bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.starts, m.sent, append([]bool(nil), m.stops...)
}

// frameCounter counts the frames one subscriber got.
type frameCounter struct {
	mu sync.Mutex
	n  int
}

func (c *frameCounter) add([]byte, time.Time) { c.mu.Lock(); c.n++; c.mu.Unlock() }
func (c *frameCounter) get() int              { c.mu.Lock(); defer c.mu.Unlock(); return c.n }

// U23a: a recording and a stream started in either order share one
// screencast; each frame is handed on once and reaches both; stopping
// either leaves the other's frames flowing; the last stop stops it.
func TestSharedScreencast_OneScreencastForRecordingAndStream(t *testing.T) {
	for _, recFirst := range []bool{true, false} {
		src := &manualFrames{}
		s := &sharedScreencast{source: func() frameSource { return src }}
		var rec, stream frameCounter
		var stopRec, stopStream func(bool) error
		var err error
		if recFirst {
			stopRec, err = s.start(100, 80, rec.add)
			if err == nil {
				stopStream, err = s.start(100, 80, stream.add)
			}
		} else {
			stopStream, err = s.start(100, 80, stream.add)
			if err == nil {
				stopRec, err = s.start(100, 80, rec.add)
			}
		}
		if err != nil {
			t.Fatal(err)
		}
		src.push([]byte("a"))
		if starts, sent, _ := src.counts(); starts != 1 || sent != 1 || rec.get() != 1 || stream.get() != 1 {
			t.Fatalf("recFirst %v: starts %d, sent %d, rec %d, stream %d", recFirst, starts, sent, rec.get(), stream.get())
		}
		// Stopping the first one leaves the other's frames flowing.
		first, second, firstC, secondC := stopRec, stopStream, &rec, &stream
		if !recFirst {
			first, second, firstC, secondC = stopStream, stopRec, &stream, &rec
		}
		if err := first(true); err != nil {
			t.Fatal(err)
		}
		_ = first(true) // a second stop is a no-op
		src.push([]byte("b"))
		if _, _, stops := src.counts(); len(stops) != 0 || firstC.get() != 1 || secondC.get() != 2 {
			t.Fatalf("recFirst %v after one stop: stops %v, first %d, second %d", recFirst, stops, firstC.get(), secondC.get())
		}
		if err := second(true); err != nil {
			t.Fatal(err)
		}
		if starts, sent, stops := src.counts(); starts != 1 || sent != 2 || len(stops) != 1 || !stops[0] {
			t.Fatalf("recFirst %v at the end: starts %d, sent %d, stops %v", recFirst, starts, sent, stops)
		}
	}
}

// A new screencast after the last stop starts on the source again, and a
// failed start leaves no subscriber behind.
func TestSharedScreencast_RestartAndFailedStart(t *testing.T) {
	src := &manualFrames{}
	s := &sharedScreencast{source: func() frameSource { return src }}
	stop, err := s.start(10, 10, func([]byte, time.Time) {})
	if err != nil {
		t.Fatal(err)
	}
	_ = stop(false)
	stop, err = s.start(10, 10, func([]byte, time.Time) {})
	if err != nil {
		t.Fatal(err)
	}
	_ = stop(true)
	if starts, _, stops := src.counts(); starts != 2 || len(stops) != 2 || stops[0] || !stops[1] {
		t.Fatalf("starts %d stops %v", starts, stops)
	}
	failing := &sharedScreencast{source: func() frameSource { return &fakeFrames{startErr: errors.New("no page")} }}
	if _, err := failing.start(10, 10, func([]byte, time.Time) {}); err == nil || err.Error() != "no page" {
		t.Fatalf("start: %v", err)
	}
	if len(failing.subs) != 0 || failing.stop != nil {
		t.Fatalf("a failed start left %d subscribers", len(failing.subs))
	}
}

// failingFrames fails its starts while fail is set, else is a manualFrames.
type failingFrames struct {
	manualFrames
	fail bool
}

func (f *failingFrames) start(w, h int, onFrame func([]byte, time.Time)) (func(bool) error, error) {
	f.mu.Lock()
	fail := f.fail
	f.mu.Unlock()
	if fail {
		return nil, errors.New("no page")
	}
	return f.manualFrames.start(w, h, onFrame)
}

// 8.harness-review.2: a restart that fails at a tab change leaves the
// screencast stopped with its subscribers, and the next tab or size
// change starts it again for them, at the size last asked for.
func TestSharedScreencast_FailedRestartRetries(t *testing.T) {
	a, b := &failingFrames{}, &failingFrames{fail: true}
	cur := frameSource(a)
	s := &sharedScreencast{source: func() frameSource { return cur }}
	var viewer frameCounter
	stop, err := s.start(100, 80, viewer.add)
	if err != nil {
		t.Fatal(err)
	}
	cur = b
	if err := s.follow(); err == nil {
		t.Fatal("the restart on a failing page succeeded")
	}
	if len(s.subs) != 1 || s.stop != nil {
		t.Fatalf("after a failed restart: %d subscribers, running %v", len(s.subs), s.stop != nil)
	}
	// Another failure, at a new size, keeps that size for the retry.
	if err := s.resize(80, 100); err == nil {
		t.Fatal("the resize on a failing page succeeded")
	}
	b.mu.Lock()
	b.fail = false
	b.mu.Unlock()
	if err := s.follow(); err != nil {
		t.Fatal(err)
	}
	b.push([]byte("x"))
	b.mu.Lock()
	sizes := append([][2]int(nil), b.sizes...)
	b.mu.Unlock()
	if viewer.get() != 1 || len(sizes) != 1 || sizes[0] != [2]int{80, 100} {
		t.Fatalf("after the retry: viewer %d, sizes %v", viewer.get(), sizes)
	}
	// A failed resize is retried by the next resize, too.
	b.mu.Lock()
	b.fail = true
	b.mu.Unlock()
	if err := s.resize(100, 80); err == nil {
		t.Fatal("the resize on a failing page succeeded")
	}
	b.mu.Lock()
	b.fail = false
	b.mu.Unlock()
	if err := s.resize(100, 80); err != nil || s.stop == nil {
		t.Fatalf("the same size again did not restart it: %v", err)
	}
	_ = stop(true)
	// With no subscriber left, nothing starts it.
	if err := s.follow(); err != nil || s.stop != nil {
		t.Fatalf("a follow with no subscriber: %v, running %v", err, s.stop != nil)
	}
}

// The browser's recording and its stream share the driver's screencast.
func TestDriver_RecordingAndStreamShareTheScreencast(t *testing.T) {
	useFakeEncoder(t, fakeEncoder{})
	src := &manualFrames{}
	d := &Driver{viewportW: 640, viewportH: 360, frames: src}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	sess, err := d.Capture()
	if err != nil {
		t.Fatal(err)
	}
	sub, err := sess.Subscribe(capture.Options{FPS: 15})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, func() bool { s, _, _ := src.counts(); return s == 1 && castSubscribers(d) == 2 })
	src.push(testJPEG(t, 64, 36, 0))
	if p := <-sub.Packets(); p.Kind != capture.VideoConfig {
		t.Fatalf("first packet %v", p.Kind)
	}
	sub.Close()
	d.closeCapture()
	if starts, _, stops := src.counts(); starts != 1 || len(stops) != 0 {
		t.Fatalf("the stream's end stopped the recording's screencast: starts %d stops %v", starts, stops)
	}
	d.discardRecording(true)
	if _, _, stops := src.counts(); len(stops) != 1 {
		t.Fatalf("stops %v", stops)
	}
}

// A tab change while a viewer watches moves the shared screencast to the
// new tab: a recording started after openTab gets the new tab's frames,
// the viewer keeps its callback, and the old tab's screencast stops. A
// subscriber that finds the page changed without a setPage moves it too.
func TestDriver_ScreencastFollowsTheCurrentTab(t *testing.T) {
	useFakeEncoder(t, fakeEncoder{})
	oldTab, newTab := &manualFrames{}, &manualFrames{}
	d := &Driver{viewportW: 640, viewportH: 360, frames: oldTab}
	var viewer frameCounter
	stopViewer, err := d.screencast().start(640, 360, viewer.add)
	if err != nil {
		t.Fatal(err)
	}
	oldTab.push([]byte("old"))
	// openTab: the current page changes.
	d.frames = newTab
	d.setPage(nil)
	if starts, _, stops := oldTab.counts(); starts != 1 || len(stops) != 1 {
		t.Fatalf("old tab: starts %d stops %v", starts, stops)
	}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	oldTab.push([]byte("lost"))
	newTab.push([]byte("new"))
	if starts, sent, _ := newTab.counts(); starts != 1 || sent != 1 {
		t.Fatalf("new tab: starts %d sent %d", starts, sent)
	}
	d.rec.mu.Lock()
	recFrames := len(d.rec.frames)
	d.rec.mu.Unlock()
	if recFrames != 1 || viewer.get() != 2 {
		t.Fatalf("recording %d frames, viewer %d", recFrames, viewer.get())
	}
	// A page changed with no setPage: the next subscriber moves it.
	third := &manualFrames{}
	d.frames = third
	stopJoin, err := d.screencast().start(640, 360, func([]byte, time.Time) {})
	if err != nil {
		t.Fatal(err)
	}
	if starts, _, _ := third.counts(); starts != 1 {
		t.Fatal("the joining subscriber did not move the screencast")
	}
	if _, _, stops := newTab.counts(); len(stops) != 1 {
		t.Fatalf("new tab stops %v", stops)
	}
	_ = stopJoin(true)
	_ = stopViewer(true)
	d.discardRecording(true)
	if _, _, stops := third.counts(); len(stops) != 1 {
		t.Fatalf("third stops %v", stops)
	}
	// With nothing running, a tab change starts nothing.
	d.frames = oldTab
	d.setPage(nil)
	if starts, _, _ := oldTab.counts(); starts != 1 {
		t.Fatal("a tab change started a screencast with no subscriber")
	}
}

// castSubscribers is how many subscribers the driver's screencast has.
func castSubscribers(d *Driver) int {
	d.cast.mu.Lock()
	defer d.cast.mu.Unlock()
	return len(d.cast.subs)
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("timed out")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// fakeEncoder stands in for FFmpeg: it reads and counts the JPEG frames
// fed to it, writes the fake clip (Annex-B) to its output, and then either
// keeps its output open until it is killed or, with exit set, ends with
// "exit status 1".
type fakeEncoder struct {
	exit bool
	// got receives the encoder's state when it starts.
	got chan *fakeProc
}

type fakeProc struct {
	ctx   context.Context
	args  []string
	mu    sync.Mutex
	input int    // bytes fed
	last  []byte // the last read of its input: a whole frame when small
	done  chan struct{}
}

func useFakeEncoder(t *testing.T, f fakeEncoder) {
	t.Helper()
	oldStart, oldLook := startEncoder, lookPath
	t.Cleanup(func() { startEncoder, lookPath = oldStart, oldLook })
	lookPath = func(string) (string, error) { return "/fake/ffmpeg", nil }
	startEncoder = func(ctx context.Context, ffmpeg string, args []string) (*encoderProc, error) {
		inR, inW := io.Pipe()
		outR, outW := io.Pipe()
		p := &fakeProc{ctx: ctx, args: args, done: make(chan struct{})}
		go func() {
			buf := make([]byte, 4096)
			for {
				n, err := inR.Read(buf)
				p.mu.Lock()
				p.input += n
				if n > 0 {
					p.last = append([]byte(nil), buf[:n]...)
				}
				p.mu.Unlock()
				if err != nil {
					return
				}
			}
		}()
		go func() {
			defer close(p.done)
			_, _ = outW.Write(fake.Clip())
			if f.exit {
				_ = outW.Close()
				return
			}
			<-ctx.Done()
			_ = outW.CloseWithError(io.EOF)
		}()
		if f.got != nil {
			f.got <- p
		}
		return &encoderProc{in: inW, out: outR, wait: func() error {
			<-p.done
			_ = inR.Close()
			if f.exit {
				return errors.New("exit status 1")
			}
			return nil
		}}, nil
	}
}

// A subscriber that joins a running screencast gets its last frame at
// once: Chrome sends the next only when the page repaints. One that joins
// after a restart (another size) gets none from before it, and one that
// starts it anew after the last stop gets no frame of the old screencast.
func TestSharedScreencast_JoinerGetsTheLastFrame(t *testing.T) {
	src := &manualFrames{}
	s := &sharedScreencast{source: func() frameSource { return src }}
	var first, second, third, fourth frameCounter
	stop1, err := s.start(100, 80, first.add)
	if err != nil {
		t.Fatal(err)
	}
	if second.get() != 0 {
		t.Fatal("a frame before any was sent")
	}
	src.push([]byte("a"))
	stop2, err := s.start(100, 80, second.add)
	if err != nil {
		t.Fatal(err)
	}
	if first.get() != 1 || second.get() != 1 {
		t.Fatalf("first %d, second %d", first.get(), second.get())
	}
	if starts, sent, _ := src.counts(); starts != 1 || sent != 1 {
		t.Fatalf("starts %d, sent %d", starts, sent)
	}
	stop3, err := s.start(50, 40, third.add) // another size restarts it
	if err != nil {
		t.Fatal(err)
	}
	if third.get() != 0 {
		t.Fatal("the restarted screencast handed on the old size's frame")
	}
	_ = stop1(true)
	_ = stop2(true)
	_ = stop3(true)
	if _, err := s.start(50, 40, fourth.add); err != nil {
		t.Fatal(err)
	}
	if fourth.get() != 0 {
		t.Fatal("a new screencast handed on the stopped one's frame")
	}
}

// A flow that fails while its recording runs leaves the recording
// running, sharing the screencast with the stream. On a still page Chrome
// sends no frame after the screencast's first, so a stream started then
// had no frames, and kept none after stopRecording for the rest of the
// lease (the capture session lingers between viewers). The stream now
// starts from the screencast's last frame and keeps receiving new ones
// after the recording stops; a recording that joins a stream likewise.
func TestDriver_StreamBesideARecordingLeftByAFailedFlow(t *testing.T) {
	got := make(chan *fakeProc, 1)
	useFakeEncoder(t, fakeEncoder{got: got})
	oldEncode := encode
	t.Cleanup(func() { encode = oldEncode })
	encode = func(_, _, dest string, _, _ int) error { return os.WriteFile(dest, []byte("mp4"), 0o600) }
	src := &manualFrames{}
	d := &Driver{viewportW: 64, viewportH: 36, frames: src}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	still := testJPEG(t, 64, 36, 0)
	src.push(still) // the frame Chrome sends as the screencast starts
	// A step fails; the recording runs on.
	if res := d.Execute(&flow.StartRecordingStep{BaseStep: flow.BaseStep{StepType: flow.StepStartRecording}}); res.Success {
		t.Fatal("the step did not fail")
	}
	sess, err := d.Capture()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(d.closeCapture)
	sub, err := sess.Subscribe(capture.Options{FPS: 30})
	if err != nil {
		t.Fatal(err)
	}
	defer sub.Close()
	proc := <-got
	fed := func() []byte { proc.mu.Lock(); defer proc.mu.Unlock(); return proc.last }
	waitFor(t, func() bool { return bytes.Equal(fed(), still) })
	stats, err := d.StopFrameRecording(filepath.Join(t.TempDir(), "r.mp4"))
	if err != nil || stats.Frames != 1 {
		t.Fatalf("stopRecording: %+v %v", stats, err)
	}
	if _, _, stops := src.counts(); len(stops) != 0 || castSubscribers(d) != 1 {
		t.Fatalf("the recording's stop stopped the stream's screencast: stops %v, subscribers %d", stops, castSubscribers(d))
	}
	moved := testJPEG(t, 64, 36, 30)
	src.push(moved)
	waitFor(t, func() bool { return bytes.Equal(fed(), moved) })

	// A recording that joins the stream's screencast on the still page
	// records it too.
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	stats, err = d.StopFrameRecording(filepath.Join(t.TempDir(), "r2.mp4"))
	if err != nil || stats.Frames != 1 {
		t.Fatalf("a recording beside the stream: %+v %v", stats, err)
	}
}

// U23: the source sends a VideoConfig with the clip's SPS and PPS first,
// then AVCC pictures; it feeds FFmpeg the screencast's frames; and when
// its context ends it stops its screencast and FFmpeg and returns nil.
func TestWebSource_EmitsConfigThenAVCC(t *testing.T) {
	got := make(chan *fakeProc, 1)
	useFakeEncoder(t, fakeEncoder{got: got})
	src := &fakeFrames{frames: [][]byte{testJPEG(t, 64, 36, 0)}}
	d := &Driver{viewportW: 641, viewportH: 360, frames: src}
	format, frames, err := fake.ParseClip(fake.Clip())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	var mu sync.Mutex
	var packets []capture.Packet
	ran := make(chan error, 1)
	go func() {
		ran <- (&webSource{d: d}).Run(ctx, capture.Options{FPS: 30}, func(p capture.Packet) {
			mu.Lock()
			packets = append(packets, p)
			mu.Unlock()
		})
	}()
	proc := <-got
	if !strings.Contains(strings.Join(proc.args, " "), "-framerate 30 -c:v mjpeg -i - -vf scale=640:360:") ||
		!strings.Contains(strings.Join(proc.args, " "), "-c:v libx264 -preset ultrafast -tune zerolatency -pix_fmt yuv420p -g 60 -bf 0 -flush_packets 1 -f h264 -") {
		t.Fatalf("args %v", proc.args)
	}
	// All but the last picture are complete once the clip is written.
	waitFor(t, func() bool { mu.Lock(); defer mu.Unlock(); return len(packets) >= len(frames) })
	waitFor(t, func() bool { proc.mu.Lock(); defer proc.mu.Unlock(); return proc.input >= 2*len(src.frames[0]) })
	if src.gotW != 641 || src.gotH != 360 {
		t.Fatalf("screencast size %dx%d", src.gotW, src.gotH)
	}
	cancel()
	if err := <-ran; err != nil {
		t.Fatalf("run: %v", err)
	}
	if !src.stopped || !src.sent {
		t.Fatalf("screencast stopped %v, sent %v", src.stopped, src.sent)
	}
	select {
	case <-proc.ctx.Done():
	default:
		t.Fatal("ffmpeg's context is still live")
	}
	mu.Lock()
	defer mu.Unlock()
	cfg := packets[0]
	if cfg.Kind != capture.VideoConfig || cfg.Video.Width != format.Width || cfg.Video.Height != format.Height ||
		!bytes.Equal(cfg.Video.SPS[0], format.SPS[0]) || !bytes.Equal(cfg.Video.PPS[0], format.PPS[0]) {
		t.Fatalf("first packet %+v", cfg)
	}
	var last time.Duration
	for i, p := range packets[1 : len(frames)+1] {
		if p.Kind != capture.Video || p.Key != frames[i].Key || !bytes.Equal(p.Data, frames[i].Data) {
			t.Fatalf("picture %d: %v key %v (want key %v)", i, p.Kind, p.Key, frames[i].Key)
		}
		if _, err := h264.SplitAVCC(p.Data); err != nil {
			t.Fatalf("picture %d is not AVCC: %v", i, err)
		}
		if i > 0 && p.PTS <= last {
			t.Fatalf("picture %d PTS %v after %v", i, p.PTS, last)
		}
		last = p.PTS
	}
}

// U23: two Capture() calls return the same session, and Close closes it.
func TestDriver_CaptureIsOneStoredSession(t *testing.T) {
	useFakeEncoder(t, fakeEncoder{})
	d := &Driver{viewportW: 640, viewportH: 360, frames: &manualFrames{}, stopCh: make(chan struct{})}
	a, err := d.Capture()
	if err != nil {
		t.Fatal(err)
	}
	b, _ := d.Capture()
	if a != b {
		t.Fatal("two Capture() calls gave two sessions")
	}
	var _ core.Capturer = d
	d.closeCapture()
	if _, err := a.Subscribe(capture.Options{}); !errors.Is(err, capture.ErrClosed) {
		t.Fatalf("subscribe after Close: %v", err)
	}
	if _, err := d.Capture(); capture.ReasonOf(err, "") != capture.ReasonCaptureLost {
		t.Fatalf("Capture after Close: %v", err)
	}
}

// U24: no FFmpeg is CAPTURE_UNAVAILABLE unsupported-platform with the
// FFmpeg message, and no session is kept.
func TestDriver_CaptureWithoutFFmpeg(t *testing.T) {
	oldLook, oldPaths := lookPath, ffmpegPaths
	t.Cleanup(func() { lookPath, ffmpegPaths = oldLook, oldPaths })
	lookPath = func(string) (string, error) { return "", exec.ErrNotFound }
	ffmpegPaths = []string{filepath.Join(t.TempDir(), "ffmpeg")}
	d := &Driver{}
	s, err := d.Capture()
	var u *capture.Unavailable
	if s != nil || !errors.As(err, &u) || u.Reason != capture.ReasonUnsupportedPlatform || u.Message != streamNeedsFFmpeg {
		t.Fatalf("Capture: %v %v", s, err)
	}
	if d.capSess != nil {
		t.Fatal("a session was kept")
	}
	// A run that finds no FFmpeg answers the same.
	err = (&webSource{d: d}).Run(context.Background(), capture.Options{}, func(capture.Packet) {})
	if capture.ReasonOf(err, "") != capture.ReasonUnsupportedPlatform {
		t.Fatalf("run: %v", err)
	}
}

// U24: FFmpeg exiting mid-stream ends the session with capture-lost.
func TestWebSource_FFmpegExitIsCaptureLost(t *testing.T) {
	useFakeEncoder(t, fakeEncoder{exit: true})
	src := &manualFrames{}
	d := &Driver{viewportW: 640, viewportH: 360, frames: src, stopCh: make(chan struct{})}
	defer d.closeCapture()
	sess, err := d.Capture()
	if err != nil {
		t.Fatal(err)
	}
	sub, err := sess.Subscribe(capture.Options{})
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for range sub.Packets() {
		n++
	}
	if n == 0 {
		t.Fatal("no packets before the end")
	}
	err = sub.Err()
	var u *capture.Unavailable
	if !errors.As(err, &u) || u.Reason != capture.ReasonCaptureLost || !strings.Contains(u.Message, "ffmpeg ended the browser's stream: exit status 1") {
		t.Fatalf("subscriber error: %v", err)
	}
	if st, reason := sess.State(); st != capture.StateUnavailable || reason != capture.ReasonCaptureLost {
		t.Fatalf("state %v %s", st, reason)
	}
	if _, _, stops := src.counts(); len(stops) != 1 {
		t.Fatalf("screencast stops %v", stops)
	}
}

// A screencast that fails to start ends the run with capture-lost, and
// FFmpeg is stopped.
func TestWebSource_ScreencastStartFails(t *testing.T) {
	got := make(chan *fakeProc, 1)
	useFakeEncoder(t, fakeEncoder{got: got})
	d := &Driver{viewportW: 64, viewportH: 64, frames: &fakeFrames{startErr: errors.New("no page")}}
	err := (&webSource{d: d}).Run(context.Background(), capture.Options{}, func(capture.Packet) {})
	if capture.ReasonOf(err, "") != capture.ReasonCaptureLost || !strings.Contains(err.Error(), "start the browser's screencast: no page") {
		t.Fatalf("run: %v", err)
	}
	// The screencast starts first (it sets the encoder's size): FFmpeg
	// never started.
	select {
	case <-got:
		t.Fatal("ffmpeg started for a screencast that failed")
	default:
	}
	if err := (&webSource{d: d}).Run(context.Background(), capture.Options{FPS: 99}, nil); err == nil {
		t.Fatal("fps 99 ran")
	}
	// FFmpeg that fails to start leaves the screencast it joined.
	src := &manualFrames{}
	d = &Driver{viewportW: 64, viewportH: 64, frames: src}
	startEncoder = func(context.Context, string, []string) (*encoderProc, error) { return nil, errors.New("no exec") }
	if err := (&webSource{d: d}).Run(context.Background(), capture.Options{}, nil); !strings.Contains(err.Error(), "start ffmpeg: no exec") {
		t.Fatalf("run: %v", err)
	}
	if starts, _, stops := src.counts(); starts != 1 || len(stops) != 1 {
		t.Fatalf("starts %d stops %v", starts, stops)
	}
}

// 8.harness-review.3: a viewer starts the screencast at the viewport's
// size as it is under the screencast's lock. A setOrientation that ran
// meanwhile (the viewport written, its resize waiting on the lock) never
// sees the viewer move the screencast back to the old size, whichever
// takes the lock first, and the viewer learns the size it runs at.
func TestSharedScreencast_StartCurrentAfterResize(t *testing.T) {
	for i := 0; i < 50; i++ {
		src := &manualFrames{}
		var vmu sync.Mutex
		vw, vh := 640, 360
		s := &sharedScreencast{source: func() frameSource { return src }, size: func() (int, int) {
			vmu.Lock()
			defer vmu.Unlock()
			return vw, vh
		}}
		stopRec, err := s.start(640, 360, func([]byte, time.Time) {})
		if err != nil {
			t.Fatal(err)
		}
		s.ctl.Lock()
		var wg sync.WaitGroup
		var gotW, gotH int
		var stopViewer func(bool) error
		wg.Add(2)
		go func() {
			defer wg.Done()
			var err error
			stopViewer, gotW, gotH, err = s.startCurrent(func([]byte, time.Time) {})
			if err != nil {
				t.Error(err)
			}
		}()
		vmu.Lock()
		vw, vh = 360, 640
		vmu.Unlock()
		go func() {
			defer wg.Done()
			if err := s.resize(360, 640); err != nil {
				t.Error(err)
			}
		}()
		s.ctl.Unlock()
		wg.Wait()
		src.mu.Lock()
		last := src.sizes[len(src.sizes)-1]
		src.mu.Unlock()
		if last != [2]int{360, 640} || gotW != 360 || gotH != 640 {
			t.Fatalf("runs at %v, the viewer got %dx%d", last, gotW, gotH)
		}
		if stopViewer != nil {
			_ = stopViewer(true)
		}
		_ = stopRec(true)
	}
}

// The Annex-B reader hands on whole access units however the stream is
// cut, and a read error ends it.
func TestReadAnnexB_Chunks(t *testing.T) {
	clip := fake.Clip()
	want := h264.AccessUnits(h264.SplitAnnexB(clip))
	for _, size := range []int{1, 3, 7, 1000, len(clip)} {
		var got [][][]byte
		if err := readAnnexB(&chunkReader{b: clip, n: size}, func(au [][]byte) { got = append(got, au) }); err != nil {
			t.Fatal(err)
		}
		if len(got) != len(want) {
			t.Fatalf("size %d: %d units, want %d", size, len(got), len(want))
		}
		for i := range want {
			if !bytes.Equal(h264.JoinAVCC(got[i]), h264.JoinAVCC(want[i])) {
				t.Fatalf("size %d: unit %d differs", size, i)
			}
		}
	}
	err := readAnnexB(io.MultiReader(bytes.NewReader(clip[:100]), errReader{}), func([][]byte) {})
	if !errors.Is(err, errAnnexB) {
		t.Fatalf("read error: %v", err)
	}
}

type chunkReader struct {
	b []byte
	n int
}

func (r *chunkReader) Read(p []byte) (int, error) {
	if len(r.b) == 0 {
		return 0, io.EOF
	}
	n := min(r.n, len(p), len(r.b))
	copy(p, r.b[:n])
	r.b = r.b[n:]
	return n, nil
}

type errReader struct{}

func (errReader) Read([]byte) (int, error) { return 0, errors.New("broken pipe") }

// The real FFmpeg's stderr reaches the run's error.
func TestStartFFmpeg_StderrInError(t *testing.T) {
	needFFmpeg(t)
	ffmpeg, _ := findFFmpeg()
	p, err := startFFmpeg(context.Background(), ffmpeg, []string{"-hide_banner", "-f", "nosuchformat", "-i", "-"})
	if err != nil {
		t.Fatal(err)
	}
	_ = p.in.Close()
	_, _ = io.Copy(io.Discard, p.out)
	if err := p.wait(); err == nil || !strings.Contains(err.Error(), "nosuchformat") {
		t.Fatalf("wait: %v", err)
	}
	tb := &tailBuffer{max: 4}
	_, _ = tb.Write([]byte("abcdef"))
	if tb.String() != "cdef" {
		t.Fatalf("tail %q", tb.String())
	}
}

// requireFFprobe skips a test without ffprobe, or fails it under
// MAESTRO_D_REQUIRE_FFPROBE=1.
func requireFFprobe(t *testing.T) string {
	t.Helper()
	bin, err := exec.LookPath("ffprobe")
	if err != nil {
		if os.Getenv("MAESTRO_D_REQUIRE_FFPROBE") == "1" {
			t.Fatal("ffprobe is required (MAESTRO_D_REQUIRE_FFPROBE=1)")
		}
		t.Skip("ffprobe not on PATH")
	}
	return bin
}

// U25: a real Chromium streams through the daemon's
// /v1/devices/{id}/stream: five seconds give an H.264 track at the
// viewport's size.
func TestBrowserStream_RealChromium(t *testing.T) {
	if _, err := findFFmpeg(); err != nil {
		if os.Getenv("MAESTRO_D_REQUIRE_FFPROBE") == "1" {
			t.Fatalf("FFmpeg is required (MAESTRO_D_REQUIRE_FFPROBE=1): %v", err)
		}
		t.Skip(err)
	}
	ffprobe := requireFFprobe(t)
	ts := newTestServer()
	defer ts.Close()
	t.Setenv(daemon.EnvHome, t.TempDir())
	s := daemon.New(daemon.Config{Name: "web-stream", ReportsDir: t.TempDir()}, daemon.Deps{
		Version: "test",
		NewDriver: func(ctx context.Context, id string, cfg daemon.AttachConfig) (core.Driver, daemon.DriverInfo, func(), error) {
			d := newTestDriver(t, ts.URL)
			return d, daemon.DriverInfo{DriverName: "cdp", Device: report.Device{ID: id}, Platform: "web"}, func() { _ = d.Close() }, nil
		},
		ListDevices: func(string) []daemon.DeviceInfo { return nil },
	})
	hs := httptest.NewServer(s.Handler())
	t.Cleanup(func() {
		hs.Close()
		s.Shutdown("test")
		<-s.Done()
	})
	c := daemon.NewHTTPClient(hs.URL, "", nil)
	ctx := context.Background()
	if _, err := c.Attach(ctx, "web-1", daemon.AttachConfig{Platform: "web"}); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	info, err := c.Stream(ctx, "web-1", daemon.StreamOptions{FPS: 15, Duration: 5 * time.Second}, &out)
	if err != nil {
		t.Fatal(err)
	}
	if info.FPS != "15" || info.Audio || !strings.HasPrefix(info.Codecs, "avc3.") {
		t.Fatalf("stream info %+v", info)
	}
	file := filepath.Join(t.TempDir(), "web.mp4")
	if err := os.WriteFile(file, out.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	res, err := exec.Command(ffprobe, "-v", "error", "-count_frames", "-show_entries",
		"stream=codec_name,width,height,nb_read_frames", "-of", "json", file).Output()
	if err != nil {
		t.Fatalf("ffprobe: %v", err)
	}
	var probed struct {
		Streams []struct {
			Codec  string `json:"codec_name"`
			Width  int    `json:"width"`
			Height int    `json:"height"`
			Frames string `json:"nb_read_frames"`
		} `json:"streams"`
	}
	if err := json.Unmarshal(res, &probed); err != nil {
		t.Fatal(err)
	}
	if len(probed.Streams) != 1 || probed.Streams[0].Codec != "h264" || probed.Streams[0].Width != 1024 || probed.Streams[0].Height != 768 {
		t.Fatalf("ffprobe: %s", res)
	}
	// 15 fps for 5 s is 75; the bound leaves room for a loaded machine.
	if n, _ := strconv.Atoi(probed.Streams[0].Frames); n < 30 {
		t.Fatalf("%d frames: %s", n, res)
	}
	t.Logf("5 s stream: %d bytes, %s frames", out.Len(), probed.Streams[0].Frames)
}

// 6.harness-review.3: with a viewer's stream running, setOrientation
// restarts the shared screencast at the new viewport, and a recording
// started after it gets frames at that size, not the first subscriber's.
// A subscriber that asks for another size than it runs at restarts it too.
func TestDriver_ScreencastFollowsTheViewportSize(t *testing.T) {
	useFakeEncoder(t, fakeEncoder{})
	src := &manualFrames{}
	d := &Driver{viewportW: 1280, viewportH: 720, frames: src}
	var viewer frameCounter
	stopViewer, err := d.screencast().start(1280, 720, viewer.add)
	if err != nil {
		t.Fatal(err)
	}
	if w, h := d.orient("PORTRAIT"); w != 720 || h != 1280 {
		t.Fatalf("portrait %dx%d", w, h)
	}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	src.push([]byte("portrait"))
	starts, _, stops := src.counts()
	src.mu.Lock()
	sizes := append([][2]int(nil), src.sizes...)
	src.mu.Unlock()
	if starts != 2 || len(stops) != 1 || sizes[1] != [2]int{720, 1280} {
		t.Fatalf("starts %d at %v, stops %v", starts, sizes, stops)
	}
	d.rec.mu.Lock()
	recFrames := len(d.rec.frames)
	d.rec.mu.Unlock()
	if recFrames != 1 || viewer.get() != 1 {
		t.Fatalf("recording %d frames, viewer %d", recFrames, viewer.get())
	}
	// The same orientation again changes nothing.
	d.orient("PORTRAIT")
	if starts, _, _ := src.counts(); starts != 2 {
		t.Fatalf("an unchanged size restarted it: starts %d", starts)
	}
	// A subscriber at another size restarts it at that size.
	stopJoin, err := d.screencast().start(640, 360, func([]byte, time.Time) {})
	if err != nil {
		t.Fatal(err)
	}
	src.mu.Lock()
	last := src.sizes[len(src.sizes)-1]
	src.mu.Unlock()
	if last != [2]int{640, 360} {
		t.Fatalf("joined at %v", last)
	}
	_ = stopJoin(true)
	_ = stopViewer(true)
	d.discardRecording(true)
	// Stopped: an orientation change starts nothing.
	before, _, _ := src.counts()
	d.orient("LANDSCAPE")
	if starts, _, _ := src.counts(); starts != before {
		t.Fatal("an orientation change started a stopped screencast")
	}
}

// sizeFrames records the size each screencast start asked for, and fails
// every start so a stream ends at once.
type sizeFrames struct {
	mu    sync.Mutex
	sizes [][2]int
}

func (f *sizeFrames) start(w, h int, _ func([]byte, time.Time)) (func(bool) error, error) {
	f.mu.Lock()
	f.sizes = append(f.sizes, [2]int{w, h})
	f.mu.Unlock()
	return nil, errors.New("no page")
}

// A viewer that opens the stream while setOrientation and openTab or
// switchTab run reads the viewport and the page under viewMu: run with
// -race, nothing is reported, and every stream starts at a size the
// viewport had, never a half-swapped square one.
func TestWebSource_StreamDuringOrientationAndTabs(t *testing.T) {
	useFakeEncoder(t, fakeEncoder{})
	frames := &sizeFrames{}
	d := &Driver{viewportW: 640, viewportH: 360, frames: frames}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 200; i++ {
			d.orient([]string{"PORTRAIT", "LANDSCAPE"}[i%2])
			d.setPage(nil)
		}
	}()
	for i := 0; i < 50; i++ {
		_ = (&webSource{d: d}).Run(context.Background(), capture.Options{}, func(capture.Packet) {})
		if page, _, _ := d.pageView(); page != nil {
			t.Fatal("a page appeared")
		}
	}
	<-done
	frames.mu.Lock()
	defer frames.mu.Unlock()
	for _, s := range frames.sizes {
		if s != [2]int{640, 360} && s != [2]int{360, 640} {
			t.Fatalf("a stream started at %dx%d", s[0], s[1])
		}
	}
	if len(frames.sizes) != 50 {
		t.Fatalf("%d streams started", len(frames.sizes))
	}
}

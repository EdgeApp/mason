package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// Recording the browser's screen (core.FrameRecorder). startRecording
// starts the page's CDP screencast (Page.startScreencast) at the viewport's
// size and writes its JPEG frames, at most 30 a second, to a temporary
// directory, each with the time it was drawn; stopRecording stops it and has
// FFmpeg encode the frames into an MP4, each shown for as long as it was on
// screen. The frames come from the driver's shared screencast
// (screencast.go), so a live stream (capture.go) may run beside the
// recording. The executor runs the steps (pkg/executor/recording.go) and
// names the file. See
// docs/daemon/streaming.md#recording-the-browser.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// screencastQuality is the JPEG quality the browser encodes frames at.
const screencastQuality = 80

// minFrameDuration is the shortest time a frame is shown, so two frames
// with the same timestamp still both play.
const minFrameDuration = time.Millisecond

// frameSource is where a recording's frames come from: the page's
// screencast, or a fake in tests.
type frameSource interface {
	// start begins sending frames of at most w×h pixels to onFrame, each
	// with the time it was drawn, in the order they were drawn, until the
	// returned stop is called. stop
	// with send false only ends the frame loop and sends the browser
	// nothing, for a page that is stuck.
	start(w, h int, onFrame func(jpeg []byte, at time.Time)) (stop func(send bool) error, err error)
}

// pageScreencast is the frameSource of a page: its CDP screencast.
type pageScreencast struct{ page *rod.Page }

func (p pageScreencast) start(w, h int, onFrame func([]byte, time.Time)) (func(bool) error, error) {
	ctx, cancel := context.WithCancel(context.Background())
	page := p.page.Context(ctx)
	var order frameOrder
	wait := page.EachEvent(func(e *proto.PageScreencastFrame) {
		if now := time.Now(); order.next(e.Metadata, now) {
			onFrame(e.Data, frameTime(e.Metadata, now))
		}
		// The browser sends the next frame only after this one is acked.
		_ = proto.PageScreencastFrameAck{SessionID: e.SessionID}.Call(page)
	})
	done := make(chan struct{})
	go func() {
		wait()
		close(done)
	}()
	q, every := screencastQuality, 1
	err := proto.PageStartScreencast{
		Format: proto.PageStartScreencastFormatJpeg, Quality: &q,
		MaxWidth: &w, MaxHeight: &h, EveryNthFrame: &every,
	}.Call(p.page)
	if err != nil {
		cancel()
		<-done
		return nil, err
	}
	return func(send bool) error {
		var err error
		if send {
			err = proto.PageStopScreencast{}.Call(p.page)
		}
		cancel()
		<-done
		return err
	}, nil
}

// frameOrder tells the frames of one screencast that come too late. The
// browser encodes more than one frame at a time and sends each once it is
// ready, so on a busy machine a frame can come after one drawn later. Shown,
// it would put the page back to what it was, for as long as the page does not
// repaint.
type frameOrder struct{ last time.Time }

// next reports whether the frame with m, which came at now, was drawn after
// the ones before it. The browser and this process read the same clock, so one
// that has not reached the last frame's time was set back since, and tells
// nothing of the order.
func (o *frameOrder) next(m *proto.PageScreencastFrameMetadata, now time.Time) bool {
	if m == nil || m.Timestamp <= 0 {
		return true
	}
	at := m.Timestamp.Time()
	if at.Before(o.last) && !now.Before(o.last) {
		return false
	}
	o.last = at
	return true
}

// frameTime is when a screencast frame was drawn: its swap timestamp, or
// now (when it arrived) when it has none or one more than a second away,
// a clock the recording's end could not be measured against.
func frameTime(m *proto.PageScreencastFrameMetadata, now time.Time) time.Time {
	if m == nil || m.Timestamp <= 0 {
		return now
	}
	at := m.Timestamp.Time()
	if d := now.Sub(at); d < -time.Second || d > time.Second {
		return now
	}
	return at
}

// recordedFrame is one frame on disk and the time it was drawn.
type recordedFrame struct {
	file string
	at   time.Time
}

// webRecording is a running recording of the browser.
type webRecording struct {
	dir  string // the frames' temporary directory
	w, h int    // the video's size: the viewport's, rounded down to even
	stop func(send bool) error

	mu     sync.Mutex
	frames []recordedFrame
	err    error // the first frame that could not be written

	room   time.Time // from when a frame may be kept, by the frames' own times
	held   []byte    // the newest frame that came before there was room, or nil
	heldAt time.Time
}

// maxRecordedFPS bounds a recording's frames, and so its disk use and its
// encode, whatever rate the page is drawn at.
const maxRecordedFPS = 30

const recordedInterval = time.Second / maxRecordedFPS

// add keeps a frame when the allowance of maxRecordedFPS has room for it. A
// frame that comes too soon is held instead: it is written, at its own time,
// if room opens before the next one comes, else the next one replaces it.
// The allowance runs one frame ahead, so a page drawn at 30 frames a second
// loses none when they come unevenly. It runs no further ahead than that, so
// a frame from well before there is room says that the clock was set back:
// the allowance starts again from it.
func (r *webRecording) add(jpeg []byte, at time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.room.Sub(at) > 2*recordedInterval {
		r.room, r.held = at, nil
	}
	if r.held != nil && !r.room.After(at) {
		r.take(r.room)
		r.flush()
	}
	if r.room.After(at) {
		r.held, r.heldAt = jpeg, at
		return
	}
	r.take(at)
	r.write(jpeg, at)
}

// take uses up the allowance of one frame kept at now, which is not before
// room.
func (r *webRecording) take(now time.Time) {
	if ahead := r.room.Add(recordedInterval); ahead.After(now) {
		r.room = ahead
		return
	}
	r.room = now
}

// flush writes the held frame, if there is one.
func (r *webRecording) flush() {
	if r.held != nil {
		r.write(r.held, r.heldAt)
		r.held = nil
	}
}

// write puts a frame in the recording's directory.
func (r *webRecording) write(jpeg []byte, at time.Time) {
	if r.err != nil {
		return
	}
	name := fmt.Sprintf("frame-%06d.jpg", len(r.frames)+1)
	if err := os.WriteFile(filepath.Join(r.dir, name), jpeg, 0o600); err != nil {
		r.err = err
		return
	}
	r.frames = append(r.frames, recordedFrame{file: name, at: at})
}

// lookPath finds a program on PATH; tests replace it.
var lookPath = exec.LookPath

// ffmpegPaths are where FFmpeg is looked for when it is not on PATH: a
// daemon started by launchd has a short PATH without Homebrew.
var ffmpegPaths = []string{"/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"}

// errNoFFmpeg is the error when no FFmpeg is found.
var errNoFFmpeg = errors.New("recording the browser needs FFmpeg, which was not found on PATH or in " +
	strings.Join(ffmpegPaths, ", ") + ": install FFmpeg (brew install ffmpeg, or apt-get install ffmpeg)")

// findFFmpeg returns the FFmpeg to encode with: the one on PATH, else the
// first of ffmpegPaths that exists.
func findFFmpeg() (string, error) {
	if p, err := lookPath("ffmpeg"); err == nil {
		return p, nil
	}
	for _, p := range ffmpegPaths {
		if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
			return p, nil
		}
	}
	return "", errNoFFmpeg
}

// frameSource returns the source a new screencast starts on: the current
// page's, or the fake a test set. A viewer's stream asks it from its own
// goroutine, so it reads the page under viewMu.
func (d *Driver) frameSource() frameSource {
	if d.frames != nil {
		return d.frames
	}
	page, _, _ := d.pageView()
	return pageScreencast{page: page}
}

// setPage makes page the current one (openTab, switchTab, closeTab),
// under viewMu, and moves a running screencast (a recording's, a
// viewer's) to it.
func (d *Driver) setPage(page *rod.Page) {
	d.leaveFrame() // frame.go
	d.viewMu.Lock()
	d.page = page
	d.viewMu.Unlock()
	if err := d.screencast().follow(); err != nil {
		logger.Info("browser screencast: cannot move to the current tab: %v", err)
	}
}

// fitScreencast restarts a running screencast (a recording's, a viewer's)
// when the view is no longer the size it runs at (setView).
func (d *Driver) fitScreencast() {
	if err := d.screencast().fit(); err != nil {
		w, h := d.view()
		logger.Info("browser screencast: cannot restart at %dx%d: %v", w, h, err)
	}
}

// resizeScreencast restarts a running screencast (a recording's, a
// viewer's) at the viewport's new size (orient).
func (d *Driver) resizeScreencast(w, h int) {
	if err := d.screencast().resize(w, h); err != nil {
		logger.Info("browser screencast: cannot restart at %dx%d: %v", w, h, err)
	}
}

// pageView is a snapshot of the current page and the viewport, for a
// reader on another goroutine than the flow's.
func (d *Driver) pageView() (page *rod.Page, w, h int) {
	d.viewMu.RLock()
	defer d.viewMu.RUnlock()
	return d.page, d.viewportW, d.viewportH
}

// screencast returns the driver's one shared screencast (screencast.go),
// which the recording and the stream (capture.go) both take frames from.
func (d *Driver) screencast() *sharedScreencast {
	d.castOnce.Do(func() {
		d.cast.source = d.frameSource
		d.cast.size = func() (int, int) {
			_, w, h := d.pageView()
			return w, h
		}
	})
	return &d.cast
}

// StartFrameRecording implements core.FrameRecorder: it starts the page's
// screencast at the viewport's size. It fails when a recording already
// runs or no FFmpeg is found, so a recording that cannot be encoded never
// starts.
func (d *Driver) StartFrameRecording() error {
	// maestro-d: the screencast starts on the page, so a stuck step goes
	// first (stall.go).
	if err := d.guardStuck(string(flow.StepStartRecording)); err != nil {
		return err
	}
	d.recMu.Lock()
	defer d.recMu.Unlock()
	if d.rec != nil {
		return errors.New("a recording is already running")
	}
	if _, err := findFFmpeg(); err != nil {
		return err
	}
	dir, err := os.MkdirTemp("", "maestro-d-web-recording-")
	if err != nil {
		return err
	}
	// maestro-d: the video has the page's size as it is now (viewport.go).
	d.follow(d.page, viewportReadWait)
	w, h := d.view()
	r := &webRecording{dir: dir, w: max(2, w&^1), h: max(2, h&^1)}
	stop, err := d.screencast().start(w, h, r.add)
	if err != nil {
		_ = os.RemoveAll(dir)
		return fmt.Errorf("start the browser's screencast: %w", err)
	}
	r.stop = stop
	d.rec = r
	return nil
}

// StopFrameRecording implements core.FrameRecorder: it stops the
// screencast and encodes the frames into an MP4 at dest.
//
// It has no stall limit: the encode grows with the recording and does not
// touch the page. A step still stuck on the page is waited for first, up
// to the stall limit, and answers a stall past it (stall.go).
func (d *Driver) StopFrameRecording(dest string) (core.RecordingStats, error) {
	if err := d.guardStuck(string(flow.StepStopRecording)); err != nil {
		return core.RecordingStats{}, err
	}
	d.recMu.Lock()
	r := d.rec
	d.rec = nil
	d.recMu.Unlock()
	if r == nil {
		return core.RecordingStats{}, errors.New("no recording is running")
	}
	end := time.Now()
	stopErr := r.stop(true)
	defer func() { _ = os.RemoveAll(r.dir) }()
	r.mu.Lock()
	r.flush() // the page's last picture
	frames, werr := r.frames, r.err
	r.mu.Unlock()
	switch {
	case werr != nil:
		return core.RecordingStats{}, fmt.Errorf("write a frame: %w", werr)
	case len(frames) == 0 && stopErr != nil:
		return core.RecordingStats{}, fmt.Errorf("stop the browser's screencast: %w", stopErr)
	case len(frames) == 0:
		return core.RecordingStats{}, errors.New("the browser sent no screencast frames")
	}
	ffmpeg, err := findFFmpeg()
	if err != nil {
		return core.RecordingStats{}, err
	}
	list, total := concatList(frames, end)
	listPath := filepath.Join(r.dir, "frames.ffconcat")
	if err := os.WriteFile(listPath, []byte(list), 0o600); err != nil {
		return core.RecordingStats{}, err
	}
	if err := encode(ffmpeg, listPath, dest, r.w, r.h); err != nil {
		return core.RecordingStats{}, err
	}
	return core.RecordingStats{Duration: total, Frames: len(frames)}, nil
}

// frameOption sets each frame's image demuxer to a millisecond time base:
// at its default of 25 fps FFmpeg would round each frame's time to 40 ms
// and drop the frames that land on the same tick.
const frameOption = "option framerate 1000\n"

// concatList is the FFmpeg concat script that shows each frame until the
// next one was drawn, and the last until end, and the video's length.
func concatList(frames []recordedFrame, end time.Time) (string, time.Duration) {
	var b strings.Builder
	b.WriteString("ffconcat version 1.0\n")
	var total time.Duration
	for i, f := range frames {
		next := end
		if i+1 < len(frames) {
			next = frames[i+1].at
		}
		dur := max(next.Sub(f.at), minFrameDuration)
		total += dur
		fmt.Fprintf(&b, "file '%s'\n%sduration %.6f\n", f.file, frameOption, dur.Seconds())
	}
	// The concat demuxer drops the last entry's duration unless the file
	// is listed once more.
	fmt.Fprintf(&b, "file '%s'\n%s", frames[len(frames)-1].file, frameOption)
	return b.String(), total
}

// encode is encodeMP4; tests replace it.
var encode = encodeMP4

// encodeMP4 runs FFmpeg on a concat script of JPEG frames: an H.264 MP4
// (FFmpeg's default MP4 encoder) of w×h, frames scaled to fit and padded,
// with the script's frame timing (MP4 keeps variable frame rates). There
// are no B-frames: with them FFmpeg reorders a variable-rate stream's
// decode times and the MP4 loses most of its length. With libx264 it takes
// the veryfast preset, a third of the default's CPU time for a file of about
// the same size.
func encodeMP4(ffmpeg, list, dest string, w, h int) error {
	vf := fmt.Sprintf("scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2,format=yuv420p", w, h, w, h)
	tmp := dest + ".part"
	args := []string{"-hide_banner", "-loglevel", "error", "-y",
		"-f", "concat", "-safe", "0", "-i", list, "-vf", vf, "-bf", "0"}
	if hasLibx264(ffmpeg) {
		args = append(args, "-preset", "veryfast")
	}
	cmd := exec.Command(ffmpeg, append(args, "-movflags", "+faststart", "-f", "mp4", tmp)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("ffmpeg: %w: %s", err, strings.TrimSpace(string(out)))
	}
	return os.Rename(tmp, dest)
}

// encodersWait bounds FFmpeg's listing of its encoders.
var encodersWait = 5 * time.Second

// hasLibx264 reports whether FFmpeg lists the libx264 encoder. An FFmpeg
// with no encoder that has a preset refuses the option and encodes nothing.
func hasLibx264(ffmpeg string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), encodersWait)
	defer cancel()
	cmd := exec.CommandContext(ctx, ffmpeg, "-hide_banner", "-encoders")
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if err != nil {
		return false
	}
	for _, line := range strings.Split(string(out), "\n") {
		// Flags, name, description; libx264rgb's description names libx264.
		if f := strings.Fields(line); len(f) > 1 && f[1] == "libx264" {
			return true
		}
	}
	return false
}

// discardRecording stops a recording left running when the driver closes,
// without encoding it. With send false (a stuck page) it sends the page no
// PageStopScreencast: it only ends the frame loop and removes the frames.
func (d *Driver) discardRecording(send bool) {
	d.recMu.Lock()
	r := d.rec
	d.rec = nil
	d.recMu.Unlock()
	if r != nil {
		_ = r.stop(send)
		_ = os.RemoveAll(r.dir)
	}
}

// recordingStep answers startRecording and stopRecording when they reach
// the driver: the executor runs them through core.FrameRecorder.
func recordingStep(step flow.Step) *core.CommandResult {
	err := fmt.Errorf("%s runs in the executor, through the browser's screencast", step.Type())
	return errorResult(err, err.Error())
}

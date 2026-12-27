package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The browser's live stream (core.Capturer). The driver keeps one
// capture.Session, made at the first Capture() and closed by Close, so
// every viewer shares one FFmpeg through the session's fan-out. Its source
// is on demand: it subscribes to the shared screencast (screencast.go),
// feeds the newest JPEG frame to FFmpeg at the stream's frame rate, and
// splits FFmpeg's H.264 Annex-B output into a VideoConfig and AVCC Video
// packets. See docs/daemon/streaming.md#the-browsers-stream.

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/capture/h264"
)

// streamNeedsFFmpeg is the message of Capture() on a host without FFmpeg.
const streamNeedsFFmpeg = "the browser's stream needs FFmpeg on the device's host"

// Capture implements core.Capturer: the driver's one capture session,
// made at the first call. Without FFmpeg it answers unsupported-platform
// and keeps no session, so a later call finds an FFmpeg installed since.
func (d *Driver) Capture() (*capture.Session, error) {
	d.capMu.Lock()
	defer d.capMu.Unlock()
	if d.capSess != nil {
		return d.capSess, nil
	}
	if d.capDone {
		return nil, &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: "the browser was closed"}
	}
	if _, err := findFFmpeg(); err != nil {
		return nil, &capture.Unavailable{Reason: capture.ReasonUnsupportedPlatform, Message: streamNeedsFFmpeg}
	}
	d.capSess = capture.NewSession(&webSource{d: d})
	return d.capSess, nil
}

// closeCapture closes the capture session, if one was made, and waits for
// its FFmpeg to end. No session is made after it.
func (d *Driver) closeCapture() {
	d.capMu.Lock()
	s := d.capSess
	d.capSess, d.capDone = nil, true
	d.capMu.Unlock()
	if s != nil {
		s.Close()
	}
}

// encoderProc is a running FFmpeg: its stdin takes JPEG frames, its stdout
// gives H.264 Annex-B. wait reaps it once stdout has been read to its end.
type encoderProc struct {
	in   io.WriteCloser
	out  io.Reader
	wait func() error
}

// startEncoder starts FFmpeg; tests replace it. Cancelling ctx kills it.
var startEncoder = startFFmpeg

func startFFmpeg(ctx context.Context, ffmpeg string, args []string) (*encoderProc, error) {
	cmd := exec.CommandContext(ctx, ffmpeg, args...)
	in, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr := &tailBuffer{max: 2048}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	return &encoderProc{in: in, out: out, wait: func() error {
		err := cmd.Wait()
		if msg := strings.TrimSpace(stderr.String()); err != nil && msg != "" {
			err = fmt.Errorf("%w: %s", err, msg)
		}
		return err
	}}, nil
}

// encoderArgs are FFmpeg's arguments for a w×h stream at fps: JPEG frames
// on stdin, scaled to fit and padded, to H.264 Annex-B on stdout with a
// keyframe every two seconds and no B-frames or lookahead. The input is
// not probed (FFmpeg's default waits five seconds), so the first picture
// follows the first frame by a fraction of a second.
func encoderArgs(fps, w, h int) []string {
	vf := fmt.Sprintf("scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2,format=yuv420p", w, h, w, h)
	return []string{"-hide_banner", "-loglevel", "error",
		"-probesize", "32", "-analyzeduration", "0", "-fflags", "nobuffer",
		"-f", "image2pipe", "-framerate", strconv.Itoa(fps), "-c:v", "mjpeg", "-i", "-",
		"-vf", vf, "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
		"-pix_fmt", "yuv420p", "-g", strconv.Itoa(2 * fps), "-bf", "0",
		"-flush_packets", "1", "-f", "h264", "-"}
}

// webSource is the browser's capture.Source.
type webSource struct{ d *Driver }

// Mode is capture.OnDemand: FFmpeg runs only while someone watches.
func (*webSource) Mode() capture.Mode { return capture.OnDemand }

// FPSControl is true: frames are fed to FFmpeg at the requested rate.
func (*webSource) FPSControl() bool { return true }

// PlansAudio is false: the browser's stream carries no audio.
func (*webSource) PlansAudio(capture.Options) bool { return false }

// latestFrame is the screencast's newest frame, which the feeder repeats
// at the stream's rate: Chrome sends a frame only when the page changes.
type latestFrame struct {
	mu    sync.Mutex
	jpeg  []byte
	first chan struct{} // closed at the first frame
	once  sync.Once
}

func (l *latestFrame) set(jpeg []byte, _ time.Time) {
	l.mu.Lock()
	l.jpeg = jpeg
	l.mu.Unlock()
	l.once.Do(func() { close(l.first) })
}

func (l *latestFrame) get() []byte {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.jpeg
}

// ptsQueue holds the times frames were fed to FFmpeg, one per output
// picture: FFmpeg's Annex-B output carries no timestamps.
type ptsQueue struct {
	mu    sync.Mutex
	times []time.Duration
}

func (q *ptsQueue) push(t time.Duration) {
	q.mu.Lock()
	q.times = append(q.times, t)
	q.mu.Unlock()
}

func (q *ptsQueue) pop() (time.Duration, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if len(q.times) == 0 {
		return 0, false
	}
	t := q.times[0]
	q.times = q.times[1:]
	return t, true
}

// Run streams until ctx ends (nil) or FFmpeg or the screencast fails
// (capture-lost).
func (s *webSource) Run(ctx context.Context, opts capture.Options, emit func(capture.Packet)) error {
	opts, err := opts.Normalize()
	if err != nil {
		return err
	}
	ffmpeg, err := findFFmpeg()
	if err != nil {
		return &capture.Unavailable{Reason: capture.ReasonUnsupportedPlatform, Message: streamNeedsFFmpeg}
	}
	d := s.d
	// A viewer's goroutine: the screencast reads the viewport under its
	// own lock and runs at that size, so a setOrientation between here
	// and the start never moves it back; the encoder takes that size.
	// The page's size is read first (viewport.go).
	d.followForViewer(ctx)
	latest := &latestFrame{first: make(chan struct{})}
	stopCast, vw, vh, err := d.screencast().startCurrent(latest.set)
	if err != nil {
		return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: "start the browser's screencast: " + err.Error()}
	}
	w, h := max(2, vw&^1), max(2, vh&^1)
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	proc, err := startEncoder(runCtx, ffmpeg, encoderArgs(opts.FPS, w, h))
	if err != nil {
		_ = stopCast(d.stuckName() == "")
		return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: "start ffmpeg: " + err.Error()}
	}
	start := time.Now()
	pts := &ptsQueue{}
	fed := make(chan struct{})
	go func() {
		defer close(fed)
		defer func() { _ = proc.in.Close() }()
		feed(runCtx, proc.in, latest, pts, opts.FPS, start)
	}()

	st := &streamState{}
	readErr := readAnnexB(proc.out, func(au [][]byte) { st.emitAU(au, pts, start, emit) })
	// FFmpeg's output ended (the run's end killed it, or it exited): leave
	// the screencast (the last subscriber stops it; a stuck page is sent
	// nothing, stall.go), then stop the feeder and reap FFmpeg.
	_ = stopCast(d.stuckName() == "")
	cancel()
	<-fed
	_, _ = io.Copy(io.Discard, proc.out)
	waitErr := proc.wait()
	if ctx.Err() != nil {
		return nil
	}
	msg := "ffmpeg ended the browser's stream"
	switch {
	case readErr != nil:
		msg += ": " + readErr.Error()
	case waitErr != nil:
		msg += ": " + waitErr.Error()
	}
	return &capture.Unavailable{Reason: capture.ReasonCaptureLost, Message: msg}
}

// feed writes the newest frame to FFmpeg once per 1/fps, from the first
// frame on, until ctx ends or a write fails, and queues each write's time.
func feed(ctx context.Context, in io.Writer, latest *latestFrame, pts *ptsQueue, fps int, start time.Time) {
	select {
	case <-latest.first:
	case <-ctx.Done():
		return
	}
	tick := time.NewTicker(time.Second / time.Duration(fps))
	defer tick.Stop()
	for {
		pts.push(time.Since(start))
		if _, err := in.Write(latest.get()); err != nil {
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

// streamState is what a run keeps between access units: the parameter
// sets it last sent and its last picture's time.
type streamState struct {
	sps, pps []byte
	last     time.Duration
	started  bool // a VideoConfig was sent
}

// emitAU emits one access unit: a VideoConfig first and whenever the
// parameter sets change, then the picture as an AVCC Video packet without
// parameter sets or delimiters.
func (st *streamState) emitAU(au [][]byte, pts *ptsQueue, start time.Time, emit func(capture.Packet)) {
	var keep [][]byte
	var sps, pps []byte
	for _, n := range au {
		switch h264.NALType(n) {
		case h264.NALSPS:
			sps = n
		case h264.NALPPS:
			pps = n
		case h264.NALAUD:
		default:
			keep = append(keep, n)
		}
	}
	if sps != nil && pps != nil && (!bytes.Equal(sps, st.sps) || !bytes.Equal(pps, st.pps)) {
		if info, err := h264.ParseSPS(sps); err == nil {
			st.sps, st.pps, st.started = sps, pps, true
			emit(capture.Packet{Kind: capture.VideoConfig, Video: &capture.VideoFormat{
				Width: info.Width, Height: info.Height, SPS: [][]byte{sps}, PPS: [][]byte{pps},
			}})
		}
	}
	hasSlice := false
	for _, n := range keep {
		if t := h264.NALType(n); t == h264.NALSlice || t == h264.NALIDR {
			hasSlice = true
		}
	}
	if !hasSlice {
		return
	}
	at, ok := pts.pop()
	if !ok {
		at = time.Since(start)
	}
	if !st.started {
		return // no picture before the parameter sets
	}
	if at <= st.last {
		at = st.last + time.Millisecond
	}
	st.last = at
	emit(capture.Packet{Kind: capture.Video, PTS: at, Key: h264.HasIDR(keep), Data: h264.JoinAVCC(keep)})
}

// errAnnexB is a read error of FFmpeg's output.
var errAnnexB = errors.New("read ffmpeg's output")

// readAnnexB reads an Annex-B stream to its end and calls onAU with each
// complete access unit. A NAL unit is complete when the next start code
// arrives, and an access unit when the next one begins, so each picture is
// handed on as the next one's first NAL unit arrives; the last one at the
// end of the stream.
func readAnnexB(r io.Reader, onAU func([][]byte)) error {
	var buf []byte
	var nalus [][]byte
	chunk := make([]byte, 64*1024)
	flush := func(final bool) {
		aus := h264.AccessUnits(nalus)
		if !final && len(aus) > 0 {
			// The last unit may still grow.
			last := aus[len(aus)-1]
			aus = aus[:len(aus)-1]
			nalus = append([][]byte(nil), last...)
		} else {
			nalus = nil
		}
		for _, au := range aus {
			onAU(au)
		}
	}
	for {
		n, err := r.Read(chunk)
		if n > 0 {
			buf = append(buf, chunk[:n]...)
			if i := lastStartCode(buf); i > 0 {
				nalus = append(nalus, h264.SplitAnnexB(buf[:i])...)
				buf = append([]byte(nil), buf[i:]...)
				flush(false)
			}
		}
		if err == io.EOF {
			nalus = append(nalus, h264.SplitAnnexB(buf)...)
			flush(true)
			return nil
		}
		if err != nil {
			return fmt.Errorf("%w: %w", errAnnexB, err)
		}
	}
}

// lastStartCode returns the index of the last 3-byte start code in b, or
// -1. A 4-byte start code's leading zero stays before the index, where
// SplitAnnexB drops it as trailing zeros.
func lastStartCode(b []byte) int {
	for i := len(b) - 3; i >= 0; i-- {
		if b[i] == 0 && b[i+1] == 0 && b[i+2] == 1 {
			return i
		}
	}
	return -1
}

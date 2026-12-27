package cdp

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/jpeg"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/proto"
)

// testJPEG is a w×h JPEG with a white square at x.
func testJPEG(t *testing.T, w, h, x int) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for py := 0; py < h; py++ {
		for px := 0; px < w; px++ {
			c := color.RGBA{0, 0, 80, 255}
			if px >= x && px < x+20 && py >= h/2-10 && py < h/2+10 {
				c = color.RGBA{255, 255, 255, 255}
			}
			img.Set(px, py, c)
		}
	}
	var b bytes.Buffer
	if err := jpeg.Encode(&b, img, nil); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// fakeFrames is a frameSource that sends its frames, spaced by gap with
// timestamps from start, as soon as it starts.
type fakeFrames struct {
	frames   [][]byte
	gap      time.Duration
	startErr error
	stopErr  error
	gotW     int
	gotH     int
	stopped  bool
	sent     bool // the last stop asked to send PageStopScreencast
}

func (f *fakeFrames) start(w, h int, onFrame func([]byte, time.Time)) (func(bool) error, error) {
	f.gotW, f.gotH = w, h
	if f.startErr != nil {
		return nil, f.startErr
	}
	at := time.Now()
	for _, fr := range f.frames {
		onFrame(fr, at)
		at = at.Add(f.gap)
	}
	return func(send bool) error {
		f.stopped, f.sent = true, send
		return f.stopErr
	}, nil
}

// needFFmpeg skips a test that encodes when this machine has no FFmpeg.
func needFFmpeg(t *testing.T) {
	t.Helper()
	if _, err := findFFmpeg(); err != nil {
		t.Skip(err)
	}
}

// probe returns ffprobe's duration in seconds and frame count of an MP4.
func probe(t *testing.T, path string) (float64, int) {
	t.Helper()
	ffprobe, err := exec.LookPath("ffprobe")
	if err != nil {
		t.Skip("no ffprobe")
	}
	out, err := exec.Command(ffprobe, "-v", "error", "-count_frames", "-select_streams", "v:0",
		"-show_entries", "format=duration:stream=nb_read_frames,codec_name,width,height", "-of", "default=nw=1", path).CombinedOutput()
	if err != nil {
		t.Fatalf("ffprobe: %v\n%s", err, out)
	}
	var dur float64
	var frames int
	for _, line := range strings.Split(string(out), "\n") {
		k, v, _ := strings.Cut(line, "=")
		switch k {
		case "duration":
			dur, _ = strconv.ParseFloat(v, 64)
		case "nb_read_frames":
			frames, _ = strconv.Atoi(v)
		}
	}
	return dur, frames
}

func TestFrameRecording_EncodesFramesWithTheirTiming(t *testing.T) {
	needFFmpeg(t)
	var frames [][]byte
	// 60 frames 35 ms apart: closer than FFmpeg's default 40 ms tick.
	for i := 0; i < 60; i++ {
		frames = append(frames, testJPEG(t, 320, 240, i*5))
	}
	src := &fakeFrames{frames: frames, gap: 35 * time.Millisecond}
	d := &Driver{viewportW: 321, viewportH: 240, frames: src}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	if src.gotW != 321 || src.gotH != 240 {
		t.Fatalf("screencast size %dx%d", src.gotW, src.gotH)
	}
	if err := d.StartFrameRecording(); err == nil || !strings.Contains(err.Error(), "already running") {
		t.Fatalf("second start: %v", err)
	}
	dir := d.rec.dir
	// The frames span 2.065 s from the first; the last lasts until the stop.
	time.Sleep(2400 * time.Millisecond)
	dest := filepath.Join(t.TempDir(), "web.mp4")
	stats, err := d.StopFrameRecording(dest)
	if err != nil {
		t.Fatal(err)
	}
	if !src.stopped || stats.Frames != 60 || stats.Duration < 2300*time.Millisecond || stats.Duration > 3200*time.Millisecond {
		t.Fatalf("stopped %v, stats %+v", src.stopped, stats)
	}
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("the frames' directory is left: %v", err)
	}
	dur, n := probe(t, dest)
	if dur < 2.2 || dur > 3.3 || n < 60 {
		t.Fatalf("ffprobe: duration %.2f s, %d frames", dur, n)
	}
	if _, err := d.StopFrameRecording(dest); err == nil || err.Error() != "no recording is running" {
		t.Fatalf("stop again: %v", err)
	}
}

func TestFrameRecording_NoFFmpeg(t *testing.T) {
	oldLook, oldPaths := lookPath, ffmpegPaths
	t.Cleanup(func() { lookPath, ffmpegPaths = oldLook, oldPaths })
	lookPath = func(string) (string, error) { return "", exec.ErrNotFound }
	ffmpegPaths = []string{filepath.Join(t.TempDir(), "ffmpeg"), t.TempDir()}
	d := &Driver{viewportW: 100, viewportH: 100, frames: &fakeFrames{}}
	err := d.StartFrameRecording()
	if !errors.Is(err, errNoFFmpeg) || !strings.Contains(err.Error(), "FFmpeg") {
		t.Fatalf("start: %v", err)
	}
	if d.rec != nil {
		t.Fatal("a recording started")
	}
	// FFmpeg removed while recording: the stop names it.
	lookPath = oldLook
	needFFmpeg(t)
	d.frames = &fakeFrames{frames: [][]byte{testJPEG(t, 100, 100, 0)}}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	lookPath = func(string) (string, error) { return "", exec.ErrNotFound }
	if _, err := d.StopFrameRecording(filepath.Join(t.TempDir(), "x.mp4")); !errors.Is(err, errNoFFmpeg) {
		t.Fatalf("stop: %v", err)
	}
}

func TestFindFFmpeg_KnownPaths(t *testing.T) {
	oldLook, oldPaths := lookPath, ffmpegPaths
	t.Cleanup(func() { lookPath, ffmpegPaths = oldLook, oldPaths })
	lookPath = func(string) (string, error) { return "", exec.ErrNotFound }
	known := filepath.Join(t.TempDir(), "ffmpeg")
	if err := os.WriteFile(known, nil, 0o700); err != nil {
		t.Fatal(err)
	}
	ffmpegPaths = []string{t.TempDir(), known}
	if p, err := findFFmpeg(); err != nil || p != known {
		t.Fatalf("findFFmpeg = %q, %v", p, err)
	}
	lookPath = func(string) (string, error) { return "/on/path/ffmpeg", nil }
	if p, err := findFFmpeg(); err != nil || p != "/on/path/ffmpeg" {
		t.Fatalf("findFFmpeg = %q, %v", p, err)
	}
}

// withFFmpeg makes findFFmpeg answer path.
func withFFmpeg(t *testing.T, path string) {
	t.Helper()
	old := lookPath
	t.Cleanup(func() { lookPath = old })
	lookPath = func(string) (string, error) { return path, nil }
}

func TestFrameRecording_Failures(t *testing.T) {
	withFFmpeg(t, "/usr/bin/false")
	dest := filepath.Join(t.TempDir(), "x.mp4")
	frame := testJPEG(t, 50, 50, 0)

	d := &Driver{viewportW: 50, viewportH: 50, frames: &fakeFrames{startErr: errors.New("no page")}}
	if err := d.StartFrameRecording(); err == nil || !strings.Contains(err.Error(), "screencast: no page") || d.rec != nil {
		t.Fatalf("start error: %v", err)
	}

	for _, tc := range []struct {
		name string
		src  *fakeFrames
		want string
	}{
		{"no frames", &fakeFrames{}, "the browser sent no screencast frames"},
		{"no frames, stop failed", &fakeFrames{stopErr: errors.New("gone")}, "stop the browser's screencast: gone"},
		{"ffmpeg fails", &fakeFrames{frames: [][]byte{frame}}, "ffmpeg: exit status 1"},
	} {
		d := &Driver{viewportW: 50, viewportH: 50, frames: tc.src}
		if err := d.StartFrameRecording(); err != nil {
			t.Fatal(err)
		}
		if _, err := d.StopFrameRecording(dest); err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if _, err := os.Stat(dest + ".part"); !os.IsNotExist(err) {
			t.Fatalf("%s: the partial file is left", tc.name)
		}
	}

	// A frame that cannot be written fails the stop.
	d = &Driver{viewportW: 50, viewportH: 50, frames: &fakeFrames{}}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(d.rec.dir); err != nil {
		t.Fatal(err)
	}
	d.rec.add(frame, time.Now())
	d.rec.add(frame, time.Now())
	if _, err := d.StopFrameRecording(dest); err == nil || !strings.Contains(err.Error(), "write a frame") {
		t.Fatalf("write error: %v", err)
	}

	// The concat script cannot be written: its directory is gone.
	d = &Driver{viewportW: 50, viewportH: 50, frames: &fakeFrames{}}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	d.rec.frames = []recordedFrame{{file: "frame-000001.jpg", at: time.Now()}}
	if err := os.Remove(d.rec.dir); err != nil {
		t.Fatal(err)
	}
	if _, err := d.StopFrameRecording(dest); err == nil {
		t.Fatal("stop without a frames directory succeeded")
	}
}

func TestFrameRecording_DiscardedOnClose(t *testing.T) {
	withFFmpeg(t, "/usr/bin/false")
	src := &fakeFrames{frames: [][]byte{testJPEG(t, 50, 50, 0)}}
	d := &Driver{viewportW: 50, viewportH: 50, frames: src}
	d.discardRecording(true) // none running
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	dir := d.rec.dir
	d.discardRecording(true)
	if _, err := os.Stat(dir); !src.stopped || d.rec != nil || !os.IsNotExist(err) {
		t.Fatalf("stopped %v, rec %v, dir %v", src.stopped, d.rec, err)
	}
}

// record gives a recording frames drawn at these times, each holding its own
// index, stops it, and answers the times it kept.
func record(t *testing.T, at []time.Duration) []time.Duration {
	t.Helper()
	start := time.Unix(1000, 0)
	r := &webRecording{dir: t.TempDir()}
	for i, d := range at {
		r.add([]byte(strconv.Itoa(i)), start.Add(d))
	}
	r.flush()
	if r.err != nil {
		t.Fatal(r.err)
	}
	var kept []time.Duration
	last := -1
	for _, f := range r.frames {
		d := f.at.Sub(start)
		data, err := os.ReadFile(filepath.Join(r.dir, f.file))
		if err != nil {
			t.Fatal(err)
		}
		i, err := strconv.Atoi(string(data))
		if err != nil || at[i] != d {
			t.Fatalf("%s holds frame %s, not the one drawn at %s", f.file, data, d)
		}
		if i <= last {
			t.Fatalf("frame %d after frame %d", i, last)
		}
		last = i
		kept = append(kept, d)
	}
	return kept
}

// C9: a recording keeps at most 30 frames a second, by the frames' own
// times, and none is lost at 30 or fewer.
func TestFrameRecording_KeepsAtMost30FramesASecond(t *testing.T) {
	every := func(n int, gap time.Duration, jitter ...time.Duration) []time.Duration {
		var at []time.Duration
		for i := range n {
			d := time.Second + time.Duration(i)*gap
			if len(jitter) > 0 {
				d += jitter[i%len(jitter)]
			}
			at = append(at, d)
		}
		return at
	}
	const ms = time.Millisecond
	last := func(at []time.Duration) time.Duration { return at[len(at)-1] }

	fast := every(600, time.Second/60)
	if kept := record(t, fast); len(kept) < 300 || len(kept) > 302 || last(kept) != last(fast) {
		t.Errorf("60 fps for 10 s: kept %d frames, the last at %s", len(kept), last(kept))
	}
	for name, at := range map[string][]time.Duration{
		"30 fps":                  every(300, time.Second/30),
		"30 fps, uneven":          every(300, time.Second/30, 12*ms, -12*ms, 0, -12*ms, 12*ms, 5*ms),
		"30 fps, early then late": every(300, time.Second/30, append(make([]time.Duration, 100), 12*ms, 12*ms, -12*ms, -12*ms)...),
		"7.9 fps":                 every(79, 10*time.Second/79),
	} {
		if kept := record(t, at); len(kept) != len(at) {
			t.Errorf("%s: kept %d of %d frames", name, len(kept), len(at))
		}
	}

	// The clock is set back, or a frame over a second late has the time it
	// came: only a frame held just then may go.
	for _, back := range []time.Duration{10 * time.Second, 900 * ms} {
		at := every(60, time.Second/30)
		for _, d := range every(300, time.Second/30) {
			at = append(at, d+last(at[:60])-time.Second-back)
		}
		if kept := record(t, at); len(kept) < len(at)-1 {
			t.Errorf("30 fps, the clock set back by %s: kept %d of %d frames", back, len(kept), len(at))
		}
		for i := range 60 { // 60 fps from there: the bound holds on
			at = append(at, last(at)+time.Duration(i%2+16)*ms)
		}
		if kept := record(t, at); len(kept) > 360+32 {
			t.Errorf("60 fps after that: kept %d of %d frames", len(kept), len(at))
		}
	}

	// Two frames are kept at once; the next has room 33.3 ms after the first.
	for name, tc := range map[string]struct{ at, want []time.Duration }{
		"written when room opened before the next": {[]time.Duration{0, 5 * ms, 10 * ms, 100 * ms}, []time.Duration{0, 5 * ms, 10 * ms, 100 * ms}},
		"replaced by a newer one":                  {[]time.Duration{0, 5 * ms, 10 * ms, 20 * ms, 100 * ms}, []time.Duration{0, 5 * ms, 20 * ms, 100 * ms}},
		"written at the stop":                      {[]time.Duration{0, 5 * ms, 10 * ms, 20 * ms}, []time.Duration{0, 5 * ms, 20 * ms}},
	} {
		if kept := record(t, tc.at); !slices.Equal(kept, tc.want) {
			t.Errorf("a held frame is %s: kept %v, want %v", name, kept, tc.want)
		}
	}
}

// The held frame is in the video, and counted.
func TestFrameRecording_StopWritesTheHeldFrame(t *testing.T) {
	needFFmpeg(t)
	frame := testJPEG(t, 50, 50, 0)
	d := &Driver{viewportW: 50, viewportH: 50, frames: &fakeFrames{frames: [][]byte{frame, frame, frame}, gap: 5 * time.Millisecond}}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(50 * time.Millisecond)
	if stats, err := d.StopFrameRecording(filepath.Join(t.TempDir(), "x.mp4")); err != nil || stats.Frames != 3 {
		t.Fatalf("stats %+v, %v", stats, err)
	}
}

// C9: the preset is asked for only of an FFmpeg that lists libx264.
func TestEncodeMP4_Preset(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake FFmpeg is a shell script")
	}
	old := encodersWait
	t.Cleanup(func() { encodersWait = old })
	for _, tc := range []struct {
		name, encoders string
		wait           time.Duration
		preset         bool
	}{
		{"libx264", "echo ' V....D libx264              libx264 H.264 / AVC (codec h264)'", time.Minute, true},
		{"mpeg4 only", "echo ' V.S..D mpeg4                MPEG-4 part 2'", time.Minute, false},
		{"libx264rgb only", "echo ' V....D libx264rgb           libx264 H.264 RGB (codec h264)'", time.Minute, false},
		{"the list fails", "echo ' V....D libx264 '; exit 1", time.Minute, false},
		{"the list hangs", "echo ' V....D libx264 '; exec sleep 600", 300 * time.Millisecond, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			encodersWait = tc.wait
			dir := t.TempDir()
			ffmpeg, dump, dest := filepath.Join(dir, "ffmpeg"), filepath.Join(dir, "args"), filepath.Join(dir, "x.mp4")
			// It refuses -preset unless it lists libx264, as FFmpeg does.
			body := fmt.Sprintf(`#!/bin/sh
case "$*" in *-encoders*) %s; exit;; esac
echo "$*" > %q
case "$*" in *-preset*) [ %v = true ] || { echo "Unrecognized option 'preset'." >&2; exit 8; };; esac
for out; do :; done
echo video > "$out"
`, tc.encoders, dump, tc.preset)
			if err := os.WriteFile(ffmpeg, []byte(body), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := encodeMP4(ffmpeg, "list", dest, 50, 50); err != nil {
				t.Fatal(err)
			}
			args, _ := os.ReadFile(dump)
			if got := strings.Contains(string(args), " -preset veryfast "); got != tc.preset {
				t.Errorf("preset %v, want %v: %s", got, tc.preset, args)
			}
			if data, err := os.ReadFile(dest); err != nil || string(data) != "video\n" {
				t.Errorf("the recording: %q, %v", data, err)
			}
		})
	}
}

func TestConcatList(t *testing.T) {
	t0 := time.Unix(1000, 0)
	frames := []recordedFrame{{"a.jpg", t0}, {"b.jpg", t0.Add(250 * time.Millisecond)}, {"c.jpg", t0.Add(250 * time.Millisecond)}}
	list, total := concatList(frames, t0.Add(time.Second))
	o := frameOption
	want := "ffconcat version 1.0\nfile 'a.jpg'\n" + o + "duration 0.250000\nfile 'b.jpg'\n" + o + "duration 0.001000\nfile 'c.jpg'\n" + o + "duration 0.750000\nfile 'c.jpg'\n" + o
	if list != want || total != 1001*time.Millisecond {
		t.Fatalf("list %q, total %v", list, total)
	}
}

func TestFrameTime(t *testing.T) {
	now := time.Unix(2000, 0)
	swap := proto.TimeSinceEpoch(1999.5)
	for _, tc := range []struct {
		m    *proto.PageScreencastFrameMetadata
		want time.Time
	}{
		{nil, now},
		{&proto.PageScreencastFrameMetadata{}, now},
		{&proto.PageScreencastFrameMetadata{Timestamp: swap}, time.Unix(1999, 5e8)},
		{&proto.PageScreencastFrameMetadata{Timestamp: 1000}, now},
		{&proto.PageScreencastFrameMetadata{Timestamp: 3000}, now},
	} {
		if got := frameTime(tc.m, now); !got.Equal(tc.want) {
			t.Errorf("frameTime(%+v) = %v, want %v", tc.m, got, tc.want)
		}
	}
}

// A frame that a later drawn one overtook is left out, and a clock that was
// set back does not stop the frames.
func TestFrameOrder(t *testing.T) {
	var o frameOrder
	for i, tc := range []struct {
		at   proto.TimeSinceEpoch // 0 is a frame without a time
		now  proto.TimeSinceEpoch // when it came
		want bool
	}{
		{1000, 1000.1, true}, {1000.5, 1000.6, true}, {1000.2, 1000.6, false}, {1000.4, 1000.7, false}, {1000.5, 1000.7, true},
		{0, 1000.7, true}, {1000.3, 1000.8, false}, {1000.6, 1000.8, true},
		// Set back by 3.5 s, then by 100 s.
		{997.1, 997.2, true}, {998, 998.1, true}, {997.9, 998.1, false}, {999.9, 1000, true},
		{900, 900.1, true}, {900.1, 900.2, true}, {900, 900.2, false},
	} {
		if got := o.next(&proto.PageScreencastFrameMetadata{Timestamp: tc.at}, tc.now.Time()); got != tc.want {
			t.Errorf("frame %d, drawn at %v: next = %t", i, tc.at, got)
		}
	}
	if !o.next(nil, time.Now()) {
		t.Error("a frame without metadata was left out")
	}
}

func TestRecordingStepsRunInTheExecutor(t *testing.T) {
	d := &Driver{}
	for _, step := range []flow.Step{&flow.StartRecordingStep{BaseStep: flow.BaseStep{StepType: flow.StepStartRecording}}, &flow.StopRecordingStep{BaseStep: flow.BaseStep{StepType: flow.StepStopRecording}}} {
		res := d.Execute(step)
		if res.Success || !strings.Contains(res.Message, "runs in the executor, through the browser's screencast") {
			t.Fatalf("%T: %+v", step, res)
		}
	}
}

// The page's own screencast: a real browser records a moving square.
func TestFrameRecording_RealBrowser(t *testing.T) {
	needFFmpeg(t)
	ts := newTestServer()
	defer ts.Close()
	d := newTestDriver(t, ts.URL+"/moving")
	defer d.Close()
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(1500 * time.Millisecond)
	dest := filepath.Join(t.TempDir(), "page.mp4")
	stats, err := d.StopFrameRecording(dest)
	if err != nil {
		t.Fatal(err)
	}
	if stats.Frames < 5 || stats.Duration < time.Second || stats.Duration > 2*time.Second {
		t.Fatalf("stats %+v", stats)
	}
	if dur, n := probe(t, dest); dur < 1.0 || n < 5 {
		t.Fatalf("ffprobe: duration %.2f s, %d frames", dur, n)
	}

	// A closed page cannot start a screencast.
	_ = d.page.Close()
	if err := d.StartFrameRecording(); err == nil {
		t.Fatal("started on a closed page")
	}
}

// openMoving opens the page with the moving square in the current tab.
func openMoving(t *testing.T, d *Driver, url string) {
	t.Helper()
	if r := d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: url}); !r.Success {
		t.Fatalf("openLink: %v", r.Error)
	}
}

// recordsMore waits for the running recording to get five more frames.
func recordsMore(t *testing.T, d *Driver) {
	t.Helper()
	frames := func() int {
		d.rec.mu.Lock()
		defer d.rec.mu.Unlock()
		return len(d.rec.frames)
	}
	for had, start := frames(), time.Now(); frames() < had+5; time.Sleep(10 * time.Millisecond) {
		if time.Since(start) > 15*time.Second {
			t.Fatalf("%d frames, then %d", had, frames())
		}
	}
}

// A recording stopped on a crashed tab stops the tab's screencast, so the
// next one can start once a page is there again.
func TestRecordingAfterOneStoppedOnACrashedTab_RealBrowser(t *testing.T) {
	needFFmpeg(t)
	ts := newTestServer()
	defer ts.Close()
	d := newTestDriver(t, ts.URL+"/moving")
	defer d.Close()
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	recordsMore(t, d)
	crashTab(t, d)
	if _, err := d.StopFrameRecording(filepath.Join(t.TempDir(), "crashed.mp4")); err != nil {
		t.Fatalf("stop on the crashed tab: %v", err)
	}
	openMoving(t, d, ts.URL+"/moving")
	if err := d.StartFrameRecording(); err != nil {
		t.Fatalf("record again: %v", err)
	}
	recordsMore(t, d)
}

// A recording that moves to a crashed tab has its frames once a page is there.
func TestRecordingMovedToACrashedTab_RealBrowser(t *testing.T) {
	needFFmpeg(t)
	ts := newTestServer()
	defer ts.Close()
	d := newTestDriver(t, ts.URL+"/moving")
	defer d.Close()
	first := d.page
	if r := d.Execute(&flow.OpenTabStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenTab}, URL: ts.URL + "/moving"}); !r.Success {
		t.Fatalf("openTab: %v", r.Error)
	}
	second := d.page
	crashTab(t, d)
	d.setPage(first)
	if _, err := first.Activate(); err != nil {
		t.Fatal(err)
	}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	recordsMore(t, d)
	d.setPage(second)
	if _, err := second.Activate(); err != nil {
		t.Fatal(err)
	}
	openMoving(t, d, ts.URL+"/moving")
	recordsMore(t, d)
}

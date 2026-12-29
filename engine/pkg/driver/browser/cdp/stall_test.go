package cdp

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/launcher"
)

// stallServer serves the pages the stall tests drive: /spin?ms=N has a
// Freeze button whose click spins the page's thread for N ms; /late shows
// a Late button 1 s after load; /plain has a Hold button.
func stallServer(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/spin", func(w http.ResponseWriter, r *http.Request) {
		ms := r.URL.Query().Get("ms")
		fmt.Fprintf(w, `<!DOCTYPE html><html><body>
			<button id="freeze" onclick="const t = Date.now(); while (Date.now() - t < %s) {}">Freeze</button>
		</body></html>`, ms)
	})
	mux.HandleFunc("/late", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `<!DOCTYPE html><html><body><script>
			setTimeout(() => { const b = document.createElement('button'); b.textContent = 'Late'; document.body.appendChild(b) }, 1000)
		</script></body></html>`)
	})
	mux.HandleFunc("/plain", func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `<!DOCTYPE html><html><body><button>Hold</button></body></html>`)
	})
	ts := httptest.NewServer(mux)
	t.Cleanup(ts.Close)
	return ts
}

// stallDriver is a headless driver at url with a 300 ms stall limit.
func stallDriver(t *testing.T, url string, cfg Config) *Driver {
	t.Helper()
	cfg.Headless, cfg.URL = true, url
	cfg.ViewportW, cfg.ViewportH = 800, 600
	if cfg.StallTimeout == 0 {
		cfg.StallTimeout = 300 * time.Millisecond
	}
	d, err := New(cfg)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	// A page that spins misses the read of its size before each step.
	shortReads(t, 200*time.Millisecond, 50*time.Millisecond)
	d.SetFindTimeout(5000)
	t.Cleanup(func() { _ = d.Close() })
	return d
}

func tapText(text string, timeoutMs int) *flow.TapOnStep {
	return &flow.TapOnStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOn, TimeoutMs: timeoutMs}, Selector: flow.Selector{Text: text}}
}

func assertText(text string, timeoutMs int) *flow.AssertVisibleStep {
	return &flow.AssertVisibleStep{BaseStep: flow.BaseStep{StepType: flow.StepAssertVisible, TimeoutMs: timeoutMs}, Selector: flow.Selector{Text: text}}
}

// stallOf is r's *core.StallError, or nil.
func stallOf(r *core.CommandResult) *core.StallError {
	var se *core.StallError
	if r != nil && errors.As(r.Error, &se) {
		return se
	}
	return nil
}

// chromeGone waits up to 5 s for pid to exit.
func chromeGone(pid int) bool {
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if !processAlive(pid) {
			return true
		}
		time.Sleep(50 * time.Millisecond)
	}
	return false
}

func launchedPID(t *testing.T, d *Driver) int {
	t.Helper()
	l, ok := d.launcher.(*launcher.Launcher)
	if !ok || l.PID() == 0 {
		t.Fatal("no launched Chrome")
	}
	return l.PID()
}

// A step stuck on a spinning page is answered as a stall within its limit,
// with evidence; while it stays stuck the next step, the reads (screenshot,
// hierarchy, and the mask reads LocateElement and ScreenshotSize) and
// stopRecording answer a stall too, and Close ends Chrome without telling
// the page, dropping the recording without PageStopScreencast.
func TestStall_StuckStepEvidenceReadsRecordingAndClose(t *testing.T) {
	ts := stallServer(t)
	d := stallDriver(t, ts.URL+"/spin?ms=60000", Config{})
	pid := launchedPID(t, d)

	oldLook := lookPath
	lookPath = func(string) (string, error) { return "/bin/sh", nil }
	t.Cleanup(func() { lookPath = oldLook })
	frames := &fakeFrames{}
	d.frames = frames
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	recDir := d.rec.dir

	start := time.Now()
	r := d.Execute(tapText("Freeze", 100)) // its limit: 100 ms find + 200 ms for the page's size + 300 ms
	took := time.Since(start)
	se := stallOf(r)
	if se == nil || r.Success || took > 1400*time.Millisecond {
		t.Fatalf("tapOn on a spinning page: %+v after %s", r, took)
	}
	if se.Step != "tapOn" || r.Evidence == nil || !r.Evidence.Stalled || r.Evidence.Window.State != core.WindowHeadless {
		t.Fatalf("stall %+v evidence %+v", se, r.Evidence)
	}
	if !strings.Contains(r.Message, "browser command tapOn stalled for") || !strings.Contains(r.Message, "were captured") {
		t.Errorf("message %q", r.Message)
	}

	for name, read := range map[string]func() error{
		"screenshot": func() error { _, err := d.Screenshot(); return err },
		"hierarchy":  func() error { _, err := d.Hierarchy(); return err },
		"locate":     func() error { _, err := d.LocateElement(flow.Selector{Text: "Freeze"}); return err },
		"size":       func() error { _, _, err := d.ScreenshotSize(); return err },
	} {
		start := time.Now()
		err := read()
		var rse *core.StallError
		if !errors.As(err, &rse) || !rse.Pending || rse.Behind != "tapOn" || time.Since(start) > 100*time.Millisecond {
			t.Errorf("%s while stuck: %v after %s", name, err, time.Since(start))
		}
	}

	next := d.Execute(assertText("Freeze", 100))
	if nse := stallOf(next); nse == nil || nse.Behind != "tapOn" || nse.Step != "assertVisible" || next.Evidence == nil {
		t.Fatalf("the step after a stall: %+v", next)
	}
	if _, err := d.StopFrameRecording(t.TempDir() + "/x.mp4"); err == nil {
		t.Fatal("stopRecording behind a stuck step did not answer a stall")
	} else if rse := (*core.StallError)(nil); !errors.As(err, &rse) {
		t.Fatalf("stopRecording: %v", err)
	}

	start = time.Now()
	_ = d.Close()
	if took := time.Since(start); took > closeBrowserWait+5*time.Second {
		t.Errorf("Close took %s", took)
	}
	if !chromeGone(pid) {
		t.Error("Chrome survived Close after a stall")
	}
	if !frames.stopped || frames.sent {
		t.Errorf("recording at the stall: stopped %v, PageStopScreencast sent %v", frames.stopped, frames.sent)
	}
	if _, err := os.Stat(recDir); !os.IsNotExist(err) {
		t.Error("the recording's frames survived Close")
	}
}

// With a caller's profile, Close after a stall still kills Chrome and keeps
// the directory.
func TestStall_CloseKillsChromeKeepsCallersProfile(t *testing.T) {
	ts := stallServer(t)
	profile := t.TempDir()
	d := stallDriver(t, ts.URL+"/spin?ms=60000", Config{UserDataDir: profile})
	pid := launchedPID(t, d)
	if r := d.Execute(tapText("Freeze", 100)); stallOf(r) == nil {
		t.Fatalf("no stall: %+v", r)
	}
	start := time.Now()
	_ = d.Close()
	if took := time.Since(start); took > closeBrowserWait+5*time.Second {
		t.Errorf("Close took %s", took)
	}
	if !chromeGone(pid) {
		t.Error("Chrome survived Close after a stall")
	}
	if _, err := os.Stat(profile); err != nil {
		t.Errorf("the caller's profile was removed: %v", err)
	}
}

// A step stuck for a while is waited for by the next one, which then runs;
// a fast step returns unchanged with no evidence.
func TestStall_NextStepWaitsForTheStuckOne(t *testing.T) {
	ts := stallServer(t)
	d := stallDriver(t, ts.URL+"/spin?ms=1500", Config{})
	if r := d.Execute(assertText("Freeze", 0)); !r.Success || r.Evidence != nil {
		t.Fatalf("fast step: %+v", r)
	}
	if r := d.Execute(tapText("Freeze", 100)); stallOf(r) == nil {
		t.Fatalf("no stall: %+v", r)
	}
	// assertVisible's limit is 5 s (its find wait) + 300 ms, past the spin.
	r := d.Execute(assertText("Freeze", 0))
	if !r.Success || r.Evidence != nil {
		t.Fatalf("the step after the spin: %+v", r)
	}
	if d.stuckName() != "" {
		t.Error("the stuck step is still kept")
	}
	if _, err := d.Screenshot(); err != nil {
		t.Errorf("screenshot after the stuck step returned: %v", err)
	}
}

// The limit counts the step's own waits: a hold's duration and the
// default find wait of an element that appears late.
func TestStall_OwnWaitsAreNotStalls(t *testing.T) {
	ts := stallServer(t)
	d := stallDriver(t, ts.URL+"/plain", Config{})
	hold := &flow.LongPressOnStep{BaseStep: flow.BaseStep{StepType: flow.StepLongPressOn}, Selector: flow.Selector{Text: "Hold"}, DurationMs: 1500}
	if r := d.Execute(hold); !r.Success || r.Evidence != nil {
		t.Fatalf("holdOn 1500 ms under a 300 ms limit: %+v", r)
	}
	if r := d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: ts.URL + "/late"}); !r.Success {
		t.Fatalf("openLink: %+v", r)
	}
	if r := d.Execute(tapText("Late", 0)); !r.Success || r.Evidence != nil {
		t.Fatalf("tapOn of an element that appears after 1 s: %+v", r)
	}
}

// A bounded wait that runs out on a busy page carries no evidence
// headless, where it would hold only "headless" (the executor keeps the
// after-capture instead); the finder's not-found carries none either.
func TestStall_RunOutWaitCarriesEvidence(t *testing.T) {
	ts := stallServer(t)
	d := stallDriver(t, ts.URL+"/plain", Config{StallTimeout: 5 * time.Second})
	busy := &flow.EvalBrowserScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepEvalBrowserScript},
		Script: `setTimeout(() => { const t = Date.now(); while (Date.now() - t < 2500) {} }, 0); 'ok'`}
	if r := d.Execute(busy); !r.Success {
		t.Fatalf("start the spin: %+v", r)
	}
	start := time.Now()
	r := d.Execute(assertText("Nope", 300)) // waitForVisible's page.Timeout(1300 ms)
	if r.Success || !errors.Is(r.Error, context.DeadlineExceeded) || stallOf(r) != nil || r.Evidence != nil {
		t.Fatalf("run-out wait: %+v after %s", r, time.Since(start))
	}
	if shot, err := d.Screenshot(); err != nil || len(shot) == 0 {
		t.Errorf("the after-screenshot of a run-out wait: %d bytes, %v", len(shot), err)
	}
	time.Sleep(1500 * time.Millisecond) // the spin ends
	tap := tapText("Nope", 200)
	if r := d.Execute(tap); r.Success || r.Evidence != nil {
		t.Fatalf("not found: %+v", r)
	}
}

func TestStallAfter_CountsTheStepsOwnWaits(t *testing.T) {
	d := &Driver{findTimeoutMs: defaultFindTimeoutMs, config: Config{StallTimeout: 300 * time.Millisecond}}
	limit := 300 * time.Millisecond
	ms := func(n int) time.Duration { return time.Duration(n) * time.Millisecond }
	opt := true
	for _, tc := range []struct {
		step flow.Step
		want time.Duration
	}{
		{tapText("x", 90000), viewportReadWait + ms(90000) + limit},
		{tapText("x", 0), viewportReadWait + ms(defaultFindTimeoutMs) + limit},
		{&flow.TapOnStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOn}, Selector: flow.Selector{Text: "x", Optional: &opt}}, viewportReadWait + ms(optionalFindTimeoutMs) + limit},
		{&flow.TapOnStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOn, TimeoutMs: 100}, Selector: flow.Selector{Text: "x"}, WaitToSettleTimeoutMs: 400, DurationMs: 50}, viewportReadWait + ms(550) + limit},
		{&flow.HoldOnStep{BaseStep: flow.BaseStep{StepType: flow.StepHoldOn}, Selector: flow.Selector{Point: "50%,50%"}}, viewportReadWait + ms(flow.DefaultHoldMs) + limit},
		{&flow.HoldOnStep{BaseStep: flow.BaseStep{StepType: flow.StepHoldOn}, Selector: flow.Selector{Point: "50%,50%"}, DurationMs: 1500}, viewportReadWait + ms(1500) + limit},
		{&flow.DragPathStep{BaseStep: flow.BaseStep{StepType: flow.StepDragPath}, HoldDuration: 200}, viewportReadWait + ms(1200) + limit},
		{&flow.HoverOnStep{BaseStep: flow.BaseStep{StepType: flow.StepHoverOn, TimeoutMs: 100}, Selector: flow.Selector{Text: "x"}, DurationMs: 700}, viewportReadWait + ms(800) + limit},
		{&flow.DragAndDropStep{BaseStep: flow.BaseStep{StepType: flow.StepDragAndDrop, TimeoutMs: 100}, From: flow.Selector{Text: "a"}, To: flow.Selector{Text: "b"}, Duration: 1000}, viewportReadWait + ms(1200) + limit},
		{&flow.JavascriptDialogStep{BaseStep: flow.BaseStep{StepType: flow.StepJavascriptDialog, TimeoutMs: 2500}}, ms(2500) + limit},
		{&flow.WaitUntilStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitUntil}}, viewportReadWait + ms(defaultWaitUntilMs) + limit},
		{&flow.WaitUntilStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitUntil, TimeoutMs: 1000}}, viewportReadWait + ms(1000) + limit},
		{&flow.WaitForDownloadStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForDownload}}, ms(defaultWaitForDownloadMs) + limit},
		{&flow.WaitForRequestStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForRequest}}, ms(defaultWaitForRequestMs) + limit},
		{&flow.WaitForAnimationToEndStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForAnimationToEnd}}, viewportReadWait + ms(defaultAnimationTimeoutMs) + limit},
		{&flow.AssertConditionStep{Condition: flow.Condition{Visible: &flow.Selector{Text: "x"}, Timeout: 900}}, viewportReadWait + ms(defaultFindTimeoutMs+900) + limit},
		{&flow.BackStep{BaseStep: flow.BaseStep{StepType: flow.StepBack}}, 2*leaveReadWait + viewportReadWait + ms(pageReadyWaitMs) + limit},
		{&flow.OpenTabStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenTab}}, ms(pageReadyWaitMs) + limit},
		{&flow.SetCookiesStep{BaseStep: flow.BaseStep{StepType: flow.StepSetCookies}}, limit},
		// What following the page's viewport adds, by the way each step does
		// it (viewportFollow).
		{&flow.SwitchTabStep{}, leaveReadWait + limit},
		{&flow.CloseTabStep{}, leaveReadWait + limit},
		{&flow.StopAppStep{}, 2*leaveReadWait + viewportReadWait + limit},
		{&flow.SetOrientationStep{Orientation: "LANDSCAPE"}, 2*viewportReadWait + limit},
		{&flow.TakeScreenshotStep{}, 2*viewportReadWait + limit},
		{&flow.AssertScreenshotStep{}, 2*viewportReadWait + limit},
		{&flow.SetDarkModeStep{}, viewportReadWait + limit},
		{&flow.PressKeyStep{BaseStep: flow.BaseStep{StepType: flow.StepPressKey, TimeoutMs: 250}}, viewportReadWait + ms(250) + limit},
	} {
		if got := d.stallAfter(tc.step); got != tc.want {
			t.Errorf("%T %s: stallAfter %s, want %s", tc.step, tc.step.Describe(), got, tc.want)
		}
	}
	// With DevTools to serve, a tab's settings may be on their way back to it.
	served := &Driver{findTimeoutMs: defaultFindTimeoutMs, config: d.config, devtools: &devtoolsEndpoint{}}
	for _, step := range []flow.Step{&flow.SwitchTabStep{}, &flow.CloseTabStep{}, &flow.OpenTabStep{}, &flow.SetDeviceEmulationStep{},
		&flow.ResetDeviceEmulationStep{}, &flow.SetDarkModeStep{}, &flow.GrantPermissionsStep{}} {
		if got := served.stallAfter(step) - d.stallAfter(step); got != recordCallWait {
			t.Errorf("%T: %s more beside DevTools, want %s", step, got, recordCallWait)
		}
	}
	if (&Driver{}).stallLimit() != defaultStallTimeout {
		t.Error("a zero StallTimeout is not 60 s")
	}
	if baseStep(nil) != nil {
		t.Error("baseStep(nil)")
	}
}

// stopRecording's encode has no stall limit.
func TestStall_StopRecordingEncodeIsNotAStall(t *testing.T) {
	oldLook, oldEncode := lookPath, encode
	lookPath = func(string) (string, error) { return "/bin/sh", nil }
	encode = func(_, _, dest string, _, _ int) error {
		time.Sleep(time.Second)
		return os.WriteFile(dest, []byte("mp4"), 0o600)
	}
	t.Cleanup(func() { lookPath, encode = oldLook, oldEncode })
	d := &Driver{viewportW: 50, viewportH: 50, config: Config{StallTimeout: 300 * time.Millisecond},
		frames: &fakeFrames{frames: [][]byte{testJPEG(t, 50, 50, 0)}}}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	stats, err := d.StopFrameRecording(t.TempDir() + "/r.mp4")
	if err != nil || stats.Frames != 1 {
		t.Fatalf("stopRecording with a 1 s encode under a 300 ms limit: %+v %v", stats, err)
	}
}

// A browser script that names no timeout runs past the stall limit, as it
// did before the watchdog; one with a timeout stalls past that timeout plus
// the limit.
func TestStall_ScriptRunTimeIsTheScripts(t *testing.T) {
	ts := stallServer(t)
	d := stallDriver(t, ts.URL+"/plain", Config{})
	wait := `await new Promise(r => setTimeout(r, 1200)); return 'done'`
	eval := &flow.EvalBrowserScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepEvalBrowserScript}, Script: wait}
	if r := d.Execute(eval); !r.Success || r.Data != "done" || r.Evidence != nil {
		t.Fatalf("evalBrowserScript awaiting 1.2 s under a 300 ms limit: %+v", r)
	}
	file := t.TempDir() + "/wait.js"
	if err := os.WriteFile(file, []byte(wait), 0o600); err != nil {
		t.Fatal(err)
	}
	run := &flow.RunBrowserScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepRunBrowserScript}, File: file}
	if r := d.Execute(run); !r.Success || r.Data != "done" {
		t.Fatalf("runBrowserScript awaiting 1.2 s under a 300 ms limit: %+v", r)
	}
	bounded := &flow.EvalBrowserScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepEvalBrowserScript, TimeoutMs: 200}, Script: wait}
	if got, want := d.stallAfter(bounded), 700*time.Millisecond; got != want { // 200 ms of it for the page's size
		t.Errorf("a script's timeout: stallAfter %s, want %s", got, want)
	}
	start := time.Now()
	r := d.Execute(bounded)
	if se := stallOf(r); se == nil || time.Since(start) > time.Second {
		t.Fatalf("a script with a 200 ms timeout: %+v after %s", r, time.Since(start))
	}
	// An unbounded script still waits for a stuck step only up to the stall
	// limit, then runs once the stuck one has returned.
	if se := stallOf(d.Execute(eval)); se == nil || se.Behind != "evalBrowserScript" {
		t.Fatalf("the script behind a stuck one: %+v", se)
	}
	time.Sleep(time.Second)
	if r := d.Execute(eval); !r.Success || r.Data != "done" {
		t.Fatalf("the script after the stuck one returned: %+v", r)
	}
	if ownRunTime(tapText("x", 0)) || ownRunTime(bounded) || !ownRunTime(eval) || !ownRunTime(run) {
		t.Error("ownRunTime")
	}
}

// A run-out wait whose capture fails keeps its own error and records the
// capture's in Err; a watched step that panics panics in the caller.
func TestStall_CaptureFailureKeepsTheCommandsError(t *testing.T) {
	oldList, oldScreens, oldTree := listHostWindows, captureScreens, processTree
	listHostWindows = func(context.Context) (*hostWindows, error) { return nil, errors.New("no helper") }
	captureScreens = func(context.Context, int) ([][]byte, error) { return nil, errors.New("no screen") }
	processTree = func(context.Context, int) map[int]bool { return nil }
	t.Cleanup(func() { listHostWindows, captureScreens, processTree = oldList, oldScreens, oldTree })

	d := &Driver{config: Config{StallTimeout: time.Second}}
	own := fmt.Errorf("wait: %w", context.DeadlineExceeded)
	r := d.watch(tapText("x", 10), func() *core.CommandResult { return errorResult(own, "Element is not visible") })
	if r.Error != own || r.Message != "Element is not visible" || r.Evidence == nil ||
		!strings.Contains(r.Evidence.Err, "no helper") || !strings.Contains(r.Evidence.Err, "no screen") {
		t.Fatalf("%+v %+v", r, r.Evidence)
	}
	if r.Evidence.Window.State != core.WindowHeadless || r.Evidence.Window.Note == "" || r.Evidence.Stalled {
		t.Errorf("window %+v stalled %v", r.Evidence.Window, r.Evidence.Stalled)
	}
	if got := capturedClause(r.Evidence); !strings.HasPrefix(got, "the window state was captured; the screen was not") {
		t.Errorf("clause %q", got)
	}
	if got := capturedClause(&core.StallEvidence{Screens: [][]byte{{1}}, Err: "x"}); got != "the screen and window state were captured in part: x" {
		t.Errorf("clause %q", got)
	}

	defer func() {
		if p := recover(); p != "boom" {
			t.Errorf("panic %v", p)
		}
	}()
	d.watch(tapText("x", 10), func() *core.CommandResult { panic("boom") })
}

func TestRanOut(t *testing.T) {
	notFound := &elementNotFoundError{fmt.Errorf("element 'x' not found within 1s: %w", context.DeadlineExceeded)}
	for _, tc := range []struct {
		r    *core.CommandResult
		want bool
	}{
		{nil, false},
		{successResult("ok", nil), false},
		{errorResult(errors.New("plain"), ""), false},
		{errorResult(fmt.Errorf("eval: %w", context.DeadlineExceeded), ""), true},
		{errorResult(notFound, ""), false},
		{errorResult(fmt.Errorf("element not found: %w", notFound), ""), false},
	} {
		if got := ranOut(tc.r); got != tc.want {
			t.Errorf("ranOut(%+v) = %v", tc.r, got)
		}
	}
	if notFound.Unwrap() == nil || !strings.Contains(notFound.Error(), "not found") {
		t.Error("elementNotFoundError")
	}
}

func TestCloseBoundedKillsPastTheBound(t *testing.T) {
	block := make(chan struct{})
	defer close(block)
	err, timedOut := closeBounded(func() error { <-block; return nil }, 50*time.Millisecond)
	if !timedOut || err == nil {
		t.Fatalf("%v %v", err, timedOut)
	}
	// Only Close knows whether it kills the browser (5.harness-review.4).
	if strings.Contains(err.Error(), "killed") {
		t.Errorf("closeBounded claims a kill: %v", err)
	}
	if err, timedOut := closeBounded(func() error { return nil }, time.Second); err != nil || timedOut {
		t.Fatalf("%v %v", err, timedOut)
	}
	// A caller's profile is still killed when Close had to give up.
	callers := &fakeLauncher{dir: profileDir(t)}
	d := &Driver{stopCh: make(chan struct{}), launcher: callers}
	d.stall.stuck = &stuckStep{name: "tapOn", done: make(chan struct{})}
	_ = d.Close()
	if len(callers.calls) != 1 || callers.calls[0] != "kill" {
		t.Errorf("calls %v", callers.calls)
	}
	if _, err := os.Stat(callers.dir); err != nil {
		t.Error("a caller's profile was removed")
	}
}

func TestDescendants(t *testing.T) {
	ps := "  1 0\n 100 1\n 101 100\n 102 101\n 200 1\n junk\n 103 100\n"
	got := descendants(100, ps)
	for _, pid := range []int{100, 101, 102, 103} {
		if !got[pid] {
			t.Errorf("missing %d", pid)
		}
	}
	if got[1] || got[200] || len(got) != 4 {
		t.Errorf("%v", got)
	}
	if len(descendants(0, ps)) != 0 {
		t.Error("root 0")
	}
}

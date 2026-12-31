package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// A desktop-browser command that times out leaves evidence behind.
//
// Execute (and every other step the driver runs) goes through watch: the
// step runs on a goroutine and is waited for up to stallAfter(step), the
// step's own waits (stepWait) plus Config.StallTimeout. A step that has
// not returned by then is a stall: watch answers at once with a
// *core.StallError and leaves the step to finish, keeping it as d.stuck.
// The next step waits for it, up to its own stall limit, so the page is
// never used by two steps at once; Screenshot and Hierarchy refuse at once
// while it is stuck, and Close skips everything that goes through the page.
// A browser script that names no timeout has no stall limit (ownRunTime):
// it runs for as long as the script takes, as stopRecording's encode does, or
// until the tab crashes (crash.go).
// A script's timeout is its stall allowance.
//
// A stall, and in a headed browser a step whose own bounded wait ran out
// (an error that is context.DeadlineExceeded and not the finder's
// not-found), carry core.StallEvidence: one PNG of the whole screen per display and the
// browser window's state (visible, covered, minimized, hidden, headless),
// from CDP's Browser.getWindowForTarget on the browser's own connection
// and, on macOS, the MaestroDWindows helper's window list
// (window_darwin.go). Neither goes through the stuck page. A run-out wait
// returned, so the page is free: its evidence is not Stalled and the
// executor keeps the ordinary after-screenshot and hierarchy beside it.
// Headless, such a wait gets no evidence, which would hold only "headless".
// The capture runs only while the executor will keep it
// (SetStallEvidence): with it off, a run-out wait gets no evidence and a
// stall only an empty Stalled one, which still keeps the executor off the
// stuck page.
//
// The capture asks CDP for the window of the page the step ran on, by the
// target id watch took before the step started (stuckStep.target for a
// step left stuck): the stuck step's goroutine may still assign d.page, so
// a capture never reads it while a step is stuck.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"reflect"
	"runtime/debug"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/proto"
)

// defaultStallTimeout is the stall limit past a step's own waits when
// Config.StallTimeout is zero.
const defaultStallTimeout = 60 * time.Second

// stallCaptureTimeout bounds a stall's capture of the screen and window.
var stallCaptureTimeout = 10 * time.Second

// closeBrowserWait bounds Close's Browser.close before it kills Chrome.
var closeBrowserWait = 10 * time.Second

// Waits the driver runs for a step that names none.
const (
	defaultWaitUntilMs        = 30000 // waitUntil
	defaultWaitForDownloadMs  = 30000 // waitForDownload
	defaultWaitForRequestMs   = 30000 // waitForRequest
	defaultAnimationTimeoutMs = 15000 // waitForAnimationToEnd
	// pageReadyWaitMs is waitForPageReady's bounded waits after a
	// navigation: the DOM settling (5 s) and the network going idle (5 s).
	pageReadyWaitMs = 10000
)

// stuckStep is a step the watchdog gave up waiting for; done closes when
// it returns.
type stuckStep struct {
	name   string
	target proto.TargetTargetID // the page it ran on, "" when none
	done   chan struct{}
}

// stallGuard is the driver's watchdog state. noEvidence turns the capture
// off (SetStallEvidence).
type stallGuard struct {
	mu         sync.Mutex
	stuck      *stuckStep
	did        string // what the running step has already done, for its stall's error
	noEvidence atomic.Bool
}

// setDid notes what the running step has done that a caller must know of if
// the step stalls now.
func (g *stallGuard) setDid(what string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.did = what
}

// SetStallEvidence implements core.StallEvidenceSwitch.
func (d *Driver) SetStallEvidence(keep bool) (previous bool) {
	return !d.stall.noEvidence.Swap(!keep)
}

// pageTarget is the current page's target id, "" when there is none. Only
// a goroutine no stuck step runs beside may call it.
func (d *Driver) pageTarget() proto.TargetTargetID {
	if d.page == nil {
		return ""
	}
	return d.page.TargetID
}

// stallLimit is the time past a step's own waits after which it stalls.
func (d *Driver) stallLimit() time.Duration {
	if d.config.StallTimeout > 0 {
		return d.config.StallTimeout
	}
	return defaultStallTimeout
}

// stallAfter is how long watch waits for step: its own waits, the time
// following the page's viewport may take (viewport.go) and the stall limit.
func (d *Driver) stallAfter(step flow.Step) time.Duration {
	return d.stepWait(step) + followWait(step) + d.stallLimit()
}

// stepWait is the sum of the waits the driver runs for step on purpose,
// each as the driver computes it, defaults included: an element's find
// (calculateTimeout), a duration, a hold, a settle timeout, a condition's
// timeout, a navigation's page-ready waits, and the default of a wait step
// that names no timeout.
func (d *Driver) stepWait(step flow.Step) time.Duration {
	ms := 0
	timeout := 0
	if b := baseStep(step); b != nil {
		timeout = b.TimeoutMs
	}
	switch s := step.(type) {
	case *flow.WaitUntilStep:
		return msDuration(orDefault(timeout, defaultWaitUntilMs))
	case *flow.WaitForDownloadStep:
		return msDuration(orDefault(timeout, defaultWaitForDownloadMs))
	case *flow.WaitForRequestStep:
		return msDuration(orDefault(timeout, defaultWaitForRequestMs))
	case *flow.WaitForResponseStep:
		return msDuration(s.EffectiveTimeoutMs())
	case *flow.WaitForNetworkIdleStep:
		return msDuration(s.EffectiveTimeoutMs())
	case *flow.WaitForAnimationToEndStep:
		return msDuration(orDefault(timeout, defaultAnimationTimeoutMs))
	case *flow.SwitchFrameStep:
		if s.Top {
			return 0
		}
		wait := d.calculateTimeout(s.IsOptional(), timeout) + frameSwapWait
		if d.recorder.hasInitScripts() {
			wait += maxLoadWait
		}
		return wait
	case *flow.JavascriptDialogStep:
		return msDuration(s.EffectiveTimeoutMs())
	case *flow.AddInitScriptStep, *flow.RemoveInitScriptStep:
		return initScriptLimit(timeout) + maxLoadWait // initscript.go
	case *flow.HoldOnStep:
		ms += s.EffectiveDurationMs() - s.DurationMs // the default hold; the field is summed below
	case *flow.DragPathStep:
		ms += s.EffectiveDurationMs() - s.DurationMs
	case *flow.OpenTabStep:
		ms += pageReadyWaitMs
		if d.recorder.hasInitScripts() {
			ms += int((2*recordCallWait + maxLoadWait) / time.Millisecond) // networkRecorder.ready
		}
	}
	if isHoldingNavigation(step) {
		ms += pageReadyWaitMs
	}
	switch step.(type) {
	case *flow.SetDeviceEmulationStep, *flow.ResetDeviceEmulationStep, *flow.OpenTabStep, *flow.SwitchTabStep, *flow.CloseTabStep:
		if d.emulation.emulating() {
			ms += int(otherTabWait / time.Millisecond) // the other tabs' clears (emulation.go)
		}
		ms += int(d.sendLockWait() / time.Millisecond)
	case *flow.SetDarkModeStep, *flow.GrantPermissionsStep:
		ms += int(d.sendLockWait() / time.Millisecond)
	}
	finds, fields := waitFields(reflect.ValueOf(step))
	for _, optional := range finds {
		ms += int(d.calculateTimeout(optional, timeout) / time.Millisecond)
	}
	if len(finds) == 0 {
		ms += timeout
	}
	return msDuration(ms + fields)
}

// sendLockWait is how long a step that changes a tab's emulation may wait for
// the tabs' send locks: resendTab has them for up to recordCallWait once a
// DevTools frontend has gone, on every tab at the same time. A driver without
// the endpoint resends nothing.
func (d *Driver) sendLockWait() time.Duration {
	if d.devtools == nil {
		return 0
	}
	return recordCallWait
}

// waitFieldTags are the YAML names of the millisecond fields a step waits
// on.
var waitFieldTags = map[string]bool{"duration": true, "holdDuration": true, "waitToSettleTimeoutMs": true, "delay": true}

// waitFields walks a step's struct: one entry in finds per non-empty
// selector it holds (whether that selector is optional), and the sum of its
// millisecond wait fields, a condition's timeout included.
func waitFields(v reflect.Value) (finds []bool, ms int) {
	for v.Kind() == reflect.Pointer || v.Kind() == reflect.Interface {
		if v.IsNil() {
			return nil, 0
		}
		v = v.Elem()
	}
	if v.Kind() != reflect.Struct {
		return nil, 0
	}
	if sel, ok := v.Interface().(flow.Selector); ok {
		if sel.IsEmpty() {
			return nil, 0
		}
		return []bool{isOptional(sel.Optional)}, 0
	}
	_, isCondition := v.Interface().(flow.Condition)
	t := v.Type()
	for i := 0; i < t.NumField(); i++ {
		f := t.Field(i)
		if !f.IsExported() || f.Type == reflect.TypeOf(flow.BaseStep{}) {
			continue
		}
		tag := strings.Split(f.Tag.Get("yaml"), ",")[0]
		switch fv := v.Field(i); fv.Kind() {
		case reflect.Int:
			if waitFieldTags[tag] || (isCondition && tag == "timeout") {
				ms += max(0, int(fv.Int()))
			}
		case reflect.Struct, reflect.Pointer:
			fs, m := waitFields(fv)
			finds = append(finds, fs...)
			ms += m
		}
	}
	return finds, ms
}

// baseStep is step's BaseStep, if it has one.
func baseStep(step flow.Step) *flow.BaseStep {
	v := reflect.ValueOf(step)
	if v.Kind() != reflect.Pointer || v.IsNil() || v.Elem().Kind() != reflect.Struct {
		return nil
	}
	f := v.Elem().FieldByName("BaseStep")
	if !f.IsValid() || f.Type() != reflect.TypeOf(flow.BaseStep{}) {
		return nil
	}
	b := f.Addr().Interface().(*flow.BaseStep)
	return b
}

func orDefault(ms, def int) int {
	if ms > 0 {
		return ms
	}
	return def
}

func msDuration(ms int) time.Duration { return time.Duration(ms) * time.Millisecond }

// stuckName is the step left stuck, or "" when none is (clearing one that
// has since returned).
func (d *Driver) stuckName() string {
	g := &d.stall
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.stuck == nil {
		return ""
	}
	select {
	case <-g.stuck.done:
		g.stuck = nil
		return ""
	default:
		return g.stuck.name
	}
}

// waitStuck waits up to limit for a stuck step to return. It answers the
// stuck step and false when it is still stuck.
func (d *Driver) waitStuck(limit time.Duration) (*stuckStep, bool) {
	g := &d.stall
	g.mu.Lock()
	s := g.stuck
	g.mu.Unlock()
	if s == nil {
		return nil, true
	}
	timer := time.NewTimer(limit)
	defer timer.Stop()
	select {
	case <-s.done:
		g.mu.Lock()
		if g.stuck == s {
			g.stuck = nil
		}
		g.mu.Unlock()
		return nil, true
	case <-timer.C:
		return s, false
	}
}

// stepOutcome is what a watched step's goroutine hands back.
type stepOutcome struct {
	result *core.CommandResult
	panic  any
}

// watch runs a step under the watchdog (see the file comment).
func (d *Driver) watch(step flow.Step, run func() *core.CommandResult) *core.CommandResult {
	name := string(step.Type())
	unbounded := ownRunTime(step)
	limit := d.stallAfter(step)
	if unbounded {
		limit = d.stallLimit() // only the wait for a stuck step
	}
	start := time.Now()
	if behind, ok := d.waitStuck(limit); !ok {
		return d.stallResult(&core.StallError{Step: name, Elapsed: time.Since(start), Behind: behind.name}, behind.target)
	}
	d.stepsRunning.Add(1) // until it returns, given up on or not (followForViewer)
	if unbounded {
		defer d.stepsRunning.Add(-1)
		r := run()
		if d.keepRunOut(r) {
			r.Evidence = d.captureEvidence(d.pageTarget())
		}
		return r
	}
	// No step runs beside this one now: its page is read before it starts.
	target := d.pageTarget()
	d.stall.setDid("")
	ch := make(chan stepOutcome, 1)
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer d.stepsRunning.Add(-1)
		var o stepOutcome
		func() {
			defer func() {
				if p := recover(); p != nil {
					o.panic = p
					log.Printf("[browser] %s panicked: %v\n%s", name, p, debug.Stack())
				}
			}()
			o.result = run()
		}()
		ch <- o
	}()
	timer := time.NewTimer(limit)
	defer timer.Stop()
	finish := func(o stepOutcome) *core.CommandResult {
		if o.panic != nil {
			panic(o.panic)
		}
		// The step has returned (its result came over ch), so its page,
		// the one it may have switched to, is read safely.
		if d.keepRunOut(o.result) {
			o.result.Evidence = d.captureEvidence(d.pageTarget())
		}
		return o.result
	}
	select {
	case o := <-ch:
		return finish(o)
	case <-timer.C:
		// A step that answered just as the timer fired is not a stall:
		// select picks at random between two ready cases.
		select {
		case o := <-ch:
			return finish(o)
		default:
		}
		d.stall.mu.Lock()
		d.stall.stuck = &stuckStep{name: name, target: target, done: done}
		did := d.stall.did
		d.stall.mu.Unlock()
		log.Printf("[browser] %s stalled: no answer after %s (its waits plus the %s stall limit)", name, limit, d.stallLimit())
		return d.stallResult(&core.StallError{Step: name, Elapsed: time.Since(start), Did: did}, target)
	}
}

// ownRunTime reports whether step runs for as long as it takes, with no
// stall limit: a browser script (evalBrowserScript, runBrowserScript) that
// names no timeout. Its page.Eval awaits the script's own promise, so its
// run time is the script's, not the driver's. Given a timeout, the script is
// watched like any step: it stalls past that timeout plus the stall limit.
// Unwatched, it still waits for a stuck step first, so the page is never
// used by two steps at once.
func ownRunTime(step flow.Step) bool {
	switch step.(type) {
	case *flow.EvalBrowserScriptStep, *flow.RunBrowserScriptStep:
		b := baseStep(step)
		return b == nil || b.TimeoutMs <= 0
	}
	return false
}

// guardStuck runs a step that does not touch the page (stopRecording's
// encode) once a stuck step has returned, waiting for it up to the stall
// limit; past that it answers a stall.
func (d *Driver) guardStuck(name string) error {
	start := time.Now()
	if behind, ok := d.waitStuck(d.stallLimit()); !ok {
		return &core.StallError{Step: name, Elapsed: time.Since(start), Behind: behind.name}
	}
	return nil
}

// stalledRead is the error of a read (screenshot, hierarchy, a screenshot
// mask's LocateElement or ScreenshotSize) asked for while a step is stuck, or
// on a tab that crashed, which answers none; else nil.
func (d *Driver) stalledRead(what string) error {
	if name := d.stuckName(); name != "" {
		return &core.StallError{Step: what, Behind: name, Pending: true}
	}
	if d.page != nil && d.netlog.crashes(d.page.TargetID).crashed {
		return fmt.Errorf("%s: %w", what, errTabCrashed)
	}
	return nil
}

// stallResult is the failed result of the stall err, with its evidence: the
// capture of target's window and the screen, or, with the capture off, an
// empty Stalled one.
func (d *Driver) stallResult(err *core.StallError, target proto.TargetTargetID) *core.CommandResult {
	ev := &core.StallEvidence{}
	if !d.stall.noEvidence.Load() {
		ev = d.captureEvidence(target)
		err.Captured = capturedClause(ev)
	}
	ev.Stalled = true
	return &core.CommandResult{Success: false, Error: err, Message: err.Error(), Evidence: ev}
}

// capturedClause says what a stall's capture got, for its error.
func capturedClause(ev *core.StallEvidence) string {
	switch {
	case ev.Err == "":
		return "the screen and window state were captured"
	case len(ev.Screens) > 0:
		return "the screen and window state were captured in part: " + ev.Err
	}
	return "the window state was captured; the screen was not: " + ev.Err
}

// ranOut reports whether r failed because one of the step's bounded waits
// ran out (context.DeadlineExceeded), not because the finder found no
// element.
func ranOut(r *core.CommandResult) bool {
	if r == nil || r.Success || r.Error == nil {
		return false
	}
	var notFound *elementNotFoundError
	return errors.Is(r.Error, context.DeadlineExceeded) && !errors.As(r.Error, &notFound)
}

// keepRunOut reports whether r, a returned step's result, gets run-out
// evidence: its own bounded wait ran out, in a headed browser, with the
// capture on.
func (d *Driver) keepRunOut(r *core.CommandResult) bool {
	return !d.config.Headless && !d.stall.noEvidence.Load() && ranOut(r)
}

// captureEvidence runs captureStall on target bounded by
// stallCaptureTimeout.
func (d *Driver) captureEvidence(target proto.TargetTargetID) *core.StallEvidence {
	ctx, cancel := context.WithTimeout(context.Background(), stallCaptureTimeout)
	defer cancel()
	ev, err := d.captureStall(ctx, target)
	if err != nil && ev.Err == "" {
		ev.Err = err.Error()
	}
	return ev
}

// CaptureStall implements core.StallCapturer: the whole screen, one PNG per
// display, and the browser window's state. It never goes through the page
// target, which may be stuck. Its error is what it could not capture, also
// kept in the evidence's Err. While a step is stuck it looks up that step's
// page, without reading d.page.
func (d *Driver) CaptureStall(ctx context.Context) (*core.StallEvidence, error) {
	g := &d.stall
	g.mu.Lock()
	s := g.stuck
	g.mu.Unlock()
	if s != nil {
		select {
		case <-s.done:
		default:
			return d.captureStall(ctx, s.target)
		}
	}
	return d.captureStall(ctx, d.pageTarget())
}

// captureStall is CaptureStall for the page whose target id is target ("":
// none).
func (d *Driver) captureStall(ctx context.Context, target proto.TargetTargetID) (*core.StallEvidence, error) {
	ev := &core.StallEvidence{}
	var errs []string
	var win *proto.BrowserGetWindowForTargetResult
	if !d.config.Headless && d.browser != nil && target != "" {
		res, err := proto.BrowserGetWindowForTarget{TargetID: target}.Call(d.browser.Context(ctx))
		if err != nil {
			errs = append(errs, "the browser's window: "+err.Error())
		} else {
			win = res
		}
	}
	var host *hostWindows
	if !d.config.Headless {
		h, err := listHostWindows(ctx)
		if err != nil {
			errs = append(errs, "the window list: "+err.Error())
		}
		host = h
	}
	var pids map[int]bool
	if host != nil {
		pids = processTree(ctx, d.chromePID())
	}
	ev.Window = classifyWindow(d.config.Headless, win, host, pids)
	if !d.config.Headless {
		n := 1
		if host != nil && host.Displays > 1 {
			n = host.Displays
		}
		screens, err := captureScreens(ctx, n)
		if err != nil {
			errs = append(errs, "the screen: "+err.Error())
		}
		ev.Screens = screens
	}
	if len(errs) > 0 {
		ev.Err = strings.Join(errs, "; ")
		return ev, errors.New(ev.Err)
	}
	return ev, nil
}

// chromePID is the launched browser's process id, 0 when unknown.
func (d *Driver) chromePID() int {
	if p, ok := d.launcher.(interface{ PID() int }); ok {
		return p.PID()
	}
	return 0
}

// hostWindows is MaestroDWindows's answer: the windows on screen front to
// back, the active displays, whether the screen is locked, and the Screen
// Recording preflight.
type hostWindows struct {
	ScreenRecording string       `json:"screenRecording"`
	Displays        int          `json:"displays"`
	ScreenLocked    bool         `json:"screenLocked"`
	Windows         []hostWindow `json:"windows"`
}

// hostWindow is one window on screen.
type hostWindow struct {
	PID      int     `json:"pid"`
	Owner    string  `json:"owner"`
	Layer    int     `json:"layer"`
	X        float64 `json:"x"`
	Y        float64 `json:"y"`
	W        float64 `json:"w"`
	H        float64 `json:"h"`
	OnScreen bool    `json:"onScreen"`
	Alpha    float64 `json:"alpha"`
}

// dockLayer is the Dock's window layer. Windows at it and above are system
// chrome that never hides an app's window: the Dock and Notification Center
// keep full-screen, mostly transparent windows there (layers 20 and 21), the
// menu bar and its status items sit at 24 and 25. Only windows below it
// cover the browser: normal (0), floating (3), modal panel (8) and utility
// (19) windows.
const dockLayer = 20

// nonCoveringOwners are system processes whose windows sit over the
// screen without hiding an app's window.
var nonCoveringOwners = map[string]bool{"Dock": true, "Window Server": true}

// boundsSlack is how far, in points, the window list's bounds of the
// browser's window may differ from CDP's.
const boundsSlack = 4

// classifyWindow tells the browser window's state from CDP's window (win)
// and the window list (host, nil where there is none), with pids the
// launched browser's process tree.
func classifyWindow(headless bool, win *proto.BrowserGetWindowForTargetResult, host *hostWindows, pids map[int]bool) core.BrowserWindowState {
	var st core.BrowserWindowState
	if host != nil {
		st.ScreenRecording, st.ScreenLocked, st.Displays = host.ScreenRecording, host.ScreenLocked, host.Displays
	}
	if headless || win == nil {
		st.State = core.WindowHeadless
		if !headless {
			st.Note = "the browser reported no window"
		}
		return st
	}
	b := win.Bounds
	st.WindowID = int(win.WindowID)
	if b != nil {
		st.CDPState = string(b.WindowState)
		if b.Left != nil && b.Top != nil && b.Width != nil && b.Height != nil {
			st.Bounds = &core.WindowBounds{X: *b.Left, Y: *b.Top, Width: *b.Width, Height: *b.Height}
		}
	}
	if b != nil && b.WindowState == proto.BrowserWindowStateMinimized {
		st.State = core.WindowMinimized
		return st
	}
	if host == nil {
		st.State = core.WindowVisible
		st.Note = "no window list on this platform: the state is CDP's alone"
		return st
	}
	if host.ScreenLocked {
		// The lock screen is in front of every window; nothing of the
		// browser shows.
		st.State = core.WindowHidden
		st.Note = "the screen is locked"
		return st
	}
	idx := browserWindow(host.Windows, pids, st.Bounds)
	if idx < 0 {
		st.State = core.WindowHidden
		st.Note = "the browser's window is not on screen (another Space, the app hidden)"
		return st
	}
	me := host.Windows[idx]
	var over []rect
	for _, w := range host.Windows[:idx] {
		if pids[w.PID] || nonCoveringOwners[w.Owner] || w.Layer < 0 || w.Layer >= dockLayer {
			continue
		}
		if w.Alpha <= 0 || w.W <= 0 || w.H <= 0 {
			continue
		}
		r, ok := intersect(rectOf(me), rectOf(w))
		if !ok {
			continue
		}
		over = append(over, r)
		if !slices.Contains(st.CoveredBy, w.Owner) {
			st.CoveredBy = append(st.CoveredBy, w.Owner)
		}
	}
	if len(over) == 0 {
		st.State = core.WindowVisible
		return st
	}
	st.State = core.WindowCovered
	st.CoveredFraction = math.Round(unionArea(over)/(me.W*me.H)*100) / 100
	return st
}

// browserWindow is the index of the browser's window in ws: the frontmost
// layer-0 window of its process tree whose bounds match CDP's, else the
// frontmost layer-0 window of its process tree; -1 when there is none.
func browserWindow(ws []hostWindow, pids map[int]bool, b *core.WindowBounds) int {
	first := -1
	for i, w := range ws {
		if w.Layer != 0 || !pids[w.PID] {
			continue
		}
		if b != nil && near(w.X, b.X) && near(w.Y, b.Y) && near(w.W, b.Width) && near(w.H, b.Height) {
			return i
		}
		if first < 0 {
			first = i
		}
	}
	return first
}

func near(a float64, b int) bool { return math.Abs(a-float64(b)) <= boundsSlack }

// rect is an axis-aligned rectangle, x0 < x1 and y0 < y1.
type rect struct{ x0, y0, x1, y1 float64 }

func rectOf(w hostWindow) rect { return rect{w.X, w.Y, w.X + w.W, w.Y + w.H} }

func intersect(a, b rect) (rect, bool) {
	r := rect{math.Max(a.x0, b.x0), math.Max(a.y0, b.y0), math.Min(a.x1, b.x1), math.Min(a.y1, b.y1)}
	return r, r.x0 < r.x1 && r.y0 < r.y1
}

// unionArea is the area the rectangles cover together, overlaps counted
// once: the grid their edges make, each cell inside one of them counted.
func unionArea(rs []rect) float64 {
	var xs, ys []float64
	for _, r := range rs {
		xs = append(xs, r.x0, r.x1)
		ys = append(ys, r.y0, r.y1)
	}
	sort.Float64s(xs)
	sort.Float64s(ys)
	var area float64
	for i := 0; i+1 < len(xs); i++ {
		for j := 0; j+1 < len(ys); j++ {
			cx, cy := (xs[i]+xs[i+1])/2, (ys[j]+ys[j+1])/2
			for _, r := range rs {
				if cx > r.x0 && cx < r.x1 && cy > r.y0 && cy < r.y1 {
					area += (xs[i+1] - xs[i]) * (ys[j+1] - ys[j])
					break
				}
			}
		}
	}
	return area
}

// descendants is root and every process under it, from ps's "pid ppid"
// lines.
func descendants(root int, psOut string) map[int]bool {
	tree := map[int]bool{}
	if root <= 0 {
		return tree
	}
	tree[root] = true
	children := map[int][]int{}
	for _, line := range strings.Split(psOut, "\n") {
		f := strings.Fields(line)
		if len(f) != 2 {
			continue
		}
		pid, err1 := strconv.Atoi(f[0])
		ppid, err2 := strconv.Atoi(f[1])
		if err1 == nil && err2 == nil {
			children[ppid] = append(children[ppid], pid)
		}
	}
	queue := []int{root}
	for len(queue) > 0 {
		p := queue[0]
		queue = queue[1:]
		for _, c := range children[p] {
			if !tree[c] {
				tree[c] = true
				queue = append(queue, c)
			}
		}
	}
	return tree
}

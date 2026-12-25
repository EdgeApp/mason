package cdp

// maestro-d: following the page's viewport (viewport.go), on a fake browser
// that keeps device metrics as Chromium does.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

// fakeMetrics are device metrics in force on a fakeView.
type fakeMetrics struct {
	W      int     `json:"width"`
	H      int     `json:"height"`
	Ratio  float64 `json:"deviceScaleFactor"`
	Mobile bool    `json:"mobile"`
}

// fakeView is a browser with one page in a win window whose frame is frame:
// the last metrics win, clearing drops the page to its window's content
// size, and metrics equal to the last ones this session sent are skipped.
// The browser's view of the page has the size of the last metrics, of the
// last setVisibleSize or of the window's content; a page without metrics has
// the view's size, unless it is still, when it keeps the one it had first.
type fakeView struct {
	mu       sync.Mutex
	events   chan *rodcdp.Event
	win      pageSize
	frame    pageSize
	force    *fakeMetrics // in force, whoever set it
	last     *fakeMetrics // what this driver's session last sent
	seen     pageSize     // the view's size, zero for the window's content
	still    pageSize     // the size of a page that draws nothing, zero for one that draws
	nudged   int          // the setVisibleSize calls
	zoom     float64      // the browser's zoom, 0 for none
	display  float64      // the display's pixel ratio, 0 for 1
	calls    []string
	silent   bool          // the page does not answer a read
	refuse   error         // the answer to metrics
	stubborn bool          // metrics are taken and change nothing
	reads    chan struct{} // told of each read, when set
	contentH int
	lateW    int // metrics this wide make the page busy: no call is answered until free
	busy     bool
	pending  *fakeMetrics  // in force once the page is free
	page     []any         // the page's whole answer to a read, when set
	between  []fakeMetrics // shown one read each once metrics are cleared
	lost     int           // metrics this high are taken and never answered
	doc      int           // the document, counted
}

// load is a new document: it takes the metrics this session last sent, when
// no other client's are in force, and the browser's view stays as it is.
func (f *fakeView) load() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.doc++
	if f.force == nil {
		f.force = f.last
	}
}

// view is the size of the browser's view. mu is held.
func (f *fakeView) view() pageSize {
	if f.seen != (pageSize{}) {
		return f.seen
	}
	return pageSize{f.win.w - f.frame.w, f.win.h - f.frame.h}
}

// hold puts m in force, or none. mu is held.
func (f *fakeView) hold(m *fakeMetrics) {
	f.force, f.seen = m, pageSize{}
	if m != nil {
		f.seen = pageSize{m.W, m.H}
	}
}

func or1(n float64) float64 {
	if n == 0 {
		return 1
	}
	return n
}

func (f *fakeView) Event() <-chan *rodcdp.Event { return f.events }

func (f *fakeView) Call(ctx context.Context, _, method string, params interface{}) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	switch method {
	case "Page.createIsolatedWorld":
		return []byte(`{"executionContextId":7}`), nil
	case "Runtime.evaluate":
		raw, _ := json.Marshal(params)
		if !strings.Contains(string(raw), `"contextId":7`) {
			return nil, errors.New("the page was read in its own world")
		}
		answer := func(v any) ([]byte, error) {
			return json.Marshal(map[string]any{"result": map[string]any{"type": "object", "value": v}})
		}
		if strings.Contains(string(raw), "requestAnimationFrame") {
			return answer(f.still == pageSize{})
		}
		f.calls = append(f.calls, "read")
		if f.reads != nil {
			select {
			case f.reads <- struct{}{}:
			default:
			}
		}
		if f.silent {
			f.mu.Unlock()
			<-ctx.Done()
			f.mu.Lock()
			return nil, ctx.Err()
		}
		if f.page != nil {
			return answer(f.page)
		}
		size, ow, oh, ratio := f.view(), f.win.w, f.win.h, or1(f.display)
		if f.still != (pageSize{}) {
			size = f.still
		}
		m := f.force
		if m == nil && len(f.between) > 0 {
			m, f.between = &f.between[0], f.between[1:]
		}
		if m != nil {
			size = pageSize{m.W, m.H}
			if m.Ratio > 0 {
				ratio = m.Ratio
			}
			if m.Mobile {
				ow, oh = m.W, m.H
			}
		}
		w, h, z := size.w, size.h, or1(f.zoom)
		inner := func(n int) int { return int(float64(n) / z) }
		return answer([]any{w, h, ow, oh, ratio, float64(w) / z, float64(h) / z, z, 800, 600, "landscape-primary", 0, false, inner(w), inner(h), false, 1000 + f.doc})
	case "Emulation.setVisibleSize":
		raw, _ := json.Marshal(params)
		var m fakeMetrics
		if err := json.Unmarshal(raw, &m); err != nil {
			return nil, err
		}
		f.nudged++
		f.seen = pageSize{m.W, m.H}
	case "Input.synthesizeTapGesture":
		raw, _ := json.Marshal(params)
		var at struct {
			X, Y              float64
			GestureSourceType string
		}
		if err := json.Unmarshal(raw, &at); err != nil {
			return nil, err
		}
		if v := f.view(); at.X*or1(f.zoom) >= float64(v.w) || at.Y*or1(f.zoom) >= float64(v.h) {
			return nil, &rodcdp.Error{Code: -32602, Message: "Position out of bounds"}
		}
		if at.GestureSourceType != "none" {
			f.calls = append(f.calls, "tap")
			return []byte(`{}`), nil
		}
		return nil, &rodcdp.Error{Code: -32602, Message: "Unknown gestureSourceType"}
	case "Emulation.setDeviceMetricsOverride":
		raw, _ := json.Marshal(params)
		var m fakeMetrics
		if err := json.Unmarshal(raw, &m); err != nil {
			return nil, err
		}
		f.calls = append(f.calls, fmt.Sprintf("set %dx%d r%g m%t", m.W, m.H, m.Ratio, m.Mobile))
		if f.refuse != nil {
			return nil, f.refuse
		}
		if f.busy = f.busy || m.W == f.lateW; f.busy {
			f.pending = &m
			return f.unanswered(ctx)
		}
		if !f.stubborn && (f.last == nil || *f.last != m) {
			f.hold(&m)
		}
		f.last = &m
		if m.H == f.lost {
			return f.unanswered(ctx)
		}
	case "Emulation.clearDeviceMetricsOverride":
		f.calls = append(f.calls, "clear")
		if f.busy {
			f.pending = nil
			return f.unanswered(ctx)
		}
		f.last = nil
		f.hold(nil)
	case "Browser.getWindowForTarget":
		return json.Marshal(map[string]any{"windowId": 1, "bounds": map[string]any{"width": f.win.w, "height": f.win.h}})
	case "Page.getLayoutMetrics":
		return json.Marshal(map[string]any{
			"visualViewport":    map[string]any{"clientWidth": 390 * or1(f.zoom) * or1(f.display)},
			"cssVisualViewport": map[string]any{"clientWidth": 390, "zoom": or1(f.zoom)},
			"cssContentSize":    map[string]any{"width": 390, "height": max(f.contentH, 1)},
			"cssLayoutViewport": map[string]any{"clientWidth": 390, "clientHeight": 844},
		})
	}
	return []byte(`{}`), nil
}

// unanswered holds a call until its caller gives up. mu is held.
func (f *fakeView) unanswered(ctx context.Context) ([]byte, error) {
	f.mu.Unlock()
	<-ctx.Done()
	f.mu.Lock()
	return nil, ctx.Err()
}

// free ends lateW's busy page: the page takes what it was sent meanwhile.
func (f *fakeView) free() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.lateW, f.busy = 0, false
	f.hold(f.pending)
	f.last = f.pending
}

// other sets the page's metrics as another DevTools client does; nil lets go.
func (f *fakeView) other(m *fakeMetrics) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.hold(m)
}

func (f *fakeView) with(change func()) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change()
}

// take is the metrics calls since the last take, reads left out.
func (f *fakeView) take() string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, c := range f.calls {
		if c != "read" {
			out = append(out, c)
		}
	}
	f.calls = nil
	return strings.Join(out, "; ")
}

func (f *fakeView) readCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c == "read" {
			n++
		}
	}
	return n
}

// shortReads shortens both limits for one test.
func shortReads(t *testing.T, full, leaving time.Duration) {
	t.Helper()
	oldFull, oldLeaving, oldSettle := viewportReadWait, leaveReadWait, viewportSettle
	viewportReadWait, leaveReadWait, viewportSettle = full, leaving, full/8
	t.Cleanup(func() { viewportReadWait, leaveReadWait, viewportSettle = oldFull, oldLeaving, oldSettle })
}

// viewDriver is a driver on f whose first tab was given own.
func viewDriver(t *testing.T, f *fakeView, own viewport) *Driver {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	f.events = make(chan *rodcdp.Event, 8)
	b := rod.New().Context(ctx).NoDefaultDevice().Client(f)
	if err := b.Connect(); err != nil {
		t.Fatal(err)
	}
	p, err := b.PageFromTarget("page-1")
	if err != nil {
		t.Fatal(err)
	}
	settle, frames := viewportSettle, frameWait
	viewportSettle, frameWait = 30*time.Millisecond, 30*time.Millisecond
	t.Cleanup(func() { cancel(); close(f.events); viewportSettle, frameWait = settle, frames })
	d := &Driver{browser: b, page: p, stopCh: make(chan struct{}), tabLabels: map[string]*rod.Page{}, own: own, viewportW: own.W, viewportH: own.H}
	if err := d.sizeNewTab(p); err != nil {
		t.Fatal(err)
	}
	f.take()
	return d
}

// asPageOpened makes d's tab one the page opened itself.
func asPageOpened(d *Driver) *tabView {
	tab := d.tabs[d.page.TargetID]
	tab.sized, tab.sent = false, nil
	return tab
}

func chromeWindow() *fakeView { return &fakeView{win: pageSize{756, 556}, frame: pageSize{0, 87}} }

func wantView(t *testing.T, d *Driver, w, h int) {
	t.Helper()
	if gw, gh := d.view(); gw != w || gh != h {
		t.Errorf("view = %dx%d, want %dx%d", gw, gh, w, h)
	}
}

func wantCalls(t *testing.T, f *fakeView, want string) {
	t.Helper()
	if got := f.take(); got != want {
		t.Errorf("sent %q, want %q", got, want)
	}
}

var phone = viewport{W: 390, H: 844}

// The table of followLocked, one row per case.
func TestFollowViewport_WhatIsSent(t *testing.T) {
	desktop := &fakeMetrics{W: 1440, H: 900, Ratio: 1}
	for _, tc := range []struct {
		name  string
		own   viewport
		setUp func(d *Driver, f *fakeView)
		want  string
		w, h  int
	}{
		{"nothing changed", phone, func(*Driver, *fakeView) {}, "", 390, 844},
		{"another client resized", phone, func(_ *Driver, f *fakeView) { f.other(desktop) }, "set 1440x900 r1 mfalse", 1440, 900},
		{"another client's ratio and mobile", phone, func(_ *Driver, f *fakeView) { f.other(&fakeMetrics{390, 844, 3, true}) }, "set 390x844 r3 mtrue", 390, 844},
		{"the adopted size again", phone, func(d *Driver, f *fakeView) { f.other(desktop); d.follow(d.page, time.Second) }, "", 1440, 900},
		{"let go before a step saw it", phone, func(_ *Driver, f *fakeView) { f.other(desktop); f.other(nil) }, "clear; set 390x844 r0 mfalse", 390, 844},
		{"let go after it was adopted", phone, func(d *Driver, f *fakeView) {
			f.other(desktop)
			d.follow(d.page, time.Second)
			f.other(nil)
		}, "clear; set 390x844 r0 mfalse", 390, 844},
		{"let go of a ratio and mobile viewport", viewport{390, 844, 2, true}, func(_ *Driver, f *fakeView) { f.other(nil) }, "clear; set 390x844 r2 mtrue", 390, 844},
		{"own changed on another tab", phone, func(d *Driver, _ *fakeView) { d.own = viewport{W: 844, H: 390} }, "set 844x390 r0 mfalse", 844, 390},
		{"own the size of the content", viewport{W: 756, H: 469}, func(*Driver, *fakeView) {}, "", 756, 469},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := chromeWindow()
			d := viewDriver(t, f, tc.own)
			tc.setUp(d, f)
			f.take()
			if !d.follow(d.page, time.Second) {
				t.Fatal("the follow was missed")
			}
			wantCalls(t, f, tc.want)
			wantView(t, d, tc.w, tc.h)
			f.take()
			d.follow(d.page, time.Second)
			wantCalls(t, f, "")
		})
	}
}

// A window the page opened itself keeps its size, and gets metrics only
// where a capture would differ from the page.
func TestFollowViewport_AWindowThePageOpened(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	asPageOpened(d)
	f.with(func() { f.hold(nil); f.last = nil })
	d.follow(d.page, time.Second)
	wantCalls(t, f, "")
	wantView(t, d, 756, 469)
	f.other(&fakeMetrics{W: 390, H: 700})
	d.follow(d.page, time.Second)
	wantCalls(t, f, "")
	wantView(t, d, 390, 700)
	f.other(&fakeMetrics{390, 844, 3, true})
	d.follow(d.page, time.Second)
	wantCalls(t, f, "set 390x844 r3 mtrue")
	f.other(nil)
	d.follow(d.page, time.Second)
	wantCalls(t, f, "clear") // nothing of this session's pins the window
	wantView(t, d, 756, 469)
	f.with(func() { f.win = pageSize{900, 687} })
	d.follow(d.page, time.Second)
	wantCalls(t, f, "")
	wantView(t, d, 900, 600)

	// Let go before a new document, and changed to another size.
	f.other(&fakeMetrics{390, 844, 3, true})
	d.follow(d.page, time.Second)
	f.other(&fakeMetrics{W: 1440, H: 900})
	d.follow(d.page, time.Second)
	wantCalls(t, f, "set 390x844 r3 mtrue; set 1440x900 r1 mfalse")
	f.other(nil)
	f.load()
	d.follow(d.page, time.Second)
	wantCalls(t, f, "clear")
	wantView(t, d, 900, 600)
}

// F17: a page as large as its window is not taken for a mobile one, with or
// without a frame, and a mobile one this driver sized stays mobile.
func TestFollowViewport_TheWindowsOwnSize(t *testing.T) {
	for _, frame := range []pageSize{{0, 87}, {0, 0}} {
		t.Run(fmt.Sprint(frame), func(t *testing.T) {
			f := &fakeView{win: pageSize{756, 556}, frame: frame}
			d := viewDriver(t, f, viewport{W: 756, H: 556})
			d.follow(d.page, time.Second)
			wantCalls(t, f, "")
			f.other(&fakeMetrics{W: 1440, H: 900})
			d.follow(d.page, time.Second)
			f.other(nil)
			d.follow(d.page, time.Second)
			f.take()
			if f.force == nil && frame.h != 0 || d.own != (viewport{W: 756, H: 556}) {
				t.Errorf("not put back: %+v", f.force)
			}
			wantView(t, d, 756, 556)

			f = &fakeView{win: pageSize{756, 556}, frame: frame}
			d = viewDriver(t, f, viewport{756, 556, 2, true})
			d.follow(d.page, time.Second)
			wantCalls(t, f, "")

			f = &fakeView{win: pageSize{756, 556}, frame: frame}
			d = viewDriver(t, f, phone)
			f.other(&fakeMetrics{W: 756, H: 556, Ratio: 2})
			d.follow(d.page, time.Second)
			wantCalls(t, f, "set 756x556 r2 mfalse")
		})
	}
}

// A window resized to its page's size does not make the page a mobile one.
func TestFollowViewport_AWindowResizedToItsPage(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, viewport{W: 1280, H: 800})
	d.follow(d.page, time.Second)
	f.with(func() { f.win = pageSize{1280, 800} })
	d.follow(d.page, time.Second)
	wantCalls(t, f, "")
	// Another client resizes both.
	f.with(func() { f.win = pageSize{1440, 900} })
	f.other(&fakeMetrics{W: 1440, H: 900, Ratio: 1})
	d.follow(d.page, time.Second)
	wantCalls(t, f, "set 1440x900 r1 mfalse")
	// A mobile page stays one while its window leaves its size.
	f = &fakeView{win: pageSize{390, 844}}
	d = viewDriver(t, f, phone)
	f.with(func() { f.win = pageSize{756, 556} })
	f.other(&fakeMetrics{390, 844, 1, true})
	d.follow(d.page, time.Second)
	wantCalls(t, f, "set 390x844 r1 mtrue")
}

// setViewport to what the page should have fails on a page that does not
// answer, and leaves what the tab holds.
func TestSetOwn_TheSameOnASilentPage(t *testing.T) {
	shortReads(t, 60*time.Millisecond, 20*time.Millisecond)
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	f.with(func() { f.silent = true })
	if err := d.setOwn(phone); err == nil || !strings.Contains(err.Error(), "did not answer") {
		t.Errorf("err = %v", err)
	}
	f.with(func() { f.silent = false })
	viewportReadWait = time.Second
	d.follow(d.page, time.Second)
	wantCalls(t, f, "")
	wantView(t, d, 390, 844)
}

// F13: a page that does not answer, and metrics the browser refuses, leave
// the step to run with the last view.
func TestFollowViewport_NeverFailsAStep(t *testing.T) {
	// Long beside the settling time viewDriver sets, so that a busy machine
	// does not end a follow the page answers.
	shortReads(t, time.Second, 200*time.Millisecond)
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	tap := func(point string) *core.CommandResult {
		return d.Execute(&flow.TapOnPointStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOnPoint}, Point: point})
	}
	f.other(&fakeMetrics{W: 1440, H: 900})
	f.with(func() { f.silent = true })
	mustOK(t, "a tap inside the last view", tap("300, 100"))
	if r := tap("1171, 100"); r.Success || !strings.Contains(fmt.Sprint(r.Error), "(0-390)") {
		t.Errorf("a tap past the last view: %+v", r)
	}
	f.with(func() { f.silent, f.refuse = false, errors.New("refused") })
	mustOK(t, "a tap with the metrics refused", tap("1171, 100"))
	wantView(t, d, 1440, 900)
	f.with(func() { f.refuse = nil })
	f.take()
	mustOK(t, "a tap once they are taken", tap("1171, 100"))
	wantCalls(t, f, "set 1440x900 r1 mfalse")

	// A wait that ends by itself is not a stall for the missed read.
	f.with(func() { f.silent = true })
	// The read alone takes longer than the stall limit.
	d.config.StallTimeout = viewportReadWait / 2
	mustOK(t, "a tap on a silent page", tap("300, 100"))
	if name := d.stuckName(); name != "" {
		t.Errorf("%s is stuck", name)
	}
}

// F14: one case per row of viewportFollow.
func TestViewportFollow_WhichStepsRead(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	base := func(s flow.StepType) flow.BaseStep { return flow.BaseStep{StepType: s} }
	for _, tc := range []struct {
		step flow.Step
		want stepFollow
		read bool
	}{
		{&flow.AcceptAlertStep{BaseStep: base(flow.StepAcceptAlert)}, followNone, false},
		{&flow.SetClipboardStep{BaseStep: base(flow.StepSetClipboard)}, followNone, false},
		{&flow.HideKeyboardStep{BaseStep: base(flow.StepHideKeyboard)}, followNone, false},
		{&flow.GetConsoleLogsStep{BaseStep: base(flow.StepGetConsoleLogs)}, followNone, false},
		{&flow.MockNetworkStep{}, followNone, false},
		{&flow.WaitForRequestStep{}, followNone, false},
		{&flow.SetCookiesStep{}, followNone, false},
		{&flow.SetLocationStep{}, followNone, false},
		{&flow.GrantPermissionsStep{}, followNone, false},
		{&flow.WaitForDownloadStep{}, followNone, false},
		{&flow.StartRecordingStep{}, followNone, false},
		{&flow.TravelStep{}, followNone, false},
		{&flow.OpenTabStep{}, followNone, false},
		{&flow.OpenLinkStep{}, followLeaving, true},
		{&flow.LaunchAppStep{}, followLeaving, true},
		{&flow.StopAppStep{}, followLeaving, true},
		{&flow.ClearStateStep{}, followLeaving, true},
		{&flow.SwitchTabStep{}, followTab, false},
		{&flow.CloseTabStep{}, followTab, false},
		{&flow.TapOnStep{}, followFull, true},
		{&flow.TakeScreenshotStep{}, followFull, true},
		{&flow.HoverOnStep{}, followFull, true},
		{&flow.SetDeviceEmulationStep{}, followFull, true},
	} {
		if got := viewportFollow(tc.step); got != tc.want {
			t.Errorf("%T follows %d, want %d", tc.step, got, tc.want)
		}
		f.take()
		d.followForStep(tc.step)
		if got := f.readCount() > 0; got != tc.read {
			t.Errorf("%T read the page: %t, want %t", tc.step, got, tc.read)
		}
	}
}

// A step that leaves a page that missed its read follows once more after
// it, when it succeeded.
func TestFollowForStep_ReadsAgainAfterAMissedLeave(t *testing.T) {
	shortReads(t, time.Second, 200*time.Millisecond)
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	f.other(&fakeMetrics{W: 1440, H: 900})
	f.with(func() { f.silent = true })
	after := d.followForStep(&flow.OpenLinkStep{})
	f.with(func() { f.silent = false })
	after(&core.CommandResult{Success: false})
	wantView(t, d, 390, 844)
	after(&core.CommandResult{Success: true})
	wantView(t, d, 1440, 900)
}

// A step that leaves a page whose size has just changed waits until it is
// clear whose it is.
func TestFollowForStep_SettlesBeforeALeave(t *testing.T) {
	shortReads(t, 2*time.Second, 50*time.Millisecond)
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	viewportSettle = 200 * time.Millisecond
	f.other(&fakeMetrics{W: 1440, H: 900})
	d.followForStep(&flow.OpenLinkStep{})
	wantCalls(t, f, "set 1440x900 r1 mfalse")
	wantView(t, d, 1440, 900)
}

// A page with a dialog open is not read.
func TestFollow_NotWhileADialogIsHeld(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	d.dialogs.mu.Lock()
	d.dialogs.pageLocked(d.page).open = &core.JavascriptDialogInfo{Type: "alert"}
	d.dialogs.mu.Unlock()
	mustOK(t, "pointerDown", d.PointerDown(&flow.PointerDownStep{BaseStep: flow.BaseStep{StepType: flow.StepPointerDown}, Point: "10, 10"}))
	d.followForViewer(context.Background())
	if n := f.readCount(); n != 0 {
		t.Errorf("%d reads with a dialog held", n)
	}
}

// F15: a viewer never waits for a step or a capture, and gives followMu up
// at its own limit, at once when its session closes.
func TestFollowForViewer(t *testing.T) {
	shortReads(t, 2*time.Second, 80*time.Millisecond)
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	f.other(&fakeMetrics{W: 1440, H: 900})

	if err := d.lockFollow(context.Background()); err != nil {
		t.Fatal(err)
	}
	d.followForViewer(context.Background())
	d.unlockFollow()
	wantView(t, d, 390, 844)

	d.stepsRunning.Add(1)
	d.followForViewer(context.Background())
	d.stepsRunning.Add(-1)
	if n := f.readCount(); n != 0 {
		t.Errorf("%d reads while the page was busy", n)
	}

	f.with(func() { f.silent, f.reads = true, make(chan struct{}, 1) })
	for _, closing := range []bool{false, true} {
		ctx, cancel := context.WithCancel(context.Background())
		done := make(chan struct{})
		start := time.Now()
		go func() { d.followForViewer(ctx); close(done) }()
		<-f.reads
		if closing {
			cancel()
		}
		<-done
		cancel()
		if took := time.Since(start); took > time.Second || closing && took > 60*time.Millisecond {
			t.Errorf("closing %t: the viewer held the page for %s", closing, took)
		}
		if !d.tryLockFollow() {
			t.Fatal("followMu was not given up")
		}
		d.unlockFollow()
	}
	f.with(func() { f.silent = false })
	d.followForViewer(context.Background())
	wantView(t, d, 1440, 900)
	(&Driver{}).followForViewer(context.Background()) // no page
}

// The race detector is the check here.
func TestFollow_BesideViewersAndStateReads(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	var wg sync.WaitGroup
	loop := func(run func(i int)) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range 50 {
				run(i)
			}
		}()
	}
	loop(func(int) { d.followForViewer(context.Background()) })
	loop(func(int) { d.GetState(); d.GetPlatformInfo() })
	loop(func(i int) { f.other([]*fakeMetrics{nil, {W: 1440, H: 900}}[i%2]) })
	loop(func(i int) {
		d.Execute(&flow.TapOnPointStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOnPoint}, Point: "50%, 50%"})
		if i%10 == 0 {
			d.setPage(d.page)
		}
	})
	wg.Wait()
}

// F16: setOrientation.
func TestSetOrientation_OnTheSessionsOwnViewport(t *testing.T) {
	turn := func(d *Driver, to string) *core.CommandResult {
		return d.setOrientation(&flow.SetOrientationStep{Orientation: to})
	}
	t.Run("keeps ratio and mobile", func(t *testing.T) {
		f := chromeWindow()
		d := viewDriver(t, f, viewport{390, 844, 2, true})
		mustOK(t, "landscape", turn(d, "LANDSCAPE"))
		wantCalls(t, f, "set 844x390 r2 mtrue")
		wantView(t, d, 844, 390)
		// Again: the page has it, and must not leave it on the way.
		mustOK(t, "landscape again", turn(d, "LANDSCAPE_LEFT"))
		wantCalls(t, f, "")
		// The page has lost it. Chromium would skip the same metrics.
		f.other(nil)
		mustOK(t, "landscape once more", turn(d, "LANDSCAPE"))
		wantCalls(t, f, "clear; set 844x390 r2 mtrue")
	})
	t.Run("not another client's size", func(t *testing.T) {
		f := chromeWindow()
		d := viewDriver(t, f, phone)
		f.other(&fakeMetrics{W: 1440, H: 900})
		d.follow(d.page, time.Second)
		f.take()
		mustOK(t, "landscape", turn(d, "LANDSCAPE"))
		wantCalls(t, f, "set 844x390 r0 mfalse")
		f.other(nil)
		d.follow(d.page, time.Second)
		wantView(t, d, 844, 390)
		if d.own != (viewport{W: 844, H: 390}) {
			t.Errorf("own = %+v", d.own)
		}
	})
	t.Run("a window the page opened", func(t *testing.T) {
		f := chromeWindow()
		d := viewDriver(t, f, viewport{W: 1280, H: 800})
		tab := asPageOpened(d)
		f.with(func() { f.hold(nil); f.last = nil })
		mustOK(t, "landscape", turn(d, "LANDSCAPE"))
		wantCalls(t, f, "set 1280x800 r0 mfalse")
		if !tab.sized {
			t.Error("the window does not count as sized")
		}
	})
	t.Run("a page that does not take it", func(t *testing.T) {
		shortReads(t, 60*time.Millisecond, 20*time.Millisecond)
		f := chromeWindow()
		d := viewDriver(t, f, phone)
		f.with(func() { f.stubborn = true })
		r := turn(d, "LANDSCAPE")
		if r.Success || !strings.Contains(r.Error.Error(), "844x390") || !strings.Contains(r.Error.Error(), "390x844") {
			t.Errorf("%+v", r)
		}
		wantView(t, d, 390, 844)
		if d.own != phone {
			t.Errorf("own = %+v", d.own)
		}
	})
	t.Run("no page", func(t *testing.T) {
		d := &Driver{viewportW: 390, viewportH: 844}
		mustOK(t, "landscape", turn(d, "LANDSCAPE"))
		wantView(t, d, 844, 390)
	})
}

// setViewport's size becomes the session's own, and one the page does not
// take changes nothing.
func TestSetViewport_TheSessionsOwn(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	f.take()
	mustOK(t, "setViewport", d.Execute(setViewportStep(1440, 900, 2, true)))
	wantCalls(t, f, "set 1440x900 r2 mtrue")
	wantView(t, d, 1440, 900)
	mustOK(t, "the same again", d.Execute(setViewportStep(1440, 900, 2, true)))
	wantCalls(t, f, "clear; set 1440x900 r2 mtrue")
	if d.own != (viewport{1440, 900, 2, true}) {
		t.Errorf("own = %+v", d.own)
	}

	shortReads(t, 60*time.Millisecond, 20*time.Millisecond)
	f.with(func() { f.stubborn = true })
	r := d.Execute(setViewportStep(800, 600, 0, false))
	if r.Success || !strings.Contains(r.Error.Error(), "800x600") || !strings.Contains(r.Error.Error(), "1440x900") {
		t.Errorf("%+v", r)
	}
	if d.own != (viewport{1440, 900, 2, true}) {
		t.Errorf("own after a failure = %+v", d.own)
	}
	wantView(t, d, 1440, 900)
}

// A size the page takes only after the resize has failed is undone at the
// next follow, and is not taken for another client's.
func TestSetOwn_TakenTooLate(t *testing.T) {
	refused := func(t *testing.T, own viewport, lateW int, prepare func(d *Driver, f *fakeView)) (*Driver, *fakeView) {
		t.Helper()
		shortReads(t, 60*time.Millisecond, 20*time.Millisecond)
		f := chromeWindow()
		d := viewDriver(t, f, own)
		if prepare != nil {
			prepare(d, f)
		}
		f.with(func() { f.lateW = lateW })
		if err := d.setOwn(viewport{W: 800, H: 600}); err == nil {
			t.Fatal("the resize succeeded")
		}
		if d.own != own {
			t.Errorf("own = %+v", d.own)
		}
		f.free()
		f.take()
		viewportReadWait = time.Second
		return d, f
	}
	follow := func(t *testing.T, d *Driver) {
		t.Helper()
		if !d.follow(d.page, time.Second) {
			t.Fatal("the follow was missed")
		}
	}
	t.Run("back to the session's own", func(t *testing.T) {
		d, f := refused(t, viewport{390, 844, 2, true}, 800, nil)
		follow(t, d)
		wantCalls(t, f, "set 390x844 r2 mtrue")
		wantView(t, d, 390, 844)
		follow(t, d)
		wantCalls(t, f, "")
	})
	t.Run("back to another client's", func(t *testing.T) {
		d, f := refused(t, phone, 800, func(d *Driver, f *fakeView) {
			f.other(&fakeMetrics{W: 1440, H: 900, Ratio: 1})
			d.follow(d.page, time.Second)
		})
		follow(t, d)
		wantCalls(t, f, "set 1440x900 r1 mfalse")
		wantView(t, d, 1440, 900)
	})
	t.Run("another client resized it since", func(t *testing.T) {
		d, f := refused(t, phone, 800, nil)
		f.other(&fakeMetrics{W: 1440, H: 900, Ratio: 1})
		follow(t, d)
		wantCalls(t, f, "set 1440x900 r1 mfalse")
		wantView(t, d, 1440, 900)
	})
	t.Run("the same size asked for again", func(t *testing.T) {
		d, f := refused(t, phone, 800, nil)
		if err := d.setOwn(viewport{W: 800, H: 600}); err != nil {
			t.Fatal(err)
		}
		wantCalls(t, f, "clear; set 800x600 r0 mfalse")
		follow(t, d)
		wantCalls(t, f, "")
		wantView(t, d, 800, 600)
	})
	t.Run("an answer without the size", func(t *testing.T) {
		shortReads(t, 60*time.Millisecond, 20*time.Millisecond)
		f := chromeWindow()
		d := viewDriver(t, f, phone)
		f.with(func() { f.stubborn = true })
		if err := d.setOwn(viewport{W: 800, H: 600}); err == nil {
			t.Fatal("the resize succeeded")
		}
		f.with(func() { f.stubborn, f.force = false, f.last })
		f.take()
		follow(t, d)
		wantCalls(t, f, "set 390x844 r0 mfalse")
	})
	t.Run("a window the page opened", func(t *testing.T) {
		d, f := refused(t, phone, 800, func(d *Driver, f *fakeView) {
			asPageOpened(d)
			f.with(func() { f.hold(nil); f.last = nil })
		})
		follow(t, d)
		wantCalls(t, f, "clear")
		wantView(t, d, 756, 469)
		if d.tabs[d.page.TargetID].sized {
			t.Error("the window counts as sized")
		}
		follow(t, d)
		wantCalls(t, f, "")
	})
}

// A page that draws nothing takes no size from the browser's view. Whether it
// was let go shows in the view alone.
func TestFollowViewport_APageThatDrawsNothing(t *testing.T) {
	for _, adopted := range []bool{false, true} {
		f := chromeWindow()
		d := viewDriver(t, f, phone)
		f.with(func() { f.still = pageSize{1440, 900} })
		f.other(&fakeMetrics{W: 1440, H: 900})
		if adopted {
			for range 2 {
				d.follow(d.page, time.Second)
				wantView(t, d, 1440, 900)
			}
			wantCalls(t, f, "set 1440x900 r1 mfalse")
		}
		f.other(nil)
		d.follow(d.page, time.Second)
		wantCalls(t, f, "clear; set 390x844 r0 mfalse")
		wantView(t, d, 390, 844)
	}
}

// A page behind another tab falls to its window's size once it is let go, and
// takes no size from its view. A client may hold such a page too.
func TestFollowViewport_AHiddenPageAtItsWindowsSize(t *testing.T) {
	for _, adopted := range []bool{false, true} {
		f := chromeWindow()
		d := viewDriver(t, f, phone)
		f.other(&fakeMetrics{W: 1440, H: 900})
		if adopted {
			d.follow(d.page, time.Second)
		}
		f.with(func() { f.still = pageSize{756, 469} })
		f.other(nil)
		f.take()
		settle := viewportSettle
		viewportSettle = time.Second
		d.follow(d.page, 60*time.Millisecond) // too short, as switchTab's may be
		viewportSettle = settle
		d.follow(d.page, time.Second)
		wantCalls(t, f, "clear; clear; set 390x844 r0 mfalse")
		wantView(t, d, 390, 844)
	}
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	f.with(func() { f.still = pageSize{700, 420} })
	f.other(&fakeMetrics{W: 700, H: 420})
	d.follow(d.page, time.Second)
	wantCalls(t, f, "clear; set 700x420 r1 mfalse")
	d.follow(d.page, time.Second)
	wantCalls(t, f, "")
	wantView(t, d, 700, 420)
}

// A follow that ends too early leaves what tells that the page was let go: a
// view that is not at its size.
func TestFollowViewport_UnsettledOnAPageLetGo(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	f.other(&fakeMetrics{W: 1440, H: 900})
	d.follow(d.page, time.Second)
	f.with(func() { f.still = pageSize{1440, 900} })
	f.other(nil)
	f.take()
	settle := viewportSettle
	viewportSettle = time.Second
	if d.follow(d.page, 60*time.Millisecond) {
		t.Error("the follow was done")
	}
	viewportSettle = settle
	d.follow(d.page, time.Second)
	wantCalls(t, f, "clear; set 390x844 r0 mfalse")
	wantView(t, d, 390, 844)
}

// A client that lets go while the page is being left: the new document has
// its size from this session alone.
func TestFollowViewport_ANewDocumentAfterALetGo(t *testing.T) {
	for _, size := range []fakeMetrics{{1440, 900, 1, false}, {390, 700, 3, true}} {
		start := func() (*Driver, *fakeView) {
			f := chromeWindow()
			d := viewDriver(t, f, phone)
			f.other(&size)
			d.follow(d.page, time.Second)
			f.take()
			return d, f
		}
		d, f := start()
		f.load()
		d.follow(d.page, time.Second)
		wantCalls(t, f, "") // still held
		f.other(nil)
		f.load()
		if d.follow(d.page, 15*time.Millisecond) {
			t.Error("a follow too short to tell was done")
		}
		wantCalls(t, f, "")
		d.follow(d.page, time.Second)
		wantCalls(t, f, "clear; set 390x844 r0 mfalse")
		wantView(t, d, 390, 844)

		// A window resized meanwhile moves the view of a page that is held.
		d, f = start()
		f.load()
		f.with(func() { f.win, f.seen = pageSize{800, 600}, pageSize{800, 513} })
		d.follow(d.page, time.Second)
		if got := f.take(); strings.Contains(got, "clear") {
			t.Errorf("a held page was let go: %s", got)
		}
		wantView(t, d, size.W, size.H)
	}
}

// A client that widens the page a pixel at a time holds it.
func TestFollowViewport_AClientResizingByAPixel(t *testing.T) {
	for _, step := range []pageSize{{1, 0}, {-1, 0}, {0, 1}, {0, -1}, {1, 1}} {
		f := chromeWindow()
		d := viewDriver(t, f, phone)
		size := pageSize{1100, 800}
		next := func() {
			size = pageSize{size.w + step.w, size.h + step.h}
			f.other(&fakeMetrics{W: size.w, H: size.h, Ratio: 1})
		}
		next()
		stop, done := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			for {
				select {
				case <-stop:
					return
				case <-time.After(15 * time.Millisecond):
					next()
				}
			}
		}()
		d.follow(d.page, time.Second)
		close(stop)
		<-done
		if got := f.take(); strings.Contains(got, "clear") {
			t.Errorf("%v: the page was taken for let go: %s", step, got)
		}
		if w, _ := d.view(); w < 1000 {
			t.Errorf("%v: the view is %d wide", step, w)
		}
	}
}

// The view may be resized under another client's hold: by its window. The
// page draws and stays, so it is held.
func TestFollowViewport_AViewResizedUnderAHold(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	f.other(&fakeMetrics{W: 1440, H: 900})
	f.with(func() { f.seen = pageSize{800, 600} })
	d.follow(d.page, time.Second)
	wantCalls(t, f, "set 1440x900 r1 mfalse")
	f.with(func() {
		if f.seen != (pageSize{1440, 900}) {
			t.Errorf("the view was left at %v", f.seen)
		}
		f.nudged = 0
	})
	d.follow(d.page, time.Second)
	wantCalls(t, f, "")
	if f.nudged != 0 {
		t.Error("a settled size was asked after again")
	}
}

// The display's pixel ratio is read with the page's size, so a window moved
// to another display is not taken for a resize.
func TestFollowViewport_AnotherDisplay(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	f.with(func() { f.display = 2 })
	d.follow(d.page, time.Second)
	wantCalls(t, f, "")
	f.other(&fakeMetrics{W: 390, H: 844, Ratio: 1})
	d.follow(d.page, time.Second)
	wantCalls(t, f, "set 390x844 r1 mfalse")
	f.other(nil)
	d.follow(d.page, time.Second)
	wantCalls(t, f, "clear; set 390x844 r0 mfalse")
}

// The browser's zoom is taken out of the size, and points are in the page's
// own pixels.
func TestFollowViewport_TheBrowsersZoom(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, viewport{W: 1280, H: 800})
	f.with(func() { f.zoom = 1.25 })
	for range 3 {
		d.follow(d.page, time.Second)
		wantCalls(t, f, "")
		wantView(t, d, 1280, 800)
		if w, h := d.pointView(); w != 1024 || h != 640 {
			t.Errorf("points on %dx%d", w, h)
		}
	}
	if err := d.setOwn(viewport{W: 1000, H: 700}); err != nil {
		t.Fatal(err)
	}
	f.take()
	f.other(&fakeMetrics{W: 1440, H: 900})
	d.follow(d.page, time.Second)
	wantCalls(t, f, "set 1440x900 r1 mfalse")
}

// A follow whose limit is too short to tell whose a new size is takes the
// view from it, sends nothing and puts the browser's view back.
func TestFollowViewport_UnsettledInTime(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	viewportSettle = time.Second
	f.other(&fakeMetrics{W: 1440, H: 900})
	if d.follow(d.page, 60*time.Millisecond) {
		t.Error("the follow was done")
	}
	wantCalls(t, f, "")
	wantView(t, d, 1440, 900)
	f.with(func() {
		if f.nudged == 0 || f.seen != (pageSize{1440, 900}) {
			t.Errorf("%d nudges, the view is at %v", f.nudged, f.seen)
		}
	})
}

// A new tab may take longer than a follow may.
func TestSizeNewTab_HasNoLimitOfItsOwn(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	shortReads(t, 10*time.Millisecond, 5*time.Millisecond)
	if err := d.lockFollow(context.Background()); err != nil {
		t.Fatal(err)
	}
	go func() {
		time.Sleep(50 * time.Millisecond)
		d.unlockFollow()
	}()
	if err := d.sizeNewTab(d.page); err != nil {
		t.Error(err)
	}
}

// A screencast that is slow to restart at a new size does not hold followMu.
func TestFollow_RestartsAScreencastWithoutTheLock(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	src := &fakeFrames{}
	d.castOnce.Do(func() {})
	d.cast.size = d.view
	d.cast.source = func() frameSource { return src }
	stop, err := d.cast.start(390, 844, func([]byte, time.Time) {})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = stop(false) }()
	d.cast.ctl.Lock() // a restart under way
	f.other(&fakeMetrics{W: 1440, H: 900})
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.follow(d.page, time.Second)
	}()
	deadline := time.Now().Add(5 * time.Second)
	for w := 0; w != 1440 && time.Now().Before(deadline); w, _ = d.view() {
		time.Sleep(time.Millisecond)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := d.lockFollow(ctx); err != nil {
		t.Errorf("followMu is held through the restart: %v", err)
	} else {
		d.unlockFollow()
	}
	d.cast.ctl.Unlock()
	<-done
	if src.gotW != 1440 || src.gotH != 900 {
		t.Errorf("the screencast runs at %dx%d", src.gotW, src.gotH)
	}
}

// Another client's resize between a step's follow and its capture is the size
// the page is captured at and put back to.
func TestWithContentLayout_FollowsFirst(t *testing.T) {
	f := chromeWindow()
	f.contentH = 3000
	d := viewDriver(t, f, phone)
	d.follow(d.page, time.Second)
	f.other(&fakeMetrics{W: 1440, H: 900})
	if err := d.withContentLayout(d.page, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	wantCalls(t, f, "set 1440x900 r1 mfalse; set 390x3000 r1 mfalse; set 1440x900 r1 mfalse")
}

// A capture whose time runs out while its layout is sent puts the page back.
func TestWithContentLayout_OutOfTime(t *testing.T) {
	for _, opened := range []bool{false, true} {
		f := chromeWindow()
		f.contentH = 3000
		d := viewDriver(t, f, phone)
		want := "set 390x3000 r0 mfalse; set 390x844 r0 mfalse"
		if opened {
			asPageOpened(d)
			f.with(func() { f.hold(nil); f.last = nil })
			want = "set 390x3000 r0 mfalse; clear"
		}
		f.with(func() { f.lost = 3000 })
		page := d.page.Timeout(500 * time.Millisecond)
		if err := d.withContentLayout(page, func() error { return nil }); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("the capture answered %v", err)
		}
		wantCalls(t, f, want)
		d.follow(d.page, time.Second)
		wantCalls(t, f, "")
	}
}

// A desktop page with a scrollbar keeps its size while it is pinch-zoomed.
func TestFollowViewport_AZoomedPage(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, viewport{W: 1000, H: 700})
	f.with(func() {
		f.page = []any{1000, 700, 756, 556, 1, 492.5, 350, 2, 800, 600, "landscape-primary", 0, true, 1000, 700, true, 1000}
	})
	for range 3 {
		d.follow(d.page, time.Second)
		wantCalls(t, f, "")
		wantView(t, d, 1000, 700)
	}
}

// A capture lays a tall page out at its content's size with the metrics the
// tab holds, and puts them back; one it could not put back is, at the next
// follow.
func TestWithContentLayout_KeepsWhatTheTabHolds(t *testing.T) {
	f := chromeWindow()
	f.contentH = 3000
	d := viewDriver(t, f, viewport{390, 844, 2, true})
	capture := func() {
		if err := d.withContentLayout(d.page, func() error { return nil }); err != nil {
			t.Fatal(err)
		}
	}
	capture()
	wantCalls(t, f, "set 390x3000 r2 mtrue; set 390x844 r2 mtrue")
	if err := d.withContentLayout(d.page, func() error {
		f.with(func() { f.refuse = errors.New("busy") })
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	f.with(func() { f.refuse = nil })
	f.take()
	d.follow(d.page, time.Second)
	wantCalls(t, f, "set 390x844 r2 mtrue")
	wantView(t, d, 390, 844)

	// A window the page opened: nothing of the capture stays, and a size
	// another client gave it comes back.
	tab := asPageOpened(d)
	f.with(func() { f.hold(nil); f.last = nil })
	f.take()
	capture()
	wantCalls(t, f, "set 390x3000 r0 mfalse; clear")
	f.other(&fakeMetrics{W: 500, H: 400})
	capture()
	wantCalls(t, f, "set 390x3000 r0 mfalse; clear; set 500x400 r1 mfalse")
	if tab.sent == nil || !tab.adopted {
		t.Error("the size was not adopted")
	}
}

// F18: the state and the info answer the view of the last follow, and send
// the page nothing.
func TestStateAndInfo_AnswerTheLastView(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, phone)
	f.other(&fakeMetrics{W: 1440, H: 900})
	check := func(orientation string, w, h int) {
		t.Helper()
		if got := d.GetState().Orientation; got != orientation {
			t.Errorf("orientation %s, want %s", got, orientation)
		}
		if i := d.GetPlatformInfo(); i.ScreenWidth != w || i.ScreenHeight != h {
			t.Errorf("info %dx%d, want %dx%d", i.ScreenWidth, i.ScreenHeight, w, h)
		}
	}
	check("portrait", 390, 844)
	if n := f.readCount(); n != 0 {
		t.Errorf("%d reads", n)
	}
	d.follow(d.page, time.Second)
	check("landscape", 1440, 900)
}

func TestParseView(t *testing.T) {
	answer := func(raw string) *proto.RuntimeEvaluateResult {
		res := &proto.RuntimeEvaluateResult{}
		if err := json.Unmarshal([]byte(`{"result":{"type":"object","value":`+raw+`}}`), res); err != nil {
			t.Fatal(err)
		}
		return res
	}
	// more is the page's own size and whether it is pinch-zoomed.
	more := func(raw string) string {
		var v []any
		if err := json.Unmarshal([]byte(raw), &v); err != nil {
			t.Fatal(err)
		}
		out, _ := json.Marshal(append(v, v[0], v[1], v[7] != 1.0, 1000))
		return string(out)
	}
	r, err := parseView(answer(more(`[980,2121,390,844,3,980,2121,0.39795918,390,844,"portrait-primary",0,false]`)))
	if err != nil || r.W != 390 || r.H != 844 || r.points != (pageSize{980, 2121}) || r.orientation.Type != proto.EmulationScreenOrientationTypePortraitPrimary {
		t.Errorf("a page laid out wider than its screen: %+v %v", r, err)
	}
	for _, tc := range []struct{ name, raw, want string }{
		{"a mobile page wider than its screen, at scale 1", `[400,866,390,844,3,390,844,1,390,844,"",0,false]`, "390x844"},
		{"at the scale that fits it", `[400,866,390,844,3,399.99997,865.641,0.97500002,390,844,"",0,false]`, "390x844"},
		{"a mobile page zoomed in", `[600,1299,390,844,3,195,422,2,390,844,"",0,false]`, "390x844"},
		{"a mobile page with a small layout", `[195,422,390,844,3,195,422,2,390,844,"",0,false]`, "390x844"},
		{"a desktop page with a scrollbar", `[1000,700,756,556,1,985,700,1,800,600,"",0,true]`, "1000x700"},
		{"a desktop page a pixel larger than its window", `[757,557,756,556,1,757,557,1,800,600,"",0,false]`, "757x557"},
		{"a desktop page with a scrollbar, zoomed in", `[1000,700,756,556,1,492.5,350,2,800,600,"",0,true]`, "1000x700"},
		{"a desktop page its window's size less a scrollbar", `[771,556,756,556,1,756,556,1,800,600,"",0,true]`, "771x556"},
		{"less a scrollbar and a pixel", `[770,555,756,556,1,755,555,1,800,600,"",0,true]`, "770x555"},
		{"less both scrollbars", `[771,571,756,556,1,756,556,1,800,600,"",0,true]`, "771x571"},
		{"less a scrollbar, zoomed in", `[771,556,756,556,1,378,278,2,800,600,"",0,true]`, "771x556"},
	} {
		if r, err := parseView(answer(more(tc.raw))); err != nil || fmt.Sprintf("%dx%d", r.W, r.H) != tc.want {
			t.Errorf("%s: %+v %v, want %s", tc.name, r, err, tc.want)
		}
	}
	for _, bad := range []*proto.RuntimeEvaluateResult{nil, {}, answer(`[1,2]`), answer(more(`[0,0,0,0,0,0,0,1,0,0,"",0,false]`))} {
		if _, err := parseView(bad); err == nil {
			t.Errorf("%+v was read", bad)
		}
	}
}

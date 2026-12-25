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
type fakeView struct {
	mu       sync.Mutex
	events   chan *rodcdp.Event
	win      pageSize
	frame    pageSize
	force    *fakeMetrics // in force, whoever set it
	last     *fakeMetrics // what this driver's session last sent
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
}

func (f *fakeView) Event() <-chan *rodcdp.Event { return f.events }

func (f *fakeView) Call(ctx context.Context, _, method string, params interface{}) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	switch method {
	case "Runtime.evaluate":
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
			return json.Marshal(map[string]any{"result": map[string]any{"type": "object", "value": f.page}})
		}
		w, h, ow, oh, ratio := f.win.w-f.frame.w, f.win.h-f.frame.h, f.win.w, f.win.h, 1.0
		m := f.force
		if m == nil && len(f.between) > 0 {
			m, f.between = &f.between[0], f.between[1:]
		}
		if m != nil {
			w, h = m.W, m.H
			if m.Ratio > 0 {
				ratio = m.Ratio
			}
			if m.Mobile {
				ow, oh = w, h
			}
		}
		return json.Marshal(map[string]any{"result": map[string]any{"type": "object", "value": []any{w, h, ow, oh, ratio, w, h, 1, 800, 600, "landscape-primary", 0, false}}})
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
			f.force = &m
		}
		f.last = &m
	case "Emulation.clearDeviceMetricsOverride":
		f.calls = append(f.calls, "clear")
		if f.busy {
			f.pending = nil
			return f.unanswered(ctx)
		}
		f.last, f.force = nil, nil
	case "Browser.getWindowForTarget":
		return json.Marshal(map[string]any{"windowId": 1, "bounds": map[string]any{"width": f.win.w, "height": f.win.h}})
	case "Page.getLayoutMetrics":
		return json.Marshal(map[string]any{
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
	f.force, f.last = f.pending, f.pending
}

// other sets the page's metrics as another DevTools client does; nil lets go.
func (f *fakeView) other(m *fakeMetrics) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.force = m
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
	t.Cleanup(func() { cancel(); close(f.events) })
	d := &Driver{browser: b, page: p, stopCh: make(chan struct{}), tabLabels: map[string]*rod.Page{}, own: own, viewportW: own.W, viewportH: own.H}
	if err := d.firstView(p); err != nil {
		t.Fatal(err)
	}
	f.take()
	return d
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
	d.tabs[d.page.TargetID].frame = nil
	d.tabs[d.page.TargetID].sent = nil
	f.with(func() { f.force, f.last = nil, nil })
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
	wantCalls(t, f, "set 756x469 r1 mfalse")
	wantView(t, d, 756, 469)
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

// F13: a page that does not answer, and metrics the browser refuses, leave
// the step to run with the last view.
func TestFollowViewport_NeverFailsAStep(t *testing.T) {
	shortReads(t, 50*time.Millisecond, 20*time.Millisecond)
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
	mustOK(t, "a tap with the metrics refused", tap("300, 100"))
	wantView(t, d, 390, 844)
	f.with(func() { f.refuse = nil })
	f.take()
	mustOK(t, "a tap once they are taken", tap("1171, 100"))
	wantCalls(t, f, "set 1440x900 r1 mfalse")

	// A wait that ends by itself is not a stall for the missed read.
	f.with(func() { f.silent = true })
	d.config.StallTimeout = 20 * time.Millisecond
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
	shortReads(t, 100*time.Millisecond, 20*time.Millisecond)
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

	stuck := &stuckStep{name: "tapOn", done: make(chan struct{})}
	d.stall.mu.Lock()
	d.stall.stuck = stuck
	d.stall.mu.Unlock()
	d.followForViewer(context.Background())
	close(stuck.done)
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
		// Again: Chromium would skip the same metrics.
		mustOK(t, "landscape again", turn(d, "LANDSCAPE_LEFT"))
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
	t.Run("measures a window once", func(t *testing.T) {
		for _, own := range []viewport{{W: 1280, H: 800}, {W: 756, H: 469}} {
			f := chromeWindow()
			d := viewDriver(t, f, own)
			tab := d.tabs[d.page.TargetID]
			tab.frame, tab.sent = nil, nil
			f.with(func() { f.force, f.last = nil, nil })
			mustOK(t, "landscape", turn(d, "LANDSCAPE"))
			wantCalls(t, f, fmt.Sprintf("set 757x557 r0 mfalse; clear; set %dx%d r0 mfalse", own.W, own.H))
			if tab.frame == nil || *tab.frame != f.frame {
				t.Errorf("frame = %+v", tab.frame)
			}
			mustOK(t, "portrait", turn(d, "PORTRAIT"))
			wantCalls(t, f, fmt.Sprintf("set %dx%d r0 mfalse", own.H, own.W))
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
	// A cleared page passes through the size another client had given it.
	for _, was := range []fakeMetrics{{W: 390, H: 844, Mobile: true}, {W: 1440, H: 900}, {W: 390, H: 300, Ratio: 2}, {W: 390, H: 300}} {
		t.Run(fmt.Sprintf("measures past another client's %+v", was), func(t *testing.T) {
			f := chromeWindow()
			d := viewDriver(t, f, phone)
			tab := d.tabs[d.page.TargetID]
			tab.frame, tab.sent = nil, nil
			f.with(func() { f.between = []fakeMetrics{was, was} })
			if err := d.setOwn(viewport{W: 1024, H: 700}); err != nil {
				t.Fatal(err)
			}
			if tab.frame == nil || *tab.frame != f.frame {
				t.Errorf("frame = %+v, want %+v", tab.frame, f.frame)
			}
		})
	}
	t.Run("a page that stops answering while it is measured", func(t *testing.T) {
		shortReads(t, 60*time.Millisecond, 20*time.Millisecond)
		f := chromeWindow()
		d := viewDriver(t, f, phone)
		tab := d.tabs[d.page.TargetID]
		tab.frame, tab.sent = nil, nil
		f.with(func() { f.silent = true })
		start := time.Now()
		if r := turn(d, "LANDSCAPE"); r.Success {
			t.Error("it succeeded")
		}
		if took := time.Since(start); took > time.Second {
			t.Errorf("it took %s", took)
		}
		wantCalls(t, f, "set 757x557 r0 mfalse; clear")
		if tab.frame != nil || d.own != phone {
			t.Errorf("frame %+v, own %+v", tab.frame, d.own)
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
	// 757 is the measurement of its frame, whose size is cleared at once.
	for lateW, want := range map[int]string{800: "clear", 757: "set 756x469 r1 mfalse"} {
		t.Run(fmt.Sprintf("a window the page opened, busy at %d", lateW), func(t *testing.T) {
			d, f := refused(t, phone, lateW, func(d *Driver, f *fakeView) {
				viewportReadWait = 300 * time.Millisecond // the frame is measured first
				tab := d.tabs[d.page.TargetID]
				tab.frame, tab.sent = nil, nil
				f.with(func() { f.force, f.last = nil, nil })
			})
			follow(t, d)
			wantCalls(t, f, want)
			wantView(t, d, 756, 469)
			if d.tabs[d.page.TargetID].frame != nil {
				t.Error("the window counts as sized")
			}
			follow(t, d)
			wantCalls(t, f, "")
		})
	}
}

// A desktop page with a scrollbar keeps its size while it is pinch-zoomed.
func TestFollowViewport_AZoomedPage(t *testing.T) {
	f := chromeWindow()
	d := viewDriver(t, f, viewport{W: 1000, H: 700})
	f.with(func() {
		f.page = []any{1000, 700, 756, 556, 1, 492.5, 350, 2, 800, 600, "landscape-primary", 0, true}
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
	tab := d.tabs[d.page.TargetID]
	tab.frame, tab.sent = nil, nil
	f.with(func() { f.force, f.last = nil, nil })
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
	r, err := parseView(answer(`[980,2121,390,844,3,980,2121,0.39795918,390,844,"portrait-primary",0,false]`))
	if err != nil || r.W != 390 || r.H != 844 || r.innerW != 980 || r.orientation.Type != proto.EmulationScreenOrientationTypePortraitPrimary {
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
		if r, err := parseView(answer(tc.raw)); err != nil || fmt.Sprintf("%dx%d", r.W, r.H) != tc.want {
			t.Errorf("%s: %+v %v, want %s", tc.name, r, err, tc.want)
		}
	}
	for _, bad := range []*proto.RuntimeEvaluateResult{nil, {}, answer(`[1,2]`), answer(`[0,0,0,0,0,0,0,1,0,0,"",0,false]`)} {
		if _, err := parseView(bad); err == nil {
			t.Errorf("%+v was read", bad)
		}
	}
}

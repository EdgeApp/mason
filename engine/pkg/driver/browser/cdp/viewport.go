package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The driver follows its page's viewport.
//
// A page has one set of device metrics: the last DevTools session to set
// them wins, and when a session that set them clears them or detaches, the
// page falls to its window's content size. So another DevTools client (a
// test harness's puppeteer) can resize the page this driver works on. The
// driver reads the page's size before each step that uses it
// (followForStep), before a screenshot, a recording and a viewer's stream,
// and compares it with what it last sent the tab (followLocked):
//
//   - Another client's size is adopted: the driver sends the same metrics
//     on its own session. The page sees no change, and this session's
//     captures, which use the metrics their own session last sent, have the
//     page's size.
//   - A page that fell to its window's content size was let go: it goes
//     back to the session's own viewport (Driver.own).
//
// Following never fails a step. A page that does not answer in time leaves
// the last known view in place.
//
// followMu guards own and tabs, and is held for a follow, for a resize
// (setOwn) and while a capture lays the page out at its content size, so
// none of them reads another's temporary layout. It is taken before viewMu
// and the screencast's locks, never after them.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// viewportReadWait bounds a whole follow: the wait for followMu, the read
// and the send. leaveReadWait is the limit of a follow that must not hold
// up what comes next: a step that leaves the page or changes the tab, and a
// viewer.
var (
	viewportReadWait = 2 * time.Second
	leaveReadWait    = 100 * time.Millisecond
)

// viewportPoll is the pause between two reads of a page that is changing
// size.
const viewportPoll = 10 * time.Millisecond

// viewportSettle is how long a page whose metrics were cleared reports one
// size before that is taken for its window's: Chromium takes up to about
// 90 ms to get there, through the size another client had given the page.
// Tests shorten it.
var viewportSettle = 200 * time.Millisecond

// errFollowBusy is a follow that did not get followMu in time.
var errFollowBusy = errors.New("another read or resize of the page is running")

// viewport is a page's size in CSS pixels, with its pixel ratio (0 is the
// browser's own) and whether it has a mobile layout.
type viewport struct {
	W, H   int
	Ratio  float64
	Mobile bool
}

// viewReading is what a page reports of its size.
type viewReading struct {
	W, H             int // the viewport, scrollbars included
	innerW, innerH   int
	outerW, outerH   int
	ratio            float64
	screenW, screenH int
	orientation      proto.EmulationScreenOrientation
}

// pageSize is a width and a height.
type pageSize struct{ w, h int }

// sentMetrics are device metrics this driver sent a tab. The screen's size
// and orientation are set only when they came from a reading.
type sentMetrics struct {
	viewport
	screenW, screenH int
	orientation      proto.EmulationScreenOrientation
}

// tabView is what the driver knows of one tab's size.
type tabView struct {
	sent    *sentMetrics // what the tab holds from this session, nil for none
	adopted bool         // sent is another client's size
	unsure  bool         // this session's metrics may not be sent: an answer is missing, or they were refused
	tried   *viewport    // the metrics last given to the browser, answered or not
	refused *refusal     // a resize the page did not take in time, to be undone
	restore bool         // a capture did not put sent back
	window  pageSize     // the real window's outer size, zero until known
	frame   *pageSize    // outer less inner, nil on a tab the driver never sized
}

// heldMetrics are the metrics a tab held at one time, nil for none.
type heldMetrics struct {
	sent    *sentMetrics
	adopted bool
}

// refusal is a resize that failed: what the tab held before it, and the
// last size it asked for, which the page may still take.
type refusal struct {
	before heldMetrics
	size   viewport
}

// view is the current view's size: the page's, as last followed.
func (d *Driver) view() (w, h int) {
	_, w, h = d.pageView()
	return w, h
}

// lockFollow takes followMu, waiting for it until ctx ends.
func (d *Driver) lockFollow(ctx context.Context) error {
	d.followOnce.Do(func() { d.followMu = make(chan struct{}, 1) })
	select {
	case d.followMu <- struct{}{}:
		return nil
	default:
	}
	select {
	case d.followMu <- struct{}{}:
		return nil
	case <-ctx.Done():
		return errFollowBusy
	}
}

// tryLockFollow takes followMu only when it is free.
func (d *Driver) tryLockFollow() bool {
	d.followOnce.Do(func() { d.followMu = make(chan struct{}, 1) })
	select {
	case d.followMu <- struct{}{}:
		return true
	default:
		return false
	}
}

func (d *Driver) unlockFollow() { <-d.followMu }

// readViewScript reads everything a follow needs in one evaluation. Its last
// value is whether scrollbars take room from the page, which only a desktop
// page's do: the root is then smaller than innerWidth x innerHeight while the
// layout is innerWidth wide. On a mobile page a smaller root comes with a
// layout narrower than innerWidth. Its height may round a pixel off.
const readViewScript = `(() => {
	const v = window.visualViewport, o = screen.orientation || {};
	const root = document.scrollingElement || document.documentElement;
	const bars = matchMedia('(min-width: ' + (innerWidth - 0.9) + 'px) and (max-width: ' + (innerWidth + 0.9) + 'px)').matches &&
		(root.clientWidth < innerWidth || root.clientHeight < innerHeight - 1);
	return [innerWidth, innerHeight, outerWidth, outerHeight, devicePixelRatio,
		v ? v.width : innerWidth, v ? v.height : innerHeight, v ? v.scale : 1,
		screen.width, screen.height, o.type || '', o.angle || 0, bars];
})()`

// orientationTypes are CDP's names of screen.orientation.type.
var orientationTypes = map[string]proto.EmulationScreenOrientationType{
	"portrait-primary":    proto.EmulationScreenOrientationTypePortraitPrimary,
	"portrait-secondary":  proto.EmulationScreenOrientationTypePortraitSecondary,
	"landscape-primary":   proto.EmulationScreenOrientationTypeLandscapePrimary,
	"landscape-secondary": proto.EmulationScreenOrientationTypeLandscapeSecondary,
}

// readView reads the page's size. A page between two documents has no
// script context for a moment: it is asked again until ctx ends.
func readView(ctx context.Context, page *rod.Page) (viewReading, error) {
	p := page.Context(ctx)
	for {
		res, err := proto.RuntimeEvaluate{Expression: readViewScript, ReturnByValue: true}.Call(p)
		switch {
		case err == nil:
			return parseView(res)
		case ctx.Err() != nil:
			return viewReading{}, ctx.Err()
		case !strings.Contains(err.Error(), "context"):
			return viewReading{}, err
		}
		if err := pause(ctx); err != nil {
			return viewReading{}, err
		}
	}
}

// pause waits viewportPoll, or until ctx ends.
func pause(ctx context.Context) error {
	t := time.NewTimer(viewportPoll)
	defer t.Stop()
	select {
	case <-t.C:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// parseView reads readViewScript's answer.
func parseView(res *proto.RuntimeEvaluateResult) (viewReading, error) {
	none := errors.New("the page did not report its size")
	if res == nil || res.Result == nil {
		return viewReading{}, none
	}
	v := res.Result.Value.Arr()
	if len(v) != 13 {
		return viewReading{}, none
	}
	r := viewReading{
		innerW: v[0].Int(), innerH: v[1].Int(), outerW: v[2].Int(), outerH: v[3].Int(), ratio: v[4].Num(),
		screenW: v[8].Int(), screenH: v[9].Int(),
		orientation: proto.EmulationScreenOrientation{Type: orientationTypes[v[10].Str()], Angle: v[11].Int()},
	}
	// innerWidth is a desktop page's width at any zoom, scrollbars included.
	// A mobile page's is its layout's, which may be wider than the screen at
	// any page scale. Its visual viewport times the scale is the emulated
	// size, which is then the outer size too, give or take a pixel. With
	// scrollbars, a desktop page's is its size less theirs, which may happen
	// to be its window's.
	r.W, r.H = r.innerW, r.innerH
	scaled := func(n float64) int { return int(math.Round(n * v[7].Num())) }
	w, h := scaled(v[5].Num()), scaled(v[6].Num())
	if bars := v[12].Bool(); !bars && (w != r.innerW || h != r.innerH) && withinOne(w, r.outerW) && withinOne(h, r.outerH) {
		r.W, r.H = r.outerW, r.outerH
	}
	if r.W <= 0 || r.H <= 0 || r.ratio <= 0 {
		return viewReading{}, none
	}
	return r, nil
}

func withinOne(a, b int) bool { return a-b <= 1 && b-a <= 1 }

// sameRatio compares two pixel ratios, 0 being the browser's own. One that
// was never learned matches any.
func (d *Driver) sameRatio(a, b float64) bool {
	if a == 0 {
		a = d.ownRatio
	}
	if b == 0 {
		b = d.ownRatio
	}
	return a == 0 || b == 0 || math.Abs(a-b) < 1e-3
}

// isMobile reports whether the page r was read from has a mobile layout,
// from its outer size: a mobile page's is the emulated size, any other's
// the real window's, which is noted. A page exactly as large as its window
// cannot tell: it is what this driver last sent it.
func (d *Driver) isMobile(tab *tabView, r viewReading) bool {
	outer, size := pageSize{r.outerW, r.outerH}, pageSize{r.W, r.H}
	if outer != size {
		tab.window = outer
		return false
	}
	if tab.window != (pageSize{}) && size != tab.window {
		return true
	}
	s := tab.sent
	return s != nil && s.W == r.W && s.H == r.H && d.sameRatio(s.Ratio, r.ratio) && s.Mobile
}

// tabOf is page's tabView, made on first use. followMu is held.
func (d *Driver) tabOf(ctx context.Context, page *rod.Page) *tabView {
	if d.tabs == nil {
		d.tabs = map[proto.TargetTargetID]*tabView{}
	}
	tab := d.tabs[page.TargetID]
	if tab == nil {
		tab = &tabView{}
		d.tabs[page.TargetID] = tab
	}
	if tab.window == (pageSize{}) {
		if w, err := d.windowSize(ctx, page); err == nil {
			tab.window = w
		}
	}
	return tab
}

// windowSize is the outer size of page's real window, whatever a client
// emulates. The browser answers it, not the page.
func (d *Driver) windowSize(ctx context.Context, page *rod.Page) (pageSize, error) {
	res, err := proto.BrowserGetWindowForTarget{TargetID: page.TargetID}.Call(d.browser.Context(ctx))
	if err != nil {
		return pageSize{}, err
	}
	if res.Bounds == nil || res.Bounds.Width == nil || res.Bounds.Height == nil {
		return pageSize{}, errors.New("the browser did not report the window's size")
	}
	return pageSize{*res.Bounds.Width, *res.Bounds.Height}, nil
}

// forgetView drops a closed tab.
func (d *Driver) forgetView(page *rod.Page) {
	ctx, cancel := context.WithTimeout(context.Background(), leaveReadWait)
	defer cancel()
	if d.lockFollow(ctx) != nil {
		return // the entry of a closed tab is never read again
	}
	defer d.unlockFollow()
	delete(d.tabs, page.TargetID)
}

// override is m as CDP takes it.
func (m sentMetrics) override() proto.EmulationSetDeviceMetricsOverride {
	o := proto.EmulationSetDeviceMetricsOverride{Width: m.W, Height: m.H, DeviceScaleFactor: m.Ratio, Mobile: m.Mobile}
	if m.screenW > 0 && m.screenH > 0 {
		o.ScreenWidth, o.ScreenHeight = &m.screenW, &m.screenH
	}
	if m.orientation.Type != "" {
		orientation := m.orientation
		o.ScreenOrientation = &orientation
	}
	return o
}

// asRead is the metrics that lay a page out as r found it.
func (r viewReading) asRead(mobile bool) sentMetrics {
	return sentMetrics{
		viewport: viewport{W: r.W, H: r.H, Ratio: r.ratio, Mobile: mobile},
		screenW:  r.screenW, screenH: r.screenH, orientation: r.orientation,
	}
}

// send gives a tab metrics. One with no answer is not recorded, so the next
// follow sends it again.
func (tab *tabView) send(ctx context.Context, page *rod.Page, m sentMetrics, adopted bool) error {
	tab.unsure, tab.tried = true, &m.viewport
	if err := m.override().Call(page.Context(ctx)); err != nil {
		return err
	}
	tab.unsure, tab.restore, tab.refused, tab.sent, tab.adopted = false, false, nil, &m, adopted
	return nil
}

// clear takes this session's metrics off a tab.
func (tab *tabView) clear(ctx context.Context, page *rod.Page) error {
	tab.unsure = true
	if err := (proto.EmulationClearDeviceMetricsOverride{}).Call(page.Context(ctx)); err != nil {
		return err
	}
	tab.unsure, tab.restore, tab.refused, tab.sent, tab.adopted = false, false, nil, nil, false
	return nil
}

// refuse notes that a resize failed on a tab that held before. The page may
// still take the size later, once it is free, so takeBack undoes it then.
func (tab *tabView) refuse(before heldMetrics) {
	if tab.tried == nil || !tab.unsure && tab.sent == before.sent {
		return // nothing of the resize was left on the tab
	}
	tab.sent, tab.adopted = before.sent, before.adopted
	tab.unsure, tab.refused = true, &refusal{before, *tab.tried}
}

// takeBack gives a tab whose last resize failed what it held before, when r
// shows the page at the size of that resize or still at the one before, and
// answers what the page then reports. At any other size another client has
// resized the page or let go of it, which followLocked handles. followMu is
// held.
func (d *Driver) takeBack(ctx context.Context, page *rod.Page, tab *tabView, r viewReading) (viewReading, error) {
	at := func(v viewport) bool { return v.W == r.W && v.H == r.H && d.sameRatio(v.Ratio, r.ratio) }
	before, tried := tab.refused.before, tab.refused.size
	if !at(tried) && (before.sent == nil || !at(before.sent.viewport)) {
		return r, nil
	}
	if before.sent != nil {
		m := *before.sent
		if err := tab.send(ctx, page, m, before.adopted); err != nil {
			return r, err
		}
		return waitView(ctx, page, func(r viewReading) bool { return r.W == m.W && r.H == m.H })
	}
	// A window the page opened falls to its own size, which may be the one
	// that was tried.
	if err := tab.clear(ctx, page); err != nil {
		return r, err
	}
	settle, cancel := context.WithTimeout(ctx, viewportSettle)
	defer cancel()
	now, err := waitView(settle, page, func(r viewReading) bool { return r.W != tried.W || r.H != tried.H })
	if err != nil && now.W == 0 {
		return r, err
	}
	return now, nil
}

// firstView learns, on the first tab and before any metrics are sent, the
// browser's own pixel ratio and the frame of the windows it opens tabs in,
// then gives the tab the session's own viewport.
func (d *Driver) firstView(page *rod.Page) error {
	ctx, cancel := context.WithTimeout(page.GetContext(), viewportReadWait)
	defer cancel()
	if err := d.lockFollow(ctx); err != nil {
		return err
	}
	defer d.unlockFollow()
	tab := d.tabOf(ctx, page)
	if r, err := readView(ctx, page); err != nil {
		log.Printf("[browser] the first tab did not report its size: %v", err)
	} else {
		d.ownRatio = r.ratio
		d.tabFrame = &pageSize{r.outerW - r.innerW, r.outerH - r.innerH}
		tab.window = pageSize{r.outerW, r.outerH}
	}
	tab.frame = d.tabFrame
	// The browser may still be starting: this send has no limit of its own.
	return tab.send(page.GetContext(), page, sentMetrics{viewport: d.own}, false)
}

// sizeNewTab gives a tab openTab made the session's own viewport. It opens
// in the same kind of window as the first tab, so it has that one's frame.
func (d *Driver) sizeNewTab(page *rod.Page) error {
	ctx, cancel := context.WithTimeout(page.GetContext(), viewportReadWait)
	defer cancel()
	if err := d.lockFollow(ctx); err != nil {
		return err
	}
	defer d.unlockFollow()
	tab := d.tabOf(ctx, page)
	tab.frame = d.tabFrame
	return tab.send(ctx, page, sentMetrics{viewport: d.own}, false)
}

// showOwn makes the session's own viewport the current view, for a tab that
// was just given it.
func (d *Driver) showOwn(page *rod.Page) {
	ctx, cancel := context.WithTimeout(context.Background(), viewportReadWait)
	defer cancel()
	if d.lockFollow(ctx) != nil {
		return
	}
	defer d.unlockFollow()
	d.setView(page, d.own.W, d.own.H)
}

// setView makes w×h the current view while page is still the current tab,
// and restarts a running screencast at that size when it changed.
func (d *Driver) setView(page *rod.Page, w, h int) {
	d.viewMu.Lock()
	current := d.page != nil && page != nil && d.page.TargetID == page.TargetID
	changed := current && (d.viewportW != w || d.viewportH != h)
	if changed {
		d.viewportW, d.viewportH = w, h
	}
	d.viewMu.Unlock()
	if changed {
		d.resizeScreencast(w, h)
	}
}

// followViewport reads page's size and brings the driver and the page into
// line (the file comment). ctx bounds all of it.
func (d *Driver) followViewport(ctx context.Context, page *rod.Page) error {
	if err := d.lockFollow(ctx); err != nil {
		return err
	}
	defer d.unlockFollow()
	return d.followLocked(ctx, page)
}

// followLocked is followViewport with followMu held.
func (d *Driver) followLocked(ctx context.Context, page *rod.Page) error {
	tab := d.tabOf(ctx, page)
	if tab.restore && tab.sent != nil {
		if err := tab.send(ctx, page, *tab.sent, tab.adopted); err != nil {
			return err
		}
	}
	r, err := readView(ctx, page)
	if err != nil {
		return err
	}
	if tab.refused != nil {
		if r, err = d.takeBack(ctx, page, tab, r); err != nil {
			return err
		}
	}
	mobile := d.isMobile(tab, r)
	is := func(v viewport) bool {
		return v.W == r.W && v.H == r.H && v.Mobile == mobile && d.sameRatio(v.Ratio, r.ratio)
	}
	asSent := tab.refused == nil && tab.sent != nil && is(tab.sent.viewport) &&
		(!tab.adopted || tab.sent.screenW == r.screenW && tab.sent.screenH == r.screenH)
	own := sentMetrics{viewport: d.own}

	switch {
	case tab.frame == nil:
		// A window the page opened itself keeps its size. Metrics go to it
		// only where a capture would otherwise differ from the page.
		if !asSent && (tab.refused != nil || tab.sent != nil || mobile || !d.sameRatio(r.ratio, 0)) {
			if err := tab.send(ctx, page, r.asRead(mobile), true); err != nil {
				return err
			}
		}
		d.setView(page, r.W, r.H)
		return nil
	case asSent && (tab.adopted || tab.sent.viewport == d.own):
		d.setView(page, r.W, r.H)
		return nil
	case asSent, is(d.own):
		// The own viewport changed while another tab was current, or an
		// earlier send of it had no answer.
	case !mobile && d.sameRatio(r.ratio, 0) && r.innerW+tab.frame.w == r.outerW && r.innerH+tab.frame.h == r.outerH:
		// Let go. Chromium skips metrics equal to the ones this session last
		// sent, so they are cleared before they are sent again.
		if err := tab.clear(ctx, page); err != nil {
			return err
		}
	default:
		if err := tab.send(ctx, page, r.asRead(mobile), true); err != nil {
			return err
		}
		d.setView(page, r.W, r.H)
		return nil
	}
	if err := tab.send(ctx, page, own, false); err != nil {
		return err
	}
	d.setView(page, d.own.W, d.own.H)
	return nil
}

// follow runs followViewport on page within limit, and reports whether it
// was done. A page with a dialog open answers nothing until the dialog is
// answered, so it is not asked.
func (d *Driver) follow(page *rod.Page, limit time.Duration) bool {
	if page == nil {
		return true
	}
	if d.openDialog(page) != nil {
		return true
	}
	ctx, cancel := context.WithTimeout(page.GetContext(), limit)
	defer cancel()
	if err := d.followViewport(ctx, page); err != nil {
		w, h := d.view()
		log.Printf("[browser] the page's size was not read, taking it as %dx%d: %v", w, h, err)
		return false
	}
	return true
}

// followForViewer follows the current page for a viewer that is about to
// start, on the viewer's goroutine. It does nothing while a step, a capture
// or a dialog has the page.
func (d *Driver) followForViewer(ctx context.Context) {
	page, _, _ := d.pageView()
	if page == nil || d.stuckName() != "" || d.openDialog(page) != nil || !d.tryLockFollow() {
		return
	}
	defer d.unlockFollow()
	ctx, cancel := context.WithTimeout(ctx, leaveReadWait)
	defer cancel()
	if err := d.followLocked(ctx, page); err != nil {
		log.Printf("[browser] the page's size was not read for a viewer: %v", err)
	}
}

// stepFollow is how a step follows the page's viewport.
type stepFollow int

const (
	// followFull reads the page before the step, within viewportReadWait.
	followFull stepFollow = iota
	// followNone leaves the page alone: the step answers a dialog, or
	// neither uses the viewport nor waits for the page's main thread, so a
	// busy page must not hold it up.
	followNone
	// followLeaving is a step that leaves the page: a read within
	// leaveReadWait, so the new document loads at the right size, and one
	// more after the step when that one was missed.
	followLeaving
	// followTab is a step that changes the current tab, and follows the
	// one it made current itself, within leaveReadWait.
	followTab
)

// viewportFollow says how step follows the viewport.
func viewportFollow(step flow.Step) stepFollow {
	if isDialogStep(step) {
		return followNone
	}
	switch step.(type) {
	case *flow.SetClipboardStep, *flow.HideKeyboardStep,
		*flow.GetConsoleLogsStep, *flow.ClearConsoleLogsStep, *flow.AssertNoJSErrorsStep,
		*flow.MockNetworkStep, *flow.BlockNetworkStep, *flow.SetNetworkConditionsStep, *flow.WaitForRequestStep, *flow.ClearNetworkMocksStep,
		*flow.SetCookiesStep, *flow.GetCookiesStep, *flow.SetLocationStep,
		*flow.GrantPermissionsStep, *flow.ResetPermissionsStep, *flow.WaitForDownloadStep,
		*flow.StartRecordingStep, *flow.StopRecordingStep,
		// Refused on the browser, or openTab, which gives the new tab the
		// session's own viewport.
		*flow.SetAirplaneModeStep, *flow.ToggleAirplaneModeStep, *flow.TravelStep, *flow.AddMediaStep,
		*flow.ClearKeychainStep, *flow.SetPermissionsStep, *flow.ExtractTextWithAIStep,
		*flow.OpenTabStep:
		return followNone
	case *flow.OpenLinkStep, *flow.OpenBrowserStep, *flow.LaunchAppStep, *flow.BackStep,
		*flow.StopAppStep, *flow.KillAppStep, *flow.ClearStateStep:
		return followLeaving
	case *flow.SwitchTabStep, *flow.CloseTabStep:
		return followTab
	}
	return followFull
}

// followWait is the time following may add to step, which its stall limit
// allows for.
func followWait(step flow.Step) time.Duration {
	var wait time.Duration
	switch viewportFollow(step) {
	case followNone:
		return 0
	case followLeaving:
		wait = 2 * leaveReadWait
	case followTab:
		wait = leaveReadWait
	default:
		wait = viewportReadWait
	}
	switch step.(type) {
	case *flow.SetOrientationStep, *flow.SetViewportStep: // setOwn's own limit
		wait += viewportReadWait
	case *flow.TakeScreenshotStep, *flow.AssertScreenshotStep: // withContentLayout's, on a page's own window
		wait += viewportReadWait
	}
	return wait
}

// followForStep follows the viewport before step runs, and returns what is
// to run with the step's result once it has.
func (d *Driver) followForStep(step flow.Step) (after func(*core.CommandResult)) {
	after = func(*core.CommandResult) {}
	switch viewportFollow(step) {
	case followFull:
		d.follow(d.page, viewportReadWait)
	case followLeaving:
		if !d.follow(d.page, leaveReadWait) {
			after = func(r *core.CommandResult) {
				if r != nil && r.Success {
					d.follow(d.page, leaveReadWait)
				}
			}
		}
	}
	return after
}

// waitView reads page until ok accepts what it reports, or ctx ends, and
// answers the last reading.
func waitView(ctx context.Context, page *rod.Page, ok func(viewReading) bool) (viewReading, error) {
	var last viewReading
	for {
		r, err := readView(ctx, page)
		if err != nil {
			return last, err
		}
		if last = r; ok(r) {
			return r, nil
		}
		if err := pause(ctx); err != nil {
			return last, err
		}
	}
}

// measureFrame learns how much larger page's window is than its content:
// it lays the page out a pixel larger each way than the window, clears that
// and reads the size the page falls to and stays at. The odd size makes the fall show
// whatever the page's size was. followMu is held.
func (d *Driver) measureFrame(ctx context.Context, page *rod.Page, tab *tabView) (_ *pageSize, err error) {
	win, err := d.windowSize(ctx, page)
	if err != nil {
		return nil, fmt.Errorf("read the window's size: %w", err)
	}
	defer func() {
		if err != nil {
			// ctx may be over: the metrics are taken back all the same.
			undo, cancel := context.WithTimeout(page.GetContext(), leaveReadWait)
			defer cancel()
			_ = tab.clear(undo, page)
		}
	}()
	odd := sentMetrics{viewport: viewport{W: win.w + 1, H: win.h + 1}}
	if err := tab.send(ctx, page, odd, false); err != nil {
		return nil, err
	}
	isOdd := func(r viewReading) bool { return r.W == odd.W && r.H == odd.H }
	if _, err := waitView(ctx, page, isOdd); err != nil {
		return nil, err
	}
	if err := tab.clear(ctx, page); err != nil {
		return nil, err
	}
	// Only a size the bare window can have, once it stays, is the window's.
	var size pageSize
	var since time.Time
	r, err := waitView(ctx, page, func(r viewReading) bool {
		if r.outerW != win.w || r.outerH != win.h || r.innerW > win.w || r.innerH > win.h || !d.sameRatio(r.ratio, 0) {
			size = pageSize{}
			return false
		}
		if now := (pageSize{r.innerW, r.innerH}); now != size {
			size, since = now, time.Now()
			return false
		}
		return time.Since(since) >= viewportSettle
	})
	if err != nil {
		return nil, err
	}
	tab.window = win
	return &pageSize{win.w - r.innerW, win.h - r.innerH}, nil
}

// setOwn resizes the current page to v and makes it the session's own
// viewport. When the page does not take it, the session keeps the one it
// had, and the next follow gives the page back what it held.
func (d *Driver) setOwn(v viewport) (err error) {
	page := d.page
	ctx, cancel := context.WithTimeout(page.GetContext(), viewportReadWait)
	defer cancel()
	if err := d.lockFollow(ctx); err != nil {
		return err
	}
	defer d.unlockFollow()
	tab := d.tabOf(ctx, page)
	before := heldMetrics{tab.sent, tab.adopted}
	defer func() {
		if err != nil {
			tab.refuse(before)
		}
	}()
	frame := tab.frame
	if frame == nil {
		f, err := d.measureFrame(ctx, page, tab)
		if err != nil {
			return fmt.Errorf("measure the page's window: %w", err)
		}
		frame = f
	}
	m := sentMetrics{viewport: v}
	if tab.unsure || tab.sent != nil && tab.sent.viewport == v {
		// Chromium skips metrics equal to the ones this session last sent.
		if err := tab.clear(ctx, page); err != nil {
			return err
		}
	}
	if err := tab.send(ctx, page, m, false); err != nil {
		return err
	}
	last, err := waitView(ctx, page, func(r viewReading) bool { return r.W == v.W && r.H == v.H })
	if err != nil {
		return fmt.Errorf("the page did not take the size %dx%d, it is at %dx%d: %w", v.W, v.H, last.W, last.H, err)
	}
	tab.frame = frame
	d.own = v
	d.setView(page, v.W, v.H)
	return nil
}

// setViewport gives the session, and so its current tab, another viewport of
// its own.
func (d *Driver) setViewport(step *flow.SetViewportStep) *core.CommandResult {
	v := viewport{W: step.Width, H: step.Height, Ratio: step.DeviceScaleFactor, Mobile: step.Mobile}
	if err := d.setOwn(v); err != nil {
		return errorResult(err, "Failed to set the viewport")
	}
	return successResult(fmt.Sprintf("Set viewport: %dx%d", v.W, v.H), nil)
}

// withContentLayout runs fn with page laid out as a whole-page screenshot
// shows it: at its content size, unscrolled, with fixed elements where the
// capture shows them.
//
// When the content fits the layout viewport (a fixed-height app screen, the
// usual case), the page already is that layout, and fn runs with the device
// metrics untouched. Otherwise the metrics the tab holds are sent with the
// content's size for fn, then sent again as they were: they are the page's
// own, another client's included, since the caller followed the page first.
//
// A tab without metrics is a window the page opened itself. Its temporary
// layout is cleared, which also drops a size another client gave it, so a
// size that does not come back by itself is sent.
func (d *Driver) withContentLayout(page *rod.Page, fn func() error) error {
	if err := d.lockFollow(page.GetContext()); err != nil {
		return err
	}
	defer d.unlockFollow()
	metrics, err := proto.PageGetLayoutMetrics{}.Call(page)
	if err != nil {
		return err
	}
	if metrics.CSSContentSize == nil {
		return errors.New("failed to get css content size")
	}
	if contentFits(metrics) {
		return fn()
	}
	ctx, cancel := context.WithTimeout(page.GetContext(), viewportReadWait)
	defer cancel()
	tab := d.tabOf(ctx, page)
	w, h := int(metrics.CSSContentSize.Width), int(metrics.CSSContentSize.Height)
	if held := tab.sent; held != nil {
		whole := contentLayout(held.override(), w, h)
		if err := whole.Call(page); err != nil {
			return err
		}
		defer func() {
			back := held.override()
			if err := back.Call(page); err != nil {
				tab.restore = true
				log.Printf("[browser] the page was not put back after a capture: %v", err)
			}
		}()
		return fn()
	}
	was, err := readView(ctx, page)
	if err != nil {
		return err
	}
	whole := contentLayout(proto.EmulationSetDeviceMetricsOverride{}, w, h)
	if err := whole.Call(page); err != nil {
		return err
	}
	defer d.dropContentLayout(page, tab, was, pageSize{w, h})
	return fn()
}

// dropContentLayout clears the temporary layout of a tab without metrics,
// and gives the page back the size it had when that was another client's.
func (d *Driver) dropContentLayout(page *rod.Page, tab *tabView, was viewReading, layout pageSize) {
	ctx, cancel := context.WithTimeout(page.GetContext(), viewportReadWait)
	defer cancel()
	err := tab.clear(ctx, page)
	if err == nil {
		var now viewReading
		now, err = waitView(ctx, page, func(r viewReading) bool { return r.W != layout.w || r.H != layout.h })
		if err == nil && (now.W != was.W || now.H != was.H) {
			err = tab.send(ctx, page, was.asRead(false), true)
		}
	}
	if err != nil {
		log.Printf("[browser] the page was not put back after a capture: %v", err)
	}
}

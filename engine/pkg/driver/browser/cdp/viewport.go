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
//   - A page that was let go goes back to the session's own viewport
//     (Driver.own). A window the page opened is left to itself.
//
// No CDP call says whether a client still holds the page, so whose finds out:
// the browser's view of the page (viewAt, setVisibleSize) moves a page that
// nobody holds and leaves one that is held alone. A page that draws nothing (a
// tab behind another, a headed window on a locked screen) takes no size from
// the view: atWindowsSize tells there.
//
// An adopted size stays on this session: a capture needs it there, and
// clearing it would take the size off the other client too. So a new document
// has it even when that client let go while the page was being left. The
// browser's view is then back at the window's size, which followLocked checks
// on each new document.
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

// viewportSettle is how long a page keeps a size this driver did not give it
// before that is taken for another client's: Chromium takes up to about 90 ms
// to move a page that was let go. Tests shorten it.
var viewportSettle = 200 * time.Millisecond

// frameWait bounds the wait for a page to draw. Tests shorten it.
var frameWait = 500 * time.Millisecond

// layoutRestoreWait bounds putting a page's layout back after a capture.
const layoutRestoreWait = 5 * time.Second

var (
	// errFollowBusy is a follow that did not get followMu in time.
	errFollowBusy = errors.New("another read or resize of the page is running")
	// errUnsettled is a follow whose limit was too short to tell whose the
	// page's new size is. The view has that size; the next follow settles it.
	errUnsettled = errors.New("the page's size has just changed")
)

// viewport is a page's size in CSS pixels, with its pixel ratio (0 is the
// browser's own) and whether it has a mobile layout.
type viewport struct {
	W, H   int
	Ratio  float64
	Mobile bool
}

// viewReading is what a page reports of its size. W, H and ratio are what
// device metrics would say, the browser's own zoom taken out.
type viewReading struct {
	W, H             int      // the viewport, scrollbars included
	points           pageSize // the same in the CSS pixels input and element bounds use
	outerW, outerH   int
	window           pageSize // the real window's outer size, read when outerW and outerH are the page's own, else zero
	ratio            float64
	screenW, screenH int
	orientation      proto.EmulationScreenOrientation
	display          float64 // the display's own pixel ratio, 0 when unknown
	scale            float64 // the view's size over the page's: the zoom, pinched or not
	doc              float64 // when the document began, which tells it from the next one
}

func (r viewReading) size() pageSize { return pageSize{r.W, r.H} }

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
	sized   bool         // the driver gave it the session's own viewport once: false on a window the page opened
	heldIn  heldIn       // where an adopted size was last seen held by its client
}

// heldIn is a document and the outer size of its window.
type heldIn struct {
	doc    float64
	window pageSize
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

// pointView is the current view in the CSS pixels that input and element
// bounds use. A mobile page laid out wider than its screen, and a zoomed one,
// have more or fewer of them than the viewport.
func (d *Driver) pointView() (w, h int) { return d.pointViewOf(d.page) }

// pointViewOf is pointView for any tab, as it was last followed.
func (d *Driver) pointViewOf(page *rod.Page) (w, h int) {
	d.viewMu.RLock()
	defer d.viewMu.RUnlock()
	if page != nil {
		if p, ok := d.points[page.TargetID]; ok {
			return p.w, p.h
		}
	}
	return d.viewportW, d.viewportH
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

// unlockFollow gives followMu up, then restarts a running screencast when
// the view changed under it: the browser may be slow to answer that.
func (d *Driver) unlockFollow() {
	refit := d.refit
	d.refit = false
	<-d.followMu
	if refit {
		d.fitScreencast()
	}
}

// readViewScript reads everything a follow needs in one evaluation, given the
// browser's zoom. A zoomed page's innerWidth is rounded, so its size without
// the zoom is found with media queries. bars is whether scrollbars take room
// from the page, which only a desktop page's do: the root is then smaller than
// innerWidth x innerHeight while the layout is innerWidth wide. On a mobile
// page a smaller root comes with a layout narrower than innerWidth. Its height
// may round a pixel off.
const readViewScript = `(z => {
	const v = window.visualViewport, o = screen.orientation || {};
	const root = document.scrollingElement || document.documentElement;
	const between = (side, from, to) => matchMedia('(min-' + side + ': ' + from + 'px) and (max-' + side + ': ' + to + 'px)').matches;
	const whole = (side, inner) => {
		if (z === 1) return inner;
		const near = Math.round(inner * z);
		for (let n = near - 1; n <= near + Math.ceil(z) + 1; n++) if (between(side, (n - 0.45) / z, (n + 0.45) / z)) return n;
		return near;
	};
	const bars = between('width', innerWidth - 0.9, innerWidth + 0.9) &&
		(root.clientWidth < innerWidth || root.clientHeight < innerHeight - 1);
	return [whole('width', innerWidth), whole('height', innerHeight), outerWidth, outerHeight, devicePixelRatio / z,
		v ? v.width : innerWidth, v ? v.height : innerHeight, (v ? v.scale : 1) * z,
		screen.width, screen.height, o.type || '', o.angle || 0, bars, innerWidth, innerHeight, !!v && Math.abs(v.scale - 1) > 0.001,
		performance.timeOrigin];
})(%g)`

// viewWorld is the isolated world readViewScript runs in, so that a page's
// own innerWidth (a script's global) is not read for the browser's.
const viewWorld = "mason-viewport"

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
		r, err := readViewOnce(p)
		switch {
		case err == nil:
			return r, nil
		case ctx.Err() != nil:
			return viewReading{}, ctx.Err()
		case !strings.Contains(err.Error(), "context") && !strings.Contains(err.Error(), "No frame"):
			return viewReading{}, err
		}
		if err := pause(ctx); err != nil {
			return viewReading{}, err
		}
	}
}

func readViewOnce(p *rod.Page) (viewReading, error) {
	metrics, err := proto.PageGetLayoutMetrics{}.Call(p)
	if err != nil {
		return viewReading{}, err
	}
	zoom, display := viewScales(metrics)
	world, err := proto.PageCreateIsolatedWorld{FrameID: p.FrameID, WorldName: viewWorld}.Call(p)
	if err != nil {
		return viewReading{}, err
	}
	res, err := proto.RuntimeEvaluate{
		Expression: fmt.Sprintf(readViewScript, zoom), ContextID: world.ExecutionContextID, ReturnByValue: true,
	}.Call(p)
	if err != nil {
		return viewReading{}, err
	}
	r, err := parseView(res)
	if err != nil {
		return r, err
	}
	r.display = display
	if r.size() == (pageSize{r.outerW, r.outerH}) {
		// isMobile then needs the window's size as it is now.
		if r.window, err = windowSize(p); err != nil {
			r.window = pageSize{}
		}
	}
	return r, p.GetContext().Err()
}

// viewScales is the browser's zoom of a page, and the pixel ratio of the
// display its window is on, 0 when the page does not tell. Device metrics
// change neither.
func viewScales(m *proto.PageGetLayoutMetricsResult) (zoom, display float64) {
	zoom = 1
	css := m.CSSVisualViewport
	if css == nil {
		return zoom, 0
	}
	if css.Zoom != nil && *css.Zoom > 0 {
		zoom = *css.Zoom
	}
	if m.VisualViewport != nil && css.ClientWidth > 0 {
		display = m.VisualViewport.ClientWidth / css.ClientWidth / zoom
	}
	return zoom, display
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
	if len(v) != 17 {
		return viewReading{}, none
	}
	r := viewReading{
		W: v[0].Int(), H: v[1].Int(), outerW: v[2].Int(), outerH: v[3].Int(), ratio: v[4].Num(), scale: v[7].Num(),
		screenW: v[8].Int(), screenH: v[9].Int(),
		orientation: proto.EmulationScreenOrientation{Type: orientationTypes[v[10].Str()], Angle: v[11].Int()},
		points:      pageSize{v[13].Int(), v[14].Int()},
		doc:         v[16].Num(),
	}
	// innerWidth is a desktop page's width at any page scale, scrollbars
	// included. A mobile page's is its layout's, which may be wider than the
	// screen at any page scale. Its visual viewport times the scale is the
	// emulated size, which is then the outer size too, give or take a pixel.
	// With scrollbars, a desktop page's is its size less theirs, which may
	// happen to be its window's.
	scaled := func(n float64) int { return int(math.Round(n * r.scale)) }
	w, h := scaled(v[5].Num()), scaled(v[6].Num())
	wide := !v[12].Bool() && (w != r.W || h != r.H) && withinOne(w, r.outerW) && withinOne(h, r.outerH)
	if wide {
		r.W, r.H = r.outerW, r.outerH
	}
	// Points are on what shows of the page.
	if wide || v[15].Bool() {
		r.points = pageSize{int(math.Round(v[5].Num())), int(math.Round(v[6].Num()))}
	}
	if r.W <= 0 || r.H <= 0 || r.ratio <= 0 {
		return viewReading{}, none
	}
	return r, nil
}

func withinOne(a, b int) bool { return a-b <= 1 && b-a <= 1 }

// sameRatio compares two pixel ratios, 0 being the display's own. One that
// is not known matches any.
func (r viewReading) sameRatio(a, b float64) bool {
	if a == 0 {
		a = r.display
	}
	if b == 0 {
		b = r.display
	}
	return a == 0 || b == 0 || math.Abs(a-b) < 1e-2
}

// at reports whether r is what a page with v reports.
func (r viewReading) at(v viewport) bool {
	return v.W == r.W && v.H == r.H && r.sameRatio(v.Ratio, r.ratio)
}

// isMobile reports whether the page r was read from has a mobile layout,
// from its outer size: a mobile page's is the emulated size, any other's
// the real window's. A page exactly as large as its window cannot tell: it is
// what this driver last sent it.
func (tab *tabView) isMobile(r viewReading) bool {
	if r.size() != (pageSize{r.outerW, r.outerH}) {
		return false
	}
	if r.window != (pageSize{}) && r.window != r.size() {
		return true
	}
	return tab.sent != nil && r.at(tab.sent.viewport) && tab.sent.Mobile
}

// emulated reports whether r itself shows that a client holds the page: a
// page nobody holds has a desktop layout at its display's pixel ratio.
func (tab *tabView) emulated(r viewReading) bool {
	return tab.isMobile(r) || !r.sameRatio(r.ratio, 0)
}

// asSent reports whether r is what this session last sent the tab.
func (tab *tabView) asSent(r viewReading) bool {
	return tab.refused == nil && tab.sent != nil && r.at(tab.sent.viewport) && tab.sent.Mobile == tab.isMobile(r) &&
		(!tab.adopted || tab.sent.screenW == r.screenW && tab.sent.screenH == r.screenH)
}

// viewAt reports whether the browser's own view of the page has r's size.
// The browser answers, not the page. No CDP call reads that size, but a tap
// from a source that does not exist is refused, once its point has been
// checked against the view and before anything is sent to the page. A
// browser that refuses it otherwise is taken to have the size.
func viewAt(ctx context.Context, page *rod.Page, r viewReading) bool {
	p := page.Context(ctx)
	outside := func(x, y float64) (out, known bool) {
		err := proto.InputSynthesizeTapGesture{X: x / r.scale, Y: y / r.scale, GestureSourceType: "none"}.Call(p)
		if err == nil {
			return false, false
		}
		out = strings.Contains(err.Error(), "out of bounds")
		return out, out || strings.Contains(err.Error(), "gestureSourceType")
	}
	w, h := float64(r.W), float64(r.H)
	for _, c := range []struct {
		x, y float64
		out  bool
	}{{w - 0.5, h - 0.5, false}, {w + 0.5, 0.5, true}, {0.5, h + 0.5, true}} {
		if out, known := outside(c.x, c.y); !known {
			return true
		} else if out != c.out {
			return false
		}
	}
	return true
}

// draws waits for the page to draw a few frames, by when a size its view had
// before has reached it, and reports whether it did within frameWait. A tab
// behind another draws none, nor does a headed window while the screen is locked.
func draws(ctx context.Context, page *rod.Page) bool {
	p := page.Context(ctx)
	world, err := proto.PageCreateIsolatedWorld{FrameID: page.FrameID, WorldName: viewWorld}.Call(p)
	if err != nil {
		return true
	}
	res, err := proto.RuntimeEvaluate{
		Expression: fmt.Sprintf(`new Promise(done => {
			const next = left => left ? requestAnimationFrame(() => next(left - 1)) : done(true);
			next(4);
			setTimeout(() => done(false), %d);
		})`, frameWait.Milliseconds()),
		ContextID: world.ExecutionContextID, ReturnByValue: true, AwaitPromise: true,
	}.Call(p)
	return err != nil || res.Result == nil || res.Result.Value.Bool()
}

// holder is who gave a page its size.
type holder int

const (
	heldByUs holder = iota
	heldByOther
	released
)

// whose finds out who gave the page the size r, which is not (or, adopted,
// may no longer be) the one this session holds it at, and answers the page's
// last reading.
//
// Metrics hide the browser's view from the page. So a page that takes a size
// given to its view is held by nobody, and one that does not within
// viewportSettle, and has drawn since, is held by another client. A page that
// draws nothing takes no size from its view either way; one let go is then
// told by a view that had left the page's size already, or by atWindowsSize. A
// client that keeps resizing the page holds it.
//
// The view is put back unless it had left the page's size: the next follow
// must see that too.
//
// The view of a window the page opened is left alone while this session has
// nothing on it. followMu is held.
func (d *Driver) whose(ctx context.Context, page *rod.Page, tab *tabView, r viewReading) (_ viewReading, by holder, err error) {
	setView := func(ctx context.Context, s pageSize) {
		if err := (proto.EmulationSetVisibleSize{Width: s.w, Height: s.h}).Call(page.Context(ctx)); err != nil && ctx.Err() == nil {
			log.Printf("[browser] the page's view was not resized: %v", err)
		}
	}
	nudges := map[pageSize]bool{}
	var nudged, wasAt, waited, drew bool
	defer func() {
		if len(nudges) > 0 && by != released && (wasAt || err == nil) {
			// ctx may be over: the view is put back all the same.
			undo, cancel := context.WithTimeout(page.GetContext(), leaveReadWait)
			defer cancel()
			setView(undo, r.size())
		}
	}()
	type state struct {
		pageSize
		ratio    float64
		emulated bool
	}
	var last state
	start := time.Now()
	since := start
	for {
		now := state{r.size(), r.ratio, tab.emulated(r)}
		switch {
		case !tab.adopted && tab.asSent(r):
			return r, heldByUs, nil
		case nudges[now.pageSize] && !now.emulated:
			return r, released, nil
		case now != last:
			last, since, nudged, waited = now, time.Now(), false, false
			if (tab.sized || tab.adopted) && !now.emulated {
				nudged, wasAt = true, viewAt(ctx, page, r)
				// No size a client that widens or narrows the page by
				// steps comes to.
				to := pageSize{r.W + 3, max(r.H-2, 1)}
				nudges[to] = true
				setView(ctx, to)
			}
		case nudged && !waited && time.Since(since) >= viewportSettle:
			waited, drew = true, draws(ctx, page) // then one more look
		case time.Since(since) >= viewportSettle, time.Since(start) >= 5*viewportSettle:
			if !waited || drew {
				return r, heldByOther, nil
			}
			if wasAt {
				if at, err := atWindowsSize(ctx, page, tab, r); err != nil {
					return r, heldByOther, err
				} else if !at {
					return r, heldByOther, nil
				}
			}
			return r, released, nil
		}
		err := pause(ctx)
		if err == nil {
			var next viewReading
			if next, err = readView(ctx, page); err == nil {
				r = next
			}
		}
		if err != nil {
			return r, heldByOther, errUnsettled
		}
	}
}

// atWindowsSize reports whether r, on a page that draws nothing, is the size
// of its window's content, where a page that was let go is. A page the window
// has no room for is not. For any other, this session's metrics are taken off:
// the browser's view then is at the window's size, whoever holds the page. A
// caller that finds the page held sends it its size again. followMu is held.
func atWindowsSize(ctx context.Context, page *rod.Page, tab *tabView, r viewReading) (bool, error) {
	window, err := windowSize(page.Context(ctx))
	if err != nil {
		return false, err
	}
	if r.W > window.w || r.H > window.h {
		return false, nil
	}
	if err := tab.clear(ctx, page); err != nil {
		return false, err
	}
	return viewAt(ctx, page, r), nil
}

// letGoBefore reports whether the page's document is one that has its adopted
// size r from this session alone: its client let go before it began. The
// browser's view, which that client had sized, is then not at r. The view
// leaves r also when the window is resized, so a page in one that was is not
// judged here. followMu is held.
func letGoBefore(ctx context.Context, page *rod.Page, tab *tabView, r viewReading) (viewReading, bool, error) {
	if r.doc == tab.heldIn.doc {
		return r, false, nil
	}
	window, err := windowSize(page.Context(ctx))
	if err != nil {
		return r, false, err
	}
	// The browser may not know the scale of a page that has just loaded.
	doc, start := r.doc, time.Now()
	for !viewAt(ctx, page, r) {
		if window != tab.heldIn.window {
			return r, false, nil
		}
		if time.Since(start) >= viewportSettle {
			return r, true, nil
		}
		if pause(ctx) != nil {
			return r, false, errUnsettled
		}
		next, err := readView(ctx, page)
		if err != nil {
			return r, false, errUnsettled
		}
		if r = next; !tab.asSent(r) || r.doc != doc {
			return r, false, nil
		}
	}
	tab.heldIn = heldIn{doc, window}
	return r, false, nil
}

// tabOf is page's tabView, made on first use. followMu is held.
func (d *Driver) tabOf(page *rod.Page) *tabView {
	if d.tabs == nil {
		d.tabs = map[proto.TargetTargetID]*tabView{}
	}
	tab := d.tabs[page.TargetID]
	if tab == nil {
		tab = &tabView{}
		d.tabs[page.TargetID] = tab
	}
	return tab
}

// windowSize is the outer size of page's real window, whatever a client
// emulates. The browser answers it, not the page.
func windowSize(page *rod.Page) (pageSize, error) {
	res, err := proto.BrowserGetWindowForTarget{TargetID: page.TargetID}.Call(page.Browser().Context(page.GetContext()))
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
	d.viewMu.Lock()
	delete(d.points, page.TargetID)
	d.viewMu.Unlock()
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

// putBack gives a tab what it held before a capture laid it out.
func (tab *tabView) putBack(ctx context.Context, page *rod.Page) error {
	tab.restore = true // until the browser has answered
	if tab.sent != nil {
		return tab.send(ctx, page, *tab.sent, tab.adopted)
	}
	return tab.clear(ctx, page)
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
	before, tried := tab.refused.before, tab.refused.size
	if !r.at(tried) && (before.sent == nil || !r.at(before.sent.viewport)) {
		return r, nil
	}
	if before.sent != nil {
		m := *before.sent
		if err := tab.send(ctx, page, m, before.adopted); err != nil {
			return r, err
		}
		return waitView(ctx, page, func(r viewReading) bool { return r.size() == pageSize{m.W, m.H} })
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

// sizeNewTab gives the first tab, or one openTab made, the session's own
// viewport. The browser may still be starting, so this has no limit of its
// own.
func (d *Driver) sizeNewTab(page *rod.Page) error {
	if err := d.lockFollow(page.GetContext()); err != nil {
		return err
	}
	defer d.unlockFollow()
	tab := d.tabOf(page)
	tab.sized = true
	return tab.send(page.GetContext(), page, sentMetrics{viewport: d.own}, false)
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
	d.setView(page, pageSize{d.own.W, d.own.H}, pageSize{})
}

// setView notes a tab's size in the page's own CSS pixels, points, zero for
// size, and makes size the current view while page is still the current tab. A
// running screencast restarts at that size once followMu, which is held, is
// given up.
func (d *Driver) setView(page *rod.Page, size, points pageSize) {
	d.viewMu.Lock()
	defer d.viewMu.Unlock()
	if points == (pageSize{}) {
		points = size
	}
	if d.points == nil {
		d.points = map[proto.TargetTargetID]pageSize{}
	}
	d.points[page.TargetID] = points
	if d.page == nil || d.page.TargetID != page.TargetID {
		return
	}
	d.refit = d.refit || size != pageSize{d.viewportW, d.viewportH}
	d.viewportW, d.viewportH = size.w, size.h
}

// followViewport reads page's size and brings the driver and the page into
// line (the file comment). ctx bounds all of it but a running screencast's
// restart, which comes after followMu is given up.
func (d *Driver) followViewport(ctx context.Context, page *rod.Page) error {
	if err := d.lockFollow(ctx); err != nil {
		return err
	}
	defer d.unlockFollow()
	return d.followLocked(ctx, page)
}

// followLocked is followViewport with followMu held.
func (d *Driver) followLocked(ctx context.Context, page *rod.Page) error {
	tab := d.tabOf(page)
	if tab.restore {
		if err := tab.putBack(ctx, page); err != nil {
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
	by, gone := heldByUs, false
	if tab.adopted && tab.asSent(r) {
		r, gone, err = letGoBefore(ctx, page, tab, r)
	}
	switch {
	case err != nil:
	case gone:
		by = released
	case tab.asSent(r):
		// An adopted size stays on a page that draws nothing after its
		// client let go, and only the browser's view tells.
		if tab.adopted && !tab.emulated(r) && !viewAt(ctx, page, r) {
			r, by, err = d.whose(ctx, page, tab, r)
		}
	case !tab.sized && tab.refused == nil && tab.sent == nil && !tab.emulated(r):
		// A window the page opened keeps its size, and needs no metrics: a
		// capture has the page's size without them.
	default:
		r, by, err = d.whose(ctx, page, tab, r)
	}
	d.setView(page, r.size(), r.points)
	if err != nil {
		return err
	}
	if by == heldByOther {
		if err := tab.send(ctx, page, r.asRead(tab.isMobile(r)), true); err != nil {
			return err
		}
		tab.heldIn = heldIn{doc: r.doc}
		tab.heldIn.window, err = windowSize(page.Context(ctx))
		return err
	}
	if by == heldByUs && (!tab.sized || tab.adopted || tab.sent.viewport == d.own) {
		return nil
	}
	// The page was let go, or the own viewport changed while another tab was
	// current.
	if by == released {
		// Chromium skips metrics equal to the ones this session last sent.
		if err := tab.clear(ctx, page); err != nil {
			return err
		}
		if !tab.sized {
			return d.leaveWindow(ctx, page)
		}
	}
	own := d.own
	if err := tab.send(ctx, page, sentMetrics{viewport: own}, false); err != nil {
		return err
	}
	d.setView(page, pageSize{own.W, own.H}, pageSize{})
	if r, err = waitView(ctx, page, func(r viewReading) bool { return r.at(own) }); err != nil {
		return err
	}
	d.setView(page, r.size(), r.points)
	return nil
}

// leaveWindow takes the size of a window the page opened, whose metrics were
// just cleared, once the page has the one the window gives it. One that draws
// nothing may keep the size it had. followMu is held.
func (d *Driver) leaveWindow(ctx context.Context, page *rod.Page) error {
	settle, cancel := context.WithTimeout(ctx, viewportSettle)
	defer cancel()
	r, err := waitView(settle, page, func(r viewReading) bool { return viewAt(settle, page, r) })
	if err != nil && r.W == 0 {
		return err
	}
	d.setView(page, r.size(), r.points)
	return nil
}

// follow runs followViewport on page within limit, and reports whether it
// was done. A page with a dialog open answers nothing until the dialog is
// answered, so it is not asked.
func (d *Driver) follow(page *rod.Page, limit time.Duration) bool {
	return d.tryFollow(page, limit) == nil
}

// tryFollow is follow, answering why it was not done.
func (d *Driver) tryFollow(page *rod.Page, limit time.Duration) error {
	if page == nil || d.openDialog(page) != nil {
		return nil
	}
	ctx, cancel := context.WithTimeout(page.GetContext(), limit)
	defer cancel()
	err := d.followViewport(ctx, page)
	if err != nil && !errors.Is(err, errUnsettled) {
		w, h := d.view()
		log.Printf("[browser] the page's size was not read, taking it as %dx%d: %v", w, h, err)
	}
	return err
}

// followForViewer follows the current page for a viewer that is about to
// start, on the viewer's goroutine. It does nothing while a step runs, which
// has followed the page itself and must keep the size it found, or while a
// capture or a dialog has the page. A step that starts meanwhile counts
// itself first (watch), then waits for followMu.
func (d *Driver) followForViewer(ctx context.Context) {
	page, _, _ := d.pageView()
	if page == nil || d.openDialog(page) != nil || !d.tryLockFollow() {
		return
	}
	defer d.unlockFollow()
	if d.stepsRunning.Load() > 0 {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, leaveReadWait)
	defer cancel()
	if err := d.followLocked(ctx, page); err != nil && !errors.Is(err, errUnsettled) {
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
	// more after the step when that one was missed. A page that answers, and
	// whose size has just changed, is followed within viewportReadWait.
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
		wait = 2*leaveReadWait + viewportReadWait
	case followTab:
		wait = leaveReadWait
	default:
		wait = viewportReadWait
	}
	switch step.(type) {
	case *flow.SetOrientationStep, *flow.SetViewportStep: // setOwn's own limit
		wait += viewportReadWait
	case *flow.TakeScreenshotStep, *flow.AssertScreenshotStep: // withContentLayout's follow
		wait += viewportReadWait
	}
	return wait
}

// pageOf is the tab whose size step uses: the current one, or for a step on a
// held pointer the one it was pressed on.
func (d *Driver) pageOf(step flow.Step) *rod.Page {
	switch step.(type) {
	case *flow.PointerMoveStep, *flow.PointerUpStep:
		d.hold.mu.Lock()
		defer d.hold.mu.Unlock()
		if h := d.hold.pointer; h != nil {
			return h.page
		}
	}
	return d.page
}

// followForStep follows the viewport before step runs, and returns what is
// to run with the step's result once it has.
func (d *Driver) followForStep(step flow.Step) (after func(*core.CommandResult)) {
	after = func(*core.CommandResult) {}
	switch viewportFollow(step) {
	case followFull:
		d.follow(d.pageOf(step), viewportReadWait)
	case followLeaving:
		err := d.tryFollow(d.page, leaveReadWait)
		if errors.Is(err, errUnsettled) {
			err = d.tryFollow(d.page, viewportReadWait)
		}
		if err != nil {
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
	tab := d.tabOf(page)
	before := heldMetrics{tab.sent, tab.adopted}
	defer func() {
		if err != nil {
			tab.refuse(before)
		}
	}()
	m := sentMetrics{viewport: v}
	held := tab.sent != nil && tab.sent.viewport == v
	var last viewReading
	if held && !tab.unsure && !tab.adopted {
		if last, err = readView(ctx, page); err != nil {
			return fmt.Errorf("the page did not answer: %w", err)
		}
	}
	// A page that is at v already is left alone: clearing would take it
	// through its window's size.
	if last.W == 0 || !tab.asSent(last) {
		if held || tab.unsure {
			// Chromium skips metrics equal to the ones this session last sent.
			if err := tab.clear(ctx, page); err != nil {
				return err
			}
		}
		if err := tab.send(ctx, page, m, false); err != nil {
			return err
		}
		if last, err = waitView(ctx, page, func(r viewReading) bool { return r.size() == pageSize{v.W, v.H} }); err != nil {
			return fmt.Errorf("the page did not take the size %dx%d, it is at %dx%d: %w", v.W, v.H, last.W, last.H, err)
		}
	}
	tab.sized = true
	d.own = v
	d.setView(page, last.size(), last.points)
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
// The page is followed first, with followMu held, so what the tab holds is
// what the page has, whatever another client did since the step began. When
// the content fits the layout viewport (a fixed-height app screen, the usual
// case), the page already is that layout, and fn runs with the device metrics
// untouched. Otherwise the metrics the tab holds are sent with the content's
// size for fn, then sent again as they were.
//
// A tab without metrics is a window the page opened itself. Its temporary
// layout is cleared, which also drops a size another client gave it, so a
// size that does not come back by itself is sent.
//
// The page is put back also when its context ran out of time, even while the
// temporary layout was being sent: the browser may have it.
func (d *Driver) withContentLayout(page *rod.Page, fn func() error) error {
	if err := d.lockFollow(page.GetContext()); err != nil {
		return err
	}
	defer d.unlockFollow()
	metrics, err := proto.PageGetLayoutMetrics{}.Call(page) // waits for a busy page
	if err != nil {
		return err
	}
	tab := d.tabOf(page)
	if d.openDialog(page) == nil {
		ctx, cancel := context.WithTimeout(page.GetContext(), viewportReadWait)
		defer cancel()
		if err := d.followLocked(ctx, page); err != nil {
			log.Printf("[browser] the page's size was not read for a capture: %v", err)
		}
		if metrics, err = (proto.PageGetLayoutMetrics{}).Call(page); err != nil {
			return err
		}
	}
	if metrics.CSSContentSize == nil {
		return errors.New("failed to get css content size")
	}
	if contentFits(metrics) {
		return fn()
	}
	zoom, _ := viewScales(metrics)
	w := int(math.Ceil(math.Trunc(metrics.CSSContentSize.Width) * zoom))
	h := int(math.Ceil(math.Trunc(metrics.CSSContentSize.Height) * zoom))
	var whole proto.EmulationSetDeviceMetricsOverride
	var was viewReading
	if tab.sent != nil {
		whole = tab.sent.override()
	} else if was, err = readView(page.GetContext(), page); err != nil {
		return err
	}
	defer func() {
		ctx := page.GetContext()
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			ctx = context.WithoutCancel(ctx)
		}
		ctx, cancel := context.WithTimeout(ctx, layoutRestoreWait)
		defer cancel()
		clears := tab.sent == nil
		err := tab.putBack(ctx, page)
		if err == nil && clears {
			err = tab.keepSize(ctx, page, was, pageSize{w, h})
		}
		if err != nil {
			log.Printf("[browser] the page was not put back after a capture: %v", err)
		}
	}()
	whole = contentLayout(whole, w, h)
	if err := whole.Call(page); err != nil {
		return err
	}
	return fn()
}

// keepSize gives a tab whose temporary layout was cleared the size it had
// before, when that was another client's and did not come back by itself.
func (tab *tabView) keepSize(ctx context.Context, page *rod.Page, was viewReading, layout pageSize) error {
	settle, cancel := context.WithTimeout(ctx, viewportReadWait)
	defer cancel()
	now, err := waitView(settle, page, func(r viewReading) bool { return r.size() != layout })
	if err != nil || now.size() == was.size() {
		return err
	}
	return tab.send(ctx, page, was.asRead(false), true)
}

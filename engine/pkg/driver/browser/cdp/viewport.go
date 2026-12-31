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
// clearing it would take the size off the other client too. So the page may
// keep it after that client let go: on a new document, on one that comes back
// from the back/forward cache, and where it draws nothing. The browser's view
// is then no longer at that size, which every follow of an adopted page checks.
// A capture gives the view that size back, so watchLetGo looks during one.
//
// Following never fails a step. A page that does not answer in time leaves
// the last known view in place.
//
// A DevTools frontend on this driver's own endpoint (devtools.go) is such a
// client too, but nothing is found out about it: the endpoint knows the
// metrics it has in force, and when they end. They are adopted as the frontend
// sent them, with what a page does not report.
//
// Every write of a tab's metrics holds the tab's send lock (tabNotes), taken
// after followMu: tabView's send, clear and layOut, and resendTab once a
// frontend has gone, which also takes followMu second, but only when it is free. send tells the endpoint when the session's own replaced a
// frontend's.
//
// followMu guards own and tabs, and is held for a follow, for a resize
// (setOwn) and while a capture lays the page out at its content size, so
// none of them reads another's temporary layout. It is taken before viewMu
// and the screencast's locks, never after them.

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"strings"
	"sync/atomic"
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

// wakeWait is how long a capture of a hidden tab lasts before its view is resized
// again (wake), then twice as long each time.
const wakeWait = time.Second

// layoutRestoreWait bounds putting a page's layout back after a capture. Tests
// shorten it.
var layoutRestoreWait = 5 * time.Second

var (
	// errFollowBusy is a follow that did not get followMu in time.
	errFollowBusy = errors.New("another read or resize of the page is running")
	// errUnsettled is a follow whose limit was too short to tell whose the
	// page's new size is. The view has that size; the next follow settles it.
	errUnsettled = errors.New("the page's size has just changed")
	// errUnfinished is a follow whose limit ended while it gave the page a size.
	// The page may be left at its window's; the next follow finishes it.
	errUnfinished = errors.New("the page was not given its size in time")
)

// unfinished is err, from giving a page a size, as errUnfinished when ctx's
// limit ended it.
func unfinished(ctx context.Context, err error) error {
	if err != nil && errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("%w: %w", errUnfinished, err)
	}
	return err
}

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
	hidden           bool    // the tab is behind another, and should draw nothing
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
	frontend         string // a DevTools frontend's own call they were adopted from, empty for none
}

// tabView is what the driver knows of one tab's size.
type tabView struct {
	d       *Driver
	notes   *tabNotes    // the tab's send lock
	sent    *sentMetrics // what the tab holds from this session, nil for none
	adopted bool         // sent is another client's size
	unsure  bool         // this session's metrics may not be sent: an answer is missing, or they were refused
	tried   heldMetrics  // the metrics last given to the browser, answered or not
	refused *refusal     // a resize the page did not take in time, to be undone
	restore bool         // a capture did not put sent back
	window  pageSize     // the window's outer size when an adopted size was sent
	scale   float64      // the page's as last read (viewReading), 0 before that
	watch   *letGoWatch  // while a capture lays the page out, nil for none
	picture pageSize     // the size the last watched capture gave the browser's view
	nudged  pageSize     // the size whose gave the view of a page it found let go, until the window's is seen
	woken   bool         // captured behind another tab, and not seen in front since
	hidden  bool         // behind another tab when last read
	layout  pageSize     // the page's size during a capture
	display float64      // its display's pixel ratio then, 0 when unknown
	sized   bool         // the driver gave it the session's own viewport once: false on a window the page opened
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
		document.visibilityState === 'hidden'];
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
		hidden:      v[16].Bool(),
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
// the real window's. In a hidden tab it is on Linux that of the window's content,
// and after a capture there that of the capture (wake). A page exactly as large
// as that cannot tell: it is what this driver last sent it.
func (tab *tabView) isMobile(r viewReading) bool {
	if r.size() != (pageSize{r.outerW, r.outerH}) {
		return false
	}
	sent := tab.sent != nil && r.at(tab.sent.viewport)
	untold := r.hidden && (tab.woken && sent || r.W == r.window.w && r.H < r.window.h)
	if r.window != (pageSize{}) && r.window != r.size() && !untold {
		return true
	}
	return sent && tab.sent.Mobile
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
func viewAt(ctx context.Context, page *rod.Page, r viewReading) bool {
	return viewIs(ctx, page, r.scale, r.W, r.H, r.H)
}

// viewIs reports whether the browser's view of a page at scale is w wide, and
// from low to high in height. The browser answers, not the page. No CDP call reads that size, but a tap
// from a source that does not exist is refused, once its point has been
// checked against the view and before anything is sent to the page. A
// browser that refuses it otherwise is taken to have the size.
func viewIs(ctx context.Context, page *rod.Page, scale float64, w, low, high int) bool {
	is, known := viewSeen(ctx, page, scale, w, low, high)
	return is || !known
}

// viewSeen is viewIs, answering also whether the browser told. The tap ends the
// whole browser when its tab has crashed. So ctx must end with a crash
// (crashWatch.until), and is asked before each: rod sends a call whose context is
// over all the same.
func viewSeen(ctx context.Context, page *rod.Page, scale float64, w, low, high int) (is, known bool) {
	p := page.Context(ctx)
	outside := func(x, y float64) (out, known bool) {
		if ctx.Err() != nil {
			return false, false
		}
		err := proto.InputSynthesizeTapGesture{X: x / scale, Y: y / scale, GestureSourceType: "none"}.Call(p)
		if err == nil {
			return false, false
		}
		out = strings.Contains(err.Error(), "out of bounds")
		return out, out || strings.Contains(err.Error(), "gestureSourceType")
	}
	for _, c := range []struct {
		x, y float64
		out  bool
	}{{float64(w) - 0.5, float64(low) - 0.5, false}, {float64(w) + 0.5, 0.5, true}, {0.5, float64(high) + 0.5, true}} {
		if out, known := outside(c.x, c.y); !known || out != c.out {
			return false, known
		}
	}
	return true, true
}

// setVisibleSize resizes the browser's view of the page.
func setVisibleSize(ctx context.Context, page *rod.Page, s pageSize) {
	if err := (proto.EmulationSetVisibleSize{Width: s.w, Height: s.h}).Call(page.Context(ctx)); err != nil && ctx.Err() == nil {
		log.Printf("[browser] the page's view was not resized: %v", err)
	}
}

// besides is a size near s that no client comes to that widens or narrows the
// page by steps.
func besides(s pageSize) pageSize { return pageSize{s.w + 3, max(s.h-2, 1)} }

// draws waits for the page to draw a few frames, by when a size its view had
// before has reached it, and reports whether it did within frameWait. A tab
// behind another should draw none, nor does a headed window while the screen is
// locked. A call that fails counts as drawn.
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
// told by a view that had left the page's size already, or leaves the one given
// to it here (viewLeft), or by atWindowsSize. A tab behind another should
// draw nothing, so one that says it drew is asked once more, and that answer
// counts: a held one that stops drawing in between is judged as one that draws
// nothing, and can lose its client's size. A client that keeps resizing the page
// holds it.
//
// A page at the adopted size takes none either, since this session holds it:
// its client let go if the view left that size and stays at that of the
// window's content, as wide as the window. The view is there also once the
// window is resized, so the page is then taken for held; it is at the size of
// the picture while another client takes a screenshot, and is left alone.
//
// The view is put back unless it had left the page's size: the next follow
// must see that too.
//
// The view of a window the page opened is left alone while this session has
// nothing on it. followMu is held.
func (d *Driver) whose(ctx context.Context, page *rod.Page, tab *tabView, r viewReading) (_ viewReading, by holder, err error) {
	nudges := map[pageSize]bool{}
	var nudged, wasAt, waited, drew, behind, again bool
	var to, window pageSize // the view's size last given, and the window's then
	defer func() {
		if len(nudges) > 0 && by == released {
			tab.nudged = to
		}
		if len(nudges) > 0 && by != released && (wasAt || err == nil) {
			// ctx may be over: the view is put back all the same.
			undo, cancel := context.WithTimeout(page.GetContext(), leaveReadWait)
			defer cancel()
			setVisibleSize(undo, page, r.size())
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
		// A hidden page may keep the layout it had after its client let go.
		now := state{r.size(), r.ratio, tab.emulated(r) && !r.hidden}
		switch {
		case tab.asSent(r) && (!tab.adopted || viewAt(ctx, page, r)):
			if tab.adopted && ctx.Err() != nil {
				return r, heldByOther, errUnsettled // the browser did not tell, which viewAt takes for yes
			}
			return r, heldByUs, nil
		case nudges[now.pageSize] && !now.emulated:
			return r, released, nil
		case now != last:
			last, since, nudged, waited = now, time.Now(), false, false
			if (tab.sized || tab.adopted) && !now.emulated && !tab.asSent(r) {
				nudged, wasAt = true, viewAt(ctx, page, r)
				to = besides(r.size())
				window, _ = windowSize(page.Context(ctx))
				nudges[to] = true
				setVisibleSize(ctx, page, to)
			}
		case nudged && (!waited || drew && behind && !again) && time.Since(since) >= viewportSettle:
			again, waited, behind = waited, true, r.hidden
			drew = draws(ctx, page) // then one more look
		case time.Since(since) >= viewportSettle, time.Since(start) >= 5*viewportSettle:
			if tab.asSent(r) {
				now, err := windowSize(page.Context(ctx))
				if err != nil || now != tab.window {
					return r, heldByOther, err
				}
				if !viewIs(ctx, page, r.scale, now.w, 1, now.h) {
					return r, heldByUs, nil
				}
			} else if !waited || drew {
				return r, heldByOther, nil
			} else if wasAt && !viewLeft(ctx, page, r.scale, to, window) {
				if at, err := atWindowsSize(ctx, page, tab, r); err != nil || !at {
					return r, heldByOther, err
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

// viewLeft reports whether the browser's view has gone from the size to, last
// given to it, to that of the window's content, as it does when a client lets go.
// The window had the outer size window then; resized since, it moves the view too.
func viewLeft(ctx context.Context, page *rod.Page, scale float64, to, window pageSize) bool {
	if at, known := viewSeen(ctx, page, scale, to.w, to.h, to.h); at || !known {
		return false
	}
	is, known := viewSeen(ctx, page, scale, window.w, 1, window.h)
	now, err := windowSize(page.Context(ctx))
	return is && known && err == nil && now == window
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

// tabOf is page's tabView, made on first use. followMu is held.
func (d *Driver) tabOf(page *rod.Page) *tabView {
	if d.tabs == nil {
		d.tabs = map[proto.TargetTargetID]*tabView{}
	}
	tab := d.tabs[page.TargetID]
	if tab == nil {
		tab = &tabView{d: d, notes: d.notesOn(page)}
		d.tabs[page.TargetID] = tab
	}
	return tab
}

// heldMobile reports whether this session holds page at a mobile layout.
func (d *Driver) heldMobile(page *rod.Page) bool {
	ctx, cancel := context.WithTimeout(page.GetContext(), viewportReadWait)
	defer cancel()
	if d.lockFollow(ctx) != nil {
		return false
	}
	defer d.unlockFollow()
	tab := d.tabs[page.TargetID]
	return tab != nil && tab.sent != nil && tab.sent.Mobile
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
	if m.frontend != "" {
		o := layoutOf(m.frontend)
		o.Width, o.Height = m.W, m.H
		return o
	}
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

// call sends a page m. A frontend's go out as it sent them.
func (m sentMetrics) call(page *rod.Page) error {
	if m.frontend == "" {
		return m.override().Call(page)
	}
	_, err := page.Call(page.GetContext(), string(page.SessionID), methodMetrics, json.RawMessage(m.frontend))
	return err
}

// lock takes the tab's send lock for one write, also when ctx is over but the
// lock is free: rod sends such a call all the same.
func (tab *tabView) lock(ctx context.Context) error {
	select {
	case tab.notes.held <- struct{}{}:
		return nil
	default:
		return tab.notes.lock(ctx)
	}
}

// send gives a tab metrics. One with no answer is not recorded, so the next
// follow sends it again.
func (tab *tabView) send(ctx context.Context, page *rod.Page, m sentMetrics, adopted bool) error {
	err := tab.sendOnly(ctx, page, m, adopted)
	if err != nil {
		return err
	}
	if !adopted {
		tab.d.devtools.replacesMetrics(page.TargetID)()
		return nil
	}
	tab.window, err = windowSize(page.Context(ctx))
	return err
}

// sendOnly is send without what follows from it: a frontend's viewport stays on
// record, and the window's size is not read.
func (tab *tabView) sendOnly(ctx context.Context, page *rod.Page, m sentMetrics, adopted bool) error {
	if err := tab.lock(ctx); err != nil {
		tab.unsure, tab.tried = true, heldMetrics{&m, adopted}
		return err
	}
	defer tab.notes.unlock()
	return tab.sendLocked(ctx, page, m, adopted)
}

// sendLocked is sendOnly with the tab's send lock held.
func (tab *tabView) sendLocked(ctx context.Context, page *rod.Page, m sentMetrics, adopted bool) error {
	tab.unsure, tab.tried = true, heldMetrics{&m, adopted}
	if err := m.call(page.Context(ctx)); err != nil {
		return err
	}
	tab.unsure, tab.restore, tab.refused, tab.sent, tab.adopted = false, false, nil, &m, adopted
	return nil
}

// layOut lays a tab out for a capture. What it holds stays what it was, for
// putBack.
func (tab *tabView) layOut(page *rod.Page, whole proto.EmulationSetDeviceMetricsOverride) error {
	if err := tab.lock(page.GetContext()); err != nil {
		return err
	}
	defer tab.notes.unlock()
	return whole.Call(page)
}

// clear takes this session's metrics off a tab.
func (tab *tabView) clear(ctx context.Context, page *rod.Page) error {
	tab.unsure = true
	if err := tab.lock(ctx); err != nil {
		return err
	}
	defer tab.notes.unlock()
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
	if tab.tried.sent == nil || !tab.unsure && tab.sent == before.sent {
		return // nothing of the resize was left on the tab
	}
	tab.sent, tab.adopted = before.sent, before.adopted
	tab.unsure, tab.refused = true, &refusal{before, tab.tried.sent.viewport}
}

// takeBack gives a tab whose last resize failed what it held before, when r
// shows the page at the size of that resize or still at the one before, and
// answers what the page then reports. A viewport a DevTools frontend has in
// force goes before what the tab held: a page too busy to be followed before
// the resize had not been given it yet. At any other size another client has
// resized the page or let go of it, which followLocked handles. followMu is
// held.
func (d *Driver) takeBack(ctx context.Context, page *rod.Page, tab *tabView, r viewReading) (viewReading, error) {
	before, tried := tab.refused.before, tab.refused.size
	if raw := d.devtools.metrics(page.TargetID); raw != "" && (before.sent == nil || before.sent.frontend != raw) {
		m := frontendMetrics(raw)
		before = heldMetrics{&m, true}
	}
	if !r.at(tried) && (before.sent == nil || !r.at(before.sent.viewport)) {
		return r, nil
	}
	if before.sent != nil {
		m := *before.sent
		if err := tab.send(ctx, page, m, before.adopted); err != nil {
			return r, err
		}
		return waitView(ctx, page, func(r viewReading) bool {
			return (m.W == 0 || r.W == m.W) && (m.H == 0 || r.H == m.H) // 0 is the page's own
		})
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
	if err := d.payViewport(ctx, page, tab); err != nil {
		return err
	}
	if tab.restore {
		if err := tab.putBack(ctx, page); err != nil {
			return err
		}
	}
	r, err := readView(ctx, page)
	if err != nil {
		return err
	}
	tab.scale, tab.hidden, tab.woken = r.scale, r.hidden, tab.woken && r.hidden
	if tab.refused != nil {
		if r, err = d.takeBack(ctx, page, tab, r); err != nil {
			return err
		}
	}
	if raw := d.devtools.metrics(page.TargetID); raw != "" {
		now, ok, err := d.adoptFrontend(ctx, page, tab, r, raw)
		if ok || err != nil {
			return err
		}
		r = now // yet another client's size is over the frontend's
	} else if tab.ofFrontend() {
		d.setView(page, r.size(), r.points)
		return unfinished(ctx, d.release(ctx, page, tab))
	}
	if _, err := tab.tookTried(ctx, page, r); err != nil {
		return err
	}
	by := heldByUs
	switch {
	case tab.asSent(r) && !tab.adopted:
	case !tab.sized && tab.refused == nil && tab.sent == nil && !tab.emulated(r):
		// A window the page opened keeps its size, and needs no metrics: a
		// capture has the page's size without them. The size whose gave it is
		// not its own.
		if r.size() == tab.nudged {
			by = released
		}
	default:
		r, by, err = d.whose(ctx, page, tab, r)
	}
	d.setView(page, r.size(), r.points)
	if err != nil {
		return err
	}
	if by == heldByOther {
		// Such a send may also have reached the page only now.
		if own, err := tab.tookTried(ctx, page, r); err != nil {
			return err
		} else if own {
			by = heldByUs
		}
	}
	if by == heldByOther {
		return tab.send(ctx, page, r.asRead(tab.isMobile(r)), true)
	}
	if by == heldByUs && (!tab.sized || tab.adopted || tab.sent.viewport == d.own) {
		return nil
	}
	// The page was let go, or the own viewport changed while another tab was
	// current.
	if by == released {
		return unfinished(ctx, d.release(ctx, page, tab))
	}
	return unfinished(ctx, d.giveOwn(ctx, page, tab))
}

// tookTried reports whether the page, read as r, took a send of this session's
// that was not answered: the size is then this session's, and no other
// client's. It is sent again, for the answer. followMu is held.
func (tab *tabView) tookTried(ctx context.Context, page *rod.Page, r viewReading) (bool, error) {
	t := tab.tried
	if !tab.unsure || tab.refused != nil || t.adopted || !(&tabView{sent: t.sent, woken: tab.woken}).asSent(r) {
		return false, nil
	}
	return true, tab.send(ctx, page, *t.sent, false)
}

// ofFrontend reports whether a tab holds a DevTools frontend's metrics.
func (tab *tabView) ofFrontend() bool {
	return tab.adopted && tab.sent != nil && tab.sent.frontend != ""
}

// adoptFrontend adopts raw, the metrics a DevTools frontend has in force on a
// page last read as r. It does not when the page has another size, and answers
// what the page then reports. followMu is held.
func (d *Driver) adoptFrontend(ctx context.Context, page *rod.Page, tab *tabView, r viewReading, raw string) (now viewReading, ok bool, err error) {
	want := layoutOf(raw)
	// A side of 0 is the page's own.
	at := func(r viewReading) bool {
		return (want.Width == 0 || r.W == want.Width) && (want.Height == 0 || r.H == want.Height)
	}
	if !at(r) {
		settle, cancel := context.WithTimeout(ctx, viewportSettle)
		defer cancel()
		if now, err := waitView(settle, page, at); now.W > 0 {
			r = now
		} else if err != nil {
			return r, false, err
		}
		if !at(r) {
			return r, false, nil
		}
	}
	d.setView(page, r.size(), r.points)
	if tab.ofFrontend() && !tab.unsure && tab.sent.frontend == raw && r.at(tab.sent.viewport) {
		return r, true, nil
	}
	m := r.asRead(want.Mobile)
	m.frontend = raw
	return r, true, tab.send(ctx, page, m, true)
}

// frontendMetrics are raw, a DevTools frontend's metrics, for a page that was
// not read since they were set.
func frontendMetrics(raw string) sentMetrics {
	o := layoutOf(raw)
	return sentMetrics{viewport: viewport{W: o.Width, H: o.Height, Ratio: o.DeviceScaleFactor, Mobile: o.Mobile}, frontend: raw}
}

// layoutOf is what of a DevTools frontend's metrics decides how the page lays
// out, without how the frontend places it in its own window.
func layoutOf(raw string) proto.EmulationSetDeviceMetricsOverride {
	var m proto.EmulationSetDeviceMetricsOverride
	if json.Unmarshal([]byte(raw), &m) != nil {
		return proto.EmulationSetDeviceMetricsOverride{}
	}
	return proto.EmulationSetDeviceMetricsOverride{Width: m.Width, Height: m.Height, DeviceScaleFactor: m.DeviceScaleFactor, Mobile: m.Mobile,
		ScreenWidth: m.ScreenWidth, ScreenHeight: m.ScreenHeight, ScreenOrientation: m.ScreenOrientation}
}

// release gives a page whose client let go the size it has without one: the
// session's own viewport, or that of a window the page opened. followMu is
// held.
func (d *Driver) release(ctx context.Context, page *rod.Page, tab *tabView) error {
	// Chromium skips metrics equal to the ones this session last sent.
	if err := tab.clear(ctx, page); err != nil {
		return err
	}
	if !tab.sized {
		return d.leaveWindow(ctx, page, tab)
	}
	return d.giveOwn(ctx, page, tab)
}

// giveOwn gives a tab the session's own viewport. followMu is held.
func (d *Driver) giveOwn(ctx context.Context, page *rod.Page, tab *tabView) error {
	own := d.own
	if err := tab.send(ctx, page, sentMetrics{viewport: own}, false); err != nil {
		return err
	}
	d.setView(page, pageSize{own.W, own.H}, pageSize{})
	r, err := waitView(ctx, page, func(r viewReading) bool { return r.at(own) })
	if err != nil {
		return err
	}
	d.setView(page, r.size(), r.points)
	return nil
}

// leaveWindow takes the size of a window the page opened, whose metrics were
// just cleared, once the page has the one the window gives it. One that draws
// nothing may keep the size it had. followMu is held.
func (d *Driver) leaveWindow(ctx context.Context, page *rod.Page, tab *tabView) error {
	settled := func() (viewReading, error) {
		settle, cancel := context.WithTimeout(ctx, viewportSettle)
		defer cancel()
		return waitView(settle, page, func(r viewReading) bool { return viewAt(settle, page, r) })
	}
	r, err := settled()
	// Let go in the last moment of a capture, the page may have its picture's size.
	if err == nil && r.size() == tab.picture && toWindow(ctx, page) {
		r, err = settled()
	}
	// It has the size whose gave it when the metrics were off already: a clear
	// that is not answered in time may still have reached the browser, and the
	// next one then moves nothing. A slow page may need more than viewportSettle
	// to answer, or to leave that size. The next follow finishes what ctx cuts
	// short.
	if nudged := tab.nudged; nudged != (pageSize{}) && (r.W == 0 || r.size() == nudged) && ctx.Err() == nil && toWindow(ctx, page) {
		r, err = waitView(ctx, page, func(r viewReading) bool { return r.size() != nudged })
		if err != nil {
			return err
		}
	}
	if err != nil && r.W == 0 {
		return err
	}
	tab.nudged = pageSize{}
	d.setView(page, r.size(), r.points)
	return nil
}

// toWindow gives the browser's view of a page nobody holds the size of its
// window's content, once a capture's is all it has. Only the window does that: it
// is made a pixel lower, and as high as it was again. One that is maximized or
// fullscreen would leave that state, and is left alone.
func toWindow(ctx context.Context, page *rod.Page) bool {
	win, err := proto.BrowserGetWindowForTarget{TargetID: page.TargetID}.Call(page.Browser().Context(ctx))
	if err != nil || win.Bounds == nil || win.Bounds.Height == nil || win.Bounds.WindowState != proto.BrowserWindowStateNormal {
		return false
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), viewportReadWait) // both, or neither
	defer cancel()
	for _, h := range []int{*win.Bounds.Height - 1, *win.Bounds.Height} {
		if err := (proto.BrowserSetWindowBounds{WindowID: win.WindowID, Bounds: &proto.BrowserBounds{Height: &h}}).Call(page.Browser().Context(ctx)); err != nil {
			log.Printf("[browser] the window was not resized: %v", err)
		}
	}
	return true
}

// follow runs followViewport on page within limit, and reports whether it
// was done. A page with a dialog open answers nothing until the dialog is
// answered, so it is not asked.
func (d *Driver) follow(page *rod.Page, limit time.Duration) bool {
	return d.tryFollow(page, limit) == nil
}

// tryFollow is follow, answering why it was not done. A crashed tab answers
// nothing until a navigation (crash.go), so it is not asked either.
func (d *Driver) tryFollow(page *rod.Page, limit time.Duration) error {
	if page == nil || d.openDialog(page) != nil {
		return nil
	}
	watch := d.netlog.crashes(page.TargetID)
	if watch.crashed {
		return errTabCrashed
	}
	ctx, stop := context.WithTimeout(page.GetContext(), limit)
	defer stop()
	ctx, cancel := watch.until(ctx)
	defer cancel()
	err := watch.explain(d.followViewport(ctx, page))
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
	if page == nil || d.openDialog(page) != nil {
		return
	}
	watch := d.netlog.crashes(page.TargetID)
	if watch.crashed || !d.tryLockFollow() {
		return
	}
	defer d.unlockFollow()
	if d.stepsRunning.Load() > 0 {
		return
	}
	ctx, stop := context.WithTimeout(ctx, leaveReadWait)
	defer stop()
	ctx, cancel := watch.until(ctx)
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
	// whose size has just changed or was not given back in time, is followed
	// within viewportReadWait.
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
		*flow.OpenTabStep,
		// Finds a frame in the browser's tree of the page (frame_switch.go).
		*flow.SwitchFrameStep:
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
		if errors.Is(err, errUnsettled) || errors.Is(err, errUnfinished) {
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
// had, and the next follow gives the page back what it held. limit bounds all
// of it, 0 being the step's own stall limit; a page that answers has
// viewportReadWait to take the size. A crashed tab has no page to take it: the
// browser keeps the size for the next one, and nothing waits for that.
func (d *Driver) setOwn(v viewport, limit time.Duration) (err error) {
	page := d.page
	ctx, cancel := page.GetContext(), context.CancelFunc(func() {})
	if limit > 0 {
		ctx, cancel = context.WithTimeout(ctx, limit)
	}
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
	watch := d.netlog.crashes(page.TargetID)
	last := viewReading{W: v.W, H: v.H}
	if !watch.crashed {
		alive, stop := watch.until(ctx)
		if tab.leftByClient(alive, page) {
			// A resize that fails must not bring that client's size back.
			if before = (heldMetrics{}); tab.sized {
				before.sent = &sentMetrics{viewport: d.own}
			}
		}
		last, err = tab.resize(alive, page, v)
		stop()
		if err != nil && !watch.again() {
			return err
		}
	}
	if watch.crashed || err != nil { // or it crashed meanwhile
		if err := tab.clear(ctx, page); err != nil { // Chromium skips equal metrics
			return err
		}
		if err := tab.send(ctx, page, sentMetrics{viewport: v}, false); err != nil {
			return err
		}
		last = viewReading{W: v.W, H: v.H}
	}
	tab.sized = true
	d.own = v
	d.setView(page, last.size(), last.points)
	return nil
}

// resize gives a tab the size v from this session, and answers what the page
// reports once it has it. followMu is held.
func (tab *tabView) resize(ctx context.Context, page *rod.Page, v viewport) (last viewReading, err error) {
	held := tab.sent != nil && tab.sent.viewport == v
	if held && !tab.unsure && !tab.adopted {
		if last, err = readView(ctx, page); err != nil {
			return last, fmt.Errorf("the page did not answer: %w", err)
		}
		// Left alone at v: clearing would take it through its window's size.
		if tab.asSent(last) {
			return last, nil
		}
	}
	if held || tab.unsure {
		// Chromium skips metrics equal to the ones this session last sent.
		if err := tab.clear(ctx, page); err != nil {
			return last, err
		}
	}
	if err := tab.sendOnly(ctx, page, sentMetrics{viewport: v}, false); err != nil {
		return last, err
	}
	// A frontend's viewport goes back to the page when it does not take v.
	replaced := tab.d.devtools.replacesMetrics(page.TargetID)
	var answered time.Time
	last, err = waitView(ctx, page, func(r viewReading) bool {
		if answered.IsZero() {
			answered = time.Now()
		}
		return r.size() == pageSize{v.W, v.H} || time.Since(answered) >= viewportReadWait
	})
	if err == nil && last.size() != (pageSize{v.W, v.H}) {
		err = context.DeadlineExceeded
	}
	if err != nil {
		return last, fmt.Errorf("the page did not take the size %dx%d, it is at %dx%d: %w", v.W, v.H, last.W, last.H, err)
	}
	replaced()
	return last, nil
}

// leftByClient reports whether the client whose size a tab adopted has let go
// of it since, as far as the browser's view tells: it has gone to the size of
// the window's content. The page, which may be busy, is not asked. followMu is
// held.
func (tab *tabView) leftByClient(ctx context.Context, page *rod.Page) bool {
	if tab.ofFrontend() {
		return tab.d.devtools.metrics(page.TargetID) == ""
	}
	if !tab.adopted || tab.sent == nil || tab.scale == 0 {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, leaveReadWait)
	defer cancel()
	if now, err := windowSize(page.Context(ctx)); err != nil || now != tab.window {
		return false // the window moves the view too
	}
	if at, known := viewSeen(ctx, page, tab.scale, tab.sent.W, tab.sent.H, tab.sent.H); at || !known {
		return false
	}
	is, known := viewSeen(ctx, page, tab.scale, tab.window.w, 1, tab.window.h)
	return is && known
}

// setViewport gives the session, and so its current tab, another viewport of
// its own.
func (d *Driver) setViewport(step *flow.SetViewportStep) *core.CommandResult {
	v := viewport{W: step.Width, H: step.Height, Ratio: step.DeviceScaleFactor, Mobile: step.Mobile}
	if err := d.setOwn(v, viewportReadWait+d.recorder.allowance()); err != nil {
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
// Another client may let go meanwhile (watchLetGo). The page is then released
// at once instead. A size it gives the page meanwhile may be lost: rest.md
// states that.
//
// A tab without metrics is a window the page opened itself. Its temporary
// layout is cleared, which also drops a size another client gave it, so a
// size that does not come back by itself is sent. For a picture of one behind
// another tab, metrics hold the page at its own size also when its content fits:
// it would see how wake resizes its view.
//
// The page is put back also when its context ran out of time, even while the
// temporary layout was being sent: the browser may have it.
func (d *Driver) withContentLayout(page *rod.Page, fn func() error) error {
	return d.withLayout(page, false, fn)
}

// withLayout is withContentLayout, given whether fn takes a picture.
func (d *Driver) withLayout(page *rod.Page, picture bool, fn func() error) error {
	if err := d.lockFollow(page.GetContext()); err != nil {
		return err
	}
	defer d.unlockFollow()
	crash := d.netlog.crashes(page.TargetID)
	if crash.crashed {
		return errTabCrashed
	}
	alive, stop := crash.until(page.GetContext())
	defer stop()
	page = page.Context(alive)
	metrics, err := proto.PageGetLayoutMetrics{}.Call(page) // waits for a busy page
	if err != nil {
		return err
	}
	tab := d.tabOf(page)
	var was viewReading
	within := func(do func(context.Context) error) error {
		ctx, cancel := context.WithTimeout(page.GetContext(), viewportReadWait)
		defer cancel()
		return do(ctx)
	}
	if d.openDialog(page) == nil {
		missed := within(func(ctx context.Context) error { return d.followLocked(ctx, page) })
		if missed != nil {
			log.Printf("[browser] the page's size was not read for a capture: %v", missed)
		}
		if metrics, err = (proto.PageGetLayoutMetrics{}).Call(page); err != nil {
			return err
		}
		if missed != nil { // the page has answered since
			err := within(func(ctx context.Context) (err error) { was, err = readView(ctx, page); return err })
			// Not known, a tab is woken when its metrics hide that from the page.
			tab.hidden = was.hidden || err != nil && tab.sent != nil
		}
	}
	if tab.restore {
		return errors.New("the page was not put back after its last capture")
	}
	if metrics.CSSContentSize == nil {
		return errors.New("failed to get css content size")
	}
	mobile := tab.sent != nil && tab.sent.Mobile
	fits := contentFits(metrics, mobile)
	zoom, display := viewScales(metrics)
	tab.display = display
	lays := !fits || picture && tab.hidden && tab.sent == nil
	if !lays && !tab.adopted {
		if tab.sent != nil {
			tab.layout = pageSize{tab.sent.W, tab.sent.H}
		}
		return fn()
	}
	layout := pageSize{
		int(math.Ceil(math.Trunc(metrics.CSSContentSize.Width) * zoom)),
		int(math.Ceil(math.Trunc(metrics.CSSContentSize.Height) * zoom)),
	}
	var whole proto.EmulationSetDeviceMetricsOverride
	var held pageSize
	if tab.sent != nil {
		whole = tab.sent.override()
		held = pageSize{tab.sent.W, tab.sent.H}
	} else if was, err = readView(page.GetContext(), page); err != nil {
		return err
	} else {
		held = was.size()
	}
	if fits {
		layout = held
	} else if mobile {
		layout = pageSize{held.w, mobileHeight(metrics, held.w)}
	}
	tab.layout = layout
	if tab.adopted || tab.sent == nil {
		tab.watch = tab.watchLetGo(page, held, layout, metrics)
	}
	defer func() {
		ctx := page.GetContext()
		if !errors.Is(ctx.Err(), context.Canceled) {
			ctx = context.WithoutCancel(ctx) // the time may run out meanwhile too
		}
		ctx, stop := crash.until(ctx) // the next follow puts a crashed tab back
		defer stop()
		ctx, cancel := context.WithTimeout(ctx, layoutRestoreWait)
		defer cancel()
		watch := tab.watch
		released := watch.end(ctx)
		if tab.watch = nil; watch != nil {
			tab.picture = watch.picture
		}
		// A frontend's metrics are the ones it has in force now: it may have set
		// others meanwhile, or gone.
		raw := d.devtools.metrics(page.TargetID)
		if raw != "" {
			released = false
			if !tab.ofFrontend() || tab.sent.frontend != raw {
				m := frontendMetrics(raw)
				tab.sent, tab.adopted, lays = &m, true, true
			}
		} else if tab.ofFrontend() {
			released = true
		}
		var err error
		switch {
		case released:
			// Also when the page does not answer now: the next follow clears it.
			tab.sent, tab.adopted, tab.restore = nil, false, true
			err = d.release(ctx, page, tab)
		case !lays:
			if watch != nil && watch.picture != held { // asCaptured moved it
				setVisibleSize(ctx, page, held)
			}
		case tab.sent == nil:
			if err = tab.putBack(ctx, page); err == nil {
				err = tab.keepSize(ctx, page, was, layout)
			}
		default:
			err = tab.putBack(ctx, page)
		}
		if err != nil {
			log.Printf("[browser] the page was not put back after a capture: %v", err)
		}
	}()
	if lays {
		whole = contentLayout(whole, layout.w, layout.h)
		// A capture gives the view its size (asCaptured). A hidden tab whose view
		// had the layout's keeps that once the metrics are cleared.
		whole.DontSetVisibleSize = tab.watch != nil || tab.sent == nil
		if err := tab.layOut(page, whole); err != nil {
			return err
		}
		if mobile {
			if err := unscroll(page); err != nil {
				return err
			}
		}
	}
	return fn()
}

// unscroll takes a mobile page to its top left. One wider than its screen has
// room to scroll also when its screen is as high as its content.
func unscroll(page *rod.Page) error {
	world, err := proto.PageCreateIsolatedWorld{FrameID: page.FrameID, WorldName: viewWorld}.Call(page)
	if err != nil {
		return err
	}
	_, err = proto.RuntimeEvaluate{Expression: `document.documentElement.scrollIntoView({block: 'start', inline: 'start', behavior: 'instant'})`, ContextID: world.ExecutionContextID}.Call(page)
	return err
}

// picture is the size a capture gives the browser's view of a page of size s, at
// the page's pixel ratio over the display's, in the browser's own arithmetic.
func (s pageSize) picture(scale float64) pageSize {
	return pageSize{int(float32(s.w) * float32(scale)), int(float32(s.h) * float32(scale))}
}

// letGoWatch looks out for another client letting go of a page while a capture
// lays it out. Chromium ends a capture by giving the page and the browser's
// view back what they had when it began, so the let-go shows only until then:
// the view is at the size of the window's content, as whose has it.
type letGoWatch struct {
	page    *rod.Page
	window  pageSize  // the window's outer size while the client held the page
	held    pageSize  // the page's size before a capture
	picture pageSize  // the view's size during one: the layout's in the display's pixels
	ratio   float64   // the page's pixel ratio while it is held
	scales  []float64 // the page's scale while it is held, and once it is let go
	saw     atomic.Bool
	stop    chan struct{}
	stopped chan struct{}
}

// watchLetGo starts a watch of a page at the size was, about to be laid out at
// layout. It is nil when nothing can be told: the view is, or a capture moves
// it to, a size that the window's content may have. metrics are the page's as
// it is held.
func (tab *tabView) watchLetGo(page *rod.Page, was, layout pageSize, metrics *proto.PageGetLayoutMetricsResult) *letGoWatch {
	zoom, display := viewScales(metrics)
	w := &letGoWatch{page: page, window: tab.window, held: was, picture: layout, scales: []float64{zoom}, stop: make(chan struct{}), stopped: make(chan struct{})}
	if tab.sent == nil {
		var err error
		if w.window, err = windowSize(page); err != nil {
			return nil
		}
	} else if tab.sent.Ratio > 0 && display > 0 {
		w.picture, w.ratio = layout.picture(tab.sent.Ratio/display), tab.sent.Ratio
	}
	moves := []pageSize{was, layout, w.picture, besides(layout), besides(w.picture)}
	if v := metrics.CSSVisualViewport; v != nil && v.Scale > 0 && math.Abs(v.Scale-1) > 1e-3 {
		// The other scale takes the view for one as large as the page's part it shows.
		w.scales = append(w.scales, zoom*v.Scale)
		moves = append(moves, pageSize{int(math.Round(v.ClientWidth * zoom)), 1})
	}
	for _, s := range moves {
		if s.w == w.window.w && s.h <= w.window.h {
			return nil
		}
	}
	w.look(page.GetContext())
	go func() {
		defer close(w.stopped)
		start := time.Now()
		for !w.saw.Load() {
			select {
			case <-w.stop:
				return
			default:
			}
			w.look(page.GetContext())
			// No pause at first: the capture may be over a moment after the let-go.
			if time.Since(start) > time.Second {
				_ = pause(page.GetContext())
			}
		}
	}()
	return w
}

// look notes whether the client has let go. The view is then given the size the
// capture leaves it at, for the browser to know the window's content size as the
// one to go back to once this session's metrics are cleared.
func (w *letGoWatch) look(ctx context.Context) {
	for _, scale := range w.scales {
		if is, known := viewSeen(ctx, w.page, scale, w.window.w, 1, w.window.h); is && known {
			setVisibleSize(ctx, w.page, w.picture)
			w.saw.Store(true)
			return
		}
	}
}

// asCaptured gives the view the size a capture is about to give it. The browser
// moves the view of a page that is let go only from the size it was last given,
// so the let-go would not show otherwise.
func (w *letGoWatch) asCaptured() {
	if w != nil && w.picture != w.held {
		ctx := w.page.GetContext()
		w.look(ctx)
		setVisibleSize(ctx, w.page, w.picture)
		// Let go between the two, the page has its display's pixel ratio.
		if r, err := readView(ctx, w.page); err == nil && !r.sameRatio(r.ratio, w.ratio) {
			w.saw.Store(true)
		}
	}
}

// end ends the watch, and reports whether the client let go. A window resized
// meanwhile moves the view too.
func (w *letGoWatch) end(ctx context.Context) bool {
	if w == nil {
		return false
	}
	close(w.stop)
	<-w.stopped
	if !w.saw.Load() {
		w.look(ctx)
	}
	// A let-go may leave a mobile page at yet another scale, which the browser
	// learns a little later: look until the view is seen at one size or another.
	settle, cancel := context.WithTimeout(ctx, leaveReadWait)
	defer cancel()
	for !w.saw.Load() {
		r, err := readView(settle, w.page)
		if err != nil {
			return false
		}
		w.scales = []float64{r.scale}
		if w.look(settle); w.saw.Load() {
			break
		}
		for _, s := range []pageSize{w.picture, w.held} {
			if viewIs(settle, w.page, r.scale, s.w, s.h, s.h) {
				return false
			}
		}
		if pause(settle) != nil {
			return false
		}
	}
	now, err := windowSize(w.page.Context(ctx))
	return err == nil && now == w.window
}

// wake keeps a tab behind another drawing while it is captured, until stop. On
// Linux a capture of one may wait without end for a frame, unless the browser's
// view was just resized: it is, before the capture and again while it lasts. The
// page is not asked anything, since it may be busy with the capture's layout.
// followMu is held.
func (tab *tabView) wake(page *rod.Page) (stop func()) {
	if !tab.hidden {
		return func() {}
	}
	tab.woken = true
	layout := tab.layout
	picture := layout
	if tab.sent != nil && tab.sent.Ratio > 0 && tab.display > 0 {
		picture = picture.picture(tab.sent.Ratio / tab.display)
	}
	ctx, cancel := context.WithCancel(page.GetContext())
	nudge := func() {
		setVisibleSize(page.GetContext(), page, besides(picture))
		setVisibleSize(page.GetContext(), page, picture)
	}
	nudge()
	ended := make(chan struct{})
	go func() {
		defer close(ended)
		for wait := wakeWait; ; wait *= 2 { // a large page may take long to draw
			select {
			case <-ctx.Done():
				return
			case <-time.After(wait):
				nudge()
			}
		}
	}()
	return func() {
		cancel()
		<-ended
		if tab.watch == nil && picture != layout { // else the watch has the view
			// The capture's time may be over: the browser gets the call all the same.
			undo, cancel := context.WithTimeout(context.WithoutCancel(ctx), leaveReadWait)
			defer cancel()
			setVisibleSize(undo, page, layout)
		}
	}
}

// keepSize gives a tab whose temporary layout was cleared the size it had
// before, when that was another client's and did not come back by itself.
func (tab *tabView) keepSize(ctx context.Context, page *rod.Page, was viewReading, layout pageSize) error {
	settle, cancel := context.WithTimeout(ctx, viewportReadWait)
	defer cancel()
	now, err := waitView(settle, page, func(r viewReading) bool { return r.size() != layout || viewAt(settle, page, r) })
	switch {
	case now.size() == was.size(): // also when that is the layout's
		return err
	case now.size() == layout:
		// Another client let go meanwhile: the view has the layout's size, and so
		// has the page.
		if !toWindow(ctx, page) {
			setVisibleSize(ctx, page, was.size())
		}
		return nil
	case err != nil:
		return err
	}
	return tab.send(ctx, page, was.asRead(false), true)
}

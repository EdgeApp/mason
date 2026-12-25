package uiautomator2

// maestro-d: a web page in the hierarchy. Since Chrome 158 UiAutomator shows
// a page as an empty view unless an accessibility service runs. The page is
// then read over DevTools (webpages.go) by webpage.js, and its elements are
// added to the page source under that view, at their place on the screen.

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/go-rod/rod/lib/cdp"
)

//go:embed webpage.js
var webPageScript string

const (
	webViewClass = "android.webkit.WebView"
	// compositorID is the view a Chromium browser draws its page in.
	compositorID = ":id/compositor_view_holder"
	// maxPageViews is how many empty views of an app are read.
	maxPageViews = 3
	// pagesReadLimit bounds everything one search does over DevTools: the
	// look-up and the reads of all views.
	pagesReadLimit = 2 * time.Second
	// readEndMargin is how long before a read's end the page gives it up, so
	// that a walk its caller has left does not go on.
	readEndMargin = 100 * time.Millisecond
	// walkEndMargin is how long before that the walk ends itself, for its
	// answer to be made, and minWalkMs the least it is given.
	walkEndMargin = 200 * time.Millisecond
	minWalkMs     = 50
	// missKept is how long an outcome with no page is kept, so that polling
	// repeats neither the shell calls nor the connections.
	missKept = 2 * time.Second
	// edgeTolerance is how far a toolbar may be from the view's top, and a
	// view past the WebView it is a part of, in pixels.
	edgeTolerance = 2
)

// readLimits are what webpage.js may take: milliseconds, elements, and
// characters of text in one element and in all.
type readLimits struct {
	Ms       int `json:"ms"`
	Elements int `json:"elements"`
	Text     int `json:"text"`
	Total    int `json:"total"`
}

var defaultReadLimits = readLimits{Ms: 1000, Elements: 5000, Text: 20_000, Total: 1_000_000}

// pageView is a web page's view in a page source, empty there.
type pageView struct {
	box core.Bounds
	// whole is all of an app's WebView, as DevTools describes it. The source
	// gives only the part its parents and the screen leave of it, which is box.
	// It is empty for a browser's view.
	whole   core.Bounds
	pkg     string
	browser bool // it is in a browser's compositor view
	holder  int  // which one: the place of its tag in the source

	// A browser draws its toolbar over the view. toolbar is that toolbar's
	// bottom when it is at the view's top, else 0, and end is where the area
	// a page can fill ends.
	toolbar, end int

	// Where the source's elements go: after the start tag that ends at `at`,
	// which closes itself when tag is set.
	at  int
	tag string
}

// sourceNode is an open element of a page source.
type sourceNode struct {
	tag, class, id, pkg string
	box                 core.Bounds
	at                  int
	children            int
}

// emptyPageViews finds the web pages' views in a page source that hold
// nothing, the largest first: every android.webkit.WebView, and the view a
// browser's compositor_view_holder shows its page as. That one is a
// FrameLayout whose label is translated, so its place decides: it is at most
// two levels below the holder, fills at least half of it, and is not the
// surface the page is drawn on.
func emptyPageViews(source string) []pageView {
	if !strings.Contains(source, webViewClass) && !strings.Contains(source, compositorID) {
		return nil
	}
	var views []pageView
	var open []*sourceNode
	var bars, hairlines, bottoms []sourceNode // a browser's toolbars
	dec := xml.NewDecoder(strings.NewReader(source))
	for {
		tok, err := dec.Token()
		if err != nil {
			break // the end, or what ParsePageSource will report
		}
		switch t := tok.(type) {
		case xml.StartElement:
			n := &sourceNode{tag: t.Name.Local, class: t.Name.Local, at: int(dec.InputOffset())}
			for _, a := range t.Attr {
				switch a.Name.Local {
				case "class":
					n.class = a.Value
				case "resource-id":
					n.id = a.Value
				case "package":
					n.pkg = a.Value
				case "bounds":
					n.box = parseBounds(a.Value)
				}
			}
			if len(open) > 0 {
				open[len(open)-1].children++
			}
			switch n.id {
			case n.pkg + ":id/control_container":
				bars = append(bars, *n)
			case n.pkg + ":id/toolbar_hairline":
				hairlines = append(hairlines, *n)
			case n.pkg + ":id/bottom_container_slot":
				bottoms = append(bottoms, *n)
			}
			open = append(open, n)
		case xml.EndElement:
			if len(open) == 0 {
				return nil
			}
			n := open[len(open)-1]
			open = open[:len(open)-1]
			if n.children > 0 || n.box.Width <= 0 || n.box.Height <= 0 {
				continue
			}
			v := pageView{box: n.box, pkg: n.pkg, at: n.at}
			if strings.HasSuffix(source[:n.at], "/>") {
				v.tag = n.tag
			}
			for depth := 1; depth <= 2 && depth <= len(open); depth++ {
				holder := open[len(open)-depth]
				if holder.id == holder.pkg+compositorID {
					v.holder = holder.at
					v.browser = strings.Contains(n.class, "WebView") ||
						(!strings.HasSuffix(n.class, "SurfaceView") && !strings.HasSuffix(n.class, "TextureView") &&
							2*n.box.Width*n.box.Height >= holder.box.Width*holder.box.Height)
				}
			}
			if v.browser || n.class == webViewClass {
				views = append(views, v)
			}
		}
	}
	for i := range views {
		if views[i].browser {
			views[i].placeToolbars(bars, hairlines, bottoms)
		}
	}
	slices.SortStableFunc(views, func(a, b pageView) int {
		return b.box.Width*b.box.Height - a.box.Width*a.box.Height
	})
	return views
}

// placeToolbars finds the browser's toolbars over the view.
func (v *pageView) placeToolbars(bars, hairlines, bottoms []sourceNode) {
	v.end = v.box.Y + v.box.Height
	for _, bar := range bars {
		if bar.pkg != v.pkg || bar.box.Height <= 0 || abs(bar.box.Y-v.box.Y) > edgeTolerance {
			continue
		}
		v.toolbar = bar.box.Y + bar.box.Height
		// The page begins under the line below the toolbar.
		for _, line := range hairlines {
			if line.pkg == v.pkg && line.box.Height > 0 && line.box.Y+line.box.Height == v.toolbar {
				v.toolbar = line.box.Y
				break
			}
		}
	}
	for _, bar := range bottoms {
		if bar.pkg == v.pkg && bar.box.Height > 0 && bar.box.Y > v.box.Y && bar.box.Y < v.end {
			v.end = bar.box.Y
		}
	}
}

// holds reports whether inner is a part of outer, but for a rounded edge.
func holds(outer, inner core.Bounds) bool {
	return inner.X >= outer.X-edgeTolerance && inner.Y >= outer.Y-edgeTolerance &&
		inner.X+inner.Width <= outer.X+outer.Width+edgeTolerance &&
		inner.Y+inner.Height <= outer.Y+outer.Height+edgeTolerance
}

func abs(n int) int { return max(n, -n) }

// pageElement is one element webpage.js read. Its box is left, top, right
// and bottom in CSS pixels of the layout viewport.
type pageElement struct {
	Class      string     `json:"class"`
	Text       string     `json:"text"`
	Name       string     `json:"name"`
	Hint       string     `json:"hint"`
	ID         string     `json:"id"`
	Box        [4]float64 `json:"box"`
	Clickable  bool       `json:"clickable"`
	Disabled   bool       `json:"disabled"`
	Checked    bool       `json:"checked"`
	Selected   bool       `json:"selected"`
	Focused    bool       `json:"focused"`
	Scrollable bool       `json:"scrollable"`
	// Cut is how much of it is out of sight past each edge of the box, in
	// percent.
	Cut [4]int `json:"cut"`
}

// pageRead is webpage.js's answer: the visual viewport and what is in it.
type pageRead struct {
	InnerWidth  float64       `json:"innerWidth"`
	InnerHeight float64       `json:"innerHeight"`
	Left        float64       `json:"left"`
	Top         float64       `json:"top"`
	Width       float64       `json:"width"`
	Height      float64       `json:"height"`
	Scrollable  bool          `json:"scrollable"`
	Partial     bool          `json:"partial"`
	Failure     string        `json:"failure"` // the first error in the page that left an element out
	Visited     int           `json:"visited"`
	Ms          float64       `json:"ms"`
	Elements    []pageElement `json:"elements"`
}

// pagePlace maps a page's CSS pixels to the screen's.
type pagePlace struct {
	left, top   float64 // where the visual viewport starts on the screen
	scale       float64
	cssX, cssY  float64 // where it starts in the layout viewport
	visibleArea core.Bounds
}

// place finds where on the screen the page is.
func (v pageView) place(p *pageRead) pagePlace {
	at := pagePlace{
		left: float64(v.box.X), top: float64(v.pageTop(p)),
		scale: float64(v.box.Width) / p.Width, cssX: p.Left, cssY: p.Top,
	}
	if v.whole.Width > 0 {
		at.left, at.top = float64(v.whole.X), float64(v.whole.Y)
		at.scale = float64(v.whole.Width) / p.Width
	}
	at.visibleArea = at.onScreen([4]float64{p.Left, p.Top, p.Left + p.Width, p.Top + p.Height}, v.box)
	return at
}

// pageTop is where the page starts, for a view with no whole: at its top. A browser's view starts under the status bar, with the toolbar drawn
// over it, so its page starts at the view's top or at the toolbar's bottom:
// where its end then comes nearest to the end of the area it can fill. With
// the keyboard up the ends say nothing.
func (v pageView) pageTop(p *pageRead) int {
	if v.toolbar == 0 || p.InnerWidth <= 0 {
		return v.box.Y
	}
	// innerWidth and innerHeight are whole numbers, so the visual viewport may
	// look shorter by the part of a pixel they leave out.
	rounding := 1 + p.InnerHeight/p.InnerWidth
	if zoom := p.InnerWidth / p.Width; p.Height*zoom < p.InnerHeight-rounding {
		return v.toolbar
	}
	height := p.InnerHeight * float64(v.box.Width) / p.InnerWidth
	off := func(top int) float64 { return math.Abs(float64(top) + height - float64(v.end)) }
	if off(v.box.Y) < off(v.toolbar) {
		return v.box.Y
	}
	return v.toolbar
}

// onScreen is a CSS box in the screen's pixels, clipped to the view.
func (at pagePlace) onScreen(box [4]float64, view core.Bounds) core.Bounds {
	x := func(css float64) int { return int(math.Round(at.left + (css-at.cssX)*at.scale)) }
	y := func(css float64) int { return int(math.Round(at.top + (css-at.cssY)*at.scale)) }
	left, top := max(x(box[0]), view.X), max(y(box[1]), view.Y)
	right, bottom := min(x(box[2]), view.X+view.Width), min(y(box[3]), view.Y+view.Height)
	return core.Bounds{X: left, Y: top, Width: max(right-left, 0), Height: max(bottom-top, 0)}
}

// inPage is a point of the screen in the page's CSS pixels.
func (at pagePlace) inPage(x, y int) (cssX, cssY float64) {
	return (float64(x)+0.5-at.left)/at.scale + at.cssX, (float64(y)+0.5-at.top)/at.scale + at.cssY
}

// viewRead is a page that was read, and its view.
type viewRead struct {
	view    pageView
	page    *pageRead
	place   pagePlace
	session *webSession
}

// xml is the page's elements, side by side under one WebView element.
func (r viewRead) xml() string {
	var out bytes.Buffer
	attr := func(name, value string) {
		out.WriteString(" " + name + `="`)
		_ = xml.EscapeText(&out, []byte(value))
		out.WriteByte('"')
	}
	flag := func(name string, on bool) { attr(name, fmt.Sprint(on)) }
	bounds := func(b core.Bounds) string {
		return fmt.Sprintf("[%d,%d][%d,%d]", b.X, b.Y, b.X+b.Width, b.Y+b.Height)
	}
	out.WriteString("<" + webViewClass)
	attr("package", r.view.pkg)
	attr("class", webViewClass)
	attr("text", "")
	flag("enabled", true)
	flag("clickable", false)
	flag("scrollable", r.page.Scrollable)
	attr("bounds", bounds(r.place.visibleArea))
	flag("displayed", true)
	flag("web-page", true)
	out.WriteByte('>')
	for i, e := range r.page.Elements {
		box := r.place.onScreen(e.Box, r.view.box)
		if box.Width == 0 || box.Height == 0 {
			continue
		}
		out.WriteString("<" + e.Class)
		attr("index", fmt.Sprint(i))
		attr("package", r.view.pkg)
		attr("class", e.Class)
		attr("text", e.Text)
		attr("content-desc", e.Name)
		attr("resource-id", e.ID)
		attr("hint", e.Hint)
		flag("checked", e.Checked)
		flag("clickable", e.Clickable)
		flag("enabled", !e.Disabled)
		flag("focused", e.Focused)
		flag("scrollable", e.Scrollable)
		flag("selected", e.Selected)
		attr("bounds", bounds(box))
		flag("displayed", true)
		if e.Cut != [4]int{} {
			attr("cut", strings.Trim(fmt.Sprint(e.Cut), "[]"))
		}
		out.WriteString("/>")
	}
	out.WriteString("</" + webViewClass + ">")
	return out.String()
}

// inSourceOrder is the pages in the order of their views in the source.
func inSourceOrder(pages []viewRead) []viewRead {
	pages = slices.Clone(pages)
	slices.SortFunc(pages, func(a, b viewRead) int { return a.view.at - b.view.at })
	return pages
}

// splicePages adds the pages to the source at their views. Every other byte
// stays the server's own.
func splicePages(source string, pages []viewRead) string {
	pages = inSourceOrder(pages)
	var out strings.Builder
	done := 0
	for _, p := range pages {
		if p.view.tag == "" {
			out.WriteString(source[done:p.view.at])
			out.WriteString(p.xml())
		} else {
			out.WriteString(source[done : p.view.at-len("/>")])
			out.WriteString(">" + p.xml() + "</" + p.view.tag + ">")
		}
		done = p.view.at
	}
	out.WriteString(source[done:])
	return out.String()
}

// pageUnreadError is a web page on screen that could not be read in full. It
// stands in for a not-found result: what was looked for may be in that page.
type pageUnreadError struct{ reason error }

func (e *pageUnreadError) Error() string {
	return "the web page on screen could not be read: " + e.reason.Error()
}
func (e *pageUnreadError) Unwrap() error { return e.reason }

// pagesRead is the outcome of reading the pages in a source's empty views.
type pagesRead struct {
	pages     []viewRead
	unread    *pageUnreadError // some of them could not be read, or not in full
	noSocket  bool             // the app gives no way to its pages
	kept      bool             // no page was looked for: it is the last outcome
	cancelled error            // the caller's call ended
	took      time.Duration
}

// readPages reads the pages shown in views, the largest first. An outcome
// with no page is kept for missKept, and used again unless fresh is set. All
// of it ends within pagesReadLimit.
func (w *webPages) readPages(parent context.Context, views []pageView, fresh bool) pagesRead {
	w.mu.Lock()
	defer w.mu.Unlock()
	pkg := views[0].pkg
	if !fresh && w.missPkg == pkg && time.Now().Before(w.missUntil) {
		return w.miss
	}
	started := time.Now()
	ctx, cancel := context.WithTimeout(parent, pagesReadLimit)
	defer cancel()
	read := w.readViews(ctx, views)
	read.took = time.Since(started)
	w.lastRead, w.missPkg = read.pages, ""
	if err := parent.Err(); err != nil {
		return pagesRead{cancelled: err}
	}
	if len(read.pages) == 0 {
		w.miss, w.missPkg, w.missUntil = pagesRead{unread: read.unread, noSocket: read.noSocket, kept: true}, pkg, time.Now().Add(missKept)
	}
	return read
}

// forgetMiss drops the outcome kept from an earlier search. A step starts
// with it: the page may have come up since the step before.
func (w *webPages) forgetMiss() {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.missPkg = ""
}

// missAge is how long ago the kept outcome was found.
func (w *webPages) missAge() time.Duration {
	w.mu.Lock()
	defer w.mu.Unlock()
	return missKept - time.Until(w.missUntil)
}

func (w *webPages) readViews(ctx context.Context, views []pageView) (read pagesRead) {
	unread := func(miss *noPageError) {
		if read.unread == nil {
			read.unread = &pageUnreadError{reason: miss}
		}
	}
	pkg, err := w.frontApp(ctx)
	if err != nil {
		w.drop()
		unread(&noPageError{kind: frontAppUnread, err: err})
		return read
	}
	// Another app's view behind or beside it is left as it is.
	views = slices.DeleteFunc(slices.Clone(views), func(v pageView) bool { return v.pkg != pkg })
	if len(views) == 0 {
		return read
	}
	var beyond []pageView
	if len(views) > maxPageViews {
		views, beyond = views[:maxPageViews], views[maxPageViews:]
	}
	found, err := w.pagesOf(ctx, pkg, views)
	if err != nil {
		var miss *noPageError
		if errors.As(err, &miss) {
			read.noSocket = miss.kind == noSocket
			if !read.noSocket && miss.kind != noneVisible {
				unread(miss)
			}
		}
		return read
	}
	for i, at := range found {
		if at.miss != nil {
			unread(at.miss)
			continue
		}
		page, err := at.session.read(ctx, w.limits)
		if err != nil {
			// A page that ended the walk itself has a connection that works.
			if !errors.As(err, new(*cdp.Error)) {
				w.forget(at.session)
			}
			unread(&noPageError{kind: pageSilent, pkg: pkg, err: err})
			continue
		}
		logger.Info("web page: %d elements of %d nodes read in %.0f ms (partial: %t)",
			len(page.Elements), page.Visited, page.Ms, page.Partial)
		if page.Failure != "" {
			failure := truncate(page.Failure, 200)
			logger.Warn("web page: an element was left out: %s", failure)
			unread(&noPageError{kind: elementUnread, pkg: pkg, err: errors.New(failure)})
		} else if page.Partial {
			unread(&noPageError{kind: pageTooLarge, pkg: pkg})
		}
		view := views[i]
		if holds(at.box, view.box) {
			view.whole = at.box
		}
		read.pages = append(read.pages, viewRead{view: view, page: page, place: view.place(page), session: at.session})
	}
	for _, v := range beyond {
		unread(&noPageError{kind: noViewPage, pkg: pkg, view: v.box})
	}
	return read
}

// forget closes one kept session, and the forward with the last.
func (w *webPages) forget(session *webSession) {
	session.close()
	w.sessions = slices.DeleteFunc(w.sessions, func(s *webSession) bool { return s == session })
	if len(w.sessions) == 0 {
		w.drop()
	}
}

// read runs webpage.js in the page. The page ends it before ctx does, and the
// walk ends itself before that, with what it has by then.
func (s *webSession) read(ctx context.Context, limits readLimits) (*pageRead, error) {
	limit := pagesReadLimit
	if deadline, ok := ctx.Deadline(); ok {
		limit = time.Until(deadline)
	}
	limits.Ms = min(limits.Ms, max(int((limit-readEndMargin-walkEndMargin).Milliseconds()), minWalkMs))
	options, err := json.Marshal(limits)
	if err != nil {
		return nil, err
	}
	answer, err := s.evaluate(ctx, "("+webPageScript+")("+string(options)+")", limit-readEndMargin, false)
	if err != nil {
		return nil, err
	}
	if answer.ExceptionDetails != nil {
		return nil, errors.New(answer.exceptionText())
	}
	var page pageRead
	if err := json.Unmarshal(answer.Result.Value, &page); err != nil {
		return nil, fmt.Errorf("the page's answer: %w", err)
	}
	if page.Width <= 0 || page.Height <= 0 {
		return nil, errors.New("it has no size")
	}
	return &page, nil
}

// screenRead is a page source with the web pages in it.
type screenRead struct {
	source string
	// views is how many web pages the source shows as empty views.
	views int
	pagesRead
}

// withPages adds the web pages on screen to a source of the server's.
func (d *Driver) withPages(source string, fresh bool) screenRead {
	screen := screenRead{source: source}
	d.pageReadTook = 0
	if d.webPages == nil {
		return screen
	}
	views := emptyPageViews(source)
	if len(views) == 0 {
		return screen
	}
	screen.views = len(views)
	screen.pagesRead = d.webPages.readPages(d.parentContext(), views, fresh)
	if len(screen.pages) > 0 {
		screen.source = splicePages(source, screen.pages)
		d.pageReadTook = screen.took
	}
	return screen
}

// screenSource is the page source with the web pages on screen in it. Its
// unread is set when one of them could not be read in full; the source then
// holds what there is.
func (d *Driver) screenSource() (screenRead, error) {
	source, err := d.pageSource()
	if err != nil {
		return screenRead{}, err
	}
	screen := d.withPages(source, false)
	return screen, screen.cancelled
}

// restAfterPageRead waits as long as the last search's page read took, 1 s at
// most, so that a polling step leaves the page half of its time.
func (d *Driver) restAfterPageRead(ctx context.Context) { d.restAtLeast(ctx, 0) }

// restAtLeast is restAfterPageRead for a poll that needs a pause of its own.
func (d *Driver) restAtLeast(ctx context.Context, least time.Duration) {
	rest := max(least, min(d.pageReadTook, time.Second))
	d.pageReadTook = 0
	if rest <= 0 {
		return
	}
	select {
	case <-ctx.Done():
	case <-time.After(rest):
	}
}

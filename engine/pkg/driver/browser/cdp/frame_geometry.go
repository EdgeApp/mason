package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// Where things in the frame switchFrame selected are on the page. CDP gives
// an element's quads in its session's viewport, and the mouse works in the
// tab's. A frame in the tab's process shares the tab's session; the document
// of a frame in a process of its own has its own viewport, which its
// <iframe>'s content quad places on the page. The quad also carries what a
// transform does to the frame.
//
// CSS zoom of an <iframe>, or around it, scales the document inside too. Chrome
// divides the quads of that document by it, which is right in the document's
// own viewport alone, so in a session's they are multiplied by it (frameZooms).

import (
	"context"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// revealGap is the time between two readings of an element's place that must
// agree before a step acts on it. A variable, as those in frame_act.go.
var revealGap = 50 * time.Millisecond

// frameSizeWait is how long a frame in a process of its own may take to get the
// size its <iframe> has in a new layout.
const frameSizeWait = time.Second

// affine maps (x, y) to (a*x + c*y + e, b*x + d*y + f).
type affine struct{ a, b, c, d, e, f float64 }

var identity = affine{a: 1, d: 1}

func (m affine) at(p proto.Point) proto.Point {
	return proto.NewPoint(m.a*p.X+m.c*p.Y+m.e, m.b*p.X+m.d*p.Y+m.f)
}

// after is the map that applies n, then m.
func (m affine) after(n affine) affine {
	return affine{
		a: m.a*n.a + m.c*n.b, b: m.b*n.a + m.d*n.b,
		c: m.a*n.c + m.c*n.d, d: m.b*n.c + m.d*n.d,
		e: m.a*n.e + m.c*n.f + m.e, f: m.b*n.e + m.d*n.f + m.f,
	}
}

// inverse is the map back, or false when m flattens the plane.
func (m affine) inverse() (affine, bool) {
	det := m.a*m.d - m.b*m.c
	if math.Abs(det) < 1e-9 {
		return affine{}, false
	}
	return affine{
		a: m.d / det, b: -m.b / det, c: -m.c / det, d: m.a / det,
		e: (m.c*m.f - m.d*m.e) / det, f: (m.b*m.e - m.a*m.f) / det,
	}, true
}

// viewRect is a box of a viewport.
type viewRect struct{ left, top, right, bottom float64 }

func (r viewRect) empty() bool { return r.right <= r.left || r.bottom <= r.top }

func (r viewRect) center() proto.Point {
	return proto.NewPoint((r.left+r.right)/2, (r.top+r.bottom)/2)
}

func (r viewRect) within(o viewRect) viewRect {
	return viewRect{max(r.left, o.left), max(r.top, o.top), min(r.right, o.right), min(r.bottom, o.bottom)}
}

func (r viewRect) corners() []proto.Point {
	return []proto.Point{{X: r.left, Y: r.top}, {X: r.right, Y: r.top}, {X: r.right, Y: r.bottom}, {X: r.left, Y: r.bottom}}
}

// bounds are the whole pixels r starts in, as elementInfo has them.
func (r viewRect) bounds() core.Bounds {
	return core.Bounds{X: int(r.left), Y: int(r.top), Width: int(r.right - r.left), Height: int(r.bottom - r.top)}
}

// covering are the whole pixels that cover r.
func (r viewRect) covering() core.Bounds {
	left, top := math.Floor(r.left), math.Floor(r.top)
	return core.Bounds{X: int(left), Y: int(top), Width: int(math.Ceil(r.right) - left), Height: int(math.Ceil(r.bottom) - top)}
}

// boxOf is the smallest box around pts.
func boxOf(pts []proto.Point) viewRect {
	r := viewRect{math.Inf(1), math.Inf(1), math.Inf(-1), math.Inf(-1)}
	for _, p := range pts {
		r = viewRect{min(r.left, p.X), min(r.top, p.Y), max(r.right, p.X), max(r.bottom, p.Y)}
	}
	return r
}

// mapped is the box around r's corners after m.
func (r viewRect) mapped(m affine) viewRect {
	pts := r.corners()
	for i, p := range pts {
		pts[i] = m.at(p)
	}
	return boxOf(pts)
}

// ownerFrame is an <iframe> between the tab's document and an element's.
type ownerFrame struct {
	page *rod.Page              // the document the <iframe> is in
	node proto.DOMBackendNodeID // the <iframe>, or elem
	elem *rod.Element
	own  bool // its document has a session, so a viewport, of its own
	// inside is its document, nil when elem's contentWindow is the way to it.
	inside *rod.Page
}

// within is o with its documents' calls ended by ctx.
func (o ownerFrame) within(ctx context.Context) ownerFrame {
	o.page = o.page.Context(ctx)
	if o.inside != nil {
		o.inside = o.inside.Context(ctx)
	}
	return o
}

// ratioInside is the devicePixelRatio of the <iframe>'s document, which holds
// every zoom around the document.
func (o ownerFrame) ratioInside() (float64, error) {
	var res *proto.RuntimeRemoteObject
	var err error
	if o.inside != nil {
		res, err = o.inside.Eval(`() => devicePixelRatio`)
	} else {
		res, err = o.elem.Eval(`() => this.contentWindow.devicePixelRatio`)
	}
	if err != nil {
		return 0, err
	}
	return res.Value.Num(), nil
}

// frameZoom is the CSS zoom, in the viewport of an <iframe>'s session, of the
// document the <iframe> is in and of the one inside it.
type frameZoom struct{ around, inside float64 }

// frameZooms are the zooms at each <iframe> of chain, which starts in the tab's
// document, and the devicePixelRatio of the document whose viewport the last
// one's session has: a document in it is zoomed by its own over that.
func frameZooms(chain []ownerFrame) (zooms []frameZoom, session float64, err error) {
	res, err := chain[0].page.Eval(`() => devicePixelRatio`)
	if err != nil {
		return nil, 0, err
	}
	session, last := res.Value.Num(), 1.0
	for _, o := range chain {
		ratio, err := o.ratioInside()
		if err != nil {
			return nil, 0, err
		}
		z := frameZoom{around: last, inside: ratio / session}
		zooms = append(zooms, z)
		if last = z.inside; o.own {
			session, last = ratio, 1
		}
	}
	return zooms, session, nil
}

// frameView is the viewport of the document in an owner frame.
type frameView struct {
	toPage         affine // from it to the tab's viewport
	width, height  float64
	insetX, insetY float64 // of the content in the <iframe>'s border box
}

func (v frameView) whole() viewRect { return viewRect{0, 0, v.width, v.height} }

// levelOwners are the <iframe>s of the selection, outermost first.
func (d *Driver) levelOwners() []ownerFrame {
	owners := make([]ownerFrame, len(d.frame.levels))
	for i, l := range d.frame.levels {
		owners[i] = ownerFrame{page: l.parent, node: l.owner, own: l.document == 0, inside: l.page}
	}
	return owners
}

// ownerChain is every <iframe> from the tab's document down to elem's: those
// of the selection, then the same-origin ones between the selected frame's
// document and elem's.
func (d *Driver) ownerChain(elem *rod.Element) ([]ownerFrame, error) {
	chain := d.levelOwners()
	for i := range chain {
		el, err := chain[i].page.ElementFromNode(&proto.DOMNode{BackendNodeID: chain[i].node})
		if err != nil {
			return nil, err
		}
		chain[i].elem = el
	}
	const owners = `(root) => window.__maestro._ownerIframes(this, root)`
	n, err := elem.Eval(owners+`.length`, d.frameRoot())
	if err != nil {
		return nil, err
	}
	for i := range n.Value.Int() {
		obj, err := elem.Evaluate(rod.Eval(owners+fmt.Sprintf(`[%d]`, i), d.frameRoot()).ByObject())
		if err != nil {
			return nil, err
		}
		el, err := elem.Page().ElementFromObject(obj)
		if err != nil {
			return nil, err
		}
		chain = append(chain, ownerFrame{page: elem.Page(), elem: el})
	}
	return chain, nil
}

// layOut brings the layout of page's process up to date. CDP's quads are of
// the last one the browser drew.
func layOut(page *rod.Page) error {
	_, err := page.Eval(`() => { document.documentElement.getBoundingClientRect(); }`)
	return err
}

// layOutElement is layOut for elem's document, and answers its
// devicePixelRatio.
func layOutElement(elem *rod.Element) (ratio float64, err error) {
	res, err := elem.Eval(`() => { this.getBoundingClientRect(); return this.ownerDocument.defaultView.devicePixelRatio; }`)
	if err != nil {
		return 0, err
	}
	return res.Value.Num(), nil
}

// contentView places the content box of an <iframe> in its session's
// viewport. DOM.getBoxModel gives the border box's size before any
// transform, which tells how far the drawn quads are scaled.
func contentView(o ownerFrame, zoom frameZoom) (frameView, error) {
	noBox := func(why string) (frameView, error) {
		return frameView{}, fmt.Errorf("the frame has no box on the page: %s", why)
	}
	if o.own {
		if err := layOut(o.page); err != nil {
			return frameView{}, err
		}
	}
	req := proto.DOMGetBoxModel{BackendNodeID: o.node}
	if o.node == 0 {
		req.ObjectID = o.elem.Object.ObjectID
	}
	res, err := req.Call(o.page)
	if err != nil {
		return noBox(err.Error())
	}
	border, content := quadCorners(res.Model.Border, zoom.around), quadCorners(res.Model.Content, zoom.around)
	if len(border) < 4 || len(content) < 4 {
		return noBox("no quad")
	}
	length := func(a, b proto.Point) float64 { return math.Hypot(b.X-a.X, b.Y-a.Y) }
	// scale is how long one side of the border box is drawn, to its size,
	// which is rounded: a side drawn at that size is scaled by the zoom alone.
	scale := func(side proto.Point, size int) float64 {
		drawn := length(border[0], side) / zoom.inside
		if size == 0 || math.Abs(drawn-float64(size)) < 1 {
			return zoom.inside
		}
		return zoom.inside * drawn / float64(size)
	}
	v := frameView{
		width:  length(content[0], content[1]) / scale(border[1], res.Model.Width),
		height: length(content[0], content[3]) / scale(border[3], res.Model.Height),
	}
	if !(v.width >= 1 && v.height >= 1) {
		return noBox("it has no size")
	}
	v.toPage = affine{
		a: (content[1].X - content[0].X) / v.width, b: (content[1].Y - content[0].Y) / v.width,
		c: (content[3].X - content[0].X) / v.height, d: (content[3].Y - content[0].Y) / v.height,
		e: content[0].X, f: content[0].Y,
	}
	back, ok := v.toPage.inverse()
	if !ok {
		return noBox("it is flat")
	}
	corner := back.at(border[0])
	v.insetX, v.insetY = -corner.X, -corner.Y
	return v, nil
}

// quadCorners are q's corners, zoom times as far from the origin.
func quadCorners(q proto.DOMQuad, zoom float64) (pts []proto.Point) {
	for i := 0; i+1 < len(q); i += 2 {
		pts = append(pts, proto.NewPoint(q[i]*zoom, q[i+1]*zoom))
	}
	return pts
}

// frameViews are the viewports of the documents in chain, the map from the last
// one's session to the tab's viewport, and that session's devicePixelRatio
// (frameZooms). With ownOnly the frames in their parent's process are left out,
// which costs no call for their place.
func frameViews(chain []ownerFrame, ownOnly bool) (views []frameView, session affine, ratio float64, err error) {
	session = identity
	zooms, ratio, err := frameZooms(chain)
	if err != nil {
		return nil, identity, 0, err
	}
	for i, o := range chain {
		if ownOnly && !o.own {
			continue
		}
		v, err := contentView(o, zooms[i])
		if err != nil {
			return nil, identity, 0, err
		}
		v.toPage = session.after(v.toPage)
		if o.own {
			session = v.toPage
		}
		views = append(views, v)
	}
	return views, session, ratio, nil
}

// framePlace is where something in a chain of frames is on the page.
type framePlace struct {
	views []frameView
	quads [][]proto.Point // in the tab's viewport
}

// placeOf reads where elem, whose owner chain is chain, is.
func placeOf(elem *rod.Element, chain []ownerFrame) (framePlace, error) {
	ratio, err := layOutElement(elem)
	if err != nil {
		return framePlace{}, err
	}
	views, session, around, err := frameViews(chain, false)
	if err != nil {
		return framePlace{}, err
	}
	quads, err := pageQuads(elem, ratio/around, session)
	return framePlace{views: views, quads: quads}, err
}

// pageQuads are elem's quads, zoom times as large and carried from its
// session's viewport by session.
func pageQuads(elem *rod.Element, zoom float64, session affine) ([][]proto.Point, error) {
	shape, err := elem.Shape()
	if err != nil {
		return nil, err
	}
	var quads [][]proto.Point
	for _, q := range shape.Quads {
		pts := quadCorners(q, zoom)
		for i, p := range pts {
			pts[i] = session.at(p)
		}
		quads = append(quads, pts)
	}
	if len(quads) == 0 {
		return nil, errors.New("the element has no box on the page")
	}
	return quads, nil
}

// pageBox is elem's box in the tab's viewport. The place of a frame is asked
// only of one in a process of its own: the others' quads are there already.
// Every call ends with elem's context.
func (d *Driver) pageBox(elem *rod.Element) (viewRect, error) {
	owners := d.levelOwners()
	for i, o := range owners {
		owners[i] = o.within(elem.GetContext())
	}
	_, session, around, err := frameViews(owners, true)
	if err != nil {
		return viewRect{}, err
	}
	// Also the zoom of same-origin <iframe>s between the frame and elem.
	ratio, err := layOutElement(elem)
	if err != nil {
		return viewRect{}, err
	}
	quads, err := pageQuads(elem, ratio/around, session)
	if err != nil {
		return viewRect{}, err
	}
	return framePlace{quads: quads}.box(identity), nil
}

// capturedBox is pageBox in a layout the page was just given. A frame in a
// process of its own gets its new size later than the page has it, so the box
// is read once each has the size of its <iframe>, or after frameSizeWait.
func (d *Driver) capturedBox(elem *rod.Element) (viewRect, error) {
	for deadline := time.Now().Add(frameSizeWait); ; {
		sized, err := d.framesSized(elem.GetContext())
		if err != nil {
			return viewRect{}, err
		}
		if sized || time.Now().After(deadline) || !sleepContext(elem.GetContext(), pressPoll) {
			return d.pageBox(elem)
		}
	}
}

// framesSized reports whether each frame of the selection in a process of its
// own is laid out at the size of its <iframe>.
func (d *Driver) framesSized(ctx context.Context) (bool, error) {
	owners := d.levelOwners()
	for i, o := range owners {
		owners[i] = o.within(ctx)
	}
	zooms, _, err := frameZooms(owners)
	if err != nil {
		return false, err
	}
	for i, o := range owners {
		if !o.own {
			continue
		}
		view, err := contentView(o, zooms[i])
		if err != nil {
			return false, err
		}
		size, err := o.inside.Eval(`() => [innerWidth, innerHeight]`)
		if err != nil {
			return false, err
		}
		if math.Abs(size.Value.Get("0").Num()-view.width) > 1 || math.Abs(size.Value.Get("1").Num()-view.height) > 1 {
			return false, nil
		}
	}
	return true, nil
}

// box is the box around the quads after m.
func (p framePlace) box(m affine) viewRect {
	var pts []proto.Point
	for _, q := range p.quads {
		for _, c := range q {
			pts = append(pts, m.at(c))
		}
	}
	return boxOf(pts)
}

// boxIn is the box in the viewport of the i'th document of the chain.
func (p framePlace) boxIn(i int) viewRect {
	back, _ := p.views[i].toPage.inverse() // contentView refuses a flat one
	return p.box(back)
}

// point resolves a selector's point: in the element's box, as its own
// document lays it out, or the middle of its first drawn part.
func (p framePlace) point(point string) (proto.Point, error) {
	if point == "" {
		for _, q := range p.quads {
			if r := boxOf(q); (r.right-r.left)*(r.bottom-r.top) >= 1 {
				return r.center(), nil
			}
		}
		return proto.Point{}, errors.New("the element has no size on the page")
	}
	last := len(p.views) - 1
	x, y, err := core.PointInBounds(point, p.boxIn(last).bounds())
	if err != nil {
		return proto.Point{}, fmt.Errorf("invalid point coordinates: %w", err)
	}
	return p.views[last].toPage.at(proto.NewPoint(float64(x), float64(y))), nil
}

// shows reports whether percent of the box lies in every viewport of the
// chain, and in the tab's, w by h.
func (p framePlace) shows(w, h, percent int) bool {
	for i, v := range p.views {
		if !core.MeetsVisibility(p.boxIn(i).bounds(), int(math.Ceil(v.width)), int(math.Ceil(v.height)), percent) {
			return false
		}
	}
	return core.MeetsVisibility(p.box(identity).bounds(), w, h, percent)
}

// shown is the part of area, a box of the last document's viewport, that lies
// in every viewport of the chain and in the tab's, w by h, on the page.
func (p framePlace) shown(area viewRect, w, h int) viewRect {
	for i := len(p.views) - 1; i >= 0; i-- {
		up := p.views[i].toPage
		if i > 0 {
			back, _ := p.views[i-1].toPage.inverse()
			up = back.after(up)
		}
		area = area.within(p.views[i].whole())
		if area.empty() {
			return viewRect{}
		}
		area = area.mapped(up)
	}
	return area.within(viewRect{0, 0, float64(w), float64(h)})
}

// reaches reports whether the page's point at lies in every viewport of the
// chain, and in the tab's, w by h.
func (p framePlace) reaches(at proto.Point, w, h int) bool {
	in := func(p proto.Point, w, h float64) bool { return p.X >= 0 && p.Y >= 0 && p.X < w && p.Y < h }
	for _, v := range p.views {
		back, _ := v.toPage.inverse()
		if !in(back.at(at), v.width, v.height) {
			return false
		}
	}
	return in(at, float64(w), float64(h))
}

// moved reports whether the quads are elsewhere than in q.
func (p framePlace) moved(q framePlace) bool {
	if len(p.quads) != len(q.quads) {
		return true
	}
	for i := range p.quads {
		for j, c := range p.quads[i] {
			if math.Hypot(c.X-q.quads[i][j].X, c.Y-q.quads[i][j].Y) > 0.1 {
				return true
			}
		}
	}
	return false
}

// scrollOwners scrolls the <iframe>s of chain into view, innermost first,
// each to the part that holds what read places.
func scrollOwners(chain []ownerFrame, read func() (framePlace, error)) error {
	for i := len(chain) - 1; i >= 0; i-- {
		place, err := read()
		if err != nil {
			return err
		}
		v := place.views[i]
		part := place.boxIn(i).within(v.whole())
		if part.empty() {
			part = v.whole()
		}
		err = proto.DOMScrollIntoViewIfNeeded{ObjectID: chain[i].elem.Object.ObjectID, Rect: &proto.DOMRect{
			X: part.left + v.insetX, Y: part.top + v.insetY, Width: part.right - part.left, Height: part.bottom - part.top,
		}}.Call(chain[i].page)
		if err != nil {
			return err
		}
	}
	return nil
}

// settled is the first of two readings revealGap apart that agree, or the
// last one when nothing came to rest by deadline.
func settled(ctx context.Context, deadline time.Time, read func() (framePlace, error)) (framePlace, error) {
	last, err := read()
	for err == nil && time.Now().Before(deadline) && sleepContext(ctx, revealGap) {
		var place framePlace
		if place, err = read(); err == nil && !place.moved(last) {
			return place, nil
		}
		last = place
	}
	return last, err
}

// revealed is an element of the selected frame that reveal brought into view.
type revealed struct {
	elem  *rod.Element
	chain []ownerFrame
	place framePlace
}

func (r *revealed) read() (framePlace, error) { return placeOf(r.elem, r.chain) }

// readPoint places the pixel at a selector's point instead of all of the
// element.
func (r *revealed) readPoint(point string) func() (framePlace, error) {
	return func() (framePlace, error) {
		place, err := r.read()
		if err != nil {
			return place, err
		}
		at, err := place.point(point)
		place.quads = [][]proto.Point{viewRect{at.X, at.Y, at.X + 1, at.Y + 1}.corners()}
		return place, err
	}
}

// reveal scrolls elem into view, in its own document and then in every one
// above it, and waits until it rests, at most until deadline. Of an element
// too large for one of the views, that shows a selector's point.
func (d *Driver) reveal(elem *rod.Element, point string, deadline time.Time) (*revealed, error) {
	chain, err := d.ownerChain(elem)
	if err != nil {
		return nil, err
	}
	r := &revealed{elem: elem, chain: chain}
	if err := scrollInDocument(elem, point, chain); err != nil {
		return nil, err
	}
	if err := r.scrollOwners(d); err != nil {
		return nil, err
	}
	if r.place, err = settled(d.page.GetContext(), deadline, r.read); err != nil {
		return nil, err
	}
	// An element with no such point is the caller's to refuse, or needs none.
	w, h := d.pointView()
	if at, err := r.place.point(point); err != nil || r.place.reaches(at, w, h) {
		return r, nil
	}
	if err := scrollOwners(r.chain, r.readPoint(point)); err != nil {
		return nil, err
	}
	r.place, err = settled(d.page.GetContext(), deadline, r.read)
	return r, err
}

// scrollInDocument scrolls elem into view in its own document: to the middle,
// unless all of it shows, and then to a selector's point, or the middle of its
// first drawn part, in case one of the boxes it scrolls in is too small for
// it. Chrome tells which boxes those are and whether they show it. chain is
// elem's owner chain.
func scrollInDocument(elem *rod.Element, point string, chain []ownerFrame) error {
	// The box, and its first part's middle in it.
	const measure = `() => {
		const el = this.nodeType === 1 ? this : this.parentElement, r = el.getBoundingClientRect();
		const part = Array.from(el.getClientRects()).find(q => q.width * q.height >= 1) || r;
		return [r.left, r.top, r.width, r.height,
			part.left + part.width / 2 - r.left, part.top + part.height / 2 - r.top];
	}`
	read := func() (m [6]float64, err error) {
		res, err := elem.Eval(measure)
		if err == nil {
			for i, v := range res.Value.Arr() {
				m[i] = v.Num()
			}
		}
		return m, err
	}
	before, err := read()
	if err != nil || before[2]*before[3] == 0 {
		return err // the caller says that it has no box
	}
	scroll := proto.DOMScrollIntoViewIfNeeded{ObjectID: elem.Object.ObjectID}
	if err := scroll.Call(elem); err != nil {
		return err
	}
	at, err := read()
	if err != nil {
		return err
	}
	if at[0] != before[0] || at[1] != before[1] {
		if _, err := elem.Eval(`() => (this.nodeType === 1 ? this : this.parentElement).scrollIntoView({block: 'center', inline: 'center', behavior: 'instant'})`); err != nil {
			return err
		}
	}
	x, y := at[4], at[5]
	if point != "" {
		px, py, err := core.PointInBounds(point, core.Bounds{Width: int(at[2]), Height: int(at[3])})
		if err != nil {
			return nil // the caller refuses it
		}
		x, y = float64(px), float64(py)
	}
	if at[2]*at[3] == 0 {
		return nil
	}
	// Chrome takes the rect as an offset from the box as drawn, in the pixels of
	// the document but for the zoom of the <iframe>s around it.
	zoom := 1.0
	for _, o := range chain {
		res, err := o.elem.Eval(`() => this.currentCSSZoom || 1`)
		if err != nil {
			return err
		}
		zoom *= res.Value.Num()
	}
	scroll.Rect = &proto.DOMRect{X: x * zoom, Y: y * zoom, Width: 1, Height: 1}
	return scroll.Call(elem)
}

// scrollOwners scrolls r's owner frames unless all of the element shows.
func (r *revealed) scrollOwners(d *Driver) (err error) {
	w, h := d.pointView()
	if r.place, err = r.read(); err != nil || r.place.shows(w, h, 100) {
		return err
	}
	return scrollOwners(r.chain, r.read)
}

// frameArea brings the selected frame into view and answers the part of it
// that shows, in the tab's viewport.
func (d *Driver) frameArea() (viewRect, error) {
	root, err := d.frameElement()
	if err != nil {
		return viewRect{}, err
	}
	chain, err := d.ownerChain(root)
	if err != nil {
		return viewRect{}, err
	}
	read := func() (framePlace, error) {
		if err := layOut(d.doc()); err != nil {
			return framePlace{}, err
		}
		views, _, _, err := frameViews(chain, false)
		if err != nil {
			return framePlace{}, err
		}
		v := views[len(views)-1]
		corners := v.whole().corners()
		for i, c := range corners {
			corners[i] = v.toPage.at(c)
		}
		return framePlace{views: views, quads: [][]proto.Point{corners}}, nil
	}
	if err := scrollOwners(chain, read); err != nil {
		return viewRect{}, err
	}
	place, err := settled(d.page.GetContext(), time.Now().Add(restWait), read)
	if err != nil {
		return viewRect{}, err
	}
	w, h := d.pointView()
	area := place.shown(place.views[len(place.views)-1].whole(), w, h)
	if area.empty() {
		return viewRect{}, d.frameError(errors.New("no part of it can be scrolled into view"))
	}
	return area, nil
}

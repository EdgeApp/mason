package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// Acting in the frame switchFrame selected. The mouse and the keyboard are
// the tab's; frame_geometry.go says where on the page an element is.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"slices"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/input"
	"github.com/go-rod/rod/lib/proto"
)

const (
	pressPoll = 20 * time.Millisecond
	// pressWait is how long a frame's listener may take to see a press.
	pressWait = time.Second
	// aimWait is how long the browser may take to send the mouse to a frame
	// that has a process of its own.
	aimWait = time.Second
	// frameFocusWait is how long the browser may take to give a frame that
	// has a process of its own the keyboard.
	frameFocusWait = 2 * time.Second
	// frameAliveWait is how long the tab may take to answer that it is there.
	frameAliveWait  = 2 * time.Second
	maxFrameScrolls = 10
)

// Variables, so that a test which sits one of them out can shorten it.
var (
	// answerWait is how long a call has for its answer once the document it
	// was for has ended.
	answerWait = time.Second
	// restWait is how long a step waits for a moving element to come to rest.
	restWait = defaultClickTimeout
	// coverWait is how long a press waits for what covers its element to leave
	// (a closing dialog, a toast), as nativeClick does on the page.
	coverWait = defaultClickTimeout
	// scrollGap is the time a page has to act on one scroll of
	// scrollUntilVisible before the next.
	scrollGap = 300 * time.Millisecond
)

// press is what a step does with the mouse at a point of the page.
type press func(x, y float64) error

// clicks presses and releases n times.
func (d *Driver) clicks(n int) press {
	return d.pressFor(n, 0)
}

// holdFor presses for t.
func (d *Driver) holdFor(t time.Duration) press {
	return d.pressFor(1, t)
}

func (d *Driver) pressFor(clicks int, t time.Duration) press {
	return func(x, y float64) error {
		mouse := &frameMouse{d: d}
		if err := mouse.MoveTo(proto.NewPoint(x, y)); err != nil {
			return err
		}
		down := mouse.Down(proto.InputMouseButtonLeft, clicks)
		if down == nil {
			time.Sleep(t)
		}
		return errors.Join(down, mouse.Up(proto.InputMouseButtonLeft, clicks))
	}
}

// gestureMouse is what a gesture uses of go-rod's Mouse.
type gestureMouse interface {
	MoveTo(at proto.Point) error
	Down(button proto.InputMouseButton, clicks int) error
	Up(button proto.InputMouseButton, clicks int) error
}

// mouseFor is the mouse of a drag: step's elements may be in the selected
// frame.
func (d *Driver) mouseFor(step flow.Step) gestureMouse {
	if d.frame != nil && usesFrame(step) {
		return &frameMouse{d: d, watched: pressesInFrame(step)}
	}
	return d.page.Mouse
}

// pressesInFrame reports whether a drag step's press goes to the selected frame,
// and not to a point of the page.
func pressesInFrame(step flow.Step) bool {
	switch s := step.(type) {
	case *flow.SwipeStep:
		return true
	case *flow.DragAndDropStep:
		return !s.From.IsEmpty()
	}
	return false
}

// frameMouse is the tab's mouse for one gesture in the selected frame, whose
// document may end with the press or any move after it. The gesture has then
// done its work, and the rest of it still goes to the tab. One that ends before
// the press fails the gesture, and so does one that did not say that it got the
// press, when watched.
type frameMouse struct {
	d       *Driver
	watched bool // until the first move of a drag, which nothing else aims, nor checks the press of
	at      proto.Point
	down    bool

	// From the first move to the release, or to stop.
	document context.Context // ends with the frame's document
	unwatch  context.CancelFunc
	lost     bool        // an event had no answer, so the moves left are not sent
	ended    bool        // a call's answer was that the document is gone
	press    *inputWatch // nil when no document would tell of the press
}

func (m *frameMouse) MoveTo(at proto.Point) error {
	m.at = at
	if m.down {
		return m.send(m.d.mouseEvent(proto.InputDispatchMouseEventTypeMouseMoved, at, proto.InputMouseButtonLeft))
	}
	if m.document == nil {
		m.document, m.unwatch = m.d.watchDocument()
	}
	var err error
	if m.watched {
		err = m.d.aimInFrame(at)
	}
	if err == nil {
		err = m.d.moveMouse(m.document, at)
	}
	if err == nil && m.watched {
		m.watched = false
		err = m.watchPress()
	}
	if err != nil {
		m.stop()
	}
	return err
}

// watchPress listens for the press of a drag at m.at in the document it goes to.
// The mouse is there already, as the page may show something else under it. A
// document inside the frame may be replaced meanwhile, and is then looked for
// again, until answerWait after the first look that failed: one look may take
// longer than that.
func (m *frameMouse) watchPress() error {
	var deadline time.Time
	for {
		root, err := m.d.frameElement()
		if err == nil {
			root, err = m.d.pressDocument(root, m.at)
		}
		if err == nil && root != nil {
			m.press, err = m.d.watchInput(m.document, root, pressEvents...)
		}
		if err == nil {
			return nil
		}
		if deadline.IsZero() {
			deadline = time.Now().Add(answerWait)
		} else if time.Now().After(deadline) {
			return err
		}
		if !sleepContext(m.document, pressPoll) {
			return errInputLost
		}
	}
}

// pressTaken fails a drag whose frame's document ended without having got the
// press. While that stays, a document inside it may have ended, or something may
// have come over it.
func (m *frameMouse) pressTaken() error {
	if m.press == nil {
		return nil
	}
	if !m.ended {
		select {
		case <-m.press.answered:
		case <-m.document.Done():
		case <-time.After(pressWait):
			return nil
		}
	}
	if m.press.took() {
		return nil
	}
	if !m.ended && sleepContext(m.document, answerWait) {
		return nil
	}
	return errInputLost
}

// stop ends the watch on the frame's document, and for the press.
func (m *frameMouse) stop() {
	if m.press != nil {
		m.press.forget()
	}
	if m.unwatch != nil {
		m.unwatch()
	}
}

func (m *frameMouse) Down(button proto.InputMouseButton, clicks int) error {
	if m.document.Err() != nil {
		m.stop()
		return errInputLost
	}
	m.down = true
	event := m.d.mouseEvent(proto.InputDispatchMouseEventTypeMousePressed, m.at, button)
	event.ClickCount = clicks
	return m.send(event)
}

func (m *frameMouse) Up(button proto.InputMouseButton, clicks int) error {
	if !m.down {
		return nil // nothing was pressed
	}
	defer m.stop()
	m.down = false
	event := m.d.mouseEvent(proto.InputDispatchMouseEventTypeMouseReleased, m.at)
	event.Button, event.ClickCount = button, clicks
	if err := m.send(event); err != nil {
		return err
	}
	return m.pressTaken()
}

func (m *frameMouse) send(event proto.InputDispatchMouseEvent) error {
	if m.lost && event.Type == proto.InputDispatchMouseEventTypeMouseMoved {
		return nil
	}
	err := m.d.sendInput(m.document, func(tab *rod.Page) error { return event.Call(tab) })
	m.lost = m.lost || errors.Is(err, errInputLost)
	if err != nil && m.d.documentEnded(m.d.doc(), err) {
		m.ended = true
		return nil
	}
	if err != nil {
		m.stop()
	}
	return err
}

// errInputLost is input that Chrome did not answer, or that was not sent, as
// the frame's document ended.
var errInputLost = errors.New("the frame's document ended before it took the input")

// watchDocument is a context that ends with the selected frame's present
// document: when the frame shows another, which one in a process of its own
// keeps its session through, or is gone.
func (d *Driver) watchDocument() (document context.Context, stop context.CancelFunc) {
	return d.watchFrame(true)
}

// watchFrame is a context that ends once the selected frame is gone: when its
// session ends, when the page removes it or a frame around it, or when one of
// those or the tab gets another document; and, if navigated, when the frame
// itself does. It makes no call.
func (d *Driver) watchFrame(navigated bool) (present context.Context, stop context.CancelFunc) {
	around := map[proto.PageFrameID]bool{proto.PageFrameID(d.page.TargetID): true}
	for _, id := range d.frame.ids() {
		around[id] = true
	}
	own := d.frame.last().id
	ctx, cancel := context.WithCancel(d.doc().GetContext())
	events := d.browser.Context(ctx).Event()
	go func() {
		defer cancel()
		for msg := range events {
			var shows proto.PageFrameNavigated
			var leaves proto.PageFrameDetached
			switch {
			case msg.Load(&shows):
				if around[shows.Frame.ID] && (navigated || shows.Frame.ID != own) {
					return
				}
			case msg.Load(&leaves):
				// Its document goes to another process with a navigation.
				moves := leaves.Reason == proto.PageFrameDetachedReasonSwap
				if around[leaves.FrameID] && (navigated || !moves) {
					return
				}
			}
		}
	}()
	return ctx, cancel
}

// sendInput runs a call that sends input through the tab. Chrome may never
// answer one it passed to a document that is going, so once document has ended
// the call has answerWait left, and then fails with errInputLost.
func (d *Driver) sendInput(document context.Context, call func(tab *rod.Page) error) error {
	ctx, stop := outlive(d.page.GetContext(), document, errInputLost)
	defer stop()
	err := call(d.page.Context(ctx))
	if err != nil && errors.Is(context.Cause(ctx), errInputLost) {
		return errInputLost
	}
	return err
}

// outlive is ctx for a call that document may answer: it ends with why once
// document has been over for answerWait.
func outlive(ctx, document context.Context, why error) (bounded context.Context, stop func()) {
	ctx, cancel := context.WithCancelCause(ctx)
	wait := answerWait
	ends := context.AfterFunc(document, func() { time.AfterFunc(wait, func() { cancel(why) }) })
	return ctx, func() { ends(); cancel(nil) }
}

// moveMouse moves the tab's mouse to at, over the frame of document.
func (d *Driver) moveMouse(document context.Context, at proto.Point) error {
	move := d.mouseEvent(proto.InputDispatchMouseEventTypeMouseMoved, at)
	return d.sendInput(document, func(tab *rod.Page) error { return move.Call(tab) })
}

// heldMouse is the mouse pointerDown holds in the current tab, or nil: each tab
// has a mouse of its own. Caller holds d.hold.mu.
func (d *Driver) heldMouse() *heldPointer {
	if h := d.hold.pointer; h != nil && h.kind == flow.PointerMouse && h.page.TargetID == d.page.TargetID {
		return h
	}
	return nil
}

// aim moves the mouse to at until it is over elem, when a frame above elem
// has a process of its own: the browser goes on sending the mouse to the page
// there until it has drawn the frame at its place. An elem that never gets
// the mouse is left to the step's own check.
func (d *Driver) aim(at proto.Point, elem *rod.Element) error {
	if len(d.frameSessions) == 0 {
		return nil
	}
	document, stop := d.watchDocument()
	defer stop()
	for deadline := time.Now().Add(aimWait); ; time.Sleep(framePoll) {
		if err := d.moveMouse(document, at); err != nil {
			return err
		}
		over, err := elem.Eval(`() => this.matches(':hover')`)
		if err != nil || over.Value.Bool() || time.Now().After(deadline) {
			return err
		}
	}
}

// mouseEvent is an event of the tab's mouse at at, with the buttons in held, the
// button held in this tab and the modifier keys held between steps, as go-rod's Mouse sends
// it.
func (d *Driver) mouseEvent(typ proto.InputDispatchMouseEventType, at proto.Point, held ...proto.InputMouseButton) proto.InputDispatchMouseEvent {
	d.hold.mu.Lock()
	defer d.hold.mu.Unlock()
	if d.heldMouse() != nil {
		held = append(held, proto.InputMouseButtonLeft)
	}
	button, buttons := input.EncodeMouseButton(held)
	return proto.InputDispatchMouseEvent{Type: typ, X: at.X, Y: at.Y, Button: button, Buttons: &buttons, Modifiers: d.heldModifiers()}
}

// aimInFrame is aim for a gesture that starts anywhere in the frame.
func (d *Driver) aimInFrame(at proto.Point) error {
	if len(d.frameSessions) == 0 {
		return nil
	}
	root, err := d.frameElement()
	if err != nil {
		return err
	}
	return d.aim(at, root)
}

// frameElement is the root element of the selected frame's document.
func (d *Driver) frameElement() (*rod.Element, error) {
	return d.doc().ElementByJS(rod.Eval(`() => document.documentElement`))
}

// pressInFrame presses elem, at point in its box or in its middle. Nothing is
// pressed unless, within coverWait, the point reaches elem in every document
// from the tab's down.
func (d *Driver) pressInFrame(elem *rod.Element, info *core.ElementInfo, desc, point, verbed string, do press) *core.CommandResult {
	var at proto.Point
	var armed *armedPress
	for start := time.Now(); armed == nil; {
		r, err := d.reveal(elem, point, start.Add(restWait))
		if err != nil {
			return errorResult(err, fmt.Sprintf("Failed to bring %s into view: %v", desc, err))
		}
		if at, err = r.place.point(point); err != nil {
			return errorResult(err, fmt.Sprintf("Failed to press %s: %v", desc, err))
		}
		var blocker string
		if armed, blocker, err = r.arm(at); err != nil {
			return errorResult(err, fmt.Sprintf("Failed to check what is at %s: %v", desc, err))
		}
		if blocker != "" && (time.Since(start) >= coverWait || !sleepContext(d.page.GetContext(), framePoll)) {
			return errorResult(fmt.Errorf("hit-target pre-flight: %s blocks %s", blocker, desc),
				fmt.Sprintf("Click on %s blocked by overlay (%s)", desc, blocker))
		}
	}
	defer armed.dispose()
	document, stop := d.watchDocument()
	defer stop()
	seen, err := d.watchInput(document, elem, pressEvents...)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Failed to listen for the press on %s: %v", desc, err))
	}
	defer seen.forget()
	err = d.aim(at, elem)
	if err == nil {
		err = do(at.X, at.Y)
	}
	if err != nil {
		return errorResult(err, fmt.Sprintf("Failed to dispatch input for %s", desc))
	}
	if err := d.pressArrived(armed, seen, desc); err != nil {
		return errorResult(err, err.Error())
	}
	return successResult(fmt.Sprintf("%s on %s", verbed, desc), info)
}

// arm checks that a press at the page's point at reaches the element, and
// listens for it. blocker is what is in the way.
func (r *revealed) arm(at proto.Point) (armed *armedPress, blocker string, err error) {
	inView := func(v affine) proto.Point {
		back, _ := v.inverse()
		return back.at(at)
	}
	above := identity
	for i, o := range r.chain {
		if _, err := ensureHelper(o.page.GetContext(), o.page); err != nil {
			return nil, "", err
		}
		p := inView(above)
		res, err := o.elem.Eval(`(x, y) => window.__maestro._coveredAt(this, {x: x, y: y})`, p.X, p.Y)
		if err != nil {
			return nil, "", err
		}
		if blocker := res.Value.Str(); blocker != "" {
			return nil, blocker, nil
		}
		above = r.place.views[i].toPage
	}
	p := inView(above)
	obj, err := r.elem.Evaluate(rod.Eval(`(x, y) => window.__maestro.armHitTarget(this, {x: x, y: y})`, p.X, p.Y).ByObject())
	if err != nil {
		return nil, "", err
	}
	armed = &armedPress{page: r.elem.Page(), id: obj.ObjectID}
	state, err := armed.poll()
	if err != nil {
		return nil, "", err
	}
	if state.Status == "blocked" {
		return nil, state.Landed, nil
	}
	armed.inFlutter, armed.unheard = state.InFlutter, !state.Listens
	if state.MayBeClosedHost && !armed.unheard {
		if armed.unheard, err = innerDocumentInClosedRoot(r.elem, p); err != nil {
			armed.dispose()
			return nil, "", err
		}
	}
	return armed, "", nil
}

// pressDocument is the root element of the document that a press at the page's
// point at goes to: that of root, or one inside it that its scripts can reach.
// It is nil when the press goes to something that covers the frame, or to a
// document that would not tell of it.
func (d *Driver) pressDocument(root *rod.Element, at proto.Point) (*rod.Element, error) {
	chain, err := d.ownerChain(root)
	if err != nil {
		return nil, err
	}
	views, _, _, err := frameViews(chain, false)
	if err != nil {
		return nil, err
	}
	back, _ := views[len(views)-1].toPage.inverse()
	p := back.at(at)
	hit, err := elementOf(root, `(x, y) => window.__maestro._hitAt(this.ownerDocument, {x: x, y: y})`, p.X, p.Y)
	if hit == nil || err != nil {
		return nil, err
	}
	inner, err := elementOf(hit, `() => { const d = this.contentDocument; return d && d.documentElement }`)
	if err != nil {
		return nil, err
	}
	if inner != nil {
		return d.pressDocument(inner, at)
	}
	armed, blocker, err := (&revealed{elem: hit, chain: chain, place: framePlace{views: views}}).arm(at)
	if err != nil || blocker != "" {
		return nil, err
	}
	armed.dispose()
	if armed.unheard {
		return nil, nil
	}
	return root, nil
}

// elementOf is the element that js answers for elem, or nil.
func elementOf(elem *rod.Element, js string, args ...any) (*rod.Element, error) {
	obj, err := elem.Evaluate(rod.Eval(js, args...).ByObject())
	if err != nil || obj.ObjectID == "" {
		return nil, err
	}
	return elem.Page().ElementFromObject(obj)
}

// innerDocumentInClosedRoot reports whether a press at p, in elem's own
// viewport, goes to a document inside a closed shadow root there, as a captcha
// widget has. The page's scripts cannot look into one: CDP opens it, in elem's
// own document, which may be one inside the frame that has no helper.
func innerDocumentInClosedRoot(elem *rod.Element, p proto.Point) (bool, error) {
	// The helper's _hitAt, and nothing for the host of the root itself.
	const hitAt = `(x, y) => {
		let hit = this.elementFromPoint(x, y);
		while (hit && hit.shadowRoot) {
			const inner = hit.shadowRoot.elementFromPoint(x, y);
			if (!inner || inner === hit) break;
			hit = inner;
		}
		return hit === this.host ? null : hit;
	}`
	obj, err := elem.Evaluate(rod.Eval(`(x, y) => window.__maestro._hitAt(this.ownerDocument, {x: x, y: y})`, p.X, p.Y).ByObject())
	for err == nil && obj.ObjectID != "" {
		var hit *proto.DOMDescribeNodeResult
		if hit, err = (proto.DOMDescribeNode{ObjectID: obj.ObjectID}).Call(elem); err != nil {
			break
		}
		if slices.Contains([]string{"IFRAME", "FRAME", "OBJECT", "EMBED"}, hit.Node.NodeName) {
			return true, nil
		}
		i := slices.IndexFunc(hit.Node.ShadowRoots, func(n *proto.DOMNode) bool { return n.ShadowRootType == proto.DOMShadowRootTypeClosed })
		if i < 0 {
			return false, nil
		}
		var root *rod.Element
		if root, err = elem.Page().ElementFromNode(hit.Node.ShadowRoots[i]); err != nil {
			break
		}
		obj, err = root.Evaluate(rod.Eval(hitAt, p.X, p.Y).ByObject())
	}
	return false, err
}

// armedPress is the listener armHitTarget left in the element's document.
type armedPress struct {
	page *rod.Page
	id   proto.RuntimeRemoteObjectID
	// unheard is that its document will not tell of the press: it runs no
	// listener, or the press goes to a document inside it.
	unheard bool
	// inFlutter is that the document cannot say which element got it.
	inFlutter bool
}

// unseen is that the listener will not see the press on its element.
func (a *armedPress) unseen() bool { return a.unheard || a.inFlutter }

type pressState struct {
	Status    string `json:"status"`
	Landed    string `json:"hitTargetDescription"`
	InFlutter bool   `json:"inFlutter"`
	Listens   bool   `json:"listens"`
	// MayBeClosedHost is that what is at the point may have a closed shadow root.
	MayBeClosedHost bool `json:"mayBeClosedHost"`
}

// poll asks the listener itself, so a later document of the frame never
// answers for it.
func (a *armedPress) poll() (s pressState, err error) {
	res, err := proto.RuntimeCallFunctionOn{ObjectID: a.id, FunctionDeclaration: `function() { return this.poll(); }`, ReturnByValue: true}.Call(a.page)
	if err != nil {
		return s, err
	}
	if res.ExceptionDetails != nil {
		return s, &rod.EvalError{RuntimeExceptionDetails: res.ExceptionDetails}
	}
	return s, res.Result.Value.Unmarshal(&s)
}

func (a *armedPress) dispose() {
	_, _ = proto.RuntimeCallFunctionOn{ObjectID: a.id, FunctionDeclaration: `function() { this.dispose(); }`}.Call(a.page)
}

// pressArrived waits until the listener saw the press. A press may end the
// listener's document, which seen then answers for. One that is unseen was
// decided by the checks before it.
func (d *Driver) pressArrived(armed *armedPress, seen *inputWatch, desc string) error {
	for deadline := time.Now().Add(pressWait); ; {
		s, err := armed.poll()
		switch {
		case err != nil && d.documentEnded(armed.page, err):
			if !armed.unseen() && !seen.took() {
				return fmt.Errorf("the frame's document ended as %s was pressed, and did not say that it got the press", desc)
			}
			return nil
		case err != nil:
			return fmt.Errorf("the press on %s was sent, but the frame does not say where it landed: %w", desc, err)
		case s.Status == "done":
			return nil
		case s.Status == "failed":
			return fmt.Errorf("input did not reach %s: it landed on %s", desc, s.Landed)
		case armed.unseen():
			return nil
		}
		if time.Now().After(deadline) {
			return fmt.Errorf("input on %s was sent, but its document saw no press", desc)
		}
		time.Sleep(pressPoll)
	}
}

// documentEnded reports whether err is a call's answer because the document
// of a frame is gone, while the tab is still there.
func (d *Driver) documentEnded(page *rod.Page, err error) bool {
	// A deadline that passed says nothing of the document.
	if !errors.Is(page.GetContext().Err(), context.Canceled) && !errors.Is(err, errInputLost) && !lostDocument(err) {
		return false
	}
	ctx, cancel := context.WithTimeout(d.page.GetContext(), frameAliveWait+d.recorder.allowance())
	defer cancel()
	for {
		_, err = proto.RuntimeEvaluate{Expression: "1"}.Call(d.page.Context(ctx))
		if err == nil {
			return true
		}
		// The tab itself may be on its way to another document.
		if !tornDown(err) || !sleepContext(ctx, pressPoll) {
			return false
		}
	}
}

// lostDocument reports whether err is Chrome's answer to a call for a document
// that is gone, or that went while the call was on its way.
func lostDocument(err error) bool {
	for _, e := range []error{cdp.ErrCtxNotFound, cdp.ErrCtxDestroyed, cdp.ErrObjNotFound, cdp.ErrSessionNotFound} {
		if errors.Is(err, e) {
			return true
		}
	}
	return tornDown(err)
}

// tornDown reports whether err is Chrome's answer to a call that was on its way
// while its document went.
func tornDown(err error) bool {
	var thrown *rod.EvalError
	if errors.As(err, &thrown) { // by V8, in a context that is detached
		return thrown.Exception != nil && thrown.Exception.Value.Str() == "illegal access"
	}
	return strings.Contains(err.Error(), "Inspected target navigated or closed")
}

// inputInFrame puts text in elem through the tab. go-rod's Input waits for an
// animation frame, which a frame that is not drawn never gets.
func (d *Driver) inputInFrame(elem *rod.Element, text string) error {
	r, err := d.reveal(elem, "", time.Now().Add(restWait))
	if err != nil {
		return err
	}
	// The page may end the document as its field gets the focus, and the text
	// would then go nowhere, or as it takes the text, a code's last digit say,
	// and then nothing more is to be done in it.
	frame := d.doc()
	document, stop := d.watchDocument()
	defer stop()
	lost := func(err error) error {
		if document.Err() != nil {
			return errInputLost
		}
		return err
	}
	typed, err := d.watchInput(document, elem, "beforeinput", "input")
	if err != nil {
		return lost(err)
	}
	defer typed.forget()
	// ByUser, since a page may refuse a frame the focus without a user's act.
	res, err := elem.Evaluate(rod.Eval(`() => {
		this.focus();
		const has = this.getRootNode().activeElement, body = this.ownerDocument.body;
		return !!has && (has.contains(this) || this.contains(has)) && (has !== body || body.isContentEditable);
	}`).ByUser())
	if err != nil {
		return lost(err)
	}
	if !res.Value.Bool() {
		return lost(errors.New("the element cannot be focused"))
	}
	if err := lost(r.awaitKeyboard(d)); err != nil {
		return err
	}
	err = d.sendInput(document, func(tab *rod.Page) error { return tab.InsertText(text) })
	if err == nil {
		_, err = proto.RuntimeCallFunctionOn{ObjectID: elem.Object.ObjectID, UserGesture: true, FunctionDeclaration: `function() {
			for (const type of ['input', 'change']) this.dispatchEvent(new Event(type, {bubbles: true}));
		}`}.Call(elem)
	}
	if err != nil && d.documentEnded(frame, err) {
		if !typed.took() {
			return errors.New("the frame's document ended while the text was typed, and did not say that it took it")
		}
		return nil
	}
	return err
}

// pressEvents are what a document gets of a press.
var pressEvents = []string{"pointerdown", "mousedown"}

// inputWatch is a question to a document: whether input came. It answers as the
// input arrives, ahead of what the page does with it, so also when that ends the
// document.
type inputWatch struct {
	answered chan struct{}
	taken    bool // once answered
	forget   context.CancelFunc
}

// took reports, once the document has ended, whether any input came before. The
// answer is lost only when another document was on its way already.
func (w *inputWatch) took() bool {
	select {
	case <-w.answered:
		return w.taken
	case <-time.After(frameAliveWait):
		return false
	}
}

// watchInput listens for trusted events of types in elem's document, until one
// comes or the next watch there. A document that runs no listener counts as
// having got one.
func (d *Driver) watchInput(document context.Context, elem *rod.Element, types ...string) (*inputWatch, error) {
	obj, err := elem.Evaluate(rod.Eval(`(types) => {
		let listens = false;
		const probe = new EventTarget();
		probe.addEventListener('probe', () => { listens = true });
		probe.dispatchEvent(new Event('probe'));
		const watch = { asked: false, taken: true };
		if (listens) watch.taken = new Promise((done) => {
			const w = this.ownerDocument.defaultView, helper = w.__maestro || {};
			if (helper._unwatch) helper._unwatch();
			const hear = (e) => { if (e.isTrusted) { helper._unwatch(); done(true) } };
			helper._unwatch = () => { for (const type of types) w.removeEventListener(type, hear, true) };
			for (const type of types) w.addEventListener(type, hear, true);
		});
		return watch;
	}`, types).ByObject())
	if err != nil {
		return nil, err
	}
	// The answer may come just before the end of the frame's session, so that
	// does not cut the wait for it off.
	ctx, forget := outlive(d.page.GetContext(), document, errInputLost)
	watch := &inputWatch{answered: make(chan struct{}), forget: forget}
	go func() {
		defer close(watch.answered)
		res, err := proto.RuntimeCallFunctionOn{ObjectID: obj.ObjectID, AwaitPromise: true, ReturnByValue: true,
			FunctionDeclaration: `function() { this.asked = true; return this.taken }`}.Call(elem.Context(ctx))
		watch.taken = err == nil && res.Result.Value.Bool()
	}()
	// The question has to be there before the input is.
	for {
		res, err := proto.RuntimeCallFunctionOn{ObjectID: obj.ObjectID, ReturnByValue: true,
			FunctionDeclaration: `function() { return this.asked }`}.Call(elem)
		if err != nil {
			forget()
			return nil, err
		}
		if res.Result.Value.Bool() {
			return watch, nil
		}
		select {
		case <-watch.answered: // or refused, and then nothing says that input came
			return watch, nil
		case <-time.After(time.Millisecond):
		}
	}
}

// awaitKeyboard waits until the focused element takes the keyboard: until it is
// writable, which a field may become as it gets the focus, and its frame has
// the browser's.
func (r *revealed) awaitKeyboard(d *Driver) error {
	for deadline := time.Now().Add(frameFocusWait); ; time.Sleep(pressPoll) {
		res, err := r.elem.Eval(`() => [!!this.readOnly, this.ownerDocument.hasFocus()]`)
		if err != nil {
			return err
		}
		readOnly, focused := res.Value.Get("0").Bool(), res.Value.Get("1").Bool()
		if !readOnly && !focused {
			if focused, err = r.leadsFocus(d); err != nil {
				return err
			}
		}
		switch {
		case !readOnly && focused:
			return nil
		case time.Now().Before(deadline):
		case readOnly:
			return errors.New("the element is read-only")
		default:
			return errors.New("the frame did not get the keyboard")
		}
	}
}

// leadsFocus reports whether the focus leads from the tab's document down to
// the element's. That is all there is to wait for in a tab that has no focus
// itself, as in a window behind another: no document in it says it has.
func (r *revealed) leadsFocus(d *Driver) (bool, error) {
	res, err := d.page.Eval(`() => document.hasFocus()`)
	if err != nil || res.Value.Bool() {
		return false, err
	}
	for _, o := range r.chain {
		if res, err = o.elem.Eval(`() => this.getRootNode().activeElement === this`); err != nil || !res.Value.Bool() {
			return false, err
		}
	}
	return true, nil
}

// revealDragEnds brings the elements of a drag into view together, before
// either is read: revealing one may move the other.
func (d *Driver) revealDragEnds(step *flow.DragAndDropStep) error {
	var ends []*revealed
	var names []string
	for _, sel := range []flow.Selector{step.From, step.To} {
		if sel.IsEmpty() {
			continue
		}
		elem, _, err := d.findElement(sel, false, step.TimeoutMs)
		if err != nil {
			return fmt.Errorf("element not found: %s: %w", sel.Describe(), err)
		}
		r, err := d.reveal(elem, "", time.Now().Add(restWait))
		if err != nil {
			return err
		}
		ends, names = append(ends, r), append(names, sel.DescribeQuoted())
	}
	hidden, err := d.outOfView(ends)
	if err == nil && hidden >= 0 && len(ends) > 1 {
		// The shortest scroll back keeps the other in view if both fit.
		if _, err := ends[hidden].elem.Eval(`() => this.scrollIntoView({block: 'nearest', inline: 'nearest', behavior: 'instant'})`); err != nil {
			return err
		}
		hidden, err = d.outOfView(ends)
	}
	switch {
	case err != nil || hidden < 0:
		return err
	case len(ends) > 1:
		return fmt.Errorf("%s is out of view while %s shows: the frame does not show both ends at once", names[hidden], names[1-hidden])
	}
	return fmt.Errorf("%s cannot be scrolled into view", names[hidden])
}

// outOfView is the first of ends whose middle, where a drag presses or
// releases, cannot be reached, or -1.
func (d *Driver) outOfView(ends []*revealed) (int, error) {
	w, h := d.pointView()
	for i, r := range ends {
		place, err := settled(d.page.GetContext(), time.Now().Add(restWait), r.read)
		if err != nil {
			return i, err
		}
		x, y := place.box(identity).bounds().Center()
		if !place.reaches(proto.NewPoint(float64(x), float64(y)), w, h) {
			return i, nil
		}
	}
	return -1, nil
}

// swipeInFrame is swipeCoords for a direction: across the element of the
// step's selector, as far as it shows, or across the part of the frame that
// does.
func (d *Driver) swipeInFrame(step *flow.SwipeStep, dir string) (startX, startY, endX, endY float64, desc string, res *core.CommandResult) {
	fail := func(err error) (float64, float64, float64, float64, string, *core.CommandResult) {
		return 0, 0, 0, 0, "", errorResult(err, fmt.Sprintf("Failed to swipe: %v", err))
	}
	if step.Selector != nil && !step.Selector.IsEmpty() {
		elem, _, err := d.findElement(*step.Selector, step.IsOptional(), step.TimeoutMs)
		if err == nil {
			r, err := d.reveal(elem, "", time.Now().Add(restWait))
			if err != nil {
				return fail(err)
			}
			w, h := d.pointView()
			shown := r.place.shown(r.place.boxIn(len(r.chain)-1), w, h)
			if shown.empty() {
				return fail(fmt.Errorf("no part of %s can be scrolled into view", step.Selector.DescribeQuoted()))
			}
			startX, startY, endX, endY = elementSwipeCoords(dir, shown.bounds())
			return startX, startY, endX, endY, dir, nil
		}
		if !step.IsOptional() || errors.Is(err, core.ErrFrameGone) {
			return fail(fmt.Errorf("element not found for swipe: %w", err))
		}
	}
	area, err := d.frameArea()
	if err != nil {
		return fail(err)
	}
	// viewportSwipeCoords drags across a box whose corner is at (0, 0).
	startX, startY, endX, endY = viewportSwipeCoords(dir, (area.right-area.left)/2, (area.bottom-area.top)/2)
	return startX + area.left, startY + area.top, endX + area.left, endY + area.top, dir, nil
}

// scrollUntilVisibleInFrame scrolls until enough of the element shows in
// every document from its own up to the tab's.
func (d *Driver) scrollUntilVisibleInFrame(step *flow.ScrollUntilVisibleStep, dy float64) *core.CommandResult {
	desc, found := step.Element.DescribeQuoted(), false
	block := "end"
	if dy < 0 {
		block = "start"
	}
	for i := range maxFrameScrolls {
		elem, info, err := d.findElementOnce(step.Element)
		if errors.Is(err, core.ErrFrameGone) {
			return errorResult(err, err.Error())
		}
		if step.CenterElement && err == nil {
			if centred, at := d.centerElement(elem, step.Element); centred != nil {
				elem, info = centred, at
			}
		}
		if err == nil && info.Visible {
			found = true
			shown, err := d.showsInFrame(elem, step.VisibilityPercentage)
			if err != nil {
				log.Printf("[browser] scrollUntilVisible: %v", err)
			}
			if shown {
				return successResult(fmt.Sprintf("Element visible after %d scrolls", i), info)
			}
		}
		// The match may be a hidden one, a template say, before one that a
		// scroll adds: there is nothing to scroll to.
		if err == nil {
			var res *proto.RuntimeRemoteObject
			if res, err = elem.Eval(`(block) => {
				const el = this.nodeType === 1 ? this : this.parentElement, helper = window.__maestro;
				if (!helper._isElementVisible(el, helper._iframeDepth(el.ownerDocument.defaultView))) return false;
				el.scrollIntoView({block: block, behavior: 'instant'});
				return true;
			}`, block); err == nil && !res.Value.Bool() {
				err = d.wheelInFrame(0, dy)
			}
		} else {
			err = d.wheelInFrame(0, dy)
		}
		if err != nil {
			log.Printf("[browser] scrollUntilVisible: %v", err)
		}
		time.Sleep(scrollGap)
	}
	if found {
		return errorResult(fmt.Errorf("element found but never sufficiently visible after %d scrolls", maxFrameScrolls),
			fmt.Sprintf("Element %s stayed partially outside the frame or the page after scrolling", desc))
	}
	return errorResult(fmt.Errorf("element not visible after %d scrolls", maxFrameScrolls),
		fmt.Sprintf("Element %s not visible after scrolling", desc))
}

// showsInFrame scrolls elem's owner frames to it, and reports whether percent
// of it then shows.
func (d *Driver) showsInFrame(elem *rod.Element, percent int) (bool, error) {
	chain, err := d.ownerChain(elem)
	if err != nil {
		return false, err
	}
	r := &revealed{elem: elem, chain: chain}
	if err := r.scrollOwners(d); err != nil {
		return false, err
	}
	place, err := r.read()
	w, h := d.pointView()
	return err == nil && place.shows(w, h, percent), err
}

// wheelInFrame turns the wheel over the part of the selected frame that shows.
func (d *Driver) wheelInFrame(dx, dy float64) error {
	area, err := d.frameArea()
	if err != nil {
		return err
	}
	if err := d.aimInFrame(area.center()); err != nil {
		return err
	}
	at := area.center()
	document, stop := d.watchDocument()
	defer stop()
	if err := d.moveMouse(document, at); err != nil {
		return err
	}
	event := d.mouseEvent(proto.InputDispatchMouseEventTypeMouseWheel, at)
	event.DeltaX, event.DeltaY = dx, dy
	return d.sendInput(document, func(tab *rod.Page) error { return event.Call(tab) })
}

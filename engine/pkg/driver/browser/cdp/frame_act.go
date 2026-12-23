package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// Acting in the frame switchFrame selected. The mouse and the keyboard are
// the tab's; frame_geometry.go says where on the page an element is.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/cdp"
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

// press is what a step does with the mouse at a point of the page.
type press func(x, y float64) error

// clicks presses and releases n times.
func (d *Driver) clicks(n int) press {
	return func(x, y float64) error {
		if err := d.page.Mouse.MoveTo(proto.NewPoint(x, y)); err != nil {
			return err
		}
		return d.page.Mouse.Click(proto.InputMouseButtonLeft, n)
	}
}

// holdFor presses for t. The release goes to the tab, whatever the press did to
// the frame.
func (d *Driver) holdFor(t time.Duration) press {
	return func(x, y float64) error {
		if err := d.page.Mouse.MoveTo(proto.NewPoint(x, y)); err != nil {
			return err
		}
		down := d.page.Mouse.Down(proto.InputMouseButtonLeft, 1)
		if down == nil {
			time.Sleep(t)
		}
		return errors.Join(down, d.page.Mouse.Up(proto.InputMouseButtonLeft, 1))
	}
}

// aim moves the mouse to at until it is over elem, when a frame above elem
// has a process of its own: the browser goes on sending the mouse to the page
// there until it has drawn the frame at its place. An elem that never gets
// the mouse is left to the step's own check.
func (d *Driver) aim(at proto.Point, elem *rod.Element) error {
	if len(d.frameSessions) == 0 {
		return nil
	}
	for deadline := time.Now().Add(aimWait); ; time.Sleep(framePoll) {
		if err := d.page.Mouse.MoveTo(at); err != nil {
			return err
		}
		over, err := elem.Eval(`() => this.matches(':hover')`)
		if err != nil || over.Value.Bool() || time.Now().After(deadline) {
			return err
		}
	}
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
// pressed unless the point reaches elem in every document from the tab's
// down.
func (d *Driver) pressInFrame(elem *rod.Element, info *core.ElementInfo, desc, point, verbed string, do press) *core.CommandResult {
	r, err := d.reveal(elem)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Failed to bring %s into view: %v", desc, err))
	}
	at, err := r.place.point(point)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Failed to press %s: %v", desc, err))
	}
	armed, blocker, err := r.arm(at)
	if err != nil {
		return errorResult(err, fmt.Sprintf("Failed to check what is at %s: %v", desc, err))
	}
	if blocker != "" {
		return errorResult(fmt.Errorf("hit-target pre-flight: %s blocks %s", blocker, desc),
			fmt.Sprintf("Click on %s blocked by overlay (%s)", desc, blocker))
	}
	defer armed.dispose()
	err = d.aim(at, elem)
	if err == nil {
		err = do(at.X, at.Y)
	}
	if err != nil {
		return errorResult(err, fmt.Sprintf("Failed to dispatch input for %s", desc))
	}
	if err := d.pressArrived(armed, desc); err != nil {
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
	return armed, "", nil
}

// armedPress is the listener armHitTarget left in the element's document.
type armedPress struct {
	page *rod.Page
	id   proto.RuntimeRemoteObjectID
}

type pressState struct {
	Status    string `json:"status"`
	Landed    string `json:"hitTargetDescription"`
	InFlutter bool   `json:"inFlutter"`
	Listens   bool   `json:"listens"`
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

// pressArrived waits until the listener saw the press. A press that ended
// the listener's document has worked, and one in a document that runs no
// listener cannot be seen: the checks before it decided.
func (d *Driver) pressArrived(armed *armedPress, desc string) error {
	for deadline := time.Now().Add(pressWait); ; {
		s, err := armed.poll()
		switch {
		case err != nil && d.documentEnded(armed.page, err):
			return nil
		case err != nil:
			return fmt.Errorf("the press on %s was sent, but the frame does not say where it landed: %w", desc, err)
		case s.Status == "done":
			return nil
		case s.Status == "failed":
			return fmt.Errorf("input did not reach %s: it landed on %s", desc, s.Landed)
		case s.InFlutter || !s.Listens:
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
	gone := page.GetContext().Err() != nil
	for _, e := range []error{cdp.ErrCtxNotFound, cdp.ErrCtxDestroyed, cdp.ErrObjNotFound, cdp.ErrSessionNotFound} {
		gone = gone || errors.Is(err, e)
	}
	if !gone {
		return false
	}
	ctx, cancel := context.WithTimeout(d.page.GetContext(), frameAliveWait)
	defer cancel()
	_, err = proto.RuntimeEvaluate{Expression: "1"}.Call(d.page.Context(ctx))
	return err == nil
}

// inputInFrame puts text in elem through the tab. go-rod's Input waits for an
// animation frame, which a frame that is not drawn never gets.
func (d *Driver) inputInFrame(elem *rod.Element, text string) error {
	if _, err := d.reveal(elem); err != nil {
		return err
	}
	// ByUser, since a page may refuse a frame the focus without a user's act.
	res, err := elem.Evaluate(rod.Eval(`() => {
		if (this.readOnly) return 'is read-only';
		this.focus();
		const has = this.getRootNode().activeElement;
		return has && (has.contains(this) || this.contains(has)) && has !== document.body ? '' : 'cannot be focused';
	}`).ByUser())
	if err != nil {
		return err
	}
	if why := res.Value.Str(); why != "" {
		return fmt.Errorf("the element %s", why)
	}
	for deadline := time.Now().Add(frameFocusWait); ; time.Sleep(pressPoll) {
		res, err := elem.Eval(`() => this.ownerDocument.hasFocus()`)
		if err != nil {
			return err
		}
		if res.Value.Bool() {
			break
		}
		if time.Now().After(deadline) {
			return errors.New("the frame did not get the keyboard")
		}
	}
	if err := d.page.InsertText(text); err != nil {
		return err
	}
	_, err = elem.Eval(`() => {
		for (const type of ['input', 'change']) this.dispatchEvent(new Event(type, {bubbles: true}));
	}`)
	return err
}

// revealDragEnds brings the elements of a drag into view, before either is
// read: revealing one may move the other.
func (d *Driver) revealDragEnds(step *flow.DragAndDropStep) error {
	for _, sel := range []flow.Selector{step.From, step.To} {
		if sel.IsEmpty() {
			continue
		}
		elem, _, err := d.findElement(sel, false, step.TimeoutMs)
		if err != nil {
			return fmt.Errorf("element not found: %s: %w", sel.Describe(), err)
		}
		if _, err := d.reveal(elem); err != nil {
			return err
		}
	}
	return nil
}

// swipeInFrame is swipeCoords for a direction: across the element of the
// step's selector, or across the part of the frame that shows.
func (d *Driver) swipeInFrame(step *flow.SwipeStep, dir string) (startX, startY, endX, endY float64, desc string, res *core.CommandResult) {
	fail := func(err error) (float64, float64, float64, float64, string, *core.CommandResult) {
		return 0, 0, 0, 0, "", errorResult(err, fmt.Sprintf("Failed to swipe: %v", err))
	}
	aimed := func(startX, startY, endX, endY float64) (float64, float64, float64, float64, string, *core.CommandResult) {
		if err := d.aimInFrame(proto.NewPoint(startX, startY)); err != nil {
			return fail(err)
		}
		return startX, startY, endX, endY, dir, nil
	}
	if step.Selector != nil && !step.Selector.IsEmpty() {
		elem, _, err := d.findElement(*step.Selector, step.IsOptional(), step.TimeoutMs)
		if err == nil {
			r, err := d.reveal(elem)
			if err != nil {
				return fail(err)
			}
			return aimed(elementSwipeCoords(dir, r.place.box(identity).bounds()))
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
	return aimed(startX+area.left, startY+area.top, endX+area.left, endY+area.top)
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
		if err == nil {
			_, err = elem.Eval(`(block) => this.scrollIntoView({block: block, behavior: 'instant'})`, block)
		} else {
			err = d.wheelInFrame(0, dy)
		}
		if err != nil {
			log.Printf("[browser] scrollUntilVisible: %v", err)
		}
		time.Sleep(300 * time.Millisecond)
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
	return err == nil && place.shows(d.viewportW, d.viewportH, percent), err
}

// wheelInFrame turns the wheel over the part of the selected frame that shows.
func (d *Driver) wheelInFrame(dx, dy float64) error {
	area, err := d.frameArea()
	if err != nil {
		return err
	}
	if err := d.page.Mouse.MoveTo(area.center()); err != nil {
		return err
	}
	if err := d.aimInFrame(area.center()); err != nil {
		return err
	}
	return d.page.Mouse.Scroll(dx, dy, 0)
}

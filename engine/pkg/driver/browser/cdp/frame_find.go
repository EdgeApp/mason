package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// Finding and waiting in the frame switchFrame selected. The waits are
// polled from here: the helper's own run on requestAnimationFrame, which a
// frame that is scrolled out of view, or sandboxed without scripts, never
// gets. Each look follows the frame to its present document first.

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

const (
	frameLookPoll = 50 * time.Millisecond
	// frameLookExtra is how long past the step's timeout a look that is on
	// its way may take.
	frameLookExtra = time.Second
	// frameStableGap is the time between two readings of a frame that
	// waitForAnimationToEnd compares.
	frameStableGap = 300 * time.Millisecond
	// frameQueryWait is how long an accessibility query of a frame goes without
	// an answer before the frame is looked for in the tab's view, and how long
	// a page may take to say whether it is there.
	frameQueryWait = 500 * time.Millisecond
	// frameTreeWait bounds one reading of a frame's accessibility tree, and one
	// query of a frame in view: both take longer the larger the document is.
	frameTreeWait = 5 * time.Second
)

// errUndrawn is a query the browser does not answer, as it does not draw the
// frame.
var errUndrawn = errors.New("the frame is not drawn")

// noMatchError is a finder's answer when its query worked and nothing
// matched, or nothing that matched is visible. A wait for "not visible" in a
// frame takes that answer alone.
type noMatchError struct{ msg string }

func (e *noMatchError) Error() string { return e.msg }

// findInFrame is one look for sel in the selected frame's present document,
// which has limit, and the init scripts' allowance, to answer.
func (d *Driver) findInFrame(sel flow.Selector, limit time.Duration) (elem *rod.Element, info *core.ElementInfo, err error) {
	limit = d.frameLimit(limit)
	d.frame.ends = time.Now().Add(limit)
	if err := d.followWithin(limit); err != nil {
		return nil, nil, err
	}
	defer func() {
		if lost := frameLost(recover()); lost != nil {
			elem, info, err = nil, nil, d.frameError(lost)
		}
	}()
	return d.matchInFrame(sel)
}

// matchInFrame is matchOnce with one reading of each accessibility query.
func (d *Driver) matchInFrame(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	defer func() { d.frame.nodes, d.frame.answers, d.frame.failed = nil, nil, nil }()
	return d.matchOnce(sel)
}

// queryFrameAXTree is queryAXTree in the selected frame: the browser's own
// query, whose answer holds the matches alone. The browser answers it for a
// frame that is out of view only once the frame is drawn, so there the rest of
// the step reads the whole tree, which needs no drawing, and searches that. A
// look that asks several times, for one name in several roles, asks the browser
// once, reads the tree at most once, and gives up once either has failed it.
func (d *Driver) queryFrameAXTree(name, role string) ([]*proto.AccessibilityAXNode, error) {
	f := d.frame
	if f.failed != nil {
		return nil, f.failed
	}
	ask := proto.AccessibilityQueryAXTree{AccessibleName: name}
	if name == "" {
		ask.Role = role
	}
	nodes, read := f.answers[ask]
	if !read && !f.undrawn && (name != "" || role != "") {
		var err error
		nodes, err = d.askFrameAXTree(ask)
		switch {
		case err == nil:
			read = true
			if f.answers == nil {
				f.answers = map[proto.AccessibilityQueryAXTree][]*proto.AccessibilityAXNode{}
			}
			f.answers[ask] = nodes
		case errors.Is(err, errUndrawn):
			f.undrawn = true
		default:
			err = fmt.Errorf("AX tree query failed: %w", err)
			if errors.Is(err, context.DeadlineExceeded) {
				f.failed = err
			}
			return nil, err
		}
	}
	if !read {
		if f.nodes == nil {
			res, err := proto.AccessibilityGetFullAXTree{FrameID: f.last().id}.Call(d.findPage().Timeout(d.treeWait()))
			if err != nil {
				f.failed = fmt.Errorf("AX tree query failed: %w", err)
				return nil, f.failed
			}
			f.nodes = inDocumentOrder(res.Nodes)
		}
		nodes = f.nodes
	}
	is := func(v *proto.AccessibilityAXValue, want string) bool {
		return want == "" || v != nil && v.Value.Str() == want
	}
	var matches []*proto.AccessibilityAXNode
	for _, n := range nodes {
		if !n.Ignored && is(n.Name, name) && is(n.Role, role) {
			matches = append(matches, n)
		}
	}
	return matches, nil
}

// treeWait is how long one reading of the tree, or one query, may take: no
// longer than the look it is part of.
func (d *Driver) treeWait() time.Duration {
	return min(frameTreeWait+d.recorder.allowance(), time.Until(d.frame.ends))
}

// askFrameAXTree is one query of the browser. One that has no answer after
// frameQueryWait goes on only while the frame is in view, and is errUndrawn
// otherwise.
func (d *Driver) askFrameAXTree(ask proto.AccessibilityQueryAXTree) ([]*proto.AccessibilityAXNode, error) {
	find := d.findPage()
	asked, giveUp := context.WithCancelCause(find.GetContext())
	defer giveUp(nil)
	ctx, cancel := context.WithTimeout(asked, d.treeWait())
	defer cancel()
	owners := d.levelOwners()
	slow := time.AfterFunc(frameQueryWait, func() {
		if !framesInView(ctx, owners) {
			giveUp(errUndrawn)
		}
	})
	defer slow.Stop()

	page := find.Context(ctx)
	body, err := page.Element("body")
	if err == nil {
		ask.ObjectID = body.Object.ObjectID
		var res *proto.AccessibilityQueryAXTreeResult
		if res, err = ask.Call(page); err == nil {
			return res.Nodes, nil
		}
	}
	// A frame that is in view and yet not drawn: the look has time for the tree.
	unanswered := ctx.Err() != nil && find.GetContext().Err() == nil && time.Now().Before(d.frame.ends)
	if errors.Is(context.Cause(ctx), errUndrawn) || unanswered {
		return nil, errUndrawn
	}
	return nil, err
}

// framesInView reports whether each of owners, the <iframe>s from the tab's
// document down, shows in the tab's viewport, clipped by every box it scrolls
// in. A document that does not say within frameQueryWait, though it answers,
// is not drawn itself, or runs no script.
func framesInView(ctx context.Context, owners []ownerFrame) (shown bool) {
	defer func() {
		if lost := frameLost(recover()); lost != nil {
			shown = false
		}
	}()
	for _, o := range owners {
		// A process at work on the query answers this once it is done with it.
		el, err := o.page.Context(ctx).ElementFromNode(&proto.DOMNode{BackendNodeID: o.node})
		if err != nil {
			return false
		}
		el = el.Timeout(frameQueryWait)
		res, err := el.Eval(`() => new Promise((done) => {
			const seen = new IntersectionObserver(([at]) => { seen.disconnect(); done(at.intersectionRect.width * at.intersectionRect.height > 0) });
			seen.observe(this);
		})`)
		el.CancelTimeout()
		if err != nil || !res.Value.Bool() {
			return false
		}
	}
	return true
}

// inDocumentOrder lists what is below the root of a tree the way
// Accessibility.queryAXTree does, depth first; the browser lists the whole
// tree level by level. The root is the document, named by its title.
func inDocumentOrder(tree []*proto.AccessibilityAXNode) []*proto.AccessibilityAXNode {
	byID := make(map[proto.AccessibilityAXNodeID]*proto.AccessibilityAXNode, len(tree))
	for _, n := range tree {
		byID[n.NodeID] = n
	}
	ordered := make([]*proto.AccessibilityAXNode, 0, len(tree))
	var walk func(ids []proto.AccessibilityAXNodeID)
	walk = func(ids []proto.AccessibilityAXNodeID) {
		for _, id := range ids {
			if n := byID[id]; n != nil {
				delete(byID, id) // once, whatever the tree says
				ordered = append(ordered, n)
				walk(n.ChildIDs)
			}
		}
	}
	for _, n := range tree {
		if n.ParentID == "" {
			walk(n.ChildIDs)
		}
	}
	return ordered
}

// pollFrame looks until look reports done, following the frame before each
// look, and fails at once when the frame is gone. At the timeout it answers
// unmet, or the last look's error when that look did not complete.
func (d *Driver) pollFrame(timeoutMs int, look func(page *rod.Page) (done bool, err error), unmet func() error) error {
	deadline := time.Now().Add(time.Duration(timeoutMs) * time.Millisecond)
	for {
		left := max(time.Until(deadline), 0) + frameLookExtra
		done, err := d.lookInFrame(left, look)
		if done || errors.Is(err, core.ErrFrameGone) {
			return err
		}
		if time.Until(deadline) <= frameLookPoll {
			if err != nil {
				return err
			}
			return unmet()
		}
		time.Sleep(frameLookPoll)
	}
}

// lookInFrame is one look of pollFrame, ended by limit and the init scripts'
// allowance.
func (d *Driver) lookInFrame(limit time.Duration, look func(page *rod.Page) (bool, error)) (done bool, err error) {
	limit = d.frameLimit(min(limit, d.stallLimit()))
	d.frame.ends = time.Now().Add(limit)
	if err := d.followWithin(limit); err != nil {
		return false, err
	}
	defer func() {
		if lost := frameLost(recover()); lost != nil {
			done, err = false, d.frameError(lost)
		}
	}()
	ctx, cancel := context.WithTimeout(d.tab().GetContext(), limit)
	defer cancel()
	page, stop := boundPage(ctx, d.doc())
	defer stop()
	if done, err = look(page); err != nil {
		if ctx.Err() != nil {
			err = fmt.Errorf("no answer within %s: %w", limit, ctx.Err())
		}
		return false, d.frameError(err)
	}
	return done, nil
}

// waitInFrame waits until sel is visible in the selected frame, or until a
// loaded document of it shows no visible match. A look that failed, as one
// between two documents does, says neither.
func (d *Driver) waitInFrame(sel flow.Selector, visible bool, timeoutMs int) error {
	kind, value := jsSelectorTypeValue(sel)
	look := func(page *rod.Page) (bool, error) {
		n, loaded, err := countInFrame(page, `_isAnyVisible`, kind, value)
		if visible {
			return err == nil && n > 0, err
		}
		return err == nil && n == 0 && loaded, err
	}
	if kind == "" { // only the Go finder reads it
		look = func(page *rod.Page) (bool, error) { return d.lookByFinder(page, sel, visible) }
	}
	return d.pollFrame(timeoutMs, look, func() error {
		if visible {
			return errors.New("element is not visible")
		}
		return fmt.Errorf("element is still visible, or its document still loading, after %dms", timeoutMs)
	})
}

// waitCountInFrame waits until exactly expected matches are visible in the
// selected frame.
func (d *Driver) waitCountInFrame(kind, value string, expected, timeoutMs int) error {
	seen := 0
	return d.pollFrame(timeoutMs, func(page *rod.Page) (bool, error) {
		n, loaded, err := countInFrame(page, `_countVisible`, kind, value)
		if err == nil {
			seen = n
		}
		return err == nil && n == expected && (n > 0 || loaded), err
	}, func() error { return fmt.Errorf("expected %d visible matches, found %d", expected, seen) })
}

// countInFrame asks the page helper once, and whether the document it
// looked at was parsed to its end.
func countInFrame(page *rod.Page, method, kind, value string) (n int, loaded bool, err error) {
	res, err := page.Eval(`(method, kind, value) => [Number(window.__maestro[method](kind, value)), document.readyState !== 'loading']`, method, kind, value)
	if err != nil {
		return 0, false, err
	}
	return res.Value.Get("0").Int(), res.Value.Get("1").Bool(), nil
}

// lookByFinder is waitInFrame's look with the Go finder, which takes many
// calls: "not visible" also needs the document to be the same, and loaded,
// before and after them.
func (d *Driver) lookByFinder(page *rod.Page, sel flow.Selector, visible bool) (bool, error) {
	before, loaded, err := documentMark(page)
	if err != nil {
		return false, err
	}
	_, info, err := d.matchInFrame(sel)
	var none *noMatchError
	if err != nil && !errors.As(err, &none) {
		return false, err
	}
	shown := info != nil && info.Visible
	if visible || shown {
		return visible && shown, nil
	}
	after, _, err := documentMark(page)
	return err == nil && loaded && before == after, err
}

// documentMark is a number the present document keeps, and whether it was
// parsed to its end.
func documentMark(page *rod.Page) (mark float64, loaded bool, err error) {
	res, err := page.Eval(`() => [window.__maestro._mark = window.__maestro._mark || Math.random(), document.readyState !== 'loading']`)
	if err != nil {
		return 0, false, err
	}
	return res.Value.Get("0").Num(), res.Value.Get("1").Bool(), nil
}

// waitFrameStable waits until two readings of the frame's document in a row
// are the same.
func (d *Driver) waitFrameStable(timeoutMs int) error {
	last := ""
	return d.pollFrame(timeoutMs, func(page *rod.Page) (bool, error) {
		if last != "" {
			time.Sleep(frameStableGap)
		}
		// The length and a hash: the HTML itself can be megabytes.
		res, err := page.Eval(`() => {
			const html = document.documentElement.outerHTML;
			let h = 0;
			for (let i = 0; i < html.length; i++) h = (Math.imul(h, 31) + html.charCodeAt(i)) | 0;
			return location.href + ' ' + html.length + ' ' + h;
		}`)
		if err != nil {
			last = ""
			return false, err
		}
		now := res.Value.Str()
		same := now == last
		last = now
		return same, nil
	}, func() error { return fmt.Errorf("the document was still changing after %dms", timeoutMs) })
}

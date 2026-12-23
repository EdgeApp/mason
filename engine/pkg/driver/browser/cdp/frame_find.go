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
	// frameTreeWait bounds one reading of a frame's accessibility tree.
	frameTreeWait = 5 * time.Second
)

// noMatchError is a finder's answer when its query worked and nothing
// matched, or nothing that matched is visible. A wait for "not visible" in a
// frame takes that answer alone.
type noMatchError struct{ msg string }

func (e *noMatchError) Error() string { return e.msg }

// findInFrame is one look for sel in the selected frame's present document.
func (d *Driver) findInFrame(sel flow.Selector) (elem *rod.Element, info *core.ElementInfo, err error) {
	if err := d.followFrame(); err != nil {
		return nil, nil, err
	}
	defer func() {
		if lost := frameLost(recover()); lost != nil {
			elem, info, err = nil, nil, d.frameError(lost)
		}
	}()
	return d.matchInFrame(sel)
}

// matchInFrame is matchOnce with one reading of the accessibility tree.
func (d *Driver) matchInFrame(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	defer func() { d.frame.nodes = nil }()
	return d.matchOnce(sel)
}

// queryFrameAXTree is queryAXTree in the selected frame. The browser answers
// a query of a frame that is out of view only once the frame is drawn, so
// the whole tree is read, which needs no drawing, and searched here. A look
// that asks several times reads it once.
func (d *Driver) queryFrameAXTree(name, role string) ([]*proto.AccessibilityAXNode, error) {
	if d.frame.nodes == nil {
		level := d.frame.last()
		res, err := proto.AccessibilityGetFullAXTree{FrameID: level.id}.Call(level.page.Timeout(frameTreeWait))
		if err != nil {
			return nil, fmt.Errorf("AX tree query failed: %w", err)
		}
		d.frame.nodes = res.Nodes
	}
	is := func(v *proto.AccessibilityAXValue, want string) bool {
		return want == "" || v != nil && v.Value.Str() == want
	}
	var nodes []*proto.AccessibilityAXNode
	for _, n := range d.frame.nodes {
		// The root is the document, named by its title.
		if !n.Ignored && n.ParentID != "" && is(n.Name, name) && is(n.Role, role) {
			nodes = append(nodes, n)
		}
	}
	return nodes, nil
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

// lookInFrame is one look of pollFrame, ended by limit.
func (d *Driver) lookInFrame(limit time.Duration, look func(page *rod.Page) (bool, error)) (done bool, err error) {
	limit = min(limit, d.stallLimit())
	if err := d.followWithin(limit); err != nil {
		return false, err
	}
	defer func() {
		if lost := frameLost(recover()); lost != nil {
			done, err = false, d.frameError(lost)
		}
	}()
	ctx, cancel := context.WithTimeout(d.page.GetContext(), limit)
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
	if found := err == nil && info != nil && info.Visible; found || visible {
		var none *noMatchError
		if errors.As(err, &none) {
			err = nil
		}
		return found && visible, err
	}
	var none *noMatchError
	if err != nil && !errors.As(err, &none) {
		return false, err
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

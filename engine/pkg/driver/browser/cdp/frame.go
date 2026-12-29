package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// switchFrame: the iframe of the current tab that later steps work in.
//
// The selection is the ids of the frames from the outermost one down to the
// selected one, which stay the same through every navigation of a frame.
// Each step that uses the frame follows it first (followFrame): the ids are
// resolved again to the frames' present documents. A frame's document is
// reached in one of two ways. A frame in its parent's process is opened from
// its <iframe> element, on the parent's session. A frame in a process of its
// own (site isolation, which a hub's browsers have on) is a target, whose id
// is the frame's, with a session of its own. A navigation can move a frame
// from one to the other.

import (
	"context"
	"errors"
	"fmt"
	"log"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

const (
	// frameSwapWait is how long a frame that is between two processes, in
	// neither, is waited for.
	frameSwapWait = 2 * time.Second
	framePoll     = 50 * time.Millisecond
	// attachGrace is how long past its step's time an attach that was sent may
	// take to answer.
	attachGrace = time.Second
)

// errFrameSwapping is a frame that has no document to open just now.
var errFrameSwapping = errors.New("the frame has no document yet")

// errFrameCrashed ends the session of a frame whose own process crashed.
var errFrameCrashed = errors.New("its page crashed")

// selectedFrame is the frame later steps work in.
type selectedFrame struct {
	url    string       // of its document when it was selected
	levels []frameLevel // from the outermost frame to the selected one

	// What one look of a finder read of the accessibility tree: the whole
	// tree, and the browser's answers to queries, or why it can read no more,
	// and when the look ends. undrawn is that the browser left a query without
	// an answer in this step (frame_find.go).
	nodes   []*proto.AccessibilityAXNode
	answers map[proto.AccessibilityQueryAXTree][]*proto.AccessibilityAXNode
	failed  error
	ends    time.Time
	undrawn bool
}

func (f *selectedFrame) ids() []proto.PageFrameID {
	ids := make([]proto.PageFrameID, len(f.levels))
	for i, l := range f.levels {
		ids[i] = l.id
	}
	return ids
}

func (f *selectedFrame) last() frameLevel { return f.levels[len(f.levels)-1] }

// frameLevel is one frame's document as it was last opened.
type frameLevel struct {
	id     proto.PageFrameID
	parent *rod.Page // the document the <iframe> element is in
	owner  proto.DOMBackendNodeID
	// document is the frame's document in its parent's process, 0 when the
	// frame has a process of its own.
	document proto.DOMBackendNodeID
	page     *rod.Page
	// root is the helper's _iframeDepth of the document, read when the
	// selected frame's was opened: the iframes above it clip nothing in it.
	root    int
	release context.CancelFunc // ends page's context; nil for a page of its own process
}

func (l frameLevel) drop() {
	if l.release != nil {
		l.release()
	}
}

// doc is the document steps work in: the selected frame's, else the tab's.
func (d *Driver) doc() *rod.Page {
	if d.frame != nil {
		return d.frame.last().page
	}
	return d.page
}

// tab is the tab as a look at its frames uses it: LocateElement's has a limit
// of its own.
func (d *Driver) tab() *rod.Page {
	if d.locating != nil {
		return d.locating
	}
	return d.page
}

// frameRoot is the _iframeDepth of the document steps work in.
func (d *Driver) frameRoot() int {
	if d.frame != nil {
		return d.frame.last().root
	}
	return 0
}

// selectFrame makes levels the selection, or, when there are none, the
// tab's document, and ends what the selection before it held.
func (d *Driver) selectFrame(levels []frameLevel, url string) {
	old := d.frame
	d.frame = nil
	if len(levels) > 0 {
		d.frame = &selectedFrame{url: url, levels: levels}
	}
	if old != nil {
		dropReplaced(old.levels, levels)
	}
	d.dropFrameSessions()
}

// leaveFrame returns to the tab's document.
func (d *Driver) leaveFrame() {
	if d.frame != nil {
		d.selectFrame(nil, "")
	}
}

// dropReplaced ends the pages of old that now does not use.
func dropReplaced(old, now []frameLevel) {
	for i, l := range old {
		if i >= len(now) || now[i].page != l.page {
			l.drop()
		}
	}
}

// dropFrameSessions detaches the frame sessions that neither the selection nor
// keep uses.
func (d *Driver) dropFrameSessions(keep ...frameLevel) {
	used := map[proto.TargetTargetID]bool{}
	for _, l := range slices.Concat(d.selectedLevels(), keep) {
		if l.document == 0 {
			used[l.page.TargetID] = true
		}
	}
	for id, page := range d.frameSessions {
		if used[id] {
			continue
		}
		delete(d.frameSessions, id)
		d.forgetFileChoosers(id)
		d.browser.RemoveState(id)
		if page.GetContext().Err() == nil {
			detachSession(d.browser, page.SessionID)
		}
	}
}

// frameError explains a step that cannot work in the selected frame.
func (d *Driver) frameError(err error) error {
	if errors.Is(err, errTabCrashed) {
		return err // which is not the frame's
	}
	where := frameURL(d.frame.url)
	if errors.Is(err, core.ErrFrameGone) {
		return fmt.Errorf("the selected frame (%s) is gone: %w; select another with switchFrame, or return to the page with switchFrame: {top: true}", where, core.ErrFrameGone)
	}
	return fmt.Errorf("the selected frame (%s): %w", where, err)
}

// inFrame runs step in the selected frame's present document. A step with a
// wait of its own waits no longer than that, and the time one look may take
// past it, for the frame to answer.
func (d *Driver) inFrame(step flow.Step, run func() *core.CommandResult) (result *core.CommandResult) {
	d.frame.undrawn = false
	limit := d.stallLimit()
	if wait := d.stepWait(step); wait > 0 {
		limit = min(limit, wait+frameLookExtra)
	}
	limit = d.frameLimit(limit)
	if err := d.followWithin(limit); err != nil {
		return errorResult(err, err.Error())
	}
	defer func() {
		if err := frameLost(recover()); err != nil {
			if follow := d.followFrame(); follow != nil {
				err = follow
			} else {
				err = d.frameError(err)
			}
			result = errorResult(err, err.Error())
		}
		if !result.Success && errors.Is(result.Error, core.ErrFrameGone) {
			result.Message = result.Error.Error()
		}
	}()
	result = run()
	if !result.Success && errors.Is(context.Cause(d.doc().GetContext()), errFrameCrashed) {
		err := d.frameError(errFrameCrashed)
		return errorResult(err, err.Error())
	}
	if err := d.goneDuring(step, result, limit); err != nil {
		return errorResult(err, err.Error())
	}
	return result
}

// goneDuring is the error of a step that failed while the page removed its
// frame, which shows as whatever the step asked next, or nil. A script's own
// error, such as one it threw, stays its answer.
func (d *Driver) goneDuring(step flow.Step, result *core.CommandResult, limit time.Duration) error {
	if result.Success || errors.Is(result.Error, core.ErrFrameGone) {
		return nil
	}
	switch step.(type) {
	case *flow.EvalBrowserScriptStep, *flow.RunBrowserScriptStep:
		if !lostDocument(result.Error) && !errors.Is(result.Error, context.Canceled) {
			return nil
		}
	}
	err := d.followWithin(d.frameLimit(min(limit, frameAliveWait)))
	if !errors.Is(err, core.ErrFrameGone) {
		return nil
	}
	log.Printf("[browser] %s failed as its frame went: %v", step.Type(), result.Error)
	return err
}

// frameLost turns the panic of a call whose frame lost its document into an
// error: go-rod reads the content document of the frame's element unchecked.
// Any other panic goes on.
func frameLost(p any) error {
	if p == nil {
		return nil
	}
	if err, ok := p.(runtime.Error); ok && strings.Contains(err.Error(), "nil pointer") {
		return errFrameSwapping
	}
	panic(p)
}

// frameLimit is limit for calls to the selected frame, with the allowance of the
// init scripts that go before them on the connection (withTime, initscript.go),
// though not past the stall limit. It is for the answers of one look: when the
// last look starts does not change.
func (d *Driver) frameLimit(limit time.Duration) time.Duration {
	return max(limit, min(limit+d.recorder.allowance(), d.stallLimit()))
}

// followFrame resolves the selection to the frames' present documents. Its
// calls end at the stall limit, with a crash of the tab, or sooner while a
// dialog holds the page.
func (d *Driver) followFrame() error { return d.followWithin(d.stallLimit()) }

// followWithin is followFrame with a limit of its own. It leaves the sessions
// of keep open.
func (d *Driver) followWithin(limit time.Duration, keep ...frameLevel) error {
	if d.frame == nil {
		return nil
	}
	ctx, held, done := d.readContext(d.tab().GetContext(), limit)
	if held != nil {
		limit = heldDialogReadTimeout
	}
	levels, err := d.resolveFrame(ctx, d.frame.ids(), d.frame.levels)
	cut := ctx.Err()
	ended := done(cut)
	if err != nil {
		dropReplaced(levels, d.frame.levels)
		switch {
		case errors.Is(ended, errTabCrashed):
			err = ended
		case cut != nil && d.page.GetContext().Err() == nil:
			err = fmt.Errorf("no answer within %s: %w", limit, cut)
		}
		return heldDialogError("follow the frame", held, d.frameError(err))
	}
	old := d.frame.levels
	d.frame.levels = levels
	dropReplaced(old, levels)
	d.dropFrameSessions(keep...)
	return nil
}

// resolveFrame opens the documents of ids, from the tab down, keeping the
// levels of last whose document is the same. A frame between two processes
// is waited for. On an error the levels it did open are returned with it.
func (d *Driver) resolveFrame(ctx context.Context, ids []proto.PageFrameID, last []frameLevel) ([]frameLevel, error) {
	deadline := time.Now().Add(frameSwapWait)
	for first := true; ; first = false { // the first may itself take that long
		levels, err := d.tryFrame(ctx, ids, last)
		if err == nil || errors.Is(err, core.ErrFrameGone) || errors.Is(err, errFrameCrashed) || ctx.Err() != nil || !first && time.Now().After(deadline) {
			return levels, err
		}
		dropReplaced(levels, last)
		if !sleepContext(ctx, framePoll) {
			return nil, err
		}
	}
}

// tryFrame is one attempt of resolveFrame.
func (d *Driver) tryFrame(ctx context.Context, ids []proto.PageFrameID, last []frameLevel) (levels []frameLevel, err error) {
	defer func() {
		if lost := frameLost(recover()); lost != nil {
			err = lost
		}
	}()
	parent := d.page
	for i, id := range ids {
		var same *frameLevel
		if i < len(last) && last[i].id == id && last[i].parent == parent {
			same = &last[i]
		}
		level, err := d.openFrame(ctx, parent, id, same)
		if err != nil {
			return levels, err
		}
		levels = append(levels, level)
		parent = level.page
	}
	// The registered helper does not run in a sandbox without scripts, and
	// a document that was open before the session has none.
	if level := levels[len(levels)-1]; len(last) != len(levels) || last[len(last)-1].page != level.page || level.document == 0 {
		root, err := ensureHelper(ctx, level.page)
		if err != nil {
			return levels, err
		}
		levels[len(levels)-1].root = root
	}
	return levels, nil
}

// ensureHelper gives page's document the page helper when it has none, and
// answers the document's _iframeDepth.
func ensureHelper(ctx context.Context, page *rod.Page) (int, error) {
	page, done := boundPage(ctx, page)
	defer done()
	const depth = `() => window.__maestro ? window.__maestro._iframeDepth(window) : -1`
	res, err := page.Eval(depth)
	if err != nil {
		return 0, err
	}
	if n := res.Value.Int(); n >= 0 {
		return n, nil
	}
	if _, err = page.Eval("() => { " + jsHelperCode + " }"); err != nil {
		return 0, err
	}
	if res, err = page.Eval(depth); err != nil {
		return 0, err
	}
	return res.Value.Int(), nil
}

// boundPage is page with its calls ended by ctx as well as by its session.
func boundPage(ctx context.Context, page *rod.Page) (*rod.Page, context.CancelFunc) {
	own, cancel := context.WithCancel(page.GetContext())
	stop := context.AfterFunc(ctx, cancel)
	return page.Context(own), func() { stop(); cancel() }
}

// openFrame opens the document of frame id, whose element is in parent's
// document, or answers same when that is still its document.
func (d *Driver) openFrame(ctx context.Context, parent *rod.Page, id proto.PageFrameID, same *frameLevel) (frameLevel, error) {
	asked, done := boundPage(ctx, parent)
	defer done()
	owner, err := proto.DOMGetFrameOwner{FrameID: id}.Call(asked)
	if err != nil {
		if unknownFrame(err) {
			return frameLevel{}, core.ErrFrameGone
		}
		return frameLevel{}, err
	}
	node, err := proto.DOMDescribeNode{BackendNodeID: owner.BackendNodeID, Pierce: true}.Call(asked)
	if err != nil {
		return frameLevel{}, err
	}
	level := frameLevel{id: id, parent: parent, owner: owner.BackendNodeID}
	if node.Node.ContentDocument == nil {
		level.page, err = d.openTarget(ctx, proto.TargetTargetID(id))
		return level, err
	}
	level.document = node.Node.ContentDocument.BackendNodeID
	if same != nil && same.owner == level.owner && same.document == level.document {
		return *same, nil
	}

	// go-rod's clones keep the context they were made from, so the page is
	// opened on one that ends with ctx only until it is open.
	own, cancel := context.WithCancel(parent.GetContext())
	stop := context.AfterFunc(ctx, cancel)
	el, err := parent.Context(own).ElementFromNode(&proto.DOMNode{BackendNodeID: level.owner})
	if err == nil {
		level.page, err = el.Frame()
	}
	if !stop() && err == nil {
		err = ctx.Err()
	}
	if err != nil {
		cancel()
		return frameLevel{}, err
	}
	level.release = cancel
	return level, nil
}

// anyGone reports whether the document around one of levels no longer has its
// frame.
func anyGone(ctx context.Context, levels []frameLevel) bool {
	return slices.ContainsFunc(levels, func(l frameLevel) bool {
		page, done := boundPage(ctx, l.parent)
		defer done()
		_, err := proto.DOMGetFrameOwner{FrameID: l.id}.Call(page)
		return err != nil && unknownFrame(err)
	})
}

// unknownFrame reports whether err is a session's answer that it does not hold
// the frame it was asked for.
func unknownFrame(err error) bool {
	return strings.Contains(err.Error(), "Frame with the given id")
}

// openTarget is the page of a frame in a process of its own. A session is
// attached once and used while it lives, with the page helper registered for
// its later documents.
func (d *Driver) openTarget(ctx context.Context, id proto.TargetTargetID) (*rod.Page, error) {
	if page := d.frameSessions[id]; page != nil {
		if page.GetContext().Err() == nil {
			return page, nil
		}
		delete(d.frameSessions, id)
		d.forgetFileChoosers(id)
		d.browser.RemoveState(id)
	}
	if d.crashedFrames.has(id) {
		return nil, errFrameCrashed
	}
	// The session's context is the attach's, which must outlive ctx. An attach
	// cut short would leave a session nobody knows of, so its answer, which is
	// the browser's own, has attachGrace once ctx has ended.
	own, end := context.WithCancelCause(d.browser.GetContext())
	cancel := func() { end(nil) }
	attached := context.AfterFunc(ctx, func() { time.AfterFunc(attachGrace, cancel) })
	page, err := d.browser.Context(own).PageFromTarget(id)
	attached()
	stop := context.AfterFunc(ctx, cancel)
	if err == nil {
		_, err = page.EvalOnNewDocument(jsHelperCode)
	}
	if !stop() && err == nil {
		err = ctx.Err()
	}
	if err != nil {
		if page != nil {
			d.browser.RemoveState(id)
			detachSession(d.browser, page.SessionID)
		}
		cancel()
		if ctx.Err() == nil && strings.Contains(err.Error(), "No target with given id") {
			return nil, errFrameSwapping
		}
		return nil, err
	}
	context.AfterFunc(page.GetContext(), cancel) // own ends with the session
	// Chrome answers nothing in a crashed process, and keeps the session.
	go d.browser.Context(own).EachEvent(func(e *proto.TargetTargetCrashed) bool {
		if e.TargetID != id {
			return false
		}
		loads := d.crashedFrames.add(d.browser, id)
		end(errFrameCrashed)
		detachSession(d.browser, page.SessionID)
		go loads()
		return true
	})()
	if d.frameSessions == nil {
		d.frameSessions = map[proto.TargetTargetID]*rod.Page{}
	}
	d.frameSessions[id] = page
	d.watchFileChoosers(page)
	return page, nil
}

// crashedFrames are the targets of frames whose process crashed while the
// driver had a session on it, until they load again: an attach to one would
// wait for an answer that never comes.
type crashedFrames struct {
	mu      sync.Mutex
	targets map[proto.TargetTargetID]bool
}

func (c *crashedFrames) has(id proto.TargetTargetID) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.targets[id]
}

func (c *crashedFrames) set(id proto.TargetTargetID, crashed bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !crashed {
		delete(c.targets, id)
		return
	}
	if c.targets == nil {
		c.targets = map[proto.TargetTargetID]bool{}
	}
	c.targets[id] = true
}

// add notes a crash. loads waits for the frame's next document, or its end,
// and forgets the crash.
func (c *crashedFrames) add(browser *rod.Browser, id proto.TargetTargetID) (loads func()) {
	wait := browser.EachEvent(func(e *proto.TargetTargetInfoChanged) bool {
		return e.TargetInfo.TargetID == id
	}, func(e *proto.TargetTargetDestroyed) bool {
		return e.TargetID == id
	})
	c.set(id, true)
	return func() {
		wait()
		c.set(id, false)
	}
}

// sleepContext waits for t and reports whether ctx is still alive.
func sleepContext(ctx context.Context, t time.Duration) bool {
	select {
	case <-ctx.Done():
		return false
	case <-time.After(t):
		return true
	}
}

// usesFrame reports whether step works in the selected frame. Every other
// step works on the tab: at a point of its viewport, at whatever has the
// focus, or on something that is the tab's or the browser's.
func usesFrame(step flow.Step) bool {
	switch s := step.(type) {
	case *flow.TapOnStep:
		return !s.Selector.IsEmpty()
	case *flow.DoubleTapOnStep:
		return !s.Selector.IsEmpty()
	case *flow.LongPressOnStep:
		return !s.Selector.IsEmpty()
	case *flow.HoverOnStep:
		return !s.Selector.IsEmpty()
	case *flow.HoldOnStep:
		return !s.Selector.IsEmpty()
	case *flow.InputTextStep:
		return !s.Selector.IsEmpty()
	case *flow.DragAndDropStep:
		return !s.From.IsEmpty() || !s.To.IsEmpty()
	case *flow.SwipeStep:
		if s.Selector != nil && !s.Selector.IsEmpty() {
			return true
		}
		return s.Start == "" && s.End == "" && s.StartX == 0 && s.StartY == 0 && s.EndX == 0 && s.EndY == 0
	case *flow.AssertVisibleStep, *flow.AssertNotVisibleStep, *flow.WaitUntilStep, *flow.CopyTextFromStep,
		*flow.WaitForAnimationToEndStep, *flow.UploadFileStep, *flow.ScrollStep, *flow.ScrollUntilVisibleStep,
		*flow.EvalBrowserScriptStep, *flow.RunBrowserScriptStep:
		return true
	}
	return false
}

// frameURL is a frame's URL as a message names it: without its query,
// fragment and user info, and cut short, since a data: URL holds the page.
func frameURL(raw string) string {
	const longest = 200
	u := RedactedURL(raw)
	if u == "" {
		return "no URL yet"
	}
	if strings.HasPrefix(u, "data:") {
		return "data:…"
	}
	if r := []rune(u); len(r) > longest {
		return string(r[:longest]) + "…"
	}
	return u
}

// matchFrameURL reports whether url is pattern, or fits it when pattern
// holds *, which stands for any run of characters. Unlike matchURLPattern it
// is anchored at both ends.
func matchFrameURL(url, pattern string) bool {
	parts := strings.Split(pattern, "*")
	if len(parts) == 1 {
		return url == pattern
	}
	rest, ok := strings.CutPrefix(url, parts[0])
	if !ok {
		return false
	}
	for _, part := range parts[1 : len(parts)-1] {
		i := strings.Index(rest, part)
		if i < 0 {
			return false
		}
		rest = rest[i+len(part):]
	}
	return strings.HasSuffix(rest, parts[len(parts)-1])
}

// frameHierarchy is the accessibility tree of one level's document.
func (d *Driver) frameHierarchy(level frameLevel) ([]*proto.AccessibilityAXNode, error) {
	ctx, held, done := d.readContext(level.page.GetContext(), d.stallLimit())
	res, err := proto.AccessibilityGetFullAXTree{FrameID: level.id}.Call(level.page.Context(ctx))
	if err = done(err); err != nil {
		return nil, fmt.Errorf("failed to get AX tree: %w", heldDialogError("hierarchy", held, d.frameError(err)))
	}
	return res.Nodes, nil
}

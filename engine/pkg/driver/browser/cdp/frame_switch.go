package cdp

// maestro-d addition. This file is not part of upstream maestro-runner.
// The switchFrame step: finding the frame it names and waiting for it to
// load (frame.go holds the selection itself, frame_index.go the reading of
// the tab's frames).

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

const (
	// switchFramePoll is how often switchFrame looks.
	switchFramePoll = 100 * time.Millisecond
	// maxListedFrames bounds the frames an error lists.
	maxListedFrames = 20
)

// SwitchFrame implements core.FrameSwitcher. A dialog left open is accepted
// before it starts, and one that opens while a frame loads at once.
func (d *Driver) SwitchFrame(step *flow.SwitchFrameStep) *core.CommandResult {
	return d.watch(step, func() *core.CommandResult {
		start := time.Now()
		defer d.beginStep(step)()
		result := d.switchFrame(step)
		result.Duration = time.Since(start)
		return result
	})
}

func (d *Driver) switchFrame(step *flow.SwitchFrameStep) *core.CommandResult {
	if step.Top {
		d.leaveFrame()
		return successResult("Returned to the page", nil)
	}
	wait := d.calculateTimeout(step.IsOptional(), step.TimeoutMs)
	ctx, cancel := context.WithTimeout(d.page.GetContext(), wait)
	defer cancel()
	s := &frameSearch{d: d, step: step, ctx: ctx, wait: wait}
	if step.URL != "" {
		s.index = newFrameIndex(ctx, d.browser, d.page)
		defer s.index.close()
	}
	url, err := s.run()
	if err != nil {
		dropReplaced(s.levels, d.selectedLevels())
		d.dropFrameSessions()
		return errorResult(err, err.Error())
	}
	d.selectFrame(s.levels, url)
	return successResult("Switched to the frame "+frameURL(url), nil)
}

// selectedLevels is the selection's levels, nil for the tab's document.
func (d *Driver) selectedLevels() []frameLevel {
	if d.frame == nil {
		return nil
	}
	return d.frame.levels
}

// frameSearch is one switchFrame at work.
type frameSearch struct {
	d     *Driver
	step  *flow.SwitchFrameStep
	ctx   context.Context // ends with the step's wait
	wait  time.Duration
	index *frameIndex // by url only

	levels []frameLevel // the chosen frame's, once opened
	ids    []proto.PageFrameID

	// What the last look found, for the timeout's error.
	matched int
	loading string // the chosen frame's URL
	state   string // and its document's readyState
	last    error
}

// errFinal is an error that waiting does not mend.
type errFinal struct{ error }

func (e errFinal) Unwrap() error { return e.error }

// run looks for the frame until it is found and loaded, and answers its URL.
func (s *frameSearch) run() (string, error) {
	for {
		url, done, err := s.look()
		var final errFinal
		switch {
		case errors.As(err, &final):
			return "", final.error
		case done:
			return url, nil
		case err != nil && s.ctx.Err() == nil:
			s.last = err
		}
		if !sleepContext(s.ctx, switchFramePoll) {
			return "", s.timedOut()
		}
	}
}

// look is one look: it finds the frame, opens it when it is new, and reads
// how far its document has loaded.
func (s *frameSearch) look() (url string, done bool, err error) {
	defer func() {
		if lost := frameLost(recover()); lost != nil {
			s.forget()
			url, done, err = "", false, lost
		}
	}()
	ids, owner, err := s.find()
	if err != nil || ids == nil {
		return "", false, err
	}
	if !slices.Equal(ids, s.ids) {
		s.forget()
		levels, err := s.d.tryFrame(s.ctx, ids, s.d.selectedLevels())
		if err != nil {
			dropReplaced(levels, s.d.selectedLevels())
			return "", false, err
		}
		s.ids, s.levels = ids, levels
	}
	page, stop := boundPage(s.ctx, s.levels[len(s.levels)-1].page)
	defer stop()
	res, err := page.Eval(`() => [document.readyState, location.href]`)
	if err != nil {
		s.forget() // a navigation may have moved the frame
		return "", false, err
	}
	s.state, s.loading = res.Value.Get("0").Str(), res.Value.Get("1").Str()
	if s.state != "complete" {
		return "", false, nil
	}
	if s.loading == "about:blank" {
		if waiting, err := s.firstDocument(owner); err != nil || waiting {
			s.state = "waiting for its first document"
			return "", false, err
		}
	}
	// The document that finished may not be the one that was opened.
	levels, err := s.d.tryFrame(s.ctx, s.ids, s.levels)
	if err != nil {
		dropReplaced(levels, s.levels)
		s.forget()
		return "", false, err
	}
	old := s.levels
	s.levels = levels
	dropReplaced(old, levels)
	return s.loading, true, nil
}

// forget drops the opened frame, so the next look opens it again.
func (s *frameSearch) forget() {
	dropReplaced(s.levels, s.d.selectedLevels())
	s.ids, s.levels = nil, nil
}

// firstDocument reports whether the frame still shows the empty document it
// starts with while its element names another.
func (s *frameSearch) firstDocument(owner *rod.Element) (bool, error) {
	level := s.levels[len(s.levels)-1]
	if owner == nil {
		page, stop := boundPage(s.ctx, level.parent)
		defer stop()
		var err error
		if owner, err = page.ElementFromNode(&proto.DOMNode{BackendNodeID: level.owner}); err != nil {
			return false, err
		}
	}
	res, err := owner.Eval(`() => this.hasAttribute('srcdoc') || !/^(about:blank([?#]|$)|javascript:|$)/.test(this.src || '')`)
	if err != nil {
		return false, err
	}
	return res.Value.Bool(), nil
}

// find answers the ids of the frame the step names, from the outermost
// down, nil while there is none, and its element when the search has it.
func (s *frameSearch) find() ([]proto.PageFrameID, *rod.Element, error) {
	if s.index != nil {
		ids, err := s.findByURL()
		return ids, nil, err
	}
	return s.findBySelector()
}

func (s *frameSearch) findByURL() ([]proto.PageFrameID, error) {
	if err := s.index.read(); err != nil {
		return nil, err
	}
	var matches []*frameInfo
	for _, f := range s.index.frames {
		if matchFrameURL(f.url, s.step.URL) {
			matches = append(matches, f)
		}
	}
	s.matched = len(matches)
	at := 0
	if s.step.Index != nil {
		at = *s.step.Index
	}
	if s.matched <= at {
		return nil, nil
	}
	if s.matched > 1 {
		var err error
		if matches, err = s.index.order(matches); err != nil {
			return nil, err
		}
	}
	if s.step.Index == nil && s.matched > 1 {
		urls := make([]string, 0, maxListedFrames)
		for _, f := range matches[:min(len(matches), maxListedFrames)] {
			urls = append(urls, f.url)
		}
		return nil, s.ambiguous(urls)
	}
	return s.index.path(matches[at].id), nil
}

// frameElementsJS lists the <iframe> and <frame> elements of the document
// and its open shadow roots that the selector names, in document order.
const frameElementsJS = `(kind, value) => {
	const attr = (el, name) => el.getAttribute(name) || '';
	const wants = {
		css: (el) => el.matches(value),
		id: (el) => el.id === value,
		testId: (el) => attr(el, 'data-testid') === value,
		name: (el) => attr(el, 'name') === value,
		title: (el) => attr(el, 'title') === value,
		text: (el) => (attr(el, 'aria-label').trim() || attr(el, 'title')).toLowerCase().includes(value.toLowerCase()),
	}[kind];
	document.createElement('i').matches(kind === 'css' ? value : '*');
	const found = [];
	(function walk(root) {
		for (const el of root.children) {
			if ((el.tagName === 'IFRAME' || el.tagName === 'FRAME') && wants(el)) found.push(el);
			if (el.shadowRoot) walk(el.shadowRoot);
			walk(el);
		}
	})(document);
	return found;
}`

// frameSelector is the one field a validated selector uses.
func frameSelector(sel flow.Selector) (kind, value string) {
	for _, f := range []struct{ kind, value string }{
		{"css", sel.CSS}, {"id", sel.ID}, {"testId", sel.TestID}, {"name", sel.Name}, {"title", sel.Title},
	} {
		if f.value != "" {
			return f.kind, f.value
		}
	}
	return "text", sel.Text
}

func (s *frameSearch) findBySelector() ([]proto.PageFrameID, *rod.Element, error) {
	d := s.d
	if err := d.followFrame(); err != nil {
		if errors.Is(err, core.ErrFrameGone) {
			err = errFinal{err}
		}
		return nil, nil, err
	}
	page, stop := boundPage(s.ctx, d.doc())
	defer stop()
	kind, value := frameSelector(s.step.Selector)
	list, err := page.Evaluate(rod.Eval(frameElementsJS, kind, value).ByObject())
	if err != nil {
		var bad *rod.EvalError
		if kind == "css" && errors.As(err, &bad) {
			err = errFinal{fmt.Errorf("%q is not a CSS selector the page can use", value)}
		}
		return nil, nil, err
	}
	res, err := page.Evaluate(rod.Eval(`(most) => [this.length, this.slice(0, most).map((el) => el.src || (el.hasAttribute('srcdoc') ? 'about:srcdoc' : 'about:blank'))]`, maxListedFrames).This(list))
	if err != nil {
		return nil, nil, err
	}
	s.matched = res.Value.Get("0").Int()
	at := 0
	if s.step.Index != nil {
		at = *s.step.Index
	}
	if s.matched <= at {
		return nil, nil, nil
	}
	if s.matched > 1 && s.step.Index == nil {
		var urls []string
		for _, u := range res.Value.Get("1").Arr() {
			urls = append(urls, u.Str())
		}
		return nil, nil, s.ambiguous(urls)
	}
	// A lazy frame loads once it is near the viewport.
	obj, err := page.Evaluate(rod.Eval(`(i) => { const el = this[i]; if (el.loading === 'lazy') el.scrollIntoView({ block: 'center' }); return el }`, at).This(list).ByObject())
	if err != nil {
		return nil, nil, err
	}
	el, err := page.ElementFromObject(obj)
	if err != nil {
		return nil, nil, err
	}
	node, err := el.Describe(0, false)
	if err != nil {
		return nil, nil, err
	}
	if node.FrameID == "" {
		return nil, nil, errFrameSwapping
	}
	var ids []proto.PageFrameID
	if d.frame != nil {
		ids = d.frame.ids()
	}
	return append(ids, node.FrameID), el, nil
}

// target is what the step asked for, as an error names it.
func (s *frameSearch) target() string {
	if s.step.URL != "" {
		return "URL " + frameURL(s.step.URL)
	}
	return s.step.Selector.Describe()
}

// ambiguous is the failure of a step several frames match.
func (s *frameSearch) ambiguous(urls []string) error {
	return errFinal{fmt.Errorf("%d frames match %s; name one with index:%s", s.matched, s.target(), listFrames(urls, s.matched))}
}

// listFrames lists urls, one a line with its index, and how many of total
// it left out.
func listFrames(urls []string, total int) string {
	var b strings.Builder
	for i, u := range urls {
		fmt.Fprintf(&b, "\n  %d: %s", i, frameURL(u))
	}
	if total > len(urls) {
		fmt.Fprintf(&b, "\n  and %d more", total-len(urls))
	}
	return b.String()
}

// timedOut says why the wait ran out.
func (s *frameSearch) timedOut() error {
	why := ""
	if s.last != nil {
		why = fmt.Sprintf(" (last: %v)", s.last)
	}
	switch {
	case s.matched == 0:
		return fmt.Errorf("no frame matches %s within %s%s%s", s.target(), s.wait, why, s.tabFrames())
	case s.step.Index != nil && s.matched <= *s.step.Index:
		return fmt.Errorf("index %d is out of range: %d %s %s within %s", *s.step.Index, s.matched, plural(s.matched, "frame matches", "frames match"), s.target(), s.wait)
	case s.state != "":
		return fmt.Errorf("the frame %s did not finish loading within %s (%s)", frameURL(s.loading), s.wait, s.state)
	}
	return fmt.Errorf("the frame that matches %s did not open within %s%s", s.target(), s.wait, why)
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

// tabFrames lists the tab's frames for an error: those of the last look by
// url, or of one read for a selector.
func (s *frameSearch) tabFrames() string {
	x := s.index
	if x == nil {
		ctx, cancel := context.WithTimeout(s.d.page.GetContext(), 2*frameSessionWait)
		defer cancel()
		x = newFrameIndex(ctx, s.d.browser, s.d.page)
		defer x.close()
		if err := x.read(); err != nil {
			return ""
		}
	}
	if len(x.frames) == 0 {
		return "; the page has no frames"
	}
	urls := make([]string, 0, len(x.frames))
	for _, f := range x.frames {
		urls = append(urls, frameURL(f.url))
	}
	slices.Sort(urls)
	total := len(urls)
	var b strings.Builder
	for _, u := range urls[:min(total, maxListedFrames)] {
		b.WriteString("\n  " + u)
	}
	if total > maxListedFrames {
		fmt.Fprintf(&b, "\n  and %d more", total-maxListedFrames)
	}
	return "; the page's frames are:" + b.String()
}

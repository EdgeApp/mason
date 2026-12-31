package cdp

import (
	"errors"
	"fmt"
	"log"
	"regexp"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// transientEvalErr reports whether a CDP Runtime.evaluate error is a transient
// execution-context failure — typically a navigation destroying the JS context
// mid-eval. These are safe to retry once (Maestro #3392).
func transientEvalErr(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	for _, s := range []string{
		"context was destroyed",
		"Cannot find context",
		"Execution context was destroyed",
		"uniqueContextId",
		"Inspected target navigated or closed",
		"Node with given id does not belong to the document",
	} {
		if strings.Contains(msg, s) {
			return true
		}
	}
	return false
}

// evalRetry runs page.Evaluate, retrying once after a short pause if the first
// attempt fails with a transient execution-context error (a navigation racing
// the eval). The injected JS helper persists across navigations via
// EvalOnNewDocument, so the retry re-runs against the fresh context.
func (d *Driver) evalRetry(opts *rod.EvalOptions) (*proto.RuntimeRemoteObject, error) {
	return evalPageRetry(d.findPage(), opts)
}

// evalPageRetry is evalRetry on a page that need not be the current one.
func evalPageRetry(page *rod.Page, opts *rod.EvalOptions) (*proto.RuntimeRemoteObject, error) {
	obj, err := page.Evaluate(opts)
	if err != nil && transientEvalErr(err) {
		time.Sleep(50 * time.Millisecond)
		return page.Evaluate(opts)
	}
	return obj, err
}

// findPage is the page the finder asks: the selected frame's document
// (frame.go), else the current page, bounded as LocateElement's view of it
// while that runs. maestro-d
func (d *Driver) findPage() *rod.Page {
	switch {
	case d.locating == nil:
		return d.doc()
	case d.frame == nil:
		return d.locating
	}
	return d.doc().Context(d.locating.GetContext())
}

// findElement finds an element using the selector with polling until timeout.
// Uses Rod's clone-based timeout: creates a new page object with deadline.
func (d *Driver) findElement(sel flow.Selector, optional bool, stepTimeoutMs int) (*rod.Element, *core.ElementInfo, error) {
	d.recordUnsupportedFields(&sel)

	timeout := d.calculateTimeout(optional, stepTimeoutMs)
	deadline := time.Now().Add(timeout)

	var lastErr error
	for time.Now().Before(deadline) {
		elem, info, err := d.findWithin(sel, time.Until(deadline)+frameLookExtra)
		if err == nil {
			return elem, info, nil
		}
		if errors.Is(err, core.ErrFrameGone) { // maestro-d: no later look finds it
			return nil, nil, err
		}
		lastErr = err
		if d.locating != nil && d.locating.GetContext().Err() != nil { // maestro-d: LocateElement's read is over
			break
		}
		time.Sleep(100 * time.Millisecond)
	}

	hint := d.crossOriginHint()
	if d.locating != nil && d.locating.GetContext().Err() != nil { // maestro-d: as above, or in the hint
		lastErr = d.locating.GetContext().Err()
	}
	if lastErr != nil {
		return nil, nil, &elementNotFoundError{fmt.Errorf("element '%s' not found within %v%s: %w", sel.Describe(), timeout, hint, lastErr)}
	}
	return nil, nil, &elementNotFoundError{fmt.Errorf("element '%s' not found within %v%s", sel.Describe(), timeout, hint)}
}

// elementNotFoundError is the finder's answer when no element matched
// before its timeout. maestro-d: it is not a run-out wait (stall.go), even
// when its last attempt's own wait ran out.
type elementNotFoundError struct{ err error }

func (e *elementNotFoundError) Error() string { return e.err.Error() }
func (e *elementNotFoundError) Unwrap() error { return e.err }

// crossOriginHint returns a human-readable suffix listing how many cross-origin
// iframes the most recent JS-side traversal had to skip, or an empty string if
// none were skipped (or the helper was never invoked). Same-origin iframe
// traversal is automatic; a cross-origin frame is searched once switchFrame
// selects it (frame.go).
func (d *Driver) crossOriginHint() string {
	const skips = `() => (window.__maestro && window.__maestro.getLastCrossOriginSkips && window.__maestro.getLastCrossOriginSkips()) || 0`
	n := 0
	if d.frame != nil { // maestro-d: which may be moving, or busy
		if _, err := d.lookInFrame(frameLookExtra, func(page *rod.Page) (bool, error) {
			res, err := page.Eval(skips)
			if err == nil {
				n = res.Value.Int()
			}
			return true, err
		}); err != nil {
			return ""
		}
	} else {
		obj, err := d.evalRetry(rod.Eval(skips))
		if err != nil || obj == nil {
			return ""
		}
		n = obj.Value.Int()
	}
	if n <= 0 {
		return ""
	}
	plural := "iframe"
	if n > 1 {
		plural = "iframes"
	}
	return fmt.Sprintf(" (skipped %d cross-origin %s; select one with switchFrame)", n, plural)
}

// findElementOnce performs a single attempt to find an element (no polling),
// in the selected frame's present document while one is selected.
func (d *Driver) findElementOnce(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	return d.findWithin(sel, d.stallLimit())
}

// findWithin is findElementOnce, where a selected frame has limit to answer
// before the look. maestro-d
func (d *Driver) findWithin(sel flow.Selector, limit time.Duration) (*rod.Element, *core.ElementInfo, error) {
	if d.frame != nil { // frame_find.go
		return d.findInFrame(sel, min(limit, d.stallLimit()))
	}
	return d.matchOnce(sel)
}

// matchOnce is one look for sel in findPage.
// Priority: CSS > attribute selectors > role > ID > text matching.
func (d *Driver) matchOnce(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	switch {
	// 1. CSS (most specific)
	case sel.CSS != "":
		return d.findByCSS(sel)

	// 2. Attribute selectors
	case sel.TestID != "":
		return d.findByAttribute("data-testid", sel.TestID, sel)
	case sel.Name != "":
		return d.findByAttribute("name", sel.Name, sel)
	case sel.Placeholder != "":
		return d.findByAttribute("placeholder", sel.Placeholder, sel)
	case sel.Href != "":
		return d.findByHref(sel)
	case sel.Alt != "":
		return d.findByAttribute("alt", sel.Alt, sel)
	case sel.Title != "":
		return d.findByAttribute("title", sel.Title, sel)

	// 3. Role (+ optional text combination)
	case sel.Role != "":
		return d.findByRole(sel)

	// 4. ID cascade
	case sel.ID != "":
		return d.findByID(sel)

	// 5. Text matching
	case sel.Text != "":
		return d.findByText(sel)
	case sel.TextContains != "":
		return d.findByTextContains(sel)
	case sel.TextRegex != "":
		return d.findByTextRegex(sel)

	default:
		return nil, nil, fmt.Errorf("no selector specified")
	}
}

// cssScanLimit caps how many matches findCSSCandidate examines. A selector like
// `a` can match thousands of nodes; visibility is one CDP round trip each, so
// scanning them all would cost more than the miss it prevents.
const cssScanLimit = 50

// findCSSCandidate returns the first match that is visible, and separately the
// first match of any kind.
//
// A CSS selector often matches a hidden node before the one the flow means —
// a collapsed menu's copy of a button, a display:none template row. Taking
// document.querySelector's first hit targets that hidden node, and the tap then
// sits there until the deadline and fails with "context deadline exceeded",
// which says nothing about what went wrong. The AX-tree path behind `text:`
// never had this problem because hidden nodes are absent from the AX tree; this
// brings `css:` in line with it.
//
// Polls until the deadline so an element that appears asynchronously is still
// caught, matching the wait that page.Element() gave us before. `first` is
// returned so callers can preserve the old behaviour when nothing is visible:
// elementInfo reports Visible=false for it, so assertNotVisible still resolves
// correctly rather than reporting the element as absent.
func (d *Driver) findCSSCandidate(css string, sel flow.Selector, timeout time.Duration) (visible, first *rod.Element) {
	deadline := time.Now().Add(timeout)
	for {
		elems, err := d.findPage().Sleeper(rod.NotFoundSleeper).Elements(css)
		if err == nil && len(elems) > 0 {
			if first == nil {
				first = elems[0]
			}
			for i, elem := range elems {
				if i >= cssScanLimit {
					break
				}
				if ok, verr := elem.Visible(); verr != nil || !ok {
					continue
				}
				if !d.matchesStateFilters(elem, sel) {
					continue
				}
				return elem, first
			}
		}
		if time.Now().After(deadline) || d.findPage().GetContext().Err() != nil {
			return nil, first
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// cssWait is how long one look polls a CSS selector. maestro-d: a selected
// frame can be replaced in between, so there the caller's loop polls, which
// follows it.
func (d *Driver) cssWait() time.Duration {
	if d.frame != nil {
		return 0
	}
	return 2 * time.Second
}

// findByCSS finds an element by CSS selector.
// Falls back to a same-origin-iframe walk when the top-frame query misses.
func (d *Driver) findByCSS(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	if sel.EffectiveNth() > 0 {
		p := d.findPage()
		if d.frame == nil { // maestro-d: the limit stays with the element, past the find
			p = d.withTime(p, 2*time.Second)
		}
		elems, err := p.Elements(sel.CSS)
		if err != nil {
			return nil, nil, fmt.Errorf("CSS selector '%s' not found: %w", sel.CSS, err)
		}
		if sel.EffectiveNth() >= len(elems) {
			return nil, nil, fmt.Errorf("CSS selector '%s': nth=%d but only %d elements found", sel.CSS, sel.EffectiveNth(), len(elems))
		}
		elem := elems[sel.EffectiveNth()]
		if !d.matchesStateFilters(elem, sel) {
			return nil, nil, fmt.Errorf("CSS selector '%s' found (nth=%d) but state filters don't match", sel.CSS, sel.EffectiveNth())
		}
		info := d.elementInfo(elem)
		return elem, info, nil
	}

	visible, first := d.findCSSCandidate(sel.CSS, sel, d.cssWait())
	if visible != nil {
		return visible, d.elementInfo(visible), nil
	}
	if first != nil {
		if !d.matchesStateFilters(first, sel) {
			return nil, nil, fmt.Errorf("CSS selector '%s' found but state filters don't match", sel.CSS)
		}
		return first, d.elementInfo(first), nil
	}

	return d.findByCSSAcrossFrames(sel.CSS, sel, fmt.Sprintf("CSS selector '%s'", sel.CSS))
}

// findByID finds an element by ID using a cascade of strategies.
// Uses one-shot lookups (NotFoundSleeper) so failed strategies don't waste time retrying.
// Falls back to a same-origin-iframe walk if every top-frame strategy misses.
func (d *Driver) findByID(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	selectors := []string{
		"#" + cssEscape(sel.ID),
		fmt.Sprintf("[data-testid=%q]", sel.ID),
		// Flutter web renders a widget's Semantics `identifier` as the
		// flt-semantics-identifier attribute, so a maestro `id:` should match
		// it — this is how you target Flutter web widgets by test id.
		fmt.Sprintf("[flt-semantics-identifier=%q]", sel.ID),
		fmt.Sprintf("[id*=%q]", sel.ID),
		fmt.Sprintf("[name=%q]", sel.ID),
		fmt.Sprintf("[aria-label=%q]", sel.ID),
	}

	// One-shot: return immediately if not found instead of retrying
	p := d.findPage().Sleeper(rod.NotFoundSleeper)
	for _, css := range selectors {
		elem, err := p.Element(css)
		if err != nil {
			continue
		}
		if !d.matchesStateFilters(elem, sel) {
			continue
		}
		info := d.elementInfo(elem)
		return elem, info, nil
	}

	// Iframe fallback: try each strategy across same-origin frames.
	for _, css := range selectors {
		elem, info, err := d.findByCSSAcrossFrames(css, sel, fmt.Sprintf("id '%s' (%s)", sel.ID, css))
		if err == nil {
			return elem, info, nil
		}
	}

	return nil, nil, fmt.Errorf("element with id '%s' not found", sel.ID)
}

// findByText finds an element by text content using a multi-stage cascade:
// 1. AX tree query (clickable roles first, then input roles, then all roles)
// 2. Rod page.Search() fallback (Shadow DOM support)
// 3. JS fallback (last resort)
//
// When the selector specifies an `index`/`nth` slot, we bypass the AX-tree
// cascade entirely: AX queries root at the top-frame body and don't
// enumerate cross-frame / shadow-DOM matches, which would silently make
// `index: N` resolve to the closest in-range top-frame match. Instead use
// the JS helper that walks every same-origin root and indexes deterministically
// (issue #72).
func (d *Driver) findByText(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	text := sel.Text

	// If text looks like a regex pattern, delegate to regex matching
	if core.LooksLikeRegex(text) {
		regexSel := sel
		regexSel.TextRegex = text
		regexSel.Text = ""
		// An escape JavaScript reads differently (\A, \Q…\E, \p…) is matched
		// by RE2 alone, never by the textContent fallback's RegExp. Like
		// Maestro's exact-text clause, the text also matches itself, so
		// 'C:\temp\new' still finds a paragraph holding those backslashes.
		return d.findByRegex(regexSel, core.JSRegexReadsAlike(text), true)
	}

	if nth := sel.EffectiveNth(); nth > 0 {
		return d.findByTextAtAcrossRoots(text, nth, sel)
	}

	// Stage 1a: AX tree — clickable roles
	clickableRoles := []string{"button", "link", "menuitem", "tab", "checkbox", "radio"}
	for _, role := range clickableRoles {
		elem, info, err := d.findByAXTree(text, role, sel)
		if err == nil {
			return elem, info, nil
		}
	}

	// Stage 1b: AX tree — input roles
	inputRoles := []string{"textbox", "combobox", "searchbox", "spinbutton"}
	for _, role := range inputRoles {
		elem, info, err := d.findByAXTree(text, role, sel)
		if err == nil {
			return elem, info, nil
		}
	}

	// Stage 1c: AX tree — no role filter (all roles)
	elem, info, err := d.findByAXTree(text, "", sel)
	if err == nil {
		return elem, info, nil
	}

	// Stage 2: Rod page.Search() — handles Shadow DOM. maestro-d: not in a
	// selected frame, where it searches the whole tab; stage 3 covers the
	// frame's shadow roots.
	if d.frame == nil {
		elem, info, err = d.findBySearch(text, sel)
		if err == nil {
			return elem, info, nil
		}
	}

	// Stage 3: JS fallback — last resort
	elem, info, err = d.findByJS(text, sel)
	if err == nil {
		return elem, info, nil
	}

	return nil, nil, fmt.Errorf("element with text '%s' not found", text)
}

// findByAttribute finds an element by a CSS attribute selector (exact match).
func (d *Driver) findByAttribute(attr, value string, sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	css := fmt.Sprintf("[%s=%q]", attr, value)
	return d.findByCSSWithNth(css, sel, fmt.Sprintf("%s '%s'", attr, value))
}

// findByHref finds a link element by href attribute.
// Tries exact match first, then partial (contains) match.
func (d *Driver) findByHref(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	// Exact match
	css := fmt.Sprintf("[href=%q]", sel.Href)
	elem, info, err := d.findByCSSWithNth(css, sel, fmt.Sprintf("href '%s'", sel.Href))
	if err == nil {
		return elem, info, nil
	}

	// Partial match (contains)
	css = fmt.Sprintf("[href*=%q]", sel.Href)
	return d.findByCSSWithNth(css, sel, fmt.Sprintf("href contains '%s'", sel.Href))
}

// findByRole finds an element by ARIA role using the accessibility tree.
// If sel.Text is also set, filters by accessible name + role.
//
// The accessibility tree's query matches only an exact accessible name, so
// a button named "Sign in to TeamStation" was not found by text "Sign in".
// When the exact query finds nothing, the role's nodes are matched by name
// the way a text selector matches: whole but ignoring case, then as a
// substring ignoring case.
func (d *Driver) findByRole(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	text := sel.Text
	elem, info, err := d.findByAXTree(text, sel.Role, sel)
	if err == nil || strings.TrimSpace(text) == "" {
		return elem, info, err
	}
	if e2, i2, err2 := d.findByRoleName(text, sel); err2 == nil {
		return e2, i2, nil
	}
	return nil, nil, err
}

// findByRoleName finds the first visible node of sel.Role whose accessible
// name equals text ignoring case, else contains it ignoring case.
func (d *Driver) findByRoleName(text string, sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	nodes, err := d.queryAXTree("", sel.Role)
	if err != nil {
		return nil, nil, err
	}
	want := strings.ToLower(strings.TrimSpace(text))
	var whole, partial []*proto.AccessibilityAXNode
	for _, n := range nodes {
		if n.Name == nil {
			continue
		}
		name := strings.ToLower(strings.TrimSpace(n.Name.Value.Str()))
		switch {
		case name == want:
			whole = append(whole, n)
		case strings.Contains(name, want):
			partial = append(partial, n)
		}
	}
	for _, n := range append(whole, partial...) {
		if n.BackendDOMNodeID == 0 {
			continue
		}
		elem, err := d.axNodeToElement(n)
		if err != nil || isNonRenderableTag(elem) {
			continue
		}
		if visible, err := elem.Visible(); err != nil || !visible {
			continue
		}
		if !d.matchesStateFiltersFromAXNode(n, sel) {
			continue
		}
		return elem, d.elementInfo(elem), nil
	}
	return nil, nil, fmt.Errorf("no visible %s named like %q", sel.Role, text)
}

// findByTextContains finds elements whose accessible name contains the given substring.
func (d *Driver) findByTextContains(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	text := sel.TextContains

	// Query AX tree for all nodes (no name filter), then match by contains
	nodes, err := d.queryAXTree("", "")
	if err != nil {
		return nil, nil, err
	}

	var matches []*proto.AccessibilityAXNode
	for _, node := range nodes {
		if node.Name != nil && strings.Contains(node.Name.Value.Str(), text) {
			matches = append(matches, node)
		}
	}

	if len(matches) == 0 {
		// Fallback: JS textContent contains
		return d.findByJSTextContains(text, sel)
	}

	return d.resolveAXNodes(matches, sel, fmt.Sprintf("textContains '%s'", text))
}

// findByTextRegex finds elements whose accessible name matches a regex
// pattern, falling back to a JavaScript textContent match.
func (d *Driver) findByTextRegex(sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	return d.findByRegex(sel, true, false)
}

// findByRegex finds elements whose accessible name matches sel.TextRegex with
// Go's RE2. With literal, a name equal to sel.TextRegex also matches. With
// jsFallback, a miss falls back to findByJSRegex, which matches leaf
// textContent with a JavaScript RegExp (or, with literal, the pattern itself).
func (d *Driver) findByRegex(sel flow.Selector, jsFallback, literal bool) (*rod.Element, *core.ElementInfo, error) {
	re, err := regexp.Compile(sel.TextRegex)
	if err != nil {
		return nil, nil, fmt.Errorf("invalid textRegex pattern %q: %w", sel.TextRegex, err)
	}

	// Query AX tree for all nodes, filter by regex
	nodes, err := d.queryAXTree("", "")
	if err != nil {
		return nil, nil, err
	}

	var matches []*proto.AccessibilityAXNode
	for _, node := range nodes {
		if node.Name == nil {
			continue
		}
		if name := node.Name.Value.Str(); re.MatchString(name) || literal && name == sel.TextRegex {
			matches = append(matches, node)
		}
	}

	if len(matches) == 0 {
		if !jsFallback {
			return nil, nil, &noMatchError{fmt.Sprintf("no element found for textRegex '%s'", sel.TextRegex)}
		}
		// Fallback: JS textContent regex match
		return d.findByJSRegex(sel.TextRegex, literal, sel)
	}

	return d.resolveAXNodes(matches, sel, fmt.Sprintf("textRegex '%s'", sel.TextRegex))
}

// findByCSSWithNth finds elements by CSS selector, applying nth selection if set.
// Falls back to a same-origin-iframe walk when the top-frame query misses (nth=0 only).
func (d *Driver) findByCSSWithNth(css string, sel flow.Selector, desc string) (*rod.Element, *core.ElementInfo, error) {
	p := d.findPage().Sleeper(rod.NotFoundSleeper)

	if sel.EffectiveNth() > 0 {
		elems, err := p.Elements(css)
		if err != nil {
			return nil, nil, fmt.Errorf("%s not found: %w", desc, err)
		}
		if sel.EffectiveNth() >= len(elems) {
			return nil, nil, fmt.Errorf("%s: nth=%d but only %d elements found", desc, sel.EffectiveNth(), len(elems))
		}
		elem := elems[sel.EffectiveNth()]
		if !d.matchesStateFilters(elem, sel) {
			return nil, nil, fmt.Errorf("%s found (nth=%d) but state filters don't match", desc, sel.EffectiveNth())
		}
		info := d.elementInfo(elem)
		return elem, info, nil
	}

	visible, first := d.findCSSCandidate(css, sel, d.cssWait())
	if visible != nil {
		return visible, d.elementInfo(visible), nil
	}
	if first != nil {
		if !d.matchesStateFilters(first, sel) {
			return nil, nil, fmt.Errorf("%s found but state filters don't match", desc)
		}
		return first, d.elementInfo(first), nil
	}

	return d.findByCSSAcrossFrames(css, sel, desc)
}

// resolveAXNodes resolves a list of AX nodes to a visible element, applying nth and state filters.
func (d *Driver) resolveAXNodes(nodes []*proto.AccessibilityAXNode, sel flow.Selector, desc string) (*rod.Element, *core.ElementInfo, error) {
	var visibleIdx int
	for _, node := range nodes {
		if node.BackendDOMNodeID == 0 {
			continue
		}
		elem, err := d.axNodeToElement(node)
		if err != nil {
			continue
		}
		visible, err := elem.Visible()
		if err != nil || !visible {
			continue
		}
		if !d.matchesStateFiltersFromAXNode(node, sel) {
			continue
		}

		// Apply nth filter
		if sel.EffectiveNth() > 0 && visibleIdx < sel.EffectiveNth() {
			visibleIdx++
			continue
		}

		info := d.elementInfo(elem)
		return elem, info, nil
	}
	return nil, nil, &noMatchError{fmt.Sprintf("no visible element found for %s", desc)}
}

// findByJSTextContains finds elements using JS textContent contains as fallback.
func (d *Driver) findByJSTextContains(text string, sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	jsCode := `(text) => {
		const all = document.querySelectorAll('*');
		for (const el of all) {
			if (el.children.length === 0 && el.textContent && el.textContent.includes(text)) {
				return el;
			}
		}
		return null;
	}`
	obj, err := d.evalRetry(rod.Eval(jsCode, text).ByObject())
	if err != nil {
		return nil, nil, fmt.Errorf("JS textContains failed: %w", err)
	}
	elem, err := d.findPage().ElementFromObject(obj)
	if err != nil {
		return nil, nil, fmt.Errorf("JS textContains: element from object failed: %w", err)
	}
	if !d.matchesStateFilters(elem, sel) {
		return nil, nil, fmt.Errorf("JS textContains found element but state filters don't match")
	}
	info := d.elementInfo(elem)
	return elem, info, nil
}

// findByJSRegex finds a leaf element whose textContent matches pattern with a
// JavaScript RegExp or, with literal, equals pattern. With literal it also
// tries the placeholder, as the native drivers' matchesText does with hintText.
func (d *Driver) findByJSRegex(pattern string, literal bool, sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	jsCode := `(pattern, literal) => {
		const re = new RegExp(pattern);
		const all = document.querySelectorAll('*');
		for (const el of all) {
			if (el.children.length !== 0) continue;
			if (el.textContent &&
				(re.test(el.textContent) || (literal && el.textContent.trim() === pattern))) {
				return el;
			}
			const ph = literal ? (el.getAttribute('placeholder') || '') : '';
			if (ph && (re.test(ph) || ph === pattern)) {
				return el;
			}
		}
		return null;
	}`
	obj, err := d.evalRetry(rod.Eval(jsCode, pattern, literal).ByObject())
	if err != nil {
		return nil, nil, fmt.Errorf("JS textRegex failed: %w", err)
	}
	elem, err := d.findPage().ElementFromObject(obj)
	if err != nil {
		return nil, nil, fmt.Errorf("JS textRegex: element from object failed: %w", err)
	}
	if !d.matchesStateFilters(elem, sel) {
		return nil, nil, fmt.Errorf("JS textRegex found element but state filters don't match")
	}
	info := d.elementInfo(elem)
	return elem, info, nil
}

// queryAXTree lists the accessibility nodes of the body with this name and
// role; an empty one matches any.
func (d *Driver) queryAXTree(name, role string) ([]*proto.AccessibilityAXNode, error) {
	if d.frame != nil { // maestro-d: frame_find.go
		return d.queryFrameAXTree(name, role)
	}
	body, err := d.withTime(d.findPage(), 2*time.Second).Element("body")
	if err != nil {
		return nil, fmt.Errorf("failed to get body: %w", err)
	}
	result, err := proto.AccessibilityQueryAXTree{ObjectID: body.Object.ObjectID, AccessibleName: name, Role: role}.Call(d.findPage())
	if err != nil {
		return nil, fmt.Errorf("AX tree query failed: %w", err)
	}
	return result.Nodes, nil
}

// findByAXTree queries the accessibility tree via CDP for elements matching text and role.
func (d *Driver) findByAXTree(text, role string, sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	nodes, err := d.queryAXTree(text, role)
	if err != nil {
		return nil, nil, err
	}

	if len(nodes) == 0 {
		return nil, nil, fmt.Errorf("no AX nodes found for text '%s' role '%s'", text, role)
	}

	// Try each AX node until we find a visible one that matches state filters
	for _, node := range nodes {
		if node.BackendDOMNodeID == 0 {
			continue
		}

		elem, err := d.axNodeToElement(node)
		if err != nil {
			continue
		}

		// Skip non-renderable metadata tags. <title>, <script type="application/ld+json">,
		// etc. expose accessible names via the AX tree (some SPAs put the route
		// label into document.title), and Rod's Visible() check below doesn't
		// reliably reject them. Filter at the source so the cascade falls
		// through to a real visible element when the AX tree's first hit is
		// off-screen metadata.
		if isNonRenderableTag(elem) {
			continue
		}

		visible, err := elem.Visible()
		if err != nil {
			log.Printf("[browser] findByAXTree: Visible() check failed: %v", err)
			continue
		}
		if !visible {
			continue
		}

		if !d.matchesStateFiltersFromAXNode(node, sel) {
			continue
		}

		info := d.elementInfo(elem)
		return elem, info, nil
	}

	return nil, nil, fmt.Errorf("no visible AX node found for text '%s' role '%s'", text, role)
}

// isNonRenderableTag returns true for elements that never paint anything
// visible (head metadata, inert containers). Used by finders to skip past
// elements whose accessible name happens to match the query but which the
// user couldn't possibly interact with.
func isNonRenderableTag(elem *rod.Element) bool {
	res, err := elem.Eval(`() => this.tagName`)
	if err != nil || res == nil {
		return false
	}
	switch res.Value.Str() {
	case "TITLE", "SCRIPT", "STYLE", "META", "LINK", "BASE", "HEAD", "NOSCRIPT", "TEMPLATE":
		return true
	}
	return false
}

// findBySearch uses Rod's page.Search() which handles Shadow DOM via DOMPerformSearch.
//
// Reject non-tappable text containers: CDP DOM.performSearch matches against
// the serialized HTML of every node, including the source text of <script>
// and <style> blocks and the srcdoc attribute of <iframe>. For a page whose
// JS source happens to contain "Close" (a button label coincidentally also
// found in the source code), the <script> element itself is returned — it's
// never visible, never tappable, and any subsequent click translates to
// nonsense coordinates that the hit-target verifier then reports as occluded
// by whatever real content sits at the page origin. Same shape for <style>,
// <template>, and other inert text containers; same shape for <iframe> when
// its srcdoc contains the search text. Falling through here lets the cascade
// reach the JS findByText path, which walks _collectRoots() into the iframe
// document and shadow DOM and returns the actual visible match. (Issues
// #71/#72 acting layer.)
func (d *Driver) findBySearch(text string, sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	p := d.withTime(d.findPage(), 2*time.Second)
	res, err := p.Search(text)
	if err != nil {
		return nil, nil, fmt.Errorf("search failed: %w", err)
	}
	defer res.Release()

	if res.First == nil {
		return nil, nil, fmt.Errorf("search result empty for text '%s'", text)
	}

	elem := res.First
	if tag, _ := elem.Eval(`() => this.tagName`); tag != nil {
		switch tag.Value.Str() {
		case "IFRAME", "FRAME":
			return nil, nil, fmt.Errorf("search returned iframe element (likely srcdoc text match) — falling through to JS findByText")
		case "SCRIPT", "STYLE", "TEMPLATE", "NOSCRIPT", "TITLE", "META", "LINK", "HEAD":
			return nil, nil, fmt.Errorf("search returned non-tappable %s element (text matched in source/inert content) — falling through to JS findByText", strings.ToLower(tag.Value.Str()))
		}
	}
	if !d.matchesStateFilters(elem, sel) {
		return nil, nil, fmt.Errorf("search found element but state filters don't match")
	}

	info := d.elementInfo(elem)
	return elem, info, nil
}

// findByJS uses the injected JS helper as a last resort.
func (d *Driver) findByJS(text string, sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	obj, err := d.evalRetry(rod.Eval(`(text) => window.__maestro.findByText(text)`, text).ByObject())
	if err != nil {
		return nil, nil, fmt.Errorf("JS findByText failed: %w", err)
	}

	elem, err := d.findPage().ElementFromObject(obj)
	if err != nil {
		return nil, nil, fmt.Errorf("JS findByText: failed to get element from object: %w", err)
	}

	if !d.matchesStateFilters(elem, sel) {
		return nil, nil, fmt.Errorf("JS found element but state filters don't match")
	}

	info := d.elementInfo(elem)
	return elem, info, nil
}

// findByCSSAcrossFrames runs a CSS selector across the top document and every
// reachable same-origin iframe. Used as a fallback when Rod's top-frame query
// misses (e.g. Flutter Web rendered inside an iframe — see issue #65).
func (d *Driver) findByCSSAcrossFrames(css string, sel flow.Selector, desc string) (*rod.Element, *core.ElementInfo, error) {
	obj, err := d.evalRetry(rod.Eval(`(s) => window.__maestro.findByCSSAcrossFrames(s)`, css).ByObject())
	if err != nil {
		return nil, nil, fmt.Errorf("%s not found across frames: %w", desc, err)
	}
	elem, err := d.findPage().ElementFromObject(obj)
	if err != nil {
		return nil, nil, fmt.Errorf("%s: element from object failed: %w", desc, err)
	}
	if !d.matchesStateFilters(elem, sel) {
		return nil, nil, fmt.Errorf("%s found across frames but state filters don't match", desc)
	}
	info := d.elementInfo(elem)
	return elem, info, nil
}

// findByTextAtAcrossRoots returns the Nth (0-based) text match across every
// same-origin root reachable from the top frame — top doc, same-origin
// iframe documents, and open shadow roots. This is the index-aware sibling
// of findByCSSAcrossFrames and the cross-root sibling of findByText's
// AX-tree cascade. AX-tree queries root at the top-frame body and can't
// enumerate iframe / shadow-DOM matches, so combining `text` + `nth` used
// to silently fall back to the closest in-range top-frame element (issue
// #72). Routing index-bearing text selectors through this path makes the
// match list deterministic and surfaces a clear out-of-range error.
func (d *Driver) findByTextAtAcrossRoots(text string, nth int, sel flow.Selector) (*rod.Element, *core.ElementInfo, error) {
	// Two-stage call: count first (by value), then fetch element only when
	// the index is in range. Avoids rod.Eval(...).ByObject() ever resolving
	// against a JS null, which can stall the eval pipe (no remote objectId
	// to track).
	countRes, err := d.evalRetry(rod.Eval(`(t, n) => window.__maestro.findByTextAt_count(t, n)`, text, nth))
	if err != nil {
		return nil, nil, fmt.Errorf("text '%s' index %d: %w", text, nth, err)
	}
	count := 0
	if countRes != nil {
		count = countRes.Value.Int()
	}
	if nth >= count {
		return nil, nil, fmt.Errorf("text '%s' index %d: only %d match(es) found across same-origin roots", text, nth, count)
	}
	res, err := d.evalRetry(rod.Eval(`() => window.__maestro.findByTextAt_get()`).ByObject())
	if err != nil {
		return nil, nil, fmt.Errorf("text '%s' index %d: %w", text, nth, err)
	}
	elem, err := d.findPage().ElementFromObject(res)
	if err != nil {
		return nil, nil, fmt.Errorf("text '%s' index %d: element from object failed: %w", text, nth, err)
	}
	if !d.matchesStateFilters(elem, sel) {
		return nil, nil, fmt.Errorf("text '%s' index %d found but state filters don't match", text, nth)
	}
	info := d.elementInfo(elem)
	return elem, info, nil
}

// axNodeToElement converts an AX tree node to a Rod Element.
// Walks up text-node hits to their parent Element so callers always get an
// interactable handle (Rod's Click() does not work on Node-but-not-Element
// handles, and the AX tree's BackendDOMNodeID can legitimately point at a
// #text node when the accessible name comes from a single text child).
func (d *Driver) axNodeToElement(node *proto.AccessibilityAXNode) (*rod.Element, error) {
	resolve := &proto.DOMResolveNode{
		BackendNodeID: node.BackendDOMNodeID,
	}
	remote, err := resolve.Call(d.findPage())
	if err != nil {
		return nil, fmt.Errorf("failed to resolve node: %w", err)
	}

	elem, err := d.findPage().ElementFromObject(remote.Object)
	if err != nil {
		return nil, fmt.Errorf("failed to get element from object: %w", err)
	}

	// If the resolved handle is a text node (or other non-Element), walk up
	// to the nearest ancestor Element. nodeType 1 === Element. Rod's
	// elem.Parent() returns the parent in the DOM tree which, for a text
	// node, is the element whose accessible name was just derived from it.
	if nt, err := elem.Eval(`() => this && this.nodeType`); err == nil && nt != nil && nt.Value.Int() != 1 {
		if pelem, err := elem.Parent(); err == nil && pelem != nil {
			return pelem, nil
		}
	}

	return elem, nil
}

// matchesStateFilters checks if a Rod element matches the selector's state filters.
func (d *Driver) matchesStateFilters(elem *rod.Element, sel flow.Selector) bool {
	if sel.Enabled != nil {
		disabled, err := elem.Attribute("disabled")
		if err != nil {
			log.Printf("[browser] matchesStateFilters: Attribute(disabled) failed: %v", err)
		}
		isEnabled := disabled == nil
		if isEnabled != *sel.Enabled {
			return false
		}
	}
	if sel.Checked != nil {
		checked, err := elem.Property("checked")
		if err == nil {
			isChecked := checked.Bool()
			if isChecked != *sel.Checked {
				return false
			}
		}
	}
	if sel.Focused != nil {
		// Check if element is focused using Evaluate
		isFocused, err := elem.Eval(`() => document.activeElement === this`)
		if err == nil {
			if isFocused.Value.Bool() != *sel.Focused {
				return false
			}
		}
	}
	if sel.Selected != nil {
		selected, err := elem.Property("selected")
		if err == nil {
			isSelected := selected.Bool()
			if isSelected != *sel.Selected {
				return false
			}
		}
	}
	return true
}

// matchesStateFiltersFromAXNode checks state filters using AX node properties.
func (d *Driver) matchesStateFiltersFromAXNode(node *proto.AccessibilityAXNode, sel flow.Selector) bool {
	props := make(map[string]*proto.AccessibilityAXValue)
	for _, p := range node.Properties {
		props[string(p.Name)] = p.Value
	}

	if sel.Enabled != nil {
		if v, ok := props["disabled"]; ok {
			isDisabled := v.Value.Bool()
			if (*sel.Enabled) == isDisabled {
				return false
			}
		}
	}
	if sel.Checked != nil {
		if v, ok := props["checked"]; ok {
			isChecked := v.Value.Str() == "true"
			if *sel.Checked != isChecked {
				return false
			}
		}
	}
	if sel.Focused != nil {
		if v, ok := props["focused"]; ok {
			isFocused := v.Value.Bool()
			if *sel.Focused != isFocused {
				return false
			}
		}
	}
	if sel.Selected != nil {
		if v, ok := props["selected"]; ok {
			isSelected := v.Value.Bool()
			if *sel.Selected != isSelected {
				return false
			}
		}
	}
	return true
}

// elementInfo builds an ElementInfo from a Rod Element.
func (d *Driver) elementInfo(elem *rod.Element) *core.ElementInfo {
	info := &core.ElementInfo{
		Visible: true,
		Enabled: true,
	}

	if text, err := elem.Text(); err == nil {
		info.Text = text
	}

	if d.frame != nil { // maestro-d
		if box, err := d.pageBox(elem); err == nil {
			info.Bounds = box.bounds()
		}
	} else if shape, err := elem.Shape(); err == nil && shape != nil && len(shape.Quads) > 0 {
		box := shape.Box()
		info.Bounds = core.Bounds{
			X:      int(box.X),
			Y:      int(box.Y),
			Width:  int(box.Width),
			Height: int(box.Height),
		}
	}

	// Route visibility through __maestro._isElementVisible rather than Rod's
	// own check. Rod's elem.Visible() does intrinsic-only checks (display,
	// computed style, getBoundingClientRect) that report iframe-clipped
	// elements as visible. The shared helper additionally intersects against
	// each ancestor iframe's content viewport, which is what scrollUntilVisible
	// and waitForVisible need to correctly identify scrolled-out targets.
	if v, err := elem.Eval(`(root) => window.__maestro._isElementVisible(this, root)`, d.frameRoot()); err == nil {
		info.Visible = v.Value.Bool()
	}

	// Skip attribute lookups for text nodes
	tagName, err := elem.Eval(`() => this.tagName`)
	if err == nil && tagName.Value.Str() != "" {
		info.Class = tagName.Value.Str()

		disabled, err := elem.Property("disabled")
		if err == nil && disabled.Bool() {
			info.Enabled = false
		}

		if checked, err := elem.Property("checked"); err == nil {
			info.Checked = checked.Bool()
		}

		if ariaLabel, err := elem.Attribute("aria-label"); err == nil && ariaLabel != nil {
			info.AccessibilityLabel = *ariaLabel
		}
	}

	return info
}

// calculateTimeout returns the appropriate timeout duration.
func (d *Driver) calculateTimeout(optional bool, stepTimeoutMs int) time.Duration {
	if stepTimeoutMs > 0 {
		return time.Duration(stepTimeoutMs) * time.Millisecond
	}
	if optional {
		return time.Duration(optionalFindTimeoutMs) * time.Millisecond
	}
	return time.Duration(d.findTimeoutMs) * time.Millisecond
}

// cssEscape escapes a string for use in a CSS selector.
func cssEscape(s string) string {
	var b strings.Builder
	for _, c := range s {
		switch {
		case (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_':
			b.WriteRune(c)
		default:
			b.WriteRune('\\')
			b.WriteRune(c)
		}
	}
	return b.String()
}

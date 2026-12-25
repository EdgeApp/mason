package uiautomator2

// maestro-d: choosing the match of a selector in a source that may hold a web
// page. A native match always goes before the page's.

import (
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// errSourceUnparsed is a source that arrived and cannot be read.
var errSourceUnparsed = errors.New("failed to parse page source")

// checkWhole is an error for a source that is cut off or broken part-way.
// ParsePageSource gives the elements before the break.
func checkWhole(source string) error {
	for dec := xml.NewDecoder(strings.NewReader(source)); ; {
		if _, err := dec.Token(); err == io.EOF {
			return nil
		} else if err != nil {
			return fmt.Errorf("%w: %w", errSourceUnparsed, err)
		}
	}
}

// matchSource finds sel's match in a page source.
func (d *Driver) matchSource(source string, sel flow.Selector) (*core.ElementInfo, error) {
	elements, err := ParsePageSource(source)
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errSourceUnparsed, err)
	}
	// The source holds elements of the whole accessibility tree, not only
	// those on screen.
	if w, h, err := d.screenSize(); err == nil {
		elements = FilterOutOfBounds(elements, w, h)
	}
	if sel.HasRelativeSelector() {
		_, info, err := d.findElementRelativeWithElements(sel, elements)
		return info, err
	}
	candidates := FilterBySelector(elements, sel)
	if len(candidates) == 0 {
		return nil, errNoPageMatch
	}
	return matchInfo(selectMatch(candidates, sel, false)), nil
}

// matchInfo describes a match found in a page source. Its box is that of the
// clickable element to tap, which for React Native text is a parent.
func matchInfo(match *ParsedElement) *core.ElementInfo {
	return &core.ElementInfo{
		Text:               match.Text,
		AccessibilityLabel: match.ContentDesc,
		Bounds:             GetClickableElement(match).Bounds,
		Enabled:            match.Enabled,
		Visible:            match.Displayed,
		InWebPage:          match.WebPage,
		PageNo:             match.PageNo,
		Cut:                match.Cut,
	}
}

// selectMatch chooses among candidates. Native ones go before the page's,
// clickable or not: with an index they are counted first, and without one the
// page's are chosen from only when there is no native one. nearest is for a
// directional selector, whose candidates come sorted by distance and are
// chosen from together. Among the page's, one with exactly the selector's id
// goes before one that only contains it, except with an index.
func selectMatch(candidates []*ParsedElement, sel flow.Selector, nearest bool) *ParsedElement {
	native, page := splitPage(candidates)
	if sel.Index != "" {
		return SelectByIndex(append(SortClickableFirst(native), SortClickableFirst(page)...), sel.Index)
	}
	page = exactIDFirst(page, sel.ID)
	if nearest {
		exact := sel.ID != "" && len(page) > 0 && page[0].ResourceID == sel.ID
		kept := slices.DeleteFunc(slices.Clone(candidates), func(e *ParsedElement) bool {
			return e.WebPage && exact && e.ResourceID != sel.ID
		})
		return SortClickableFirst(kept)[0]
	}
	if len(native) > 0 {
		page = native
	}
	return SelectByIndex(SortClickableFirst(page), "")
}

// splitPage separates the native elements from a web page's.
func splitPage(elements []*ParsedElement) (native, page []*ParsedElement) {
	for _, e := range elements {
		if e.WebPage {
			page = append(page, e)
		} else {
			native = append(native, e)
		}
	}
	return native, page
}

// exactIDFirst keeps only the elements whose id is exactly id when there are
// any, as the native queries try the exact id before a part of it.
func exactIDFirst(elements []*ParsedElement, id string) []*ParsedElement {
	if id == "" {
		return elements
	}
	var exact []*ParsedElement
	for _, e := range elements {
		if e.ResourceID == id {
			exact = append(exact, e)
		}
	}
	if len(exact) == 0 {
		return elements
	}
	return exact
}

// anchorsFor lists the elements a relative selector's plain anchor may be, in
// the order to try them: the native ones, then the page's.
func anchorsFor(elements []*ParsedElement, anchor flow.Selector) []*ParsedElement {
	native, page := splitPage(FilterBySelector(elements, anchor))
	return append(native, exactIDFirst(page, anchor.ID)...)
}

// holdersOf keeps the candidates that contain an anchor. A native view lies
// around or over the whole page, so when the anchor is in the page it is no
// match of its own: the page's containers go first.
func holdersOf(candidates []*ParsedElement, anchor *ParsedElement) []*ParsedElement {
	holders := FilterContainsChild(candidates, anchor)
	if _, page := splitPage(holders); anchor.WebPage && len(page) > 0 {
		return page
	}
	return holders
}

// holdersOfAll keeps the candidates that contain a match of every selector in
// descendants. As for holdersOf, a native one that holds them only with the
// page's help goes after the page's own containers.
func holdersOfAll(candidates, elements []*ParsedElement, descendants []*flow.Selector) []*ParsedElement {
	holders := FilterContainsDescendants(candidates, elements, descendants)
	if _, page := splitPage(holders); len(page) == 0 {
		return holders
	}
	native, _ := splitPage(elements)
	matches := descendantMatches(native, descendants)
	return slices.DeleteFunc(holders, func(e *ParsedElement) bool {
		return !e.WebPage && !containsAllDescendants(e, matches)
	})
}

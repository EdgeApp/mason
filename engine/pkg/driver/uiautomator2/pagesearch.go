package uiautomator2

// maestro-d: searching a screen that may show a web page. A page is searched
// only after the native queries missed, and a page that could not be read
// never lets a step conclude that something is not there.

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/devicelab-dev/maestro-runner/pkg/uiautomator2"
)

const (
	// minSearchInterval is the least time between two looks for a web view,
	// and between two look-ups of a page that could not be read.
	minSearchInterval = 500 * time.Millisecond
	// filledPause is how long a wait leaves the source alone once it showed
	// no empty page view, or one of an app with no DevTools socket: the native
	// queries cover all that can be found on that screen.
	filledPause = 3 * time.Second
	// searchGrace is how long after the step's deadline a search begun
	// before it may go on.
	searchGrace = 2 * time.Second
)

const (
	anyWebView    = `new UiSelector().className("` + webViewClass + `")`
	anyCompositor = `new UiSelector().resourceIdMatches(".*` + compositorID + `")`
	// anyPageView finds either in one request.
	anyPageView = anyWebView + `.instance(0);` + anyCompositor + `.instance(0)`
)

var errNoPageMatch = errors.New("no elements match selector")

// notGoneError is a poll that found nothing and cannot say that it is gone.
type notGoneError struct {
	reason error
	paced  bool // the screen was not even asked: the last search is too recent
}

func (e *notGoneError) Error() string { return e.reason.Error() }
func (e *notGoneError) Unwrap() error { return e.reason }

// isGone reports whether a poll's error says that the element is not there.
func isGone(err error) bool {
	return err != nil && !errors.As(err, new(*notGoneError)) && !errors.As(err, new(*pageUnreadError))
}

// isPaced reports whether a poll did not ask the screen again.
func isPaced(err error) bool {
	var held *notGoneError
	return errors.As(err, &held) && held.paced
}

// isNoSuchElement reports whether the server answered that nothing matches.
// Any other error of a query says nothing about the screen.
func isNoSuchElement(err error) bool {
	msg := strings.ToLower(err.Error())
	if strings.HasPrefix(msg, "send request") || strings.HasPrefix(msg, "server error") {
		return false
	}
	return strings.Contains(msg, "no such element") || strings.Contains(msg, "not found") ||
		strings.Contains(msg, "could not be located")
}

// unreadPage is the page-unread error in err, or nil.
func unreadPage(err error) error {
	var unread *pageUnreadError
	if errors.As(err, &unread) {
		return unread
	}
	return nil
}

// needsSource reports whether only the source can answer sel: its match takes
// positions, bounds, or all matches to pick the Nth from.
func needsSource(sel flow.Selector) bool {
	return sel.HasRelativeSelector() || sel.Width > 0 || sel.Height > 0 || sel.HasNonZeroIndex()
}

// searchScreen reads the screen once and finds sel in it, web pages included.
// notVisible is for a check that something is gone: an outcome kept from an
// earlier look does not decide that, nor does a source that cannot be read,
// unless native queries were made for sel and cover the screen.
func (d *Driver) searchScreen(sel flow.Selector, notVisible bool) (*core.ElementInfo, error) {
	d.pageReadTook = 0
	source, err := d.pageSource()
	if err != nil {
		err = fmt.Errorf("failed to get page source: %w", err)
	} else {
		var info *core.ElementInfo
		if info, _, err = d.searchSource(source, sel, notVisible, notVisible); !errors.Is(err, errSourceUnparsed) {
			return info, err
		}
	}
	if notVisible && (needsSource(sel) || (d.webPages != nil && !d.isCoveredNatively())) {
		return nil, &notGoneError{reason: err}
	}
	return nil, err
}

// searchSource is searchScreen in a source that has been read. decides is
// for a search whose miss a step ends with: it looks a page up again when the
// outcome it would go by is a while old.
func (d *Driver) searchSource(source string, sel flow.Selector, notVisible, decides bool) (*core.ElementInfo, screenRead, error) {
	screen := d.withPages(source, false)
	info, err := d.matchSource(screen.source, sel)
	if err != nil && screen.kept &&
		((notVisible && screen.unread == nil) || (decides && d.webPages.missAge() >= minSearchInterval)) {
		// The page may have come up, or answer again, since.
		if screen = d.withPages(source, true); len(screen.pages) > 0 {
			info, err = d.matchSource(screen.source, sel)
		}
	}
	switch {
	case err != nil && screen.cancelled != nil:
		return nil, screen, &notGoneError{reason: screen.cancelled}
	case err != nil && screen.unread != nil:
		return nil, screen, screen.unread
	case err != nil && notVisible:
		if broken := checkWhole(source); broken != nil {
			err = broken
		}
	}
	return info, screen, err
}

// webViewOnScreen reports whether UiAutomator shows a web page's view. It is
// one request, whose answer is an empty list when there is none.
func (d *Driver) webViewOnScreen() (bool, error) {
	found, err := d.client.FindElements(uiautomator2.StrategyUIAutomator, anyPageView)
	if err != nil && isNoSuchElement(err) {
		return false, nil
	}
	return len(found) > 0, err
}

func (d *Driver) shows(selector string) (bool, error) {
	_, err := d.client.FindElement(uiautomator2.StrategyUIAutomator, selector)
	if err != nil && isNoSuchElement(err) {
		return false, nil
	}
	return err == nil, err
}

// webViewsFilled reports, without a page source, that every web view on
// screen has native children, or that there is none. The first three are
// asked; a fourth counts as one that may be empty.
func (d *Driver) webViewsFilled() (bool, error) {
	for n := 0; ; n++ {
		view := fmt.Sprintf("%s.instance(%d)", anyWebView, n)
		if shown, err := d.shows(view); err != nil {
			return false, err
		} else if !shown {
			break
		}
		if n == maxPageViews {
			return false, nil
		}
		if filled, err := d.shows(view + ".childSelector(new UiSelector().index(0))"); err != nil || !filled {
			return false, err
		}
	}
	if shown, err := d.shows(anyCompositor); err != nil || !shown {
		return err == nil, err
	}
	return d.shows(anyCompositor + ".childSelector(" + anyWebView + ")")
}

// isCoveredNatively reports that the native queries' miss is the answer for
// the whole screen. A server that does not answer can say no such thing.
func (d *Driver) isCoveredNatively() bool {
	filled, err := d.webViewsFilled()
	return err == nil && filled
}

// pageSearch paces the searches for a web page's elements beside a step's
// native polls, which most screens need alone. One step has one.
type pageSearch struct {
	d          *Driver
	deadline   time.Time // the step's, or of one of its finds
	notVisible bool      // the step waits for something to be gone
	// scrolling is for the short finds between a step's scrolls. Each reads the
	// screen once, however long that took before: the next scroll may take the
	// element away. An id is not looked for in the source where the native
	// queries cover all of it.
	scrolling bool

	began      time.Time     // when the find began
	looked     time.Time     // when it was last asked for a web view
	lookTook   time.Duration // how long that took
	seen       bool          // there was one, or the source has shown one since
	next       time.Time     // when the next look may start
	pauseUntil time.Time
	sourceAt   time.Time // when a search last had its source
	filled     bool      // that source showed no empty page view
	coveredAt  time.Time // when the native queries were last seen to cover the screen
	reason     error     // why the last search could not say
}

func (d *Driver) newPageSearch(deadline time.Time, notVisible bool) *pageSearch {
	return &pageSearch{d: d, deadline: deadline, notVisible: notVisible, began: time.Now()}
}

// begin starts the next find of a step that makes several.
func (s *pageSearch) begin(deadline time.Time) { s.began, s.deadline = time.Now(), deadline }

// holds reports whether it is too early for another look, or no use. The poll
// at the end of a check that something is gone always looks.
func (s *pageSearch) holds(now time.Time, sel flow.Selector) bool {
	if s.notVisible {
		return now.Before(s.next) && now.Before(s.deadline)
	}
	if s.scrolling {
		// One read of the source a find is enough, and one look where there
		// was no web view. A text needs no look there: its find ends with a
		// read of the source.
		isFirst := !s.looked.After(s.began)
		if s.sourceAt.After(s.began) || s.coveredAt.After(s.began) || (!s.looked.IsZero() && !s.seen && (sel.Text != "" || !isFirst)) {
			return true
		}
		if isFirst {
			// The page of an app with no DevTools socket stays out of reach. A
			// filled view may be an empty one after the scroll: search asks.
			return sel.Text == "" && !s.filled && now.Before(s.pauseUntil)
		}
	}
	return now.Before(s.next) || now.Before(s.pauseUntil) || (!s.looked.IsZero() && now.Add(s.lookTook).After(s.deadline))
}

// find looks for a web view and, only when there is one, searches the screen
// for sel. It runs after a native miss, and answers a miss of its own when the
// last look or search was too short a time ago.
func (s *pageSearch) find(sel flow.Selector) (*core.ElementInfo, error) {
	if s.d.webPages == nil || (sel.Text == "" && sel.ID == "") {
		return nil, errNoPageMatch
	}
	started := time.Now()
	if s.holds(started, sel) {
		reason := s.reason
		if reason == nil {
			reason = errors.New("the screen was not searched again yet")
		}
		return nil, &notGoneError{reason: reason, paced: true}
	}
	info, err := s.search(sel)
	s.note(err)
	ended := time.Now()
	s.next = ended.Add(max(ended.Sub(started), minSearchInterval))
	return info, err
}

// note keeps why a search could not say.
func (s *pageSearch) note(err error) {
	s.reason = nil
	if err != nil && !isGone(err) {
		s.reason = err
	}
}

func (s *pageSearch) search(sel flow.Selector) (*core.ElementInfo, error) {
	s.looked = time.Now()
	seen, err := s.d.webViewOnScreen()
	s.lookTook, s.seen = time.Since(s.looked), seen
	if err != nil {
		return nil, &notGoneError{reason: fmt.Errorf("the screen could not be searched for a web page: %w", err)}
	}
	if !seen {
		return nil, errNoPageMatch
	}
	if s.scrolling && s.filled && sel.Text == "" && s.d.isCoveredNatively() {
		s.coveredAt = time.Now()
		return nil, errNoPageMatch
	}
	return s.read(sel, s.notVisible)
}

// read searches the screen's source, asked for once.
func (s *pageSearch) read(sel flow.Selector, decides bool) (*core.ElementInfo, error) {
	d := s.d
	ctx, cancel := context.WithDeadline(d.parentContext(), s.deadline.Add(searchGrace))
	defer cancel()
	source, err := d.client.SourceOnce(ctx)
	if err == nil {
		var info *core.ElementInfo
		if info, _, err = s.match(source, sel, decides); !errors.Is(err, errSourceUnparsed) {
			return info, err
		}
	}
	if d.parentContext().Err() == nil && s.notVisible && d.isCoveredNatively() {
		return nil, errNoPageMatch
	}
	return nil, &notGoneError{reason: fmt.Errorf("the screen's source could not be read: %w", err)}
}

func (s *pageSearch) match(source string, sel flow.Selector, decides bool) (*core.ElementInfo, screenRead, error) {
	s.sourceAt = time.Now()
	info, screen, err := s.d.searchSource(source, sel, s.notVisible, decides)
	s.filled, s.pauseUntil = screen.views == 0, time.Time{}
	if s.filled || screen.noSocket {
		s.pauseUntil = time.Now().Add(filledPause)
	}
	return info, screen, err
}

// last is a visible find's search at its deadline, whatever the pauses say. A
// text is looked for in the source in any case: it also has what the native
// queries miss, such as a hint. An id is only when there was a web view.
func (s *pageSearch) last(sel flow.Selector) (*core.ElementInfo, error) {
	isRead := s.sourceAt.After(s.deadline) || (s.scrolling && s.sourceAt.After(s.began))
	isWanted := sel.Text != "" || (sel.ID != "" && s.seen && !s.scrolling)
	if isRead || !isWanted {
		if s.reason != nil {
			return nil, s.reason
		}
		return nil, errNoPageMatch
	}
	var info *core.ElementInfo
	var err error
	if sel.Text == "" {
		info, err = s.read(sel, true)
	} else {
		s.d.pageReadTook = 0
		var source string
		if source, err = s.d.pageSource(); err != nil {
			err = fmt.Errorf("failed to get page source: %w", err)
		} else {
			var screen screenRead
			info, screen, err = s.match(source, sel, true)
			s.seen = screen.views > 0
		}
	}
	s.note(err)
	return info, err
}

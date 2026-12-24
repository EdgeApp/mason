package uiautomator2

// maestro-d: the web page on screen, in Chrome or in an app's WebView, over
// the device's DevTools sockets. A page is only ever read or run in: no tab
// is closed, activated or opened.

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/device"
	"github.com/devicelab-dev/maestro-runner/pkg/logger"
	"github.com/go-rod/rod/lib/cdp"
)

const (
	// pageLookUpLimit bounds one look-up of the page on screen, shell calls
	// included.
	pageLookUpLimit = 2 * time.Second
	// pageAnswerLimit bounds the wait for one answer of a socket or a page.
	pageAnswerLimit = time.Second
	// minTabWait is the least time a tab after the first is worth asking in.
	// With less left, the tab waits for the next look-up.
	minTabWait = 250 * time.Millisecond
	// maxTabsAsked is how many tabs one look-up asks whether they are visible.
	maxTabsAsked = 8
	// webSocketKey replaces go-rod's default, which is not the 16 bytes in
	// base64 that RFC 6455 asks for.
	webSocketKey = "bWFlc3Ryby1kLXBhZ2VzIQ=="
	// maxDevToolsJSON bounds the answer of a DevTools HTTP endpoint, and
	// maxPageMessage one message of a page.
	maxDevToolsJSON = 8 << 20
	maxPageMessage  = 64 << 20
)

// devToolsSocketsCommand lists the device's processes and its DevTools
// sockets. grep fails when there is no socket, which is an answer too.
const devToolsSocketsCommand = "ps -A -o PID,NAME; grep _devtools_remote /proc/net/unix; true"

// noPageKind is why no page was found.
type noPageKind int

const (
	frontAppUnread noPageKind = iota // the app in front could not be read
	noSocket                         // the app has no DevTools socket
	socketSilent                     // its socket did not answer
	noneVisible                      // every page answered and none is visible
	someUnasked                      // none visible; some did not answer or were not asked
	noViewPage                       // no page belongs to the view
	pageSilent                       // the view's page did not answer
	pageTooLarge                     // the read ended at a limit
	elementUnread                    // an element made the read throw
	twoWindows                       // the browser shows several windows
)

// noPageError says why there is no page to use.
type noPageError struct {
	kind   noPageKind
	pkg    string      // the app in front
	socket string      // the silent socket
	pages  int         // how many pages the app lists
	tabs   bool        // the pages are a browser's tabs, asked one by one
	view   core.Bounds // the view that has no page of its own
	err    error       // what the device or the socket answered
}

func (e *noPageError) Unwrap() error { return e.err }

func (e *noPageError) Error() string {
	const enable = "an app must call WebView.setWebContentsDebuggingEnabled(true)"
	switch e.kind {
	case frontAppUnread:
		return fmt.Sprintf("the app in front could not be read: %v", e.err)
	case noSocket:
		return fmt.Sprintf("%s has no DevTools socket (%s)", e.pkg, enable)
	case socketSilent:
		if e.pkg == "" {
			return fmt.Sprintf("the DevTools socket %s did not answer: %v", e.socket, e.err)
		}
		// Whose the socket is, only its answer tells: it may be the socket
		// of a browser that Android froze in the background.
		return fmt.Sprintf("the DevTools socket %s did not answer (%v), and %s has none of its own (%s)",
			e.socket, e.err, e.pkg, enable)
	case noneVisible:
		return fmt.Sprintf("no page is visible among the %d of %s", e.pages, e.pkg)
	case noViewPage:
		return fmt.Sprintf("no page belongs to the view at [%d,%d][%d,%d] of %s",
			e.view.X, e.view.Y, e.view.X+e.view.Width, e.view.Y+e.view.Height, e.pkg)
	case pageSilent:
		return fmt.Sprintf("the page did not answer: %v", e.err)
	case pageTooLarge:
		return "the page is too large to read in full"
	case elementUnread:
		return fmt.Sprintf("an element of the page could not be read: %v", e.err)
	case twoWindows:
		return fmt.Sprintf("%s has more than one window on screen, and which page is in which is not known", e.pkg)
	default:
		return fmt.Sprintf("no page is visible among the %d of %s, and some did not answer or were not asked", e.pages, e.pkg)
	}
}

// webPages holds the driver's one DevTools connection: the forward to a
// socket and its sessions on the pages on screen, kept for the next call. A
// browser has one session, on its tab, and an app at most one per view.
type webPages struct {
	shell core.Shell
	open  func(ctx context.Context, socket string) (*device.SocketForward, error)

	mu       sync.Mutex
	pkg      string                // the app the sessions belong to
	forward  *device.SocketForward // set while there are sessions
	sessions []*webSession

	// lastTab is the last tab a look-up asked after the first of the list,
	// and lastTabAt its place, for the app lastTabPkg.
	lastTabPkg, lastTab string
	lastTabAt           int
	// shownTab is the tab of the app shownTabPkg that was on screen when it
	// was last asked.
	shownTabPkg, shownTab string

	// What the hierarchy's reads keep (webtree.go): the last outcome that
	// gave no page, with the package it was found for and until when it
	// holds, and the pages of the last read.
	miss      pagesRead
	missPkg   string
	missUntil time.Time
	lastRead  []viewRead
	limits    readLimits
}

// SetWebPages gives the driver the way to reach the device's DevTools sockets.
func (d *Driver) SetWebPages(open func(ctx context.Context, socket string) (*device.SocketForward, error)) {
	d.CloseWebPages()
	d.webPages = &webPages{shell: d.device, open: open, limits: defaultReadLimits}
}

// CloseWebPages ends the driver's DevTools connection and its forward.
func (d *Driver) CloseWebPages() {
	if d.webPages == nil {
		return
	}
	d.webPages.mu.Lock()
	defer d.webPages.mu.Unlock()
	d.webPages.drop()
}

// drop ends the kept sessions and their forward.
func (w *webPages) drop() {
	for _, s := range w.sessions {
		s.close()
	}
	if w.forward != nil {
		closeForward(w.forward)
	}
	w.sessions, w.forward, w.pkg = nil, nil, ""
}

func closeForward(f *device.SocketForward) {
	if err := f.Close(); err != nil {
		logger.Debug("failed to remove a DevTools forward: %v", err)
	}
}

// page returns a session on the page on screen, which has just answered, or
// a noPageError. It returns within pageLookUpLimit, or when ctx ends; an adb
// that hangs may hold the end of a forward a second longer.
func (w *webPages) page(ctx context.Context) (*webSession, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, pageLookUpLimit)
	defer cancel()

	pkg, err := w.frontApp(ctx)
	if err != nil {
		w.drop()
		return nil, &noPageError{kind: frontAppUnread, err: err}
	}
	found, err := w.pagesOf(ctx, pkg, nil)
	if err != nil {
		return nil, err
	}
	return found[0].session, found[0].orNil()
}

// viewPage is the page shown in a view, or why there is none.
type viewPage struct {
	session *webSession
	box     core.Bounds // where an app's WebView says it is, all of it
	miss    *noPageError
}

func (p viewPage) orNil() error {
	if p.miss == nil {
		return nil
	}
	return p.miss
}

// pagesOf finds the pages of pkg, the app in front: the one on screen when
// views is empty, else one for each view, at least one of which has a session.
// Kept sessions are used again when they still are the right ones.
func (w *webPages) pagesOf(ctx context.Context, pkg string, views []pageView) ([]viewPage, error) {
	if len(w.sessions) > 0 && w.pkg == pkg {
		if found := w.stillOnScreen(ctx, views); found != nil {
			return found, nil
		}
	}
	w.drop()
	return w.lookUp(ctx, pkg, views)
}

// shownPages is the pages on screen in pkg, the app in front: a browser's tab,
// or all of an app's visible WebViews, the maxPageViews largest at most.
func (w *webPages) shownPages(ctx context.Context, pkg string) ([]viewPage, error) {
	found, err := w.pagesOf(ctx, pkg, nil)
	if err != nil || found[0].session.tab {
		return found, err
	}
	targets, err := pageTargets(ctx, w.forward)
	if err != nil {
		return nil, err
	}
	shown, _ := visibleWebViews(targets)
	slices.SortStableFunc(shown, func(a, b *pageTarget) int {
		return b.box().Width*b.box().Height - a.box().Width*a.box().Height
	})
	shown = shown[:min(len(shown), maxPageViews)]
	found, any := w.openViews(ctx, w.forward, pkg, shown, nil)
	if !any {
		return nil, &noPageError{kind: someUnasked, pkg: pkg, pages: len(targets)}
	}
	return found, nil
}

// frontApp reads the package of the app in front.
func (w *webPages) frontApp(ctx context.Context) (string, error) {
	if w.shell == nil {
		return "", errors.New("the driver has no shell on the device")
	}
	out, err := core.ShellWithin(ctx, w.shell, core.ForegroundDumpsysCommand)
	if err != nil {
		return "", err
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	pkg := core.ForegroundPackageFromDumpsys(out)
	if pkg == "" {
		return "", errors.New("dumpsys names no resumed app")
	}
	return pkg, nil
}

// stillOnScreen is the kept sessions' pages when they are still the ones on
// screen, else nil: a browser's tab says so itself, and an app's WebViews are
// chosen again, as a larger one may have come up beside the old one.
func (w *webPages) stillOnScreen(ctx context.Context, views []pageView) []viewPage {
	if tab := w.sessions[0]; tab.tab {
		if visible, err := tab.visible(ctx); err != nil || !visible {
			return nil
		}
		return tabPages(tab, w.pkg, views)
	}
	targets, err := pageTargets(ctx, w.forward)
	if err != nil {
		return nil
	}
	picked, visible, _ := pickWebViews(targets, views)
	if visible == 0 {
		return nil
	}
	found, any := w.openViews(ctx, w.forward, w.pkg, picked, views)
	if !any {
		return nil
	}
	return found
}

// tabPages gives a browser's tab to the view that shows it: the browser's own
// page view when there is one, else the first, which is the largest. With the
// pages of several windows on screen no view gets it: DevTools does not say
// which window a tab is in, and a tap could land in the other one.
func tabPages(tab *webSession, pkg string, views []pageView) []viewPage {
	if len(views) == 0 {
		return []viewPage{{session: tab}}
	}
	at := max(slices.IndexFunc(views, func(v pageView) bool { return v.browser }), 0)
	found := make([]viewPage, len(views))
	windows := map[int]bool{}
	for i, v := range views {
		found[i].miss = &noPageError{kind: noViewPage, pkg: pkg, view: v.box}
		if v.browser {
			windows[v.holder] = true
		}
	}
	if len(windows) > 1 {
		for i := range found {
			found[i].miss.kind = twoWindows
		}
		return found
	}
	found[at] = viewPage{session: tab}
	return found
}

// openViews has a session that answers on each picked page, a kept one where
// there is one, and closes the kept ones that were not picked. any is whether
// there is one. A kept session that does not answer gives no page at all: the
// app is then looked up again.
func (w *webPages) openViews(ctx context.Context, forward *device.SocketForward, pkg string, picked []*pageTarget, views []pageView) (found []viewPage, any bool) {
	kept := w.sessions
	w.sessions = nil
	found = make([]viewPage, len(picked))
	for i, target := range picked {
		if target == nil {
			found[i].miss = &noPageError{kind: noViewPage, pkg: pkg, view: views[i].box}
			continue
		}
		found[i].box = target.box()
		if at := slices.IndexFunc(kept, func(s *webSession) bool { return s.id == target.ID }); at >= 0 {
			session := kept[at]
			kept = slices.Delete(kept, at, at+1)
			w.sessions = append(w.sessions, session)
			if _, err := session.visible(ctx); err != nil {
				w.sessions = append(w.sessions, kept...)
				return nil, false
			}
			found[i].session, any = session, true
			continue
		}
		session, _, err := askPage(ctx, forward, target.ID)
		if err != nil {
			found[i].miss = &noPageError{kind: someUnasked, pkg: pkg, pages: len(picked), err: err}
			continue
		}
		w.sessions = append(w.sessions, session)
		found[i].session, any = session, true
	}
	for _, s := range kept {
		s.close()
	}
	return found, any
}

// lookUp finds the pages on screen in pkg, the app in front, and keeps them
// (see pagesOf).
func (w *webPages) lookUp(ctx context.Context, pkg string, views []pageView) ([]viewPage, error) {
	out, err := core.ShellWithin(ctx, w.shell, devToolsSocketsCommand)
	if err != nil {
		return nil, &noPageError{kind: socketSilent, socket: "list", err: err}
	}
	own, unnamed := devToolsSockets(out, pkg)
	if len(views) > 0 && !slices.ContainsFunc(views, func(v pageView) bool { return v.browser }) {
		// An app's WebView has a socket named after its process. One without
		// a pid is a browser's, which may be frozen and would not answer.
		unnamed = nil
	}

	// answered is the outcome of the sockets that are the app's and listed
	// their pages; silent is the one of a socket that did not answer.
	var answered, silent *noPageError
	try := func(socket string, isOwn bool) []viewPage {
		forward, err := w.open(ctx, socket)
		if err == nil && !isOwn {
			var owner string
			if owner, err = androidPackage(ctx, forward); err == nil && owner != pkg {
				closeForward(forward)
				return nil
			}
		}
		var targets []pageTarget
		if err == nil {
			targets, err = pageTargets(ctx, forward)
		}
		if err != nil {
			if forward != nil {
				closeForward(forward)
			}
			if silent == nil {
				silent = &noPageError{kind: socketSilent, socket: socket, err: err}
				if !isOwn {
					silent.pkg = pkg
				}
			}
			return nil
		}
		found, miss := w.choose(ctx, forward, pkg, targets, views)
		if found == nil {
			closeForward(forward)
			if answered != nil {
				miss.pages += answered.pages
				miss.kind = max(miss.kind, answered.kind)
				miss.tabs = miss.tabs || answered.tabs
			}
			answered = miss
			return nil
		}
		w.pkg, w.forward = pkg, forward
		return found
	}

	for _, socket := range own {
		if found := try(socket, true); found != nil {
			return found, nil
		}
	}
	if silent != nil {
		return nil, silent
	}
	for _, socket := range unnamed {
		if found := try(socket, false); found != nil {
			return found, nil
		}
	}
	switch {
	case answered != nil:
		return nil, answered
	case silent != nil:
		return nil, silent
	}
	return nil, &noPageError{kind: noSocket, pkg: pkg}
}

// devToolsSockets reads devToolsSocketsCommand's output. own are the sockets
// whose name ends in the pid of one of pkg's processes. unnamed are those
// that carry no pid, such as a browser's chrome_devtools_remote: whose they
// are, only their own answer tells. Stetho's (stetho_<process>_devtools_remote,
// which some apps publish for their own debugging) are left out: they serve no
// web page, and one of an app Android froze would take a look-up's whole time.
func devToolsSockets(out, pkg string) (own, unnamed []string) {
	pids := map[string]bool{}
	seen := map[string]bool{}
	lines := bufio.NewScanner(strings.NewReader(out))
	lines.Buffer(nil, len(out)+1)
	for lines.Scan() {
		line := strings.TrimSpace(lines.Text())
		if at := strings.LastIndex(line, " @"); at >= 0 {
			name := line[at+2:]
			_, pid, found := strings.Cut(name, "_devtools_remote")
			if !found || seen[name] || strings.HasPrefix(name, "stetho_") {
				continue
			}
			seen[name] = true
			switch {
			case pid == "":
				unnamed = append(unnamed, name)
			case pids[strings.TrimPrefix(pid, "_")]:
				own = append(own, name)
			}
			continue
		}
		fields := strings.Fields(line)
		if len(fields) == 2 && (fields[1] == pkg || strings.HasPrefix(fields[1], pkg+":")) {
			pids[fields[0]] = true
		}
	}
	return own, unnamed
}

// pageTarget is a page of DevTools' target list.
type pageTarget struct {
	ID          string `json:"id"`
	Type        string `json:"type"`
	Description string `json:"description"`
}

// webViewBox is what an app's WebView says of itself in its description.
type webViewBox struct {
	Visible bool `json:"visible"`
	Width   int  `json:"width"`
	Height  int  `json:"height"`
	ScreenX int  `json:"screenX"`
	ScreenY int  `json:"screenY"`
}

// view reads the target's description; a browser's tab has none.
func (t pageTarget) view() (webViewBox, bool) {
	var box webViewBox
	if t.Description == "" || json.Unmarshal([]byte(t.Description), &box) != nil {
		return webViewBox{}, false
	}
	return box, true
}

// box is where the target's WebView is on the screen, with what is out of view.
func (t pageTarget) box() core.Bounds {
	view, _ := t.view()
	return core.Bounds{X: view.ScreenX, Y: view.ScreenY, Width: view.Width, Height: view.Height}
}

// visibleWebViews is the targets that are an app's WebViews on screen.
// described is false when no target is a WebView.
func visibleWebViews(targets []pageTarget) (shown []*pageTarget, described bool) {
	for i, t := range targets {
		box, ok := t.view()
		described = described || ok
		if box.Visible && box.Width*box.Height > 0 {
			shown = append(shown, &targets[i])
		}
	}
	return shown, described
}

// pickWebViews chooses among an app's WebViews by what they say of
// themselves. With no views it picks the visible one with the largest area.
// Otherwise it picks for each view the visible one that covers the most of it,
// at least half; one view and one visible WebView belong together. picked is
// nil where there is none. visible is how many are, and described is false
// when no target is a WebView.
func pickWebViews(targets []pageTarget, views []pageView) (picked []*pageTarget, visible int, described bool) {
	picked = make([]*pageTarget, max(len(views), 1))
	shown, described := visibleWebViews(targets)
	boxes := make([]core.Bounds, len(shown))
	for i, t := range shown {
		boxes[i] = t.box()
	}
	best := func(measure func(core.Bounds) int, least int) *pageTarget {
		at := -1
		for i, box := range boxes {
			if shown[i] != nil && measure(box) >= least {
				at, least = i, measure(box)+1
			}
		}
		if at < 0 {
			return nil
		}
		target := shown[at]
		shown[at] = nil
		return target
	}
	switch {
	case len(views) == 0:
		picked[0] = best(func(b core.Bounds) int { return b.Width * b.Height }, 1)
	case len(views) == 1 && len(boxes) == 1:
		picked[0] = shown[0]
	default:
		for i, v := range views {
			picked[i] = best(func(b core.Bounds) int { return overlap(b, v.box) }, (v.box.Width*v.box.Height+1)/2)
		}
	}
	return picked, len(boxes), described
}

// overlap is the area two boxes share.
func overlap(a, b core.Bounds) int {
	w := min(a.X+a.Width, b.X+b.Width) - max(a.X, b.X)
	h := min(a.Y+a.Height, b.Y+b.Height) - max(a.Y, b.Y)
	return max(w, 0) * max(h, 0)
}

// choose returns the pages on screen among targets (see pagesOf), or why
// there is none.
func (w *webPages) choose(ctx context.Context, forward *device.SocketForward, pkg string, targets []pageTarget, views []pageView) ([]viewPage, *noPageError) {
	miss := &noPageError{kind: noneVisible, pkg: pkg, pages: len(targets)}
	picked, visible, described := pickWebViews(targets, views)
	if !described {
		tab, miss := w.chooseTab(ctx, forward, targets, miss)
		if tab == nil {
			return nil, miss
		}
		w.sessions = []*webSession{tab}
		return tabPages(tab, pkg, views), nil
	}
	if visible == 0 {
		return nil, miss
	}
	found, any := w.openViews(ctx, forward, pkg, picked, views)
	if !any {
		found[0].miss.pages = len(targets)
		return nil, found[0].miss
	}
	return found, nil
}

// chooseTab asks a browser's tabs, most recently focused first, whether they
// are visible, and returns a session on the first that is. It asks the first
// tab, then the one that was on screen last, then goes on after the last one
// the previous look-up asked, so every tab is reached in time however many
// there are.
func (w *webPages) chooseTab(ctx context.Context, forward *device.SocketForward, targets []pageTarget, miss *noPageError) (*webSession, *noPageError) {
	miss.tabs = true
	asked := 0
	for _, at := range w.tabOrder(miss.pkg, targets) {
		if asked == maxTabsAsked {
			break
		}
		if deadline, ok := ctx.Deadline(); asked > 0 && ok && time.Until(deadline) < minTabWait {
			break
		}
		id := targets[at].ID
		wasShown := w.shownTabPkg == miss.pkg && w.shownTab == id
		if at > 0 && !wasShown {
			w.lastTabPkg, w.lastTab, w.lastTabAt = miss.pkg, id, at
		}
		asked++
		session, visible, err := askPage(ctx, forward, id)
		if wasShown && !visible {
			// It takes its turn among the others again: a silent one asked
			// early each time could use up every look-up.
			w.shownTabPkg, w.shownTab = "", ""
		}
		switch {
		case err != nil:
			miss.kind, miss.err = someUnasked, err
		case visible:
			session.tab = true
			w.shownTabPkg, w.shownTab = miss.pkg, id
			return session, nil
		default:
			session.close()
		}
	}
	if asked < len(targets) {
		miss.kind = someUnasked
	}
	return nil, miss
}

// tabOrder is the order to ask pkg's tabs in, as places in targets.
func (w *webPages) tabOrder(pkg string, targets []pageTarget) []int {
	if len(targets) == 0 {
		return nil
	}
	order := []int{0}
	rest := len(targets) - 1
	if rest == 0 {
		return order
	}
	shown := 0
	if w.shownTabPkg == pkg {
		shown = max(slices.IndexFunc(targets, func(t pageTarget) bool { return t.ID == w.shownTab }), 0)
	}
	if shown > 0 {
		order = append(order, shown)
	}
	next := 1
	if w.lastTabPkg == pkg {
		// The list's order changes with the focus. A tab that is gone
		// leaves its place.
		next = w.lastTabAt
		for i, t := range targets {
			if t.ID == w.lastTab {
				next = i + 1
			}
		}
	}
	for i := range rest {
		if at := 1 + (max(next, 1)-1+i)%rest; at != shown {
			order = append(order, at)
		}
	}
	return order
}

// askPage opens a session on a page and asks whether it is visible.
func askPage(ctx context.Context, forward *device.SocketForward, id string) (*webSession, bool, error) {
	ctx, cancel := context.WithTimeout(ctx, pageAnswerLimit)
	defer cancel()
	session, err := openWebSession(ctx, forward, id)
	if err != nil {
		return nil, false, err
	}
	visible, err := session.visible(ctx)
	if err != nil {
		session.close()
		return nil, false, err
	}
	return session, visible, nil
}

// androidPackage is the package a DevTools socket says it belongs to.
func androidPackage(ctx context.Context, forward *device.SocketForward) (string, error) {
	var version struct {
		Package string `json:"Android-Package"`
	}
	err := devToolsJSON(ctx, forward, "/json/version", &version)
	return version.Package, err
}

// pageTargets lists the pages behind a socket, most recently focused first.
func pageTargets(ctx context.Context, forward *device.SocketForward) ([]pageTarget, error) {
	var all, pages []pageTarget
	if err := devToolsJSON(ctx, forward, "/json/list", &all); err != nil {
		return nil, err
	}
	for _, t := range all {
		if t.Type == "page" {
			pages = append(pages, t)
		}
	}
	return pages, nil
}

// devToolsJSON reads one of a DevTools socket's HTTP endpoints.
func devToolsJSON(ctx context.Context, forward *device.SocketForward, path string, into any) error {
	ctx, cancel := context.WithTimeout(ctx, pageAnswerLimit)
	defer cancel()
	// Chrome answers only a Host that is an IP address or localhost.
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://localhost"+path, nil)
	if err != nil {
		return err
	}
	client := &http.Client{Transport: &http.Transport{
		DisableKeepAlives: true,
		DialContext:       forwardDialer{forward: forward}.DialContext,
	}}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("%s answered %s", path, res.Status)
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, maxDevToolsJSON)).Decode(into); err != nil {
		return fmt.Errorf("%s: %w", path, err)
	}
	return nil
}

// forwardDialer dials a forward's local endpoint, whatever address it is
// given, and gives the connection onConn makes of it when that is set.
type forwardDialer struct {
	forward *device.SocketForward
	onConn  func(net.Conn) net.Conn
}

func (f forwardDialer) DialContext(ctx context.Context, _, _ string) (net.Conn, error) {
	conn, err := new(net.Dialer).DialContext(ctx, f.forward.Network, f.forward.Address)
	if err == nil && f.onConn != nil {
		conn = f.onConn(conn)
	}
	return conn, err
}

// webSession is a DevTools connection to one page. No DevTools domain is
// enabled on it.
type webSession struct {
	id     string
	tab    bool // a browser's tab, not an app's WebView
	conn   net.Conn
	client *cdp.Client
}

// openWebSession connects to the page with the given target id.
func openWebSession(ctx context.Context, forward *device.SocketForward, id string) (*webSession, error) {
	s := &webSession{id: id}
	// go-rod's handshake reads with no deadline, so the context's end closes
	// the connection under it.
	stop := func() bool { return true }
	ws := &cdp.WebSocket{Dialer: forwardDialer{forward: forward, onConn: func(conn net.Conn) net.Conn {
		s.conn = &boundedConn{Conn: conn}
		stop = context.AfterFunc(ctx, s.close)
		return s.conn
	}}}
	err := ws.Connect(ctx, "ws://localhost/devtools/page/"+url.PathEscape(id), http.Header{"Sec-WebSocket-Key": {webSocketKey}})
	if !stop() {
		err = ctx.Err()
	}
	if err != nil {
		if s.conn != nil {
			s.close()
		}
		return nil, err
	}
	s.client = cdp.New().Start(checkedSocket{ws})
	go func() {
		// The client blocks on an event nobody takes.
		for range s.client.Event() {
		}
	}()
	return s, nil
}

// close ends the connection. A call that waits on it fails.
func (s *webSession) close() { _ = s.conn.Close() }

// checkedSocket hands go-rod's client only messages it can read. The client
// panics on any other, in a goroutine of its own, and what is at the other
// end is whatever app is on the device.
type checkedSocket struct{ *cdp.WebSocket }

func (c checkedSocket) Read() ([]byte, error) {
	data, err := c.WebSocket.Read()
	if err != nil {
		return nil, err
	}
	if err := errors.Join(json.Unmarshal(data, new(cdp.Response)), json.Unmarshal(data, new(cdp.Event))); err != nil {
		_ = c.Close()
		return nil, fmt.Errorf("not a DevTools message: %w", err)
	}
	return data, nil
}

// boundedConn ends a WebSocket connection whose other end announces a message
// longer than maxPageMessage. go-rod allocates a message by the length in its
// header, in a goroutine of its own, where a length it cannot allocate would
// end the process. It follows the stream as go-rod's cdp.WebSocket reads it:
// the handshake's answer up to its empty line, then frames.
type boundedConn struct {
	net.Conn
	blank   int    // how much of the empty line has been seen
	at      int    // the place in a frame's header
	more    int    // the bytes of its length still to come
	size    uint64 // the length so far
	payload uint64 // the bytes left of the frame
	err     error
}

func (c *boundedConn) Read(p []byte) (int, error) {
	if c.err != nil {
		return 0, c.err
	}
	const emptyLine = "\r\n\r\n"
	n, err := c.Conn.Read(p)
	for i := 0; i < n; i++ {
		switch b := p[i]; {
		case c.blank < len(emptyLine):
			if b != emptyLine[c.blank] {
				c.blank = 0
			}
			if b == emptyLine[c.blank] {
				c.blank++
			}
		case c.payload > 0:
			skip := min(c.payload, uint64(n-i))
			c.payload -= skip
			i += int(skip) - 1
		default:
			if c.header(b); c.payload > maxPageMessage {
				_ = c.Close()
				c.err = fmt.Errorf("a DevTools message of %d bytes is too long", c.payload)
				return i, c.err
			}
		}
	}
	return n, err
}

// header takes one byte of a frame's header, and sets payload at its end.
func (c *boundedConn) header(b byte) {
	c.at++
	switch short := b & 0x7f; {
	case c.at == 1:
		c.size = 0
		return
	case c.at > 2:
		c.size = c.size<<8 | uint64(b)
		c.more--
	case short == 126:
		c.more = 2
	case short == 127:
		c.more = 8
	default:
		c.size = uint64(short)
	}
	if c.more == 0 {
		c.payload, c.at = c.size, 0
	}
}

// remoteObject is a value of the page, as DevTools describes it.
type remoteObject struct {
	Type                string          `json:"type"`
	Value               json.RawMessage `json:"value"`
	UnserializableValue string          `json:"unserializableValue"`
	Description         string          `json:"description"`
}

// evaluation is Runtime.evaluate's answer.
type evaluation struct {
	Result           remoteObject `json:"result"`
	ExceptionDetails *struct {
		Text      string        `json:"text"`
		Exception *remoteObject `json:"exception"`
	} `json:"exceptionDetails"`
}

// evaluate runs expression in the page and waits for its value, or for its
// promise's. limit ends a script that keeps the page busy, and gesture lets
// it do what a page allows only on a user's action. A call that gets no answer
// before ctx ends closes the session.
func (s *webSession) evaluate(ctx context.Context, expression string, limit time.Duration, gesture bool) (*evaluation, error) {
	stop := context.AfterFunc(ctx, s.close)
	defer stop()
	raw, err := s.client.Call(ctx, "", "Runtime.evaluate", map[string]any{
		"expression":    expression,
		"awaitPromise":  true,
		"returnByValue": true,
		"userGesture":   gesture,
		"timeout":       max(limit.Milliseconds(), 1),
	})
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, err
	}
	var answer evaluation
	if err := json.Unmarshal(raw, &answer); err != nil {
		return nil, fmt.Errorf("Runtime.evaluate's answer: %w", err)
	}
	return &answer, nil
}

// visible asks the page whether it is on screen.
func (s *webSession) visible(ctx context.Context) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, pageAnswerLimit)
	defer cancel()
	answer, err := s.evaluate(ctx, "document.visibilityState", pageAnswerLimit, false)
	if err != nil {
		return false, err
	}
	return string(answer.Result.Value) == `"visible"`, nil
}

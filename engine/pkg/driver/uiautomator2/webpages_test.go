package uiautomator2

// The page on screen, against a scripted DevTools end (U2).

import (
	"bufio"
	"cmp"
	"context"
	"crypto/sha1"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/device"
)

const (
	chromePkg = "com.android.chrome"
	shopPkg   = "com.example.shop"
)

// fakePage is one page behind a scripted DevTools socket.
type fakePage struct {
	id     string
	kind   string // the target's type, "page" when empty
	box    string // an app WebView's description
	state  string // document.visibilityState; "" never answers
	answer func(expression string) string
}

// fakeSocket is a scripted DevTools socket. Its fields are read under mu.
type fakeSocket struct {
	mu      sync.Mutex
	pkg     string
	silent  bool
	pages   []*fakePage
	paths   []string // HTTP paths asked for
	asked   []string // page ids connected to
	scripts []string // expressions other than document.visibilityState
	conns   []*websocket.Conn
	server  *httptest.Server
}

func newFakeSocket(t *testing.T, pkg string, pages ...*fakePage) *fakeSocket {
	t.Helper()
	s := &fakeSocket{pkg: pkg, pages: pages}
	ctx, cancel := context.WithCancel(context.Background())
	s.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { s.serve(ctx, w, r) }))
	t.Cleanup(func() { cancel(); s.breakConns(); s.server.Close() })
	return s
}

func (s *fakeSocket) update(change func()) {
	s.mu.Lock()
	defer s.mu.Unlock()
	change()
}

func (s *fakeSocket) serve(ctx context.Context, w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	silent, pkg, pages := s.silent, s.pkg, slices.Clone(s.pages)
	list := []map[string]string{}
	for _, p := range pages {
		list = append(list, map[string]string{"id": p.id, "type": cmp.Or(p.kind, "page"), "description": p.box})
	}
	id, isPage := strings.CutPrefix(r.URL.Path, "/devtools/page/")
	if isPage {
		s.asked = append(s.asked, id)
	} else {
		s.paths = append(s.paths, r.URL.Path)
	}
	s.mu.Unlock()
	switch {
	case silent:
		select {
		case <-r.Context().Done():
		case <-ctx.Done():
		}
	case isPage:
		at := slices.IndexFunc(pages, func(p *fakePage) bool { return p.id == id })
		if at < 0 {
			http.NotFound(w, r)
			return
		}
		s.servePage(ctx, w, r, pages[at])
	case r.URL.Path == "/json/version":
		writeJSON(w, map[string]string{"Android-Package": pkg})
	case r.URL.Path == "/json/list":
		writeJSON(w, list)
	default:
		http.NotFound(w, r)
	}
}

func (s *fakeSocket) servePage(ctx context.Context, w http.ResponseWriter, r *http.Request, page *fakePage) {
	conn, err := websocket.Accept(w, r, nil)
	if err != nil {
		return
	}
	conn.SetReadLimit(1 << 20) // the page's script is longer than the default
	s.update(func() { s.conns = append(s.conns, conn) })
	for {
		_, data, err := conn.Read(ctx)
		if err != nil {
			return
		}
		var req struct {
			ID     int `json:"id"`
			Params struct {
				Expression string `json:"expression"`
				Function   string `json:"functionDeclaration"`
			} `json:"params"`
		}
		if json.Unmarshal(data, &req) != nil {
			return
		}
		s.mu.Lock()
		state, answer := page.state, page.answer
		s.mu.Unlock()
		if req.Params.Expression == "document.visibilityState" {
			if state == "" {
				continue
			}
			// An event first: the driver takes events from the client.
			_ = conn.Write(ctx, websocket.MessageText, []byte(`{"method":"Inspector.noise","params":{}}`))
			_ = conn.Write(ctx, websocket.MessageText,
				fmt.Appendf(nil, `{"id":%d,"result":{"result":{"type":"string","value":%q}}}`, req.ID, state))
			continue
		}
		req.Params.Expression += req.Params.Function
		s.update(func() { s.scripts = append(s.scripts, req.Params.Expression) })
		if answer == nil {
			continue
		}
		reply := answer(req.Params.Expression)
		if reply == "" {
			_ = conn.CloseNow()
			return
		}
		_ = conn.Write(ctx, websocket.MessageText, []byte(strings.ReplaceAll(reply, "$ID", fmt.Sprint(req.ID))))
	}
}

func (s *fakeSocket) breakConns() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range s.conns {
		_ = c.CloseNow()
	}
	s.conns = nil
}

// seen copies one of the socket's records.
func (s *fakeSocket) seen(record *[]string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(*record)
}

func (s *fakeSocket) takeAsked() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	asked := s.asked
	s.asked = nil
	return asked
}

// fakePhone is a device: the app in front, its processes and its sockets.
type fakePhone struct {
	mu        sync.Mutex
	front     string // "" names no app
	frontErr  error
	frontHang bool
	psErr     error
	ps        string
	sockets   map[string]*fakeSocket
	names     []string // the order /proc/net/unix lists them in
	opened    []string
	open      int
	adbHangs  atomic.Bool // forwards are not made: the call ends with its context
}

func (p *fakePhone) add(name string, s *fakeSocket) {
	if p.sockets == nil {
		p.sockets = map[string]*fakeSocket{}
	}
	p.sockets[name] = s
	p.names = append(p.names, name)
}

func (p *fakePhone) update(change func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	change()
}

func (p *fakePhone) Shell(cmd string) (string, error) {
	return p.ShellContext(context.Background(), cmd)
}

func (p *fakePhone) ShellContext(ctx context.Context, cmd string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	switch cmd {
	case core.ForegroundDumpsysCommand:
		if p.frontHang {
			<-ctx.Done()
			return "", ctx.Err()
		}
		if p.front == "" {
			return "", p.frontErr
		}
		return "  topResumedActivity=ActivityRecord{af u0 " + p.front + "/.Main t9}\n", p.frontErr
	case devToolsSocketsCommand:
		out := "  PID NAME\n" + p.ps
		for _, name := range p.names {
			line := "0000000000000000: 00000002 00000000 00010000 0001 01 12345 @" + name + "\n"
			out += line + line // a connected socket is listed again
		}
		return out + "0000000000000000: 00000002 00000000 00010000 0001 01 1 @other\n", p.psErr
	}
	return "", errors.New("unexpected shell command: " + cmd)
}

func (p *fakePhone) openForward(ctx context.Context, socket string) (*device.SocketForward, error) {
	if p.adbHangs.Load() {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.opened = append(p.opened, socket)
	s := p.sockets[socket]
	if s == nil {
		return nil, errors.New("adb: no such socket")
	}
	p.open++
	return device.NewSocketForward("tcp", s.server.Listener.Addr().String(), func() error {
		p.update(func() { p.open-- })
		return errors.New("already removed") // only logged
	}), nil
}

func (p *fakePhone) openForwards() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.open
}

// driver is a uiautomator2 driver on the phone.
func (p *fakePhone) driver(t *testing.T) *Driver {
	t.Helper()
	d := New(&MockUIA2Client{}, nil, p)
	d.SetWebPages(p.openForward)
	t.Cleanup(d.CloseWebPages)
	return d
}

func tab(id, state string) *fakePage { return &fakePage{id: id, state: state} }

func webView(id string, visible bool, width, height int) *fakePage {
	box, _ := json.Marshal(webViewBox{Visible: visible, Width: width, Height: height})
	return &fakePage{id: id, box: string(box), state: "visible"}
}

// chromePhone has Chrome in front with the given tabs.
func chromePhone(t *testing.T, tabs ...*fakePage) (*fakePhone, *fakeSocket) {
	s := newFakeSocket(t, chromePkg, tabs...)
	p := &fakePhone{front: chromePkg, ps: " 77 " + chromePkg + "\n"}
	p.add("chrome_devtools_remote", s)
	return p, s
}

func mustPage(t *testing.T, d *Driver, id string) *webSession {
	t.Helper()
	s, err := d.webPages.page(context.Background())
	if err != nil {
		t.Fatalf("page: %v", err)
	}
	if s.id != id {
		t.Fatalf("page %s, want %s", s.id, id)
	}
	return s
}

func mustMiss(t *testing.T, d *Driver, kind noPageKind, words ...string) *noPageError {
	t.Helper()
	_, err := d.webPages.page(context.Background())
	var miss *noPageError
	if !errors.As(err, &miss) {
		t.Fatalf("got %v, want a noPageError", err)
	}
	if miss.kind != kind {
		t.Errorf("kind %d, want %d: %v", miss.kind, kind, err)
	}
	for _, w := range words {
		if !strings.Contains(err.Error(), w) {
			t.Errorf("%q does not say %q", err, w)
		}
	}
	return miss
}

func TestPage_AppInFrontUnread(t *testing.T) {
	const unread = "the app in front could not be read"
	failed := errors.New("adb: device offline")
	p := &fakePhone{front: chromePkg, frontErr: failed}
	d := p.driver(t)
	if miss := mustMiss(t, d, frontAppUnread, unread, "device offline"); !errors.Is(miss, failed) {
		t.Error("the cause is lost")
	}

	p.update(func() { p.front, p.frontErr = "", nil })
	mustMiss(t, d, frontAppUnread, unread)

	p.update(func() { p.frontHang = true })
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := d.webPages.page(ctx)
	if err == nil || !strings.Contains(err.Error(), unread) {
		t.Errorf("a hung dumpsys: %v", err)
	}
	if took := time.Since(start); took > time.Second {
		t.Errorf("a hung dumpsys held the look-up for %v", took)
	}

	// A shell that ignores its context answers late.
	late := New(&MockUIA2Client{}, nil, lateShell{})
	late.SetWebPages(p.openForward)
	ctx, cancel = context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	if _, err := late.webPages.page(ctx); err == nil || !strings.Contains(err.Error(), unread) {
		t.Errorf("a late dumpsys: %v", err)
	}

	bare := New(&MockUIA2Client{}, nil, nil)
	bare.webPages = &webPages{}
	mustMiss(t, bare, frontAppUnread, "no shell")
}

type lateShell struct{}

func (lateShell) Shell(string) (string, error) {
	time.Sleep(50 * time.Millisecond)
	return "topResumedActivity=ActivityRecord{af u0 " + chromePkg + "/.Main t9}", nil
}

func TestPage_SocketOfTheAppInFront(t *testing.T) {
	chrome := newFakeSocket(t, chromePkg, tab("chrome-tab", "visible"))
	shop := newFakeSocket(t, shopPkg, webView("shop-page", true, 100, 100))
	p := &fakePhone{front: shopPkg, ps: " 41 " + shopPkg + ":web\n 55 com.example.shopping\n 77 " + chromePkg + "\n"}
	p.add("chrome_devtools_remote", chrome)
	p.add("webview_devtools_remote_55", newFakeSocket(t, "com.example.shopping"))
	p.add("webview_devtools_remote_41", shop)
	d := p.driver(t)

	mustPage(t, d, "shop-page")
	if !slices.Equal(p.opened, []string{"webview_devtools_remote_41"}) {
		t.Errorf("opened %v", p.opened)
	}

	// The browser's own socket, once it is in front.
	p.update(func() { p.front = chromePkg })
	mustPage(t, d, "chrome-tab")

	// An app with no socket, with Chrome behind it.
	p.update(func() { p.front = "com.example.plain" })
	chrome.takeAsked()
	mustMiss(t, d, noSocket, "com.example.plain has no DevTools socket", "setWebContentsDebuggingEnabled(true)")
	if asked := chrome.takeAsked(); len(asked) != 0 {
		t.Errorf("Chrome's tabs behind the app were asked: %v", asked)
	}
	if n := p.openForwards(); n != 0 {
		t.Errorf("%d forwards left", n)
	}
}

func TestPage_SilentSockets(t *testing.T) {
	// An app's own socket.
	shop := newFakeSocket(t, shopPkg)
	shop.silent = true
	p := &fakePhone{front: shopPkg, ps: "41 " + shopPkg + "\n"}
	p.add("webview_devtools_remote_41", shop)
	d := p.driver(t)
	mustMiss(t, d, socketSilent, "webview_devtools_remote_41 did not answer")

	// One that cannot be forwarded.
	p.update(func() { p.sockets = nil })
	mustMiss(t, d, socketSilent, "no such socket")

	// A process list that fails.
	p.update(func() { p.psErr = errors.New("shell gone") })
	mustMiss(t, d, socketSilent, "shell gone")

	// A browser frozen behind an app that has no socket: whose it is stays
	// unknown, and the reason names both.
	frozen, chrome := chromePhone(t)
	chrome.silent = true
	frozen.front = shopPkg
	mustMiss(t, frozen.driver(t), socketSilent, "chrome_devtools_remote did not answer", shopPkg, "setWebContentsDebuggingEnabled")
	if n := frozen.openForwards(); n != 0 {
		t.Errorf("%d forwards left", n)
	}
}

// An adb that hangs while it makes the forward holds no look-up past its end.
func TestPage_HungForward(t *testing.T) {
	p, _ := chromePhone(t, tab("a", "visible"))
	d := p.driver(t)
	p.adbHangs.Store(true)
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	started := time.Now()
	if _, err := d.webPages.page(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("got %v", err)
	}
	if took := time.Since(started); took > pageLookUpLimit {
		t.Errorf("a hung adb held the look-up for %v", took)
	}
	p.adbHangs.Store(false)
	mustPage(t, d, "a")
}

// Google Messages publishes two Stetho sockets, which stay silent while
// Android keeps it frozen in the background.
func TestPage_StethoSocketsAreNoPages(t *testing.T) {
	frozen := newFakeSocket(t, "com.google.android.apps.messaging")
	frozen.silent = true
	p := &fakePhone{front: chromePkg}
	p.add("stetho_com.google.android.apps.messaging:rcs_devtools_remote", frozen)
	p.add("stetho_com.google.android.apps.messaging_devtools_remote", frozen)
	p.add("chrome_devtools_remote", newFakeSocket(t, chromePkg, tab("a", "visible")))
	d := p.driver(t)
	mustPage(t, d, "a")
	p.update(func() { p.front = shopPkg })
	mustMiss(t, d, noSocket, shopPkg+" has no DevTools socket")
	if !slices.Equal(p.opened, []string{"chrome_devtools_remote", "chrome_devtools_remote"}) {
		t.Errorf("opened %v", p.opened)
	}
}

func TestPage_VisibleTab(t *testing.T) {
	p, s := chromePhone(t,
		&fakePage{id: "worker", kind: "service_worker", state: "visible"},
		tab("a", "hidden"), tab("b", "visible"), tab("c", "visible"))
	d := p.driver(t)
	mustPage(t, d, "b")
	if asked := s.takeAsked(); !slices.Equal(asked, []string{"a", "b"}) {
		t.Errorf("asked %v", asked)
	}
	if want := []string{"/json/version", "/json/list"}; !slices.Equal(s.seen(&s.paths), want) {
		t.Errorf("asked for %v, want %v", s.seen(&s.paths), want)
	}

	// A first tab that does not answer costs its second, no more.
	p, _ = chromePhone(t, tab("a", ""), tab("b", "visible"))
	mustPage(t, p.driver(t), "b")
}

func TestPage_NothingVisible(t *testing.T) {
	p, _ := chromePhone(t, tab("a", "hidden"), tab("b", "hidden"))
	if miss := mustMiss(t, p.driver(t), noneVisible, "no page is visible among the 2 of "+chromePkg); !miss.tabs {
		t.Error("the tabs were asked")
	}
	p, _ = chromePhone(t, tab("a", ""), tab("b", "hidden"))
	mustMiss(t, p.driver(t), someUnasked, "among the 2", "did not answer or were not asked")
	p, _ = chromePhone(t)
	mustMiss(t, p.driver(t), noneVisible, "among the 0")

	// Pages of two processes are counted together.
	p = &fakePhone{front: shopPkg, ps: "41 " + shopPkg + "\n42 " + shopPkg + ":web\n"}
	p.add("webview_devtools_remote_41", newFakeSocket(t, shopPkg, webView("x", false, 9, 9)))
	p.add("webview_devtools_remote_42", newFakeSocket(t, shopPkg, webView("y", false, 9, 9), webView("z", true, 0, 0)))
	mustMiss(t, p.driver(t), noneVisible, "among the 3")
	if n := p.openForwards(); n != 0 {
		t.Errorf("%d forwards left", n)
	}
}

func TestPage_FiftyTabs(t *testing.T) {
	var tabs []*fakePage
	for i := range 50 {
		tabs = append(tabs, tab(fmt.Sprint(i), "hidden"))
	}
	p, s := chromePhone(t, tabs...)
	d := p.driver(t)
	others := map[string]bool{}
	for range 3 {
		start := time.Now()
		mustMiss(t, d, someUnasked, "among the 50", "were not asked")
		if took := time.Since(start); took > 2500*time.Millisecond {
			t.Errorf("a look-up took %v", took)
		}
		asked := s.takeAsked()
		if len(asked) != 8 || asked[0] != "0" {
			t.Fatalf("asked %v", asked)
		}
		for _, id := range asked[1:] {
			others[id] = true
		}
	}
	if len(others) != 21 {
		t.Errorf("three look-ups asked %d other tabs, want 21", len(others))
	}
	for _, path := range s.seen(&s.paths) {
		if path != "/json/version" && path != "/json/list" {
			t.Errorf("the driver asked for %s", path)
		}
	}

	s.update(func() { tabs[11].state = "visible" })
	p, _ = chromePhone(t, tabs...)
	d = p.driver(t)
	mustMiss(t, d, someUnasked)
	mustPage(t, d, "11")

	// Silent tabs: the look-up still ends in time.
	for _, tb := range tabs {
		tb.state = ""
	}
	p, s = chromePhone(t, tabs...)
	start := time.Now()
	mustMiss(t, p.driver(t), someUnasked)
	if took := time.Since(start); took > 2500*time.Millisecond {
		t.Errorf("a look-up of silent tabs took %v", took)
	}
	if n := len(s.takeAsked()); n > 3 {
		t.Errorf("%d silent tabs asked in 2 s", n)
	}
}

func TestTabOrder(t *testing.T) {
	list := func(ids string) (ts []pageTarget) {
		for _, id := range ids {
			ts = append(ts, pageTarget{ID: string(id)})
		}
		return ts
	}
	w := &webPages{lastTabPkg: "p", lastTab: "c", lastTabAt: 2}
	for _, c := range []struct {
		pkg, ids string
		want     []int
	}{
		{"p", "", nil},
		{"p", "a", []int{0}},
		{"p", "abcde", []int{0, 3, 4, 1, 2}}, // on after c
		{"p", "abdec", []int{0, 1, 2, 3, 4}}, // c is last: from the start
		{"p", "cabde", []int{0, 1, 2, 3, 4}}, // c is first now
		{"p", "abde", []int{0, 2, 3, 1}},     // c is gone: from its place
		{"q", "abcde", []int{0, 1, 2, 3, 4}}, // another app
	} {
		if got := w.tabOrder(c.pkg, list(c.ids)); !slices.Equal(got, c.want) {
			t.Errorf("%s %s: %v, want %v", c.pkg, c.ids, got, c.want)
		}
	}

	// The tab that was on screen last comes second, and only once.
	w.shownTabPkg, w.shownTab = "p", "e"
	for _, c := range []struct {
		pkg, ids string
		want     []int
	}{
		{"p", "abcde", []int{0, 4, 3, 1, 2}},
		{"p", "eabcd", []int{0, 4, 1, 2, 3}}, // it is first now
		{"p", "abcd", []int{0, 3, 1, 2}},     // it is gone
		{"q", "abcde", []int{0, 1, 2, 3, 4}}, // another app
	} {
		if got := w.tabOrder(c.pkg, list(c.ids)); !slices.Equal(got, c.want) {
			t.Errorf("%s %s with e shown last: %v, want %v", c.pkg, c.ids, got, c.want)
		}
	}
}

// A dropped session finds its tab again in one look-up, wherever it is listed.
func TestPage_ShownTabAgain(t *testing.T) {
	var tabs []*fakePage
	for i := range 50 {
		tabs = append(tabs, tab(fmt.Sprint(i), "hidden"))
	}
	tabs[7].state = "visible"
	p, s := chromePhone(t, tabs...)
	d := p.driver(t)
	mustPage(t, d, "7")
	d.CloseWebPages()
	s.takeAsked()
	mustPage(t, d, "7")
	if asked := s.takeAsked(); !slices.Equal(asked, []string{"0", "7"}) {
		t.Errorf("asked %v", asked)
	}

	// With the first tab and that one silent, it is asked early once, and
	// the look-ups after it reach the other tabs.
	s.update(func() { tabs[0].state, tabs[7].state, tabs[9].state = "", "", "visible" })
	d.CloseWebPages()
	mustMiss(t, d, someUnasked)
	mustPage(t, d, "9")
}

func TestPage_WebViews(t *testing.T) {
	small, hidden := webView("small", true, 300, 50), webView("hidden", false, 1000, 1000)
	s := newFakeSocket(t, shopPkg, hidden, small)
	p := &fakePhone{front: shopPkg, ps: "41 " + shopPkg + "\n"}
	p.add("webview_devtools_remote_41", s)
	d := p.driver(t)
	first := mustPage(t, d, "small")
	if again := mustPage(t, d, "small"); again != first {
		t.Error("the session was not kept")
	}

	// A larger one comes up beside the kept one.
	s.update(func() { s.pages = append(s.pages, webView("large", true, 1000, 900)) })
	mustPage(t, d, "large")

	// One whose page does not answer is not replaced by a smaller one.
	s.breakConns()
	s.update(func() { s.pages[2].state = "" })
	mustMiss(t, d, someUnasked)

	// The app's socket goes away under a kept session.
	s.update(func() { s.pages = s.pages[:2] })
	mustPage(t, d, "small")
	s.update(func() { s.silent = true })
	mustMiss(t, d, socketSilent)
}

func TestPage_KeptSession(t *testing.T) {
	a, b := tab("a", "visible"), tab("b", "hidden")
	p, s := chromePhone(t, a, b)
	d := p.driver(t)
	first := mustPage(t, d, "a")
	s.takeAsked()
	if again := mustPage(t, d, "a"); again != first {
		t.Error("the session was not kept")
	}
	if asked := s.takeAsked(); len(asked) != 0 {
		t.Errorf("a kept session connected again: %v", asked)
	}

	s.update(func() { a.state, b.state = "hidden", "visible" })
	second := mustPage(t, d, "b")

	s.breakConns()
	if third := mustPage(t, d, "b"); third == second {
		t.Error("a broken session was used again")
	}
	if n := p.openForwards(); n != 1 {
		t.Errorf("%d forwards open", n)
	}

	// Another app in front drops it.
	p.update(func() { p.front = shopPkg })
	mustMiss(t, d, noSocket)
	if n := p.openForwards(); n != 0 {
		t.Errorf("%d forwards open behind another app", n)
	}

	p.update(func() { p.front = chromePkg })
	mustPage(t, d, "b")
	d.CloseWebPages()
	if n := p.openForwards(); n != 0 {
		t.Errorf("CloseWebPages left %d forwards", n)
	}
	d.CloseWebPages()
	New(nil, nil, nil).CloseWebPages()
}

// An app's session is kept while its WebView goes off screen, or away.
func TestPage_KeptWebViewHidden(t *testing.T) {
	for name, hide := range map[string]func(*fakeSocket){
		"hidden": func(s *fakeSocket) { s.pages[0].box = webView("1", false, 900, 900).box },
		"gone":   func(s *fakeSocket) { s.pages = nil },
	} {
		page := webView("1", true, 900, 900)
		page.answer = answers(`"ran"`)
		p, s := shopPhone(t, page)
		d := p.driver(t)
		mustPage(t, d, "1")
		shown := *page
		show := func() { again := shown; s.pages = []*fakePage{&again} }
		s.update(func() { hide(s) })
		mustMiss(t, d, noneVisible)
		if n := p.openForwards(); n != 0 {
			t.Errorf("%s: %d forwards left", name, n)
		}

		// A script waits for the next page.
		s.update(show)
		mustPage(t, d, "1")
		s.update(func() { hide(s) })
		time.AfterFunc(500*time.Millisecond, func() { s.update(show) })
		if res := evalWithin(d, 5000); !res.Success || res.Data != "ran" {
			t.Errorf("%s: %+v", name, res)
		}
	}
}

// With two windows of a browser on screen, no page is put in either's view.
func TestTabPages_TwoWindows(t *testing.T) {
	top, bottom := box(0, 0, 1000, 1200), box(0, 1200, 1000, 2000)
	window := func(at core.Bounds, inside int) string {
		view := fmt.Sprintf(`<c class="android.widget.FrameLayout" package=%q bounds="[%d,%d][%d,%d]"/>`, chromePkg, at.X, at.Y, at.X+at.Width, at.Y+at.Height)
		return fmt.Sprintf(`<b class="android.widget.FrameLayout" package=%q resource-id="%s:id/compositor_view_holder" bounds="[%d,%d][%d,%d]">%s</b>`,
			chromePkg, chromePkg, at.X, at.Y, at.X+at.Width, at.Y+at.Height, strings.Repeat(view, inside))
	}
	page := tab("1", "visible")
	page.answer = reads(func() pageRead { return pageOf(500, 400, textAt("Below", 0, 0, 100, 40)) })
	p, _ := chromePhone(t, page)
	d := p.driver(t)
	screen := d.withPages(`<hierarchy>`+window(top, 1)+window(bottom, 1)+`</hierarchy>`, true)
	if len(screen.pages) != 0 || screen.unread == nil || !strings.Contains(screen.unread.Error(), "more than one window") {
		t.Errorf("two windows: %d pages, unread: %v", len(screen.pages), screen.unread)
	}
	// Two views of one window are no reason to doubt.
	if screen := d.withPages(`<hierarchy>`+window(top, 2)+`</hierarchy>`, true); len(screen.pages) != 1 {
		t.Errorf("one window: unread: %v", screen.unread)
	}
}

// A connection whose other end announces a message no process can hold.
func TestDevToolsEnds_EndlessMessage(t *testing.T) {
	for name, length := range map[string]string{
		"negative": "\xff\xff\xff\xff\xff\xff\xff\xff",
		"huge":     "\x00\x00\x0f\xff\xff\xff\xff\xff",
	} {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = listener.Close() })
		go func() {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			req, err := http.ReadRequest(bufio.NewReader(conn))
			if err != nil {
				return
			}
			sum := sha1.Sum([]byte(req.Header.Get("Sec-WebSocket-Key") + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))
			_, _ = fmt.Fprintf(conn, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n\x81\x7f%s",
				base64.StdEncoding.EncodeToString(sum[:]), length)
		}()
		forward := device.NewSocketForward("tcp", listener.Addr().String(), nil)
		session, err := openWebSession(context.Background(), forward, "1")
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		if _, err := session.evaluate(ctx, "1", time.Second, false); err == nil || ctx.Err() != nil {
			t.Errorf("%s: %v", name, err)
		}
		cancel()
	}
}

// Every length of a frame passes, however the stream is cut.
func TestBoundedConn(t *testing.T) {
	frame := func(size int) string {
		header := "\x81" + string([]byte{byte(size)})
		switch {
		case size > 65535:
			header = "\x81\x7f" + string(binary.BigEndian.AppendUint64(nil, uint64(size)))
		case size > 125:
			header = "\x81\x7e" + string(binary.BigEndian.AppendUint16(nil, uint16(size)))
		}
		return header + strings.Repeat("\xff", size)
	}
	good := "HTTP/1.1 101 OK\r\nA: b\r\r\n\r\n" + frame(0) + frame(3) + frame(125) + frame(126) + frame(65535) + frame(70000) + frame(1)
	stream := good + "\x81\x7f\x00\x00\x00\x00\x7f\x00\x00\x00" + "rest"
	for _, chunk := range []int{1, 7, 1 << 20} {
		conn := &boundedConn{Conn: chunkConn{r: strings.NewReader(stream), size: chunk}}
		out, err := io.ReadAll(conn)
		if err == nil || !strings.Contains(err.Error(), "too long") {
			t.Errorf("in chunks of %d: %v", chunk, err)
		}
		if got := string(out); !strings.HasPrefix(got, good) || strings.Contains(got[len(good):], "rest") {
			t.Errorf("in chunks of %d: %d bytes passed, want %d and the header", chunk, len(got), len(good))
		}
		if _, err := conn.Read(make([]byte, 1)); err == nil {
			t.Error("it goes on after the end")
		}
	}
}

// chunkConn gives at most size bytes in one read.
type chunkConn struct {
	net.Conn
	r    io.Reader
	size int
}

func (c chunkConn) Read(p []byte) (int, error) { return c.r.Read(p[:min(len(p), c.size)]) }
func (c chunkConn) Close() error               { return nil }

func TestDevToolsEnds(t *testing.T) {
	// A page that sends something else than DevTools messages ends its
	// session and not the process.
	odd := tab("odd", "visible")
	odd.answer = func(string) string { return `{"id":"not a number"}` }
	p, s := chromePhone(t, odd)
	session := mustPage(t, p.driver(t), "odd")
	if _, err := session.evaluate(context.Background(), "1", time.Second, false); err == nil {
		t.Error("an unreadable message was taken")
	}

	// An answer that is no evaluation.
	odd.answer = func(string) string { return `{"id":$ID,"result":[]}` }
	session = mustPage(t, p.driver(t), "odd")
	if _, err := session.evaluate(context.Background(), "1", time.Second, false); err == nil {
		t.Error("an unreadable result was taken")
	}

	forward, err := p.openForward(context.Background(), "chrome_devtools_remote")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if _, err := openWebSession(ctx, forward, "gone"); err == nil {
		t.Error("connected to a page that is not there")
	}
	var into struct{}
	if err := devToolsJSON(ctx, forward, "/json/none", &into); err == nil || !strings.Contains(err.Error(), "404") {
		t.Errorf("a missing endpoint: %v", err)
	}
	if err := devToolsJSON(ctx, forward, "/json/list", &into); err == nil {
		t.Error("a list was read as an object")
	}
	if err := devToolsJSON(ctx, forward, "\n", &into); err == nil {
		t.Error("a bad path was asked for")
	}
	s.update(func() { s.silent = true })
	short, cancel := context.WithTimeout(ctx, 50*time.Millisecond)
	defer cancel()
	if _, err := openWebSession(short, forward, "odd"); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("a silent handshake: %v", err)
	}
	s.server.Listener.Close()
	if _, err := openWebSession(ctx, forward, "odd"); err == nil {
		t.Error("connected to a closed socket")
	}
}

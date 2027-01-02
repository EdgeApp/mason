//go:build !windows

package cdp

// maestro-d: what a real Chromium does with the requests that Fetch pauses,
// with no driver on it. The interceptor (fetch.go) relies on these.

import (
	"context"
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
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/go-rod/rod"
	rodcdp "github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

// fetchSite counts what reaches it, by method, path and query.
type fetchSite struct {
	*httptest.Server
	mu   sync.Mutex
	hits map[string]int
}

func newFetchSite(t *testing.T) *fetchSite {
	t.Helper()
	pages := map[string]string{
		"/": `<!doctype html><title>facts</title>`,
		"/frames": `<!doctype html><iframe id="same" src="/frame?same"></iframe>` +
			`<iframe id="cross" src="OTHER/frame?cross"></iframe>`,
		"/asks":      `<!doctype html><script>onmessage = e => eval(e.data); parent.postMessage('ready', '*')</script>`,
		"/frame":     `<!doctype html><script>fetch('/fetched' + location.search); new Worker('/worker.js' + location.search)</script>`,
		"/worker.js": `fetch('/by-worker' + location.search); new Worker('/nested.js' + location.search)`,
		"/nested.js": `fetch('/by-nested' + location.search)`,
	}
	s := &fetchSite{hits: map[string]int{}}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		s.mu.Lock()
		s.hits[r.Method+" "+r.URL.RequestURI()]++
		s.mu.Unlock()
		if r.URL.Path == "/socket" {
			if c, err := websocket.Accept(w, r, nil); err == nil {
				_ = c.CloseNow()
			}
			return
		}
		if to := r.URL.Query().Get("redirect"); to != "" {
			http.Redirect(w, r, to, http.StatusTemporaryRedirect)
			return
		}
		if r.URL.Path != "/cacheable" { // no-store keeps a page out of the back/forward cache
			w.Header().Set("Cache-Control", "no-store")
		}
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "*")
		page, ok := pages[r.URL.Path]
		if !ok {
			page = "ok"
		}
		kind := "text/html"
		if strings.HasSuffix(r.URL.Path, ".js") {
			kind = "text/javascript"
		}
		w.Header().Set("Content-Type", kind)
		host, port, _ := net.SplitHostPort(r.Host)
		fmt.Fprint(w, strings.ReplaceAll(page, "OTHER", "http://"+otherHost(host)+":"+port))
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *fetchSite) count(request string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.hits[request]
}

// quiet is how long the tests wait for what should not come.
const quiet = 500 * time.Millisecond

// factSession is a session of a factBrowser, as the network recorder has them.
type factSession struct {
	id, kind, target, parent string
}

type factPause struct {
	session, id, network, method, url string
}

type factRequest struct{ session, id, url string }

// factBrowser is a Chromium with the sessions a driver has on it: the
// recorder's, which Chrome attaches, and go-rod's own on the tab.
type factBrowser struct {
	t        *testing.T
	site     *fetchSite
	base     string // the site's address in the browser
	browser  *rod.Browser
	client   *recordingClient
	launcher profileLauncher
	tab      string // the tab's target, and go-rod's session on it
	session  string
	// keep are parts of the URLs whose requests stay paused.
	keep []string

	mu       sync.Mutex
	sessions map[string]factSession
	ended    map[string]bool
	pauses   []factPause
	requests []factRequest
	failed   map[string]bool // by request id, whether Network.loadingFailed said canceled
	sockets  int
	crashed  bool
}

// newFactBrowser starts a browser as the driver does, a web-only one with its
// site isolation on, and opens "/". A request whose URL holds one of keep stays
// paused, any other goes on.
func newFactBrowser(t *testing.T, webOnly bool, keep ...string) *factBrowser {
	t.Helper()
	useBrowserDir()
	bin, err := chromiumBin(chromiumDownload())
	if err != nil {
		t.Fatal(err)
	}
	b := &factBrowser{t: t, site: newFetchSite(t), keep: keep, sessions: map[string]factSession{}, ended: map[string]bool{}, failed: map[string]bool{}}
	b.base = b.site.URL
	if webOnly {
		b.base, _ = isolatedHosts(t, b.site.Server)
	}
	browser, client, l, guard, err := startBrowser(Config{Headless: true, WebOnly: webOnly}, bin, true)
	if err != nil {
		t.Fatal(err)
	}
	b.browser, b.client, b.launcher = browser, client, l
	t.Cleanup(func() {
		removeProfile(l, true)
		if guard != nil {
			guard.Close()
		}
	})
	events := browser.Event()
	go func() {
		for e := range events {
			b.heard(e)
		}
	}()
	b.must("", "Target.setAutoAttach", autoAttach([]targetFilter{{Type: "page"}}))
	var made proto.TargetCreateTargetResult
	b.read(b.must("", "Target.createTarget", proto.TargetCreateTarget{URL: "about:blank"}), &made)
	var attached proto.TargetAttachToTargetResult
	b.read(b.must("", "Target.attachToTarget", proto.TargetAttachToTarget{TargetID: made.TargetID, Flatten: true}), &attached)
	b.tab, b.session = string(made.TargetID), string(attached.SessionID)
	b.must(b.session, "Fetch.enable", proto.FetchEnable{})
	b.open("/")
	return b
}

func (b *factBrowser) read(data []byte, into any) {
	b.t.Helper()
	if err := json.Unmarshal(data, into); err != nil {
		b.t.Fatal(err)
	}
}

// post sends a call and waits for nothing.
func (b *factBrowser) post(session, method string, params any) *pendingCall {
	return b.client.post(context.Background(), session, method, params, nil)
}

func (b *factBrowser) call(session, method string, params any) ([]byte, error) {
	b.t.Helper()
	c := b.post(session, method, params)
	select {
	case <-c.done:
		return c.result, c.err
	case <-time.After(20 * time.Second):
		b.t.Fatalf("%s: no answer", method)
		return nil, nil
	}
}

func (b *factBrowser) must(session, method string, params any) []byte {
	b.t.Helper()
	data, err := b.call(session, method, params)
	if err != nil {
		b.t.Fatal(err)
	}
	return data
}

// heard follows the browser's events. It runs on go-rod's goroutine for them.
func (b *factBrowser) heard(e *rod.Message) {
	b.mu.Lock()
	defer b.mu.Unlock()
	session := string(e.SessionID)
	var (
		attached  proto.TargetAttachedToTarget
		detached  proto.TargetDetachedFromTarget
		paused    proto.FetchRequestPaused
		sent      proto.NetworkRequestWillBeSent
		failed    proto.NetworkLoadingFailed
		socket    proto.NetworkWebSocketCreated
		crashed   proto.TargetTargetCrashed
		inspector proto.InspectorTargetCrashed
	)
	switch {
	case e.Load(&attached):
		s := factSession{id: string(attached.SessionID), kind: string(attached.TargetInfo.Type), target: string(attached.TargetInfo.TargetID), parent: session}
		if !attached.WaitingForDebugger {
			return // go-rod's own
		}
		b.sessions[s.id] = s
		b.post(s.id, "Network.enable", nil)
		if s.kind == sourceIframe {
			b.post(s.id, "Fetch.enable", nil)
		}
		b.post(s.id, "Target.setAutoAttach", autoAttach([]targetFilter{
			{Type: "browser", Exclude: true}, {Type: "tab", Exclude: true},
			{Type: sourceServiceWorker, Exclude: true}, {Type: sourceSharedWorker, Exclude: true}, {},
		}))
		b.post(s.id, "Runtime.runIfWaitingForDebugger", nil)
	case e.Load(&detached):
		b.ended[string(detached.SessionID)] = true
	case e.Load(&paused):
		p := factPause{session: session, id: string(paused.RequestID), network: string(paused.NetworkID), method: paused.Request.Method, url: paused.Request.URL}
		b.pauses = append(b.pauses, p)
		if !slices.ContainsFunc(b.keep, func(k string) bool { return strings.Contains(p.url, k) }) {
			b.post(session, "Fetch.continueRequest", proto.FetchContinueRequest{RequestID: paused.RequestID})
		}
	case e.Load(&sent):
		b.requests = append(b.requests, factRequest{session, string(sent.RequestID), sent.Request.URL})
	case e.Load(&failed):
		b.failed[string(failed.RequestID)] = failed.Canceled
	case e.Load(&socket):
		b.sockets++
	case e.Load(&crashed), e.Load(&inspector):
		b.crashed = true
	}
}

// until waits for ok, which is called with the lock held.
func (b *factBrowser) until(what string, ok func() bool) {
	b.t.Helper()
	eventually(b.t, what, func() bool {
		b.mu.Lock()
		defer b.mu.Unlock()
		return ok()
	})
}

// eval runs script in session and waits for its promise.
func (b *factBrowser) eval(session, script string) string {
	b.t.Helper()
	var res proto.RuntimeEvaluateResult
	b.read(b.must(session, "Runtime.evaluate", proto.RuntimeEvaluate{Expression: script, AwaitPromise: true, ReturnByValue: true, UserGesture: true}), &res)
	if res.ExceptionDetails != nil {
		b.t.Fatalf("%s: %v", script, res.ExceptionDetails)
	}
	return res.Result.Value.Str()
}

// open takes the tab to path and waits for its load.
func (b *factBrowser) open(path string) {
	b.t.Helper()
	b.must(b.session, "Page.navigate", proto.PageNavigate{URL: b.base + path})
	eventually(b.t, path+" to load", func() bool {
		return b.eval(b.session, `document.readyState + location.href`) == "complete"+b.base+path
	})
}

// paused waits for the request whose URL holds part to pause.
func (b *factBrowser) paused(part string) (p factPause) {
	b.t.Helper()
	b.until("a pause of "+part, func() bool {
		n := slices.IndexFunc(b.pauses, func(p factPause) bool { return strings.Contains(p.url, part) })
		if n >= 0 {
			p = b.pauses[n]
		}
		return n >= 0
	})
	return p
}

func (b *factBrowser) resume(p factPause) error {
	b.t.Helper()
	_, err := b.call(p.session, "Fetch.continueRequest", proto.FetchContinueRequest{RequestID: proto.FetchRequestID(p.id)})
	return err
}

// wantOnce wants the server to get request once, and not again.
func (b *factBrowser) wantOnce(request string) {
	b.t.Helper()
	eventually(b.t, request+" to reach the server", func() bool { return b.site.count(request) > 0 })
	time.Sleep(quiet)
	if n := b.site.count(request); n != 1 {
		b.t.Errorf("the server got %s %d times", request, n)
	}
}

// bothBrowsers runs fn for a local browser, which has site isolation off, and
// for a web-only one.
func bothBrowsers(t *testing.T, fn func(t *testing.T, webOnly bool)) {
	t.Run("local", func(t *testing.T) { fn(t, false) })
	t.Run("web-only", func(t *testing.T) { fn(t, true) })
}

// Where the requests of a tab, its frames and their workers pause, each once.
func TestFetchFactSessions(t *testing.T) {
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		b := newFactBrowser(t, webOnly)
		b.open("/frames")
		for _, who := range []string{"same", "cross"} {
			eventually(t, "the nested worker of "+who, func() bool { return b.site.count("GET /by-nested?"+who) > 0 })
		}
		time.Sleep(quiet)
		b.mu.Lock()
		defer b.mu.Unlock()
		// The sessions, by what they are; the tab's are two.
		iframes, workers := map[string]bool{}, map[string]bool{}
		for id, s := range b.sessions {
			switch s.kind {
			case sourceIframe:
				iframes[id] = true
			case sourceWorker:
				workers[id] = true
			}
		}
		if got := len(iframes) == 1; got != webOnly {
			t.Errorf("%d frames have a session of their own", len(iframes))
		}
		onPage := func(s string) bool { return s == b.session }
		inFrame := onPage
		if webOnly {
			inFrame = func(s string) bool { return iframes[s] }
		}
		for _, want := range []struct {
			url string
			on  func(string) bool
		}{
			{"/frames", onPage},
			{"/frame?same", onPage}, {"/fetched?same", onPage}, {"/worker.js?same", onPage}, {"/by-worker?same", onPage},
			{"/frame?cross", onPage}, {"/fetched?cross", inFrame}, {"/worker.js?cross", inFrame}, {"/by-worker?cross", inFrame},
			{"/nested.js?same", nil}, {"/nested.js?cross", nil},
		} {
			var on []factPause
			for _, p := range b.pauses {
				if strings.HasSuffix(p.url, want.url) {
					on = append(on, p)
				}
			}
			var heard []factRequest
			for _, r := range b.requests {
				if strings.HasSuffix(r.url, want.url) {
					heard = append(heard, r)
				}
			}
			for _, r := range heard {
				t.Logf("%s: the log hears %s on a %s's session", want.url, r.id, b.sessions[r.session].kind)
			}
			if len(heard) == 0 {
				t.Errorf("%s: no session tells of it", want.url)
			}
			if want.on == nil {
				if len(on) != 0 {
					t.Errorf("%s paused: %+v", want.url, on)
				}
				continue
			}
			if len(on) != 1 || !want.on(on[0].session) {
				t.Errorf("%s paused on %+v; the tab's session is %s, the frames' %v, the workers' %v", want.url, on, b.session, iframes, workers)
				continue
			}
			if !slices.ContainsFunc(heard, func(r factRequest) bool { return r.id == on[0].network }) {
				t.Errorf("%s paused as %s, and the log hears of %+v", want.url, on[0].network, heard)
			}
			if strings.HasPrefix(want.url, "/by-worker") && !workers[heard[0].session] {
				t.Errorf("%s is told of on %s, no worker's session", want.url, heard[0].session)
			}
		}
		for _, p := range b.pauses {
			if strings.Contains(p.url, "/by-nested") {
				t.Logf("%s paused on a %s's session", p.url, b.sessions[p.session].kind)
			}
		}
	})
}

// A WebSocket's handshake does not pause. Whether a CORS preflight does is
// only told: the rules for OPTIONS hold either way.
func TestFetchFactSocketAndPreflight(t *testing.T) {
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		b := newFactBrowser(t, webOnly)
		b.eval(b.session, `new Promise(done => { const s = new WebSocket(location.origin.replace('http', 'ws') + '/socket'); s.onclose = () => done('') })`)
		if b.site.count("GET /socket") != 1 {
			t.Error("the server got no handshake")
		}
		host, port, _ := net.SplitHostPort(strings.TrimPrefix(b.base, "http://"))
		b.eval(b.session, fmt.Sprintf(`fetch('http://%s:%s/cors', {method: 'POST', body: '{}', headers: {'Content-Type': 'application/json'}}).then(r => r.text())`, otherHost(host), port))
		b.wantOnce("POST /cors")
		b.mu.Lock()
		defer b.mu.Unlock()
		if b.sockets == 0 {
			t.Error("no session told of the WebSocket")
		}
		preflights := 0
		for _, p := range b.pauses {
			if strings.Contains(p.url, "/socket") {
				t.Errorf("the handshake paused: %+v", p)
			}
			if p.method == http.MethodOptions {
				preflights++
			}
		}
		t.Logf("recorded: the preflight paused %d times, and the server got it %d times", preflights, b.site.count("OPTIONS /cors"))
	})
}

// A paused POST at the browser's end. Failed with Aborted first, or with the
// browser killed, it never reaches the server. With nothing done it can.
func TestFetchFactBrowserEnds(t *testing.T) {
	const closes = 10
	const request = "POST /save?held"
	hold := func(t *testing.T, webOnly bool) (*factBrowser, factPause) {
		b := newFactBrowser(t, webOnly, "held")
		b.eval(b.session, `fetch('/save?held', {method: 'POST', body: 'x'}).catch(() => {}); ''`)
		return b, b.paused("held")
	}
	exited := func(b *factBrowser) {
		b.t.Helper()
		if !waitExited(b.launcher, cleanupWait) {
			b.t.Fatal("the browser did not exit")
		}
		time.Sleep(quiet / 5) // for the server to read what was sent
	}
	// Each close is a test of its own: its server and its hosts end with it.
	each := func(t *testing.T, name string, fn func(t *testing.T)) {
		t.Run(name, func(t *testing.T) {
			for n := range closes {
				t.Run(fmt.Sprint(n+1), fn)
			}
		})
	}
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		each(t, "aborted before Browser.close", func(t *testing.T) {
			b, p := hold(t, webOnly)
			b.must(p.session, "Fetch.failRequest", proto.FetchFailRequest{RequestID: proto.FetchRequestID(p.id), ErrorReason: proto.NetworkErrorReasonAborted})
			if err := b.browser.Close(); err != nil {
				t.Fatal(err)
			}
			exited(b)
			if n := b.site.count(request); n != 0 {
				t.Errorf("the server got the POST %d times", n)
			}
		})
		each(t, "killed", func(t *testing.T) {
			b, _ := hold(t, webOnly)
			b.launcher.Kill()
			exited(b)
			if n := b.site.count(request); n != 0 {
				t.Errorf("the server got the POST %d times", n)
			}
		})
		sent := 0
		each(t, "Browser.close alone", func(t *testing.T) {
			b, _ := hold(t, webOnly)
			if err := b.browser.Close(); err != nil {
				t.Fatal(err)
			}
			exited(b)
			sent += b.site.count(request)
		})
		t.Logf("recorded: the server got the POST at %d of %d closes", sent, closes)
	})
}

// sendThree sends a beacon, a keepalive POST and a plain one from session, and
// waits until they are paused.
func (b *factBrowser) sendThree(session string) []factPause {
	b.t.Helper()
	b.eval(session, `navigator.sendBeacon('/held?beacon', 'b');
		fetch('/held?keepalive', {method: 'POST', keepalive: true, body: 'k'}).catch(() => {});
		fetch('/held?plain', {method: 'POST', body: 'p'}).catch(() => {}); ''`)
	return []factPause{b.paused("held?beacon"), b.paused("held?keepalive"), b.paused("held?plain")}
}

// letGo continues each, whose session has ended, and wants what Chrome then
// does by itself.
func (b *factBrowser) letGo(held []factPause) {
	b.t.Helper()
	b.until("the session to end", func() bool { return b.ended[held[0].session] })
	for _, p := range held {
		if err := b.resume(p); !errors.Is(err, rodcdp.ErrSessionNotFound) {
			b.t.Errorf("continuing %s: %v", p.url, err)
		}
	}
	b.wantOnce("POST /held?beacon")
	b.wantOnce("POST /held?keepalive")
	b.t.Logf("recorded: the server got the plain POST %d times", b.site.count("POST /held?plain"))
}

func TestFetchFactTabCloses(t *testing.T) {
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		b := newFactBrowser(t, webOnly, "held")
		// Another tab keeps the browser up.
		b.must("", "Target.createTarget", proto.TargetCreateTarget{URL: "about:blank"})
		held := b.sendThree(b.session)
		b.must("", "Target.closeTarget", proto.TargetCloseTarget{TargetID: proto.TargetTargetID(b.tab)})
		b.letGo(held)
	})
}

// A cross-site frame has a session of its own in a web-only browser alone.
func TestFetchFactFrameIsRemoved(t *testing.T) {
	b := newFactBrowser(t, true, "held")
	b.open("/frames")
	b.site.waitFor(t, "GET /fetched?cross")
	var frame string
	b.until("the frame's session", func() bool {
		for id, s := range b.sessions {
			if s.kind == sourceIframe {
				frame = id
			}
		}
		return frame != ""
	})
	held := b.sendThree(frame)
	for _, p := range held {
		if p.session != frame {
			t.Errorf("%s paused on %s, not on the frame's session", p.url, p.session)
		}
	}
	b.eval(b.session, `document.getElementById('cross').remove(); ''`)
	b.letGo(held)
}

// A frame that had a process of its own and goes back to the page's: what its new
// document fetches pauses nowhere, so no hold, mock or block acts on it. Chrome
// gives that document the way to the network that the frame's session had, which
// ends. That is only told, because it is a limit and nothing relies on it.
func TestFetchFactFrameMovesBack(t *testing.T) {
	b := newFactBrowser(t, true)
	b.open("/frames")
	b.site.waitFor(t, "GET /fetched?cross")
	b.eval(b.session, `document.getElementById('cross').src = '/asks'; ''`)
	b.until("the frame's session to end", func() bool {
		for id, s := range b.sessions {
			if s.kind == sourceIframe && b.ended[id] {
				return true
			}
		}
		return false
	})
	eventually(t, "the frame's new page", func() bool {
		return b.eval(b.session, `(() => { try { const d = document.getElementById('cross').contentDocument;
			return d.readyState + d.location.pathname } catch { return '' } })()`) == "complete/asks"
	})
	b.eval(b.session, `document.getElementById('cross').contentWindow.postMessage("fetch('/fetched?back')", '*'); ''`)
	b.site.waitFor(t, "GET /fetched?back")
	b.mu.Lock()
	defer b.mu.Unlock()
	if slices.ContainsFunc(b.pauses, func(p factPause) bool { return strings.HasSuffix(p.url, "/fetched?back") }) {
		t.Log("recorded: good news, the request paused. When it does each time, take the limit out of rest.md (Held requests), and hold such a request in TestHoldBrowserCrossSiteFrames")
	} else {
		t.Log("recorded: the request paused nowhere, and the server got it")
	}
}

func (s *fetchSite) waitFor(t *testing.T, request string) {
	t.Helper()
	eventually(t, request, func() bool { return s.count(request) > 0 })
}

func TestFetchFactDisableLetsGo(t *testing.T) {
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		b := newFactBrowser(t, webOnly, "held")
		b.eval(b.session, `window.done = fetch('/save?held', {method: 'POST'}).then(r => r.text()); ''`)
		b.paused("held")
		b.must(b.session, "Fetch.disable", nil)
		if got := b.eval(b.session, `window.done`); got != "ok" {
			t.Errorf("the request answered %q", got)
		}
		b.wantOnce("POST /save?held")
	})
}

// Requests Chrome no longer has once the page gave them up.
func TestFetchFactGone(t *testing.T) {
	wantGone := func(b *factBrowser, p factPause) {
		b.t.Helper()
		if err := b.resume(p); !errors.Is(err, errInterceptionGone) {
			b.t.Errorf("continuing %s: %v", p.url, err)
		}
		time.Sleep(quiet)
		if n := b.site.count("GET /save?held"); n != 0 {
			b.t.Errorf("the server got it %d times", n)
		}
	}
	const plain = `fetch('/save?held').catch(() => {}); ''`
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		t.Run("reloaded", func(t *testing.T) {
			b := newFactBrowser(t, webOnly, "held")
			b.eval(b.session, plain)
			p := b.paused("held")
			b.reload()
			wantGone(b, p)
		})
		// A no-store page cannot enter the back/forward cache, so it ends here.
		t.Run("navigated away from a no-store page", func(t *testing.T) {
			b := newFactBrowser(t, webOnly, "held")
			b.eval(b.session, plain)
			p := b.paused("held")
			b.open("/?next")
			wantGone(b, p)
		})
		t.Run("crashed", func(t *testing.T) {
			b := newFactBrowser(t, webOnly, "held")
			b.eval(b.session, plain)
			p := b.paused("held")
			b.post(b.session, "Page.crash", nil) // never answered
			for start := time.Now(); ; time.Sleep(10 * time.Millisecond) {
				b.mu.Lock()
				crashed := b.crashed
				b.mu.Unlock()
				if crashed {
					break
				}
				if time.Since(start) > crashTold {
					t.Fatal("Chrome did not tell of the crash")
				}
			}
			wantGone(b, p)
		})
	})
}

// Chrome tells of an abort with loadingFailed, and may still have the request
// for a moment then: continuing it at once is taken, or answers that it is gone.
func TestFetchFactAborted(t *testing.T) {
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		b := newFactBrowser(t, webOnly, "held")
		const aborts = 20
		taken, sent := 0, 0
		for n := range aborts {
			path := fmt.Sprintf("/save?held=%d.", n)
			b.eval(b.session, fmt.Sprintf(`window.stop = new AbortController();
				fetch(%q, {method: 'POST', body: 'x', signal: stop.signal}).catch(() => {}); ''`, path))
			p := b.paused(path)
			b.eval(b.session, `stop.abort(); ''`)
			canceled := false
			b.until("loadingFailed", func() (told bool) { canceled, told = b.failed[p.network]; return told })
			if !canceled {
				t.Errorf("%s: loadingFailed does not say canceled", path)
			}
			if err := b.resume(p); err == nil {
				taken++
			} else if !errors.Is(err, errInterceptionGone) {
				t.Errorf("continuing %s: %v", path, err)
			}
		}
		time.Sleep(quiet)
		for n := range aborts {
			sent += b.site.count(fmt.Sprintf("POST /save?held=%d.", n))
		}
		t.Logf("recorded: Chrome took the continue of %d of %d aborted POSTs, and the server got %d", taken, aborts, sent)
	})
}

func (b *factBrowser) reload() {
	b.t.Helper()
	b.eval(b.session, `window.old = true; ''`)
	b.must(b.session, "Page.reload", nil)
	eventually(b.t, "the reload", func() bool {
		return b.eval(b.session, `String(!window.old && document.readyState === 'complete')`) == "true"
	})
}

// Requests that stay paused though their page or worker is gone.
func TestFetchFactStillPaused(t *testing.T) {
	const (
		plain     = `fetch('/held', {method: 'POST', body: 'p'}).catch(() => {}); ''`
		keepalive = `fetch('/held', {method: 'POST', keepalive: true, body: 'k'}).catch(() => {}); ''`
		beacon    = `navigator.sendBeacon('/held', 'b'); ''`
	)
	away := func(b *factBrowser) { b.open("/?next") }
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		for _, c := range []struct {
			name, script string
			leave        func(*factBrowser)
		}{
			// The page goes to the back/forward cache with its fetch.
			{"a plain fetch of a cacheable page, navigated away", plain, away},
			{"a keepalive fetch, navigated away", keepalive, away},
			{"a keepalive fetch, reloaded", keepalive, (*factBrowser).reload},
			{"a beacon, navigated away", beacon, away},
		} {
			t.Run(c.name, func(t *testing.T) {
				b := newFactBrowser(t, webOnly, "/held")
				if strings.Contains(c.name, "cacheable") {
					b.open("/cacheable")
				}
				b.eval(b.session, c.script)
				p := b.paused("/held")
				c.leave(b)
				if err := b.resume(p); err != nil {
					t.Errorf("continuing it: %v", err)
				}
			})
		}
		t.Run("the script of a terminated worker", func(t *testing.T) {
			b := newFactBrowser(t, webOnly, "/worker.js")
			b.eval(b.session, `window.w = new Worker('/worker.js?held'); ''`)
			p := b.paused("/worker.js")
			b.eval(b.session, `w.terminate(); ''`)
			time.Sleep(quiet)
			b.mu.Lock()
			if _, failed := b.failed[p.network]; failed {
				t.Error("loadingFailed came while it was paused")
			}
			b.mu.Unlock()
			if err := b.resume(p); err != nil {
				t.Errorf("continuing it: %v", err)
			}
		})
	})
}

func TestFetchFactWorkerHasNoFetch(t *testing.T) {
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		b := newFactBrowser(t, webOnly)
		b.eval(b.session, `window.w = new Worker('/worker.js?one'); ''`)
		b.site.waitFor(t, "GET /by-worker?one")
		var worker string
		b.until("the worker's session", func() bool {
			for id, s := range b.sessions {
				if s.kind == sourceWorker && b.sessions[s.parent].kind == sourcePage {
					worker = id
				}
			}
			return worker != ""
		})
		_, err := b.call(worker, "Fetch.enable", nil)
		var refused *rodcdp.Error
		if !errors.As(err, &refused) || refused.Code != -32601 {
			t.Errorf("Fetch.enable on a worker's session: %v", err)
		}
	})
}

// A status Chrome has no phrase for needs one.
func TestFetchFactStatusNeedsPhrase(t *testing.T) {
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		b := newFactBrowser(t, webOnly, "held")
		for _, status := range []int{299, 520} {
			path := fmt.Sprintf("/held/%d", status)
			b.eval(b.session, fmt.Sprintf(`window.done = fetch(%q).then(r => r.status + ' ' + r.statusText); ''`, path))
			p := b.paused(path)
			answer := proto.FetchFulfillRequest{RequestID: proto.FetchRequestID(p.id), ResponseCode: status, Body: []byte{}}
			_, err := b.call(p.session, "Fetch.fulfillRequest", answer)
			var refused *rodcdp.Error
			if !errors.As(err, &refused) || errors.Is(err, errInterceptionGone) {
				t.Errorf("status %d without a phrase: %v", status, err)
			}
			t.Logf("status %d without a phrase: %v", status, err)
			answer.ResponsePhrase = "Of its own"
			b.must(p.session, "Fetch.fulfillRequest", answer)
			if got, want := b.eval(b.session, `window.done`), fmt.Sprintf("%d Of its own", status); got != want {
				t.Errorf("the page got %q, want %q", got, want)
			}
		}
	})
}

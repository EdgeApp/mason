//go:build !windows

package cdp

// maestro-d: the network log of a real Chromium.

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/proto"
)

// logSite serves the pages of these tests. "OTHER" in a page is the site's
// address under another host name, which is another site to the browser.
func logSite(t *testing.T) *httptest.Server {
	t.Helper()
	pages := map[string]string{
		"/": `<!doctype html><title>log</title><body style="margin:0"><button style="width:200px;height:80px" onclick="this.textContent='tapped'">Tap</button>`,
		"/kinds": `<!doctype html><iframe src="/frame?same"></iframe><iframe src="OTHER/frame?cross"></iframe><script>
			new Worker('/worker.js'); new SharedWorker('/shared.js');
			navigator.serviceWorker && navigator.serviceWorker.register('/service.js');</script>`,
		"/frame":      `<!doctype html><script>fetch('/from'+location.search)</script>`,
		"/popup":      `<!doctype html><script>fetch('/from?popup')</script>`,
		"/tenframes":  `<!doctype html>` + strings.Repeat(`<iframe src="OTHER/frame?cross"></iframe>`, 10),
		"/partial":    `<!doctype html><script>fetch('/part?type=text/plain&frame')</script>`,
		"/hanging":    `<!doctype html><script>fetch('/hang?frame')</script>`,
		"/worker.js":  `fetch('/from?worker')`,
		"/shared.js":  `fetch('/from?shared')`,
		"/service.js": `fetch('/from?service')`,
		"/quick.js":   `fetch('/json').then(r => r.text()).then(() => postMessage(1))`,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		page, ok := pages[r.URL.Path]
		if !ok {
			fmt.Fprint(w, "ok")
			return
		}
		w.Header().Set("Content-Type", "text/html")
		if strings.HasSuffix(r.URL.Path, ".js") {
			w.Header().Set("Content-Type", "text/javascript")
		}
		host, port, _ := net.SplitHostPort(r.Host)
		fmt.Fprint(w, strings.ReplaceAll(page, "OTHER", "http://"+otherHost(host)+":"+port))
	})
	mux.HandleFunc("/hang", func(_ http.ResponseWriter, r *http.Request) { // answers nothing
		_, _ = io.Copy(io.Discard, r.Body) // or the server never hears the browser hang up
		<-r.Context().Done()
	})
	mux.HandleFunc("/part", func(w http.ResponseWriter, r *http.Request) { // never ends its answer
		w.Header().Set("Content-Type", r.URL.Query().Get("type"))
		fmt.Fprint(w, "/* */")
		_ = http.NewResponseController(w).Flush()
		<-r.Context().Done()
	})
	mux.HandleFunc("/nothing", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	mux.HandleFunc("/json", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"a":1}`)
	})
	mux.HandleFunc("/cors", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "content-type")
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		time.Sleep(200 * time.Millisecond)
		w.WriteHeader(http.StatusCreated)
		fmt.Fprint(w, "made")
	})
	mux.HandleFunc("/bytes/", func(w http.ResponseWriter, r *http.Request) {
		var mb int
		fmt.Sscanf(r.URL.Path, "/bytes/%d", &mb)
		w.Header().Set("Content-Type", "text/plain")
		chunk := strings.Repeat("b", 1<<20)
		for range mb {
			fmt.Fprint(w, chunk)
		}
	})
	mux.HandleFunc("/pixel", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "image/svg+xml")
		fmt.Fprint(w, `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>`)
	})
	mux.HandleFunc("/frames", func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		payload := []byte(strings.Repeat("f", 256<<10))
		for range 100 {
			if c.Write(ctx, websocket.MessageText, payload) != nil {
				return
			}
		}
		_, _, _ = c.Read(ctx)
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(func() {
		srv.CloseClientConnections() // or Close waits for what /hang holds
		srv.Close()
	})
	return srv
}

// crashTold bounds the wait for Chrome to tell of a crash. On a slow Linux
// machine that has taken 7 s and more.
const crashTold = 30 * time.Second

const otherTestSite = "other.test"

// thirdTestSite is one more, whose hosts a web-only browser reaches too.
const thirdTestSite = "third.test"

// otherHost is the other site of a test server the browser knows as host.
func otherHost(host string) string {
	if host == "127.0.0.1" {
		return "localhost"
	}
	return "frames." + otherTestSite
}

func logDriver(t *testing.T, cfg Config) *Driver {
	t.Helper()
	cfg.Headless = true
	d, err := New(cfg)
	if err != nil {
		t.Fatalf("start the browser: %v", err)
	}
	t.Cleanup(func() { _ = d.Close() })
	d.SetFindTimeout(5000)
	return d
}

// logged waits for an entry of type kind whose URL holds url.
func logged(t *testing.T, d *Driver, kind, url string) netEntry {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		found, _, _, _ := d.netlog.snapshot(networkFilter{types: []string{kind}}, 1<<40)
		for _, e := range found {
			if strings.Contains(e.URL, url) {
				return e
			}
		}
		if time.Now().After(deadline) {
			all, _, _, _ := d.netlog.snapshot(networkFilter{}, 1<<40)
			for _, e := range all {
				t.Logf("%d %s %s %s tab %d", e.Seq, e.Type, e.URL, e.Source, e.Tab)
			}
			t.Fatalf("no %s of %s", kind, url)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func js(t *testing.T, d *Driver, script string, args ...any) string {
	t.Helper()
	res, err := d.page.Timeout(20*time.Second).Eval(script, args...)
	if err != nil {
		t.Fatalf("%s: %v", script, err)
	}
	return res.Value.String()
}

// R10 and R11, on a local browser, which has site isolation off.
func TestNetworkLogBrowserSources(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/kinds"})
	for url, want := range map[string]string{
		"/kinds": "page", "/from?same": "iframe", "/from?cross": "iframe", "/from?worker": "worker",
		"/from?shared": "shared_worker", "/from?service": "service_worker",
	} {
		e := logged(t, d, "request", url)
		wantTab := 1
		if want == "shared_worker" || want == "service_worker" {
			wantTab = 0
		}
		if e.Source != want || e.Tab != wantTab {
			t.Errorf("%s: source %q, tab %d; want %q, %d", url, e.Source, e.Tab, want, wantTab)
		}
	}
	js(t, d, `() => { window.open('/popup') }`)
	for _, url := range []string{"/popup", "/from?popup"} {
		if e := logged(t, d, "request", url); e.Source != "page" || e.Tab != 2 {
			t.Errorf("%s: source %q, tab %d", url, e.Source, e.Tab)
		}
	}
}

// isolatedDriver opens path of logSite with site isolation on, as a leased
// browser has it. base is the site's address, other that of the frames of
// another site.
func isolatedDriver(t *testing.T, path string, keep ...NetworkLogConfig) (d *Driver, base, other string) {
	t.Helper()
	base, other = isolatedHosts(t, logSite(t))
	cfg := Config{WebOnly: true, URL: base + path}
	if len(keep) > 0 {
		cfg.NetworkLog = keep[0]
	}
	return logDriver(t, cfg), base, other
}

// isolatedHosts gives srv two names of two sites, which a web-only browser
// reaches it by.
func isolatedHosts(t *testing.T, srv *httptest.Server) (base, other string) {
	t.Helper()
	name, _ := fakeWebHost(t, srv)
	lookup := webGuardLookup
	webGuardLookup = func(ctx context.Context, host string) ([]net.IPAddr, error) {
		if strings.HasSuffix(host, "."+otherTestSite) || strings.HasSuffix(host, "."+thirdTestSite) {
			host = name
		}
		return lookup(ctx, host)
	}
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	return "http://" + name + ":" + port, "http://" + otherHost(name) + ":" + port
}

// R10 with site isolation on.
func TestNetworkLogBrowserSourcesWebOnly(t *testing.T) {
	d, base, _ := isolatedDriver(t, "/kinds")
	for url, want := range map[string]string{"/kinds": "page", "/from?same": "iframe", "/from?cross": "iframe", "/from?worker": "worker"} {
		if e := logged(t, d, "request", url); e.Source != want || e.Tab != 1 {
			t.Errorf("%s: source %q, tab %d; want %q, 1", url, e.Source, e.Tab, want)
		}
		if e := logged(t, d, "response", url); e.Status != 200 {
			t.Errorf("%s answered %d", url, e.Status)
		}
	}

	// R12's last case: many frames' sessions end at once while conditions
	// are held and a held tab has a dialog open.
	hold := &flow.SetNetworkConditionsStep{Latency: 1, DownloadSpeed: -1, UploadSpeed: -1}
	if r := d.setNetworkConditions(hold); !r.Success {
		t.Fatal(r.Error)
	}
	if r := d.openTab(&flow.OpenTabStep{URL: base + "/tenframes", TabLabel: "frames"}); !r.Success {
		t.Fatal(r.Error)
	}
	if r := d.setNetworkConditions(hold); !r.Success {
		t.Fatal(r.Error)
	}
	if r := d.mockNetwork(&flow.MockNetworkStep{URL: "*/mocked", Response: flow.MockResponseSpec{Body: "mock"}}); !r.Success {
		t.Fatal(r.Error)
	}
	var first = d.page
	pages, err := d.browser.Pages()
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range pages {
		if p.TargetID != first.TargetID {
			if _, err := p.Eval(`() => { setTimeout(() => confirm('held'), 0) }`); err != nil {
				t.Fatal(err)
			}
		}
	}
	js(t, d, `() => document.querySelectorAll('iframe').forEach(f => f.remove())`)
	start := time.Now()
	if got := js(t, d, `() => fetch('/mocked').then(r => r.text())`); got != "mock" {
		t.Errorf("the mocked request answered %q", got)
	}
	if took := time.Since(start); took > time.Second {
		t.Errorf("a mocked request took %s while the frames ended", took)
	}
}

// R12
func TestNetworkLogBrowserMarksAndOffline(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	d.mockNetwork(&flow.MockNetworkStep{URL: "*/mocked", Response: flow.MockResponseSpec{Status: 202}})
	d.blockNetwork(&flow.BlockNetworkStep{Patterns: []string{"*/blocked"}})
	js(t, d, `() => Promise.allSettled([fetch('/mocked'), fetch('/blocked'), fetch('/plain')]).then(() => '')`)
	if e := logged(t, d, "response", "/mocked"); !e.Mocked || e.Status != 202 {
		t.Errorf("mocked answer: %+v", e)
	}
	if !logged(t, d, "request", "/mocked").Mocked || !logged(t, d, "request", "/blocked").Blocked {
		t.Error("a request is not marked")
	}
	if e := logged(t, d, "failed", "/blocked"); !e.Blocked || e.BlockedReason == "" {
		t.Errorf("blocked failure: %+v", e)
	}
	if e := logged(t, d, "response", "/plain"); e.Mocked {
		t.Error("a plain answer is marked")
	}

	if r := d.setNetworkConditions(&flow.SetNetworkConditionsStep{Offline: true}); !r.Success {
		t.Fatal(r.Error)
	}
	const offline = `() => fetch('/plain').then(() => 'fetched', () => 'failed').then(r => r + ' ' + navigator.onLine)`
	if got := js(t, d, offline); got != "failed false" {
		t.Fatalf("offline: %s", got)
	}
	js(t, d, `() => { window.w = window.open('about:blank') }`)
	time.Sleep(300 * time.Millisecond)
	js(t, d, `() => { window.w.close() }`)
	deadline := time.Now().Add(5 * time.Second)
	time.Sleep(300 * time.Millisecond)
	for js(t, d, `() => navigator.onLine`) != "false" {
		if time.Now().After(deadline) {
			t.Fatal("the page is online after its popup closed")
		}
		time.Sleep(50 * time.Millisecond)
	}
	if got := js(t, d, offline); got != "failed false" {
		t.Errorf("offline after a popup closed: %s", got)
	}
}

// A URL that redirects to itself, mocked from its second hop on: the first
// hop stays unmarked, whichever the log hears of first.
func TestNetworkLogBrowserMarksARedirectToItself(t *testing.T) {
	var d *Driver
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/me" {
			w.Header().Set("Content-Type", "text/html")
			fmt.Fprint(w, "<!doctype html><title>me</title>")
			return
		}
		d.mockNetwork(&flow.MockNetworkStep{URL: "*/me", Response: flow.MockResponseSpec{Status: 202}})
		http.Redirect(w, r, "/me", http.StatusFound)
	}))
	t.Cleanup(srv.Close)
	d = logDriver(t, Config{URL: srv.URL + "/"})
	d.mockNetwork(&flow.MockNetworkStep{URL: "*/other", Response: flow.MockResponseSpec{Status: 200}})
	for range 5 {
		d.netlog.clear()
		d.fetch.mu.Lock()
		d.fetch.mocks = nil
		d.fetch.mu.Unlock()
		js(t, d, `() => fetch('/me').then(r => String(r.status))`)
		logged(t, d, "response", "/me")
		var got []netEntry
		for deadline := time.Now().Add(5 * time.Second); len(got) < 4 && time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			got, _, _, _ = d.netlog.snapshot(networkFilter{url: "*/me"}, 1<<40)
		}
		if types(got) != "request response request response" || got[0].Mocked || got[1].Mocked || !got[2].Mocked || !got[3].Mocked || got[3].Status != 202 {
			t.Fatalf("entries: %+v", got)
		}
	}
}

// R13
func TestNetworkLogBrowserBodies(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/", NetworkLog: NetworkLogConfig{Bodies: true}})
	js(t, d, `() => Promise.all(['/json', '/bytes/3', '/bytes/12'].map(u => fetch(u).then(r => r.text()))).then(() => '')`)
	js(t, d, `() => new Promise(done => { const i = new Image(); i.onload = i.onerror = () => done(''); i.src = '/pixel' })`)
	body := func(url string) netEntry {
		t.Helper()
		var e netEntry
		for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(10 * time.Millisecond) {
			if e = logged(t, d, "response", url); e.Body != nil || e.BodyError != "" {
				break
			}
		}
		return e
	}
	if e := body("/json"); e.Body == nil || *e.Body != `{"a":1}` {
		t.Errorf("a JSON body: %+v", e)
	}
	if e := body("/bytes/3"); e.Body == nil || len(*e.Body) != 1<<20 || !e.BodyTruncated {
		t.Errorf("a 3 MB body: truncated %v, error %q", e.BodyTruncated, e.BodyError)
	}
	if e := body("/bytes/12"); e.Body != nil || e.BodyError == "" {
		t.Errorf("a 12 MB body: %v bytes, error %q", e.Body != nil, e.BodyError)
	}
	if e := logged(t, d, "response", "/pixel"); e.Body != nil || e.BodyError != "" {
		t.Errorf("an image: %+v", e)
	}
	// Workers ended right after their fetch leave no reader stuck.
	js(t, d, `() => Promise.all([...Array(10)].map(() => new Promise(done => {
		const w = new Worker('/quick.js'); w.onmessage = () => { w.terminate(); done() } }))).then(() => '')`)
	js(t, d, `() => fetch('/json?after').then(r => r.text())`)
	start := time.Now()
	if e := body("/json?after"); e.Body == nil {
		t.Errorf("a body after the workers ended: %+v", e)
	}
	if took := time.Since(start); took > time.Second {
		t.Errorf("it took %s", took)
	}
}

// The waits answer a cross-origin POST, not the preflight Chrome sends first.
func TestNetworkWaitBrowserPassesOverAPreflight(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/", NetworkLog: NetworkLogConfig{Bodies: true}})
	other := strings.Replace(srv.URL, "127.0.0.1", "localhost", 1)
	js(t, d, `u => { setTimeout(() => fetch(u, {method: 'POST', body: '{}', headers: {'Content-Type': 'application/json'}}), 300); return '' }`, other+"/cors")
	s := response("*/cors", 10_000)
	s.Body = true
	if w := readWait(t, d.WaitForResponse(s, core.MaxNetworkData)); w.Request.Method != "POST" || w.Response.Status != 201 || w.Response.Body == nil || *w.Response.Body != "made" {
		t.Errorf("live: %+v %+v", w.Request, w.Response)
	}
	s = response("*/cors", 10_000)
	s.Since = "0"
	if w := readWait(t, d.WaitForResponse(s, core.MaxNetworkData)); w.Response.Status != 201 {
		t.Errorf("since: %+v", w.Response)
	}
	s.Method = "OPTIONS"
	if w := readWait(t, d.WaitForResponse(s, core.MaxNetworkData)); w.Response.Status != 204 {
		t.Errorf("the preflight by its method: %+v", w.Response)
	}
}

func TestNetworkLogBrowserNoBodies(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	js(t, d, `() => fetch('/json', {method: 'POST', body: 'sent', headers: {Authorization: 'Bearer x'}}).then(r => r.text())`)
	if e := logged(t, d, "request", "/json"); e.PostData == nil || *e.PostData != "sent" || e.Method != "POST" || e.Headers["Authorization"] != "Bearer x" {
		t.Errorf("request: %+v", e)
	}
	time.Sleep(200 * time.Millisecond)
	if e := logged(t, d, "response", "/json"); e.Body != nil || e.BodyError != "" || !*e.Finished {
		t.Errorf("with bodies off: %+v", e)
	}
}

// R14 and R20
func TestNetworkLogBrowserTabsAndClose(t *testing.T) {
	srv := logSite(t)
	before := recorderGoroutines() // of a driver another test left open
	d := logDriver(t, Config{URL: srv.URL + "/"})
	stop := make(chan struct{})
	read := make(chan struct{})
	go func() { // a read beside openTab
		defer close(read)
		for {
			select {
			case <-stop:
				return
			default:
				_, _ = d.netlog.read(networkFilter{}, maxReadBytes, true)
			}
		}
	}()
	if r := d.openTab(&flow.OpenTabStep{URL: srv.URL + "/popup", TabLabel: "second"}); !r.Success {
		t.Fatal(r.Error)
	}
	close(stop)
	<-read
	for _, url := range []string{"/popup", "/from?popup"} {
		if e := logged(t, d, "request", url); e.TabLabel != "second" || e.Tab != 2 {
			t.Errorf("%s: tab %d, label %q", url, e.Tab, e.TabLabel)
		}
	}
	js(t, d, `() => { setTimeout(() => alert('hello'), 0) }`)
	if r := d.Execute(&flow.TakeScreenshotStep{BaseStep: flow.BaseStep{StepType: flow.StepTakeScreenshot}}); !r.Success {
		t.Fatalf("a screenshot with a dialog: %v", r.Error)
	}
	if r := d.closeTab(); !r.Success {
		t.Fatal(r.Error)
	}
	if e := logged(t, d, "request", "/popup"); e.TabLabel != "second" {
		t.Errorf("after closeTab the label is %q", e.TabLabel)
	}
	if e := logged(t, d, "request", srv.URL+"/"); e.TabLabel != "" || e.Tab != 1 {
		t.Errorf("the first tab: %d %q", e.Tab, e.TabLabel)
	}
	if err := d.Close(); err != nil {
		t.Fatal(err)
	}
	left := func() (stacks []string) {
		for id, stack := range recorderGoroutines() {
			if _, ok := before[id]; !ok {
				stacks = append(stacks, stack)
			}
		}
		return stacks
	}
	for deadline := time.Now().Add(5 * time.Second); len(left()) > 0; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("the recorder left goroutines:\n%s", strings.Join(left(), "\n\n"))
		}
	}
}

// recorderGoroutines are the running goroutines of network recorders and
// their clients, by "goroutine <id>".
func recorderGoroutines() map[string]string {
	buf := make([]byte, 4<<20)
	found := map[string]string{}
	for _, stack := range strings.Split(string(buf[:runtime.Stack(buf, true)]), "\n\n") {
		if strings.Contains(stack, "networkRecorder") || strings.Contains(stack, "newRecordingClient") {
			id, _, _ := strings.Cut(stack, " [")
			found[id] = stack
		}
	}
	return found
}

// R19
func TestNetworkLogBrowserBusySocket(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	limit := 5 * time.Second
	if raceDetector { // it makes decoding the 25 MB of frames many times slower
		limit = 30 * time.Second
	}
	js(t, d, `() => { window.ws = new WebSocket('ws://' + location.host + '/frames') }`)
	start := time.Now()
	if r := d.Execute(&flow.TapOnStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOn}, Selector: flow.Selector{Text: "Tap"}}); !r.Success {
		t.Fatalf("a tap beside the socket: %v", r.Error)
	}
	if took := time.Since(start); took > limit {
		t.Errorf("the tap took %s", took)
	}
	frames := 0
	for deadline := time.Now().Add(30 * time.Second); frames < 100 && time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		frames = 0
		found, _, _, _ := d.netlog.snapshot(networkFilter{types: []string{"webSocket"}}, 1<<40)
		for _, e := range found {
			if e.Event == "frameReceived" {
				frames++
				if len(*e.Payload) != DefaultNetworkLogPayload || !e.PayloadTruncated {
					t.Fatalf("a frame of %d bytes, truncated %v", len(*e.Payload), e.PayloadTruncated)
				}
			}
		}
	}
	if frames != 100 {
		t.Errorf("%d frames logged, want 100", frames)
	}
}

// S16: the log's steps accept a dialog left open, as getConsoleLogs does.
func TestNetworkLogBrowserStepsAcceptADialog(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	for _, step := range []flow.Step{
		&flow.GetNetworkLogStep{BaseStep: flow.BaseStep{StepType: flow.StepGetNetworkLog}},
		&flow.ClearNetworkLogStep{BaseStep: flow.BaseStep{StepType: flow.StepClearNetworkLog}},
	} {
		js(t, d, `() => { window.answer = undefined; setTimeout(() => { window.answer = confirm('held') }, 0) }`)
		time.Sleep(200 * time.Millisecond)
		var r *core.CommandResult
		switch s := step.(type) {
		case *flow.GetNetworkLogStep:
			r = d.GetNetworkLog(s, core.MaxNetworkData)
		case *flow.ClearNetworkLogStep:
			r = d.ClearNetworkLog(s)
		}
		if !r.Success {
			t.Fatal(r.Error)
		}
		if got := js(t, d, `() => window.answer`); got != "true" {
			t.Errorf("%s left the dialog: %s", step.Type(), got)
		}
	}
}

// W16: a confirm() that opens after a tap returned, whose answer sends the
// request: both waits accept it.
func TestNetworkWaitBrowserAcceptsADialog(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	const ask = `() => { setTimeout(() => { if (confirm('send?')) fetch('/json?asked', {method: 'POST'}) }, 200) }`
	js(t, d, ask)
	w := readWait(t, d.WaitForResponse(&flow.WaitForResponseStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForResponse, TimeoutMs: 15000}, URL: "*/json?asked", Method: "POST"}, core.MaxNetworkData))
	if w.Response == nil || w.Response.Status != 200 {
		t.Errorf("waitForResponse: %+v", w)
	}
	mark := d.netlog.position()
	js(t, d, ask)
	if r := d.WaitForNetworkIdle(idleStep(1000, 15000)); !r.Success {
		t.Fatal(r.Error)
	}
	if found, _, _, _ := d.netlog.snapshot(networkFilter{since: mark, types: []string{"response"}, url: "*/json?asked"}, 1<<40); len(found) != 1 {
		t.Errorf("%d answers after waitForNetworkIdle, want 1", len(found))
	}
}

// W18: requests a page left running do not count once it is gone.
func TestNetworkWaitBrowserIdleAfterLeaving(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	const pending = `() => { fetch('/hang?plain').catch(() => {}); fetch('/hang?keep', {method: 'POST', keepalive: true, body: 'k'}).catch(() => {}); navigator.sendBeacon('/hang?beacon', 'b') }`
	inFrame := `() => new Promise(done => { const f = document.createElement('iframe'); f.src = '/frame?w18'; f.onload = () => { f.contentWindow.fetch('/hang?inframe').catch(() => {}); done() }; document.body.append(f) })`
	for _, to := range []string{"same origin", "another origin", "about:blank", "reload"} {
		for how, start := range map[string]string{"page": pending, "iframe": inFrame} {
			// Its own site: Chrome opens six connections to a host at most,
			// and the ones left hanging here would hold up the next round.
			srv := logSite(t)
			if err := d.page.Navigate(srv.URL + "/?" + how); err != nil {
				t.Fatal(err)
			}
			if err := d.page.WaitLoad(); err != nil {
				t.Fatal(err)
			}
			mark := d.netlog.position()
			js(t, d, start)
			for deadline := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
				found, _, _, _ := d.netlog.snapshot(networkFilter{since: mark, types: []string{"request"}, url: "*/hang*"}, 1<<40)
				if len(found) == map[string]int{"page": 3, "iframe": 1}[how] {
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("%s: %d pending requests", how, len(found))
				}
			}
			var err error
			switch to {
			case "same origin":
				err = d.page.Navigate(srv.URL + "/?next")
			case "another origin":
				err = d.page.Navigate(strings.Replace(srv.URL, "127.0.0.1", "localhost", 1) + "/")
			case "reload":
				err = d.page.Reload()
			default:
				err = d.page.Navigate(to)
			}
			if err != nil {
				t.Fatalf("%s left for %s: %v", how, to, err)
			}
			if r := d.WaitForNetworkIdle(idleStep(300, 10000)); !r.Success {
				t.Errorf("%s left for %s: %v", how, to, r.Error)
			}
		}
	}
	if err := d.page.Navigate(srv.URL + "/?last"); err != nil {
		t.Fatal(err)
	}
	if err := d.page.WaitLoad(); err != nil {
		t.Fatal(err)
	}
	js(t, d, `() => { fetch('/hang?mine').catch(() => {}) }`)
	r := d.WaitForNetworkIdle(idleStep(300, 1500))
	if r.Success || !strings.Contains(r.Error.Error(), "still running: 1 request: GET "+srv.URL+"/hang") {
		t.Errorf("the new page's own request: %v", r.Error)
	}
}

// W18: what a page drops while it still loads does not count, on that page
// already: a frame it removed and a worker it terminated.
func TestNetworkWaitBrowserIdleAfterRemoving(t *testing.T) {
	srv := logSite(t)
	other := strings.Replace(srv.URL, "127.0.0.1", "localhost", 1)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	frame := func(src string, ms int) string {
		return fmt.Sprintf(`() => { const f = document.createElement('iframe'); f.src = '%s'; document.body.append(f); setTimeout(() => f.remove(), %d) }`, src, ms)
	}
	cases := []struct{ name, script, url string }{
		{"a frame still loading", frame("/part?type=text/html", 500), "/part"},
		{"a frame of another site still loading", frame(other+"/part?type=text/html", 500), "/part"},
		{"a worker terminated at once", `() => { new Worker('/quick.js').terminate() }`, "/quick.js"},
		{"a worker made again", `() => { new Worker('/quick.js').terminate(); new Worker('/quick.js') }`, "/quick.js"},
		{"a worker whose script still loads", `() => { const w = new Worker('/part?type=text/javascript'); setTimeout(() => w.terminate(), 500) }`, "/part"},
	}
	for ms := 2; ms < 10; ms++ {
		cases = append(cases, struct{ name, script, url string }{fmt.Sprintf("a frame removed after %d ms", ms), frame("/frame?quick", ms), "/frame"})
	}
	for _, c := range cases {
		mark := d.netlog.position()
		js(t, d, c.script)
		if r := d.WaitForNetworkIdle(idleStep(800, 10000)); !r.Success {
			t.Errorf("%s: %v", c.name, r.Error)
		}
		// Removed within a few ms, a frame may never have asked.
		found, _, _, _ := d.netlog.snapshot(networkFilter{since: mark, types: []string{"request"}, url: "*" + c.url + "*"}, 1<<40)
		if len(found) == 0 && c.url != "/frame" {
			t.Errorf("%s: no request was made", c.name)
		}
	}
}

// The waits on a tab that crashed and on a browser that was killed fail
// saying so. So do the reads of a crashed tab, and a page that crashes ends
// openLink; a crashed tab that navigates works again.
func TestNetworkWaitBrowserCrashes(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	wait := func(name string, end func()) *core.CommandResult {
		t.Helper()
		done := make(chan *core.CommandResult, 1)
		go func() { done <- logWaits(d, 3*int(crashTold/time.Millisecond))[name]() }()
		time.Sleep(300 * time.Millisecond)
		end()
		select {
		case r := <-done:
			return r
		case <-time.After(crashTold):
			t.Fatalf("%s did not end", name)
			return nil
		}
	}
	check := func(want string, end func()) {
		t.Helper()
		for _, name := range []string{"waitForNetworkIdle", "waitForResponse", "waitForRequest"} {
			if r := wait(name, end); r.Success || !strings.Contains(r.Error.Error(), want) {
				t.Errorf("%s: %v %v, want %q", name, r.Message, r.Error, want)
			}
			end = func() {} // the later ones start on what is dead already
		}
	}
	check("the tab crashed", func() {
		go func() { _ = d.page.Timeout(2 * time.Second).Navigate("chrome://crash") }()
	})
	soon := func(what string, end func()) {
		t.Helper()
		done := make(chan struct{})
		go func() { defer close(done); end() }()
		select {
		case <-done:
		case <-time.After(crashTold):
			t.Fatalf("%s did not end", what)
		}
	}
	open := func(url string) (r *core.CommandResult) {
		t.Helper()
		soon("openLink "+url, func() {
			r = d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: url})
		})
		return r
	}
	reads := func() {
		t.Helper()
		for name, read := range deadReads(d) {
			soon(name, func() {
				if err := read(); !errors.Is(err, errTabCrashed) {
					t.Errorf("%s of a crashed tab: %v", name, err)
				}
			})
		}
	}
	reads()
	if r := open(srv.URL + "/nothing"); r.Success {
		t.Error("openLink of a page that answers 204 succeeded")
	}
	reads() // no page came, so the tab is still dead
	if r := d.WaitForNetworkIdle(idleStep(300, 5000)); r.Success || !errors.Is(r.Error, errTabCrashed) {
		t.Errorf("waitForNetworkIdle after a 204: %+v", r)
	}
	if r := open(srv.URL + "/?first"); !r.Success {
		t.Fatalf("openLink on the crashed tab: %v", r.Error)
	}
	if r := open("chrome://crash"); r.Success {
		t.Error("openLink of a page that crashes succeeded")
	}
	reads()
	if r := open(srv.URL + "/?again"); !r.Success {
		t.Fatalf("openLink on the tab crashed again: %v", r.Error)
	}
	soon("the screenshot", func() {
		if _, err := d.Screenshot(); err != nil {
			t.Errorf("a screenshot after the navigation: %v", err)
		}
	})
	if r := d.WaitForNetworkIdle(idleStep(300, 10000)); !r.Success {
		t.Errorf("after a navigation: %v", r.Error)
	}
	check("the browser is gone", d.launcher.Kill)
	if found, _, _, _ := d.netlog.snapshot(networkFilter{url: "*?again"}, 1<<40); len(found) == 0 {
		t.Error("the log of a dead browser cannot be read")
	}
}

// A frame of another site that crashes with a request running: the request is
// over, and the tab goes quiet. A wait of the tab goes on.
func TestNetworkWaitBrowserFrameCrashes(t *testing.T) {
	// What runs in the frame, and its own document, which the page's session
	// told.
	for path, running := range map[string]string{"/hanging": "/hang?frame", "/part?type=text/html": "/part"} {
		t.Run(path, func(t *testing.T) { frameCrash(t, path, running) })
	}
}

func frameCrash(t *testing.T, path, running string) {
	d, _, other := isolatedDriver(t, "/")
	js(t, d, `src => { const f = document.createElement('iframe'); f.src = src; document.body.append(f) }`, other+path)
	kind := "request"
	if running == "/part" {
		kind = "response" // sent once it commits
	}
	target := proto.TargetTargetID(logged(t, d, kind, running).rec.frame)
	frame, err := proto.TargetAttachToTarget{TargetID: target, Flatten: true}.Call(d.browser)
	if err != nil {
		t.Fatal(err)
	}
	if r := d.WaitForNetworkIdle(idleStep(100, 500)); r.Success || !strings.Contains(r.Error.Error(), strings.Split(running, "?")[0]) {
		t.Fatalf("before the crash: %+v", r)
	}
	ctx, cancel := context.WithTimeout(context.Background(), crashTold)
	defer cancel()
	go func() { _, _ = d.browser.Call(ctx, string(frame.SessionID), "Page.crash", nil) }() // gets no answer
	if r := d.WaitForNetworkIdle(idleStep(300, int(crashTold/time.Millisecond))); !r.Success {
		t.Errorf("after it: %v", r.Error)
	}
}

// crashTab crashes the page of d's tab.
func crashTab(t *testing.T, d *Driver) {
	t.Helper()
	go func() { _ = proto.PageCrash{}.Call(d.page.Timeout(5 * time.Second)) }() // gets no answer
	for start := time.Now(); !d.netlog.crashes(d.page.TargetID).crashed; time.Sleep(10 * time.Millisecond) {
		if time.Since(start) > crashTold {
			t.Fatal("the tab did not crash")
		}
	}
}

// The tab crashes in the middle of each wait, on requests of the page, of a
// frame of another site and of a worker. The crash is the answer, or what it
// cut off, which Chrome can tell first; the next step fails either way.
func TestNetworkWaitBrowserCrashInTheMiddle(t *testing.T) {
	d, base, other := isolatedDriver(t, "/", NetworkLogConfig{Bodies: true})
	limit := int(2 * crashTold / time.Millisecond)
	const frame = `src => { const f = document.createElement('iframe'); f.src = src; document.body.append(f) }`
	respond := func(url, outcome string, body bool) func() *core.CommandResult {
		s := response(url, limit)
		s.Since, s.Outcome, s.Body = "1", outcome, body
		return d.respondsTo(s)
	}
	for _, c := range []struct {
		name, script, arg, kind, url string // the entry of url there is before the wait
		run                          func() *core.CommandResult
	}{
		{"a body of the page", `() => { fetch('/part?type=text/plain&page') }`, "", "response", "&page", respond("*&page", "", true)},
		{"a body of a frame", frame, other + "/partial", "response", "&frame", respond("*&frame", "", true)},
		{"a body of a worker", `() => { new Worker(URL.createObjectURL(new Blob(["fetch('" + location.origin + "/part?type=text/plain&worker')"]))) }`, "",
			"response", "&worker", respond("*&worker", "", true)},
		{"a failure", frame, other + "/hang?doc", "request", "/hang?doc", respond("*/hang?doc", flow.OutcomeAny, false)},
		{"idle", frame, other + "/hang?idle", "request", "/hang?idle", func() *core.CommandResult { return d.WaitForNetworkIdle(idleStep(0, limit)) }},
		{"a request", `() => { fetch('/hang?request') }`, "", "request", "/hang?request", func() *core.CommandResult {
			return d.waitForRequest(&flow.WaitForRequestStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForRequest, TimeoutMs: limit}, URL: "*/none", Since: "1"})
		}},
	} {
		if c.arg == "" {
			js(t, d, c.script)
		} else {
			js(t, d, c.script, c.arg)
		}
		logged(t, d, c.kind, c.url)
		done := make(chan *core.CommandResult, 1)
		go func() { done <- c.run() }()
		time.Sleep(700 * time.Millisecond) // past extraInfoWait
		crashTab(t, d)
		// Nothing the crash cuts off is a request.
		if r := <-done; r.Success && c.name == "a request" || !r.Success && !errors.Is(r.Error, errTabCrashed) {
			t.Errorf("%s: %v %v, want %v", c.name, r.Message, r.Error, errTabCrashed)
		}
		if r := c.run(); r.Success || !errors.Is(r.Error, errTabCrashed) {
			t.Errorf("%s: the next step: %v %v, want %v", c.name, r.Message, r.Error, errTabCrashed)
		}
		if r := d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: base + "/"}); !r.Success {
			t.Fatalf("%s: openLink after it: %v", c.name, r.Error)
		}
		d.netlog.clear()
	}
}

// On a crashed tab clearState and launchApp with clearState fail at once and
// clear nothing, also after a navigation that loaded no page. Once openLink
// has opened one, the same step works and clears.
func TestClearStateOfACrashedTab(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	open := func(path string) *core.CommandResult {
		return d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: srv.URL + path})
	}
	state := func() string {
		t.Helper()
		return js(t, d, `() => [localStorage.a, sessionStorage.b, document.cookie].join()`)
	}
	for name, step := range clearSteps(srv.URL + "/?launched") {
		js(t, d, `() => { localStorage.a = '1'; sessionStorage.b = '2'; document.cookie = 'c=3' }`)
		time.Sleep(time.Second) // the page hands its session storage to the browser now and then
		crashTab(t, d)
		fails := func(when string) {
			t.Helper()
			start := time.Now()
			if r := d.Execute(step); r.Success || !errors.Is(r.Error, errClearCrashed) || time.Since(start) > 2*time.Second {
				t.Errorf("%s %s: %+v after %s", name, when, r, time.Since(start))
			}
		}
		fails("on a crashed tab")
		if r := open("/nothing"); r.Success {
			t.Error("openLink of a page that answers 204 succeeded")
		}
		fails("after a 204")
		if r := open("/"); !r.Success {
			t.Fatalf("openLink on the crashed tab: %v", r.Error)
		}
		if got := state(); got != "1,2,c=3" {
			t.Errorf("%s that failed left %q", name, got)
		}
		if r := d.Execute(step); !r.Success {
			t.Fatalf("%s after openLink: %v", name, r.Error)
		}
		if got := state(); got != ",," {
			t.Errorf("%s after openLink left %q", name, got)
		}
	}
	// launchApp without clearState brings the tab back.
	crashTab(t, d)
	if r := d.Execute(&flow.LaunchAppStep{BaseStep: flow.BaseStep{StepType: flow.StepLaunchApp}, AppID: srv.URL + "/"}); !r.Success {
		t.Errorf("launchApp on the crashed tab: %v", r.Error)
	}
}

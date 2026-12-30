//go:build !windows

package cdp

// maestro-d: DevTools on a real, web-only Chrome's pages, beside the driver.

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// realFrontend opens and drives a page socket as Chrome's frontend does.
type realFrontend struct {
	t    *testing.T
	conn *websocket.Conn
	id   int
}

// devtoolsBrowser is a web-only driver on a page served as name's, taller
// than its viewport, and its endpoint.
func devtoolsBrowser(t *testing.T, scheme string) (d *Driver, page string, srv *httptest.Server) {
	t.Helper()
	return devtoolsBrowserOn(t, scheme, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, `<!DOCTYPE html><html><head><title>Tall</title><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;height:3000px"><div id="p" style="padding-top:env(safe-area-inset-top)">page</div></body></html>`)
	}))
}

// devtoolsBrowserOn is devtoolsBrowser on another site.
func devtoolsBrowserOn(t *testing.T, scheme string, site http.Handler) (d *Driver, page string, srv *httptest.Server) {
	t.Helper()
	ts := httptest.NewUnstartedServer(site)
	if scheme == "https" {
		ts.StartTLS()
	} else {
		ts.Start()
	}
	t.Cleanup(ts.Close)
	name, _ := fakeWebHost(t, ts)
	_, port, _ := net.SplitHostPort(ts.Listener.Addr().String())
	page = scheme + "://" + name + ":" + port + "/"
	d, err := New(Config{Headless: true, WebOnly: true, ViewportW: 1024, ViewportH: 768})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	d.SetFindTimeout(5000)
	if err := (proto.SecuritySetIgnoreCertificateErrors{Ignore: true}).Call(d.page); err != nil {
		t.Fatal(err)
	}
	ok(t, d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: page}))
	srv = httptest.NewServer(d.DevToolsHandler())
	t.Cleanup(srv.Close)
	return d, page, srv
}

func openFrontend(t *testing.T, srv *httptest.Server, page *rod.Page) *realFrontend {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	conn, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+pagePath+string(page.TargetID),
		&websocket.DialOptions{HTTPHeader: http.Header{"Origin": {"devtools://devtools"}}})
	if err != nil {
		t.Fatal(err)
	}
	conn.SetReadLimit(-1)
	t.Cleanup(func() { _ = conn.CloseNow() })
	return &realFrontend{t: t, conn: conn}
}

// call makes one call and returns its result.
func (f *realFrontend) call(method, params string) string {
	f.t.Helper()
	result, why := f.ask(method, params)
	if why != "" {
		f.t.Fatalf("%s: %s", method, why)
	}
	return result
}

// refused makes one call and returns its error.
func (f *realFrontend) refused(method, params string) string {
	f.t.Helper()
	_, why := f.ask(method, params)
	return why
}

func (f *realFrontend) ask(method, params string) (result, why string) {
	f.t.Helper()
	f.id++
	if params == "" {
		params = "{}"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := f.conn.Write(ctx, websocket.MessageText, fmt.Appendf(nil, `{"id":%d,"method":%q,"params":%s}`, f.id, method, params)); err != nil {
		f.t.Fatalf("%s: %v", method, err)
	}
	for {
		_, data, err := f.conn.Read(ctx)
		if err != nil {
			f.t.Fatalf("%s: %v", method, err)
		}
		var m struct {
			ID     int             `json:"id"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		}
		if err := json.Unmarshal(data, &m); err != nil {
			f.t.Fatal(err)
		}
		if m.ID == f.id {
			return string(m.Result), string(m.Error)
		}
	}
}

// greet makes the calls Chrome's frontend opens with that undo Mason's.
func (f *realFrontend) greet() {
	f.t.Helper()
	f.call("Network.enable", "")
	f.call("Page.enable", "")
	f.call("Runtime.enable", "")
	f.call("Network.overrideNetworkState", `{"offline":false,"latency":0,"downloadThroughput":0,"uploadThroughput":0}`)
	f.call("Emulation.setEmulatedMedia", `{"media":"","features":[{"name":"prefers-reduced-motion","value":""},{"name":"prefers-color-scheme","value":""}]}`)
	f.call("Emulation.setFocusEmulationEnabled", `{"enabled":false}`)
	f.call("Target.setAutoAttach", `{"autoAttach":true,"waitForDebuggerOnStart":true,"flatten":true}`)
	f.call("Runtime.runIfWaitingForDebugger", "")
}

func (f *realFrontend) close() { _ = f.conn.Close(websocket.StatusNormalClosure, "") }

// reads waits until js reads want on page, and still does a little later.
func reads(t *testing.T, page *rod.Page, what, js, want string) {
	t.Helper()
	got := ""
	read := func() bool {
		obj, err := page.Timeout(10 * time.Second).Eval(js)
		if err != nil {
			got = err.Error()
			return false
		}
		got = fmt.Sprint(obj.Value.Val())
		return got == want
	}
	for deadline := time.Now().Add(6 * time.Second); !read(); time.Sleep(50 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Errorf("%s: %s, want %s", what, got, want)
			return
		}
	}
	if time.Sleep(300 * time.Millisecond); !read() {
		t.Errorf("%s: %s after a while, want %s", what, got, want)
	}
}

func TestDevtoolsBrowserWebOnly(t *testing.T) {
	d, page, srv := devtoolsBrowser(t, "http")
	res, err := http.Get(srv.URL + "/json/list")
	if err != nil {
		t.Fatal(err)
	}
	var list []listedPage
	err = json.NewDecoder(res.Body).Decode(&list)
	res.Body.Close()
	if err != nil || len(list) != 1 || list[0].Title != "Tall" || list[0].URL != page {
		t.Fatalf("list %+v (%v)", list, err)
	}
	f := openFrontend(t, srv, d.page)
	f.greet()
	if got := f.call("Runtime.evaluate", `{"expression":"document.title"}`); !strings.Contains(got, `"Tall"`) {
		t.Errorf("the title: %s", got)
	}
	// Mason goes on driving.
	ok(t, d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: page + "second"}))
	if got := f.call("Runtime.evaluate", `{"expression":"location.pathname"}`); !strings.Contains(got, `"/second"`) {
		t.Errorf("after openLink: %s", got)
	}
	// A page that closes ends its socket, and the browser stays.
	first := d.page
	openTab(t, d, page+"other", "other")
	other := openFrontend(t, srv, d.page)
	ok(t, d.Execute(closeStep()))
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	for err = nil; err == nil; {
		_, _, err = other.conn.Read(ctx)
	}
	if ctx.Err() != nil {
		t.Error("the closed page's socket stayed open")
	}
	if d.page != first {
		t.Error("the first tab is not current")
	}
	f.call("Runtime.evaluate", `{"expression":"1"}`)
}

func TestDevtoolsBrowserKeepsNetworkConditionsWebOnly(t *testing.T) {
	d, _, srv := devtoolsBrowser(t, "http")
	const onLine = `() => navigator.onLine`
	ok(t, d.Execute(&flow.SetNetworkConditionsStep{BaseStep: flow.BaseStep{StepType: flow.StepSetNetworkConditions}, Offline: true}))
	reads(t, d.page, "offline", onLine, "false")
	f := openFrontend(t, srv, d.page)
	f.greet()
	reads(t, d.page, "with a frontend", onLine, "false")
	f.close()
	reads(t, d.page, "after it closed", onLine, "false")
	ok(t, d.Execute(&flow.SetNetworkConditionsStep{BaseStep: flow.BaseStep{StepType: flow.StepSetNetworkConditions}}))
	reads(t, d.page, "online again", onLine, "true")
}

func TestDevtoolsBrowserKeepsEmulationWebOnly(t *testing.T) {
	d, page, srv := devtoolsBrowser(t, "http")
	ok(t, d.SetDeviceEmulation(flow.DeviceEmulation{
		Timezone: "Asia/Tokyo", Locale: "de-DE",
		MediaFeatures:  map[string]string{flow.FeatureReducedMotion: "reduce"},
		SafeAreaInsets: &flow.SafeAreaInsets{Top: 59, Bottom: 34},
		Touch:          &flow.TouchEmulation{Enabled: true, MaxTouchPoints: 5},
	}, ""))
	const state = `() => [matchMedia('(prefers-reduced-motion: reduce)').matches, getComputedStyle(document.querySelector('#p')).paddingTop,
		navigator.maxTouchPoints, Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language].join(' ')`
	const want = "true 59px 5 Asia/Tokyo de-DE"
	reads(t, d.page, "before", state, want)
	f := openFrontend(t, srv, d.page)
	f.greet()
	reads(t, d.page, "after the opening calls", state, want)
	f.call("Page.reload", "")
	time.Sleep(300 * time.Millisecond)
	if err := d.page.WaitLoad(); err != nil {
		t.Fatal(err)
	}
	reads(t, d.page, "after a reload", state, want)
	// Another site: another renderer process.
	cross := strings.Replace(page, "pages.example.test", "192.0.2.10", 1)
	ok(t, d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: cross}))
	reads(t, d.page, "on another site", state, want)
	f.call(methodTouch, `{"enabled":true,"maxTouchPoints":1}`)
	f.call(methodTouch, `{"enabled":false}`)
	reads(t, d.page, "after the frontend turned its touch screen off", state, want)
	f.call(methodTouch, `{"enabled":true,"maxTouchPoints":1}`)
	f.close()
	reads(t, d.page, "after it closed", state, want)
	ok(t, d.ResetDeviceEmulation(nil))
	reads(t, d.page, "reset", `() => matchMedia('(prefers-reduced-motion: reduce)').matches`, "false")
}

// One of two frontends closes, and the page keeps what the other has set.
func TestDevtoolsBrowserKeepsTheOtherFrontendsValuesWebOnly(t *testing.T) {
	d, _, srv := devtoolsBrowser(t, "http")
	const state = `() => [matchMedia('print').matches, matchMedia('(prefers-color-scheme: light)').matches, matchMedia('(prefers-reduced-motion: reduce)').matches,
		getComputedStyle(document.querySelector('#p')).paddingTop, navigator.maxTouchPoints].join(' ')`
	for _, holds := range []bool{false, true} {
		if holds {
			ok(t, d.SetDeviceEmulation(flow.DeviceEmulation{
				MediaFeatures:  map[string]string{flow.FeatureColorScheme: "dark", flow.FeatureReducedMotion: "reduce"},
				SafeAreaInsets: &flow.SafeAreaInsets{Top: 59},
				Touch:          &flow.TouchEmulation{Enabled: true, MaxTouchPoints: 5},
			}, ""))
		}
		want := fmt.Sprintf("true true %t 7px 1", holds)
		first, other := openFrontend(t, srv, d.page), openFrontend(t, srv, d.page)
		first.greet()
		other.greet()
		other.call(methodMedia, `{"media":"print","features":[{"name":"prefers-color-scheme","value":"light"}]}`)
		other.call(methodInsets, `{"insets":{"top":7}}`)
		other.call(methodTouch, `{"enabled":true,"maxTouchPoints":1}`)
		reads(t, d.page, "both open", state, want)
		first.close()
		time.Sleep(500 * time.Millisecond)
		reads(t, d.page, "one closed", state, want)
		other.close()
		if holds {
			reads(t, d.page, "both closed", state, "false false true 59px 5")
		}
	}
}

func TestDevtoolsBrowserKeepsFocusWebOnly(t *testing.T) {
	d, _, srv := devtoolsBrowser(t, "https") // the clipboard needs a secure page
	first := d.page
	ok(t, d.Execute(grantStep("", "clipboard-read", "clipboard-write")))
	openTab(t, d, "", "front")
	if err := (proto.PageBringToFront{}).Call(d.page); err != nil {
		t.Fatal(err)
	}
	const focus = `async () => {
		try { await navigator.clipboard.writeText('x'); return document.hasFocus() } catch (e) { return String(e) }
	}`
	reads(t, first, "granted, behind another tab", focus, "true")
	f := openFrontend(t, srv, first)
	f.greet()
	reads(t, first, "after the opening calls", focus, "true")
	f.close()
	reads(t, first, "after it closed", focus, "true")
}

const pageFigures = `() => [innerWidth, innerHeight, devicePixelRatio, screen.width, screen.height].join(' ')`

func TestDevtoolsBrowserKeepsViewportWebOnly(t *testing.T) {
	d, _, srv := devtoolsBrowser(t, "http")
	size := func() string {
		t.Helper()
		obj, err := d.page.Eval(pageFigures)
		if err != nil {
			t.Fatal(err)
		}
		return obj.Value.Str()
	}
	masons := size()
	const phone = "390 844 3 390 844"
	for name, closeDuring := range map[string]bool{"closed after": false, "closed during": true} {
		t.Run(name, func(t *testing.T) {
			f := openFrontend(t, srv, d.page)
			f.greet()
			f.call(methodMetrics, phoneMetrics)
			reads(t, d.page, "the phone", pageFigures, phone)
			if !closeDuring {
				if _, err := d.Screenshot(); err != nil {
					t.Fatal(err)
				}
				reads(t, d.page, "after a screenshot", pageFigures, phone)
				f.close()
			} else if err := d.withContentLayout(d.page, func() error {
				f.close()
				time.Sleep(500 * time.Millisecond)
				return nil
			}); err != nil {
				t.Fatal(err)
			}
			reads(t, d.page, "after it closed", pageFigures, masons)
			if _, err := d.Screenshot(); err != nil {
				t.Fatal(err)
			}
			reads(t, d.page, "after the next screenshot", pageFigures, masons)
		})
	}

	// One of two frontends closes, with the other's viewport in force.
	first, second := openFrontend(t, srv, d.page), openFrontend(t, srv, d.page)
	first.call(methodMetrics, strings.Replace(phoneMetrics, "844", "700", 1))
	second.call(methodMetrics, phoneMetrics)
	first.close()
	time.Sleep(500 * time.Millisecond)
	reads(t, d.page, "one of two closed", pageFigures, phone)
	second.close()
	reads(t, d.page, "both closed", pageFigures, masons)

	// Mason's setViewport beside a frontend: set before it attaches, and while
	// it has a viewport of its own in force.
	set := func(w, h int, ratio float64, mobile bool) {
		t.Helper()
		ok(t, d.Execute(&flow.SetViewportStep{BaseStep: flow.BaseStep{StepType: flow.StepSetViewport}, Width: w, Height: h, DeviceScaleFactor: ratio, Mobile: mobile}))
	}
	set(600, 500, 2, false)
	before := size()
	f := openFrontend(t, srv, d.page)
	f.greet()
	reads(t, d.page, "attached", pageFigures, before)
	f.call(methodMetrics, phoneMetrics)
	reads(t, d.page, "the phone over setViewport", pageFigures, phone)
	if _, err := d.Screenshot(); err != nil {
		t.Fatal(err)
	}
	if w, h := d.view(); w != 390 || h != 844 {
		t.Errorf("the driver's view is %dx%d beside the phone", w, h)
	}
	set(700, 400, 1, false)
	during := size()
	if !strings.HasPrefix(during, "700 400 1 ") {
		t.Errorf("set while attached: %s", during)
	}
	f.call(methodMetrics, strings.Replace(phoneMetrics, "844", "800", 1))
	reads(t, d.page, "the frontend's again", pageFigures, "390 800 3 390 844")
	if _, err := d.Screenshot(); err != nil {
		t.Fatal(err)
	}
	reads(t, d.page, "kept by a screenshot", pageFigures, "390 800 3 390 844")
	f.close()
	reads(t, d.page, "after it closed", pageFigures, during)
	if _, err := d.Screenshot(); err != nil {
		t.Fatal(err)
	}
	reads(t, d.page, "after the last screenshot", pageFigures, during)
}

// A frontend cannot set the download behaviour, and
// Mason's holds while it is attached, once it has closed, and in a
// waitForDownload it closes during.
func TestDevtoolsBrowserKeepsDownloadsDeniedWebOnly(t *testing.T) {
	files, gone := downloadServer(t)
	d, page, srv := devtoolsBrowserOn(t, "http", files.Config.Handler)
	denied := func(when string) {
		t.Helper()
		startDownloads(d, page+"stream?name="+url.QueryEscape(when))
		select {
		case name := <-gone:
			if name != when {
				t.Errorf("%s: the download %q ended", when, name)
			}
		case <-time.After(5 * time.Second): // the stream has no end of its own
			t.Errorf("%s: the browser goes on with a download", when)
		}
	}
	set := func(f *realFrontend) {
		t.Helper()
		params := fmt.Sprintf(`{"behavior":"allow","downloadPath":%q}`, t.TempDir())
		for _, method := range []string{"Browser.setDownloadBehavior", "Page.setDownloadBehavior"} {
			if why := f.refused(method, params); !strings.Contains(why, noDownloadBehavior) {
				t.Errorf("%s: %s", method, why)
			}
		}
	}
	denied("before")
	f := openFrontend(t, srv, d.page)
	f.greet()
	set(f)
	denied("attached")
	f.close()
	time.Sleep(500 * time.Millisecond)
	denied("after it closed")

	f = openFrontend(t, srv, d.page)
	f.greet()
	set(f)
	dir := t.TempDir()
	go func() {
		time.Sleep(200 * time.Millisecond)
		f.close()
	}()
	startDownloads(d, page+"file?n=1000&name=f.bin")
	ok(t, d.Execute(waitStep(dir)))
	equal(t, dirNames(t, dir), "f.bin")
	denied("after waitForDownload")
}

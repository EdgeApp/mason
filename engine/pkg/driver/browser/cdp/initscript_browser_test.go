//go:build !windows

package cdp

// Init scripts on a real browser: a local one, whose frames of other sites
// share their page's process, and a web-only one, as a remote caller leases
// it, whose do not.

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/proto"
)

// initSite serves pages whose first script tells the server what it sees.
type initSite struct {
	webOnly     bool   // the browser to open
	base, other string // its addresses, on two sites

	mu   sync.Mutex
	saw  map[string][]string // by path, what each document's first script saw
	hits map[string]time.Time
}

// tell is a page's first script.
const tell = `<script nonce="n">
	window.__seen = String(window.__marker)
	new Image().src = '/saw?page=' + location.pathname + '&v=' + encodeURIComponent(window.__seen) + '&' + Math.random()</script>`

var initPages = map[string]string{
	"/links": `<a id="same" href="/linked" target="_blank">same</a><a id="other" href="OTHER/linkedOther" target="_blank">other</a>`,
	"/frames": `<iframe src="/frameSame"></iframe><iframe src="OTHER/frameOther"></iframe>
		<iframe srcdoc="<script>parent.__srcdoc = String(window.__marker)</script>"></iframe>
		<iframe id="blank"></iframe><script>window.__blank = String(document.getElementById('blank').contentWindow.__marker)</script>`,
	"/mic": `<script>navigator.mediaDevices && navigator.mediaDevices.getUserMedia({ audio: true })
		.then((s) => { window.__mic = String(s) }, (e) => { window.__mic = 'the real one: ' + e })</script>`,
}

func init() {
	for n := range 20 {
		initPages["/twenty"] += fmt.Sprintf(`<iframe src="OTHER/twenty%d"></iframe>`, n)
	}
}

func (s *initSite) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.URL.Path == "/saw" {
		page := r.URL.Query().Get("page")
		s.saw[page] = append(s.saw[page], r.URL.Query().Get("v"))
		return
	}
	s.hits[r.URL.Path] = time.Now()
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	if r.URL.Path == "/strict" {
		w.Header().Set("Content-Security-Policy", "default-src 'none'; img-src 'self'; script-src 'nonce-n'; require-trusted-types-for 'script'; trusted-types 'none'")
	}
	fmt.Fprint(w, `<!doctype html><meta charset="utf-8"><title>init scripts</title>`+tell+strings.ReplaceAll(initPages[r.URL.Path], "OTHER", s.other))
}

// first waits for the documents of path and answers what the newest's first
// script saw. It forgets them.
func (s *initSite) first(t *testing.T, path string) string {
	t.Helper()
	for start := time.Now(); time.Since(start) < 20*time.Second; time.Sleep(5 * time.Millisecond) {
		s.mu.Lock()
		saw := s.saw[path]
		delete(s.saw, path)
		s.mu.Unlock()
		if len(saw) > 0 {
			return saw[len(saw)-1]
		}
	}
	t.Fatalf("no document of %s told what it saw", path)
	return ""
}

func (s *initSite) want(t *testing.T, path, want string) {
	t.Helper()
	if got := s.first(t, path); got != want {
		t.Errorf("%s: its first script saw %q, want %q", path, got, want)
	}
}

func (s *initSite) open(t *testing.T, path string, scripts ...core.InitScript) *Driver {
	t.Helper()
	d := logDriver(t, Config{WebOnly: s.webOnly, URL: s.base + path, InitScripts: scripts})
	if d.config.InitScripts != nil {
		t.Error("the driver keeps the text of the init scripts a second time")
	}
	return d
}

// onBothBrowsers runs test on a local browser and on a web-only one.
func onBothBrowsers(t *testing.T, test func(t *testing.T, s *initSite)) {
	onBrowsers(t, []bool{false, true}, test)
}

// onFrameProcesses runs test on a web-only browser alone: there a frame of
// another site has a process, and a session, of its own.
func onFrameProcesses(t *testing.T, test func(t *testing.T, s *initSite)) {
	onBrowsers(t, []bool{true}, test)
}

func onBrowsers(t *testing.T, webOnly []bool, test func(t *testing.T, s *initSite)) {
	for _, webOnly := range webOnly {
		t.Run(map[bool]string{false: "local", true: "webOnly"}[webOnly], func(t *testing.T) {
			s := &initSite{webOnly: webOnly, saw: map[string][]string{}, hits: map[string]time.Time{}}
			srv := httptest.NewServer(s)
			t.Cleanup(srv.Close)
			_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
			s.base, s.other = srv.URL, "http://localhost:"+port
			if webOnly {
				name, _ := fakeWebHost(t, srv)
				lookup := webGuardLookup
				webGuardLookup = func(ctx context.Context, host string) ([]net.IPAddr, error) {
					if strings.HasSuffix(host, "."+otherTestSite) {
						host = name
					}
					return lookup(ctx, host)
				}
				s.base, s.other = "http://"+name+":"+port, "http://frames."+otherTestSite+":"+port
			}
			test(t, s)
		})
	}
}

func marker(value string) core.InitScript {
	return core.InitScript{Name: "marker", Source: "window.__marker = '" + value + "'"}
}

func everywhere(s core.InitScript) core.InitScript { s.AllFrames = true; return s }

func addStep(timeoutMs int) *flow.AddInitScriptStep {
	return &flow.AddInitScriptStep{BaseStep: flow.BaseStep{StepType: "addInitScript", TimeoutMs: timeoutMs}}
}

func removeStep(name string, timeoutMs int) *flow.RemoveInitScriptStep {
	return &flow.RemoveInitScriptStep{BaseStep: flow.BaseStep{StepType: "removeInitScript", TimeoutMs: timeoutMs}, Name: name}
}

func done(t *testing.T, r *core.CommandResult) string {
	t.Helper()
	if !r.Success {
		t.Fatalf("%v", r.Error)
	}
	return r.Message
}

func failed(t *testing.T, r *core.CommandResult, want string) {
	t.Helper()
	if r.Success || !strings.Contains(r.Error.Error(), want) {
		t.Fatalf("got %+v, want an error with %q", r, want)
	}
}

func openLinkStep(url string) flow.Step {
	return &flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: url}
}

func openTabStep(url, label string) flow.Step {
	return &flow.OpenTabStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenTab}, URL: url, TabLabel: label}
}

// D1
func TestInitScriptBeforeEveryDocument(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/start", marker("1"))
		s.want(t, "/start", "1")
		done(t, d.Execute(openLinkStep(s.base+"/same")))
		s.want(t, "/same", "1")
		done(t, d.Execute(openLinkStep(s.other+"/otherSite")))
		s.want(t, "/otherSite", "1")
		done(t, d.Execute(&flow.LaunchAppStep{BaseStep: flow.BaseStep{StepType: flow.StepLaunchApp}, AppID: s.base + "/launched"}))
		s.want(t, "/launched", "1")
		done(t, d.Execute(&flow.BackStep{BaseStep: flow.BaseStep{StepType: flow.StepBack}}))
		s.want(t, "/otherSite", "1")
		js(t, d, `() => { setTimeout(() => location.reload(), 0) }`)
		s.want(t, "/otherSite", "1")
		done(t, d.Execute(openLinkStep(s.base+"/strict")))
		s.want(t, "/strict", "1")
	})
}

// D2
func TestInitScriptInNewTabs(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/links", marker("1"))
		s.want(t, "/links", "1")
		js(t, d, `() => document.getElementById('same').click()`)
		s.want(t, "/linked", "1")
		js(t, d, `() => document.getElementById('other').click()`)
		s.want(t, "/linkedOther", "1")
		js(t, d, `() => { window.open('/popup') }`)
		s.want(t, "/popup", "1")
		js(t, d, `url => { window.open(url, '_blank', 'noopener') }`, s.base+"/noopener")
		s.want(t, "/noopener", "1")
		js(t, d, `url => { window.open(url, '_blank', 'noopener') }`, s.other+"/noopenerOther")
		s.want(t, "/noopenerOther", "1")
		js(t, d, `() => { window.blank = window.open('') }`)
		for start := time.Now(); js(t, d, `() => String(window.blank.__marker)`) != "1"; time.Sleep(20 * time.Millisecond) {
			if time.Since(start) > 10*time.Second {
				t.Fatal("a blank popup did not get the script")
			}
		}
		js(t, d, `() => { window.blank.location = '/fromBlank' }`)
		s.want(t, "/fromBlank", "1")
		done(t, d.Execute(openTabStep(s.base+"/tab", "")))
		s.want(t, "/tab", "1")
		done(t, d.Execute(openTabStep("", "")))
		done(t, d.Execute(openLinkStep(s.other+"/blankTab")))
		s.want(t, "/blankTab", "1")
	})
}

// D3
func TestLinkedTabLoadsAtOnce(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/links")
		s.want(t, "/links", "undefined")
		clicked := time.Now()
		js(t, d, `() => document.getElementById('same').click()`)
		s.want(t, "/linked", "undefined")
		s.mu.Lock()
		took := s.hits["/linked"].Sub(clicked)
		s.mu.Unlock()
		if took > 2*time.Second {
			t.Errorf("the linked page was requested %s after the click", took)
		}
		if e := logged(t, d, "request", "/linked"); e.Tab != 2 || e.Source != "page" || e.ResourceType != "Document" {
			t.Errorf("its first request in the log: %+v", e)
		}
	})
}

// D4
func TestInitScriptFrames(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/frames", marker("1"))
		check := func(want string) {
			t.Helper()
			s.want(t, "/frames", "1")
			s.want(t, "/frameSame", want)
			s.want(t, "/frameOther", want)
			for start := time.Now(); js(t, d, `() => window.__srcdoc !== undefined`) != "true" && time.Since(start) < 5*time.Second; {
				time.Sleep(10 * time.Millisecond)
			}
			if got := js(t, d, `() => window.__srcdoc + ' ' + window.__blank`); got != want+" "+want {
				t.Errorf("srcdoc and blank frames saw %q, want %q in both", got, want)
			}
		}
		check("undefined")
		done(t, d.AddInitScript(addStep(0), everywhere(marker("1"))))
		done(t, d.Execute(openLinkStep(s.base+"/frames")))
		check("1")
		// Without allFrames again, it goes from the frames too.
		done(t, d.AddInitScript(addStep(0), marker("1")))
		done(t, d.Execute(openLinkStep(s.base+"/frames")))
		check("undefined")
	})
}

// D5
func TestInitScriptOrder(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		var scripts []core.InitScript
		var want []string
		for n := range core.MaxInitScripts {
			scripts = append(scripts, core.InitScript{Name: fmt.Sprint("s", n), Source: fmt.Sprintf("window.__marker = (window.__marker || '') + '%d '", n)})
			want = append(want, strconv.Itoa(n))
		}
		d := s.open(t, "/order", scripts...)
		s.want(t, "/order", strings.Join(want, " ")+" ")
		if m := done(t, d.AddInitScript(addStep(0), scripts[7])); m != `Replaced init script "s7"` {
			t.Errorf("message %q", m)
		}
		want = append(slices.Delete(want, 7, 8), "7")
		done(t, d.Execute(openLinkStep(s.base+"/again")))
		s.want(t, "/again", strings.Join(want, " ")+" ")
		done(t, d.Execute(openTabStep(s.base+"/tab", "")))
		s.want(t, "/tab", strings.Join(want, " ")+" ")
	})
}

// D6
func TestInitScriptStepsReachEveryTab(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/one")
		s.want(t, "/one", "undefined")
		first := d.page
		done(t, d.Execute(openTabStep(s.base+"/two", "")))
		s.want(t, "/two", "undefined")
		second := d.page
		last := "undefined"
		for n, step := range []struct {
			run  func() *core.CommandResult
			want string
		}{
			{func() *core.CommandResult { return d.AddInitScript(addStep(0), marker("a")) }, "a"},
			{func() *core.CommandResult { return d.AddInitScript(addStep(0), marker("b")) }, "b"},
			{func() *core.CommandResult { return d.RemoveInitScript(removeStep("marker", 0)) }, "undefined"},
		} {
			if m := done(t, step.run()); strings.Contains(m, "not answered") {
				t.Errorf("step %d: %q", n, m)
			}
			d.setPage(first)
			for tab, page := range map[string]func(){"first": func() { d.setPage(first) }, "second": func() { d.setPage(second) }} {
				page()
				if got := js(t, d, `() => String(window.__marker)`); got != last {
					t.Errorf("step %d: the %s tab's open document has %q, want %q", n, tab, got, last)
				}
				path := fmt.Sprintf("/%s%d", tab, n)
				js(t, d, `path => { setTimeout(() => { location.href = path }, 0) }`, path)
				s.want(t, path, step.want)
				awaitPath(t, d, path)
			}
			last = step.want
		}
	})
}

// awaitPath waits until the current tab's page is path.
func awaitPath(t *testing.T, d *Driver, path string) {
	t.Helper()
	for start := time.Now(); time.Since(start) < 20*time.Second; time.Sleep(10 * time.Millisecond) {
		if res, err := d.page.Timeout(5 * time.Second).Eval(`() => location.pathname`); err == nil && res.Value.String() == path {
			return
		}
	}
	t.Fatalf("the tab did not come to %s", path)
}

// D7
func TestInitScriptTextAsSent(t *testing.T) {
	const text = "function () { /* ${x} `${1 + 1}` \r\n\t\u2028 \U0001F600 </script> <b>&amp; \\u0041 */ return `v${2}` }"
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		for _, all := range []bool{false, true} {
			d := s.open(t, "/text", core.InitScript{Source: "window.__f = " + text + "\nwindow.__marker = window.__f() // no line break after this", AllFrames: all})
			s.want(t, "/text", "v2")
			if got := js(t, d, `() => window.__f.toString()`); got != text {
				t.Errorf("read back %q, want %q", got, text)
			}
			_ = d.Close()
		}
	})
}

// D8. A page has mediaDevices on a secure address only, so the script brings
// its own.
func TestInitScriptReplacesGetUserMedia(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/mic", core.InitScript{Source: `
			if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { value: {} })
			navigator.mediaDevices.getUserMedia = async () => 'the fake'`})
		s.first(t, "/mic")
		for start := time.Now(); js(t, d, `() => String(window.__mic)`) == "undefined" && time.Since(start) < 5*time.Second; {
			time.Sleep(10 * time.Millisecond)
		}
		if got := js(t, d, `() => String(window.__mic)`); got != "the fake" {
			t.Errorf("the page's first call got %q", got)
		}
	})
}

// D9
func TestInitScriptThatFails(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/fails", core.InitScript{Source: "throw new Error('thrown early')"}, core.InitScript{Source: "this does not parse"}, marker("1"))
		s.want(t, "/fails", "1")
		var logs string
		for start := time.Now(); time.Since(start) < 5*time.Second; time.Sleep(10 * time.Millisecond) {
			logs = fmt.Sprint(d.ConsoleLogReport())
			if strings.Contains(logs, "thrown early") && strings.Contains(logs, "SyntaxError") {
				return
			}
		}
		t.Errorf("the console has %s", logs)
	})
}

// busy keeps the current page's thread for ms, and then takes it to next.
func busy(t *testing.T, d *Driver, ms int, next string) {
	t.Helper()
	js(t, d, `(ms, next) => { setTimeout(() => { const end = Date.now() + ms; while (Date.now() < end); location.href = next }, 0) }`, ms, next)
	time.Sleep(100 * time.Millisecond)
}

const (
	busyStep = 700  // a step's timeout
	busyPage = 2000 // how long a page is busy
)

// D12, the current tab busy.
func TestInitScriptBusyTab(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		for site, base := range map[string]string{"same": s.base, "other": s.other} {
			d := s.open(t, "/busy")
			s.want(t, "/busy", "undefined")
			busy(t, d, busyPage, base+"/added")
			failed(t, d.AddInitScript(addStep(busyStep), marker("a")), "the page did not answer")
			s.want(t, "/added", "undefined")
			awaitPath(t, d, "/added")
			failed(t, d.RemoveInitScript(removeStep("marker", 0)), "no init script is named")

			done(t, d.AddInitScript(addStep(0), marker("a")))
			busy(t, d, busyPage, s.base+"/replaced")
			failed(t, d.AddInitScript(addStep(busyStep), marker("b")), "stays, and runs after the others")
			s.want(t, "/replaced", "a")
			awaitPath(t, d, "/replaced")

			busy(t, d, busyPage, base+"/removed")
			if m := done(t, d.RemoveInitScript(removeStep("marker", busyStep))); !strings.HasSuffix(m, "document: 1") {
				t.Errorf("%s: message %q does not count the tab", site, m)
			}
			failed(t, d.RemoveInitScript(removeStep("marker", 0)), "no init script is named")
			s.want(t, "/removed", "undefined")
			_ = d.Close()
		}
	})
}

// D12, another tab busy.
func TestInitScriptOtherTabBusy(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/current")
		first := d.page
		done(t, d.Execute(openTabStep(s.base+"/other", "")))
		second := d.page
		counted := func(r *core.CommandResult) {
			t.Helper()
			if m := done(t, r); !strings.HasSuffix(m, "document: 1") {
				t.Errorf("message %q does not count the busy tab", m)
			}
		}
		add := func(v string) func() { return func() { counted(d.AddInitScript(addStep(busyStep), marker(v))) } }
		for _, c := range []struct {
			next  string
			steps []func()
			want  string
		}{
			{s.other + "/b1", []func(){add("a")}, "a"},
			{s.base + "/b2", []func(){add("b"), add("c")}, "c"},
			{s.other + "/b3", []func(){add("d"), func() { counted(d.RemoveInitScript(removeStep("marker", busyStep))) }}, "undefined"},
		} {
			d.setPage(second)
			busy(t, d, 2*busyPage, c.next)
			d.setPage(first)
			for _, step := range c.steps {
				step()
			}
			path := c.next[strings.LastIndex(c.next, "/"):]
			s.want(t, path, c.want)
			d.setPage(second)
			awaitPath(t, d, path)
		}
	})
}

// D12 and D13, a frame of the current tab with a process of its own, busy and
// crashed.
func TestInitScriptFrameThatDoesNotAnswer(t *testing.T) {
	onFrameProcesses(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/current")
		call := func(limit time.Duration, frame, method string, params any) error {
			ctx, cancel := context.WithTimeout(context.Background(), limit)
			defer cancel()
			_, err := d.browser.Call(ctx, frame, method, params)
			return err
		}
		stop := map[string]func(target, frame, next string){
			"busy": func(_, frame, next string) {
				if err := call(5*time.Second, frame, "Runtime.evaluate", map[string]any{
					"expression": fmt.Sprintf("setTimeout(() => { const end = Date.now() + %d; while (Date.now() < end); location.href = '%s' }, 0)", 2*busyPage, next),
				}); err != nil {
					t.Fatal(err)
				}
				time.Sleep(100 * time.Millisecond)
			},
			// A frame can stop answering seconds before its process is gone, and
			// Chrome loses a page it is sent to in between.
			"crashed": func(target, frame, _ string) {
				ctx, cancel := context.WithTimeout(context.Background(), crashTold)
				defer cancel()
				events := d.browser.Context(ctx).Event()
				go func() { _ = call(crashTold, frame, "Page.crash", nil) }() // gets no answer
				for e := range events {
					var crash proto.TargetTargetCrashed
					if e.Load(&crash) && string(crash.TargetID) == target {
						return
					}
				}
				t.Fatal("the frame did not crash")
			},
		}
		add := func(v string) *core.CommandResult {
			return d.AddInitScript(addStep(busyStep), everywhere(marker(v)))
		}
		n := 0
		for how, stop := range stop {
			for want, second := range map[string]func() *core.CommandResult{
				"a":         nil,
				"b":         func() *core.CommandResult { return add("b") },
				"undefined": func() *core.CommandResult { return d.RemoveInitScript(removeStep("marker", busyStep)) },
			} {
				n++
				path, next := fmt.Sprint("/frame", n), fmt.Sprint("/next", n)
				js(t, d, `src => { const f = document.createElement('iframe'); f.id = 'f'; f.src = src; document.body.append(f) }`, s.other+path)
				s.want(t, path, "undefined")
				target := logged(t, d, "request", path).rec.frame
				frame, err := proto.TargetAttachToTarget{TargetID: proto.TargetTargetID(target), Flatten: true}.Call(d.browser)
				if err != nil {
					t.Fatal(err)
				}
				stop(target, string(frame.SessionID), next)
				results := []*core.CommandResult{add("a")}
				if second != nil {
					results = append(results, second())
				}
				for _, r := range results {
					if m := done(t, r); !strings.HasSuffix(m, "document: 1") {
						t.Errorf("%s: message %q does not count the frame", how, m)
					}
				}
				if how == "crashed" {
					js(t, d, `url => { document.getElementById('f').src = url }`, s.other+next)
				}
				if got := s.first(t, next); got != want {
					t.Errorf("a %s frame's next document saw %q, want %q", how, got, want)
				}
				js(t, d, `() => document.getElementById('f').remove()`)
				if want != "undefined" {
					done(t, d.RemoveInitScript(removeStep("marker", 0)))
				}
			}
		}
	})
}

// D13, tabs.
func TestInitScriptCrashedTab(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/current", marker("0"), core.InitScript{Name: "gone", Source: "window.__marker = 'gone'"})
		s.want(t, "/current", "gone")
		first := d.page
		done(t, d.Execute(openTabStep(s.base+"/other", "")))
		s.want(t, "/other", "gone")

		crashTab(t, d)
		start := time.Now()
		failed(t, d.AddInitScript(addStep(5000), marker("no")), "open a page in it first (openLink)")
		if took := time.Since(start); took > time.Second {
			t.Errorf("the refusal took %s", took)
		}
		if m := done(t, d.RemoveInitScript(removeStep("gone", busyStep))); !strings.HasSuffix(m, "document: 1") {
			t.Errorf("message %q does not count the crashed tab", m)
		}
		done(t, d.Execute(openLinkStep(s.base+"/revived")))
		s.want(t, "/revived", "0")

		crashTab(t, d)
		second := d.page
		d.setPage(first)
		for _, v := range []string{"a", "b"} {
			if m := done(t, d.AddInitScript(addStep(busyStep), marker(v))); !strings.HasSuffix(m, "document: 1") {
				t.Errorf("message %q does not count the crashed tab", m)
			}
		}
		d.setPage(second)
		done(t, d.Execute(openLinkStep(s.other+"/revivedAgain")))
		s.want(t, "/revivedAgain", "b")
	})
}

// D15, a dialog left open.
func TestInitScriptStepsAcceptADialog(t *testing.T) {
	onBothBrowsers(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/dialog")
		for _, run := range []func() *core.CommandResult{
			func() *core.CommandResult { return d.AddInitScript(addStep(0), marker("a")) },
			func() *core.CommandResult { return d.RemoveInitScript(removeStep("marker", 0)) },
		} {
			js(t, d, `() => { window.answer = undefined; setTimeout(() => { window.answer = confirm('held') }, 0) }`)
			time.Sleep(200 * time.Millisecond)
			done(t, run())
			if got := js(t, d, `() => window.answer`); got != "true" {
				t.Errorf("the dialog was left: %s", got)
			}
		}
	})
}

// memoryBytes is this machine's memory, 0 when it is not known.
func memoryBytes() int64 {
	if runtime.GOOS == "darwin" {
		out, _ := exec.Command("sysctl", "-n", "hw.memsize").Output()
		n, _ := strconv.ParseInt(strings.TrimSpace(string(out)), 10, 64)
		return n
	}
	info, _ := os.ReadFile("/proc/meminfo")
	var kb int64
	fmt.Sscanf(string(info), "MemTotal: %d kB", &kb)
	return kb << 10
}

// D17
func TestInitScriptLargeOnManyFrames(t *testing.T) {
	if n := memoryBytes(); n < 16<<30 {
		t.Skipf("it needs 16 GB of memory; this machine has %d GB", n>>30)
	}
	onFrameProcesses(t, func(t *testing.T, s *initSite) {
		d := s.open(t, "/large")
		filler := "/*" + strings.Repeat("x", core.MaxInitScriptBytes-100) + "*/"
		for n := range 4 {
			script := core.InitScript{Name: fmt.Sprint("large", n), Source: filler + fmt.Sprintf("window.__marker = (window.__marker || 0) + 1 // %d", n), AllFrames: true}
			done(t, d.AddInitScript(addStep(0), script))
		}
		start := time.Now()
		done(t, d.Execute(openLinkStep(s.base+"/twenty")))
		for n := range 20 {
			s.want(t, fmt.Sprint("/twenty", n), "4")
		}
		t.Logf("20 frames with 16 MiB each: %s", time.Since(start))
		if err := d.netlog.whyPartial(""); err != nil {
			t.Errorf("the network log: %v", err)
		}
		if r := d.WaitForNetworkIdle(idleStep(300, 20000)); !r.Success {
			t.Errorf("waitForNetworkIdle: %v", r.Error)
		}
		done(t, d.RemoveInitScript(removeStep("large0", 0)))
		if m := done(t, d.AddInitScript(addStep(0), core.InitScript{Name: "small", Source: "1", AllFrames: true})); strings.Contains(m, "not answered") {
			t.Errorf("message %q", m)
		}
	})
}

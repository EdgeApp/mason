//go:build !windows

package cdp

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/proto"
)

// frameBrowser is a browser whose pages come from three sites, top, embed
// and deep, of one server.
type frameBrowser struct {
	*Driver
	t        *testing.T
	isolated bool // cross-site frames have a process of their own
	calls    *callRecorder
	hosts    *strings.Replacer // {top}, {embed} and {deep} to their origins

	mu    sync.Mutex
	pages map[string]http.HandlerFunc
}

// forEachFrameBrowser runs test on a local browser, whose cross-site frames
// share the tab's process, and on a web-only one, whose do not.
func forEachFrameBrowser(t *testing.T, test func(t *testing.T, b *frameBrowser)) {
	for _, isolated := range []bool{false, true} {
		name := "same process"
		if isolated {
			name = "own process"
		}
		t.Run(name, func(t *testing.T) { test(t, newFrameBrowser(t, isolated)) })
	}
}

func newFrameBrowser(t *testing.T, isolated bool) *frameBrowser {
	t.Helper()
	b := &frameBrowser{t: t, isolated: isolated, pages: map[string]http.HandlerFunc{}}
	srv := httptest.NewServer(b)
	t.Cleanup(srv.Close)
	_, port, _ := net.SplitHostPort(srv.Listener.Addr().String())
	top, embed, deep := "127.0.0.1", "embed.localhost", "deep.localhost"
	if isolated {
		const webIP = "192.0.2.10" // a documentation address (RFC 5737)
		top, embed, deep = "top.test", "embed.example", "deep.invalid"
		lookup, dial := webGuardLookup, webGuardDial
		t.Cleanup(func() { webGuardLookup, webGuardDial = lookup, dial })
		webGuardLookup = func(_ context.Context, host string) ([]net.IPAddr, error) {
			if host == top || host == embed || host == deep {
				return []net.IPAddr{{IP: net.ParseIP(webIP)}}, nil
			}
			return nil, fmt.Errorf("no such host %s", host)
		}
		webGuardDial = func(ctx context.Context, addr string) (net.Conn, error) {
			if addr != net.JoinHostPort(webIP, port) {
				return nil, fmt.Errorf("unreachable %s", addr)
			}
			return dial(ctx, srv.Listener.Addr().String())
		}
	}
	origin := func(host string) string { return "http://" + net.JoinHostPort(host, port) }
	b.hosts = strings.NewReplacer("{top}", origin(top), "{embed}", origin(embed), "{deep}", origin(deep))
	d, err := New(Config{Headless: true, WebOnly: isolated, ViewportW: 1024, ViewportH: 768})
	if err != nil {
		t.Fatalf("launch a browser: %v", err)
	}
	t.Cleanup(func() { _ = d.Close() })
	d.SetFindTimeout(10000)
	b.Driver, b.calls = d, recordCalls(d)
	return b
}

func (b *frameBrowser) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b.mu.Lock()
	h := b.pages[r.URL.Path]
	b.mu.Unlock()
	if h == nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	h(w, r)
}

// serve adds a page at path; {top}, {embed} and {deep} in body are the
// sites' origins.
func (b *frameBrowser) serve(path, body string) {
	html := b.url("<!DOCTYPE html><html><head><title>" + path + "</title></head><body>" + body + "</body></html>")
	b.handle(path, func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, html) })
}

func (b *frameBrowser) handle(path string, h http.HandlerFunc) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.pages[path] = h
}

func (b *frameBrowser) url(s string) string { return b.hosts.Replace(s) }

// at names the subtest's t for the helpers' failures.
func (b *frameBrowser) at(t *testing.T, name string, test func(t *testing.T)) {
	t.Run(name, func(t *testing.T) {
		outer := b.t
		b.t = t
		defer func() { b.t = outer }()
		test(t)
	})
}

// open loads a page of the top site, served with body. It is no step:
// those wait 5 s for the network of a frame in a process of its own.
func (b *frameBrowser) open(body string) {
	b.t.Helper()
	b.serve("/page", body)
	b.leaveFrame()
	if err := b.page.Navigate(b.url("{top}/page")); err != nil {
		b.t.Fatal(err)
	}
	if err := b.page.WaitLoad(); err != nil {
		b.t.Fatal(err)
	}
}

func (b *frameBrowser) link(url string) *flow.OpenLinkStep {
	return &flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: b.url(url)}
}

func frameStep(change func(*flow.SwitchFrameStep)) *flow.SwitchFrameStep {
	s := &flow.SwitchFrameStep{BaseStep: flow.BaseStep{StepType: flow.StepSwitchFrame}}
	change(s)
	return s
}

func (b *frameBrowser) byURL(url string) *flow.SwitchFrameStep {
	return frameStep(func(s *flow.SwitchFrameStep) { s.URL = b.url(url) })
}

func bySelector(sel flow.Selector) *flow.SwitchFrameStep {
	return frameStep(func(s *flow.SwitchFrameStep) { s.Selector = sel })
}

func toTop() *flow.SwitchFrameStep {
	return frameStep(func(s *flow.SwitchFrameStep) { s.Top = true })
}

func withIndex(s *flow.SwitchFrameStep, i int) *flow.SwitchFrameStep {
	s.Index = &i
	return s
}

func within(s *flow.SwitchFrameStep, ms int) *flow.SwitchFrameStep {
	s.TimeoutMs = ms
	return s
}

func (b *frameBrowser) script(js string) *core.CommandResult {
	return b.Execute(&flow.EvalBrowserScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepEvalBrowserScript}, Script: js})
}

// value is what a script step answers.
func (b *frameBrowser) value(js string) string {
	b.t.Helper()
	r := b.script(js)
	if !r.Success {
		b.t.Fatalf("%s: %v", js, r.Error)
	}
	return r.Data.(string)
}

// isAt fails unless scripts run in the document at url.
func (b *frameBrowser) isAt(url string) {
	b.t.Helper()
	if got := b.value(`return location.href`); got != b.url(url) {
		b.t.Fatalf("scripts run in %s, want %s", got, b.url(url))
	}
}

// failure is the error of a step that must fail and name every part.
func (b *frameBrowser) failure(r *core.CommandResult, parts ...string) string {
	b.t.Helper()
	if r.Success {
		b.t.Fatalf("the step succeeded: %s", r.Message)
	}
	for _, p := range parts {
		if !strings.Contains(r.Error.Error(), b.url(p)) {
			b.t.Fatalf("the error does not say %q: %v", b.url(p), r.Error)
		}
	}
	return r.Error.Error()
}

// eventually waits up to 10 s for what to hold.
func (b *frameBrowser) eventually(what string, holds func() bool) {
	b.t.Helper()
	for deadline := time.Now().Add(10 * time.Second); time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
		if holds() {
			return
		}
	}
	b.t.Fatalf("never: %s", what)
}

// holdAlert leaves an alert of the page open, which the driver holds.
func (b *frameBrowser) holdAlert() {
	b.t.Helper()
	b.inPage(`() => { setTimeout(() => alert('held'), 0) }`)
	b.eventually("the alert is open", func() bool { return b.openDialog(b.page) != nil })
}

// inPage runs a script in the tab's document, whatever is selected.
func (b *frameBrowser) inPage(js string) {
	b.t.Helper()
	if _, err := b.page.Eval(js); err != nil {
		b.t.Fatal(err)
	}
}

// ownsProcess reports whether the selected frame has a session of its own.
func (b *frameBrowser) ownsProcess() bool { return b.frame.last().document == 0 }

// taken returns the calls since the last take.
func (c *callRecorder) taken() []cdpCall {
	c.mu.Lock()
	defer c.mu.Unlock()
	calls := c.calls
	c.calls = nil
	return calls
}

// sessionsLeft are the ids of the frame targets some session is attached to.
func (b *frameBrowser) sessionsLeft() (attached []proto.TargetTargetID) {
	b.t.Helper()
	res, err := proto.TargetGetTargets{}.Call(b.browser)
	if err != nil {
		b.t.Fatal(err)
	}
	for _, t := range res.TargetInfos {
		if t.Type == "iframe" && t.Attached {
			attached = append(attached, t.TargetID)
		}
	}
	return attached
}

//go:build !windows

package cdp

// maestro-d: the holds (hold.go) in a real Chromium.

import (
	"fmt"
	"net/url"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

// holdDriver is a driver on "/" of a site that counts what reaches it.
func holdDriver(t *testing.T, webOnly bool) (*Driver, *fetchSite, string) {
	t.Helper()
	site := newFetchSite(t)
	base := site.URL
	if webOnly {
		base, _ = isolatedHosts(t, site.Server)
	}
	return logDriver(t, Config{WebOnly: webOnly, URL: base + "/"}), site, base
}

func holdStep(name, url string) *flow.HoldNetworkStep {
	return &flow.HoldNetworkStep{BaseStep: flow.BaseStep{StepType: flow.StepHoldNetwork}, Name: name, URL: url}
}

func holdAll(name, url string) *flow.HoldNetworkStep {
	s := holdStep(name, url)
	s.Count = flow.HoldAll
	return s
}

func awaitStep(name string, index, ms int) *flow.WaitForHeldRequestStep {
	return &flow.WaitForHeldRequestStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForHeldRequest, TimeoutMs: ms}, Name: name, Index: index}
}

// heldBy waits for the request of the hold name.
func heldBy(t *testing.T, d *Driver, name string, index int) *core.HeldRequest {
	t.Helper()
	r := d.WaitForHeldRequest(awaitStep(name, index, 20_000), core.MaxNetworkData)
	mustPass(t, r)
	return r.Data.(*core.HeldRequest)
}

func releaseHold(d *Driver, step flow.ReleaseNetworkStep) *core.CommandResult {
	step.StepType = flow.StepReleaseNetwork
	return d.ReleaseNetwork(&step)
}

// wantHold waits for the log to show the hold of the request to url as state.
func wantHold(t *testing.T, d *Driver, url, state string) netEntry {
	t.Helper()
	for start := time.Now(); ; time.Sleep(10 * time.Millisecond) {
		e := logged(t, d, entryRequest, url)
		if e.Hold.is(state) {
			return e
		}
		if time.Since(start) > 10*time.Second {
			t.Fatalf("the hold of %s is %+v, want %s", url, e.Hold, state)
		}
	}
}

// post sends a POST to path, whose outcome goes to window[name].
func post(t *testing.T, d *Driver, name, path string) {
	t.Helper()
	js(t, d, `(name, path) => { window[name] = ''; fetch(path, {method: 'POST', headers: {'X-Key': 'k'}, body: 'body'}).then(
		async r => { window[name] = r.status + ' ' + r.headers.get('X-A') + ' ' + await r.text() }, e => { window[name] = String(e) }); return '' }`, name, path)
}

func wantOutcome(t *testing.T, d *Driver, name, want string) {
	t.Helper()
	eventually(t, name+" to be "+want, func() bool { return js(t, d, `name => window[name]`, name) == want })
}

// The three ways to release a held POST.
func TestHoldBrowserReleases(t *testing.T) {
	d, site, base := holdDriver(t, false)
	status := 503
	for _, c := range []struct {
		name    string
		release flow.ReleaseNetworkStep
		state   string
		outcome string
		sent    int
		mark    func(netEntry) bool
	}{
		{"continue", flow.ReleaseNetworkStep{}, holdContinued, "200 null ok", 1, func(e netEntry) bool { return !e.Mocked && !e.Blocked }},
		{"fulfill", flow.ReleaseNetworkStep{Action: flow.ReleaseFulfill, Response: &flow.NetworkResponseSpec{Status: &status, Headers: map[string]string{"X-A": "b"}, Body: "down"}},
			holdFulfilled, "503 b down", 0, func(e netEntry) bool { return e.Mocked }},
		{"fail", flow.ReleaseNetworkStep{Action: flow.ReleaseFail}, holdFailed, "TypeError: Failed to fetch", 0, func(e netEntry) bool { return e.Blocked }},
		{"reason", flow.ReleaseNetworkStep{Action: flow.ReleaseFail, Reason: "ConnectionRefused"}, holdFailed, "TypeError: Failed to fetch", 0, func(e netEntry) bool { return e.Blocked }},
	} {
		t.Run(c.name, func(t *testing.T) {
			path := "/save?" + c.name
			mustPass(t, d.HoldNetwork(holdStep(c.name, "*"+path)))
			post(t, d, c.name, path)
			for range 2 {
				h := heldBy(t, d, c.name, 0)
				if h.URL != base+path || h.Method != "POST" || h.PostData == nil || *h.PostData != "body" || h.Headers["X-Key"] != "k" {
					t.Errorf("held %+v", h)
				}
			}
			time.Sleep(quiet)
			if n := site.count("POST " + path); n != 0 {
				t.Errorf("the server got the held request %d times", n)
			}
			if got := js(t, d, `name => window[name]`, c.name); got != "" {
				t.Errorf("the page has an answer: %s", got)
			}
			if e := logged(t, d, entryRequest, path); !e.Hold.is(holdHeld) || e.Hold.Name != c.name {
				t.Errorf("the log shows %+v", e.Hold)
			}
			c.release.Name = c.name
			mustPass(t, releaseHold(d, c.release))
			wantOutcome(t, d, c.name, c.outcome)
			if e := logged(t, d, entryRequest, path); !e.Hold.is(c.state) || !c.mark(e) {
				t.Errorf("the log shows %+v, mocked %t, blocked %t", e.Hold, e.Mocked, e.Blocked)
			}
			if n := site.count("POST " + path); n != c.sent {
				t.Errorf("the server got it %d times, want %d", n, c.sent)
			}
			if c.name == "reason" {
				if e := logged(t, d, entryFailed, path); !strings.Contains(e.ErrorText, "ERR_CONNECTION_REFUSED") {
					t.Errorf("it failed with %s", e.ErrorText)
				}
			}
			wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: c.name}), "is over", whyReleased)
		})
	}
}

// Which request a hold has, and what each count of both steps settles.
func TestHoldBrowserCounts(t *testing.T) {
	d, site, _ := holdDriver(t, false)
	// Two holds on one URL, settled in reverse.
	for _, name := range []string{"one", "two"} {
		mustPass(t, d.HoldNetwork(holdStep(name, "*/n?*")))
	}
	post(t, d, "a", "/n?a")
	wantHold(t, d, "/n?a", holdHeld)
	post(t, d, "b", "/n?b")
	if u := heldBy(t, d, "two", 0).URL; !strings.HasSuffix(u, "/n?b") {
		t.Errorf("the second hold has %s", u)
	}
	mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "two"}))
	wantOutcome(t, d, "b", "200 null ok")
	if u := heldBy(t, d, "one", 0).URL; !strings.HasSuffix(u, "/n?a") || site.count("POST /n?a") != 0 {
		t.Errorf("the first hold has %s", u)
	}
	// Its name cannot be used again yet.
	wantError(t, d.HoldNetwork(holdStep("one", "*/other")), `"one" has a request now`)
	wantError(t, d.WaitForHeldRequest(awaitStep("one", 1, 1000), core.MaxNetworkData), "one request at a time")
	mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "one"}))
	wantOutcome(t, d, "a", "200 null ok")
	// Now it can: a hold that is over, and then one that has nothing.
	mustPass(t, d.HoldNetwork(holdStep("one", "*/never")))
	mustPass(t, d.HoldNetwork(holdAll("one", "*/m?*")))
	wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "one"}), "nothing to release", whyNone)
	for n := range 3 {
		post(t, d, fmt.Sprint("m", n), fmt.Sprint("/m?", n))
		heldBy(t, d, "one", n)
	}
	wantError(t, d.WaitForHeldRequest(awaitStep("one", 3, 50), core.MaxNetworkData), "within the timeout of 50ms", "it has 3 requests, and none with index 3")
	r := releaseHold(d, flow.ReleaseNetworkStep{Name: "one", Count: flow.HoldOne})
	mustPass(t, r)
	wantOutcome(t, d, "m0", "200 null ok")
	if u := heldBy(t, d, "one", 0).URL; !strings.HasSuffix(u, "/m?1") {
		t.Errorf("the oldest is %s", u)
	}
	r = releaseHold(d, flow.ReleaseNetworkStep{Name: "one", Count: flow.HoldAll})
	mustPass(t, r)
	if n := r.Data.(*core.NetworkReleaseResult).Released; n != 2 {
		t.Errorf("released %d", n)
	}
	wantOutcome(t, d, "m2", "200 null ok")
	wantError(t, d.WaitForHeldRequest(awaitStep("one", 0, 1000), core.MaxNetworkData), "is over", whyReleased)
	wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "none"}), `no hold named "none"`)
	// With no hold left the page's requests go on.
	post(t, d, "last", "/m?last")
	wantOutcome(t, d, "last", "200 null ok")
}

// A hold comes before a block and a mock, which a request that goes on meets.
func TestHoldBrowserComesFirst(t *testing.T) {
	d, site, _ := holdDriver(t, false)
	mustPass(t, d.mockNetwork(mockBody("*/mocked", "mock")))
	mustPass(t, d.blockNetwork(&flow.BlockNetworkStep{Patterns: []string{"*/blocked"}}))
	for path, want := range map[string]string{"/mocked": "200 null mock", "/blocked": "TypeError: Failed to fetch"} {
		mustPass(t, d.HoldNetwork(holdStep("h", "*"+path)))
		post(t, d, "out", path)
		heldBy(t, d, "h", 0)
		mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}))
		wantOutcome(t, d, "out", want)
		e := logged(t, d, entryRequest, path)
		if !e.Hold.is(holdContinued) || e.Mocked != (path == "/mocked") || e.Blocked != (path == "/blocked") {
			t.Errorf("%s: %+v, mocked %t, blocked %t", path, e.Hold, e.Mocked, e.Blocked)
		}
		if n := site.count("POST " + path); n != 0 {
			t.Errorf("the server got %s %d times", path, n)
		}
	}
	// The rules stay once the holds are over, and clearNetworkMocks ends both.
	mustPass(t, d.HoldNetwork(holdStep("h", "*/mocked")))
	post(t, d, "cleared", "/mocked")
	heldBy(t, d, "h", 0)
	mustPass(t, d.clearNetworkMocks())
	wantOutcome(t, d, "cleared", "200 null ok")
	eventually(t, "the state", func() bool {
		found, _, _, _ := d.netlog.snapshot(networkFilter{types: []string{entryRequest}, url: "*/mocked"}, 1<<40)
		return found[len(found)-1].Hold.is(holdCleared)
	})
	wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}), "is over", whyCleared)
}

func TestHoldBrowserTimesOut(t *testing.T) {
	d, site, _ := holdDriver(t, false)
	ms := 200
	for _, count := range []string{flow.HoldOne, flow.HoldAll} {
		path := "/late?" + count
		step := holdStep("h"+count, "*"+path)
		step.Count, step.HoldTimeoutMs = count, &ms
		mustPass(t, d.HoldNetwork(step))
		post(t, d, "out", path)
		wantOutcome(t, d, "out", "200 null ok")
		if e := wantHold(t, d, path, holdTimedOut); e.Hold.HeldMs == nil || *e.Hold.HeldMs < int64(ms) {
			t.Errorf("held %+v", e.Hold)
		}
		if n := site.count("POST " + path); n != 1 {
			t.Errorf("the server got it %d times", n)
		}
		wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h" + count}), whyTimedOut)
		post(t, d, "again", path)
		wantOutcome(t, d, "again", "200 null ok")
		if count == flow.HoldAll { // it was held too
			eventually(t, "the log to show the next request", func() bool {
				found, _, _, _ := d.netlog.snapshot(networkFilter{types: []string{entryRequest}, url: "*" + path}, 1<<40)
				return len(found) == 2 && found[1].Hold.is(holdTimedOut)
			})
		}
	}
}

// leaveBySelf has the page go to url by itself. Driver.navigateToURL stops the page's
// requests first (go-rod's Page.stopLoading), which cancels them.
func leaveBySelf(t *testing.T, d *Driver, url string) {
	t.Helper()
	js(t, d, `url => { window.old = true; setTimeout(() => { url ? location.href = url : location.reload() }, 0); return '' }`, url)
	eventually(t, "the next page", func() bool {
		res, err := d.page.Timeout(5*time.Second).Eval(`url => !window.old && document.readyState === 'complete' && (!url || location.href === url)`, url)
		return err == nil && res.Value.Bool()
	})
}

// What the page gives up is over, and a hold of count 1 takes the repeat.
func TestHoldBrowserPageGivesUp(t *testing.T) {
	const send = `fetch('/save', {method: 'POST', signal: (window.stop = new AbortController()).signal}).catch(() => {}); return ''`
	for name, giveUp := range map[string]func(t *testing.T, d *Driver, base string){
		"canceled": func(t *testing.T, d *Driver, _ string) { js(t, d, `() => { stop.abort(); return '' }`) },
		"reloaded": func(t *testing.T, d *Driver, _ string) { leaveBySelf(t, d, "") },
		"left":     func(t *testing.T, d *Driver, base string) { leaveBySelf(t, d, base+"/?next") },
		"openLink": func(t *testing.T, d *Driver, base string) { mustPass(t, d.navigateToURL(base+"/?next")) },
	} {
		t.Run(name, func(t *testing.T) {
			d, site, base := holdDriver(t, false)
			mustPass(t, d.HoldNetwork(holdStep("h", "*/save")))
			js(t, d, `() => { `+send+` }`)
			heldBy(t, d, "h", 0)
			giveUp(t, d, base)
			js(t, d, `() => { `+send+` }`)
			eventually(t, "the repeat to be held", func() bool {
				found, _, _, _ := d.netlog.snapshot(networkFilter{types: []string{entryRequest}, url: "*/save"}, 1<<40)
				return len(found) == 2 && found[1].Hold.is(holdHeld) && found[0].Hold.is(holdCanceled)
			})
			mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}))
			site.waitFor(t, "POST /save")
		})
	}
	// A release that races the cancel settles the request, or says why not.
	t.Run("raced", func(t *testing.T) {
		d, _, _ := holdDriver(t, false)
		for range 20 {
			mustPass(t, d.HoldNetwork(holdStep("h", "*/save")))
			js(t, d, `() => { `+send+` }`)
			heldBy(t, d, "h", 0)
			js(t, d, `() => { setTimeout(() => stop.abort(), 0); return '' }`)
			if r := releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}); !r.Success {
				wantError(t, r, whyCanceled)
			}
		}
	})
}

// A page that left: a fetch of one in the back/forward cache, a beacon and a
// keepalive POST go to the server once.
func TestHoldBrowserPageLeaves(t *testing.T) {
	t.Run("back to it", func(t *testing.T) {
		d, site, base := holdDriver(t, false)
		mustPass(t, d.navigateToURL(base+"/cacheable"))
		mustPass(t, d.HoldNetwork(holdStep("h", "*/save")))
		post(t, d, "out", "/save")
		heldBy(t, d, "h", 0)
		leaveBySelf(t, d, base+"/?next")
		wantHold(t, d, "/save", holdContinued)
		wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}), whyLeft)
		mustPass(t, d.back(&flow.BackStep{}))
		wantOutcome(t, d, "out", "200 null ok")
		if n := site.count("POST /save"); n != 1 {
			t.Errorf("the server got it %d times", n)
		}
	})
	for name, script := range map[string]string{
		"beacon":    `() => { navigator.sendBeacon('/save', 'b'); return '' }`,
		"keepalive": `() => { fetch('/save', {method: 'POST', keepalive: true, body: 'k'}).catch(() => {}); return '' }`,
	} {
		t.Run(name, func(t *testing.T) {
			d, site, base := holdDriver(t, false)
			mustPass(t, d.HoldNetwork(holdStep("h", "*/save")))
			js(t, d, script)
			heldBy(t, d, "h", 0)
			leaveBySelf(t, d, base+"/?next")
			site.waitFor(t, "POST /save")
			wantHold(t, d, "/save", holdContinued)
			wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}), whyLeft)
			time.Sleep(quiet)
			if n := site.count("POST /save"); n != 1 {
				t.Errorf("the server got it %d times", n)
			}
		})
	}
}

func TestHoldBrowserTabEnds(t *testing.T) {
	t.Run("closed", func(t *testing.T) {
		d, site, base := holdDriver(t, false)
		mustPass(t, d.openTab(&flow.OpenTabStep{URL: base + "/", TabLabel: "second"}))
		mustPass(t, d.HoldNetwork(holdStep("h", "*/save")))
		js(t, d, `() => { navigator.sendBeacon('/save', 'b'); return '' }`)
		heldBy(t, d, "h", 0)
		mustPass(t, d.closeTab())
		site.waitFor(t, "POST /save")
		wantHold(t, d, "/save", holdContinued)
		wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}), "is over", whyClosed)
		time.Sleep(quiet)
		if n := site.count("POST /save"); n != 1 {
			t.Errorf("the server got the beacon %d times", n)
		}
	})
	t.Run("crashed", func(t *testing.T) {
		d, site, _ := holdDriver(t, false)
		mustPass(t, d.HoldNetwork(holdStep("h", "*/save")))
		mustPass(t, d.HoldNetwork(holdStep("empty", "*/never")))
		post(t, d, "out", "/save")
		heldBy(t, d, "h", 0)
		waits := make(chan *core.CommandResult, 1)
		go func() {
			waits <- d.WaitForHeldRequest(awaitStep("empty", 0, 2*int(crashTold/time.Millisecond)), core.MaxNetworkData)
		}()
		go func() { _ = d.page.Timeout(2 * time.Second).Navigate("chrome://crash") }()
		select {
		case r := <-waits:
			wantError(t, r, "is over", whyCrashed)
		case <-time.After(crashTold):
			t.Fatal("the wait did not end")
		}
		wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}), whyCrashed)
		wantHold(t, d, "/save", holdCanceled)
		if n := site.count("POST /save"); n != 0 {
			t.Errorf("the server got it %d times", n)
		}
	})
}

// Close never lets a held request go out, and Chrome exits by itself.
func TestHoldBrowserClose(t *testing.T) {
	for n := range 10 {
		t.Run(fmt.Sprint(n+1), func(t *testing.T) {
			out := captureLog(t)
			d, site, _ := holdDriver(t, false)
			mustPass(t, d.HoldNetwork(holdAll("h", "*/save?*")))
			js(t, d, `() => {
				fetch('/save?plain', {method: 'POST', body: 'p'}).catch(() => {});
				fetch('/save?keepalive', {method: 'POST', keepalive: true, body: 'k'}).catch(() => {});
				navigator.sendBeacon('/save?beacon', 'b'); return '' }`)
			heldBy(t, d, "h", 2)
			if err := d.Close(); err != nil {
				t.Fatal(err)
			}
			time.Sleep(quiet / 5) // for the server to read what was sent
			for _, kind := range []string{"plain", "keepalive", "beacon"} {
				if got := site.count("POST /save?" + kind); got != 0 {
					t.Errorf("the server got the %s POST %d times", kind, got)
				}
			}
			if text := out.String(); strings.Contains(text, "the browser is killed") {
				t.Errorf("Chrome did not exit by itself: %s", text)
			}
		})
	}
}

// A dedicated worker pauses on its page's session: its script and its requests
// are the tab's.
func TestHoldBrowserWorker(t *testing.T) {
	const worker = `name => { const script = "onmessage = e => fetch('" + location.origin + "' + e.data).then(r => r.text()).then(postMessage)";
		window[name] = new Worker(URL.createObjectURL(new Blob([script]))); window[name].onmessage = e => { window.said = e.data }; return '' }`
	const ask = `(name, path) => { window.said = ''; window[name].postMessage(path); return '' }`
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		d, site, _ := holdDriver(t, webOnly)
		js(t, d, worker, "before")
		mustPass(t, d.mockNetwork(mockBody("*/asked?*", "mock")))
		mustPass(t, d.HoldNetwork(holdAll("fetches", "*/asked?*")))
		js(t, d, worker, "after")
		for _, name := range []string{"before", "after"} {
			js(t, d, ask, name, "/asked?"+name)
			if u := heldBy(t, d, "fetches", 0).URL; !strings.HasSuffix(u, "/asked?"+name) {
				t.Errorf("held %s", u)
			}
			mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "fetches", Count: flow.HoldOne}))
			wantOutcome(t, d, "said", "mock")
		}
		// A worker that is ended gives up its fetch. Chrome may still take the
		// continue, when its session ends before the fetch is canceled.
		js(t, d, ask, "after", "/asked?ended")
		heldBy(t, d, "fetches", 0)
		js(t, d, `() => { after.terminate(); return '' }`)
		eventually(t, "the ended worker's request to be let go", func() bool {
			h := logged(t, d, entryRequest, "/asked?ended").Hold
			return h.is(holdCanceled) || h.is(holdContinued)
		})
		wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "fetches"}), "nothing to release")

		// Its script stays held, until a release or the timeout.
		for _, how := range []string{"release", "timeout"} {
			step := holdStep(how, "*/worker.js?"+how)
			ms := 1500
			if how == "timeout" {
				step.HoldTimeoutMs = &ms
			}
			mustPass(t, d.HoldNetwork(step))
			js(t, d, `how => { window.w = new Worker('/worker.js?' + how); return '' }`, how)
			heldBy(t, d, how, 0)
			js(t, d, `() => { w.terminate(); return '' }`)
			time.Sleep(quiet)
			if e := logged(t, d, entryRequest, "/worker.js?"+how); !e.Hold.is(holdHeld) {
				t.Errorf("the script of an ended worker is %+v", e.Hold)
			}
			if how == "release" {
				mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: how}))
				wantHold(t, d, "/worker.js?"+how, holdContinued)
			} else {
				wantHold(t, d, "/worker.js?"+how, holdTimedOut)
			}
		}
		// A script that is released runs.
		mustPass(t, d.HoldNetwork(holdStep("script", "*/worker.js?runs")))
		js(t, d, `() => { window.w = new Worker('/worker.js?runs'); return '' }`)
		heldBy(t, d, "script", 0)
		mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "script"}))
		site.waitFor(t, "GET /by-worker?runs")
	})
}

// A release does not wait for a step that is stuck, and leaves a dialog open.
func TestHoldBrowserBesideAStuckStep(t *testing.T) {
	d, _, base := holdDriver(t, false)
	d.config.StallTimeout = time.Second
	mustPass(t, d.HoldNetwork(holdStep("document", "*/?held")))
	r := d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: base + "/?held"})
	if stallOf(r) == nil {
		t.Fatalf("openLink did not stall: %+v %v", r, r.Error)
	}
	// openLink returns only after the release, so neither step waited for it.
	heldBy(t, d, "document", 0)
	if d.stuckName() == "" {
		t.Error("openLink returned while its document was held")
	}
	mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "document"}))
	if _, ok := d.waitStuck(20 * time.Second); !ok {
		t.Fatal("openLink never returned")
	}

	mustPass(t, d.HoldNetwork(holdStep("h", "*/save")))
	js(t, d, `() => { fetch('/save').then(r => { window.out = r.status }); setTimeout(() => { window.said = confirm('open') }, 0); return '' }`)
	heldBy(t, d, "h", 0)
	dialog := func() *core.CommandResult {
		return d.Execute(&flow.JavascriptDialogStep{BaseStep: flow.BaseStep{StepType: flow.StepJavascriptDialog, TimeoutMs: 10_000}})
	}
	mustPass(t, dialog())
	mustPass(t, d.WaitForHeldRequest(awaitStep("h", 0, 1000), core.MaxNetworkData))
	mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}))
	mustPass(t, dialog())
}

// waitForNetworkIdle names a held request, each hop of a redirect is held, and a
// preflight is not.
func TestHoldBrowserBesideTheLog(t *testing.T) {
	d, site, base := holdDriver(t, false)
	mustPass(t, d.HoldNetwork(holdAll("h", "*/save*")))
	post(t, d, "out", "/save")
	heldBy(t, d, "h", 0)
	wantError(t, d.WaitForNetworkIdle(idleStep(50, 300)), "/save")
	mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h", Count: flow.HoldOne}))
	wantOutcome(t, d, "out", "200 null ok")

	post(t, d, "out", "/save?redirect=/save2")
	for _, path := range []string{"/save?redirect=/save2", "/save2"} {
		if u := heldBy(t, d, "h", 0).URL; u != base+path {
			t.Errorf("held %s, want %s", u, path)
		}
		mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h", Count: flow.HoldOne}))
	}
	wantOutcome(t, d, "out", "200 null ok")

	// The other host is another origin, which the header has Chrome ask first.
	other := strings.Replace(base, "127.0.0.1", "localhost", 1)
	post(t, d, "cross", other+"/save?cross")
	if h := heldBy(t, d, "h", 0); h.Method != "POST" || site.count("OPTIONS /save?cross") != 1 {
		t.Errorf("held %+v, %d preflights", h, site.count("OPTIONS /save?cross"))
	}
	mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}))
	wantOutcome(t, d, "cross", "200 null ok")
}

// A frame on its page's session is the tab's, and another tab is not.
func TestHoldBrowserFrameAndTabs(t *testing.T) {
	d, _, base := holdDriver(t, false)
	first := d.page
	mustPass(t, d.HoldNetwork(holdAll("h", "*/fetched?*")))
	js(t, d, `() => { const f = document.createElement('iframe'); f.src = '/frame?in'; document.body.append(f); return '' }`)
	if u := heldBy(t, d, "h", 0).URL; u != base+"/fetched?in" {
		t.Errorf("held %s", u)
	}
	mustPass(t, d.openTab(&flow.OpenTabStep{URL: base + "/", TabLabel: "second"}))
	if got := fetched(t, d.page, "/fetched?second"); got != "ok" {
		t.Errorf("the other tab's request: %q", got)
	}
	// The release works from there, and the first tab stays usable.
	mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}))
	if got := fetched(t, first, "/fetched?after"); got != "ok" {
		t.Errorf("the first tab's request: %q", got)
	}
}

// askFrame adds a frame at url, a page that runs what it is sent, and sendFrame
// has it run script.
func askFrame(t *testing.T, d *Driver, url string) {
	t.Helper()
	js(t, d, `url => new Promise(ready => { onmessage = () => ready('');
		window.asked = document.createElement('iframe'); asked.src = url; document.body.append(asked) })`, url)
}

func sendFrame(t *testing.T, d *Driver, script string) {
	t.Helper()
	js(t, d, `script => { asked.contentWindow.postMessage(script, '*'); return '' }`, script)
}

// ownSessions is how many frames have a session of their own.
func ownSessions(d *Driver) (n int) {
	d.fetch.mu.Lock()
	defer d.fetch.mu.Unlock()
	for _, s := range d.fetch.sessions {
		if s.frame != "" {
			n++
		}
	}
	return n
}

// A cross-site frame's requests and its dedicated worker's are the tab's, in a
// process of its own too, where no mock acts on them.
func TestHoldBrowserCrossSiteFrames(t *testing.T) {
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		d, site, base := holdDriver(t, webOnly)
		at, _ := url.Parse(base)
		other := "http://" + otherHost(at.Hostname()) + ":" + at.Port()
		own := 0
		if webOnly {
			own = 1
		}
		askFrame(t, d, other+"/asks")
		if n := ownSessions(d); n != own {
			t.Fatalf("%d frames have a session of their own, want %d", n, own)
		}
		// settle releases what h holds to path, which the page sent once.
		settle := func(path string) {
			t.Helper()
			if u := heldBy(t, d, "h", 0).URL; !strings.HasSuffix(u, path) {
				t.Errorf("held %s, want %s", u, path)
			}
			time.Sleep(quiet / 5)
			if n := site.count("GET " + path); n != 0 {
				t.Errorf("the server got %s %d times while it was held", path, n)
			}
			mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h", Count: flow.HoldOne}))
			wantHold(t, d, path, holdContinued)
		}
		mustPass(t, d.mockNetwork(mockBody("*/fetched?mock*", "mock")))
		mustPass(t, d.HoldNetwork(holdAll("h", "*/fetched?*")))
		sendFrame(t, d, `fetch('/fetched?there')`)
		settle("/fetched?there")
		site.waitFor(t, "GET /fetched?there")
		sendFrame(t, d, `fetch('/fetched?mock')`)
		settle("/fetched?mock")
		if e := logged(t, d, entryResponse, "/fetched?mock"); e.Mocked == webOnly {
			t.Errorf("the mock acted: %t", e.Mocked)
		}
		mustPass(t, d.HoldNetwork(holdStep("script", "*/worker.js?there")))
		mustPass(t, d.HoldNetwork(holdStep("worker", "*/by-worker?there")))
		sendFrame(t, d, `new Worker('/worker.js?there')`)
		for _, name := range []string{"script", "worker"} {
			heldBy(t, d, name, 0)
			mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: name}))
		}
		site.waitFor(t, "GET /by-worker?there")

		// One that starts later, by its first request, and its worker.
		mustPass(t, d.HoldNetwork(holdStep("worker", "*/by-worker?later")))
		js(t, d, `url => { window.later = document.createElement('iframe'); later.src = url; document.body.append(later); return '' }`, other+"/frame?later")
		settle("/fetched?later")
		heldBy(t, d, "worker", 0)
		mustPass(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "worker"}))
		site.waitFor(t, "GET /by-worker?later")
		// One that starts in the page's process, moves to one of its own, and then
		// to a third site's. Of its way back see TestFetchFactFrameMovesBack.
		third := other
		if webOnly {
			third = "http://frames." + thirdTestSite + ":" + at.Port()
		}
		js(t, d, `() => { window.moved = document.createElement('iframe'); document.body.append(moved); return '' }`)
		for n, to := range []string{base + "/frame?home", other + "/frame?away", third + "/frame?third"} {
			js(t, d, `url => { moved.src = url; return '' }`, to)
			settle("/fetched?" + []string{"home", "away", "third"}[n])
			if got, want := ownSessions(d), own*(2+min(n, 1)); got != want {
				t.Errorf("at %s, %d frames have a session of their own, want %d", to, got, want)
			}
		}
		// Interception goes off in all of them with the last hold.
		mustPass(t, d.clearNetworkMocks())
		sendFrame(t, d, `fetch('/fetched?after')`)
		site.waitFor(t, "GET /fetched?after")
		if r := d.WaitForHeldRequest(awaitStep("h", 0, 1), core.MaxNetworkData); r.Success || strings.Contains(r.Error.Error(), "frame") {
			t.Errorf("once it is cleared: %v", r.Error)
		}
	})
}

// frameOfItsOwn is a web-only driver with a cross-site frame, whose session is
// its own.
func frameOfItsOwn(t *testing.T) (*Driver, *fetchSite) {
	t.Helper()
	d, site, base := holdDriver(t, true)
	at, _ := url.Parse(base)
	askFrame(t, d, "http://"+otherHost(at.Hostname())+":"+at.Port()+"/asks")
	if n := ownSessions(d); n != 1 {
		t.Fatalf("%d frames have a session of their own", n)
	}
	return d, site
}

// A frame that is removed lets go of its requests: its beacon goes out once.
func TestHoldBrowserFrameIsRemoved(t *testing.T) {
	d, site := frameOfItsOwn(t)
	mustPass(t, d.HoldNetwork(holdStep("h", "*/save")))
	sendFrame(t, d, `navigator.sendBeacon('/save', 'b')`)
	heldBy(t, d, "h", 0)
	js(t, d, `() => { asked.remove(); return '' }`)
	site.waitFor(t, "POST /save")
	wantHold(t, d, "/save", holdContinued)
	wantError(t, releaseHold(d, flow.ReleaseNetworkStep{Name: "h"}), "nothing to release", whyLeft)
	time.Sleep(quiet)
	if n := site.count("POST /save"); n != 1 {
		t.Errorf("the server got the beacon %d times", n)
	}
	// The hold takes the next.
	post(t, d, "out", "/save")
	heldBy(t, d, "h", 0)
}

// Close never lets a request go out that a frame has, and Chrome exits by itself.
func TestHoldBrowserFrameClose(t *testing.T) {
	for n := range 10 {
		t.Run(fmt.Sprint(n+1), func(t *testing.T) {
			out := captureLog(t)
			d, site := frameOfItsOwn(t)
			mustPass(t, d.HoldNetwork(holdAll("h", "*/save")))
			sendFrame(t, d, `fetch('/save', {method: 'POST', body: 'b'}).catch(() => {})`)
			heldBy(t, d, "h", 0)
			if err := d.Close(); err != nil {
				t.Fatal(err)
			}
			time.Sleep(quiet / 5) // for the server to read what was sent
			if got := site.count("POST /save"); got != 0 {
				t.Errorf("the server got the held POST %d times", got)
			}
			if text := out.String(); strings.Contains(text, "the browser is killed") {
				t.Errorf("Chrome did not exit by itself: %s", text)
			}
		})
	}
}

// Once the session ends, a held request's timeout sends it no more, however long
// the rest of the session's end takes. The recording and the log go on till then.
func TestHoldBrowserEndHolds(t *testing.T) {
	needFFmpeg(t)
	d, site, _ := holdDriver(t, false)
	ms := 1500
	step := holdAll("h", "*/save*")
	step.HoldTimeoutMs = &ms
	mustPass(t, d.HoldNetwork(step))
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	post(t, d, "out", "/save?held")
	heldBy(t, d, "h", 0)
	d.EndHolds()
	wantOutcome(t, d, "out", "TypeError: Failed to fetch")
	post(t, d, "late", "/save?late")
	wantOutcome(t, d, "late", "TypeError: Failed to fetch")
	post(t, d, "other", "/other")
	wantOutcome(t, d, "other", "200 null ok")
	time.Sleep(time.Duration(ms) * time.Millisecond)
	if e := logged(t, d, entryRequest, "/save?held"); !e.Hold.is(holdFailed) {
		t.Errorf("the log shows %+v", e.Hold)
	}
	stats, err := d.StopFrameRecording(filepath.Join(t.TempDir(), "r.mp4"))
	if err != nil || stats.Frames == 0 {
		t.Errorf("the recording: %+v, %v", stats, err)
	}
	if err := d.Close(); err != nil {
		t.Error(err)
	}
	if held, late := site.count("POST /save?held"), site.count("POST /save?late"); held != 0 || late != 0 {
		t.Errorf("the server got the held request %d times, and the late one %d", held, late)
	}
}

//go:build !windows

package cdp

// maestro-d: mockNetwork, blockNetwork and clearNetworkMocks in a real
// Chromium (fetch.go).

import (
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
)

func mustPass(t *testing.T, r *core.CommandResult) {
	t.Helper()
	if !r.Success {
		t.Fatal(r.Error)
	}
}

func mockBody(url, body string) *flow.MockNetworkStep {
	return &flow.MockNetworkStep{URL: url, Response: flow.MockResponseSpec{Body: body}}
}

// fetched is what page gets for path: the body, or why there is none.
func fetched(t *testing.T, page *rod.Page, path string) string {
	t.Helper()
	res, err := page.Timeout(10*time.Second).Eval(`p => fetch(p).then(r => r.text(), e => 'failed: ' + e)`, path)
	if err != nil {
		return "no answer: " + err.Error()
	}
	return res.Value.Str()
}

// twoTabs is a browser with two tabs on logSite, the second one current.
func twoTabs(t *testing.T, firstTab ...*flow.MockNetworkStep) (d *Driver, first *rod.Page) {
	t.Helper()
	srv := logSite(t)
	d = logDriver(t, Config{URL: srv.URL + "/"})
	first = d.page
	for _, mock := range firstTab {
		mustPass(t, d.mockNetwork(mock))
	}
	mustPass(t, d.openTab(&flow.OpenTabStep{URL: srv.URL + "/", TabLabel: "second"}))
	return d, first
}

// A request is answered on the tab it came from, whatever tab is current.
func TestFetchMockOfATabThatIsNotCurrent(t *testing.T) {
	d, first := twoTabs(t, mockBody("*/mocked", "mock"))
	if got := fetched(t, first, "/mocked"); got != "mock" {
		t.Errorf("the mocked request of the first tab: %q", got)
	}
	if got := fetched(t, first, "/plain"); got != "ok" {
		t.Errorf("a plain request of the first tab: %q", got)
	}
	// The rules act where a mockNetwork or blockNetwork ran.
	if got := fetched(t, d.page, "/mocked"); got != "ok" {
		t.Errorf("the second tab, where nothing was mocked: %q", got)
	}
}

func TestFetchMockInASecondTab(t *testing.T) {
	d, first := twoTabs(t, mockBody("*/one", "mock one"))
	mustPass(t, d.mockNetwork(mockBody("*/two", "mock two")))
	for name, page := range map[string]*rod.Page{"second": d.page, "first": first} {
		for path, want := range map[string]string{"/one": "mock one", "/two": "mock two", "/plain": "ok"} {
			if got := fetched(t, page, path); got != want {
				t.Errorf("%s of the %s tab: %q, want %q", path, name, got, want)
			}
		}
	}
}

func TestFetchClearEndsEveryTab(t *testing.T) {
	d, first := twoTabs(t, mockBody("*/mocked", "mock"))
	mustPass(t, d.blockNetwork(&flow.BlockNetworkStep{Patterns: []string{"*/blocked"}}))
	if got := fetched(t, d.page, "/blocked"); !strings.HasPrefix(got, "failed") {
		t.Errorf("the blocked request: %q", got)
	}
	mustPass(t, d.clearNetworkMocks())
	for name, page := range map[string]*rod.Page{"second": d.page, "first": first} {
		for _, path := range []string{"/mocked", "/blocked"} {
			if got := fetched(t, page, path); got != "ok" {
				t.Errorf("%s of the %s tab after the clear: %q", path, name, got)
			}
		}
	}
	mustPass(t, d.mockNetwork(mockBody("*/mocked", "again")))
	if got := fetched(t, d.page, "/mocked"); got != "again" {
		t.Errorf("a mock after the clear: %q", got)
	}
}

// Chrome refuses a status it knows no phrase for, unless it is given one.
func TestFetchMockStatuses(t *testing.T) {
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	for path, status := range map[string]int{"/s299": 299, "/s520": 520, "/s503": 503} {
		mustPass(t, d.mockNetwork(&flow.MockNetworkStep{URL: "*" + path, Response: flow.MockResponseSpec{Status: status, Body: "mock"}}))
		res, err := d.page.Timeout(10*time.Second).Eval(`p => fetch(p).then(r => r.status)`, path)
		if err != nil {
			t.Errorf("a mock with status %d: no answer: %v", status, err)
		} else if res.Value.Int() != status {
			t.Errorf("a mock with status %d answered %d", status, res.Value.Int())
		}
	}
}

// A header Chrome does not take leaves the request to its server, unmarked.
func TestFetchMockRefusedByChrome(t *testing.T) {
	out := captureLog(t)
	srv := logSite(t)
	d := logDriver(t, Config{URL: srv.URL + "/"})
	mustPass(t, d.mockNetwork(&flow.MockNetworkStep{URL: "*/mocked", Response: flow.MockResponseSpec{
		Headers: map[string]string{"Not a name": "header-secret"}, Body: "body-secret",
	}}))
	if got := fetched(t, d.page, "/mocked"); got != "ok" {
		t.Errorf("the request answered %q", got)
	}
	for _, kind := range []string{"request", "response"} {
		if e := logged(t, d, kind, "/mocked"); e.Mocked {
			t.Errorf("the %s is marked: %+v", kind, e)
		}
	}
	if text := out.String(); !strings.Contains(text, "refused the answer of a mock") || strings.Contains(text, "secret") || strings.Contains(text, "Not a name") {
		t.Errorf("the log: %s", text)
	}
}

// A dedicated worker of the tab is the tab's, and its requests are mocked.
func TestFetchMockInAWorker(t *testing.T) {
	check := func(t *testing.T, d *Driver) {
		mustPass(t, d.mockNetwork(mockBody("*/mocked", "mock")))
		got := js(t, d, `() => new Promise(done => {
			const script = "fetch('" + location.origin + "/mocked').then(r => r.text()).then(postMessage)";
			new Worker(URL.createObjectURL(new Blob([script]))).onmessage = e => done(e.data) })`)
		if got != "mock" {
			t.Errorf("the worker got %q", got)
		}
	}
	bothBrowsers(t, func(t *testing.T, webOnly bool) {
		if webOnly {
			d, _, _ := isolatedDriver(t, "/")
			check(t, d)
			return
		}
		check(t, logDriver(t, Config{URL: logSite(t).URL + "/"}))
	})
}

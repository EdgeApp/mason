package cdp

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// deadReads are the reads made outside the stall watchdog.
func deadReads(d *Driver) map[string]func() error {
	return map[string]func() error{
		"screenshot":      func() error { _, err := d.Screenshot(); return err },
		"hierarchy":       func() error { _, err := d.Hierarchy(); return err },
		"locate element":  func() error { _, err := d.LocateElement(flow.Selector{Text: "x"}); return err },
		"screenshot size": func() error { _, _, err := d.ScreenshotSize(); return err },
	}
}

func crashRig(t *testing.T) (*Driver, *dialogTransport, string) {
	t.Helper()
	d, f := fakeDialogDriver(t)
	d.netlog = newNetworkLog(NetworkLogConfig{})
	target := string(d.page.TargetID)
	d.netlog.mu.Lock()
	d.netlog.tabLocked(target)
	d.netlog.mu.Unlock()
	return d, f, target
}

// A screenshot of a page that hangs ends: by its limit, or by the tab's
// crash. No read is sent to a tab that crashed before.
func TestReadsOfAHungOrCrashedPageEnd(t *testing.T) {
	d, f, target := crashRig(t)
	calls := func() int {
		f.mu.Lock()
		defer f.mu.Unlock()
		return len(f.calls)
	}
	f.blockShots = true
	saved := pageReadTimeout
	defer func() { pageReadTimeout = saved }()
	pageReadTimeout = 50 * time.Millisecond
	if _, err := d.Screenshot(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("a hung page: %v", err)
	}
	pageReadTimeout = saved
	time.AfterFunc(50*time.Millisecond, func() { d.netlog.targetCrashed(target) })
	if _, err := d.Screenshot(); !errors.Is(err, errTabCrashed) {
		t.Fatalf("a crash during the screenshot: %v", err)
	}
	sent := calls()
	for name, read := range deadReads(d) {
		if err := read(); !errors.Is(err, errTabCrashed) || !strings.HasPrefix(err.Error(), name+": ") {
			t.Errorf("%s of a crashed tab: %v", name, err)
		}
	}
	if n := calls(); n != sent {
		t.Errorf("%d calls were sent to a crashed tab", n-sent)
	}
}

// Chrome can fail the navigation that crashes a tab at once and tell of the
// crash seconds later, past the time openLink takes to clean up. The tab does
// not count as crashed until then, so each read is sent, gets no answer, and
// ends with the crash.
func TestReadsEndWithACrashToldLate(t *testing.T) {
	for name := range deadReads(nil) {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			d, f, target := crashRig(t)
			d.SetFindTimeout(5000)
			f.onNavigate = func(context.Context) ([]byte, error) {
				f.dead.Store(true)
				return []byte(`{"frameId":"F","errorText":"net::ERR_ABORTED"}`), nil
			}
			if r := d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: "chrome://crash"}); r.Success {
				t.Fatal("openLink of a page that crashes succeeded")
			}
			if d.netlog.crashes(d.page.TargetID).crashed {
				t.Fatal("the crash was told before the read")
			}
			time.AfterFunc(300*time.Millisecond, func() { d.netlog.targetCrashed(target) })
			done := make(chan error, 1)
			go func() { done <- deadReads(d)[name]() }()
			select {
			case err := <-done:
				if !errors.Is(err, errTabCrashed) {
					t.Errorf("the read ended with %v", err)
				}
			case <-time.After(5 * time.Second):
				t.Error("the read did not end with the crash")
			}
		})
	}
}

// LocateElement may search for its own find timeout, though pageReadTimeout is
// shorter. A page that hangs ends it past both, and a crash between the look
// at the tab and the read is not missed.
func TestLocateElementKeepsTheFindTimeout(t *testing.T) {
	d, f, target := crashRig(t)
	saved := pageReadTimeout
	defer func() { pageReadTimeout = saved }()
	pageReadTimeout = 100 * time.Millisecond
	d.SetFindTimeout(500)
	locate := func() (time.Duration, error) {
		start := time.Now()
		_, err := d.LocateElement(flow.Selector{TextContains: "x"})
		return time.Since(start), err
	}
	var missing *elementNotFoundError
	if took, err := locate(); took < 500*time.Millisecond || !errors.As(err, &missing) || errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("no element: %v after %s", err, took)
	}
	f.dead.Store(true)
	if took, err := locate(); took < 600*time.Millisecond || took > 5*time.Second || !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("a hung page: %v after %s", err, took)
	}
	if d.locating != nil {
		t.Error("the search is still on")
	}
	d.netlog.targetCrashed(target)
	page, _, done := d.readPage(0)
	if err := page.GetContext().Err(); err == nil || !errors.Is(done(err), errTabCrashed) || done(nil) != nil {
		t.Errorf("a read begun just after the crash: %v", err)
	}
}

// The stall watchdog does not end a browser script that names no timeout
// either. A crash ends it, and none is sent to a tab that crashed before.
func TestUnwatchedCallsEndWithACrash(t *testing.T) {
	file := filepath.Join(t.TempDir(), "script.js")
	if err := os.WriteFile(file, []byte("return 1"), 0o600); err != nil {
		t.Fatal(err)
	}
	for name, step := range map[string]flow.Step{
		"evalBrowserScript": evalStep(),
		"runBrowserScript":  &flow.RunBrowserScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepRunBrowserScript}, File: file},
	} {
		for _, before := range []bool{false, true} {
			d, f, target := crashRig(t)
			calls := func() int {
				f.mu.Lock()
				defer f.mu.Unlock()
				return len(f.calls)
			}
			f.dead.Store(true)
			crash := func() { d.netlog.targetCrashed(target) }
			if before {
				crash()
			} else {
				time.AfterFunc(100*time.Millisecond, crash)
			}
			sent := calls()
			done := make(chan error, 1)
			go func() { done <- d.Execute(step).Error }()
			select {
			case err := <-done:
				if !errors.Is(err, errTabCrashed) {
					t.Errorf("%s, crashed before %t: %v", name, before, err)
				}
			case <-time.After(5 * time.Second):
				t.Fatalf("%s, crashed before %t, did not end", name, before)
			}
			if n := calls() - sent; before && n != 0 {
				t.Errorf("%s: %d calls were sent to a crashed tab", name, n)
			}
		}
	}
}

func evalStep() flow.Step {
	return &flow.EvalBrowserScriptStep{BaseStep: flow.BaseStep{StepType: flow.StepEvalBrowserScript}, Script: "return 1"}
}

// blankSteps are the steps that navigate to about:blank.
func blankSteps() map[string]flow.Step {
	return map[string]flow.Step{
		"stopApp": &flow.StopAppStep{BaseStep: flow.BaseStep{StepType: flow.StepStopApp}},
		"killApp": &flow.KillAppStep{BaseStep: flow.BaseStep{StepType: flow.StepKillApp}},
	}
}

// stopApp and killApp bring a crashed tab back, so a browser script right
// after one runs, before the recorder is told of the navigation. One whose
// navigation failed leaves the tab crashed.
func TestScriptRightAfterStopAppOnACrashedTab(t *testing.T) {
	for name, step := range blankSteps() {
		d, f, target := crashRig(t)
		f.dead.Store(true)
		d.netlog.targetCrashed(target)
		f.onNavigate = func(context.Context) ([]byte, error) { return nil, errors.New("no navigation") }
		if r := d.Execute(step); r.Success {
			t.Fatalf("%s succeeded without its navigation", name)
		}
		if r := d.Execute(evalStep()); !errors.Is(r.Error, errTabCrashed) {
			t.Errorf("a script after a failed %s: %v", name, r.Error)
		}
		f.onNavigate = func(context.Context) ([]byte, error) {
			f.dead.Store(false)
			return []byte(`{"frameId":"F"}`), nil
		}
		if r := d.Execute(step); !r.Success {
			t.Fatalf("%s: %v", name, r.Error)
		}
		if r := d.Execute(evalStep()); !r.Success {
			t.Errorf("a script right after %s: %v", name, r.Error)
		}
	}
}

func TestScriptRightAfterStopApp_RealBrowser(t *testing.T) {
	d := logDriver(t, Config{URL: logSite(t).URL + "/"})
	for name, step := range blankSteps() {
		crashTab(t, d)
		if r := d.Execute(step); !r.Success {
			t.Fatalf("%s: %v", name, r.Error)
		}
		if r := d.Execute(evalStep()); !r.Success {
			t.Errorf("a script right after %s: %v", name, r.Error)
		}
	}
}

// The Network domain is not turned on or off on a crashed tab; a navigation
// goes first there, and turns it on after. A crash of the page it went to
// ends it.
func TestNavigationOfACrashedTab(t *testing.T) {
	d, f, target := crashRig(t)
	open := func(crash bool) error {
		return d.navigateAndWait(d.page, func(p *rod.Page) error {
			if n := f.count("Network.enable"); n != 0 {
				t.Errorf("Network.enable was sent %d times before the navigation", n)
			}
			if crash {
				d.netlog.targetCrashed(target)
			}
			return p.GetContext().Err()
		})
	}
	d.netlog.targetCrashed(target)
	if _, err := d.observeNetwork(d.page, d.page.GetContext(), func(*proto.NetworkRequestWillBeSent) {}); !errors.Is(err, errTabCrashed) {
		t.Errorf("observing a crashed tab: %v", err)
	}
	if err := open(true); !errors.Is(err, errTabCrashed) {
		t.Errorf("a page that crashes too: %v", err)
	}
	if !d.netlog.crashes(d.page.TargetID).crashed {
		t.Error("the second crash was forgotten")
	}
	if err := open(false); err != nil {
		t.Errorf("a page that lives: %v", err)
	}
	if d.netlog.crashes(d.page.TargetID).crashed || f.count("Network.enable") != 1 || f.count("Network.disable") != 1 {
		t.Errorf("after it: enable %d, disable %d", f.count("Network.enable"), f.count("Network.disable"))
	}

	// A crash while an observer listens leaves the domain to be turned on again.
	o, err := d.observeNetwork(d.page, d.page.GetContext(), func(*proto.NetworkRequestWillBeSent) {})
	if err != nil {
		t.Fatal(err)
	}
	d.netlog.targetCrashed(target)
	if err := o.close(); err != nil || f.count("Network.disable") != 1 {
		t.Errorf("closed on a crashed tab: %v, disable %d", err, f.count("Network.disable"))
	}
	d.netlog.crashes(d.page.TargetID).navigated()
	if o, err = d.observeNetwork(d.page, d.page.GetContext(), func(*proto.NetworkRequestWillBeSent) {}); err != nil {
		t.Fatal(err)
	}
	if err := o.close(); err != nil || f.count("Network.enable") != 3 {
		t.Errorf("observed again: %v, enable %d", err, f.count("Network.enable"))
	}
}

// clearSteps are the steps that clear the browser's state.
func clearSteps(url string) map[string]flow.Step {
	return map[string]flow.Step{
		"clearState": &flow.ClearStateStep{BaseStep: flow.BaseStep{StepType: flow.StepClearState}},
		"launchApp":  &flow.LaunchAppStep{BaseStep: flow.BaseStep{StepType: flow.StepLaunchApp}, AppID: url, ClearState: true},
	}
}

// clearState, alone or in launchApp, sends a crashed tab nothing. A crash
// while it clears ends it, whichever call the crash comes in, and launchApp
// does not go on.
func TestClearStateOfATabThatCrashes(t *testing.T) {
	for name, step := range clearSteps("http://x/") {
		for _, during := range []string{"", "Network.clearBrowserCookies", "Runtime.", "Network.clearBrowserCache"} {
			d, f, target := crashRig(t)
			f.hook = func(method string) {
				if during != "" && strings.HasPrefix(method, during) && !d.netlog.crashes(d.page.TargetID).crashed {
					d.netlog.targetCrashed(target)
				}
			}
			if during == "" {
				d.netlog.targetCrashed(target)
			}
			f.mu.Lock()
			before := len(f.calls)
			f.mu.Unlock()
			if r := d.Execute(step); r.Success || !errors.Is(r.Error, errTabCrashed) || !strings.Contains(r.Error.Error(), "open a page in it first (openLink)") {
				t.Errorf("%s, crashed during %q: %+v", name, during, r)
			}
			if !d.netlog.crashes(d.page.TargetID).crashed {
				t.Fatalf("%s never called %s", name, during)
			}
			f.mu.Lock()
			sent := len(f.calls) - before
			f.mu.Unlock()
			if during == "" && sent != 0 || f.count("Page.navigate") != 0 {
				t.Errorf("%s, crashed during %q: %d calls, %d navigations", name, during, sent, f.count("Page.navigate"))
			}
		}
	}
}

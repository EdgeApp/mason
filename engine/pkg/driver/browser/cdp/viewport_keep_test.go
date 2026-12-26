package cdp

// maestro-d: a screenshot leaves the device metrics another CDP client set.

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// otherClient is a second CDP session on d's page, as a test harness's
// puppeteer has.
func otherClient(t *testing.T, d *Driver) *rod.Page {
	t.Helper()
	attached, err := proto.TargetAttachToTarget{TargetID: d.page.TargetID, Flatten: true}.Call(d.browser)
	if err != nil {
		t.Fatalf("attach a second session: %v", err)
	}
	return d.browser.PageFromSession(attached.SessionID)
}

// pageMetrics is the page's own innerWidth x innerHeight and pixel ratio.
func pageMetrics(t *testing.T, d *Driver) string {
	t.Helper()
	res, err := d.page.Eval(`() => innerWidth + 'x' + innerHeight + ' dpr' + devicePixelRatio`)
	if err != nil {
		t.Fatal(err)
	}
	return res.Value.Str()
}

// A screenshot (the REST screenshot, takeScreenshot, and a mask's element
// bounds) leaves the page at the size and pixel ratio another client set,
// for a page whose content fits the viewport and for one taller than it.
// Rod's full-page capture used to set back the attach size, so a harness's
// phone width or pixel ratio of 2 was lost at every screenshot.
func TestScreenshotKeepsAnotherClientsDeviceMetrics(t *testing.T) {
	pages := map[string]string{
		"fits": `<!DOCTYPE html><html><body style="margin:0;overflow:hidden"><p id="p">Fits</p></body></html>`,
		"tall": maskTestPage(),
	}
	captures := map[string]func(d *Driver) error{
		"Screenshot": func(d *Driver) error { _, err := d.Screenshot(); return err },
		"takeScreenshot": func(d *Driver) error {
			if res := d.Execute(&flow.TakeScreenshotStep{BaseStep: flow.BaseStep{StepType: flow.StepTakeScreenshot}}); !res.Success {
				return fmt.Errorf("takeScreenshot: %v", res.Error)
			}
			return nil
		},
		"LocateElement": func(d *Driver) error {
			_, err := d.LocateElement(flow.Selector{CSS: "body"})
			return err
		},
	}
	for pageName, html := range pages {
		for captureName, capture := range captures {
			t.Run(pageName+"/"+captureName, func(t *testing.T) {
				ts := newIframeTestServer(html)
				defer ts.Close()
				d := newTestDriver(t, ts.URL)
				defer d.Close()

				other := otherClient(t, d)
				if err := (proto.EmulationSetDeviceMetricsOverride{Width: 390, Height: 600, DeviceScaleFactor: 2}).Call(other); err != nil {
					t.Fatal(err)
				}
				const want = "390x600 dpr2"
				if got := pageMetrics(t, d); got != want {
					t.Fatalf("before the capture: %s, want %s", got, want)
				}
				if err := capture(d); err != nil {
					t.Fatal(err)
				}
				if got := pageMetrics(t, d); got != want {
					t.Errorf("after %s: %s, want %s", captureName, got, want)
				}
			})
		}
	}
}

// So does a screenshot that runs out of time while its layout is being set:
// the page hangs once its size is read, and Chrome lays it out when it is
// free again.
func TestScreenshotThatRunsOutKeepsTheLayout(t *testing.T) {
	ts := newIframeTestServer(maskTestPage())
	defer ts.Close()
	d := newTestDriver(t, ts.URL)
	defer d.Close()
	want := pageMetrics(t, d)
	if _, err := d.page.Eval(`() => {
		const ratio = devicePixelRatio
		let hang = () => { for (const end = Date.now() + 3000; Date.now() < end;); }
		Object.defineProperty(window, 'devicePixelRatio', {get() { setTimeout(hang, 0); hang = () => {}; return ratio }})
	}`); err != nil {
		t.Fatal(err)
	}
	saved := pageReadTimeout
	defer func() { pageReadTimeout = saved }()
	pageReadTimeout = time.Second
	if _, err := d.Screenshot(); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("the screenshot: %v", err)
	}
	if got := pageMetrics(t, d); got != want {
		t.Errorf("after it: %s, want %s", got, want)
	}
}

func TestContentFits(t *testing.T) {
	metrics := func(cw, ch float64, vw, vh int) *proto.PageGetLayoutMetricsResult {
		return &proto.PageGetLayoutMetricsResult{
			CSSContentSize:    &proto.DOMRect{Width: cw, Height: ch},
			CSSLayoutViewport: &proto.PageLayoutViewport{ClientWidth: vw, ClientHeight: vh},
		}
	}
	cases := []struct {
		name string
		m    *proto.PageGetLayoutMetricsResult
		want bool
	}{
		{"equal", metrics(390, 844, 390, 844), true},
		{"smaller", metrics(300, 500, 390, 844), true},
		{"taller", metrics(390, 1100, 390, 844), false},
		{"wider", metrics(400, 844, 390, 844), false},
		{"a fraction over", metrics(390.5, 844, 390, 844), false},
		{"no content size", &proto.PageGetLayoutMetricsResult{CSSLayoutViewport: &proto.PageLayoutViewport{ClientWidth: 1, ClientHeight: 1}}, false},
	}
	for _, c := range cases {
		if got := contentFits(c.m); got != c.want {
			t.Errorf("%s: contentFits = %v, want %v", c.name, got, c.want)
		}
	}
}

// The capture's layout and the restore keep this driver's mobile flag and
// screen size, and the restore takes the size and pixel ratio the page had.
func TestContentAndRestoredLayout(t *testing.T) {
	saved := proto.EmulationSetDeviceMetricsOverride{Width: 1024, Height: 768, Mobile: true, ScreenWidth: new(int)}
	whole := contentLayout(saved, 390, 1100)
	if whole.Width != 390 || whole.Height != 1100 || !whole.Mobile || whole.ScreenWidth != saved.ScreenWidth || whole.DeviceScaleFactor != 0 {
		t.Errorf("contentLayout = %+v", whole)
	}
	restored := restoredLayout(saved, 390, 600, 2)
	if restored.Width != 390 || restored.Height != 600 || restored.DeviceScaleFactor != 2 || !restored.Mobile || restored.ScreenWidth != saved.ScreenWidth {
		t.Errorf("restoredLayout = %+v", restored)
	}
	if saved.Width != 1024 || saved.Height != 768 {
		t.Errorf("saved changed: %+v", saved)
	}
}

package cdp

// maestro-d: telling whose size a page has (viewport.go, whose) in a real
// Chromium: clients that let go beside a step, zoomed pages, pages with globals
// of their own, and captures that run out of time. Headed windows are in
// viewport_headed_browser_test.go.

import (
	"context"
	"fmt"
	"math"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// release ends the other client's hold on the page, without a wait.
func release(t *testing.T, d *Driver, other *rod.Page, detach bool) {
	t.Helper()
	var err error
	if detach {
		err = proto.TargetDetachFromTarget{SessionID: other.SessionID}.Call(d.browser)
	} else {
		err = proto.EmulationClearDeviceMetricsOverride{}.Call(other)
	}
	if err != nil {
		t.Error(err)
	}
}

// A client that lets go while a step is under way does not leave its size
// behind: a harness that closes its connection does not wait.
func TestViewport_LetGoBesideAStep(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for i := range 40 {
		freshTab(t, d, url+"/")
		other := otherSession(t, d, d.page)
		resizeAs(t, other, 1440, 900, 1, false)
		done := make(chan struct{})
		go func() {
			defer close(done)
			release(t, d, other, i%2 == 0)
		}()
		time.Sleep(time.Duration(i%12) * time.Millisecond)
		anyStep(t, d)
		<-done
		anyStep(t, d)
		anyStep(t, d)
		if got := script(t, d, sizeAndRatio); got != "390x844 r1" {
			t.Errorf("run %d: the page is at %s", i, got)
		}
	}
}

// A client that lets go of an adopted size before the page is left, by the
// page itself or by a step, does not leave it to the new document. One that
// still holds the page keeps it there, whichever session is the older.
func TestViewport_LetGoThenANewDocument(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	elsewhere := viewportServer(t)
	size := sizeAndRatio + ` + ' ' + outerWidth`
	for _, held := range []viewport{{1440, 900, 1, false}, {412, 700, 3, true}} {
		for _, to := range []string{url + "/", elsewhere + "/tall", url + "/wide"} {
			for _, how := range []string{"clear", "detach", "still held"} {
				for _, byStep := range []bool{false, true} {
					t.Run(fmt.Sprintf("%+v %s %s step=%t", held, to[len(to)-5:], how, byStep), func(t *testing.T) {
						freshTab(t, d, url+"/")
						other := otherSession(t, d, d.page)
						resizeAs(t, other, held.W, held.H, held.Ratio, held.Mobile)
						for range 2 {
							anyStep(t, d)
						}
						if how != "still held" {
							release(t, d, other, how == "detach")
						}
						if byStep {
							openPage(t, d, to)
						} else {
							if _, err := (proto.RuntimeEvaluate{Expression: "document.documentElement.id = 'old'; location.href = '" + to + "'"}).Call(d.page); err != nil {
								t.Fatal(err)
							}
							for range 200 {
								if res, err := (proto.RuntimeEvaluate{Expression: "document.documentElement.id != 'old' && document.readyState == 'complete'"}).Call(d.page); err == nil && res.Result.Value.Bool() {
									break
								}
								time.Sleep(20 * time.Millisecond)
							}
						}
						if how == "still held" {
							for range 2 {
								anyStep(t, d)
								wantView(t, d, held.W, held.H)
							}
							if got := script(t, d, "devicePixelRatio + ' ' + (outerWidth == innerWidth)"); held.Mobile && !strings.HasPrefix(got, "3 ") {
								t.Errorf("the page lost its hold: %s", got)
							}
							return
						}
						anyStep(t, d)
						wantScript(t, d, size, "390x844 r1 756")
						wantView(t, d, 390, 844)
						if byStep && d.own.W == 390 {
							wantScript(t, d, "first", "390")
						}
					})
				}
			}
		}
	}
}

// A client that lets go while a step waits for a slow page.
func TestViewport_LetGoWhileAPageLoads(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for _, held := range []viewport{{1440, 900, 1, false}, {412, 700, 3, true}} {
		for _, detach := range []bool{false, true} {
			freshTab(t, d, url+"/")
			other := otherSession(t, d, d.page)
			resizeAs(t, other, held.W, held.H, held.Ratio, held.Mobile)
			anyStep(t, d)
			done := make(chan struct{})
			go func() {
				defer close(done)
				time.Sleep(200 * time.Millisecond)
				release(t, d, other, detach)
			}()
			openPage(t, d, url+"/slow")
			<-done
			anyStep(t, d)
			if got := script(t, d, sizeAndRatio); got != "390x844 r1" {
				t.Errorf("%+v detach=%t: the page is at %s", held, detach, got)
			}
		}
	}
}

// A tab behind another draws nothing: letting go of it shows only in the
// browser's view.
func TestViewport_LetGoOfAHiddenTab(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	switchTo := func(t *testing.T, page *rod.Page) { // as switchTab does
		t.Helper()
		if err := d.makeCurrent(page); err != nil {
			t.Fatal(err)
		}
	}
	// What a step does to the page's size before it runs. A tap on a hidden
	// page waits seconds for the browser.
	step := func(t *testing.T) {
		t.Helper()
		if !d.follow(d.page, viewportReadWait) {
			t.Error("the follow was missed")
		}
	}
	// 700x420 is within the window.
	for _, held := range []pageSize{{1100, 700}, {700, 420}} {
		for _, detach := range []bool{false, true} {
			for _, adopted := range []bool{false, true} {
				for _, current := range []bool{false, true} {
					t.Run(fmt.Sprintf("%v detach=%t adopted=%t current=%t", held, detach, adopted, current), func(t *testing.T) {
						first := d.page
						openPage(t, d, url+"/")
						other := otherSession(t, d, d.page)
						var second *rod.Page
						if current { // already hidden when it is resized
							freshTab(t, d, url+"/")
							second = d.page
							switchTo(t, first)
							wantScript(t, d, "document.visibilityState", "hidden")
						}
						resizeAs(t, other, held.w, held.h, 1, false)
						if adopted {
							for range 2 {
								step(t)
								wantView(t, d, held.w, held.h)
								wantScript(t, d, sizeAndRatio, fmt.Sprintf("%dx%d r1", held.w, held.h))
							}
							wantPNG(t, d, fmt.Sprintf("%dx%d", held.w, held.h))
						}
						if !current {
							freshTab(t, d, url+"/")
							second = d.page
						}
						release(t, d, other, detach)
						if !current {
							switchTo(t, first)
						}
						for range 2 {
							step(t)
							wantScript(t, d, sizeAndRatio, "390x844 r1")
							wantView(t, d, 390, 844)
						}
						wantPNG(t, d, "390x844")
						switchTo(t, second)
						mustOK(t, "closeTab", d.Execute(&flow.CloseTabStep{BaseStep: flow.BaseStep{StepType: flow.StepCloseTab}}))
					})
				}
			}
		}
	}
}

// A client that widens the page a pixel at a time holds it.
func TestViewport_AClientResizingByAPixel(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	freshTab(t, d, url+"/")
	other := otherSession(t, d, d.page)
	resizeAs(t, other, 1100, 800, 1, false)
	stop, done := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(done)
		for w := 1101; ; w++ {
			select {
			case <-stop:
				return
			case <-time.After(30 * time.Millisecond):
				_ = proto.EmulationSetDeviceMetricsOverride{Width: w, Height: 800, DeviceScaleFactor: 1}.Call(other)
			}
		}
	}()
	for range 4 {
		mustOK(t, "tapOnPoint", tapAt(d, "880, 100"))
	}
	close(stop)
	<-done
}

// A window the page opened is left to itself once its client lets go.
func TestViewport_LetGoOfAWindowThePageOpened(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for _, held := range []viewport{{390, 844, 2, true}, {1440, 900, 2, false}} {
		for _, navigate := range []bool{false, true} {
			for _, detach := range []bool{false, true} {
				t.Run(fmt.Sprintf("%+v navigate=%t detach=%t", held, navigate, detach), func(t *testing.T) {
					freshTab(t, d, url+"/")
					openPageWindow(t, d, url+"/", nil)
					opened := script(t, d, sizeAndRatio)
					other := otherSession(t, d, d.page)
					resizeAs(t, other, held.W, held.H, held.Ratio, held.Mobile)
					anyStep(t, d)
					wantView(t, d, held.W, held.H)
					release(t, d, other, detach)
					if navigate {
						openPage(t, d, url+"/tall")
					}
					for range 2 {
						anyStep(t, d)
					}
					wantScript(t, d, sizeAndRatio, opened)
					_ = script(t, d, "window.resizeTo(700, 600)")
					time.Sleep(300 * time.Millisecond)
					wantScript(t, d, "innerWidth + ' ' + outerWidth", "700 700")
					anyStep(t, d)
					if w, _ := d.view(); w != 700 {
						t.Errorf("the view is %d wide", w)
					}
				})
			}
		}
	}
}

// Another client may give the page precisely its window's content size.
func TestViewport_TheWindowsContentSize(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	freshTab(t, d, url+"/")
	other := otherSession(t, d, d.page)
	resizeAs(t, other, 1440, 900, 1, false)
	release(t, d, other, false)
	time.Sleep(300 * time.Millisecond)
	var w, h int
	if _, err := fmt.Sscanf(script(t, d, `innerWidth + 'x' + innerHeight`), "%dx%d", &w, &h); err != nil {
		t.Fatal(err)
	}
	if w == 1440 || w == 390 {
		t.Fatalf("the page was not let go: %dx%d", w, h)
	}
	other = otherSession(t, d, d.page)
	resizeAs(t, other, w, h, 1, false)
	_ = script(t, d, "events.length = 0")
	for range 2 {
		anyStep(t, d)
		wantView(t, d, w, h)
	}
	wantPNG(t, d, fmt.Sprintf("%dx%d", w, h))
	wantScript(t, d, "events.join()", "")
	// Letting go changes nothing on the page then, so it shows only once the
	// client has had another size.
	resizeAs(t, other, 1440, 900, 1, false)
	anyStep(t, d)
	release(t, d, other, true)
	anyStep(t, d)
	wantScript(t, d, sizeAndRatio, "390x844 r1")
}

// A desktop page stays one when its window is resized to the page's size, by
// itself or with the page.
func TestViewport_AWindowResizedToItsPage(t *testing.T) {
	d, url := viewportBrowser(t, 1280, 800)
	freshTab(t, d, url+"/wide") // 980 wide in a mobile layout
	resizeWindow := func(w, h int) {
		t.Helper()
		win, err := proto.BrowserGetWindowForTarget{TargetID: d.page.TargetID}.Call(d.browser)
		if err != nil {
			t.Fatal(err)
		}
		if err := (proto.BrowserSetWindowBounds{WindowID: win.WindowID, Bounds: &proto.BrowserBounds{Width: &w, Height: &h}}).Call(d.browser); err != nil {
			t.Fatal(err)
		}
		time.Sleep(200 * time.Millisecond)
		wantScript(t, d, "outerWidth + 'x' + outerHeight", fmt.Sprintf("%dx%d", w, h))
	}
	resizeWindow(1280, 800)
	for range 2 {
		anyStep(t, d)
		wantView(t, d, 1280, 800)
		if tab := d.tabs[d.page.TargetID]; tab.sent.Mobile || tab.adopted {
			t.Errorf("the page holds %+v, adopted=%t", tab.sent, tab.adopted)
		}
	}
	resizeWindow(820, 700)
	anyStep(t, d)
	resizeWindow(820, 600)
	resizeAs(t, otherSession(t, d, d.page), 820, 600, 1, false)
	for range 2 {
		anyStep(t, d)
		wantView(t, d, 820, 600)
		wantScript(t, d, sizeAndRatio, "820x600 r1")
		if tab := d.tabs[d.page.TargetID]; tab.sent.Mobile || !tab.adopted {
			t.Errorf("the page holds %+v, adopted=%t", tab.sent, tab.adopted)
		}
	}
}

// A held pointer's points are on the tab it was pressed on, also while a
// window of another size is current.
func TestViewport_APointerHeldOnAnotherTab(t *testing.T) {
	d, url := viewportBrowser(t, 1280, 800)
	for _, resized := range []bool{false, true} {
		t.Run(fmt.Sprintf("resized=%t", resized), func(t *testing.T) {
			freshTab(t, d, url+"/")
			first, w, h := d.page, 1280, 800
			mustOK(t, "pointerDown", d.PointerDown(&flow.PointerDownStep{BaseStep: flow.BaseStep{StepType: flow.StepPointerDown}, Point: "100, 100"}))
			openPageWindow(t, d, url+"/", nil)
			popup := d.page
			anyStep(t, d)
			if resized { // while it is not current
				w, h = 1440, 900
				resizeAs(t, otherSession(t, d, first), w, h, 1, false)
			}
			move := func(point string) *core.CommandResult {
				return d.PointerMove(&flow.PointerMoveStep{BaseStep: flow.BaseStep{StepType: flow.StepPointerMove}, Point: point})
			}
			mustOK(t, "pointerMove", move("900, 400"))
			mustFail(t, "a move past the page", move("1500, 400"), fmt.Sprintf("(0-%d)", w))
			up := d.PointerUp(&flow.PointerUpStep{BaseStep: flow.BaseStep{StepType: flow.StepPointerUp}, Point: "50%, 50%"})
			mustOK(t, "pointerUp", up)
			if want := fmt.Sprintf("(%d, %d)", w/2, h/2); !strings.Contains(up.Message, want) {
				t.Errorf("%s, want %s", up.Message, want)
			}
			// The free mouse is on the current tab again.
			mustFail(t, "a move past the popup", move("900, 400"), "(0-500)")
			if d.page != popup {
				t.Error("the current tab changed")
			}
			if w, _ := d.view(); w != 500 {
				t.Errorf("the current view is %d wide", w)
			}
		})
	}
}

// setOrientation and setViewport to what the page has do not touch it.
func TestViewport_ResizedToWhatItHas(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for _, v := range []viewport{{W: 390, H: 844}, {390, 844, 3, true}} {
		freshTab(t, d, url+"/")
		mustOK(t, "setViewport", d.Execute(setViewportStep(v.W, v.H, v.Ratio, v.Mobile)))
		time.Sleep(200 * time.Millisecond)
		_ = script(t, d, "(events.length = 0, matchMedia('(min-width: 700px)').onchange = () => events.push('wide'))")
		for range 5 {
			mustOK(t, "setOrientation", d.Execute(&flow.SetOrientationStep{BaseStep: flow.BaseStep{StepType: flow.StepSetOrientation}, Orientation: "PORTRAIT"}))
			mustOK(t, "setViewport", d.Execute(setViewportStep(v.W, v.H, v.Ratio, v.Mobile)))
		}
		time.Sleep(200 * time.Millisecond)
		wantScript(t, d, "events.join()", "")
		wantView(t, d, 390, 844)
	}
}

// A page's own globals are not its size.
func TestViewport_APagesOwnGlobals(t *testing.T) {
	d, url := viewportBrowser(t, 1280, 800)
	for _, how := range []string{"const", "var"} {
		freshTab(t, d, url+"/")
		if _, err := (proto.RuntimeEvaluate{Expression: how + ` innerWidth = 820, innerHeight = 420`}).Call(d.page); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			anyStep(t, d)
			wantView(t, d, 1280, 800)
			wantScript(t, d, "matchMedia('(width: 1280px) and (height: 800px)').matches", "true")
		}
	}
}

// The browser's own zoom is no other client's resize.
func TestViewport_BrowserZoom(t *testing.T) {
	d, url := viewportBrowser(t, 1280, 800)
	settings, err := d.browser.Page(proto.TargetCreateTarget{URL: "chrome://settings"})
	if err != nil {
		t.Fatal(err)
	}
	zoom := func(t *testing.T, z float64) {
		t.Helper()
		var err error
		for range 100 { // the settings page may still be loading
			var res *proto.RuntimeEvaluateResult
			res, err = proto.RuntimeEvaluate{Expression: fmt.Sprintf(`new Promise(done => chrome.settingsPrivate.setDefaultZoom(%g, done))`, z), AwaitPromise: true}.Call(settings)
			if err == nil && res.ExceptionDetails == nil {
				break
			}
			time.Sleep(50 * time.Millisecond)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	// layout is the page's size without the zoom.
	layout := func(t *testing.T, z float64, w, h int) {
		t.Helper()
		js := fmt.Sprintf(`Math.abs(innerWidth - %[2]d / %[1]g) < 1 && Math.abs(innerHeight - %[3]d / %[1]g) < 1`, z, w, h)
		for range 100 {
			if script(t, d, js) == "true" {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Errorf("at zoom %g the page is %s, want that of %dx%d", z, script(t, d, sizeAndRatio), w, h)
	}
	for _, z := range []float64{1.1, 0.75, 1.5} {
		for _, path := range []string{"/", "/tall"} {
			t.Run(fmt.Sprintf("%g %s", z, path), func(t *testing.T) {
				zoom(t, 1)
				ownViewport(t, d, viewport{W: 1280, H: 800})
				freshTab(t, d, url+path)
				zoom(t, z)
				for range 4 {
					anyStep(t, d)
					layout(t, z, 1280, 800)
					wantView(t, d, 1280, 800)
				}
				mustOK(t, "setViewport", d.Execute(setViewportStep(1024, 700, 0, false)))
				layout(t, z, 1024, 700)
				other := otherSession(t, d, d.page)
				resizeAs(t, other, 1440, 901, 1, false)
				for range 2 {
					anyStep(t, d)
					layout(t, z, 1440, 901)
					wantView(t, d, 1440, 901)
				}
				mustOK(t, "tapOnPoint", tapAt(d, "50%, 50%"))
				wantTap(t, d, 1440/z/2, 901/z/2)
				release(t, d, other, false)
				anyStep(t, d)
				layout(t, z, 1024, 700)
			})
		}
	}
	zoom(t, 1)
}

// wantTap checks where the page saw the last tap, whose point the browser
// rounds more than once on a scaled page.
func wantTap(t *testing.T, d *Driver, x, y float64) {
	t.Helper()
	var gx, gy float64
	if _, err := fmt.Sscanf(script(t, d, "taps.at(-1)"), "%f,%f", &gx, &gy); err != nil {
		t.Fatal(err)
	}
	if math.Abs(gx-x) > 2 || math.Abs(gy-y) > 2 {
		t.Errorf("the page was tapped at %g,%g, want %g,%g", gx, gy, x, y)
	}
}

// Points are in the pixels of a mobile page laid out wider than its screen.
func TestViewport_PointsOnAWideMobilePage(t *testing.T) {
	d, url := viewportBrowser(t, 1280, 800)
	freshTab(t, d, url+"/wide")
	mustOK(t, "setViewport", d.Execute(setViewportStep(390, 844, 0, true)))
	_ = script(t, d, `document.body.insertAdjacentHTML('beforeend', '<button id="far" style="position:absolute;left:600px;top:300px;width:120px;height:40px">Far</button>')`)
	wantView(t, d, 390, 844)
	var w, h float64
	if _, err := fmt.Sscan(script(t, d, `visualViewport.width + ' ' + visualViewport.height`), &w, &h); err != nil {
		t.Fatal(err)
	}
	mustOK(t, "tapOnPoint", tapAt(d, "50%, 50%"))
	wantTap(t, d, w/2, h/2)
	mustOK(t, "tapOnPoint", tapAt(d, "660, 320"))
	wantTap(t, d, 660, 320)
	if r := tapAt(d, "990, 320"); r.Success {
		t.Error("a tap past the page succeeded")
	}
	mustOK(t, "scrollUntilVisible", d.Execute(&flow.ScrollUntilVisibleStep{
		BaseStep: flow.BaseStep{StepType: flow.StepScrollUntilVisible, TimeoutMs: 5000}, Element: flow.Selector{CSS: "#far"}, Direction: "DOWN",
	}))
	if i := d.GetPlatformInfo(); i.ScreenWidth != 390 || i.ScreenHeight != 844 {
		t.Errorf("the screen is %dx%d", i.ScreenWidth, i.ScreenHeight)
	}
}

// A capture whose time runs out, wherever it is, leaves the page as it was.
func TestViewport_ACaptureThatRunsOutOfTime(t *testing.T) {
	d, url := viewportBrowser(t, 1280, 800)
	for _, popup := range []bool{false, true} {
		t.Run(fmt.Sprintf("popup=%t", popup), func(t *testing.T) {
			freshTab(t, d, url+"/tall")
			if popup {
				openPageWindow(t, d, url+"/tall", nil)
			}
			before := script(t, d, sizeAndRatio)
			late := 0
			for i := range 60 {
				limit := time.Duration(1+i) * 500 * time.Microsecond
				if err := d.withContentLayout(d.page.Timeout(limit), func() error { return nil }); err != nil {
					late++
				}
				// The page is back at once, but takes its size in its own time.
				var got string
				for range 100 {
					if got = script(t, d, sizeAndRatio); got == before {
						break
					}
					time.Sleep(10 * time.Millisecond)
				}
				if got != before {
					t.Fatalf("after %s the page is %s, not %s", limit, got, before)
				}
			}
			if late == 0 {
				t.Error("no capture ran out of time")
			}
			anyStep(t, d)
			wantScript(t, d, sizeAndRatio, before)
		})
	}
}

// Another client's resize while a mask's element is awaited stays.
func TestViewport_ResizedWhileAnElementIsAwaited(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	freshTab(t, d, url+"/tall")
	other := otherSession(t, d, d.page)
	page := d.page
	go func() {
		time.Sleep(300 * time.Millisecond)
		_ = proto.EmulationSetDeviceMetricsOverride{Width: 1440, Height: 900, DeviceScaleFactor: 1}.Call(other)
		_, _ = page.Context(context.Background()).Eval(`() => setTimeout(() => document.body.insertAdjacentHTML('beforeend',
			'<div id="late" style="position:absolute;left:1000px;top:2000px;width:50px;height:20px">Late</div>'), 200)`)
	}()
	info, err := d.LocateElement(flow.Selector{CSS: "#late"})
	if err != nil {
		t.Fatal(err)
	}
	if want := (core.Bounds{X: 1000, Y: 2000, Width: 50, Height: 20}); info.Bounds != want {
		t.Errorf("bounds %+v, want %+v", info.Bounds, want)
	}
	time.Sleep(200 * time.Millisecond)
	wantScript(t, d, sizeAndRatio, "1440x900 r1")
	wantView(t, d, 1440, 900)
}

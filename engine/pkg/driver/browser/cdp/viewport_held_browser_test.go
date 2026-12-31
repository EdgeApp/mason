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

// These share one browser, since each one's start is a good part of what they
// take. Each has the session's viewport and a tab of its own.
func TestViewport_InOneBrowser(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for _, tc := range []struct {
		name string
		own  viewport
		test func(*testing.T, *Driver, string)
	}{
		{"LetGoBesideAStep", viewport{W: 390, H: 844}, testLetGoBesideAStep},
		{"LetGoThenANewDocument", viewport{W: 390, H: 844}, testLetGoThenANewDocument},
		{"LetGoWhileAPageLoads", viewport{W: 390, H: 844}, testLetGoWhileAPageLoads},
		{"AClientResizingByAPixel", viewport{W: 390, H: 844}, testAClientResizingByAPixel},
		{"AClientTakingScreenshots", viewport{W: 390, H: 844}, testAClientTakingScreenshots},
		{"LetGoOfAWindowThePageOpened", viewport{W: 390, H: 844}, testLetGoOfAWindowThePageOpened},
		{"LetGoOfAWindowClearedUnanswered", viewport{W: 390, H: 844}, testLetGoOfAWindowClearedUnanswered},
		{"TheWindowsContentSize", viewport{W: 390, H: 844}, testTheWindowsContentSize},
		{"APointerHeldOnAnotherTab", viewport{W: 1280, H: 800}, testAPointerHeldOnAnotherTab},
		{"ResizedToWhatItHas", viewport{W: 390, H: 844}, testResizedToWhatItHas},
		{"APagesOwnGlobals", viewport{W: 1280, H: 800}, testAPagesOwnGlobals},
		{"PointsOnAWideMobilePage", viewport{W: 1280, H: 800}, testPointsOnAWideMobilePage},
		{"LetGoOfAHiddenTabMeanwhile", viewport{W: 390, H: 844}, testLetGoOfAHiddenTabMeanwhile},
		{"LetGoDuringACapture", viewport{W: 390, H: 844}, testLetGoDuringACapture},
		{"ACaptureOfAPopup", viewport{W: 390, H: 844}, testACaptureOfAPopup},
		{"ACaptureThatRunsOutOfTime", viewport{W: 1280, H: 800}, testACaptureThatRunsOutOfTime},
		{"ResizedWhileAnElementIsAwaited", viewport{W: 390, H: 844}, testResizedWhileAnElementIsAwaited},
	} {
		ownViewport(t, d, tc.own)
		freshTab(t, d, url+"/")
		pages, err := d.browser.Pages()
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range pages {
			if p.TargetID != d.page.TargetID {
				_, _ = proto.TargetCloseTarget{TargetID: p.TargetID}.Call(d.browser)
			}
		}
		t.Run(tc.name, func(t *testing.T) { tc.test(t, d, url) })
	}
}

// A client that lets go while a step is under way does not leave its size
// behind: a harness that closes its connection does not wait.
func testLetGoBesideAStep(t *testing.T, d *Driver, url string) {
	for i := range 12 {
		freshTab(t, d, url+"/")
		other := otherSession(t, d, d.page)
		resizeAs(t, other, 1440, 900, 1, false)
		done := make(chan struct{})
		go func() {
			defer close(done)
			release(t, d, other, i%2 == 0)
		}()
		time.Sleep(time.Duration(i) * time.Millisecond)
		anyStep(t, d)
		<-done
		anyStep(t, d)
		anyStep(t, d)
		if got := pageScript(t, d, sizeAndRatio); got != "390x844 r1" {
			t.Errorf("run %d: the page is at %s", i, got)
		}
	}
}

// A client that lets go of an adopted size before the page is left, by the
// page itself or by a step, does not leave it to the new document. One that
// still holds the page keeps it there, whichever session is the older.
func testLetGoThenANewDocument(t *testing.T, d *Driver, url string) {
	elsewhere := viewportServer(t)
	size := sizeAndRatio + ` + ' ' + outerWidth`
	win, err := windowSize(d.page)
	if err != nil {
		t.Fatal(err)
	}
	pages, n := []string{url + "/", elsewhere + "/tall", url + "/wide"}, 0
	for _, how := range []string{"clear", "detach", "still held"} {
		for _, by := range []string{"the page", "a step", "history"} {
			held, to := []viewport{{1440, 900, 1, false}, {412, 700, 3, true}}[n%2], pages[n%len(pages)]
			n++
			t.Run(fmt.Sprintf("%+v %s %s by %s", held, to[len(to)-5:], how, by), func(t *testing.T) {
				freshTab(t, d, url+"/")
				other := otherSession(t, d, d.page)
				resizeAs(t, other, held.W, held.H, held.Ratio, held.Mobile)
				for range 2 {
					anyStep(t, d)
				}
				if by == "history" { // it lets go of the next page, and this one comes back from the cache
					_ = pageScript(t, d, "(addEventListener('pageshow', e => window.cached = e.persisted), 0)")
					leave(t, d, "location.href = '"+to+"'")
				}
				if how != "still held" {
					release(t, d, other, how == "detach")
				}
				switch by {
				case "a step":
					openPage(t, d, to)
				case "history":
					leave(t, d, "history.back()")
					wantScript(t, d, "window.cached", "true")
				default:
					leave(t, d, "location.href = '"+to+"'")
				}
				if how == "still held" {
					for range 2 {
						anyStep(t, d)
						wantView(t, d, held.W, held.H)
					}
					if got := pageScript(t, d, "devicePixelRatio + ' ' + (outerWidth == innerWidth)"); held.Mobile && !strings.HasPrefix(got, "3 ") {
						t.Errorf("the page lost its hold: %s", got)
					}
					return
				}
				anyStep(t, d)
				wantScript(t, d, size, fmt.Sprintf("390x844 r1 %d", win.w))
				wantView(t, d, 390, 844)
				if by == "a step" {
					wantScript(t, d, "first", "390")
				}
			})
		}
	}
}

// leave runs js, which takes the page to another document, and waits for it.
func leave(t *testing.T, d *Driver, js string) {
	t.Helper()
	const old = "document.documentElement.id"
	if _, err := (proto.RuntimeEvaluate{Expression: old + " = 'old'; " + js}).Call(d.page); err != nil {
		t.Fatal(err)
	}
	for range 200 {
		// A page from the cache has the mark, but has been shown again.
		if res, err := (proto.RuntimeEvaluate{Expression: "(" + old + " != 'old' || window.cached) && document.readyState == 'complete'"}).Call(d.page); err == nil && res.Result.Value.Bool() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("%s led nowhere", js)
}

// A client that lets go while a step waits for a slow page.
func testLetGoWhileAPageLoads(t *testing.T, d *Driver, url string) {
	for i, held := range []viewport{{1440, 900, 1, false}, {412, 700, 3, true}} {
		freshTab(t, d, url+"/")
		other := otherSession(t, d, d.page)
		resizeAs(t, other, held.W, held.H, held.Ratio, held.Mobile)
		anyStep(t, d)
		done := make(chan struct{})
		go func() {
			defer close(done)
			time.Sleep(200 * time.Millisecond)
			release(t, d, other, i == 0)
		}()
		openPage(t, d, url+"/slow")
		<-done
		anyStep(t, d)
		if got := pageScript(t, d, sizeAndRatio); got != "390x844 r1" {
			t.Errorf("%+v: the page is at %s", held, got)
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
	for i, held := range []viewport{{1100, 700, 1, false}, {700, 420, 1, false}, {412, 700, 1, true}, {1100, 700, 3, false}} {
		for _, adopted := range []bool{false, true} {
			current, detach := adopted == (i%2 == 0), adopted == (i < 2)
			t.Run(fmt.Sprintf("%+v detach=%t adopted=%t current=%t", held, detach, adopted, current), func(t *testing.T) {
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
				resizeAs(t, other, held.W, held.H, held.Ratio, held.Mobile)
				if adopted {
					for range 2 {
						step(t)
						wantView(t, d, held.W, held.H)
						wantScript(t, d, sizeAndRatio, fmt.Sprintf("%dx%d r%g", held.W, held.H, held.Ratio))
					}
					wantPNG(t, d, fmt.Sprintf("%gx%g", float64(held.W)*held.Ratio, float64(held.H)*held.Ratio))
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
				if t.Failed() { // whether the tab knew that it is behind another
					t.Logf("the tab is %s, its outer size %s", pageScript(t, d, "document.visibilityState"), pageScript(t, d, "outerWidth + 'x' + outerHeight"))
				}
				switchTo(t, second)
				mustOK(t, "closeTab", d.Execute(&flow.CloseTabStep{BaseStep: flow.BaseStep{StepType: flow.StepCloseTab}}))
			})
		}
	}
}

// 7.harness-review.2: a client lets go of a tab behind another while a step finds
// out whose its size is.
func testLetGoOfAHiddenTabMeanwhile(t *testing.T, d *Driver, url string) {
	hidden := d.page
	freshTab(t, d, url+"/")
	d.setPage(hidden)
	d.follow(d.page, viewportReadWait)
	other := otherSession(t, d, d.page)
	resizeAs(t, other, 1440, 900, 1, false)
	time.AfterFunc(100*time.Millisecond, func() { release(t, d, other, false) })
	for range 2 {
		d.follow(d.page, viewportReadWait)
	}
	wantScript(t, d, sizeAndRatio, "390x844 r1")
	wantView(t, d, 390, 844)
}

// 3.harness-review.1: the watch for a let-go keeps no capture of a tab behind
// another waiting for a frame, as it did on Linux from the second tab on.
func TestViewport_CaptureOfAHeldHiddenTab(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for range 3 {
		freshTab(t, d, url+"/tall")
		held := d.page
		resizeAs(t, otherSession(t, d, held), 1000, 700, 2, false)
		d.follow(held, viewportReadWait)
		freshTab(t, d, url+"/")
		d.setPage(held.Timeout(20 * time.Second))
		for range 2 {
			wantPNG(t, d, "1970x6000")
		}
	}
	// One at the session's own viewport, at another ratio than the display's.
	ownViewport(t, d, viewport{390, 844, 3, true})
	for range 3 {
		freshTab(t, d, url+"/")
		own := d.page
		freshTab(t, d, url+"/")
		d.setPage(own.Timeout(20 * time.Second))
		for range 2 {
			wantPNG(t, d, "1170x2532")
		}
		wantScript(t, d, sizeAndRatio, "390x844 r3")
	}
}

// 3.harness-review.1: a client that lets go while the page is captured. Chromium
// then gives the page and the view that client's size back once the capture is
// over. 5.harness-review.1: one that gives the page another size for a moment,
// for a picture of its own, keeps the one it has.
func testLetGoDuringACapture(t *testing.T, d *Driver, url string) {
	letGo, ratio2 := viewport{}, viewport{390, 844, 2, false}
	for _, tc := range []struct {
		name  string
		path  string
		popup bool // a window the page opened
		held  viewport
		does  []viewport // meanwhile
	}{
		{"on a page that fits", "/", false, viewport{1440, 900, 1, false}, []viewport{letGo}},
		{"on a tall page", "/tall", false, viewport{1440, 900, 1, false}, []viewport{letGo}},
		{"at a ratio", "/", false, viewport{1001, 701, 2.625, false}, []viewport{letGo}},
		{"of a phone", "/tall", false, viewport{414, 896, 3, true}, []viewport{letGo}},
		{"of a popup", "/tall", true, viewport{1000, 700, 1, false}, []viewport{letGo}},
		{"its own picture", "/", false, ratio2, []viewport{{390, 3000, 2, false}, ratio2}},
		{"its own picture of a tall page", "/tall", false, ratio2, []viewport{{390, 3000, 2, false}, ratio2}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			freshTab(t, d, url+tc.path)
			want := "390x844 r1"
			if tc.popup {
				openPageWindow(t, d, url+tc.path, nil)
				want = pageScript(t, d, sizeAndRatio)
			}
			other := otherSession(t, d, d.page)
			resizeAs(t, other, tc.held.W, tc.held.H, tc.held.Ratio, tc.held.Mobile)
			anyStep(t, d)
			if len(tc.does) > 1 {
				want = "390x844 r2"
			}
			if err := d.withContentLayout(d.page, func() error {
				d.tabOf(d.page).watch.asCaptured()
				done := make(chan error, 1)
				go func() {
					_, err := proto.PageCaptureScreenshot{}.Call(d.page)
					done <- err
				}()
				time.Sleep(10 * time.Millisecond)
				for _, v := range tc.does {
					if v == letGo {
						release(t, d, other, tc.path == "/tall" && !tc.held.Mobile)
					} else if err := (proto.EmulationSetDeviceMetricsOverride{Width: v.W, Height: v.H, DeviceScaleFactor: v.Ratio}).Call(other); err != nil {
						t.Error(err)
					}
				}
				return <-done
			}); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				anyStep(t, d)
				wantScript(t, d, sizeAndRatio, want)
			}
		})
	}
}

// 6.harness-review.1: screenshots and mask lookups of a window the page opened,
// with no other client, leave it to its window.
func testACaptureOfAPopup(t *testing.T, d *Driver, url string) {
	for _, path := range []string{"/tall", "/"} {
		freshTab(t, d, url+"/")
		openPageWindow(t, d, url+path, nil)
		_, _ = proto.RuntimeEvaluate{Expression: jsHelperCode}.Call(d.page) // LocateElement uses it
		opened := pageScript(t, d, sizeAndRatio)
		for i := range 10 {
			var err error
			if i%2 == 0 {
				_, err = d.Screenshot()
			} else {
				_, err = d.LocateElement(flow.Selector{CSS: "body"})
			}
			if err != nil {
				t.Fatal(err)
			}
			if tab := d.tabOf(d.page); tab.sent != nil || pageScript(t, d, sizeAndRatio) != opened {
				t.Fatalf("%s: capture %d left the popup %s with the metrics %+v", path, i, pageScript(t, d, sizeAndRatio), tab.sent)
			}
		}
		_ = pageScript(t, d, "window.resizeTo(700, 600)")
		time.Sleep(300 * time.Millisecond)
		wantScript(t, d, "innerWidth + ' ' + outerWidth", "700 700")
	}

	// 7.harness-review.4: a tab the page opened, behind another, sees nothing of it.
	freshTab(t, d, url+"/")
	openFromPage(t, d, url+"/", "", nil)
	opened := d.page
	freshTab(t, d, url+"/")
	d.setPage(opened)
	wantScript(t, d, "document.visibilityState", "hidden")
	_ = pageScript(t, d, "window.resizes = [], addEventListener('resize', () => resizes.push(innerWidth + 'x' + innerHeight)), 0")
	for range 4 {
		if _, err := d.Screenshot(); err != nil {
			t.Fatal(err)
		}
		time.Sleep(100 * time.Millisecond)
	}
	wantScript(t, d, "resizes.join(' ')", "")
	if tab := d.tabOf(d.page); tab.sent != nil {
		t.Errorf("the tab holds the metrics %+v", tab.sent)
	}
}

// A client that takes screenshots of the page it holds, which moves the
// browser's view, is not taken for one that let go.
func testAClientTakingScreenshots(t *testing.T, d *Driver, url string) {
	for _, tc := range []struct {
		ratio float64
		shot  proto.PageCaptureScreenshot
	}{{1, proto.PageCaptureScreenshot{CaptureBeyondViewport: true, Clip: &proto.PageViewport{Width: 1440, Height: 3000, Scale: 1}}}, {2, proto.PageCaptureScreenshot{}}} {
		freshTab(t, d, url+"/tall")
		other := otherSession(t, d, d.page)
		resizeAs(t, other, 1440, 900, tc.ratio, false)
		anyStep(t, d)
		stop, done := make(chan struct{}), make(chan struct{})
		go func() {
			defer close(done)
			for {
				select {
				case <-stop:
					return
				default:
					_, _ = tc.shot.Call(other)
				}
			}
		}()
		for range 8 {
			d.follow(d.page, viewportReadWait)
			if tab := d.tabs[d.page.TargetID]; !tab.adopted {
				t.Errorf("ratio %g: taken for let go, the page holds %+v", tc.ratio, tab.sent)
				break
			}
		}
		close(stop)
		<-done
		release(t, d, other, false)
		anyStep(t, d)
		wantScript(t, d, sizeAndRatio, "390x844 r1")
	}
}

// A client that widens the page a pixel at a time holds it.
func testAClientResizingByAPixel(t *testing.T, d *Driver, url string) {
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

// A follow that ran out of time as it took this session's metrics off a window
// the page opened may have done so all the same. The next one's do nothing then,
// and the window's own size has to come back in another way.
func testLetGoOfAWindowClearedUnanswered(t *testing.T, d *Driver, url string) {
	for _, held := range []viewport{{390, 844, 2, true}, {1440, 900, 2, false}} {
		t.Run(fmt.Sprintf("%+v", held), func(t *testing.T) {
			freshTab(t, d, url+"/")
			openPageWindow(t, d, url+"/", nil)
			opened := pageScript(t, d, sizeAndRatio)
			other := otherSession(t, d, d.page)
			resizeAs(t, other, held.W, held.H, held.Ratio, held.Mobile)
			anyStep(t, d)
			wantView(t, d, held.W, held.H)
			release(t, d, other, false)
			if err := (proto.EmulationClearDeviceMetricsOverride{}).Call(d.page); err != nil {
				t.Fatal(err)
			}
			for range 2 {
				anyStep(t, d)
				wantScript(t, d, sizeAndRatio, opened)
			}
			_ = pageScript(t, d, "window.resizeTo(700, 600)")
			time.Sleep(300 * time.Millisecond)
			anyStep(t, d)
			if w, _ := d.view(); w != 700 {
				t.Errorf("the view is %d wide", w)
			}
		})
	}
}

// A window the page opened is left to itself once its client lets go.
func testLetGoOfAWindowThePageOpened(t *testing.T, d *Driver, url string) {
	for _, held := range []viewport{{390, 844, 2, true}, {1440, 900, 2, false}} {
		for _, navigate := range []bool{false, true} {
			detach := held.Mobile == navigate
			t.Run(fmt.Sprintf("%+v navigate=%t detach=%t", held, navigate, detach), func(t *testing.T) {
				freshTab(t, d, url+"/")
				openPageWindow(t, d, url+"/", nil)
				opened := pageScript(t, d, sizeAndRatio)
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
				_ = pageScript(t, d, "window.resizeTo(700, 600)")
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

// Another client may give the page precisely its window's content size.
func testTheWindowsContentSize(t *testing.T, d *Driver, url string) {
	freshTab(t, d, url+"/")
	other := otherSession(t, d, d.page)
	resizeAs(t, other, 1440, 900, 1, false)
	release(t, d, other, false)
	time.Sleep(300 * time.Millisecond)
	var w, h int
	if _, err := fmt.Sscanf(pageScript(t, d, `innerWidth + 'x' + innerHeight`), "%dx%d", &w, &h); err != nil {
		t.Fatal(err)
	}
	if w == 1440 || w == 390 {
		t.Fatalf("the page was not let go: %dx%d", w, h)
	}
	other = otherSession(t, d, d.page)
	resizeAs(t, other, w, h, 1, false)
	_ = pageScript(t, d, "events.length = 0")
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
func testAPointerHeldOnAnotherTab(t *testing.T, d *Driver, url string) {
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
func testResizedToWhatItHas(t *testing.T, d *Driver, url string) {
	for _, v := range []viewport{{W: 390, H: 844}, {390, 844, 3, true}} {
		freshTab(t, d, url+"/")
		mustOK(t, "setViewport", d.Execute(setViewportStep(v.W, v.H, v.Ratio, v.Mobile)))
		time.Sleep(200 * time.Millisecond)
		_ = pageScript(t, d, "(events.length = 0, matchMedia('(min-width: 700px)').onchange = () => events.push('wide'))")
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
func testAPagesOwnGlobals(t *testing.T, d *Driver, url string) {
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
			if pageScript(t, d, js) == "true" {
				return
			}
			time.Sleep(20 * time.Millisecond)
		}
		t.Errorf("at zoom %g the page is %s, want that of %dx%d", z, pageScript(t, d, sizeAndRatio), w, h)
	}
	for path, zooms := range map[string][]float64{"/": {1.1, 0.75}, "/tall": {1.5}} {
		for _, z := range zooms {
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
	if _, err := fmt.Sscanf(pageScript(t, d, "taps.at(-1)"), "%f,%f", &gx, &gy); err != nil {
		t.Fatal(err)
	}
	if math.Abs(gx-x) > 2 || math.Abs(gy-y) > 2 {
		t.Errorf("the page was tapped at %g,%g, want %g,%g", gx, gy, x, y)
	}
}

// Points are in the pixels of a mobile page laid out wider than its screen.
func testPointsOnAWideMobilePage(t *testing.T, d *Driver, url string) {
	freshTab(t, d, url+"/wide")
	mustOK(t, "setViewport", d.Execute(setViewportStep(390, 844, 0, true)))
	_ = pageScript(t, d, `document.body.insertAdjacentHTML('beforeend', '<button id="far" style="position:absolute;left:600px;top:300px;width:120px;height:40px">Far</button>')`)
	wantView(t, d, 390, 844)
	var w, h float64
	if _, err := fmt.Sscan(pageScript(t, d, `visualViewport.width + ' ' + visualViewport.height`), &w, &h); err != nil {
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
func testACaptureThatRunsOutOfTime(t *testing.T, d *Driver, url string) {
	for _, popup := range []bool{false, true} {
		t.Run(fmt.Sprintf("popup=%t", popup), func(t *testing.T) {
			freshTab(t, d, url+"/tall")
			if popup {
				openPageWindow(t, d, url+"/tall", nil)
			}
			before := pageScript(t, d, sizeAndRatio)
			late := 0
			for i := range 60 {
				limit := time.Duration(1+i) * 500 * time.Microsecond
				if err := d.withContentLayout(d.page.Timeout(limit), func() error { return nil }); err != nil {
					late++
				}
				// The page is back at once, but takes its size in its own time.
				var got string
				for range 100 {
					if got = pageScript(t, d, sizeAndRatio); got == before {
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
func testResizedWhileAnElementIsAwaited(t *testing.T, d *Driver, url string) {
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

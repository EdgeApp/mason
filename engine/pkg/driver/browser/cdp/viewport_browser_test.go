package cdp

// maestro-d: following the page's viewport (viewport.go) in a real Chromium.
// The other client is a second DevTools session on the page (otherSession),
// as a test harness's puppeteer has. Each test function has one browser, and
// each subtest a tab of its own.

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/jpeg"
	"image/png"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/internal/testhome"
	"github.com/devicelab-dev/maestro-runner/pkg/capture"
	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

// viewportPage notes the size its first script saw, its taps and the resize
// and orientation events it got.
const viewportPage = `<!DOCTYPE html><html><head>%s<style>body,p{margin:0}body{background:#eef}</style>
<script>
window.first = innerWidth; window.taps = []; window.events = []; window.moves = [];
addEventListener('click', e => taps.push(e.clientX + ',' + e.clientY));
addEventListener('mousemove', e => moves.push(e.clientX + ',' + e.clientY));
addEventListener('mousedown', e => taps.push('down ' + e.clientX + ',' + e.clientY));
addEventListener('resize', () => events.push('resize'));
screen.orientation.addEventListener('change', () => events.push('orientation'));
</script></head><body>%s</body></html>`

const deviceWidth = `<meta name="viewport" content="width=device-width">`

// initialScale is the usual tag. A page wider than the screen then reports a
// page scale of 1 beside a layout wider than the screen.
const initialScale = `<meta name="viewport" content="width=device-width,initial-scale=1">`

// overTall notes when a page is laid out for a wide screen.
const overTall = `<script>matchMedia('(min-width: 1000px)').addEventListener('change', () => events.push('wide'))</script>
<div style="width:1200px;height:3000px"><div id="mark" style="position:absolute;top:40px;left:20px;width:100px;height:40px;background:#c33"></div></div>`

// viewportServer serves viewportPage: / fits, /tall is 3000 px high, /wide
// has no viewport meta tag, /over400 and /over2500 have content that wide,
// /overtall and /widetall are 1200 x 3000 px with and without that tag,
// /slow is / after a while, /scroll shows scrollbars, and /quirks is a tall page without a doctype.
func viewportServer(t *testing.T) string {
	t.Helper()
	pages := map[string]string{
		"/":         fmt.Sprintf(viewportPage, deviceWidth, `<p id="p">Page</p>`),
		"/tall":     fmt.Sprintf(viewportPage, deviceWidth, `<div style="height:3000px"><p id="p">Tall</p><div id="mark" style="position:absolute;top:2500px;left:20px;width:100px;height:40px;background:#c33">Mark</div></div>`),
		"/wide":     fmt.Sprintf(viewportPage, "", `<p id="p">No meta</p>`),
		"/over400":  fmt.Sprintf(viewportPage, initialScale, `<div style="width:400px;height:50px">Over</div>`),
		"/over2500": fmt.Sprintf(viewportPage, initialScale, `<div style="width:2500px;height:50px">Over</div>`),
		"/overtall": fmt.Sprintf(viewportPage, initialScale, overTall),
		"/widetall": fmt.Sprintf(viewportPage, "", overTall),
		"/scroll":   fmt.Sprintf(viewportPage, `<style>html{overflow:scroll}::-webkit-scrollbar{width:15px;height:15px}</style>`, `<p id="p">Bars</p>`),
	}
	pages["/quirks"] = strings.TrimPrefix(pages["/tall"], "<!DOCTYPE html>")
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/file" {
			w.Header().Set("Content-Disposition", `attachment; filename="report.txt"`)
			_, _ = w.Write([]byte("report"))
			return
		}
		path := r.URL.Path
		if path == "/slow" { // / after a while
			time.Sleep(600 * time.Millisecond)
			path = "/"
		}
		w.Header().Set("Content-Type", "text/html")
		_, _ = w.Write([]byte(pages[path]))
	}))
	t.Cleanup(ts.Close)
	return ts.URL
}

func viewportBrowser(t *testing.T, w, h int) (*Driver, string) {
	t.Helper()
	url := viewportServer(t)
	d, err := New(Config{Headless: true, URL: url + "/", ViewportW: w, ViewportH: h})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = d.Close() })
	d.SetFindTimeout(3000)
	return d, url
}

// A tab that crashed has the session's own viewport once it is navigated, or the
// size of another client that holds it: Chromium gives the new page the one or the
// other, by platform. The client's next size is followed, and the page is the
// session's own again when that client lets go. An orientation set on the
// crashed tab is the session's, and does not wait for a page.
func TestViewport_AfterACrash(t *testing.T) {
	for _, tc := range []struct{ other, turn bool }{{false, false}, {true, false}, {false, true}, {true, true}} {
		t.Run(fmt.Sprintf("other client %t, turned %t", tc.other, tc.turn), func(t *testing.T) {
			d, url := viewportBrowser(t, 390, 844)
			var client *rod.Page
			if tc.other {
				client = otherSession(t, d, d.page)
				resizeAs(t, client, 1000, 700, 1, false)
				if !d.follow(d.page, viewportReadWait) {
					t.Fatal("the page was not followed")
				}
				wantView(t, d, 1000, 700)
			}
			open := func(link string) *core.CommandResult {
				return d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: link})
			}
			_ = open("chrome://crash")
			for end := time.Now().Add(crashTold); !d.netlog.crashes(d.page.TargetID).crashed; time.Sleep(20 * time.Millisecond) {
				if time.Now().After(end) {
					t.Fatal("the crash was not told")
				}
			}
			start := time.Now()
			if r := d.Execute(&flow.TapOnPointStep{BaseStep: flow.BaseStep{TimeoutMs: 300}, Point: "10,10"}); time.Since(start) > 10*time.Second {
				t.Errorf("a tap on the crashed tab ended after %s: %v", time.Since(start), r.Error)
			}
			w, h := 390, 844
			if tc.turn {
				w, h = h, w
				start := time.Now()
				mustOK(t, "setOrientation", d.Execute(&flow.SetOrientationStep{BaseStep: flow.BaseStep{StepType: flow.StepSetOrientation}, Orientation: "LANDSCAPE"}))
				if took := time.Since(start); took > 10*time.Second {
					t.Errorf("setOrientation on the crashed tab took %s", took)
				}
			}
			if r := open(url + "/tall"); !r.Success {
				t.Fatalf("openLink on the crashed tab: %v", r.Error)
			}
			if _, err := d.Screenshot(); err != nil {
				t.Fatal(err)
			}
			if gw, gh := d.view(); tc.other && gw == 1000 && gh == 700 {
				wantScript(t, d, sizeAndRatio, "1000x700 r1")
			} else {
				wantView(t, d, w, h)
				wantScript(t, d, sizeAndRatio, fmt.Sprintf("%dx%d r1", w, h))
			}
			if tc.other {
				resizeAs(t, client, 1100, 700, 1, false)
				d.follow(d.page, viewportReadWait)
				wantView(t, d, 1100, 700)
				letGo(t, d, client, false)
				anyStep(t, d)
				wantView(t, d, w, h)
			}
		})
	}
}

// A resize that fails on a busy page does not bring back the size of a client
// that had let go before it.
func TestViewport_ARefusedResizeAfterALetGo(t *testing.T) {
	for _, detach := range []bool{false, true} {
		t.Run(fmt.Sprintf("detach %t", detach), func(t *testing.T) {
			d, url := viewportBrowser(t, 390, 844)
			openPage(t, d, url+"/")
			client := otherSession(t, d, d.page)
			resizeAs(t, client, 1440, 900, 1, false)
			anyStep(t, d)
			wantView(t, d, 1440, 900)
			busy := viewportReadWait + 2*time.Second
			pageScript(t, d, fmt.Sprintf(`setTimeout(() => { const t = Date.now(); while (Date.now() - t < %d); }, 30)`, busy.Milliseconds()))
			time.Sleep(100 * time.Millisecond)
			if detach {
				if err := (proto.TargetDetachFromTarget{SessionID: client.SessionID}).Call(d.browser); err != nil {
					t.Fatal(err)
				}
			} else {
				go func() { _ = proto.EmulationClearDeviceMetricsOverride{}.Call(client) }() // answered once the page is free
			}
			time.Sleep(100 * time.Millisecond)
			if err := d.setOwn(viewport{W: 500, H: 500}, viewportReadWait); err == nil {
				t.Fatal("a busy page took the size")
			}
			pageScript(t, d, "1") // free again
			anyStep(t, d)
			wantView(t, d, 390, 844)
			wantScript(t, d, sizeAndRatio, "390x844 r1")
		})
	}
}

func otherSession(t *testing.T, d *Driver, page *rod.Page) *rod.Page {
	t.Helper()
	attached, err := proto.TargetAttachToTarget{TargetID: page.TargetID, Flatten: true}.Call(d.browser)
	if err != nil {
		t.Fatalf("attach a second session: %v", err)
	}
	return d.browser.PageFromSession(attached.SessionID)
}

func resizeAs(t *testing.T, p *rod.Page, w, h int, ratio float64, mobile bool) {
	t.Helper()
	if err := (proto.EmulationSetDeviceMetricsOverride{Width: w, Height: h, DeviceScaleFactor: ratio, Mobile: mobile}).Call(p); err != nil {
		t.Fatal(err)
	}
}

// letGo ends the other client's hold on the page: it clears its metrics, or
// detaches. It returns once the page has fallen from the size it had and
// stays where it fell: that takes Chromium up to about 90 ms, through sizes in
// between.
func letGo(t *testing.T, d *Driver, other *rod.Page, detach bool) {
	t.Helper()
	time.Sleep(100 * time.Millisecond) // the other client's size is on the page
	was := pageScript(t, d, `innerWidth + 'x' + innerHeight`)
	var err error
	if detach {
		err = proto.TargetDetachFromTarget{SessionID: other.SessionID}.Call(d.browser)
	} else {
		err = proto.EmulationClearDeviceMetricsOverride{}.Call(other)
	}
	if err != nil {
		t.Fatal(err)
	}
	last, steady := was, 0
	for range 400 {
		now := pageScript(t, d, `innerWidth + 'x' + innerHeight`)
		if now != last {
			last, steady = now, 0
		} else if steady++; now != was && steady >= 20 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("the page stayed at %s", was)
}

// pageScript reads the current page without going through a step.
func pageScript(t *testing.T, d *Driver, js string) string {
	t.Helper()
	res, err := proto.RuntimeEvaluate{Expression: `String(` + js + `)`, ReturnByValue: true}.Call(d.page.Timeout(10 * time.Second))
	if err != nil || res.ExceptionDetails != nil {
		t.Fatalf("%s: %v %+v", js, err, res)
	}
	return res.Result.Value.Str()
}

const sizeAndRatio = `innerWidth + 'x' + innerHeight + ' r' + devicePixelRatio`

func wantScript(t *testing.T, d *Driver, js, want string) {
	t.Helper()
	if got := pageScript(t, d, js); got != want {
		t.Errorf("%s = %s, want %s", js, got, want)
	}
}

// wantPNG checks the size of a screenshot, taken with Screenshot and with the
// takeScreenshot step in turn.
func wantPNG(t *testing.T, d *Driver, want string) {
	t.Helper()
	var data []byte
	var err error
	name := "Screenshot"
	if pictures++; pictures%2 == 0 {
		name = "takeScreenshot"
		r := d.Execute(&flow.TakeScreenshotStep{BaseStep: flow.BaseStep{StepType: flow.StepTakeScreenshot}})
		data, _ = r.Data.([]byte)
		err = r.Error
	} else {
		data, err = d.Screenshot()
	}
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	cfg, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		t.Fatal(err)
	}
	if got := fmt.Sprintf("%dx%d", cfg.Width, cfg.Height); got != want {
		t.Errorf("%s is %s, want %s", name, got, want)
	}
}

var pictures int // taken by wantPNG

func tapAt(d *Driver, point string) *core.CommandResult {
	return d.Execute(&flow.TapOnPointStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOnPoint}, Point: point})
}

// anyStep is a step that uses the page, and so follows it.
func anyStep(t *testing.T, d *Driver) {
	t.Helper()
	mustOK(t, "tapOnPoint", tapAt(d, "5, 5"))
}

// freshTab opens url in a tab of its own.
func freshTab(t *testing.T, d *Driver, url string) {
	t.Helper()
	mustOK(t, "openTab", d.Execute(&flow.OpenTabStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenTab}, URL: url}))
}

func openPage(t *testing.T, d *Driver, url string) {
	t.Helper()
	mustOK(t, "openLink", d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: url}))
}

// ownViewport resizes the session itself.
func ownViewport(t *testing.T, d *Driver, v viewport) {
	t.Helper()
	if err := d.setOwn(v, viewportReadWait); err != nil {
		t.Fatal(err)
	}
}

// F1, F2, F8 and F18: another client's resize reaches the points and the
// screenshots of the steps that follow it.
func TestViewport_AnotherClientsResize(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)

	t.Run("wider", func(t *testing.T) {
		resizeAs(t, otherSession(t, d, d.page), 1440, 900, 1, false)
		mustOK(t, "tapOnPoint", tapAt(d, "1171, 100"))
		wantScript(t, d, "innerWidth", "1440")
		wantScript(t, d, "taps.join()", "down 1171,100,1171,100")
		wantPNG(t, d, "1440x900")
		if s, i := d.GetState(), d.GetPlatformInfo(); s.Orientation != "landscape" || i.ScreenWidth != 1440 || i.ScreenHeight != 900 {
			t.Errorf("state %s, info %dx%d", s.Orientation, i.ScreenWidth, i.ScreenHeight)
		}
	})
	t.Run("narrower", func(t *testing.T) {
		ownViewport(t, d, viewport{W: 1920, H: 1080})
		freshTab(t, d, url+"/")
		wantPNG(t, d, "1920x1080")
		resizeAs(t, otherSession(t, d, d.page), 390, 844, 1, false)
		wantPNG(t, d, "390x844")
		if r := tapAt(d, "1171, 100"); r.Success || !strings.Contains(r.Error.Error(), "(0-390)") {
			t.Errorf("a tap past the page: %+v", r)
		}
	})
	t.Run("every pointer step", func(t *testing.T) {
		ownViewport(t, d, viewport{W: 390, H: 844})
		at := flow.Selector{Point: "1171, 100"}
		steps := map[string]func() *core.CommandResult{
			"hoverOn": func() *core.CommandResult {
				return d.HoverOn(&flow.HoverOnStep{BaseStep: flow.BaseStep{StepType: flow.StepHoverOn}, Selector: at})
			},
			"dragPath": func() *core.CommandResult {
				return d.DragPath(&flow.DragPathStep{BaseStep: flow.BaseStep{StepType: flow.StepDragPath}, Points: []string{"1171, 100", "1200, 120"}, DurationMs: 50})
			},
			"pointerMove": func() *core.CommandResult {
				return d.PointerMove(&flow.PointerMoveStep{BaseStep: flow.BaseStep{StepType: flow.StepPointerMove}, Point: "1171, 100"})
			},
			"pointerDown": func() *core.CommandResult {
				return d.PointerDown(&flow.PointerDownStep{BaseStep: flow.BaseStep{StepType: flow.StepPointerDown}, Point: "1171, 100"})
			},
			"swipe": func() *core.CommandResult {
				return d.Execute(&flow.SwipeStep{BaseStep: flow.BaseStep{StepType: flow.StepSwipe}, Start: "1171, 100", End: "1171, 60", Duration: 50})
			},
			"dragAndDrop": func() *core.CommandResult {
				return d.Execute(&flow.DragAndDropStep{BaseStep: flow.BaseStep{StepType: flow.StepDragAndDrop}, From: at, To: flow.Selector{Point: "1200, 120"}, HoldDuration: 20, Duration: 50})
			},
			"tapOn": func() *core.CommandResult {
				return d.Execute(&flow.TapOnStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOn}, Selector: at})
			},
			"longPress": func() *core.CommandResult {
				return d.Execute(&flow.TapOnPointStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOnPoint}, Point: "1171, 100", DurationMs: 30})
			},
		}
		freshTab(t, d, url+"/")
		other, w := otherSession(t, d, d.page), 1440
		for name, step := range steps { // each finds another size
			_ = pageScript(t, d, "moves.length = taps.length = 0")
			resizeAs(t, other, w, 900, 1, false)
			w++
			mustOK(t, name, step())
			if name == "pointerDown" {
				mustOK(t, "pointerUp", d.PointerUp(&flow.PointerUpStep{BaseStep: flow.BaseStep{StepType: flow.StepPointerUp}, Point: "1180, 100"}))
			}
			if got := pageScript(t, d, "moves.concat(taps).join(' ')"); !strings.Contains(got, "1171,100") {
				t.Errorf("%s: the page saw %q", name, got)
			}
		}
		freshTab(t, d, url+"/")
		resizeAs(t, otherSession(t, d, d.page), 1440, 900, 1, false)
		mustOK(t, "scroll", d.Execute(&flow.ScrollStep{BaseStep: flow.BaseStep{StepType: flow.StepScroll}, Direction: "DOWN"}))
		if got := pageScript(t, d, "moves.join(' ')"); !strings.Contains(got, "720,450") {
			t.Errorf("scroll moved the pointer to %q, not the middle of the page", got)
		}
	})
}

// F3: the page goes back to the session's own viewport when the other client
// clears its metrics or detaches.
func TestViewport_LetGo(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for _, detach := range []bool{false, true} {
		for _, adopted := range []bool{false, true} {
			t.Run(fmt.Sprintf("detach=%t/adopted=%t", detach, adopted), func(t *testing.T) {
				freshTab(t, d, url+"/")
				other := otherSession(t, d, d.page)
				resizeAs(t, other, 1440, 900, 1, false)
				if adopted {
					anyStep(t, d)
				}
				letGo(t, d, other, detach)
				anyStep(t, d)
				wantScript(t, d, sizeAndRatio, "390x844 r1")
				wantPNG(t, d, "390x844")
			})
		}
		t.Run(fmt.Sprintf("detach=%t/ratio and mobile", detach), func(t *testing.T) {
			ownViewport(t, d, viewport{390, 844, 2, true})
			defer ownViewport(t, d, viewport{W: 390, H: 844})
			freshTab(t, d, url+"/")
			other := otherSession(t, d, d.page)
			resizeAs(t, other, 1440, 900, 1, false)
			letGo(t, d, other, detach)
			anyStep(t, d)
			wantScript(t, d, sizeAndRatio+` + ' ' + outerWidth`, "390x844 r2 390")
			wantPNG(t, d, "780x1688")
		})
	}
	t.Run("a new document", func(t *testing.T) {
		for name, step := range map[string]flow.Step{
			"openLink":  &flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: url + "/tall"},
			"launchApp": &flow.LaunchAppStep{BaseStep: flow.BaseStep{StepType: flow.StepLaunchApp}, AppID: url + "/tall"},
		} {
			freshTab(t, d, url+"/")
			other := otherSession(t, d, d.page)
			resizeAs(t, other, 1440, 900, 1, false)
			letGo(t, d, other, false)
			mustOK(t, name, d.Execute(step))
			wantScript(t, d, "first", "390")
		}
	})
	t.Run("setOrientation on an adopted size", func(t *testing.T) {
		defer ownViewport(t, d, viewport{W: 390, H: 844})
		freshTab(t, d, url+"/")
		other := otherSession(t, d, d.page)
		resizeAs(t, other, 1440, 900, 1, false)
		anyStep(t, d)
		mustOK(t, "setOrientation", d.Execute(&flow.SetOrientationStep{BaseStep: flow.BaseStep{StepType: flow.StepSetOrientation}, Orientation: "LANDSCAPE"}))
		wantScript(t, d, sizeAndRatio, "844x390 r1")
		letGo(t, d, other, false)
		anyStep(t, d)
		wantScript(t, d, sizeAndRatio, "844x390 r1")
		freshTab(t, d, url+"/")
		wantScript(t, d, sizeAndRatio, "844x390 r1")
	})
}

// F4 to F7: the page's ratio, mobile layout and height reach the capture,
// and the page sees nothing of it.
func TestViewport_CapturesKeepThePagesLayout(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	layout := sizeAndRatio + ` + ' ' + screen.width + 'x' + screen.height + ' ' + screen.orientation.type + ' ' + outerWidth`
	// A tall desktop page is captured at its layout's width: the viewport's
	// less the 15 px scrollbar, which the capture does not show.
	for _, tc := range []struct {
		path   string
		w, h   int
		ratio  float64
		mobile bool
		png    string
	}{
		{"/", 1440, 900, 2, false, "2880x1800"},
		{"/", 390, 844, 3, true, "1170x2532"},
		{"/tall", 1440, 900, 2, false, "2850x6000"},
		{"/tall", 390, 844, 3, true, "1170x9000"},
		{"/tall", 1024, 700, 1, false, "1009x3000"},
	} {
		t.Run(fmt.Sprintf("%s %dx%d r%g mobile=%t", tc.path, tc.w, tc.h, tc.ratio, tc.mobile), func(t *testing.T) {
			freshTab(t, d, url+tc.path)
			resizeAs(t, otherSession(t, d, d.page), tc.w, tc.h, tc.ratio, tc.mobile)
			time.Sleep(200 * time.Millisecond)
			before := pageScript(t, d, layout)
			_ = pageScript(t, d, "events.length = 0")
			wantPNG(t, d, tc.png)
			if _, err := d.LocateElement(flow.Selector{CSS: "#p"}); err != nil {
				t.Fatal(err)
			}
			time.Sleep(200 * time.Millisecond)
			wantScript(t, d, layout, before)
			if got := pageScript(t, d, "events.join()"); got != "" && tc.path == "/" {
				t.Errorf("the page got %s", got)
			}
		})
	}
	t.Run("a mask on a tall page", func(t *testing.T) {
		freshTab(t, d, url+"/tall")
		resizeAs(t, otherSession(t, d, d.page), 1024, 700, 1, false)
		info, err := d.LocateElement(flow.Selector{CSS: "#mark"})
		if err != nil {
			t.Fatal(err)
		}
		if want := (core.Bounds{X: 20, Y: 2500, Width: 100, Height: 40}); info.Bounds != want {
			t.Errorf("bounds %+v, want %+v", info.Bounds, want)
		}
		if w, h, err := d.ScreenshotSize(); err != nil || w != 1009 || h != 3000 {
			t.Errorf("screenshot size %dx%d (%v)", w, h, err)
		}
	})
	t.Run("mobile without a viewport meta tag", func(t *testing.T) {
		freshTab(t, d, url+"/wide")
		resizeAs(t, otherSession(t, d, d.page), 390, 844, 3, true)
		time.Sleep(200 * time.Millisecond)
		anyStep(t, d)
		wantView(t, d, 390, 844)
		wantScript(t, d, "innerWidth", "980")
	})
	t.Run("mobile with content wider than the screen", func(t *testing.T) {
		freshTab(t, d, url+"/")
		resizeAs(t, otherSession(t, d, d.page), 390, 844, 3, true)
		anyStep(t, d)
		openPage(t, d, url+"/over400")
		for range 2 {
			anyStep(t, d)
			wantView(t, d, 390, 844)
			wantScript(t, d, "outerWidth + ' ' + innerWidth + ' ' + matchMedia('(max-width: 399px)').matches", "390 400 true")
		}
		wantPNG(t, d, "1170x2532")
		if w, h, err := d.ScreenshotSize(); err != nil || w != 390 || h != 844 {
			t.Errorf("screenshot size %dx%d (%v)", w, h, err)
		}
	})
	// 3.harness-review.3: the screen of a phone stays as wide as it is, and the
	// page is captured from its top.
	for path, tc := range map[string]struct {
		png          string
		w, h         int
		pngX, pngTop int // in the mark
	}{"/overtall": {"1170x9000", 390, 3000, 210, 180}, "/widetall": {"1170x2925", 1200, 3000, 68, 58}} {
		t.Run("a tall mobile page wider than its screen "+path, func(t *testing.T) {
			freshTab(t, d, url+path)
			resizeAs(t, otherSession(t, d, d.page), 390, 844, 3, true)
			anyStep(t, d)
			_ = pageScript(t, d, "scrollTo(0, 300), events.length = 0")
			time.Sleep(100 * time.Millisecond)
			wantPNG(t, d, tc.png)
			if got := pageScript(t, d, "events.join()"); strings.Contains(got, "wide") {
				t.Errorf("laid out for a wide screen: %s", got)
			}
			_ = pageScript(t, d, "scrollTo(0, 300)")
			data, err := d.Screenshot()
			if err != nil {
				t.Fatal(err)
			}
			img, err := png.Decode(bytes.NewReader(data))
			if err != nil {
				t.Fatal(err)
			}
			if r, g, _, _ := img.At(tc.pngX, tc.pngTop).RGBA(); r>>8 < 180 || g>>8 > 80 {
				t.Errorf("the mark is not at %d,%d", tc.pngX, tc.pngTop)
			}
			info, err := d.LocateElement(flow.Selector{CSS: "#mark"})
			if err != nil {
				t.Fatal(err)
			}
			if want := (core.Bounds{X: 20, Y: 40, Width: 100, Height: 40}); info.Bounds != want {
				t.Errorf("bounds %+v, want %+v", info.Bounds, want)
			}
			if w, h, err := d.ScreenshotSize(); err != nil || w != tc.w || h != tc.h {
				t.Errorf("screenshot size %dx%d (%v), want %dx%d", w, h, err, tc.w, tc.h)
			}
		})
	}
	// 4.harness-review.2: a mask is where the capture shows its element, on a
	// mobile page panned to one side, or pinched.
	for _, path := range []string{"/over2500", "/"} {
		t.Run("a mask on a panned mobile page "+path, func(t *testing.T) {
			defer ownViewport(t, d, d.own)
			ownViewport(t, d, viewport{390, 844, 2, true})
			freshTab(t, d, url+path)
			left := 350
			if path == "/" {
				left = 230
				if err := (proto.EmulationSetPageScaleFactor{PageScaleFactor: 2}).Call(d.page); err != nil {
					t.Fatal(err)
				}
			}
			_ = pageScript(t, d, fmt.Sprintf(`document.body.insertAdjacentHTML('beforeend', '<button id="far" style="position:absolute;left:%dpx;top:200px;width:120px;height:40px">Far</button><div id="red" style="position:absolute;left:%dpx;top:260px;width:100px;height:40px;background:#c33"></div>')`, left+20, left))
			if path == "/" {
				_ = pageScript(t, d, "document.getElementById('far').scrollIntoView()")
			} else {
				mustOK(t, "tapOn", d.Execute(&flow.TapOnStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOn}, Selector: flow.Selector{CSS: "#far"}}))
			}
			time.Sleep(200 * time.Millisecond)
			wantScript(t, d, "visualViewport.offsetLeft > 50", "true")
			data, err := d.Screenshot()
			if err != nil {
				t.Fatal(err)
			}
			img, err := png.Decode(bytes.NewReader(data))
			if err != nil {
				t.Fatal(err)
			}
			info, err := d.LocateElement(flow.Selector{CSS: "#red"})
			if err != nil {
				t.Fatal(err)
			}
			w, _, err := d.ScreenshotSize()
			if err != nil {
				t.Fatal(err)
			}
			b, scale := info.Bounds, float64(img.Bounds().Dx())/float64(w)
			at := func(x, y int) bool { // whether the page is red there
				r, g, _, _ := img.At(int(float64(x)*scale), int(float64(y)*scale)).RGBA()
				return r>>8 > 180 && g>>8 < 80
			}
			if y := b.Y + b.Height/2; !at(b.X+3, y) || !at(b.X+b.Width-4, y) || at(b.X-3, y) || at(b.X+b.Width+3, y) {
				t.Errorf("bounds %+v at scale %g are not the element's", b, scale)
			}
		})
	}
	t.Run("a zoomed page with a scrollbar", func(t *testing.T) {
		freshTab(t, d, url+"/tall")
		other := otherSession(t, d, d.page)
		resizeAs(t, other, 1000, 700, 1, false)
		anyStep(t, d)
		for _, scale := range []float64{2, 1} {
			if err := (proto.EmulationSetPageScaleFactor{PageScaleFactor: scale}).Call(other); err != nil {
				t.Fatal(err)
			}
			time.Sleep(200 * time.Millisecond)
			for range 2 {
				anyStep(t, d)
				wantView(t, d, 1000, 700)
				wantScript(t, d, sizeAndRatio, "1000x700 r1")
			}
		}
	})
	// Less its scrollbars, the page is as large as its window.
	t.Run("scrollbars near the window's size", func(t *testing.T) {
		freshTab(t, d, url+"/tall")
		other := otherSession(t, d, d.page)
		resizeAs(t, other, 1200, 800, 1, false)
		anyStep(t, d)
		win, err := windowSize(d.page)
		if err != nil {
			t.Fatal(err)
		}
		at := "/tall"
		for _, tc := range []struct {
			path          string
			wider, higher int
			zoom          float64
		}{
			{"/tall", 15, 0, 1}, {"/tall", 14, -1, 1}, {"/tall", 15, 0, 2}, {"/scroll", 15, 15, 1},
			{"/quirks", 15, 0, 1}, {"/quirks", 15, 15, 1},
		} {
			if tc.path != at {
				openPage(t, d, url+tc.path)
				at = tc.path
			}
			w, h := win.w+tc.wider, win.h+tc.higher
			want := fmt.Sprintf("%dx%d r1", w, h)
			resizeAs(t, other, w, h, 1, false)
			if err := (proto.EmulationSetPageScaleFactor{PageScaleFactor: tc.zoom}).Call(other); err != nil {
				t.Fatal(err)
			}
			time.Sleep(200 * time.Millisecond)
			for range 2 {
				anyStep(t, d)
				wantView(t, d, w, h)
				wantScript(t, d, sizeAndRatio, want)
			}
			resizeAs(t, other, 1200, 800, 1, false)
			anyStep(t, d)
		}
	})
	t.Run("scrollbars", func(t *testing.T) {
		freshTab(t, d, url+"/scroll")
		resizeAs(t, otherSession(t, d, d.page), 1000, 700, 1, false)
		anyStep(t, d)
		wantView(t, d, 1000, 700)
		wantPNG(t, d, "1000x700")
	})
}

// F9 and F17.
func TestViewport_Tabs(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	freshTab(t, d, url+"/")
	first := d.page
	resizeAs(t, otherSession(t, d, d.page), 1440, 900, 1, false)
	anyStep(t, d)
	freshTab(t, d, url+"/")
	wantScript(t, d, sizeAndRatio, "390x844 r1")
	wantScript(t, d, "first", "390")
	wantView(t, d, 390, 844)
	second := d.page
	if err := d.makeCurrent(first); err != nil {
		t.Fatal(err)
	}
	wantView(t, d, 1440, 900)
	mustOK(t, "tapOnPoint", tapAt(d, "1171, 100"))
	mustOK(t, "setOrientation", d.Execute(&flow.SetOrientationStep{BaseStep: flow.BaseStep{StepType: flow.StepSetOrientation}, Orientation: "LANDSCAPE"}))
	if err := d.makeCurrent(second); err != nil {
		t.Fatal(err)
	}
	wantScript(t, d, sizeAndRatio, "844x390 r1")
	wantView(t, d, 844, 390)

	t.Run("the window's own size", func(t *testing.T) {
		w, h := pageScript(t, d, "outerWidth"), pageScript(t, d, "outerHeight")
		var win pageSize
		if _, err := fmt.Sscan(w, &win.w); err != nil {
			t.Fatal(err)
		}
		if _, err := fmt.Sscan(h, &win.h); err != nil {
			t.Fatal(err)
		}
		size := fmt.Sprintf("%dx%d", win.w, win.h)
		freshTab(t, d, url+"/")
		resizeAs(t, otherSession(t, d, d.page), win.w, win.h, 1, false)
		anyStep(t, d)
		wantPNG(t, d, size)
		if tab := d.tabs[d.page.TargetID]; tab.sent.Mobile {
			t.Error("taken for a mobile page")
		}
		ownViewport(t, d, viewport{W: win.w, H: win.h})
		anyStep(t, d)
		wantPNG(t, d, size)
		if tab := d.tabs[d.page.TargetID]; tab.sent.Mobile || tab.adopted {
			t.Errorf("%+v", tab)
		}
	})
}

// openPageWindow has the page open a window of its own and makes it current.
func openPageWindow(t *testing.T, d *Driver, url string, before func(*rod.Page)) {
	t.Helper()
	openFromPage(t, d, url, "width=500,height=378", before)
}

// openFromPage is openPageWindow for a window with features, "" for a tab.
func openFromPage(t *testing.T, d *Driver, url, features string, before func(*rod.Page)) {
	t.Helper()
	known := map[proto.TargetTargetID]bool{}
	pages, err := d.browser.Pages()
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range pages {
		known[p.TargetID] = true
	}
	if _, err := (proto.RuntimeEvaluate{Expression: fmt.Sprintf(`window.open(%q, '_blank', %q); 0`, url, features), UserGesture: true}).Call(d.page); err != nil {
		t.Fatal(err)
	}
	for range 300 {
		pages, err := d.browser.Pages()
		if err != nil {
			t.Fatal(err)
		}
		for _, p := range pages {
			if known[p.TargetID] {
				continue
			}
			if res, err := p.Eval(`() => document.readyState + location.href`); err != nil || res.Value.Str() != "complete"+url {
				continue
			}
			if before != nil {
				before(p)
			}
			if err := d.makeCurrent(p); err != nil {
				t.Fatal(err)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("the popup did not open")
}

// F10: windows the page opened itself.
func TestViewport_Popups(t *testing.T) {
	d, url := viewportBrowser(t, 1280, 800)
	reset := func(t *testing.T) {
		ownViewport(t, d, viewport{W: 1280, H: 800})
		freshTab(t, d, url+"/")
	}
	turn := func(t *testing.T, to string) {
		t.Helper()
		mustOK(t, "setOrientation", d.Execute(&flow.SetOrientationStep{BaseStep: flow.BaseStep{StepType: flow.StepSetOrientation}, Orientation: to}))
	}
	t.Run("keeps its size", func(t *testing.T) {
		reset(t)
		openPageWindow(t, d, url+"/tall", nil)
		size := pageScript(t, d, `innerWidth + 'x' + innerHeight`)
		if size == "1280x800" {
			t.Fatal("the popup was given the session's viewport")
		}
		if r := tapAt(d, "1171, 100"); r.Success {
			t.Error("a tap past the popup succeeded")
		}
		wantPNG(t, d, pageScript(t, d, "document.documentElement.clientWidth")+"x3000")
		wantScript(t, d, `innerWidth + 'x' + innerHeight`, size)
		if tab := d.tabs[d.page.TargetID]; tab.sent != nil {
			t.Errorf("the capture left metrics: %+v", tab.sent)
		}
		resizeAs(t, otherSession(t, d, d.page), 700, 600, 0, false)
		wantPNG(t, d, "685x3000")
		wantScript(t, d, `innerWidth + 'x' + innerHeight`, "700x600")
	})
	for _, tc := range []struct {
		v   viewport
		png string
	}{{viewport{390, 844, 3, true}, "1170x2532"}, {viewport{1440, 900, 2, false}, "2880x1800"}} {
		t.Run("emulated before it is current "+tc.png, func(t *testing.T) {
			reset(t)
			openPageWindow(t, d, url+"/", func(p *rod.Page) {
				resizeAs(t, otherSession(t, d, p), tc.v.W, tc.v.H, tc.v.Ratio, tc.v.Mobile)
				time.Sleep(200 * time.Millisecond)
			})
			wantPNG(t, d, tc.png)
		})
	}
	for _, how := range []string{"setOwn", "setOrientation", "setOwn while emulated"} {
		detach := how == "setOrientation"
		t.Run(fmt.Sprintf("sized by the driver: %s, detach=%t", how, detach), func(t *testing.T) {
			reset(t)
			openPageWindow(t, d, url+"/", nil)
			want := "1024x700"
			switch how {
			case "setOrientation":
				turn(t, "LANDSCAPE")
				want = "1280x800"
			case "setOwn while emulated":
				resizeAs(t, otherSession(t, d, d.page), 390, 844, 2, true)
				fallthrough
			default:
				ownViewport(t, d, viewport{W: 1024, H: 700})
			}
			wantScript(t, d, sizeAndRatio, want+" r1")
			other := otherSession(t, d, d.page)
			resizeAs(t, other, 1440, 900, 1, false)
			letGo(t, d, other, detach)
			anyStep(t, d)
			wantScript(t, d, sizeAndRatio, want+" r1")
			wantPNG(t, d, want)
		})
	}
	for _, tc := range []struct {
		to       string
		emulated bool
		want     string
	}{{"LANDSCAPE", false, "1280x800 r1"}, {"LANDSCAPE", true, "1280x800 r1"}, {"PORTRAIT", false, "800x1280 r1"}} {
		t.Run(fmt.Sprintf("%s reaches the other tabs, emulated=%t", tc.to, tc.emulated), func(t *testing.T) {
			for _, leave := range []string{"closeTab", "switchTab"} {
				reset(t)
				first := d.page
				openPageWindow(t, d, url+"/", nil)
				if tc.emulated {
					resizeAs(t, otherSession(t, d, d.page), 390, 844, 1, false)
				}
				turn(t, tc.to)
				wantScript(t, d, sizeAndRatio, tc.want)
				if leave == "closeTab" {
					mustOK(t, "closeTab", d.Execute(&flow.CloseTabStep{BaseStep: flow.BaseStep{StepType: flow.StepCloseTab}}))
				}
				if err := d.makeCurrent(first); err != nil {
					t.Fatal(err)
				}
				wantScript(t, d, sizeAndRatio, tc.want)
				freshTab(t, d, url+"/")
				wantScript(t, d, sizeAndRatio, tc.want)
			}
		})
	}
}

func setViewportStep(w, h int, ratio float64, mobile bool) *flow.SetViewportStep {
	return &flow.SetViewportStep{BaseStep: flow.BaseStep{StepType: flow.StepSetViewport}, Width: w, Height: h, DeviceScaleFactor: ratio, Mobile: mobile}
}

// S4 to S7: the step resizes the page, and the size is the session's own.
func TestViewport_SetViewport(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	set := func(t *testing.T, w, h int, ratio float64, mobile bool) {
		t.Helper()
		mustOK(t, "setViewport", d.Execute(setViewportStep(w, h, ratio, mobile)))
	}
	t.Run("reflows the page", func(t *testing.T) {
		freshTab(t, d, url+"/")
		wantScript(t, d, "matchMedia('(min-width: 1000px)').matches + ' ' + document.body.offsetWidth", "false 390")
		set(t, 1440, 900, 0, false)
		wantScript(t, d, sizeAndRatio, "1440x900 r1")
		wantScript(t, d, "matchMedia('(min-width: 1000px)').matches + ' ' + document.body.offsetWidth", "true 1440")
		mustOK(t, "tapOnPoint", tapAt(d, "1171, 100"))
		wantScript(t, d, "taps.join()", "down 1171,100,1171,100")
		wantPNG(t, d, "1440x900")
	})
	t.Run("ratio and mobile, and back to the defaults", func(t *testing.T) {
		freshTab(t, d, url+"/wide")
		set(t, 390, 844, 2.625, true)
		wantScript(t, d, "devicePixelRatio + ' ' + innerWidth + ' ' + outerWidth", "2.625 980 390")
		wantView(t, d, 390, 844)
		set(t, 390, 844, 0, false)
		wantScript(t, d, sizeAndRatio, "390x844 r1")
		wantPNG(t, d, "390x844")
	})
	t.Run("mobile on pages wider than the screen", func(t *testing.T) {
		freshTab(t, d, url+"/")
		set(t, 390, 844, 3, true)
		for _, path := range []string{"/over400", "/over2500"} {
			openPage(t, d, url+path)
			anyStep(t, d)
			wantScript(t, d, "outerWidth + 'x' + outerHeight", "390x844")
			wantView(t, d, 390, 844)
			set(t, 390, 844, 3, true) // on the page itself
		}
		openPage(t, d, url+"/")
		wantScript(t, d, "outerWidth + ' ' + "+sizeAndRatio, "390 390x844 r3")
	})
	t.Run("its window's size and a scrollbar", func(t *testing.T) {
		freshTab(t, d, url+"/tall")
		set(t, 1200, 800, 0, false)
		anyStep(t, d)
		win, err := windowSize(d.page)
		if err != nil {
			t.Fatal(err)
		}
		set(t, win.w+15, win.h, 0, false)
		anyStep(t, d)
		wantScript(t, d, sizeAndRatio, fmt.Sprintf("%dx%d r1", win.w+15, win.h))
	})
	t.Run("not taken in time", func(t *testing.T) {
		freshTab(t, d, url+"/")
		set(t, 600, 700, 0, false)
		full := viewportReadWait
		viewportReadWait = 700 * time.Millisecond
		defer func() { viewportReadWait = full }()
		if _, err := (proto.RuntimeEvaluate{Expression: `setTimeout(() => { for (const t = Date.now(); Date.now() - t < 2500;); }, 0); 0`}).Call(d.page); err != nil {
			t.Fatal(err)
		}
		time.Sleep(50 * time.Millisecond)
		if r := d.Execute(setViewportStep(800, 600, 0, false)); r.Success {
			t.Fatal("setViewport succeeded on a busy page")
		}
		viewportReadWait = full
		_ = pageScript(t, d, "1") // the page is free again
		time.Sleep(300 * time.Millisecond)
		anyStep(t, d)
		wantScript(t, d, sizeAndRatio, "600x700 r1")
		openPage(t, d, url+"/")
		wantScript(t, d, sizeAndRatio, "600x700 r1")
		wantPNG(t, d, "600x700")
	})
	t.Run("a new document and a new tab", func(t *testing.T) {
		freshTab(t, d, url+"/")
		first := d.page
		set(t, 1024, 700, 2, false)
		mustOK(t, "openLink", d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: url + "/tall"}))
		wantScript(t, d, "first + ' r' + devicePixelRatio", "1024 r2")
		freshTab(t, d, url+"/")
		wantScript(t, d, "first + ' ' + "+sizeAndRatio, "1024 1024x700 r2")
		set(t, 800, 600, 0, false)
		if err := d.makeCurrent(first); err != nil {
			t.Fatal(err)
		}
		wantScript(t, d, sizeAndRatio, "800x600 r1")
	})
	for _, detach := range []bool{false, true} {
		t.Run(fmt.Sprintf("over another client, detach=%t", detach), func(t *testing.T) {
			freshTab(t, d, url+"/")
			other := otherSession(t, d, d.page)
			resizeAs(t, other, 1440, 900, 1, false)
			set(t, 800, 600, 0, false)
			wantScript(t, d, sizeAndRatio, "800x600 r1")
			// The other client's hold may already be gone from the page, so
			// letGo's change of size may not come.
			if detach {
				_ = proto.TargetDetachFromTarget{SessionID: other.SessionID}.Call(d.browser)
			} else {
				_ = proto.EmulationClearDeviceMetricsOverride{}.Call(other)
			}
			time.Sleep(300 * time.Millisecond)
			anyStep(t, d)
			wantScript(t, d, sizeAndRatio, "800x600 r1")

			set(t, 390, 844, 2, true)
			other = otherSession(t, d, d.page)
			resizeAs(t, other, 1440, 900, 1, false)
			letGo(t, d, other, detach)
			anyStep(t, d)
			wantScript(t, d, sizeAndRatio+" + ' ' + outerWidth", "390x844 r2 390")
			wantPNG(t, d, "780x1688")
		})
	}
}

// F14: a busy page holds up neither the steps that do not need it nor a step
// that leaves it.
func TestViewport_ABusyPage(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	busy := func(ms int) {
		if _, err := (proto.RuntimeEvaluate{Expression: fmt.Sprintf(`setTimeout(() => { for (const t = Date.now(); Date.now() - t < %d;); }, 0); 0`, ms)}).Call(d.page); err != nil {
			t.Fatal(err)
		}
		time.Sleep(50 * time.Millisecond)
	}
	freshTab(t, d, url+"/")
	busy(3000)
	start := time.Now()
	for _, step := range []flow.Step{
		&flow.GetCookiesStep{BaseStep: flow.BaseStep{StepType: flow.StepGetCookies}},
		&flow.SetLocationStep{BaseStep: flow.BaseStep{StepType: flow.StepSetLocation}, Latitude: "1", Longitude: "2"},
		&flow.ResetPermissionsStep{BaseStep: flow.BaseStep{StepType: flow.StepResetPermissions}},
	} {
		mustOK(t, fmt.Sprintf("%T", step), d.Execute(step))
	}
	if took := time.Since(start); took > 1500*time.Millisecond {
		t.Errorf("the steps waited %s for the page", took)
	}
	// A download the page starts as soon as it stops being busy is caught.
	freshTab(t, d, url+"/")
	if _, err := (proto.RuntimeEvaluate{Expression: `setTimeout(() => { for (const t = Date.now(); Date.now() - t < 1000;); location.href = '/file' }, 0); 0`}).Call(d.page); err != nil {
		t.Fatal(err)
	}
	mustOK(t, "waitForDownload", d.Execute(&flow.WaitForDownloadStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForDownload, TimeoutMs: 15000}, SaveTo: t.TempDir(), AssertFilename: "report.txt"}))

	// Leaving a page waits for its loop to end, as before; following it adds
	// at most its two short reads.
	freshTab(t, d, url+"/")
	other := otherSession(t, d, d.page)
	resizeAs(t, other, 1440, 900, 1, false)
	letGo(t, d, other, false)
	busy(2000)
	start = time.Now()
	mustOK(t, "openLink", d.Execute(&flow.OpenLinkStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenLink}, Link: url + "/tall"}))
	if took := time.Since(start); took > 5*time.Second {
		t.Errorf("openLink away from a busy page took %s", took)
	}
	wantScript(t, d, sizeAndRatio, "390x844 r1")

	// 3.harness-review.2: turning the device waits for the page beyond the limits
	// of following and of setViewport, as before.
	freshTab(t, d, url+"/")
	full := viewportReadWait
	viewportReadWait = 300 * time.Millisecond
	busy(1500)
	mustOK(t, "setOrientation", d.Execute(&flow.SetOrientationStep{BaseStep: flow.BaseStep{StepType: flow.StepSetOrientation}, Orientation: "LANDSCAPE"}))
	wantScript(t, d, sizeAndRatio, "844x390 r1")

	// A wait on a page that misses the read ends by itself, not as a stall:
	// 1 s busy and 2 s of waiting, within 0.3 s for the read, 2 s and 2 s.
	freshTab(t, d, url+"/")
	defer func() { viewportReadWait = full }()
	d.config.StallTimeout = 2 * time.Second
	busy(1000)
	gone := flow.Selector{Text: "Never there"}
	r := d.Execute(&flow.WaitUntilStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitUntil, TimeoutMs: 2000}, Visible: &gone})
	if r.Success || stallOf(r) != nil || d.stuckName() != "" {
		t.Errorf("waitUntil on a busy page: %+v, stuck %q", r, d.stuckName())
	}
}

// F11: a recording and a stream keep the size they started with, and one
// started after the resize has the new size.
func TestViewport_RecordingAndStreamAcrossAResize(t *testing.T) {
	if _, err := findFFmpeg(); err != nil {
		t.Skip(err)
	}
	ffprobe := requireFFprobe(t)
	d, url := viewportBrowser(t, 390, 844)
	dir := t.TempDir()
	repaint := func() { // any colour but a green one
		_ = pageScript(t, d, `document.body.style.background = '#f' + Math.floor(Math.random() * 256).toString(16).padStart(2, '0')`)
	}
	stop := func(name string) string {
		t.Helper()
		path := filepath.Join(dir, name)
		if _, err := d.StopFrameRecording(path); err != nil {
			t.Fatal(err)
		}
		out, err := exec.Command(ffprobe, "-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0:s=x", path).Output()
		if err != nil {
			t.Fatal(err)
		}
		return strings.TrimSpace(string(out))
	}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	repaint()
	waitFrame(t, d, "any", func(image.Image, time.Time) bool { return true })
	resizeAs(t, otherSession(t, d, d.page), 1440, 900, 1, false)
	anyStep(t, d)
	since, err := strconv.ParseFloat(pageScript(t, d, `(() => {
		const now = performance.timeOrigin + performance.now();
		document.body.style.background = '#0f0';
		document.body.style.height = '900px';
		return now;
	})()`), 64)
	if err != nil {
		t.Fatal(err)
	}
	turned := time.UnixMicro(int64(since * 1000))
	waitFrame(t, d, "one of the green page", func(img image.Image, at time.Time) bool {
		return at.After(turned) && isGreen(img, img.Bounds().Dx()/2, img.Bounds().Dy()/2)
	})
	if got := stop("across.mp4"); got != "390x844" {
		t.Errorf("the recording across the resize is %s", got)
	}
	// Its last frame: the 1440x900 page fitted between black bars.
	last := filepath.Join(dir, "last.png")
	ffmpeg, _ := findFFmpeg()
	if out, err := exec.Command(ffmpeg, "-v", "error", "-sseof", "-0.3", "-i", filepath.Join(dir, "across.mp4"), "-vf", "reverse", "-frames:v", "1", last).CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	img := readPNG(t, last)
	if !isGreen(img, 20, 422) || !isGreen(img, 370, 422) || isGreen(img, 195, 100) || isGreen(img, 195, 740) {
		t.Errorf("the resized page is not fitted whole into the frame: %s has %s", keepPicture(t, last),
			colours(img, image.Pt(20, 422), image.Pt(370, 422), image.Pt(195, 100), image.Pt(195, 740)))
	}
	if err := d.StartFrameRecording(); err != nil {
		t.Fatal(err)
	}
	repaint()
	waitFrame(t, d, "any", func(image.Image, time.Time) bool { return true })
	if got := stop("after.mp4"); got != "1440x900" {
		t.Errorf("the recording after the resize is %s", got)
	}

	freshTab(t, d, url+"/")
	session, err := d.Capture()
	if err != nil {
		t.Fatal(err)
	}
	watch := func() (*capture.Subscriber, string) {
		t.Helper()
		sub, err := session.Subscribe(capture.Options{FPS: 10})
		if err != nil {
			t.Fatal(err)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		for {
			select {
			case p, ok := <-sub.Packets():
				if !ok {
					t.Fatal(sub.Err())
				}
				if p.Kind == capture.VideoConfig {
					// The rest is read, so the stream never waits on it.
					go func() {
						for range sub.Packets() {
						}
					}()
					return sub, fmt.Sprintf("%dx%d", p.Video.Width, p.Video.Height)
				}
			case <-ctx.Done():
				t.Fatal("no video within 20 s")
			}
		}
	}
	one, size := watch()
	if size != "390x844" {
		t.Errorf("the stream is %s", size)
	}
	resizeAs(t, otherSession(t, d, d.page), 1440, 900, 1, false)
	anyStep(t, d)
	two, size := watch()
	if size != "390x844" {
		t.Errorf("a viewer that joined after the resize got %s", size)
	}
	one.Close()
	two.Close()
	select {
	case <-session.RunDone():
	case <-time.After(20 * time.Second):
		t.Fatal("the stream did not go idle")
	}
	three, size := watch()
	defer three.Close()
	if size != "1440x900" {
		t.Errorf("the next stream is %s", size)
	}
}

// waitFrame waits until ok accepts the running recording's last frame, given
// with the time it was drawn. When none comes, it keeps the last one.
func waitFrame(t *testing.T, d *Driver, want string, ok func(image.Image, time.Time) bool) {
	t.Helper()
	d.recMu.Lock()
	r := d.rec
	d.recMu.Unlock()
	start, seen, name := time.Now(), 0, ""
	var img image.Image
	var at time.Time
	for time.Since(start) < 20*time.Second {
		r.mu.Lock()
		n, err := len(r.frames), r.err
		if n > 0 {
			name, at = filepath.Join(r.dir, r.frames[n-1].file), r.frames[n-1].at
		}
		r.mu.Unlock()
		if err != nil {
			t.Fatal(err)
		}
		if n > seen {
			seen = n
			frame, err := os.ReadFile(name)
			if err != nil {
				t.Fatal(err)
			}
			if img, err = jpeg.Decode(bytes.NewReader(frame)); err != nil {
				t.Fatal(err)
			}
			if ok(img, at) {
				return
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	if img == nil {
		t.Fatalf("the recording got no frame, want %s", want)
	}
	size := img.Bounds().Size()
	t.Fatalf("the recording got no frame like %s: the last of %d, drawn at %s, is %s, %v, with %s",
		want, seen, at.Format(time.StampMilli), keepPicture(t, name), size, colours(img, size.Div(2)))
}

// keepPicture copies a failed test's picture out of the test home, which is
// removed when the tests end, and returns where it is.
func keepPicture(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.CreateTemp(filepath.Dir(os.Getenv(testhome.EnvRoot)), "maestro-d-viewport-test-*"+filepath.Ext(path))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.Write(data); err != nil {
		t.Fatal(err)
	}
	return f.Name()
}

func isGreen(img image.Image, x, y int) bool {
	r, g, b, _ := img.At(x, y).RGBA()
	return g > 0xc000 && r < 0x5000 && b < 0x5000
}

// colours lists the colours of img at points.
func colours(img image.Image, points ...image.Point) string {
	var out []string
	for _, p := range points {
		r, g, b, _ := img.At(p.X, p.Y).RGBA()
		out = append(out, fmt.Sprintf("#%02x%02x%02x at %d,%d", r>>8, g>>8, b>>8, p.X, p.Y))
	}
	return strings.Join(out, ", ")
}

func readPNG(t *testing.T, path string) image.Image {
	t.Helper()
	out, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	img, err := png.Decode(bytes.NewReader(out))
	if err != nil {
		t.Fatal(err)
	}
	return img
}

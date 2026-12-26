package cdp

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/proto"
)

func dget(p *rod.Page, js string) string {
	r, err := (proto.RuntimeEvaluate{Expression: js, ReturnByValue: true}).Call(p.Timeout(5 * time.Second))
	if err != nil {
		return err.Error()
	}
	return r.Result.Value.String()
}

const dsize = "innerWidth+'x'+innerHeight+' '+outerWidth+'x'+outerHeight+' '+document.visibilityState"

// dview finds the browser's view size with viewAt's probe.
func dview(p *rod.Page) string {
	in := func(x, y float64) bool {
		err := proto.InputSynthesizeTapGesture{X: x, Y: y, GestureSourceType: "none"}.Call(p.Timeout(3 * time.Second))
		return err != nil && !strings.Contains(err.Error(), "out of bounds")
	}
	find := func(f func(float64) bool) int {
		lo, hi := 0, 4096
		for lo < hi {
			mid := (lo + hi + 1) / 2
			if f(float64(mid) - 0.5) {
				lo = mid
			} else {
				hi = mid - 1
			}
		}
		return lo
	}
	return fmt.Sprintf("%dx%d", find(func(x float64) bool { return in(x, 0.5) }), find(func(y float64) bool { return in(0.5, y) }))
}

func bounds(d *Driver, p *rod.Page) string {
	r, err := proto.BrowserGetWindowForTarget{TargetID: p.TargetID}.Call(d.browser)
	if err != nil {
		return err.Error()
	}
	return fmt.Sprintf("%dx%d", *r.Bounds.Width, *r.Bounds.Height)
}

func TestDiagHidden(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for i := range 6 {
		if i%2 == 0 {
			freshTab(t, d, url+"/")
		} else {
			d.setPage(must(d.browser.Pages())[0])
		}
		p := d.page
		say := func(what string) {
			t.Logf("  %-22s page %s view %s bounds %s", what, dget(p, dsize), dview(p), bounds(d, p))
		}
		o := otherSession(t, d, p)
		say("shown")
		resizeAs(t, o, 1100, 700, 1, false)
		time.Sleep(150 * time.Millisecond)
		say("resized")
		freshTab(t, d, url+"/")
		say("hidden")
		release(t, d, o, false)
		time.Sleep(200 * time.Millisecond)
		say("let go")
		_ = d.makeCurrent(p)
		say("switched")
		d.follow(p, viewportReadWait)
		say("followed")
		t.Logf("  %+v", d.tabs[p.TargetID].sent)
	}
}

func must(p rod.Pages, err error) rod.Pages {
	if err != nil {
		panic(err)
	}
	return p
}

// A let-go during a capture: what is left on the page and the view.
func TestDiagCapture(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for _, path := range []string{"/", "/tall"} {
		for _, detach := range []bool{false, true} {
			for _, ms := range []int{0, 5, 10, 20, 40, 60, 80, 100, 120, 140, 160, 200} {
				out := ""
				for range 2 {
					freshTab(t, d, url+path)
					p := d.page
					o := otherSession(t, d, p)
					resizeAs(t, o, 1440, 900, 1, false)
					anyStep(t, d)
					done := make(chan time.Duration)
					a := time.Now()
					go func() { _, _ = d.Screenshot(); done <- time.Since(a) }()
					time.Sleep(time.Duration(ms) * time.Millisecond)
					release(t, d, o, detach)
					rel := time.Since(a)
					took := <-done
					time.Sleep(200 * time.Millisecond)
					out += fmt.Sprintf(" [let go %d/%dms page %s view %s", rel.Milliseconds(), took.Milliseconds(), dget(p, "innerWidth+'x'+innerHeight+' '+events.length"), dview(p))
					anyStep(t, d)
					anyStep(t, d)
					out += " steps " + dget(p, "innerWidth+'x'+innerHeight") + "]"
				}
				t.Logf("CAP %s detach=%t %dms:%s", path, detach, ms, out)
			}
		}
	}
}

// Every capture of a hidden tab, the view moved and put back before each.
func TestDiagShot2(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for _, kind := range []string{"own", "ratio 2", "mobile", "popup"} {
		freshTab(t, d, url+"/")
		w, h := 390, 844
		m := proto.EmulationSetDeviceMetricsOverride{Width: 390, Height: 844}
		if kind == "ratio 2" {
			m.DeviceScaleFactor = 2
		}
		if kind == "mobile" {
			m.Mobile = true
		}
		if kind == "popup" {
			openPageWindow(t, d, url+"/", nil)
			_, _ = fmt.Sscanf(dget(d.page, "innerWidth+'x'+innerHeight"), "%dx%d", &w, &h)
		} else {
			_ = m.Call(d.page)
		}
		p := d.page
		time.Sleep(200 * time.Millisecond)
		freshTab(t, d, url+"/")
		res := ""
		for range 4 {
			_ = proto.EmulationSetVisibleSize{Width: w + 3, Height: h - 2}.Call(p)
			_ = proto.EmulationSetVisibleSize{Width: w, Height: h}.Call(p)
			a := time.Now()
			s, err := proto.PageCaptureScreenshot{}.Call(p.Timeout(4 * time.Second))
			if err != nil {
				res += " HUNG"
				continue
			}
			res += fmt.Sprintf(" %dms/%dx%d", time.Since(a).Milliseconds(), be(s.Data, 16), be(s.Data, 20))
		}
		t.Logf("SHOT2 %s:%s; %s view %s", kind, res, dget(p, dsize+"+' '+events.join()"), dview(p))
	}
}

func be(b []byte, i int) int {
	return int(b[i])<<24 | int(b[i+1])<<16 | int(b[i+2])<<8 | int(b[i+3])
}

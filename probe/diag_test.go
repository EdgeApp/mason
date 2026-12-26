package cdp

import (
	"context"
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
func TestDiagLetGo(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	for _, held := range []pageSize{{1100, 700}, {700, 420}} {
		for _, detach := range []bool{false, true} {
			for _, adopted := range []bool{false, true} {
				for _, current := range []bool{false, true} {
					first := d.page
					openPage(t, d, url+"/")
					say := func(what string) {
						t.Logf("  %-22s page %s view %s", what, dget(first, dsize), dview(first))
					}
					t.Logf("%v detach=%t adopted=%t current=%t", held, detach, adopted, current)
					other := otherSession(t, d, d.page)
					if current {
						freshTab(t, d, url+"/")
						_ = d.makeCurrent(first)
						say("hidden")
					}
					resizeAs(t, other, held.w, held.h, 1, false)
					if adopted {
						d.follow(d.page, viewportReadWait)
						d.follow(d.page, viewportReadWait)
						say("adopted")
					}
					if !current {
						freshTab(t, d, url+"/")
					}
					say("before let go")
					release(t, d, other, detach)
					time.Sleep(300 * time.Millisecond)
					say("let go")
					ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
					a := time.Now()
					t.Logf("  draws=%t in %v", draws(ctx, first), time.Since(a))
					_ = proto.EmulationSetVisibleSize{Width: 783, Height: 491}.Call(first)
					time.Sleep(300 * time.Millisecond)
					say("nudged")
					t.Logf("  draws=%t", draws(ctx, first))
					say("nudged+draws")
					_ = proto.EmulationClearDeviceMetricsOverride{}.Call(first)
					say("own cleared")
					time.Sleep(300 * time.Millisecond)
					say("own cleared later")
					cancel()
					_ = d.makeCurrent(first)
					say("switched")
					for range 2 {
						d.follow(first, viewportReadWait)
						say("followed")
					}
				}
			}
		}
	}
}

// Which ways of taking a hidden tab's screenshot answer.
func TestDiagShot(t *testing.T) {
	d, url := viewportBrowser(t, 390, 844)
	type way struct {
		name string
		do   func(p *rod.Page)
		shot proto.PageCaptureScreenshot
	}
	vis := func(w, h int) func(*rod.Page) {
		return func(p *rod.Page) { _ = proto.EmulationSetVisibleSize{Width: w, Height: h}.Call(p) }
	}
	set := func(p *rod.Page, w, h int) {
		_ = proto.EmulationSetDeviceMetricsOverride{Width: w, Height: h}.Call(p)
	}
	ways := []way{
		{name: "plain"},
		{name: "view+1", do: vis(391, 844)},
		{name: "view+3-2", do: vis(393, 842)},
		{name: "view 1,back", do: func(p *rod.Page) { vis(391, 844)(p); vis(390, 844)(p) }},
		{name: "metrics+1,back", do: func(p *rod.Page) { set(p, 391, 844); set(p, 390, 844) }},
		{name: "clear,set", do: func(p *rod.Page) { _ = proto.EmulationClearDeviceMetricsOverride{}.Call(p); set(p, 390, 844) }},
		{name: "beyond", shot: proto.PageCaptureScreenshot{CaptureBeyondViewport: true}},
		{name: "clip", shot: proto.PageCaptureScreenshot{Clip: &proto.PageViewport{Width: 390, Height: 844, Scale: 1}}},
	}
	for _, after := range []string{"never shown again", "adopted and let go"} {
		for _, w := range ways {
			res := ""
			for range 4 {
				freshTab(t, d, url+"/")
				p := d.page
				if after != "never shown again" {
					o := otherSession(t, d, p)
					resizeAs(t, o, 1100, 700, 1, false)
					time.Sleep(150 * time.Millisecond)
					freshTab(t, d, url+"/")
					release(t, d, o, false)
					_ = d.makeCurrent(p)
					d.follow(p, viewportReadWait)
				} else {
					freshTab(t, d, url+"/")
				}
				time.Sleep(200 * time.Millisecond)
				if w.do != nil {
					w.do(p)
				}
				for range 2 {
					a := time.Now()
					s, err := w.shot.Call(p.Timeout(4 * time.Second))
					if err != nil {
						res += " HUNG"
						_ = proto.TargetActivateTarget{TargetID: p.TargetID}.Call(d.browser)
						time.Sleep(100 * time.Millisecond)
						break
					}
					res += fmt.Sprintf(" %dms/%dx%d", time.Since(a).Milliseconds(), be(s.Data, 16), be(s.Data, 20))
				}
				res += " " + dget(p, "innerWidth+'x'+innerHeight") + ";"
			}
			t.Logf("SHOT %s, %s:%s", after, w.name, res)
		}
	}
}

func be(b []byte, i int) int {
	return int(b[i])<<24 | int(b[i+1])<<16 | int(b[i+2])<<8 | int(b[i+3])
}

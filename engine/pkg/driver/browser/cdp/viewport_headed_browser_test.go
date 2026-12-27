package cdp

// maestro-d: following the page's viewport (viewport.go) in headed windows.

import (
	"fmt"
	"os"
	"runtime"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/proto"
)

// A headed window is followed as a headless one, whether it draws or not: it
// draws nothing while the screen is locked, and then its page does not fall to
// the window's size. Nothing here taps or takes a screenshot, which may wait for a frame.
func TestViewport_Headed(t *testing.T) {
	if runtime.GOOS == "linux" && os.Getenv("DISPLAY") == "" && os.Getenv("WAYLAND_DISPLAY") == "" {
		t.Skip("no display for a headed browser")
	}
	small := []string{"--window-size=500,420", "--window-position=20,40"}
	for name, args := range map[string][]string{
		"as the screen is": small,
		// Frames come from a timer, so also on a locked screen.
		"drawing": append([]string{"--disable-gpu-vsync", "--disable-frame-rate-limit"}, small...),
	} {
		t.Run(name, func(t *testing.T) {
			url := viewportServer(t)
			d, err := New(Config{URL: url + "/", ViewportW: 390, ViewportH: 344, LaunchArgs: args})
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = d.Close() }()
			d.SetFindTimeout(3000)
			// What a step does to the page's size before it runs. A tap may
			// wait for a frame.
			step := func(t *testing.T) {
				t.Helper()
				if !d.follow(d.page, viewportReadWait) {
					t.Error("the follow was missed")
				}
			}
			const size = `innerWidth + 'x' + innerHeight`

			for _, detach := range []bool{false, true} {
				for _, adopted := range []bool{false, true} {
					for _, ratio := range []float64{1, 0, 3} {
						t.Run(fmt.Sprintf("let go: detach=%t adopted=%t ratio=%g", detach, adopted, ratio), func(t *testing.T) {
							freshTab(t, d, url+"/")
							other := otherSession(t, d, d.page)
							resizeAs(t, other, 700, 420, ratio, false)
							if adopted {
								for range 2 {
									step(t)
									wantScript(t, d, size, "700x420")
									wantView(t, d, 700, 420)
								}
							}
							release(t, d, other, detach)
							time.Sleep(300 * time.Millisecond)
							for range 2 {
								step(t)
								wantScript(t, d, size, "390x344")
								wantView(t, d, 390, 344)
							}
						})
					}
				}
			}
			t.Run("the window is resized under another client", func(t *testing.T) {
				freshTab(t, d, url+"/")
				resizeAs(t, otherSession(t, d, d.page), 700, 420, 1, false)
				step(t)
				win, err := proto.BrowserGetWindowForTarget{TargetID: d.page.TargetID}.Call(d.browser)
				if err != nil {
					t.Fatal(err)
				}
				for _, w := range []int{560, 500} {
					if err := (proto.BrowserSetWindowBounds{WindowID: win.WindowID, Bounds: &proto.BrowserBounds{Width: &w}}).Call(d.browser); err != nil {
						t.Fatal(err)
					}
					time.Sleep(200 * time.Millisecond)
					step(t)
					wantScript(t, d, size, "700x420")
				}
			})
			for _, resize := range []flow.Step{
				setViewportStep(420, 360, 0, false),
				&flow.SetOrientationStep{BaseStep: flow.BaseStep{StepType: flow.StepSetOrientation}, Orientation: "PORTRAIT"},
			} {
				t.Run(fmt.Sprintf("a window the page opened, %T", resize), func(t *testing.T) {
					ownViewport(t, d, viewport{W: 390, H: 344})
					freshTab(t, d, url+"/")
					openPageWindow(t, d, url+"/", nil)
					opened := pageScript(t, d, size)
					step(t)
					wantScript(t, d, size, opened)
					mustOK(t, "the resize", d.Execute(resize))
					want := fmt.Sprintf("%dx%d", d.own.W, d.own.H)
					if want == "390x344" {
						t.Fatal("the session's viewport did not change")
					}
					wantScript(t, d, size, want)
					other := otherSession(t, d, d.page)
					resizeAs(t, other, 700, 420, 1, false)
					step(t)
					wantScript(t, d, size, "700x420")
					release(t, d, other, false)
					time.Sleep(300 * time.Millisecond)
					step(t)
					wantScript(t, d, size, want)
					mustOK(t, "closeTab", d.Execute(&flow.CloseTabStep{BaseStep: flow.BaseStep{StepType: flow.StepCloseTab}}))
				})
			}
		})
	}
}

//go:build !windows

package cdp

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod/lib/proto"
)

// The steps of a selected frame beside the rest of the session: a page of
// another size, the network log, and a crash.

// at a size of the page, steps in the frame act on the element, and mask
// finds it, wherever the frame then is.
func TestFrame_FollowsTheViewport(t *testing.T) {
	quickSteps(t)
	type checks func(t *testing.T, size string)
	resized := func(name string, resize func(t *testing.T, b *frameBrowser, check checks)) func(*testing.T, *frameBrowser) {
		return func(t *testing.T, b *frameBrowser) {
			check := b.formAtSizes()
			b.at(t, name, func(t *testing.T) { resize(t, b, check) })
		}
	}
	forEachFrameBrowser(t, resized("setViewport", func(t *testing.T, b *frameBrowser, check checks) {
		b.do(setViewportStep(1600, 1000, 0, false))
		check(t, "1600x1000")
		b.do(setViewportStep(500, 400, 2, false))
		check(t, "500x400 dpr2")
		b.do(setViewportStep(390, 700, 3, true))
		check(t, "")
	}), resized("another client", func(t *testing.T, b *frameBrowser, check checks) {
		b.do(setViewportStep(390, 700, 3, true)) // which the other client's size replaces
		other := otherClient(t, b.Driver)
		if err := (proto.EmulationSetDeviceMetricsOverride{Width: 720, Height: 520, DeviceScaleFactor: 1}).Call(other); err != nil {
			t.Fatal(err)
		}
		check(t, "720x520")
	}))
}

// formAtSizes selects a form's frame in a long page. check fails unless the
// page is of size, and steps and a mask find the form's button there.
func (b *frameBrowser) formAtSizes() (check func(t *testing.T, size string)) {
	b.serve("/form", `<style>body { margin: 0 } #b { width: 120px; height: 40px; margin-left: 20px }</style>
			<div style="height:150px">Form</div><button id="b" onclick="n++; this.textContent = n">Press</button>
			<div style="height:900px"></div><button id="low" onclick="n += 100">Low</button>
			<script>var n = 0</script>`)
	b.open(`<style>body { margin: 0 } iframe { position: absolute; right: 10px; top: 1200px; width: 300px; height: 220px }</style>
			<div style="height:1500px">Page</div><iframe src="{embed}/form"></iframe>`)
	b.do(b.byURL("{embed}/form"))

	return func(t *testing.T, size string) {
		t.Helper()
		if got := pageMetrics(t, b.Driver); !strings.HasPrefix(got, size) {
			t.Fatalf("the page is %s, want %s", got, size)
		}
		b.isAt("{embed}/form") // still selected
		b.value(`return String(n = 0)`)
		b.do(tap(css("#b")))
		b.do(tap(cssAt("#b", "10%,50%")))
		b.do(tap(css("#low")))
		if got := b.value(`return String(n)`); got != "102" {
			t.Errorf("at %s the taps add up to %s, want 102", size, got)
		}
		b.do(&flow.ScrollUntilVisibleStep{BaseStep: flow.BaseStep{StepType: flow.StepScrollUntilVisible}, Element: css("#b"), Direction: "up"})
		b.do(&flow.AssertVisibleStep{BaseStep: flow.BaseStep{StepType: flow.StepAssertVisible}, Selector: css("#b")})

		before := b.capture(css("#b"))
		b.value(`return document.getElementById('b').textContent = 'Other'`)
		after := b.capture(css("#b"))
		if n := differingPixels(t, b.Driver, before, after); n == 0 {
			t.Fatal("the captures should differ unmasked")
		}
		if n := differingPixels(t, b.Driver, before, after, css("#b")); n != 0 {
			at, err := b.LocateElement(css("#b"))
			t.Errorf("at %s, %d pixels differ outside the button's bounds %+v (%v)", size, n, at, err)
		}
	}
}

// What a frame requests is in the network log, once, whichever session the
// driver has on it, and the waits on the log work with a frame selected.
func TestFrame_NetworkLog(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/answer", `42`)
		b.serve("/asks", `<button id="ask" onclick="fetch('/answer?by=tap').then(r => { this.textContent = r.status })">Ask</button>`)
		b.open(`<iframe src="{embed}/asks"></iframe><script>const ask = by => fetch('/answer?by=' + by)</script>`)

		count := func(what string) (request, response int, source string) {
			t.Helper()
			r := b.GetNetworkLog(&flow.GetNetworkLogStep{BaseStep: flow.BaseStep{StepType: flow.StepGetNetworkLog}, URL: what}, core.MaxNetworkData)
			if !r.Success {
				t.Fatal(r.Error)
			}
			for _, raw := range r.Data.(*core.NetworkLogResult).Entries {
				var e struct{ Type, Source string }
				if err := json.Unmarshal(raw, &e); err != nil {
					t.Fatal(err)
				}
				source = e.Source
				switch e.Type {
				case "request":
					request++
				case "response":
					response++
				}
			}
			return request, response, source
		}
		logged := func(what, from string) {
			t.Helper()
			var got string
			want := fmt.Sprint(1, 1, from)
			for deadline := time.Now().Add(5 * time.Second); got != want && time.Now().Before(deadline); time.Sleep(20 * time.Millisecond) {
				got = fmt.Sprint(count(what))
			}
			if got != want {
				t.Errorf("%s is logged as (requests, responses, source) %s, want %s", what, got, want)
			}
		}

		b.do(b.byURL("{embed}/asks"))
		logged(b.url("{embed}/asks"), sourceIframe)
		b.do(tap(css("#ask")))
		r := b.WaitForResponse(&flow.WaitForResponseStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForResponse}, URL: "*/answer?by=tap", Since: "1"}, core.MaxNetworkData)
		if !r.Success {
			t.Fatalf("waitForResponse of the frame's request: %v", r.Error)
		}
		logged("*/answer?by=tap", sourceIframe)
		b.value(`await fetch('/answer?by=script'); return 'ok'`)
		logged("*/answer?by=script", sourceIframe)
		b.inPage(`() => { ask('page') }`)
		logged("*/answer?by=page", sourcePage)
		if r := b.WaitForNetworkIdle(&flow.WaitForNetworkIdleStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForNetworkIdle}}); !r.Success {
			t.Errorf("waitForNetworkIdle with a frame selected: %v", r.Error)
		}

		// The driver lets go of the frame: its requests are still recorded.
		b.do(toTop())
		b.holdsSessions(0)
		b.do(b.byURL("{embed}/asks"))
		b.value(`await fetch('/answer?by=again'); return 'ok'`)
		logged("*/answer?by=again", sourceIframe)
	})
}

// A script with no timeout in a frame ends when the tab crashes, or the
// process of the frame alone.
func TestFrame_ScriptEndsWithACrash(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/still", `<p>Still</p>`)
		b.open(`<iframe src="{embed}/still"></iframe>`)
		b.do(b.byURL("{embed}/still"))
		crashed := b.page
		if b.isolated {
			crashed = b.sessionPage()
		}
		ended := make(chan *core.CommandResult, 1)
		go func() { ended <- b.script(`await new Promise(() => {})`) }()
		time.Sleep(500 * time.Millisecond)
		go func() { _ = proto.PageCrash{}.Call(crashed.Timeout(5 * time.Second)) }()
		select {
		case r := <-ended:
			b.failure(r, "crashed")
		case <-time.After(20 * time.Second):
			t.Fatal("the script did not end with the crash")
		}
		b.holdsSessions(0)
		b.do(b.link("{top}/page")) // a page that loads the frame again
		b.do(b.byURL("{embed}/still"))
		b.isAt("{embed}/still")
	})
}

// Once the process of a frame has crashed each step says so at once, until the
// page loads the frame again.
func TestFrame_StaysCrashedUntilItLoads(t *testing.T) {
	quickSteps(t)
	b := newFrameBrowser(t, true)
	b.serve("/still", goButton)
	b.open(`<iframe id="f" src="{embed}/still"></iframe>`)
	b.do(b.byURL("{embed}/still"))
	for _, reload := range []string{`f.src = f.src`, `f.src = '{embed}/still?again'`, `f.src = '{top}/still'`} {
		crashed := b.sessionPage()
		go func() { _ = proto.PageCrash{}.Call(crashed.Timeout(5 * time.Second)) }()
		b.eventually("the crash is known", func() bool { return b.crashedFrames.has(crashed.TargetID) })
		for _, step := range []flow.Step{tap(css("#go")), assertVisible(css("#go"), 3000)} {
			start := time.Now()
			b.failure(b.Execute(step), "the selected frame ({embed}/still)", "crashed")
			if took := time.Since(start); took > time.Second {
				t.Errorf("%s took %s", step.Describe(), took)
			}
		}
		b.inPage(b.url(`() => { const f = document.getElementById('f'); ` + reload + ` }`))
		b.eventually("the frame works again", func() bool { return b.script(`return document.getElementById('go').id`).Success })
		b.do(tap(css("#go")))
	}
}

// Scrolling a frame in the middle of a drag, with a key held, lets go of
// neither.
func TestFrame_ScrollsWhileHolding(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/drag", `<style>body { margin: 0; height: 3000px }</style><script>
			var seen = []
			for (const type of ['mousemove', 'wheel']) addEventListener(type, e => seen.push([type, e.buttons, e.shiftKey].join()))
		</script>`)
		b.open(`<style>body { margin: 0 }</style><iframe src="{embed}/drag" style="border:0;width:400px;height:300px"></iframe>`)
		b.do(b.byURL("{embed}/drag"))
		ok(t, b.PointerDown(&flow.PointerDownStep{Point: "50, 60"}))
		ok(t, b.KeyDown(&flow.KeyDownStep{Key: "shift"}))
		b.value(`return String(seen.length = 0)`)
		b.do(&flow.ScrollStep{BaseStep: flow.BaseStep{StepType: flow.StepScroll}, Direction: "down"})
		b.eventually("the wheel reaches the frame", func() bool {
			return strings.Contains(b.value(`return seen.join(' ')`), "wheel")
		})
		for _, event := range strings.Fields(b.value(`return seen.join(' ')`)) {
			if !strings.HasSuffix(event, ",1,true") {
				t.Errorf("%s: want the button and shift held", event)
			}
		}
		ok(t, b.KeyUp(&flow.KeyUpStep{Key: "shift"}))
		ok(t, b.PointerUp(&flow.PointerUpStep{}))
	})
}

// A held mouse is released where a step in a frame moved it, unless a hold step
// moved it since or names a place.
func TestFrame_DropsWhereItMovedAHeldMouse(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/drag", track+goButton+`<script>
			for (const type of ['mousemove', 'mouseup']) addEventListener(type, e => { last = [type, e.clientX, e.clientY, e.buttons].join() })
			var last</script>`)
		b.open(`<style>body { margin: 0 }</style><iframe src="{embed}/drag" style="display:block;border:0;width:400px;height:300px"></iframe><div style="height:3000px"></div>
			<script>addEventListener('mouseup', e => { last = ['mouseup', e.clientX, e.clientY, e.buttons].join() }); var last, rests
				addEventListener('scrollend', () => { rests = true })</script>`)
		b.do(b.byURL("{embed}/drag"))
		drops := func(at string) {
			t.Helper()
			b.eventually("the drop at "+at, func() bool { return b.value(`return last`) == "mouseup,"+at+",0" })
		}
		press := func() {
			t.Helper()
			ok(t, b.PointerDown(&flow.PointerDownStep{Point: "50, 60"}))
			b.do(hover(css("#go")))
			b.eventually("the drag over the button", func() bool { return b.value(`return last`) == "mousemove,110,60,1" })
		}
		press()
		if r := b.PointerUp(&flow.PointerUpStep{}); !r.Success || !strings.Contains(r.Message, "(110, 60)") {
			t.Errorf("pointerUp says %s", r.Message)
		}
		drops("110,60")
		press()
		ok(t, b.PointerUp(&flow.PointerUpStep{Point: "50, 60"}))
		drops("50,60")
		press()
		ok(t, b.PointerMove(&flow.PointerMoveStep{Point: "50, 60"}))
		ok(t, b.PointerUp(&flow.PointerUpStep{}))
		drops("50,60")
		press()
		if err := b.releaseHeld(releaseOnCloseWait); err != nil { // as Close does
			t.Error(err)
		}
		drops("110,60")

		// A step of the page moves the held mouse too, and it stays there.
		for how, release := range map[string]func(){
			"pointerUp": func() {
				if r := b.PointerUp(&flow.PointerUpStep{}); !r.Success || !strings.Contains(r.Message, "(512, 384)") {
					t.Errorf("after a scroll of the page pointerUp says %s", r.Message)
				}
			},
			"the end of the session": func() {
				if err := b.releaseHeld(releaseOnCloseWait); err != nil {
					t.Error(err)
				}
			},
		} {
			press()
			b.do(toTop())
			b.value(`rests = false; return last = '', ''`)
			b.do(&flow.ScrollStep{BaseStep: flow.BaseStep{StepType: flow.StepScroll}})
			release()
			b.eventually("the page rests", func() bool { return b.value(`return String(rests)`) == "true" })
			// Chrome gives the drop to the page there, or to the frame that got the
			// press, which the scroll moves meanwhile.
			b.eventually("the drop where the page's scroll left the mouse, with "+how, func() bool {
				page := b.value(`return last`)
				b.do(b.byURL("{embed}/drag"))
				frame := b.value(`return last`)
				b.do(toTop())
				return page == "mouseup,512,384,0" || strings.HasPrefix(frame, "mouseup,512,")
			})
			b.inPage(`() => scrollTo(0, 0)`)
			b.do(b.byURL("{embed}/drag"))
			b.do(hover(css("#go"))) // once the frame is there again
		}

		// A mouse held in one tab holds nothing in another.
		ok(t, b.PointerDown(&flow.PointerDownStep{Point: "50, 60"}))
		b.do(&flow.OpenTabStep{BaseStep: flow.BaseStep{StepType: flow.StepOpenTab}, URL: b.url("{top}/page")})
		b.do(b.byURL("{embed}/drag"))
		b.do(hover(css("#go")))
		b.eventually("the free mouse over the button", func() bool { return b.value(`return last`) == "mousemove,110,60,0" })
		ok(t, b.PointerUp(&flow.PointerUpStep{}))
	})
}

// A step whose time ends while it attaches to a frame leaves no session open.
func TestFrame_LeavesNoSessionWhenItsTimeEnds(t *testing.T) {
	b := newFrameBrowser(t, true)
	b.serve("/still", "still")
	b.open(`<iframe src="{embed}/still"></iframe>`)
	var id proto.TargetTargetID
	b.eventually("the frame has a target", func() bool {
		targets, err := proto.TargetGetTargets{}.Call(b.browser)
		if err != nil {
			t.Fatal(err)
		}
		for _, target := range targets.TargetInfos {
			if target.Type == "iframe" && target.URL == b.url("{embed}/still") {
				id = target.TargetID
			}
		}
		return id != ""
	})
	cut := 0
	for i := range 60 {
		ctx, cancel := context.WithCancel(b.page.GetContext())
		b.calls.set(func() {
			b.calls.fail = func(call cdpCall) error {
				if call.method == "Target.attachToTarget" {
					time.AfterFunc(time.Duration(i)*20*time.Microsecond, cancel)
				}
				return nil
			}
		})
		if _, err := b.openTarget(ctx, id); err != nil {
			cut++
		}
		cancel()
		b.calls.set(func() { b.calls.fail = nil })
		b.dropFrameSessions()
	}
	if cut == 0 {
		t.Error("no attach was cut short")
	}
	b.holdsSessions(0)
}

//go:build !windows

package cdp

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
	"github.com/go-rod/rod/lib/cdp"
	"github.com/go-rod/rod/lib/proto"
)

// track keeps the trusted mouse events of a document and of the same-origin
// ones inside it, as type:id@x,y with the place in the element.
const track = `<script>
	try { window.seen = parent.seen || []; } catch (e) { window.seen = []; }
	for (const type of ['mousedown', 'click', 'dblclick', 'mousemove', 'mouseup'])
		addEventListener(type, (e) => { if (e.isTrusted) seen.push(type + ':' + e.target.id + '@' + Math.round(e.offsetX) + ',' + Math.round(e.offsetY)); }, true);
</script><style>body { margin: 0 } #go { position: absolute; left: 60px; top: 40px; width: 100px; height: 40px; padding: 0; border: 0 }</style>`

const goButton = `<button id="go">Go</button>`

func css(s string) flow.Selector { return flow.Selector{CSS: s} }

func cssAt(s, point string) flow.Selector { return flow.Selector{CSS: s, Point: point} }

func tap(sel flow.Selector) *flow.TapOnStep {
	return &flow.TapOnStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOn, TimeoutMs: 10000}, Selector: sel}
}

func doubleTap(sel flow.Selector) *flow.DoubleTapOnStep {
	return &flow.DoubleTapOnStep{BaseStep: flow.BaseStep{StepType: flow.StepDoubleTapOn, TimeoutMs: 10000}, Selector: sel}
}

// longPress is also what the executor makes of holdOn.
func longPress(sel flow.Selector, ms int) *flow.LongPressOnStep {
	return &flow.LongPressOnStep{BaseStep: flow.BaseStep{StepType: flow.StepLongPressOn, TimeoutMs: 10000}, Selector: sel, DurationMs: ms}
}

func hover(sel flow.Selector) *flow.HoverOnStep {
	return &flow.HoverOnStep{BaseStep: flow.BaseStep{StepType: flow.StepHoverOn, TimeoutMs: 10000}, Selector: sel}
}

// do runs a step that must succeed.
func (b *frameBrowser) do(step flow.Step) *core.CommandResult {
	b.t.Helper()
	run := func() *core.CommandResult { return b.Execute(step) }
	switch s := step.(type) {
	case *flow.HoverOnStep:
		run = func() *core.CommandResult { return b.HoverOn(s) }
	case *flow.SwitchFrameStep:
		run = func() *core.CommandResult { return b.SwitchFrame(s) }
	}
	r := run()
	if !r.Success {
		b.t.Fatalf("%s: %v", step.Describe(), r.Error)
	}
	return r
}

// events are the events seen since the last call, but for mouse moves,
// unless only those are asked for.
func (b *frameBrowser) events(kinds ...string) string {
	b.t.Helper()
	if len(kinds) == 0 {
		kinds = []string{"mousedown", "click", "dblclick"}
	}
	var got []string
	for _, e := range strings.Fields(b.value(`return seen.splice(0).join(' ')`)) {
		for _, k := range kinds {
			if strings.HasPrefix(e, k+":") {
				got = append(got, e)
			}
		}
	}
	return strings.Join(got, " ")
}

// lands fails unless the events since the last call are want.
func (b *frameBrowser) lands(want string, kinds ...string) {
	b.t.Helper()
	var got string
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); time.Sleep(50 * time.Millisecond) {
		if got = strings.TrimSpace(got + " " + b.events(kinds...)); got != "" {
			break
		}
	}
	if len(kinds) == 1 { // the last move is where the mouse stopped
		got = got[strings.LastIndex(got, " ")+1:]
	}
	if !sameEvents(got, want) {
		b.t.Fatalf("the events are %q, want %q", got, want)
	}
}

// sameEvents compares two lists of events, whose places a transform rounds
// to a pixel either way.
func sameEvents(got, want string) bool {
	g, w := strings.Fields(got), strings.Fields(want)
	if len(g) != len(w) {
		return false
	}
	for i := range g {
		gName, gAt, _ := strings.Cut(g[i], "@")
		wName, wAt, _ := strings.Cut(w[i], "@")
		var gx, gy, wx, wy int
		_, _ = fmt.Sscanf(gAt, "%d,%d", &gx, &gy)
		_, _ = fmt.Sscanf(wAt, "%d,%d", &wx, &wy)
		if gName != wName || max(gx-wx, wx-gx, gy-wy, wy-gy) > 1 {
			return false
		}
	}
	return true
}

// gestures tries each press on sel, whose middle is at mid, and at a point.
func (b *frameBrowser) gestures(sel, id, mid string) {
	b.t.Helper()
	b.do(tap(css(sel)))
	b.lands(fmt.Sprintf("mousedown:%s@%s click:%[1]s@%[2]s", id, mid))
	b.do(doubleTap(css(sel)))
	b.lands(fmt.Sprintf("mousedown:%s@%s click:%[1]s@%[2]s dblclick:%[1]s@%[2]s", id, mid))
	b.do(longPress(css(sel), 60))
	b.lands(fmt.Sprintf("mousedown:%s@%s click:%[1]s@%[2]s", id, mid))
	b.do(tap(cssAt(sel, "10%,25%")))
	b.lands(fmt.Sprintf("mousedown:%s@10,10 click:%[1]s@10,10", id))
}

// actPage has a button in view and one far below.
const actPage = track + goButton + `<div style="height:3000px"></div><button id="low" style="position:absolute;top:2500px;left:20px;width:100px;height:40px;padding:0;border:0">Low</button>`

func TestFrame_Acts(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/act", actPage)
		for _, c := range []struct{ name, page, frame string }{
			{"border and padding", `<div style="height:50px"></div><iframe src="{embed}/act" sandbox="allow-scripts" style="margin-left:70px;border:7px solid;padding:11px 0 0 13px;width:400px;height:300px"></iframe>`, "{embed}/act"},
			{"nested", `<iframe src="{embed}/middle" style="margin:20px;width:600px;height:500px"></iframe>`, "{deep}/act"},
			{"below the fold", `<div style="height:2600px"></div><iframe src="{embed}/act" style="width:400px;height:300px"></iframe><div style="height:900px"></div>`, "{embed}/act"},
			{"scaled and rotated", `<iframe src="{embed}/act" style="margin:150px;border:9px solid;padding:5px;width:400px;height:300px;transform:rotate(30deg) scale(0.8)"></iframe>`, "{embed}/act"},
			{"zoomed", `<style>body { zoom: 1.5 }</style><iframe src="{embed}/act" style="margin:30px 0 0 40px;border:5px solid;padding:7px;width:400px;height:300px"></iframe>`, "{embed}/act"},
			{"zoomed out, below the fold", `<div style="height:2600px"></div><iframe src="{embed}/act" style="zoom:0.5;border:5px solid;padding:7px;width:400px;height:300px"></iframe><div style="height:900px"></div>`, "{embed}/act"},
			{"zoomed and nested", `<style>html { zoom: 1.25 }</style><iframe src="{embed}/middle" style="margin:20px;width:600px;height:400px"></iframe>`, "{deep}/act"},
			{"taller than the tab", `<iframe src="{embed}/act" style="width:400px;height:2800px"></iframe>`, "{embed}/act"},
		} {
			b.at(t, c.name, func(t *testing.T) {
				b.serve("/middle", `<div style="height:700px"></div><iframe src="{deep}/act" style="margin-left:33px;padding:4px;width:400px;height:300px"></iframe>`)
				b.open(c.page)
				b.do(b.byURL(c.frame))
				b.gestures("#go", "go", "50,20")
				b.do(hover(css("#go")))
				b.lands("mousemove:go@50,20", "mousemove")
				b.gestures("#low", "low", "50,20")
				b.do(hover(cssAt("#low", "20%,50%")))
				b.lands("mousemove:low@20,20", "mousemove")
				b.do(longPress(cssAt("#low", "90%,50%"), 60))
				b.lands("mousedown:low@90,20 click:low@90,20")
			})
		}
		b.at(t, "covered for a while", func(t *testing.T) { b.testLeavingOverlay() })
		b.at(t, "larger than its view", func(t *testing.T) { b.testLarge() })
		b.at(t, "larger than its view, scaled", func(t *testing.T) { b.testLargeScaled() })
		b.at(t, "outside the panel it is in", func(t *testing.T) { b.testEscapes() })
		b.at(t, "bare point", func(t *testing.T) {
			b.open(`<button id="top" style="position:absolute;left:0;top:0;width:200px;height:60px" onclick="this.textContent='pressed'">Top</button><iframe src="{embed}/act" style="margin-top:100px"></iframe>`)
			b.do(b.byURL("{embed}/act"))
			b.do(&flow.TapOnPointStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOnPoint}, Point: "20, 20"})
			b.do(tap(flow.Selector{Point: "20, 20"}))
			b.do(toTop())
			if got := b.value(`return document.getElementById('top').textContent`); got != "pressed" {
				t.Errorf("the page's button says %q", got)
			}
		})
		b.at(t, "press on an iframe inside it", func(t *testing.T) {
			b.serve("/captcha", `<style>body { margin: 0 }</style><button style="width:300px;height:150px" onclick="parent.postMessage('pressed', '*')">I am human</button>`)
			b.serve("/login", track+`<div id="around" style="width:300px"><iframe class="captcha" src="{deep}/captcha" style="border:0;display:block"></iframe></div>
				<script>window.presses = 0; onmessage = () => presses++</script>`)
			b.open(`<iframe src="{embed}/login" style="width:500px;height:300px"></iframe>`)
			b.do(b.byURL("{embed}/login"))
			for i, sel := range []string{"iframe.captcha", "#around"} {
				b.do(tap(css(sel)))
				b.eventually(sel+" is pressed", func() bool { return b.value(`return String(presses)`) == fmt.Sprint(i+1) })
			}

			// In closed shadow roots, one in another, as captcha widgets are built.
			b.serve("/widget", track+`<div id="captcha" style="width:300px;height:150px"></div><div id="plain" style="width:300px;height:50px"></div><script>
				window.presses = 0; onmessage = () => presses++;
				const inner = document.createElement('div');
				document.getElementById('captcha').attachShadow({mode: 'closed'}).append(inner);
				inner.attachShadow({mode: 'closed'}).innerHTML = '<iframe src="{deep}/captcha" style="border:0;display:block"></iframe>';
				document.getElementById('plain').attachShadow({mode: 'closed'}).innerHTML = '<b style="display:block;height:50px">Plain</b>';</script>`)
			b.open(`<iframe src="{embed}/widget" style="width:500px;height:300px"></iframe>`)
			b.do(b.byURL("{embed}/widget"))
			b.do(tap(css("#captcha")))
			b.eventually("the widget is pressed", func() bool { return b.value(`return String(presses)`) == "1" })
			// A press in a closed root that holds no document is still checked.
			b.events()
			b.do(tap(css("#plain")))
			b.lands("mousedown:plain@150,25 click:plain@150,25")
			plain, _, err := b.findElement(css("#plain"), false, 5000)
			if err != nil {
				t.Fatal(err)
			}
			none := func(_, _ float64) error { return nil }
			b.failure(b.pressInFrame(plain, nil, "#plain", "", "Tapped", none), "saw no press")

			// The same inside an iframe of the frame's own site.
			b.serve("/holder", track+`<iframe src="/widget" style="border:0;width:400px;height:250px"></iframe>`)
			b.open(`<iframe src="{embed}/holder" style="width:500px;height:300px"></iframe>`)
			b.do(b.byURL("{embed}/holder"))
			b.do(tap(css("#captcha")))
			b.eventually("the widget is pressed", func() bool { return b.value(`return String(frames[0].presses)`) == "1" })
			b.events()
			b.do(tap(css("#plain")))
			b.lands("mousedown:plain@150,25 click:plain@150,25")
		})
		b.at(t, "typing", func(t *testing.T) { b.testTyping() })
		b.at(t, "uploads", func(t *testing.T) { b.testUploads() })
		b.at(t, "drags and scrolls", func(t *testing.T) { b.testDrags() })
		b.at(t, "bounds", func(t *testing.T) { b.testBounds() })
	}, func(t *testing.T, b *frameBrowser) { // as long as all the others
		b.at(t, "press that ends the frame", func(t *testing.T) { b.testPressEnds() })
	})
}

// The steps whose element stays covered, or never comes to rest, which each sit
// out the whole of a wait.
func TestFrame_ActsOnceAWaitIsOver(t *testing.T) {
	quickSteps(t)
	setWait(t, &coverWait, 200*time.Millisecond)
	setWait(t, &restWait, time.Second)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/act", actPage)
		b.at(t, "same-origin iframe inside it", func(t *testing.T) {
			b.serve("/inner", track+goButton)
			b.serve("/outer", track+`<div style="height:1500px"></div><iframe id="inner" src="/inner" style="margin-left:25px;border:6px solid;padding:9px;width:300px;height:200px"></iframe><div style="height:900px"></div>`)
			b.open(`<div style="height:1000px"></div><iframe src="{embed}/outer" style="border:3px solid;width:500px;height:400px"></iframe>`)
			b.do(b.byURL("{embed}/outer"))
			b.gestures("#go", "go", "50,20")

			b.value(`return document.body.insertAdjacentHTML('beforeend', '<div id="sheet" style="position:fixed;inset:0">Sheet</div>'), ''`)
			b.covered("#go", `<div#sheet> "Sheet"`)
			b.value(`return document.getElementById('sheet').remove(), ''`)
			b.value(`return document.getElementById('inner').contentDocument.body.insertAdjacentHTML('beforeend', '<div id="own" style="position:fixed;inset:0">Own</div>'), ''`)
			b.covered("#go", `<div#own> "Own"`)
		})
		b.at(t, "covered", func(t *testing.T) { b.testCovered() })
		b.at(t, "never stops", func(t *testing.T) {
			b.serve("/moving", track+goButton+`<input id="field" style="position:absolute;top:120px"><script>
				setInterval(() => { for (const id of ['go', 'field']) document.getElementById(id).style.left = (Date.now() / 5 % 200) + 'px'; }, 5)</script>`)
			b.open(`<iframe src="{embed}/moving" style="width:500px;height:300px"></iframe>`)
			b.do(b.byURL("{embed}/moving"))
			for _, step := range []flow.Step{tap(css("#go")), hover(css("#go")), typeIn("#field", "x")} {
				start := time.Now()
				var r *core.CommandResult
				if h, ok := step.(*flow.HoverOnStep); ok {
					r = b.HoverOn(h)
				} else {
					r = b.Execute(step)
				}
				t.Logf("%s: %v %s", step.Describe(), time.Since(start), r.Message)
				if took := time.Since(start); took > restWait+2*time.Second {
					t.Errorf("%s took %v", step.Describe(), took)
				}
				b.isAt("{embed}/moving")
			}
		})
	})
}

// covered fails unless every press on sel is refused, naming blocker, and
// sends no event to the frame. Each waits for coverWait.
func (b *frameBrowser) covered(sel, blocker string) {
	b.t.Helper()
	b.events()
	for _, step := range []flow.Step{tap(css(sel)), doubleTap(css(sel)), longPress(css(sel), 50), tap(cssAt(sel, "10%,25%")),
		doubleTap(cssAt(sel, "10%,25%")), longPress(cssAt(sel, "10%,25%"), 50)} {
		b.failure(b.Execute(step), "hit-target", blocker)
	}
	if got := b.events(); got != "" {
		b.t.Errorf("a covered element's document got %q", got)
	}
}

func (b *frameBrowser) testCovered() {
	b.serve("/plain", `<style>body { margin: 0 }</style><label><input id="box" type="checkbox" style="width:40px;height:40px">Box</label><div style="height:2000px"></div><input id="low" type="checkbox">`)
	overlay := `<div id="modal" style="position:fixed;inset:0;background:#0008" onmousedown="window.hits=(window.hits||0)+1">Modal</div>`
	noHits := func() {
		b.t.Helper()
		if got := b.value(`return String(window.hits || 0)`); got != "0" {
			b.t.Errorf("the overlay got %s presses", got)
		}
	}

	b.open(`<iframe src="{embed}/act"></iframe>` + overlay)
	b.do(b.byURL("{embed}/act"))
	b.covered("#go", `<div#modal> "Modal"`)
	b.covered("#low", `<div#modal> "Modal"`)
	b.do(toTop())
	noHits()

	b.serve("/middle", `<iframe src="{deep}/act"></iframe>`+overlay)
	b.open(`<iframe src="{embed}/middle" style="width:500px;height:400px"></iframe>`)
	b.do(b.byURL("{deep}/act"))
	b.covered("#go", `<div#modal> "Modal"`)
	b.do(b.byURL("{embed}/middle"))
	noHits()

	b.serve("/inside", track+goButton+`<div id="lid" style="position:absolute;inset:0">Lid</div>`)
	b.open(`<iframe src="{embed}/inside"></iframe>`)
	b.do(b.byURL("{embed}/inside"))
	b.covered("#go", `<div#lid> "Lid"`)

	// A frame without scripts.
	checked := func(id string) string {
		b.t.Helper()
		return b.value(`return String(document.getElementById('` + id + `').checked)`)
	}
	b.open(`<iframe src="{embed}/plain" sandbox=""></iframe>`)
	b.do(b.byURL("{embed}/plain"))
	for _, id := range []string{"box", "low"} {
		b.do(tap(css("#" + id)))
		b.eventually(id+" is checked", func() bool { return checked(id) == "true" })
	}
	b.open(`<iframe src="{embed}/plain" sandbox=""></iframe>` + overlay)
	b.do(b.byURL("{embed}/plain"))
	b.failure(b.Execute(tap(css("#box"))), "hit-target", `<div#modal> "Modal"`)
	if checked("box") != "false" {
		b.t.Error("the covered box was checked")
	}
}

// testLeavingOverlay: a press waits for an overlay that leaves, in the frame
// or above it, as one on the page does.
func (b *frameBrowser) testLeavingOverlay() {
	const cover = `const lid = document.createElement('div');
		lid.style = 'position:fixed;inset:0;background:#0008';
		document.body.append(lid);
		setTimeout(() => lid.remove(), 700);`
	b.open(`<iframe src="{embed}/act" style="width:400px;height:300px"></iframe>`)
	b.do(b.byURL("{embed}/act"))
	for name, c := range map[string]struct {
		step flow.Step
		want string
	}{
		"tapOn":            {tap(css("#go")), "mousedown:go@50,20 click:go@50,20"},
		"tapOn at a point": {tap(cssAt("#go", "10%,25%")), "mousedown:go@10,10 click:go@10,10"},
		"doubleTapOn":      {doubleTap(css("#go")), "mousedown:go@50,20 click:go@50,20 dblclick:go@50,20"},
		"longPressOn":      {longPress(css("#go"), 60), "mousedown:go@50,20 click:go@50,20"},
	} {
		for where, lay := range map[string]func(){
			"frame": func() { b.value(cover + `return ''`) },
			"page":  func() { b.inPage(`() => { ` + cover + ` }`) },
		} {
			b.t.Logf("%s, covered in the %s", name, where)
			b.events()
			lay()
			start := time.Now()
			b.do(c.step)
			if took := time.Since(start); took < 300*time.Millisecond {
				b.t.Errorf("it took %v, less than the overlay stayed", took)
			}
			b.lands(c.want)
		}
	}

	// The page removes the frame while the press waits.
	for name, step := range map[string]flow.Step{
		"tapOn": tap(css("#go")), "doubleTapOn": doubleTap(css("#go")), "longPressOn": longPress(css("#go"), 60),
	} {
		b.t.Logf("%s, in a frame that goes", name)
		b.open(`<iframe id="embed" src="{embed}/act" style="width:400px;height:300px"></iframe>`)
		b.do(b.byURL("{embed}/act"))
		b.value(strings.Replace(cover, "lid.remove()", "0", 1) + `return ''`)
		b.inPage(`() => { setTimeout(() => document.getElementById('embed').remove(), 700) }`)
		r := b.Execute(step)
		b.failure(r, goneText)
		if !errors.Is(r.Error, core.ErrFrameGone) {
			b.t.Errorf("not ErrFrameGone: %v", r.Error)
		}
	}
}

// testLarge: an element larger than what shows it is pressed at the step's
// point, wherever that was before.
func (b *frameBrowser) testLarge() {
	const tall = `<div id="tall" style="width:300px;height:1500px">Tall</div>`
	b.serve("/tall", track+tall)
	b.serve("/boxed", track+`<div style="height:900px"></div><div style="width:320px;height:200px;overflow:auto">`+tall+`</div><div style="height:900px"></div>`)
	pages := []string{
		`<iframe src="{embed}/tall" style="width:400px;height:500px"></iframe>`,
		`<div style="height:900px"></div><iframe src="{embed}/tall" style="width:400px;height:1600px"></iframe>`,
		`<div style="height:900px"></div><iframe src="{embed}/boxed" style="width:400px;height:500px"></iframe>`,
	}
	for i, css := range []string{ // the body scrolls itself, but in the last, where the window does
		`html{overflow:hidden;height:100%} body{overflow:auto;height:100%}`,
		`html,body{height:100%;overflow:auto}`,
		`html{height:100%;overflow-x:hidden} body{height:100%;overflow-y:auto}`,
		`html,body{height:100%} body{overflow:auto}`,
	} {
		path := fmt.Sprintf("/body%d", i)
		b.serve(path, track+`<style>`+css+`</style>`+tall+`<div style="height:900px"></div>`)
		pages = append(pages, `<iframe src="{embed}`+path+`" style="width:400px;height:500px"></iframe>`)
	}
	for _, page := range pages {
		b.open(page)
		b.do(b.byURL("{embed}/*"))
		for _, c := range []struct{ point, at string }{
			{"", "150,750"}, {"50%, 10%", "150,150"}, {"50%, 90%", "150,1350"}, {"20, 20", "20,20"}, {"100, 100", "100,100"},
		} {
			b.t.Logf("%q in %s", c.point, page)
			b.value(`return document.getElementById('tall').scrollIntoView(), ''`)
			sel := cssAt("#tall", c.point)
			b.events()
			b.do(tap(sel))
			b.lands(fmt.Sprintf("mousedown:tall@%s click:tall@%[1]s", c.at))
			b.do(longPress(sel, 60))
			b.lands(fmt.Sprintf("mousedown:tall@%s click:tall@%[1]s", c.at))
			b.do(hover(sel))
			b.lands("mousemove:tall@"+c.at, "mousemove")
		}
	}
}

// testLargeScaled: as testLarge, where a transform or a zoom changes the size the
// element is drawn at.
func (b *frameBrowser) testLargeScaled() {
	tall := func(w, h int) string {
		return fmt.Sprintf(`<div id="tall" style="width:%dpx;height:%dpx">Tall</div>`, w, h)
	}
	const (
		space = `<div style="height:900px"></div>`
		half  = `<div style="transform:scale(.5);transform-origin:0 0;height:%s">%s</div>`
		box   = `<div style="width:320px;height:200px;overflow:auto">%s</div>`
		plain = `<iframe src="{embed}/scaled" style="width:400px;height:500px"></iframe>`
	)
	for _, c := range []struct{ name, body, page string }{
		{"in full view", fmt.Sprintf(half, "1000px", tall(600, 800)) + space, plain},
		{"scaled", fmt.Sprintf(half, "auto", tall(600, 3000)) + space, plain},
		{"itself scaled", strings.Replace(tall(600, 3000), "style=\"", "style=\"transform:scale(.5);transform-origin:0 0;", 1) + space, plain},
		{"scaled in a box", space + fmt.Sprintf(box, fmt.Sprintf(half, "auto", tall(600, 3000))) + space, plain},
		{"a box that is scaled", space + fmt.Sprintf(half, "auto", fmt.Sprintf(box, tall(300, 1500))) + space, plain},
		{"zoomed", `<style>html { zoom: 1.25 }</style>` + space + tall(200, 1200) + space, plain},
		{"zoomed out", `<style>body { zoom: .8 }</style>` + space + tall(300, 1500) + space, plain},
		{"zoomed in a box", space + fmt.Sprintf(box, `<div style="zoom:2">`+tall(140, 600)+`</div>`) + space, plain},
		{"in a zoomed frame", space + fmt.Sprintf(box, tall(300, 1500)) + space, strings.Replace(plain, "style=\"", "style=\"zoom:1.5;", 1)},
		{"in a zoomed iframe inside it", `<iframe src="/scaled-in" style="zoom:1.5;width:240px;height:300px;border:0"></iframe>` + space, plain},
	} {
		b.serve("/scaled", track+c.body)
		b.serve("/scaled-in", track+space+tall(200, 1200)+space)
		b.open(`<style>body { margin: 0 }</style>` + c.page)
		b.do(b.byURL("{embed}/scaled"))
		for _, point := range []string{"", "50%, 10%", "50%, 90%"} {
			for _, step := range []flow.Step{tap(cssAt("#tall", point)), hover(cssAt("#tall", point))} {
				b.value(`return document.scrollingElement.scrollTo(0, 0), ''`)
				b.events()
				b.do(step)
				kind := map[bool]string{true: "mousemove", false: "mousedown"}[step.Type() == flow.StepHoverOn]
				var at string
				b.eventually(c.name+": the "+kind, func() bool {
					at = b.events(kind)
					return at != ""
				})
				at = at[strings.LastIndex(at, " ")+1:]
				var x, y, w, h float64
				if _, err := fmt.Sscanf(at, kind+":tall@%f,%f", &x, &y); err != nil {
					b.t.Errorf("%s, %s at %q landed on %s", c.name, step.Type(), point, at)
					continue
				}
				elem, _, err := b.findElement(css("#tall"), false, 5000)
				if err != nil {
					b.t.Fatal(err)
				}
				size := elem.MustEval(`() => [this.offsetWidth * this.currentCSSZoom, this.offsetHeight * this.currentCSSZoom]`) // as offsetX and offsetY are
				w, h = size.Get("0").Num(), size.Get("1").Num()
				want := map[string]float64{"": .5, "50%, 10%": .1, "50%, 90%": .9}[point]
				if math.Abs(x/w-.5) > .02 || math.Abs(y/h-want) > .02 {
					b.t.Errorf("%s, %s at %q landed on %s of %v by %v", c.name, step.Type(), point, at, w, h)
				}
			}
		}
	}
}

// testEscapes: a panel scrolls for the elements it clips and for no other,
// whatever their place in the document.
func (b *frameBrowser) testEscapes() {
	const (
		fixed    = "position:fixed;left:50px;top:300px"
		absolute = "position:absolute;left:50px;top:300px"
		tag      = `<button id="go" style="width:100px;height:40px;padding:0;border:0;%s"%s>Go</button>`
		panel    = `<style>%s</style><div id="panel" style="height:120px;width:300px;overflow:auto;%s"><div style="%s">%s</div><div style="height:2000px">Rows</div></div>`
	)
	page := func(css, panelCSS, wrapCSS, button string) string {
		return fmt.Sprintf(panel, css, panelCSS, wrapCSS, button)
	}
	for _, c := range []struct {
		name, body string
		scrolls    bool
	}{
		{"fixed", page("", "", "", fmt.Sprintf(tag, fixed, "")), false},
		{"absolute", page("", "", "", fmt.Sprintf(tag, absolute, "")), false},
		{"fixed in a positioned panel", page("", "position:relative", "", fmt.Sprintf(tag, fixed, "")), false},
		{"in a fixed box", page("", "", fixed, fmt.Sprintf(tag, "position:static", "")), false},
		{"in the top layer", page("", "transform:scale(1)", "", fmt.Sprintf(tag, "inset:auto;margin:0;"+fixed, " popover")+`<script>document.getElementById('go').showPopover()</script>`), false},
		{"fixed, in a body without height that scrolls", page("html{overflow:hidden} body{overflow:auto;height:0}", "", "", fmt.Sprintf(tag, fixed, "")), false},
		{"absolute in a positioned panel", page("", "position:relative", "", fmt.Sprintf(tag, absolute, "")), true},
		{"fixed in a transformed panel", page("", "transform:scale(1)", "", fmt.Sprintf(tag, fixed, "")), true},
		{"fixed in a panel with paint containment", page("", "contain:paint", "", fmt.Sprintf(tag, fixed, "")), true},
		{"fixed in a panel about to transform", page("", "will-change:transform", "", fmt.Sprintf(tag, fixed, "")), true},
		{"slotted into a panel, inside the window", `<div id="shell"><div style="height:400px"></div>` + fmt.Sprintf(tag, "position:static", "") + `<div style="height:1500px">Rows</div></div>
			<footer style="position:fixed;bottom:0;height:50px;width:100%;background:#fc0">Footer</footer>
			<script>
				const root = document.getElementById('shell').attachShadow({mode: 'open'});
				root.innerHTML = '<div style="position:absolute;top:50px;bottom:50px;width:100%;overflow:auto"><slot></slot></div>';
				root.firstChild.onscroll = () => scrolls++; // which no listener outside hears
			</script>`, true},
		{"in the panel's flow", page("", "", "padding-top:300px", fmt.Sprintf(tag, "position:static", "")), true},
	} {
		b.t.Log(c.name)
		b.serve("/panel", track+c.body+`<script>window.scrolls = 0; addEventListener('scroll', () => scrolls++, true)</script>`)
		b.open(`<iframe src="{embed}/panel" style="width:400px;height:500px"></iframe>`)
		b.do(b.byURL("{embed}/panel"))
		b.do(tap(css("#go")))
		b.lands("mousedown:go@50,20 click:go@50,20")
		if got := b.value(`return String(scrolls > 0)`); got != fmt.Sprint(c.scrolls) {
			b.t.Errorf("%s: something scrolled: %s, want %v", c.name, got, c.scrolls)
		}
	}
}

func (b *frameBrowser) testPressEnds() {
	b.serve("/ends", track+goButton+`<script>
		const go = document.getElementById('go'), how = new URLSearchParams(location.search);
		go.addEventListener(how.get('on'), () => {
			const goes = { top, parent }[how.get('in')] || window;
			if (how.get('to')) goes.location.href = how.get('to'); else parent.postMessage(how.get('after'), '*');
		});</script>`)
	page := func(query string) {
		b.t.Helper()
		b.open(`<iframe id="embed" src="{embed}/ends?` + query + `"></iframe><script>addEventListener('message', (e) => {
			const end = () => document.getElementById('embed').remove();
			if (e.data === '0') end(); else setTimeout(end, Number(e.data));
		})</script>`)
		b.do(b.byURL("{embed}/ends*"))
	}
	presses := map[string]func() flow.Step{
		"tapOn":       func() flow.Step { return tap(css("#go")) },
		"doubleTapOn": func() flow.Step { return doubleTap(css("#go")) },
		"longPressOn": func() flow.Step { return longPress(css("#go"), 300) },
		"swipe": func() flow.Step {
			sel := css("#go")
			return &flow.SwipeStep{BaseStep: flow.BaseStep{StepType: flow.StepSwipe, TimeoutMs: 10000}, Direction: "RIGHT", Selector: &sel}
		},
		"dragAndDrop": func() flow.Step {
			return &flow.DragAndDropStep{BaseStep: flow.BaseStep{StepType: flow.StepDragAndDrop, TimeoutMs: 10000}, From: css("#go"), To: css("#go")}
		},
	}
	for name, press := range presses {
		for _, q := range []string{"on=click&after=0", "on=click&after=50", "on=mousedown&after=0", "on=mousedown&after=20"} {
			if name == "swipe" || name == "dragAndDrop" {
				q = strings.Replace(q, "click", "mouseup", 1)
			}
			page(q)
			start := time.Now()
			b.do(press())
			if took := time.Since(start); took > 6*time.Second {
				b.t.Errorf("%s, %s took %s", name, q, took)
			}
			b.inPage(`() => new Promise((r) => { const t = setInterval(() => { if (!document.getElementById('embed')) { clearInterval(t); r(); } }, 10); })`)
			b.failure(b.script(`return 1`), goneText)
			b.do(toTop())
		}
	}

	b.serve("/after", `<p>Arrived</p>`)
	for name, press := range presses {
		ends := []string{"mousedown", "mouseup", "click"}
		if name == "swipe" || name == "dragAndDrop" {
			ends = ends[:2]
		}
		for _, on := range ends {
			for _, to := range []string{"{deep}/after", "{embed}/after"} {
				page("on=" + on + "&to=" + b.url(to))
				start := time.Now()
				b.do(press())
				if took := time.Since(start); took > 8*time.Second {
					b.t.Errorf("%s that navigates to %s on %s took %s", name, to, on, took)
				}
				b.do(assertVisible(flow.Selector{Text: "Arrived"}, 10000))
			}
		}
	}

	// The press sends the tab to another page, as a payment frame does, or the
	// frame around the selected one, whose process the selected one shares.
	b.serve("/around", `<script>document.write('<iframe src="/ends' + location.search.replace(/&/g, '&amp;') + '"></iframe>')</script>`)
	for name, press := range presses {
		ends := []string{"mousedown", "click"}
		if name == "swipe" || name == "dragAndDrop" {
			ends[1] = "mouseup"
		}
		for _, on := range ends {
			for _, in := range []string{"top", "parent"} {
				for _, to := range []string{"{deep}/after", "{embed}/after"} {
					query := "on=" + on + "&in=" + in + "&to=" + b.url(to)
					if in == "top" {
						page(query)
					} else {
						b.open(`<iframe src="{embed}/around?` + query + `"></iframe>`)
						b.do(b.byURL("{embed}/ends*"))
					}
					start := time.Now()
					r := b.Execute(press())
					if took := time.Since(start); !r.Success || took > 8*time.Second {
						b.t.Errorf("%s that sends the %s to %s on %s took %s: %v", name, in, to, on, took, r.Error)
					}
					b.eventually("the frame is gone", func() bool {
						r := b.script(`return 1`)
						return !r.Success && errors.Is(r.Error, core.ErrFrameGone)
					})
					b.do(toTop())
					if in == "parent" {
						b.do(b.byURL(to))
					}
					b.do(assertVisible(flow.Selector{Text: "Arrived"}, 10000))
				}
			}
		}
	}

	// The page removes the frame as the mouse first moves over the element.
	// The step may have worked by then, and never hangs.
	presses["hoverOn"] = func() flow.Step { return hover(css("#go")) }
	for name, press := range presses {
		for _, after := range []int{0, 1, 2, 3, 20} {
			page(fmt.Sprintf("on=mousemove&after=%d", after))
			start := time.Now()
			var r *core.CommandResult
			if h, ok := press().(*flow.HoverOnStep); ok {
				r = b.HoverOn(h)
			} else {
				r = b.Execute(press())
			}
			if took := time.Since(start); took > 8*time.Second {
				b.t.Errorf("%s of a frame removed after %d ms took %s", name, after, took)
			}
			if !r.Success {
				b.failure(r, goneText)
			}
			b.do(toTop())
		}
	}

	// The frame goes just as the press is sent, which then never gets there.
	delete(presses, "hoverOn")
	for name, press := range presses {
		for how, js := range map[string]string{
			"removed":   `document.getElementById('embed').remove()`,
			"navigated": `new Promise((r) => { const f = document.getElementById('embed'); f.onload = r; f.src = '` + b.url("{embed}/after") + `' })`,
		} {
			page("on=none&after=0")
			r := b.runAtPress(press(), js)
			if r.Success {
				b.t.Errorf("%s of a frame that was %s before the press succeeded: %s", name, how, r.Message)
			}
			b.do(toTop())
		}
	}

	// So does one to a document inside the frame, and one to a Flutter view.
	b.serve("/inner", track+goButton)
	b.serve("/lost-inner", `<iframe src="/inner" style="border:0"></iframe>`)
	b.serve("/lost-flutter", track+strings.NewReplacer("<button", "<flutter-view", "button>", "flutter-view>").Replace(goButton))
	for _, at := range []string{"/lost-inner", "/lost-flutter"} {
		for _, name := range []string{"swipe", "dragAndDrop"} {
			b.open(`<iframe id="embed" src="{embed}` + at + `" style="width:400px;height:300px"></iframe>`)
			b.do(b.byURL("{embed}" + at))
			if r := b.runAtPress(presses[name](), `document.getElementById('embed').remove()`); r.Success {
				b.t.Errorf("%s in %s of a frame that was removed before the press succeeded", name, at)
			}
			b.do(toTop())
		}
	}

	// A document inside the frame that is replaced as the drag looks for it, or as
	// the press is sent, fails no drag: the frame stays. Chrome may answer the watch
	// for the press with an error then, here always and once the press is sent.
	b.serve("/reloads", `<iframe id="in" src="/inner" style="border:0"></iframe><script>addEventListener('message', () => {
		const f = document.getElementById('in'); f.onload = () => parent.postMessage(1, '*'); f.src = '/inner?again' })</script>`)
	// It answers once the document is replaced and held has passed.
	reload := func(held time.Duration) string {
		return fmt.Sprintf(`new Promise((r) => { onmessage = () => setTimeout(r, %d); document.getElementById('embed').contentWindow.postMessage(1, '*') })`, held.Milliseconds())
	}
	pressed := func(call cdpCall) bool { return strings.Contains(call.params, `"mousePressed"`) }
	look := func(call cdpCall) bool { return strings.Contains(call.params, "armHitTarget") }
	refused, refusals := make(chan error), 0
	b.calls.set(func() {
		b.calls.early = func(call cdpCall) <-chan error {
			if strings.Contains(call.params, "this.asked = true") {
				return refused
			}
			return nil
		}
		b.calls.after = func(call cdpCall) {
			if pressed(call) {
				select {
				case refused <- &cdp.Error{Code: -32000, Message: "Inspected target navigated or closed"}:
					refusals++
				case <-time.After(time.Second):
				}
			}
		}
	})
	for _, name := range []string{"swipe", "dragAndDrop"} {
		for when, c := range map[string]struct {
			at   func(cdpCall) bool
			held time.Duration
		}{
			"the press": {at: pressed},
			"the look":  {at: look},
			// A look that takes longer than the looks have is not the only one.
			"a slow look": {at: look, held: 2 * answerWait},
		} {
			b.open(`<iframe id="embed" src="{embed}/reloads" style="width:400px;height:300px"></iframe>`)
			b.do(b.byURL("{embed}/reloads"))
			if r := b.runAt(presses[name](), reload(c.held), c.at); !r.Success {
				b.t.Errorf("%s in a document replaced at %s: %v", name, when, r.Error)
			}
			b.do(toTop())
		}
	}
	b.calls.set(func() { b.calls.early, b.calls.after = nil, nil })
	if refusals == 0 {
		b.t.Error("no watch for a press was refused")
	}

	// A drag whose press the frame's own document does not get, or not first, and
	// that works, and ends the frame as it does.
	const ends = `addEventListener('message', () => { location.href = '/after' });`
	b.serve("/slider", `<style>body { margin: 0 }</style><div style="height:300px">Slide</div><script>addEventListener('mouseup', () => parent.postMessage(1, '*'))</script>`)
	inner := `<iframe src="%s" style="border:0;width:200px;height:100px"></iframe>`
	shadow := func(mode string) string {
		return track + `<div id="go" style="width:200px;height:100px"></div><script>document.getElementById('go').attachShadow({mode: '` + mode + `'}).innerHTML = '` + fmt.Sprintf(inner, "{deep}/slider") + `';` + ends + `</script>`
	}
	const layer = `<div onmouseup="document.getElementById('embed').remove()" style="position:fixed;inset:0;z-index:1"></div>`
	for _, c := range []struct{ name, body, over string }{
		{"in an open shadow root", shadow("open"), ""},
		{"in a closed shadow root", shadow("closed"), ""},
		{"in a frame of its own site", track + `<div id="go">` + fmt.Sprintf(inner, "/slider") + `</div><script>` + ends + `</script>`, ""},
		{"on a slider that the mouse brings", track + goButton + `<div id="over" hidden style="position:fixed;inset:0">` + fmt.Sprintf(inner, "{deep}/slider") + `</div>
			<script>addEventListener('mousemove', () => { document.getElementById('over').hidden = false });` + ends + `</script>`, ""},
		{"under a layer of the page", track + goButton, layer},
		{"with a drag polyfill", track + goButton + `<script>addEventListener('mousemove', (e) => {
			for (const type of ['pointerdown', 'mousedown']) e.target.dispatchEvent(new Event(type, { bubbles: true }));
		}); addEventListener('mouseup', () => { location.href = '/after' })</script>`, ""},
	} {
		b.serve("/drags", c.body)
		names := []string{"swipe", "dragAndDrop"}
		if strings.Contains(c.name, "polyfill") {
			names = append(names, "tapOn") // which listens from before the mouse moves
		}
		for _, name := range names {
			b.open(`<iframe id="embed" src="{embed}/drags" style="width:400px;height:300px"></iframe>` + c.over)
			b.do(b.byURL("{embed}/drags"))
			if r := b.Execute(presses[name]()); !r.Success {
				b.t.Errorf("%s %s: %v", name, c.name, r.Error)
			}
			b.eventually(name+" "+c.name+" ends the frame", func() bool { return !b.script(`return document.getElementById('go').id`).Success })
			b.do(toTop())
		}
	}

	// A press that lands on something else, in a frame that stays.
	b.serve("/slips", track+goButton+`<script>
		addEventListener('mousemove', () => { document.getElementById('go').style.top = '100px'; });</script>`)
	b.open(`<iframe src="{embed}/slips" style="width:400px;height:300px"></iframe>`)
	b.do(b.byURL("{embed}/slips"))
	b.failure(b.Execute(tap(css("#go"))), "did not reach")
}

// runAtPress runs step, and js in the page once the step sends its press,
// just before that goes on to Chrome.
func (b *frameBrowser) runAtPress(step flow.Step, js string) *core.CommandResult {
	b.t.Helper()
	return b.runAt(step, js, func(call cdpCall) bool { return strings.Contains(call.params, `"mousePressed"`) })
}

// runAt runs step, and js in the page just before the step's first call that at
// picks goes on to Chrome.
func (b *frameBrowser) runAt(step flow.Step, js string, at func(cdpCall) bool) *core.CommandResult {
	b.t.Helper()
	eval := proto.RuntimeEvaluate{Expression: js, AwaitPromise: true}
	top, ran := string(b.page.SessionID), false
	b.calls.set(func() {
		b.calls.fail = func(call cdpCall) error {
			if ran || !at(call) {
				return nil
			}
			ran = true
			_, err := b.calls.Browser.Call(b.page.GetContext(), top, eval.ProtoReq(), eval)
			return err
		}
	})
	r := b.Execute(step)
	b.calls.set(func() { b.calls.fail = nil })
	if !ran {
		b.t.Fatalf("%s made no such call", step.Type())
	}
	return r
}

func typeIn(sel, text string) *flow.InputTextStep {
	s := &flow.InputTextStep{BaseStep: flow.BaseStep{StepType: flow.StepInputText, TimeoutMs: 10000}, Text: text}
	if sel != "" {
		s.Selector = css(sel)
	}
	return s
}

func (b *frameBrowser) testTyping() {
	b.serve("/form", `<div style="height:1500px"></div><form onsubmit="window.sent=true;return false"><input id="field"></form><input id="fixed" readonly value="kept">
		<script>window.changes = 0; document.getElementById('field').addEventListener('change', () => changes++)</script>`)
	b.open(`<input id="field" value="page"><iframe src="{embed}/form" sandbox="allow-scripts allow-forms"></iframe>`)
	b.do(b.byURL("{embed}/form"))
	holds := func(want string) {
		b.t.Helper()
		if got := b.value(`return document.getElementById('field').value`); got != want {
			b.t.Fatalf("the field holds %q, want %q", got, want)
		}
	}
	b.do(typeIn("#field", "Abc é 👍🏽"))
	holds("Abc é 👍🏽")
	if b.value(`return String(changes > 0)`) != "true" {
		b.t.Error("no change event")
	}
	b.do(typeIn("", " más"))
	holds("Abc é 👍🏽 más")
	b.do(&flow.EraseTextStep{BaseStep: flow.BaseStep{StepType: flow.StepEraseText}, Characters: 20})
	holds("")
	b.do(&flow.PressKeyStep{BaseStep: flow.BaseStep{StepType: flow.StepPressKey}, Key: "Enter"})
	b.eventually("Enter sends the form", func() bool { return b.value(`return String(window.sent)`) == "true" })
	b.failure(b.Execute(typeIn("#fixed", "x")), "read-only")
	b.do(toTop())
	holds("page")

	b.serve("/guarded", `<input id="now" readonly onfocus="this.removeAttribute('readonly')"><input id="soon" readonly onfocus="setTimeout(() => this.removeAttribute('readonly'), 200)">`)
	b.open(`<iframe src="{embed}/guarded"></iframe>`)
	b.do(b.byURL("{embed}/guarded"))
	for _, id := range []string{"now", "soon"} {
		b.do(typeIn("#"+id, "x"))
		if got := b.value(`return document.getElementById('` + id + `').value`); got != "x" {
			b.t.Errorf("%s holds %q", id, got)
		}
	}

	b.handle("/editor", func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, `<body id="body" contenteditable></body>`) })
	b.serve("/text", `<p id="p">text</p>`)
	b.open(`<iframe src="{embed}/editor"></iframe><iframe src="{embed}/text"></iframe>`)
	b.do(b.byURL("{embed}/editor"))
	b.do(typeIn("#body", "Dear all"))
	if got := b.value(`return document.body.textContent`); got != "Dear all" {
		b.t.Errorf("the editor holds %q", got)
	}
	b.do(b.byURL("{embed}/text"))
	b.failure(b.Execute(typeIn("#p", "x")), "cannot be focused")

	b.serve("/after", `<p>Arrived</p>`)
	b.serve("/code", `<input id="code" oninput="if (this.value.length === 6) { const to = location.hash.slice(1); if (to) location.href = to; else parent.postMessage('done', '*') }">`)
	for _, to := range []string{"", "{embed}/after", "{deep}/after"} {
		for range 5 {
			b.open(`<iframe id="embed" src="{embed}/code#` + to + `"></iframe><script>onmessage = () => document.getElementById('embed').remove()</script>`)
			b.do(b.byURL("{embed}/code*"))
			b.do(typeIn("#code", "123456"))
		}
	}

	// The field's focus ends the document: the text was typed, or the step fails.
	b.serve("/leaves", `<input id="field" oninput="if (event.isTrusted) parent.postMessage('typed', '*')" onfocus="setTimeout(() => { location.href = '/after' }, Number(location.search.slice(1)))">`)
	for after := range 13 {
		b.open(fmt.Sprintf(`<iframe src="{embed}/leaves?%d"></iframe><script>window.typed = false; onmessage = () => { typed = true }</script>`, after))
		b.do(b.byURL("{embed}/leaves*"))
		r := b.Execute(typeIn("#field", "x"))
		b.do(toTop())
		time.Sleep(20 * time.Millisecond) // for the message
		if typed := b.value(`return String(typed)`) == "true"; r.Success && !typed {
			b.t.Errorf("a document that ended %d ms after the focus got no text, and the step succeeded", after)
		}
	}
}

func upload(sel, path string) *flow.UploadFileStep {
	s := &flow.UploadFileStep{BaseStep: flow.BaseStep{StepType: flow.StepUploadFile, TimeoutMs: 10000}, Path: path}
	if sel != "" {
		s.Selector = css(sel)
	}
	return s
}

func (b *frameBrowser) testUploads() {
	form := `<input id="file" type="file" style="display:none"><button id="choose" onclick="document.getElementById('file').click()">Choose</button>
		<script>function names() { return Array.from(document.getElementById('file').files, (f) => f.name).join() }</script>`
	b.serve("/upload", form)
	b.serve("/again", form)
	dir := b.t.TempDir()
	file := func(name string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(name), 0o600); err != nil {
			b.t.Fatal(err)
		}
		return path
	}
	both := func(prefix string) {
		b.t.Helper()
		b.do(upload("#choose", file(prefix+"-control.txt")))
		if got := b.value(`return names()`); got != prefix+"-control.txt" {
			b.t.Fatalf("the input holds %q", got)
		}
		b.do(tap(css("#choose")))
		b.do(upload("", file(prefix+"-open.txt")))
		if got := b.value(`return names()`); got != prefix+"-open.txt" {
			b.t.Fatalf("the input holds %q", got)
		}
	}
	b.open(`<iframe id="embed" src="{embed}/upload"></iframe>`)
	b.do(b.byURL("{embed}/upload"))
	both("first")
	b.value(`return location.href = '` + b.url("{deep}/again") + `', ''`)
	b.eventually("the frame is on its new site", func() bool {
		r := b.script(`return document.readyState + location.pathname`)
		return r.Success && r.Data == "complete/again"
	})
	both("second")

	// A chooser of the page, which a tap at a point opens with the frame selected.
	b.open(`<style>body { margin: 0 }</style><button style="display:block;width:200px;height:60px" onclick="document.getElementById('mine').click()">Upload</button>
		<input id="mine" type="file" style="display:none"><iframe src="{embed}/upload"></iframe>`)
	b.do(b.byURL("{embed}/upload"))
	b.do(tap(flow.Selector{Point: "20, 20"}))
	b.do(upload("", file("page.txt")))
	if got := b.value(`return names()`); got != "" {
		b.t.Errorf("the frame's input holds %q", got)
	}
	b.do(toTop())
	if got := b.value(`return Array.from(document.getElementById('mine').files, (f) => f.name).join()`); got != "page.txt" {
		b.t.Errorf("the page's input holds %q", got)
	}

	// The frame moves to another site while the step waits for the control.
	b.serve("/start", `<script>onmessage = () => setTimeout(() => { location.href = '{embed}/upload' }, 500)</script>`)
	b.open(`<iframe id="embed" src="/start"></iframe>`)
	b.do(b.byURL("{top}/start"))
	b.inPage(`() => document.getElementById('embed').contentWindow.postMessage(1, '*')`)
	b.do(upload("#choose", file("moved.txt")))
	if got := b.value(`return names()`); got != "moved.txt" {
		b.t.Errorf("after the move the input holds %q", got)
	}
	b.do(toTop())
	if len(b.frameSessions) != 0 || len(b.choosers.pages) != 1 {
		b.t.Errorf("%d frame sessions and the choosers of %d sessions are left", len(b.frameSessions), len(b.choosers.pages))
	}
}

func (b *frameBrowser) testDrags() {
	step := func(kind flow.StepType) flow.BaseStep { return flow.BaseStep{StepType: kind, TimeoutMs: 10000} }
	// A drag selects the text it passes, and Chrome on Linux makes a press on
	// selected text a drag of that text, whose release no page sees.
	track := track + `<style>body { user-select: none }</style>`
	b.serve("/drag", track+`<div id="from" style="position:absolute;top:900px;left:20px;width:60px;height:60px">From</div>
		<div id="to" style="position:absolute;top:1040px;left:200px;width:60px;height:60px">To</div><div style="height:4000px"></div>
		<script>addEventListener('wheel', () => setTimeout(() => document.getElementById('late') || document.body.insertAdjacentHTML('beforeend',
			'<p id="late" style="position:absolute;top:3000px">Late</p>'), 100))</script>`)
	host := func(site string) string {
		return `<div style="height:900px"></div><iframe src="` + site + `/drag" style="width:400px;height:300px"></iframe><div style="height:900px"></div>`
	}
	for _, site := range []string{"{top}", "{embed}"} {
		fresh := func() {
			b.t.Helper()
			b.open(host(site))
			b.do(b.byURL(site + "/drag"))
		}
		y := func() string { b.t.Helper(); return b.value(`return String(Math.round(scrollY))`) }

		fresh()
		b.do(&flow.DragAndDropStep{BaseStep: step(flow.StepDragAndDrop), From: css("#from"), To: css("#to"), HoldDuration: 50, Duration: 100})
		if got := b.events("mousedown", "mouseup"); got != "mousedown:from@30,30 mouseup:to@30,30" {
			b.t.Errorf("%s: the drag gave %q", site, got)
		}
		to := css("#to")
		b.do(&flow.SwipeStep{BaseStep: step(flow.StepSwipe), Direction: "RIGHT", Selector: &to})
		if got := b.events("mousedown", "mouseup"); got != "mousedown:to@6,30 mouseup:to@54,30" {
			b.t.Errorf("%s: the swipe on an element gave %q", site, got)
		}

		fresh()
		b.do(&flow.SwipeStep{BaseStep: step(flow.StepSwipe), Direction: "UP"})
		if got := b.events("mousedown", "mouseup"); strings.Count(got, "@200,") != 2 {
			b.t.Errorf("%s: the swipe gave %q", site, got)
		}

		fresh()
		b.do(toTop())
		b.inPage(`() => document.querySelector('iframe').scrollIntoView({block: 'nearest'})`)
		before := y()
		b.do(b.byURL(site + "/drag"))
		b.do(&flow.ScrollStep{BaseStep: step(flow.StepScroll)})
		b.eventually("the frame scrolled", func() bool { return y() == "300" })
		b.do(toTop())
		if got := y(); got != before {
			b.t.Errorf("%s: the page scrolled from %s to %s", site, before, got)
		}

		inView := func(sel string) {
			b.t.Helper()
			if got := b.value(`const r = document.querySelector('` + sel + `').getBoundingClientRect();
				return String(scrollY > 0 && r.top >= -1 && r.bottom <= innerHeight + 1)`); got != "true" {
				b.t.Errorf("%s: %s is not in the frame's view", site, sel)
			}
			elem, _, err := b.findElement(css(sel), false, 5000)
			if err != nil {
				b.t.Fatal(err)
			}
			box, err := b.pageBox(elem)
			w, h := b.pointView()
			if err != nil || !core.MeetsVisibility(box.bounds(), w, h, 100) {
				b.t.Errorf("%s: %s is at %+v on the page (%v)", site, sel, box, err)
			}
		}
		for _, sel := range []string{"#to", "#late"} {
			fresh()
			r := b.do(&flow.ScrollUntilVisibleStep{BaseStep: step(flow.StepScrollUntilVisible), Element: css(sel)})
			if strings.Contains(r.Message, "after 0 ") {
				b.t.Errorf("%s: %s", sel, r.Message)
			}
			inView(sel)
		}
	}

	// The first match is hidden, and a scroll adds the one that is meant.
	for _, hide := range []string{"display:none", "visibility:hidden"} {
		b.serve("/rows", `<div class="row last" style="`+hide+`">Template</div><div style="height:4000px"></div><script>
			addEventListener('scroll', () => document.getElementById('added') || document.body.insertAdjacentHTML('beforeend',
				'<div id="added" class="row last" style="position:absolute;top:1500px">Last</div>'))</script>`)
		b.open(`<iframe src="{embed}/rows" style="width:400px;height:300px"></iframe>`)
		b.do(b.byURL("{embed}/rows"))
		b.do(&flow.ScrollUntilVisibleStep{BaseStep: step(flow.StepScrollUntilVisible), Element: css(".row.last")})
		if got := b.value(`return String(document.getElementById('added').getBoundingClientRect().top < innerHeight)`); got != "true" {
			b.t.Errorf("%s: the row that was added is not in view", hide)
		}
	}

	b.open(`<iframe src="{embed}/drag" style="width:400px;height:4000px"></iframe>`)
	b.do(b.byURL("{embed}/drag"))
	b.do(&flow.ScrollUntilVisibleStep{BaseStep: step(flow.StepScrollUntilVisible), Element: css("#to"), CenterElement: true})
	elem, _, err := b.findElement(css("#to"), false, 5000)
	if err != nil {
		b.t.Fatal(err)
	}
	w, h := b.pointView()
	if box, err := b.pageBox(elem); err != nil || !core.MeetsVisibility(box.bounds(), w, h, 100) {
		b.t.Errorf("in a tall frame the element is at %+v (%v)", box, err)
	}

	// Ends that fit in the frame together only at one place, and that never do.
	b.serve("/apart", track+`<div id="from" style="position:absolute;top:900px;left:20px;width:60px;height:40px">From</div>
		<div id="to" style="position:absolute;top:1130px;left:200px;width:60px;height:40px">To</div>
		<div id="far" style="position:absolute;top:2000px;left:200px;width:60px;height:40px">Far</div><div style="height:4000px"></div>`)
	b.open(`<iframe src="{embed}/apart" style="width:400px;height:300px"></iframe>`)
	b.do(b.byURL("{embed}/apart"))
	drag := func(from, to string) flow.Step {
		return &flow.DragAndDropStep{BaseStep: step(flow.StepDragAndDrop), From: css(from), To: css(to)}
	}
	for _, ends := range [][2]string{{"from", "to"}, {"to", "from"}} {
		b.do(drag("#"+ends[0], "#"+ends[1]))
		if got, want := b.events("mousedown", "mouseup"), fmt.Sprintf("mousedown:%s@30,20 mouseup:%s@30,20", ends[0], ends[1]); !sameEvents(got, want) {
			b.t.Errorf("the drag gave %q, want %q", got, want)
		}
	}
	b.failure(b.Execute(drag("#from", "#far")), "#far", "out of view while", "#from")
	if got := b.events("mousedown", "mouseup"); got != "" {
		b.t.Errorf("a drag that cannot be made gave %q", got)
	}
	b.serve("/zooms", track+`<iframe src="/apart" style="zoom:1.5;display:block;border:0;width:300px;height:300px"></iframe>`)
	b.open(`<iframe src="{embed}/zooms" style="width:600px;height:600px"></iframe>`)
	b.do(b.byURL("{embed}/zooms"))
	b.do(drag("#from", "#to"))
	if got, want := b.events("mousedown", "mouseup"), "mousedown:from@30,20 mouseup:to@30,20"; !sameEvents(got, want) {
		b.t.Errorf("in a zoomed iframe inside the frame the drag gave %q, want %q", got, want)
	}

	// A list taller than its frame.
	b.serve("/list", track+`<div id="list" style="width:300px;height:2000px">List</div>`)
	b.open(`<iframe src="{embed}/list" style="width:400px;height:300px"></iframe>`)
	b.do(b.byURL("{embed}/list"))
	list := css("#list")
	b.do(&flow.SwipeStep{BaseStep: step(flow.StepSwipe), Direction: "UP", Selector: &list})
	if got := b.events("mousedown", "mouseup"); strings.Count(got, ":list@150,") != 2 {
		b.t.Errorf("the swipe on a list taller than its frame gave %q", got)
	}

	b.serve("/wide", `<div id="huge" style="height:900px">Huge</div>`)
	b.open(`<iframe src="{embed}/wide" style="height:200px"></iframe>`)
	b.do(b.byURL("{embed}/wide"))
	b.failure(b.Execute(&flow.ScrollUntilVisibleStep{BaseStep: step(flow.StepScrollUntilVisible), Element: css("#huge")}), "never sufficiently visible")
	b.failure(b.Execute(&flow.ScrollUntilVisibleStep{BaseStep: step(flow.StepScrollUntilVisible), Element: css("#none")}), "not visible after")
}

func (b *frameBrowser) testBounds() {
	b.serve("/clock", `<style>body { margin: 0 }</style><div style="height:120px">Still</div><div id="clock" style="width:90.5px;height:30px;margin-left:15px;background:#c00;color:#fff">10:30</div>`)
	b.open(`<div style="height:1200px">Page</div><iframe src="{embed}/clock" style="margin-left:40px;border:5px solid;padding:3px;width:300px;height:200px"></iframe><div style="height:700px"></div>`)
	b.do(b.byURL("{embed}/clock"))
	before := b.capture(css("#clock"))
	b.value(`return document.getElementById('clock').textContent = '11:59'`)
	after := b.capture(css("#clock"))
	if n := differingPixels(b.t, b.Driver, before, after); n == 0 {
		b.t.Fatal("the captures should differ unmasked")
	}
	if n := differingPixels(b.t, b.Driver, before, after, css("#clock")); n != 0 {
		b.t.Errorf("with the clock masked, %d pixels still differ", n)
	}
	at, err := b.LocateElement(css("#clock"))
	if err != nil {
		b.t.Fatal(err)
	}
	if want := (core.Bounds{X: 71, Y: 1336, Width: 91, Height: 30}); at.Bounds != want {
		b.t.Errorf("the clock is at %+v, want %+v", at.Bounds, want)
	}

	// In a zoomed page: also in a frame within the frame.
	b.serve("/around", `<style>body { margin: 0 }</style><iframe src="{deep}/clock" style="margin:10px 0 0 20px;border:0;width:200px;height:200px"></iframe>`)
	for _, c := range []struct {
		frame string
		want  core.Bounds
	}{
		{"{embed}/clock", core.Bounds{X: 75, Y: 240, Width: 181, Height: 60}},
		{"{deep}/clock", core.Bounds{X: 115, Y: 260, Width: 181, Height: 60}},
	} {
		src := "{embed}/clock"
		if c.frame != src {
			src = "{embed}/around"
		}
		b.open(`<style>body { margin: 0; zoom: 2 }</style><iframe src="` + src + `" style="display:block;margin-left:20px;border:0;padding:0 0 0 2.5px;width:300px;height:200px"></iframe>`)
		b.do(b.byURL(c.frame))
		at, err := b.LocateElement(css("#clock"))
		if err != nil {
			b.t.Fatal(err)
		}
		if at.Bounds != c.want {
			b.t.Errorf("in a zoomed page the clock of %s is at %+v, want %+v", c.frame, at.Bounds, c.want)
		}
	}

	// In a zoomed iframe of the frame's own site, inside it.
	b.serve("/zooms", `<style>body { margin: 0 }</style><iframe src="/clock" style="zoom:1.5;display:block;margin-left:20px;border:0;width:200px;height:200px"></iframe>`)
	b.open(`<style>body { margin: 0 }</style><iframe src="{embed}/zooms" style="display:block;margin-left:40px;border:0;width:500px;height:400px"></iframe>`)
	b.do(b.byURL("{embed}/zooms"))
	if at, err = b.LocateElement(css("#clock")); err != nil {
		b.t.Fatal(err)
	}
	if want := (core.Bounds{X: 92, Y: 180, Width: 137, Height: 45}); at.Bounds != want {
		b.t.Errorf("in a zoomed iframe inside the frame the clock is at %+v, want %+v", at.Bounds, want)
	}
}

// In a window behind another no document has the focus; the text still goes to
// the field.
func TestFrame_TypesInAWindowBehind(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		const behind = `<script>document.hasFocus = () => false</script>`
		b.serve("/field", behind+`<input id="field">`)
		b.serve("/nest", behind+`<iframe src="{deep}/field"></iframe>`)
		b.open(behind + `<iframe src="{embed}/nest"></iframe>`)
		b.do(b.byURL("{deep}/field"))
		b.do(typeIn("#field", "typed"))
		if got := b.value(`return document.getElementById('field').value`); got != "typed" {
			t.Errorf("the field holds %q", got)
		}
	})
}

// A mask on an element whose place follows the frame's height, which a capture
// of the whole page changes, covers it every time.
func TestFrame_BoundsInAFrameAsHighAsThePage(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/bar", `<style>body { margin: 0 }</style><div id="bar" style="position:fixed;bottom:0;left:0;width:100px;height:30px">Bar</div>`)
		b.open(`<style>body { margin: 0 } iframe { display: block; border: 0; width: 300px; height: 100vh }</style><div style="height:2200px"></div><iframe src="{embed}/bar"></iframe>`)
		b.do(b.byURL("{embed}/bar"))
		seen := map[core.Bounds]int{}
		for range 30 {
			at, err := b.LocateElement(css("#bar"))
			if err != nil {
				t.Fatal(err)
			}
			seen[at.Bounds]++
		}
		if len(seen) != 1 {
			t.Errorf("the bar is at %v", seen)
		}
	})
}

// A free pointer moves on from where a step in a frame left the mouse.
func TestFrame_LeavesTheMouseWhereItIs(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/act", track+goButton)
		b.open(`<style>body { margin: 0 } iframe { border: 0; display: block }</style><iframe src="{embed}/act"></iframe>`)
		place := func() proto.Point {
			b.hold.mu.Lock()
			defer b.hold.mu.Unlock()
			return b.mousePosition(b.page)
		}
		b.do(&flow.TapOnPointStep{BaseStep: flow.BaseStep{StepType: flow.StepTapOnPoint}, Point: "5, 5"})
		b.do(b.byURL("{embed}/act"))
		for _, step := range []flow.Step{hover(css("#go")), tap(css("#go"))} {
			b.do(step)
			if at := place(); at.X != 110 || at.Y != 60 {
				t.Errorf("%s leaves the mouse at %v", step.Describe(), at)
			}
		}
		b.do(tap(flow.Selector{Point: "7, 8"}))
		if at := place(); at.X != 7 || at.Y != 8 {
			t.Errorf("a tap at a point leaves the mouse at %v", at)
		}
	})
}

func TestDocumentEnded(t *testing.T) {
	b := newFrameBrowser(t, false)
	for text, want := range map[string]bool{"Inspected target navigated or closed": true, "Internal error": false} {
		if got := b.documentEnded(b.page, &cdp.Error{Code: -32000, Message: text}); got != want {
			t.Errorf("%s: %v", text, got)
		}
	}
	thrown := func(value string) error {
		var details proto.RuntimeExceptionDetails
		if err := json.Unmarshal([]byte(`{"exception": {"type": "string", "value": "`+value+`"}}`), &details); err != nil {
			t.Fatal(err)
		}
		return &rod.EvalError{RuntimeExceptionDetails: &details}
	}
	if !b.documentEnded(b.page, thrown("illegal access")) || b.documentEnded(b.page, thrown("another")) {
		t.Error("of what is thrown, V8's illegal access alone says that the document ended")
	}
	late := b.page.Timeout(0)
	defer late.CancelTimeout()
	if b.documentEnded(late, late.GetContext().Err()) {
		t.Error("a deadline that passed counts as the end of the document")
	}
	// The tab may be between two documents itself.
	torn := &cdp.Error{Code: -32000, Message: "Inspected target navigated or closed"}
	refusals := 3
	b.calls.set(func() {
		b.calls.fail = func(call cdpCall) error {
			if refusals--; refusals >= 0 {
				return torn
			}
			return nil
		}
	})
	if !b.documentEnded(b.page, torn) {
		t.Error("a tab that navigates counts as gone")
	}
}

func TestAffine(t *testing.T) {
	m := affine{a: 0, b: 2, c: -2, d: 0, e: 10, f: 5} // a quarter turn, twice the size
	if got := m.at(affine{a: 1, d: 1, e: 3, f: 4}.at(m.at(identity.at(viewRect{1, 1, 3, 3}.center())))); got != m.after(affine{a: 1, d: 1, e: 3, f: 4}).after(m).at(viewRect{1, 1, 3, 3}.center()) {
		t.Errorf("after does not apply its argument first: %v", got)
	}
	back, ok := m.inverse()
	if p := back.at(m.at(viewRect{0, 0, 2, 4}.center())); !ok || p.X != 1 || p.Y != 2 {
		t.Errorf("the inverse gives %v, %v", p, ok)
	}
	if _, ok := (affine{a: 1, b: 1, c: 1, d: 1}).inverse(); ok {
		t.Error("a flat map has an inverse")
	}
	if got := (viewRect{-0.5, 1.2, 3.1, 4}).covering(); got != (core.Bounds{X: -1, Y: 1, Width: 5, Height: 3}) {
		t.Errorf("covering gives %+v", got)
	}
}

// Each call a step makes is refused in turn. The step then fails, or did what
// it says; it never hangs, and a press it did not send never arrives.
func TestFrame_ActsWhenACallFails(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.testRefusedCalls(func(name string) bool { return name != "drag" })
	}, func(t *testing.T, b *frameBrowser) { // as long as all the others
		b.testRefusedCalls(func(name string) bool { return name == "drag" })
	})
}

func (b *frameBrowser) testRefusedCalls(runs func(name string) bool) {
	t := b.t
	b.serve("/inner", track+goButton+`<input id="field" style="position:absolute;top:100px">`)
	b.serve("/outer", track+`<iframe id="inner" src="/inner" style="width:300px;height:200px"></iframe>`)
	b.open(`<iframe id="embed" src="{embed}/outer" style="width:400px;height:300px"></iframe>`)
	b.do(b.byURL("{embed}/outer"))
	find := func(sel string) *rod.Element {
		t.Helper()
		elem, _, err := b.findElement(css(sel), false, 5000)
		if err != nil {
			t.Fatal(err)
		}
		return elem
	}
	goElem, field := find("#go"), find("#field")
	swipe := func(sel *flow.Selector) func() error {
		return func() error {
			_, _, _, _, _, res := b.swipeInFrame(&flow.SwipeStep{Selector: sel, BaseStep: flow.BaseStep{TimeoutMs: 100}}, "up")
			if res != nil {
				return res.Error
			}
			return nil
		}
	}
	onGo := css("#go")
	for _, c := range []struct {
		name    string
		run     func() error
		presses bool
	}{
		{"press", func() error { return b.pressInFrame(goElem, nil, "#go", "", "Tapped", b.clicks(1)).Error }, true},
		{"hold", func() error {
			return b.pressInFrame(goElem, nil, "#go", "25%,25%", "Pressed", b.holdFor(time.Millisecond)).Error
		}, true},
		{"type", func() error { return b.inputInFrame(field, "x") }, false},
		{"wheel", func() error { return b.wheelInFrame(0, 10) }, false},
		{"swipe", swipe(nil), false},
		{"swipe on an element", swipe(&onGo), false},
		{"drag", func() error {
			return b.revealDragEnds(&flow.DragAndDropStep{BaseStep: flow.BaseStep{TimeoutMs: 100}, From: onGo, To: css("#field")})
		}, false},
		{"shows", func() error { _, err := b.showsInFrame(goElem, 100); return err }, false},
		{"box", func() error { _, err := b.pageBox(goElem); return err }, false},
	} {
		if !runs(c.name) {
			continue
		}
		b.at(t, c.name, func(t *testing.T) {
			b.events()
			b.calls.taken()
			if err := c.run(); err != nil {
				t.Fatal(err)
			}
			calls := b.calls.taken()
			refused, failed := errors.New("refused by the test"), 0
			for n := range calls {
				_ = b.page.Mouse.Up("left", 1) // of a release that was refused
				b.events()
				seen, sent := 0, false
				b.calls.set(func() {
					b.calls.fail = func(call cdpCall) error {
						if seen++; seen == n+1 {
							return refused
						}
						sent = sent || strings.Contains(call.params, `"mousePressed"`)
						return nil
					}
				})
				start := time.Now()
				err := c.run()
				b.calls.set(func() { b.calls.fail = nil })
				if err != nil {
					failed++
				}
				if took := time.Since(start); took > 3*time.Second {
					t.Errorf("with call %d (%s) refused it took %v", n+1, calls[n].method, took)
				}
				if pressed := strings.Contains(b.events(), "mousedown:go"); c.presses && pressed != sent || c.presses && err == nil && !pressed {
					t.Errorf("with call %d (%s) refused: %v, a press was sent: %v, and arrived: %v", n+1, calls[n].method, err, sent, pressed)
				}
			}
			if failed < len(calls)/2 {
				t.Errorf("only %d of %d refused calls failed the step", failed, len(calls))
			}
		})
	}
	if !runs("no press") {
		return
	}
	b.at(t, "no press", func(t *testing.T) {
		none := func(_, _ float64) error { return nil }
		b.failure(b.pressInFrame(goElem, nil, "#go", "", "Tapped", none), "saw no press")
		b.failure(b.pressInFrame(goElem, nil, "#go", "middle", "Tapped", none), "invalid point")
	})
	b.at(t, "no box", func(t *testing.T) {
		for _, style := range []string{"display:none", "width:0;height:0;border:0", "transform:scale(0)", "transform:scaleX(0)", "position:fixed;left:-900px"} {
			b.inPage(`() => { document.getElementById('embed').style = '` + style + `' }`)
			why := "no box"
			if strings.HasPrefix(style, "position") {
				why = "no part of it"
			}
			b.failure(b.Execute(&flow.ScrollStep{BaseStep: flow.BaseStep{StepType: flow.StepScroll}}), why)
		}
		b.inPage(`() => { document.getElementById('embed').style = '' }`)
		b.value(`return document.getElementById('inner').contentDocument.getElementById('go').style.display = 'none'`)
		b.failure(b.pressInFrame(goElem, nil, "#go", "", "Tapped", b.clicks(1)))
	})
}

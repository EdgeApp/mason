//go:build !windows

package cdp

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
	"github.com/go-rod/rod"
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

func TestFrame_Acts(t *testing.T) {
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/act", track+goButton+`<div style="height:3000px"></div><button id="low" style="position:absolute;top:2500px;left:20px;width:100px;height:40px;padding:0;border:0">Low</button>`)
		for _, c := range []struct{ name, page, frame string }{
			{"border and padding", `<div style="height:50px"></div><iframe src="{embed}/act" sandbox="allow-scripts" style="margin-left:70px;border:7px solid;padding:11px 0 0 13px;width:400px;height:300px"></iframe>`, "{embed}/act"},
			{"nested", `<iframe src="{embed}/middle" style="margin:20px;width:600px;height:500px"></iframe>`, "{deep}/act"},
			{"below the fold", `<div style="height:2600px"></div><iframe src="{embed}/act" style="width:400px;height:300px"></iframe><div style="height:900px"></div>`, "{embed}/act"},
			{"scaled and rotated", `<iframe src="{embed}/act" style="margin:150px;border:9px solid;padding:5px;width:400px;height:300px;transform:rotate(30deg) scale(0.8)"></iframe>`, "{embed}/act"},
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
				if took := time.Since(start); took > defaultClickTimeout+2*time.Second {
					t.Errorf("%s took %v", step.Describe(), took)
				}
				b.isAt("{embed}/moving")
			}
		})
		b.at(t, "press that ends the frame", func(t *testing.T) { b.testPressEnds() })
		b.at(t, "typing", func(t *testing.T) { b.testTyping() })
		b.at(t, "uploads", func(t *testing.T) { b.testUploads() })
		b.at(t, "drags and scrolls", func(t *testing.T) { b.testDrags() })
		b.at(t, "bounds", func(t *testing.T) { b.testBounds() })
	})
}

// covered fails unless every press on sel is refused, naming blocker, and
// sends no event to the frame.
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

func (b *frameBrowser) testPressEnds() {
	b.serve("/ends", track+goButton+`<script>
		const go = document.getElementById('go'), how = new URLSearchParams(location.search);
		go.addEventListener(how.get('on'), () => {
			if (how.get('to')) location.href = how.get('to'); else parent.postMessage(how.get('after'), '*');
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
	}
	for name, press := range presses {
		queries := []string{"on=click&after=0", "on=click&after=50"}
		if name == "longPressOn" {
			queries = append(queries, "on=mousedown&after=0")
		}
		for _, q := range queries {
			page(q)
			b.do(press())
			b.inPage(`() => new Promise((r) => { const t = setInterval(() => { if (!document.getElementById('embed')) { clearInterval(t); r(); } }, 10); })`)
			b.failure(b.script(`return 1`), goneText)
			b.do(toTop())
		}
	}

	b.serve("/after", `<p>Arrived</p>`)
	page("on=click&to=" + b.url("{deep}/after"))
	b.do(tap(css("#go")))
	b.do(assertVisible(flow.Selector{Text: "Arrived"}, 10000))

	// A press that lands on something else, in a frame that stays.
	b.serve("/slips", track+goButton+`<script>
		addEventListener('mousemove', () => { document.getElementById('go').style.top = '100px'; });</script>`)
	b.open(`<iframe src="{embed}/slips" style="width:400px;height:300px"></iframe>`)
	b.do(b.byURL("{embed}/slips"))
	b.failure(b.Execute(tap(css("#go"))), "did not reach")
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
	b.do(toTop())
	if len(b.frameSessions) != 0 || len(b.choosers.pages) != 1 {
		b.t.Errorf("%d frame sessions and the choosers of %d sessions are left", len(b.frameSessions), len(b.choosers.pages))
	}
}

func (b *frameBrowser) testDrags() {
	step := func(kind flow.StepType) flow.BaseStep { return flow.BaseStep{StepType: kind, TimeoutMs: 10000} }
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
			if err != nil || !core.MeetsVisibility(box.bounds(), b.viewportW, b.viewportH, 100) {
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

	b.open(`<iframe src="{embed}/drag" style="width:400px;height:4000px"></iframe>`)
	b.do(b.byURL("{embed}/drag"))
	b.do(&flow.ScrollUntilVisibleStep{BaseStep: step(flow.StepScrollUntilVisible), Element: css("#to"), CenterElement: true})
	elem, _, err := b.findElement(css("#to"), false, 5000)
	if err != nil {
		b.t.Fatal(err)
	}
	if box, err := b.pageBox(elem); err != nil || !core.MeetsVisibility(box.bounds(), b.viewportW, b.viewportH, 100) {
		b.t.Errorf("in a tall frame the element is at %+v (%v)", box, err)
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
	before := capturePage(b.t, b.Driver)
	b.value(`return document.getElementById('clock').textContent = '11:59'`)
	after := capturePage(b.t, b.Driver)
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
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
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
	})
}

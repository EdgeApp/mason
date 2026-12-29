//go:build !windows

package cdp

import (
	"errors"
	"fmt"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/devicelab-dev/maestro-runner/pkg/core"
	"github.com/devicelab-dev/maestro-runner/pkg/flow"
)

func assertVisible(sel flow.Selector, ms int) *flow.AssertVisibleStep {
	return &flow.AssertVisibleStep{BaseStep: flow.BaseStep{StepType: flow.StepAssertVisible, TimeoutMs: ms}, Selector: sel}
}

func assertNotVisible(sel flow.Selector, ms int) *flow.AssertNotVisibleStep {
	return &flow.AssertNotVisibleStep{BaseStep: flow.BaseStep{StepType: flow.StepAssertNotVisible, TimeoutMs: ms}, Selector: sel}
}

func waitUntilStep(sel flow.Selector, visible bool, ms int) *flow.WaitUntilStep {
	s := &flow.WaitUntilStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitUntil, TimeoutMs: ms}}
	if visible {
		s.Visible = &sel
	} else {
		s.NotVisible = &sel
	}
	return s
}

// fails runs a step that must fail within its timeout and a second or so.
func (b *frameBrowser) fails(step flow.Step, ms int, parts ...string) {
	b.t.Helper()
	start := time.Now()
	r := b.Execute(step)
	if took := time.Since(start); took > time.Duration(ms)*time.Millisecond+2*time.Second {
		b.t.Errorf("%s took %s", step.Describe(), took)
	}
	b.failure(r, parts...)
}

const goneText = "is gone: the page removed it"

// re2Text is a text pattern only RE2 reads, so the Go finder looks for it.
func re2Text(s string) flow.Selector { return flow.Selector{Text: `\A` + s + `\z`} }

func TestFrame_Finds(t *testing.T) {
	const form = `<button id="go" data-testid="tid" name="nm" title="Go title">Press here</button>
		<input id="in" placeholder="Card number"><a id="link" href="/help/card">Help page</a><img id="img" alt="Logo pic" width="20" height="20" src="data:,">
		<p>a</p><p id="p2">b</p><button id="s1">Same words</button><button id="s2">Same words</button><div id="host"></div>
		<script>document.getElementById('host').attachShadow({mode: 'open'}).innerHTML = '<span id="deep">Shadow words</span>'</script>`
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/form", form)
		b.open(form + `<iframe width="600" height="400" src="{embed}/form"></iframe>`)
		two := "1"
		for name, c := range map[string]struct {
			sel  flow.Selector
			want string
		}{
			"css":          {flow.Selector{CSS: "#go"}, "go"},
			"css nth":      {flow.Selector{CSS: "p", Index: two}, "p2"},
			"id":           {flow.Selector{ID: "go"}, "go"},
			"testId":       {flow.Selector{TestID: "tid"}, "go"},
			"name":         {flow.Selector{Name: "nm"}, "go"},
			"placeholder":  {flow.Selector{Placeholder: "Card number"}, "in"},
			"href":         {flow.Selector{Href: "/help"}, "link"},
			"alt":          {flow.Selector{Alt: "Logo pic"}, "img"},
			"title":        {flow.Selector{Title: "Go title"}, "go"},
			"role":         {flow.Selector{Role: "button"}, "go"},
			"role, text":   {flow.Selector{Role: "link", Text: "help"}, "link"},
			"text":         {flow.Selector{Text: "Press here"}, "go"},
			"text nth":     {flow.Selector{Text: "Same words", Index: two}, "s2"},
			"text, shadow": {flow.Selector{Text: "Shadow words"}, "deep"},
			"textContains": {flow.Selector{TextContains: "ress her"}, "go"},
			"textRegex":    {flow.Selector{TextRegex: "Pre.* here"}, "go"},
			"RE2 text":     {re2Text("Press here"), "go"},
		} {
			b.at(t, name, func(t *testing.T) {
				for _, url := range []string{"{embed}/form", "{top}/page"} { // each time beside the other's decoys
					if url == "{top}/page" {
						ok(t, b.SwitchFrame(toTop()))
					} else {
						ok(t, b.SwitchFrame(b.byURL(url)))
					}
					elem, _, err := b.findElement(c.sel, false, 3000)
					if err != nil {
						t.Fatalf("in %s: %v", url, err)
					}
					// A leaf's text can be found as the element around it.
					res, err := elem.Eval(`() => this.ownerDocument.location.href + ' ' + this.id`)
					if err != nil {
						t.Fatal(err)
					}
					if want := b.url(url) + " " + c.want; res.Value.Str() != want {
						t.Errorf("found %s, want %s", res.Value.Str(), want)
					}
					// A press may wait on it for longer than the find took.
					if end, limited := elem.Page().GetContext().Deadline(); limited && b.frame != nil {
						t.Errorf("the element answers only until %s", end)
					}
				}
			})
		}
		b.at(t, "not there", func(t *testing.T) {
			b.serve("/empty", `<p>nothing here</p>`)
			b.open(form + `<iframe src="{embed}/empty"></iframe><iframe src="{deep}/empty"></iframe>`)
			ok(t, b.SwitchFrame(b.byURL("{embed}/empty")))
			for _, sel := range []flow.Selector{{Text: "Press here"}, {ID: "go"}, {CSS: "#go"}, {Role: "button"}, re2Text("Press here")} {
				if _, _, err := b.findElement(sel, false, 300); err == nil {
					t.Errorf("%s: found the page's", sel.Describe())
				}
			}
			ok(t, b.SwitchFrame(toTop()))
			if _, _, err := b.findElement(flow.Selector{ID: "never"}, false, 300); err == nil || !strings.Contains(err.Error(), "(skipped 2 cross-origin iframes; select one with switchFrame)") {
				t.Errorf("hint: %v", err)
			}
		})
	})
}

// Of several matches a selector takes the one it takes on the page, the first
// of the document, drawn or not. While the frame is drawn a look reads the
// matches alone; the whole tree is read only where the browser leaves the
// query without an answer, and it is asked that once a step.
func TestFrame_FindsInDocumentOrder(t *testing.T) {
	const list = `<div><div><button id="first">Delete</button></div></div><button id="second">Delete</button><button id="third">Delete it</button>`
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/list", list)
		frame := `<iframe src="{embed}/list"></iframe>`
		for name, c := range map[string]struct {
			page  string
			drawn bool
		}{"on the page": {list, true}, "in view": {frame, true}, "out of view": {`<div style="height:5000px"></div>` + frame, false},
			"scrolled out of a panel": {`<div style="height:200px;overflow:auto"><div style="height:3000px"></div>` + frame + `</div>`, false}} {
			b.at(t, name, func(t *testing.T) {
				b.open(c.page)
				if name != "on the page" {
					ok(t, b.SwitchFrame(b.byURL("{embed}/list")))
				}
				fellBack := 0 // Chrome may draw a new frame once wherever it is
				for _, one := range []struct {
					sel  flow.Selector
					want string
				}{
					{flow.Selector{Text: "Delete"}, "first"}, {flow.Selector{Role: "button", Text: "Delete"}, "first"},
					{flow.Selector{Role: "button"}, "first"}, {flow.Selector{TextContains: "Delete"}, "first"},
					{flow.Selector{TextRegex: "Delete.*"}, "first"}, {flow.Selector{Role: "button", Text: "delete IT"}, "third"},
				} {
					if b.frame != nil {
						b.frame.undrawn = false // as each step begins
					}
					b.calls.taken()
					elem, _, err := b.findElement(one.sel, false, 3000)
					if err != nil {
						t.Fatalf("%s: %v", one.sel.Describe(), err)
					}
					if id, err := elem.Eval(`() => (this.closest ? this : this.parentElement).closest('button').id`); err != nil || id.Value.Str() != one.want {
						t.Errorf("%s: found %v, want %s (%v)", one.sel.Describe(), id, one.want, err)
					}
					calls := b.calls.taken()
					trees, queries := callsTo(calls, "Accessibility.getFullAXTree"), callsTo(calls, "Accessibility.queryAXTree")
					whole := one.sel.TextContains != "" || one.sel.TextRegex != ""
					if b.frame != nil && (c.drawn && !whole && trees != 0 || !c.drawn && (trees > 1 || queries > 1)) {
						t.Errorf("%s: %d trees and %d queries", one.sel.Describe(), trees, queries)
					}
					if !whole {
						fellBack += trees
					}
				}
				if !c.drawn && fellBack == 0 {
					t.Error("no query was left without an answer")
				}
			})
		}
	})
}

// A frame in view that takes its time to answer a query, as a large one does,
// is not taken for one the browser does not draw.
func TestFrame_WaitsForASlowQuery(t *testing.T) {
	b := newFrameBrowser(t, true)
	b.serve("/slow", goButton)
	b.serve("/nest", `<iframe src="{deep}/slow"></iframe>`)
	for _, page := range []string{`<iframe src="{deep}/slow"></iframe>`, `<iframe src="{embed}/nest"></iframe>`} {
		b.open(page)
		ok(t, b.SwitchFrame(b.byURL("{deep}/slow")))
		b.value(`setTimeout(() => { for (const end = Date.now() + 2000; Date.now() < end;); }, 50); return ''`)
		time.Sleep(200 * time.Millisecond)
		b.calls.taken()
		if _, _, err := b.findElementOnce(flow.Selector{Text: "Go"}); err != nil {
			t.Fatal(err)
		}
		if n := callsTo(b.calls.taken(), "Accessibility.getFullAXTree"); n != 0 || b.frame.undrawn {
			t.Errorf("%s: %d trees, undrawn %v", page, n, b.frame.undrawn)
		}
	}
}

// A look reads the tree once, also when that fails, and the next look again.
func TestFrame_ReadsAFailingTreeOnceALook(t *testing.T) {
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/words", goButton)
		b.open(`<iframe src="{embed}/words"></iframe>`)
		ok(t, b.SwitchFrame(b.byURL("{embed}/words")))
		b.frame.undrawn = true
		b.calls.set(func() {
			b.calls.refuse = map[string]error{"Accessibility.getFullAXTree": errors.New("refused by the test")}
		})
		defer b.calls.set(func() { b.calls.refuse = nil })
		for range 2 {
			b.calls.taken()
			_, _, _ = b.findElementOnce(flow.Selector{Text: "Never"})
			if n := callsTo(b.calls.taken(), "Accessibility.getFullAXTree"); n != 1 {
				t.Errorf("a look read the tree %d times", n)
			}
		}
	})
}

// A mask whose element is not there fails, whatever the frame does meanwhile.
func TestFrame_LocatesInAMovingFrame(t *testing.T) {
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/a", "a")
		b.open(`<iframe id="f" src="{embed}/a"></iframe>`)
		ok(t, b.SwitchFrame(b.byURL("{embed}/a")))
		b.inPage(b.url(`() => { let n = 0; setInterval(() => { document.getElementById('f').src = (n++ % 2 ? '{embed}' : '{deep}') + '/a?' + n }, 40) }`))
		b.SetFindTimeout(150)
		defer b.SetFindTimeout(10000)
		for range 25 {
			if _, err := b.LocateElement(flow.Selector{ID: "never"}); err == nil {
				t.Fatal("found an element that is not there")
			}
		}
	})
}

// A find in a frame that does not answer ends with its own timeout.
func TestFrame_FindsWithinItsTimeout(t *testing.T) {
	b := newFrameBrowser(t, true)
	b.serve("/busy", "busy")
	b.open(`<iframe src="{embed}/busy"></iframe>`)
	ok(t, b.SwitchFrame(b.byURL("{embed}/busy")))
	b.value(`setTimeout(() => { for (const end = Date.now() + 6000; Date.now() < end;); }, 50); return ''`)
	time.Sleep(200 * time.Millisecond)
	start := time.Now()
	if _, _, err := b.findElement(flow.Selector{ID: "x"}, false, 500); err == nil {
		t.Fatal("found an element that is not there")
	}
	if took := time.Since(start); took > 3500*time.Millisecond {
		t.Errorf("a find of 500ms took %s", took)
	}
}

func TestFrame_Waits(t *testing.T) {
	quickSteps(t)
	forEachFrameBrowser(t, func(t *testing.T, b *frameBrowser) {
		b.serve("/words", `<p>Here</p><button>Push</button><p>Twice</p><p>Twice</p><p style="display:none">Hidden</p>`)
		// Neither frame gets an animation frame.
		for name, frame := range map[string]string{
			"below the fold":  `<div style="height:5000px"></div><iframe src="{embed}/words"></iframe>`,
			"without scripts": `<iframe sandbox="" src="{embed}/words"></iframe>`,
		} {
			b.at(t, name, func(t *testing.T) {
				b.open(`<p>Page only</p>` + frame)
				ok(t, b.SwitchFrame(b.byURL("{embed}/words")))
				for _, sel := range []flow.Selector{{Text: "Here"}, re2Text("Here")} {
					ok(t, b.Execute(assertVisible(sel, 2000)))
					ok(t, b.Execute(waitUntilStep(sel, true, 2000)))
					b.fails(assertNotVisible(sel, 300), 300, "still visible")
					b.fails(waitUntilStep(sel, false, 300), 300, "still visible")
				}
				for _, sel := range []flow.Selector{{Text: "Page only"}, {Text: "Hidden"}} {
					ok(t, b.Execute(assertNotVisible(sel, 2000)))
					ok(t, b.Execute(waitUntilStep(sel, false, 2000)))
					b.fails(assertVisible(sel, 300), 300, "not visible")
					b.fails(waitUntilStep(sel, true, 300), 300, "not met within 300ms")
				}
				ok(t, b.Execute(assertNotVisible(re2Text("Page only"), 2000)))
				b.fails(assertVisible(re2Text("Page only"), 300), 300, "not found within 300ms")
				counted := func(n string) *flow.AssertVisibleStep {
					s := assertVisible(flow.Selector{Text: "Twice"}, 300)
					s.Count = n
					return s
				}
				ok(t, b.Execute(counted("2")))
				b.fails(counted("3"), 300, "expected 3 visible matches, found 2")
				role := assertVisible(flow.Selector{Role: "button", Text: "Push"}, 2000)
				ok(t, b.Execute(role))
				copied := b.Execute(&flow.CopyTextFromStep{BaseStep: flow.BaseStep{StepType: flow.StepCopyTextFrom}, Selector: flow.Selector{Text: "Here"}})
				ok(t, copied)
				if copied.Data != "Here" {
					t.Errorf("copied %q", copied.Data)
				}
			})
		}

		b.at(t, "in no time", func(t *testing.T) {
			b.serve("/around", `<iframe src="{deep}/words"></iframe>`)
			b.open(`<iframe src="{embed}/around"></iframe>`)
			ok(t, b.SwitchFrame(b.byURL("{deep}/words")))
			for range 20 {
				ok(t, b.Execute(assertNotVisible(flow.Selector{Text: "Never"}, 1)))
			}
		})

		b.at(t, "through a navigation", func(t *testing.T) {
			b.handle("/next", func(w http.ResponseWriter, _ *http.Request) {
				time.Sleep(200 * time.Millisecond)
				fmt.Fprint(w, "<p>Both</p>")
				w.(http.Flusher).Flush()
				time.Sleep(200 * time.Millisecond)
				fmt.Fprint(w, "<button>Later</button>")
			})
			for _, to := range []string{"{embed}/next", "{deep}/next"} {
				b.serve("/first", `<p>Both</p><script>onmessage = () => setTimeout(() => { location.href = '`+to+`' }, 200)</script>`)
				enter := func() {
					t.Helper()
					b.open(`<iframe id="f" src="{embed}/first"></iframe>`)
					ok(t, b.SwitchFrame(b.byURL("{embed}/first")))
					b.inPage(`() => { document.getElementById('f').contentWindow.postMessage(1, '*') }`)
				}
				for _, sel := range []flow.Selector{{Text: "Later"}, re2Text("Later"), {Role: "button", Text: "Later"}} {
					enter()
					ok(t, b.Execute(assertVisible(sel, 10000)))
				}
				for _, sel := range []flow.Selector{{Text: "Both"}, re2Text("Both")} {
					enter()
					b.fails(assertNotVisible(sel, 1500), 1500, "still visible")
				}
			}
		})

		b.at(t, "removed", func(t *testing.T) {
			for _, sel := range []flow.Selector{{Text: "Here"}, re2Text("Here")} {
				none := flow.Selector{Text: "Never"}
				if strings.HasPrefix(sel.Text, `\A`) {
					none = re2Text("Never")
				}
				for name, step := range map[string]flow.Step{
					"assertNotVisible": assertNotVisible(sel, 8000), "not visible": waitUntilStep(sel, false, 8000),
					"visible": waitUntilStep(none, true, 8000), "assertVisible": assertVisible(none, 8000),
				} {
					b.open(`<iframe id="f" src="{embed}/words"></iframe>`)
					ok(t, b.SwitchFrame(b.byURL("{embed}/words")))
					b.inPage(`() => { setTimeout(() => document.getElementById('f').remove(), 300) }`)
					start := time.Now()
					r := b.Execute(step)
					b.failure(r, goneText)
					if !errors.Is(r.Error, core.ErrFrameGone) || !strings.Contains(r.Message, goneText) {
						t.Errorf("%s: %q, %v", name, r.Message, r.Error)
					}
					if took := time.Since(start); took > 5*time.Second {
						t.Errorf("%s failed after %s", name, took)
					}
				}
			}
		})

		b.at(t, "scrolled out of the frame", func(t *testing.T) {
			b.serve("/long", `<div style="height:3000px"></div><button>Down there</button><iframe id="own" src="/long2" height="100"></iframe>`)
			b.serve("/long2", `<div style="height:3000px"></div><p>Deeper</p>`)
			b.open(`<iframe src="{embed}/long" height="200"></iframe><iframe src="/long" height="200"></iframe>`)
			for _, url := range []string{"{embed}/long", "{top}/long"} {
				ok(t, b.SwitchFrame(b.byURL(url)))
				sel := flow.Selector{Text: "Down there"}
				ok(t, b.Execute(assertVisible(sel, 2000)))
				ok(t, b.Execute(assertVisible(flow.Selector{Role: "button", Text: "Down there"}, 2000)))
				ok(t, b.Execute(waitUntilStep(sel, true, 2000)))
				b.fails(assertNotVisible(sel, 300), 300, "still visible")
				b.fails(assertNotVisible(re2Text("Down there"), 300), 300, "still visible")
				// An iframe inside the frame clips as one on the page does.
				ok(t, b.Execute(assertNotVisible(flow.Selector{Text: "Deeper"}, 2000)))
			}
			ok(t, b.SwitchFrame(toTop()))
			ok(t, b.Execute(assertNotVisible(flow.Selector{Text: "Down there"}, 2000)))
		})

		b.at(t, "animation", func(t *testing.T) {
			wait := &flow.WaitForAnimationToEndStep{BaseStep: flow.BaseStep{StepType: flow.StepWaitForAnimationToEnd, TimeoutMs: 6000}}
			b.serve("/moving", `<p id="n">0</p><script>let n = 0; const t = setInterval(() => { document.getElementById('n').textContent = ++n; if (n === 12) clearInterval(t) }, 100)</script>`)
			b.open(`<iframe src="{embed}/moving"></iframe>`)
			ok(t, b.SwitchFrame(b.byURL("{embed}/moving")))
			ok(t, b.Execute(wait))
			if got := b.value(`return document.getElementById('n').textContent`); got != "12" {
				t.Errorf("ended at %s", got)
			}
			ok(t, b.script(`let n = 0; setInterval(() => { document.getElementById('n').textContent = ++n }, 20)`))
			wait.TimeoutMs = 1000
			b.fails(wait, 1000, "still changing after 1000ms")
		})
	})
}
